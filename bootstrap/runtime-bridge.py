#!/usr/bin/env python3
"""
VPSAgent Host Runtime Bridge (`vpsagent-runtime`).

Runs on the Ubuntu or Debian host as a privileged systemd daemon listening exclusively on a
permission-scoped Unix domain socket (/var/lib/vpsagent/run/runtime.sock) mounted into
the core control container — never exposing /var/run/docker.sock to any container.

Exposes a strict, schema-validated allowlist of operations:
  - GET  /health               (unauthenticated liveness check)
  - GET  /v1/host/stats        (host CPU, RAM, swap, I/O, PSI pressure, uptime, and disk metrics)
  - GET  /v1/host/performance  (host stats + per-container Docker stats + top host processes)
  - POST /v1/apps/lifecycle    (start | stop | restart | status)
  - POST /v1/apps/build-git    (DNS-checked HTTPS Git clone + Dockerfile build with timeout)
  - POST /v1/apps/logs         (tail bounded & secret-redacted logs; `since` asks what is new)
  - POST /v1/apps/route-caddy  (attach network, write scoped .caddy, validate & reload)
  - POST /v1/apps/visits       (read-only: when sleepy apps were last visited)
  - POST /v1/apps/route-protected, /v1/apps/password, /v1/apps/check-addresses
  - POST /v1/apps/remove       (compose down, remove route, optional folder cleanup)
  - POST /v1/apps/statuses     (batch live Compose status lookup with overall deadline)
  - POST /v1/apps/inspect      (live container, Locked Apartment security audit, HTTP probe)
  - POST /v1/apps/readiness    (bounded startup readiness retries accepting 4xx API roots)
"""

from __future__ import annotations

import marshal
import os
import sys

# Reading a program this long leaves about 40 MB behind in Python for as long as it runs.
# The service (started without options) therefore hands its finished code to a fresh Python in
# the same process, which never has to read the text. Nothing is written to disk, so there is
# no saved copy that could be out of date. If a step fails, the service just runs as it is.
_FRESH_START = """
import marshal, os, sys
_IS_FRESH_START = True
with os.fdopen(int(sys.argv[1]), "rb") as _code:
    _code = marshal.loads(_code.read())
__file__ = sys.argv[2]
sys.argv[:] = [__file__]
sys.path[0] = os.path.dirname(__file__)
exec(_code)
"""


def _start_fresh(code: Any) -> None:
    try:
        fd = os.memfd_create("vpsagent-runtime")
        with os.fdopen(fd, "wb", closefd=False) as handle:
            handle.write(marshal.dumps(code))
        os.lseek(fd, 0, os.SEEK_SET)
        os.set_inheritable(fd, True)
        options = ["-O"] if sys.flags.optimize else []
        os.execv(
            sys.executable,
            [sys.executable, *options, "-c", _FRESH_START, str(fd), os.path.abspath(__file__)],
        )
    except (AttributeError, OSError, ValueError):
        pass


if __name__ == "__main__" and len(sys.argv) == 1 and "_IS_FRESH_START" not in globals():
    _start_fresh(sys._getframe().f_code)

import argparse
import base64
from collections import deque
from concurrent.futures import (
    ThreadPoolExecutor,
    TimeoutError as FuturesTimeoutError,
)
from contextlib import ExitStack, contextmanager
import ctypes
from datetime import datetime, timedelta, timezone
import errno
try:
    import fcntl
except ImportError:  # pragma: no cover - non-POSIX
    fcntl = None  # type: ignore[assignment]
import getpass
import hashlib
import heapq
import hmac
import http.client
import io
import ipaddress
import json
import platform
try:
    import pwd
except ImportError:  # pragma: no cover - non-POSIX
    pwd = None  # type: ignore[assignment]
import re
import secrets
import select
import shlex
import shutil
import signal
import socket
import socketserver
import sqlite3
import ssl
import stat
import struct
import subprocess
import tarfile
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler
from typing import Any, Callable, Iterator
from urllib.parse import quote, urlencode, urljoin, urlparse, urlsplit

MAX_BODY_BYTES = 512 * 1024
MAX_COMMAND_OUTPUT_BYTES = 48 * 1024
MAX_HOST_CMD_TIMEOUT_S = 180
DEFAULT_HOST_CMD_TIMEOUT_S = 30
# Scheduled tasks run without the app lock, so they may last longer than other commands.
MAX_TASK_TIMEOUT_S = 1800
MAX_TASK_OUTPUT_BYTES = 16 * 1024
MAX_TASKS_AT_ONCE = 4
MAX_READ_FILE_BYTES = 128 * 1024
MAX_WRITE_FILE_BYTES = 256 * 1024
MAX_BACKUP_ARCHIVE_BYTES = 100 * 1024 * 1024
MAX_BACKUP_STAGING_BYTES = 200 * 1024 * 1024
BACKUP_SECRET_BASENAME_RE = re.compile(
    r"^(?:\.env(?:\..*)?|runtime\.token|.*\.(?:pem|key|p12|pfx))$", re.IGNORECASE
)

SERVICE_UNIT_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$")
ALLOWED_SERVICE_ACTIONS = frozenset(
    {"start", "stop", "restart", "reload", "enable", "disable", "status"}
)
ENABLE_HOST_ADMIN_CMD_HINT = (
    "sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime"
)


def parse_bool_env(raw: str | None) -> bool:
    if not isinstance(raw, str):
        return False
    return raw.strip().lower() in ("1", "true", "yes")


PROTECTED_SERVICES = frozenset(
    {
        "vpsagent-runtime",
        "ssh",
        "sshd",
        "docker",
        "containerd",
        "tailscaled",
        "ufw",
        "systemd-journald",
        "systemd-networkd",
        "systemd-resolved",
        "networking",
        "ssh.socket",
        "sshd.socket",
        "docker.socket",
        "containerd.socket",
        "systemd-journald.socket",
        "systemd-networkd.socket",
        "nftables",
        "iptables",
        "netfilter-persistent",
        "apparmor",
        "dbus",
        "fail2ban",
    }
)


def is_protected_service(service: str) -> bool:
    normalized = service.strip().lower()
    if normalized.endswith(".service"):
        normalized = normalized[: -len(".service")]
    return normalized in PROTECTED_SERVICES
PROTECTED_DELETE_PATHS = frozenset(
    {
        "/",
        "/bin",
        "/boot",
        "/dev",
        "/etc",
        "/home",
        "/lib",
        "/lib64",
        "/opt",
        "/proc",
        "/root",
        "/run",
        "/sbin",
        "/srv",
        "/sys",
        "/tmp",
        "/usr",
        "/var",
        "/var/lib",
        "/var/lib/vpsagent",
    }
)
SECRET_FILE_BASENAMES = frozenset(
    {
        ".env",
        ".git-credentials",
        ".netrc",
        ".npmrc",
        ".pypirc",
        ".pgpass",
        "authorized_keys",
        "hosts.yml",
        ".credentials.json",
        "auth.json",
        "shadow",
        "gshadow",
        "id_rsa",
        "id_ed25519",
        "id_ecdsa",
        "id_dsa",
        "runtime.token",
        "fleet-link.key",
        "fleet-link.key.tmp",
        "registry.db",
        "registry.db-wal",
        "registry.db-shm",
        "registry.sqlite",
        "registry.sqlite-wal",
        "registry.sqlite-shm",
    }
)
# Docker's words for an app that is only made for the other kind of chip (Intel/AMD or ARM).
WRONG_CHIP_RE = re.compile(
    r"no matching manifest for|does not provide the specified platform|exec format error", re.IGNORECASE
)
MAX_READ_SCAN_BYTES = 256 * 1024
MAX_COMPOSE_BYTES = 512 * 1024
MAX_ENV_BYTES = 64 * 1024
MAX_LOG_LINE_CHARS = 2000
MAX_LOGS_RESPONSE_BYTES = 64 * 1024
MAX_TAIL_LINES = 500
MAX_STATUS_SLUGS = 100
DEFAULT_STATUS_DEADLINE_S = 25.0
DEFAULT_DOCKER_SOCKET = "/var/run/docker.sock"
MAX_DOCKER_ANSWER_BYTES = 16 * 1024 * 1024
COMPOSE_PROJECT_LABEL = "com.docker.compose.project"
COMPOSE_SERVICE_LABEL = "com.docker.compose.service"
# Every open connection takes a thread, and small servers have only 512 MB of memory.
# The Control API opens at most 16 at a time.
MAX_HANDLER_THREADS = 32
MAX_PROBE_BODY_BYTES = 4096
MAX_PROBE_CONFIG_BYTES = 4 * 1024
DEFAULT_PROBE_TIMEOUT_S = 3.0
DEFAULT_HEALTH_INTERVAL_S = 15.0
DEFAULT_HEALTH_RETRIES = 3
DEFAULT_READINESS_TIMEOUT_S = 15.0
DEFAULT_READINESS_POLL_MS = 500
DEFAULT_BUILD_TIMEOUT_S = 300
MIN_BUILD_TIMEOUT_S = 10
MAX_BUILD_TIMEOUT_S = 600
MAX_BUILD_LOG_LINES = 80

DEFAULT_RELEASE_REPO = "VPSAgent/vpsagent"
DEFAULT_GITHUB_API_BASE = "https://api.github.com"
RELEASE_REPO_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}$")
RELEASE_TAG_PATTERN = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$")
SHA256_HEX_PATTERN = re.compile(r"^[0-9a-fA-F]{64}$")
SEMVER_PATTERN = re.compile(
    r"^[vV]?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$"
)
GITHUB_REMOTE_URL_RE = re.compile(
    r"^(?:https://github\.com/|git@github\.com:|ssh://git@github\.com/)([A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+?)(?:\.git)?/?$",
    re.IGNORECASE,
)
ALLOWED_RELEASE_DOWNLOAD_HOSTS = frozenset(
    {
        "api.github.com",
        "github.com",
        "codeload.github.com",
        "objects.githubusercontent.com",
        "release-assets.githubusercontent.com",
        "github-releases.githubusercontent.com",
    }
)
MAX_RELEASE_JSON_BYTES = 1 * 1024 * 1024
MAX_CHECKSUM_FILE_BYTES = 256 * 1024
MAX_RELEASE_ARCHIVE_BYTES = 100 * 1024 * 1024
MAX_RELEASE_EXTRACT_BYTES = 256 * 1024 * 1024
MAX_RELEASE_EXTRACT_MEMBERS = 10_000
MAX_RELEASE_NOTES_CHARS = 1500
ACTIVE_SOURCE_FILENAME = "active-source.json"
MAX_ACTIVE_SOURCE_BYTES = 16 * 1024

PROBE_PATH_PATTERN = re.compile(r"^/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=-]{0,127}$")
SLUG_PATTERN = re.compile(r"^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$")
DOMAIN_PATTERN = re.compile(
    r"^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$"
)
MAX_EXTRA_DOMAINS = 10
# `import` is read as a command inside a Caddy file, wherever a line starts with it.
APP_PASSWORD_USER_PATTERN = re.compile(r"^(?!import$)[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$")
# Browsers disagree on how to send other characters, and bcrypt reads 72 at most.
APP_PASSWORD_PATTERN = re.compile(r"^[\x21-\x7e][\x20-\x7e]{10,70}[\x21-\x7e]$")
# Every wrong try costs the server this much work, so more would help a flood of them.
APP_PASSWORD_BCRYPT_COST = 10
BCRYPT_HASH_RE = re.compile(r"\$2[abxy]\$\d{2}\$[./A-Za-z0-9]{53}")
ADDRESS_CHECK_PATH = "/.well-known/vpsagent-check/"
ADDRESS_CHECK_HEADER = "X-VPSAgent-Check"
EMAIL_PATTERN = re.compile(
    r"^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,63}$"
)
CONTAINER_NAME_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$")
SERVICE_NAME_PATTERN = re.compile(r"^[a-z0-9][a-z0-9_-]{0,47}$")
IMAGE_REF_PATTERN = re.compile(r"^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{1,200}$")
ENV_KEY_PATTERN = re.compile(r"^[A-Za-z_][A-Za-z0-9_]{0,127}$")
GIT_BRANCH_PATTERN = re.compile(r"^[A-Za-z0-9._/-]{1,120}$")
GIT_TOKEN_PATTERN = re.compile(r"^[A-Za-z0-9_.-]{8,512}$")
DOCKERFILE_PATH_PATTERN = re.compile(r"^[A-Za-z0-9._/-]{1,200}$")
MEM_LIMIT_PATTERN = re.compile(r"^(\d+)([kmgKMG]?)$")
NUMERIC_USER_PATTERN = re.compile(r"^(\d+)(?::(\d+))?$")
RELATIVE_MOUNT_PATTERN = re.compile(
    r"^\./(?:data|workspace)(?:/[A-Za-z0-9._-]+)*:/[A-Za-z0-9._/-]+(?::(?:ro|rw))?$"
)
INTERPOLATION_RE = re.compile(r"\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}")

RESERVED_SLUGS = frozenset(
    {
        "core",
        "vpsagent",
        "vps-os",
        "caddy",
        "api",
        "dashboard",
        "agent",
        "system",
        "root",
        "admin",
    }
)

BLOCKED_METADATA_HOSTS = frozenset(
    {
        "169.254.169.254",
        "metadata.google.internal",
        "metadata",
        "100.100.100.200",
    }
)

ALLOWED_LIFECYCLE_ACTIONS = frozenset({"start", "stop", "restart", "restart_unhealthy", "status"})
ALLOWED_TOP_LEVEL_COMPOSE_KEYS = frozenset({"services", "networks"})
ALLOWED_SERVICE_KEYS = frozenset(
    {
        "image",
        "container_name",
        "restart",
        "runtime",
        "working_dir",
        "command",
        "user",
        "init",
        "env_file",
        "environment",
        "volumes",
        "cpus",
        "mem_limit",
        "pids_limit",
        "shm_size",
        "logging",
        "cap_drop",
        "security_opt",
        "networks",
        "healthcheck",
        "depends_on",
    }
)
ALLOWED_GPU_RUNTIME = "nvidia"
ALLOWED_NVIDIA_VISIBLE_DEVICES = frozenset({"all"})
ALLOWED_NVIDIA_DRIVER_CAPABILITIES = frozenset({"compute", "utility", "video"})
DEFAULT_NVIDIA_VISIBLE_DEVICES = "all"
DEFAULT_NVIDIA_DRIVER_CAPABILITIES = "compute,utility,video"
GPU_MANAGED_ENV_KEYS = frozenset(
    {"NVIDIA_VISIBLE_DEVICES", "NVIDIA_DRIVER_CAPABILITIES"}
)
GPU_PROBE_CACHE_TTL_S = 60.0
DEFAULT_PIDS_LIMIT = 512
MIN_PIDS_LIMIT = 16
MAX_PIDS_LIMIT = 4096
# Shared memory (/dev/shm) cap: enough for headless Chrome, never more than 1 GiB.
MIN_SHM_SIZE_MB = 16
MAX_SHM_SIZE_MB = 1024
SHM_SIZE_PATTERN = re.compile(r"^(\d{1,10})([kmgKMG]?)$")
ALLOWED_LOGGING_DRIVERS = frozenset({"json-file", "local"})
DEFAULT_LOG_MAX_SIZE = "10m"
DEFAULT_LOG_MAX_FILE = "3"
LOG_MAX_SIZE_PATTERN = re.compile(r"^(\d+)([kmKM])$")
MAX_LOG_SIZE_MB = 100
MAX_LOG_FILES = 10
ALLOWED_HEALTHCHECK_KEYS = frozenset(
    {"test", "interval", "timeout", "retries", "start_period"}
)
ALLOWED_DEPENDS_ON_CONDITIONS = frozenset(
    {"service_started", "service_healthy", "service_completed_successfully"}
)
ALLOWED_ENV_INTERPOLATION_VARS = frozenset(
    {
        "APP_SLUG",
        "APP_PORT",
        "POSTGRES_DB",
        "POSTGRES_USER",
        "POSTGRES_PASSWORD",
        "REDIS_PASSWORD",
    }
)
ALLOWED_COMMAND_INTERPOLATION_VARS = frozenset(
    {"APP_SLUG", "APP_PORT", "REDIS_PASSWORD"}
)

DISALLOWED_ENV_PREFIXES = ("VPSAGENT_", "VPS_OS_", "DOCKER_", "LD_", "NVIDIA_REQUIRE_")
DISALLOWED_ENV_EXACT = frozenset(
    {
        "PATH",
        "HOME",
        "HOSTALIASES",
        "IFS",
        "ENV",
        "BASH_ENV",
        "NVIDIA_VISIBLE_DEVICES",
        "NVIDIA_DRIVER_CAPABILITIES",
        "NVIDIA_DISABLE_REQUIRE",
    }
)
BUILD_TIME_PUBLIC_ENV_PREFIXES = (
    "NEXT_PUBLIC_",
    "VITE_",
    "PUBLIC_",
    "NUXT_PUBLIC_",
    "REACT_APP_",
    "EXPO_PUBLIC_",
    "GATSBY_",
)
MAX_BUILD_ARGS = 64
MAX_BUILD_ARGS_BYTES = 16 * 1024

PEM_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----"
)
TRUNCATED_PEM_KEY_RE = re.compile(
    r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*"
)
URL_CREDS_RE = re.compile(
    r"\b([A-Za-z][A-Za-z0-9+.-]*://)([^:@\s/]*):([^@\s/]+)@", re.IGNORECASE
)
SLACK_WEBHOOK_RE = re.compile(
    r"https?://hooks\.slack\.com/services/[A-Za-z0-9_/-]{10,}", re.IGNORECASE
)
DISCORD_WEBHOOK_RE = re.compile(
    r"https?://(?:(?:ptb|canary)\.)?discord(?:app)?\.com/api/webhooks/\d+/[A-Za-z0-9_-]{10,}",
    re.IGNORECASE,
)
AUTH_HEADER_RE = re.compile(
    r"\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{6,}", re.IGNORECASE
)
JSON_SECRET_RE = re.compile(
    r'"([A-Za-z0-9_]*(?:key|token|secret|password|passwd|pass|passphrase|credential|auth)[A-Za-z0-9_]*)"\s*:\s*"([^"]*)"',
    re.IGNORECASE,
)
ENV_OR_YAML_SECRET_RE = re.compile(
    r'\b([A-Za-z0-9_]*(?:key|token|secret|password|passwd|pass|passphrase|credential|auth)[A-Za-z0-9_]*)\s*([:=])\s*(?!\[REDACTED\]@)("[^"]*"|\'[^\']*\'|[^\s,;]+)',
    re.IGNORECASE,
)
JWT_RE = re.compile(
    r"\beyJ[A-Za-z0-9_-]{5,}\.eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{6,}(?![A-Za-z0-9_-])"
)
KNOWN_TOKEN_RE = re.compile(
    r"\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|(?:AKIA|ASIA)[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|vpsmcp_[A-Za-z0-9_-]{16,}|tskey-[a-z]+-[A-Za-z0-9_-]{8,}|\d{6,12}:AA[A-Za-z0-9_-]{25,})\b"
)
GIT_AUTH_ERROR_RE = re.compile(
    r"(?:authentication failed|could not read username|terminal prompts disabled|repository not found|returned error:\s*40[134]|access denied|invalid username or (?:password|token))",
    re.IGNORECASE,
)
TAILSCALE_AUTHKEY_PATTERN = re.compile(r"^tskey-auth-[A-Za-z0-9_-]{8,256}$")
TAILSCALE_LOGIN_URL_RE = re.compile(
    r"https://login\.tailscale\.com/[A-Za-z0-9._~:/?#\[\]@!$&'()*+,;=%-]+"
)
DEFAULT_TAILSCALE_TARGET_URL = "http://127.0.0.1:3001"

# After an update. A small server can need a minute, more when the database is upgraded too.
CORE_HEALTH_PORT = 3001
CORE_START_TIMEOUT_S = 180.0
CORE_START_POLL_S = 3.0
CORE_START_MAX_CRASHES = 3


def _validate_tailscale_target_url(raw: str) -> tuple[str, str, int]:
    """
    Validates that the Tailscale Serve upstream target is strictly an HTTP loopback
    host:port (e.g. http://127.0.0.1:3001) with no credentials, path, query, or fragment.
    """
    cleaned = raw.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme != "http":
        raise ValueError("Tailscale target URL must use http:// on loopback.")
    if parsed.username or parsed.password:
        raise ValueError("Tailscale target URL cannot contain credentials.")
    host = (parsed.hostname or "").lower()
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError(
            "Tailscale target URL must point to 127.0.0.1 or localhost."
        )
    if parsed.path not in ("", "/") or parsed.params or parsed.query or parsed.fragment:
        raise ValueError(
            "Tailscale target URL cannot include a path, query, or fragment."
        )
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Invalid Tailscale target port.") from exc
    if port is None or port < 1 or port > 65535:
        raise ValueError(
            "Tailscale target URL must specify a port between 1 and 65535."
        )
    return f"http://{host}:{port}", host, port


def _default_loopback_port_checker(
    host: str, port: int, timeout_s: float = 1.0
) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout_s):
            return True
    except OSError:
        return False


def _normalize_tailscale_url(raw: str | None) -> str | None:
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.strip().rstrip(".,);]")
    if not cleaned:
        return None
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not host:
        return None
    if host != "tailscale.com" and not host.endswith(".tailscale.com"):
        return None
    return cleaned


def _sanitize_proxy_target_for_display(raw: str) -> str:
    """
    Strips URL userinfo, query strings, and fragments from a Tailscale Serve proxy
    target before showing or persisting it in conflict messages.
    """
    cleaned = raw.strip()
    if not cleaned:
        return ""
    try:
        parts = urlsplit(cleaned)
    except ValueError:
        parts = None
    if parts is not None and parts.scheme and parts.netloc:
        has_userinfo = (
            parts.username is not None
            or parts.password is not None
            or "@" in parts.netloc
        )
        try:
            hostname = parts.hostname
            port = parts.port
        except ValueError:
            hostname = None
            port = None
        if hostname:
            host_part = f"[{hostname}]" if ":" in hostname else hostname
            host_port = f"{host_part}:{port}" if port is not None else host_part
        else:
            host_port = parts.netloc.rsplit("@", 1)[-1]
        prefix = "[REDACTED]@" if has_userinfo else ""
        return redact_secrets(f"{parts.scheme}://{prefix}{host_port}{parts.path}")
    fallback = re.sub(
        r"([A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+@",
        r"\1[REDACTED]@",
        cleaned,
    )
    fallback = re.split(r"[?#]", fallback, maxsplit=1)[0]
    return redact_secrets(fallback)


def parse_tailscale_serve(
    raw: str | None, dns_name: str | None, port: int
) -> dict[str, Any]:
    """What `tailscale serve status --json` says about port 443, seen from VPSAgent on `port`."""
    root_targets = (f"http://127.0.0.1:{port}", f"http://localhost:{port}")
    # Tailscale strips the /mcp mount prefix before forwarding, so an explicit /mcp
    # mount only reaches VPSAgent's /mcp endpoint when its upstream target keeps /mcp.
    mcp_targets = tuple(f"{target}/mcp" for target in root_targets)
    default_details: dict[str, Any] = {
        "serve_enabled": False,
        "serve_target": None,
        "serve_conflict": None,
        "serve_conflict_details": None,
        "root_matched": False,
        "mcp_conflict": None,
        "mcp_explicit_match": False,
        "funnel_active": False,
        "funnel_siblings": [],
    }
    if not (raw or "").strip():
        return default_details
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return default_details
    if not isinstance(data, dict):
        return default_details
    web = data.get("Web")
    allow_funnel = data.get("AllowFunnel")
    preferred_key = f"{dns_name}:443" if dns_name else None
    candidate_keys: list[str] = []
    if isinstance(web, dict):
        if preferred_key and preferred_key in web:
            candidate_keys.append(preferred_key)
        for key in web:
            if (
                isinstance(key, str)
                and key.endswith(":443")
                and key not in candidate_keys
            ):
                candidate_keys.append(key)

    funnel_active = False
    if isinstance(allow_funnel, dict):
        for fk, fv in allow_funnel.items():
            if bool(fv) is True and isinstance(fk, str) and (
                fk in candidate_keys or fk.endswith(":443")
            ):
                funnel_active = True
                break

    if not isinstance(web, dict) or not web:
        default_details["funnel_active"] = funnel_active
        return default_details

    other_proxy: str | None = None
    root_matched = False
    root_proxy: str | None = None
    mcp_conflict: str | None = None
    mcp_explicit_match = False
    any_handler_key: str | None = None
    funnel_siblings: list[str] = []
    for key in candidate_keys:
        entry = web.get(key)
        if not isinstance(entry, dict):
            continue
        handlers = entry.get("Handlers")
        if not isinstance(handlers, dict):
            continue
        if handlers and any_handler_key is None:
            any_handler_key = key
        root_handler = handlers.get("/")
        if isinstance(root_handler, dict):
            proxy = root_handler.get("Proxy")
            if isinstance(proxy, str) and proxy.strip():
                cleaned_proxy = proxy.strip()
                if cleaned_proxy.rstrip("/").lower() in root_targets:
                    root_matched = True
                    root_proxy = cleaned_proxy
                elif other_proxy is None:
                    other_proxy = _sanitize_proxy_target_for_display(cleaned_proxy)
            elif other_proxy is None:
                other_proxy = f"existing handler on {key}"
        mcp_handler = handlers.get("/mcp")
        if isinstance(mcp_handler, dict):
            mcp_proxy = mcp_handler.get("Proxy")
            if isinstance(mcp_proxy, str) and mcp_proxy.strip():
                cleaned_mcp = mcp_proxy.strip()
                if cleaned_mcp.lower() in mcp_targets:
                    mcp_explicit_match = True
                elif mcp_conflict is None:
                    mcp_conflict = (
                        f"/mcp -> {_sanitize_proxy_target_for_display(cleaned_mcp)}"
                    )
            elif mcp_conflict is None:
                mcp_conflict = f"/mcp on {key}"
        for path_key, handler_val in sorted(handlers.items()):
            if not isinstance(path_key, str) or path_key in ("/", "/mcp"):
                continue
            if isinstance(handler_val, dict):
                sib_proxy = handler_val.get("Proxy")
                if isinstance(sib_proxy, str) and sib_proxy.strip():
                    summary = (
                        f"{path_key} -> "
                        f"{_sanitize_proxy_target_for_display(sib_proxy)}"
                    )
                else:
                    summary = f"{path_key} on {key}"
            else:
                summary = f"{path_key} on {key}"
            if summary not in funnel_siblings:
                funnel_siblings.append(summary)

    root_display = (
        f"/ ({other_proxy})"
        if other_proxy is not None and other_proxy.startswith("existing handler on ")
        else (f"/ -> {other_proxy}" if other_proxy is not None else None)
    )
    serve_conflict_details: dict[str, Any] | None = None
    if funnel_active and funnel_siblings:
        parts = [f"public Funnel sibling routes ({', '.join(funnel_siblings)})"]
        if root_display is not None:
            parts.append(f"replaced root route ({root_display})")
        if mcp_conflict is not None:
            parts.append(f"removed /mcp route ({mcp_conflict})")
        funnel_conflict = "; ".join(parts)
        serve_enabled = False
        serve_target: str | None = funnel_conflict
        serve_conflict: str | None = funnel_conflict
        serve_conflict_details = {
            "funnelActive": True,
            "preservedFunnelSiblings": list(funnel_siblings),
            "replacedRootRoute": root_display,
            "removedMcpRoute": mcp_conflict,
        }
    elif other_proxy is not None and mcp_conflict is not None:
        both_conflict = f"{root_display}; {mcp_conflict}"
        serve_enabled = False
        serve_target = both_conflict
        serve_conflict = both_conflict
        serve_conflict_details = {
            "funnelActive": funnel_active,
            "preservedFunnelSiblings": [],
            "replacedRootRoute": root_display,
            "removedMcpRoute": mcp_conflict,
        }
    elif mcp_conflict is not None:
        serve_enabled = False
        serve_target = mcp_conflict
        serve_conflict = mcp_conflict
        serve_conflict_details = {
            "funnelActive": funnel_active,
            "preservedFunnelSiblings": [],
            "replacedRootRoute": None,
            "removedMcpRoute": mcp_conflict,
        }
    elif root_matched:
        if funnel_active:
            serve_enabled = False
            serve_target = root_proxy
            serve_conflict = None
        else:
            serve_enabled = True
            serve_target = root_proxy
            serve_conflict = None
    elif other_proxy is not None:
        serve_enabled = False
        serve_target = other_proxy
        serve_conflict = other_proxy
        serve_conflict_details = {
            "funnelActive": funnel_active,
            "preservedFunnelSiblings": [],
            "replacedRootRoute": root_display,
            "removedMcpRoute": None,
        }
    elif any_handler_key is not None:
        serve_enabled = False
        serve_target = f"tailscale-serve:{any_handler_key}"
        serve_conflict = f"existing handler on {any_handler_key}"
    else:
        serve_enabled = False
        serve_target = None
        serve_conflict = None

    return {
        "serve_enabled": serve_enabled,
        "serve_target": serve_target,
        "serve_conflict": serve_conflict,
        "serve_conflict_details": serve_conflict_details,
        "root_matched": root_matched,
        "mcp_conflict": mcp_conflict,
        "mcp_explicit_match": mcp_explicit_match,
        "funnel_active": funnel_active,
        "funnel_siblings": funnel_siblings,
    }


def print_tailscale_info() -> int:
    """
    Answers `--print-tailscale` for install.sh, one value per line: state, IP, DNS name,
    private address, conflict on port 443, and whether that port is public ("true"/"false").
    """

    def ask(*args: str) -> str:
        try:
            return subprocess.run(
                ["tailscale", *args, "--json"], capture_output=True, text=True, timeout=15, check=False
            ).stdout
        except (OSError, subprocess.SubprocessError):
            return ""

    try:
        status = json.loads(ask("status"))
    except json.JSONDecodeError:
        return 0
    if not isinstance(status, dict):
        return 0
    own = status.get("Self") if isinstance(status.get("Self"), dict) else {}
    dns_name = str(own.get("DNSName") or "").strip().rstrip(".").lower()
    addresses = []
    for item in own.get("TailscaleIPs") or status.get("TailscaleIPs") or []:
        try:
            addresses.append(ipaddress.ip_address(str(item).strip()))
        except ValueError:
            continue
    addresses.sort(key=lambda address: address.version)
    port = urlparse(DEFAULT_TAILSCALE_TARGET_URL).port or 3001
    serve = parse_tailscale_serve(ask("serve", "status"), dns_name or None, port)
    for value in (
        status.get("BackendState"),
        addresses[0] if addresses else "",
        dns_name,
        f"https://{dns_name}" if serve["serve_enabled"] and dns_name else "",
        serve["serve_conflict"],
        str(serve["funnel_active"]).lower(),
    ):
        print(" ".join(str(value or "").split()))
    return 0


DnsResolver = Callable[[str, int], list[str]]
# Active, state, error, and then the validity of a working certificate if it is known.
TlsChecker = Callable[[str, float], tuple[Any, ...]]
REBOOT_REQUIRED_FILE = "/var/run/reboot-required"


def _certificate_validity(cert: dict[str, Any] | None) -> dict[str, str | None]:
    def to_iso(name: str) -> str | None:
        try:
            seconds = ssl.cert_time_to_seconds(str((cert or {})[name]))
        except (KeyError, ValueError):
            return None
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))

    return {"issuedAt": to_iso("notBefore"), "expiresAt": to_iso("notAfter")}


def default_tls_checker(
    domain: str, timeout_s: float = 4.0
) -> tuple[Any, ...]:
    """
    Verifies a live TLS certificate handshake against `(domain, 443)` with full
    hostname verification. Returns `(https_active, tls_status, tls_error)`, and for a
    working certificate also `{"issuedAt": ..., "expiresAt": ...}`.
    """
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((domain, 443), timeout=timeout_s) as raw_sock:
            with ctx.wrap_socket(raw_sock, server_hostname=domain) as tls_sock:
                return True, "active", None, _certificate_validity(tls_sock.getpeercert())
    except ssl.SSLError as exc:
        return False, "failed", redact_secrets(f"TLS handshake failed: {exc}")
    except OSError as exc:
        return False, "pending", redact_secrets(f"HTTPS not reachable yet: {exc}")


class BridgeRequestError(Exception):
    def __init__(
        self,
        status_code: int,
        message: str,
        build_log_tail: list[str] | None = None,
    ) -> None:
        super().__init__(redact_secrets(message))
        self.status_code = status_code
        self.build_log_tail = [
            redact_secrets(line)[:MAX_LOG_LINE_CHARS]
            for line in (build_log_tail or [])
        ][-MAX_BUILD_LOG_LINES:]


def format_seconds(seconds: float) -> str:
    """"120s", or "0.4s" for a short remaining budget, which must not read as "0s"."""
    return f"{round(seconds, 2):g}s"


def redact_secrets(text: str) -> str:
    if not text:
        return ""
    if len(text) < 5:
        return text
    result = text
    if "PRIVATE KEY" in result:
        result = PEM_KEY_RE.sub("[REDACTED_PRIVATE_KEY]", result)
        result = TRUNCATED_PEM_KEY_RE.sub("[REDACTED_PRIVATE_KEY]", result)
    lower = result.lower()
    if "://" in result:
        if "@" in result:
            result = URL_CREDS_RE.sub(r"\1\2:[REDACTED]@", result)
        if "slack.com" in lower:
            result = SLACK_WEBHOOK_RE.sub(
                "https://hooks.slack.com/services/[REDACTED]", result
            )
        if "discord" in lower:
            result = DISCORD_WEBHOOK_RE.sub(
                "https://discord.com/api/webhooks/[REDACTED]", result
            )
    if "bearer" in lower or "basic" in lower:
        result = AUTH_HEADER_RE.sub(r"\1 [REDACTED]", result)
    if '"' in result and ":" in result:
        result = JSON_SECRET_RE.sub(r'"\1":"[REDACTED]"', result)
    if "=" in result or ":" in result:
        result = ENV_OR_YAML_SECRET_RE.sub(
            lambda m: f"{m.group(1)}{m.group(2)}{' ' if m.group(2) == ':' else ''}[REDACTED]",
            result,
        )
    if "eyJ" in result and "." in result:
        result = JWT_RE.sub("[REDACTED]", result)
    if "$2" in result:
        result = BCRYPT_HASH_RE.sub("[REDACTED]", result)
    if (
        "-" in result
        or "_" in result
        or ":" in result
        or "AIza" in result
        or "AKIA" in result
        or "ASIA" in result
    ):
        result = KNOWN_TOKEN_RE.sub("[REDACTED]", result)
    return result


def _scrub_secret_values(text: str, secret_values: list[str] | None = None) -> str:
    scrubbed = redact_secrets(text)
    if secret_values:
        for val in secret_values:
            if val:
                scrubbed = scrubbed.replace(val, "[REDACTED]")
    return scrubbed


# --- Live logs: "what is new since this cursor" ---------------------------------------------
# A cursor has one entry per container: its id, when it was started, the time of the last line
# that was read, and how many lines with exactly that time were read. Times are nanoseconds.
# It comes back from a client, so it is only compared with what Docker says and is never part
# of a Docker command.
LOG_CURSOR_RE = re.compile(
    r"1(?:\.[0-9a-f]{12}-[0-9]{1,19}-[0-9]{1,19}-[0-9]{1,6}){0,6}"
)
LOG_TIME_RE = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:[0-9]{2})(?: |$)"
)
MAX_LOG_CONTAINERS = 6
# A secret over several lines is hidden for at most this many lines. As many older lines are
# read along with every answer, so its start is always seen.
LOG_CONTEXT_LINES = 250
MAX_LOG_READ_BYTES = 4 * 1024 * 1024
# Docker cuts longer lines into parts of 16 KB and puts a time between them.
MAX_LOG_RECORD_BYTES = 16 * 1024
PEM_BEGIN_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
PEM_END_RE = re.compile(r"-----END [A-Z0-9 ]*PRIVATE KEY-----")
PEM_BODY_RE = re.compile(
    r"^\s*(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info):.*)\s*$|[A-Za-z0-9+/]{40,}"
)
OPEN_QUOTED_SECRET_RE = re.compile(
    r"(?:key|token|secret|password|passwd|pass|passphrase|credential|auth)[A-Za-z0-9_]{0,64}[\"']?\s*[:=]\s*([\"'])(?:(?!\1).)*$",
    re.IGNORECASE,
)


def _log_time_ns(text: str) -> int | None:
    """Nanoseconds of the time Docker puts before a line, or None when there is none."""
    match = LOG_TIME_RE.match(text)
    if match is None:
        return None
    seconds, fraction, zone = match.groups()
    try:
        moment = datetime.fromisoformat(seconds + ("+00:00" if zone == "Z" else zone))
    except ValueError:
        return None
    return max(0, int(moment.timestamp())) * 10**9 + int((fraction or "0").ljust(9, "0"))


def _redact_log_lines(lines: list[tuple[str, bool]]) -> list[str | None]:
    """
    Redacts lines of one container that belong together, given as (text, was cut off). A private
    key or quoted secret over several lines is hidden even when its end is not written yet, so
    it cannot slip through between two answers. None means: part of the secret in a line before.
    """
    out: list[str | None] = []
    hide_until: re.Pattern[str] | None = None
    hide_left = 0
    for index, (line, was_cut) in enumerate(lines):
        if hide_until is not None and hide_left > 0:
            hide_left -= 1
            if hide_until.search(line):
                hide_until = None
            out.append(None)
            continue
        hide_until = None
        text = PEM_KEY_RE.sub("[REDACTED_PRIVATE_KEY]", line)
        begin = PEM_BEGIN_RE.search(text)
        if begin is not None:
            # An error message can name this header too. Then no key follows it.
            after = [text[begin.end():], *(item[0] for item in lines[index + 1 : index + 6])]
            if (
                len(after) == 1
                or any(PEM_BODY_RE.search(item) for item in after)
                or any(PEM_END_RE.search(item[0]) for item in lines[index + 1 : index + 1 + LOG_CONTEXT_LINES])
            ):
                text = text[: begin.start()] + "[REDACTED_PRIVATE_KEY]"
                hide_until = None if was_cut else PEM_END_RE
        else:
            has_quote = '"' in text or "'" in text
            quoted = OPEN_QUOTED_SECRET_RE.search(text) if has_quote else None
            if quoted is not None:
                text = text[: quoted.start(1)] + "[REDACTED]"
                hide_until = None if was_cut else re.compile(quoted.group(1))
        hide_left = LOG_CONTEXT_LINES if hide_until is PEM_END_RE else 50
        text = redact_secrets(text)
        if was_cut:
            # The end may hold the first half of a secret.
            text = text[: max(0, len(text) - 4096)]
        out.append(text)
    return out


def validate_git_token(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Invalid GitHub access token format.")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if not GIT_TOKEN_PATTERN.match(trimmed):
        raise BridgeRequestError(400, "Invalid GitHub access token format.")
    return trimmed


def assert_github_host_for_token(repo_host: str, repo_port: int) -> None:
    if repo_host != "github.com" or repo_port != 443:
        raise BridgeRequestError(
            400,
            "GitHub access tokens can only be used with https://github.com repositories.",
        )


def validate_slug(raw: Any) -> str:
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'slug' must be a string.")
    if not SLUG_PATTERN.match(raw):
        raise BridgeRequestError(
            400,
            f'Invalid app slug "{raw}": must be 2-48 lowercase alphanumeric characters or hyphens.',
        )
    if raw in RESERVED_SLUGS:
        raise BridgeRequestError(400, f'Reserved app slug "{raw}" cannot be used.')
    return raw


def validate_domain(raw: Any) -> str:
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'domain' must be a string or null.")
    normalized = raw.strip().lower()
    if not DOMAIN_PATTERN.match(normalized):
        raise BridgeRequestError(400, f'Invalid domain name "{raw}".')
    try:
        ipaddress.ip_address(normalized)
        raise BridgeRequestError(400, "IP addresses cannot be used as domain names.")
    except ValueError:
        pass
    return normalized


def validate_extra_domains(raw: Any, main_domain: str | None) -> list[dict[str, Any]]:
    """Extra web addresses of an app. `redirect` sends visitors on to the main address."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise BridgeRequestError(400, "Field 'extraDomains' must be a list.")
    if raw and main_domain is None:
        raise BridgeRequestError(
            400, "A main web address is required before adding extra ones."
        )
    if len(raw) > MAX_EXTRA_DOMAINS:
        raise BridgeRequestError(
            400, f"An app cannot have more than {MAX_EXTRA_DOMAINS} extra web addresses."
        )
    seen = {main_domain}
    extras: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict) or not isinstance(item.get("redirect"), bool):
            raise BridgeRequestError(
                400, "Each extra address needs a 'domain' and a true or false 'redirect'."
            )
        domain = validate_domain(item.get("domain"))
        if domain in seen:
            raise BridgeRequestError(400, f'Duplicate web address "{domain}".')
        seen.add(domain)
        extras.append({"domain": domain, "redirect": item["redirect"]})
    return extras


def validate_email(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'acmeEmail' must be a string or null.")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if not EMAIL_PATTERN.match(trimmed):
        raise BridgeRequestError(400, f'Invalid email address "{raw}".')
    return trimmed


def validate_port(raw: Any) -> int:
    if not isinstance(raw, int) or isinstance(raw, bool) or raw < 1 or raw > 65535:
        raise BridgeRequestError(
            400, "Field 'internalPort' must be an integer between 1 and 65535."
        )
    return raw


def validate_tail(raw: Any) -> int:
    if raw is None:
        return 100
    if (
        not isinstance(raw, int)
        or isinstance(raw, bool)
        or raw < 1
        or raw > MAX_TAIL_LINES
    ):
        raise BridgeRequestError(
            400, f"Field 'tail' must be an integer between 1 and {MAX_TAIL_LINES}."
        )
    return raw


def validate_probe_path(raw: Any) -> str:
    if raw is None:
        return "/"
    if not isinstance(raw, str):
        raise BridgeRequestError(
            400, "Field 'probePath' must be a valid HTTP path starting with '/'."
        )
    if (
        not raw
        or any(ch.isspace() for ch in raw)
        or not PROBE_PATH_PATTERN.match(raw)
    ):
        raise BridgeRequestError(
            400, "Field 'probePath' must be a valid HTTP path starting with '/'."
        )
    return raw


def validate_build_args(raw: Any) -> dict[str, str]:
    """
    Validates optional public build-time Docker build arguments (`NEXT_PUBLIC_*`,
    `VITE_*`, etc.). Strictly rejects server secrets, forbidden keys, and control
    characters so secrets can never be baked into Docker image layer history.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise BridgeRequestError(400, "Field 'buildArgs' must be an object of key/value strings.")
    if len(raw) > MAX_BUILD_ARGS:
        raise BridgeRequestError(
            400, f"Too many buildArgs (max {MAX_BUILD_ARGS})."
        )
    out: dict[str, str] = {}
    total_bytes = 0
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise BridgeRequestError(
                400, "Each entry in 'buildArgs' must have a string key and string value."
            )
        if not ENV_KEY_PATTERN.match(k):
            raise BridgeRequestError(400, f'Invalid buildArg key "{k}".')
        if k in DISALLOWED_ENV_EXACT or any(
            k.startswith(prefix) for prefix in DISALLOWED_ENV_PREFIXES
        ):
            raise BridgeRequestError(
                400, f'Reserved environment variable "{k}" cannot be used as a buildArg.'
            )
        if not any(k.startswith(prefix) for prefix in BUILD_TIME_PUBLIC_ENV_PREFIXES):
            raise BridgeRequestError(
                400,
                f'Build argument "{k}" is not an allowed public build-time variable (must start with NEXT_PUBLIC_, VITE_, PUBLIC_, NUXT_PUBLIC_, REACT_APP_, EXPO_PUBLIC_, or GATSBY_).',
            )
        if "\0" in v or "\n" in v or "\r" in v:
            raise BridgeRequestError(
                400, f'Build argument "{k}" cannot contain null bytes or newlines.'
            )
        entry_bytes = len(f"{k}={v}\n".encode("utf-8"))
        if total_bytes + entry_bytes > MAX_BUILD_ARGS_BYTES:
            raise BridgeRequestError(
                400, f"Total 'buildArgs' size exceeds {MAX_BUILD_ARGS_BYTES} bytes."
            )
        total_bytes += entry_bytes
        out[k] = v
    return out


def validate_git_branch(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'gitBranch' must be a string or null.")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if (
        not GIT_BRANCH_PATTERN.match(trimmed)
        or trimmed.startswith("-")
        or trimmed.startswith("/")
        or trimmed.endswith("/")
        or trimmed.endswith(".lock")
        or ".." in trimmed
        or "//" in trimmed
        or "@{" in trimmed
    ):
        raise BridgeRequestError(400, f'Invalid Git branch name "{raw}".')
    return trimmed


ENV_SECRET_KEY_HINT_RE = re.compile(
    r"(?:key|token|secret|password|passwd|pass|passphrase|credential|auth|private|database_url|redis_url)",
    re.IGNORECASE,
)
EXPOSE_PORT_RE = re.compile(r"^\s*EXPOSE\s+(\d{1,5})(?:/tcp)?(?:\s|$)", re.IGNORECASE | re.MULTILINE)
MAX_INSPECT_FILE_BYTES = 256 * 1024
MAX_ENV_EXAMPLE_BYTES = 32 * 1024


def _derive_slug_and_name_from_repo_url(repo_url: str) -> tuple[str, str]:
    parsed = urlparse(repo_url)
    segments = [seg for seg in parsed.path.split("/") if seg]
    raw_repo = segments[-1] if segments else "github-app"
    if raw_repo.lower().endswith(".git"):
        raw_repo = raw_repo[:-4]
    cleaned = re.sub(r"[^a-z0-9]+", "-", raw_repo.lower()).strip("-")
    if len(cleaned) < 2:
        cleaned = f"{cleaned or 'my'}-app"
    slug = cleaned[:48].rstrip("-")
    if len(slug) < 2 or not SLUG_PATTERN.match(slug) or slug in RESERVED_SLUGS:
        base = re.sub(r"[^a-z0-9-]", "", slug)[:40].strip("-") or "repo"
        slug = f"{base}-app"
        if slug in RESERVED_SLUGS:
            slug = "github-app"
    words = [w for w in re.split(r"[-_.\s]+", raw_repo) if w]
    display_name = " ".join(w[:1].upper() + w[1:] for w in words)[:100] or "GitHub App"
    return slug, display_name


def _is_regular_file_inside(repo_root: str, rel_path: str) -> str | None:
    real_root = os.path.realpath(repo_root)
    current = real_root
    for part in rel_path.split("/"):
        current = os.path.join(current, part)
        if os.path.islink(current):
            return None
    if not os.path.isfile(current):
        return None
    real_target = os.path.realpath(current)
    if not real_target.startswith(real_root + os.sep):
        return None
    return real_target


def _safe_read_repo_text(repo_root: str, rel_path: str, max_bytes: int) -> str | None:
    target = _is_regular_file_inside(repo_root, rel_path)
    if target is None:
        return None
    try:
        return _read_regular_file_nofollow(target, max_bytes, rel_path)
    except BridgeRequestError:
        return None


def _extract_env_example_keys(repo_root: str) -> list[dict[str, Any]]:
    seen: set[str] = set()
    keys: list[dict[str, Any]] = []
    for candidate in (".env.example", ".env.sample", ".env.template", "env.example"):
        content = _safe_read_repo_text(repo_root, candidate, MAX_ENV_EXAMPLE_BYTES)
        if not content:
            continue
        for raw_line in content.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[len("export ") :].strip()
            if "=" not in line:
                continue
            key = line.split("=", 1)[0].strip()
            if not key or not ENV_KEY_PATTERN.match(key):
                continue
            if key in DISALLOWED_ENV_EXACT or any(
                key.startswith(prefix) for prefix in DISALLOWED_ENV_PREFIXES
            ):
                continue
            if key in seen:
                continue
            seen.add(key)
            keys.append(
                {
                    "key": key,
                    "isSecret": bool(ENV_SECRET_KEY_HINT_RE.search(key)),
                }
            )
            if len(keys) >= 60:
                return keys
    return keys


def _detect_dockerfile_exposed_port(dockerfile_text: str) -> int:
    match = EXPOSE_PORT_RE.search(dockerfile_text)
    if match:
        port = int(match.group(1))
        if 1 <= port <= 65535:
            return port
    return 8080


_LOCAL_ARCHIVE_RE = re.compile(
    r"\.(?:whl|tar\.gz|tgz|tar\.bz2|tar\.xz|zip)(?:$|[;#\s])", re.IGNORECASE
)
_URL_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")


def _token_references_local_path(token: str) -> bool:
    t = token.strip()
    if not t:
        return False
    low = t.lower()
    if "file:" in low:
        return True
    if t in (".", "..") or t.startswith(("./", "../", "/", "~/")):
        return True
    if "\\" in t:
        return True
    target = t.split("@", 1)[1].strip() if "@" in t else t
    target_low = target.lower()
    if (
        "file:" in target_low
        or target in (".", "..")
        or target.startswith(("./", "../", "/", "~/"))
    ):
        return True
    has_url_scheme = bool(_URL_SCHEME_RE.match(target))
    if "/" in target and not has_url_scheme:
        return True
    if _LOCAL_ARCHIVE_RE.search(target) and not has_url_scheme:
        return True
    return False


def _is_self_contained_requirements_txt(req_text: str) -> bool:
    """Return True only when requirements.txt has no local includes, constraints, editables, or path refs."""
    joined = re.sub(r"\\\r?\n", " ", req_text)
    for raw_line in joined.splitlines():
        cleaned = re.sub(r"(?:^|\s)#.*$", "", raw_line).strip()
        if not cleaned:
            continue
        try:
            tokens = shlex.split(cleaned)
        except ValueError:
            return False
        idx = 0
        while idx < len(tokens):
            tok = tokens[idx]
            low = tok.lower()
            if (
                tok == "-r"
                or tok.startswith("-r")
                or tok == "--requirement"
                or low.startswith("--requirement=")
                or tok == "-c"
                or tok.startswith("-c")
                or tok == "--constraint"
                or low.startswith("--constraint=")
                or tok == "-e"
                or tok.startswith("-e")
                or tok == "--editable"
                or low.startswith("--editable=")
            ):
                return False
            if tok in ("-f", "--find-links"):
                if idx + 1 >= len(tokens):
                    return False
                next_val = tokens[idx + 1]
                if not next_val.lower().startswith(("http://", "https://")):
                    return False
                idx += 2
                continue
            if low.startswith(("-f", "--find-links=")):
                val = tok.split("=", 1)[1] if "=" in tok else tok[2:]
                if not val.lower().startswith(("http://", "https://")):
                    return False
            if "=" in tok and tok.startswith("--"):
                _, opt_val = tok.split("=", 1)
                if _token_references_local_path(opt_val):
                    return False
            elif _token_references_local_path(tok):
                return False
            idx += 1
    return True


def _build_node_install_lines(
    pkg_manager: str,
    *,
    use_buildkit_cache: bool = True,
    repo_id: str | None = None,
) -> list[str]:
    suffix = f"-{repo_id}" if repo_id else ""
    if pkg_manager == "pnpm":
        mount = (
            f"--mount=type=cache,id=pnpm{suffix},target=/root/.local/share/pnpm/store "
            if use_buildkit_cache
            else ""
        )
        return [
            "RUN corepack enable",
            "COPY package.json pnpm-lock.yaml* ./",
            f"RUN {mount}pnpm install --frozen-lockfile || pnpm install",
        ]
    if pkg_manager == "yarn":
        mount = (
            f"--mount=type=cache,id=yarn{suffix},target=/usr/local/share/.cache/yarn "
            if use_buildkit_cache
            else ""
        )
        return [
            "RUN corepack enable",
            "COPY package.json yarn.lock* ./",
            f"RUN {mount}yarn install --frozen-lockfile || yarn install",
        ]
    if pkg_manager == "bun":
        # No shared cache: Bun does not check cached packages again, so one project could plant files
        # in another one's. The build needs the development packages, whatever NODE_ENV says.
        return [
            f"COPY --from=oven/bun:{_BUN_VERSIONS[0]}-alpine /usr/local/bin/bun /usr/local/bin/bun",
            "COPY package.json bun.lock* bun.lockb* ./",
            "RUN NODE_ENV=development bun install --frozen-lockfile || NODE_ENV=development bun install",
        ]
    mount = (
        f"--mount=type=cache,id=npm{suffix},target=/root/.npm "
        if use_buildkit_cache
        else ""
    )
    return [
        "COPY package.json package-lock.json* ./",
        f"RUN {mount}if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi",
    ]


def _inspect_cloned_repo(
    clone_dir: str,
    repo_url: str,
    resolved_branch: str | None,
    commit_sha: str | None,
    dockerfile_rel: str,
    build_arg_keys: list[str] | None = None,
    *,
    use_buildkit_cache: bool = True,
) -> dict[str, Any]:
    """
    Safely inspects a cloned public repository (strictly no symlink escapes, bounded reads,
    never extracts .env.example values) to detect its runtime, port, companion databases,
    required env key names, and optional auto-generated Locked-Apartment Dockerfile.
    """
    arg_lines = [
        f"ARG {k}"
        for k in sorted(set(build_arg_keys or []))
        if ENV_KEY_PATTERN.match(k)
        and any(k.startswith(prefix) for prefix in BUILD_TIME_PUBLIC_ENV_PREFIXES)
    ]
    suggested_slug, suggested_name = _derive_slug_and_name_from_repo_url(repo_url)
    env_example_keys = _extract_env_example_keys(clone_dir)
    env_key_names = {item["key"] for item in env_example_keys}
    notes: list[str] = []

    check_df_rel = "Dockerfile" if dockerfile_rel == "auto" else dockerfile_rel
    # Verify explicit dockerfile path does not escape via symlinks
    real_clone_dir = os.path.realpath(clone_dir)
    df_current = real_clone_dir
    for part in check_df_rel.split("/"):
        df_current = os.path.join(df_current, part)
        if os.path.islink(df_current):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: Dockerfile path "{check_df_rel}" contains a symlink.',
            )
    has_dockerfile = os.path.isfile(df_current) and os.path.realpath(
        df_current
    ).startswith(real_clone_dir + os.sep)

    # Gather dependency hints from package.json and Python files for companion suggestions
    pkg_text = _safe_read_repo_text(clone_dir, "package.json", MAX_INSPECT_FILE_BYTES)
    pkg_data: dict[str, Any] | None = None
    if pkg_text:
        try:
            loaded = json.loads(pkg_text)
            if isinstance(loaded, dict):
                pkg_data = loaded
        except json.JSONDecodeError:
            pkg_data = None

    deps: dict[str, Any] = {}
    scripts: dict[str, str] = {}
    if pkg_data is not None:
        for field in ("dependencies", "devDependencies"):
            val = pkg_data.get(field)
            if isinstance(val, dict):
                deps.update(val)
        raw_scripts = pkg_data.get("scripts")
        if isinstance(raw_scripts, dict):
            scripts = {
                str(k): str(v) for k, v in raw_scripts.items() if isinstance(v, str)
            }

    req_text = _safe_read_repo_text(clone_dir, "requirements.txt", MAX_INSPECT_FILE_BYTES) or ""
    pyproject_text = _safe_read_repo_text(clone_dir, "pyproject.toml", MAX_INSPECT_FILE_BYTES) or ""
    py_deps_lower = f"{req_text}\n{pyproject_text}".lower()

    suggested_companions: list[str] = []
    if (
        any(k in env_key_names or k.startswith("POSTGRES_") for k in ("DATABASE_URL",))
        or any(k.startswith("POSTGRES_") for k in env_key_names)
        or any(d in deps for d in ("pg", "postgres", "prisma", "@prisma/client", "drizzle-orm"))
        or any(p in py_deps_lower for p in ("psycopg", "asyncpg", "sqlalchemy", "sqlmodel"))
    ):
        suggested_companions.append("postgres")
    if (
        "REDIS_URL" in env_key_names
        or any(k.startswith("REDIS_") for k in env_key_names)
        or any(d in deps for d in ("redis", "ioredis", "bullmq"))
        or re.search(r"\bredis\b", py_deps_lower)
    ):
        suggested_companions.append("redis")

    if has_dockerfile:
        df_text = _safe_read_repo_text(clone_dir, check_df_rel, MAX_INSPECT_FILE_BYTES) or ""
        suggested_port = _detect_dockerfile_exposed_port(df_text)
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": True,
            "dockerfilePath": check_df_rel,
            "detectedRuntime": "dockerfile",
            "suggestedPort": suggested_port,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": f"Uses repository {check_df_rel} (port {suggested_port}).",
            "notes": notes,
            "generatedDockerfile": None,
        }

    # Auto-detect common runtimes when no Dockerfile exists
    if pkg_data is not None:
        if _is_regular_file_inside(clone_dir, "pnpm-lock.yaml"):
            pkg_manager = "pnpm"
            run_prefix = "pnpm"
        elif _is_regular_file_inside(clone_dir, "yarn.lock"):
            pkg_manager = "yarn"
            run_prefix = "yarn"
        elif (
            ("next" in deps or "vite" in deps)
            and not _is_regular_file_inside(clone_dir, "package-lock.json")
            and any(_is_regular_file_inside(clone_dir, lock) for lock in ("bun.lock", "bun.lockb"))
        ):
            pkg_manager = "bun"
            run_prefix = "bun run"
        else:
            pkg_manager = "npm"
            run_prefix = "npm run"

        repo_cache_id = hashlib.sha256(repo_url.encode("utf-8")).hexdigest()[:12]
        install_lines = _build_node_install_lines(
            pkg_manager, use_buildkit_cache=use_buildkit_cache, repo_id=repo_cache_id
        )

        if "next" in deps:
            build_cmd = f"{run_prefix} build" if "build" in scripts else "npx next build"
            start_cmd = (
                '["sh", "-c", "npx next start -H 0.0.0.0 -p ${PORT:-3000}"]'
                if pkg_manager in ("npm", "bun")
                else f'["sh", "-c", "{pkg_manager} exec next start -H 0.0.0.0 -p ${{PORT:-3000}}"]'
            )
            generated_df = "\n".join(
                [
                    "FROM node:22-alpine",
                    "WORKDIR /app",
                    "ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0",
                    *install_lines,
                    "COPY . .",
                    *arg_lines,
                    f"RUN {build_cmd} && rm -rf .next/cache",
                    "RUN chown -R node:node /app",
                    "USER node",
                    "EXPOSE 3000",
                    f"CMD {start_cmd}",
                    "",
                ]
            )
            notes.append(
                f"No Dockerfile found — auto-detected Next.js ({pkg_manager}) and generated a non-root Locked-Apartment build recipe."
            )
            return {
                "ok": True,
                "gitRepoUrl": repo_url,
                "resolvedBranch": resolved_branch,
                "commitSha": commit_sha,
                "hasDockerfile": False,
                "dockerfilePath": "auto",
                "detectedRuntime": "nextjs",
                "suggestedPort": 3000,
                "suggestedSlug": suggested_slug,
                "suggestedName": suggested_name,
                "envExampleKeys": env_example_keys,
                "suggestedCompanions": suggested_companions,
                "buildPlanSummary": f"Auto-detected Next.js ({pkg_manager}) — runs on port 3000.",
                "notes": notes,
                "generatedDockerfile": generated_df,
            }

        backend_deps = {
            "express",
            "fastify",
            "hono",
            "@nestjs/core",
            "koa",
            "nuxt",
            "astro",
            "@sveltejs/kit",
        }
        start_script = scripts.get("start", "")
        has_server_start = bool(
            re.search(r"\b(node|tsx|ts-node|bun|fastify|nest)\b", start_script)
        )
        if (
            "vite" in deps
            and "build" in scripts
            and not any(d in deps for d in backend_deps)
            and not has_server_start
        ):
            build_cmd = f"{run_prefix} build"
            generated_df = "\n".join(
                [
                    "FROM node:22-alpine AS builder",
                    "WORKDIR /app",
                    *install_lines,
                    "COPY . .",
                    *arg_lines,
                    f"RUN {build_cmd}",
                    "",
                    "FROM nginxinc/nginx-unprivileged:alpine",
                    "COPY --from=builder /app/dist /usr/share/nginx/html",
                    r'RUN printf "server {\n  listen 8080;\n  server_name _;\n  root /usr/share/nginx/html;\n  index index.html;\n  sendfile on;\n  etag on;\n  location /assets/ {\n    add_header Cache-Control \"public, max-age=31536000, immutable\" always;\n    try_files \$uri =404;\n  }\n  location = /index.html {\n    add_header Cache-Control \"no-cache\" always;\n  }\n  location / {\n    try_files \$uri \$uri/ /index.html;\n  }\n}\n" > /etc/nginx/conf.d/default.conf',
                    "USER 101",
                    "EXPOSE 8080",
                    "",
                ]
            )
            notes.append(
                f"No Dockerfile found — auto-detected Vite web app ({pkg_manager}) and packaged it with an unprivileged static web server."
            )
            return {
                "ok": True,
                "gitRepoUrl": repo_url,
                "resolvedBranch": resolved_branch,
                "commitSha": commit_sha,
                "hasDockerfile": False,
                "dockerfilePath": "auto",
                "detectedRuntime": "vite-static",
                "suggestedPort": 8080,
                "suggestedSlug": suggested_slug,
                "suggestedName": suggested_name,
                "envExampleKeys": env_example_keys,
                "suggestedCompanions": suggested_companions,
                "buildPlanSummary": f"Auto-detected Vite frontend ({pkg_manager}) — builds dist/ and serves on port 8080.",
                "notes": notes,
                "generatedDockerfile": generated_df,
            }

        has_build = "build" in scripts
        if "start" in scripts:
            start_cmd = (
                '["pnpm", "start"]'
                if pkg_manager == "pnpm"
                else '["yarn", "start"]'
                if pkg_manager == "yarn"
                else '["npm", "start"]'
            )
        elif _is_regular_file_inside(clone_dir, "server.js"):
            start_cmd = '["node", "server.js"]'
        elif _is_regular_file_inside(clone_dir, "index.js"):
            start_cmd = '["node", "index.js"]'
        else:
            start_cmd = '["npm", "start"]'

        node_lines = [
            "FROM node:22-alpine",
            "WORKDIR /app",
            "ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0",
            *install_lines,
            "COPY . .",
        ]
        if has_build:
            node_lines.extend(arg_lines)
            node_lines.append(f"RUN {run_prefix} build")
        node_lines.extend(
            [
                "RUN chown -R node:node /app",
                "USER node",
                "EXPOSE 3000",
                f"CMD {start_cmd}",
                "",
            ]
        )
        notes.append(
            f"No Dockerfile found — auto-detected Node.js ({pkg_manager}) and generated a non-root Locked-Apartment build recipe."
        )
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": False,
            "dockerfilePath": "auto",
            "detectedRuntime": "node",
            "suggestedPort": 3000,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": f"Auto-detected Node.js ({pkg_manager}) — runs on port 3000.",
            "notes": notes,
            "generatedDockerfile": "\n".join(node_lines),
        }

    if req_text or pyproject_text:
        has_main = _is_regular_file_inside(clone_dir, "main.py") is not None
        has_app = _is_regular_file_inside(clone_dir, "app.py") is not None
        has_wsgi = _is_regular_file_inside(clone_dir, "wsgi.py") is not None
        if ("fastapi" in py_deps_lower or "uvicorn" in py_deps_lower) and (
            has_main or has_app
        ):
            mod = "main" if has_main else "app"
            py_cmd = f'["python", "-m", "uvicorn", "{mod}:app", "--host", "0.0.0.0", "--port", "8000"]'
            py_desc = f"FastAPI / Uvicorn ({mod}:app)"
        elif "gunicorn" in py_deps_lower and (has_wsgi or has_app or has_main):
            mod = "wsgi" if has_wsgi else ("app" if has_app else "main")
            py_cmd = f'["python", "-m", "gunicorn", "--bind", "0.0.0.0:8000", "{mod}:app"]'
            py_desc = f"Gunicorn ({mod}:app)"
        elif "flask" in py_deps_lower and (has_app or has_main):
            mod = "app" if has_app else "main"
            py_cmd = f'["python", "-m", "flask", "--app", "{mod}", "run", "--host", "0.0.0.0", "--port", "8000"]'
            py_desc = f"Flask ({mod}.py)"
        elif has_main:
            py_cmd = '["python", "main.py"]'
            py_desc = "Python (main.py)"
        elif has_app:
            py_cmd = '["python", "app.py"]'
            py_desc = "Python (app.py)"
        else:
            py_cmd = '["python", "-m", "http.server", "8000"]'
            py_desc = "Python"

        py_lines = [
            "FROM python:3.12-slim",
            "WORKDIR /app",
            "ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT=8000",
            "RUN useradd --create-home --uid 10001 appuser",
        ]
        py_cache_id = hashlib.sha256(repo_url.encode("utf-8")).hexdigest()[:12]
        pip_mount = (
            f"--mount=type=cache,id=pip-{py_cache_id},target=/root/.cache/pip "
            if use_buildkit_cache
            else ""
        )
        if req_text:
            if _is_self_contained_requirements_txt(req_text):
                py_lines.extend(
                    [
                        "COPY requirements.txt ./",
                        f"RUN {pip_mount}pip install -r requirements.txt",
                        "COPY . .",
                    ]
                )
            else:
                py_lines.extend(
                    [
                        "COPY . .",
                        f"RUN {pip_mount}pip install -r requirements.txt",
                    ]
                )
        elif pyproject_text:
            py_lines.extend(
                [
                    "COPY . .",
                    f"RUN {pip_mount}pip install .",
                ]
            )
        else:
            py_lines.append("COPY . .")
        py_lines.extend(
            [
                "RUN chown -R appuser:appuser /app",
                "USER appuser",
                "EXPOSE 8000",
                f"CMD {py_cmd}",
                "",
            ]
        )
        notes.append(
            f"No Dockerfile found — auto-detected {py_desc} and generated a non-root Locked-Apartment build recipe."
        )
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": False,
            "dockerfilePath": "auto",
            "detectedRuntime": "python",
            "suggestedPort": 8000,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": f"Auto-detected {py_desc} — runs on port 8000.",
            "notes": notes,
            "generatedDockerfile": "\n".join(py_lines),
        }

    if _is_regular_file_inside(clone_dir, "index.html"):
        generated_df = "\n".join(
            [
                "FROM nginxinc/nginx-unprivileged:alpine",
                "COPY . /usr/share/nginx/html",
                "RUN printf '%s\\n' 'server {' '  listen 8080;' '  server_name _;' '  root /usr/share/nginx/html;' '  index index.html;' '  sendfile on;' '  etag on;' '  location ~ (^/\\.(?!well-known(/|$))|.+/\\.) {' '    deny all;' '    return 404;' '  }' '  location ~* \\.(?:css|js|svg|png|jpg|jpeg|webp|avif|woff2|ico)$ {' '    add_header Cache-Control \"public, max-age=604800\" always;' '    try_files $uri =404;' '  }' '  location / {' '    try_files $uri $uri/ =404;' '  }' '}' > /etc/nginx/conf.d/default.conf",
                "USER 101",
                "EXPOSE 8080",
                "",
            ]
        )
        notes.append(
            "No Dockerfile found — auto-detected static HTML site (index.html) and packaged it with an unprivileged web server (hidden dotfiles and repo metadata excluded)."
        )
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": False,
            "dockerfilePath": "auto",
            "detectedRuntime": "static",
            "suggestedPort": 8080,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": "Auto-detected static website (index.html) — serves on port 8080.",
            "notes": notes,
            "generatedDockerfile": generated_df,
        }

    notes.append(
        "No Dockerfile found and no Node.js (package.json), Python (requirements.txt/pyproject.toml), Go (go.mod), Rust (Cargo.toml), PHP (index.php/composer.json), Ruby (Gemfile), Bun (bun.lock), Deno (deno.json), or static (index.html) project was detected. Add a Dockerfile to this repository to deploy it."
    )
    return {
        "ok": True,
        "gitRepoUrl": repo_url,
        "resolvedBranch": resolved_branch,
        "commitSha": commit_sha,
        "hasDockerfile": False,
        "dockerfilePath": check_df_rel,
        "detectedRuntime": "unknown",
        "suggestedPort": 8080,
        "suggestedSlug": suggested_slug,
        "suggestedName": suggested_name,
        "envExampleKeys": env_example_keys,
        "suggestedCompanions": suggested_companions,
        "buildPlanSummary": "Could not auto-detect project type — a Dockerfile is required.",
        "notes": notes,
        "generatedDockerfile": None,
    }


# ---------------------------------------------------------------------------
# More kinds of projects without a Dockerfile: Go, Rust, PHP, Ruby, Bun and Deno
#
# _PROJECT_KINDS at the end has one row per kind: its file, its reader and its recipe.
# Everything in a repository is hostile. Only the files picked by _project_files() are read,
# within size limits, and text from them reaches a recipe only as a plain name (_word).
# Patterns run over hostile text, so none of them may backtrack over line breaks.
# ---------------------------------------------------------------------------
MAX_PROJECT_FILES = 400
MAX_PROJECT_BYTES = 8 * 1024 * 1024
MAX_LOCK_FILE_BYTES = 4 * 1024 * 1024
APP_USER = "1000:1000"  # owns the kept folder /app/data, which the control API creates

_PROJECT_FILES = frozenset(
    "package.json package-lock.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb .bun-version "
    "server.js index.js deno.json deno.jsonc deno.lock .dvmrc go.mod go.sum vendor/modules.txt "
    "Cargo.toml Cargo.lock Trunk.toml Dioxus.toml rust-toolchain rust-toolchain.toml "
    "composer.json composer.lock artisan bin/console Gemfile Gemfile.lock .ruby-version "
    "config.ru config/application.rb config/database.yml config/credentials.yml.enc "
    "app.rb main.rb server.rb Procfile .env.example".split()
)
_PROJECT_FILE_RE = re.compile(
    r"(?:public/|web/|webroot/)?index\.php"
    r"|(?:src/)?(?:index|main|server|app|mod)\.(?:[jt]sx?|mjs)"
    r"|(?:[\w-][\w.-]*/){0,5}[\w-][\w.-]*\.(?:go|rs)"
    r"|(?:[\w-][\w.-]*/){1,4}(?:Cargo\.toml|go\.mod)",
    re.ASCII,
)
_PROJECT_SKIP_RE = re.compile(
    r"(?:^|/)(?:node_modules|vendor|target|testdata|tests?|benches|examples?|fuzz|third_party)/.*\.(?:go|rs|toml|mod)$"
    r"|_test\.go$"
)
_WORD_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*")


class _NotUnderstood(Exception):
    """A known kind of project that cannot be built as it is. The text says what to add."""


def _project_files(names: Any) -> list[str]:
    """The files that matter here. `inspect_git` and `build_git` must see the same ones."""
    found = {
        name
        for name in names
        if len(name) <= 200
        and (
            name in _PROJECT_FILES
            or (_PROJECT_FILE_RE.fullmatch(name) and not _PROJECT_SKIP_RE.search(name))
        )
    }
    return sorted(found, key=lambda name: (name.count("/"), name))[:MAX_PROJECT_FILES]


def _word(raw: str) -> str:
    if len(raw) > 128 or ".." in raw or not _WORD_RE.fullmatch(raw):
        raise _NotUnderstood(
            "A program or folder name in this project has unusual characters. Use only letters, "
            "numbers, dots, dashes and underscores, or add a Dockerfile."
        )
    return raw


class _Project:
    """One cloned repository, and what its recipe needs from this server."""

    def __init__(self, root: str, repo_url: str, arg_lines: list[str], cached: bool) -> None:
        names: list[str] = []
        dirs_seen = 0
        for folder, dirs, files in os.walk(root):  # never follows links
            dirs_seen += 1
            if dirs_seen > 50_000:
                break
            rel = os.path.relpath(folder, root)
            prefix = "" if rel == "." else rel.replace(os.sep, "/") + "/"
            dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
            if prefix.count("/") >= 5:
                dirs[:] = []
            names.extend(prefix + name for name in files)
            if len(names) > 200_000:
                break
        self.root, self.arg_lines, self.cached = root, arg_lines, cached
        self.files = _project_files(names)
        self.bytes_left = MAX_PROJECT_BYTES
        self.jobs = 2 if cached else 1  # the classic builder is the one with a memory limit
        self.repo_id = hashlib.sha256(repo_url.encode("utf-8")).hexdigest()[:12]
        self.package = self.json("package.json")
        self.scripts = self.table(self.package, "scripts")
        self.deps = {**self.table(self.package, "dependencies"), **self.table(self.package, "devDependencies")}

    def has(self, *names: str) -> bool:
        return any(n in self.files and _is_regular_file_inside(self.root, n) for n in names)

    def text(self, name: str, max_bytes: int = MAX_INSPECT_FILE_BYTES) -> str:
        if name not in self.files or self.bytes_left <= 0:
            return ""
        content = _safe_read_repo_text(self.root, name, min(max_bytes, self.bytes_left)) or ""
        self.bytes_left -= len(content)
        return content

    def json(self, name: str, max_bytes: int = MAX_INSPECT_FILE_BYTES) -> dict[str, Any]:
        text = self.text(name, max_bytes)
        if name.startswith("deno.json"):  # may have comments and trailing commas
            quoted = r'("(?:\\.|[^"\\])*"?)'  # an unfinished one ends the search at once
            text = re.sub(quoted + r"|//[^\n]*|/\*(?:[^*]|\*(?!/))*(?:\*/)?", lambda m: m[1] or " ", text, flags=re.DOTALL)
            text = re.sub(quoted + r"|,(?=\s{0,200}[}\]])", lambda m: m[1] or "", text, flags=re.DOTALL)
        try:
            loaded = json.loads(text)
        except (ValueError, RecursionError):
            return {}
        return loaded if isinstance(loaded, dict) else {}

    @staticmethod
    def table(parent: dict[str, Any], key: str) -> dict[str, str]:
        raw = parent.get(key)
        return {k: v for k, v in raw.items() if isinstance(v, str)} if isinstance(raw, dict) else {}

    def cache(self, name: str, target: str) -> str:
        """A build cache of this repository only, so no project can plant files in another one's."""
        if not self.cached:
            return ""
        return f"--mount=type=cache,id={name}-{self.repo_id},target={target},sharing=locked "


def _version_fits(rule: str, version: str) -> bool:
    """Compares "8.4" with a rule such as "^8.2 || ~7.4". Parts it cannot read do not count."""
    have = tuple(int(n) for n in version.split("."))
    rule = re.sub(r"([<>=~^!])[ \t]+", r"\1", rule[:300])
    rule = re.sub(r"([\d.*]+)[ \t]+-[ \t]+([\d.*]+)", r">=\1 <=\2", rule)

    def part_fits(part: str) -> bool:
        m = re.fullmatch(r"(~>|[<>=!]=|[<>=~^])?v?(\d{1,4})(?:\.(\d{1,4}|[*x]))?(\.[\d*x]+)?(?:[.@-].*)?", part)
        if not m or m[1] == "!=":
            return True
        op, minor_given = m[1] or "==", bool(m[3] and m[3].isdigit())
        want = (int(m[2]), int(m[3]) if minor_given else 0)
        if op == "<":
            return have <= want if m[4] and m[4] != ".0" else have < want
        if op == ">":
            return have >= want if m[4] else have > want if minor_given else have[0] > want[0]
        if op == "<=":
            return have <= want if minor_given else have[0] <= want[0]
        if op == ">=":
            return have >= want
        if op == "^" or (op in ("~", "~>") and not m[4]):
            return have[0] == want[0] and have >= want
        return have == want if minor_given else have[0] == want[0]

    return any(
        all(part_fits(part) for part in re.split(r"[,\s]+", option.strip()) if part)
        for option in re.split(r"\|\|?", rule)
    )


def _choose_version(what: str, rules: list[str], accepted: tuple[str, ...]) -> str:
    """The first accepted version that fits every rule. `accepted` starts with the best default."""
    for version in accepted:
        if all(_version_fits(rule, version) for rule in rules):
            return version
    asked = next((r for r in rules if not any(_version_fits(r, v) for v in accepted)), rules[0]).strip()[:40]
    if not re.fullmatch(r"[\w .,^~<>=|*!-]+", asked, re.ASCII):
        asked = "another version"
    raise _NotUnderstood(
        f"This project asks for {what} {asked}. Supported versions: {', '.join(sorted(accepted))}. "
        "Change the version the project asks for, or add a Dockerfile."
    )


def _at_least(asked: str) -> list[str]:
    """Go and Bun run projects written for an older version of the same major number."""
    m = re.match(r"v?(\d{1,3})\.(\d{1,4})", asked)
    return [f"^{m[1]}.{m[2]}"] if m else []


def _pick_program(project: _Project, what: str, programs: list[str], own_name: str) -> str:
    names = {path: path.rsplit("/", 1)[-1] for path in programs}
    if len(programs) == 1:
        return programs[0]
    procfile = re.search(r"^web:[ \t]*(\S{1,200})", project.text("Procfile"), re.MULTILINE)
    if procfile:
        named = [p for p in programs if names[p] == procfile[1].rsplit("/", 1)[-1]]
        if len(named) == 1:
            return named[0]
    usual = [p for p in programs if names[p] in (own_name, "server", "api", "web", "app", "http", "backend")]
    if len(usual) == 1:
        return usual[0]
    shown = [n for n in dict.fromkeys(names[p] for p in usual + programs) if len(n) <= 64 and _WORD_RE.fullmatch(n)][:5]
    raise _NotUnderstood(
        f"This {what} project has several programs ({', '.join(shown) or 'with unusual names'}). "
        f'Add a file named "Procfile" with the line "web: {(shown or ["name"])[0]}" to say which one '
        "answers visitors, or add a Dockerfile."
    )


_NOT_WEB_PORTS = frozenset({3306, 4317, 4318, 5432, 5672, 6379, 9092, 9200, 11211, 27017})
_READS_PORT_RE = re.compile(r"""["'.]PORT\b""")
_READS_SETTINGS_RE = re.compile(r"\bgetenv\b|\benv::var|\benv!|\.env\b|\bflag\.|\bviper\b|\bclap\b|\bfigment\b|\bconfig::", re.IGNORECASE)
_ADDRESS_RE = re.compile(
    r"""["'](?P<host>0\.0\.0\.0|127\.0\.0\.1|localhost|\[::1?\])?:(?P<port>\d{2,5})["']"""
    r"""|["'](?P<host2>0\.0\.0\.0|127\.0\.0\.1|localhost)["'][ ]?,[ ]?(?P<port2>\d{2,5})\b"""
    r"""|\[(?P<host3>127|0),[ ]?0,[ ]?0,[ ]?[01]\][ ]?,[ ]?(?P<port3>\d{2,5})\b"""
    r"""|\bport[ ]?[:=][ ]?(?P<port4>\d{2,5})\b|\.listen\([ ]?(?P<port5>\d{2,5})\b"""
)


def _find_port(sources: list[str], default: int) -> tuple[int, list[str]]:
    """The port a program listens on. `sources` starts with the files of the program itself."""
    text = "\n".join(sources)
    if _READS_PORT_RE.search(text):
        return default, []
    public: list[int] = []
    private: list[int] = []
    for m in _ADDRESS_RE.finditer(text):
        port = int(m["port"] or m["port2"] or m["port3"] or m["port4"] or m["port5"])
        host = m["host"] or m["host2"] or m["host3"] or ""
        if port <= 65535 and port not in _NOT_WEB_PORTS:
            (private if host in ("127.0.0.1", "localhost", "[::1]", "127") else public).append(port)
    reads_settings = bool(_READS_SETTINGS_RE.search(text))
    if public:
        port = public[0]
    elif private and not reads_settings:
        raise _NotUnderstood(
            f"This program listens on 127.0.0.1 (port {private[0]}), so nothing outside of it can reach "
            "it. Let it listen on 0.0.0.0 and on the port in the variable PORT, then try again."
        )
    elif private:
        return private[0] if private[0] > 1024 else default, [
            "The program seems to listen on 127.0.0.1 unless a variable says otherwise. Set that variable "
            "to 0.0.0.0, or visitors cannot reach it."
        ]
    else:
        return default, [
            f"It is not clear which port the program uses. VPSAgent assumes {default} and also passes it "
            "in the variable PORT. Set the port yourself if it is another one."
        ]
    if port <= 1024 and not reads_settings:
        raise _NotUnderstood(
            f"This program listens on port {port}. Apps here need a port above 1024. Let it use the port "
            "in the variable PORT, then try again."
        )
    return port if port > 1024 else default, []


def _apt(*packages: str) -> str:
    if not packages:
        return ""
    return (
        "RUN apt-get update && apt-get install -y --no-install-recommends "
        f"{' '.join(dict.fromkeys(packages))} && rm -rf /var/lib/apt/lists/*"
    )


def _asset_steps(project: _Project) -> tuple[list[str], list[str], str]:
    """Node.js next to PHP or Ruby, for projects whose web files are built with it."""
    manager = next(
        (
            name
            for name, lock in (("npm", "package-lock.json"), ("pnpm", "pnpm-lock.yaml"), ("yarn", "yarn.lock"), ("bun", "bun.lock"), ("bun", "bun.lockb"))
            if project.has(lock)
        ),
        "npm",
    )
    tools = [f"COPY --from=node:22-trixie-slim {path} {path}" for path in ("/usr/local/bin/", "/usr/local/lib/node_modules/", "/opt/")]
    install = _build_node_install_lines(manager, use_buildkit_cache=project.cached)
    if manager == "bun":
        tools.append(f"COPY --from=oven/bun:{_BUN_VERSIONS[0]}-slim /usr/local/bin/bun /usr/local/bin/bun")
    return tools, [line for line in install if line.startswith("RUN ")], f"RUN {manager} run build"


# Go: any 1.x compiler builds older projects, and it downloads a newer one itself when asked.
_GO_VERSIONS = ("1.26", "1.27")
_GO_NEEDS_C = ("github.com/mattn/go-sqlite3", "github.com/marcboeker/go-duckdb", "github.com/duckdb/duckdb-go", "github.com/chai2010/webp")


def _read_go(project: _Project) -> dict[str, Any]:
    mod = project.text("go.mod")
    if re.search(r"=>[ \t]*\.\./", mod):
        raise _NotUnderstood("This Go project uses a module from outside of its repository (../). Put it inside, or add a Dockerfile.")
    vendored = project.has("vendor/modules.txt")
    if not vendored and not project.has("go.sum") and re.search(r"^(?:require)?[ \t]*[\w.-]+/\S+[ \t]+v\d", mod, re.MULTILINE):
        raise _NotUnderstood('The file go.sum is missing. Run "go mod tidy", add go.sum to the repository, and try again.')
    nested = tuple(n[: -len("go.mod")] for n in project.files if n.endswith("/go.mod"))
    sources: dict[str, list[str]] = {}
    programs: list[str] = []
    for name in project.files:
        if not name.endswith(".go") or name.startswith(nested or ("\0",)):
            continue
        folder = name.rpartition("/")[0]
        text = project.text(name)
        sources.setdefault(folder, []).append(text)
        if (
            folder not in programs
            and re.search(r"^package[ \t]+main\b", text, re.MULTILINE)
            and re.search(r"^func[ \t]+main\(", text, re.MULTILINE)
            and not re.search(r"^//(?:go:build| \+build)[ \t]+ignore\b", text, re.MULTILINE)
        ):
            programs.append(folder)
    if not programs:
        raise _NotUnderstood("This Go project has no program to start. VPSAgent looks for main.go in the main folder or in cmd/<name>/.")
    own_name = re.sub(r"/v\d+$", "", (re.search(r"^module[ \t]+(\S{1,200})", mod, re.MULTILINE) or [""] * 2)[1])
    folder = "" if "" in programs else _pick_program(project, "Go", programs, own_name.rsplit("/", 1)[-1])
    port, notes = _find_port(sources[folder] + [t for f, texts in sources.items() if f not in programs for t in texts], 8080)
    asked = re.search(r"^go[ \t]+(\d+\.\d+)", mod, re.MULTILINE)
    needs_c = any(name in mod for name in _GO_NEEDS_C)
    newest = _GO_VERSIONS[-1]
    version = next((v for v in _GO_VERSIONS if not asked or _version_fits(f">={asked[1]}", v)), newest)
    if project.package:
        notes.append("Web files that are built with package.json are not built here. Keep the finished files in the repository, or add a Dockerfile.")
    mount = project.cache("go-modules", "/go/pkg/mod")
    failed = "echo 'Some Go modules could not be downloaded. Private modules are not supported.'; exit 1"
    return {
        "label": f"Go {version}",
        "port": port,
        "notes": [*notes, "Private Go modules cannot be downloaded."],
        "hints": mod,
        "VERSION": f"{version}-trixie" if needs_c else f"{version}-alpine",
        "CGO": "1" if needs_c else "0",
        "FIRST": "" if vendored or re.search(r"=>[ \t]*\./", mod) else f"COPY go.mod go.sum* ./\nRUN {mount}go mod download || {{ {failed}; }}",
        "BUILD": f"{mount}{project.cache('go-build', '/root/.cache/go-build')}go build -p {project.jobs}",
        "PACKAGE": f"./{_word(folder)}" if folder else ".",
        "FINAL": "debian:trixie-slim" if needs_c else "alpine:3.25",
        "SYSTEM": _apt("ca-certificates", "tzdata") if needs_c else "RUN apk add --no-cache ca-certificates tzdata",
    }


_GO_RECIPE = """
FROM golang:@VERSION@ AS builder
WORKDIR /src
ENV CGO_ENABLED=@CGO@ GOTOOLCHAIN=auto GOPROXY=https://proxy.golang.org
@FIRST@
COPY . .
RUN @BUILD@ -trimpath -buildvcs=false -ldflags="-s -w" -o /out/app @PACKAGE@ && find . -type f -name '*.go' -delete

FROM @FINAL@
@SYSTEM@
WORKDIR /app
ENV PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder /out/app /usr/local/bin/app
COPY --from=builder --chown=@USER@ /src /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD ["/usr/local/bin/app"]
"""

# Rust: crates that need a system library -> (to build with, to run with).
_RUST_LIBRARIES = {
    "openssl-sys": (("pkg-config", "libssl-dev"), ("libssl3t64",)),
    "pq-sys": (("pkg-config", "libpq-dev"), ("libpq5",)),
    "mysqlclient-sys": (("pkg-config", "default-libmysqlclient-dev"), ("libmariadb3",)),
    "libsqlite3-sys": (("pkg-config", "libsqlite3-dev"), ("libsqlite3-0",)),
    "prost-build": (("protobuf-compiler",), ()),
}


def _toml_tables(text: str) -> list[tuple[str, dict[str, str]]]:
    """Table names and their one-line text values, which is all that is needed from Cargo.toml."""
    tables: list[tuple[str, dict[str, str]]] = [("", {})]
    for line in text.splitlines():
        header = re.match(r"[ \t]*(\[\[?[\w.\"' -]{1,100}\]\]?)[ \t]*(?:#|$)", line)
        if header:
            tables.append((header[1].replace(" ", ""), {}))
            continue
        pair = re.match(r"[ \t]*([\w-]{1,64})[ \t]*=[ \t]*[\"']([^\"'\\]{0,200})[\"']", line)
        if pair:
            tables[-1][1].setdefault(pair[1], pair[2])
    return tables


def _read_rust(project: _Project) -> dict[str, Any]:
    root = _toml_tables(project.text("Cargo.toml"))
    manifests = ["Cargo.toml"]
    if any(name.startswith("[workspace") for name, _ in root):
        manifests += [n for n in project.files if n.endswith("/Cargo.toml")]
    folders: dict[str, str] = {}
    texts: list[str] = []
    own_name = ""
    for manifest in manifests:
        folder = manifest[: -len("Cargo.toml")]
        text = project.text(manifest)
        texts.append(text)
        tables = _toml_tables(text)
        package = next((values for name, values in tables if name == "[package]"), {})
        if "name" not in package:
            continue
        own_name = own_name or package["name"]
        declared = {v["name"]: v.get("path", "") for name, v in tables if name == "[[bin]]" and "name" in v}
        found = list(declared)
        if project.has(f"{folder}src/main.rs") and "src/main.rs" not in declared.values():
            found = [package["name"]]
        elif "src/main.rs" in declared.values():
            found = [n for n, path in declared.items() if path == "src/main.rs"]
        elif not declared:
            found = [
                m[1]
                for n in project.files
                if n.startswith(f"{folder}src/bin/")
                and (m := re.fullmatch(r"([^/]+)(?:\.rs|/main\.rs)", n[len(f"{folder}src/bin/") :]))
            ]
        for program in [package["default-run"]] if "default-run" in package else found:
            if "/" in package["name"] or "/" in program:
                raise _NotUnderstood(
                    "A name in Cargo.toml has unusual characters. Use only letters, "
                    "numbers, dots, dashes and underscores, or add a Dockerfile."
                )
            folders[f"{package['name']}/{program}"] = folder
    if not folders:
        raise _NotUnderstood("This Rust project has no program to start, only a library. Add src/main.rs or a [[bin]] entry in Cargo.toml.")
    chosen = _pick_program(project, "Rust", list(folders), own_name)
    package_name, program = chosen.split("/", 1)
    folder = folders[chosen]
    if project.has("Trunk.toml", "Dioxus.toml") or re.search(r"^\[(?:workspace|package)\.metadata\.leptos|^\[\[workspace\.metadata\.leptos|^yew[ \t]*=", "\n".join(texts), re.MULTILINE):
        raise _NotUnderstood("This Rust project builds a web page with an extra tool (Trunk, Leptos or Dioxus), which VPSAgent does not have. Add a Dockerfile.")
    sources = [project.text(n) for n in project.files if n.endswith(".rs") and n.startswith(f"{folder}src/")]
    rocket = re.search(r"^rocket[ \t]*=", "\n".join(texts), re.MULTILINE) is not None
    port, notes = (8000, []) if rocket else _find_port(sources, 8080)
    lock = project.text("Cargo.lock", MAX_LOCK_FILE_BYTES) or "\n".join(texts)
    libraries = [pair for name, pair in _RUST_LIBRARIES.items() if re.search(rf'^name = "{name}"|^{name}[ \t]*=', lock, re.MULTILINE)]
    build = _apt(*(p for to_build, _ in libraries for p in to_build))
    clean = "" if project.cached else " && rm -rf /cache/target"
    return {
        "label": "Rust",
        "port": port,
        "notes": [
            *notes,
            "Rust projects take long to build. A big one may not finish within 10 minutes, or may need more memory "
            "than a small server has. Build such a project elsewhere and launch it as a Docker image.",
        ],
        "hints": "\n".join(texts),
        "ignore": ["target"],
        "JOBS": str(project.jobs),
        "SYSTEM": build,
        "BUILD": project.cache("cargo-registry", "/usr/local/cargo/registry") + project.cache("cargo-target", "/cache/target"),
        "PACKAGE": _word(package_name),
        "PROGRAM": _word(program),
        "CLEAN": clean,
        "FINAL": _apt("ca-certificates", "tzdata", *(p for _, to_run in libraries for p in to_run)),
        # Rocket listens on 127.0.0.1 and has its own names for these settings.
        "START": 'ROCKET_ADDRESS=0.0.0.0 ROCKET_PORT="$PORT" exec /usr/local/bin/app' if rocket else '["/usr/local/bin/app"]',
    }


_RUST_RECIPE = """
FROM rust:1-slim-trixie AS builder
WORKDIR /src
ENV CARGO_TARGET_DIR=/cache/target CARGO_BUILD_JOBS=@JOBS@ CARGO_INCREMENTAL=0 CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_DEBUG=0
@SYSTEM@
COPY . .
RUN @BUILD@find . -type f -exec touch {} + && cargo build --release -p @PACKAGE@ --bin @PROGRAM@ && mkdir -p /out && cp /cache/target/release/@PROGRAM@ /out/app@CLEAN@ && find . -type f -name '*.rs' -delete

FROM debian:trixie-slim
@FINAL@
WORKDIR /app
ENV PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder /out/app /usr/local/bin/app
COPY --from=builder --chown=@USER@ /src /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD @START@
"""

# PHP: extensions -> (packages to build with, packages to run with, configure options).
_PHP_VERSIONS = ("8.4", "8.3", "8.5", "8.2", "8.6")
_PHP_BUILT_IN = frozenset(
    "core ctype curl date dom fileinfo filter hash iconv json libxml mbstring mysqlnd openssl pcre pdo "
    "pdo_sqlite phar posix random readline reflection session simplexml sodium spl sqlite3 standard "
    "tokenizer xml xmlreader xmlwriter zend-opcache opcache zlib".split()
)
_PHP_EXTENSIONS: dict[str, tuple[tuple[str, ...], tuple[str, ...], str]] = {
    **{name: ((), (), "") for name in ("bcmath", "calendar", "exif", "gettext", "mysqli", "pcntl", "pdo_mysql", "sockets", "sysvsem", "sysvshm")},
    "gd": (
        ("libpng-dev", "libjpeg62-turbo-dev", "libfreetype-dev", "libwebp-dev"),
        ("libpng16-16t64", "libjpeg62-turbo", "libfreetype6", "libwebp7"),
        "--with-freetype --with-jpeg --with-webp",
    ),
    "gmp": (("libgmp-dev",), ("libgmp10",), ""),
    "intl": (("libicu-dev",), ("libicu76",), ""),
    "pdo_pgsql": (("libpq-dev",), ("libpq5",), ""),
    "pgsql": (("libpq-dev",), ("libpq5",), ""),
    "redis": ((), (), ""),  # comes from pecl.php.net, the others from PHP itself
    "soap": (("libxml2-dev",), ("libxml2",), ""),
    "xsl": (("libxslt1-dev",), ("libxslt1.1",), ""),
    "zip": (("libzip-dev",), ("libzip5",), ""),
}
_COMPOSER = "composer install --no-dev --no-interaction --no-progress --prefer-dist"


def _write_lines(path: str, *lines: str) -> str:
    return f"printf '%s\\n' {' '.join(shlex.quote(line) for line in lines)} > {path}"


def _read_php(project: _Project) -> dict[str, Any]:
    composer = project.json("composer.json")
    requires = project.table(composer, "require")
    laravel = "laravel/framework" in requires and project.has("artisan")
    symfony = "symfony/framework-bundle" in requires and project.has("bin/console")
    folder = next((f for f in ("public/", "web/", "webroot/", "") if project.has(f"{f}index.php")), None)
    if folder is None:
        raise _NotUnderstood("This PHP project has no start page. VPSAgent looks for index.php in the main folder or in public/.")
    lock = project.json("composer.lock", MAX_LOCK_FILE_BYTES)
    packages = lock.get("packages") if isinstance(lock.get("packages"), list) else []
    needed = [requires, *(project.table(p, "require") for p in packages[:1000] if isinstance(p, dict))]
    config = composer.get("config") if isinstance(composer.get("config"), dict) else {}
    pinned = project.table(config, "platform").get("php")
    rules = [pinned] if pinned else [r["php"] for r in needed if "php" in r]
    if pinned:
        rules = [re.sub(r"^(\d+\.\d+).*", r"\1", pinned[:20])]
    version = _choose_version("PHP", rules, _PHP_VERSIONS)

    wanted = {name[4:].lower() for r in needed for name in r if name.startswith("ext-")} - _PHP_BUILT_IN
    names = " ".join(requires)
    if not requires:
        wanted |= {"mysqli", "pdo_mysql", "pdo_pgsql"}
    if laravel or re.search(r"doctrine/|illuminate/database|cakephp/|yiisoft/", names):
        wanted |= {"pdo_mysql", "pdo_pgsql"}
    if laravel:
        wanted.add("bcmath")
    unknown = sorted(wanted - _PHP_EXTENSIONS.keys())
    if unknown:
        shown = ", ".join(n for n in unknown if re.fullmatch(r"[a-z][a-z0-9_-]{0,39}", n)) or "with an unusual name"
        raise _NotUnderstood(f"This project needs PHP extensions that VPSAgent does not have ({shown}). Add a Dockerfile.")
    from_php = sorted(wanted - {"redis"})
    configure = "".join(f"docker-php-ext-configure {n} {_PHP_EXTENSIONS[n][2]} && " for n in from_php if _PHP_EXTENSIONS[n][2])

    start = "exec apache2-foreground"
    settings, steps, notes, needs = "", [], [], []
    keep = ""
    if laravel:
        needs = [("APP_KEY", 'echo "base64:$(openssl rand -base64 32)"')]
        settings = "APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr"
        steps = [f"RUN {_COMPOSER} --optimize-autoloader"]
        keep = "RUN mkdir -p storage && mv storage storage.first && ln -s /app/data/storage storage && rm -rf public/storage && ln -s /app/data/storage/app/public public/storage"
        start = (
            "mkdir -p /app/data/storage && cp -rn storage.first/. /app/data/storage/ \\\n"
            '  && if [ -n "$DATABASE_URL" ]; then export DB_CONNECTION="${DB_CONNECTION:-pgsql}" DB_URL="${DB_URL:-$DATABASE_URL}"; fi \\\n'
            '  && if [ "${DB_CONNECTION:-sqlite}" = sqlite ]; then export DB_CONNECTION=sqlite DB_DATABASE="${DB_DATABASE:-/app/data/database.sqlite}"; touch "$DB_DATABASE"; fi \\\n'
            "  && php artisan migrate --force --no-interaction && exec apache2-foreground"
        )
        notes = ["The storage folder and a SQLite database are kept in /app/data. The database is brought up to date at every start (php artisan migrate)."]
    elif symfony:
        needs = [("APP_SECRET", "openssl rand -hex 32")]
        settings = "APP_ENV=prod APP_DEBUG=0"
        # .env holds the project's own defaults, and Symfony wants the file. The secret never stays in it.
        steps = [
            "RUN touch .env && sed -i -E '/^[[:space:]]*(export[[:space:]]+)?APP_SECRET[[:space:]]*=/d' .env",
            f"RUN APP_SECRET=only-for-this-build-step {_COMPOSER} --optimize-autoloader",
        ]
        if "symfony/asset-mapper" in requires:
            steps.append("RUN APP_SECRET=only-for-this-build-step php bin/console asset-map:compile")
        steps.append("RUN mkdir -p var")
        if "doctrine/doctrine-migrations-bundle" in requires:
            start = (
                'if [ -n "$DATABASE_URL" ]; then php bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration || exit 1; fi \\\n'
                "  && exec apache2-foreground"
            )
            notes = ["The database is brought up to date at every start (doctrine:migrations:migrate)."]
    elif composer:
        steps = [f"RUN {_COMPOSER} --optimize-autoloader"]
    tools: list[str] = []
    if "build" in project.scripts:
        tools, install, build = _asset_steps(project)
        steps += [*install, *project.arg_lines, build, "RUN rm -rf node_modules"]
    if not (laravel or symfony):
        notes.append("Only files in /app/data are kept when the app is rebuilt, for example uploads.")

    hidden = r"/\.(?!well-known(?:/|$))"
    if not folder:
        hidden += r"|^/data(?:/|$)|^/vendor/.*\.php$|/composer\.(?:json|lock)$|(?i:\.(?:sql|sqlite3?|db|log|sh|bak|ini))$"
    site = _write_lines(
        "/etc/apache2/sites-available/000-default.conf",
        "<VirtualHost *:${PORT}>",
        "  ServerName localhost",
        f"  DocumentRoot /app/{folder}".rstrip("/"),
        '  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
        "  <Directory /app>",
        "    Options -Indexes +FollowSymLinks",
        "    AllowOverride All",
        "    Require all granted",
        *(["    FallbackResource /index.php"] if folder else []),
        "  </Directory>",
        f'  <LocationMatch "{hidden}">',
        "    Require all denied",
        "  </LocationMatch>",
        *(['  <LocationMatch "^/storage/">', "    php_admin_flag engine off", "  </LocationMatch>"] if laravel else []),
        "</VirtualHost>",
        "StartServers 2",
        "MinSpareServers 1",
        "MaxSpareServers 3",
        "MaxRequestWorkers 16",
    )
    settings_file = _write_lines(
        "/usr/local/etc/php/conf.d/zz-app.ini",
        "expose_php=Off", "display_errors=Off", "log_errors=On", "variables_order=EGPCS",
        "upload_max_filesize=32M", "post_max_size=34M",
    )
    local_packages = re.search(r'"type"\s?:\s?"path"', project.text("composer.json"))
    mount = project.cache("composer", "/root/.composer/cache")
    name = "Laravel" if laravel else "Symfony" if symfony else ""
    database = re.search(r"^DB_CONNECTION=[\"']?(?:pgsql|mysql|mariadb)\b", project.text(".env.example", MAX_ENV_EXAMPLE_BYTES), re.MULTILINE)
    return {
        "label": f"{name} (PHP {version})" if name else f"PHP {version}",
        "port": 8080,
        "notes": notes,
        "needs": needs,
        "hints": names + (" postgres" if database or (symfony and "doctrine/" in names) else ""),
        "only_hints": laravel,  # its example file names Redis and databases even if they are not used
        "ignore": [*(["vendor"] if composer else []), *(["var", "!.env"] if symfony else []), *(["public/storage"] if laravel else [])],
        "VERSION": version,
        "SETTINGS": f"ENV {settings}" if settings else "",
        "SYSTEM": _apt("git", "unzip", *(p for n in from_php for p in _PHP_EXTENSIONS[n][0])),
        "EXTENSIONS": f"RUN {configure}docker-php-ext-install -j{project.jobs} {' '.join(from_php)}" if from_php else "",
        "PECL": "RUN pecl install redis && docker-php-ext-enable redis" if "redis" in wanted else "",
        "TOOLS": "\n".join((["COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer"] if composer else []) + tools),
        "FIRST": f"COPY composer.json composer.lock* ./\nRUN {mount}{_COMPOSER} --no-scripts --no-autoloader" if composer and not local_packages else "",
        "STEPS": "\n".join([*steps, *([keep] if keep else [])]),
        "FINAL": _apt(*(p for n in from_php for p in _PHP_EXTENSIONS[n][1])),
        "SITE": f"RUN a2enmod rewrite headers expires && sed -i 's/^Listen 80$/Listen ${{PORT}}/' /etc/apache2/ports.conf\nRUN {site}\nRUN {settings_file}",
        "START": start,
    }


_PHP_RECIPE = """
FROM php:@VERSION@-apache-trixie AS builder
WORKDIR /app
ENV COMPOSER_ALLOW_SUPERUSER=1 COMPOSER_HOME=/root/.composer
@SETTINGS@
@SYSTEM@
@EXTENSIONS@
@PECL@
@TOOLS@
@FIRST@
COPY . .
@STEPS@

FROM php:@VERSION@-apache-trixie
@FINAL@
COPY --from=builder /usr/local/lib/php/extensions/ /usr/local/lib/php/extensions/
COPY --from=builder /usr/local/etc/php/conf.d/ /usr/local/etc/php/conf.d/
@SITE@
WORKDIR /app
ENV PORT=@PORT@ HOME=/tmp
@SETTINGS@
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD @START@
"""

# Ruby: gems that need a system library -> (to build with, to run with).
_RUBY_VERSIONS = ("3.4", "3.3", "4.0", "3.2")
_RUBY_LIBRARIES = {
    "pg": (("libpq-dev",), ("libpq5",)),
    "mysql2": (("default-libmysqlclient-dev",), ("libmariadb3",)),
    "ruby-vips": ((), ("libvips",)),
    "mini_magick": ((), ("imagemagick",)),
}
_RUBY_SERVERS = ("puma", "falcon", "unicorn", "thin", "iodine", "webrick")


def _read_ruby(project: _Project) -> dict[str, Any]:
    gemfile = project.text("Gemfile")
    lock = project.text("Gemfile.lock", MAX_LOCK_FILE_BYTES)
    gems = set(re.findall(r"^[ \t]*gem[ (][ ]*[\"']([\w.-]{1,80})[\"']", gemfile, re.MULTILINE))
    gems |= set(re.findall(r"^ {4}([\w.-]{1,80}) \(", lock, re.MULTILINE))
    if "jruby" in gemfile or "truffleruby" in gemfile:
        raise _NotUnderstood("This project needs JRuby or TruffleRuby. VPSAgent only has standard Ruby. Add a Dockerfile.")
    asked = (
        re.search(r"^[ \t]*ruby[ (][ ]*[\"']([^\"'\n]{1,40})[\"']", gemfile, re.MULTILINE)
        or re.match(r"[ \t]*(?:ruby-)?(\d[\w.]{0,20})", project.text(".ruby-version", 1024))
        or re.search(r"^RUBY VERSION\n[ ]{1,8}ruby (\d[\w.]{0,20})", lock, re.MULTILINE)
    )
    version = _choose_version("Ruby", [asked[1]] if asked else [], _RUBY_VERSIONS)
    libraries = [pair for name, pair in _RUBY_LIBRARIES.items() if name in gems]
    rails = "rails" in gems and project.has("config/application.rb")
    settings, steps, notes, needs = "RACK_ENV=production APP_ENV=production", [], [], []
    tools: list[str] = []
    if rails:
        needs = [("SECRET_KEY_BASE", "openssl rand -hex 64")]
        settings = "RAILS_ENV=production RAILS_LOG_TO_STDOUT=1 RAILS_SERVE_STATIC_FILES=1"
        if gems & {"jsbundling-rails", "cssbundling-rails", "vite_rails", "shakapacker", "webpacker"} and project.package:
            tools, steps, _ = _asset_steps(project)
        if gems & {"jsbundling-rails", "cssbundling-rails"}:
            steps.append("RUN mkdir -p app/assets/builds")
        if "bootsnap" in gems:
            steps.append("RUN bundle exec bootsnap precompile --gemfile app/ lib/")
        if gems & {"sprockets-rails", "propshaft", "vite_rails", "shakapacker", "webpacker"}:
            steps += [*project.arg_lines, "RUN SECRET_KEY_BASE=only-for-this-build-step bundle exec rails assets:precompile"]
        steps.append("RUN rm -rf node_modules && mkdir -p storage tmp log && mv storage storage.first && ln -s /app/data/storage storage")
        prepare = " && bundle exec rails db:prepare" if project.has("config/database.yml") else ""
        start = (
            f"rm -f tmp/pids/server.pid && mkdir -p /app/data/storage && cp -rn storage.first/. /app/data/storage/{prepare} \\\n"
            '  && exec bundle exec rails server -b 0.0.0.0 -p "$PORT"'
        )
        notes = ["The storage folder is kept in /app/data. The database is brought up to date at every start (rails db:prepare)."]
        if "db/production.sqlite3" in project.text("config/database.yml"):
            notes.append("The database file db/production.sqlite3 is lost at every rebuild. Move it to storage/ or use Postgres.")
    elif not gems & set(_RUBY_SERVERS):
        raise _NotUnderstood('This Ruby project has no web server in its Gemfile. Add the line: gem "puma"')
    elif project.has("config.ru"):
        start = 'exec bundle exec puma -b "tcp://0.0.0.0:$PORT"' if "puma" in gems else 'exec bundle exec rackup -o 0.0.0.0 -p "$PORT"'
    else:
        program = next(
            (n for n in ("app.rb", "main.rb", "server.rb") if re.search(r"^require [\"']sinatra[\"']", project.text(n), re.MULTILINE)), None
        )
        if program is None:
            raise _NotUnderstood("This Ruby project does not say how it starts. Add a file named config.ru, or add a Dockerfile.")
        start = f'exec bundle exec ruby {program} -o 0.0.0.0 -p "$PORT"'
    first = not re.search(r"\bpath:|:path\b|\bgemspec\b|\beval_gemfile\b", gemfile)
    # The image has the newest release of the version asked for, so an exact "3.4.2" must not stop it.
    install = (
        f"RUN {project.cache('bundle', '/usr/local/bundle/cache')}sed -i -E '/^[[:space:]]*ruby[[:space:](]/d' Gemfile"
        " && { BUNDLE_FROZEN=true bundle install || bundle install; } && cp Gemfile Gemfile.lock /tmp/"
        + ("" if project.cached else " && rm -rf /usr/local/bundle/cache")
    )
    return {
        "label": f"Rails (Ruby {version})" if rails else f"Ruby {version}",
        "port": 3000,
        "notes": notes,
        "needs": needs,
        "hints": " ".join(gems),
        "ignore": ["vendor/bundle", "log/*", "tmp/*"],
        "VERSION": version,
        "SETTINGS": settings,
        "FINAL": _apt("tzdata", *(p for _, to_run in libraries for p in to_run)),
        "SYSTEM": _apt("build-essential", "git", "libyaml-dev", "pkg-config", *(p for to_build, _ in libraries for p in to_build)),
        "TOOLS": "\n".join(tools),
        "INSTALL": f"COPY Gemfile Gemfile.lock* ./\n{install}\nCOPY . .\nRUN cp /tmp/Gemfile /tmp/Gemfile.lock ." if first else f"COPY . .\n{install}",
        "STEPS": "\n".join(steps),
        "START": start,
    }


_RUBY_RECIPE = """
FROM ruby:@VERSION@-slim-trixie AS base
WORKDIR /app
ENV @SETTINGS@ BUNDLE_WITHOUT=development:test MALLOC_ARENA_MAX=2 PORT=@PORT@ HOME=/tmp
@FINAL@

FROM base AS builder
@SYSTEM@
@TOOLS@
@INSTALL@
@STEPS@

FROM base
COPY --from=builder /usr/local/bundle/ /usr/local/bundle/
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD @START@
"""

_BUN_VERSIONS = ("1.5", "1.4", "1.3", "1.2")
_SCRIPT_FILES = tuple(f"{folder}{name}.{end}" for end in ("ts", "tsx", "js") for folder in ("", "src/") for name in ("index", "server", "main", "app"))


def _first_command(script: str) -> str:
    """The program a package.json script starts, without the variables in front of it."""
    m = re.match(r"[ ]*(?:cross-env[ ]+)?(?:[A-Za-z_]\w{0,60}=[^\s\"']{0,200}[ ]+){0,10}([\w-]{1,40})\b", script)
    return m[1] if m else ""


def _read_bun(project: _Project) -> dict[str, Any]:
    manager = project.package.get("packageManager")
    manager = manager if isinstance(manager, str) else ""
    version_file = project.text(".bun-version", 1024)
    start = project.scripts.get("start", "")
    entry = ""
    if start:
        if _first_command(start) not in ("bun", "bunx"):
            raise _NotUnderstood('This project uses Bun, but its "start" script starts something else. Add a Dockerfile.')
        named = re.search(r"(?:^|[ /])((?:src/)?(?:index|main|server|app)\.(?:[jt]sx?|mjs))\b", start)
        entry = named[1] if named and project.has(named[1]) else ""
        command = '["bun", "run", "start"]'
    else:
        named_files = [str(project.package.get(key, "")).removeprefix("./") for key in ("module", "main")]
        entry = next((n for n in (*named_files, *_SCRIPT_FILES) if n in project.files and project.has(n)), "")
        if not entry:
            raise _NotUnderstood('This Bun project does not say how it starts. Add a "start" script to package.json, for example "start": "bun run src/index.ts".')
        command = f'["bun", "run", "{_word(entry)}"]'
    engines = project.table(project.package, "engines")
    asked = manager[4:] if manager.startswith("bun@") else version_file.strip() or re.sub(r"^[^\d]*", "", engines.get("bun", ""))
    rules = _at_least(asked)
    version = _choose_version("Bun", rules, _BUN_VERSIONS)
    named_port = re.search(r"--port[ =](\d{4,5})\b", start)
    port, notes = (int(named_port[1]), []) if named_port and 1024 < int(named_port[1]) <= 65535 else _find_port([project.text(entry)] if entry else [], 3000)
    if not entry and not named_port:
        notes = []  # Bun itself reads PORT, so 3000 is right unless the program says otherwise
    build = "build" in project.scripts
    mount = project.cache("bun", "/root/.bun/install/cache")
    options = "" if build else " --production"
    install = f"RUN {mount}bun install --frozen-lockfile{options} || bun install{options}"
    whole = "workspaces" in project.package or "patchedDependencies" in project.package or any(
        v.startswith(("file:", "link:", "workspace:")) for v in project.deps.values()
    )
    return {
        "label": f"Bun {version}",
        "port": port,
        "notes": notes,
        "hints": " ".join(project.deps),
        "VERSION": version,
        "INSTALL": f"COPY . .\n{install}" if whole else f"COPY package.json bun.lock* bun.lockb* bunfig.toml* .npmrc* ./\n{install}\nCOPY . .",
        "STEPS": "\n".join([*project.arg_lines, "RUN bun run build"]) if build else "",
        "START": command,
    }


_BUN_RECIPE = """
FROM oven/bun:@VERSION@-alpine AS builder
WORKDIR /app
@INSTALL@
@STEPS@

FROM oven/bun:@VERSION@-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
ENTRYPOINT []
CMD @START@
"""

_DENO_VERSION = "2.9.10"  # its images have no shorter tag


def _read_deno(project: _Project) -> dict[str, Any]:
    name = "deno.json" if project.has("deno.json") else "deno.jsonc"
    config = project.json(name)
    raw_tasks = config.get("tasks") if isinstance(config.get("tasks"), dict) else {}
    tasks = {k: v.get("command") if isinstance(v, dict) else v for k, v in raw_tasks.items()}
    tasks = {**project.scripts, **{k: v for k, v in tasks.items() if isinstance(v, str)}}
    asked = re.match(r"[ \t]*v?(\d{1,3})", project.text(".dvmrc", 1024))
    if asked and asked[1] != "2":
        raise _NotUnderstood(f"This project asks for Deno {asked[1]}. VPSAgent has Deno 2. Change .dvmrc, or add a Dockerfile.")
    start = tasks.get("start", "")
    if start:
        named = re.search(r"(?:^|[ /])((?:src/)?(?:index|main|server|app|mod)\.(?:[jt]sx?|mjs))\b", start)
        entry = named[1] if named and project.has(named[1]) else ""
        command = "deno task start"
    else:
        serves = re.compile(r"\bDeno\.serve\b|\.listen\(|\bserve\(|^export default\b.{0,300}\bfetch\b", re.MULTILINE | re.DOTALL)
        entry = next((n for n in _SCRIPT_FILES if project.has(n) and serves.search(project.text(n))), "")
        if not entry:
            raise _NotUnderstood(f'This Deno project does not say how it starts. Add a "start" task to {name}, for example "start": "deno run -A main.ts".')
        source = project.text(entry)
        exports = re.search(r"^export default\b", source, re.MULTILINE) and not re.search(r"\bDeno\.serve\b|\.listen\(", source)
        start = command = f"deno serve -A --host 0.0.0.0 --port \"$PORT\" {_word(entry)}" if exports else f"deno run -A {_word(entry)}"
    named_port = re.search(r"--port[ =](\d{4,5})\b", start)
    port, notes = (int(named_port[1]), []) if named_port and 1024 < int(named_port[1]) <= 65535 else _find_port([project.text(entry)] if entry else [], 8000)
    # Deno.serve() can be told where to listen, unless the task fixes or limits that itself.
    if not re.search(r"\bdeno serve\b|--allow-net=|-N=", start):
        command = f'DENO_SERVE_ADDRESS="tcp:0.0.0.0:$PORT" exec {command}'
        notes = []
    else:
        command, notes = f"exec {command}", [n for n in notes if "not clear" not in n]
    whole = project.has("package.json") or re.search(r'"(?:importMap|workspace|links|patch)"', project.text(name))
    install = ["COPY . .", "RUN deno install"] if whole else ["COPY deno.json* deno.lock* ./", "RUN deno install", "COPY . ."]
    if not project.has("deno.json", "deno.jsonc", "package.json"):
        install = ["COPY . ."]
    return {
        "label": "Deno 2",
        "port": port,
        "notes": notes,
        "hints": project.text(name) + " ".join(project.deps),
        "VERSION": f"debian-{_DENO_VERSION}",
        "INSTALL": "\n".join([*install, *([f"RUN deno cache {_word(entry)}"] if entry else [])]),
        "STEPS": "\n".join([*project.arg_lines, "RUN deno task build"]) if "build" in tasks else "",
        "START": command,
    }


_DENO_RECIPE = """
FROM denoland/deno:@VERSION@ AS builder
WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_UPDATE_CHECK=1
@INSTALL@
@STEPS@

FROM denoland/deno:@VERSION@
WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_UPDATE_CHECK=1 PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder --chown=@USER@ /deno-dir /deno-dir
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app /deno-dir
USER @USER@
EXPOSE @PORT@
ENTRYPOINT []
CMD @START@
"""

# Tried from top to bottom: kind, what gives it away, reader, recipe.
_PROJECT_KINDS: tuple[tuple[str, Callable[[_Project], bool], Callable[[_Project], dict[str, Any]], str], ...] = (
    ("go", lambda p: p.has("go.mod"), _read_go, _GO_RECIPE),
    ("rust", lambda p: p.has("Cargo.toml"), _read_rust, _RUST_RECIPE),
    ("deno", lambda p: p.has("deno.json", "deno.jsonc") or _first_command(p.scripts.get("start", "")) == "deno", _read_deno, _DENO_RECIPE),
    (
        "bun",
        lambda p: bool(p.package)
        and (p.has("bun.lock", "bun.lockb") or str(p.package.get("packageManager")).startswith("bun@") or _first_command(p.scripts.get("start", "")) in ("bun", "bunx")),
        _read_bun,
        _BUN_RECIPE,
    ),
    ("ruby", lambda p: p.has("Gemfile"), _read_ruby, _RUBY_RECIPE),
    ("php", lambda p: p.has("composer.json", "index.php", "public/index.php"), _read_php, _PHP_RECIPE),
)
_FRAMEWORK_VITE_PLUGINS = ("laravel-vite-plugin", "vite-plugin-symfony", "vite-plugin-ruby", "vite-plugin-rails")


def _older_recipe_runs(project: _Project, found: dict[str, Any]) -> str:
    """
    Whether the recipe of the kinds VPSAgent knew first can start this project: "yes", "no",
    or "files" when it only shows files (a web page, or the Python file server).
    """
    kind, recipe = found["detectedRuntime"], found["generatedDockerfile"] or ""
    if kind == "unknown":
        return "no"
    if kind == "static" or (kind == "python" and '"http.server"' in recipe):
        return "files"
    if kind == "vite-static":  # it needs dist/, and these plugins write somewhere else
        return "no" if any(name in project.deps for name in _FRAMEWORK_VITE_PLUGINS) else "yes"
    if kind == "node":
        first = _first_command(project.scripts.get("start", ""))
        if "start" in project.scripts:
            missing = first in ("bun", "bunx", "deno", "php", "ruby", "bundle", "go", "cargo")
            return "no" if missing and first.removesuffix("x") not in project.deps else "yes"
        return "yes" if project.has("server.js", "index.js") else "no"
    return "yes"


def _inspect_project(
    clone_dir: str,
    repo_url: str,
    resolved_branch: str | None,
    commit_sha: str | None,
    dockerfile_rel: str,
    build_arg_keys: list[str] | None = None,
    *,
    use_buildkit_cache: bool = True,
    previous_kind: Any = None,
) -> dict[str, Any]:
    """
    `_inspect_cloned_repo`, plus the kinds above. What was recognized before them stays as it was,
    with two exceptions: a project whose old recipe cannot start, and a project that only had its
    files shown. An app that already runs (`previous_kind`) keeps its kind in the second case too.
    """
    found = _inspect_cloned_repo(
        clone_dir, repo_url, resolved_branch, commit_sha, dockerfile_rel, build_arg_keys, use_buildkit_cache=use_buildkit_cache
    )
    older = found["detectedRuntime"]
    if older in ("dockerfile", "nextjs"):
        return found
    arg_lines = [
        f"ARG {k}"
        for k in sorted(set(build_arg_keys or []))
        if ENV_KEY_PATTERN.match(k) and k.startswith(tuple(BUILD_TIME_PUBLIC_ENV_PREFIXES))
    ]
    project = _Project(clone_dir, repo_url, arg_lines, use_buildkit_cache)
    runs = _older_recipe_runs(project, found)
    requires = project.table(project.json("composer.json"), "require")
    # These frameworks use package.json only for their web files, so they come before Node.js.
    framework = (
        "php"
        if (project.has("artisan") and "laravel/framework" in requires) or (project.has("bin/console") and "symfony/framework-bundle" in requires)
        else "ruby"
        if project.has("config/application.rb") and re.search(r"^[ \t]*gem[ (][ ]*[\"']rails[\"']", project.text("Gemfile"), re.MULTILINE)
        else None
    )
    if runs != "no" and (previous_kind == older or (runs == "yes" and not framework)):
        return found

    problem: _NotUnderstood | None = None
    for kind, gives_away, read, recipe in _PROJECT_KINDS:
        if (framework and kind != framework) or not gives_away(project):
            continue
        try:
            plan = read(project)
            return {**found, **_describe_project(kind, plan, recipe, found)}
        except _NotUnderstood as exc:
            problem = problem or exc
    if problem is None or runs != "no":
        return found
    return {
        **found,
        "dockerfilePath": "auto",
        "detectedRuntime": "unknown",
        "suggestedPort": 8080,
        "buildPlanSummary": str(problem),
        "notes": [],
        "generatedDockerfile": None,
        "problem": str(problem),
    }


def _describe_project(kind: str, plan: dict[str, Any], recipe: str, found: dict[str, Any]) -> dict[str, Any]:
    values = {**plan, "PORT": str(plan["port"]), "USER": APP_USER}
    filled = re.sub(r"@([A-Z]+)@", lambda m: values[m[1]], recipe.strip("\n"))
    # A value may be empty. Its line goes away, the blank line between two stages stays.
    filled = re.sub(r"\n{2,}(?!FROM )", "\n", filled)
    label, port, needs = plan["label"], plan["port"], plan.get("needs", [])
    asks = [f"It needs the variable {key}, a secret of its own. You can make one with: {make}" for key, make in needs]
    known = [item for item in found["envExampleKeys"] if item["key"] not in {key for key, _ in needs}]
    companions = [] if plan.get("only_hints") else list(found["suggestedCompanions"])
    for name, pattern in (("postgres", r"postgres|pgsql|\bpgx\b|\blib/pq\b|\bpg\b"), ("redis", r"redis|redigo|\bsidekiq\b")):
        if name not in companions and re.search(pattern, plan["hints"]):
            companions.append(name)
    return {
        "dockerfilePath": "auto",
        "detectedRuntime": kind,
        "suggestedPort": port,
        "envExampleKeys": [*({"key": key, "isSecret": True} for key, _ in needs), *known],
        "suggestedCompanions": sorted(companions),
        "buildPlanSummary": f"Auto-detected {label} — runs on port {port}.",
        "notes": [
            f"No Dockerfile found — auto-detected {label} and generated a non-root Locked-Apartment build recipe.",
            *asks,
            *plan["notes"],
        ],
        "generatedDockerfile": filled + "\n",
        "build": {
            "needs": [{"key": key, "make": make, "label": label} for key, make in needs],
            "ignore": [".git", "node_modules", "**/node_modules", ".env", ".env.*", "**/.env*", *plan.get("ignore", [])],
        },
    }


def validate_dockerfile_path(raw: Any) -> str:
    if raw is None:
        return "Dockerfile"
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'dockerfilePath' must be a string.")
    trimmed = raw.strip()
    if (
        not trimmed
        or not DOCKERFILE_PATH_PATTERN.match(trimmed)
        or trimmed.startswith("/")
        or trimmed.startswith("-")
        or "\\" in trimmed
        or ".." in trimmed
        or any(seg in ("", ".", "..") for seg in trimmed.split("/"))
    ):
        raise BridgeRequestError(
            400,
            f'Invalid Dockerfile path "{raw}": must be a safe relative path inside the repository.',
        )
    return trimmed


def _assert_public_ip_address(ip_str: str, raw_host: str) -> None:
    clean_ip = ip_str.strip().strip("[]").split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(clean_ip)
    except ValueError as exc:
        raise BridgeRequestError(
            400, f'Invalid resolved IP address for host "{raw_host}".'
        ) from exc

    # Unwrap IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254 or ::ffff:10.0.0.1)
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped

    # Cloud metadata checks (AWS/GCP/Azure 169.254.0.0/16, Alibaba 100.100.100.200, AWS IMDSv2 IPv6)
    if isinstance(addr, ipaddress.IPv4Address):
        octets = addr.packed
        if octets[0] == 169 and octets[1] == 254:
            raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_host}".')
        if (octets[0], octets[1], octets[2], octets[3]) == (100, 100, 100, 200):
            raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_host}".')
        # CGNAT 100.64.0.0/10
        if octets[0] == 100 and 64 <= octets[1] <= 127:
            raise BridgeRequestError(400, f'Blocked private network host "{raw_host}".')
    else:
        if addr == ipaddress.IPv6Address("fd00:ec2::254"):
            raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_host}".')

    if addr.is_link_local:
        raise BridgeRequestError(400, f'Blocked link-local host "{raw_host}".')
    if addr.is_loopback or addr.is_unspecified:
        raise BridgeRequestError(400, f'Blocked loopback host "{raw_host}".')
    if addr.is_private or addr.is_multicast or addr.is_reserved:
        raise BridgeRequestError(400, f'Blocked private network host "{raw_host}".')


def default_dns_resolver(hostname: str, port: int) -> list[str]:
    infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    ips: list[str] = []
    for info in infos:
        sockaddr = info[4]
        if sockaddr and isinstance(sockaddr[0], str):
            ips.append(sockaddr[0])
    return ips


def validate_git_repo_url_with_ips(
    raw: Any, dns_resolver: DnsResolver | None = None
) -> tuple[str, str, int, list[str]]:
    """
    Validates a public HTTPS Git repository URL and returns
    `(normalized_url, host, port, validated_public_ips)` so the subsequent
    TCP connection can be pinned strictly to the validated public IP(s).
    """
    if not isinstance(raw, str) or not raw.strip():
        raise BridgeRequestError(400, "Field 'gitRepoUrl' must be a non-empty string.")
    trimmed = raw.strip()
    if any(ch.isspace() or ord(ch) < 32 for ch in trimmed):
        raise BridgeRequestError(
            400,
            "Git repository URL contains invalid whitespace or control characters.",
        )

    parsed = urlparse(trimmed)
    if parsed.scheme.lower() != "https":
        raise BridgeRequestError(400, "Git repository URL must use https://.")
    if parsed.username or parsed.password:
        raise BridgeRequestError(400, "Git repository URL must not embed credentials.")
    if not parsed.hostname:
        raise BridgeRequestError(400, "Git repository URL is missing a hostname.")

    raw_hostname = parsed.hostname.lower()
    host = raw_hostname.strip("[]").rstrip(".")
    if not host:
        raise BridgeRequestError(400, "Git repository URL is missing a hostname.")
    if host in BLOCKED_METADATA_HOSTS:
        raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_hostname}".')
    if host == "localhost" or host.endswith(".localhost"):
        raise BridgeRequestError(400, f'Blocked loopback host "{raw_hostname}".')

    try:
        port = parsed.port or 443
    except ValueError as exc:
        raise BridgeRequestError(400, "Git repository URL has an invalid port.") from exc

    is_literal_ip = False
    try:
        ipaddress.ip_address(host.split("%", 1)[0])
        is_literal_ip = True
    except ValueError:
        is_literal_ip = False

    validated_ips: list[str] = []
    if is_literal_ip:
        _assert_public_ip_address(host, raw_hostname)
        validated_ips.append(host.split("%", 1)[0])
    else:
        if "." not in host:
            raise BridgeRequestError(
                400, f'Blocked single-label internal host "{raw_hostname}".'
            )
        resolver = dns_resolver or default_dns_resolver
        try:
            resolved_ips = resolver(host, port)
        except OSError as exc:
            raise BridgeRequestError(
                400, f'Could not resolve Git host "{raw_hostname}": {exc}'
            ) from exc
        if not resolved_ips:
            raise BridgeRequestError(
                400, f'Could not resolve Git host "{raw_hostname}".'
            )
        seen: set[str] = set()
        for ip_str in resolved_ips:
            _assert_public_ip_address(ip_str, raw_hostname)
            clean = ip_str.strip().strip("[]").split("%", 1)[0]
            if clean not in seen:
                seen.add(clean)
                validated_ips.append(clean)

    return trimmed, host, port, validated_ips


def validate_git_repo_url(
    raw: Any, dns_resolver: DnsResolver | None = None
) -> str:
    """
    Validates a public HTTPS Git repository URL and checks every DNS-resolved IP
    against loopback, RFC1918/ULA private networks, CGNAT, and cloud metadata endpoints.
    """
    url, _, _, _ = validate_git_repo_url_with_ips(raw, dns_resolver=dns_resolver)
    return url


class _PinnedGitConnectProxy:
    """
    Single-purpose ephemeral loopback HTTP CONNECT proxy used during `git clone`.
    Enforces that Git/libcurl can ONLY connect to the exact validated hostname,
    port, and pre-validated public IP(s) — eliminating DNS rebinding TOCTOU while
    preserving full hostname SNI and TLS certificate verification.
    """

    def __init__(
        self,
        expected_host: str,
        expected_port: int,
        validated_ips: list[str],
        connect_timeout: float = 15.0,
    ) -> None:
        self.expected_host = expected_host.lower().strip("[]").rstrip(".")
        self.expected_port = expected_port
        self.validated_ips = list(validated_ips)
        self.connect_timeout = connect_timeout
        self._sock: socket.socket | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.port = 0

    def __enter__(self) -> "_PinnedGitConnectProxy":
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        srv.listen(8)
        srv.settimeout(0.5)
        self._sock = srv
        self.port = int(srv.getsockname()[1])
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=2.0)

    def _accept_loop(self) -> None:
        assert self._sock is not None
        while not self._stop.is_set():
            try:
                client, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(
                target=self._handle_client, args=(client,), daemon=True
            ).start()

    def _handle_client(self, client: socket.socket) -> None:
        upstream: socket.socket | None = None
        try:
            client.settimeout(10.0)
            req_buf = b""
            while b"\r\n\r\n" not in req_buf and len(req_buf) < 8192:
                chunk = client.recv(2048)
                if not chunk:
                    return
                req_buf += chunk
            first_line = req_buf.split(b"\r\n", 1)[0].decode("latin-1", "replace")
            parts = first_line.split()
            if len(parts) < 2 or parts[0].upper() != "CONNECT":
                client.sendall(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
                return
            authority = parts[1]
            if authority.startswith("["):
                host_part, _, port_part = authority[1:].partition("]:")
            else:
                host_part, _, port_part = authority.rpartition(":")
            req_host = host_part.lower().rstrip(".")
            try:
                req_port = int(port_part)
            except ValueError:
                client.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
                return
            if req_host != self.expected_host or req_port != self.expected_port:
                client.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                return

            for ip in self.validated_ips:
                try:
                    _assert_public_ip_address(ip, self.expected_host)
                    upstream = socket.create_connection(
                        (ip, self.expected_port), timeout=self.connect_timeout
                    )
                    break
                except (OSError, BridgeRequestError):
                    upstream = None
            if upstream is None:
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                return

            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            client.setblocking(False)
            upstream.setblocking(False)
            sockets = [client, upstream]
            while not self._stop.is_set():
                readable, _, exceptional = select.select(sockets, [], sockets, 1.0)
                if exceptional:
                    break
                for src in readable:
                    dst = upstream if src is client else client
                    try:
                        data = src.recv(65536)
                    except BlockingIOError:
                        continue
                    except OSError:
                        return
                    if not data:
                        return
                    view = memoryview(data)
                    sent = 0
                    while sent < len(view):
                        try:
                            n = dst.send(view[sent:])
                        except BlockingIOError:
                            _, writable, exc_socks = select.select([], [dst], [dst], 10.0)
                            if exc_socks or not writable:
                                return
                            continue
                        if n <= 0:
                            return
                        sent += n
        except OSError:
            pass
        finally:
            if upstream is not None:
                try:
                    upstream.close()
                except OSError:
                    pass
            try:
                client.close()
            except OSError:
                pass


def _probe_container_http(
    ip_addr: str,
    port: int,
    probe_path: str,
    timeout_s: float = DEFAULT_PROBE_TIMEOUT_S,
) -> dict[str, Any]:
    """
    Probes an app container's private bridge IP over HTTP.
    Treats any non-5xx HTTP status (`100 <= status < 500`, including 4xx API roots)
    as `ok: True` (server is listening and routable).
    """
    try:
        parsed_ip = ipaddress.ip_address(ip_addr)
    except ValueError:
        return {
            "attempted": False,
            "ok": False,
            "statusCode": None,
            "latencyMs": None,
            "contentType": None,
            "error": "Container IP address is invalid.",
        }
    if (
        parsed_ip.is_link_local
        or parsed_ip.is_multicast
        or parsed_ip.is_unspecified
        or not (parsed_ip.is_private or parsed_ip.is_loopback)
    ):
        return {
            "attempted": False,
            "ok": False,
            "statusCode": None,
            "latencyMs": None,
            "contentType": None,
            "error": "Refused HTTP probe against non-private container address.",
        }

    t0 = time.perf_counter()
    conn: http.client.HTTPConnection | None = None
    try:
        conn = http.client.HTTPConnection(ip_addr, port, timeout=timeout_s)
        conn.request(
            "GET",
            probe_path,
            headers={
                "Host": "localhost",
                "User-Agent": "vpsagent-probe/2",
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        resp.read(MAX_PROBE_BODY_BYTES)
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "attempted": True,
            "ok": 100 <= resp.status < 500,
            "statusCode": resp.status,
            "latencyMs": elapsed_ms,
            "contentType": resp.getheader("Content-Type"),
            "error": None,
        }
    except (OSError, http.client.HTTPException) as exc:
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "attempted": True,
            "ok": False,
            "statusCode": None,
            "latencyMs": elapsed_ms,
            "contentType": None,
            "error": redact_secrets(str(exc)),
        }
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _sanitized_subprocess_env(
    extra: dict[str, str] | None = None, *, enable_buildkit: bool = False
) -> dict[str, str]:
    """Never inherit core secrets from systemd EnvironmentFile into docker/git subprocesses."""
    allowlist = [
        "PATH",
        "HOME",
        "DOCKER_HOST",
        "DOCKER_CONFIG",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ]
    if sys.platform == "win32":
        allowlist.extend(["SYSTEMROOT", "PATHEXT", "COMSPEC", "TEMP", "TMP"])
    env = {k: os.environ[k] for k in allowlist if k in os.environ}
    if enable_buildkit:
        env.setdefault("DOCKER_BUILDKIT", "1")
        env.setdefault("COMPOSE_DOCKER_CLI_BUILD", "1")
    if extra:
        env.update(extra)
    return env


def _read_regular_file_nofollow(path: str, max_bytes: int, label: str) -> str:
    if not os.path.lexists(path):
        raise BridgeRequestError(404, f"{label} does not exist.")
    if os.path.islink(path):
        raise BridgeRequestError(
            400, f"Security boundary violation: {label} cannot be a symlink."
        )
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise BridgeRequestError(400, f"Could not safely open {label}: {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise BridgeRequestError(
                400, f"Security boundary violation: {label} must be a regular file."
            )
        if st.st_size > max_bytes:
            raise BridgeRequestError(400, f"{label} exceeds maximum allowed size.")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise BridgeRequestError(400, f"{label} exceeds maximum allowed size.")
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise BridgeRequestError(400, f"{label} must be valid UTF-8 text.") from exc
    finally:
        os.close(fd)


def _strip_yaml_comment(line: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx]
    return line


def _split_inline_yaml_list(inner: str) -> list[str]:
    items: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    for ch in inner:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if ch == "\\" and in_double:
            buf.append(ch)
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            continue
        if ch == "," and not in_single and not in_double:
            items.append("".join(buf))
            buf.clear()
            continue
        buf.append(ch)
    if buf or items:
        items.append("".join(buf))
    return items


def _parse_yaml_scalar(raw: str) -> Any:
    val = raw.strip()
    if val == "":
        return None
    if val in ("true", "True", "TRUE"):
        return True
    if val in ("false", "False", "FALSE"):
        return False
    if val in ("null", "Null", "~"):
        return None
    if val.startswith("[") and val.endswith("]"):
        try:
            parsed = json.loads(val)
            if isinstance(parsed, list):
                return parsed
        except json.JSONDecodeError:
            pass
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_yaml_scalar(part) for part in _split_inline_yaml_list(inner)]
    if (val.startswith('"') and val.endswith('"')) or (
        val.startswith("'") and val.endswith("'")
    ):
        if len(val) >= 2:
            if val.startswith('"'):
                try:
                    return json.loads(val)
                except json.JSONDecodeError:
                    return val[1:-1]
            return val[1:-1]
    if re.fullmatch(r"-?\d+", val):
        return int(val)
    if re.fullmatch(r"-?\d+\.\d+", val):
        return float(val)
    if val.startswith(("&", "*", "!")):
        raise BridgeRequestError(
            400, "YAML anchors, aliases, and custom tags are forbidden."
        )
    return val


def _split_yaml_mapping(text: str) -> tuple[str, str] | None:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(text):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == ":" and not in_single and not in_double:
            if idx + 1 == len(text) or text[idx + 1].isspace():
                return text[:idx].strip().strip("'\""), text[idx + 1 :].strip()
    return None


def parse_simple_yaml(content: str) -> dict[str, Any]:
    """
    Indentation-aware strict YAML subset parser for Locked Apartment Compose files.
    Rejects anchors, aliases, tags, multi-document streams, and tabs in indentation.
    """
    tokens: list[tuple[int, str]] = []
    for lineno, raw_line in enumerate(content.splitlines(), start=1):
        stripped_comment = _strip_yaml_comment(raw_line).rstrip()
        if not stripped_comment.strip():
            continue
        if stripped_comment.strip() in ("---", "..."):
            raise BridgeRequestError(400, "Multi-document YAML streams are forbidden.")
        leading = len(stripped_comment) - len(stripped_comment.lstrip(" "))
        if "\t" in stripped_comment[:leading] or stripped_comment.startswith("\t"):
            raise BridgeRequestError(
                400, f"Tabs are not permitted in YAML indentation (line {lineno})."
            )
        tokens.append((leading, stripped_comment[leading:]))

    if not tokens:
        raise BridgeRequestError(400, "docker-compose.yml cannot be empty.")

    def parse_block(index: int, expected_indent: int) -> tuple[Any, int]:
        if index >= len(tokens):
            return {}, index
        indent, text = tokens[index]
        if indent < expected_indent:
            return None, index

        if text.startswith("- ") or text == "-":
            items: list[Any] = []
            list_indent = indent
            while index < len(tokens):
                cur_indent, cur_text = tokens[index]
                if cur_indent != list_indent or not (
                    cur_text.startswith("- ") or cur_text == "-"
                ):
                    break
                after_dash = cur_text[1:].strip()
                index += 1
                if not after_dash:
                    nested, index = parse_block(index, list_indent + 1)
                    items.append(nested)
                    continue
                kv = _split_yaml_mapping(after_dash)
                if kv is not None:
                    key, val_part = kv
                    item_dict: dict[str, Any] = {}
                    if val_part == "":
                        nested, index = parse_block(index, list_indent + 2)
                        item_dict[key] = nested if nested is not None else {}
                    else:
                        item_dict[key] = _parse_yaml_scalar(val_part)
                    if index < len(tokens) and tokens[index][0] > list_indent:
                        more, index = parse_block(index, tokens[index][0])
                        if isinstance(more, dict):
                            item_dict.update(more)
                        else:
                            raise BridgeRequestError(
                                400, "Invalid list item mapping in Compose file."
                            )
                    items.append(item_dict)
                else:
                    items.append(_parse_yaml_scalar(after_dash))
            return items, index

        mapping: dict[str, Any] = {}
        map_indent = indent
        while index < len(tokens):
            cur_indent, cur_text = tokens[index]
            if cur_indent < map_indent:
                break
            if cur_indent > map_indent or cur_text.startswith("- ") or cur_text == "-":
                raise BridgeRequestError(
                    400, f"Invalid YAML structure near '{cur_text}'."
                )
            kv = _split_yaml_mapping(cur_text)
            if kv is None:
                raise BridgeRequestError(
                    400, f"Expected key: value mapping near '{cur_text}'."
                )
            key, val_part = kv
            if not key:
                raise BridgeRequestError(400, "Empty YAML key is not allowed.")
            index += 1
            if val_part == "":
                if index < len(tokens) and tokens[index][0] > map_indent:
                    nested, index = parse_block(index, tokens[index][0])
                    mapping[key] = nested
                else:
                    mapping[key] = {}
            else:
                mapping[key] = _parse_yaml_scalar(val_part)
        return mapping, index

    parsed, next_idx = parse_block(0, tokens[0][0])
    if next_idx != len(tokens) or not isinstance(parsed, dict):
        raise BridgeRequestError(
            400, "docker-compose.yml root must be a YAML mapping."
        )
    return parsed


def _unescape_double_quoted_env(inner: str) -> str:
    out: list[str] = []
    i = 0
    n = len(inner)
    while i < n:
        ch = inner[i]
        if ch == "\\" and i + 1 < n:
            nxt = inner[i + 1]
            if nxt == "n":
                out.append("\n")
            elif nxt == "r":
                out.append("\r")
            elif nxt == '"':
                out.append('"')
            elif nxt == "\\":
                out.append("\\")
            else:
                out.append("\\" + nxt)
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def parse_and_validate_env_file(env_text: str, slug: str) -> dict[str, str]:
    env_map: dict[str, str] = {}
    for lineno, raw_line in enumerate(env_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise BridgeRequestError(400, f"Invalid .env syntax at line {lineno}.")
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if not ENV_KEY_PATTERN.match(key):
            raise BridgeRequestError(
                400, f'Invalid .env key "{key}" at line {lineno}.'
            )
        if key in DISALLOWED_ENV_EXACT or key.startswith(DISALLOWED_ENV_PREFIXES):
            raise BridgeRequestError(
                400, f'Forbidden environment variable "{key}" in app .env.'
            )
        if "\x00" in val:
            raise BridgeRequestError(
                400, f'Invalid null byte in .env value for "{key}".'
            )
        if len(val) >= 2 and val.startswith("'") and val.endswith("'"):
            val = val[1:-1]
        elif len(val) >= 2 and val.startswith('"') and val.endswith('"'):
            val = _unescape_double_quoted_env(val[1:-1])
        env_map[key] = val

    if "APP_SLUG" in env_map and env_map["APP_SLUG"] != slug:
        raise BridgeRequestError(
            400,
            f'App .env APP_SLUG="{env_map["APP_SLUG"]}" does not match slug "{slug}".',
        )
    if "APP_PORT" in env_map and env_map["APP_PORT"]:
        try:
            validate_port(int(env_map["APP_PORT"]))
        except ValueError as exc:
            raise BridgeRequestError(400, "Invalid APP_PORT in app .env.") from exc
    if "APP_IMAGE" in env_map and env_map["APP_IMAGE"]:
        if "$" in env_map["APP_IMAGE"] or not IMAGE_REF_PATTERN.match(
            env_map["APP_IMAGE"]
        ):
            raise BridgeRequestError(400, "Invalid APP_IMAGE in app .env.")
    return env_map


def _resolve_allowed_vars(
    value: str, env_map: dict[str, str], allowed_vars: frozenset[str] | set[str], field: str
) -> str:
    if "$" not in value:
        return value

    out: list[str] = []
    pos = 0
    for match in INTERPOLATION_RE.finditer(value):
        literal_prefix = value[pos : match.start()]
        if "$" in literal_prefix:
            raise BridgeRequestError(
                400, f"Unsupported variable expansion syntax in Compose {field}."
            )
        out.append(literal_prefix)

        var_name = match.group(1)
        default_val = match.group(2)
        if var_name not in allowed_vars:
            raise BridgeRequestError(
                400, f'Disallowed variable "${{{var_name}}}" in Compose {field}.'
            )
        if var_name in env_map and env_map[var_name] != "":
            out.append(env_map[var_name])
        elif default_val is not None:
            out.append(default_val)
        else:
            raise BridgeRequestError(
                400, f'Missing variable "{var_name}" referenced in Compose {field}.'
            )
        pos = match.end()

    trailing = value[pos:]
    if "$" in trailing:
        raise BridgeRequestError(
            400, f"Unsupported variable expansion syntax in Compose {field}."
        )
    out.append(trailing)
    return "".join(out)


def _validate_cpus(raw: Any, slug: str, svc_name: str) -> str:
    if raw is None or isinstance(raw, bool):
        raise BridgeRequestError(
            400,
            f'Compose isolation policy rejected "{slug}": service "{svc_name}" must specify cpus.',
        )
    try:
        val = float(str(raw).strip())
    except ValueError as exc:
        raise BridgeRequestError(
            400, f'Invalid cpus value for service "{svc_name}".'
        ) from exc
    if val < 0.05 or val > 64.0:
        raise BridgeRequestError(
            400, f'cpus for service "{svc_name}" must be between 0.05 and 64.0.'
        )
    return str(raw).strip()


def _validate_mem_limit(raw: Any, slug: str, svc_name: str) -> str:
    if raw is None or isinstance(raw, bool):
        raise BridgeRequestError(
            400,
            f'Compose isolation policy rejected "{slug}": service "{svc_name}" must specify mem_limit.',
        )
    text = str(raw).strip()
    m = MEM_LIMIT_PATTERN.match(text)
    if not m:
        raise BridgeRequestError(
            400, f'Invalid mem_limit "{raw}" for service "{svc_name}".'
        )
    num = int(m.group(1))
    unit = m.group(2).lower()
    if unit == "g":
        mb = num * 1024
    elif unit == "m":
        mb = num
    elif unit == "k":
        mb = num / 1024.0
    else:
        mb = num / (1024.0 * 1024.0)
    if mb < 16 or mb > 131072:
        raise BridgeRequestError(
            400, f'mem_limit for service "{svc_name}" must be between 16m and 131072m.'
        )
    return text


def _validate_pids_limit(raw: Any, svc_name: str) -> int:
    """Caps how many processes a service may start (fork-bomb protection)."""
    if raw is None:
        return DEFAULT_PIDS_LIMIT
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise BridgeRequestError(
            400, f'pids_limit for service "{svc_name}" must be an integer.'
        )
    if raw < MIN_PIDS_LIMIT or raw > MAX_PIDS_LIMIT:
        raise BridgeRequestError(
            400,
            f'pids_limit for service "{svc_name}" must be between {MIN_PIDS_LIMIT} and {MAX_PIDS_LIMIT}.',
        )
    return raw


def _validate_shm_size(raw: Any, svc_name: str) -> str:
    """Bounds shared memory so an app cannot pin a large slice of host RAM via /dev/shm."""
    if isinstance(raw, bool) or not isinstance(raw, (str, int)):
        raise BridgeRequestError(
            400, f'shm_size for service "{svc_name}" must be a size such as "512m".'
        )
    text = str(raw).strip()
    m = SHM_SIZE_PATTERN.match(text)
    if not m:
        raise BridgeRequestError(
            400, f'Invalid shm_size "{raw}" for service "{svc_name}".'
        )
    num = int(m.group(1))
    unit = m.group(2).lower()
    if unit == "g":
        mb = num * 1024.0
    elif unit == "m":
        mb = float(num)
    elif unit == "k":
        mb = num / 1024.0
    else:
        mb = num / (1024.0 * 1024.0)
    if mb < MIN_SHM_SIZE_MB or mb > MAX_SHM_SIZE_MB:
        raise BridgeRequestError(
            400,
            f'shm_size for service "{svc_name}" must be between {MIN_SHM_SIZE_MB}m and {MAX_SHM_SIZE_MB}m.',
        )
    return text


def _validate_logging(raw: Any, svc_name: str) -> dict[str, Any]:
    """Forces bounded, rotated container logs so a chatty app cannot fill the disk."""
    if raw is None:
        return {
            "driver": "json-file",
            "options": {
                "max-size": DEFAULT_LOG_MAX_SIZE,
                "max-file": DEFAULT_LOG_MAX_FILE,
            },
        }
    if not isinstance(raw, dict) or set(raw.keys()) - {"driver", "options"}:
        raise BridgeRequestError(
            400, f'Invalid logging configuration for service "{svc_name}".'
        )
    driver = raw.get("driver", "json-file")
    if driver not in ALLOWED_LOGGING_DRIVERS:
        raise BridgeRequestError(
            400,
            f'Service "{svc_name}" logging driver must be one of: {", ".join(sorted(ALLOWED_LOGGING_DRIVERS))}.',
        )
    options = raw.get("options") or {}
    if not isinstance(options, dict) or set(options.keys()) - {"max-size", "max-file"}:
        raise BridgeRequestError(
            400,
            f'Service "{svc_name}" logging options may only set max-size and max-file.',
        )
    max_size = str(options.get("max-size", DEFAULT_LOG_MAX_SIZE)).strip()
    m_size = LOG_MAX_SIZE_PATTERN.match(max_size)
    if not m_size:
        raise BridgeRequestError(
            400, f'Invalid logging max-size "{max_size}" for service "{svc_name}".'
        )
    size_mb = int(m_size.group(1)) / (1024.0 if m_size.group(2).lower() == "k" else 1.0)
    if size_mb <= 0 or size_mb > MAX_LOG_SIZE_MB:
        raise BridgeRequestError(
            400,
            f'logging max-size for service "{svc_name}" must be at most {MAX_LOG_SIZE_MB}m.',
        )
    max_file = str(options.get("max-file", DEFAULT_LOG_MAX_FILE)).strip()
    if not max_file.isdigit() or not (1 <= int(max_file) <= MAX_LOG_FILES):
        raise BridgeRequestError(
            400,
            f'logging max-file for service "{svc_name}" must be between 1 and {MAX_LOG_FILES}.',
        )
    return {"driver": driver, "options": {"max-size": max_size, "max-file": max_file}}


def _validate_no_symlink_volume_source(app_dir: str, rel_path: str, slug: str) -> str:
    real_app_dir = os.path.realpath(app_dir)
    current = real_app_dir
    for part in rel_path.replace("\\", "/").split("/"):
        if not part or part == ".":
            continue
        current = os.path.join(current, part)
        if os.path.islink(current):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: volume mount path "{rel_path}" for "{slug}" contains a symlink.',
            )
    real_target = os.path.realpath(current)
    if real_target != real_app_dir and not real_target.startswith(
        real_app_dir + os.sep
    ):
        raise BridgeRequestError(
            400,
            f'Security boundary violation: volume mount path "{rel_path}" for "{slug}" escapes workspace.',
        )
    return current


T3_PAIR_BASE_DIR = "/home/dev/.t3"
T3_PAIR_MAX_TTL_MINUTES = 60
T3_PAIR_TIMEOUT_S = 60
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
# Agent screens of the T3 Code template (templates/t3-code/screens.py). Always this fixed program
# from the image, and without anything from the kept home folder that agents can change.
T3_SCREENS_ARGV = ("/usr/bin/python3", "-I", "/usr/local/bin/t3-screens")
T3_SCREENS_TIMEOUT_S = 15
# The same number is in apps/api/src/agent-screens.ts.
MAX_SCREEN_VIEWERS = 8
# A program in the app that takes no input for this long is stuck, and its viewer has to go.
SCREEN_INPUT_TIMEOUT_S = 10
_T3_SCREEN_ID_RE = re.compile(r"[A-Za-z0-9_-]{22}")

_T3_PAIR_URL_RE = re.compile(r"Pairing URL:\s*(https?://\S+)", re.IGNORECASE)
_T3_PAIR_FRAGMENT_URL_RE = re.compile(r"(https?://\S*/pair#token=\S+)", re.IGNORECASE)
_T3_PAIR_TOKEN_LINE_RE = re.compile(r"^\s*Token:\s*(\S+)\s*$", re.IGNORECASE | re.MULTILINE)
_T3_PAIR_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9._~+/=-]{8,512}$")
_T3_PAIR_SAFE_URL_RE = re.compile(r"^https?://[A-Za-z0-9.\-:\[\]]+(/[A-Za-z0-9._~%/-]*)?#token=[A-Za-z0-9._~+/=-]{8,512}$")


def parse_t3_pair_output(output: str) -> dict[str, str] | None:
    """
    Extracts `{pairingUrl, token}` from `t3 pair` output. Returns None unless both look
    like a real credential: redaction placeholders such as "[REDACTED]" are rejected.
    """
    clean = _ANSI_ESCAPE_RE.sub("", output or "")
    if "[REDACTED" in clean:
        return None
    url_m = _T3_PAIR_URL_RE.search(clean) or _T3_PAIR_FRAGMENT_URL_RE.search(clean)
    if not url_m:
        return None
    url = url_m.group(1).strip()
    if not _T3_PAIR_SAFE_URL_RE.match(url):
        return None
    fragment_token = url.split("#token=", 1)[1]
    tok_m = _T3_PAIR_TOKEN_LINE_RE.search(clean)
    token = tok_m.group(1) if tok_m else fragment_token
    if not _T3_PAIR_SAFE_TOKEN_RE.match(token) or token != fragment_token:
        return None
    return {"pairingUrl": url, "token": token}


def _chown_tree_no_follow(
    root: str,
    uid: int,
    gid: int,
    exclude_paths: frozenset[str] = frozenset(),
    *,
    skip_matching: bool = False,
) -> None:
    """
    Recursively chowns `root` without ever following a symlink. On Linux this walks with
    directory file descriptors (os.fwalk) so a running workload swapping a folder for a
    symlink mid-walk cannot redirect the ownership change outside the app's storage.
    Directories listed in `exclude_paths` (other services' storage, e.g. a Postgres
    companion's data/postgres) are skipped entirely; their own service prepares them.
    `root` itself is updated last so its ownership only matches once the whole walk finishes.
    """
    norm_root = os.path.normpath(root)
    norm_excludes = {os.path.normpath(p) for p in exclude_paths}

    def needs_chown(st: os.stat_result) -> bool:
        return not skip_matching or st.st_uid != uid or st.st_gid != gid

    if hasattr(os, "fwalk"):
        root_dirfd: int | None = None
        try:
            for dirpath, dirnames, filenames, dirfd in os.fwalk(root, follow_symlinks=False):
                norm_dir = os.path.normpath(dirpath)
                if norm_dir in norm_excludes:
                    dirnames[:] = []
                    continue
                dirnames[:] = [
                    d for d in dirnames
                    if os.path.normpath(os.path.join(dirpath, d)) not in norm_excludes
                ]
                if norm_dir == norm_root:
                    # Keep an O_PATH-free dup of root's fd so we chown root last as an atomic marker.
                    root_dirfd = os.dup(dirfd)
                elif needs_chown(os.fstat(dirfd)):
                    os.chown(dirfd, uid, gid)
                for name in filenames:
                    try:
                        if skip_matching:
                            st = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
                            if st.st_uid == uid and st.st_gid == gid:
                                continue
                        os.chown(name, uid, gid, dir_fd=dirfd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
            if root_dirfd is not None and needs_chown(os.fstat(root_dirfd)):
                os.chown(root_dirfd, uid, gid)
        finally:
            if root_dirfd is not None:
                os.close(root_dirfd)
        return
    # Fallback (non-Linux dev hosts): path-based walk that still never follows links.
    for root_dir, dirs, files in os.walk(root):
        norm_dir = os.path.normpath(root_dir)
        if norm_dir in norm_excludes:
            dirs[:] = []
            continue
        dirs[:] = [
            d for d in dirs
            if os.path.normpath(os.path.join(root_dir, d)) not in norm_excludes
            and not os.path.islink(os.path.join(root_dir, d))
        ]
        if os.path.islink(root_dir):
            continue
        if norm_dir != norm_root and needs_chown(os.lstat(root_dir)):
            os.chown(root_dir, uid, gid, follow_symlinks=False)
        for f in files:
            p = os.path.join(root_dir, f)
            if not os.path.islink(p):
                if not skip_matching or needs_chown(os.lstat(p)):
                    os.chown(p, uid, gid, follow_symlinks=False)
    if not os.path.islink(root) and needs_chown(os.lstat(root)):
        os.chown(root, uid, gid, follow_symlinks=False)


def _prepare_service_volume_dir(
    app_dir: str,
    rel_path: str,
    user_spec: str | None,
    slug: str,
    exclude_rel_paths: frozenset[str] = frozenset(),
    *,
    recursive_chown: bool = True,
) -> str:
    """
    Validates a relative volume mount source has no symlinks and prepares private
    host storage ownership for non-root services (e.g. Postgres 70:70, Redis 999:999).
    When `recursive_chown` is False (routine app starts), skips the recursive walk if
    the directory already existed with the target uid:gid so startup stays O(1) even
    on multi-gigabyte workspaces.
    """
    abs_src = _validate_no_symlink_volume_source(app_dir, rel_path, slug)
    was_created = not os.path.exists(abs_src)
    parts = [p for p in rel_path.replace("\\", "/").split("/") if p and p != "."]
    if parts:
        # Ensure top-level ./data or ./workspace is traversable by non-root companion UIDs
        top_dir = os.path.join(os.path.realpath(app_dir), parts[0])
        if not os.path.exists(top_dir):
            os.makedirs(top_dir, mode=0o755, exist_ok=True)
        if len(parts) > 1:
            try:
                os.chmod(top_dir, 0o755)
            except OSError:
                pass
    if not os.path.exists(abs_src):
        os.makedirs(abs_src, mode=0o700 if user_spec else 0o750, exist_ok=True)

    if user_spec:
        m = NUMERIC_USER_PATTERN.match(user_spec)
        if m:
            uid = int(m.group(1))
            gid = int(m.group(2)) if m.group(2) is not None else uid
            try:
                os.chmod(abs_src, 0o700)
            except OSError:
                pass
            if hasattr(os, "geteuid") and os.geteuid() == 0:
                needs_walk = recursive_chown or was_created
                if not needs_walk:
                    try:
                        st = os.lstat(abs_src)
                        needs_walk = st.st_uid != uid or st.st_gid != gid
                    except OSError:
                        needs_walk = True
                if needs_walk:
                    real_app_dir = os.path.realpath(app_dir)
                    exclude_abs = frozenset(
                        os.path.join(real_app_dir, *[q for q in ex.split("/") if q and q != "."])
                        for ex in exclude_rel_paths
                    )
                    _chown_tree_no_follow(
                        abs_src,
                        uid,
                        gid,
                        exclude_abs,
                        skip_matching=not recursive_chown,
                    )
    return abs_src


def _escape_compose_dollars(value: Any) -> Any:
    """Escape literal `$` as `$$` in rendered Compose values so Docker Compose never re-interpolates."""
    if isinstance(value, str):
        return value.replace("$", "$$")
    if isinstance(value, list):
        return [_escape_compose_dollars(item) for item in value]
    if isinstance(value, dict):
        return {k: _escape_compose_dollars(v) for k, v in value.items()}
    return value


def _validate_gpu_env_value(key: str, raw: Any, svc_name: str) -> str:
    if not isinstance(raw, str):
        raise BridgeRequestError(
            400, f'GPU setting "{key}" for service "{svc_name}" must be a string.'
        )
    value = raw.strip()
    if key == "NVIDIA_VISIBLE_DEVICES":
        if value not in ALLOWED_NVIDIA_VISIBLE_DEVICES:
            raise BridgeRequestError(
                400,
                f'Unsupported NVIDIA_VISIBLE_DEVICES "{raw}" for service "{svc_name}".',
            )
        return value
    if key == "NVIDIA_DRIVER_CAPABILITIES":
        parts = [part.strip() for part in value.split(",")]
        if (
            not parts
            or any(not part or part not in ALLOWED_NVIDIA_DRIVER_CAPABILITIES for part in parts)
            or len(set(parts)) != len(parts)
        ):
            raise BridgeRequestError(
                400,
                f'Unsupported NVIDIA_DRIVER_CAPABILITIES "{raw}" for service "{svc_name}".',
            )
        return ",".join(parts)
    raise BridgeRequestError(400, f'Forbidden Compose environment key "{key}".')


def validate_and_render_compose(
    compose_text: str,
    slug: str,
    app_dir: str,
    env_map: dict[str, str],
    env_file_override: str | None,
    *,
    prepare_volumes: bool = False,
    recursive_chown: bool = True,
    default_docker_runtime: str | None = None,
) -> dict[str, Any]:
    """
    Structurally validates every section of an app's docker-compose.yml against
    Locked Apartment boundaries and returns a self-contained JSON-serializable
    Compose structure with canonical host paths inside `app_dir`.
    """
    doc = parse_simple_yaml(compose_text)
    unknown_top = set(doc.keys()) - ALLOWED_TOP_LEVEL_COMPOSE_KEYS
    if unknown_top:
        raise BridgeRequestError(
            400,
            f"Unsupported top-level Compose keys: {', '.join(sorted(unknown_top))}.",
        )

    networks = doc.get("networks")
    if not isinstance(networks, dict) or set(networks.keys()) != {"app_net"}:
        raise BridgeRequestError(
            400,
            'Compose networks must define only isolated bridge network "app_net".',
        )
    app_net_cfg = networks["app_net"]
    if app_net_cfg is not None:
        if not isinstance(app_net_cfg, dict):
            raise BridgeRequestError(400, "Invalid app_net configuration.")
        if set(app_net_cfg.keys()) - {"driver"}:
            raise BridgeRequestError(400, "app_net may only specify driver: bridge.")
        if app_net_cfg.get("driver", "bridge") != "bridge":
            raise BridgeRequestError(400, "app_net must use driver: bridge.")

    services = doc.get("services")
    if not isinstance(services, dict) or not (1 <= len(services) <= 4):
        raise BridgeRequestError(
            400, "Compose services must contain 1-4 service definitions."
        )

    service_names = set(str(k) for k in services.keys())
    vars_ctx = {"APP_SLUG": slug, **env_map}

    # Volume sources per service ("data/postgres", ...), so preparing one service's
    # storage never re-owns another service's nested storage (e.g. app ./data vs.
    # Postgres ./data/postgres).
    volume_sources_by_service: dict[str, list[str]] = {}
    for _svc_name, _svc_cfg in services.items():
        _srcs: list[str] = []
        if isinstance(_svc_cfg, dict) and isinstance(_svc_cfg.get("volumes"), list):
            for _vol in _svc_cfg["volumes"]:
                if isinstance(_vol, str) and _vol.startswith("./") and ":" in _vol:
                    _srcs.append(os.path.normpath(_vol.split(":", 1)[0][2:]).replace("\\", "/"))
        volume_sources_by_service[str(_svc_name)] = _srcs
    rendered_services: dict[str, Any] = {}

    for svc_name, svc_cfg in services.items():
        svc_key = str(svc_name)
        if not SERVICE_NAME_PATTERN.match(svc_key) or not isinstance(svc_cfg, dict):
            raise BridgeRequestError(
                400, f'Invalid Compose service definition "{svc_key}".'
            )
        forbidden_keys = set(svc_cfg.keys()) - ALLOWED_SERVICE_KEYS
        if forbidden_keys:
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": forbidden keys ({", ".join(sorted(forbidden_keys))}).',
            )

        out_svc: dict[str, Any] = dict(svc_cfg)

        uses_nvidia_gpu = False
        if "runtime" in svc_cfg:
            raw_runtime = svc_cfg.get("runtime")
            if svc_key != "app":
                raise BridgeRequestError(
                    400,
                    f'Compose isolation policy rejected "{slug}": only the main "app" service may set runtime.',
                )
            if not isinstance(raw_runtime, str) or raw_runtime.strip() != ALLOWED_GPU_RUNTIME:
                raise BridgeRequestError(
                    400,
                    f'Compose isolation policy rejected "{slug}": unsupported runtime "{raw_runtime}". Only "{ALLOWED_GPU_RUNTIME}" is allowed.',
                )
            out_svc["runtime"] = ALLOWED_GPU_RUNTIME
            uses_nvidia_gpu = True

        raw_image = svc_cfg.get("image")
        if not isinstance(raw_image, str):
            raise BridgeRequestError(
                400, f'Service "{svc_key}" must specify an image.'
            )
        resolved_image = _resolve_allowed_vars(
            raw_image, vars_ctx, {"APP_IMAGE"}, f"{svc_key}.image"
        )
        if not IMAGE_REF_PATTERN.match(resolved_image):
            raise BridgeRequestError(
                400, f'Invalid Docker image reference "{resolved_image}".'
            )
        out_svc["image"] = resolved_image

        if "container_name" in svc_cfg:
            raw_cname = svc_cfg["container_name"]
            if not isinstance(raw_cname, str):
                raise BridgeRequestError(400, "container_name must be a string.")
            resolved_cname = _resolve_allowed_vars(
                raw_cname, vars_ctx, {"APP_SLUG"}, f"{svc_key}.container_name"
            )
            expected_prefix = f"vpsagent-app-{slug}"
            if resolved_cname != expected_prefix and not resolved_cname.startswith(
                f"{expected_prefix}-"
            ):
                raise BridgeRequestError(
                    400,
                    f'container_name "{resolved_cname}" must be scoped to "{expected_prefix}".',
                )
            out_svc["container_name"] = resolved_cname

        if "user" in svc_cfg:
            raw_user = str(svc_cfg["user"]).strip()
            m_user = NUMERIC_USER_PATTERN.match(raw_user)
            if not m_user:
                raise BridgeRequestError(
                    400,
                    f'Service "{svc_key}" user must be numeric non-root "uid" or "uid:gid".',
                )
            uid = int(m_user.group(1))
            gid = int(m_user.group(2)) if m_user.group(2) is not None else None
            if uid < 1 or (gid is not None and gid < 1):
                raise BridgeRequestError(
                    400, f'Service "{svc_key}" cannot run as root user "{raw_user}".'
                )
            out_svc["user"] = raw_user

        out_svc["cpus"] = _validate_cpus(svc_cfg.get("cpus"), slug, svc_key)
        out_svc["mem_limit"] = _validate_mem_limit(
            svc_cfg.get("mem_limit"), slug, svc_key
        )
        out_svc["pids_limit"] = _validate_pids_limit(svc_cfg.get("pids_limit"), svc_key)
        if "shm_size" in svc_cfg:
            out_svc["shm_size"] = _validate_shm_size(svc_cfg["shm_size"], svc_key)
        out_svc["logging"] = _validate_logging(svc_cfg.get("logging"), svc_key)

        cap_drop = svc_cfg.get("cap_drop")
        if not isinstance(cap_drop, list) or "ALL" not in [
            str(c).upper() for c in cap_drop
        ]:
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": cap_drop must include ALL.',
            )

        sec_opt = svc_cfg.get("security_opt")
        if not isinstance(sec_opt, list):
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": security_opt must include no-new-privileges:true.',
            )
        sec_strings = [str(s) for s in sec_opt]
        if "no-new-privileges:true" not in sec_strings or any(
            "unconfined" in s.lower() for s in sec_strings
        ):
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": insecure security_opt.',
            )

        svc_nets = svc_cfg.get("networks")
        if svc_nets != ["app_net"] and (
            not isinstance(svc_nets, dict) or set(svc_nets.keys()) != {"app_net"}
        ):
            raise BridgeRequestError(
                400,
                f'Service "{svc_key}" may only connect to isolated network app_net.',
            )

        if "depends_on" in svc_cfg:
            deps = svc_cfg["depends_on"]
            if isinstance(deps, list):
                for dep in deps:
                    dep_name = str(dep)
                    if dep_name not in service_names or dep_name == svc_key:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" has invalid depends_on target "{dep_name}".',
                        )
            elif isinstance(deps, dict):
                for dep_name, dep_cfg in deps.items():
                    dep_str = str(dep_name)
                    if dep_str not in service_names or dep_str == svc_key:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" has invalid depends_on target "{dep_str}".',
                        )
                    if not isinstance(dep_cfg, dict) or set(dep_cfg.keys()) - {
                        "condition"
                    }:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" depends_on.{dep_str} only supports condition.',
                        )
                    cond = dep_cfg.get("condition", "service_started")
                    if cond not in ALLOWED_DEPENDS_ON_CONDITIONS:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" depends_on.{dep_str} has unsupported condition "{cond}".',
                        )
            else:
                raise BridgeRequestError(
                    400, f'Service "{svc_key}" depends_on must be a list or mapping.'
                )

        if "command" in svc_cfg:
            cmd_val = svc_cfg["command"]
            if isinstance(cmd_val, list):
                out_svc["command"] = [
                    _resolve_allowed_vars(
                        str(part),
                        vars_ctx,
                        ALLOWED_COMMAND_INTERPOLATION_VARS,
                        f"{svc_key}.command",
                    )
                    for part in cmd_val
                ]
            elif isinstance(cmd_val, str):
                out_svc["command"] = _resolve_allowed_vars(
                    cmd_val,
                    vars_ctx,
                    ALLOWED_COMMAND_INTERPOLATION_VARS,
                    f"{svc_key}.command",
                )
            else:
                raise BridgeRequestError(400, "command must be a string or list.")

        uses_app_env_file = False
        if "env_file" in svc_cfg:
            env_files = svc_cfg["env_file"]
            if not isinstance(env_files, list):
                raise BridgeRequestError(400, "env_file must be a list.")
            for entry in env_files:
                if isinstance(entry, str):
                    if entry != ".env":
                        raise BridgeRequestError(
                            400, "env_file may only reference '.env'."
                        )
                    uses_app_env_file = True
                elif isinstance(entry, dict):
                    if (
                        set(entry.keys()) - {"path", "required"}
                        or entry.get("path") != ".env"
                    ):
                        raise BridgeRequestError(
                            400, "env_file entries may only reference path '.env'."
                        )
                    req_flag = entry.get("required", True)
                    if not isinstance(req_flag, bool):
                        raise BridgeRequestError(
                            400, "env_file.required must be a boolean."
                        )
                    uses_app_env_file = True
                else:
                    raise BridgeRequestError(400, "Invalid env_file entry.")
            # Never pass `.env` to Docker Compose `env_file` (which expands `${VAR}` inside
            # double quotes). Instead inject parsed literal `env_map` values directly into
            # `environment` and escape `$` -> `$$` so every quote, newline, backslash, and
            # `$` arrives verbatim in the container.
            out_svc.pop("env_file", None)

        explicit_env: dict[str, Any] = {}
        if "environment" in svc_cfg:
            env_section = svc_cfg["environment"]
            if isinstance(env_section, dict):
                for ek, ev in env_section.items():
                    ek_str = str(ek)
                    if uses_nvidia_gpu and ek_str in GPU_MANAGED_ENV_KEYS:
                        explicit_env[ek_str] = _validate_gpu_env_value(ek_str, ev, svc_key)
                        continue
                    if ek_str in DISALLOWED_ENV_EXACT or ek_str.startswith(
                        DISALLOWED_ENV_PREFIXES
                    ):
                        raise BridgeRequestError(
                            400, f'Forbidden Compose environment key "{ek_str}".'
                        )
                    if isinstance(ev, str):
                        explicit_env[ek_str] = _resolve_allowed_vars(
                            ev,
                            vars_ctx,
                            ALLOWED_ENV_INTERPOLATION_VARS,
                            f"{svc_key}.environment.{ek_str}",
                        )
                    else:
                        explicit_env[ek_str] = ev
            elif isinstance(env_section, list):
                for item in env_section:
                    item_str = str(item)
                    if "=" not in item_str:
                        raise BridgeRequestError(
                            400, f'Compose environment entry "{item_str}" must be KEY=VALUE.'
                        )
                    k, v = item_str.split("=", 1)
                    k = k.strip()
                    if uses_nvidia_gpu and k in GPU_MANAGED_ENV_KEYS:
                        explicit_env[k] = _validate_gpu_env_value(k, v, svc_key)
                        continue
                    if k in DISALLOWED_ENV_EXACT or k.startswith(
                        DISALLOWED_ENV_PREFIXES
                    ):
                        raise BridgeRequestError(
                            400, f'Forbidden Compose environment key "{k}".'
                        )
                    explicit_env[k] = _resolve_allowed_vars(
                        v,
                        vars_ctx,
                        ALLOWED_ENV_INTERPOLATION_VARS,
                        f"{svc_key}.environment.{k}",
                    )
            else:
                raise BridgeRequestError(
                    400, "environment must be a mapping or list."
                )

        if uses_nvidia_gpu:
            explicit_env.setdefault("NVIDIA_VISIBLE_DEVICES", DEFAULT_NVIDIA_VISIBLE_DEVICES)
            explicit_env.setdefault(
                "NVIDIA_DRIVER_CAPABILITIES", DEFAULT_NVIDIA_DRIVER_CAPABILITIES
            )
        elif (default_docker_runtime or "").strip().lower() == ALLOWED_GPU_RUNTIME:
            # When the host's default Docker runtime is "nvidia", images with
            # NVIDIA_VISIBLE_DEVICES baked in must not silently inherit the GPU
            # while this app's GPU setting is off.
            explicit_env["NVIDIA_VISIBLE_DEVICES"] = "void"

        if uses_app_env_file or explicit_env:
            merged_env: dict[str, Any] = {}
            if uses_app_env_file:
                merged_env.update(env_map)
            merged_env.update(explicit_env)
            out_svc["environment"] = merged_env

        if "volumes" in svc_cfg:
            vols = svc_cfg["volumes"]
            if not isinstance(vols, list):
                raise BridgeRequestError(400, "volumes must be a list.")
            rewritten_vols: list[str] = []
            for vol in vols:
                if not isinstance(vol, str) or "$" in vol or ".." in vol:
                    raise BridgeRequestError(
                        400,
                        f'Compose isolation policy rejected "{slug}": unsafe volume mount.',
                    )
                if not RELATIVE_MOUNT_PATTERN.match(vol):
                    raise BridgeRequestError(
                        400,
                        f'Compose isolation policy rejected "{slug}": volume "{vol}" escapes ./data or ./workspace.',
                    )
                rel_src, rest = vol.split(":", 1)
                if prepare_volumes:
                    own_rel = os.path.normpath(rel_src[2:]).replace("\\", "/")
                    nested_other = frozenset(
                        other
                        for other_svc, other_srcs in volume_sources_by_service.items()
                        if other_svc != svc_key
                        for other in other_srcs
                        if other != own_rel and other.startswith(own_rel + "/")
                    )
                    abs_src = _prepare_service_volume_dir(
                        app_dir,
                        rel_src[2:],
                        out_svc.get("user"),
                        slug,
                        nested_other,
                        recursive_chown=recursive_chown,
                    )
                else:
                    abs_src = _validate_no_symlink_volume_source(
                        app_dir, rel_src[2:], slug
                    )
                rewritten_vols.append(f"{abs_src}:{rest}")
            out_svc["volumes"] = rewritten_vols

        if "healthcheck" in svc_cfg:
            hc = svc_cfg["healthcheck"]
            if not isinstance(hc, dict) or (set(hc.keys()) - ALLOWED_HEALTHCHECK_KEYS):
                raise BridgeRequestError(400, "Invalid healthcheck configuration.")
            hc_allowed = {"APP_PORT", "APP_SLUG", "POSTGRES_USER", "POSTGRES_DB"}
            if isinstance(hc.get("test"), str):
                hc_copy = dict(hc)
                hc_copy["test"] = _resolve_allowed_vars(
                    hc["test"], vars_ctx, hc_allowed, f"{svc_key}.healthcheck.test"
                )
                out_svc["healthcheck"] = hc_copy
            elif isinstance(hc.get("test"), list):
                hc_copy = dict(hc)
                hc_copy["test"] = [
                    _resolve_allowed_vars(
                        str(part),
                        vars_ctx,
                        hc_allowed,
                        f"{svc_key}.healthcheck.test",
                    )
                    for part in hc["test"]
                ]
                out_svc["healthcheck"] = hc_copy

        rendered_services[svc_key] = _escape_compose_dollars(out_svc)

    return {
        "services": rendered_services,
        "networks": {"app_net": {"driver": "bridge"}},
    }


def ensure_real_directory(dir_path: str, label: str) -> str:
    if not os.path.exists(dir_path):
        raise BridgeRequestError(500, f"{label} directory does not exist: {dir_path}")
    if os.path.islink(dir_path) or not os.path.isdir(dir_path):
        raise BridgeRequestError(
            400, f"Security boundary violation: {label} must be a real directory."
        )
    return os.path.realpath(dir_path)


def resolve_scoped_app_dir(
    apps_root: str, slug: str, *, require_exists: bool = True
) -> str:
    safe_slug = validate_slug(slug)
    real_root = ensure_real_directory(apps_root, "appsRoot")
    candidate = os.path.join(real_root, safe_slug)
    if not os.path.lexists(candidate):
        if require_exists:
            raise BridgeRequestError(
                404, f'App workspace "{safe_slug}" does not exist.'
            )
        return candidate
    if os.path.islink(candidate) or not os.path.isdir(candidate):
        raise BridgeRequestError(
            400,
            f'Security boundary violation: workspace "{safe_slug}" is not a real directory.',
        )
    real_candidate = os.path.realpath(candidate)
    if real_candidate != os.path.join(real_root, safe_slug):
        raise BridgeRequestError(
            400,
            f'Security boundary violation: workspace "{safe_slug}" escapes appsRoot.',
        )
    return real_candidate


def parse_compose_ps_output(raw_stdout: str) -> list[dict[str, Any]]:
    text = raw_stdout.strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [item for item in parsed if isinstance(item, dict)]
        except json.JSONDecodeError:
            return []
    items: list[dict[str, Any]] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                items.append(obj)
        except json.JSONDecodeError:
            continue
    return items


def derive_app_status(containers: list[dict[str, Any]]) -> str:
    if not containers:
        return "stopped"
    has_running = False
    for entry in containers:
        state = str(entry.get("State", "")).strip().lower()
        health = str(entry.get("Health", "")).strip().lower()
        exit_code = entry.get("ExitCode", 0)
        if state in ("restarting", "dead") or health == "unhealthy":
            return "error"
        if (
            state == "exited"
            and isinstance(exit_code, int)
            and exit_code not in (0, 143)
        ):
            return "error"
        if state == "running":
            has_running = True
    return "running" if has_running else "stopped"


def _extract_domains_from_caddy_text(text: str) -> set[str]:
    domains: set[str] = set()
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.endswith("{"):
            host = line[:-1].strip().lower()
            if DOMAIN_PATTERN.match(host):
                domains.add(host)
    return domains


# Inside Caddy's container, on its own data volume.
VISIT_NOTES_DIR = "/data/vpsagent-visits"
# VPSAgent's wake door. It has no port on the server, so only Caddy reaches it.
WAKE_UPSTREAM = "vpsagent-core:3004"
# Requests that failed do not count: scanners looking for weak spots must not keep apps awake.
# Per app: its newest visit that worked, else "<" and the oldest note there is, else nothing.
# "?" when the notes cannot be read. The older file is looked up last, because Caddy may move
# the current one there at any moment.
_READ_VISITS_SCRIPT = (
    """worked='^[{].*"status":[123][0-9][0-9][,}]'
newest() {
  [ -r "$1" ] || { echo '?'; return; }
  grep -qE "$worked" "$1"
  case $? in 0) grep -E "$worked" "$1" | tail -n 1 ;; 1) ;; *) echo '?' ;; esac
}
for slug in "$@"; do
"""
    f'  notes="{VISIT_NOTES_DIR}/$slug"\n'
    """  found=$(newest "$notes.log")
  if [ -z "$found" ]; then
    for old in "$notes"-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*.log; do :; done
    if [ -e "$old" ]; then
      found=$(newest "$old")
      [ -n "$found" ] || found="<$(head -n 1 "$old")"
      [ "$found" != "<" ] || found='?'
    fi
  fi
  printf '%s %s\n' "$slug" "$found"
done
echo; echo ==
exec wget -qO- http://127.0.0.1:2019/reverse_proxy/upstreams"""
)

_REMOVE_VISITS_SCRIPT = (
    f'rm -f "{VISIT_NOTES_DIR}/$1.log" '
    f'"{VISIT_NOTES_DIR}/$1"-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'
)


def _render_app_route(
    slug: str,
    domain: str,
    extra_domains: list[dict[str, Any]],
    internal_port: int,
    password: dict[str, str] | None = None,
    check_token: str | None = None,
    wakes_on_visit: bool = False,
) -> str:
    """
    One Caddy block per address, so `_extract_domains_from_caddy_text` finds them all and a
    certificate that cannot be issued for one address does not affect the others.
    """
    # Lets `check_app_addresses` recognise an answer of this server behind any proxy.
    # `header` runs before the password and the forwarding, so all of them carry it.
    check = (
        f"\t@vpsagent_check path {ADDRESS_CHECK_PATH}*\n"
        f"\theader @vpsagent_check {ADDRESS_CHECK_HEADER} {check_token or secrets.token_hex(16)}\n"
    )
    security_headers = (
        "\theader {\n"
        '\t\t?Strict-Transport-Security "max-age=31536000"\n'
        '\t\t?X-Content-Type-Options "nosniff"\n'
        '\t\t?Referrer-Policy "strict-origin-when-cross-origin"\n'
        "\t\t-Server\n"
        "\t}\n"
    )
    upstream = f"\treverse_proxy vpsagent-app-{slug}:{internal_port}"
    if password is None:
        upstream = f"{upstream}\n"
        serve = f"{check}\tencode zstd gzip\n{security_headers}{upstream}"
    else:
        upstream = (
            f"{upstream} {{\n"
            # The app must not learn the password, and no proxy in front may keep a copy of
            # a page and show it to somebody who never entered it.
            "\t\theader_up -Authorization\n"
            '\t\theader_down Cache-Control "private, no-store"\n'
            "\t\theader_down CDN-Cache-Control no-store\n"
            "\t}\n"
        )
        serve = (
            f"{check}"
            "\tencode zstd gzip\n"
            f"{security_headers}"
            '\tbasic_auth bcrypt "Private app" {\n'
            f"\t\t{password['user']} {password['hash']}\n"
            "\t}\n"
            f"{upstream}"
        )
    if wakes_on_visit:
        serve += _render_wake_on_visit(slug, upstream)
    # Browsers remember a permanent redirect. The time limit lets the owner swap addresses
    # later without sending returning visitors in circles.
    forward = (
        f"{check}"
        '\theader Cache-Control "max-age=3600"\n'
        f"\tredir https://{domain}{{uri}} 308\n"
    )
    blocks = [f"{domain} {{\n{serve}}}\n"]
    for extra in extra_domains:
        body = forward if extra["redirect"] else serve
        blocks.append(f"{extra['domain']} {{\n{body}}}\n")
    return f"# Managed by VPSAgent Runtime Bridge for app: {slug}\n" + "".join(blocks)


def _render_wake_on_visit(slug: str, upstream: str) -> str:
    """
    For an app that may sleep. Falling asleep and waking never change this file: loading Caddy
    again would cut the live connections of every app.

    - Notes when a request came and whether it worked, and nothing else about it.
    - When the app cannot be reached at all, asks VPSAgent to wake this one app and then sends
      the same request on. The visitor cannot choose the app, and a wrong app password
      ends before this point. A request the app already began to answer is never repeated.
    """
    return (
        "\tlog_skip @vpsagent_check\n"
        "\tlog {\n"
        f"\t\toutput file {VISIT_NOTES_DIR}/{slug}.log {{\n"
        "\t\t\troll_size 1MiB\n"
        "\t\t\troll_keep 1\n"
        # `app_visits` reads the older file too.
        "\t\t\troll_uncompressed\n"
        "\t\t}\n"
        "\t\tformat filter {\n"
        "\t\t\twrap json\n"
        "\t\t\tfields {\n"
        "\t\t\t\trequest delete\n"
        "\t\t\t\tresp_headers delete\n"
        "\t\t\t\tuser_id delete\n"
        "\t\t\t}\n"
        "\t\t}\n"
        "\t}\n"
        "\thandle_errors {\n"
        "\t\t@vpsagent_asleep {\n"
        '\t\t\texpression `{err.status_code} == 502 && {err.message}.contains("dial")`\n'
        f"\t\t\tnot path {ADDRESS_CHECK_PATH}*\n"
        "\t\t}\n"
        "\t\thandle @vpsagent_asleep {\n"
        f"\t\t\tforward_auth {WAKE_UPSTREAM} {{\n"
        f"\t\t\t\turi /wake/{slug}\n"
        "\t\t\t\theader_up -Authorization\n"
        "\t\t\t\theader_up -Cookie\n"
        "\t\t\t}\n"
        + "".join(f"\t\t{line}\n" for line in upstream.splitlines())
        + "\t\t}\n"
        "\t}\n"
    )


def _parse_app_route(slug: str, text: str) -> dict[str, Any] | None:
    """Reads a file of `_render_app_route`, also an older one. None if it has another shape."""
    upstream = re.compile(rf"reverse_proxy vpsagent-app-{re.escape(slug)}:(\d{{1,5}})(?: \{{)?")
    blocks: list[dict[str, Any]] = []
    port: int | None = None
    token: str | None = None
    wakes_on_visit = False
    for line in text.splitlines():
        if not line or line.startswith(("#", "}")):
            continue
        if not line[0].isspace():
            host = line[:-2] if line.endswith(" {") else ""
            if not DOMAIN_PATTERN.match(host):
                return None
            blocks.append({"domain": host, "redirect": None})
            continue
        words = line.split()
        if not words:
            continue
        served = upstream.fullmatch(line.strip())
        if not blocks:
            return None
        if served:
            blocks[-1]["redirect"] = False
            port = int(served.group(1))
        elif words[0] == "redir":
            blocks[-1]["redirect"] = True
        elif words[0] == "header" and ADDRESS_CHECK_HEADER in words:
            token = words[-1]
        elif words[:2] == ["forward_auth", WAKE_UPSTREAM]:
            wakes_on_visit = True
    if port is None or blocks[0]["redirect"] or any(b["redirect"] is None for b in blocks):
        return None
    return {
        "domain": blocks[0]["domain"],
        "extraDomains": blocks[1:],
        "internalPort": port,
        "checkToken": token,
        "wakesOnVisit": wakes_on_visit,
    }


def _host_public_ips() -> set[str]:
    """Public addresses this machine itself has. Empty behind the NAT of some clouds."""
    found: list[str] = []
    for family, target in ((socket.AF_INET, "192.0.2.1"), (socket.AF_INET6, "2001:db8::1")):
        try:
            # Connecting a UDP socket sends nothing. It only picks the outgoing address.
            with socket.socket(family, socket.SOCK_DGRAM) as sock:
                sock.connect((target, 9))
                found.append(sock.getsockname()[0])
        except OSError:
            continue
    try:
        with open("/proc/net/if_inet6", encoding="ascii") as fh:
            found.extend(str(ipaddress.IPv6Address(int(line.split()[0], 16))) for line in fh)
    except (OSError, ValueError, IndexError):
        pass
    return {ip for ip in found if ipaddress.ip_address(ip).is_global}


def _https_probe(domain: str, ip: str, path: str, *, verify: bool, port: int = 443) -> dict[str, Any]:
    """
    One HTTPS request to exactly this IP address, without following redirects. `kind` is
    "answer", "slow" (secure connection, but no answer), "tls", "closed" or "no_route".
    """
    deadline = time.monotonic() + 6.0
    context = ssl.create_default_context()
    if not verify:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    try:
        raw_sock = socket.create_connection((ip, port), timeout=3.0)
    except OSError as exc:
        unreachable = (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EADDRNOTAVAIL)
        return {"kind": "no_route" if exc.errno in unreachable else "closed"}
    with raw_sock:
        try:
            sock = context.wrap_socket(raw_sock, server_hostname=domain)
        except (OSError, ValueError):
            return {"kind": "tls"}
        with sock:
            data = b""
            try:
                sock.sendall(
                    f"GET {path} HTTP/1.1\r\nHost: {domain}\r\nAccept: */*\r\n"
                    "User-Agent: VPSAgent-address-check\r\nConnection: close\r\n\r\n".encode("ascii")
                )
                while b"\r\n\r\n" not in data and len(data) < 32_768:
                    sock.settimeout(max(0.05, deadline - time.monotonic()))
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    data += chunk
            except OSError:
                pass
    head, found, _ = data.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    status = re.match(r"HTTP/1\.[01] (\d{3})\b", lines[0])
    if not found or status is None:
        return {"kind": "slow"}
    headers = {
        name.strip().lower(): value.strip()
        for name, colon, value in (line.partition(":") for line in lines[1:])
        if colon
    }
    return {"kind": "answer", "status": int(status.group(1)), "headers": headers}


def _judge_address_probe(
    reply: dict[str, Any],
    *,
    url: str,
    token: str | None,
    forward_to: str | None,
    needs_password: bool,
    is_own_ip: bool | None,
) -> tuple[str, str]:
    """State and reason for one IP address of a domain. `is_own_ip` is None when not known."""
    kind = reply["kind"]
    if kind == "answer":
        status = reply["status"]
        headers = reply["headers"]
        location = headers.get("location", "") if 300 <= status < 400 else ""
        forwards = forward_to is not None and location.startswith(f"https://{forward_to}/")
        if token is not None and headers.get(ADDRESS_CHECK_HEADER.lower()) == token:
            if forward_to is not None:
                return ("working", "forwards") if forwards else ("unknown", "wrong_forward")
            if needs_password:
                return ("working", "asks_password") if status == 401 else ("unprotected", "no_password")
            return ("working", "app_down" if status in (502, 503, 504) else "ok")
        if location == url:
            return "tls_failed", "proxy_unencrypted"
        if forwards:
            return "working", "forwards_elsewhere"
        # Cloudflare sets this header on every answer, and uses 52x for "no server behind me".
        if "cf-ray" in headers:
            if status in (525, 526):
                return "tls_failed", "proxy_tls"
            if 520 <= status <= 530:
                return "not_pointing", "proxy_no_server"
            if status in (403, 429, 503):
                return "unknown", "proxy_blocked"
        if token is None:
            return "unknown", "no_marker"
        return ("unknown", "unexpected_answer") if is_own_ip else ("not_pointing", "other_site")
    if kind == "slow":
        return ("working", "app_down") if is_own_ip else ("unknown", "no_answer")
    if kind == "tls":
        if is_own_ip is None:
            return "tls_failed", "not_ready_or_elsewhere"
        return ("tls_failed", "not_ready") if is_own_ip else ("not_pointing", "other_ip")
    if is_own_ip:
        return "unknown", "port_closed"
    return ("unknown", "no_answer") if is_own_ip is None else ("not_pointing", "other_ip")


def _check_address(
    address: dict[str, Any],
    *,
    main_domain: str,
    token: str | None,
    needs_password: bool,
    server_ips: set[str],
    resolver: DnsResolver,
    probe: Callable[..., dict[str, Any]],
) -> dict[str, Any]:
    """Visits one saved address the way a visitor would and says where it ends up."""
    domain = address["domain"]
    forward_to = main_domain if address["redirect"] else None

    def result(state: str, reason: str, points_to: list[str] | None = None) -> dict[str, Any]:
        return {
            "domain": domain,
            "redirect": address["redirect"],
            "state": state,
            "reason": reason,
            "pointsTo": points_to or [],
        }

    try:
        found = list(dict.fromkeys(ip.split("%", 1)[0] for ip in resolver(domain, 443)))
    except socket.gaierror as exc:
        missing = (socket.EAI_NONAME, getattr(socket, "EAI_NODATA", socket.EAI_NONAME))
        if exc.errno in missing:
            return result("not_pointing", "no_record")
        return result("unknown", "dns_failed")
    except (OSError, UnicodeError):
        return result("unknown", "dns_failed")
    # Two of each kind are enough to notice an old record that was left behind.
    ips = [ip for ip in found if ":" not in ip][:2] + [ip for ip in found if ":" in ip][:2]
    if not ips:
        return result("not_pointing", "no_record")
    if any(ipaddress.ip_address(ip).is_loopback for ip in ips):
        # The name of this machine in /etc/hosts. Other computers get another answer.
        return result("unknown", "own_name")
    for ip in ips:
        try:
            _assert_public_ip_address(ip, domain)
        except BridgeRequestError:
            return result("not_pointing", "private_ip", ips)

    path = f"{ADDRESS_CHECK_PATH}{secrets.token_hex(8)}"
    verdicts: dict[str, tuple[str, str]] = {}
    unreachable: list[str] = []
    for ip in ips:
        reply = probe(domain, ip, path, verify=True)
        if reply["kind"] == "no_route":
            unreachable.append(ip)
            continue
        verdict = _judge_address_probe(
            reply,
            url=f"https://{domain}{path}",
            token=token,
            forward_to=forward_to,
            needs_password=needs_password,
            is_own_ip=(ip in server_ips) if server_ips else None,
        )
        if reply["kind"] == "tls" and ip not in server_ips:
            # Browsers refuse a bad certificate too, but it can still be this server.
            again = probe(domain, ip, path, verify=False)
            if token and again.get("headers", {}).get(ADDRESS_CHECK_HEADER.lower()) == token:
                verdict = ("tls_failed", "not_ready")
        verdicts[ip] = verdict

    if not verdicts:
        return result("unknown", "no_answer", ips)
    good = [ip for ip, (state, _) in verdicts.items() if state == "working"]
    # Browsers skip a closed address of this same server and use the one that works.
    bad = [ip for ip, (_, why) in verdicts.items() if ip not in good and why != "port_closed"]
    if any(ip in server_ips for ip in good):
        # Nobody but this server is behind its own IP address, so a second one that cannot
        # be reached from here (often IPv6) is a leftover that some visitors do get.
        bad += [ip for ip in unreachable if ip not in server_ips]
    if good and bad:
        return result("not_pointing", "mixed", bad)
    here = [ip for ip in verdicts if ip in server_ips]
    if here and len(here) < len(verdicts):
        return result("not_pointing", "mixed", [ip for ip in verdicts if ip not in here])
    state, reason = verdicts[good[0] if good else next(iter(verdicts))]
    return result(state, reason, ips)


# -- turning on a server on the same local network ------------------------------------------
#
# A server that is off can only be reached by its network card, with a "magic packet" sent by
# another machine on the same local network. Rented cloud servers do not support this.
SIOCGIFADDR = 0x8915
SIOCETHTOOL = 0x8946
ETHTOOL_GWOL = 5
ETHTOOL_SWOL = 6
WAKE_MAGIC = 1 << 5
LOCAL_NETWORKS = tuple(
    ipaddress.IPv4Network(network) for network in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)


def _wol_ioctl(device: str, command: int, wol_options: int = 0) -> tuple[int, int]:
    """Asks (ETHTOOL_GWOL) or sets (ETHTOOL_SWOL) how a card may wake: (supported, enabled)."""
    if fcntl is None:
        raise OSError("Not available on this system.")
    # struct ethtool_wolinfo: cmd, supported, wolopts, sopass[6]
    info = ctypes.create_string_buffer(struct.pack("=III6x", command, 0, wol_options), 20)
    request = struct.pack("16sP16x", device.encode("ascii"), ctypes.addressof(info))
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        fcntl.ioctl(sock.fileno(), SIOCETHTOOL, request)
    _, supported, enabled = struct.unpack_from("=III", info.raw)
    return supported, enabled


def _default_route_device() -> str | None:
    with open("/proc/net/route", encoding="ascii") as fh:
        rows = [line.split() for line in fh.readlines()[1:]]
    routes = [(int(r[6]), r[0]) for r in rows if len(r) > 7 and r[1] == r[7] == "00000000"]
    return min(routes)[1] if routes else None


def wake_card() -> dict[str, str] | None:
    """This server's own network card, when another machine could wake the server through it."""
    try:
        device = _default_route_device()
        if not device or not _wol_ioctl(device, ETHTOOL_GWOL)[0] & WAKE_MAGIC:
            return None
        with open(f"/sys/class/net/{device}/address", encoding="ascii") as fh:
            mac = fh.read(32).strip().lower()
        request = struct.pack("16s240x", device.encode("ascii"))
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            answer = fcntl.ioctl(sock.fileno(), SIOCGIFADDR, request)
        ip = socket.inet_ntoa(answer[20:24])
        _validate_wake_target({"mac": mac, "ip": ip})
    except (OSError, ValueError, BridgeRequestError):
        return None
    return {"mac": mac, "ip": ip}


def allow_wake_up() -> None:
    """Best effort, before a shutdown: many cards ignore magic packets until told otherwise."""
    try:
        device = _default_route_device()
        if not device:
            return
        supported, enabled = _wol_ioctl(device, ETHTOOL_GWOL)
        if supported & WAKE_MAGIC and not enabled & WAKE_MAGIC:
            _wol_ioctl(device, ETHTOOL_SWOL, enabled | WAKE_MAGIC)
    except (OSError, ValueError):
        pass


def _validate_wake_target(payload: dict[str, Any]) -> tuple[str, str]:
    mac, ip = payload.get("mac"), payload.get("ip")
    if payload.keys() != {"mac", "ip"} or not isinstance(mac, str) or not isinstance(ip, str):
        raise BridgeRequestError(400, "Fields 'mac' and 'ip' are required.")
    # An odd first byte means a group of cards, never one server.
    if not re.fullmatch(r"[0-9a-f]{2}(:[0-9a-f]{2}){5}", mac) or int(mac[:2], 16) & 1:
        raise BridgeRequestError(400, "Field 'mac' is invalid.")
    try:
        address = ipaddress.IPv4Address(ip)
    except ValueError:
        raise BridgeRequestError(400, "Field 'ip' is invalid.") from None
    if not any(address in network for network in LOCAL_NETWORKS):
        raise BridgeRequestError(400, "Field 'ip' must be on a local network.")
    return mac, ip


def _is_neighbour(mac: str, ip: str) -> bool:
    with open("/proc/net/arp", encoding="ascii") as fh:
        rows = [line.split() for line in fh.readlines()[1:]]
    return any(len(r) > 3 and r[0] == ip and r[3].lower() == mac for r in rows)


def wake_target_nearby(payload: dict[str, Any]) -> dict[str, Any]:
    """
    Whether a server that is on now shares a local network with this one. Only then does the
    system know its card's address first-hand, so a wrong claim by that server changes nothing.
    """
    mac, ip = _validate_wake_target(payload)
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.sendto(b"\0", (ip, 9))  # makes the system look up the card's address
        for _ in range(10):
            if _is_neighbour(mac, ip):
                return {"nearby": True}
            time.sleep(0.1)
    except OSError:
        pass
    return {"nearby": False}


def send_wake_signal(payload: dict[str, Any]) -> dict[str, Any]:
    mac, ip = _validate_wake_target(payload)
    packet = b"\xff" * 6 + bytes.fromhex(mac.replace(":", "")) * 16
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as route:
            route.connect((ip, 9))  # sends nothing, only picks the network card to use
            source = route.getsockname()[0]
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_BROADCAST, 1)
            sock.bind((source, 0))
            for _ in range(3):
                sock.sendto(packet, ("255.255.255.255", 9))
    except OSError:
        raise BridgeRequestError(503, "Could not send the wake-up signal.") from None
    return {"sent": True}


WHOLE_DISK_DEVICE_RE = re.compile(
    r"^(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+)$"
)
IGNORED_NET_PREFIXES = (
    "lo",
    "docker",
    "veth",
    "br-",
    "virbr",
    "cni",
    "flannel",
    "tailscale",
    "wg",
    "tun",
    "tap",
    "utun",
    "sit",
    "gre",
)
HUMAN_SIZE_RE = re.compile(
    r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)?\s*$"
)
PSI_VALUE_RE = re.compile(r"\b(avg10|avg60|avg300)=([0-9]+(?:\.[0-9]+)?)")


def parse_proc_stat_cpu(text: str) -> tuple[int, int, int, int, int, int] | None:
    """Parses the aggregate `cpu` line of /proc/stat -> (user, system, iowait, steal, idle, total)."""
    for line in text.splitlines():
        if not line.startswith("cpu "):
            continue
        parts = line.split()[1:]
        if len(parts) < 4:
            return None
        try:
            vals = [int(p) for p in parts]
        except ValueError:
            return None
        user = vals[0] + (vals[1] if len(vals) > 1 else 0)
        system = (
            vals[2]
            + (vals[5] if len(vals) > 5 else 0)
            + (vals[6] if len(vals) > 6 else 0)
        )
        idle = vals[3]
        iowait = vals[4] if len(vals) > 4 else 0
        steal = vals[7] if len(vals) > 7 else 0
        total = user + system + idle + iowait + steal
        return (user, system, iowait, steal, idle, total)
    return None

def compute_cpu_breakdown(
    prev: tuple[int, int, int, int, int, int],
    curr: tuple[int, int, int, int, int, int],
) -> tuple[float, dict[str, float]] | None:
    d_user = max(0, curr[0] - prev[0])
    d_sys = max(0, curr[1] - prev[1])
    d_iowait = max(0, curr[2] - prev[2])
    d_steal = max(0, curr[3] - prev[3])
    d_idle = max(0, curr[4] - prev[4])
    d_total = d_user + d_sys + d_iowait + d_steal + d_idle
    if d_total <= 0:
        return None
    user_pct = round(min(100.0, (d_user / d_total) * 100.0), 1)
    sys_pct = round(min(100.0, (d_sys / d_total) * 100.0), 1)
    iowait_pct = round(min(100.0, (d_iowait / d_total) * 100.0), 1)
    steal_pct = round(min(100.0, (d_steal / d_total) * 100.0), 1)
    idle_pct = round(min(100.0, (d_idle / d_total) * 100.0), 1)
    busy_pct = round(min(100.0, max(0.0, ((d_total - d_idle) / d_total) * 100.0)), 1)
    return (
        busy_pct,
        {
            "userPercent": user_pct,
            "systemPercent": sys_pct,
            "iowaitPercent": iowait_pct,
            "stealPercent": steal_pct,
            "idlePercent": idle_pct,
        },
    )


def parse_proc_diskstats(text: str) -> tuple[int, int]:
    """Parses /proc/diskstats into total (read_bytes, write_bytes) avoiding partition double-counting."""
    whole_read = 0
    whole_write = 0
    whole_found = False
    fallback_read = 0
    fallback_write = 0
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 10:
            continue
        dev = parts[2]
        if dev.startswith(("loop", "ram", "zram")):
            continue
        try:
            sectors_read = int(parts[5])
            sectors_written = int(parts[9])
        except ValueError:
            continue
        if WHOLE_DISK_DEVICE_RE.match(dev):
            whole_found = True
            whole_read += sectors_read * 512
            whole_write += sectors_written * 512
        else:
            fallback_read += sectors_read * 512
            fallback_write += sectors_written * 512
    if whole_found:
        return (whole_read, whole_write)
    return (fallback_read, fallback_write)


def parse_proc_net_dev(text: str) -> tuple[int, int]:
    """Parses /proc/net/dev into external (rx_bytes, tx_bytes), ignoring loopback & Docker bridges."""
    rx_total = 0
    tx_total = 0
    for line in text.splitlines():
        if ":" not in line:
            continue
        iface, rest = line.split(":", 1)
        name = iface.strip()
        if not name or name == "lo" or name.startswith(IGNORED_NET_PREFIXES):
            continue
        cols = rest.split()
        if len(cols) < 9:
            continue
        try:
            rx_total += int(cols[0])
            tx_total += int(cols[8])
        except ValueError:
            continue
    return (rx_total, tx_total)


def parse_proc_pressure_text(text: str) -> dict[str, float | None] | None:
    """Parses a single /proc/pressure/{cpu,memory,io} file."""
    some: dict[str, float] = {}
    full: dict[str, float] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("some "):
            for key, val in PSI_VALUE_RE.findall(stripped):
                some[key] = round(float(val), 2)
        elif stripped.startswith("full "):
            for key, val in PSI_VALUE_RE.findall(stripped):
                full[key] = round(float(val), 2)
    if "avg10" not in some:
        return None
    return {
        "someAvg10": some.get("avg10", 0.0),
        "someAvg60": some.get("avg60", 0.0),
        "someAvg300": some.get("avg300", 0.0),
        "fullAvg10": full.get("avg10") if "avg10" in full else None,
        "fullAvg60": full.get("avg60") if "avg60" in full else None,
        "fullAvg300": full.get("avg300") if "avg300" in full else None,
    }


def read_host_pressure() -> dict[str, dict[str, float | None] | None]:
    result: dict[str, dict[str, float | None] | None] = {
        "cpu": None,
        "memory": None,
        "io": None,
    }
    for key in ("cpu", "memory", "io"):
        try:
            with open(f"/proc/pressure/{key}", "r", encoding="utf-8") as fh:
                result[key] = parse_proc_pressure_text(fh.read())
        except OSError:
            result[key] = None
    return result


def parse_human_size_to_mb(raw: str) -> float:
    """Parses Docker stats byte strings like '128.4MiB', '1.2GiB', '45.6kB', '0B' into MB."""
    match = HUMAN_SIZE_RE.match(raw or "")
    if not match:
        return 0.0
    value = float(match.group(1))
    unit = (match.group(2) or "B").strip()
    scale_map = {
        "B": 1.0 / (1024.0 * 1024.0),
        "KiB": 1.0 / 1024.0,
        "MiB": 1.0,
        "GiB": 1024.0,
        "TiB": 1024.0 * 1024.0,
        "kB": 1000.0 / (1024.0 * 1024.0),
        "KB": 1000.0 / (1024.0 * 1024.0),
        "MB": 1_000_000.0 / (1024.0 * 1024.0),
        "GB": 1_000_000_000.0 / (1024.0 * 1024.0),
        "TB": 1_000_000_000_000.0 / (1024.0 * 1024.0),
    }
    factor = scale_map.get(unit)
    if factor is None:
        factor = scale_map.get(unit.upper(), 1.0 / (1024.0 * 1024.0))
    return round(max(0.0, value * factor), 2)


def parse_docker_pair_to_mb(raw: str) -> tuple[float, float]:
    """Parses '12.4MB / 3.1MB' or '128MiB / 512MiB' pairs."""
    if not raw or "/" not in raw:
        return (0.0, 0.0)
    left, right = raw.split("/", 1)
    return (parse_human_size_to_mb(left), parse_human_size_to_mb(right))


def parse_percent_string(raw: str) -> float:
    cleaned = (raw or "").strip().rstrip("%").strip()
    try:
        return round(max(0.0, float(cleaned)), 2)
    except ValueError:
        return 0.0


def classify_container_role(
    name: str,
    compose_project: str = "",
    compose_service: str = "",
    managed_slugs: set[str] | None = None,
) -> tuple[str | None, str]:
    """
    Maps a Docker container to (appSlug, role) where role in app|companion|core|other.
    Security: Never assigns an appSlug from an untrusted container name alone — requires
    authoritative Compose project & service labels (and managed_slugs membership when supplied).
    """
    proj = (compose_project or "").strip().lower()
    svc = (compose_service or "").strip().lower()
    cname = (name or "").strip().lstrip("/")
    cname_lower = cname.lower()

    if (
        proj in ("vpsagent", "vpsagent-core", "bootstrap")
        or cname_lower in ("vpsagent-api", "vpsagent-caddy", "vpsagent-core")
        or cname_lower.startswith("vpsagent-core-")
    ):
        return (None, "core")

    if proj.startswith("vpsagent-") and svc in ("app", "postgres", "redis"):
        slug = proj[len("vpsagent-") :]
        if SLUG_PATTERN.match(slug) and (
            managed_slugs is None or slug in managed_slugs
        ):
            if svc in ("postgres", "redis"):
                return (slug, "companion")
            return (slug, "app")

    return (None, "other")


def parse_docker_stats_output(
    stats_stdout: str,
    container_meta: dict[str, tuple[str, str]] | None = None,
    managed_slugs: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Parses `docker stats --no-stream --format '{{json .}}'` lines into structured records."""
    meta = container_meta or {}
    rows: list[dict[str, Any]] = []
    for line in stats_stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        cid = str(obj.get("ID") or obj.get("Container") or "").strip()
        cname = str(obj.get("Name") or cid).strip().lstrip("/")
        if not cid and not cname:
            continue

        proj, svc = meta.get(cid) or meta.get(cid[:12]) or meta.get(cname) or ("", "")
        app_slug, role = classify_container_role(
            cname, proj, svc, managed_slugs=managed_slugs
        )
        mem_used_mb, mem_limit_mb = parse_docker_pair_to_mb(str(obj.get("MemUsage") or ""))
        net_rx_mb, net_tx_mb = parse_docker_pair_to_mb(str(obj.get("NetIO") or ""))
        blk_read_mb, blk_write_mb = parse_docker_pair_to_mb(str(obj.get("BlockIO") or ""))
        try:
            pids = max(0, int(str(obj.get("PIDs") or "0").strip()))
        except ValueError:
            pids = 0

        rows.append(
            {
                "id": cid[:12] if cid else cname,
                "name": cname,
                "appSlug": app_slug,
                "role": role,
                "cpuPercent": parse_percent_string(str(obj.get("CPUPerc") or "0%")),
                "memoryUsedMb": mem_used_mb,
                "memoryLimitMb": mem_limit_mb if mem_limit_mb > 0 else None,
                "memoryPercent": parse_percent_string(str(obj.get("MemPerc") or "0%")),
                "netRxMb": net_rx_mb,
                "netTxMb": net_tx_mb,
                "blockReadMb": blk_read_mb,
                "blockWriteMb": blk_write_mb,
                "pids": pids,
            }
        )

    rows.sort(key=lambda r: (r["cpuPercent"], r["memoryUsedMb"]), reverse=True)
    return rows


def parse_proc_pid_stat(
    stat_text: str,
) -> tuple[int, str, str, int, int, int] | None:
    """
    Parses a single /proc/<pid>/stat line into:
      (pid, comm, state, cpu_ticks, starttime_ticks, rss_pages)
    Uses short `comm` name only — never touches cmdline or environment variables.
    """
    lparen = stat_text.find("(")
    rparen = stat_text.rfind(")")
    if lparen <= 0 or rparen <= lparen:
        return None
    try:
        pid = int(stat_text[:lparen].strip())
    except ValueError:
        return None
    comm = stat_text[lparen + 1 : rparen].strip()[:40]
    after = stat_text[rparen + 1 :].split()
    # Field indices after "(comm)": 0=state(3), 6=flags(9), 11=utime(14), 12=stime(15), 19=starttime(22), 21=rss(24)
    if len(after) < 22 or not comm:
        return None
    try:
        state = after[0][:8]
        flags = int(after[6])
        utime = int(after[11])
        stime = int(after[12])
        starttime = int(after[19])
        rss_pages = max(0, int(after[21]))
    except ValueError:
        return None
    if (flags & 0x200000) and rss_pages == 0:
        return None
    return (pid, comm, state, max(0, utime + stime), starttime, rss_pages)


def compute_process_cpu_deltas(
    prev_snapshot: dict[tuple[int, int], tuple[str, str, int, int]],
    curr_snapshot: dict[tuple[int, int], tuple[str, str, int, int]],
    elapsed_s: float,
    *,
    clk_tck: float = 100.0,
    page_size: int = 4096,
    mem_total_kb: int = 0,
    limit: int = 12,
) -> list[dict[str, Any]]:
    """
    Computes live interval CPU% for processes matched by (pid, starttime_ticks)
    so PID reuse never corrupts deltas and spikes on long-running workers rank accurately.
    """
    all_procs: list[dict[str, Any]] = []
    safe_elapsed = max(0.01, float(elapsed_s))
    safe_clk = max(1.0, float(clk_tck))
    for key, (comm, state, cpu_ticks, rss_pages) in curr_snapshot.items():
        pid = key[0]
        prev = prev_snapshot.get(key)
        if prev is not None:
            d_ticks = max(0, cpu_ticks - prev[2])
            cpu_pct = round((d_ticks / safe_clk) / safe_elapsed * 100.0, 1)
        else:
            cpu_pct = 0.0
        rss_kb = (rss_pages * page_size) / 1024.0
        mem_mb = round(rss_kb / 1024.0, 1)
        mem_pct = (
            round(min(100.0, max(0.0, (rss_kb / mem_total_kb) * 100.0)), 1)
            if mem_total_kb > 0
            else 0.0
        )
        if cpu_pct == 0.0 and rss_pages == 0:
            continue
        all_procs.append(
            {
                "pid": pid,
                "name": comm,
                "cpuPercent": cpu_pct,
                "memoryPercent": mem_pct,
                "memoryMb": mem_mb,
                "state": state,
            }
        )

    by_cpu = heapq.nlargest(
        8, all_procs, key=lambda p: (p["cpuPercent"], p["memoryMb"])
    )
    by_mem = heapq.nlargest(
        8, all_procs, key=lambda p: (p["memoryMb"], p["cpuPercent"])
    )

    picked: list[dict[str, Any]] = []
    seen_pids: set[int] = set()
    for bucket in (by_cpu, by_mem):
        for proc in bucket:
            if proc["pid"] in seen_pids:
                continue
            seen_pids.add(proc["pid"])
            picked.append(proc)
            if len(picked) >= limit:
                break
        if len(picked) >= limit:
            break

    picked.sort(key=lambda p: (p["cpuPercent"], p["memoryMb"]), reverse=True)
    return picked[:limit]


class ProcessCpuTracker:
    """Thread-safe /proc/<pid>/stat interval CPU tracker keyed by (pid, starttime)."""

    def __init__(self, cold_sample_sleep_s: float = 0.1) -> None:
        self._lock = threading.Lock()
        self._cold_sample_sleep_s = max(0.0, float(cold_sample_sleep_s))
        self._prev_snapshot: dict[tuple[int, int], tuple[str, str, int, int]] | None = None
        self._prev_mono: float | None = None
        self._last_result: list[dict[str, Any]] = []
        self._mem_total_kb: int | None = None
        try:
            self._clk_tck = float(os.sysconf("SC_CLK_TCK"))
        except (AttributeError, ValueError, OSError):
            self._clk_tck = 100.0
        try:
            self._page_size = int(os.sysconf("SC_PAGE_SIZE"))
        except (AttributeError, ValueError, OSError):
            self._page_size = 4096

    def _read_mem_total_kb(self) -> int:
        if self._mem_total_kb is not None:
            return self._mem_total_kb
        try:
            with open("/proc/meminfo", "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("MemTotal:"):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].isdigit():
                            val = int(parts[1])
                            if val > 0:
                                self._mem_total_kb = val
                            return val
        except OSError:
            pass
        return 0

    @staticmethod
    def _scan_proc() -> dict[tuple[int, int], tuple[str, str, int, int]]:
        snap: dict[tuple[int, int], tuple[str, str, int, int]] = {}
        try:
            entries = os.listdir("/proc")
        except OSError:
            return snap
        for entry in entries:
            if not entry.isdigit():
                continue
            try:
                with open(
                    f"/proc/{entry}/stat", "r", encoding="utf-8", errors="replace"
                ) as fh:
                    parsed = parse_proc_pid_stat(fh.read())
            except (OSError, UnicodeError):
                continue
            if parsed is None:
                continue
            pid, comm, state, cpu_ticks, starttime, rss_pages = parsed
            snap[(pid, starttime)] = (comm, state, cpu_ticks, rss_pages)
        return snap

    def collect(self, limit: int = 12) -> list[dict[str, Any]]:
        need_cold_sleep = False
        with self._lock:
            now = time.monotonic()
            curr = self._scan_proc()
            if not curr:
                return []
            if self._prev_snapshot is None:
                self._prev_snapshot = curr
                self._prev_mono = now
                need_cold_sleep = self._cold_sample_sleep_s > 0
            else:
                elapsed = (
                    now - self._prev_mono if self._prev_mono is not None else 0.0
                )
                if elapsed >= 0.05:
                    mem_total_kb = self._read_mem_total_kb()
                    self._last_result = compute_process_cpu_deltas(
                        self._prev_snapshot,
                        curr,
                        elapsed,
                        clk_tck=self._clk_tck,
                        page_size=self._page_size,
                        mem_total_kb=mem_total_kb,
                        limit=limit,
                    )
                    self._prev_snapshot = curr
                    self._prev_mono = now
                return list(self._last_result)

        if need_cold_sleep:
            time.sleep(self._cold_sample_sleep_s)

        with self._lock:
            now = time.monotonic()
            curr = self._scan_proc()
            if not curr:
                return list(self._last_result)
            elapsed = (
                now - self._prev_mono if self._prev_mono is not None else 0.0
            )
            if self._prev_snapshot is not None and elapsed >= 0.05:
                mem_total_kb = self._read_mem_total_kb()
                self._last_result = compute_process_cpu_deltas(
                    self._prev_snapshot,
                    curr,
                    elapsed,
                    clk_tck=self._clk_tck,
                    page_size=self._page_size,
                    mem_total_kb=mem_total_kb,
                    limit=limit,
                )
                self._prev_snapshot = curr
                self._prev_mono = now
            return list(self._last_result)


def parse_ps_output(stdout: str, limit: int = 12) -> list[dict[str, Any]]:
    """Legacy fallback parser kept for unit tests and non-Linux hosts."""
    all_procs: list[dict[str, Any]] = []
    for line in stdout.splitlines():
        parts = line.split()
        if len(parts) < 6:
            continue
        try:
            pid = int(parts[0])
            cpu = max(0.0, round(float(parts[-4]), 1))
            mem_pct = max(0.0, round(float(parts[-3]), 1))
            rss_kb = max(0, int(parts[-2]))
            state = parts[-1][:8]
            comm = " ".join(parts[1:-4]).strip()[:40]
        except ValueError:
            continue
        if not comm or comm == "ps":
            continue
        if cpu == 0.0 and rss_kb == 0:
            continue
        all_procs.append(
            {
                "pid": pid,
                "name": comm,
                "cpuPercent": cpu,
                "memoryPercent": mem_pct,
                "memoryMb": round(rss_kb / 1024.0, 1),
                "state": state,
            }
        )

    by_cpu = sorted(all_procs, key=lambda p: (p["cpuPercent"], p["memoryMb"]), reverse=True)
    by_mem = sorted(all_procs, key=lambda p: (p["memoryMb"], p["cpuPercent"]), reverse=True)

    picked: list[dict[str, Any]] = []
    seen_pids: set[int] = set()
    for bucket in (by_cpu[:8], by_mem[:8]):
        for proc in bucket:
            if proc["pid"] in seen_pids:
                continue
            seen_pids.add(proc["pid"])
            picked.append(proc)
            if len(picked) >= limit:
                break
        if len(picked) >= limit:
            break

    picked.sort(key=lambda p: (p["cpuPercent"], p["memoryMb"]), reverse=True)
    return picked[:limit]


_HOST_PLATFORM = f"{platform.system().lower()}-{platform.machine()}"
_HOST_CPU_COUNT = max(1, os.cpu_count() or 1)
_MEMINFO_NEEDED_KEYS = frozenset(
    {"MemTotal", "MemAvailable", "MemFree", "Buffers", "Cached", "SReclaimable", "SwapTotal", "SwapFree"}
)


class HostTelemetryCollector:
    """Thread-safe, zero-subprocess host /proc telemetry collector with per-stream delta baselines."""

    def __init__(self, cold_sample_sleep_s: float = 0.08) -> None:
        self._lock = threading.Lock()
        self._cold_sample_sleep_s = max(0.0, float(cold_sample_sleep_s))
        self._prev_cpu: tuple[tuple[int, int, int, int, int, int], float] | None = None
        self._prev_disk: tuple[tuple[int, int], float] | None = None
        self._prev_net: tuple[tuple[int, int], float] | None = None
        self._last_cpu_pct: float | None = None
        self._last_cpu_breakdown: dict[str, float] | None = None
        self._last_io: dict[str, float] = {
            "diskReadKbPerSec": 0.0,
            "diskWriteKbPerSec": 0.0,
            "netRxKbPerSec": 0.0,
            "netTxKbPerSec": 0.0,
        }
        self._mem_total_kb: int | None = None
        self._hostname: str | None = None

    @staticmethod
    def _read_counters() -> tuple[
        tuple[int, int, int, int, int, int] | None,
        tuple[int, int] | None,
        tuple[int, int] | None,
        float,
    ]:
        now = time.monotonic()
        cpu_now: tuple[int, int, int, int, int, int] | None = None
        disk_now: tuple[int, int] | None = None
        net_now: tuple[int, int] | None = None

        try:
            with open("/proc/stat", "r", encoding="utf-8", errors="replace") as fh:
                first_line = fh.readline()
                if first_line.startswith("cpu "):
                    cpu_now = parse_proc_stat_cpu(first_line)
                else:
                    for line in fh:
                        if line.startswith("cpu "):
                            cpu_now = parse_proc_stat_cpu(line)
                            break
        except OSError:
            cpu_now = None

        try:
            with open("/proc/diskstats", "r", encoding="utf-8", errors="replace") as fh:
                disk_now = parse_proc_diskstats(fh.read())
        except OSError:
            disk_now = None

        try:
            with open("/proc/net/dev", "r", encoding="utf-8", errors="replace") as fh:
                net_now = parse_proc_net_dev(fh.read())
        except OSError:
            net_now = None

        return (cpu_now, disk_now, net_now, now)

    def _apply_counters_locked(
        self,
        cpu_now: tuple[int, int, int, int, int, int] | None,
        disk_now: tuple[int, int] | None,
        net_now: tuple[int, int] | None,
        now: float,
    ) -> bool:
        """
        Applies newly read counters under self._lock using independent per-stream
        baselines and timestamps. Returns True if a cold-start sleep is needed.
        """
        need_cold_sleep = False

        if cpu_now is not None:
            if self._prev_cpu is None:
                self._prev_cpu = (cpu_now, now)
                need_cold_sleep = self._cold_sample_sleep_s > 0
            else:
                prev_val, prev_ts = self._prev_cpu
                if now - prev_ts >= 0.05:
                    res = compute_cpu_breakdown(prev_val, cpu_now)
                    if res is not None:
                        self._last_cpu_pct, self._last_cpu_breakdown = res
                    self._prev_cpu = (cpu_now, now)

        if disk_now is not None:
            if self._prev_disk is None:
                self._prev_disk = (disk_now, now)
            else:
                prev_val, prev_ts = self._prev_disk
                elapsed = now - prev_ts
                if elapsed >= 0.05:
                    d_read = max(0, disk_now[0] - prev_val[0])
                    d_write = max(0, disk_now[1] - prev_val[1])
                    self._last_io["diskReadKbPerSec"] = round(
                        (d_read / 1024.0) / elapsed, 1
                    )
                    self._last_io["diskWriteKbPerSec"] = round(
                        (d_write / 1024.0) / elapsed, 1
                    )
                    self._prev_disk = (disk_now, now)

        if net_now is not None:
            if self._prev_net is None:
                self._prev_net = (net_now, now)
            else:
                prev_val, prev_ts = self._prev_net
                elapsed = now - prev_ts
                if elapsed >= 0.05:
                    d_rx = max(0, net_now[0] - prev_val[0])
                    d_tx = max(0, net_now[1] - prev_val[1])
                    self._last_io["netRxKbPerSec"] = round(
                        (d_rx / 1024.0) / elapsed, 1
                    )
                    self._last_io["netTxKbPerSec"] = round(
                        (d_tx / 1024.0) / elapsed, 1
                    )
                    self._prev_net = (net_now, now)

        return need_cold_sleep

    def _sample_deltas(self) -> tuple[float | None, dict[str, float] | None, dict[str, float]]:
        with self._lock:
            cpu_now, disk_now, net_now, now = self._read_counters()
            need_cold_sleep = self._apply_counters_locked(
                cpu_now, disk_now, net_now, now
            )
            if not need_cold_sleep:
                return (
                    self._last_cpu_pct,
                    dict(self._last_cpu_breakdown)
                    if self._last_cpu_breakdown is not None
                    else None,
                    dict(self._last_io),
                )

        time.sleep(self._cold_sample_sleep_s)

        with self._lock:
            cpu_now, disk_now, net_now, now = self._read_counters()
            self._apply_counters_locked(cpu_now, disk_now, net_now, now)
            return (
                self._last_cpu_pct,
                dict(self._last_cpu_breakdown)
                if self._last_cpu_breakdown is not None
                else None,
                dict(self._last_io),
            )

    def collect(self, disk_mount: str = "/") -> dict[str, Any]:
        """Collects rich host CPU, RAM, swap, I/O, PSI pressure, uptime, and disk metrics."""
        uptime_seconds = 0.0
        try:
            with open("/proc/uptime", "r", encoding="utf-8") as fh:
                uptime_seconds = max(0.0, float(fh.read().split()[0]))
        except (OSError, ValueError, IndexError):
            uptime_seconds = 0.0

        load_1m = 0.0
        load_5m = 0.0
        load_15m = 0.0
        if hasattr(os, "getloadavg"):
            try:
                l1, l5, l15 = os.getloadavg()
                load_1m = max(0.0, round(float(l1), 2))
                load_5m = max(0.0, round(float(l5), 2))
                load_15m = max(0.0, round(float(l15), 2))
            except OSError:
                load_1m = load_5m = load_15m = 0.0

        mem_total_kb = self._mem_total_kb or 0
        mem_avail_kb = 0
        mem_cached_kb = 0
        swap_total_kb = 0
        swap_free_kb = 0
        try:
            needed_keys = (
                _MEMINFO_NEEDED_KEYS - {"MemTotal"}
                if self._mem_total_kb is not None
                else _MEMINFO_NEEDED_KEYS
            )
            meminfo: dict[str, int] = {}
            with open("/proc/meminfo", "r", encoding="utf-8") as fh:
                for line in fh:
                    colon = line.find(":")
                    if colon <= 0:
                        continue
                    key = line[:colon].strip()
                    if key not in needed_keys:
                        continue
                    val_tokens = line[colon + 1 :].split()
                    if val_tokens and val_tokens[0].isdigit():
                        meminfo[key] = int(val_tokens[0])
                        if len(meminfo) == len(needed_keys):
                            break
            if self._mem_total_kb is None:
                parsed_total = meminfo.get("MemTotal", 0)
                if parsed_total > 0:
                    self._mem_total_kb = parsed_total
                mem_total_kb = parsed_total
            mem_cached_kb = (
                meminfo.get("Buffers", 0)
                + meminfo.get("Cached", 0)
                + meminfo.get("SReclaimable", 0)
            )
            if "MemAvailable" in meminfo:
                mem_avail_kb = meminfo["MemAvailable"]
            else:
                mem_avail_kb = meminfo.get("MemFree", 0) + mem_cached_kb
            swap_total_kb = meminfo.get("SwapTotal", 0)
            swap_free_kb = meminfo.get("SwapFree", 0)
        except OSError:
            mem_avail_kb = mem_cached_kb = 0
            swap_total_kb = swap_free_kb = 0

        mem_total_mb = round(mem_total_kb / 1024.0, 1)
        mem_avail_mb = round(max(0, mem_avail_kb) / 1024.0, 1)
        mem_cached_mb = round(max(0, mem_cached_kb) / 1024.0, 1)
        mem_used_mb = round(max(0, mem_total_kb - mem_avail_kb) / 1024.0, 1)
        mem_pct = (
            round(min(100.0, max(0.0, (mem_used_mb / mem_total_mb) * 100.0)), 1)
            if mem_total_mb > 0
            else 0.0
        )

        swap_total_mb = round(max(0, swap_total_kb) / 1024.0, 1)
        swap_used_mb = round(max(0, swap_total_kb - swap_free_kb) / 1024.0, 1)
        swap_pct = (
            round(min(100.0, max(0.0, (swap_used_mb / swap_total_mb) * 100.0)), 1)
            if swap_total_mb > 0
            else 0.0
        )

        cpu_usage_pct, cpu_breakdown, io_rates = self._sample_deltas()
        pressure = read_host_pressure()

        mount_target = disk_mount if os.path.exists(disk_mount) else "/"
        usage = shutil.disk_usage(mount_target)
        total_gb = round(usage.total / (1024.0**3), 2)
        used_gb = round(usage.used / (1024.0**3), 2)
        free_gb = round(usage.free / (1024.0**3), 2)
        used_pct = (
            round(min(100.0, max(0.0, (usage.used / usage.total) * 100.0)), 1)
            if usage.total > 0
            else 0.0
        )
        disk_payload: dict[str, Any] = {
            "totalGb": total_gb,
            "usedGb": used_gb,
            "freeGb": free_gb,
            "usedPercent": used_pct,
            "mount": mount_target,
        }
        try:
            disk_payload["deviceId"] = f"dev:{os.stat(mount_target).st_dev}"
            if hasattr(os, "statvfs"):
                stv = os.statvfs(mount_target)
                if stv.f_files > 0:
                    disk_payload["totalInodes"] = int(stv.f_files)
                    disk_payload["freeInodes"] = int(stv.f_favail)
        except OSError:
            pass

        if self._hostname is None:
            self._hostname = socket.gethostname()

        metrics: dict[str, Any] = {
            "hostname": self._hostname,
            "platform": _HOST_PLATFORM,
            "uptimeSeconds": round(uptime_seconds, 1),
            "cpuCount": _HOST_CPU_COUNT,
            "loadAverage1m": load_1m,
            "loadAverage5m": load_5m,
            "loadAverage15m": load_15m,
            "memoryTotalMb": mem_total_mb,
            "memoryUsedMb": mem_used_mb,
            "memoryAvailableMb": mem_avail_mb,
            "memoryCachedMb": mem_cached_mb,
            "memoryUsagePercent": mem_pct,
            "swapTotalMb": swap_total_mb,
            "swapUsedMb": swap_used_mb,
            "swapUsagePercent": swap_pct,
            "io": io_rates,
            "pressure": pressure,
            "collectedAt": datetime.now(timezone.utc).isoformat(),
        }
        if cpu_usage_pct is not None:
            metrics["cpuUsagePercent"] = cpu_usage_pct
        if cpu_breakdown is not None:
            metrics["cpuBreakdown"] = cpu_breakdown

        return {
            "metrics": metrics,
            "disk": disk_payload,
        }


def _resolve_existing_ancestor(target_path: str) -> str:
    candidate = os.path.abspath(target_path)
    for _ in range(16):
        if os.path.exists(candidate):
            return candidate
        parent = os.path.dirname(candidate)
        if parent == candidate:
            break
        candidate = parent
    return "/"


def _resolve_verified_docker_root() -> str | None:
    """Resolves the verified Docker storage root without falling back to an ancestor mount.

    Returns None when the Docker root cannot be verified so admission reports missing
    coverage instead of measuring free space on the wrong filesystem.
    """
    override = os.environ.get("VPSAGENT_DOCKER_ROOT", "").strip()
    if override:
        resolved = os.path.abspath(override)
        return resolved if os.path.isdir(resolved) else None

    daemon_cfg = "/etc/docker/daemon.json"
    if os.path.isfile(daemon_cfg):
        try:
            with open(daemon_cfg, "r", encoding="utf-8") as fh:
                parsed = json.load(fh)
            if isinstance(parsed, dict):
                custom = parsed.get("data-root") or parsed.get("graph")
                if isinstance(custom, str) and custom.strip():
                    resolved = os.path.abspath(custom.strip())
                    return resolved if os.path.isdir(resolved) else None
        except (OSError, ValueError):
            return None

    default_root = "/var/lib/docker"
    return default_root if os.path.isdir(default_root) else None


def collect_host_filesystems(role_paths: dict[str, str]) -> list[dict[str, Any]]:
    """Groups affected host paths by underlying filesystem (st_dev) using stdlib statvfs.

    Always reports unprivileged available space (f_bavail) and free inodes (f_favail) so
    filesystem-reserved blocks are never counted as free room for new apps.
    """
    mib = 1024 * 1024
    by_device: dict[str, dict[str, Any]] = {}
    ordered_devices: list[str] = []

    for role, raw_path in role_paths.items():
        try:
            resolved = _resolve_existing_ancestor(raw_path)
            st = os.stat(resolved)
            device_id = f"dev:{st.st_dev}"
            existing = by_device.get(device_id)
            if existing is not None:
                if role not in existing["coveredRoles"]:
                    existing["coveredRoles"].append(role)
                continue

            total_inodes: int | None = None
            free_inodes: int | None = None
            if hasattr(os, "statvfs"):
                stv = os.statvfs(resolved)
                block_size = stv.f_frsize or stv.f_bsize
                total_bytes = max(0, int(stv.f_blocks) * int(block_size))
                free_bytes = max(0, int(stv.f_bavail) * int(block_size))
                used_bytes = max(0, int(stv.f_blocks - stv.f_bfree) * int(block_size))
                if stv.f_files > 0:
                    total_inodes = int(stv.f_files)
                    free_inodes = int(stv.f_favail)
            else:
                usage = shutil.disk_usage(resolved)
                total_bytes = max(0, int(usage.total))
                free_bytes = max(0, int(usage.free))
                used_bytes = max(0, int(usage.used))

            entry = {
                "deviceId": device_id,
                "coveredRoles": [role],
                "totalMb": total_bytes // mib,
                "freeMb": free_bytes // mib,
                "usedMb": (used_bytes + mib - 1) // mib,
                "totalInodes": total_inodes,
                "freeInodes": free_inodes,
            }
            by_device[device_id] = entry
            ordered_devices.append(device_id)
        except OSError:
            continue

    return [by_device[dev_id] for dev_id in ordered_devices]


_DEFAULT_TELEMETRY_COLLECTOR = HostTelemetryCollector()


def collect_host_stats(disk_mount: str = "/") -> dict[str, Any]:
    """Collects host CPU, RAM, swap, I/O, pressure, uptime, and disk metrics using Python stdlib only."""
    return _DEFAULT_TELEMETRY_COLLECTOR.collect(disk_mount)


class _SlugLockEntry:
    __slots__ = ("lock", "refs")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.refs = 0


def _dockerfile_needs_git_dir(dockerfile_path: str) -> bool:
    """Return True only if a repository-supplied Dockerfile explicitly invokes git or copies .git."""
    try:
        with open(dockerfile_path, "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read(65536)
    except OSError:
        return False
    lines = [line for line in raw.splitlines() if not line.lstrip().startswith("#")]
    unfolded = re.sub(r"\\\s*\n", " ", "\n".join(lines))
    for line in unfolded.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        upper = stripped.upper()
        if upper.startswith(("RUN ", "RUN\t", "RUN[")):
            if re.search(r"(?<![.\w/-])git(?=\s|\"|'|$)", stripped) or re.search(
                r"(?:^|[\s/\"'])\.git(?:/|\s|\"|'|$)", stripped
            ):
                return True
        elif upper.startswith(("COPY ", "COPY\t", "COPY[", "ADD ", "ADD\t", "ADD[")):
            if re.search(r"(?:^|[\s/\"'])\.git(?:/|\s|\"|'|$)", stripped):
                return True
    return False


def _strip_git_metadata_dir(clone_dir: str) -> None:
    git_meta_dir = os.path.join(clone_dir, ".git")
    if not os.path.lexists(git_meta_dir):
        return
    if os.path.isdir(git_meta_dir) and not os.path.islink(git_meta_dir):
        shutil.rmtree(git_meta_dir, ignore_errors=True)
    else:
        try:
            os.unlink(git_meta_dir)
        except OSError:
            pass


def normalize_version_label(raw: str | None) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if len(cleaned) >= 2 and cleaned[0] in ("v", "V") and cleaned[1].isdigit():
        return cleaned[1:]
    return cleaned


def parse_semver(
    raw: str | None,
) -> tuple[int, int, int, tuple[tuple[int, int | str], ...]] | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    match = SEMVER_PATTERN.match(cleaned)
    if not match:
        return None
    major = int(match.group(1))
    minor = int(match.group(2))
    patch = int(match.group(3))
    pre_raw = match.group(4)
    if not pre_raw:
        return (major, minor, patch, ())
    pre_parts: list[tuple[int, int | str]] = []
    for ident in pre_raw.split("."):
        if ident.isdigit():
            pre_parts.append((0, int(ident)))
        else:
            pre_parts.append((1, ident))
    return (major, minor, patch, tuple(pre_parts))


def is_legacy_version(
    parsed: tuple[int, int, int, tuple[tuple[int, int | str], ...]],
) -> bool:
    """True for the retired 2.0.0-alpha.N numbering.

    VPSAgent restarted its numbering at 0.0.1 after 2.0.0-alpha.5. Those old
    alpha builds rank below every release in the new numbering so that
    existing installs still see 0.0.1+ as an update, not a downgrade.
    """
    major, minor, patch, pre = parsed
    return (
        (major, minor, patch) == (2, 0, 0)
        and bool(pre)
        and pre[0] == (1, "alpha")
    )


def compare_versions(a: str | None, b: str | None) -> int | None:
    pa = parse_semver(a)
    pb = parse_semver(b)
    if pa is None or pb is None:
        return None
    legacy_a = is_legacy_version(pa)
    legacy_b = is_legacy_version(pb)
    if legacy_a != legacy_b:
        return -1 if legacy_a else 1
    core_a = pa[:3]
    core_b = pb[:3]
    if core_a < core_b:
        return -1
    if core_a > core_b:
        return 1
    pre_a = pa[3]
    pre_b = pb[3]
    if not pre_a and not pre_b:
        return 0
    if not pre_a:
        return 1
    if not pre_b:
        return -1
    for item_a, item_b in zip(pre_a, pre_b, strict=False):
        if item_a < item_b:
            return -1
        if item_a > item_b:
            return 1
    if len(pre_a) < len(pre_b):
        return -1
    if len(pre_a) > len(pre_b):
        return 1
    return 0


def is_release_newer(
    current_version: str | None,
    latest_tag: str | None,
    *,
    current_release_tag: str | None = None,
) -> bool:
    if not isinstance(latest_tag, str) or not latest_tag.strip():
        return False
    latest = latest_tag.strip()
    cur_tag = (
        current_release_tag.strip()
        if isinstance(current_release_tag, str) and current_release_tag.strip()
        else None
    )
    if cur_tag and cur_tag == latest:
        return False
    cur_candidate = (
        cur_tag
        if cur_tag and parse_semver(cur_tag) is not None
        else current_version
    )
    cmp_val = compare_versions(cur_candidate, latest)
    if cmp_val is not None:
        return cmp_val < 0
    cur_norm = normalize_version_label(cur_candidate)
    lat_norm = normalize_version_label(latest)
    if not cur_norm:
        return bool(lat_norm)
    return cur_norm != lat_norm


def is_release_older(
    current_version: str | None,
    target_tag: str | None,
    *,
    current_release_tag: str | None = None,
) -> bool:
    if not isinstance(target_tag, str) or not target_tag.strip():
        return False
    target = target_tag.strip()
    cur_tag = (
        current_release_tag.strip()
        if isinstance(current_release_tag, str) and current_release_tag.strip()
        else None
    )
    if cur_tag and cur_tag == target:
        return False
    cur_candidate = (
        cur_tag
        if cur_tag and parse_semver(cur_tag) is not None
        else current_version
    )
    cmp_val = compare_versions(cur_candidate, target)
    if cmp_val is None:
        return False
    return cmp_val > 0


def parse_sha256_checksum(
    text: str, asset_name: str, *, allow_bare_hash: bool = False
) -> str | None:
    if not isinstance(text, str) or not asset_name:
        return None
    target_name = asset_name.strip()
    target_base = os.path.basename(target_name)
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        m_gnu = re.match(r"^([0-9a-fA-F]{64})\s+[* ]?(.+?)$", line)
        if m_gnu:
            digest = m_gnu.group(1).lower()
            cand = m_gnu.group(2).strip()
            if cand.startswith("./"):
                cand = cand[2:]
            if cand == target_name or os.path.basename(cand) == target_base:
                return digest
            continue
        m_bsd = re.match(
            r"^SHA256\s*\((.+?)\)\s*=\s*([0-9a-fA-F]{64})$",
            line,
            re.IGNORECASE,
        )
        if m_bsd:
            cand = m_bsd.group(1).strip()
            if cand.startswith("./"):
                cand = cand[2:]
            if cand == target_name or os.path.basename(cand) == target_base:
                return m_bsd.group(2).lower()
    if allow_bare_hash:
        stripped = text.strip()
        if SHA256_HEX_PATTERN.match(stripped):
            return stripped.lower()
    return None


def safe_extract_release_tarball(archive_path: str, dest_dir: str) -> dict[str, Any]:
    """
    Safely extracts a VPSAgent release `.tar.gz` archive into `dest_dir`.
    Rejects symlinks, hardlinks, device nodes, FIFOs, `..` traversal, absolute
    paths, and oversized archives, strips a single common wrapper directory if
    present, and validates core VPSAgent manifest & bootstrap files.
    """
    os.makedirs(dest_dir, mode=0o750, exist_ok=True)
    real_dest = os.path.realpath(dest_dir)
    if not os.path.isdir(real_dest):
        raise RuntimeError(f"Release destination is not a directory: {dest_dir}")

    validated_entries: list[tuple[tarfile.TarInfo, list[str]]] = []
    total_bytes = 0

    try:
        with tarfile.open(archive_path, "r:gz") as tf:
            members = tf.getmembers()
            if len(members) > MAX_RELEASE_EXTRACT_MEMBERS:
                raise RuntimeError(
                    f"Release archive contains too many entries ({len(members)})."
                )
            for member in members:
                if (
                    member.type == getattr(tarfile, "XGLTYPE", b"g")
                    or member.name == "pax_global_header"
                ):
                    continue
                if (
                    member.issym()
                    or member.islnk()
                    or member.isdev()
                    or member.isfifo()
                    or member.ischr()
                    or member.isblk()
                    or not (member.isdir() or member.isfile())
                ):
                    raise RuntimeError(
                        f'Release archive contains unsupported entry type for "{member.name}".'
                    )
                raw_name = member.name
                if (
                    not raw_name
                    or "\x00" in raw_name
                    or "\\" in raw_name
                    or raw_name.startswith("/")
                ):
                    raise RuntimeError(
                        f'Release archive contains unsafe path "{raw_name}".'
                    )
                stripped = raw_name.rstrip("/")
                while stripped.startswith("./"):
                    stripped = stripped[2:]
                if not stripped or stripped == ".":
                    continue
                parts = stripped.split("/")
                if any(part in ("", ".", "..") for part in parts):
                    raise RuntimeError(
                        f'Release archive contains unsafe path segment in "{raw_name}".'
                    )
                if member.isfile():
                    if member.size < 0:
                        raise RuntimeError("Release archive contains invalid file size.")
                    total_bytes += member.size
                    if total_bytes > MAX_RELEASE_EXTRACT_BYTES:
                        raise RuntimeError(
                            "Release archive uncompressed size exceeds safety limit."
                        )
                validated_entries.append((member, parts))

            if not validated_entries:
                raise RuntimeError("Release archive is empty.")

            first_parts = {parts[0] for _, parts in validated_entries}
            strip_prefix = len(first_parts) == 1 and any(
                len(parts) > 1 for _, parts in validated_entries
            )

            extracted_bytes = 0
            for member, parts in validated_entries:
                rel_parts = parts[1:] if strip_prefix else parts
                if not rel_parts:
                    continue
                target_path = os.path.join(real_dest, *rel_parts)
                # Walk every component to confirm no symlinks exist along target path
                walk = real_dest
                for seg in rel_parts[:-1]:
                    walk = os.path.join(walk, seg)
                    if os.path.islink(walk):
                        raise RuntimeError(
                            f'Refused symlink directory "{walk}" during release extraction.'
                        )
                    if not os.path.exists(walk):
                        os.makedirs(walk, mode=0o755, exist_ok=True)
                if os.path.islink(target_path):
                    raise RuntimeError(
                        f'Refused symlink target "{target_path}" during release extraction.'
                    )
                real_target = os.path.realpath(os.path.dirname(target_path))
                if real_target != real_dest and not real_target.startswith(
                    real_dest + os.sep
                ):
                    raise RuntimeError(
                        f'Release entry "{member.name}" escapes destination directory.'
                    )

                if member.isdir():
                    os.makedirs(target_path, mode=0o755, exist_ok=True)
                    continue

                src_stream = tf.extractfile(member)
                if src_stream is None:
                    raise RuntimeError(
                        f'Could not read "{member.name}" from release archive.'
                    )
                with src_stream, open(target_path, "wb") as dst_fh:
                    remaining = member.size
                    while True:
                        chunk = src_stream.read(65536)
                        if not chunk:
                            break
                        extracted_bytes += len(chunk)
                        if extracted_bytes > MAX_RELEASE_EXTRACT_BYTES:
                            raise RuntimeError(
                                "Release archive uncompressed size exceeds safety limit."
                            )
                        remaining -= len(chunk)
                        dst_fh.write(chunk)
                safe_mode = 0o755 if (member.mode & 0o111) else 0o644
                os.chmod(target_path, safe_mode)
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise RuntimeError(
            f"Could not extract release archive cleanly: {redact_secrets(str(exc))}"
        ) from exc

    required_files = (
        "package.json",
        os.path.join("bootstrap", "Dockerfile"),
        os.path.join("bootstrap", "docker-compose.core.yml"),
        os.path.join("bootstrap", "Caddyfile"),
        os.path.join("bootstrap", "runtime-bridge.py"),
    )
    for rel in required_files:
        candidate = os.path.join(real_dest, rel)
        if os.path.islink(candidate) or not os.path.isfile(candidate):
            raise RuntimeError(
                f'Release archive is missing required file "{rel}".'
            )

    pkg_text = _read_regular_file_nofollow(
        os.path.join(real_dest, "package.json"), 128 * 1024, "package.json"
    )
    try:
        pkg_json = json.loads(pkg_text)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Release package.json is not valid JSON.") from exc
    if not isinstance(pkg_json, dict) or pkg_json.get("name") != "vpsagent":
        raise RuntimeError("Release archive does not appear to be VPSAgent.")
    raw_ver = pkg_json.get("version")
    version = raw_ver.strip() if isinstance(raw_ver, str) and raw_ver.strip() else None
    return {"version": version}


def _active_source_path(vpsagent_root: str) -> str:
    return os.path.join(vpsagent_root, ACTIVE_SOURCE_FILENAME)


def _read_active_source_file(vpsagent_root: str) -> dict[str, Any] | None:
    if not vpsagent_root or not os.path.isdir(vpsagent_root):
        return None
    path = _active_source_path(vpsagent_root)
    if not os.path.lexists(path):
        return None
    try:
        raw = _read_regular_file_nofollow(
            path, MAX_ACTIVE_SOURCE_BYTES, ACTIVE_SOURCE_FILENAME
        )
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except (BridgeRequestError, OSError, json.JSONDecodeError, TypeError, ValueError):
        return None


def _write_active_source_file(
    vpsagent_root: str,
    repo_dir: str,
    *,
    release_tag: str | None = None,
    release_repo: str | None = None,
) -> None:
    if not isinstance(repo_dir, str) or not repo_dir.strip():
        raise ValueError("Active source repoDir cannot be empty.")
    clean_repo = os.path.abspath(repo_dir.strip())
    if any(ch in clean_repo for ch in ("\r", "\n", "\x00")):
        raise ValueError("Active source repoDir contains invalid characters.")
    path = _active_source_path(vpsagent_root)
    if os.path.islink(path):
        raise RuntimeError(f"Security boundary violation: {path} cannot be a symlink.")
    payload: dict[str, Any] = {
        "repoDir": clean_repo,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    if isinstance(release_tag, str) and release_tag.strip():
        payload["releaseTag"] = release_tag.strip()
    if isinstance(release_repo, str) and RELEASE_REPO_PATTERN.match(release_repo.strip()):
        payload["releaseRepo"] = release_repo.strip()
    parent = os.path.dirname(os.path.abspath(path))
    tmp_path = os.path.join(parent, f".{ACTIVE_SOURCE_FILENAME}.tmp.{os.getpid()}")
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, path)
    except Exception:
        try:
            if os.path.lexists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(
        self,
        host: str,
        port: int,
        pinned_ips: list[str],
        timeout: float,
    ) -> None:
        super().__init__(
            host,
            port=port,
            timeout=timeout,
            context=ssl.create_default_context(),
        )
        self._pinned_ips = list(pinned_ips)

    def connect(self) -> None:
        last_err: OSError | None = None
        for ip in self._pinned_ips:
            raw_sock = None
            try:
                _assert_public_ip_address(ip, self.host)
                raw_sock = socket.create_connection(
                    (ip, self.port), self.timeout, self.source_address
                )
                self.sock = self._context.wrap_socket(
                    raw_sock, server_hostname=self.host
                )
                return
            except (OSError, BridgeRequestError) as exc:
                last_err = exc if isinstance(exc, OSError) else OSError(str(exc))
                if raw_sock is not None:
                    try:
                        raw_sock.close()
                    except OSError:
                        pass
        if last_err is not None:
            raise last_err
        raise OSError(f"No reachable IP address for {self.host}")


# --- BACKUP WORKER: BEGIN ---
# Everything up to "BACKUP WORKER: END" also runs as a small program of its own (see
# BigBackups._spawn): at the lowest priority, with about 16 MB of memory, and without holding
# up the bridge. So this part may only use what it imports or defines itself.
#
# An archive is a gzip-compressed tar with these entries, in this order:
#   manifest.json        what this is: format, app, services, folders
#   postgres.dump/000000 the database in pieces of 4 MB (its size is not known beforehand)
#   data/... workspace/...  files, links, and each folder after its contents
#   again/PATH           a newer copy of a file that changed while it was read
#   again-db/PATH        the same for an SQLite database (its old side files must go)
#   again-gone/PATH      a file that changed and was then deleted by the app
#   summary.json         how many entries and bytes there were
# Repeated imports below are intentional: this block also runs standalone in a container.
import errno  # noqa: F811
import gzip
import hashlib  # noqa: F811
import json  # noqa: F811
import os
import re
import select  # noqa: F811
import stat  # noqa: F811
import struct  # noqa: F811
import subprocess  # noqa: F811
import sys  # noqa: F811
import tarfile  # noqa: F811
import threading  # noqa: F811
import time  # noqa: F811
import traceback
import zlib
from typing import Any

BIG_BACKUP_FORMAT = "vpsagent-recovery-3"
BW_CHUNK = 256 * 1024
BW_SMALL_FILE = 8 * 1024 * 1024
BW_DUMP_PIECE = 4 * 1024 * 1024
BW_SYNC_EVERY = 64 * 1024 * 1024
BW_RESEND_BYTES = 4 * 1024 * 1024 * 1024
BW_MAX_PENDING = 10_000
BW_MAX_DEPTH = 200
BW_LOOKS = 3
BW_DUMP_SILENCE_S = 1800
BW_SQLITE_SIDES = ("-wal", "-shm", "-journal")
BW_READ = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
BW_DIR = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_DIRECTORY", 0)
BW_INVALID = "Invalid or incompatible recovery point."
BW_FRAME = struct.Struct(">cI")


class BackupWorkerError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


class BackupFrames:
    """Messages to the bridge: D data, P progress, S database copied, Z finished, E failed."""

    def __init__(self, descriptor: int) -> None:
        self.descriptor = descriptor
        self.beaten = 0.0

    def send(self, kind: bytes, payload: Any) -> None:
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        left = memoryview(BW_FRAME.pack(kind, len(body)) + body)
        while left:
            left = left[os.write(self.descriptor, left):]

    def beat(self, progress: Any) -> None:
        now = time.monotonic()
        if now - self.beaten >= 2:
            self.beaten = now
            self.send(b"P", progress)


class BackupArchive:
    """Tar and gzip in one pass, with a fixed amount of memory."""

    def __init__(self, frames: BackupFrames) -> None:
        self.frames = frames
        self.gzip = zlib.compressobj(1, zlib.DEFLATED, 31)
        self.sha256 = hashlib.sha256()
        self.size = 0
        self.waiting = bytearray()

    def write(self, data: Any) -> None:
        self._out(self.gzip.compress(data))

    def _out(self, data: bytes, *, last: bool = False) -> None:
        self.waiting += data
        while len(self.waiting) >= BW_CHUNK or (last and self.waiting):
            chunk = bytes(self.waiting[:BW_CHUNK])
            del self.waiting[:BW_CHUNK]
            self.sha256.update(chunk)
            self.size += len(chunk)
            self.frames.send(b"D", chunk)

    def head(self, name: str, size: int = 0, info: os.stat_result | None = None,
             kind: bytes = tarfile.REGTYPE, link: str = "") -> None:
        member = tarfile.TarInfo(name)
        member.type, member.size, member.linkname, member.mode = kind, size, link, 0o600
        if info is not None:
            member.mode = stat.S_IMODE(info.st_mode) & 0o777
            member.uid, member.gid, member.mtime = info.st_uid, info.st_gid, max(0, int(info.st_mtime))
        self.write(member.tobuf(tarfile.PAX_FORMAT, "utf-8", "surrogateescape"))

    def pad(self, size: int) -> None:
        if size % 512:
            self.write(bytes(512 - size % 512))

    def put(self, name: str, data: bytes, info: os.stat_result | None = None) -> None:
        self.head(name, len(data), info)
        self.write(data)
        self.pad(len(data))

    def close(self) -> None:
        self.write(bytes(1024))
        self._out(self.gzip.flush(), last=True)


class BackupWalker:
    """Goes through an app's folders without following links. Subclasses decide what to do."""

    def __init__(self, job: dict[str, Any], frames: BackupFrames) -> None:
        self.job = job
        self.frames = frames
        self.secret_names = frozenset(job["secretNames"])
        self.secret_pattern = re.compile(job["secretPattern"], re.IGNORECASE)
        self.skip: set[str] = set()
        self.files = self.entries = self.bytes = self.left_out = self.done = 0

    def is_secret(self, name: str) -> bool:
        return name in self.secret_names or bool(self.secret_pattern.match(name))

    def count(self, size: int, *, is_file: bool = False) -> None:
        self.entries += 1
        self.files += is_file
        self.bytes += size
        if self.bytes > self.job["maxBytes"]:
            raise BackupWorkerError(413, "The app is larger than a backup can be.")
        if self.entries > self.job["maxEntries"]:
            raise BackupWorkerError(413, "The app has more files than a backup can hold.")

    def beat(self) -> None:
        self.frames.beat({"phase": "files", "files": self.files, "bytes": self.done})

    def walk(self, parent: int, path: str, depth: int = 1) -> None:
        if depth > BW_MAX_DEPTH:
            raise BackupWorkerError(413, f"The app has folders nested more than {BW_MAX_DEPTH} deep.")
        self.beat()
        tick = 0
        with os.scandir(parent) as listing:
            for entry in listing:
                tick += 1
                if (tick & 63) == 0:
                    self.beat()
                name, inner = entry.name, f"{path}/{entry.name}"
                if inner in self.skip:
                    continue
                if self.is_secret(name):
                    self.left_out += 1
                    continue
                try:
                    if entry.is_symlink():
                        self.on_link(parent, name, inner)
                    elif entry.is_dir(follow_symlinks=False):
                        folder = os.open(name, BW_DIR, dir_fd=parent)
                        try:
                            self.walk(folder, inner, depth + 1)
                            self.on_folder(folder, inner)
                        finally:
                            os.close(folder)
                    elif entry.is_file(follow_symlinks=False):
                        self.on_file(parent, name, inner)
                except (FileNotFoundError, NotADirectoryError):
                    continue  # The app deleted or replaced it since the folder was listed.
                except OSError as error:
                    if error.errno != errno.ELOOP:
                        raise

    def on_link(self, parent: int, name: str, path: str) -> None:
        self.count(0)

    def on_folder(self, folder: int, path: str) -> None:
        self.count(0)

    def on_file(self, parent: int, name: str, path: str) -> None:
        self.count(os.stat(name, dir_fd=parent, follow_symlinks=False).st_size, is_file=True)


class BackupMeasure(BackupWalker):
    """Adds up sizes. Stops at the time limit and then says so."""

    class TimeUp(Exception):
        pass

    def beat(self) -> None:
        if time.monotonic() > self.deadline:
            raise self.TimeUp

    def count(self, size: int, *, is_file: bool = False) -> None:
        self.entries += 1
        self.files += is_file
        self.bytes += size

    def run(self) -> dict[str, Any]:
        self.deadline = time.monotonic() + self.job["seconds"]
        self.skip = set(self.job["skip"])
        folders: dict[str, dict[str, Any]] = {}
        root = os.open(self.job["appDir"], BW_DIR)
        for name in self.job["folders"]:
            self.files = self.entries = self.bytes = 0
            is_complete = True
            try:
                folder = os.open(name, BW_DIR, dir_fd=root)
                try:
                    self.walk(folder, name)
                finally:
                    os.close(folder)
            except FileNotFoundError:
                continue
            except self.TimeUp:
                is_complete = False
            folders[name] = {
                "bytes": self.bytes, "files": self.files, "entries": self.entries,
                "complete": is_complete,
            }
        return {"folders": folders, "leftOut": self.left_out}


class BackupCollector(BackupWalker):
    """Copies the files of a running app into the archive.

    A file can change while it is read. Every file is therefore looked at before and after:
    small ones are read again at once, larger ones are sent again at the end, when only a few
    are left and reading takes moments. What still changes after that is reported.
    """

    def __init__(self, job: dict[str, Any], frames: BackupFrames, archive: BackupArchive) -> None:
        super().__init__(job, frames)
        self.archive = archive
        self.pending: list[str] = []
        self.pending_lost = 0
        self.unsettled_databases: set[str] = set()
        self.prefix = ""

    # -- files -------------------------------------------------------------------------------

    @staticmethod
    def look(descriptor: int) -> os.stat_result:
        """A stat that is sure to differ after any later change: clock ticks take a few ms."""
        info = os.fstat(descriptor)
        if abs(time.time() - info.st_mtime) < 0.02:
            time.sleep(0.02)
            info = os.fstat(descriptor)
        return info

    @staticmethod
    def same(a: os.stat_result, b: os.stat_result) -> bool:
        return (a.st_size, a.st_mtime_ns, a.st_ctime_ns) == (b.st_size, b.st_mtime_ns, b.st_ctime_ns)

    @staticmethod
    def read_exactly(descriptor: int, size: int) -> bytes:
        os.lseek(descriptor, 0, os.SEEK_SET)
        parts: list[bytes] = []
        while size > 0:
            part = os.read(descriptor, min(size, 1024 * 1024))
            if not part:
                break
            parts.append(part)
            size -= len(part)
        return b"".join(parts)

    def send_file(self, descriptor: int, path: str, info: os.stat_result) -> bool:
        """Streams `info.st_size` bytes. False if the file became shorter meanwhile."""
        self.archive.head(self.prefix + path, info.st_size, info)
        os.lseek(descriptor, 0, os.SEEK_SET)
        left = info.st_size
        while left:
            chunk = os.read(descriptor, min(left, BW_CHUNK))
            if not chunk:
                break
            self.archive.write(chunk)
            left -= len(chunk)
            self.done += len(chunk)
            self.beat()
        is_whole = left == 0
        while left:
            self.archive.write(bytes(min(left, BW_CHUNK)))
            left -= min(left, BW_CHUNK)
        self.archive.pad(info.st_size)
        return is_whole

    def is_database(self, descriptor: int) -> bool:
        return os.pread(descriptor, 16, 0) == b"SQLite format 3\0"

    def on_file(self, parent: int, name: str, path: str) -> None:
        for side in BW_SQLITE_SIDES:
            if name.endswith(side) and self.side_of_database(parent, name[: -len(side)]):
                return  # Copied together with its database.
        source = os.open(name, BW_READ, dir_fd=parent)
        try:
            info = self.look(source)
            if not stat.S_ISREG(info.st_mode):
                return
            if self.is_database(source):
                self.add_database(parent, name, path, source)
                return
            is_settled = False
            if info.st_size <= BW_SMALL_FILE:
                for _attempt in range(3):
                    data = self.read_exactly(source, info.st_size)
                    after = self.look(source)
                    is_settled = self.same(info, after) and len(data) == info.st_size
                    if is_settled:
                        break
                    if after.st_size > BW_SMALL_FILE:
                        break
                    info = after
                self.count(len(data), is_file=True)
                self.done += len(data)
                self.archive.put(self.prefix + path, data, info)
            else:
                self.count(info.st_size, is_file=True)
                is_whole = self.send_file(source, path, info)
                is_settled = is_whole and self.same(info, os.fstat(source))
            if not is_settled:
                self.look_again(path)
        finally:
            os.close(source)

    def look_again(self, path: str) -> None:
        if len(self.pending) < BW_MAX_PENDING:
            self.pending.append(path)
        else:
            self.pending_lost += 1

    def on_link(self, parent: int, name: str, path: str) -> None:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        target = os.readlink(name, dir_fd=parent)
        self.count(0)
        self.archive.head(self.prefix + path, 0, info, tarfile.SYMTYPE, target)

    def on_folder(self, folder: int, path: str) -> None:
        self.count(0)
        self.archive.head(path, 0, os.fstat(folder), tarfile.DIRTYPE)

    # -- SQLite ------------------------------------------------------------------------------

    def side_of_database(self, parent: int, name: str) -> bool:
        try:
            database = os.open(name, BW_READ, dir_fd=parent)
        except OSError:
            return False
        try:
            return self.is_database(database)
        finally:
            os.close(database)

    @staticmethod
    def open_side(parent: int, name: str) -> int | None:
        try:
            return os.open(name, BW_READ, dir_fd=parent)
        except FileNotFoundError:
            return None

    def database_state(self, parent: int, name: str, database: int, wal: int | None) -> Any:
        """Equal before and after means: the copy of the database plus its "-wal" is one moment.

        Unchanged database file: nothing was moved into it. Same start of the "-wal" file: it was
        only added to, and SQLite ignores an unfinished last addition. No active "-journal": no
        change was half-way.
        """
        info = self.look(database)
        journal = self.open_side(parent, name + "-journal")
        is_writing = False
        if journal is not None:
            is_writing = os.pread(journal, 8, 0) == bytes.fromhex("d9d505f920a163d7")
            os.close(journal)
        named = os.stat(name, dir_fd=parent, follow_symlinks=False).st_ino == info.st_ino
        try:
            side = os.stat(name + "-wal", dir_fd=parent, follow_symlinks=False).st_ino
        except FileNotFoundError:
            side = None
        return (
            named and not is_writing and (os.fstat(wal).st_ino if wal is not None else None) == side,
            info.st_size, info.st_mtime_ns, side,
            os.pread(wal, 32, 0) if wal is not None else b"",
        )

    def add_database(self, parent: int, name: str, path: str, database: int) -> None:
        is_settled = False
        kept = self.prefix
        for _attempt in range(8):
            wal = self.open_side(parent, name + "-wal")
            try:
                before = self.database_state(parent, name, database, wal)
                info = os.fstat(database)
                wal_size = os.fstat(wal).st_size if wal is not None else 0
                is_small = info.st_size + wal_size <= BW_SMALL_FILE
                if is_small:
                    data = self.read_exactly(database, info.st_size)
                    wal_info = os.fstat(wal) if wal is not None else None
                    wal_data = self.read_exactly(wal, wal_info.st_size) if wal is not None else b""
                    is_settled = before[0] and before == self.database_state(parent, name, database, wal)
                    if not is_settled and _attempt < 7:
                        time.sleep(0.1)
                        continue
                    self.count(len(data), is_file=True)
                    self.prefix = "again-db/" if kept else ""
                    self.archive.put(self.prefix + path, data, info)
                    self.prefix = kept
                    if wal_data:
                        self.count(len(wal_data), is_file=True)
                        self.archive.put(self.prefix + path + "-wal", wal_data, wal_info)
                else:
                    self.count(info.st_size, is_file=True)
                    self.prefix = "again-db/" if kept else ""
                    is_settled = self.send_file(database, path, info)
                    self.prefix = kept
                    wal_info = os.fstat(wal) if wal is not None else None
                    if wal_info is not None and wal_info.st_size:
                        self.count(wal_info.st_size, is_file=True)
                        is_settled = self.send_file(wal, path + "-wal", wal_info) and is_settled
                    is_settled = (
                        is_settled and before[0]
                        and before == self.database_state(parent, name, database, wal)
                    )
                break
            finally:
                self.prefix = kept
                if wal is not None:
                    os.close(wal)
        if is_settled:
            self.unsettled_databases.discard(path)
        else:
            self.unsettled_databases.add(path)
            self.look_again(path)

    # -- the database services -----------------------------------------------------------------

    def add_dump(self, command: list[str]) -> None:
        process = subprocess.Popen(
            command, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE
        )
        errors: list[bytes] = []

        def drain() -> None:
            for line in iter(lambda: process.stderr.read1(4096), b""):
                if len(errors) < 4:
                    errors.append(line)

        reader = threading.Thread(target=drain, daemon=True)
        reader.start()
        output = process.stdout.fileno()
        piece, number, total, heard = bytearray(), 0, 0, time.monotonic()
        try:
            checked_header = False
            while True:
                if not select.select([output], [], [], 5)[0]:
                    self.frames.beat({"phase": "database", "bytes": total})
                    if time.monotonic() - heard > BW_DUMP_SILENCE_S:
                        raise BackupWorkerError(504, "The database stopped answering while it was copied.")
                    continue
                chunk = os.read(output, BW_CHUNK)
                heard = time.monotonic()
                piece += chunk
                total += len(chunk)
                if not checked_header and (len(piece) >= 5 or (not chunk and total > 0)):
                    checked_header = True
                    if not bytes(piece[:5]).startswith(b"PGDMP"):
                        raise BackupWorkerError(502, "The database gave an unexpected answer instead of a copy.")
                if len(piece) >= BW_DUMP_PIECE or (not chunk and piece):
                    self.count(len(piece))
                    self.archive.put(f"postgres.dump/{number:06d}", bytes(piece))
                    piece.clear()
                    number += 1
                self.frames.beat({"phase": "database", "bytes": total})
                if not chunk:
                    break
            code = process.wait(timeout=60)
            reader.join(timeout=5)
            if code or not total:
                detail = b"".join(errors).decode("utf-8", "replace").strip()[:200]
                raise BackupWorkerError(502, "Could not copy the database" + (f": {detail}" if detail else ".") )
        finally:
            if process.poll() is None:
                process.kill()

    def add_redis(self, root: int) -> None:
        """Redis starts new files and deletes old ones, so all are opened at the same moment.

        An open file stays readable after it is deleted, and the newest one is only added to.
        """
        for _attempt in range(40):
            opened: list[tuple[str, int]] = []
            try:
                before = self.redis_files(root, opened)
                sizes = [(path, source, os.fstat(source)) for path, source in opened]
                if before == self.redis_files(root):
                    for path, source, info in sizes:
                        self.count(info.st_size, is_file=True)
                        self.send_file(source, path, info)
                    for path in ("data/redis/appendonlydir", "data/redis"):
                        try:
                            folder = backup_open_folder(root, path.split("/"))
                        except FileNotFoundError:
                            continue
                        self.on_folder(folder, path)
                        os.close(folder)
                    self.skip.add("data/redis")
                    return
            except FileNotFoundError:
                pass
            finally:
                for _path, source in opened:
                    os.close(source)
            time.sleep(0.25)
        raise BackupWorkerError(409, "Redis kept rewriting its files. Try again in a few minutes.")

    def redis_files(self, root: int, opened: list[tuple[str, int]] | None = None) -> list[Any]:
        found: list[Any] = []
        for path in ("data/redis", "data/redis/appendonlydir"):
            try:
                folder = backup_open_folder(root, path.split("/"))
            except FileNotFoundError:
                continue
            try:
                for name in sorted(os.listdir(folder)):
                    info = os.stat(name, dir_fd=folder, follow_symlinks=False)
                    if name.startswith("temp") or self.is_secret(name) or not stat.S_ISREG(info.st_mode):
                        continue
                    is_index = name.endswith(".manifest")
                    found.append((path, name, info.st_ino, info.st_mtime_ns if is_index else 0))
                    if opened is not None:
                        opened.append((f"{path}/{name}", os.open(name, BW_READ, dir_fd=folder)))
            finally:
                os.close(folder)
        return found

    # -- everything ----------------------------------------------------------------------------

    def second_look(self, root: int) -> list[str]:
        """Sends files again that changed while they were read. Returns those that still do."""
        budget = BW_RESEND_BYTES
        unsettled: list[str] = []
        for attempt in range(BW_LOOKS):
            if not self.pending:
                break
            time.sleep(1 + attempt)
            paths, self.pending = self.pending, []
            for path in paths:
                self.beat()
                parts = path.split("/")
                try:
                    folder = backup_open_folder(root, parts[:-1])
                    try:
                        size = os.stat(parts[-1], dir_fd=folder, follow_symlinks=False).st_size
                        if size > budget:
                            unsettled.append(path)
                            continue
                        budget -= size
                        self.prefix = "again/"
                        self.on_file(folder, parts[-1], path)
                    finally:
                        os.close(folder)
                except FileNotFoundError:
                    self.unsettled_databases.discard(path)
                    self.count(0)
                    self.archive.put(f"again-gone/{path}", b"")
                finally:
                    self.prefix = ""
        return unsettled + self.pending

    def run(self) -> dict[str, Any]:
        job = self.job
        self.archive.put("manifest.json", json.dumps({
            "format": BIG_BACKUP_FORMAT, "slug": job["slug"], "services": job["services"],
            "folders": job["folders"],
        }).encode())
        self.skip = set(job["skip"])
        root = os.open(job["appDir"], BW_DIR)
        if job["dump"]:
            self.add_dump(job["dump"])
        if "redis" in job["services"] and "data" in job["folders"]:
            self.add_redis(root)
        self.frames.send(b"S", {})
        for name in job["folders"]:
            folder = os.open(name, BW_DIR, dir_fd=root)
            self.walk(folder, name)
            self.on_folder(folder, name)
            os.close(folder)
        unsettled = self.second_look(root)
        self.archive.put("summary.json", json.dumps({"entries": self.entries, "bytes": self.bytes}).encode())
        self.archive.close()
        return {
            "files": self.files, "entries": self.entries, "bytes": self.bytes,
            "archiveBytes": self.archive.size, "sha256": self.archive.sha256.hexdigest(),
            "folders": list(job["folders"]),
            "leftOut": self.left_out,
            "changed": len(unsettled) + self.pending_lost,
            "changedNames": [name.encode("utf-8", "replace").decode()[:200] for name in unsettled[:5]],
            "unsettledDatabases": [
                name.encode("utf-8", "replace").decode()[:200]
                for name in sorted(self.unsettled_databases)[:20]
            ],
            "unsettledDatabaseCount": len(self.unsettled_databases),
        }


def backup_open_folder(root: int, parts: list[str], *, create: bool = False) -> int:
    """Opens a folder one step at a time, so that a link anywhere on the way is refused."""
    current = os.dup(root)
    try:
        for part in parts:
            try:
                inner = os.open(part, BW_DIR, dir_fd=current)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, 0o700, dir_fd=current)
                inner = os.open(part, BW_DIR, dir_fd=current)
            os.close(current)
            current = inner
        return current
    except BaseException:
        os.close(current)
        raise


class BackupTarInfo(tarfile.TarInfo):
    """Refuses entry types and oversized headers before `tarfile` reads them into memory."""

    def _proc_member(self, archive: Any) -> Any:
        allowed = (tarfile.REGTYPE, tarfile.DIRTYPE, tarfile.SYMTYPE, tarfile.XHDTYPE)
        if self.type not in allowed or (self.type == tarfile.XHDTYPE and not 0 < self.size <= 65536):
            raise BackupWorkerError(400, BW_INVALID)
        return super()._proc_member(archive)

    def _refuse_sparse(self, *_args: Any) -> None:
        raise BackupWorkerError(400, BW_INVALID)

    _proc_gnusparse_00 = _proc_gnusparse_01 = _proc_gnusparse_10 = _refuse_sparse


class BackupSource:
    """Reads exactly the announced number of bytes and fingerprints them."""

    def __init__(self, descriptor: int, length: int) -> None:
        self.descriptor = descriptor
        self.left = length
        self.sha256 = hashlib.sha256()

    def read(self, size: int = -1) -> bytes:
        want = min(self.left, BW_CHUNK if size < 0 else size)
        if not want:
            return b""
        data = os.read(self.descriptor, want)
        if not data:
            raise BackupWorkerError(400, "The recovery point was cut off on the way.")
        self.left -= len(data)
        self.sha256.update(data)
        return data


class BackupUnpacker(BackupWalker):
    """Unpacks into a new folder next to the live data. Never touches the live data itself."""

    def __init__(self, job: dict[str, Any], frames: BackupFrames, *, create_new: bool = True) -> None:
        super().__init__(job, frames)
        self.is_root = hasattr(os, "geteuid") and os.geteuid() == 0
        self.staging = os.open(job["staging"], BW_DIR)
        if create_new:
            os.mkdir("new", 0o700, dir_fd=self.staging)
        self.root = os.open("new", BW_DIR, dir_fd=self.staging)
        self.parent: tuple[tuple[str, ...], int] | None = None
        self.unchecked = 0
        self.dump_pieces = 0

    def close(self) -> None:
        if self.parent is not None:
            os.close(self.parent[1])
            self.parent = None
        os.close(self.root)
        os.close(self.staging)

    def folder(self, parts: tuple[str, ...]) -> int:
        if self.parent is None or self.parent[0] != parts:
            if self.parent is not None:
                os.close(self.parent[1])
                self.parent = None
            self.parent = (parts, backup_open_folder(self.root, list(parts), create=True))
        return self.parent[1]

    def check_room(self, written: int) -> None:
        self.unchecked += written + 4096
        if self.unchecked >= 32 * 1024 * 1024:
            self.unchecked = 0
            disk = os.fstatvfs(self.staging)
            if disk.f_bavail * disk.f_frsize < self.job["reserveBytes"]:
                raise BackupWorkerError(507, "The disk is almost full, so the restore stopped. The app was not changed.")

    def own(self, descriptor: int, member: tarfile.TarInfo) -> None:
        if self.is_root:
            os.fchown(descriptor, member.uid, member.gid)
        os.fchmod(descriptor, member.mode & 0o777)
        os.utime(descriptor, (member.mtime, member.mtime))

    def write_file(self, parent: int, name: str, content: Any, flags: int) -> int:
        target = os.open(name, os.O_WRONLY | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0) | flags, 0o600, dir_fd=parent)
        unsynced = 0
        try:
            while True:
                chunk = content.read(BW_CHUNK)
                if not chunk:
                    return target
                left = memoryview(chunk)
                while left:
                    left = left[os.write(target, left):]
                self.check_room(len(chunk))
                unsynced += len(chunk)
                if unsynced >= BW_SYNC_EVERY:
                    # Small steps, so that other apps do not wait behind gigabytes of writes.
                    os.fdatasync(target)
                    unsynced = 0
        except BaseException:
            os.close(target)
            raise

    def unlink(self, parent: int, name: str) -> None:
        try:
            os.unlink(name, dir_fd=parent)
        except FileNotFoundError:
            pass

    def add(self, member: tarfile.TarInfo, content: Any) -> None:
        parts = member.name.split("/")
        kind = ""
        if parts[0] in ("again", "again-db", "again-gone"):
            kind, parts = parts[0], parts[1:]
        if (
            not 1 <= len(parts) <= BW_MAX_DEPTH + 1
            or parts[0] not in self.job["folders"]
            or any(part in ("", ".", "..") or "\0" in part or self.is_secret(part) for part in parts)
            or ("postgres" in self.job["services"] and parts[:2] == ["data", "postgres"])
            or (len(parts) == 1 and not member.isdir())
            or (kind and not member.isreg())
        ):
            raise BackupWorkerError(400, BW_INVALID)
        self.check_room(0)
        if member.isdir():
            self.own(self.folder(tuple(parts)), member)
            return
        parent, name = self.folder(tuple(parts[:-1])), parts[-1]
        if member.issym():
            if not member.linkname or len(member.linkname) > 4096 or "\0" in member.linkname:
                raise BackupWorkerError(400, BW_INVALID)
            os.symlink(member.linkname, name, dir_fd=parent)
            if self.is_root:
                os.chown(name, member.uid, member.gid, dir_fd=parent, follow_symlinks=False)
            return
        if kind:
            self.unlink(parent, name)
            for side in BW_SQLITE_SIDES if kind != "again" else ():
                self.unlink(parent, name + side)
        if kind == "again-gone":
            return
        target = self.write_file(parent, name, content, os.O_EXCL)
        try:
            self.own(target, member)
        finally:
            os.close(target)

    def add_dump(self, member: tarfile.TarInfo, content: Any) -> None:
        if (
            "postgres" not in self.job["services"] or not member.isreg()
            or member.name != f"postgres.dump/{self.dump_pieces:06d}"
        ):
            raise BackupWorkerError(400, BW_INVALID)
        flags = os.O_EXCL if self.dump_pieces == 0 else os.O_APPEND
        self.dump_pieces += 1
        os.close(self.write_file(self.staging, "postgres.dump", content, flags))

    def unpack(self, source: BackupSource) -> None:
        with gzip.GzipFile(fileobj=source, mode="rb") as data:
            with tarfile.open(
                fileobj=data, mode="r|", bufsize=BW_CHUNK, tarinfo=BackupTarInfo,
                encoding="utf-8", errors="surrogateescape",
            ) as archive:
                summary: Any = None
                is_first = True
                while (member := archive.next()) is not None:
                    archive.members = []  # Otherwise a million files would all stay in memory.
                    if summary is not None or member.issparse() or member.size < 0:
                        raise BackupWorkerError(400, BW_INVALID)
                    content = archive.extractfile(member) if member.isreg() else None
                    if is_first or member.name == "summary.json":
                        if not member.isreg() or member.size > 65536:
                            raise BackupWorkerError(400, BW_INVALID)
                        details = json.loads(content.read())
                        if is_first:
                            expected = {key: self.job[key] for key in ("slug", "services", "folders")}
                            if member.name != "manifest.json" or details != {"format": BIG_BACKUP_FORMAT, **expected}:
                                raise BackupWorkerError(400, BW_INVALID)
                            is_first = False
                        else:
                            summary = details
                        continue
                    if not member.isreg() and member.size:
                        raise BackupWorkerError(400, BW_INVALID)
                    self.count(member.size)
                    if member.name.startswith("postgres.dump/"):
                        self.add_dump(member, content)
                    else:
                        self.add(member, content)
            if summary != {"entries": self.entries, "bytes": self.bytes}:
                raise BackupWorkerError(400, BW_INVALID)
            if ("postgres" in self.job["services"]) != (self.dump_pieces > 0):
                raise BackupWorkerError(400, BW_INVALID)
            extra = 0
            while chunk := data.read(BW_CHUNK):
                extra += len(chunk)
                if extra > 2 * 1024 * 1024:
                    raise BackupWorkerError(400, BW_INVALID)

    # -- what backups leave out ------------------------------------------------------------------

    def keep_left_out(self, *, refresh: bool = False) -> int:
        """Passwords and keys are never in a backup, so the restored folders keep today's ones."""
        app = os.open(self.job["appDir"], BW_DIR)
        kept = 0
        try:
            for name in self.job["folders"]:
                try:
                    live = os.open(name, BW_DIR, dir_fd=app)
                except FileNotFoundError:
                    continue
                kept += self.keep_in(
                    live, os.open(name, BW_DIR, dir_fd=self.root), name, refresh=refresh
                )
        finally:
            os.close(app)
        return kept

    def _has_kept_descendant(self, live_dir: int, path: str, *, allow_vanished: bool = True) -> bool:
        """True if an ordinary live directory contains at least one excluded secret file/dir."""
        dup = os.dup(live_dir)
        try:
            with os.scandir(dup) as listing:
                for entry in listing:
                    name, inner = entry.name, f"{path}/{entry.name}"
                    if inner in self.job["skip"]:
                        continue
                    if self.is_secret(name):
                        return True
                    if entry.is_dir(follow_symlinks=False):
                        try:
                            child = os.open(name, BW_DIR, dir_fd=live_dir)
                        except FileNotFoundError:
                            if allow_vanished:
                                continue
                            raise
                        try:
                            if self._has_kept_descendant(child, inner, allow_vanished=allow_vanished):
                                return True
                        finally:
                            os.close(child)
        except OSError as error:
            raise BackupWorkerError(
                500, f"Could not inspect folder for excluded secret files during restore: {error}"
            ) from error
        finally:
            os.close(dup)
        return False

    def keep_in(
        self,
        live: int,
        new: int,
        path: str,
        *,
        everything: bool = False,
        refresh: bool = False,
    ) -> int:
        """Links excluded files into `new`, preserving parent dirs lazily when needed."""
        kept = 0
        try:
            with os.scandir(live) as listing:
                for entry in listing:
                    name, inner = entry.name, f"{path}/{entry.name}"
                    if inner in self.job["skip"]:
                        continue
                    is_kept = everything or self.is_secret(name)
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            folder = os.open(name, BW_DIR, dir_fd=live)
                            info = os.fstat(folder)
                            created_dir = False
                            try:
                                matching = os.open(name, BW_DIR, dir_fd=new)
                            except FileNotFoundError:
                                if not is_kept and not self._has_kept_descendant(
                                    folder, inner, allow_vanished=not refresh
                                ):
                                    os.close(folder)
                                    continue
                                try:
                                    os.mkdir(name, 0o700, dir_fd=new)
                                    matching = os.open(name, BW_DIR, dir_fd=new)
                                    created_dir = True
                                except BaseException:
                                    os.close(folder)
                                    raise
                            except BaseException:
                                os.close(folder)
                                raise
                            if created_dir:
                                if self.is_root:
                                    os.fchown(matching, info.st_uid, info.st_gid)
                                os.fchmod(matching, stat.S_IMODE(info.st_mode) & 0o777)
                            kept += self.keep_in(
                                folder, matching, inner, everything=is_kept, refresh=refresh
                            )
                        elif is_kept and entry.is_symlink():
                            target = os.readlink(name, dir_fd=live)
                            try:
                                os.symlink(target, name, dir_fd=new)
                                kept += 1
                            except FileExistsError:
                                if not refresh:
                                    continue
                                dst_info = os.lstat(name, dir_fd=new)
                                if stat.S_ISLNK(dst_info.st_mode) and os.readlink(name, dir_fd=new) == target:
                                    continue
                                if not stat.S_ISDIR(dst_info.st_mode):
                                    os.unlink(name, dir_fd=new)
                                    os.symlink(target, name, dir_fd=new)
                                    kept += 1
                        elif is_kept and entry.is_file(follow_symlinks=False):
                            try:
                                os.link(name, name, src_dir_fd=live, dst_dir_fd=new, follow_symlinks=False)
                                kept += 1
                            except FileExistsError:
                                if not refresh:
                                    continue
                                live_info = os.lstat(name, dir_fd=live)
                                dst_info = os.lstat(name, dir_fd=new)
                                if os.path.samestat(live_info, dst_info):
                                    continue
                                if not stat.S_ISDIR(dst_info.st_mode):
                                    os.unlink(name, dir_fd=new)
                                    os.link(name, name, src_dir_fd=live, dst_dir_fd=new, follow_symlinks=False)
                                    kept += 1
                    except FileNotFoundError as error:
                        if not refresh:
                            continue
                        raise BackupWorkerError(
                            500, f"Could not preserve excluded secret files during restore: {inner} vanished"
                        ) from error
                    except FileExistsError:
                        continue
                    except OSError as error:
                        raise BackupWorkerError(
                            500, f"Could not preserve excluded secret files during restore: {error}"
                        ) from error
        except OSError as error:
            raise BackupWorkerError(
                500, f"Could not read folder while preserving excluded secret files: {error}"
            ) from error
        finally:
            os.close(live)
            os.close(new)
        return kept

    def run(self) -> dict[str, Any]:
        source = BackupSource(0, self.job["length"])
        try:
            self.unpack(source)
        except (tarfile.TarError, EOFError, zlib.error, gzip.BadGzipFile, ValueError, KeyError,
                TypeError, RecursionError, FileExistsError, NotADirectoryError, IsADirectoryError) as error:
            raise BackupWorkerError(400, BW_INVALID) from error
        except OSError as error:
            if error.errno in (errno.ELOOP, errno.ENAMETOOLONG, errno.EINVAL):
                raise BackupWorkerError(400, BW_INVALID) from error
            raise
        while source.read(BW_CHUNK):
            pass
        if source.sha256.hexdigest() != self.job["sha256"]:
            raise BackupWorkerError(400, "Recovery checksum mismatch.")
        for name in self.job["folders"]:
            self.folder((name,))
        # Excluded secrets are linked from the stopped app right before the swap in BigBackups._swap,
        # so late additions/replacements are kept and deleted secrets are never resurrected.
        if subprocess.run(["sync", "-f", self.job["staging"]], check=False).returncode:
            os.sync()
        return {"entries": self.entries, "bytes": self.bytes, "kept": 0}


def backup_worker_main(arguments: list[str]) -> int:
    frames = BackupFrames(1)
    try:
        mode, job = arguments[0], json.loads(arguments[1])
        if mode == "measure":
            result = BackupMeasure(job, frames).run()
        elif mode == "backup":
            result = BackupCollector(job, frames, BackupArchive(frames)).run()
        else:
            result = BackupUnpacker(job, frames).run()
        frames.send(b"Z", result)
        return 0
    except BrokenPipeError:
        return 1
    except BackupWorkerError as error:
        failure = {"status": error.status, "error": str(error)}
    except OSError as error:
        is_full = error.errno in (errno.ENOSPC, errno.EDQUOT)
        name = os.path.basename(str(error.filename or "")).encode("utf-8", "replace").decode()[:120]
        failure = {
            "status": 507 if is_full else 502,
            "error": "The disk is full." if is_full
            else f"Could not read or write {name or 'a file'} ({error.strerror or 'unknown error'}).",
        }
    except Exception:
        traceback.print_exc()
        failure = {"status": 500, "error": "The backup helper stopped because of an unexpected problem."}
    try:
        frames.send(b"E", failure)
    except OSError:
        pass
    return 1
# --- BACKUP WORKER: END ---


MAX_BIG_BACKUP_BYTES = 50 * 1024 * 1024 * 1024
MAX_BIG_BACKUP_ENTRIES = 2_000_000
BIG_BACKUP_SOCKET_TIMEOUT_S = 1800
BIG_BACKUP_BEAT_S = 5
BIG_RESTORE_WAIT_S = 1200
BIG_RESTORE_DB_TIMEOUT_S = 6 * 3600
BIG_RESTORE_PREFIX = ".restoring-"
BIG_BACKUP_DB_NAME = "vpsagent-backup"


def _backup_worker_source() -> str:
    """The marked part of this file, read when the bridge starts so that both always match."""
    with open(os.path.abspath(__file__), encoding="utf-8") as handle:
        text = handle.read()
    begin, end = "# --- BACKUP WORKER: BEGIN ---\n", "# --- BACKUP WORKER: END ---\n"
    body = text.split("\n" + begin, 1)[1].split("\n" + end, 1)[0]
    return (
        "from __future__ import annotations\n" + body
        + "\nraise SystemExit(backup_worker_main(sys.argv[1:]))\n"
    )


_BACKUP_WORKER_SOURCE = _backup_worker_source()


def format_backup_size(size: float) -> str:
    for unit in ("bytes", "KB", "MB"):
        if size < 1024:
            return f"{size:.0f} {unit}"
        size /= 1024
    return f"{size:.1f} GB"


def _write_synced(path: str, text: str) -> None:
    temporary = f"{path}.tmp"
    with open(temporary, "w", encoding="utf-8") as handle:
        handle.write(text)
        handle.flush()
        os.fsync(handle.fileno())
    os.replace(temporary, path)
    _sync_folder(os.path.dirname(path))


def _sync_folder(path: str) -> None:
    folder = os.open(path, os.O_RDONLY)
    try:
        os.fsync(folder)
    finally:
        os.close(folder)


class _BigBackupJob:
    def __init__(self, kind: str, slug: str) -> None:
        self.kind = kind
        self.slug = slug
        self.stopped: str | None = None
        self.worker: subprocess.Popen[bytes] | None = None

    def stop(self, reason: str) -> None:
        self.stopped = self.stopped or reason
        worker = self.worker
        if worker is not None and worker.poll() is None:
            try:
                os.killpg(worker.pid, signal.SIGKILL)
            except (OSError, ProcessLookupError):
                pass


class BigBackups:
    """Backups and restores of any size, as streams.

    Backup: the worker reads the app's files and writes the archive straight into the answer;
    nothing is stored on this disk. The app keeps running and is only locked while the start is
    checked. Restore: the archive is unpacked and checked in a folder next to the live data
    (`receive`), then `apply` stops the app, swaps the folders and starts it. A small state file
    says how far the swap came, so that a crash or reboot in the middle is undone on start.
    """

    def __init__(self, service: "RuntimeService") -> None:
        self.service = service
        self._guard = threading.Lock()
        self._job: _BigBackupJob | None = None
        self._measuring = threading.Lock()
        self._outcomes: dict[str, dict[str, Any]] = {}
        self._waiting: dict[str, threading.Timer] = {}
        self._removing: dict[str, threading.Thread] = {}

    # -- jobs ----------------------------------------------------------------------------------

    @contextmanager
    def _only_job(self, kind: str, slug: str) -> Iterator[_BigBackupJob]:
        job = _BigBackupJob(kind, slug)
        with self._guard:
            if self._job is not None:
                raise BridgeRequestError(
                    409, f'A {self._job.kind} of "{self._job.slug}" is still running on this server. Wait for it or cancel it.'
                )
            self._job = job
        try:
            yield job
        finally:
            job.stop("The request ended.")
            if job.worker is not None:
                job.worker.wait()
                for pipe in (job.worker.stdin, job.worker.stdout):
                    if pipe is not None:
                        try:
                            pipe.close()
                        except OSError:
                            pass
            with self._guard:
                self._job = None

    def stop_for(self, slug: str, reason: str) -> None:
        """Before an app is deleted: nothing may read or write its folders any more."""
        with self._guard:
            job = self._job
        if job is not None and job.slug == slug:
            job.stop(reason)
            deadline = time.monotonic() + 30
            while self._job is job and time.monotonic() < deadline:
                time.sleep(0.05)
        with self._guard:
            folder = os.path.join(self.service.apps_root, slug) + os.sep
            removing = [thread for path, thread in self._removing.items() if path.startswith(folder)]
        for thread in removing:
            thread.join(timeout=200)

    def refuse_during_job(self, slug: str) -> None:
        with self._guard:
            job = self._job
        if job is not None and job.slug == slug:
            raise BridgeRequestError(409, f"A {job.kind} of this app is still running. Wait for it or cancel it.")

    def _refuse_half_restored(self, app_dir: str) -> None:
        """While an undo is still owed, a backup would save the wrong data and a restore would be undone."""
        for name in os.listdir(app_dir):
            if name.startswith(BIG_RESTORE_PREFIX) and (self._load(os.path.join(app_dir, name)) or {}).get("phase") == "swapping":
                raise BridgeRequestError(
                    409, "An earlier restore of this app was interrupted and is not undone yet. "
                    "Restart the server's Runtime Bridge, wait a minute and try again."
                )

    def _spawn(self, job: _BigBackupJob | None, mode: str, spec: dict[str, Any], *, stdin: Any = subprocess.DEVNULL
               ) -> subprocess.Popen[bytes]:
        """Starts the worker behind everything else on the server: lowest CPU and disk priority."""
        source = os.memfd_create("vpsagent-backup-worker")
        try:
            with os.fdopen(os.dup(source), "w", encoding="utf-8") as handle:
                handle.write(_BACKUP_WORKER_SOURCE)
            os.lseek(source, 0, os.SEEK_SET)
            behind: list[str] = []
            if shutil.which("nice"):
                behind += ["nice", "-n", "19"]
            if shutil.which("ionice"):
                behind += ["ionice", "-c", "2", "-n", "7", "-t"]
            spec = {
                "secretNames": sorted(SECRET_FILE_BASENAMES),
                "secretPattern": BACKUP_SECRET_BASENAME_RE.pattern,
                "maxBytes": MAX_BIG_BACKUP_BYTES,
                "maxEntries": MAX_BIG_BACKUP_ENTRIES,
                **spec,
            }
            worker = subprocess.Popen(
                [*behind, sys.executable, "-I", "-B", f"/proc/self/fd/{source}", mode, json.dumps(spec)],
                stdin=stdin, stdout=subprocess.PIPE, pass_fds=(source,),
                env=_sanitized_subprocess_env(), start_new_session=True,
            )
        finally:
            os.close(source)
        if job is not None:
            job.worker = worker
            if job.stopped:
                job.stop(job.stopped)
        return worker

    @staticmethod
    def _read_frame(worker: subprocess.Popen[bytes]) -> tuple[bytes, bytes] | None:
        head = worker.stdout.read(BW_FRAME.size)
        if len(head) < BW_FRAME.size:
            return None
        kind, size = BW_FRAME.unpack(head)
        body = worker.stdout.read(size)
        return (kind, body) if len(body) == size else None

    @staticmethod
    def _failure(body: bytes) -> BridgeRequestError:
        details = json.loads(body)
        return BridgeRequestError(int(details["status"]), str(details["error"]))

    # -- size ----------------------------------------------------------------------------------

    def _folders(self, app_dir: str, slug: str, *, workspace: bool) -> list[str]:
        names = ["data", "workspace"] if workspace else ["data"]
        return [
            name for name in names
            if os.path.isdir(_validate_no_symlink_volume_source(app_dir, name, slug))
        ]

    def _postgres_database_bytes(self, slug: str, project: str, compose: str) -> int | None:
        sized = self.service._run_docker(
            [*self.service._compose_cmd_base(slug, project, compose), "exec", "-T", "postgres", "sh", "-c",
             'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "select pg_database_size(current_database())"'],
            timeout=20, check=False,
        )
        text = (sized.stdout or "").strip()
        return int(text) if sized.returncode == 0 and re.fullmatch(r"\d{1,18}", text) else None

    def measure(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        seconds = payload.get("seconds", 20)
        if not isinstance(seconds, int) or isinstance(seconds, bool) or not 1 <= seconds <= 900:
            raise BridgeRequestError(400, "Field 'seconds' must be between 1 and 900.")
        svc = self.service
        app_dir = resolve_scoped_app_dir(svc.apps_root, slug, require_exists=True)
        database = None
        with svc._validated_compose_context(app_dir, slug) as (compose, project):
            services = self._services(compose)
            if "postgres" in services:
                database = self._postgres_database_bytes(slug, project, compose)
        if not self._measuring.acquire(timeout=30):
            raise BridgeRequestError(409, "The size of another app is still being measured. Try again in a moment.")
        try:
            worker = self._spawn(None, "measure", {
                "appDir": app_dir, "folders": self._folders(app_dir, slug, workspace=True),
                "skip": ["data/postgres"] if "postgres" in services else [], "seconds": seconds,
            })
            timer = threading.Timer(seconds + 30, worker.kill)
            timer.start()
            try:
                frame = self._read_frame(worker)
            finally:
                timer.cancel()
                worker.kill()
                worker.wait()
                worker.stdout.close()
        finally:
            self._measuring.release()
        if frame is None:
            raise BridgeRequestError(504, "Measuring the app took too long. Try again later.")
        if frame[0] != b"Z":
            raise self._failure(frame[1])
        disk = os.statvfs(app_dir)
        return {
            **json.loads(frame[1]),
            "hasDatabase": "postgres" in services, "databaseBytes": database,
            "freeBytes": disk.f_bavail * disk.f_frsize,
        }

    @staticmethod
    def _services(compose: str) -> list[str]:
        with open(compose, encoding="utf-8") as handle:
            return sorted(json.load(handle)["services"])

    # -- backup --------------------------------------------------------------------------------

    def stream_backup(self, payload: dict[str, Any], start: Callable[[], Callable[[bytes], Any]]) -> None:
        """Checks the app, then answers with frames. After `start()` failures are frames too."""
        slug = validate_slug(payload.get("slug"))
        workspace = payload.get("workspace", False)
        if not isinstance(workspace, bool):
            raise BridgeRequestError(400, "Field 'workspace' must be a boolean.")
        svc = self.service
        with self._only_job("backup", slug) as job, ExitStack() as opened:
            with svc._lock_for(slug):
                # Waits for a rebuild or restore that is going on; none of them is half-way now.
                app_dir = resolve_scoped_app_dir(svc.apps_root, slug, require_exists=True)
                self._refuse_half_restored(app_dir)
                folders = self._folders(app_dir, slug, workspace=workspace)
                identity = self._keep_open(app_dir, folders, opened)
            # Holds the app's settings in a private temporary folder until the database is copied.
            with ExitStack() as held:
                compose, project = held.enter_context(svc._validated_compose_context(app_dir, slug))
                self._relay_backup(job, app_dir, folders, identity, compose, project, held, start)

    def _relay_backup(
        self, job: _BigBackupJob, app_dir: str, folders: list[str], identity: list[tuple[str, int]],
        compose: str, project: str, held: ExitStack, start: Callable[[], Callable[[bytes], Any]],
    ) -> None:
        svc, slug = self.service, job.slug
        base = svc._compose_cmd_base(slug, project, compose)
        is_dumping = False
        write: Callable[[bytes], Any] | None = None
        try:
            services = self._services(compose)
            has_postgres = "postgres" in services
            if has_postgres and svc._postgres_service_state(slug, project, compose) != "running":
                raise BridgeRequestError(
                    409, "The app's Postgres database is not running, so it cannot be copied. Start the app and try again."
                )
            measured_db_bytes = (
                self._postgres_database_bytes(slug, project, compose)
                if has_postgres
                else None
            )
            worker = self._spawn(job, "backup", {
                "slug": slug, "appDir": app_dir, "folders": folders, "services": services,
                "skip": ["data/postgres"] if has_postgres else [],
                "dump": [svc.docker_bin, *base, "exec", "-T", "postgres", "sh", "-c", self._dump_command()]
                if has_postgres else None,
            })
            is_dumping = has_postgres
            write = start()
            while True:
                frame = self._read_frame(worker)
                if frame is None:
                    self._send_failure(write, 502, job.stopped or "The backup helper stopped before it was done.")
                    return
                kind, body = frame
                if kind == b"S":
                    is_dumping = False
                    held.close()
                if kind == b"E":
                    failure = self._failure(body)
                    self._send_failure(write, failure.status_code, job.stopped or str(failure))
                    return
                if kind == b"Z" and (job.stopped or not self._is_same(identity)):
                    # Half a deleted app must never pass for a complete backup.
                    self._send_failure(write, 409, job.stopped or "The app's folders were replaced during the backup.")
                    return
                if kind == b"Z" and measured_db_bytes is not None:
                    parsed_z = json.loads(body)
                    parsed_z["databaseBytes"] = measured_db_bytes
                    body = json.dumps(parsed_z).encode("utf-8")
                write(BW_FRAME.pack(kind, len(body)) + body)
                if kind == b"Z":
                    return
        except OSError:
            if write is None:
                raise
            return  # The control panel hung up: cancelled, or it was restarted.
        finally:
            job.stop("The request ended.")
            if is_dumping:
                self._end_dump(base)

    @staticmethod
    def _keep_open(app_dir: str, folders: list[str], held: ExitStack) -> list[tuple[str, int]]:
        """An open folder keeps its number for itself, so a replaced one is noticed for certain."""
        opened: list[tuple[str, int]] = []
        for path in (app_dir, *(os.path.join(app_dir, name) for name in folders)):
            descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
            held.callback(os.close, descriptor)
            opened.append((path, descriptor))
        return opened

    @staticmethod
    def _is_same(opened: list[tuple[str, int]]) -> bool:
        try:
            return all(os.path.samestat(os.lstat(path), os.fstat(descriptor)) for path, descriptor in opened)
        except OSError:
            return False

    @staticmethod
    def _dump_command() -> str:
        dump = (
            'pg_dump -Fc -Z1 --lock-wait-timeout=60000 -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
        )
        return (
            f"export PGAPPNAME={BIG_BACKUP_DB_NAME}; "
            "if timeout 5 nice -n 19 true 2>/dev/null; "
            f"then exec timeout 43200 nice -n 19 {dump}; else exec {dump}; fi"
        )

    def _end_dump(self, base: list[str]) -> None:
        """Ends the copy inside the container too; it would otherwise wait there for a reader."""
        query = f"select pg_terminate_backend(pid) from pg_stat_activity where application_name = '{BIG_BACKUP_DB_NAME}'"
        try:
            self.service._run_docker(
                [*base, "exec", "-T", "postgres", "sh", "-c",
                 f'psql -U "$POSTGRES_USER" -d "$POSTGRES_DB" -Atqc "{query}"'],
                timeout=20, check=False,
            )
        except BridgeRequestError:
            pass

    @staticmethod
    def _send_failure(write: Callable[[bytes], Any], status: int, message: str) -> None:
        body = json.dumps({"status": status, "error": redact_secrets(message)}).encode()
        write(BW_FRAME.pack(b"E", len(body)) + body)

    # -- restore, part 1: next to the live data --------------------------------------------------

    def _restore_request(self, payload: dict[str, Any]) -> dict[str, Any]:
        numbers = {}
        for key, most in (
            ("unpackedBytes", MAX_BIG_BACKUP_BYTES), ("entries", MAX_BIG_BACKUP_ENTRIES),
            ("databaseBytes", 2**50), ("length", 2 * MAX_BIG_BACKUP_BYTES),
        ):
            value = payload.get(key)
            if not isinstance(value, int) or isinstance(value, bool) or not 0 <= value <= most:
                raise BridgeRequestError(400, f"Field '{key}' is not valid.")
            numbers[key] = value
        folders, digest, transfer = payload.get("folders"), payload.get("sha256"), payload.get("transfer")
        if folders not in ([], ["data"], ["workspace"], ["data", "workspace"]):
            raise BridgeRequestError(400, "Field 'folders' is not valid.")
        if not isinstance(digest, str) or not re.fullmatch(r"[a-f0-9]{64}", digest):
            raise BridgeRequestError(400, "Field 'sha256' is not valid.")
        return {
            "slug": validate_slug(payload.get("slug")), "transfer": self._transfer(transfer),
            "folders": folders, "sha256": digest, **numbers,
        }

    @staticmethod
    def _transfer(value: Any) -> str:
        if not isinstance(value, str) or not re.fullmatch(r"[a-f0-9]{32}", value):
            raise BridgeRequestError(400, "Invalid recovery transfer.")
        return value

    @staticmethod
    def _reserve(disk: os.statvfs_result) -> int:
        """Space that a restore never uses, so that the rest of the server keeps working."""
        return max(1024**3, int(disk.f_blocks * disk.f_frsize * 0.02))

    def _check_room(
        self,
        app_dir: str,
        wanted: dict[str, Any],
        *,
        has_postgres: bool = False,
        live_database_bytes: int | None = None,
    ) -> int:
        disk = os.statvfs(app_dir)
        free = disk.f_bavail * disk.f_frsize
        needed = wanted["unpackedBytes"] + wanted["entries"] * 4096
        if wanted["databaseBytes"]:
            needed += int(wanted["databaseBytes"] * 1.2) + 1024**3
        elif has_postgres:
            # Compressed pg_dump files expand substantially when Postgres rebuilds tables and indexes.
            estimated_db = max(
                int(wanted["unpackedBytes"] * 8),
                int((live_database_bytes or 0) * 1.2),
                512 * 1024 * 1024,
            )
            needed += estimated_db + 1024**3
        needed += self._reserve(disk)
        if free < needed:
            raise BridgeRequestError(
                507,
                f"Not enough free disk space for this restore. It needs {format_backup_size(needed)}, because the "
                f"restored files are first placed next to the current ones, and this server has "
                f"{format_backup_size(free)} free. Nothing was changed.",
            )
        if disk.f_files and disk.f_favail < wanted["entries"] + 10_000:
            raise BridgeRequestError(507, "This disk has no room for that many files. Nothing was changed.")
        return needed

    def check_restore(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Everything that can be refused before the download starts."""
        wanted = self._restore_request(payload)
        svc, slug = self.service, wanted["slug"]
        self.refuse_during_job(slug)
        app_dir = resolve_scoped_app_dir(svc.apps_root, slug, require_exists=True)
        self._refuse_half_restored(app_dir)
        for name in wanted["folders"]:
            path = _validate_no_symlink_volume_source(app_dir, name, slug)
            if os.path.ismount(path):
                raise BridgeRequestError(409, f"The app's {name} folder is a disk of its own, so it cannot be swapped.")
        with svc._validated_compose_context(app_dir, slug) as (compose, project):
            has_postgres = "postgres" in self._services(compose)
            live_db_bytes = (
                self._postgres_database_bytes(slug, project, compose)
                if has_postgres and not wanted["databaseBytes"]
                else None
            )
        return {
            "ok": True,
            "neededBytes": self._check_room(
                app_dir,
                wanted,
                has_postgres=has_postgres,
                live_database_bytes=live_db_bytes,
            ),
        }

    def _staging(self, slug: str, transfer: str) -> tuple[str, str]:
        app_dir = resolve_scoped_app_dir(self.service.apps_root, slug, require_exists=True)
        return app_dir, os.path.join(app_dir, BIG_RESTORE_PREFIX + transfer)

    def receive(self, payload: dict[str, Any], length: int, read: Callable[[int], bytes]) -> dict[str, Any]:
        wanted = self._restore_request(payload)
        slug, transfer = wanted["slug"], wanted["transfer"]
        if length != wanted["length"]:
            raise BridgeRequestError(400, "Invalid Content-Length header.")
        try:
            return self._receive(wanted, read)
        except Exception as error:
            failure = error if isinstance(error, BridgeRequestError) else None
            message = str(failure) if failure else "The restore could not be prepared. The app was not changed."
            self._remember(transfer, "failed", message)
            raise failure or BridgeRequestError(502, message) from error
        finally:
            if self._outcomes.get(transfer, {}).get("state") != "ready":
                self._remove_in_background(
                    os.path.join(self.service.apps_root, slug, BIG_RESTORE_PREFIX + transfer)
                )

    def _receive(self, wanted: dict[str, Any], read: Callable[[int], bytes]) -> dict[str, Any]:
        svc, slug, transfer = self.service, wanted["slug"], wanted["transfer"]
        with self._only_job("restore", slug) as job:
            self._remove_leftovers()
            app_dir, staging = self._staging(slug, transfer)
            self._refuse_half_restored(app_dir)
            self.check_restore_folders(app_dir, slug, wanted["folders"])
            with svc._validated_compose_context(app_dir, slug) as (compose, project):
                services = self._services(compose)
                has_postgres = "postgres" in services
                live_db_bytes = (
                    self._postgres_database_bytes(slug, project, compose)
                    if has_postgres and not wanted["databaseBytes"]
                    else None
                )
            self._check_room(
                app_dir,
                wanted,
                has_postgres=has_postgres,
                live_database_bytes=live_db_bytes,
            )
            os.mkdir(staging, 0o700)
            state = {
                "slug": slug,
                "folders": wanted["folders"],
                "services": services,
                "databaseBytes": wanted["databaseBytes"],
                "phase": "unpacking",
            }
            self._save(staging, state)
            worker = self._spawn(job, "unpack", {
                "slug": slug, "appDir": app_dir, "staging": staging, "folders": wanted["folders"],
                "services": services, "skip": ["data/postgres"] if "postgres" in services else [],
                "length": wanted["length"], "sha256": wanted["sha256"],
                "maxBytes": wanted["unpackedBytes"], "maxEntries": wanted["entries"],
                "reserveBytes": self._reserve(os.statvfs(app_dir)),
            }, stdin=subprocess.PIPE)
            left = wanted["length"]
            while left:
                chunk = read(min(left, BW_CHUNK))
                if not chunk:
                    raise BridgeRequestError(400, "The recovery point was cut off on the way. The app was not changed.")
                left -= len(chunk)
                try:
                    worker.stdin.write(chunk)
                except OSError:
                    break  # The worker stopped early; its last message says why.
            try:
                worker.stdin.close()
            except OSError:
                pass
            frame = self._read_frame(worker)
            if frame is None or job.stopped:
                raise BridgeRequestError(502, job.stopped or "The restore helper stopped. The app was not changed.")
            if frame[0] != b"Z":
                raise self._failure(frame[1])
            self._save(staging, {**state, "phase": "ready"})
            self._remember(transfer, "ready", None)
            timer = threading.Timer(BIG_RESTORE_WAIT_S, self._expire, (slug, transfer))
            timer.daemon = True
            self._waiting[transfer] = timer
            timer.start()
            return {"ready": True, **json.loads(frame[1])}

    @staticmethod
    def check_restore_folders(app_dir: str, slug: str, folders: list[str]) -> None:
        for name in folders:
            _validate_no_symlink_volume_source(app_dir, name, slug)

    def _expire(self, slug: str, transfer: str) -> None:
        try:
            self.discard({"slug": slug, "transfer": transfer})
        except BridgeRequestError:
            pass

    def discard(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Throws a prepared or pre-swap failed restore away. One that is swapping is left alone."""
        slug, transfer = validate_slug(payload.get("slug")), self._transfer(payload.get("transfer"))
        with self._guard:
            outcome_state = self._outcomes.get(transfer, {}).get("state")
            can_discard = outcome_state in ("ready", "failed")
            if outcome_state == "ready":
                self._outcomes[transfer] = {"state": "failed", "error": "The prepared restore was thrown away. The app was not changed."}
        timer = self._waiting.pop(transfer, None)
        if timer is not None:
            timer.cancel()
        if can_discard:
            _app_dir, staging = self._staging(slug, transfer)
            state = self._load(staging)
            previous = os.path.join(staging, "previous")
            has_previous = os.path.isdir(previous) and bool(os.listdir(previous))
            if not has_previous and (state is None or state.get("phase") != "swapping"):
                self._remove_in_background(staging)
        return {"ok": True}

    def _remember(self, transfer: str, state: str, error: str | None) -> None:
        with self._guard:
            self._outcomes[transfer] = {"state": state, "error": redact_secrets(error) if error else None}
            while len(self._outcomes) > 50:
                self._outcomes.pop(next(iter(self._outcomes)))

    def outcome(self, payload: dict[str, Any]) -> dict[str, Any]:
        transfer = self._transfer(payload.get("transfer"))
        with self._guard:
            return dict(self._outcomes.get(transfer) or {"state": "unknown", "error": None})

    @staticmethod
    def _save(staging: str, state: dict[str, Any]) -> None:
        _write_synced(os.path.join(staging, "state.json"), json.dumps(state))

    @staticmethod
    def _load(staging: str) -> dict[str, Any] | None:
        try:
            state = json.loads(_read_regular_file_nofollow(os.path.join(staging, "state.json"), 65536, "restore state"))
            return state if isinstance(state, dict) else None
        except (OSError, ValueError, BridgeRequestError):
            return None

    def _remove_in_background(self, path: str) -> None:
        def remove() -> None:
            if os.path.isdir(path):
                subprocess.run(["nice", "-n", "19", "rm", "-rf", "--", path], check=False, env=_sanitized_subprocess_env())
            with self._guard:
                self._removing.pop(path, None)

        with self._guard:
            if path in self._removing:
                return
            thread = self._removing[path] = threading.Thread(target=remove, daemon=True)
            try:
                thread.start()
            except RuntimeError:
                del self._removing[path]  # No thread to spare. The next restore or start tidies up.

    # -- restore, part 2: the swap ---------------------------------------------------------------

    def apply(self, payload: dict[str, Any], start: Callable[[], Callable[[bytes], Any]]) -> None:
        """Swaps the prepared folders in. Goes on to the end even if the control panel hangs up."""
        slug, transfer = validate_slug(payload.get("slug")), self._transfer(payload.get("transfer"))
        app_dir, staging = self._staging(slug, transfer)
        self.refuse_during_job(slug)
        with self._guard:
            if self._outcomes.get(transfer, {}).get("state") != "ready":
                raise BridgeRequestError(409, "The prepared restore is gone. Start the restore again. The app was not changed.")
            self._outcomes[transfer] = {"state": "running", "error": None}
        timer = self._waiting.pop(transfer, None)
        if timer is not None:
            timer.cancel()
        done = threading.Event()
        try:
            write = start()
        except OSError:
            write = len  # Nobody listens any more; the result can be asked for with `outcome`.

        def send(data: bytes) -> None:
            try:
                write(data)
            except OSError:
                pass

        def beat() -> None:
            while not done.wait(BIG_BACKUP_BEAT_S):
                send(BW_FRAME.pack(b"P", 2) + b"{}")

        beating = threading.Thread(target=beat, daemon=True)
        beating.start()
        failure: str | None = None
        status = 502
        try:
            with self.service._track_heavy_job("restore", slug), self.service._lock_for(slug):
                self._swap(app_dir, staging, slug)
        except BridgeRequestError as error:
            failure, status = str(error), error.status_code
        except Exception as error:
            failure = f"The restore could not start, so the app was not changed. Reason: {redact_secrets(str(error))[:200]}"
        done.set()
        beating.join()
        if failure is None:
            self._remember(transfer, "done", None)
            send(BW_FRAME.pack(b"Z", 17) + b'{"restored":true}')
        else:
            self._remember(transfer, "failed", failure)
            state = self._load(staging)
            previous = os.path.join(staging, "previous")
            has_previous = os.path.isdir(previous) and bool(os.listdir(previous))
            if not has_previous and (state is None or state.get("phase") == "ready"):
                self._remove_in_background(staging)
            self._send_failure(send, status, failure)

    def _preserve_excluded_secrets(
        self, app_dir: str, staging: str, folders: list[str], services: list[str]
    ) -> None:
        """Captures any excluded secret files created or replaced before the app stopped."""
        unpacker = BackupUnpacker(
            {
                "appDir": app_dir,
                "staging": staging,
                "folders": folders,
                "skip": ["data/postgres"] if "postgres" in services else [],
                "secretNames": sorted(SECRET_FILE_BASENAMES),
                "secretPattern": BACKUP_SECRET_BASENAME_RE.pattern,
                "maxBytes": MAX_BIG_BACKUP_BYTES,
                "maxEntries": MAX_BIG_BACKUP_ENTRIES,
            },
            BackupFrames(-1),
            create_new=False,
        )
        try:
            unpacker.keep_left_out(refresh=True)
        except BackupWorkerError as error:
            raise BridgeRequestError(error.status, str(error)) from error
        finally:
            unpacker.close()
        if subprocess.run(["sync", "-f", staging], check=False).returncode:
            os.sync()

    def _verify_running_app(
        self, app_dir: str, slug: str, project: str, compose: str, *, timeout_seconds: int = 60
    ) -> tuple[bool, str | None]:
        svc = self.service
        if not svc._main_app_running(slug, project, compose):
            return False, "Main app container is not running."
        probe = svc._read_app_probe_config(app_dir, slug)
        if probe is not None:
            readiness = svc.check_readiness({
                "slug": slug,
                "internalPort": probe["internalPort"],
                "probeHttp": probe.get("probeHttp", True),
                "probePath": probe.get("probePath", "/"),
                "timeoutSeconds": timeout_seconds,
            })
            if not readiness.get("ready"):
                reason = str(readiness.get("reason") or "The app did not answer its health check.")
                return False, reason
        return True, None

    def _swap(self, app_dir: str, staging: str, slug: str) -> None:
        svc = self.service
        state = self._load(staging)
        if state is None or state.get("phase") != "ready" or state.get("slug") != slug:
            raise BridgeRequestError(409, "The prepared restore is gone. Start the restore again. The app was not changed.")
        folders = state["folders"]
        self.check_restore_folders(app_dir, slug, folders)
        with svc._validated_compose_context(app_dir, slug) as (compose, project):
            if self._services(compose) != state["services"]:
                raise BridgeRequestError(409, "The app's setup changed during the restore. Start the restore again. The app was not changed.")
            if "postgres" in state["services"] and not state.get("databaseBytes"):
                dump_path = os.path.join(staging, "postgres.dump")
                if os.path.isfile(dump_path):
                    dump_bytes = os.path.getsize(dump_path)
                    disk = os.statvfs(app_dir)
                    free = disk.f_bavail * disk.f_frsize
                    needed = max(int(dump_bytes * 8), 512 * 1024 * 1024) + 1024**3 + self._reserve(disk)
                    if free < needed:
                        raise BridgeRequestError(
                            507,
                            f"Not enough free disk space to rebuild the Postgres database. It may need "
                            f"{format_backup_size(needed)}, and this server has {format_backup_size(free)} free. "
                            f"Nothing was changed.",
                        )
            base = svc._compose_cmd_base(slug, project, compose)
            state["wasRunning"] = svc._main_app_running(slug, project, compose)
            state["had"] = [name for name in folders if os.path.lexists(os.path.join(app_dir, name))]
            state["phase"] = "swapping"
            os.makedirs(os.path.join(staging, "previous"), mode=0o700, exist_ok=True)
            self._save(staging, state)
            try:
                svc._run_docker([*base, "stop"], timeout=90)
                svc._clear_host_health(slug)
                svc._databases_up_for_backup.discard(slug)
                self._preserve_excluded_secrets(app_dir, staging, folders, state["services"])
                for name in folders:
                    if name in state["had"]:
                        os.rename(os.path.join(app_dir, name), os.path.join(staging, "previous", name))
                    os.rename(os.path.join(staging, "new", name), os.path.join(app_dir, name))
                for folder in (app_dir, staging, os.path.join(staging, "previous")):
                    _sync_folder(folder)
                with svc._validated_compose_context(app_dir, slug, prepare_volumes=True) as (prepared, root):
                    ready = svc._compose_cmd_base(slug, root, prepared)
                    if "postgres" in state["services"]:
                        svc._restore_postgres(ready, os.path.join(staging, "postgres.dump"), timeout=BIG_RESTORE_DB_TIMEOUT_S)
                    svc._run_docker([*ready, "up", "-d", "--force-recreate", "--wait", "--wait-timeout", "300"], timeout=400)
                    is_ready, readiness_reason = self._verify_running_app(
                        app_dir, slug, root, prepared, timeout_seconds=60
                    )
                    if not is_ready:
                        raise BridgeRequestError(
                            502,
                            f"Restored app did not become ready: {readiness_reason or 'The app did not start.'}",
                        )
                # From here on a restart keeps the restored data. If this cannot be saved, undo now.
                self._save(staging, {**state, "phase": "done"})
            except Exception as error:
                is_undone = self._undo(app_dir, staging, slug, state, base, project=project, compose=compose)
                reason = str(error) if isinstance(error, BridgeRequestError) else "An unexpected problem came up."
                raise BridgeRequestError(
                    502,
                    f"The restore did not work, so the app is back as it was. Reason: {reason[:300]}" if is_undone
                    else f"The restore did not work, and putting the app back failed too. Its data is safe in {staging}. "
                    f"Restart the server's Runtime Bridge to try again. Reason: {reason[:200]}",
                ) from error
        self._remove_in_background(staging)

    def _undo(
        self,
        app_dir: str,
        staging: str,
        slug: str,
        state: dict[str, Any],
        base: list[str],
        *,
        project: str | None = None,
        compose: str | None = None,
    ) -> bool:
        """Puts the previous folders back. Can be repeated; every step checks what is there."""
        svc = self.service

        def docker(arguments: list[str], timeout: int) -> bool:
            try:
                proc = svc._run_docker([*base, *arguments], timeout=timeout, check=False)
                return proc.returncode == 0
            except Exception:
                return False

        docker(["stop"], 90)
        try:
            os.makedirs(os.path.join(staging, "failed"), mode=0o700, exist_ok=True)
            for name in state["folders"]:
                live, before = os.path.join(app_dir, name), os.path.join(staging, "previous", name)
                is_moved = os.path.lexists(before)
                is_in_place = not os.path.lexists(os.path.join(staging, "new", name))
                if os.path.lexists(live) and (is_moved or (is_in_place and name not in state["had"])):
                    os.rename(live, os.path.join(staging, "failed", f"{name}-{time.time_ns()}"))
                if is_moved:
                    os.rename(before, live)
            _sync_folder(app_dir)
        except OSError:
            state["isLate"] = True
            try:
                self._save(staging, state)
            except OSError:
                pass
            return False
        if state.get("wasRunning"):
            restarted = docker(["up", "-d", "--force-recreate"], 180)
            if restarted and project is not None and compose is not None:
                restarted, _reason = self._verify_running_app(
                    app_dir, slug, project, compose, timeout_seconds=60
                )
            if not restarted:
                state["isLate"] = True
                try:
                    self._save(staging, state)
                except OSError:
                    pass
                return False
        try:
            self._save(staging, {**state, "phase": "undone"})
            if state.get("isLate"):
                # The app may have been used since the first try, so what it wrote is not thrown away.
                os.rename(staging, os.path.join(app_dir, f".before-undo-{time.time_ns()}"))
        except OSError:
            return True  # Undoing it once more after a restart changes nothing.
        self._remove_in_background(staging)
        return True

    # -- after a crash or reboot -----------------------------------------------------------------

    def _remove_leftovers(self) -> None:
        """Deletes unpacked restores that nobody will finish."""
        for _app_dir, staging, state in self._stagings():
            transfer = os.path.basename(staging)[len(BIG_RESTORE_PREFIX):]
            is_live = self._outcomes.get(transfer, {}).get("state") in ("ready", "running")
            previous = os.path.join(staging, "previous")
            is_unclear = state is None and os.path.isdir(previous) and bool(os.listdir(previous))
            if not is_live and not is_unclear and (state is None or state.get("phase") != "swapping"):
                self._remove_in_background(staging)

    def _stagings(self) -> list[tuple[str, str, dict[str, Any] | None]]:
        found = []
        try:
            slugs = sorted(os.listdir(self.service.apps_root))
        except OSError:
            return []
        for slug in slugs:
            app_dir = os.path.join(self.service.apps_root, slug)
            if not SLUG_PATTERN.match(slug) or os.path.islink(app_dir) or not os.path.isdir(app_dir):
                continue
            for name in os.listdir(app_dir):
                staging = os.path.join(app_dir, name)
                if re.fullmatch(re.escape(BIG_RESTORE_PREFIX) + r"[a-f0-9]{32}", name) and not os.path.islink(staging):
                    found.append((app_dir, staging, self._load(staging)))
        return found

    def recover(self) -> None:
        """On start: undoes a swap that a crash or reboot interrupted, before anything else runs."""
        for app_dir, staging, state in self._stagings():
            slug = os.path.basename(app_dir)
            transfer = os.path.basename(staging)[len(BIG_RESTORE_PREFIX):]
            if state is None or state.get("phase") != "swapping":
                if state is not None and state.get("phase") == "done":
                    self._remember(transfer, "done", None)
                continue
            self._remember(transfer, "running", None)
            locked = threading.Event()

            def undo(
                app_dir: str = app_dir,
                staging: str = staging,
                state: dict[str, Any] = state,
                slug: str = slug,
                transfer: str = transfer,
                locked: threading.Event = locked,
            ) -> None:
                svc = self.service
                message = "The server restarted during the restore, so the app is back as it was."
                with svc._lock_for(slug):
                    locked.set()
                    try:
                        with svc._validated_compose_context(app_dir, slug) as (compose, project):
                            base = svc._compose_cmd_base(slug, project, compose)
                            if not self._undo(app_dir, staging, slug, state, base, project=project, compose=compose):
                                message = f"The server restarted during the restore. The app's data is safe in {staging}."
                    except Exception as error:
                        message = f"The interrupted restore could not be undone: {redact_secrets(str(error))[:200]}"
                sys.stderr.write(f"[vpsagent-runtime] {slug}: {message}\n")
                self._remember(transfer, "failed", message)

            threading.Thread(target=undo, daemon=True).start()
            locked.wait(timeout=10)
        self._remove_leftovers()


class _DockerSocketError(Exception):
    """The direct connection gave no usable answer, so the Docker CLI should be asked."""


class _DockerSocketConnection(http.client.HTTPConnection):
    """HTTP over Docker's Unix socket on this host."""

    def __init__(self, socket_path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path
        # Kept here too: http.client forgets its own once an answer says "Connection: close".
        self.raw_sock: socket.socket | None = None

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.settimeout(self.timeout)
            sock.connect(self._socket_path)
        except BaseException:
            sock.close()
            raise
        self.sock = self.raw_sock = sock


def _docker_time_left(deadline: float) -> float:
    left = deadline - time.monotonic()
    if left <= 0:
        raise socket.timeout("Docker took too long.")
    return left


class _DockerBody(io.RawIOBase):
    """The body of one answer. However slowly it arrives, no read goes past the deadline."""

    def __init__(
        self, response: http.client.HTTPResponse, sock: socket.socket, deadline: float
    ) -> None:
        super().__init__()
        self._response = response
        self._sock = sock
        self._deadline = deadline

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        self._sock.settimeout(_docker_time_left(self._deadline))
        part = self._response.read1(len(buffer))
        buffer[: len(part)] = part
        return len(part)


class _DockerLogText(io.RawIOBase):
    """
    The plain text of a log answer. Docker puts 8 bytes before every piece (which stream it is
    from, and its length), except for an app with a terminal. Every line starts with its time
    here, so the first byte tells which of the two it is.
    """

    def __init__(self, body: io.BufferedReader) -> None:
        super().__init__()
        self._body = body
        self._is_framed: bool | None = None
        self._left = 0

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        if self._is_framed is None:
            first = self._body.peek(1)[:1]
            if not first:
                return 0
            self._is_framed = first[0] <= 3
        size = len(buffer)
        if self._is_framed:
            while self._left == 0:
                header = self._body.read(8)
                if not header:
                    return 0
                # 1 is stdout and 2 is stderr. 3 is a message of Docker itself: reading failed.
                if len(header) < 8 or header[0] > 2 or any(header[1:4]):
                    raise _DockerSocketError("Docker could not read the whole log.")
                self._left = int.from_bytes(header[4:8], "big")
            size = min(size, self._left)
        part = self._body.read1(size)
        if self._is_framed:
            if not part:
                raise _DockerSocketError("The log answer ended too early.")
            self._left -= len(part)
        buffer[: len(part)] = part
        return len(part)


class DockerSocketClient:
    """
    Reads from Docker without starting its CLI, which takes much longer than the answer itself.
    It only ever sends GET requests: everything that changes something stays with the CLI.
    """

    def __init__(self, socket_path: str) -> None:
        self.socket_path = socket_path

    def is_available(self) -> bool:
        try:
            return stat.S_ISSOCK(os.stat(self.socket_path).st_mode)
        except OSError:
            return False

    @contextmanager
    def _get(
        self, path: str, query: dict[str, str], deadline: float
    ) -> Iterator[io.BufferedReader | None]:
        """The body of the answer, or None when Docker does not know this container (any more)."""
        conn: _DockerSocketConnection | None = None
        try:
            conn = _DockerSocketConnection(self.socket_path, _docker_time_left(deadline))
            conn.request("GET", f"{path}?{urlencode(query)}" if query else path)
            assert conn.raw_sock is not None
            conn.raw_sock.settimeout(_docker_time_left(deadline))
            with conn.getresponse() as response:
                if response.status == 404:
                    yield None
                    return
                if response.status != 200:
                    raise _DockerSocketError(f"Docker answered with HTTP {response.status}.")
                yield io.BufferedReader(_DockerBody(response, conn.raw_sock, deadline), 65536)
        except (socket.timeout, TimeoutError) as exc:
            # The CLI would wait for the same Docker once more.
            raise BridgeRequestError(504, "Docker took too long to answer.") from exc
        except (OSError, http.client.HTTPException) as exc:
            raise _DockerSocketError(f"No answer from Docker: {type(exc).__name__}") from exc
        finally:
            if conn is not None:
                conn.close()

    def _get_json(self, path: str, query: dict[str, str], deadline: float) -> Any:
        with self._get(path, query, deadline) as body:
            if body is None:
                return None
            raw = body.read(MAX_DOCKER_ANSWER_BYTES + 1)
        if len(raw) > MAX_DOCKER_ANSWER_BYTES:
            raise _DockerSocketError("The answer of Docker is too large.")
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise _DockerSocketError("The answer of Docker cannot be read.") from exc

    def list_containers(
        self, *, label: str | None = None, include_stopped: bool = False, deadline: float
    ) -> list[dict[str, Any]]:
        query: dict[str, str] = {}
        if include_stopped:
            query["all"] = "1"
        if label is not None:
            query["filters"] = json.dumps({"label": [label]})
        listed = self._get_json("/containers/json", query, deadline)
        if not isinstance(listed, list) or not all(
            isinstance(item, dict) and isinstance(item.get("Id"), str) and item["Id"]
            for item in listed
        ):
            raise _DockerSocketError("The container list of Docker cannot be read.")
        return listed

    def _get_of_container(
        self, container: str, what: str, query: dict[str, str], deadline: float
    ) -> dict[str, Any] | None:
        answer = self._get_json(
            f"/containers/{quote(container, safe='')}/{what}", query, deadline
        )
        if answer is not None and not isinstance(answer, dict):
            raise _DockerSocketError("The answer of Docker cannot be read.")
        return answer

    def inspect_container(self, container: str, *, deadline: float) -> dict[str, Any] | None:
        return self._get_of_container(container, "json", {}, deadline)

    def info(self, *, deadline: float) -> dict[str, Any] | None:
        answer = self._get_json("/info", {}, deadline)
        if answer is not None and not isinstance(answer, dict):
            raise _DockerSocketError("The answer of Docker cannot be read.")
        return answer

    def container_stats(self, container: str, *, deadline: float) -> dict[str, Any] | None:
        """One sample at once. Without `one-shot`, Docker takes two with a second in between."""
        return self._get_of_container(
            container, "stats", {"stream": "false", "one-shot": "true"}, deadline
        )

    @contextmanager
    def open_logs(
        self, container: str, *, tail: int, deadline: float
    ) -> Iterator[io.BufferedReader]:
        query = {"stdout": "1", "stderr": "1", "timestamps": "1", "tail": str(tail)}
        path = f"/containers/{quote(container, safe='')}/logs"
        with self._get(path, query, deadline) as body:
            if body is None:
                raise _DockerSocketError("Docker does not know this container.")
            yield io.BufferedReader(_DockerLogText(body), 65536)


def _resolve_docker_socket(docker_socket: str | None, docker_bin: str) -> str | None:
    """
    Path of the socket to read from directly, or None to always use the CLI. Another Docker
    binary or DOCKER_HOST can mean another Docker, so the usual socket would be the wrong one.
    """
    explicit = (docker_socket or "").strip()
    if explicit:
        return explicit
    if docker_bin != "docker" or not hasattr(socket, "AF_UNIX"):
        return None
    from_env = os.environ.get("VPSAGENT_DOCKER_SOCKET", "").strip()
    if from_env:
        return from_env
    docker_host = os.environ.get("DOCKER_HOST", "").strip()
    if docker_host:
        return docker_host[len("unix://") :] if docker_host.startswith("unix://") else None
    return DEFAULT_DOCKER_SOCKET


def _docker_label(container: dict[str, Any], label: str) -> str:
    labels = container.get("Labels")
    value = labels.get(label) if isinstance(labels, dict) else None
    return value.strip() if isinstance(value, str) else ""


def _docker_names(container: dict[str, Any]) -> list[str]:
    """Own names of a listed container. One like "/other/alias" is a link from another one."""
    names = container.get("Names")
    return [
        name.lstrip("/")
        for name in (names if isinstance(names, list) else [])
        if isinstance(name, str) and name.lstrip("/") and "/" not in name.lstrip("/")
    ]


def _docker_number(source: Any, *path: str) -> int:
    """A counter from a stats answer. Docker leaves out what the host does not measure."""
    for key in path:
        source = source.get(key) if isinstance(source, dict) else None
    is_number = isinstance(source, (int, float)) and not isinstance(source, bool)
    return max(0, int(source)) if is_number else 0


def docker_cpu_sample(stats: dict[str, Any]) -> tuple[int, int]:
    """CPU time used so far by the container and by the whole server, in nanoseconds."""
    return (
        _docker_number(stats, "cpu_stats", "cpu_usage", "total_usage"),
        _docker_number(stats, "cpu_stats", "system_cpu_usage"),
    )


def docker_cpu_percent(
    previous: tuple[int, int] | None, current: tuple[int, int], cpu_count: int
) -> float:
    """
    Like `docker stats`: 100% is one full CPU. 0 for a first sample, and after a restart, when
    the counter begins again.
    """
    if previous is None:
        return 0.0
    used = current[0] - previous[0]
    total = current[1] - previous[1]
    if used <= 0 or total <= 0:
        return 0.0
    return round(used / total * max(1, cpu_count) * 100.0, 2)


def docker_stats_row(
    container: dict[str, Any],
    stats: dict[str, Any],
    previous_cpu: tuple[int, int] | None,
    managed_slugs: set[str] | None = None,
) -> dict[str, Any]:
    """The same record as `parse_docker_stats_output` makes from the CLI."""
    container_id = container["Id"][:12]
    name = next(iter(_docker_names(container)), container_id)
    app_slug, role = classify_container_role(
        name,
        _docker_label(container, COMPOSE_PROJECT_LABEL),
        _docker_label(container, COMPOSE_SERVICE_LABEL),
        managed_slugs=managed_slugs,
    )

    def to_mb(size: float) -> float:
        return round(size / (1024 * 1024), 2)

    cpu_usage = (stats.get("cpu_stats") or {}).get("cpu_usage") or {}
    cpu_count = _docker_number(stats, "cpu_stats", "online_cpus") or len(
        cpu_usage.get("percpu_usage") or []
    )
    # Files the kernel keeps in memory but can drop at any time do not count as used.
    used = _docker_number(stats, "memory_stats", "usage")
    droppable = _docker_number(
        stats, "memory_stats", "stats", "total_inactive_file"  # cgroup v1
    ) or _docker_number(stats, "memory_stats", "stats", "inactive_file")
    if droppable < used:
        used -= droppable
    limit = _docker_number(stats, "memory_stats", "limit")

    networks = stats.get("networks")
    networks = list(networks.values()) if isinstance(networks, dict) else []
    disk = (stats.get("blkio_stats") or {}).get("io_service_bytes_recursive") or []

    def disk_bytes(operation: str) -> int:
        return sum(
            _docker_number(entry, "value")
            for entry in disk
            if isinstance(entry, dict) and str(entry.get("op", "")).lower() == operation
        )

    return {
        "id": container_id,
        "name": name,
        "appSlug": app_slug,
        "role": role,
        "cpuPercent": docker_cpu_percent(previous_cpu, docker_cpu_sample(stats), cpu_count),
        "memoryUsedMb": to_mb(used),
        "memoryLimitMb": to_mb(limit) if limit > 0 else None,
        "memoryPercent": round(used / limit * 100.0, 2) if limit > 0 else 0.0,
        "netRxMb": to_mb(sum(_docker_number(net, "rx_bytes") for net in networks)),
        "netTxMb": to_mb(sum(_docker_number(net, "tx_bytes") for net in networks)),
        "blockReadMb": to_mb(disk_bytes("read")),
        "blockWriteMb": to_mb(disk_bytes("write")),
        "pids": _docker_number(stats, "pids_stats", "current"),
    }


class RuntimeService:
    def __init__(
        self,
        *,
        apps_root: str,
        caddy_apps_dir: str,
        caddy_core_dir: str | None = None,
        caddy_container: str,
        docker_bin: str = "docker",
        docker_socket: str | None = None,
        git_bin: str = "git",
        systemctl_bin: str = "systemctl",
        tailscale_bin: str = "tailscale",
        nvidia_smi_bin: str = "nvidia-smi",
        tailscale_target_url: str | None = None,
        tailscale_target_checker: Callable[[str, int], bool] | None = None,
        vpsagent_root: str | None = None,
        repo_dir: str | None = None,
        release_repo: str | None = None,
        release_api_base: str | None = None,
        release_github_token: str | None = None,
        runtime_token: str | None = None,
        allow_unauthenticated: bool = False,
        enable_host_admin: bool = False,
        status_deadline_s: float = DEFAULT_STATUS_DEADLINE_S,
        health_interval_s: float = DEFAULT_HEALTH_INTERVAL_S,
        health_retries: int = DEFAULT_HEALTH_RETRIES,
        dns_resolver: DnsResolver | None = None,
        tls_checker: TlsChecker | None = None,
        allowed_file_roots: list[str] | None = None,
    ) -> None:
        if not CONTAINER_NAME_PATTERN.match(caddy_container):
            raise ValueError(f"Invalid caddy container name: {caddy_container}")
        if not docker_bin or any(ch.isspace() for ch in docker_bin):
            raise ValueError("Invalid docker binary path.")
        if not git_bin or any(ch.isspace() for ch in git_bin):
            raise ValueError("Invalid git binary path.")
        if not systemctl_bin or any(ch.isspace() for ch in systemctl_bin):
            raise ValueError("Invalid systemctl binary path.")
        if not tailscale_bin or any(ch.isspace() for ch in tailscale_bin):
            raise ValueError("Invalid tailscale binary path.")
        if not nvidia_smi_bin or any(ch.isspace() for ch in nvidia_smi_bin):
            raise ValueError("Invalid nvidia-smi binary path.")
        cleaned_token = (runtime_token or "").strip() or None
        if not cleaned_token and not allow_unauthenticated:
            raise ValueError(
                "RuntimeService requires runtime_token unless allow_unauthenticated=True."
            )
        self.apps_root = apps_root
        self.caddy_apps_dir = caddy_apps_dir
        self.caddy_core_dir = caddy_core_dir or os.path.join(
            os.path.dirname(os.path.abspath(caddy_apps_dir)), "core.d"
        )
        self.caddy_container = caddy_container
        self.docker_bin = docker_bin
        docker_socket_path = _resolve_docker_socket(docker_socket, docker_bin)
        self._docker_socket = (
            DockerSocketClient(docker_socket_path) if docker_socket_path else None
        )
        self.git_bin = git_bin
        self.systemctl_bin = systemctl_bin
        raw_ts_target = (
            tailscale_target_url
            if isinstance(tailscale_target_url, str) and tailscale_target_url.strip()
            else os.environ.get(
                "VPSAGENT_TAILSCALE_TARGET_URL", DEFAULT_TAILSCALE_TARGET_URL
            )
        )
        normalized_ts_target, ts_host, ts_port = _validate_tailscale_target_url(
            raw_ts_target
        )
        self.tailscale_bin = tailscale_bin
        self.nvidia_smi_bin = nvidia_smi_bin
        self.tailscale_target_url = normalized_ts_target
        self._tailscale_target_host = ts_host
        self._tailscale_target_port = ts_port
        self._tailscale_target_checker = (
            tailscale_target_checker or _default_loopback_port_checker
        )
        self._tailscale_lock = threading.Lock()
        if vpsagent_root:
            self.vpsagent_root = os.path.abspath(vpsagent_root)
        else:
            env_root = os.environ.get("VPSAGENT_ROOT", "").strip()
            if env_root:
                self.vpsagent_root = os.path.abspath(env_root)
            elif os.path.basename(os.path.abspath(apps_root)) == "apps":
                self.vpsagent_root = os.path.dirname(os.path.abspath(apps_root))
            else:
                self.vpsagent_root = "/var/lib/vpsagent"
        active_source = _read_active_source_file(self.vpsagent_root)
        active_repo_raw = (
            active_source.get("repoDir")
            if active_source and isinstance(active_source.get("repoDir"), str)
            else ""
        ).strip()
        active_repo = (
            active_repo_raw
            if active_repo_raw and os.path.isdir(active_repo_raw)
            else ""
        )

        resolved_repo = (
            repo_dir.strip()
            if isinstance(repo_dir, str) and repo_dir.strip()
            else active_repo or os.environ.get("VPSAGENT_REPO_DIR", "").strip()
        )
        if not resolved_repo and os.path.isdir("/opt/vpsagent/.git"):
            resolved_repo = "/opt/vpsagent"
        self.repo_dir = os.path.abspath(resolved_repo) if resolved_repo else None
        active_release_repo = (
            active_source.get("releaseRepo")
            if active_source and isinstance(active_source.get("releaseRepo"), str)
            else ""
        ).strip()
        raw_release_repo = (
            release_repo.strip()
            if release_repo is not None
            else os.environ.get("VPSAGENT_RELEASE_REPO", "").strip()
        )
        if (
            not raw_release_repo
            and release_repo is None
            and RELEASE_REPO_PATTERN.match(active_release_repo)
        ):
            raw_release_repo = active_release_repo
        if raw_release_repo and not RELEASE_REPO_PATTERN.match(raw_release_repo):
            raise ValueError(f"Invalid release repository slug: {raw_release_repo}")
        self.release_repo: str | None = raw_release_repo or None

        raw_api_base = (
            release_api_base.strip()
            if release_api_base is not None
            else os.environ.get("VPSAGENT_RELEASE_API_BASE", "").strip()
        ) or DEFAULT_GITHUB_API_BASE
        raw_api_base = raw_api_base.rstrip("/")
        parsed_api = urlparse(raw_api_base)
        api_scheme = parsed_api.scheme.lower()
        api_host = (parsed_api.hostname or "").lower().strip("[]").rstrip(".")
        is_loopback_api = api_host in ("127.0.0.1", "localhost", "::1")
        if not api_host or (api_scheme != "https" and not (is_loopback_api and api_scheme == "http")):
            raise ValueError(f"Invalid release API base URL: {raw_api_base}")
        self.release_api_base = raw_api_base
        self._allow_loopback_release_api = is_loopback_api

        raw_gh_token = (
            release_github_token.strip()
            if release_github_token is not None
            else os.environ.get("VPSAGENT_RELEASE_GITHUB_TOKEN", "").strip()
        )
        self.release_github_token: str | None = raw_gh_token or None
        self.runtime_token = cleaned_token
        self.allow_unauthenticated = allow_unauthenticated
        self.enable_host_admin = bool(enable_host_admin)
        self.status_deadline_s = max(0.2, float(status_deadline_s))
        self.health_interval_s = max(0.2, float(health_interval_s))
        self.health_retries = max(1, int(health_retries))
        self.dns_resolver = dns_resolver
        self.tls_checker = tls_checker or default_tls_checker
        if allowed_file_roots is not None:
            raw_roots = allowed_file_roots
        else:
            env_roots = os.environ.get("VPSAGENT_ALLOWED_FILE_ROOTS", "").strip()
            raw_roots = (
                [p.strip() for p in env_roots.split(":") if p.strip()]
                if env_roots
                else [apps_root, "/srv", "/opt/apps", "/tmp/vpsagent-work"]
            )
        self.allowed_file_roots: list[str] = [
            os.path.realpath(r) for r in raw_roots if os.path.isabs(r)
        ]
        self._locks_guard = threading.Lock()
        self._slug_locks: dict[str, _SlugLockEntry] = {}
        # Sleeping apps whose database runs for a moment, only to be copied.
        self._databases_up_for_backup: set[str] = set()
        # How often that happened, to notice one that began and ended during a look at Docker.
        self._database_backup_starts: dict[str, int] = {}
        self._caddy_lock = threading.Lock()
        self._caddy_passwords_synced = False
        # Next to apps.d, which Caddy's container can read, but not inside it.
        self.app_passwords_dir = os.path.join(
            os.path.dirname(os.path.abspath(caddy_apps_dir)), "app-passwords"
        )
        self._address_check_lock = threading.Lock()
        self.address_resolver: DnsResolver = default_dns_resolver
        self.address_probe: Callable[..., dict[str, Any]] = _https_probe
        self._host_health_lock = threading.Lock()
        self._host_health: dict[str, dict[str, Any]] = {}
        self._health_stop_event = threading.Event()
        self._health_thread: threading.Thread | None = None
        self._update_lock = threading.Lock()
        self._update_status_file = os.path.join(
            self.vpsagent_root, "run", "update-status.json"
        )
        self._update_state: dict[str, Any] = self._load_persisted_update_state()
        self._telemetry_collector = HostTelemetryCollector()
        self._process_tracker = ProcessCpuTracker()
        self._perf_lock = threading.Lock()
        self._perf_cache: tuple[float, dict[str, Any]] | None = None
        self._perf_cache_ttl_s = 5.0
        # Last (container, whole server) CPU time by container id. Protected by _perf_lock.
        self._container_cpu: dict[str, tuple[int, int]] = {}
        self._buildx_lock = threading.Lock()
        self._has_buildx_cache: bool | None = None
        self._build_resource_limits_cache: bool | None = None
        self._gpu_lock = threading.Lock()
        self._gpu_cache: tuple[float, dict[str, Any], str | None] | None = None
        self._default_runtime_cache: tuple[float, str | None] | None = None
        self._heavy_jobs_lock = threading.Lock()
        self._active_heavy_jobs: dict[tuple[str, str | None], int] = {}
        self._task_slots = threading.BoundedSemaphore(MAX_TASKS_AT_ONCE)
        self._screen_slots = threading.BoundedSemaphore(MAX_SCREEN_VIEWERS)
        self.big_backups = BigBackups(self)
        # Quick questions to this host and its Docker.
        self._io_pool = ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="vpsagent-io"
        )
        # Work that can wait for the network, Git or an image, so it never holds up the above.
        self._net_pool = ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="vpsagent-net"
        )
        self._sweep_pool = ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="vpsagent-sweep"
        )

    def _read_app_probe_config(self, app_dir: str, slug: str) -> dict[str, Any] | None:
        probe_file = os.path.join(app_dir, "probe.json")
        if not os.path.lexists(probe_file):
            return None
        try:
            raw_text = _read_regular_file_nofollow(
                probe_file, MAX_PROBE_CONFIG_BYTES, f'probe.json for "{slug}"'
            )
            data = json.loads(raw_text)
            if not isinstance(data, dict):
                return None
            probe_http = data.get("probeHttp")
            if not isinstance(probe_http, bool):
                return None
            internal_port = validate_port(data.get("internalPort"))
            probe_path = validate_probe_path(data.get("probePath"))
            return {
                "probeHttp": probe_http,
                "internalPort": internal_port,
                "probePath": probe_path,
            }
        except (BridgeRequestError, json.JSONDecodeError, ValueError, TypeError):
            return None

    def _clear_host_health(self, slug: str) -> None:
        with self._host_health_lock:
            self._host_health.pop(slug, None)

    def _get_host_health(self, slug: str) -> dict[str, Any] | None:
        with self._host_health_lock:
            entry = self._host_health.get(slug)
            return dict(entry) if entry is not None else None

    def _resolve_overall_status(self, slug: str, docker_status: str) -> str:
        """
        Single source of truth for overall app status shared by the Apps list
        (`/v1/apps/statuses`), lifecycle status, and Safety Check (`/v1/apps/inspect`).
        """
        if docker_status == "running":
            app_dir = resolve_scoped_app_dir(
                self.apps_root, slug, require_exists=False
            )
            probe_cfg = (
                self._read_app_probe_config(app_dir, slug)
                if os.path.isdir(app_dir)
                else None
            )
            if probe_cfg is not None and not probe_cfg["probeHttp"]:
                self._clear_host_health(slug)
                return docker_status
            host_health = self._get_host_health(slug)
            if host_health is not None and host_health.get("status") == "unhealthy":
                return "error"
        return docker_status

    def _record_host_health(
        self, slug: str, probe_path: str, probe_result: dict[str, Any]
    ) -> dict[str, Any]:
        code = probe_result.get("statusCode")
        is_ok = bool(probe_result.get("ok")) or (
            isinstance(code, int) and 100 <= code < 500
        )
        now = time.time()
        with self._host_health_lock:
            prev = self._host_health.get(slug) or {}
            if is_ok:
                entry = {
                    "status": "healthy",
                    "consecutiveFailures": 0,
                    "lastCheckedAt": now,
                    "lastOutput": redact_secrets(
                        f"Host HTTP probe GET {probe_path} -> {code}"
                    )[:300],
                }
            else:
                failures = int(prev.get("consecutiveFailures", 0)) + 1
                detail = probe_result.get("error") or f"HTTP {code}"
                prev_status = str(prev.get("status") or "starting")
                new_status = (
                    "unhealthy" if failures >= self.health_retries else prev_status
                )
                entry = {
                    "status": new_status,
                    "consecutiveFailures": failures,
                    "lastCheckedAt": now,
                    "lastOutput": redact_secrets(
                        f"Host HTTP probe GET {probe_path} failed "
                        f"({failures}/{self.health_retries}): {detail}"
                    )[:300],
                }
            self._host_health[slug] = entry
            return dict(entry)

    def run_recurring_health_check_once(self, slug: str) -> dict[str, Any] | None:
        """
        Runs one host-side HTTP health probe for an app configured via `probe.json`.
        Works identically for minimal/distroless/scratch images with no in-container tools.
        """
        safe_slug = validate_slug(slug)
        app_dir = resolve_scoped_app_dir(self.apps_root, safe_slug, require_exists=False)
        if not os.path.isdir(app_dir):
            self._clear_host_health(safe_slug)
            return None
        cfg = self._read_app_probe_config(app_dir, safe_slug)
        if cfg is None or not cfg["probeHttp"]:
            self._clear_host_health(safe_slug)
            return None

        inspected = self.inspect_workload(
            {
                "slug": safe_slug,
                "probeHttp": True,
                "internalPort": cfg["internalPort"],
                "probePath": cfg["probePath"],
            },
            timeout_budget_s=min(10.0, self.status_deadline_s),
            _apply_host_health=False,
            _skip_caddy=True,
        )
        containers = inspected.get("containers") or []
        primary = self._select_primary_container(safe_slug, containers)
        if primary is None or not primary.get("running"):
            self._clear_host_health(safe_slug)
            return None

        probe_result = inspected.get("httpProbe") or {
            "attempted": False,
            "ok": False,
            "statusCode": None,
            "error": "No HTTP probe result.",
        }
        return self._record_host_health(safe_slug, cfg["probePath"], probe_result)

    @staticmethod
    def _extract_ip_from_networks(
        networks_map: dict[str, Any], expected_net: str
    ) -> str | None:
        preferred_net = networks_map.get(expected_net)
        if isinstance(preferred_net, dict):
            candidate_ip = str(preferred_net.get("IPAddress") or "").strip()
            if candidate_ip:
                return candidate_ip
        for net_entry in networks_map.values():
            if isinstance(net_entry, dict):
                candidate_ip = str(net_entry.get("IPAddress") or "").strip()
                if candidate_ip:
                    return candidate_ip
        return None

    def _fallback_recurring_health_sweep(
        self, slugs: list[str]
    ) -> dict[str, dict[str, Any]]:
        results: dict[str, dict[str, Any]] = {}
        if not slugs:
            return results
        if len(slugs) == 1:
            try:
                res = self.run_recurring_health_check_once(slugs[0])
                if res is not None:
                    results[slugs[0]] = res
            except (BridgeRequestError, OSError):
                pass
            return results

        def _probe_one(slug_name: str) -> tuple[str, dict[str, Any] | None]:
            try:
                return slug_name, self.run_recurring_health_check_once(slug_name)
            except (BridgeRequestError, OSError):
                return slug_name, None

        futures = [self._sweep_pool.submit(_probe_one, s) for s in slugs]
        for fut in futures:
            slug_name, res = fut.result()
            if res is not None:
                results[slug_name] = res
        return results

    def run_recurring_health_sweep(self) -> dict[str, dict[str, Any]]:
        results: dict[str, dict[str, Any]] = {}
        if not os.path.isdir(self.apps_root):
            with self._host_health_lock:
                self._host_health.clear()
            return results
        try:
            entries = sorted(os.listdir(self.apps_root))
        except OSError:
            return results

        present_slugs: set[str] = set()
        targets: dict[str, dict[str, Any]] = {}
        for name in entries:
            if not SLUG_PATTERN.match(name):
                continue
            app_dir = os.path.join(self.apps_root, name)
            if os.path.islink(app_dir) or not os.path.isdir(app_dir):
                continue
            present_slugs.add(name)
            if not os.path.lexists(os.path.join(app_dir, "probe.json")):
                self._clear_host_health(name)
                continue
            cfg = self._read_app_probe_config(app_dir, name)
            if cfg is None or not cfg["probeHttp"]:
                self._clear_host_health(name)
                continue
            targets[name] = cfg

        with self._host_health_lock:
            for stale_slug in [
                k for k in self._host_health if k not in present_slugs
            ]:
                self._host_health.pop(stale_slug, None)

        if not targets:
            return results

        timeout = min(20.0, self.status_deadline_s)
        backup_marks = {slug: self._database_backup_mark(slug) for slug in targets}
        try:
            listed = self._ask_docker_socket(
                lambda docker: docker.list_containers(
                    label=COMPOSE_PROJECT_LABEL, deadline=time.monotonic() + timeout
                )
            )
        except BridgeRequestError:
            return results

        running_by_project: dict[str, list[tuple[str, list[str]]]] = {}
        if listed is not None:
            for item in listed:
                if item.get("State") == "running":
                    running_by_project.setdefault(
                        _docker_label(item, COMPOSE_PROJECT_LABEL), []
                    ).append((item["Id"], _docker_names(item)))
        else:
            try:
                ps_proc = self._run_docker(
                    [
                        "ps",
                        "--filter",
                        "status=running",
                        "--filter",
                        "label=com.docker.compose.project",
                        "--format",
                        '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Names}}',
                    ],
                    timeout=timeout,
                    check=False,
                )
            except BridgeRequestError:
                return results

            if ps_proc.returncode != 0:
                return results

            ps_lines = [ln for ln in (ps_proc.stdout or "").splitlines() if ln.strip()]
            if ps_lines and not any("\t" in ln for ln in ps_lines):
                return self._fallback_recurring_health_sweep(list(targets.keys()))

            for line in ps_lines:
                parts = line.split("\t")
                if len(parts) < 2:
                    continue
                cid = parts[0].strip()
                proj = parts[1].strip()
                raw_names = parts[2].strip() if len(parts) > 2 else ""
                names = [n.strip().lstrip("/") for n in raw_names.split(",") if n.strip()]
                if proj and (cid or names):
                    running_by_project.setdefault(proj, []).append((cid, names))

        running_targets: list[str] = []
        inspect_ids: list[str] = []
        seen_inspect_ids: set[str] = set()
        name_to_slug: dict[str, str] = {}

        for slug in targets:
            proj = f"vpsagent-{slug}"
            proj_containers = running_by_project.get(proj)
            # A database that only runs to be copied is not the app, which sleeps.
            if not proj_containers or self._database_was_up_for_backup(slug, backup_marks[slug]):
                self._clear_host_health(slug)
                continue
            running_targets.append(slug)
            primary_name = f"vpsagent-app-{slug}"
            name_to_slug.setdefault(primary_name, slug)
            chosen_pairs = [
                (cid, names)
                for cid, names in proj_containers
                if primary_name in names
            ] or proj_containers[:4]
            for cid, names in chosen_pairs:
                ref = cid or (names[0] if names else "")
                if ref and ref not in seen_inspect_ids:
                    seen_inspect_ids.add(ref)
                    inspect_ids.append(ref)
                for cname in names:
                    name_to_slug[cname] = slug
                if cid:
                    name_to_slug[cid] = slug

        if not running_targets:
            return results

        def _inspect_directly(docker: DockerSocketClient) -> list[tuple[str, Any]]:
            deadline = time.monotonic() + timeout
            found = [docker.inspect_container(ref, deadline=deadline) for ref in inspect_ids]
            return [
                (
                    str(item.get("Name") or ""),
                    (item.get("NetworkSettings") or {}).get("Networks"),
                )
                for item in found
                if item is not None
            ]

        inspect_failed = False
        try:
            # Only ids from the direct list: a mix could mean two different Dockers.
            networks_by_name = (
                self._ask_docker_socket(_inspect_directly) if listed is not None else None
            )
            if networks_by_name is None:
                inspect_proc = self._run_docker(
                    [
                        "inspect",
                        "--format",
                        "{{.Name}}\t{{json .NetworkSettings.Networks}}",
                        *inspect_ids,
                    ],
                    timeout=timeout,
                    check=False,
                )
                inspect_failed = inspect_proc.returncode != 0
                raw_inspect = (inspect_proc.stdout or "").strip()
                if raw_inspect.startswith("["):
                    return self._fallback_recurring_health_sweep(running_targets)
                networks_by_name = []
                for line in raw_inspect.splitlines():
                    raw_cname, has_tab, raw_nets = line.partition("\t")
                    if not has_tab:
                        continue
                    try:
                        networks_by_name.append((raw_cname, json.loads(raw_nets.strip())))
                    except json.JSONDecodeError:
                        continue
        except BridgeRequestError:
            return results

        slug_ips: dict[str, str] = {}
        parsed_any_line = False
        for raw_cname, nets_obj in networks_by_name:
            matched_slug = name_to_slug.get(raw_cname.strip().lstrip("/"))
            if matched_slug is None or not isinstance(nets_obj, dict):
                continue
            parsed_any_line = True
            if matched_slug not in slug_ips:
                ip = self._extract_ip_from_networks(
                    nets_obj, f"vpsagent-{matched_slug}_app_net"
                )
                if ip:
                    slug_ips[matched_slug] = ip

        if not parsed_any_line:
            if inspect_failed:
                return self._fallback_recurring_health_sweep(running_targets)
            for slug in running_targets:
                self._clear_host_health(slug)
            return results

        probe_timeout = min(DEFAULT_PROBE_TIMEOUT_S, min(10.0, self.status_deadline_s))
        probe_items: list[tuple[str, str, dict[str, Any]]] = []
        for slug in running_targets:
            ip = slug_ips.get(slug)
            if not ip:
                self._clear_host_health(slug)
                continue
            probe_items.append((slug, ip, targets[slug]))

        if not probe_items:
            return results

        def _do_probe(
            item: tuple[str, str, dict[str, Any]],
        ) -> tuple[str, dict[str, Any] | None]:
            slug_name, ip_addr, cfg = item
            try:
                probe_res = _probe_container_http(
                    ip_addr,
                    cfg["internalPort"],
                    cfg["probePath"],
                    timeout_s=probe_timeout,
                )
                recorded = self._record_host_health(
                    slug_name, cfg["probePath"], probe_res
                )
                return slug_name, recorded
            except (BridgeRequestError, OSError):
                return slug_name, None

        if len(probe_items) == 1:
            slug_name, res = _do_probe(probe_items[0])
            if res is not None:
                results[slug_name] = res
            return results

        futures = [self._sweep_pool.submit(_do_probe, item) for item in probe_items]
        for fut in futures:
            slug_name, res = fut.result()
            if res is not None:
                results[slug_name] = res
        return results

    def start_health_monitor(self) -> None:
        if self._health_thread is not None and self._health_thread.is_alive():
            return
        self._health_stop_event.clear()

        def _loop() -> None:
            while not self._health_stop_event.wait(self.health_interval_s):
                try:
                    self.run_recurring_health_sweep()
                except Exception:
                    continue

        self._health_thread = threading.Thread(
            target=_loop, name="vpsagent-host-health-monitor", daemon=True
        )
        self._health_thread.start()

    def stop_health_monitor(self) -> None:
        self._health_stop_event.set()
        if self._health_thread is not None and self._health_thread.is_alive():
            self._health_thread.join(timeout=2.0)
        self._health_thread = None
        self._sweep_pool.shutdown(wait=True)
        self._io_pool.shutdown(wait=True)
        self._net_pool.shutdown(wait=True)

    def close(self) -> None:
        self.stop_health_monitor()

    @contextmanager
    def _lock_for(self, slug: str) -> Iterator[None]:
        with self._locks_guard:
            entry = self._slug_locks.get(slug)
            if entry is None:
                entry = _SlugLockEntry()
                self._slug_locks[slug] = entry
            entry.refs += 1
        try:
            entry.lock.acquire()
            try:
                yield
            finally:
                entry.lock.release()
        finally:
            with self._locks_guard:
                entry.refs -= 1
                if entry.refs == 0:
                    self._slug_locks.pop(slug, None)

    @contextmanager
    def _validated_compose_context(
        self,
        app_dir: str,
        slug: str,
        *,
        prepare_volumes: bool = False,
        recursive_chown: bool = True,
        require_gpu_if_requested: bool = False,
    ) -> Iterator[tuple[str, str]]:
        """
        Reads `.env` and `docker-compose.yml` with O_NOFOLLOW, structurally
        validates every field, resolves only allowlisted interpolation variables,
        and writes canonical validated copies into a root-owned 0700 temporary
        directory. The container env file is named `app.env` (never `.env`) and
        Docker Compose uses `tmp_dir` as `--project-directory` with NO `--env-file`
        so Compose can never implicitly rediscover or interpolate app secrets.
        """
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        compose_text = _read_regular_file_nofollow(
            compose_path, MAX_COMPOSE_BYTES, f'docker-compose.yml for "{slug}"'
        )
        env_path = os.path.join(app_dir, ".env")
        env_text: str | None = None
        env_map: dict[str, str] = {}
        if os.path.lexists(env_path):
            env_text = _read_regular_file_nofollow(
                env_path, MAX_ENV_BYTES, f'.env for "{slug}"'
            )
            env_map = parse_and_validate_env_file(env_text, slug)

        default_docker_runtime = self._default_docker_runtime()

        tmp_dir = tempfile.mkdtemp(prefix=f"vpsagent-{slug}-")
        os.chmod(tmp_dir, 0o700)
        try:
            rendered_doc = validate_and_render_compose(
                compose_text,
                slug,
                app_dir,
                env_map,
                None,
                prepare_volumes=prepare_volumes,
                recursive_chown=recursive_chown,
                default_docker_runtime=default_docker_runtime,
            )
            app_svc = rendered_doc.get("services", {}).get("app")
            requests_gpu = (
                isinstance(app_svc, dict)
                and app_svc.get("runtime") == ALLOWED_GPU_RUNTIME
            )
            if requests_gpu and require_gpu_if_requested:
                gpu_support, _ = self.host_gpu_support()
                if not gpu_support.get("available"):
                    gpu_support, _ = self.host_gpu_support(force_refresh=True)
                if not gpu_support.get("available"):
                    raise BridgeRequestError(
                        400,
                        str(
                            gpu_support.get("reason")
                            or "NVIDIA GPU access is not available on this server."
                        ),
                    )
            tmp_compose_path = os.path.join(tmp_dir, "docker-compose.json")
            with open(tmp_compose_path, "w", encoding="utf-8") as fh:
                json.dump(rendered_doc, fh, separators=(",", ":"))
            os.chmod(tmp_compose_path, 0o600)
            yield tmp_compose_path, tmp_dir
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def _run_cmd(
        self,
        cmd: list[str],
        *,
        label: str,
        timeout: float = 120,
        check: bool = True,
        cwd: str | None = None,
        extra_env: dict[str, str] | None = None,
        stdin_text: str | None = None,
    ) -> subprocess.CompletedProcess[str]:
        try:
            proc = subprocess.run(
                cmd,
                input=stdin_text,
                cwd=cwd,
                shell=False,
                env=_sanitized_subprocess_env(extra_env),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"{label} CLI binary not found ({cmd[0]})."
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise BridgeRequestError(
                504, f"{label} command timed out after {format_seconds(timeout)}."
            ) from exc

        if check and proc.returncode != 0:
            detail = (
                proc.stderr or proc.stdout or f"exit code {proc.returncode}"
            ).strip()
            detail = redact_secrets(detail)
            if label == "Docker":
                detail = explain_wrong_chip(detail)
            raise BridgeRequestError(502, detail)
        return proc

    def _host_has_buildx(self) -> bool:
        """Check once whether host Docker has Buildx so BuildKit is only forced when supported."""
        with self._buildx_lock:
            cached = self._has_buildx_cache
        if cached is not None:
            return cached
        has_buildx = False
        try:
            proc = subprocess.run(
                [self.docker_bin, "buildx", "version"],
                shell=False,
                env=_sanitized_subprocess_env(),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            has_buildx = proc.returncode == 0
        except (OSError, subprocess.SubprocessError):
            has_buildx = False
        with self._buildx_lock:
            if self._has_buildx_cache is None:
                self._has_buildx_cache = has_buildx
            return self._has_buildx_cache

    def _build_resource_limits_supported(self) -> bool:
        """Return True when classic Docker builder (DOCKER_BUILDKIT=0) supports --memory/--cpu-quota.

        Buildx (DOCKER_BUILDKIT=1) accepts legacy --memory/--cpu-quota flags on the
        default docker driver for CLI compatibility but ignores them during builds.
        When bounded resource limits are requested for a Git build, we invoke Docker
        with DOCKER_BUILDKIT=0 so the daemon's classic builder actually enforces the
        cgroup memory and CPU quota limits even on standard Buildx installations.
        """
        with self._buildx_lock:
            cached = self._build_resource_limits_cache
        if cached is not None:
            return cached

        supported = False
        try:
            env = _sanitized_subprocess_env()
            env["DOCKER_BUILDKIT"] = "0"
            proc = subprocess.run(
                [self.docker_bin, "build", "--help"],
                shell=False,
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            help_out = (proc.stdout or "") + "\n" + (proc.stderr or "")
            supported = (
                proc.returncode == 0
                and "--memory" in help_out
                and "--cpu-quota" in help_out
            )
        except (OSError, subprocess.SubprocessError):
            supported = False

        with self._buildx_lock:
            if self._build_resource_limits_cache is None:
                self._build_resource_limits_cache = supported
            return self._build_resource_limits_cache

    def _run_docker(
        self,
        args: list[str],
        *,
        timeout: float = 120,
        check: bool = True,
        cwd: str | None = None,
        force_classic_builder: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        is_build_cmd = bool(
            args
            and (
                args[0] == "build"
                or (
                    args[0] == "compose"
                    and any(a in ("build", "--build") for a in args)
                )
            )
        )
        if is_build_cmd and force_classic_builder:
            extra_env: dict[str, str] | None = {
                "DOCKER_BUILDKIT": "0",
                "COMPOSE_DOCKER_CLI_BUILD": "0",
            }
        elif is_build_cmd and self._host_has_buildx():
            extra_env = {"DOCKER_BUILDKIT": "1", "COMPOSE_DOCKER_CLI_BUILD": "1"}
        else:
            extra_env = None
        return self._run_cmd(
            [self.docker_bin, *args],
            label="Docker",
            timeout=timeout,
            check=check,
            cwd=cwd,
            extra_env=extra_env,
        )

    def _run_git(
        self,
        args: list[str],
        *,
        timeout: float = 120,
        check: bool = True,
        cwd: str | None = None,
        extra_env: dict[str, str] | None = None,
        secret_values: list[str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        env = {
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ALLOW_PROTOCOL": "https",
        }
        if extra_env:
            env.update(extra_env)
        try:
            return self._run_cmd(
                [self.git_bin, *args],
                label="Git",
                timeout=timeout,
                check=check,
                cwd=cwd,
                extra_env=env,
            )
        except BridgeRequestError as exc:
            raise BridgeRequestError(
                exc.status_code,
                _scrub_secret_values(str(exc), secret_values),
            ) from exc

    def _compose_down_by_project(self, slug: str) -> None:
        with tempfile.TemporaryDirectory(
            prefix=f"vpsagent-down-{slug}-"
        ) as empty_cwd:
            self._run_docker(
                ["compose", "-p", f"vpsagent-{slug}", "down", "--remove-orphans"],
                timeout=60,
                check=True,
                cwd=empty_cwd,
            )

    def _compose_cmd_base(
        self, slug: str, project_dir: str, compose_path: str
    ) -> list[str]:
        return [
            "compose",
            "-p",
            f"vpsagent-{slug}",
            "--project-directory",
            project_dir,
            "-f",
            compose_path,
        ]

    def _compose_status(
        self, slug: str, project_dir: str, compose_path: str
    ) -> str:
        proc = self._run_docker(
            [
                *self._compose_cmd_base(slug, project_dir, compose_path),
                "ps",
                "-a",
                "--format",
                "json",
            ],
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            return "error"
        return derive_app_status(parse_compose_ps_output(proc.stdout))

    def _main_app_running(
        self, slug: str, project_dir: str, compose_path: str
    ) -> bool:
        proc = self._run_docker(
            [
                *self._compose_cmd_base(slug, project_dir, compose_path),
                "ps",
                "-a",
                "--format",
                "json",
            ],
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            return False
        containers = parse_compose_ps_output(proc.stdout)
        if derive_app_status(containers) != "running":
            return False
        if any(c.get("Service") is not None for c in containers):
            app_containers = [
                c for c in containers
                if str(c.get("Service", "")).strip().lower() == "app"
            ]
            if not app_containers:
                return False
            return any(
                str(c.get("State", "")).strip().lower() == "running"
                and str(c.get("Health", "")).strip().lower() != "unhealthy"
                for c in app_containers
            )
        return all(
            str(c.get("State", "")).strip().lower() == "running"
            and str(c.get("Health", "")).strip().lower() != "unhealthy"
            for c in containers
        )

    def _enter_heavy_job(self, action: str, slug: str | None) -> None:
        key = (action, slug)
        with self._heavy_jobs_lock:
            self._active_heavy_jobs[key] = self._active_heavy_jobs.get(key, 0) + 1

    def _exit_heavy_job(self, action: str, slug: str | None) -> None:
        key = (action, slug)
        with self._heavy_jobs_lock:
            remaining = self._active_heavy_jobs.get(key, 1) - 1
            if remaining <= 0:
                self._active_heavy_jobs.pop(key, None)
            else:
                self._active_heavy_jobs[key] = remaining

    @contextmanager
    def _track_heavy_job(self, action: str, slug: str | None) -> Any:
        self._enter_heavy_job(action, slug)
        try:
            yield
        finally:
            self._exit_heavy_job(action, slug)

    def _read_docker_info(self) -> dict[str, Any] | None:
        info = self._ask_docker_socket(
            lambda docker: docker.info(deadline=time.monotonic() + 5.0)
        )
        if isinstance(info, dict):
            return info
        try:
            proc = self._run_docker(
                ["info", "--format", "{{json .}}"], timeout=5, check=False
            )
        except BridgeRequestError:
            return None
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        try:
            parsed = json.loads(proc.stdout)
            return parsed if isinstance(parsed, dict) else None
        except ValueError:
            return None

    def _probe_nvidia_smi(self) -> tuple[bool, list[dict[str, Any]], str | None]:
        smi_path = (
            self.nvidia_smi_bin
            if os.path.sep in self.nvidia_smi_bin
            else shutil.which(self.nvidia_smi_bin)
        )
        if not smi_path or not os.path.isfile(smi_path) or not os.access(smi_path, os.X_OK):
            return False, [], None
        try:
            proc = subprocess.run(
                [
                    smi_path,
                    "--query-gpu=name,memory.total",
                    "--format=csv,noheader,nounits",
                ],
                shell=False,
                env=_sanitized_subprocess_env(),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return False, [], redact_secrets(str(exc))[:240]
        if proc.returncode != 0:
            err = redact_secrets((proc.stderr or proc.stdout or "").strip())[:240]
            return False, [], err or f"nvidia-smi exited with code {proc.returncode}"
        devices: list[dict[str, Any]] = []
        for raw_line in proc.stdout.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            if "," in line:
                name_part, mem_part = line.rsplit(",", 1)
                name = name_part.strip()[:200]
                mem_clean = mem_part.strip()
                try:
                    memory_mb: int | None = max(0, int(float(mem_clean)))
                except ValueError:
                    memory_mb = None
            else:
                name = line[:200]
                memory_mb = None
            if name:
                devices.append({"name": name, "memoryMb": memory_mb})
        if not devices:
            return False, [], "No NVIDIA GPUs were reported by nvidia-smi."
        return True, devices, None

    def _default_docker_runtime(self, *, force_refresh: bool = False) -> str | None:
        now = time.monotonic()
        if not force_refresh:
            with self._gpu_lock:
                cached_gpu = self._gpu_cache
                cached_rt = self._default_runtime_cache
            if cached_gpu is not None and (now - cached_gpu[0]) < GPU_PROBE_CACHE_TTL_S:
                return cached_gpu[2]
            if cached_rt is not None and (now - cached_rt[0]) < GPU_PROBE_CACHE_TTL_S:
                return cached_rt[1]
        docker_info = self._read_docker_info()
        default_runtime = (
            str(docker_info.get("DefaultRuntime") or "").strip()
            if isinstance(docker_info, dict)
            else ""
        ) or None
        with self._gpu_lock:
            self._default_runtime_cache = (time.monotonic(), default_runtime)
        return default_runtime

    def host_gpu_support(
        self, *, force_refresh: bool = False
    ) -> tuple[dict[str, Any], str | None]:
        now = time.monotonic()
        if not force_refresh:
            with self._gpu_lock:
                cached = self._gpu_cache
            if cached is not None and (now - cached[0]) < GPU_PROBE_CACHE_TTL_S:
                return dict(cached[1]), cached[2]

        docker_info = self._read_docker_info()
        runtimes_raw = (
            docker_info.get("Runtimes") if isinstance(docker_info, dict) else None
        )
        runtime_names = (
            {str(k).strip().lower() for k in runtimes_raw.keys()}
            if isinstance(runtimes_raw, dict)
            else set()
        )
        toolkit_configured = ALLOWED_GPU_RUNTIME in runtime_names
        default_runtime = (
            str(docker_info.get("DefaultRuntime") or "").strip()
            if isinstance(docker_info, dict)
            else ""
        ) or None

        driver_present, devices, smi_error = self._probe_nvidia_smi()
        available = bool(driver_present and toolkit_configured and devices)
        reason: str | None = None
        if not available:
            if driver_present and not toolkit_configured:
                first_name = devices[0]["name"] if devices else "NVIDIA GPU"
                reason = (
                    f"Found {first_name} on this server, but the NVIDIA Container Toolkit "
                    "is not configured for Docker yet. Install nvidia-container-toolkit, "
                    "run 'sudo nvidia-ctk runtime configure --runtime=docker', and restart Docker."
                )
            elif toolkit_configured and not driver_present:
                suffix = f" ({smi_error})" if smi_error else ""
                reason = (
                    "Docker has the NVIDIA runtime, but no working NVIDIA GPU was found on this server. "
                    f"Check that the NVIDIA driver is installed and 'nvidia-smi' works on the host{suffix}."
                )
            else:
                reason = (
                    "This server does not have a usable NVIDIA GPU or the NVIDIA Container Toolkit installed."
                )

        support = {
            "available": available,
            "provider": "nvidia" if (driver_present or toolkit_configured) else None,
            "driverPresent": driver_present,
            "toolkitConfigured": toolkit_configured,
            "devices": devices,
            "reason": reason,
        }
        with self._gpu_lock:
            ts = time.monotonic()
            self._gpu_cache = (ts, support, default_runtime)
            self._default_runtime_cache = (ts, default_runtime)
        return dict(support), default_runtime

    def host_stats(self) -> dict[str, Any]:
        stats = self._telemetry_collector.collect("/")
        tmp_dir = tempfile.gettempdir()
        role_paths: dict[str, str] = {
            "app_data": self.apps_root,
            "tmp": tmp_dir,
            "backup_staging": tmp_dir,
        }
        docker_root = _resolve_verified_docker_root()
        if docker_root is not None:
            role_paths["docker"] = docker_root
        stats["filesystems"] = collect_host_filesystems(role_paths)
        gpu_support, _ = self.host_gpu_support()
        stats["gpu"] = gpu_support
        stats["buildResourceLimitsSupported"] = self._build_resource_limits_supported()
        stats["restartRequired"] = os.path.exists(REBOOT_REQUIRED_FILE)
        with self._heavy_jobs_lock:
            stats["activeHeavyJobs"] = [
                {"action": action, "slug": slug}
                for (action, slug) in sorted(
                    self._active_heavy_jobs.keys(),
                    key=lambda item: (item[0], item[1] or ""),
                )
            ]
        return stats

    def _list_managed_slugs(self) -> set[str]:
        slugs: set[str] = set()
        try:
            for entry in os.listdir(self.apps_root):
                if not SLUG_PATTERN.match(entry):
                    continue
                compose_file = os.path.join(self.apps_root, entry, "docker-compose.yml")
                if os.path.isfile(compose_file) and not os.path.islink(compose_file):
                    slugs.add(entry)
        except OSError:
            pass
        return slugs

    def _parse_container_stats(
        self,
        ps_proc: subprocess.CompletedProcess[str] | None,
        stats_proc: subprocess.CompletedProcess[str] | None,
    ) -> tuple[list[dict[str, Any]], bool]:
        container_meta: dict[str, tuple[str, str]] = {}
        if ps_proc is not None and ps_proc.returncode == 0:
            for line in ps_proc.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) < 2:
                    continue
                cid = parts[0].strip()
                cname = parts[1].strip().lstrip("/")
                proj = parts[2].strip() if len(parts) > 2 else ""
                svc = parts[3].strip() if len(parts) > 3 else ""
                if cid:
                    container_meta[cid] = (proj, svc)
                    container_meta[cid[:12]] = (proj, svc)
                if cname:
                    container_meta[cname] = (proj, svc)

        if stats_proc is None or stats_proc.returncode != 0:
            return ([], False)
        managed_slugs = self._list_managed_slugs()
        return (
            parse_docker_stats_output(
                stats_proc.stdout,
                container_meta,
                managed_slugs=managed_slugs,
            ),
            True,
        )

    def _ask_docker_socket(self, ask: Callable[[DockerSocketClient], Any]) -> Any:
        """What `ask` returns, or None when the Docker CLI has to be used instead."""
        docker = self._docker_socket
        if docker is None or not docker.is_available():
            return None
        try:
            return ask(docker)
        except _DockerSocketError:
            return None

    def _container_stats_from_socket(self) -> list[dict[str, Any]] | None:
        """
        Usage of all running containers. CPU use is measured since the last time this was asked,
        so it is 0 for a container seen for the first time. None: ask the CLI instead.
        """
        deadline = time.monotonic() + 10

        def ask(docker: DockerSocketClient) -> list[dict[str, Any]]:
            containers = docker.list_containers(deadline=deadline)
            asked = [
                self._io_pool.submit(docker.container_stats, item["Id"], deadline=deadline)
                for item in containers
            ]
            managed_slugs = self._list_managed_slugs()
            cpu: dict[str, tuple[int, int]] = {}
            rows: list[dict[str, Any]] = []
            failure: Exception | None = None
            for container, future in zip(containers, asked, strict=True):
                try:
                    stats = future.result()
                except (_DockerSocketError, BridgeRequestError) as exc:
                    failure = exc
                    continue
                if stats is None:
                    continue  # It was removed in between.
                container_id = container["Id"]
                cpu[container_id] = docker_cpu_sample(stats)
                rows.append(
                    docker_stats_row(
                        container, stats, self._container_cpu.get(container_id), managed_slugs
                    )
                )
            if failure is not None and not rows:
                raise failure
            self._container_cpu = cpu
            rows.sort(key=lambda r: (r["cpuPercent"], r["memoryUsedMb"]), reverse=True)
            return rows

        return self._ask_docker_socket(ask)

    def _container_stats_from_cli(self) -> list[dict[str, Any]] | None:
        ps_fut = self._io_pool.submit(
            self._run_docker,
            [
                "ps",
                "--no-trunc",
                "--format",
                '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}',
            ],
            timeout=8,
            check=False,
        )
        dstats_fut = self._io_pool.submit(
            self._run_docker,
            ["stats", "--no-stream", "--format", "{{json .}}"],
            timeout=10,
            check=False,
        )
        containers, is_available = self._parse_container_stats(
            ps_fut.result(), dstats_fut.result()
        )
        return containers if is_available else None

    def _collect_top_processes(self) -> list[dict[str, Any]]:
        return self._process_tracker.collect(limit=12)

    def host_performance(self, force_refresh: bool = False) -> dict[str, Any]:
        """Collects rich host telemetry plus cached per-container stats and top host processes."""
        now = time.monotonic()
        with self._perf_lock:
            if (
                not force_refresh
                and self._perf_cache is not None
                and (now - self._perf_cache[0]) < self._perf_cache_ttl_s
            ):
                return self._perf_cache[1]

            stats_fut = self._io_pool.submit(self.host_stats)
            procs_fut = self._io_pool.submit(self._collect_top_processes)
            containers: list[dict[str, Any]] | None = None
            try:
                containers = self._container_stats_from_socket()
                if containers is None:
                    containers = self._container_stats_from_cli()
            except BridgeRequestError:
                pass
            stats = stats_fut.result()
            top_processes = procs_fut.result()

            result = {
                "metrics": stats["metrics"],
                "disk": stats["disk"],
                "filesystems": stats.get("filesystems", []),
                "gpu": stats.get("gpu"),
                "containers": containers or [],
                "topProcesses": top_processes,
                "dockerStatsAvailable": containers is not None,
                "collectedAt": datetime.now(timezone.utc).isoformat(),
            }
            self._perf_cache = (time.monotonic(), result)
            return result

    def lifecycle(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        action = payload.get("action")
        if not isinstance(action, str) or action not in ALLOWED_LIFECYCLE_ACTIONS:
            raise BridgeRequestError(
                400, "Field 'action' must be one of: start, stop, restart, restart_unhealthy, status."
            )

        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            with self._validated_compose_context(
                app_dir,
                slug,
                prepare_volumes=(action == "start"),
                recursive_chown=False,
                require_gpu_if_requested=(
                    action in ("start", "restart", "restart_unhealthy")
                ),
            ) as (
                compose_path,
                project_dir,
            ):
                base = self._compose_cmd_base(slug, project_dir, compose_path)
                if action != "status":
                    self._databases_up_for_backup.discard(slug)
                if action == "start":
                    self._clear_host_health(slug)
                    self._run_docker(
                        [*base, "up", "-d", "--remove-orphans"], timeout=180
                    )
                elif action == "stop":
                    self._clear_host_health(slug)
                    self._run_docker([*base, "stop"], timeout=60)
                elif action == "restart":
                    self._clear_host_health(slug)
                    self._run_docker([*base, "restart"], timeout=90)
                elif action == "restart_unhealthy":
                    live = self.inspect_workload({"slug": slug}, _skip_caddy=True)
                    primary = next((container for container in live["containers"]
                                    if container["name"] == f"vpsagent-app-{slug}"), None)
                    http = live.get("hostHttpHealth") or {}
                    if (
                        live["status"] != "error"
                        or not primary
                        or not primary["running"]
                        or primary["state"] != "running"
                        or primary["healthStatus"] == "starting"
                        or (primary["healthStatus"] != "unhealthy" and http.get("status") != "unhealthy")
                    ):
                        raise BridgeRequestError(409, "App no longer needs a health restart.")
                    self._clear_host_health(slug)
                    self._run_docker([*base, "restart", "--no-deps", "app"], timeout=90)

                status = self._compose_status(slug, project_dir, compose_path)
                if action == "status":
                    status = self._resolve_overall_status(slug, status)
                return {
                    "slug": slug,
                    "status": status,
                    "detail": f"Workload {slug} {action} -> {status}",
                }

    def _clone_repo(
        self,
        repo_url: str,
        repo_host: str,
        repo_port: int,
        validated_ips: list[str],
        branch: str | None,
        clone_dir: str,
        clone_timeout: float,
        *,
        git_token: str | None = None,
        sparse_paths: list[str] | None = None,
    ) -> tuple[str | None, str | None]:
        parent_dir = os.path.dirname(clone_dir)
        git_cfg_path = os.path.join(
            parent_dir, "git-auth.conf" if git_token else "git-empty.conf"
        )
        secret_values: list[str] = []
        if git_token:
            assert_github_host_for_token(repo_host, repo_port)
            basic_b64 = base64.b64encode(
                f"x-access-token:{git_token}".encode("utf-8")
            ).decode("ascii")
            secret_values = [git_token, basic_b64]
            cfg_content = (
                '[http "https://github.com/"]\n'
                f"\textraHeader = Authorization: Basic {basic_b64}\n"
            )
        else:
            cfg_content = ""

        fd = os.open(git_cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(cfg_content)
        os.chmod(git_cfg_path, 0o600)

        def _translate_git_error(exc: BridgeRequestError) -> BridgeRequestError:
            scrubbed = _scrub_secret_values(str(exc), secret_values)
            if exc.status_code == 502 and GIT_AUTH_ERROR_RE.search(scrubbed):
                if git_token is None:
                    return BridgeRequestError(
                        401,
                        "Authentication required: this repository appears to be private or does not exist.",
                    )
                return BridgeRequestError(
                    401,
                    "GitHub authentication failed: the access token was rejected for this repository (verify it has not expired and has Read-only Contents permission for this repo).",
                )
            return BridgeRequestError(exc.status_code, scrubbed)

        def _run_clone_attempt(
            *,
            use_sparse: bool,
            attempt_timeout: float,
        ) -> None:
            with _PinnedGitConnectProxy(
                repo_host,
                repo_port,
                validated_ips,
                connect_timeout=min(15.0, attempt_timeout),
            ) as proxy:
                clone_args = [
                    "clone",
                    "--depth",
                    "1",
                    "--single-branch",
                ]
                if use_sparse:
                    clone_args.extend(["--filter=blob:none", "--no-checkout"])
                clone_args.extend(
                    [
                        "-c",
                        "protocol.file.allow=never",
                        "-c",
                        "http.followRedirects=false",
                        "-c",
                        "core.symlinks=false",
                        "-c",
                        f"http.proxy=http://127.0.0.1:{proxy.port}",
                    ]
                )
                if branch:
                    clone_args.extend(["--branch", branch])
                clone_args.extend(["--", repo_url, clone_dir])
                self._run_git(
                    clone_args,
                    timeout=attempt_timeout,
                    check=True,
                    extra_env={"GIT_CONFIG_GLOBAL": git_cfg_path},
                    secret_values=secret_values,
                )
                if use_sparse and sparse_paths:
                    ls_proc = self._run_git(
                        [
                            "-C",
                            clone_dir,
                            "ls-tree",
                            "-r",
                            "-z",
                            "--name-only",
                            "HEAD",
                        ],
                        timeout=min(10.0, attempt_timeout),
                        check=False,
                        extra_env={"GIT_CONFIG_GLOBAL": git_cfg_path},
                        secret_values=secret_values,
                    )
                    if ls_proc.returncode != 0:
                        raise BridgeRequestError(
                            502,
                            _scrub_secret_values(
                                (ls_proc.stderr or ls_proc.stdout or "ls-tree failed").strip(),
                                secret_values,
                            ),
                        )
                    all_paths = [p for p in ls_proc.stdout.split("\0") if p]
                    wanted = {*sparse_paths, *_project_files(all_paths)}
                    existing_paths = [p for p in all_paths if p in wanted]
                    if existing_paths:
                        self._run_git(
                            [
                                "-C",
                                clone_dir,
                                "-c",
                                "protocol.file.allow=never",
                                "-c",
                                "http.followRedirects=false",
                                "-c",
                                "core.symlinks=false",
                                "-c",
                                f"http.proxy=http://127.0.0.1:{proxy.port}",
                                "checkout",
                                "HEAD",
                                "--",
                                *existing_paths,
                            ],
                            timeout=attempt_timeout,
                            check=True,
                            extra_env={"GIT_CONFIG_GLOBAL": git_cfg_path},
                            secret_values=secret_values,
                        )

        clone_deadline = time.monotonic() + clone_timeout
        try:
            if sparse_paths:
                try:
                    _run_clone_attempt(use_sparse=True, attempt_timeout=clone_timeout)
                except BridgeRequestError as exc:
                    translated = _translate_git_error(exc)
                    if translated.status_code == 401 or translated.status_code == 504:
                        raise translated from exc
                    remaining = clone_deadline - time.monotonic()
                    if remaining < 1.0:
                        raise translated from exc
                    shutil.rmtree(clone_dir, ignore_errors=True)
                    try:
                        _run_clone_attempt(
                            use_sparse=False, attempt_timeout=remaining
                        )
                    except BridgeRequestError as fallback_exc:
                        raise _translate_git_error(fallback_exc) from fallback_exc
            else:
                try:
                    _run_clone_attempt(use_sparse=False, attempt_timeout=clone_timeout)
                except BridgeRequestError as exc:
                    raise _translate_git_error(exc) from exc
        finally:
            try:
                os.unlink(git_cfg_path)
            except FileNotFoundError:
                pass

        rev_proc = self._run_git(
            ["-C", clone_dir, "rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
            timeout=10,
            check=False,
        )
        rev_lines = (
            [ln.strip() for ln in rev_proc.stdout.splitlines() if ln.strip()]
            if rev_proc.returncode == 0
            else []
        )
        commit_sha: str | None = None
        resolved_branch = branch
        if len(rev_lines) >= 2:
            commit_sha = rev_lines[0][:40]
            if rev_lines[1] != "HEAD":
                resolved_branch = rev_lines[1][:120]
        elif len(rev_lines) == 1:
            if re.fullmatch(r"[0-9a-fA-F]{7,40}", rev_lines[0]):
                commit_sha = rev_lines[0][:40]
            elif rev_lines[0] != "HEAD":
                resolved_branch = rev_lines[0][:120]
        return commit_sha, resolved_branch

    def _clone_public_repo(
        self,
        repo_url: str,
        repo_host: str,
        repo_port: int,
        validated_ips: list[str],
        branch: str | None,
        clone_dir: str,
        clone_timeout: float,
    ) -> tuple[str | None, str | None]:
        return self._clone_repo(
            repo_url,
            repo_host,
            repo_port,
            validated_ips,
            branch,
            clone_dir,
            clone_timeout,
            git_token=None,
        )

    def inspect_git(self, payload: dict[str, Any]) -> dict[str, Any]:
        repo_url, repo_host, repo_port, validated_ips = validate_git_repo_url_with_ips(
            payload.get("gitRepoUrl"), dns_resolver=self.dns_resolver
        )
        git_token = validate_git_token(payload.get("gitToken"))
        if git_token:
            assert_github_host_for_token(repo_host, repo_port)
        branch = validate_git_branch(payload.get("gitBranch"))
        dockerfile_rel = validate_dockerfile_path(payload.get("dockerfilePath"))
        raw_timeout = payload.get("timeoutSeconds", 45)
        if (
            not isinstance(raw_timeout, (int, float))
            or isinstance(raw_timeout, bool)
            or raw_timeout < 5
            or raw_timeout > 120
        ):
            raise BridgeRequestError(
                400, "Field 'timeoutSeconds' must be between 5 and 120."
            )

        build_dir = tempfile.mkdtemp(prefix="vpsagent-inspect-")
        os.chmod(build_dir, 0o700)
        clone_dir = os.path.join(build_dir, "repo")
        sparse_paths = [
            "Dockerfile",
            "package.json",
            "pnpm-lock.yaml",
            "yarn.lock",
            "package-lock.json",
            "requirements.txt",
            "pyproject.toml",
            ".env.example",
            ".env.sample",
            ".env.template",
            "env.example",
            "server.js",
            "index.js",
            "main.py",
            "app.py",
            "wsgi.py",
            "index.html",
        ]
        if dockerfile_rel not in ("Dockerfile", "auto") and dockerfile_rel not in sparse_paths:
            sparse_paths.append(dockerfile_rel)
        try:
            commit_sha, resolved_branch = self._clone_repo(
                repo_url,
                repo_host,
                repo_port,
                validated_ips,
                branch,
                clone_dir,
                float(raw_timeout),
                git_token=git_token,
                sparse_paths=sparse_paths,
            )
            info = _inspect_project(
                clone_dir, repo_url, resolved_branch, commit_sha, dockerfile_rel
            )
            for internal in ("generatedDockerfile", "build", "problem"):
                info.pop(internal, None)
            info["usedAuth"] = bool(git_token)
            return info
        finally:
            shutil.rmtree(build_dir, ignore_errors=True)

    def _require_project_variables(self, slug: str, build: dict[str, Any]) -> None:
        """Says at once which secret is missing, instead of after a long build and a failed start."""
        if not build.get("needs"):
            return
        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=False)
        env_path = os.path.join(app_dir, ".env")
        if not os.path.lexists(env_path):
            return
        env = parse_and_validate_env_file(
            _read_regular_file_nofollow(env_path, MAX_ENV_BYTES, f'.env for "{slug}"'), slug
        )
        for need in build["needs"]:
            if not env.get(need["key"], "").strip():
                raise BridgeRequestError(
                    400,
                    f"This {need['label']} project needs the variable {need['key']}, a secret of its own. "
                    f"Add it to the app's variables and launch again. You can make one with: {need['make']}",
                )

    def build_git(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        repo_url, repo_host, repo_port, validated_ips = validate_git_repo_url_with_ips(
            payload.get("gitRepoUrl"), dns_resolver=self.dns_resolver
        )
        git_token = validate_git_token(payload.get("gitToken"))
        secret_values: list[str] = []
        if git_token:
            assert_github_host_for_token(repo_host, repo_port)
            basic_b64 = base64.b64encode(
                f"x-access-token:{git_token}".encode("utf-8")
            ).decode("ascii")
            secret_values = [git_token, basic_b64]
        branch = validate_git_branch(payload.get("gitBranch"))
        raw_df = payload.get("dockerfilePath")
        dockerfile_rel = (
            "auto"
            if isinstance(raw_df, str) and raw_df.strip() == "auto"
            else validate_dockerfile_path(raw_df)
        )
        allow_auto_detect = bool(
            payload.get("allowAutoDetect", dockerfile_rel in ("Dockerfile", "auto"))
        )
        build_args = validate_build_args(payload.get("buildArgs"))

        raw_timeout = payload.get("timeoutSeconds", DEFAULT_BUILD_TIMEOUT_S)
        if (
            not isinstance(raw_timeout, (int, float))
            or isinstance(raw_timeout, bool)
            or raw_timeout < MIN_BUILD_TIMEOUT_S
            or raw_timeout > MAX_BUILD_TIMEOUT_S
        ):
            raise BridgeRequestError(
                400,
                f"Field 'timeoutSeconds' must be between {MIN_BUILD_TIMEOUT_S} and {MAX_BUILD_TIMEOUT_S}.",
            )
        total_timeout_s = float(raw_timeout)
        raw_previous_mode = payload.get("previousMode", "save")
        if raw_previous_mode not in ("save", "preserve", "clear"):
            raise BridgeRequestError(
                400,
                "Field 'previousMode' must be one of: save, preserve, clear.",
            )
        previous_mode = str(raw_previous_mode)
        raw_build_mem = payload.get("memoryLimitMb")
        build_memory_mb: int | None = None
        if raw_build_mem is not None:
            if (
                not isinstance(raw_build_mem, int)
                or isinstance(raw_build_mem, bool)
                or raw_build_mem < 64
                or raw_build_mem > 131072
            ):
                raise BridgeRequestError(
                    400, "Field 'memoryLimitMb' must be an integer between 64 and 131072."
                )
            build_memory_mb = raw_build_mem
        raw_build_cpu = payload.get("cpuLimit")
        build_cpu_quota_us: int | None = None
        if raw_build_cpu is not None:
            if not isinstance(raw_build_cpu, str) or not re.fullmatch(
                r"\d+(?:\.\d{1,3})?", raw_build_cpu.strip()
            ):
                raise BridgeRequestError(
                    400, "Field 'cpuLimit' must be a positive decimal string."
                )
            cpu_val = float(raw_build_cpu.strip())
            if cpu_val <= 0 or cpu_val > 1024:
                raise BridgeRequestError(
                    400, "Field 'cpuLimit' must be between 0.01 and 1024."
                )
            build_cpu_quota_us = max(10_000, int(round(cpu_val * 100_000)))
        image_tag = f"vpsagent-app-{slug}:latest"

        t0 = time.monotonic()
        deadline = t0 + total_timeout_s

        with self._lock_for(slug):
            build_dir = tempfile.mkdtemp(prefix=f"vpsagent-git-{slug}-")
            os.chmod(build_dir, 0o700)
            clone_dir = os.path.join(build_dir, "repo")
            try:
                clone_timeout = max(5.0, min(total_timeout_s * 0.4, 90.0))

                def _prepare_previous_image() -> str | None:
                    if previous_mode == "clear":
                        self._run_docker(
                            ["rmi", "-f", f"vpsagent-app-{slug}:previous"],
                            timeout=15,
                            check=False,
                        )
                        return None
                    if previous_mode == "save":
                        prev_proc = self._run_docker(
                            ["image", "inspect", "--format", "{{.Id}}", image_tag],
                            timeout=15,
                            check=False,
                        )
                        if prev_proc.returncode == 0 and prev_proc.stdout.strip():
                            return prev_proc.stdout.strip().splitlines()[0].strip()
                    return None

                if previous_mode in ("clear", "save"):
                    # Keep long-running git clones on the caller thread so
                    # overlapping rebuilds cannot fill up self._net_pool.
                    prev_fut = self._net_pool.submit(_prepare_previous_image)
                    try:
                        commit_sha, resolved_branch = self._clone_repo(
                            repo_url,
                            repo_host,
                            repo_port,
                            validated_ips,
                            branch,
                            clone_dir,
                            clone_timeout,
                            git_token=git_token,
                        )
                    except Exception:
                        prev_fut.cancel()
                        raise
                    prev_image_id = prev_fut.result()
                else:
                    prev_image_id = None
                    commit_sha, resolved_branch = self._clone_repo(
                        repo_url,
                        repo_host,
                        repo_port,
                        validated_ips,
                        branch,
                        clone_dir,
                        clone_timeout,
                        git_token=git_token,
                    )

                use_bounded_classic_builder = (
                    (build_memory_mb is not None or build_cpu_quota_us is not None)
                    and self._build_resource_limits_supported()
                )
                inspected = _inspect_project(
                    clone_dir,
                    repo_url,
                    resolved_branch,
                    commit_sha,
                    dockerfile_rel,
                    build_arg_keys=list(build_args.keys()),
                    use_buildkit_cache=(
                        self._host_has_buildx() and not use_bounded_classic_builder
                    ),
                    previous_kind=payload.get("previousRuntime"),
                )
                real_clone_dir = os.path.realpath(clone_dir)
                used_auto_dockerfile = False
                if inspected["hasDockerfile"]:
                    check_rel = "Dockerfile" if dockerfile_rel == "auto" else dockerfile_rel
                    real_dockerfile = os.path.realpath(
                        os.path.join(real_clone_dir, check_rel)
                    )
                elif (
                    allow_auto_detect
                    and dockerfile_rel in ("Dockerfile", "auto")
                    and inspected.get("generatedDockerfile")
                ):
                    self._require_project_variables(slug, inspected.get("build", {}))
                    auto_df_path = os.path.join(build_dir, "Dockerfile.vpsagent")
                    with open(auto_df_path, "w", encoding="utf-8") as fh:
                        fh.write(str(inspected["generatedDockerfile"]))
                    os.chmod(auto_df_path, 0o600)
                    real_dockerfile = auto_df_path
                    used_auto_dockerfile = True
                else:
                    raise BridgeRequestError(
                        400,
                        inspected["problem"]
                        if allow_auto_detect and inspected.get("problem")
                        else f'Dockerfile "{dockerfile_rel}" was not found in repository, and no supported Next.js, Vite, Node.js, Python, Go, Rust, PHP, Ruby, Bun, Deno, or static web project was detected.',
                    )

                remaining_s = deadline - time.monotonic()
                if remaining_s < 1.0:
                    raise BridgeRequestError(
                        504,
                        f"Git build timed out after {int(total_timeout_s)}s before Docker build.",
                    )

                # Strip .git metadata before docker build so private repo history never leaks into images.
                # Only preserve .git when a repository-supplied Dockerfile explicitly runs git or copies .git.
                if used_auto_dockerfile or not _dockerfile_needs_git_dir(real_dockerfile):
                    _strip_git_metadata_dir(real_clone_dir)

                # For auto-detected static sites without a custom .dockerignore, exclude all dotfiles/dotdirs
                # at every depth (except non-hidden files under root /.well-known) and repo metadata files.
                if used_auto_dockerfile and inspected["detectedRuntime"] == "static":
                    dockerignore_path = os.path.join(real_clone_dir, ".dockerignore")
                    if not os.path.lexists(dockerignore_path):
                        with open(dockerignore_path, "w", encoding="utf-8") as difh:
                            difh.write(
                                "\n".join(
                                    [
                                        ".git",
                                        ".*",
                                        ".*/**",
                                        "**/.*",
                                        "**/.*/**",
                                        "!.well-known",
                                        "!.well-known/**",
                                        ".well-known/.*",
                                        ".well-known/**/.*/**",
                                        ".well-known/**/.*",
                                        "**/.env*",
                                        "*.pem",
                                        "*.key",
                                        "README*",
                                        "LICENSE*",
                                        "Dockerfile*",
                                        "docker-compose*",
                                        "Makefile",
                                        "*.sh",
                                        "*.py",
                                        "",
                                    ]
                                )
                            )
                        os.chmod(dockerignore_path, 0o600)
                elif used_auto_dockerfile and "build" in inspected:
                    dockerignore_path = os.path.join(real_clone_dir, ".dockerignore")
                    if not os.path.lexists(dockerignore_path):
                        with open(dockerignore_path, "w", encoding="utf-8") as difh:
                            difh.write("\n".join([*inspected["build"]["ignore"], ""]))
                        os.chmod(dockerignore_path, 0o600)
                    elif os.path.isfile(dockerignore_path) and not os.path.islink(dockerignore_path):
                        # Keep repo-supplied ignores while still guaranteeing private .env files stay out.
                        mandatory = [
                            line
                            for line in inspected["build"]["ignore"]
                            if line in (".git", ".env", ".env.*", "**/.env*", "!.env")
                        ]
                        if mandatory:
                            with open(dockerignore_path, "a", encoding="utf-8") as difh:
                                difh.write("\n" + "\n".join(mandatory) + "\n")
                elif used_auto_dockerfile and inspected["detectedRuntime"] in (
                    "node",
                    "nextjs",
                    "vite-static",
                    "python",
                ):
                    dockerignore_path = os.path.join(real_clone_dir, ".dockerignore")
                    if not os.path.lexists(dockerignore_path):
                        # Only exclude dist/ when the project actually runs a
                        # build step; Node apps with checked-in compiled dist/
                        # and no build script need dist/ inside the image.
                        has_build_step = inspected["detectedRuntime"] in (
                            "nextjs",
                            "vite-static",
                        )
                        if inspected["detectedRuntime"] == "node":
                            pkg_path = os.path.join(real_clone_dir, "package.json")
                            if os.path.isfile(pkg_path) and not os.path.islink(pkg_path):
                                try:
                                    with open(pkg_path, "r", encoding="utf-8") as pfh:
                                        pkg_json = json.load(pfh)
                                    scripts = (
                                        pkg_json.get("scripts")
                                        if isinstance(pkg_json, dict)
                                        else None
                                    )
                                    has_build_step = bool(
                                        isinstance(scripts, dict)
                                        and isinstance(scripts.get("build"), str)
                                        and scripts["build"].strip()
                                    )
                                except (OSError, ValueError):
                                    has_build_step = False
                        ignore_entries = [
                            ".git",
                            "node_modules",
                            "**/node_modules",
                        ]
                        if has_build_step:
                            ignore_entries.extend(["dist", "**/dist"])
                        ignore_entries.extend(
                            [
                                ".next",
                                ".venv",
                                "__pycache__",
                                "**/__pycache__",
                                ".env",
                                ".env.*",
                                "**/.env*",
                                "",
                            ]
                        )
                        with open(dockerignore_path, "w", encoding="utf-8") as difh:
                            difh.write("\n".join(ignore_entries))
                        os.chmod(dockerignore_path, 0o600)

                if use_bounded_classic_builder and not used_auto_dockerfile:
                    try:
                        with open(real_dockerfile, "r", encoding="utf-8", errors="replace") as df_check:
                            df_text = df_check.read(262_144)
                        if re.search(r"(?im)^\s*RUN\s+--mount=", df_text):
                            raise BridgeRequestError(
                                400,
                                "This repository's Dockerfile uses BuildKit-only RUN --mount instructions, which cannot run under classic bounded builds while overload protection is enabled. Remove the BuildKit-only RUN --mount flag or temporarily disable overload protection to build with BuildKit.",
                            )
                    except BridgeRequestError:
                        raise
                    except OSError:
                        pass

                iid_path = os.path.join(build_dir, "image.iid")
                docker_build_cmd = [
                    "build",
                    "--label",
                    "vpsagent.managed=true",
                    "--label",
                    f"vpsagent.slug={slug}",
                ]
                if use_bounded_classic_builder:
                    if build_memory_mb is not None:
                        docker_build_cmd.extend(["--memory", f"{build_memory_mb}m"])
                    if build_cpu_quota_us is not None:
                        docker_build_cmd.extend(
                            [
                                "--cpu-period",
                                "100000",
                                "--cpu-quota",
                                str(build_cpu_quota_us),
                            ]
                        )
                for arg_key in sorted(build_args):
                    docker_build_cmd.extend(
                        ["--build-arg", f"{arg_key}={build_args[arg_key]}"]
                    )
                docker_build_cmd.extend(
                    [
                        "--iidfile",
                        iid_path,
                        "-t",
                        image_tag,
                        "-f",
                        real_dockerfile,
                        real_clone_dir,
                    ]
                )
                build_proc = self._run_docker(
                    docker_build_cmd,
                    timeout=remaining_s,
                    check=False,
                    force_classic_builder=use_bounded_classic_builder,
                )
                combined = "\n".join(
                    p for p in (build_proc.stdout, build_proc.stderr) if p
                )
                redacted = _scrub_secret_values(combined, secret_values)
                log_tail = [
                    line[:MAX_LOG_LINE_CHARS]
                    for line in redacted.splitlines()
                    if line.strip()
                ][-MAX_BUILD_LOG_LINES:]

                err_excerpt = (
                    log_tail[-1] if log_tail else "unknown Docker build error"
                )

                if build_args and not used_auto_dockerfile:
                    try:
                        with open(real_dockerfile, "r", encoding="utf-8", errors="ignore") as dffh:
                            custom_df_text = dffh.read(MAX_INSPECT_FILE_BYTES)
                    except OSError:
                        custom_df_text = ""
                    missing_df_args = [
                        k
                        for k in sorted(build_args)
                        if not re.search(rf"(?m)^\s*ARG\s+{re.escape(k)}(?:\s|=|$)", custom_df_text)
                    ]
                    if missing_df_args:
                        log_tail = (
                            log_tail
                            + [
                                f"[vpsagent] Note: custom Dockerfile does not declare ARG for {', '.join(missing_df_args)}. Add ARG lines to your build stage if your frontend needs them at build time."
                            ]
                        )[-MAX_BUILD_LOG_LINES:]

                if build_proc.returncode != 0:
                    raise BridgeRequestError(
                        502,
                        _scrub_secret_values(
                            f"Docker build failed (exit {build_proc.returncode}): {err_excerpt}",
                            secret_values,
                        ),
                        build_log_tail=log_tail,
                    )

                previous_image_saved = False
                if previous_mode == "save" and prev_image_id:
                    new_image_id = ""
                    try:
                        if os.path.isfile(iid_path):
                            with open(iid_path, "r", encoding="utf-8") as iid_fh:
                                new_image_id = iid_fh.read().strip()
                    except OSError:
                        new_image_id = ""
                    if not new_image_id:
                        new_proc = self._run_docker(
                            ["image", "inspect", "--format", "{{.Id}}", image_tag],
                            timeout=15,
                            check=False,
                        )
                        new_image_id = (
                            new_proc.stdout.strip().splitlines()[0].strip()
                            if new_proc.returncode == 0 and new_proc.stdout.strip()
                            else ""
                        )
                    if new_image_id and new_image_id != prev_image_id:
                        prev_tag = f"vpsagent-app-{slug}:previous"
                        tag_proc = self._run_docker(
                            ["tag", prev_image_id, prev_tag], timeout=15, check=False
                        )
                        previous_image_saved = tag_proc.returncode == 0

                return {
                    "ok": True,
                    "slug": slug,
                    "image": image_tag,
                    "commitSha": commit_sha,
                    "durationMs": round((time.monotonic() - t0) * 1000, 1),
                    "buildLogTail": log_tail,
                    "detectedRuntime": inspected["detectedRuntime"],
                    "usedAutoDockerfile": used_auto_dockerfile,
                    "usedAuth": bool(git_token),
                    "suggestedPort": inspected["suggestedPort"],
                    "envExampleKeys": [
                        item["key"] for item in inspected["envExampleKeys"]
                    ],
                    "previousImageSaved": previous_image_saved,
                }
            finally:
                shutil.rmtree(build_dir, ignore_errors=True)

    def logs(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        tail = validate_tail(payload.get("tail"))
        if payload.get("since") is not None:
            return self._logs_since(slug, tail, payload["since"])

        app_dir = resolve_scoped_app_dir(self.apps_root, slug)
        with self._validated_compose_context(app_dir, slug) as (
            compose_path,
            project_dir,
        ):
            base = self._compose_cmd_base(slug, project_dir, compose_path)
            proc = self._run_docker(
                [*base, "logs", "--no-color", "--tail", str(tail)],
                timeout=20,
            )
            combined = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
            # A colour code right before a token would hide it from the redaction.
            redacted_blob = redact_secrets(_ANSI_ESCAPE_RE.sub("", combined))
            truncated = False
            raw_lines: list[str] = []
            for line in redacted_blob.splitlines():
                if not line:
                    continue
                if len(line) > MAX_LOG_LINE_CHARS:
                    raw_lines.append(line[:MAX_LOG_LINE_CHARS])
                    truncated = True
                else:
                    raw_lines.append(line)

            if len(raw_lines) > tail:
                raw_lines = raw_lines[-tail:]

            # Enforce strict UTF-8 JSON byte budget on the finished log list (keeping newest lines)
            kept_reversed: list[str] = []
            used_bytes = 256  # overhead for JSON wrapper
            for line in reversed(raw_lines):
                line_bytes = len(json.dumps(line).encode("utf-8")) + 1
                if used_bytes + line_bytes > MAX_LOGS_RESPONSE_BYTES:
                    truncated = True
                    break
                kept_reversed.append(line)
                used_bytes += line_bytes
            kept_reversed.reverse()
            return {"slug": slug, "lines": kept_reversed, "truncated": truncated}

    def _logs_since(self, slug: str, tail: int, since: Any) -> dict[str, Any]:
        """
        New log lines since a cursor from an earlier answer, or the newest ones for "start".
        Position means file order, not time, so lines with equal, missing or unordered times are
        neither repeated nor lost.
        """
        if not isinstance(since, str) or not (
            since == "start" or LOG_CURSOR_RE.fullmatch(since)
        ):
            raise BridgeRequestError(400, "Invalid log cursor in field 'since'.")
        resolve_scoped_app_dir(self.apps_root, slug)
        is_start = since == "start"
        seen: dict[str, tuple[int, int, int]] = {}
        for entry in [] if is_start else since.split(".")[1:]:
            short_id, started, last, count = entry.split("-")
            seen[short_id] = (int(started), int(last), int(count))

        ids = self._log_container_ids(slug)
        reads = tail + LOG_CONTEXT_LINES
        if len(ids) > 1:
            asked = [self._io_pool.submit(self._read_container_log, i, reads) for i in ids]
            try:
                logs = {i: future.result() for i, future in zip(ids, asked, strict=True)}
            finally:
                for future in asked:
                    future.cancel()
        else:
            logs = {i: self._read_container_log(i, reads) for i in ids}
        # Asked after reading: a restart in between is then reported with the next lines.
        containers = self._log_container_states(ids)

        fresh: list[tuple[int, str, str]] = []
        cursor = ["1"]
        skipped = False
        restarted_ns: list[int] = []
        for container_id, state in containers.items():
            records, is_complete = logs[container_id]
            started, last, count = seen.get(container_id[:12], (0, 0, 0))
            if not is_start and started != state["started"]:
                restarted_ns.append(state["started"])
            first = 0
            if count:
                left = count
                for index, record in enumerate(records):
                    if record[0] == last:
                        first = index + 1
                        left -= 1
                        if left == 0:
                            break
            if first == 0:
                # The place is not in the lines read now: too many new ones, or an emptied log.
                skipped = skipped or count > 0 or not (is_start or is_complete)
                if not is_complete:
                    # The oldest lines only show whether a secret was still open.
                    first = min(LOG_CONTEXT_LINES, max(len(records) - tail, len(records) // 2))
            if first < len(records):
                base = max(0, first - LOG_CONTEXT_LINES)
                texts = _redact_log_lines([(text, was_cut) for _, text, was_cut in records[base:]])
                # Sorting must not change the order within one container.
                order = 0
                for (time_ns, _, _), text in list(zip(records[base:], texts, strict=True))[first - base:]:
                    order = max(order, time_ns)
                    if text is not None and text.strip():
                        fresh.append((order, state["service"], text))
            last = records[-1][0] if records else 0
            count = sum(1 for record in records if record[0] == last)
            cursor.append(f"{container_id[:12]}-{state['started']}-{last}-{count}")

        fresh.sort(key=lambda item: item[0])
        lines: list[str] = []
        used_bytes = 1024
        is_cut = False
        for _, service, text in reversed(fresh):
            line = f"{service}  | {text}" if len(containers) > 1 else text
            is_cut = is_cut or len(line) > MAX_LOG_LINE_CHARS
            line = line[:MAX_LOG_LINE_CHARS]
            used_bytes += len(json.dumps(line)) + 1
            if len(lines) >= tail or used_bytes > MAX_LOGS_RESPONSE_BYTES:
                is_cut = True
                skipped = skipped or not is_start
                break
            lines.append(line)
        lines.reverse()
        kept = fresh[len(fresh) - len(lines):]
        states = {state["state"] for state in containers.values()}
        return {
            "slug": slug,
            "lines": lines,
            "truncated": is_cut or skipped,
            "cursor": ".".join(cursor),
            "skipped": skipped,
            # The first line after a restart, so the note about it can go in the right place.
            "restartAt": sum(1 for item in kept if item[0] < min(restarted_ns))
            if restarted_ns
            else None,
            "state": next(
                (name for name in ("running", "restarting") if name in states), "stopped"
            ),
        }

    def _log_container_ids(self, slug: str) -> list[str]:
        label = f"{COMPOSE_PROJECT_LABEL}=vpsagent-{slug}"
        found = self._ask_docker_socket(
            lambda docker: docker.list_containers(
                label=label, include_stopped=True, deadline=time.monotonic() + 8
            )
        )
        if found is not None:
            rows = [[c["Id"], _docker_label(c, "com.docker.compose.oneoff")] for c in found]
        else:
            listed = self._run_docker(
                [
                    "ps", "-a", "--no-trunc",
                    "--filter", f"label={label}",
                    "--format", '{{.ID}}\t{{.Label "com.docker.compose.oneoff"}}',
                ],
                timeout=8,
            )
            rows = [row.split("\t") for row in listed.stdout.splitlines()]
        return [
            row[0].strip()
            for row in rows
            if re.fullmatch(r"[0-9a-f]{12,64}", row[0].strip())
            and row[-1].strip().lower() != "true"
        ][:MAX_LOG_CONTAINERS]

    def _inspect_for_logs(self, ids: list[str]) -> list[list[str]]:
        """(Id, state, start time, service) of the containers that still exist."""

        def ask(docker: DockerSocketClient) -> list[list[str]]:
            deadline = time.monotonic() + 8
            found = [docker.inspect_container(i, deadline=deadline) for i in ids]
            return [
                [
                    str(item.get("Id") or ""),
                    str((item.get("State") or {}).get("Status") or ""),
                    str((item.get("State") or {}).get("StartedAt") or ""),
                    _docker_label(item.get("Config") or {}, COMPOSE_SERVICE_LABEL),
                ]
                for item in found
                if item is not None
            ]

        rows = self._ask_docker_socket(ask)
        if rows is not None:
            return rows
        inspected = self._run_docker(
            [
                "inspect", "--type", "container", "--format",
                '{{.Id}}\t{{.State.Status}}\t{{.State.StartedAt}}\t{{index .Config.Labels "com.docker.compose.service"}}',
                *ids,
            ],
            timeout=8,
            check=False,
        )
        return [row.split("\t") for row in inspected.stdout.splitlines()]

    def _log_container_states(self, ids: list[str]) -> dict[str, dict[str, Any]]:
        """State of the containers that still exist. Only the app's own one counts, if known."""
        if not ids:
            return {}
        out: dict[str, dict[str, Any]] = {}
        for parts in self._inspect_for_logs(ids):
            if len(parts) != 4 or parts[0] not in ids:
                continue
            service = parts[3] if SERVICE_NAME_PATTERN.fullmatch(parts[3]) else "app"
            out[parts[0]] = {
                "state": parts[1],
                "started": _log_time_ns(parts[2]) or 0,
                "service": service,
            }
        if not out:
            raise BridgeRequestError(502, "The app's containers changed while reading. Try again.")
        if any(state["service"] == "app" for state in out.values()):
            for state in out.values():
                if state["service"] != "app":
                    state["state"] = ""
        return out

    def _read_container_log(
        self, container_id: str, tail: int
    ) -> tuple[list[tuple[int, str, bool]], bool]:
        """
        The newest lines of one container as (time, text, was cut off), and whether these are all
        lines it has. Memory stays limited however much the app writes.
        """

        def ask(docker: DockerSocketClient) -> tuple[list[tuple[int, str, bool]], bool]:
            deadline = time.monotonic() + 10
            with docker.open_logs(container_id, tail=tail, deadline=deadline) as stream:
                return self._newest_log_records(stream, tail)

        read = self._ask_docker_socket(ask)
        if read is not None:
            return read
        try:
            proc = subprocess.Popen(
                [self.docker_bin, "logs", "--timestamps", "--tail", str(tail), container_id],
                shell=False,
                env=_sanitized_subprocess_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"Docker CLI binary not found ({self.docker_bin})."
            ) from exc
        assert proc.stdout is not None
        killer = threading.Timer(10, proc.kill)
        killer.start()
        try:
            read = self._newest_log_records(proc.stdout, tail)
            code = proc.wait()
        finally:
            killer.cancel()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            proc.stdout.close()
        if code != 0:
            # What was read may be a message of the app, so it does not belong in the error.
            raise BridgeRequestError(
                504 if code == -signal.SIGKILL else 502,
                "Docker could not read the messages of this app.",
            )
        return read

    @staticmethod
    def _newest_log_records(
        stream: Any, tail: int
    ) -> tuple[list[tuple[int, str, bool]], bool]:
        """Reads a log to its end. See `_read_container_log`."""
        kept: deque[bytes] = deque()
        kept_bytes = 0
        parts = 0
        is_line_start = True
        while part := stream.readline(MAX_LOG_RECORD_BYTES):
            parts += 1
            if is_line_start:
                kept.append(part)
                kept_bytes += len(part)
                while kept_bytes > MAX_LOG_READ_BYTES:
                    kept_bytes -= len(kept.popleft())
                    parts = tail
            is_line_start = part.endswith(b"\n")
        records: list[tuple[int, str, bool]] = []
        time_ns = 0
        for raw in kept:
            text = raw.decode("utf-8", errors="replace")
            own_time = _log_time_ns(text)
            if own_time is not None:
                time_ns = own_time
                text = text[LOG_TIME_RE.match(text).end():]  # type: ignore[union-attr]
            clean = _ANSI_ESCAPE_RE.sub("", text.rstrip("\r\n"))
            records.append((time_ns, clean, not raw.endswith(b"\n")))
        return records, parts < tail

    def _validate_and_reload_caddy(self) -> None:
        self._run_docker(
            [
                "exec",
                self.caddy_container,
                "sh",
                "-c",
                "caddy validate --config /etc/caddy/Caddyfile && caddy reload --config /etc/caddy/Caddyfile",
            ],
            timeout=20,
        )

    def _resolve_caddy_route_path(self, slug: str) -> str:
        real_caddy_dir = ensure_real_directory(self.caddy_apps_dir, "caddyAppsDir")
        route_path = os.path.join(real_caddy_dir, f"{slug}.caddy")
        if os.path.islink(route_path):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: Caddy route for "{slug}" cannot be a symlink.',
            )
        if os.path.lexists(route_path) and os.path.realpath(
            route_path
        ) != os.path.join(real_caddy_dir, f"{slug}.caddy"):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: Caddy route for "{slug}" escapes directory.',
            )
        return route_path

    def _find_domain_owner(
        self, real_caddy_dir: str, domain: str, exclude_slug: str
    ) -> str | None:
        for entry in os.listdir(real_caddy_dir):
            if not entry.endswith(".caddy"):
                continue
            other_slug = entry[:-6]
            if other_slug == exclude_slug:
                continue
            full_path = os.path.join(real_caddy_dir, entry)
            if os.path.islink(full_path) or not os.path.isfile(full_path):
                continue
            try:
                with open(full_path, "r", encoding="utf-8") as fh:
                    if domain in _extract_domains_from_caddy_text(fh.read()):
                        return other_slug
            except OSError:
                continue
        return None

    def _resolve_core_caddy_path(self) -> str:
        os.makedirs(self.caddy_core_dir, mode=0o755, exist_ok=True)
        real_core_dir = ensure_real_directory(self.caddy_core_dir, "caddyCoreDir")
        route_path = os.path.join(real_core_dir, "dashboard.caddy")
        if os.path.islink(route_path):
            raise BridgeRequestError(
                400,
                "Security boundary violation: core Caddy route cannot be a symlink.",
            )
        return route_path

    def route_core_domain(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Applies the dashboard/MCP domain directly to Caddy's core.d/dashboard.caddy,
        validates & reloads Caddy, and atomically restores the prior working config
        if validation or reload fails.
        """
        raw_domain = payload.get("domain")
        domain = None if raw_domain is None else validate_domain(raw_domain)
        acme_email = validate_email(payload.get("acmeEmail"))

        with self._caddy_lock:
            if domain is not None and os.path.isdir(self.caddy_apps_dir):
                real_apps_dir = ensure_real_directory(
                    self.caddy_apps_dir, "caddyAppsDir"
                )
                owner = self._find_domain_owner(real_apps_dir, domain, "__core__")
                if owner is not None:
                    raise BridgeRequestError(
                        409,
                        f'Domain "{domain}" is already routed to app "{owner}".',
                    )

            route_path = self._resolve_core_caddy_path()
            previous_content: str | None = None
            if os.path.exists(route_path):
                with open(route_path, "r", encoding="utf-8") as fh:
                    previous_content = fh.read()

            if domain is not None:
                tls_line = f"\ttls {acme_email}\n" if acme_email else ""
                route_body = (
                    "# Managed by VPSAgent Host Runtime Bridge (Core Dashboard & MCP)\n"
                    f"{domain} {{\n"
                    f"{tls_line}"
                    "\tencode zstd gzip\n"
                    "\trequest_body {\n"
                    "\t\tmax_size 2MB\n"
                    "\t}\n"
                    "\thandle /mcp {\n"
                    "\t\treverse_proxy vpsagent-core:3001 {\n"
                    "\t\t\tflush_interval -1\n"
                    "\t\t}\n"
                    "\t}\n"
                    "\thandle {\n"
                    "\t\treverse_proxy vpsagent-core:3001\n"
                    "\t}\n"
                    "}\n"
                )
            else:
                route_body = (
                    "# Managed by VPSAgent Host Runtime Bridge (Local-only fallback)\n"
                    "127.0.0.1:80, localhost:80 {\n"
                    "\tencode zstd gzip\n"
                    "\trequest_body {\n"
                    "\t\tmax_size 2MB\n"
                    "\t}\n"
                    "\thandle /mcp {\n"
                    "\t\treverse_proxy vpsagent-core:3001 {\n"
                    "\t\t\tflush_interval -1\n"
                    "\t\t}\n"
                    "\t}\n"
                    "\thandle {\n"
                    "\t\treverse_proxy vpsagent-core:3001\n"
                    "\t}\n"
                    "}\n"
                )

            try:
                with open(route_path, "w", encoding="utf-8") as fh:
                    fh.write(route_body)
                os.chmod(route_path, 0o644)
                self._validate_and_reload_caddy()
            except Exception as exc:
                if previous_content is not None:
                    with open(route_path, "w", encoding="utf-8") as fh:
                        fh.write(previous_content)
                    os.chmod(route_path, 0o644)
                elif os.path.exists(route_path):
                    os.unlink(route_path)
                if isinstance(exc, BridgeRequestError):
                    raise BridgeRequestError(
                        422, f"Caddy HTTPS domain update failed: {exc}"
                    ) from exc
                raise BridgeRequestError(
                    500, f"Failed updating core Caddy domain: {exc}"
                ) from exc

            if domain is None:
                return {
                    "ok": True,
                    "domain": None,
                    "acmeEmail": None,
                    "httpsActive": False,
                    "tlsStatus": "inactive",
                    "tlsError": None,
                }

            https_active, tls_status, tls_error, *_ = self.tls_checker(domain, 4.0)
            return {
                "ok": True,
                "domain": domain,
                "acmeEmail": acme_email,
                "httpsActive": https_active,
                "tlsStatus": tls_status,
                "tlsError": tls_error,
            }

    def check_core_tls(self, payload: dict[str, Any]) -> dict[str, Any]:
        domain = validate_domain(payload.get("domain"))
        https_active, tls_status, tls_error, *validity = self.tls_checker(domain, 4.0)
        return {
            "domain": domain,
            "httpsActive": https_active,
            "tlsStatus": tls_status,
            "tlsError": tls_error,
            **(validity[0] if validity else {}),
        }

    def route_caddy(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        raw_domain = payload.get("domain")
        domain = None if raw_domain is None else validate_domain(raw_domain)
        extra_domains = validate_extra_domains(payload.get("extraDomains"), domain)
        internal_port = validate_port(payload.get("internalPort"))
        network_name = f"vpsagent-{slug}_app_net"

        with self._lock_for(slug):
            with self._caddy_lock:
                route_path = self._resolve_caddy_route_path(slug)
                real_caddy_dir = os.path.dirname(route_path)
                previous_content: str | None = None
                if os.path.exists(route_path):
                    with open(route_path, "r", encoding="utf-8") as fh:
                        previous_content = fh.read()

                if domain is None:
                    if os.path.exists(route_path):
                        os.unlink(route_path)
                        try:
                            self._validate_and_reload_caddy()
                        except Exception:
                            if previous_content is not None:
                                with open(route_path, "w", encoding="utf-8") as fh:
                                    fh.write(previous_content)
                                os.chmod(route_path, 0o644)
                            raise
                    self._run_docker(
                        ["network", "disconnect", network_name, self.caddy_container],
                        timeout=15,
                        check=False,
                    )
                    return {
                        "ok": True,
                        "slug": slug,
                        "domain": None,
                        "extraDomains": [],
                        "routed": False,
                        "wakesOnVisit": False,
                        "passwordProtected": self._read_app_password(slug) is not None,
                    }

                password = self._read_app_password(slug)
                if password is None and payload.get("requirePassword") is True:
                    raise BridgeRequestError(
                        409,
                        f'The password of "{slug}" is no longer on this server, so its address stays off. Turn the password on again on the app\'s Address page.',
                    )

                for wanted in [domain, *(extra["domain"] for extra in extra_domains)]:
                    owner = self._find_domain_owner(real_caddy_dir, wanted, slug)
                    if owner is not None:
                        raise BridgeRequestError(
                            409,
                            f'Domain "{wanted}" is already routed to app "{owner}".',
                        )

                connected_here = False
                connect_proc = self._run_docker(
                    ["network", "connect", network_name, self.caddy_container],
                    timeout=15,
                    check=False,
                )
                if connect_proc.returncode == 0:
                    connected_here = True
                else:
                    err_text = (
                        connect_proc.stderr or connect_proc.stdout or ""
                    ).lower()
                    if "not found" in err_text or "no such network" in err_text:
                        raise BridgeRequestError(
                            409,
                            f'App "{slug}" is not running yet (network "{network_name}" not found). Start the app before binding a public domain.',
                        )
                    if (
                        "already exists" not in err_text
                        and "already connected" not in err_text
                    ):
                        raise BridgeRequestError(
                            502,
                            redact_secrets(
                                (
                                    connect_proc.stderr
                                    or connect_proc.stdout
                                    or "Failed to attach Caddy network."
                                ).strip()
                            ),
                        )

                wakes_on_visit = payload.get("wakeOnVisit") is True
                previous_route = _parse_app_route(slug, previous_content or "")
                route_body = _render_app_route(
                    slug,
                    domain,
                    extra_domains,
                    internal_port,
                    password,
                    previous_route["checkToken"] if previous_route else None,
                    wakes_on_visit,
                )

                try:
                    with open(route_path, "w", encoding="utf-8") as fh:
                        fh.write(route_body)
                    os.chmod(route_path, 0o644)
                    self._validate_and_reload_caddy()
                except Exception as exc:
                    if previous_content is not None:
                        with open(route_path, "w", encoding="utf-8") as fh:
                            fh.write(previous_content)
                        os.chmod(route_path, 0o644)
                    elif os.path.exists(route_path):
                        os.unlink(route_path)
                    if connected_here:
                        self._run_docker(
                            [
                                "network",
                                "disconnect",
                                network_name,
                                self.caddy_container,
                            ],
                            timeout=15,
                            check=False,
                        )
                    if isinstance(exc, BridgeRequestError):
                        raise BridgeRequestError(
                            422, f"Caddy route validation failed: {exc}"
                        ) from exc
                    raise BridgeRequestError(
                        500, f"Failed writing Caddy route: {exc}"
                    ) from exc

                return {
                    "ok": True,
                    "slug": slug,
                    "domain": domain,
                    "extraDomains": extra_domains,
                    "routed": True,
                    "wakesOnVisit": wakes_on_visit,
                    "passwordProtected": password is not None,
                    "passwordUser": password["user"] if password else None,
                }

    def app_visits(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        For apps that may sleep: when the newest visit that worked ended (seconds since 1970,
        None if there is no note of one), how many requests or live connections are open, and
        whether the app's route really wakes it. If not, it must not fall asleep.

        Notes are limited in size, so failed requests can push out a visit. `notesSince` tells
        how far back they reach when they hold no visit; None means nothing was pushed out.
        An app that should have notes but whose notes cannot be read is left out.
        """
        raw_slugs = payload.get("slugs")
        if not isinstance(raw_slugs, list) or not 1 <= len(raw_slugs) <= MAX_STATUS_SLUGS:
            raise BridgeRequestError(400, f"Field 'slugs' must hold 1 to {MAX_STATUS_SLUGS} app slugs.")
        slugs = list(dict.fromkeys(validate_slug(item) for item in raw_slugs))
        proc = self._run_docker(
            ["exec", self.caddy_container, "sh", "-c", _READ_VISITS_SCRIPT, "visits", *slugs],
            timeout=20,
        )
        notes, _, upstreams_text = proc.stdout.partition("\n==\n")
        visits: dict[str, dict[str, Any]] = {
            slug: {
                "lastVisitAt": None,
                "notesSince": None,
                "openRequests": 0,
                "wakesOnVisit": self._route_wakes(slug),
            }
            for slug in slugs
        }
        unknown: set[str] = set()
        try:
            for line in notes.splitlines():
                slug, _, note = line.partition(" ")
                if slug not in visits or not note:
                    continue
                if note == "?":
                    unknown.add(slug)
                elif note.startswith("<"):
                    visits[slug]["notesSince"] = float(json.loads(note[1:])["ts"])
                else:
                    visits[slug]["lastVisitAt"] = float(json.loads(note)["ts"])
            for upstream in json.loads(upstreams_text):
                name = str(upstream["address"]).rpartition(":")[0]
                slug = name.removeprefix("vpsagent-app-")
                if slug != name and slug in visits:
                    visits[slug]["openRequests"] += int(upstream["num_requests"])
        except (ValueError, KeyError, TypeError) as exc:
            # "Not known" must never look like "nobody is there".
            raise BridgeRequestError(502, "Caddy's answer about visits could not be read.") from exc
        # Without a route that wakes there are no notes. That app is reported, to be repaired.
        return {
            "visits": {
                slug: seen
                for slug, seen in visits.items()
                if slug not in unknown or not seen["wakesOnVisit"]
            }
        }

    def _route_wakes(self, slug: str) -> bool:
        try:
            with open(self._resolve_caddy_route_path(slug), "r", encoding="utf-8") as fh:
                route = _parse_app_route(slug, fh.read())
        except (OSError, UnicodeDecodeError):
            return False
        return bool(route and route["wakesOnVisit"])

    def _app_password_path(self, slug: str) -> str:
        return os.path.join(self.app_passwords_dir, f"{validate_slug(slug)}.json")

    def _read_app_password(self, slug: str) -> dict[str, str] | None:
        """
        User name and password hash of an app, or None without a password. An unreadable
        file stops the caller: it must never count as "no password".
        """
        path = self._app_password_path(slug)
        if not os.path.lexists(path):
            return None
        text = _read_regular_file_nofollow(path, 4096, f'Password file of "{slug}"')
        try:
            saved = json.loads(text)
            user, hashed = saved["user"], saved["hash"]
            if APP_PASSWORD_USER_PATTERN.match(user) and BCRYPT_HASH_RE.fullmatch(hashed):
                return {"user": user, "hash": hashed}
        except (ValueError, KeyError, TypeError):
            pass
        raise BridgeRequestError(
            409,
            f'The saved password of "{slug}" is damaged. Set a new one on the app\'s Address page.',
        )

    def _write_app_password(self, slug: str, record: dict[str, str] | None) -> None:
        path = self._app_password_path(slug)
        if record is None:
            if os.path.lexists(path):
                os.unlink(path)
            return
        os.makedirs(self.app_passwords_dir, mode=0o700, exist_ok=True)
        ensure_real_directory(self.app_passwords_dir, "app passwords")
        self._replace_file(path, json.dumps(record), 0o600)

    @staticmethod
    def _replace_file(path: str, text: str, mode: int) -> None:
        """Swaps the whole file at once, so a full disk never leaves half of one."""
        tmp_path = f"{path}.{secrets.token_hex(6)}.tmp"
        fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        try:
            with os.fdopen(fd, "w", encoding="utf-8") as fh:
                fh.write(text)
            os.chmod(tmp_path, mode)
            os.replace(tmp_path, path)
        except BaseException:
            os.unlink(tmp_path)
            raise

    def _hash_app_password(self, password: str) -> str:
        """Hashes with Caddy's own command. The password goes in through stdin only."""
        base = [self.docker_bin, "exec", "-i", self.caddy_container, "caddy", "hash-password"]
        proc = None
        # Older Caddy versions always use bcrypt and do not know these options.
        for options in (
            ["--algorithm", "bcrypt", "--bcrypt-cost", str(APP_PASSWORD_BCRYPT_COST)],
            [],
        ):
            proc = self._run_cmd(
                [*base, *options],
                label="Docker",
                timeout=30,
                check=False,
                stdin_text=f"{password}\n",
            )
            if proc.returncode == 0 or "unknown flag" not in (proc.stderr or ""):
                break
        hashed = (proc.stdout or "").strip() if proc and proc.returncode == 0 else ""
        if not BCRYPT_HASH_RE.fullmatch(hashed):
            raise BridgeRequestError(
                502, "Caddy, the web server of VPSAgent, could not prepare the password. Is it running?"
            )
        return hashed

    def _rewrite_app_routes(self, passwords: dict[str, dict[str, str] | None]) -> None:
        """
        Gives each app this password (None for none) and writes its route again, all or
        nothing. The caller holds `_caddy_lock`.
        """
        old_routes: dict[str, str] = {}
        new_routes: dict[str, str] = {}
        old_files: dict[str, str | None] = {}
        for slug, record in passwords.items():
            path = self._app_password_path(slug)
            old_files[slug] = (
                _read_regular_file_nofollow(path, 4096, f'Password file of "{slug}"')
                if os.path.lexists(path)
                else None
            )
            route_path = self._resolve_caddy_route_path(slug)
            if not os.path.exists(route_path):
                continue
            old_routes[slug] = _read_regular_file_nofollow(
                route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
            )
            route = _parse_app_route(slug, old_routes[slug])
            if route is None:
                raise BridgeRequestError(
                    409, f'The address of "{slug}" was changed by hand. Save it again on its Address page first.'
                )
            new_routes[slug] = _render_app_route(
                slug,
                route["domain"],
                route["extraDomains"],
                route["internalPort"],
                record,
                route["checkToken"],
                route["wakesOnVisit"],
            )

        def write_routes(routes: dict[str, str]) -> None:
            for name, text in routes.items():
                self._replace_file(self._resolve_caddy_route_path(name), text, 0o644)

        try:
            # Clear sync flag before modifying routes so a timed-out reload or interrupted
            # rollback never reports an unsynced route as protected.
            if new_routes:
                self._caddy_passwords_synced = False
            # A password is saved before the route uses it and deleted after, so that a crash
            # in between can only leave an app closed.
            for slug, record in passwords.items():
                if record is not None:
                    self._write_app_password(slug, record)
            write_routes(new_routes)
            if new_routes:
                self._validate_and_reload_caddy()
            for slug, record in passwords.items():
                if record is None:
                    self._write_app_password(slug, None)
            if new_routes:
                self._caddy_passwords_synced = True
        except Exception as exc:
            self._caddy_passwords_synced = False
            rolled_back = True
            try:
                write_routes(old_routes)
                for slug, text in old_files.items():
                    if text is None:
                        self._write_app_password(slug, None)
                    else:
                        os.makedirs(self.app_passwords_dir, mode=0o700, exist_ok=True)
                        ensure_real_directory(self.app_passwords_dir, "app passwords")
                        self._replace_file(self._app_password_path(slug), text, 0o600)
            except Exception:
                rolled_back = False
            if old_routes and rolled_back:
                try:
                    # After a time limit Caddy may already use the new files.
                    self._validate_and_reload_caddy()
                    self._caddy_passwords_synced = True
                except Exception:
                    rolled_back = False
                    self._caddy_passwords_synced = False
            if not rolled_back:
                had_password = any(v is not None for v in old_files.values())
                if had_password:
                    raise BridgeRequestError(
                        422,
                        "Caddy did not accept the change, and restoring the previous password protection "
                        "could not be confirmed — visitors may currently have access. Open the app's "
                        f"Address page and save the password again: {exc}",
                    ) from exc
                raise BridgeRequestError(
                    422, f"Caddy did not accept the change, so the password was not turned on: {exc}"
                ) from exc
            raise BridgeRequestError(
                422, f"Caddy did not accept the change, so nothing was changed: {exc}"
            ) from exc

    def route_protected_app(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        `route_caddy` for an app that has a password. It has its own path so that an older
        bridge refuses the request instead of ignoring the password.
        """
        return self.route_caddy({**payload, "requirePassword": True})

    def _route_has_basic_auth(self, slug: str) -> bool | None:
        """None when no route file exists; True if the active Caddy route requires basic_auth."""
        route_path = self._resolve_caddy_route_path(slug)
        if not os.path.exists(route_path):
            return None
        try:
            text = _read_regular_file_nofollow(
                route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
            )
        except BridgeRequestError:
            return False
        return "\tbasic_auth {" in text or "\n\tbasic_auth " in text

    def reconcile_app_passwords(self) -> None:
        """On startup: re-apply saved app passwords and reload Caddy so live config matches disk."""
        with self._caddy_lock:
            if not os.path.isdir(self.app_passwords_dir):
                self._caddy_passwords_synced = True
                return
            to_fix: dict[str, dict[str, str]] = {}
            has_protected_route = False
            try:
                names = sorted(os.listdir(self.app_passwords_dir))
            except OSError:
                return
            for name in names:
                if not name.endswith(".json"):
                    continue
                slug = name[:-5]
                if not SLUG_PATTERN.match(slug):
                    continue
                try:
                    record = self._read_app_password(slug)
                    route_auth = self._route_has_basic_auth(slug)
                except BridgeRequestError as exc:
                    # One damaged app must never keep the whole bridge from starting.
                    sys.stderr.write(f"[vpsagent-runtime] Password check of {slug} skipped: {exc}\n")
                    continue
                if record is None:
                    continue
                if route_auth is False:
                    to_fix[slug] = record
                elif route_auth is True:
                    has_protected_route = True
            if to_fix:
                try:
                    self._rewrite_app_routes(to_fix)
                except BridgeRequestError as exc:
                    self._caddy_passwords_synced = False
                    sys.stderr.write(f"[vpsagent-runtime] Password reconciliation failed: {exc}\n")
            elif has_protected_route:
                try:
                    self._validate_and_reload_caddy()
                    self._caddy_passwords_synced = True
                except BridgeRequestError as exc:
                    self._caddy_passwords_synced = False
                    sys.stderr.write(f"[vpsagent-runtime] Password reconciliation reload failed: {exc}\n")
            else:
                self._caddy_passwords_synced = True

    def app_password(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Reads (`action` "status"), sets ("set"), copies ("copy", from `copyFrom`) or removes
        ("remove") the password of an app. `alsoSlugs` are its previews, which always have
        the same one. The answer never contains the hash.
        """
        slug = validate_slug(payload.get("slug"))
        action = payload.get("action")
        also = payload.get("alsoSlugs", [])
        if not isinstance(also, list) or len(also) > MAX_STATUS_SLUGS:
            raise BridgeRequestError(400, "Field 'alsoSlugs' must be a short list.")
        slugs = list(dict.fromkeys([slug, *(validate_slug(item) for item in also)]))

        record: dict[str, str] | None = None
        if action == "set":
            user = payload.get("user")
            password = payload.get("password")
            if not isinstance(user, str) or not APP_PASSWORD_USER_PATTERN.match(user):
                raise BridgeRequestError(400, "The user name has characters that are not allowed.")
            if not isinstance(password, str) or not APP_PASSWORD_PATTERN.match(password):
                raise BridgeRequestError(400, "The password must have 12 to 72 plain characters.")
            record = {"user": user, "hash": self._hash_app_password(password)}
        elif action not in ("status", "copy", "remove"):
            raise BridgeRequestError(400, "Field 'action' is not known.")

        with self._caddy_lock:
            if action == "status":
                record = self._read_app_password(slug)
                if record is not None:
                    route_auth = self._route_has_basic_auth(slug)
                    if route_auth is False:
                        # A crash left the password saved on disk without basic_auth in the route file.
                        record = None
                    elif route_auth is True and not self._caddy_passwords_synced:
                        # Confirm Caddy actually loaded the protected route before reporting protected.
                        try:
                            self._validate_and_reload_caddy()
                            self._caddy_passwords_synced = True
                        except BridgeRequestError:
                            record = None
            else:
                if action == "copy":
                    source = validate_slug(payload.get("copyFrom"))
                    record = self._read_app_password(source)
                    if record is None:
                        raise BridgeRequestError(
                            409,
                            f'The password of "{source}" is no longer on this server. Turn it on again on its Address page.',
                        )
                self._rewrite_app_routes(dict.fromkeys(slugs, record))
        return {
            "slug": slug,
            "passwordProtected": record is not None,
            "passwordUser": record["user"] if record else None,
        }

    def check_app_addresses(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Visits every saved address of an app. The addresses come from the app's own route
        file and never from the request, so this cannot be used to look at other servers.
        """
        slug = validate_slug(payload.get("slug"))
        expect_password = payload.get("expectPassword") is True
        server_ips = _host_public_ips()
        raw_ip = payload.get("serverIp")
        if isinstance(raw_ip, str):
            try:
                server_ips.add(str(ipaddress.ip_address(raw_ip)))
            except ValueError:
                pass
        if not self._address_check_lock.acquire(timeout=20):
            raise BridgeRequestError(429, "Another address check is still running. Try again shortly.")
        try:
            with self._caddy_lock:
                password = self._read_app_password(slug)
                route = self._read_checkable_route(
                    slug, password, skip_legacy_rewrite=expect_password and password is None
                )
            if route is None:
                return {"slug": slug, "addresses": []}
            addresses = [{"domain": route["domain"], "redirect": False}, *route["extraDomains"]]
            results: dict[str, dict[str, Any]] = {}
            waiting = list(reversed(addresses))

            def work() -> None:
                while waiting:
                    try:
                        address = waiting.pop()
                    except IndexError:
                        return
                    results[address["domain"]] = _check_address(
                        address,
                        main_domain=route["domain"],
                        token=route["checkToken"],
                        needs_password=(password is not None) or expect_password,
                        server_ips=server_ips,
                        resolver=self.address_resolver,
                        probe=self.address_probe,
                    )

            threads = [
                threading.Thread(target=work, daemon=True, name="vpsagent-address")
                for _ in range(min(6, len(addresses)))
            ]
            deadline = time.monotonic() + 20.0
            for thread in threads:
                thread.start()
            for thread in threads:
                thread.join(max(0.0, deadline - time.monotonic()))
            waiting.clear()
            return {
                "slug": slug,
                "addresses": [
                    results.get(address["domain"])
                    or {**address, "state": "unknown", "reason": "too_slow", "pointsTo": []}
                    for address in addresses
                ],
            }
        finally:
            self._address_check_lock.release()

    def _read_checkable_route(
        self,
        slug: str,
        password: dict[str, str] | None,
        *,
        skip_legacy_rewrite: bool = False,
    ) -> dict[str, Any] | None:
        """The app's route. One from before this check existed first gets its marker."""
        route_path = self._resolve_caddy_route_path(slug)

        def read() -> dict[str, Any] | None:
            if not os.path.exists(route_path):
                return None
            text = _read_regular_file_nofollow(
                route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
            )
            return _parse_app_route(slug, text)

        route = read()
        if route is not None and route["checkToken"] is None and not skip_legacy_rewrite:
            try:
                self._rewrite_app_routes({slug: password})
            except BridgeRequestError:
                return route
            route = read()
        return route

    def remove_workload(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        raw_remove = payload.get("removeFiles", False)
        if not isinstance(raw_remove, bool):
            raise BridgeRequestError(400, "Field 'removeFiles' must be a boolean.")
        remove_files = raw_remove
        network_name = f"vpsagent-{slug}_app_net"

        self.big_backups.stop_for(slug, "The app was deleted meanwhile.")
        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(
                self.apps_root, slug, require_exists=False
            )
            compose_path = os.path.join(app_dir, "docker-compose.yml")
            if os.path.exists(app_dir) and os.path.lexists(compose_path):
                try:
                    with self._validated_compose_context(app_dir, slug) as (
                        validated_compose,
                        project_dir,
                    ):
                        self._run_docker(
                            [
                                *self._compose_cmd_base(
                                    slug, project_dir, validated_compose
                                ),
                                "down",
                                "--remove-orphans",
                            ],
                            timeout=60,
                            check=True,
                        )
                except BridgeRequestError as exc:
                    if exc.status_code != 400:
                        raise
                    self._compose_down_by_project(slug)
            else:
                self._compose_down_by_project(slug)

            with self._caddy_lock:
                self._run_docker(
                    ["network", "disconnect", network_name, self.caddy_container],
                    timeout=15,
                    check=False,
                )
                route_path = self._resolve_caddy_route_path(slug)
                if os.path.exists(route_path):
                    with open(route_path, "r", encoding="utf-8") as fh:
                        previous_content = fh.read()
                    os.unlink(route_path)
                    try:
                        self._validate_and_reload_caddy()
                    except Exception:
                        with open(route_path, "w", encoding="utf-8") as fh:
                            fh.write(previous_content)
                        os.chmod(route_path, 0o644)
                        raise
                # Also when sleeping was switched off before. The capital T of the date keeps this
                # away from the notes of an app with a longer name.
                self._run_docker(
                    ["exec", self.caddy_container, "sh", "-c", _REMOVE_VISITS_SCRIPT, "visits", slug],
                    timeout=15,
                    check=False,
                )
                # Kept with the app's files, and also when an AI deletes the app: creating
                # it again must not be a way around the password.
                if remove_files and payload.get("keepPassword") is not True:
                    self._write_app_password(slug, None)

            if remove_files and os.path.exists(app_dir):
                shutil.rmtree(app_dir)

            self._run_docker(
                [
                    "rmi",
                    "-f",
                    f"vpsagent-app-{slug}:latest",
                    f"vpsagent-app-{slug}:previous",
                ],
                timeout=20,
                check=False,
            )

            self._clear_host_health(slug)
            self._databases_up_for_backup.discard(slug)
            return {"ok": True, "slug": slug}

    def rollback_app(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        latest_tag = f"vpsagent-app-{slug}:latest"
        prev_tag = f"vpsagent-app-{slug}:previous"

        with self._lock_for(slug):
            prev_proc = self._run_docker(
                ["image", "inspect", "--format", "{{.Id}}", prev_tag],
                timeout=15,
                check=False,
            )
            if prev_proc.returncode != 0 or not prev_proc.stdout.strip():
                raise BridgeRequestError(
                    404,
                    f'No previous build image is available to roll back "{slug}".',
                )
            prev_id = prev_proc.stdout.strip().splitlines()[0].strip()

            cur_proc = self._run_docker(
                ["image", "inspect", "--format", "{{.Id}}", latest_tag],
                timeout=15,
                check=False,
            )
            cur_id = (
                cur_proc.stdout.strip().splitlines()[0].strip()
                if cur_proc.returncode == 0 and cur_proc.stdout.strip()
                else None
            )

            self._run_docker(["tag", prev_id, latest_tag], timeout=15, check=True)
            swapped = False
            if cur_id and cur_id != prev_id:
                swap_proc = self._run_docker(
                    ["tag", cur_id, prev_tag], timeout=15, check=False
                )
                swapped = swap_proc.returncode == 0

            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            try:
                with self._validated_compose_context(
                    app_dir,
                    slug,
                    prepare_volumes=True,
                    recursive_chown=False,
                    require_gpu_if_requested=True,
                ) as (compose_path, project_dir):
                    base = self._compose_cmd_base(slug, project_dir, compose_path)
                    self._clear_host_health(slug)
                    self._databases_up_for_backup.discard(slug)
                    self._run_docker(
                        [*base, "up", "-d", "--remove-orphans"], timeout=180
                    )
                    status = self._compose_status(slug, project_dir, compose_path)
                    status = self._resolve_overall_status(slug, status)
            except Exception:
                if cur_id:
                    self._run_docker(
                        ["tag", cur_id, latest_tag], timeout=15, check=False
                    )
                self._run_docker(
                    ["tag", prev_id, prev_tag], timeout=15, check=False
                )
                raise
            return {
                "ok": True,
                "slug": slug,
                "status": status,
                "swapped": swapped,
            }

    @staticmethod
    def _is_backup_excluded_filename(name: str) -> bool:
        return name in SECRET_FILE_BASENAMES or bool(
            BACKUP_SECRET_BASENAME_RE.match(name)
        )

    def _copy_regular_file_for_backup(
        self, src_path: str, dst_path: str, remaining_budget: list[int]
    ) -> bool:
        name = os.path.basename(src_path)
        if self._is_backup_excluded_filename(name):
            return False
        open_flags = (
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            fd = os.open(src_path, open_flags)
        except OSError as exc:
            if exc.errno in (
                errno.ENOENT,
                errno.ELOOP,
                errno.ENOTDIR,
                errno.ENXIO,
                errno.EISDIR,
            ):
                return False
            raise
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return False
            remaining_budget[0] -= st.st_size
            if remaining_budget[0] < 0:
                raise BridgeRequestError(
                    413,
                    "Backup data exceeds maximum staging size limit (200 MB).",
                )
            os.makedirs(os.path.dirname(dst_path), mode=0o750, exist_ok=True)
            with os.fdopen(fd, "rb") as src_fh:
                fd = -1
                with open(dst_path, "wb") as dst_fh:
                    shutil.copyfileobj(src_fh, dst_fh, length=65536)
            return True
        finally:
            if fd >= 0:
                os.close(fd)

    def _copy_safe_tree_for_backup(
        self,
        src_dir: str,
        dst_dir: str,
        *,
        remaining_budget: list[int],
        skip_rel_prefixes: tuple[str, ...] = (),
    ) -> int:
        if not os.path.lexists(src_dir) or os.path.islink(src_dir) or not os.path.isdir(src_dir):
            return 0
        copied = 0
        for root, dirs, files in os.walk(src_dir, followlinks=False):
            rel_root = os.path.relpath(root, src_dir)
            if rel_root == ".":
                rel_root = ""
            # Prune symlinks and skipped prefixes
            kept_dirs: list[str] = []
            for d in sorted(dirs):
                full_d = os.path.join(root, d)
                if os.path.islink(full_d):
                    continue
                rel_d = os.path.join(rel_root, d) if rel_root else d
                norm_d = rel_d.replace(os.sep, "/")
                if any(
                    norm_d == p or norm_d.startswith(p + "/")
                    for p in skip_rel_prefixes
                ):
                    continue
                kept_dirs.append(d)
            dirs[:] = kept_dirs

            for fname in sorted(files):
                full_f = os.path.join(root, fname)
                if os.path.islink(full_f):
                    continue
                if self._is_backup_excluded_filename(fname):
                    continue
                rel_f = os.path.join(rel_root, fname) if rel_root else fname
                out_f = os.path.join(dst_dir, rel_f)
                if self._copy_regular_file_for_backup(
                    full_f, out_f, remaining_budget
                ):
                    copied += 1
        return copied

    def _postgres_service_state(
        self, slug: str, project_dir: str, compose_path: str
    ) -> str:
        proc = self._run_docker(
            [
                *self._compose_cmd_base(slug, project_dir, compose_path),
                "ps",
                "-a",
                "--format",
                "json",
                "postgres",
            ],
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            return "unknown"
        rows = parse_compose_ps_output(proc.stdout)
        if not rows:
            return "stopped"
        matched = [
            r
            for r in rows
            if str(r.get("Service", "")).strip().lower() == "postgres"
            or "postgres" in str(r.get("Name", "")).strip().lower()
        ]
        if not matched:
            has_service_field = any(
                bool(str(r.get("Service", "")).strip()) for r in rows
            )
            if has_service_field:
                return "stopped"
            matched = rows
        for r in matched:
            state = str(r.get("State", "")).strip().lower()
            if state in ("running", "restarting", "paused", "created"):
                return "running"
        return "stopped"

    def _start_database_for_backup(self, slug: str, project_dir: str, compose_path: str) -> None:
        """Only the database of a sleeping app, not the app. The caller holds the app's lock."""
        base = self._compose_cmd_base(slug, project_dir, compose_path)
        # In this order, and `_database_backup_mark` reads the other way round: whoever sees the
        # new count then also sees the flag.
        self._databases_up_for_backup.add(slug)
        self._database_backup_starts[slug] = self._database_backup_starts.get(slug, 0) + 1
        try:
            self._run_docker([*base, "up", "-d", "--no-deps", "--no-recreate", "postgres"], timeout=60)
            give_up_at = time.monotonic() + 45
            while True:
                ready = self._run_docker(
                    [
                        *base, "exec", "-T", "postgres", "sh", "-c",
                        # Over TCP, because the first start answers on its socket before it is done.
                        'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
                    ],
                    timeout=10,
                    check=False,
                )
                if ready.returncode == 0:
                    return
                if time.monotonic() >= give_up_at:
                    raise BridgeRequestError(502, "It did not get ready in time.")
                time.sleep(0.5)
        except (BridgeRequestError, OSError, subprocess.TimeoutExpired) as exc:
            raise BridgeRequestError(
                502, f'The database of the sleeping app "{slug}" could not be started for the backup: {exc}'
            ) from exc

    def _database_backup_mark(self, slug: str) -> tuple[bool, int]:
        starts = self._database_backup_starts.get(slug, 0)
        return slug in self._databases_up_for_backup, starts

    def _database_was_up_for_backup(self, slug: str, before: tuple[bool, int]) -> bool:
        """Whether Docker's answer since `before` may show a database that only runs to be copied."""
        return before[0] or self._database_backup_mark(slug) != before

    def _stop_database_after_backup(self, slug: str, project_dir: str, compose_path: str) -> None:
        try:
            self._run_docker(
                [*self._compose_cmd_base(slug, project_dir, compose_path), "stop", "postgres"], timeout=60
            )
        except (BridgeRequestError, OSError, subprocess.TimeoutExpired) as exc:
            # The backup itself is fine. The next start or stop of the app puts this right.
            sys.stderr.write(f"[vpsagent-runtime] Database of {slug} still runs after its backup: {redact_secrets(str(exc))}\n")
        else:
            self._databases_up_for_backup.discard(slug)

    def _collect_app_backup_into(
        self,
        slug: str,
        target_dir: str,
        remaining_budget: list[int],
        *,
        recovery: bool = False,
        start_database: bool = False,
    ) -> dict[str, Any]:
        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=True)
        os.makedirs(target_dir, mode=0o750, exist_ok=True)
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        has_compose = os.path.isfile(compose_path) and not os.path.islink(compose_path)
        copied_compose = (
            has_compose
            if recovery
            else self._copy_regular_file_for_backup(
                compose_path,
                os.path.join(target_dir, "docker-compose.yml"),
                remaining_budget,
            )
        )
        if not recovery:
            self._copy_regular_file_for_backup(
                os.path.join(app_dir, "probe.json"),
                os.path.join(target_dir, "probe.json"),
                remaining_budget,
            )

        pg_status = "none"
        pg_state = "none"
        has_postgres = False
        if has_compose:
            try:
                with self._validated_compose_context(app_dir, slug) as (
                    tmp_compose,
                    project_dir,
                ), ExitStack() as afterwards:
                    with open(tmp_compose, "r", encoding="utf-8") as cfh:
                        rendered_doc = json.load(cfh)
                    services = (
                        rendered_doc.get("services")
                        if isinstance(rendered_doc, dict)
                        else None
                    )
                    has_postgres = isinstance(services, dict) and "postgres" in services
                    if has_postgres:
                        pg_state = self._postgres_service_state(
                            slug, project_dir, tmp_compose
                        )
                        if pg_state == "stopped" and start_database:
                            afterwards.callback(self._stop_database_after_backup, slug, project_dir, tmp_compose)
                            self._start_database_for_backup(slug, project_dir, tmp_compose)
                            pg_state = "running"
                        if pg_state == "running":
                            dump_path = os.path.join(target_dir, "postgres.dump" if recovery else "postgres.sql")
                            base = self._compose_cmd_base(slug, project_dir, tmp_compose)
                            proc: subprocess.Popen[bytes] | None = None
                            timed_out = False
                            timer: threading.Timer | None = None
                            stderr_thread: threading.Thread | None = None
                            stderr_chunks: list[bytes] = []
                            stderr_kept = 0
                            try:
                                proc = subprocess.Popen(
                                    [
                                        self.docker_bin,
                                        *base,
                                        "exec",
                                        "-T",
                                        "postgres",
                                        "sh",
                                        "-c",
                                        ('pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
                                         if recovery else 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"'),
                                    ],
                                    shell=False,
                                    env=_sanitized_subprocess_env(),
                                    stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE,
                                )

                                def _kill_on_timeout() -> None:
                                    nonlocal timed_out
                                    timed_out = True
                                    if proc is not None and proc.poll() is None:
                                        try:
                                            proc.kill()
                                        except OSError:
                                            pass

                                def _drain_stderr() -> None:
                                    nonlocal stderr_kept
                                    assert proc is not None and proc.stderr is not None
                                    try:
                                        while True:
                                            err_chunk = proc.stderr.read(4096)
                                            if not err_chunk:
                                                break
                                            if stderr_kept < 4096:
                                                take = err_chunk[: 4096 - stderr_kept]
                                                stderr_chunks.append(take)
                                                stderr_kept += len(take)
                                    except OSError:
                                        pass

                                timer = threading.Timer(90.0, _kill_on_timeout)
                                timer.daemon = True
                                timer.start()

                                stderr_thread = threading.Thread(
                                    target=_drain_stderr, daemon=True
                                )
                                stderr_thread.start()

                                written = 0
                                assert proc.stdout is not None
                                with open(dump_path, "wb") as dfh:
                                    while True:
                                        chunk = proc.stdout.read(65536)
                                        if not chunk:
                                            break
                                        if written + len(chunk) > remaining_budget[0]:
                                            proc.kill()
                                            raise BridgeRequestError(
                                                413,
                                                "Database dump exceeds backup size limit (200 MB).",
                                            )
                                        dfh.write(chunk)
                                        written += len(chunk)

                                rc = proc.wait(timeout=10)
                                stderr_thread.join(timeout=2)
                                stderr_bytes = b"".join(stderr_chunks)
                                if timed_out or rc != 0:
                                    err_detail = redact_secrets(
                                        stderr_bytes.decode(
                                            "utf-8", errors="replace"
                                        ).strip()
                                    )[:200]
                                    raise BridgeRequestError(
                                        502,
                                        f'Failed to dump running Postgres database for "{slug}"'
                                        + (f": {err_detail}" if err_detail else "")
                                        + "; refusing to copy live database files.",
                                    )
                                remaining_budget[0] -= written
                                pg_status = "pg_dump"
                            except BridgeRequestError:
                                if proc is not None and proc.poll() is None:
                                    proc.kill()
                                    try:
                                        proc.wait(timeout=5)
                                    except (OSError, subprocess.TimeoutExpired):
                                        pass
                                if os.path.exists(dump_path):
                                    os.unlink(dump_path)
                                raise
                            except (OSError, subprocess.TimeoutExpired) as exc:
                                if proc is not None and proc.poll() is None:
                                    proc.kill()
                                    try:
                                        proc.wait(timeout=5)
                                    except (OSError, subprocess.TimeoutExpired):
                                        pass
                                if os.path.exists(dump_path):
                                    os.unlink(dump_path)
                                raise BridgeRequestError(
                                    502,
                                    f'Failed to dump running Postgres database for "{slug}": {exc}; refusing to copy live database files.',
                                ) from exc
                            finally:
                                if timer is not None:
                                    timer.cancel()
                                if proc is not None:
                                    if proc.stdout is not None:
                                        proc.stdout.close()
                                    if proc.stderr is not None:
                                        proc.stderr.close()
                                if stderr_thread is not None:
                                    stderr_thread.join(timeout=1)
                        elif pg_state == "unknown":
                            raise BridgeRequestError(
                                502,
                                f'Could not verify Postgres container state for "{slug}"; refusing to copy potentially live database files.',
                            )
                        else:
                            pg_status = "skipped_stopped"
            except BridgeRequestError as exc:
                if recovery or exc.status_code in (413, 502):
                    raise
                pg_state = "unknown"
                pg_status = "skipped_stopped" if has_postgres else "none"

        if recovery:
            if not copied_compose or (has_postgres and pg_status != "pg_dump"):
                raise BridgeRequestError(409, "Recovery points require a valid app and a running attached Postgres.")
            return {
                "slug": slug,
                "services": sorted(services),
                "format": "vpsagent-recovery-1",
            }
        skip_prefixes = ("postgres",) if (has_postgres and pg_state != "stopped") else ()
        data_files = self._copy_safe_tree_for_backup(
            os.path.join(app_dir, "data"),
            os.path.join(target_dir, "data"),
            remaining_budget=remaining_budget,
            skip_rel_prefixes=skip_prefixes,
        )
        workspace_dir = os.path.join(app_dir, "workspace")
        return {
            "slug": slug,
            "composeIncluded": copied_compose,
            "postgresDump": pg_status,
            "dataFilesCopied": data_files,
            # The kept ./workspace folder (e.g. T3 Code projects) is deliberately NOT
            # archived: it is usually large (dependencies, build output) and would blow the
            # 100 MB download cap. Projects should live in Git; this flag says so explicitly.
            "workspaceExcluded": os.path.isdir(workspace_dir)
            and not os.path.islink(workspace_dir),
        }

    def _package_staging_dir_to_tar_gz(
        self, staging_dir: str, prefix_name: str
    ) -> str:
        fd, tar_path = tempfile.mkstemp(prefix="vpsagent-backup-", suffix=".tar.gz")
        os.close(fd)
        os.chmod(tar_path, 0o600)
        try:
            with tarfile.open(tar_path, "w:gz", compresslevel=1) as tf:
                for root, dirs, files in os.walk(staging_dir, followlinks=False):
                    dirs.sort()
                    for fname in sorted(files):
                        full_path = os.path.join(root, fname)
                        if os.path.islink(full_path):
                            continue
                        rel = os.path.relpath(full_path, staging_dir)
                        arcname = f"{prefix_name}/{rel.replace(os.sep, '/')}"
                        tf.add(full_path, arcname=arcname, recursive=False)
                        # Packed: free the copy now, so the copy and the archive never
                        # need the full space at the same time.
                        os.unlink(full_path)
            archive_size = os.path.getsize(tar_path)
            if archive_size > MAX_BACKUP_ARCHIVE_BYTES:
                raise BridgeRequestError(
                    413,
                    "Backup archive exceeds the 100 MB download limit.",
                )
            return tar_path
        except Exception:
            if os.path.exists(tar_path):
                os.unlink(tar_path)
            raise

    def _archive_data(self, archive: tarfile.TarFile, data: str, budget: list[int], postgres: bool) -> None:
        if not os.path.exists(data):
            return

        def fail(error: OSError) -> None:
            raise error

        count = 0
        for root, dirs, files, parent in os.fwalk(data, onerror=fail, follow_symlinks=False):
            if postgres and root == data and "postgres" in dirs:
                dirs.remove("postgres")
            dirs[:] = [name for name in dirs if not self._is_backup_excluded_filename(name)]
            for name in files:
                if self._is_backup_excluded_filename(name):
                    continue
                if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
                    continue
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(name, flags, dir_fd=parent), "rb") as source:
                    info = os.fstat(source.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        raise BridgeRequestError(409, "Cannot safely archive linked data files.")
                    budget[0] -= info.st_size
                    count += 1
                    if budget[0] < 0 or count > 20000:
                        raise BridgeRequestError(413, "App exceeds recovery point limits.")
                    relative = os.path.relpath(os.path.join(root, name), data)
                    member = tarfile.TarInfo("data/" + relative)
                    member.mode = info.st_mode & 0o777
                    member.size = info.st_size
                    member.mtime = int(info.st_mtime)
                    archive.addfile(member, source)

    def create_recovery_point(self, payload: dict[str, Any]) -> tuple[str, str]:
        slug = validate_slug(payload.get("slug"))
        budget = [MAX_BACKUP_STAGING_BYTES]
        with self._track_heavy_job("backup", slug), self._lock_for(slug), tempfile.TemporaryDirectory() as staging:
            app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=True)
            data = _validate_no_symlink_volume_source(app_dir, "data", slug)
            manifest = self._collect_app_backup_into(slug, staging, budget, recovery=True)
            manifest_path = os.path.join(staging, "manifest.json")
            with open(manifest_path, "w", encoding="utf-8") as output:
                json.dump(manifest, output)
            descriptor, path = tempfile.mkstemp(prefix="vpsagent-recovery-")
            try:
                with os.fdopen(descriptor, "wb") as output, tarfile.open(
                    fileobj=output, mode="w:gz", compresslevel=1
                ) as archive:
                    archive.add(manifest_path, arcname="manifest.json")
                    postgres = "postgres" in manifest["services"]
                    if postgres:
                        archive.add(os.path.join(staging, "postgres.dump"), arcname="postgres.dump")
                    self._archive_data(archive, data, budget, postgres)
                if os.path.getsize(path) > MAX_BACKUP_ARCHIVE_BYTES:
                    raise BridgeRequestError(413, "Recovery point exceeds 100 MB.")
                return path, f"{slug}.tar.gz"
            except Exception:
                os.unlink(path)
                raise

    def _unpack_recovery(self, source: Any, staging: str, slug: str, services: list[str]) -> None:
        invalid = BridgeRequestError(400, "Invalid or incompatible recovery point.")
        remaining = MAX_BACKUP_STAGING_BYTES + 4096
        seen: set[str] = set()
        postgres = "postgres" in services
        os.mkdir(os.path.join(staging, "data"), 0o755)
        with tarfile.open(fileobj=source, mode="r|gz") as archive:
            for member in archive:
                parts = member.name.split("/")
                remaining -= member.size
                if (not member.isreg() or member.issparse() or member.size < 0 or remaining < 0
                        or len(seen) >= 20002 or member.name in seen or len(parts) > 128
                        or any(part in ("", ".", "..") or self._is_backup_excluded_filename(part) for part in parts)):
                    raise invalid
                if member.name == "manifest.json":
                    if member.size > 4096:
                        raise invalid
                elif member.name == "postgres.dump":
                    if not postgres or not member.size:
                        raise invalid
                elif parts[0] != "data" or len(parts) < 2 or (postgres and parts[1] == "postgres"):
                    raise invalid
                seen.add(member.name)
                destination = os.path.join(staging, *parts)
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                with archive.extractfile(member) as content, open(destination, "xb") as output:
                    shutil.copyfileobj(content, output)
                os.chmod(destination, member.mode & 0o777)
        if "manifest.json" not in seen or postgres != ("postgres.dump" in seen):
            raise invalid
        with open(os.path.join(staging, "manifest.json"), encoding="utf-8") as handle:
            if json.load(handle) != {"slug": slug, "services": services, "format": "vpsagent-recovery-1"}:
                raise invalid

    def _restore_postgres(self, base: list[str], dump: str, *, timeout: float = 180) -> None:
        self._run_docker([*base, "up", "-d", "--force-recreate", "postgres"], timeout=90)
        execute = [*base, "exec", "-T", "postgres"]
        deadline = time.monotonic() + 60
        while self._run_docker([*execute, "pg_isready", "-h", "127.0.0.1"], timeout=5, check=False).returncode:
            if time.monotonic() >= deadline:
                raise BridgeRequestError(502, "Postgres did not become ready.")
            time.sleep(1)
        with open(dump, "rb") as source:
            result = subprocess.run(
                [self.docker_bin, *execute, "sh", "-c",
                 'exec pg_restore --single-transaction --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
                stdin=source, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env=_sanitized_subprocess_env(), timeout=timeout, check=False,
            )
        if result.returncode:
            raise BridgeRequestError(502, "Postgres restore failed.")

    def restore_recovery_point(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        transfer = payload.get("transfer")
        if not isinstance(transfer, str) or not re.fullmatch(r"[a-f0-9]{32}", transfer):
            raise BridgeRequestError(400, "Invalid recovery transfer.")
        path = os.path.join(self.apps_root, ".restore-" + transfer)
        self.big_backups.refuse_during_job(slug)
        with self._track_heavy_job("restore", slug), self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=True)
            self.big_backups._refuse_half_restored(app_dir)
            data = _validate_no_symlink_volume_source(app_dir, "data", slug)
            staging = tempfile.mkdtemp(dir=app_dir, prefix=".recovery-")
            previous = os.path.join(staging, "previous")
            try:
                with self._validated_compose_context(app_dir, slug) as (compose, project):
                    with open(compose, encoding="utf-8") as handle:
                        services = sorted(json.load(handle)["services"])
                    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
                        info = os.fstat(source.fileno())
                        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BACKUP_ARCHIVE_BYTES:
                            raise BridgeRequestError(400, "Invalid recovery archive.")
                        digest = hashlib.sha256()
                        for chunk in iter(lambda: source.read(65536), b""):
                            digest.update(chunk)
                        if digest.hexdigest() != payload.get("sha256"):
                            raise BridgeRequestError(400, "Recovery checksum mismatch.")
                        source.seek(0)
                        self._unpack_recovery(source, staging, slug, services)
                    base = self._compose_cmd_base(slug, project, compose)
                    status = self._compose_status(slug, project, compose)
                    self._run_docker([*base, "stop"], timeout=90)
                    self._clear_host_health(slug)
                    self._databases_up_for_backup.discard(slug)
                    installed = False
                    try:
                        if os.path.exists(data):
                            os.rename(data, previous)
                        os.rename(os.path.join(staging, "data"), data)
                        installed = True
                        with self._validated_compose_context(app_dir, slug, prepare_volumes=True) as (prepared, root):
                            ready = self._compose_cmd_base(slug, root, prepared)
                            if "postgres" in services:
                                self._restore_postgres(ready, os.path.join(staging, "postgres.dump"))
                            self._run_docker([*ready, "up", "-d", "--force-recreate", "--wait", "--wait-timeout", "90"], timeout=150)
                            if self._compose_status(slug, root, prepared) != "running":
                                raise BridgeRequestError(502, "Restored app failed to start.")
                    except Exception:
                        if installed:
                            try:
                                self._run_docker([*base, "stop"], timeout=90, check=False)
                            except Exception:
                                pass
                            if os.path.exists(data):
                                os.rename(data, os.path.join(staging, "failed"))
                        if os.path.exists(previous):
                            os.rename(previous, data)
                        if status == "running":
                            try:
                                self._run_docker([*base, "up", "-d", "--force-recreate"], timeout=120, check=False)
                            except Exception:
                                pass
                        raise
                    shutil.rmtree(previous, ignore_errors=True)
                    return {"restored": True}
            except BridgeRequestError as error:
                if error.status_code < 500:
                    raise
                raise BridgeRequestError(502, "Recovery failed. Check the app before retrying.") from error
            except Exception as error:
                raise BridgeRequestError(502, "Recovery failed. Check the app before retrying.") from error
            finally:
                if not os.path.exists(previous):
                    shutil.rmtree(staging, ignore_errors=True)

    def create_app_backup(self, payload: dict[str, Any]) -> tuple[str, str]:
        slug = validate_slug(payload.get("slug"))
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        archive_stem = f"vpsagent-app-{slug}-{timestamp}"
        filename = f"{archive_stem}.tar.gz"
        budget = [MAX_BACKUP_STAGING_BYTES]
        staging_dir = tempfile.mkdtemp(prefix=f"vpsagent-appbak-{slug}-")
        os.chmod(staging_dir, 0o700)
        self._enter_heavy_job("backup", slug)
        try:
            with self._lock_for(slug):
                info = self._collect_app_backup_into(
                    slug, staging_dir, budget, start_database=payload.get("startDatabase") is True
                )
            manifest = {
                "type": "app-backup",
                "createdAt": datetime.now(timezone.utc)
                .isoformat()
                .replace("+00:00", "Z"),
                "excludesSecrets": True,
                **info,
            }
            with open(
                os.path.join(staging_dir, "manifest.json"), "w", encoding="utf-8"
            ) as mfh:
                json.dump(manifest, mfh, indent=2)
                mfh.write("\n")
            with open(
                os.path.join(staging_dir, "RESTORE.txt"), "w", encoding="utf-8"
            ) as rfh:
                rfh.write(
                    f"VPSAgent App Backup ({slug})\n"
                    "=============================\n\n"
                    "For your security, secret environment variables (.env) are NOT inside this archive.\n"
                    "Keep a separate copy of your app secrets or re-enter them in the dashboard.\n\n"
                    "Contents:\n"
                    "- docker-compose.yml & probe.json: container blueprint & health check settings\n"
                    "- data/: the app's kept data folder (/app/data, or the home folder for apps such as T3 Code)\n"
                    "- postgres.sql (if Postgres was running): clean database dump\n\n"
                    "NOT included: the kept workspace/ folder (projects mounted at /workspace).\n"
                    "Push those projects to Git or copy them separately before moving or deleting the app.\n"
                    "A home folder can hold app sign-ins and tool settings: keep this archive private.\n\n"
                    "To restore a Postgres dump into a running Postgres companion:\n"
                    f"  docker compose -p vpsagent-{slug} exec -T postgres sh -c 'psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\"' < postgres.sql\n"
                )
            tar_path = self._package_staging_dir_to_tar_gz(staging_dir, archive_stem)
            return tar_path, filename
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)
            self._exit_heavy_job("backup", slug)

    def create_core_backup(self, payload: dict[str, Any]) -> tuple[str, str]:
        include_app_data = bool(payload.get("includeAppData", False))
        start_databases = payload.get("startDatabases") or []
        if not isinstance(start_databases, list):
            raise BridgeRequestError(400, "Field 'startDatabases' must be an array.")
        start_databases = {validate_slug(item) for item in start_databases}
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        archive_stem = f"vpsagent-server-backup-{timestamp}"
        filename = f"{archive_stem}.tar.gz"
        budget = [MAX_BACKUP_STAGING_BYTES]
        staging_dir = tempfile.mkdtemp(prefix="vpsagent-corebak-")
        os.chmod(staging_dir, 0o700)
        self._enter_heavy_job("backup", None)
        try:
            db_candidates = [
                os.path.join(self.vpsagent_root, "data", "registry.db"),
                os.path.join(self.vpsagent_root, "registry.db"),
            ]
            db_path = next(
                (
                    p
                    for p in db_candidates
                    if os.path.lexists(p)
                    and not os.path.islink(p)
                    and os.path.isfile(p)
                ),
                None,
            )
            registry_included = False
            if db_path:
                dst_db = os.path.join(staging_dir, "registry.db")
                src_conn: sqlite3.Connection | None = None
                dst_conn: sqlite3.Connection | None = None
                try:
                    src_conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
                    dst_conn = sqlite3.connect(dst_db)
                    src_conn.backup(dst_conn)
                    # Defense in depth: strip fleet pairing invites, member link credentials,
                    # and active ack tokens from portable backups so restored nodes must re-pair.
                    existing_tables = {
                        row[0]
                        for row in dst_conn.execute(
                            "SELECT name FROM sqlite_master WHERE type = 'table'"
                        ).fetchall()
                    }
                    if "fleet_invites" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_invites")
                    if "fleet_member_link" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_member_link")
                    if "fleet_grants" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_grants")
                    if "fleet_hub_proposals" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_hub_proposals")
                    if "fleet_member_proposals" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_member_proposals")
                    if "fleet_member_proposal_rate" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_member_proposal_rate")
                    if "fleet_members" in existing_tables:
                        dst_conn.execute(
                            "UPDATE fleet_members "
                            "SET status = 'revoked', expected_ack_hash = '', "
                            "last_ack_cache_json = NULL, member_public_key = '', "
                            "previous_public_key = NULL, previous_key_expires_at = NULL"
                        )
                    dst_conn.commit()
                    dst_conn.execute("VACUUM")
                    registry_included = True
                finally:
                    if dst_conn is not None:
                        dst_conn.close()
                    if src_conn is not None:
                        src_conn.close()
                budget[0] -= os.path.getsize(dst_db)
                if budget[0] < 0:
                    raise BridgeRequestError(
                        413, "Registry database exceeds backup staging size limit."
                    )

            password_apps: list[str] = []
            for sub_name, dir_path in (
                ("core.d", self.caddy_core_dir),
                ("apps.d", self.caddy_apps_dir),
            ):
                if dir_path and os.path.isdir(dir_path) and not os.path.islink(dir_path):
                    for fname in sorted(os.listdir(dir_path)):
                        if not fname.endswith(".caddy"):
                            continue
                        if sub_name == "apps.d" and os.path.lexists(
                            os.path.join(self.app_passwords_dir, f"{fname[:-6]}.json")
                        ):
                            password_apps.append(fname[:-6])
                            continue
                        self._copy_regular_file_for_backup(
                            os.path.join(dir_path, fname),
                            os.path.join(staging_dir, "caddy", sub_name, fname),
                            budget,
                        )

            app_summaries: list[dict[str, Any]] = []
            if os.path.isdir(self.apps_root) and not os.path.islink(self.apps_root):
                for entry in sorted(os.listdir(self.apps_root)):
                    if not SLUG_PATTERN.match(entry) or entry in RESERVED_SLUGS:
                        continue
                    app_dir = os.path.join(self.apps_root, entry)
                    if os.path.islink(app_dir) or not os.path.isdir(app_dir):
                        continue
                    target_app_dir = os.path.join(staging_dir, "apps", entry)
                    if include_app_data:
                        with self._lock_for(entry):
                            info = self._collect_app_backup_into(
                                entry,
                                target_app_dir,
                                budget,
                                start_database=entry in start_databases,
                            )
                        app_summaries.append(info)
                    else:
                        os.makedirs(target_app_dir, mode=0o750, exist_ok=True)
                        composed = self._copy_regular_file_for_backup(
                            os.path.join(app_dir, "docker-compose.yml"),
                            os.path.join(target_app_dir, "docker-compose.yml"),
                            budget,
                        )
                        self._copy_regular_file_for_backup(
                            os.path.join(app_dir, "probe.json"),
                            os.path.join(target_app_dir, "probe.json"),
                            budget,
                        )
                        app_summaries.append(
                            {
                                "slug": entry,
                                "composeIncluded": composed,
                                "postgresDump": "none",
                                "dataFilesCopied": 0,
                            }
                        )

            manifest = {
                "type": "core-backup",
                "createdAt": datetime.now(timezone.utc)
                .isoformat()
                .replace("+00:00", "Z"),
                "excludesSecrets": True,
                "includeAppData": include_app_data,
                "registryDbIncluded": registry_included,
                "routesLeftOutBecauseOfPassword": password_apps,
                "apps": app_summaries,
            }
            with open(
                os.path.join(staging_dir, "manifest.json"), "w", encoding="utf-8"
            ) as mfh:
                json.dump(manifest, mfh, indent=2)
                mfh.write("\n")
            with open(
                os.path.join(staging_dir, "RESTORE.txt"), "w", encoding="utf-8"
            ) as rfh:
                rfh.write(
                    "VPSAgent Server Backup\n"
                    "======================\n\n"
                    "IMPORTANT SECURITY NOTE:\n"
                    "This backup intentionally EXCLUDES /var/lib/vpsagent/.env and per-app .env files\n"
                    "so encryption keys and raw secrets are never stored in a downloadable file.\n\n"
                    "If you move to a brand-new server, also save a separate offline copy of\n"
                    "/var/lib/vpsagent/.env (especially VPSAGENT_ENCRYPTION_SECRET) so VPSAgent can\n"
                    "decrypt your saved app variables, alert webhooks, and GitHub tokens.\n\n"
                    "Contents:\n"
                    "- registry.db: clean SQLite snapshot of apps, deployments, approvals, and settings\n"
                    "- caddy/: reverse-proxy site routes (without those of apps that have a password:\n"
                    "  turn the password on again on the new server, then save the address again)\n"
                    "- apps/<slug>/: compose blueprints (plus /data and postgres.sql if selected)\n"
                )
            tar_path = self._package_staging_dir_to_tar_gz(staging_dir, archive_stem)
            return tar_path, filename
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)
            self._exit_heavy_job("backup", None)

    @staticmethod
    def _parse_docker_ps_row(state_raw: str, status_raw: str) -> dict[str, Any]:
        state = state_raw.strip().lower()
        status_lower = status_raw.strip().lower()
        health = ""
        if "(unhealthy)" in status_lower:
            health = "unhealthy"
        elif "(healthy)" in status_lower:
            health = "healthy"
        elif "(health: starting)" in status_lower:
            health = "starting"
        exit_code = 0
        match = re.search(r"\bexited\s*\((-?\d+)\)", status_lower)
        if match:
            try:
                exit_code = int(match.group(1))
            except ValueError:
                exit_code = 0
        return {"State": state, "Health": health, "ExitCode": exit_code}

    def _single_status(self, slug: str) -> tuple[str, str]:
        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=False)
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        if not os.path.exists(app_dir) or not os.path.lexists(compose_path):
            return slug, "stopped"
        try:
            with self._validated_compose_context(app_dir, slug) as (
                validated_compose,
                project_dir,
            ):
                status = self._compose_status(slug, project_dir, validated_compose)
                return slug, self._resolve_overall_status(slug, status)
        except BridgeRequestError:
            return slug, "error"

    def _list_container_states(self) -> list[tuple[str, str, str]] | None:
        """(Compose project, state, status text) of all containers, or None when Docker fails."""
        timeout = min(20.0, self.status_deadline_s)
        listed = self._ask_docker_socket(
            lambda docker: docker.list_containers(
                label=COMPOSE_PROJECT_LABEL,
                include_stopped=True,
                deadline=time.monotonic() + timeout,
            )
        )
        if listed is not None:
            return [
                (
                    _docker_label(item, COMPOSE_PROJECT_LABEL),
                    str(item.get("State") or ""),
                    str(item.get("Status") or ""),
                )
                for item in listed
            ]
        ps_proc = self._run_docker(
            [
                "ps",
                "-a",
                "--filter",
                "label=com.docker.compose.project",
                "--format",
                '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.State}}\t{{.Status}}',
            ],
            timeout=timeout,
            check=False,
        )
        if ps_proc.returncode != 0:
            return None
        rows: list[tuple[str, str, str]] = []
        for line in ps_proc.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) >= 3:
                rows.append((parts[1].strip(), parts[2], parts[3] if len(parts) > 3 else ""))
        return rows

    def statuses(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_slugs = payload.get("slugs")
        if not isinstance(raw_slugs, list):
            raise BridgeRequestError(400, "Field 'slugs' must be an array.")
        if len(raw_slugs) > MAX_STATUS_SLUGS:
            raise BridgeRequestError(
                400, f"At most {MAX_STATUS_SLUGS} slugs may be queried at once."
            )

        validated_slugs = list(dict.fromkeys(validate_slug(item) for item in raw_slugs))
        if not validated_slugs:
            return {"statuses": {}}

        out: dict[str, str] = {}
        active_slugs: list[str] = []
        for slug in validated_slugs:
            try:
                app_dir = resolve_scoped_app_dir(
                    self.apps_root, slug, require_exists=False
                )
            except BridgeRequestError:
                out[slug] = "error"
                continue
            compose_path = os.path.join(app_dir, "docker-compose.yml")
            if not os.path.exists(app_dir) or not os.path.lexists(compose_path):
                out[slug] = "stopped"
                continue
            if os.path.islink(compose_path) or not os.path.isfile(compose_path):
                out[slug] = "error"
                continue
            if os.path.realpath(compose_path) != os.path.join(
                app_dir, "docker-compose.yml"
            ):
                out[slug] = "error"
                continue
            active_slugs.append(slug)

        if not active_slugs:
            return {"statuses": out}

        backup_marks = {slug: self._database_backup_mark(slug) for slug in active_slugs}
        rows = self._list_container_states()
        if rows is None:
            for slug in active_slugs:
                out[slug] = "error"
            return {"statuses": out}

        project_to_slug = {f"vpsagent-{slug}": slug for slug in active_slugs}
        grouped: dict[str, list[dict[str, Any]]] = {slug: [] for slug in active_slugs}
        for project, state_raw, status_raw in rows:
            matched_slug = project_to_slug.get(project)
            if matched_slug is not None:
                grouped[matched_slug].append(
                    self._parse_docker_ps_row(state_raw, status_raw)
                )

        for slug in active_slugs:
            if self._database_was_up_for_backup(slug, backup_marks[slug]):
                # Neither running nor stopped. No answer means "as before".
                continue
            raw_status = derive_app_status(grouped.get(slug, []))
            out[slug] = self._resolve_overall_status(slug, raw_status)
        return {"statuses": out}

    def _select_primary_container(
        self, slug: str, containers: list[dict[str, Any]]
    ) -> dict[str, Any] | None:
        primary_name = f"vpsagent-app-{slug}"
        exact = next(
            (
                c
                for c in containers
                if c.get("name") == primary_name
                and c.get("running")
                and c.get("ipAddress")
            ),
            None,
        )
        if exact is not None:
            return exact
        # Its database or cache must never answer for the app.
        companions = (f"{primary_name}-postgres", f"{primary_name}-redis")
        return next(
            (
                c
                for c in containers
                if c.get("running")
                and c.get("ipAddress")
                and c.get("name") not in companions
            ),
            None,
        )

    def _inspect_from_socket(
        self, slug: str, primary_name: str, deadline: float
    ) -> list[dict[str, Any]] | None:
        """The app's containers as `docker inspect` shows them. None: ask the CLI instead."""

        def ask(docker: DockerSocketClient) -> list[dict[str, Any]]:
            listed = docker.list_containers(
                label=f"{COMPOSE_PROJECT_LABEL}=vpsagent-{slug}",
                include_stopped=True,
                deadline=deadline,
            )
            wanted = [item["Id"] for item in listed[:4]] or [primary_name]
            found = [docker.inspect_container(ref, deadline=deadline) for ref in wanted]
            return [item for item in found if item is not None]

        return self._ask_docker_socket(ask)

    def _inspect_from_cli(
        self, slug: str, primary_name: str, deadline: float | None
    ) -> list[Any]:
        def _remaining_wait() -> float | None:
            if deadline is None:
                return None
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise BridgeRequestError(504, "Readiness timeout budget exhausted.")
            return rem

        def _run_docker_with_deadline(
            args: list[str], default_s: float = 15.0
        ) -> subprocess.CompletedProcess[str]:
            if deadline is not None:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise BridgeRequestError(504, "Readiness timeout budget exhausted.")
                cmd_timeout = min(default_s, rem)
            else:
                cmd_timeout = default_s
            return self._run_docker(args, timeout=cmd_timeout, check=False)

        ps_fut = self._io_pool.submit(
            _run_docker_with_deadline,
            [
                "ps",
                "-a",
                "--filter",
                f"label=com.docker.compose.project=vpsagent-{slug}",
                "--format",
                "{{.ID}}",
            ],
        )
        primary_inspect_fut = self._io_pool.submit(
            _run_docker_with_deadline,
            ["inspect", primary_name],
        )
        try:
            ps_proc = ps_fut.result(timeout=_remaining_wait())
        except FuturesTimeoutError as exc:
            ps_fut.cancel()
            primary_inspect_fut.cancel()
            raise BridgeRequestError(504, "Readiness timeout budget exhausted.") from exc
        except Exception:
            primary_inspect_fut.cancel()
            raise

        listed_ids: list[str] = []
        if ps_proc.returncode == 0 and ps_proc.stdout.strip():
            seen_ids: set[str] = set()
            for raw_line in ps_proc.stdout.splitlines():
                cid = raw_line.strip()
                if cid and cid not in seen_ids:
                    seen_ids.add(cid)
                    listed_ids.append(cid)
                    if len(listed_ids) >= 4:
                        break

        inspect_proc: subprocess.CompletedProcess[str] | None = None
        if len(listed_ids) > 1:
            primary_inspect_fut.cancel()
        else:
            primary_inspect_proc: subprocess.CompletedProcess[str] | None = None
            try:
                primary_inspect_proc = primary_inspect_fut.result(
                    timeout=_remaining_wait()
                )
            except FuturesTimeoutError as exc:
                primary_inspect_fut.cancel()
                if not listed_ids or (
                    deadline is not None and deadline - time.monotonic() <= 0
                ):
                    raise BridgeRequestError(
                        504, "Readiness timeout budget exhausted."
                    ) from exc
            except BridgeRequestError:
                primary_inspect_fut.cancel()
                if not listed_ids or (
                    deadline is not None and deadline - time.monotonic() <= 0
                ):
                    raise
            except (OSError, subprocess.SubprocessError):
                primary_inspect_fut.cancel()
                if not listed_ids or (
                    deadline is not None and deadline - time.monotonic() <= 0
                ):
                    raise

            if (
                primary_inspect_proc is not None
                and primary_inspect_proc.returncode == 0
                and primary_inspect_proc.stdout.strip()
            ):
                try:
                    parsed_primary = json.loads(primary_inspect_proc.stdout)
                except json.JSONDecodeError:
                    parsed_primary = []
                if (
                    isinstance(parsed_primary, list)
                    and len(parsed_primary) == 1
                    and isinstance(parsed_primary[0], dict)
                ):
                    item_id = str(parsed_primary[0].get("Id") or "").strip()
                    item_name = str(parsed_primary[0].get("Name") or "").lstrip("/")
                    if listed_ids:
                        listed_id = listed_ids[0]
                        if (
                            item_id
                            and listed_id
                            and (
                                item_id.startswith(listed_id)
                                or listed_id.startswith(item_id)
                            )
                        ):
                            inspect_proc = primary_inspect_proc
                    elif item_name == primary_name:
                        inspect_proc = primary_inspect_proc
            elif (
                not listed_ids
                and primary_inspect_proc is not None
                and primary_inspect_proc.returncode != 0
            ):
                inspect_proc = primary_inspect_proc

        if inspect_proc is None:
            targets = listed_ids if listed_ids else [primary_name]
            inspect_proc = self._run_docker(
                ["inspect", *targets], timeout=min(15.0, _remaining_wait() or 15.0), check=False
            )
        if inspect_proc.returncode != 0:
            return []
        try:
            inspected_raw = json.loads(inspect_proc.stdout or "[]")
        except json.JSONDecodeError:
            return []
        return inspected_raw if isinstance(inspected_raw, list) else []

    def inspect_workload(
        self,
        payload: dict[str, Any],
        *,
        timeout_budget_s: float | None = None,
        _apply_host_health: bool = True,
        _skip_caddy: bool = False,
    ) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        raw_probe_http = payload.get("probeHttp", False)
        if not isinstance(raw_probe_http, bool):
            raise BridgeRequestError(400, "Field 'probeHttp' must be a boolean.")
        probe_http = raw_probe_http
        probe_path = validate_probe_path(payload.get("probePath"))
        raw_port = payload.get("internalPort")
        internal_port = 8080 if raw_port is None else validate_port(raw_port)

        deadline = (
            time.monotonic() + max(0.05, float(timeout_budget_s))
            if timeout_budget_s is not None
            else None
        )

        def _budget(default_s: float) -> float:
            if deadline is None:
                return default_s
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise BridgeRequestError(504, "Readiness timeout budget exhausted.")
            return min(default_s, rem)

        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=False)
        workspace_exists = os.path.isdir(app_dir)
        compose_exists = os.path.lexists(os.path.join(app_dir, "docker-compose.yml"))

        caddy_route_configured = False
        caddy_domains: list[str] = []
        if not _skip_caddy:
            route_path = self._resolve_caddy_route_path(slug)
            caddy_route_configured = os.path.isfile(route_path)
            if caddy_route_configured:
                try:
                    route_text = _read_regular_file_nofollow(
                        route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
                    )
                    caddy_domains = sorted(_extract_domains_from_caddy_text(route_text))
                except BridgeRequestError:
                    caddy_domains = []

        primary_name = f"vpsagent-app-{slug}"

        backup_mark = self._database_backup_mark(slug)
        inspected_raw = self._inspect_from_socket(
            slug, primary_name, time.monotonic() + _budget(15.0)
        )
        if inspected_raw is None:
            inspected_raw = self._inspect_from_cli(slug, primary_name, deadline)
        containers: list[dict[str, Any]] = []
        expected_net = f"vpsagent-{slug}_app_net"

        for item in inspected_raw:
            if not isinstance(item, dict):
                continue
            state_obj = item.get("State")
            if not isinstance(state_obj, dict):
                state_obj = {}
            host_cfg = item.get("HostConfig")
            if not isinstance(host_cfg, dict):
                host_cfg = {}
            config_obj = item.get("Config")
            if not isinstance(config_obj, dict):
                config_obj = {}
            net_settings = item.get("NetworkSettings")
            if not isinstance(net_settings, dict):
                net_settings = {}
            networks_map = net_settings.get("Networks")
            if not isinstance(networks_map, dict):
                networks_map = {}

            networks = sorted(str(k) for k in networks_map.keys())
            ip_address = self._extract_ip_from_networks(
                networks_map, expected_net
            )

            cap_drop_raw = host_cfg.get("CapDrop")
            cap_drop_list = (
                [str(x).upper() for x in cap_drop_raw]
                if isinstance(cap_drop_raw, list)
                else []
            )
            cap_drop_all = "ALL" in cap_drop_list

            sec_opt_raw = host_cfg.get("SecurityOpt")
            sec_opt_list = (
                [str(x).lower() for x in sec_opt_raw]
                if isinstance(sec_opt_raw, list)
                else []
            )
            no_new_privileges = any(
                opt in ("no-new-privileges:true", "no-new-privileges=true")
                for opt in sec_opt_list
            )
            privileged = bool(host_cfg.get("Privileged", False))

            has_docker_socket_mount = False
            mounts = item.get("Mounts")
            if isinstance(mounts, list):
                for mount in mounts:
                    if isinstance(mount, dict):
                        src = str(mount.get("Source") or "")
                        dst = str(mount.get("Destination") or "")
                        if "docker.sock" in src or "docker.sock" in dst:
                            has_docker_socket_mount = True
                            break
            if not has_docker_socket_mount:
                binds = host_cfg.get("Binds")
                if isinstance(binds, list):
                    for bind in binds:
                        if "docker.sock" in str(bind):
                            has_docker_socket_mount = True
                            break

            mem_bytes = host_cfg.get("Memory")
            memory_limit_mb = (
                round(mem_bytes / (1024 * 1024))
                if isinstance(mem_bytes, (int, float))
                and not isinstance(mem_bytes, bool)
                and mem_bytes > 0
                else None
            )
            nano_cpus_raw = host_cfg.get("NanoCpus")
            nano_cpus = (
                int(nano_cpus_raw)
                if isinstance(nano_cpus_raw, (int, float))
                and not isinstance(nano_cpus_raw, bool)
                and nano_cpus_raw > 0
                else None
            )

            isolated_network_only = len(networks) > 0 and all(
                n == expected_net for n in networks
            )
            locked_compliant = (
                cap_drop_all
                and no_new_privileges
                and (not privileged)
                and (not has_docker_socket_mount)
                and (not bool(host_cfg.get("CapAdd")))
                and ((host_cfg.get("PidMode") or "") != "host")
                and ((host_cfg.get("IpcMode") or "") != "host")
                and isolated_network_only
            )

            health_obj = state_obj.get("Health")
            if not isinstance(health_obj, dict):
                health_obj = {}
            raw_health = str(health_obj.get("Status") or "none").strip().lower()
            health_status = (
                raw_health
                if raw_health in ("healthy", "unhealthy", "starting", "none")
                else "none"
            )
            health_log = health_obj.get("Log")
            last_health_output: str | None = None
            if (
                isinstance(health_log, list)
                and health_log
                and isinstance(health_log[-1], dict)
            ):
                raw_out = str(health_log[-1].get("Output") or "").strip()
                if raw_out:
                    last_health_output = redact_secrets(raw_out)[:300] or None

            raw_state = str(state_obj.get("Status") or "unknown").strip().lower()
            running = bool(state_obj.get("Running", raw_state == "running"))
            raw_exit = state_obj.get("ExitCode", 0)
            exit_code = (
                int(raw_exit)
                if isinstance(raw_exit, int) and not isinstance(raw_exit, bool)
                else 0
            )
            raw_restarts = item.get("RestartCount", 0)
            restart_count = (
                int(raw_restarts)
                if isinstance(raw_restarts, int)
                and not isinstance(raw_restarts, bool)
                and raw_restarts >= 0
                else 0
            )
            raw_started = state_obj.get("StartedAt")
            started_at = (
                raw_started
                if isinstance(raw_started, str) and raw_started
                else None
            )

            gpu_runtime = (
                str(host_cfg.get("Runtime") or "").strip().lower()
                == ALLOWED_GPU_RUNTIME
            )
            device_requests = host_cfg.get("DeviceRequests")
            has_nvidia_device_request = isinstance(device_requests, list) and any(
                isinstance(req, dict)
                and str(req.get("Driver") or "").strip().lower() == ALLOWED_GPU_RUNTIME
                for req in device_requests
            )
            env_list = config_obj.get("Env")
            nvidia_visible: str | None = None
            if isinstance(env_list, list):
                for entry in env_list:
                    if isinstance(entry, str) and entry.startswith(
                        "NVIDIA_VISIBLE_DEVICES="
                    ):
                        nvidia_visible = entry.split("=", 1)[1].strip().lower()
                        break
            gpu_enabled = bool(
                has_nvidia_device_request
                or (
                    gpu_runtime
                    and nvidia_visible is not None
                    and nvidia_visible not in ("void", "none", "")
                )
            )

            containers.append(
                {
                    "id": str(item.get("Id") or "")[:12],
                    "name": str(item.get("Name") or "").lstrip("/"),
                    "image": str(config_obj.get("Image") or ""),
                    "state": raw_state,
                    "running": running,
                    "exitCode": exit_code,
                    "restartCount": restart_count,
                    "startedAt": started_at,
                    "healthStatus": health_status,
                    "lastHealthOutput": last_health_output,
                    "networks": networks,
                    "ipAddress": ip_address,
                    "gpuEnabled": gpu_enabled,
                    "security": {
                        "capDropAll": cap_drop_all,
                        "noNewPrivileges": no_new_privileges,
                        "privileged": privileged,
                        "hasDockerSocketMount": has_docker_socket_mount,
                        "isolatedNetworkOnly": isolated_network_only,
                        "memoryLimitMb": memory_limit_mb,
                        "nanoCpus": nano_cpus,
                        "lockedApartmentCompliant": locked_compliant,
                    },
                }
            )

        only_for_backup = (
            f"{primary_name}-postgres" if self._database_was_up_for_backup(slug, backup_mark) else None
        )
        status = derive_app_status(
            [
                {
                    "State": c["state"],
                    "Health": "" if c["healthStatus"] == "none" else c["healthStatus"],
                    "ExitCode": c["exitCode"],
                }
                for c in containers
                if c["name"] != only_for_backup
            ]
        )
        locked_apartment_compliant = len(containers) > 0 and all(
            c["security"]["lockedApartmentCompliant"] for c in containers
        )

        http_probe: dict[str, Any] | None = None
        target_container = self._select_primary_container(slug, containers)
        if probe_http:
            if target_container is not None:
                if deadline is not None and deadline - time.monotonic() <= 0:
                    http_probe = {
                        "attempted": False,
                        "ok": False,
                        "statusCode": None,
                        "latencyMs": None,
                        "contentType": None,
                        "error": "Readiness timeout budget exhausted before HTTP probe.",
                    }
                else:
                    http_probe = _probe_container_http(
                        str(target_container["ipAddress"]),
                        internal_port,
                        probe_path,
                        timeout_s=_budget(DEFAULT_PROBE_TIMEOUT_S),
                    )
            else:
                http_probe = {
                    "attempted": False,
                    "ok": False,
                    "statusCode": None,
                    "latencyMs": None,
                    "contentType": None,
                    "error": "Container is not running or has no bridge IP.",
                }

        # Keep Docker container liveness (`containers[i].healthStatus`) separate from
        # VPSAgent's recurring host HTTP monitor (`hostHttpHealth`) and the live
        # `httpProbe`, while applying the exact same overall status rule used by
        # `/v1/apps/statuses` so the Apps list and Safety Check never disagree.
        host_http_health: dict[str, Any] | None = None
        if _apply_host_health:
            probe_cfg = self._read_app_probe_config(app_dir, slug)
            if probe_cfg is not None and not probe_cfg["probeHttp"]:
                self._clear_host_health(slug)
            cached_host_health = self._get_host_health(slug)
            if cached_host_health is not None:
                host_http_health = {
                    "status": str(cached_host_health.get("status") or "none"),
                    "consecutiveFailures": int(
                        cached_host_health.get("consecutiveFailures") or 0
                    ),
                    "lastOutput": cached_host_health.get("lastOutput"),
                }
            else:
                monitoring_enabled = (
                    probe_cfg["probeHttp"]
                    if probe_cfg is not None
                    else bool(probe_http)
                )
                if monitoring_enabled:
                    # Recurring monitor is enabled but has not completed its first
                    # pass yet — never synthesize a monitor failure from live `httpProbe`.
                    host_http_health = {
                        "status": "starting",
                        "consecutiveFailures": 0,
                        "lastOutput": None,
                    }
            status = self._resolve_overall_status(slug, status)

        return {
            "slug": slug,
            "status": status,
            "workspaceExists": workspace_exists,
            "composeExists": compose_exists,
            "caddyRouteConfigured": caddy_route_configured,
            "caddyDomains": caddy_domains,
            "containers": containers,
            "lockedApartmentCompliant": locked_apartment_compliant,
            "httpProbe": http_probe,
            "hostHttpHealth": host_http_health,
        }

    def check_readiness(self, payload: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        result = self._wait_until_ready(payload)
        left = float(payload.get("timeoutSeconds", DEFAULT_READINESS_TIMEOUT_S)) - (time.monotonic() - started)
        if not result["ready"] and result["status"] != "running" and left > 0.05:
            # An app made for another kind of chip downloads fine, but stops at once.
            try:
                logs = self._run_docker(
                    ["logs", "--tail", "20", f"vpsagent-app-{result['slug']}"],
                    timeout=min(5.0, left),
                    check=False,
                )
                result["reason"] = explain_wrong_chip(
                    result["reason"], f"{logs.stdout or ''}{logs.stderr or ''}"
                )
            except BridgeRequestError:
                pass  # Only the extra explanation is missing.
            result["elapsedMs"] = round((time.monotonic() - started) * 1000, 1)
        return result

    def _wait_until_ready(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Bounded startup readiness wait:
        - Fails fast if container is stopped/error or reports healthStatus == 'unhealthy'.
        - Waits while any configured container health check is still 'starting'.
        - When probeHttp is True (default), retries while the app is still binding its port
          and accepts any non-5xx HTTP response (100 <= status < 500, including 4xx API roots).
        - When probeHttp is False (non-HTTP workers), completes once running and healthy.
        - Strictly budgets remaining time before and after each inspection.
        """
        slug = validate_slug(payload.get("slug"))
        internal_port = validate_port(payload.get("internalPort"))
        raw_probe_http = payload.get("probeHttp", True)
        if not isinstance(raw_probe_http, bool):
            raise BridgeRequestError(400, "Field 'probeHttp' must be a boolean.")
        probe_http = raw_probe_http
        probe_path = validate_probe_path(payload.get("probePath"))

        raw_timeout = payload.get("timeoutSeconds", DEFAULT_READINESS_TIMEOUT_S)
        if (
            not isinstance(raw_timeout, (int, float))
            or isinstance(raw_timeout, bool)
            or raw_timeout < 0.1
            or raw_timeout > 60.0
        ):
            raise BridgeRequestError(
                400, "Field 'timeoutSeconds' must be between 0.1 and 60."
            )
        timeout_s = float(raw_timeout)

        raw_poll_ms = payload.get("pollIntervalMs", DEFAULT_READINESS_POLL_MS)
        if (
            not isinstance(raw_poll_ms, int)
            or isinstance(raw_poll_ms, bool)
            or raw_poll_ms < 10
            or raw_poll_ms > 5000
        ):
            raise BridgeRequestError(
                400, "Field 'pollIntervalMs' must be an integer between 10 and 5000."
            )
        poll_s = raw_poll_ms / 1000.0

        t0 = time.monotonic()
        deadline = t0 + timeout_s
        attempts = 0
        last_status = "stopped"
        last_probe: dict[str, Any] | None = None
        last_reason = "Readiness probe did not succeed before timeout."
        cached_ip: str | None = None
        any_starting = False
        any_unhealthy = False
        last_inspect_at = 0.0

        def _run_inspect(budget_s: float, *, with_probe: bool = True) -> None:
            nonlocal last_status, last_probe, cached_ip, any_starting, any_unhealthy, last_inspect_at
            inspected = self.inspect_workload(
                {
                    "slug": slug,
                    "probeHttp": probe_http if with_probe else False,
                    "internalPort": internal_port,
                    "probePath": probe_path,
                },
                timeout_budget_s=max(0.05, budget_s),
                _apply_host_health=False,
                _skip_caddy=True,
            )
            last_inspect_at = time.monotonic()
            last_status = str(inspected["status"])
            if with_probe:
                last_probe = inspected.get("httpProbe")
            containers = inspected.get("containers") or []
            any_unhealthy = any(
                c.get("healthStatus") == "unhealthy" for c in containers
            )
            any_starting = any(
                c.get("healthStatus") == "starting" for c in containers
            )
            primary = self._select_primary_container(slug, containers)
            raw_ip = primary.get("ipAddress") if primary is not None else None
            cached_ip = str(raw_ip) if raw_ip else None

        while True:
            remaining_before = deadline - time.monotonic()
            if attempts > 0 and remaining_before <= 0:
                return {
                    "ready": False,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe,
                    "reason": redact_secrets(
                        f'Timed out waiting for "{slug}" on port {internal_port}: {last_reason}'
                    ),
                }

            attempts += 1
            try:
                skip_starting_inspect = (
                    attempts > 1
                    and any_starting
                    and timeout_s >= 2.0
                    and (time.monotonic() - last_inspect_at) < 1.5
                )
                use_probe_first = (
                    attempts > 1
                    and not any_starting
                    and cached_ip is not None
                    and probe_http
                    and (time.monotonic() - last_inspect_at) < 2.0
                )
                if skip_starting_inspect:
                    pass
                elif use_probe_first and cached_ip is not None:
                    last_probe = _probe_container_http(
                        cached_ip,
                        internal_port,
                        probe_path,
                        timeout_s=min(DEFAULT_PROBE_TIMEOUT_S, max(0.05, remaining_before)),
                    )
                    code = (
                        last_probe.get("statusCode")
                        if isinstance(last_probe, dict)
                        else None
                    )
                    probe_ok = bool(
                        isinstance(last_probe, dict)
                        and last_probe.get("attempted")
                        and (
                            last_probe.get("ok")
                            or (isinstance(code, int) and 100 <= code < 500)
                        )
                    )
                    conn_err = (
                        isinstance(last_probe, dict)
                        and last_probe.get("attempted")
                        and last_probe.get("statusCode") is None
                        and bool(last_probe.get("error"))
                    )
                    rem_mid = deadline - time.monotonic()
                    if probe_ok:
                        if rem_mid <= 0:
                            raise BridgeRequestError(
                                504, "Readiness timeout budget exhausted."
                            )
                        # Confirm container/companion health without running a
                        # duplicate HTTP probe that could time out near the
                        # deadline; only re-probe if the primary IP changed.
                        probed_ip = cached_ip
                        _run_inspect(rem_mid, with_probe=False)
                        if cached_ip and cached_ip != probed_ip:
                            rem_reprobe = deadline - time.monotonic()
                            if rem_reprobe <= 0:
                                raise BridgeRequestError(
                                    504, "Readiness timeout budget exhausted."
                                )
                            last_probe = _probe_container_http(
                                cached_ip,
                                internal_port,
                                probe_path,
                                timeout_s=min(
                                    DEFAULT_PROBE_TIMEOUT_S,
                                    max(0.05, rem_reprobe),
                                ),
                            )
                    elif conn_err and rem_mid > 0.05:
                        _run_inspect(rem_mid)
                else:
                    _run_inspect(remaining_before)
            except BridgeRequestError as exc:
                if exc.status_code == 504:
                    if attempts == 1:
                        last_reason = str(exc)
                    return {
                        "ready": False,
                        "slug": slug,
                        "status": last_status,
                        "attempts": attempts,
                        "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                        "httpProbe": last_probe,
                        "reason": redact_secrets(
                            f'Timed out waiting for "{slug}" on port {internal_port}: {last_reason}'
                        ),
                    }
                raise

            if last_status != "running" or any_unhealthy:
                reason = (
                    f'Container for "{slug}" failed readiness check '
                    f"(status={last_status}, unhealthy={str(any_unhealthy).lower()})."
                )
                return {
                    "ready": False,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe,
                    "reason": reason,
                }

            candidate_ready = False
            if any_starting:
                last_reason = "Waiting for container health check to finish starting."
            elif not probe_http:
                candidate_ready = True
            elif isinstance(last_probe, dict) and last_probe.get("attempted"):
                code = last_probe.get("statusCode")
                if last_probe.get("ok") or (
                    isinstance(code, int) and 100 <= code < 500
                ):
                    candidate_ready = True
                elif last_probe.get("error"):
                    last_reason = f"HTTP probe error: {last_probe['error']}"
                else:
                    last_reason = f"HTTP probe returned status {code}."
            elif isinstance(last_probe, dict) and last_probe.get("error"):
                last_reason = str(last_probe["error"])

            # Strictly check remaining deadline AFTER inspection and BEFORE any success return,
            # while preserving any more specific diagnostic (e.g. still starting / probe error).
            remaining_after = deadline - time.monotonic()
            if remaining_after <= 0:
                timeout_detail = (
                    f"readiness deadline ({timeout_s}s) exceeded during inspection."
                    if candidate_ready
                    else last_reason
                )
                return {
                    "ready": False,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe,
                    "reason": redact_secrets(
                        f'Timed out waiting for "{slug}" on port {internal_port}: {timeout_detail}'
                    ),
                }

            if candidate_ready:
                if probe_http and isinstance(last_probe, dict):
                    self._record_host_health(slug, probe_path, last_probe)
                return {
                    "ready": True,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe if probe_http else None,
                    "reason": None,
                }

            sleep_for = min(poll_s, remaining_after)
            if any_starting and timeout_s >= 2.0:
                since_inspect = time.monotonic() - last_inspect_at
                if since_inspect < 1.5:
                    sleep_for = min(remaining_after, max(poll_s, 1.5 - since_inspect))
            time.sleep(sleep_for)

    # -------------------------------------------------------------------------
    # VPS Manager Endpoints (Command Exec, File Management, Services, Cleanup)
    # -------------------------------------------------------------------------

    @staticmethod
    def _truncate_redacted_output(
        text: str, max_bytes: int = MAX_COMMAND_OUTPUT_BYTES
    ) -> tuple[str, bool]:
        redacted = redact_secrets(text)
        encoded = redacted.encode("utf-8", errors="replace")
        if len(encoded) <= max_bytes:
            return redacted, False
        clipped = encoded[:max_bytes].decode("utf-8", errors="ignore")
        return clipped + "\n...[output truncated]", True

    @staticmethod
    def _validate_abs_path(raw: Any, field: str = "path") -> str:
        if not isinstance(raw, str) or not raw.strip():
            raise BridgeRequestError(400, f"Field '{field}' must be a non-empty string.")
        cleaned = raw.strip()
        if "\x00" in cleaned or len(cleaned) > 1024:
            raise BridgeRequestError(400, f"Field '{field}' is invalid.")
        if not os.path.isabs(cleaned):
            raise BridgeRequestError(400, f"Field '{field}' must be an absolute path.")
        return os.path.normpath(cleaned)

    @staticmethod
    def _is_secret_path(target_path: str) -> bool:
        for candidate in (target_path, os.path.realpath(target_path)):
            if (
                candidate in ("/etc/shadow", "/etc/gshadow")
                or candidate.startswith("/var/lib/vpsagent/run/")
                or candidate == "/var/lib/vpsagent/run"
                or candidate.startswith("/var/lib/vpsagent/data/")
                or candidate == "/var/lib/vpsagent/data"
                # Password hashes of apps. Changing these files could also remove a password.
                or f"{candidate}/".startswith("/var/lib/vpsagent/caddy/")
            ):
                return True
            for part in candidate.split(os.sep):
                if not part:
                    continue
                lower_part = part.lower()
                if (
                    lower_part in SECRET_FILE_BASENAMES
                    or lower_part == ".env"
                    or lower_part.startswith(".env.")
                    or lower_part.endswith(".pem")
                    or lower_part.endswith(".key")
                    or lower_part.endswith(".p12")
                    or lower_part.endswith(".pfx")
                    or lower_part.endswith(".sqlite")
                    or lower_part.endswith(".sqlite-wal")
                    or lower_part.endswith(".sqlite-shm")
                    or lower_part == "registry.db"
                    # Also its journal files and the copies made before an update.
                    or lower_part.startswith(("registry.db-", "registry.db."))
                ):
                    return True
        return False

    def _assert_not_secret_file(self, abs_path: str) -> None:
        if self._is_secret_path(abs_path):
            raise BridgeRequestError(
                403,
                "Access to sensitive secret or credential files is blocked for safety.",
            )

    @staticmethod
    def _is_within_roots(resolved_path: str, roots: list[str]) -> bool:
        for root in roots:
            try:
                if os.path.commonpath([resolved_path, root]) == root:
                    return True
            except ValueError:
                continue
        return False

    def _is_within_allowed_roots(self, resolved_path: str) -> bool:
        return self._is_within_roots(resolved_path, self.allowed_file_roots)

    def _resolve_restricted_file_roots(self, payload: dict[str, Any]) -> list[str] | None:
        raw_slugs = payload.get("restrictToSlugs")
        if raw_slugs is not None:
            if not isinstance(raw_slugs, list) or len(raw_slugs) == 0:
                raise BridgeRequestError(
                    400, "Field 'restrictToSlugs' must be a non-empty list of app slugs."
                )
            real_apps_root = os.path.realpath(self.apps_root)
            roots: list[str] = []
            for raw_slug in raw_slugs:
                slug = validate_slug(raw_slug)
                candidate = os.path.normpath(os.path.join(real_apps_root, slug))
                if os.path.islink(candidate):
                    raise BridgeRequestError(
                        403, f"App folder for '{slug}' cannot be a symbolic link."
                    )
                real_candidate = os.path.realpath(candidate)
                if real_candidate != candidate:
                    raise BridgeRequestError(
                        403, f"App folder for '{slug}' escapes its assigned directory."
                    )
                roots.append(real_candidate)
            return roots
        if payload.get("restrictToAppsRoot") is True:
            return [os.path.realpath(self.apps_root)]
        return None

    def _open_scoped_fd(
        self,
        target_path: str,
        *,
        expect_dir: bool,
        restricted_roots: list[str] | None = None,
    ) -> tuple[int, str]:
        """
        Validates `target_path` against allowed/restricted roots and opens it via
        directory-fd traversal with O_NOFOLLOW at every component so concurrent
        symlink swaps cannot escape the permitted directory between check and open.
        """
        resolved = self._assert_allowed_file_path(
            target_path, restricted_roots=restricted_roots
        )
        matching_allowed = [
            root
            for root in self.allowed_file_roots
            if self._is_within_roots(resolved, [root])
        ]
        if not matching_allowed:
            raise BridgeRequestError(
                403,
                f"Path '{target_path}' is outside the allowed file scope.",
            )
        # Start from the shallowest matching allowed root so nested allowlists
        # never skip ancestor secret-directory or symlink checks.
        allowed_root = min(matching_allowed, key=len)

        if restricted_roots is not None:
            matching_restricted = [
                root
                for root in restricted_roots
                if self._is_within_roots(resolved, [root])
            ]
            if not matching_restricted:
                raise BridgeRequestError(
                    403,
                    f"Path '{target_path}' is outside the allowed file scope.",
                )
            pass_root = min(matching_restricted, key=len)
            # Both allowed_root and pass_root are canonical ancestors of resolved;
            # pick the deeper one as their intersection.
            base_root = (
                pass_root if len(pass_root) >= len(allowed_root) else allowed_root
            )
        else:
            base_root = allowed_root

        # Ensure the anchor itself (and all of its ancestors) are not protected.
        self._assert_not_secret_file(base_root)

        # When restricted_roots is active and base_root lies inside real_apps_root
        # (either an app folder or a narrower allowlisted subfolder inside it),
        # anchor at real_apps_root and traverse through the app slug and all
        # intermediate components with O_NOFOLLOW so symlink swaps cannot redirect
        # the anchor itself.
        real_apps_root = os.path.realpath(self.apps_root)
        anchor_dir = base_root
        prefix_parts: list[str] = []
        if (
            restricted_roots is not None
            and base_root != real_apps_root
            and self._is_within_roots(base_root, [real_apps_root])
        ):
            anchor_dir = real_apps_root
            rel_base = os.path.relpath(base_root, real_apps_root)
            prefix_parts = [p for p in rel_base.split(os.sep) if p and p != "."]

        rel_target = os.path.relpath(resolved, base_root)
        target_parts = (
            []
            if rel_target in ("", ".")
            else [p for p in rel_target.split(os.sep) if p and p != "."]
        )
        all_parts = [*prefix_parts, *target_parts]
        if any(p == ".." for p in all_parts):
            raise BridgeRequestError(
                403, f"Path '{target_path}' escapes the allowed directory."
            )

        base_flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
        dir_flags = base_flags | getattr(os, "O_DIRECTORY", 0)
        nofollow_flag = getattr(os, "O_NOFOLLOW", 0)
        nonblock_flag = getattr(os, "O_NONBLOCK", 0)

        try:
            cur_fd = os.open(anchor_dir, dir_flags)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                raise BridgeRequestError(
                    404,
                    f"{'Directory' if expect_dir else 'File'} not found: {target_path}",
                ) from exc
            if exc.errno == errno.ENOTDIR:
                raise BridgeRequestError(
                    400, f"Path is not a directory: {target_path}"
                ) from exc
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc

        cur_logical = anchor_dir
        try:
            if not all_parts:
                if not expect_dir:
                    raise BridgeRequestError(
                        400, f"Path is not a regular file: {target_path}"
                    )
                return cur_fd, resolved

            for idx, part in enumerate(all_parts):
                cur_logical = os.path.join(cur_logical, part)
                self._assert_not_secret_file(cur_logical)
                is_last = idx == len(all_parts) - 1
                if not is_last or expect_dir:
                    flags = dir_flags | nofollow_flag
                else:
                    flags = base_flags | nofollow_flag | nonblock_flag
                try:
                    next_fd = os.open(part, flags, dir_fd=cur_fd)
                except OSError as exc:
                    if exc.errno == errno.ENOENT:
                        raise BridgeRequestError(
                            404,
                            f"{'Directory' if expect_dir else 'File'} not found: {target_path}",
                        ) from exc
                    if exc.errno == errno.ELOOP:
                        raise BridgeRequestError(
                            403,
                            f"Refusing to follow symlink during scoped file access: {target_path}",
                        ) from exc
                    if exc.errno == errno.ENOTDIR:
                        raise BridgeRequestError(
                            400,
                            f"Path is not a directory: {target_path}",
                        ) from exc
                    if exc.errno == errno.ENXIO:
                        raise BridgeRequestError(
                            400,
                            f"Path is not a regular file: {target_path}",
                        ) from exc
                    if exc.errno in (errno.EACCES, errno.EPERM):
                        raise BridgeRequestError(
                            403, redact_secrets(str(exc))
                        ) from exc
                    raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
                os.close(cur_fd)
                cur_fd = next_fd

            st = os.fstat(cur_fd)
            if expect_dir:
                if not stat.S_ISDIR(st.st_mode):
                    raise BridgeRequestError(
                        400, f"Path is not a directory: {target_path}"
                    )
            else:
                if not stat.S_ISREG(st.st_mode):
                    raise BridgeRequestError(
                        400, f"Path is not a regular file: {target_path}"
                    )
            return cur_fd, resolved
        except Exception:
            os.close(cur_fd)
            raise

    def _assert_allowed_file_path(
        self,
        abs_path: str,
        *,
        allow_root_self: bool = True,
        restricted_roots: list[str] | None = None,
    ) -> str:
        resolved = os.path.realpath(abs_path)
        if not self._is_within_allowed_roots(resolved):
            raise BridgeRequestError(
                403,
                f"Path '{abs_path}' is outside the allowed file directories ({', '.join(self.allowed_file_roots)}).",
            )
        if restricted_roots is not None and not self._is_within_roots(
            resolved, restricted_roots
        ):
            raise BridgeRequestError(
                403,
                f"Path '{abs_path}' is outside the allowed file scope for this AI pass.",
            )
        if not allow_root_self and resolved in self.allowed_file_roots:
            raise BridgeRequestError(
                403, f"Refusing to delete an allowed root directory: {abs_path}"
            )
        self._assert_not_secret_file(abs_path)
        self._assert_not_secret_file(resolved)
        return resolved

    def _run_cmd_bounded(
        self,
        cmd: list[str],
        *,
        label: str,
        timeout: float,
        cwd: str | None = None,
        max_bytes: int = MAX_COMMAND_OUTPUT_BYTES,
        redact: bool = True,
    ) -> tuple[int, str, str, bool]:
        """
        Run a subprocess in its own process group, streaming output with a hard memory cap.
        Output is redacted unless `redact=False`, which only fixed-argv operations that parse
        the output themselves and never return it raw (e.g. `t3_pair`) may use.
        """
        buf_cap = max_bytes + 4096
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                shell=False,
                env=_sanitized_subprocess_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"{label} CLI binary not found ({cmd[0]})."
            ) from exc

        out_chunks: list[bytes] = []
        err_chunks: list[bytes] = []
        trunc_flags = [False, False]

        def _drain(stream: Any, bucket: list[bytes], flag_idx: int) -> None:
            kept = 0
            try:
                while True:
                    chunk = stream.read(4096)
                    if not chunk:
                        break
                    if kept < buf_cap:
                        take = min(len(chunk), buf_cap - kept)
                        bucket.append(chunk[:take])
                        kept += take
                        if take < len(chunk):
                            trunc_flags[flag_idx] = True
                    else:
                        trunc_flags[flag_idx] = True
            finally:
                try:
                    stream.close()
                except OSError:
                    pass

        t_out = threading.Thread(
            target=_drain, args=(proc.stdout, out_chunks, 0), daemon=True
        )
        t_err = threading.Thread(
            target=_drain, args=(proc.stderr, err_chunks, 1), daemon=True
        )
        t_out.start()
        t_err.start()

        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except OSError:
                proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            t_out.join(timeout=2)
            t_err.join(timeout=2)
            raise BridgeRequestError(
                504, f"{label} command timed out after {format_seconds(timeout)}."
            ) from exc

        t_out.join(timeout=2)
        t_err.join(timeout=2)
        raw_out = b"".join(out_chunks).decode("utf-8", errors="replace")
        raw_err = b"".join(err_chunks).decode("utf-8", errors="replace")
        if not redact:
            return (
                int(proc.returncode or 0),
                raw_out[:max_bytes],
                raw_err[:max_bytes],
                len(raw_out) > max_bytes
                or len(raw_err) > max_bytes
                or trunc_flags[0]
                or trunc_flags[1],
            )
        stdout, out_trunc = self._truncate_redacted_output(raw_out, max_bytes=max_bytes)
        stderr, err_trunc = self._truncate_redacted_output(raw_err, max_bytes=max_bytes)
        return (
            int(proc.returncode or 0),
            stdout,
            stderr,
            out_trunc or err_trunc or trunc_flags[0] or trunc_flags[1],
        )

    def exec_in_app(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise BridgeRequestError(
                400, "Field 'command' must be a non-empty string (max 8000 chars)."
            )
        service = payload.get("service", "app")
        if not isinstance(service, str) or not SERVICE_NAME_PATTERN.fullmatch(service):
            raise BridgeRequestError(400, "Field 'service' is invalid.")
        raw_timeout = payload.get("timeoutSeconds", DEFAULT_HOST_CMD_TIMEOUT_S)
        if not isinstance(raw_timeout, (int, float)) or isinstance(raw_timeout, bool):
            raise BridgeRequestError(400, "Field 'timeoutSeconds' must be a number.")
        timeout_s = max(1, min(int(raw_timeout), MAX_HOST_CMD_TIMEOUT_S))

        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            with self._validated_compose_context(app_dir, slug) as (
                compose_path,
                project_dir,
            ):
                base = self._compose_cmd_base(slug, project_dir, compose_path)
                # Enforce timeout INSIDE the container using a dedicated process group
                # (`setsid`) so both the shell and all child processes are killed on timeout,
                # and emit a unique per-call sentinel only when the deadline actually expires
                # (avoiding false positives on commands that intentionally exit 124).
                sentinel = f"__VPSAGENT_EXEC_TIMEOUT_{os.urandom(8).hex()}__"
                inner_wrapper = (
                    'if command -v setsid >/dev/null 2>&1; then '
                    'setsid sh -lc "$1" & pid=$!; '
                    'else sh -lc "$1" & pid=$!; fi; '
                    f'(sleep {timeout_s}; '
                    'if kill -0 "$pid" 2>/dev/null; then '
                    f'printf "\\n{sentinel}\\n" >&2; '
                    'kill -TERM -"$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; '
                    'sleep 1; '
                    'kill -KILL -"$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; '
                    'fi) & watcher=$!; '
                    'wait "$pid"; rc=$?; '
                    'kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; '
                    'exit "$rc"'
                )
                t0 = time.monotonic()
                rc, stdout, stderr, truncated = self._run_cmd_bounded(
                    [
                        self.docker_bin,
                        *base,
                        "exec",
                        "-T",
                        service,
                        "sh",
                        "-c",
                        inner_wrapper,
                        "vpsagent-exec",
                        command,
                    ],
                    label="Docker exec",
                    timeout=timeout_s + 4,
                )
                if sentinel in stderr:
                    raise BridgeRequestError(
                        504,
                        f'Command inside "{slug}" timed out after {timeout_s}s.',
                    )
                elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
                return {
                    "exitCode": rc,
                    "stdout": stdout,
                    "stderr": stderr,
                    "durationMs": elapsed_ms,
                    "truncated": truncated,
                }

    # -- Scheduled tasks ------------------------------------------------------

    @contextmanager
    def _brief_lock_for(self, slug: str, wait_s: float) -> Iterator[None]:
        """Like `_lock_for`, but gives up when a build or another change holds the app."""
        with self._locks_guard:
            entry = self._slug_locks.setdefault(slug, _SlugLockEntry())
            entry.refs += 1
        try:
            if not entry.lock.acquire(timeout=wait_s):
                raise BridgeRequestError(
                    423, f'App "{slug}" is busy with another change.'
                )
            try:
                yield
            finally:
                entry.lock.release()
        finally:
            with self._locks_guard:
                entry.refs -= 1
                if entry.refs == 0:
                    self._slug_locks.pop(slug, None)

    def _app_container_state(self, slug: str) -> dict[str, Any] | None:
        """The app's own container, or None when there is none that VPSAgent made."""
        res = self._run_docker(
            ["inspect", "--type", "container", f"vpsagent-app-{slug}"],
            timeout=15,
            check=False,
        )
        if res.returncode != 0:
            return None
        try:
            found = json.loads(res.stdout)[0]
            labels = found["Config"].get("Labels") or {}
            state = found["State"]
            if labels.get("com.docker.compose.project") != f"vpsagent-{slug}":
                return None
            return {
                "id": str(found["Id"]),
                "running": bool(state["Running"])
                and not state.get("Paused")
                and not state.get("Restarting"),
                "startedAt": str(state.get("StartedAt")),
            }
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            return None

    @staticmethod
    def _task_wrapper(timeout_s: int, sentinel: str) -> str:
        """
        The same time limit inside the container as `exec_in_app`: the command gets its own
        process group, which is stopped when the time is up. Because a task runs again and
        again, nothing may stay behind: the watcher takes its own `sleep` with it, and
        whatever the command left in the background is stopped when the command ends.
        """
        return (
            'if command -v setsid >/dev/null 2>&1; then '
            'setsid sh -lc "$1" & pid=$!; '
            'else sh -lc "$1" & pid=$!; fi; '
            "(trap 'kill \"$!\" 2>/dev/null; wait \"$!\" 2>/dev/null; exit 0' TERM; "
            f'sleep {timeout_s} & wait "$!"; '
            'if kill -0 "$pid" 2>/dev/null; then '
            f'printf "\\n{sentinel}\\n" >&2; '
            'kill -TERM -"$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; '
            'sleep 1; '
            'kill -KILL -"$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; '
            'fi) & watcher=$!; '
            'wait "$pid"; rc=$?; '
            'kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; '
            'kill -KILL -"$pid" 2>/dev/null; '
            'exit "$rc"'
        )

    @staticmethod
    def _redacted_tail(raw: bytes, was_cut: bool) -> tuple[str, bool]:
        """
        The last part of the output, redacted. Where the start is missing, a secret could be
        cut in half and no longer be recognised, so the first, incomplete line goes too.
        """
        text = raw.decode("utf-8", errors="replace").replace("\x00", "")
        if was_cut:
            newline = text.find("\n")
            text = text[newline + 1 :] if 0 <= newline < len(text) - 1 else text[1024:]
        end = re.search(r"-----END [A-Z0-9 ]*PRIVATE KEY-----", text)
        if end and "PRIVATE KEY" not in text[: end.start()]:
            text = "[REDACTED_PRIVATE_KEY]" + text[end.end() :]
        redacted = redact_secrets(text)
        redacted = re.sub(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*",
            "[REDACTED_PRIVATE_KEY]",
            redacted,
            flags=re.S,
        )
        encoded = redacted.encode("utf-8", errors="replace")
        if len(encoded) <= MAX_TASK_OUTPUT_BYTES:
            return redacted, was_cut
        return encoded[-MAX_TASK_OUTPUT_BYTES:].decode("utf-8", errors="ignore"), True

    def exec_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Runs one scheduled task inside the app's own container: the same shell, user,
        container limits and redaction as `exec_in_app`. The differences:

        - The app lock is held only while the container is looked up, never while the command
          runs, so a long task cannot hold up a build, a restart or a backup. When one of
          those replaces the container, the command ends with it and `containerChanged` says so.
        - It may take up to MAX_TASK_TIMEOUT_S. Reaching the limit is an answer, not an error.
        - The END of the output is kept, because that is where a script says how it went.
        """
        slug = validate_slug(payload.get("slug"))
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise BridgeRequestError(
                400, "Field 'command' must be a non-empty string (max 8000 chars)."
            )
        if "\x00" in command:
            raise BridgeRequestError(400, "Field 'command' is invalid.")
        timeout_s = payload.get("timeoutSeconds")
        if (
            isinstance(timeout_s, bool)
            or not isinstance(timeout_s, int)
            or not 1 <= timeout_s <= MAX_TASK_TIMEOUT_S
        ):
            raise BridgeRequestError(
                400,
                f"Field 'timeoutSeconds' must be a whole number from 1 to {MAX_TASK_TIMEOUT_S}.",
            )
        if not self._task_slots.acquire(blocking=False):
            raise BridgeRequestError(423, "Too many tasks are running on this server.")
        try:
            with self._brief_lock_for(slug, 5):
                resolve_scoped_app_dir(self.apps_root, slug)
                before = self._app_container_state(slug)
            if before is None or not before["running"]:
                raise BridgeRequestError(409, f'App "{slug}" is not running.')
            return self._run_task(slug, command, timeout_s, before)
        finally:
            self._task_slots.release()

    def _run_task(
        self, slug: str, command: str, timeout_s: int, before: dict[str, Any]
    ) -> dict[str, Any]:
        sentinel = f"__VPSAGENT_TASK_TIMEOUT_{os.urandom(8).hex()}__"
        keep = 2 * MAX_TASK_OUTPUT_BYTES
        tails = [bytearray(), bytearray()]
        cut = [False, False]
        t0 = time.monotonic()
        try:
            proc = subprocess.Popen(
                [
                    self.docker_bin,
                    "exec",
                    before["id"],
                    "sh",
                    "-c",
                    self._task_wrapper(timeout_s, sentinel),
                    "vpsagent-task",
                    command,
                ],
                shell=False,
                env=_sanitized_subprocess_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(503, "Docker CLI binary not found.") from exc

        def _drain(stream: Any, index: int) -> None:
            tail = tails[index]
            with stream:
                while chunk := stream.read1(65536):
                    tail += chunk
                    if len(tail) > keep:
                        del tail[: len(tail) - keep]
                        cut[index] = True

        readers = [
            threading.Thread(target=_drain, args=(stream, index), daemon=True)
            for index, stream in enumerate((proc.stdout, proc.stderr))
        ]
        for reader in readers:
            reader.start()
        timed_out = False
        try:
            # The limit inside the container comes first; this one is for a stuck Docker.
            proc.wait(timeout=timeout_s + 10)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        for reader in readers:
            reader.join(timeout=2)
        elapsed_ms = round((time.monotonic() - t0) * 1000, 1)

        stdout, out_cut = self._redacted_tail(bytes(tails[0]), cut[0])
        stderr, err_cut = self._redacted_tail(bytes(tails[1]), cut[1])
        if sentinel.encode() in tails[1]:
            timed_out = True
            stderr = stderr.replace(f"\n{sentinel}\n", "")
        exit_code = -9 if proc.returncode is None else int(proc.returncode)
        # A command that was ended from outside (128 + signal) can finish a moment before
        # Docker reports that the container stopped.
        changed = False
        if exit_code != 0 and not timed_out:
            changed = self._task_container_changed(slug, before)
            if not changed and (exit_code < 0 or exit_code in (137, 143)):
                time.sleep(1)
                changed = self._task_container_changed(slug, before)
        return {
            "exitCode": exit_code,
            "stdout": stdout,
            "stderr": stderr,
            "durationMs": elapsed_ms,
            "truncated": out_cut or err_cut,
            "timedOut": timed_out,
            "containerChanged": changed,
        }

    def _task_container_changed(self, slug: str, before: dict[str, Any]) -> bool:
        try:
            return self._app_container_state(slug) != before
        except BridgeRequestError:
            # Docker does not answer: it is not known whether the app is still the same.
            return True

    def t3_pair(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Owner-only T3 Code pairing: runs the FIXED argv
        `t3 pair --base-dir /home/dev/.t3 --ttl <N>m --label "VPSAgent dashboard"` in the
        app container (no shell, no caller-supplied command) and returns only the parsed
        pairing URL, code and expiry. Raw output is never returned or logged, and generic
        exec redaction is unchanged. The Control API only calls this for t3-code apps from
        the owner's dashboard session (never from MCP).
        """
        slug = validate_slug(payload.get("slug"))
        raw_ttl = payload.get("ttlMinutes", 15)
        if (
            isinstance(raw_ttl, bool)
            or not isinstance(raw_ttl, int)
            or raw_ttl < 1
            or raw_ttl > T3_PAIR_MAX_TTL_MINUTES
        ):
            raise BridgeRequestError(
                400,
                f"Field 'ttlMinutes' must be an integer between 1 and {T3_PAIR_MAX_TTL_MINUTES}.",
            )
        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            with self._validated_compose_context(app_dir, slug) as (
                compose_path,
                project_dir,
            ):
                base = self._compose_cmd_base(slug, project_dir, compose_path)
                rc, stdout, stderr, _truncated = self._run_cmd_bounded(
                    [
                        self.docker_bin,
                        *base,
                        "exec",
                        "-T",
                        "app",
                        "t3",
                        "pair",
                        "--base-dir",
                        T3_PAIR_BASE_DIR,
                        "--ttl",
                        f"{raw_ttl}m",
                        "--label",
                        "VPSAgent dashboard",
                    ],
                    label="T3 pairing",
                    timeout=T3_PAIR_TIMEOUT_S,
                    max_bytes=65536,
                    redact=False,
                )
        parsed = parse_t3_pair_output(f"{stdout}\n{stderr}")
        if rc != 0 or parsed is None:
            raise BridgeRequestError(
                502,
                f'T3 Code in "{slug}" did not return a pairing link (exit {rc}). Is the app running the t3-code template?',
            )
        expires_at = (
            (datetime.now(timezone.utc) + timedelta(minutes=raw_ttl))
            .isoformat()
            .replace("+00:00", "Z")
        )
        return {
            "pairingUrl": parsed["pairingUrl"],
            "token": parsed["token"],
            "expiresAt": expires_at,
        }

    def _running_app_container(self, slug: str) -> str:
        """The id of the app's own container. Needs no lock, because nothing is changed: a screen
        stays visible while a new version is being built, and ends with its container."""
        resolve_scoped_app_dir(self.apps_root, slug)
        state = self._app_container_state(slug)
        if state is None or not state["running"]:
            raise BridgeRequestError(409, f'App "{slug}" is not running.')
        return state["id"]

    def t3_screens(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Owner-only: the agent screens that are open in a T3 Code app."""
        slug = validate_slug(payload.get("slug"))
        rc, stdout, _stderr, cut = self._run_cmd_bounded(
            [self.docker_bin, "exec", self._running_app_container(slug), *T3_SCREENS_ARGV, "list"],
            label="Agent screens",
            timeout=T3_SCREENS_TIMEOUT_S,
            max_bytes=65536,
            redact=False,
        )
        # An image from before live viewing has no such program, or one that says nothing here.
        if rc in (126, 127) or not stdout.strip():
            return {"supported": False, "limit": 0, "screens": []}
        try:
            found = json.loads(stdout)
        except ValueError:
            found = None
        if rc != 0 or cut or not isinstance(found, dict) or not isinstance(found.get("screens"), list):
            raise BridgeRequestError(502, f'The agent screens of "{slug}" could not be read.')
        return {"supported": True, "limit": found.get("limit"), "screens": found["screens"]}

    @contextmanager
    def t3_screen_viewer(self, payload: dict[str, Any]) -> Iterator[subprocess.Popen[bytes]]:
        """
        Owner-only: a running `t3-screens view <id>` in the app's container, for one viewer. It
        talks to the screen through a private socket file, so no port is opened anywhere. The
        Control API decides which mouse and keyboard messages get this far.
        """
        slug = validate_slug(payload.get("slug"))
        screen_id = payload.get("screenId")
        if not isinstance(screen_id, str) or not _T3_SCREEN_ID_RE.fullmatch(screen_id):
            raise BridgeRequestError(400, "Field 'screenId' is invalid.")
        if not self._screen_slots.acquire(blocking=False):
            raise BridgeRequestError(423, "Too many screens are being watched on this server.")
        try:
            try:
                proc = subprocess.Popen(
                    [
                        self.docker_bin,
                        "exec",
                        "-i",
                        self._running_app_container(slug),
                        *T3_SCREENS_ARGV,
                        "view",
                        screen_id,
                    ],
                    shell=False,
                    env=_sanitized_subprocess_env(),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
            except FileNotFoundError as exc:
                raise BridgeRequestError(503, "Docker CLI binary not found.") from exc
            try:
                yield proc
            finally:
                # The end of its input makes the program in the container stop by itself. Its
                # output is closed last, because that waits for a thread that still reads it.
                try:
                    proc.stdin.close()  # type: ignore[union-attr]
                except OSError:
                    pass
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        proc.kill()
                    proc.wait(timeout=5)
                proc.stdout.close()  # type: ignore[union-attr]
        finally:
            self._screen_slots.release()

    def _require_host_admin(self, action_label: str) -> None:
        if not self.enable_host_admin:
            raise BridgeRequestError(
                403,
                f"Host administration is turned off on this server, so '{action_label}' is blocked. "
                "To turn it on, connect to your server over SSH and run "
                f"`{ENABLE_HOST_ADMIN_CMD_HINT}` "
                "(or re-run install.sh with `--enable-host-admin`, or set "
                "VPSAGENT_ENABLE_HOST_ADMIN=true in /var/lib/vpsagent/.env and restart vpsagent-runtime).",
            )

    def host_exec(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("run_host_command")
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise BridgeRequestError(
                400, "Field 'command' must be a non-empty string (max 8000 chars)."
            )
        cwd_raw = payload.get("cwd")
        cwd: str | None = None
        if cwd_raw is not None:
            cwd = self._validate_abs_path(cwd_raw, "cwd")
            if not os.path.isdir(cwd):
                raise BridgeRequestError(
                    400, f"Working directory does not exist: {cwd}"
                )
        raw_timeout = payload.get("timeoutSeconds", DEFAULT_HOST_CMD_TIMEOUT_S)
        if not isinstance(raw_timeout, (int, float)) or isinstance(raw_timeout, bool):
            raise BridgeRequestError(400, "Field 'timeoutSeconds' must be a number.")
        timeout_s = max(1, min(int(raw_timeout), MAX_HOST_CMD_TIMEOUT_S))

        shell_bin = "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"
        t0 = time.monotonic()
        rc, stdout, stderr, truncated = self._run_cmd_bounded(
            [shell_bin, "-lc", command],
            label="Host shell",
            timeout=timeout_s,
            cwd=cwd,
        )
        elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
        return {
            "exitCode": rc,
            "stdout": stdout,
            "stderr": stderr,
            "durationMs": elapsed_ms,
            "truncated": truncated,
        }

    def list_files(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)
        show_hidden = bool(payload.get("showHidden", False))
        raw_max = payload.get("maxEntries", 200)
        if not isinstance(raw_max, int) or isinstance(raw_max, bool):
            raise BridgeRequestError(400, "Field 'maxEntries' must be an integer.")
        max_entries = max(1, min(raw_max, 500))

        dir_fd, _resolved = self._open_scoped_fd(
            target_path, expect_dir=True, restricted_roots=restricted_roots
        )
        try:
            try:
                with os.scandir(dir_fd) as it:
                    raw_entries = list(it)
            except OSError as exc:
                raise BridgeRequestError(500, redact_secrets(str(exc))) from exc

            entries: list[dict[str, Any]] = []
            for item in raw_entries:
                if not show_hidden and item.name.startswith("."):
                    continue
                try:
                    st = item.stat(follow_symlinks=False)
                    if stat.S_ISLNK(st.st_mode):
                        entry_type = "symlink"
                    elif stat.S_ISDIR(st.st_mode):
                        entry_type = "dir"
                    elif stat.S_ISREG(st.st_mode):
                        entry_type = "file"
                    else:
                        entry_type = "other"
                    size_bytes = int(st.st_size) if entry_type == "file" else 0
                    mod_at = datetime.fromtimestamp(
                        st.st_mtime, tz=timezone.utc
                    ).isoformat()
                except OSError:
                    entry_type = "other"
                    size_bytes = 0
                    mod_at = None
                entries.append(
                    {
                        "name": item.name,
                        "path": os.path.join(target_path, item.name),
                        "type": entry_type,
                        "sizeBytes": size_bytes,
                        "modifiedAt": mod_at,
                    }
                )
        finally:
            os.close(dir_fd)

        entries.sort(key=lambda e: (0 if e["type"] == "dir" else 1, e["name"].lower()))
        truncated = len(entries) > max_entries
        return {
            "path": target_path,
            "entries": entries[:max_entries],
            "truncated": truncated,
        }

    def read_file(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)

        raw_start = payload.get("startLine", 1)
        raw_end = payload.get("endLine")
        raw_max_bytes = payload.get("maxBytes", 65536)
        if not isinstance(raw_start, int) or isinstance(raw_start, bool) or raw_start < 1:
            raise BridgeRequestError(400, "Field 'startLine' must be an integer >= 1.")
        if raw_end is not None and (
            not isinstance(raw_end, int)
            or isinstance(raw_end, bool)
            or raw_end < raw_start
        ):
            raise BridgeRequestError(
                400, "Field 'endLine' must be an integer >= startLine."
            )
        if not isinstance(raw_max_bytes, int) or isinstance(raw_max_bytes, bool):
            raise BridgeRequestError(400, "Field 'maxBytes' must be an integer.")
        max_bytes = max(256, min(raw_max_bytes, MAX_READ_FILE_BYTES))

        file_fd, _resolved = self._open_scoped_fd(
            target_path, expect_dir=False, restricted_roots=restricted_roots
        )
        try:
            with os.fdopen(file_fd, "rb") as fh:
                size_bytes = os.fstat(fh.fileno()).st_size
                raw_chunk = fh.read(MAX_READ_SCAN_BYTES + 1)
        except OSError as exc:
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc

        scan_truncated = len(raw_chunk) > MAX_READ_SCAN_BYTES
        if scan_truncated:
            raw_chunk = raw_chunk[:MAX_READ_SCAN_BYTES]
        decoded = raw_chunk.decode("utf-8", errors="replace")
        all_lines = decoded.splitlines()

        total_lines = len(all_lines)
        start_idx = raw_start - 1
        end_idx = raw_end if raw_end is not None else total_lines
        selected = all_lines[start_idx:end_idx]
        joined = "\n".join(selected)
        content, truncated = self._truncate_redacted_output(joined, max_bytes=max_bytes)
        actual_end = min(end_idx, total_lines)
        return {
            "path": target_path,
            "content": content,
            "sizeBytes": int(size_bytes),
            "totalLines": total_lines,
            "startLine": raw_start,
            "endLine": actual_end,
            "truncated": scan_truncated or truncated or (actual_end < total_lines),
        }

    def _open_scoped_parent_fd(
        self,
        target_path: str,
        *,
        restricted_roots: list[str] | None = None,
        create_dirs: bool = False,
        inherit_owner: tuple[int, int] | None = None,
        missing_parent_status: int = 400,
    ) -> tuple[int, str, str]:
        """Walks from a canonical allowed root to `dirname(target_path)` with O_NOFOLLOW.

        Resolves only the parent directory so the final component (`leaf`) is never
        followed across symlinks; callers operate on `leaf` relative to `parent_fd`.
        """
        norm_target = os.path.normpath(target_path)
        parent_dir, leaf = os.path.split(norm_target)
        if not leaf or leaf in (".", ".."):
            raise BridgeRequestError(
                403, f"Path '{target_path}' escapes the allowed directory."
            )
        resolved_parent = os.path.realpath(parent_dir)
        resolved_leaf_path = os.path.join(resolved_parent, leaf)
        matching_allowed = [
            root
            for root in self.allowed_file_roots
            if self._is_within_roots(resolved_parent, [root])
        ]
        if not matching_allowed:
            raise BridgeRequestError(
                403, f"Path '{target_path}' is outside allowed host directories."
            )
        base_root = min(matching_allowed, key=len)
        if restricted_roots is not None:
            matching_restricted = [
                root
                for root in restricted_roots
                if self._is_within_roots(resolved_parent, [root])
            ]
            if not matching_restricted:
                raise BridgeRequestError(
                    403, f"Path '{target_path}' is outside the allowed file scope."
                )
            pass_root = min(matching_restricted, key=len)
            base_root = pass_root if len(pass_root) >= len(base_root) else base_root

        self._assert_not_secret_file(base_root)
        rel_parent = os.path.relpath(resolved_parent, base_root)
        parent_parts = [p for p in rel_parent.split(os.sep) if p and p != "."]
        if any(p == ".." for p in parent_parts):
            raise BridgeRequestError(
                403, f"Path '{target_path}' escapes the allowed directory."
            )
        dir_flags = (
            os.O_RDONLY
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_DIRECTORY", 0)
        )
        nofollow_flag = getattr(os, "O_NOFOLLOW", 0)
        if create_dirs and not os.path.exists(base_root):
            os.makedirs(base_root, exist_ok=True)
        try:
            cur_fd = os.open(base_root, dir_flags)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                msg = (
                    f"Path not found: {target_path}"
                    if missing_parent_status == 404
                    else f"Parent directory does not exist: {parent_dir}"
                )
                raise BridgeRequestError(missing_parent_status, msg) from exc
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
        cur_logical = base_root
        try:
            for part in parent_parts:
                cur_logical = os.path.join(cur_logical, part)
                self._assert_not_secret_file(cur_logical)
                try:
                    next_fd = os.open(part, dir_flags | nofollow_flag, dir_fd=cur_fd)
                except OSError as exc:
                    if exc.errno == errno.ENOENT and create_dirs:
                        try:
                            os.mkdir(part, 0o755, dir_fd=cur_fd)
                        except FileExistsError:
                            pass
                        next_fd = os.open(part, dir_flags | nofollow_flag, dir_fd=cur_fd)
                        if inherit_owner is not None:
                            try:
                                os.fchown(next_fd, inherit_owner[0], inherit_owner[1])
                            except OSError:
                                pass
                    elif exc.errno == errno.ENOENT:
                        msg = (
                            f"Path not found: {target_path}"
                            if missing_parent_status == 404
                            else f"Parent directory does not exist: {parent_dir}"
                        )
                        raise BridgeRequestError(missing_parent_status, msg) from exc
                    elif exc.errno == errno.ELOOP:
                        raise BridgeRequestError(
                            403, f"Refusing to follow symlink during scoped file access: {target_path}"
                        ) from exc
                    else:
                        raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
                os.close(cur_fd)
                cur_fd = next_fd
            self._assert_not_secret_file(os.path.join(cur_logical, leaf))
            return cur_fd, leaf, resolved_leaf_path
        except Exception:
            os.close(cur_fd)
            raise

    def write_file(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("write_file")
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)
        self._assert_allowed_file_path(target_path, restricted_roots=restricted_roots)

        content = payload.get("content")
        if not isinstance(content, str):
            raise BridgeRequestError(400, "Field 'content' must be a string.")
        encoded = content.encode("utf-8")
        if len(encoded) > MAX_WRITE_FILE_BYTES:
            raise BridgeRequestError(
                413,
                f"File content exceeds maximum size ({MAX_WRITE_FILE_BYTES} bytes).",
            )
        append = bool(payload.get("append", False))
        create_dirs = bool(payload.get("createDirs", False))

        parent_dir = os.path.dirname(target_path)
        inherit_owner: tuple[int, int] | None = None
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            # Inherit the nearest existing ancestor's non-root owner (e.g. an app's data/
            # or workspace/ owned by 1000:1000) so newly created files stay writable by the app.
            probe = parent_dir
            while probe and not os.path.exists(probe):
                nxt = os.path.dirname(probe)
                if nxt == probe:
                    break
                probe = nxt
            if probe and os.path.isdir(probe):
                try:
                    pst = os.lstat(probe)
                    if pst.st_uid != 0 or pst.st_gid != 0:
                        inherit_owner = (pst.st_uid, pst.st_gid)
                except OSError:
                    inherit_owner = None

        parent_fd, leaf, _ = self._open_scoped_parent_fd(
            target_path,
            restricted_roots=restricted_roots,
            create_dirs=create_dirs,
            inherit_owner=inherit_owner,
        )
        try:
            existed_before = True
            try:
                os.lstat(leaf, dir_fd=parent_fd)
            except FileNotFoundError:
                existed_before = False
            open_flags = (
                os.O_WRONLY
                | os.O_CREAT
                | (os.O_APPEND if append else os.O_TRUNC)
                | getattr(os, "O_NOFOLLOW", 0)
                | getattr(os, "O_CLOEXEC", 0)
            )
            file_fd = os.open(leaf, open_flags, 0o644, dir_fd=parent_fd)
            try:
                fst = os.fstat(file_fd)
                if not stat.S_ISREG(fst.st_mode):
                    raise BridgeRequestError(
                        400, f"Path is not a regular file: {target_path}"
                    )
                if inherit_owner is not None and not existed_before:
                    try:
                        os.fchown(file_fd, inherit_owner[0], inherit_owner[1])
                    except OSError:
                        pass
                with os.fdopen(file_fd, "wb") as fh:
                    file_fd = -1
                    fh.write(encoded)
            finally:
                if file_fd >= 0:
                    os.close(file_fd)
        except BridgeRequestError:
            raise
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise BridgeRequestError(
                    403, f"Refusing to follow symlink while writing file: {target_path}"
                ) from exc
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
        finally:
            os.close(parent_fd)

        return {
            "ok": True,
            "path": target_path,
            "bytesWritten": len(encoded),
            "appended": append,
        }

    def delete_file(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("delete_file")
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)
        if target_path in PROTECTED_DELETE_PATHS or os.path.realpath(
            target_path
        ) in PROTECTED_DELETE_PATHS:
            raise BridgeRequestError(
                403, f"Refusing to delete protected system path: {target_path}"
            )
        self._assert_allowed_file_path(
            target_path, allow_root_self=False, restricted_roots=restricted_roots
        )

        recursive = bool(payload.get("recursive", False))
        parent_fd, leaf, resolved_target = self._open_scoped_parent_fd(
            target_path,
            restricted_roots=restricted_roots,
            create_dirs=False,
            missing_parent_status=404,
        )
        try:
            try:
                st = os.lstat(leaf, dir_fd=parent_fd)
            except FileNotFoundError as exc:
                raise BridgeRequestError(404, f"Path not found: {target_path}") from exc

            if stat.S_ISLNK(st.st_mode):
                os.unlink(leaf, dir_fd=parent_fd)
                deleted_type = "symlink"
            elif stat.S_ISDIR(st.st_mode):
                if recursive:
                    for dirpath, dirnames, filenames in os.walk(
                        resolved_target, followlinks=False
                    ):
                        for entry_name in (*dirnames, *filenames):
                            entry_path = os.path.join(dirpath, entry_name)
                            if self._is_secret_path(entry_path):
                                raise BridgeRequestError(
                                    403,
                                    f"Refusing recursive delete because directory contains protected file: {entry_name}",
                                )
                            if not self._is_within_allowed_roots(os.path.realpath(entry_path)):
                                raise BridgeRequestError(
                                    403,
                                    f"Refusing recursive delete because entry resolves outside allowed directories: {entry_name}",
                                )
                    shutil.rmtree(resolved_target)
                else:
                    os.rmdir(leaf, dir_fd=parent_fd)
                deleted_type = "dir"
            else:
                os.unlink(leaf, dir_fd=parent_fd)
                deleted_type = "file"
        except BridgeRequestError:
            raise
        except OSError as exc:
            raise BridgeRequestError(400, redact_secrets(str(exc))) from exc
        finally:
            os.close(parent_fd)

        return {
            "ok": True,
            "path": target_path,
            "deletedType": deleted_type,
        }

    def list_services(self, payload: dict[str, Any]) -> dict[str, Any]:
        filter_str = payload.get("filter")
        if filter_str is not None and not isinstance(filter_str, str):
            raise BridgeRequestError(400, "Field 'filter' must be a string.")
        filter_lower = filter_str.strip().lower() if filter_str else ""

        state = payload.get("state", "all")
        if state not in ("all", "running", "failed"):
            raise BridgeRequestError(
                400, "Field 'state' must be one of: all, running, failed."
            )

        raw_limit = payload.get("limit", 100)
        if not isinstance(raw_limit, int) or isinstance(raw_limit, bool):
            raise BridgeRequestError(400, "Field 'limit' must be an integer.")
        limit = max(1, min(raw_limit, 300))

        cmd = [
            self.systemctl_bin,
            "list-units",
            "--type=service",
            "--all",
            "--no-pager",
            "--no-legend",
            "--plain",
        ]
        if state == "running":
            cmd.append("--state=running")
        elif state == "failed":
            cmd.append("--state=failed")

        proc = self._run_cmd(cmd, label="systemd", timeout=20, check=False)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "systemctl failed").strip()
            raise BridgeRequestError(502, redact_secrets(detail))

        services: list[dict[str, str]] = []
        for line in (proc.stdout or "").splitlines():
            parts = line.strip().split(None, 4)
            if len(parts) < 4:
                continue
            name, load_state, active_state, sub_state = parts[:4]
            description = parts[4] if len(parts) > 4 else ""
            if filter_lower and filter_lower not in name.lower() and filter_lower not in description.lower():
                continue
            services.append(
                {
                    "name": name,
                    "loadState": load_state,
                    "activeState": active_state,
                    "subState": sub_state,
                    "description": redact_secrets(description),
                }
            )

        truncated = len(services) > limit
        return {
            "services": services[:limit],
            "truncated": truncated,
        }

    def manage_service(self, payload: dict[str, Any]) -> dict[str, Any]:
        service = payload.get("service")
        if not isinstance(service, str) or not SERVICE_UNIT_PATTERN.fullmatch(
            service.strip()
        ):
            raise BridgeRequestError(400, "Field 'service' is invalid.")
        service = service.strip()
        action = payload.get("action")
        if not isinstance(action, str) or action not in ALLOWED_SERVICE_ACTIONS:
            raise BridgeRequestError(
                400,
                "Field 'action' must be one of: start, stop, restart, reload, enable, disable, status.",
            )
        if action != "status":
            self._require_host_admin("manage_service")
        if is_protected_service(service) and action in ("stop", "disable"):
            raise BridgeRequestError(
                403,
                f"Cannot {action} protected system service '{service}' because it could lock you out or break VPSAgent.",
            )

        cmd = [self.systemctl_bin, action, "--", service]
        if action == "status":
            cmd.insert(1, "--no-pager")
        proc = self._run_cmd(cmd, label="systemd", timeout=60, check=False)
        state_proc = self._run_cmd(
            [self.systemctl_bin, "is-active", "--", service],
            label="systemd",
            timeout=10,
            check=False,
        )
        active_state = (state_proc.stdout or state_proc.stderr or "unknown").strip()
        raw_out = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
        output, _ = self._truncate_redacted_output(raw_out.strip(), max_bytes=16 * 1024)
        ok = proc.returncode == 0 or (action == "status" and proc.returncode in (0, 3))
        return {
            "ok": ok,
            "service": service,
            "action": action,
            "activeState": active_state,
            "output": output,
        }

    def restart_vps(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("restart_vps")
        if payload.keys() != {"confirm"} or payload["confirm"] is not True:
            raise BridgeRequestError(400, "Confirm the VPS restart first.")
        self._run_cmd(
            ["systemd-run", "--unit=vpsagent-restart-vps", "--on-active=10s",
             "--timer-property=AccuracySec=1s", self.systemctl_bin, "reboot"],
            label="Schedule VPS restart",
            timeout=5,
        )
        return {"scheduled": True, "delaySeconds": 10}

    def shutdown_vps(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("shutdown_vps")
        if payload.keys() != {"confirm"} or payload["confirm"] is not True:
            raise BridgeRequestError(400, "Confirm the VPS shutdown first.")
        allow_wake_up()
        self._run_cmd(
            ["systemd-run", "--unit=vpsagent-shutdown-vps", "--on-active=10s",
             "--timer-property=AccuracySec=1s", self.systemctl_bin, "poweroff"],
            label="Schedule VPS shutdown",
            timeout=5,
        )
        return {"scheduled": True, "delaySeconds": 10}

    def docker_cleanup(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("docker_cleanup")
        prune_images = payload.get("pruneImages", True) is not False
        prune_build_cache = payload.get("pruneBuildCache", True) is not False
        prune_volumes = bool(payload.get("pruneVolumes", False))

        outputs: list[str] = []
        reclaimed_lines: list[str] = []

        steps: list[tuple[str, list[str]]] = [
            ("containers", ["container", "prune", "-f"]),
            ("networks", ["network", "prune", "-f"]),
        ]
        if prune_images:
            steps.append(("dangling-images", ["image", "prune", "-f"]))
            steps.append(
                ("images", ["image", "prune", "-af", "--filter", "label!=vpsagent.managed=true"])
            )
        if prune_build_cache:
            steps.append(("build-cache", ["builder", "prune", "-f"]))
        if prune_volumes:
            steps.append(("volumes", ["volume", "prune", "-f"]))

        all_ok = True
        failed_steps: list[str] = []
        for label, docker_args in steps:
            proc = self._run_docker(docker_args, timeout=120, check=False)
            if proc.returncode != 0:
                all_ok = False
                failed_steps.append(f"{label} (exit {proc.returncode})")
            combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
            outputs.append(f"[{label}] (exit {proc.returncode})\n{combined}")
            for line in combined.splitlines():
                if "reclaimed" in line.lower() or "total" in line.lower():
                    reclaimed_lines.append(f"{label}: {line.strip()}")

        full_output, _ = self._truncate_redacted_output(
            "\n\n".join(outputs), max_bytes=32 * 1024
        )
        if not all_ok:
            reclaimed_summary = (
                f"Docker cleanup failed on: {', '.join(failed_steps)}"
                + (f"; {'; '.join(reclaimed_lines)}" if reclaimed_lines else "")
            )
        else:
            reclaimed_summary = (
                "; ".join(reclaimed_lines)
                if reclaimed_lines
                else "Docker cleanup completed."
            )
        return {
            "ok": all_ok,
            "output": full_output,
            "reclaimedSummary": redact_secrets(reclaimed_summary),
        }

    # ------------------------------------------------------------------
    # Tailscale Status & Serve Management (Allowlisted Host Integration)
    # ------------------------------------------------------------------

    def _is_tailscale_installed(self) -> bool:
        if os.sep in self.tailscale_bin:
            return os.path.isfile(self.tailscale_bin) and os.access(
                self.tailscale_bin, os.X_OK
            )
        return shutil.which(self.tailscale_bin) is not None

    def _inspect_tailscale_serve_details(
        self,
        dns_name: str | None,
        *,
        serve_proc: subprocess.CompletedProcess[str] | None = None,
    ) -> dict[str, Any]:
        proc = (
            serve_proc
            if serve_proc is not None
            else self._run_cmd(
                [self.tailscale_bin, "serve", "status", "--json"],
                label="Tailscale",
                timeout=8,
                check=False,
            )
        )
        return parse_tailscale_serve(
            proc.stdout if proc.returncode == 0 else "", dns_name, self._tailscale_target_port
        )

    def _format_tailscale_conflict_summary(
        self,
        serve_conflict: str,
        conflict_details: dict[str, Any] | None,
        *,
        for_error: bool = False,
    ) -> str:
        if isinstance(conflict_details, dict):
            funnel_active = bool(conflict_details.get("funnelActive"))
            preserved = [
                str(item)
                for item in (conflict_details.get("preservedFunnelSiblings") or [])
                if isinstance(item, str) and item.strip()
            ]
            replaced_root = conflict_details.get("replacedRootRoute")
            removed_mcp = conflict_details.get("removedMcpRoute")
            parts: list[str] = []
            if funnel_active and preserved:
                parts.append(
                    "Port 443 is currently open to the public internet via Tailscale Funnel. "
                    "Switching port 443 to private Tailscale HTTPS turns off public Funnel for the "
                    "entire port 443 listener, keeping sibling routes ("
                    + ", ".join(preserved)
                    + ") available privately inside your tailnet only (stopping public internet access)."
                )
            elif funnel_active:
                parts.append(
                    "Port 443 is currently open to the public internet via Tailscale Funnel. "
                    "Switching port 443 to private Tailscale HTTPS turns off public Funnel for the "
                    "entire port 443 listener."
                )
            if isinstance(replaced_root, str) and replaced_root:
                parts.append(
                    f"The existing root route ({replaced_root}) will be replaced by VPSAgent, "
                    "so that service will lose / access even inside your tailnet."
                )
            if isinstance(removed_mcp, str) and removed_mcp:
                parts.append(
                    f"The conflicting /mcp route ({removed_mcp}) will be removed so VPSAgent's /mcp works, "
                    "so that service will lose /mcp access even inside your tailnet."
                )
            if parts:
                if for_error:
                    if funnel_active and preserved and not replaced_root and not removed_mcp:
                        parts.append("Confirm to make port 443 private anyway.")
                    elif funnel_active and (replaced_root or removed_mcp):
                        parts.append(
                            "Confirm to make port 443 private and apply these route changes."
                        )
                    else:
                        parts.append(
                            "Confirm to apply these port 443 route changes for VPSAgent."
                        )
                return " ".join(parts)

        if for_error:
            return (
                f"Tailscale Serve port 443 is currently forwarding to {serve_conflict}. "
                "Confirm replacement to switch port 443 to VPSAgent."
            )
        return f"Tailscale Serve port 443 is currently forwarding to {serve_conflict}."

    def _inspect_tailscale_serve(
        self, dns_name: str | None
    ) -> tuple[bool, str | None, str | None]:
        details = self._inspect_tailscale_serve_details(dns_name)
        return (
            bool(details["serve_enabled"]),
            details["serve_target"],
            details["serve_conflict"],
        )

    def tailscale_status(self) -> dict[str, Any]:
        if not self._is_tailscale_installed():
            return {
                "installed": False,
                "serviceActive": False,
                "connected": False,
                "backendState": "not_installed",
                "tailscaleIp": None,
                "tailscaleIps": [],
                "hostname": None,
                "dnsName": None,
                "tailnetName": None,
                "magicDnsEnabled": False,
                "httpsCertsAvailable": False,
                "loginUrl": None,
                "serveEnabled": False,
                "serveTarget": None,
                "serveUrl": None,
                "mcpUrl": None,
                "serveConflict": None,
                "serveConflictDetails": None,
                "cliVersion": None,
                "detail": None,
            }

        status_fut = self._net_pool.submit(
            self._run_cmd,
            [self.tailscale_bin, "status", "--json"],
            label="Tailscale",
            timeout=8,
            check=False,
        )
        serve_fut = self._net_pool.submit(
            self._run_cmd,
            [self.tailscale_bin, "serve", "status", "--json"],
            label="Tailscale",
            timeout=8,
            check=False,
        )
        proc = status_fut.result()
        serve_proc: subprocess.CompletedProcess[str] | None = None
        try:
            serve_proc = serve_fut.result()
        except BridgeRequestError:
            serve_proc = None
        parsed_status: dict[str, Any] | None = None
        raw_stdout = (proc.stdout or "").strip()
        if raw_stdout:
            try:
                loaded = json.loads(raw_stdout)
                if isinstance(loaded, dict):
                    parsed_status = loaded
            except json.JSONDecodeError:
                parsed_status = None

        if parsed_status is None:
            combined_err = redact_secrets(
                ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
            )
            err_lower = combined_err.lower()
            service_active = False
            if not any(
                marker in err_lower
                for marker in (
                    "failed to connect to local tailscaled",
                    "not running",
                    "stopped",
                )
            ):
                try:
                    svc_proc = self._run_cmd(
                        [self.systemctl_bin, "is-active", "tailscaled"],
                        label="systemd",
                        timeout=5,
                        check=False,
                    )
                    service_active = (
                        svc_proc.returncode == 0
                        and (svc_proc.stdout or "").strip() == "active"
                    )
                except BridgeRequestError:
                    service_active = False
            return {
                "installed": True,
                "serviceActive": service_active,
                "connected": False,
                "backendState": "stopped",
                "tailscaleIp": None,
                "tailscaleIps": [],
                "hostname": None,
                "dnsName": None,
                "tailnetName": None,
                "magicDnsEnabled": False,
                "httpsCertsAvailable": False,
                "loginUrl": None,
                "serveEnabled": False,
                "serveTarget": None,
                "serveUrl": None,
                "mcpUrl": None,
                "serveConflict": None,
                "serveConflictDetails": None,
                "cliVersion": None,
                "detail": combined_err
                or "Tailscale background service (tailscaled) is not running yet.",
            }

        raw_backend = str(parsed_status.get("BackendState") or "").strip()
        backend_map = {
            "running": "running",
            "needslogin": "needs_login",
            "needsmachineauth": "needs_machine_auth",
            "stopped": "stopped",
            "starting": "starting",
        }
        backend_state = backend_map.get(raw_backend.lower(), "unknown")
        service_active = True

        self_info = (
            parsed_status.get("Self")
            if isinstance(parsed_status.get("Self"), dict)
            else {}
        )
        raw_hostname = self_info.get("HostName")
        hostname = (
            raw_hostname.strip()
            if isinstance(raw_hostname, str) and raw_hostname.strip()
            else None
        )

        raw_dns = self_info.get("DNSName")
        dns_name: str | None = None
        if isinstance(raw_dns, str):
            candidate_dns = raw_dns.strip().rstrip(".").lower()
            if candidate_dns and DOMAIN_PATTERN.match(candidate_dns):
                dns_name = candidate_dns

        raw_ips = self_info.get("TailscaleIPs")
        if not isinstance(raw_ips, list):
            raw_ips = parsed_status.get("TailscaleIPs")
        tailscale_ips: list[str] = []
        if isinstance(raw_ips, list):
            for item in raw_ips:
                if isinstance(item, str) and item.strip():
                    candidate_ip = item.strip()
                    try:
                        ipaddress.ip_address(candidate_ip)
                        tailscale_ips.append(candidate_ip)
                    except ValueError:
                        continue

        tailscale_ip: str | None = None
        for ip in tailscale_ips:
            if ipaddress.ip_address(ip).version == 4:
                tailscale_ip = ip
                break
        if tailscale_ip is None and tailscale_ips:
            tailscale_ip = tailscale_ips[0]

        current_tailnet = (
            parsed_status.get("CurrentTailnet")
            if isinstance(parsed_status.get("CurrentTailnet"), dict)
            else {}
        )
        raw_tailnet_name = current_tailnet.get("Name")
        tailnet_name = (
            raw_tailnet_name.strip()
            if isinstance(raw_tailnet_name, str) and raw_tailnet_name.strip()
            else None
        )
        magic_dns_suffix = (
            current_tailnet.get("MagicDNSSuffix")
            or parsed_status.get("MagicDNSSuffix")
        )
        if "MagicDNSEnabled" in current_tailnet:
            magic_dns_enabled = bool(current_tailnet.get("MagicDNSEnabled"))
        else:
            magic_dns_enabled = bool(
                dns_name
                or (isinstance(magic_dns_suffix, str) and magic_dns_suffix.strip())
            )

        cert_domains = parsed_status.get("CertDomains")
        https_certs_available = isinstance(cert_domains, list) and any(
            isinstance(d, str) and d.strip() for d in cert_domains
        )
        login_url = _normalize_tailscale_url(parsed_status.get("AuthURL"))

        raw_version = parsed_status.get("Version")
        cli_version = (
            raw_version.strip()
            if isinstance(raw_version, str) and raw_version.strip()
            else None
        )

        connected = backend_state == "running" and tailscale_ip is not None
        if connected:
            serve_details = self._inspect_tailscale_serve_details(
                dns_name, serve_proc=serve_proc
            )
            serve_enabled = bool(serve_details["serve_enabled"])
            serve_target = serve_details["serve_target"]
            serve_conflict = serve_details["serve_conflict"]
            serve_conflict_details = serve_details["serve_conflict_details"]
            funnel_active = bool(serve_details["funnel_active"] and serve_details["root_matched"])
        else:
            serve_enabled, serve_target, serve_conflict = False, None, None
            serve_conflict_details = None
            funnel_active = False

        serve_url = f"https://{dns_name}" if (serve_enabled and dns_name) else None
        mcp_url = f"https://{dns_name}/mcp" if (serve_enabled and dns_name) else None

        detail: str | None = None
        if backend_state == "needs_machine_auth":
            detail = "This server is waiting for device approval in your Tailscale admin console."
        elif connected and not magic_dns_enabled:
            detail = (
                "MagicDNS is currently turned off in your tailnet. Enable MagicDNS and HTTPS "
                "Certificates in Tailscale DNS settings for automatic private HTTPS."
            )
        elif connected and not https_certs_available:
            detail = (
                "Tailscale HTTPS Certificates are not enabled for this tailnet yet. "
                "Enable MagicDNS and HTTPS Certificates in Tailscale DNS settings."
            )
        elif serve_conflict:
            detail = self._format_tailscale_conflict_summary(
                str(serve_conflict),
                serve_conflict_details,
                for_error=False,
            )
        elif connected and funnel_active:
            detail = (
                "Public Tailscale Funnel is currently active on port 443. Enable private "
                "Tailscale HTTPS to disable public Funnel and restrict access to your tailnet."
            )

        return {
            "installed": True,
            "serviceActive": service_active,
            "connected": connected,
            "backendState": backend_state,
            "tailscaleIp": tailscale_ip,
            "tailscaleIps": tailscale_ips,
            "hostname": hostname,
            "dnsName": dns_name,
            "tailnetName": tailnet_name,
            "magicDnsEnabled": magic_dns_enabled,
            "httpsCertsAvailable": https_certs_available,
            "loginUrl": login_url,
            "serveEnabled": serve_enabled,
            "serveTarget": serve_target,
            "serveUrl": serve_url,
            "mcpUrl": mcp_url,
            "serveConflict": serve_conflict,
            "serveConflictDetails": serve_conflict_details,
            "cliVersion": cli_version,
            "detail": detail,
        }

    def set_tailscale_serve(self, payload: dict[str, Any]) -> dict[str, Any]:
        enabled = payload.get("enabled")
        if not isinstance(enabled, bool):
            raise BridgeRequestError(400, "Field 'enabled' must be a boolean.")
        force = bool(payload.get("force", False))

        with self._tailscale_lock:
            status = self.tailscale_status()
            if enabled:
                if not status["installed"]:
                    raise BridgeRequestError(
                        400, "Tailscale is not installed on this server yet."
                    )
                if not status["connected"]:
                    raise BridgeRequestError(
                        400,
                        "Tailscale is not connected yet. Sign in to Tailscale first.",
                    )
                if not status["dnsName"]:
                    raise BridgeRequestError(
                        400,
                        "MagicDNS hostname is not available yet. Enable MagicDNS and HTTPS Certificates at https://login.tailscale.com/admin/dns and refresh.",
                    )
                if status["serveConflict"] and not force:
                    raise BridgeRequestError(
                        409,
                        self._format_tailscale_conflict_summary(
                            str(status["serveConflict"]),
                            status.get("serveConflictDetails"),
                            for_error=True,
                        ),
                    )
                if not self._tailscale_target_checker(
                    self._tailscale_target_host, self._tailscale_target_port
                ):
                    raise BridgeRequestError(
                        422,
                        f"VPSAgent's private local proxy port ({self._tailscale_target_host}:{self._tailscale_target_port}) is not open yet. Run the VPSAgent updater or re-run bootstrap/install.sh once so Docker publishes the private loopback port.",
                    )

                # Configure the root proxy FIRST before deleting any existing /mcp mount
                # so an HTTPS approval failure or CLI error never leaves an existing route deleted.
                proc = self._run_cmd(
                    [
                        self.tailscale_bin,
                        "serve",
                        "--bg",
                        "--https=443",
                        self.tailscale_target_url,
                    ],
                    label="Tailscale",
                    timeout=25,
                    check=False,
                )
                raw_out = (proc.stderr or "") + "\n" + (proc.stdout or "")
                action_match = TAILSCALE_LOGIN_URL_RE.search(raw_out)
                action_url = (
                    _normalize_tailscale_url(action_match.group(0))
                    if action_match
                    else None
                )
                if proc.returncode != 0:
                    if action_url:
                        raise BridgeRequestError(
                            422,
                            f"Tailscale Serve needs HTTPS enabled in your Tailscale DNS settings first. Open {action_url} to enable it, then try again.",
                        )
                    combined = redact_secrets(raw_out.strip())
                    raise BridgeRequestError(
                        422,
                        combined or "Could not enable Tailscale Serve on port 443.",
                    )
                if action_url is not None:
                    raise BridgeRequestError(
                        422,
                        f"Tailscale Serve needs HTTPS enabled in your Tailscale DNS settings first. Open {action_url} to enable it, then try again.",
                    )

                after_root = self._inspect_tailscale_serve_details(status["dnsName"])
                if not after_root["root_matched"]:
                    raise BridgeRequestError(
                        422,
                        redact_secrets(raw_out.strip())
                        or "Tailscale Serve did not activate on port 443. Check MagicDNS and HTTPS Certificates in your Tailscale DNS settings.",
                    )

                if force and after_root["mcp_conflict"]:
                    rm_proc = self._run_cmd(
                        [
                            self.tailscale_bin,
                            "serve",
                            "--https=443",
                            "--set-path=/mcp",
                            "off",
                        ],
                        label="Tailscale",
                        timeout=15,
                        check=False,
                    )
                    rm_out = (
                        (rm_proc.stderr or "") + "\n" + (rm_proc.stdout or "")
                    ).strip()
                    if rm_proc.returncode != 0 and not any(
                        msg in rm_out.lower()
                        for msg in (
                            "not serving",
                            "no serve config",
                            "nothing to turn off",
                        )
                    ):
                        raise BridgeRequestError(
                            422,
                            redact_secrets(rm_out)
                            or "Could not clear the conflicting /mcp Tailscale Serve route.",
                        )

                updated = self.tailscale_status()
                final_details = self._inspect_tailscale_serve_details(status["dnsName"])
                if not updated["serveEnabled"]:
                    if final_details["funnel_active"]:
                        raise BridgeRequestError(
                            422,
                            "Public Tailscale Funnel is still active on port 443. Run 'tailscale funnel --https=443 off' on the host and try again.",
                        )
                    raise BridgeRequestError(
                        422,
                        redact_secrets(raw_out.strip())
                        or "Tailscale Serve did not activate on port 443. Check MagicDNS and HTTPS Certificates in your Tailscale DNS settings.",
                    )
                return {
                    "ok": True,
                    "status": updated,
                    "actionUrl": None,
                }

            if not status["installed"]:
                return {"ok": True, "status": status, "actionUrl": None}
            if status["serveConflict"] and not force:
                raise BridgeRequestError(
                    409,
                    f'Refusing to turn off Tailscale Serve port 443 because it is forwarding to another service ({status["serveConflict"]}).',
                )
            disable_details = (
                self._inspect_tailscale_serve_details(status["dnsName"])
                if status["connected"]
                else {"mcp_explicit_match": False}
            )
            proc = self._run_cmd(
                [self.tailscale_bin, "serve", "--https=443", "--set-path=/", "off"],
                label="Tailscale",
                timeout=20,
                check=False,
            )
            raw_out = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
            if proc.returncode != 0 and not any(
                msg in raw_out.lower()
                for msg in ("not serving", "no serve config", "nothing to turn off")
            ):
                raise BridgeRequestError(
                    422,
                    redact_secrets(raw_out)
                    or "Could not turn off Tailscale Serve on port 443.",
                )
            if disable_details.get("mcp_explicit_match"):
                rm_mcp_proc = self._run_cmd(
                    [
                        self.tailscale_bin,
                        "serve",
                        "--https=443",
                        "--set-path=/mcp",
                        "off",
                    ],
                    label="Tailscale",
                    timeout=15,
                    check=False,
                )
                rm_mcp_out = (
                    (rm_mcp_proc.stderr or "") + "\n" + (rm_mcp_proc.stdout or "")
                ).strip()
                if rm_mcp_proc.returncode != 0 and not any(
                    msg in rm_mcp_out.lower()
                    for msg in (
                        "not serving",
                        "no serve config",
                        "nothing to turn off",
                    )
                ):
                    raise BridgeRequestError(
                        422,
                        redact_secrets(rm_mcp_out)
                        or "Could not turn off the Tailscale Serve /mcp route on port 443.",
                    )
            updated = self.tailscale_status()
            return {"ok": True, "status": updated, "actionUrl": None}

    def connect_tailscale(self, payload: dict[str, Any]) -> dict[str, Any]:
        mode = payload.get("mode", "login")
        if not isinstance(mode, str) or mode not in ("login", "authkey"):
            raise BridgeRequestError(
                400, "Field 'mode' must be either 'login' or 'authkey'."
            )

        auth_key = ""
        if mode == "authkey":
            raw_key = payload.get("authKey")
            if not isinstance(raw_key, str) or not TAILSCALE_AUTHKEY_PATTERN.match(
                raw_key.strip()
            ):
                raise BridgeRequestError(
                    400,
                    "Invalid Tailscale auth key format: expected a tskey-auth-... key.",
                )
            auth_key = raw_key.strip()

        with self._tailscale_lock:
            status = self.tailscale_status()
            if not status["installed"]:
                raise BridgeRequestError(
                    400, "Tailscale is not installed on this server yet."
                )

            if not status["serviceActive"]:
                try:
                    self._run_cmd(
                        [self.systemctl_bin, "start", "tailscaled"],
                        label="systemd",
                        timeout=15,
                        check=False,
                    )
                except BridgeRequestError:
                    pass
                status = self.tailscale_status()

            if mode == "login":
                if status["connected"]:
                    return {"ok": True, "status": status, "loginUrl": None}
                if status["loginUrl"] and status["backendState"] == "needs_login":
                    return {
                        "ok": True,
                        "status": status,
                        "loginUrl": status["loginUrl"],
                    }

                proc = self._run_cmd(
                    [self.tailscale_bin, "up", "--timeout=4s"],
                    label="Tailscale",
                    timeout=12,
                    check=False,
                )
                raw_out = (proc.stdout or "") + "\n" + (proc.stderr or "")
                extracted_match = TAILSCALE_LOGIN_URL_RE.search(raw_out)
                updated = self.tailscale_status()
                login_url = updated["loginUrl"] or _normalize_tailscale_url(
                    extracted_match.group(0) if extracted_match else None
                )
                if not updated["connected"] and not login_url and proc.returncode != 0:
                    raise BridgeRequestError(
                        422,
                        redact_secrets(
                            (
                                proc.stderr
                                or proc.stdout
                                or "Could not start Tailscale sign-in."
                            ).strip()
                        ),
                    )
                return {
                    "ok": True,
                    "status": updated,
                    "loginUrl": login_url,
                }

            tmp_dir = tempfile.mkdtemp(prefix="vpsagent-ts-")
            os.chmod(tmp_dir, 0o700)
            key_file = os.path.join(tmp_dir, "authkey")
            try:
                fd = os.open(
                    key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600
                )
                try:
                    os.write(fd, auth_key.encode("utf-8"))
                finally:
                    os.close(fd)
                os.chmod(key_file, 0o600)

                proc = self._run_cmd(
                    [
                        self.tailscale_bin,
                        "up",
                        f"--auth-key=file:{key_file}",
                        "--timeout=25s",
                    ],
                    label="Tailscale",
                    timeout=35,
                    check=False,
                )
            finally:
                try:
                    if os.path.exists(key_file):
                        os.unlink(key_file)
                except OSError:
                    pass
                shutil.rmtree(tmp_dir, ignore_errors=True)

            if proc.returncode != 0:
                detail = _scrub_secret_values(
                    (
                        proc.stderr
                        or proc.stdout
                        or "Tailscale sign-in with auth key failed."
                    ).strip(),
                    [auth_key],
                )
                raise BridgeRequestError(422, detail)

            updated = self.tailscale_status()
            return {
                "ok": True,
                "status": updated,
                "loginUrl": updated["loginUrl"],
            }

    # ------------------------------------------------------------------
    # VPSAgent Self-Update (GitHub Releases + Safe Git Branch Fallback)
    # ------------------------------------------------------------------

    def _default_update_state(self) -> dict[str, Any]:
        return {
            "state": "idle",
            "phase": None,
            "updateSource": "none",
            "releaseRepo": None,
            "releaseStatus": "unchecked",
            "releaseNote": None,
            "checkedAt": None,
            "startedAt": None,
            "finishedAt": None,
            "latestVersion": None,
            "latestReleaseTag": None,
            "latestReleaseName": None,
            "latestReleaseUrl": None,
            "latestReleaseNotes": None,
            "latestReleasePublishedAt": None,
            "latestReleasePrerelease": False,
            "latestReleaseAssetName": None,
            "checksumAvailable": False,
            "checksumStatus": "none",
            "checksumSha256": None,
            "latestCommit": None,
            "latestCommitSubject": None,
            "latestCommitDate": None,
            "commitsBehind": 0,
            "updateAvailable": False,
            "message": None,
            "error": None,
            "logs": [],
            "_releaseDownloadUrl": None,
            "_releaseChecksumUrl": None,
            "_releaseChecksumAssetName": None,
            "_releaseAssetDigest": None,
        }

    def _load_persisted_update_state(self) -> dict[str, Any]:
        base = self._default_update_state()
        try:
            if not os.path.isfile(self._update_status_file):
                return base
            with open(self._update_status_file, "r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            if not isinstance(loaded, dict):
                return base
            for key in base:
                if key in loaded:
                    base[key] = loaded[key]
            # If the bridge restarted while an update was marked in-progress, don't stay stuck forever.
            if base.get("state") == "updating":
                base["state"] = "idle"
                base["phase"] = None
                base["message"] = "Previous update session was interrupted by a service restart."
            if not isinstance(base.get("logs"), list):
                base["logs"] = []
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            return base
        return base

    def _persist_update_state(self, state: dict[str, Any]) -> None:
        try:
            parent = os.path.dirname(self._update_status_file)
            os.makedirs(parent, exist_ok=True)
            tmp_path = f"{self._update_status_file}.tmp.{os.getpid()}"
            with open(tmp_path, "w", encoding="utf-8") as fh:
                json.dump(state, fh, indent=2)
            os.chmod(tmp_path, 0o640)
            os.replace(tmp_path, self._update_status_file)
        except OSError:
            pass

    def _read_repo_package_version(self, repo_dir: str) -> str | None:
        pkg_path = os.path.join(repo_dir, "package.json")
        if not os.path.isfile(pkg_path):
            return None
        try:
            with open(pkg_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            version = data.get("version")
            if isinstance(version, str) and version.strip():
                return version.strip()
        except (OSError, json.JSONDecodeError, TypeError):
            return None
        return None

    def _read_release_metadata(self, repo_dir: str) -> dict[str, Any] | None:
        meta_path = os.path.join(repo_dir, ".vpsagent-release.json")
        if not os.path.lexists(meta_path):
            return None
        try:
            raw = _read_regular_file_nofollow(meta_path, 32 * 1024, ".vpsagent-release.json")
            data = json.loads(raw)
            return data if isinstance(data, dict) else None
        except (BridgeRequestError, json.JSONDecodeError, TypeError, ValueError):
            return None

    def _run_repo_git(
        self,
        repo_dir: str,
        git_args: list[str],
        *,
        timeout: float = 30,
    ) -> subprocess.CompletedProcess[str]:
        """
        Runs Git inside `repo_dir`. When the bridge runs as root on a user-owned
        checkout (e.g. `/home/ubuntu/vpsagent`), drops privileges to the checkout
        owner so Git trusts the repository, uses the owner's SSH/Git credentials,
        and never parses user-controlled `.git/config` as root.
        """
        extra_env: dict[str, str] = {"GIT_TERMINAL_PROMPT": "0"}
        run_kwargs: dict[str, Any] = {}
        try:
            st = os.stat(repo_dir)
            if (
                pwd is not None
                and hasattr(os, "geteuid")
                and os.geteuid() == 0
                and st.st_uid != 0
            ):
                pw = pwd.getpwuid(st.st_uid)
                extra_env["HOME"] = pw.pw_dir
                extra_env["USER"] = pw.pw_name
                extra_env["LOGNAME"] = pw.pw_name
                if os.path.basename(os.environ.get("TMPDIR", "")) == TEMP_FOLDER_NAME:
                    extra_env["TMPDIR"] = "/tmp"  # The bridge's own folder is closed to this user.
                run_kwargs["user"] = st.st_uid
                run_kwargs["group"] = st.st_gid
        except (OSError, KeyError):
            pass

        cmd = [self.git_bin, "-C", repo_dir, *git_args]
        try:
            return subprocess.run(
                cmd,
                shell=False,
                env=_sanitized_subprocess_env(extra_env),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                **run_kwargs,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"git CLI binary not found ({self.git_bin})."
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise BridgeRequestError(
                504, f"git command timed out after {format_seconds(timeout)}."
            ) from exc

    def _resolve_release_repo(self, repo_info: dict[str, Any]) -> str | None:
        if self.release_repo:
            return self.release_repo
        origin_url = repo_info.get("originUrl")
        if isinstance(origin_url, str) and origin_url.strip():
            match = GITHUB_REMOTE_URL_RE.match(origin_url.strip())
            if match:
                return match.group(1)
            # Local filesystem or non-GitHub git remotes stay offline in git mode unless overridden
            return None
        meta_repo = repo_info.get("releaseRepo")
        if isinstance(meta_repo, str) and RELEASE_REPO_PATTERN.match(meta_repo.strip()):
            return meta_repo.strip()
        return DEFAULT_RELEASE_REPO

    def _fetch_release_http(
        self,
        url: str,
        *,
        accept: str = "application/vnd.github+json",
        max_bytes: int = MAX_RELEASE_JSON_BYTES,
        timeout: float = 15.0,
        stream_to_file: str | None = None,
    ) -> tuple[int, dict[str, str], bytes | None, str | None]:
        """
        Performs a strict SSRF-safe, redirect-verified HTTP(S) GET request to GitHub
        Releases API or release asset CDNs. Strips Authorization headers whenever a
        redirect leaves the configured API origin and pins non-loopback connections
        to validated public IPs.
        """
        api_parsed = urlparse(self.release_api_base)
        api_host = (api_parsed.hostname or "").lower().strip("[]").rstrip(".")
        api_port = api_parsed.port or (443 if api_parsed.scheme.lower() == "https" else 80)

        current_url = url.strip()
        for _ in range(6):
            if not current_url or any(ch.isspace() or ord(ch) < 32 for ch in current_url):
                raise RuntimeError("Release URL contains invalid whitespace or control characters.")
            parsed = urlparse(current_url)
            if parsed.username or parsed.password:
                raise RuntimeError("Release URL must not embed credentials.")
            scheme = parsed.scheme.lower()
            host = (parsed.hostname or "").lower().strip("[]").rstrip(".")
            if not host:
                raise RuntimeError("Release URL is missing a hostname.")
            try:
                port = parsed.port or (443 if scheme == "https" else 80)
            except ValueError as exc:
                raise RuntimeError("Release URL has an invalid port.") from exc

            is_loopback_hop = host in ("127.0.0.1", "localhost", "::1")
            if self._allow_loopback_release_api and is_loopback_hop:
                if scheme not in ("http", "https"):
                    raise RuntimeError(f'Unsupported scheme "{scheme}" in release URL.')
            else:
                if scheme != "https":
                    raise RuntimeError("Release downloads must use https://.")
                if host not in ALLOWED_RELEASE_DOWNLOAD_HOSTS and host != api_host:
                    raise RuntimeError(f'Blocked disallowed release download host "{host}".')

            req_path = parsed.path or "/"
            if parsed.query:
                req_path = f"{req_path}?{parsed.query}"

            headers: dict[str, str] = {
                "Accept": accept,
                "User-Agent": "VPSAgent/2.1",
                "Connection": "close",
            }
            if (
                self.release_github_token
                and host == api_host
                and port == api_port
                and (scheme == "https" or self._allow_loopback_release_api)
            ):
                headers["Authorization"] = f"Bearer {self.release_github_token}"

            conn: http.client.HTTPConnection
            if self._allow_loopback_release_api and is_loopback_hop:
                if scheme == "https":
                    conn = http.client.HTTPSConnection(host, port=port, timeout=timeout)
                else:
                    conn = http.client.HTTPConnection(host, port=port, timeout=timeout)
            else:
                resolver = self.dns_resolver or default_dns_resolver
                resolved_ips = resolver(host, port)
                if not resolved_ips:
                    raise RuntimeError(f'Could not resolve release host "{host}".')
                validated_ips: list[str] = []
                for ip_str in resolved_ips:
                    _assert_public_ip_address(ip_str, host)
                    clean_ip = ip_str.strip().strip("[]").split("%", 1)[0]
                    if clean_ip not in validated_ips:
                        validated_ips.append(clean_ip)
                conn = _PinnedHTTPSConnection(host, port, validated_ips, timeout=timeout)

            try:
                conn.request("GET", req_path, headers=headers)
                resp = conn.getresponse()
                resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                if resp.status in (301, 302, 303, 307, 308):
                    resp.read(8192)
                    location = resp.getheader("Location")
                    if not location:
                        raise RuntimeError(
                            f"Release download returned redirect ({resp.status}) without Location."
                        )
                    current_url = urljoin(current_url, location.strip())
                    continue

                if stream_to_file is not None and 200 <= resp.status < 300:
                    hasher = hashlib.sha256()
                    total = 0
                    with open(stream_to_file, "wb") as out_fh:
                        while True:
                            chunk = resp.read(65536)
                            if not chunk:
                                break
                            total += len(chunk)
                            if total > max_bytes:
                                raise RuntimeError(
                                    "Release download exceeded maximum allowed size."
                                )
                            hasher.update(chunk)
                            out_fh.write(chunk)
                    return resp.status, resp_headers, None, hasher.hexdigest()

                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError(
                            "Release response exceeded maximum allowed size."
                        )
                    chunks.append(chunk)
                return resp.status, resp_headers, b"".join(chunks), None
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

        raise RuntimeError("Release download exceeded maximum redirect limit.")

    def _select_asset_download_url(self, asset: dict[str, Any]) -> str | None:
        raw_api = asset.get("url")
        raw_browser = asset.get("browser_download_url")
        api_url = (
            raw_api.strip()
            if isinstance(raw_api, str) and raw_api.strip()
            else None
        )
        browser_url = (
            raw_browser.strip()
            if isinstance(raw_browser, str) and raw_browser.strip()
            else None
        )
        if self.release_github_token and api_url:
            try:
                api_base = urlparse(self.release_api_base)
                base_scheme = api_base.scheme.lower()
                base_host = (api_base.hostname or "").lower().strip("[]").rstrip(".")
                base_port = api_base.port or (443 if base_scheme == "https" else 80)

                cand = urlparse(api_url)
                cand_scheme = cand.scheme.lower()
                cand_host = (cand.hostname or "").lower().strip("[]").rstrip(".")
                cand_port = cand.port or (443 if cand_scheme == "https" else 80)
                if (cand_scheme, cand_host, cand_port) == (
                    base_scheme,
                    base_host,
                    base_port,
                ):
                    return api_url
            except ValueError:
                pass
        return browser_url or api_url

    def _parse_github_release_payload(
        self, release_repo: str, rel: dict[str, Any]
    ) -> dict[str, Any] | None:
        raw_tag = rel.get("tag_name")
        if not isinstance(raw_tag, str) or not RELEASE_TAG_PATTERN.match(raw_tag.strip()):
            return None
        tag = raw_tag.strip()
        raw_html = rel.get("html_url")
        html_url = (
            raw_html.strip()
            if isinstance(raw_html, str)
            and (
                raw_html.strip().startswith("https://")
                or (
                    self._allow_loopback_release_api
                    and raw_html.strip().startswith("http://")
                )
            )
            else None
        )
        raw_name = rel.get("name")
        release_name = (
            redact_secrets(raw_name.strip())[:200]
            if isinstance(raw_name, str) and raw_name.strip()
            else tag
        )
        raw_body = rel.get("body")
        release_notes: str | None = None
        if isinstance(raw_body, str) and raw_body.strip():
            cleaned_body = redact_secrets(raw_body.strip())
            if len(cleaned_body) > MAX_RELEASE_NOTES_CHARS:
                cleaned_body = cleaned_body[:MAX_RELEASE_NOTES_CHARS].rstrip() + "..."
            release_notes = cleaned_body
        published_at = (
            rel.get("published_at").strip()
            if isinstance(rel.get("published_at"), str)
            and rel.get("published_at").strip()
            else None
        )
        prerelease = bool(rel.get("prerelease"))

        assets_raw = rel.get("assets")
        assets = (
            [a for a in assets_raw if isinstance(a, dict)]
            if isinstance(assets_raw, list)
            else []
        )

        tar_candidates: list[dict[str, Any]] = []
        checksum_assets: list[dict[str, Any]] = []
        for asset in assets:
            name = asset.get("name")
            dl_s = self._select_asset_download_url(asset)
            if not isinstance(name, str) or not dl_s:
                continue
            name_s = name.strip()
            if not name_s:
                continue
            lower_name = name_s.lower()
            if lower_name.endswith((".sha256", ".sha256sum")) or lower_name in (
                "sha256sums",
                "sha256sums.txt",
                "checksums.txt",
            ):
                checksum_assets.append(asset)
                continue
            if lower_name.endswith((".tar.gz", ".tgz")):
                tar_candidates.append(asset)

        chosen_asset: dict[str, Any] | None = None
        if tar_candidates:
            tar_candidates.sort(
                key=lambda a: (
                    0 if str(a.get("name", "")).lower().startswith("vpsagent") else 1,
                    str(a.get("name", "")).lower(),
                )
            )
            chosen_asset = tar_candidates[0]

        asset_name: str | None = None
        download_url: str | None = None
        asset_digest_sha256: str | None = None
        checksum_url: str | None = None
        checksum_asset_name: str | None = None

        if chosen_asset is not None:
            asset_name = str(chosen_asset.get("name", "")).strip() or None
            download_url = self._select_asset_download_url(chosen_asset)
            raw_digest = chosen_asset.get("digest")
            if isinstance(raw_digest, str) and raw_digest.lower().startswith("sha256:"):
                hex_part = raw_digest.split(":", 1)[1].strip()
                if SHA256_HEX_PATTERN.match(hex_part):
                    asset_digest_sha256 = hex_part.lower()

            if asset_name and checksum_assets:
                exact_names = (f"{asset_name}.sha256", f"{asset_name}.sha256sum")
                for cs in checksum_assets:
                    cs_name = str(cs.get("name", "")).strip()
                    if cs_name in exact_names:
                        checksum_url = self._select_asset_download_url(cs)
                        checksum_asset_name = cs_name
                        break
                if checksum_url is None:
                    for cs in checksum_assets:
                        cs_name = str(cs.get("name", "")).strip()
                        if cs_name.lower() in (
                            "sha256sums",
                            "sha256sums.txt",
                            "checksums.txt",
                        ):
                            checksum_url = self._select_asset_download_url(cs)
                            checksum_asset_name = cs_name
                            break
        else:
            raw_tarball = rel.get("tarball_url")
            if isinstance(raw_tarball, str) and raw_tarball.strip():
                download_url = raw_tarball.strip()

        if not download_url:
            return None

        return {
            "status": "ok",
            "releaseRepo": release_repo,
            "tag": tag,
            "version": normalize_version_label(tag) or tag,
            "name": release_name,
            "htmlUrl": html_url,
            "notes": release_notes,
            "publishedAt": published_at,
            "prerelease": prerelease,
            "assetName": asset_name,
            "downloadUrl": download_url,
            "checksumUrl": checksum_url,
            "checksumAssetName": checksum_asset_name,
            "assetDigestSha256": asset_digest_sha256,
            "checksumAvailable": bool(checksum_url or asset_digest_sha256),
        }

    def _fetch_latest_github_release(self, release_repo: str) -> dict[str, Any]:
        latest_url = f"{self.release_api_base}/repos/{release_repo}/releases/latest"
        try:
            status, _headers, body, _ = self._fetch_release_http(
                latest_url,
                accept="application/vnd.github+json",
                max_bytes=MAX_RELEASE_JSON_BYTES,
                timeout=15.0,
            )
            if status == 200 and body is not None:
                parsed = json.loads(body.decode("utf-8"))
                if isinstance(parsed, dict) and not parsed.get("draft"):
                    info = self._parse_github_release_payload(release_repo, parsed)
                    if info is not None:
                        return info

            if status in (403, 429):
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": "GitHub Releases API rate limit reached. Try again later.",
                }

            if status != 404 and status != 200:
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": f"GitHub Releases check returned HTTP {status}.",
                }

            # Fallback to releases list (handles pre-releases or when /latest has no stable release)
            list_url = f"{self.release_api_base}/repos/{release_repo}/releases?per_page=10"
            list_status, _lh, list_body, _ = self._fetch_release_http(
                list_url,
                accept="application/vnd.github+json",
                max_bytes=MAX_RELEASE_JSON_BYTES,
                timeout=15.0,
            )
            if list_status == 404:
                return {
                    "status": "no_releases",
                    "releaseRepo": release_repo,
                    "note": f"No GitHub release published yet for {release_repo}.",
                }
            if list_status in (403, 429):
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": "GitHub Releases API rate limit reached. Try again later.",
                }
            if list_status != 200 or list_body is None:
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": f"GitHub Releases check returned HTTP {list_status}.",
                }

            raw_list = json.loads(list_body.decode("utf-8"))
            if not isinstance(raw_list, list):
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": "GitHub Releases returned an unexpected response.",
                }

            candidates: list[dict[str, Any]] = []
            for item in raw_list:
                if not isinstance(item, dict) or item.get("draft"):
                    continue
                parsed_rel = self._parse_github_release_payload(release_repo, item)
                if parsed_rel is not None:
                    candidates.append(parsed_rel)

            if not candidates:
                return {
                    "status": "no_releases",
                    "releaseRepo": release_repo,
                    "note": f"No GitHub release published yet for {release_repo}.",
                }

            best = candidates[0]
            for cand in candidates[1:]:
                cmp_val = compare_versions(best["version"], cand["version"])
                if cmp_val is not None and cmp_val < 0:
                    best = cand
            return best
        except (
            OSError,
            http.client.HTTPException,
            RuntimeError,
            json.JSONDecodeError,
            UnicodeDecodeError,
        ) as exc:
            scrubbed = _scrub_secret_values(
                str(exc),
                [self.release_github_token] if self.release_github_token else None,
            )
            return {
                "status": "unavailable",
                "releaseRepo": release_repo,
                "note": f"Could not reach GitHub Releases: {scrubbed}",
            }

    def _inspect_core_repo(self) -> dict[str, Any]:
        repo_dir = self.repo_dir
        has_core_env = os.path.isfile(os.path.join(self.vpsagent_root, ".env"))
        if not repo_dir or not os.path.isdir(repo_dir):
            return {
                "hasGit": False,
                "hasLocalSource": False,
                "canGitUpdate": False,
                "canReleaseUpdate": bool(has_core_env),
                "canUpdate": False,
                "unavailableReason": (
                    "Click \"Check for updates\" to look for a published GitHub release."
                    if has_core_env
                    else "VPSAgent source folder is not configured on this server."
                ),
                "repoDir": repo_dir,
                "branch": None,
                "originUrl": None,
                "installedFrom": "unknown",
                "releaseRepo": None,
                "currentReleaseTag": None,
                "currentVersion": None,
                "currentCommit": None,
                "dirtyWorkingTree": False,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }

        has_local_source = os.path.isfile(
            os.path.join(repo_dir, "bootstrap", "docker-compose.core.yml")
        )
        pkg_version = self._read_repo_package_version(repo_dir)
        release_meta = self._read_release_metadata(repo_dir)
        current_release_tag = (
            str(release_meta.get("tag")).strip()
            if release_meta and isinstance(release_meta.get("tag"), str) and release_meta.get("tag").strip()
            else None
        )
        meta_release_repo = (
            str(release_meta.get("releaseRepo")).strip()
            if release_meta
            and isinstance(release_meta.get("releaseRepo"), str)
            and release_meta.get("releaseRepo").strip()
            else None
        )
        meta_commit = (
            str(release_meta.get("commit")).strip()
            if release_meta and isinstance(release_meta.get("commit"), str) and release_meta.get("commit").strip()
            else None
        )
        tag_version = (
            normalize_version_label(current_release_tag)
            if current_release_tag and parse_semver(current_release_tag) is not None
            else None
        )
        meta_version = (
            release_meta["version"].strip() or None
            if release_meta and isinstance(release_meta.get("version"), str)
            else None
        )

        git_dir = os.path.join(repo_dir, ".git")
        if not os.path.exists(git_dir):
            installed_from = "release" if release_meta else "unknown"
            version = (
                tag_version or meta_version or pkg_version
                if release_meta
                else pkg_version or tag_version or meta_version
            )
            can_release = bool(has_core_env)
            reason = (
                None
                if can_release
                else f"Core .env file not found in {self.vpsagent_root}."
            )
            return {
                "hasGit": False,
                "hasLocalSource": has_local_source,
                "canGitUpdate": False,
                "canReleaseUpdate": can_release,
                "canUpdate": can_release,
                "unavailableReason": reason,
                "repoDir": repo_dir,
                "branch": None,
                "originUrl": None,
                "installedFrom": installed_from,
                "releaseRepo": meta_release_repo,
                "currentReleaseTag": current_release_tag,
                "currentVersion": version,
                "currentCommit": meta_commit,
                "dirtyWorkingTree": False,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }

        version = pkg_version or tag_version or meta_version
        rev_fut = self._net_pool.submit(
            self._run_repo_git,
            repo_dir,
            ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
            timeout=10,
        )
        status_fut = self._net_pool.submit(
            self._run_repo_git,
            repo_dir,
            ["status", "--porcelain"],
            timeout=10,
        )
        remote_fut = self._net_pool.submit(
            self._run_repo_git,
            repo_dir,
            ["remote", "get-url", "origin"],
            timeout=10,
        )
        rev_proc = rev_fut.result()
        status_proc = status_fut.result()
        remote_proc = remote_fut.result()

        rev_err = (rev_proc.stderr or "").strip()
        if rev_proc.returncode != 0 and "dubious ownership" in rev_err.lower():
            return {
                "hasGit": True,
                "hasLocalSource": has_local_source,
                "canGitUpdate": False,
                "canReleaseUpdate": bool(has_core_env),
                "canUpdate": False,
                "unavailableReason": "Git refused access to the VPSAgent folder due to directory ownership mismatch.",
                "repoDir": repo_dir,
                "branch": None,
                "originUrl": None,
                "installedFrom": "git",
                "releaseRepo": meta_release_repo,
                "currentReleaseTag": current_release_tag,
                "currentVersion": version,
                "currentCommit": None,
                "dirtyWorkingTree": False,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }
        rev_lines = (
            [ln.strip() for ln in (rev_proc.stdout or "").splitlines() if ln.strip()]
            if rev_proc.returncode == 0
            else []
        )
        current_commit = rev_lines[0] if len(rev_lines) >= 1 else None
        raw_branch = rev_lines[1] if len(rev_lines) >= 2 else ""
        if not raw_branch or raw_branch == "HEAD":
            branch = os.environ.get("VPSAGENT_REPO_REF", "main").strip() or "main"
        else:
            branch = raw_branch

        dirty = (
            bool((status_proc.stdout or "").strip())
            if status_proc.returncode == 0
            else False
        )
        if remote_proc.returncode != 0 or not (remote_proc.stdout or "").strip():
            remote_err = (remote_proc.stderr or "").strip()
            if "dubious ownership" in remote_err.lower():
                reason = "Git refused access to the VPSAgent folder due to directory ownership mismatch."
            elif "permission denied" in remote_err.lower():
                reason = "Permission denied while inspecting the VPSAgent Git repository."
            else:
                reason = "No 'origin' Git remote is configured for VPSAgent."
            return {
                "hasGit": True,
                "hasLocalSource": has_local_source,
                "canGitUpdate": False,
                "canReleaseUpdate": bool(has_core_env and not dirty),
                "canUpdate": False,
                "unavailableReason": reason,
                "repoDir": repo_dir,
                "branch": branch,
                "originUrl": None,
                "installedFrom": "git",
                "releaseRepo": meta_release_repo,
                "currentReleaseTag": current_release_tag,
                "currentVersion": version,
                "currentCommit": current_commit,
                "dirtyWorkingTree": dirty,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }

        origin_url = (remote_proc.stdout or "").strip()
        diverged = False
        if current_commit:
            remote_ref = f"origin/{branch}"
            ref_exists = self._run_repo_git(
                repo_dir, ["rev-parse", "--verify", remote_ref], timeout=10
            )
            if ref_exists.returncode == 0:
                anc_proc = self._run_repo_git(
                    repo_dir,
                    ["merge-base", "--is-ancestor", "HEAD", remote_ref],
                    timeout=10,
                )
                if anc_proc.returncode == 1:
                    diverged = True

        if dirty:
            unavailable_reason: str | None = (
                "Local edits exist in the VPSAgent source folder. Clean or commit them before updating."
            )
        elif diverged:
            unavailable_reason = (
                f"Local commits on '{branch}' have diverged from origin/{branch}. "
                "Reconcile the branch before using one-click updates."
            )
        else:
            unavailable_reason = None

        return {
            "hasGit": True,
            "hasLocalSource": has_local_source,
            "canGitUpdate": not dirty and not diverged,
            "canReleaseUpdate": bool(has_core_env and not dirty),
            "canUpdate": not dirty and not diverged,
            "unavailableReason": unavailable_reason,
            "repoDir": repo_dir,
            "branch": branch,
            "originUrl": origin_url,
            "installedFrom": "git",
            "releaseRepo": meta_release_repo,
            "currentReleaseTag": current_release_tag,
            "currentVersion": version,
            "currentCommit": current_commit,
            "dirtyWorkingTree": dirty,
            "divergedBranch": diverged,
            "hasCoreEnv": has_core_env,
        }

    def _build_update_status_response(
        self, repo_info: dict[str, Any], state: dict[str, Any]
    ) -> dict[str, Any]:
        resolved_release_repo = state.get("releaseRepo") or self._resolve_release_repo(repo_info)
        update_source = state.get("updateSource") or "none"
        if update_source not in ("release", "git", "none"):
            update_source = "none"
        release_status = state.get("releaseStatus") or "unchecked"
        if release_status not in (
            "unchecked",
            "available",
            "up_to_date",
            "no_releases",
            "unavailable",
        ):
            release_status = "unchecked"

        if update_source == "none":
            if repo_info.get("installedFrom") == "release" or not repo_info.get("hasGit"):
                update_source = "release" if resolved_release_repo else "none"
            else:
                update_source = "git"

        can_update = bool(repo_info.get("canUpdate"))
        unavailable_reason = repo_info.get("unavailableReason")
        if repo_info.get("dirtyWorkingTree"):
            can_update = False
        elif update_source == "release":
            if not repo_info.get("hasCoreEnv"):
                can_update = False
                unavailable_reason = f"Core .env file not found in {self.vpsagent_root}."
            elif state.get("_releaseDownloadUrl") or (
                not repo_info.get("hasGit") and repo_info.get("hasLocalSource")
            ):
                can_update = True
                unavailable_reason = None
            elif release_status in ("no_releases", "unavailable"):
                can_update = False
                unavailable_reason = (
                    state.get("releaseNote")
                    or "No GitHub release is published yet to update from."
                )
            elif release_status == "up_to_date":
                can_update = False
                unavailable_reason = (
                    state.get("releaseNote")
                    or "Installed version is newer than the latest published release."
                )
            elif resolved_release_repo and release_status == "unchecked":
                can_update = True
                unavailable_reason = None
            else:
                can_update = False
        else:
            can_update = bool(repo_info.get("canGitUpdate"))

        return {
            "state": state.get("state", "idle"),
            "phase": state.get("phase"),
            "canUpdate": can_update,
            "unavailableReason": unavailable_reason,
            "repoDir": repo_info["repoDir"],
            "branch": repo_info["branch"],
            "updateSource": update_source,
            "releaseRepo": resolved_release_repo,
            "releaseStatus": release_status,
            "releaseNote": redact_secrets(state["releaseNote"])
            if isinstance(state.get("releaseNote"), str)
            else None,
            "installedFrom": repo_info.get("installedFrom", "unknown"),
            "currentVersion": repo_info["currentVersion"],
            "currentReleaseTag": repo_info.get("currentReleaseTag"),
            "currentCommit": repo_info["currentCommit"],
            "latestVersion": state.get("latestVersion"),
            "latestReleaseTag": state.get("latestReleaseTag"),
            "latestReleaseName": redact_secrets(state["latestReleaseName"])
            if isinstance(state.get("latestReleaseName"), str)
            else None,
            "latestReleaseUrl": state.get("latestReleaseUrl"),
            "latestReleaseNotes": redact_secrets(state["latestReleaseNotes"])
            if isinstance(state.get("latestReleaseNotes"), str)
            else None,
            "latestReleasePublishedAt": state.get("latestReleasePublishedAt"),
            "latestReleasePrerelease": bool(state.get("latestReleasePrerelease")),
            "latestReleaseAssetName": state.get("latestReleaseAssetName"),
            "checksumAvailable": bool(state.get("checksumAvailable")),
            "checksumStatus": state.get("checksumStatus") or "none",
            "checksumSha256": state.get("checksumSha256"),
            "latestCommit": state.get("latestCommit"),
            "latestCommitSubject": state.get("latestCommitSubject"),
            "latestCommitDate": state.get("latestCommitDate"),
            "commitsBehind": int(state.get("commitsBehind") or 0),
            "updateAvailable": bool(state.get("updateAvailable")),
            "dirtyWorkingTree": bool(repo_info["dirtyWorkingTree"]),
            "checkedAt": state.get("checkedAt"),
            "startedAt": state.get("startedAt"),
            "finishedAt": state.get("finishedAt"),
            "message": redact_secrets(state["message"])
            if isinstance(state.get("message"), str)
            else None,
            "error": redact_secrets(state["error"])
            if isinstance(state.get("error"), str)
            else None,
            "logs": [
                redact_secrets(str(line))[:MAX_LOG_LINE_CHARS]
                for line in (state.get("logs") or [])
            ][-MAX_BUILD_LOG_LINES:],
        }

    def core_update_status(self, *, check_remote: bool = False) -> dict[str, Any]:
        with self._update_lock:
            is_updating = self._update_state.get("state") == "updating"
            snapshot = dict(self._update_state)

        release_result: dict[str, Any] | None = None
        if check_remote and not is_updating and self.release_repo:
            # Run _inspect_core_repo on the caller thread so its own _net_pool tasks cannot nest.
            rel_fut = self._net_pool.submit(
                self._fetch_latest_github_release, self.release_repo
            )
            repo_info = self._inspect_core_repo()
            release_result = rel_fut.result()
        else:
            repo_info = self._inspect_core_repo()

        if check_remote and not is_updating:
            release_repo = self._resolve_release_repo(repo_info)
            if release_repo and release_result is None:
                release_result = self._fetch_latest_github_release(release_repo)

            has_installable_release = bool(
                release_result and release_result.get("status") == "ok"
            )
            release_newer = False
            if has_installable_release and release_result is not None:
                release_newer = is_release_newer(
                    repo_info["currentVersion"],
                    release_result["tag"],
                    current_release_tag=repo_info.get("currentReleaseTag"),
                )

            latest_commit: str | None = None
            latest_subject: str | None = None
            latest_date: str | None = None
            commits_behind = 0

            # Skip git fetch completely once GitHub Releases already offers a newer release
            if (
                not (has_installable_release and release_newer)
                and repo_info.get("hasGit")
                and repo_info["repoDir"]
                and repo_info["branch"]
            ):
                repo_dir = repo_info["repoDir"]
                branch = repo_info["branch"]
                git_fetch_timeout = 15 if has_installable_release else 30
                fetch_proc: subprocess.CompletedProcess[str] | None = None
                try:
                    fetch_proc = self._run_repo_git(
                        repo_dir,
                        ["fetch", "--prune", "origin", branch],
                        timeout=git_fetch_timeout,
                    )
                except BridgeRequestError:
                    if not has_installable_release:
                        raise
                    fetch_proc = None

                if fetch_proc is not None and fetch_proc.returncode != 0:
                    if not has_installable_release:
                        detail = (
                            fetch_proc.stderr
                            or fetch_proc.stdout
                            or "git fetch failed"
                        ).strip()
                        raise BridgeRequestError(
                            502,
                            f"Could not check for updates: {redact_secrets(detail)}",
                        )
                elif fetch_proc is not None:
                    remote_ref = f"origin/{branch}"
                    show_fut = self._net_pool.submit(
                        self._run_repo_git,
                        repo_dir,
                        # A release tag can carry its own text, which would come before the commit.
                        ["show", "-s", "--format=%H%n%s%n%cI", f"{remote_ref}^{{commit}}"],
                        timeout=10,
                    )
                    anc_fut = (
                        self._net_pool.submit(
                            self._run_repo_git,
                            repo_dir,
                            ["merge-base", "--is-ancestor", "HEAD", remote_ref],
                            timeout=10,
                        )
                        if repo_info["currentCommit"]
                        else None
                    )
                    count_fut = (
                        self._net_pool.submit(
                            self._run_repo_git,
                            repo_dir,
                            ["rev-list", "--count", f"HEAD..{remote_ref}"],
                            timeout=10,
                        )
                        if repo_info["currentCommit"]
                        else None
                    )
                    show_proc = show_fut.result()
                    anc_proc = anc_fut.result() if anc_fut is not None else None
                    count_proc = count_fut.result() if count_fut is not None else None

                    if show_proc.returncode == 0:
                        show_lines = (show_proc.stdout or "").splitlines()
                        if len(show_lines) >= 1 and show_lines[0].strip():
                            latest_commit = show_lines[0].strip()
                        if len(show_lines) >= 2 and show_lines[1].strip():
                            latest_subject = redact_secrets(show_lines[1].strip())[:200]
                        if len(show_lines) >= 3 and show_lines[2].strip():
                            latest_date = show_lines[2].strip()

                    if anc_proc is not None:
                        diverged = anc_proc.returncode == 1
                        repo_info["divergedBranch"] = diverged
                        if not repo_info.get("dirtyWorkingTree"):
                            if diverged:
                                repo_info["canGitUpdate"] = False
                                repo_info["canUpdate"] = False
                                repo_info["unavailableReason"] = (
                                    f"Local commits on '{branch}' have diverged from origin/{branch}. "
                                    "Reconcile the branch before using one-click updates."
                                )
                            else:
                                repo_info["canGitUpdate"] = True
                                repo_info["canUpdate"] = True
                                repo_info["unavailableReason"] = None

                    if (
                        count_proc is not None
                        and latest_commit
                        and count_proc.returncode == 0
                    ):
                        try:
                            commits_behind = max(
                                0, int((count_proc.stdout or "0").strip())
                            )
                        except ValueError:
                            commits_behind = 0

            can_fast_forward = bool(
                repo_info.get("hasGit") and not repo_info.get("divergedBranch", False)
            )
            git_update_available = bool(
                can_fast_forward
                and latest_commit
                and repo_info["currentCommit"]
                and latest_commit != repo_info["currentCommit"]
                and commits_behind > 0
            )

            now_iso = datetime.now(timezone.utc).isoformat()
            update_source = "none"
            release_status = "unchecked"
            release_note: str | None = None
            update_available = False
            message: str | None = None
            latest_version: str | None = None
            latest_tag: str | None = None
            latest_name: str | None = None
            latest_url: str | None = None
            latest_notes: str | None = None
            latest_published_at: str | None = None
            latest_prerelease = False
            latest_asset_name: str | None = None
            checksum_available = False
            checksum_status = "none"
            dl_url: str | None = None
            cs_url: str | None = None
            cs_asset_name: str | None = None
            asset_digest: str | None = None

            if has_installable_release and release_result is not None:
                latest_tag = release_result["tag"]
                latest_version = release_result["version"]
                latest_name = release_result["name"]
                latest_url = release_result["htmlUrl"]
                latest_notes = release_result["notes"]
                latest_published_at = release_result["publishedAt"]
                latest_prerelease = bool(release_result["prerelease"])
                latest_asset_name = release_result["assetName"]
                checksum_available = bool(release_result["checksumAvailable"])
                checksum_status = "available" if checksum_available else "not_provided"
                dl_url = release_result["downloadUrl"]
                cs_url = release_result["checksumUrl"]
                cs_asset_name = release_result["checksumAssetName"]
                asset_digest = release_result["assetDigestSha256"]

                if release_newer:
                    release_status = "available"
                    update_source = "release"
                    update_available = True
                    message = f"New VPSAgent release {latest_tag} is ready to install."
                else:
                    release_status = "up_to_date"
                    release_older = is_release_older(
                        repo_info["currentVersion"],
                        latest_tag,
                        current_release_tag=repo_info.get("currentReleaseTag"),
                    )
                    if release_older or repo_info.get("hasLocalSource"):
                        # Never cache an older release (or redundant download when local source exists)
                        dl_url = None
                        cs_url = None
                        cs_asset_name = None
                        asset_digest = None
                    if release_older:
                        checksum_available = False
                        checksum_status = "none"

                    if git_update_available:
                        update_source = "git"
                        update_available = True
                        branch_name = repo_info.get("branch") or "main"
                        release_note = (
                            f"Latest published release is {latest_tag}; "
                            f"{commits_behind} newer commit{'s' if commits_behind != 1 else ''} available on {branch_name}."
                        )
                        message = (
                            f"{commits_behind} new update{'s' if commits_behind != 1 else ''} ready to install."
                        )
                    else:
                        update_source = (
                            "release"
                            if not repo_info.get("hasGit")
                            or repo_info.get("installedFrom") == "release"
                            else "git"
                        )
                        update_available = False
                        if release_older:
                            release_note = (
                                f"Installed version is newer than the latest published release ({latest_tag})."
                            )
                        ver = repo_info["currentVersion"]
                        message = (
                            f"VPSAgent v{ver} is up to date."
                            if ver
                            else "VPSAgent is up to date."
                        )
            else:
                if release_result is not None:
                    raw_status = release_result.get("status")
                    release_status = (
                        "no_releases"
                        if raw_status == "no_releases"
                        else "unavailable"
                    )
                    base_note = release_result.get("note")
                else:
                    release_status = "unchecked"
                    base_note = None

                if repo_info.get("hasGit"):
                    update_source = "git"
                    update_available = git_update_available
                    branch_name = repo_info.get("branch") or "main"
                    if release_status == "no_releases":
                        release_note = (
                            f"No GitHub release published yet for {release_repo} — "
                            f"tracking {branch_name} branch instead."
                        )
                    elif release_status == "unavailable" and base_note:
                        release_note = f"{base_note} Tracking {branch_name} branch instead."
                    if not can_fast_forward:
                        message = repo_info["unavailableReason"]
                    elif update_available:
                        message = (
                            f"{commits_behind} new update{'s' if commits_behind != 1 else ''} ready to install."
                        )
                    else:
                        message = "VPSAgent is up to date."
                else:
                    update_source = "release" if release_repo else "none"
                    release_note = base_note
                    message = base_note or repo_info["unavailableReason"]

            with self._update_lock:
                if self._update_state.get("state") != "updating":
                    self._update_state["checkedAt"] = now_iso
                    self._update_state["updateSource"] = update_source
                    self._update_state["releaseRepo"] = release_repo
                    self._update_state["releaseStatus"] = release_status
                    self._update_state["releaseNote"] = release_note
                    self._update_state["latestVersion"] = latest_version
                    self._update_state["latestReleaseTag"] = latest_tag
                    self._update_state["latestReleaseName"] = latest_name
                    self._update_state["latestReleaseUrl"] = latest_url
                    self._update_state["latestReleaseNotes"] = latest_notes
                    self._update_state["latestReleasePublishedAt"] = latest_published_at
                    self._update_state["latestReleasePrerelease"] = latest_prerelease
                    self._update_state["latestReleaseAssetName"] = latest_asset_name
                    self._update_state["checksumAvailable"] = checksum_available
                    self._update_state["checksumStatus"] = checksum_status
                    if self._update_state.get("state") != "succeeded":
                        self._update_state["checksumSha256"] = None
                    self._update_state["latestCommit"] = latest_commit
                    self._update_state["latestCommitSubject"] = latest_subject
                    self._update_state["latestCommitDate"] = latest_date
                    self._update_state["commitsBehind"] = commits_behind
                    self._update_state["updateAvailable"] = update_available
                    self._update_state["_releaseDownloadUrl"] = dl_url
                    self._update_state["_releaseChecksumUrl"] = cs_url
                    self._update_state["_releaseChecksumAssetName"] = cs_asset_name
                    self._update_state["_releaseAssetDigest"] = asset_digest
                    if self._update_state.get("state") in ("idle", "succeeded", "failed"):
                        self._update_state["message"] = message
                    self._persist_update_state(self._update_state)
                snapshot = dict(self._update_state)

        return self._build_update_status_response(repo_info, snapshot)

    def _append_update_log(self, line: str, *, phase: str | None = None, message: str | None = None) -> None:
        cleaned = redact_secrets(line).strip()
        with self._update_lock:
            if phase is not None:
                self._update_state["phase"] = phase
            if message is not None:
                self._update_state["message"] = redact_secrets(message)
            if cleaned:
                logs = list(self._update_state.get("logs") or [])
                logs.append(cleaned[:MAX_LOG_LINE_CHARS])
                self._update_state["logs"] = logs[-MAX_BUILD_LOG_LINES:]
            self._persist_update_state(self._update_state)

    @staticmethod
    def _caddyfile_changed_in_snapshots(
        config_snapshots: list[tuple[str, bytes | None, bytes]],
    ) -> bool:
        for dst_path, old_content, written_content in config_snapshots:
            if (
                os.path.basename(dst_path) == "Caddyfile"
                and old_content != written_content
            ):
                return True
        return False

    def _sync_core_configs(self, repo_dir: str) -> list[tuple[str, bytes | None, bytes]]:
        """
        Copies updated Caddyfile and docker-compose.core.yml into `self.vpsagent_root`
        while snapshotting originals for safe rollback (never touching `00-default.caddy`).
        If any file write fails, restores all previously written files before raising.
        """
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        bootstrap_dir = os.path.join(repo_dir, "bootstrap")
        compose_src = os.path.join(bootstrap_dir, "docker-compose.core.yml")
        compose_dst = os.path.join(self.vpsagent_root, "docker-compose.yml")
        caddyfile_src = os.path.join(bootstrap_dir, "Caddyfile")
        caddyfile_dst = os.path.join(self.vpsagent_root, "Caddyfile")

        for src_path, dst_path in (
            (caddyfile_src, caddyfile_dst),
            (compose_src, compose_dst),
        ):
            if os.path.isfile(src_path) and os.path.isdir(self.vpsagent_root):
                old_content: bytes | None = None
                write_started = False
                try:
                    if os.path.isfile(dst_path):
                        with open(dst_path, "rb") as fh:
                            old_content = fh.read()
                    with open(src_path, "rb") as fh:
                        written_content = fh.read()
                    write_started = True
                    with open(dst_path, "wb") as fh:
                        fh.write(written_content)
                except OSError:
                    if write_started:
                        try:
                            if old_content is None:
                                if os.path.isfile(dst_path):
                                    os.unlink(dst_path)
                            else:
                                with open(dst_path, "wb") as rfh:
                                    rfh.write(old_content)
                        except OSError:
                            pass
                    if config_snapshots:
                        self._restore_core_configs(config_snapshots)
                    raise
                config_snapshots.append((dst_path, old_content, written_content))
        return config_snapshots

    def _restore_core_configs(
        self, config_snapshots: list[tuple[str, bytes | None, bytes]]
    ) -> list[str]:
        """
        Restores snapshotted Compose & Caddy config files ONLY if they still match what we wrote
        (never overwrite edits the owner made to active server config during the build).
        """
        rollback_notes: list[str] = []
        restored_files: list[str] = []
        for dst_path, old_content, written_content in reversed(config_snapshots):
            fname = os.path.basename(dst_path)
            try:
                if not os.path.isfile(dst_path):
                    rollback_notes.append(
                        f"Preserved {fname} because it was modified during the build."
                    )
                    continue
                with open(dst_path, "r+b") as fh:
                    current_content = fh.read()
                    if current_content != written_content:
                        rollback_notes.append(
                            f"Preserved {fname} because it was modified during the build."
                        )
                        continue
                    if old_content is not None:
                        fh.seek(0)
                        fh.write(old_content)
                        fh.truncate()
                if old_content is None:
                    os.unlink(dst_path)
                restored_files.append(fname)
            except OSError as restore_exc:
                rollback_notes.append(
                    f"Failed to restore {fname}: {redact_secrets(str(restore_exc))}"
                )
        if restored_files:
            rollback_notes.append(
                f"Restored previous configuration files: {', '.join(restored_files)}."
            )
        return rollback_notes

    def _snapshot_core_db(self) -> str | None:
        """
        Saves a consistent SQLite snapshot of `data/registry.db` before a core update.
        Keeps at most the 3 newest snapshots so disk usage stays bounded.

        The copy is for the owner to use by hand. A failed update never puts it back
        by itself: the control panel is running by then, so swapping the file would
        lose newer records and bring back AI passes revoked since the copy was made.
        A failed migration is undone by the control panel (`store-migrations.ts`).

        Snapshots live outside `data/`, which the core container can write to, so it
        cannot plant a symlink where root is about to write.
        """
        data_dir = os.path.join(self.vpsagent_root, "data")
        db_path = os.path.join(data_dir, "registry.db")
        if os.path.islink(db_path) or not os.path.isfile(db_path):
            return None
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        snapshot_dir = os.path.join(self.vpsagent_root, "db-snapshots")
        snapshot_path = os.path.join(
            snapshot_dir, f"registry.db.pre-update-{stamp}-{os.getpid()}.bak"
        )
        tmp_path = f"{snapshot_path}.tmp"
        try:
            os.makedirs(snapshot_dir, mode=0o700, exist_ok=True)
            src = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=10.0)
            try:
                dst = sqlite3.connect(tmp_path, timeout=10.0)
                try:
                    src.backup(dst)
                finally:
                    dst.close()
            finally:
                src.close()
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, snapshot_path)
            self._prune_old_db_snapshots(snapshot_dir)
            self._append_update_log(f"Saved a database safety copy: {snapshot_path}")
            return snapshot_path
        except (OSError, sqlite3.Error) as exc:
            try:
                if os.path.lexists(tmp_path):
                    os.unlink(tmp_path)
            except OSError:
                pass
            self._append_update_log(
                f"Warning: could not snapshot registry.db before update: {redact_secrets(str(exc))}"
            )
            return None

    @staticmethod
    def _prune_old_db_snapshots(snapshot_dir: str, keep: int = 3) -> None:
        try:
            snaps: list[tuple[float, str]] = []
            for name in os.listdir(snapshot_dir):
                if name.startswith("registry.db.pre-update-") and name.endswith(".bak"):
                    full = os.path.join(snapshot_dir, name)
                    if not os.path.islink(full) and os.path.isfile(full):
                        try:
                            snaps.append((os.stat(full).st_mtime, full))
                        except OSError:
                            pass
            snaps.sort(key=lambda item: item[0], reverse=True)
            for _, old_path in snaps[keep:]:
                try:
                    os.unlink(old_path)
                except OSError:
                    pass
        except OSError:
            pass

    def _prune_old_releases(self, releases_dir: str, *, keep_dir: str) -> None:
        try:
            real_releases = os.path.realpath(releases_dir)
            real_keep = os.path.realpath(keep_dir)
            previous_dirs: list[tuple[float, str]] = []
            for entry in os.listdir(real_releases):
                full_path = os.path.join(real_releases, entry)
                if os.path.islink(full_path):
                    continue
                real_entry = os.path.realpath(full_path)
                if not real_entry.startswith(real_releases + os.sep):
                    continue
                if entry.startswith((".tmp-", ".staging-", ".prev-")):
                    shutil.rmtree(real_entry, ignore_errors=True)
                    continue
                if os.path.isdir(real_entry) and real_entry != real_keep:
                    try:
                        mtime = os.stat(real_entry).st_mtime
                    except OSError:
                        mtime = 0.0
                    previous_dirs.append((mtime, real_entry))
            previous_dirs.sort(key=lambda item: item[0], reverse=True)
            for _, old_path in previous_dirs[1:]:
                shutil.rmtree(old_path, ignore_errors=True)
        except OSError:
            pass

    def _inspect_core_image_id(self) -> str | None:
        try:
            proc = self._run_docker(
                ["image", "inspect", "--format", "{{.Id}}", "vpsagent/core:local"],
                timeout=15,
                check=False,
            )
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            return None
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip().splitlines()[0].strip() or None
        return None

    @staticmethod
    def _prebuilt_core_image_ref(
        release_repo: str | None,
        tag: str | None,
        *,
        digest: str | None = None,
    ) -> str | None:
        if os.environ.get("VPSAGENT_SKIP_PREBUILT_IMAGE") == "1":
            return None
        if not release_repo or not tag:
            return None
        if "/" not in release_repo:
            return None
        owner = release_repo.split("/", 1)[0].strip().lower()
        clean_tag = tag.strip()
        if not owner or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", owner):
            return None
        if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z._-]+)?", clean_tag):
            return None
        if digest:
            clean_digest = digest.strip().lower()
            if clean_digest.startswith("sha256:"):
                clean_digest = clean_digest[len("sha256:") :]
            if not re.fullmatch(r"[a-f0-9]{64}", clean_digest):
                return None
            return f"ghcr.io/{owner}/vpsagent-core@sha256:{clean_digest}"
        return f"ghcr.io/{owner}/vpsagent-core:{clean_tag}"

    def _tag_core_rollback_image(self) -> bool:
        try:
            proc = self._run_docker(
                ["tag", "vpsagent/core:local", "vpsagent/core:rollback"],
                timeout=30,
                check=False,
            )
            return proc.returncode == 0
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            return False

    def _restore_core_rollback_image(self) -> bool:
        try:
            proc = self._run_docker(
                ["tag", "vpsagent/core:rollback", "vpsagent/core:local"],
                timeout=30,
                check=False,
            )
            return proc.returncode == 0
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            return False

    def _core_answers(self) -> bool:
        """Whether the control panel answers on its own port of this server."""
        conn = http.client.HTTPConnection("127.0.0.1", CORE_HEALTH_PORT, timeout=10)
        try:
            conn.request("GET", "/api/health")
            response = conn.getresponse()
            answer = json.loads(response.read(MAX_BODY_BYTES))
            return (
                response.status == 200
                and isinstance(answer, dict)
                and answer.get("ok") is True
                and answer.get("service") == "vpsagent-api"
            )
        except (OSError, http.client.HTTPException, ValueError):
            return False
        finally:
            conn.close()

    def _core_run(self) -> tuple[int, str] | None:
        """How often Docker restarted the control panel, and since when it runs now."""
        try:
            proc = self._run_docker(
                ["inspect", "--format", "{{.RestartCount}} {{.State.StartedAt}}", "vpsagent-core"],
                timeout=15,
                check=False,
            )
            restarts, _, started_at = (proc.stdout or "").strip().partition(" ")
            return (int(restarts), started_at) if proc.returncode == 0 else None
        except (BridgeRequestError, OSError, ValueError, subprocess.SubprocessError):
            return None

    def _wait_for_core_start(self, timeout_s: float = CORE_START_TIMEOUT_S) -> str | None:
        """
        Waits until the control panel answers twice in the same run, a moment apart: one that
        crashes over and over can answer in between. Returns what is wrong, or None.
        """
        deadline = time.monotonic() + timeout_s
        first_restarts: int | None = None
        answered_in: tuple[tuple[int, str] | None] | None = None
        while True:
            run = self._core_run()
            if run is not None:
                if first_restarts is None:
                    first_restarts = run[0]
                elif run[0] - first_restarts >= CORE_START_MAX_CRASHES:
                    return "it keeps stopping right after it starts"
            if not self._core_answers():
                answered_in = None
            elif answered_in == (run,):
                return None
            else:
                answered_in = (run,)
            if time.monotonic() >= deadline:
                return f"it did not answer within {timeout_s:.0f} seconds"
            time.sleep(CORE_START_POLL_S)

    def _require_core_start(self) -> None:
        """Ends the update when the new version does not work, with its last words in the log."""
        self._append_update_log(
            "Checking that the new version works...",
            phase="restarting",
            message="Checking that the new version works...",
        )
        problem = self._wait_for_core_start()
        if problem is None:
            self._append_update_log("The new version is up and answering.")
            return
        try:
            proc = self._run_docker(
                ["logs", "--tail", "15", "vpsagent-core"], timeout=15, check=False
            )
            for line in f"{proc.stdout or ''}\n{proc.stderr or ''}".splitlines():
                # The link for the first setup works like a password.
                if line.strip() and "claim=" not in line:
                    self._append_update_log(redact_secrets(line)[:500])
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            pass  # Only the explanation is missing.
        raise RuntimeError(f"The new version did not work: {problem}.")

    def _restore_previous_core(
        self, source_dir: str, *, has_rollback_image: bool, can_rebuild: bool = True
    ) -> tuple[bool, list[str]]:
        """
        Starts the previous control panel again after a failed update: from its saved image, or
        else built from `source_dir` when that still holds the previous version.
        """
        notes: list[str] = []
        attempts: list[tuple[bool, int, str]] = []
        if has_rollback_image and self._restore_core_rollback_image():
            attempts.append((True, 120, "Restored previous core container image."))
        if can_rebuild:
            attempts.append((False, 300, "Rebuilt core container back to previous source."))
        for no_build, timeout, done in attempts:
            try:
                proc = self._run_core_compose_up(
                    source_dir,
                    log_output=False,
                    timeout=timeout,
                    no_build=no_build,
                    cleanup_old_image=False,
                )
            except Exception as exc:
                notes.append(
                    f"Could not restore previous core container: {redact_secrets(str(exc))}"
                )
                continue
            if proc.returncode != 0:
                continue
            notes.append(done)
            problem = self._wait_for_core_start()
            notes.append(
                "The previous version is running again."
                if problem is None
                else f"Warning: the previous version does not work either: {problem}. "
                "To see why, run: sudo docker logs --tail 50 vpsagent-core"
            )
            return True, notes
        notes.append("Warning: the previous version could not be started again.")
        return False, notes

    def _remove_image_ref_best_effort(self, image_ref: str) -> None:
        try:
            self._run_docker(["image", "rm", image_ref], timeout=30, check=False)
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            pass

    def _forget_previous_core(
        self, old_image_id: str | None, has_rollback_image: bool
    ) -> None:
        """After an update that worked, the previous image only takes up disk space."""
        if has_rollback_image:
            self._remove_image_ref_best_effort("vpsagent/core:rollback")
        if old_image_id:
            new_image_id = self._inspect_core_image_id()
            if new_image_id and new_image_id != old_image_id:
                self._remove_image_ref_best_effort(old_image_id)

    def _try_pull_prebuilt_core_image(
        self, image_ref: str, *, log_output: bool = True
    ) -> bool:
        try:
            pull_proc = self._run_docker(
                ["pull", image_ref], timeout=180, check=False
            )
            if pull_proc.returncode != 0:
                if log_output:
                    self._append_update_log(
                        f"Prebuilt image {image_ref} unavailable; building locally instead."
                    )
                return False
            tag_proc = self._run_docker(
                ["tag", image_ref, "vpsagent/core:local"], timeout=30, check=False
            )
            if tag_proc.returncode != 0:
                return False
            if log_output:
                self._append_update_log(
                    f"Downloaded prebuilt VPSAgent core image ({image_ref})."
                )
            return True
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            if log_output:
                self._append_update_log(
                    f"Prebuilt image {image_ref} could not be pulled; building locally instead."
                )
            return False

    def _run_core_compose_up(
        self,
        source_dir: str,
        *,
        log_output: bool = True,
        timeout: int = 600,
        prebuilt_image: str | None = None,
        no_build: bool = False,
        cleanup_old_image: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        compose_dst = os.path.join(self.vpsagent_root, "docker-compose.yml")
        env_file = os.path.join(self.vpsagent_root, ".env")
        if not os.path.isfile(compose_dst) or not os.path.isfile(env_file):
            raise RuntimeError(
                f"Core stack files not found in {self.vpsagent_root} (expected docker-compose.yml and .env)."
            )
        old_image_id = (
            self._inspect_core_image_id() if (log_output and cleanup_old_image) else None
        )
        used_prebuilt = bool(
            not no_build
            and prebuilt_image
            and self._try_pull_prebuilt_core_image(prebuilt_image, log_output=log_output)
        )
        skip_build = no_build or used_prebuilt
        compose_env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("DOCKER_BUILDKIT", "COMPOSE_DOCKER_CLI_BUILD")
        }
        compose_env["VPSAGENT_REPO_DIR"] = source_dir
        if not skip_build and self._host_has_buildx():
            compose_env["DOCKER_BUILDKIT"] = "1"
            compose_env["COMPOSE_DOCKER_CLI_BUILD"] = "1"
        proc = subprocess.run(
            [
                self.docker_bin,
                "compose",
                "--project-directory",
                self.vpsagent_root,
                "-f",
                compose_dst,
                "--env-file",
                env_file,
                "up",
                "-d",
                "--no-build" if skip_build else "--build",
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=compose_env,
        )
        if log_output:
            combined_out = (
                (proc.stdout or "") + "\n" + (proc.stderr or "")
            ).splitlines()
            for line in combined_out[-40:]:
                if line.strip():
                    self._append_update_log(line)
        if proc.returncode == 0 and log_output and cleanup_old_image and old_image_id:
            new_image_id = self._inspect_core_image_id()
            if new_image_id and new_image_id != old_image_id:
                self._remove_image_ref_best_effort(old_image_id)
        # `compose up` may recreate the Caddy container, which silently drops every
        # per-app network attached at runtime by route_caddy. Re-attach them so routed
        # apps keep working instead of returning 502 after an update or rollback.
        try:
            self._reconnect_caddy_app_networks()
        except Exception as exc:
            self._append_update_log(
                f"Warning: could not re-attach Caddy to app networks: {redact_secrets(str(exc))}"
            )
        return proc

    def _caddy_routed_app_slugs(self) -> list[str]:
        try:
            real_caddy_dir = ensure_real_directory(self.caddy_apps_dir, "caddyAppsDir")
            entries = sorted(os.listdir(real_caddy_dir))
        except (BridgeRequestError, OSError):
            return []
        slugs: list[str] = []
        for entry in entries:
            if not entry.endswith(".caddy"):
                continue
            slug = entry[:-6]
            if not SLUG_PATTERN.match(slug) or slug in RESERVED_SLUGS:
                continue
            try:
                route_text = _read_regular_file_nofollow(
                    os.path.join(real_caddy_dir, entry),
                    MAX_BODY_BYTES,
                    f'Caddy route for "{slug}"',
                )
            except BridgeRequestError:
                continue
            if f"reverse_proxy vpsagent-app-{slug}:" in route_text:
                slugs.append(slug)
        return slugs

    def _reconnect_caddy_app_networks(self) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {
            "connected": [],
            "alreadyConnected": [],
            "skipped": [],
            "failed": [],
        }
        slugs = self._caddy_routed_app_slugs()
        if not slugs:
            return result
        with self._caddy_lock:
            for slug in slugs:
                network_name = f"vpsagent-{slug}_app_net"
                try:
                    proc = self._run_docker(
                        ["network", "connect", network_name, self.caddy_container],
                        timeout=15,
                        check=False,
                    )
                except (BridgeRequestError, OSError, subprocess.SubprocessError) as exc:
                    result["failed"].append(slug)
                    self._append_update_log(
                        f"Warning: could not re-attach Caddy to {network_name}: {redact_secrets(str(exc))}"
                    )
                    continue
                if proc.returncode == 0:
                    result["connected"].append(slug)
                    continue
                err_text = (proc.stderr or proc.stdout or "").strip()
                lowered = err_text.lower()
                if "already exists" in lowered or "already connected" in lowered:
                    result["alreadyConnected"].append(slug)
                elif (
                    "no such network" in lowered
                    or f"network {network_name} not found" in lowered
                ):
                    result["skipped"].append(slug)
                    self._append_update_log(
                        f'Skipped Caddy network for app "{slug}": {network_name} does not exist (app is not running).'
                    )
                else:
                    result["failed"].append(slug)
                    self._append_update_log(
                        f"Warning: could not re-attach Caddy to {network_name}: {redact_secrets(err_text or 'unknown error')}"
                    )
        attached = len(result["connected"]) + len(result["alreadyConnected"])
        self._append_update_log(
            f"Caddy app networks: {attached} of {len(slugs)} routed app(s) attached"
            f" ({len(result['connected'])} re-attached, {len(result['skipped'])} skipped, {len(result['failed'])} failed)."
        )
        return result

    def _install_bridge_script_if_changed(
        self, source_dir: str
    ) -> tuple[bool, bytes | None]:
        bridge_src = os.path.join(source_dir, "bootstrap", "runtime-bridge.py")
        bridge_dst = os.path.join(self.vpsagent_root, "runtime-bridge.py")
        if not (os.path.isfile(bridge_src) and os.path.isdir(self.vpsagent_root)):
            return False, None
        with open(bridge_src, "rb") as fh:
            new_bytes = fh.read()
        old_bytes: bytes | None = None
        if os.path.isfile(bridge_dst):
            with open(bridge_dst, "rb") as fh:
                old_bytes = fh.read()
        if old_bytes == new_bytes:
            return False, old_bytes
        tmp_bridge = f"{bridge_dst}.tmp.{os.getpid()}"
        try:
            with open(tmp_bridge, "wb") as fh:
                fh.write(new_bytes)
            os.chmod(tmp_bridge, 0o750)
            os.replace(tmp_bridge, bridge_dst)
            tmp_bridge = None
        finally:
            if tmp_bridge and os.path.lexists(tmp_bridge):
                try:
                    os.unlink(tmp_bridge)
                except OSError:
                    pass
        self._append_update_log(
            "Updated host Runtime Bridge script; scheduling seamless restart...",
            phase="restarting",
            message="Finishing update and restarting background bridge...",
        )
        return True, old_bytes

    def _restore_bridge_script(self, old_bytes: bytes | None) -> str | None:
        bridge_dst = os.path.join(self.vpsagent_root, "runtime-bridge.py")
        rb_tmp = f"{bridge_dst}.rollback.{os.getpid()}"
        try:
            if old_bytes is not None:
                with open(rb_tmp, "wb") as fh:
                    fh.write(old_bytes)
                os.chmod(rb_tmp, 0o750)
                os.replace(rb_tmp, bridge_dst)
                return "Restored previous runtime-bridge.py script."
            if os.path.lexists(bridge_dst):
                os.unlink(bridge_dst)
                return "Removed newly installed runtime-bridge.py script."
        except OSError as exc:
            try:
                if os.path.lexists(rb_tmp):
                    os.unlink(rb_tmp)
            except OSError:
                pass
            return f"Failed to restore runtime-bridge.py: {redact_secrets(str(exc))}"
        return None

    def _rollback_restored_caddy_if_needed(
        self, rollback_notes: list[str], *, was_active: bool
    ) -> None:
        if not was_active:
            return
        if not any(
            "Caddyfile" in note and "Restored previous configuration files" in note
            for note in rollback_notes
        ):
            return
        try:
            with self._caddy_lock:
                self._validate_and_reload_caddy()
            rollback_notes.append("Reloaded Caddy with restored configuration.")
        except Exception as exc:
            rollback_notes.append(
                f"Warning: Caddy reload during rollback failed: {redact_secrets(str(exc))}"
            )

    def _schedule_bridge_restart(self) -> None:
        time.sleep(0.25)
        try:
            is_active = self._run_cmd(
                [self.systemctl_bin, "is-active", "vpsagent-runtime.service"],
                label="systemd",
                timeout=5,
                check=False,
            )
            if is_active.returncode == 0:
                self._run_cmd(
                    [
                        self.systemctl_bin,
                        "restart",
                        "--no-block",
                        "vpsagent-runtime.service",
                    ],
                    label="systemd",
                    timeout=10,
                    check=False,
                )
        except Exception:
            pass

    def start_core_update(self, payload: dict[str, Any]) -> dict[str, Any]:
        requested_source: str | None = None
        if isinstance(payload, dict) and payload.get("source") is not None:
            raw_src = payload.get("source")
            if raw_src not in ("auto", "release", "git"):
                raise BridgeRequestError(
                    400, "Field 'source' must be one of: auto, release, git."
                )
            requested_source = raw_src

        repo_info = self._inspect_core_repo()
        if repo_info.get("dirtyWorkingTree"):
            raise BridgeRequestError(
                400,
                repo_info["unavailableReason"]
                or "Local edits exist in the VPSAgent source folder. Clean or commit them before updating.",
            )

        with self._update_lock:
            if self._update_state.get("state") == "updating":
                raise BridgeRequestError(
                    409, "A VPSAgent update is already in progress."
                )
            prev_source = self._update_state.get("updateSource")
            cached_dl_url = self._update_state.get("_releaseDownloadUrl")
            state_snapshot = dict(self._update_state)

        if requested_source == "release":
            use_release = True
        elif requested_source == "git":
            use_release = False
        else:
            use_release = bool(
                (prev_source == "release" and cached_dl_url)
                or not repo_info.get("hasGit")
            )

        if use_release:
            if not repo_info.get("hasCoreEnv"):
                raise BridgeRequestError(
                    400, f"Core .env file not found in {self.vpsagent_root}."
                )

            if (
                requested_source in (None, "auto")
                and not repo_info.get("hasGit")
                and state_snapshot.get("checkedAt")
                and not state_snapshot.get("updateAvailable")
                and repo_info.get("hasLocalSource")
                and repo_info.get("repoDir")
            ):
                return self._start_local_release_rebuild(repo_info)

            release_target: dict[str, Any]
            if cached_dl_url and state_snapshot.get("latestReleaseTag"):
                release_target = {
                    "releaseRepo": state_snapshot.get("releaseRepo")
                    or self._resolve_release_repo(repo_info)
                    or DEFAULT_RELEASE_REPO,
                    "tag": state_snapshot["latestReleaseTag"],
                    "version": state_snapshot.get("latestVersion")
                    or normalize_version_label(state_snapshot["latestReleaseTag"]),
                    "name": state_snapshot.get("latestReleaseName")
                    or state_snapshot["latestReleaseTag"],
                    "htmlUrl": state_snapshot.get("latestReleaseUrl"),
                    "notes": state_snapshot.get("latestReleaseNotes"),
                    "publishedAt": state_snapshot.get("latestReleasePublishedAt"),
                    "prerelease": bool(state_snapshot.get("latestReleasePrerelease")),
                    "assetName": state_snapshot.get("latestReleaseAssetName"),
                    "downloadUrl": cached_dl_url,
                    "checksumUrl": state_snapshot.get("_releaseChecksumUrl"),
                    "checksumAssetName": state_snapshot.get("_releaseChecksumAssetName"),
                    "assetDigestSha256": state_snapshot.get("_releaseAssetDigest"),
                    "checksumAvailable": bool(state_snapshot.get("checksumAvailable")),
                }
            else:
                release_repo = self._resolve_release_repo(repo_info) or DEFAULT_RELEASE_REPO
                fetched = self._fetch_latest_github_release(release_repo)
                if fetched.get("status") != "ok":
                    raise BridgeRequestError(
                        400,
                        fetched.get("note")
                        or "No GitHub release is available to install yet.",
                    )
                release_target = fetched

            if is_release_older(
                repo_info.get("currentVersion"),
                release_target.get("tag"),
                current_release_tag=repo_info.get("currentReleaseTag"),
            ):
                if (
                    requested_source in (None, "auto")
                    and not repo_info.get("hasGit")
                    and repo_info.get("hasLocalSource")
                    and repo_info.get("repoDir")
                ):
                    return self._start_local_release_rebuild(repo_info)
                cur_label = (
                    repo_info.get("currentReleaseTag")
                    or (
                        f"v{repo_info['currentVersion']}"
                        if repo_info.get("currentVersion")
                        else "current install"
                    )
                )
                raise BridgeRequestError(
                    400,
                    f"Refusing to downgrade VPSAgent from {cur_label} to older release {release_target['tag']}.",
                )

            if (
                not is_release_newer(
                    repo_info.get("currentVersion"),
                    release_target.get("tag"),
                    current_release_tag=repo_info.get("currentReleaseTag"),
                )
                and not repo_info.get("hasGit")
                and repo_info.get("hasLocalSource")
                and repo_info.get("repoDir")
            ):
                return self._start_local_release_rebuild(repo_info)

            now_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                if self._update_state.get("state") == "updating":
                    raise BridgeRequestError(
                        409, "A VPSAgent update is already in progress."
                    )
                self._update_state = {
                    **self._update_state,
                    "state": "updating",
                    "phase": "downloading",
                    "updateSource": "release",
                    "releaseRepo": release_target["releaseRepo"],
                    "latestVersion": release_target["version"],
                    "latestReleaseTag": release_target["tag"],
                    "latestReleaseName": release_target["name"],
                    "latestReleaseUrl": release_target["htmlUrl"],
                    "latestReleaseNotes": release_target["notes"],
                    "latestReleasePublishedAt": release_target["publishedAt"],
                    "latestReleasePrerelease": bool(release_target["prerelease"]),
                    "latestReleaseAssetName": release_target["assetName"],
                    "checksumAvailable": bool(release_target["checksumAvailable"]),
                    "checksumStatus": (
                        "available"
                        if release_target["checksumAvailable"]
                        else "not_provided"
                    ),
                    "checksumSha256": None,
                    "_releaseDownloadUrl": release_target["downloadUrl"],
                    "_releaseChecksumUrl": release_target["checksumUrl"],
                    "_releaseChecksumAssetName": release_target["checksumAssetName"],
                    "_releaseAssetDigest": release_target["assetDigestSha256"],
                    "startedAt": now_iso,
                    "finishedAt": None,
                    "error": None,
                    "message": f"Downloading VPSAgent {release_target['tag']}...",
                    "logs": [
                        f"Starting VPSAgent update to release {release_target['tag']}..."
                    ],
                }
                self._persist_update_state(self._update_state)
                snapshot = dict(self._update_state)

            worker = threading.Thread(
                target=self._run_core_update_release_worker,
                args=(release_target,),
                name="vpsagent-release-update",
                daemon=False,
            )
            worker.start()

            return {
                "ok": True,
                "started": True,
                "status": self._build_update_status_response(repo_info, snapshot),
            }

        if (
            not repo_info.get("canGitUpdate")
            or not repo_info["repoDir"]
            or not repo_info["branch"]
        ):
            raise BridgeRequestError(
                400,
                repo_info["unavailableReason"]
                or "Automatic updates are not available on this server.",
            )

        now_iso = datetime.now(timezone.utc).isoformat()
        with self._update_lock:
            if self._update_state.get("state") == "updating":
                raise BridgeRequestError(
                    409, "A VPSAgent update is already in progress."
                )
            self._update_state = {
                **self._update_state,
                "state": "updating",
                "phase": "fetching",
                "updateSource": "git",
                "checksumStatus": "none",
                "checksumSha256": None,
                "startedAt": now_iso,
                "finishedAt": None,
                "error": None,
                "message": "Downloading the latest VPSAgent version...",
                "logs": [f"Starting VPSAgent update on branch {repo_info['branch']}..."],
            }
            self._persist_update_state(self._update_state)
            snapshot = dict(self._update_state)

        worker = threading.Thread(
            target=self._run_core_update_worker,
            args=(repo_info["repoDir"], repo_info["branch"]),
            name="vpsagent-self-update",
            daemon=False,
        )
        worker.start()

        return {
            "ok": True,
            "started": True,
            "status": self._build_update_status_response(repo_info, snapshot),
        }

    def _start_local_release_rebuild(self, repo_info: dict[str, Any]) -> dict[str, Any]:
        repo_dir = str(repo_info["repoDir"])
        label = (
            repo_info.get("currentReleaseTag")
            or (
                f"v{repo_info['currentVersion']}"
                if repo_info.get("currentVersion")
                else "installed build"
            )
        )
        now_iso = datetime.now(timezone.utc).isoformat()
        with self._update_lock:
            if self._update_state.get("state") == "updating":
                raise BridgeRequestError(
                    409, "A VPSAgent update is already in progress."
                )
            self._update_state = {
                **self._update_state,
                "state": "updating",
                "phase": "syncing",
                "updateSource": "release",
                "startedAt": now_iso,
                "finishedAt": None,
                "error": None,
                "message": f"Rebuilding VPSAgent {label}...",
                "logs": [f"Starting local rebuild of installed VPSAgent {label}..."],
            }
            self._persist_update_state(self._update_state)
            snapshot = dict(self._update_state)

        worker = threading.Thread(
            target=self._run_core_rebuild_local_worker,
            args=(repo_dir,),
            name="vpsagent-release-rebuild",
            daemon=False,
        )
        worker.start()
        return {
            "ok": True,
            "started": True,
            "status": self._build_update_status_response(repo_info, snapshot),
        }

    def _run_core_rebuild_local_worker(self, repo_dir: str) -> None:
        bridge_changed = False
        bridge_written = False
        old_bridge_bytes: bytes | None = None
        core_activated = False
        old_core_image_id: str | None = None
        has_rollback_image = False
        caddy_reloaded = False
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        try:
            env_file = os.path.join(self.vpsagent_root, ".env")
            if not os.path.isdir(repo_dir):
                raise RuntimeError(f"VPSAgent source directory not found: {repo_dir}.")
            if not os.path.isfile(env_file):
                raise RuntimeError(f"Core .env file not found in {self.vpsagent_root}.")

            self._append_update_log(
                "Syncing VPSAgent configuration files...",
                phase="syncing",
                message="Preparing updated server configuration...",
            )
            config_snapshots = self._sync_core_configs(repo_dir)
            self._snapshot_core_db()

            self._append_update_log(
                "Rebuilding and restarting VPSAgent core container...",
                phase="building",
                message="Rebuilding VPSAgent (this usually takes 1-2 minutes)...",
            )
            old_core_image_id = self._inspect_core_image_id()
            has_rollback_image = bool(old_core_image_id and self._tag_core_rollback_image())
            compose_proc = self._run_core_compose_up(repo_dir, cleanup_old_image=False)
            if compose_proc.returncode != 0:
                raise RuntimeError(
                    f"Docker rebuild failed (exit {compose_proc.returncode})."
                )
            core_activated = True
            self._require_core_start()

            if self._caddyfile_changed_in_snapshots(config_snapshots):
                self._append_update_log("Validating and reloading Caddy configuration...")
                with self._caddy_lock:
                    self._validate_and_reload_caddy()
                caddy_reloaded = True

            bridge_changed, old_bridge_bytes = self._install_bridge_script_if_changed(
                repo_dir
            )
            bridge_written = bridge_changed
            self._forget_previous_core(old_core_image_id, has_rollback_image)

            new_info = self._inspect_core_repo()
            label = (
                new_info.get("currentReleaseTag")
                or (
                    f"v{new_info['currentVersion']}"
                    if new_info.get("currentVersion")
                    else "installed build"
                )
            )
            done_msg = f"Rebuilt VPSAgent {label}."
            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                self._update_state = {
                    **self._update_state,
                    "state": "succeeded",
                    "phase": "completed",
                    "checkedAt": finished_iso,
                    "finishedAt": finished_iso,
                    "updateAvailable": False,
                    "error": None,
                    "message": done_msg,
                    "logs": (list(self._update_state.get("logs") or []) + [done_msg])[
                        -MAX_BUILD_LOG_LINES:
                    ],
                }
                self._persist_update_state(self._update_state)

            if bridge_changed:
                self._schedule_bridge_restart()
        except Exception as exc:
            err_text = redact_secrets(str(exc))
            rollback_notes: list[str] = []
            if bridge_written:
                note = self._restore_bridge_script(old_bridge_bytes)
                if note:
                    rollback_notes.append(note)
            rollback_notes.extend(self._restore_core_configs(config_snapshots))
            self._rollback_restored_caddy_if_needed(
                rollback_notes, was_active=(caddy_reloaded or core_activated)
            )
            if core_activated and os.path.isdir(repo_dir):
                _, restore_notes = self._restore_previous_core(
                    repo_dir, has_rollback_image=has_rollback_image
                )
                rollback_notes.extend(restore_notes)
                err_text = f"{err_text} {restore_notes[-1]}"
            if has_rollback_image:
                self._remove_image_ref_best_effort("vpsagent/core:rollback")
            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                extra_logs = [f"ERROR: {err_text}", *rollback_notes]
                self._update_state = {
                    **self._update_state,
                    "state": "failed",
                    "phase": "failed",
                    "finishedAt": finished_iso,
                    "error": err_text,
                    "message": "VPSAgent rebuild failed.",
                    "logs": (
                        list(self._update_state.get("logs") or []) + extra_logs
                    )[-MAX_BUILD_LOG_LINES:],
                }
                self._persist_update_state(self._update_state)

    def _run_core_update_release_worker(self, release_target: dict[str, Any]) -> None:
        bridge_changed = False
        bridge_written = False
        old_bridge_bytes: bytes | None = None
        core_activated = False
        old_core_image_id: str | None = None
        has_rollback_image = False
        caddy_reloaded = False
        source_persisted = False
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        tmp_dir: str | None = None
        staging_dir: str | None = None
        backup_release_dir: str | None = None
        final_release_dir: str | None = None
        swapped_new_release = False
        checksum_status = "not_provided"
        actual_sha256: str | None = None
        tag = str(release_target["tag"]).strip()
        release_repo = str(release_target.get("releaseRepo") or DEFAULT_RELEASE_REPO)
        prev_repo_dir = self.repo_dir
        active_src_path = _active_source_path(self.vpsagent_root)
        had_active_source = os.path.isfile(active_src_path) and not os.path.islink(
            active_src_path
        )
        prev_active_source_bytes: bytes | None = None
        if had_active_source:
            try:
                with open(active_src_path, "rb") as afh:
                    prev_active_source_bytes = afh.read()
            except OSError:
                prev_active_source_bytes = None

        try:
            repo_info_now = self._inspect_core_repo()
            if is_release_older(
                repo_info_now.get("currentVersion"),
                tag,
                current_release_tag=repo_info_now.get("currentReleaseTag"),
            ):
                cur_label = (
                    repo_info_now.get("currentReleaseTag")
                    or (
                        f"v{repo_info_now['currentVersion']}"
                        if repo_info_now.get("currentVersion")
                        else "current install"
                    )
                )
                raise RuntimeError(
                    f"Refusing to downgrade VPSAgent from {cur_label} to older release {tag}."
                )

            env_file = os.path.join(self.vpsagent_root, ".env")
            if not os.path.isfile(env_file):
                raise RuntimeError(
                    f"Core .env file not found in {self.vpsagent_root}."
                )

            releases_dir = os.path.join(self.vpsagent_root, "releases")
            if os.path.islink(releases_dir):
                raise RuntimeError(
                    f"Security boundary violation: {releases_dir} cannot be a symlink."
                )
            os.makedirs(releases_dir, mode=0o750, exist_ok=True)
            safe_tag = re.sub(r"[^A-Za-z0-9._+-]", "-", tag).strip(".-") or "release"
            if safe_tag in (".", "..") or ".." in safe_tag:
                safe_tag = "release"

            tmp_dir = tempfile.mkdtemp(prefix=".tmp-", dir=releases_dir)
            os.chmod(tmp_dir, 0o700)
            archive_name = release_target.get("assetName") or f"vpsagent-{safe_tag}.tar.gz"
            safe_archive_name = (
                re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(archive_name)).strip(".")
                or f"vpsagent-{safe_tag}.tar.gz"
            )
            archive_path = os.path.join(tmp_dir, safe_archive_name)

            # Step 1: Download release tarball while computing SHA-256
            self._append_update_log(
                f"Downloading release archive for {tag} from {release_repo}...",
                phase="downloading",
                message=f"Downloading VPSAgent {tag}...",
            )
            dl_status, _headers, _body, actual_sha256 = self._fetch_release_http(
                release_target["downloadUrl"],
                accept="application/octet-stream",
                max_bytes=MAX_RELEASE_ARCHIVE_BYTES,
                timeout=120.0,
                stream_to_file=archive_path,
            )
            if dl_status < 200 or dl_status >= 300 or not actual_sha256:
                raise RuntimeError(
                    f"Release download failed with HTTP {dl_status}."
                )
            self._append_update_log(f"Downloaded archive (SHA-256: {actual_sha256[:16]}...).")

            # Step 2: Verify SHA-256 checksum
            self._append_update_log(
                "Verifying release archive integrity...",
                phase="verifying",
                message="Verifying SHA-256 checksum...",
            )
            checksum_url = release_target.get("checksumUrl")
            checksum_asset_name = release_target.get("checksumAssetName") or ""
            asset_digest = release_target.get("assetDigestSha256")
            parsed_checksum: str | None = None
            core_image_digest: str | None = None

            if checksum_url:
                try:
                    cs_status, _cs_headers, cs_body, _ = self._fetch_release_http(
                        checksum_url,
                        accept="application/octet-stream",
                        max_bytes=MAX_CHECKSUM_FILE_BYTES,
                        timeout=20.0,
                    )
                except Exception as cs_exc:
                    checksum_status = "failed"
                    raise RuntimeError(
                        f"Could not download release checksum file: {cs_exc}"
                    ) from cs_exc
                if cs_status < 200 or cs_status >= 300 or cs_body is None:
                    checksum_status = "failed"
                    raise RuntimeError(
                        f"Could not download release checksum file ({cs_status})."
                    )
                cs_text = cs_body.decode("utf-8", errors="replace")
                allow_bare = checksum_asset_name.lower().endswith(
                    (".sha256", ".sha256sum")
                )
                parsed_checksum = parse_sha256_checksum(
                    cs_text, archive_name, allow_bare_hash=allow_bare
                )
                if not parsed_checksum:
                    checksum_status = "failed"
                    raise RuntimeError(
                        f'Release checksum file "{checksum_asset_name or "SHA256SUMS"}" did not contain a valid SHA-256 entry for {archive_name}.'
                    )
                core_image_digest = parse_sha256_checksum(
                    cs_text, "vpsagent-core-image", allow_bare_hash=False
                )

            if parsed_checksum and asset_digest and not hmac.compare_digest(
                parsed_checksum.lower(), str(asset_digest).lower()
            ):
                checksum_status = "failed"
                raise RuntimeError(
                    "Release checksum file disagrees with GitHub asset digest. Update aborted safely."
                )

            expected_sha256 = parsed_checksum or asset_digest
            if expected_sha256:
                if not hmac.compare_digest(
                    actual_sha256.lower(), str(expected_sha256).lower()
                ):
                    checksum_status = "failed"
                    raise RuntimeError(
                        "Release checksum verification failed (SHA-256 mismatch). Update aborted safely."
                    )
                checksum_status = "verified"
                self._append_update_log(
                    f"Verified SHA-256 checksum ({actual_sha256[:16]}...)."
                )
            else:
                checksum_status = "not_provided"
                self._append_update_log(
                    f"Archive SHA-256: {actual_sha256[:16]}... (no checksum asset published for this release)."
                )

            # Step 3: Safely extract into staging dir and validate structure
            self._append_update_log(
                f"Extracting VPSAgent {tag}...",
                phase="extracting",
                message=f"Extracting VPSAgent {tag}...",
            )
            staging_dir = tempfile.mkdtemp(prefix=f".staging-{safe_tag}-", dir=releases_dir)
            os.chmod(staging_dir, 0o755)
            extracted = safe_extract_release_tarball(archive_path, staging_dir)
            tag_version = (
                normalize_version_label(tag) if parse_semver(tag) is not None else None
            )
            resolved_ver = (
                tag_version
                or release_target.get("version")
                or extracted.get("version")
                or normalize_version_label(tag)
                or tag
            )
            meta_payload = {
                "tag": tag,
                "version": resolved_ver,
                "releaseRepo": release_repo,
                "releaseUrl": release_target.get("htmlUrl"),
                "sha256": actual_sha256,
                "checksumStatus": checksum_status,
                "installedAt": datetime.now(timezone.utc).isoformat(),
            }
            meta_path = os.path.join(staging_dir, ".vpsagent-release.json")
            with open(meta_path, "w", encoding="utf-8") as mfh:
                json.dump(meta_payload, mfh, indent=2)
            os.chmod(meta_path, 0o644)

            final_release_dir = os.path.join(releases_dir, safe_tag)
            real_releases = os.path.realpath(releases_dir)
            if not os.path.abspath(final_release_dir).startswith(real_releases + os.sep):
                raise RuntimeError("Invalid release directory path.")
            if os.path.lexists(final_release_dir):
                backup_release_dir = os.path.join(
                    releases_dir, f".prev-{safe_tag}-{os.getpid()}"
                )
                os.replace(final_release_dir, backup_release_dir)
            os.replace(staging_dir, final_release_dir)
            staging_dir = None
            swapped_new_release = True
            os.chmod(final_release_dir, 0o755)

            # Step 4: Snapshot & sync Caddyfile + docker-compose.yml (never touches 00-default.caddy)
            self._append_update_log(
                "Syncing VPSAgent configuration files...",
                phase="syncing",
                message="Preparing updated server configuration...",
            )
            config_snapshots = self._sync_core_configs(final_release_dir)
            self._snapshot_core_db()

            # Step 5: Pull prebuilt image (digest-pinned when verified in SHA256SUMS)
            # or rebuild & restart vpsagent-core container. Preserve the previous image
            # under `vpsagent/core:rollback` until the whole update is committed.
            prebuilt_image: str | None = None
            if self.release_api_base == DEFAULT_GITHUB_API_BASE:
                if core_image_digest:
                    prebuilt_image = self._prebuilt_core_image_ref(
                        release_repo, tag, digest=core_image_digest
                    )
                elif checksum_status != "verified":
                    prebuilt_image = self._prebuilt_core_image_ref(release_repo, tag)

            old_core_image_id = self._inspect_core_image_id()
            has_rollback_image = bool(old_core_image_id and self._tag_core_rollback_image())
            core_touch_started = True
            self._append_update_log(
                "Updating and restarting VPSAgent core container...",
                phase="building",
                message="Updating VPSAgent container...",
            )
            compose_proc = self._run_core_compose_up(
                final_release_dir,
                prebuilt_image=prebuilt_image,
                cleanup_old_image=False,
            )
            if compose_proc.returncode != 0:
                raise RuntimeError(
                    f"Docker rebuild failed (exit {compose_proc.returncode})."
                )
            core_activated = True
            self._require_core_start()

            # Step 5b: Validate and reload Caddy if Caddyfile changed
            if self._caddyfile_changed_in_snapshots(config_snapshots):
                self._append_update_log("Validating and reloading Caddy configuration...")
                with self._caddy_lock:
                    self._validate_and_reload_caddy()
                caddy_reloaded = True

            # Step 6: Install updated runtime-bridge.py if changed (before persisting active-source.json)
            bridge_changed, old_bridge_bytes = self._install_bridge_script_if_changed(
                final_release_dir
            )
            bridge_written = bridge_changed

            # Step 7: Persist non-secret active-source pointer cleanly (never reads or rewrites .env)
            _write_active_source_file(
                self.vpsagent_root,
                final_release_dir,
                release_tag=tag,
                release_repo=release_repo,
            )
            self.repo_dir = final_release_dir
            source_persisted = True

            # Safe to drop rollback tag and superseded image only after the update is committed.
            self._forget_previous_core(old_core_image_id, has_rollback_image)

            if backup_release_dir and os.path.isdir(backup_release_dir):
                shutil.rmtree(backup_release_dir, ignore_errors=True)
                backup_release_dir = None
            self._prune_old_releases(releases_dir, keep_dir=final_release_dir)

            finished_iso = datetime.now(timezone.utc).isoformat()
            done_msg = (
                f"Updated VPSAgent to {tag} (SHA-256 verified)."
                if checksum_status == "verified"
                else f"Updated VPSAgent to {tag}."
            )
            with self._update_lock:
                self._update_state = {
                    **self._update_state,
                    "state": "succeeded",
                    "phase": "completed",
                    "updateSource": "release",
                    "releaseStatus": "up_to_date",
                    "releaseNote": None,
                    "checkedAt": finished_iso,
                    "finishedAt": finished_iso,
                    "latestVersion": resolved_ver,
                    "latestReleaseTag": tag,
                    "checksumStatus": checksum_status,
                    "checksumSha256": actual_sha256,
                    "commitsBehind": 0,
                    "updateAvailable": False,
                    "error": None,
                    "message": done_msg,
                    "logs": (list(self._update_state.get("logs") or []) + [done_msg])[
                        -MAX_BUILD_LOG_LINES:
                    ],
                }
                self._persist_update_state(self._update_state)

            if bridge_changed:
                self._schedule_bridge_restart()
        except Exception as exc:
            err_text = _scrub_secret_values(
                str(exc),
                [self.release_github_token] if self.release_github_token else None,
            )
            rollback_notes: list[str] = []
            if source_persisted:
                self.repo_dir = prev_repo_dir
                try:
                    if had_active_source and prev_active_source_bytes is not None:
                        tmp_act = f"{active_src_path}.rollback.{os.getpid()}"
                        with open(tmp_act, "wb") as afh:
                            afh.write(prev_active_source_bytes)
                        os.chmod(tmp_act, 0o644)
                        os.replace(tmp_act, active_src_path)
                    elif os.path.lexists(active_src_path):
                        os.unlink(active_src_path)
                    rollback_notes.append("Restored previous active source pointer.")
                except OSError as src_exc:
                    rollback_notes.append(
                        f"Failed to restore active source pointer: {redact_secrets(str(src_exc))}"
                    )

            if bridge_written:
                note = self._restore_bridge_script(old_bridge_bytes)
                if note:
                    rollback_notes.append(note)

            rollback_notes.extend(self._restore_core_configs(config_snapshots))
            self._rollback_restored_caddy_if_needed(
                rollback_notes, was_active=(caddy_reloaded or core_activated)
            )

            stack_rolled_back = False
            if (core_activated or locals().get("core_touch_started")) and prev_repo_dir and os.path.isdir(prev_repo_dir):
                stack_rolled_back, restore_notes = self._restore_previous_core(
                    prev_repo_dir, has_rollback_image=has_rollback_image
                )
                rollback_notes.extend(restore_notes)
                err_text = f"{err_text} {restore_notes[-1]}"
            if has_rollback_image:
                self._remove_image_ref_best_effort("vpsagent/core:rollback")
            if locals().get("prebuilt_image"):
                self._remove_image_ref_best_effort(locals()["prebuilt_image"])

            has_same_tag_backup = bool(
                backup_release_dir and os.path.isdir(backup_release_dir)
            )
            can_remove_new_release = bool(
                not core_activated
                or has_same_tag_backup
                or (stack_rolled_back and self.repo_dir != final_release_dir)
            )
            if final_release_dir and can_remove_new_release and (
                swapped_new_release or has_same_tag_backup
            ):
                try:
                    if os.path.isdir(final_release_dir):
                        shutil.rmtree(final_release_dir, ignore_errors=True)
                    if backup_release_dir and os.path.isdir(backup_release_dir):
                        os.replace(backup_release_dir, final_release_dir)
                        backup_release_dir = None
                        rollback_notes.append(
                            f"Restored previous release directory {tag}."
                        )
                except OSError:
                    pass
            elif (
                core_activated
                and final_release_dir
                and os.path.isdir(final_release_dir)
                and not can_remove_new_release
            ):
                rollback_notes.append(
                    f"Preserved {final_release_dir} because the new core container was already started and rollback did not revert it."
                )

            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                extra_logs = [f"ERROR: {err_text}", *rollback_notes]
                self._update_state = {
                    **self._update_state,
                    "state": "failed",
                    "phase": "failed",
                    "checksumStatus": (
                        "failed"
                        if checksum_status == "failed"
                        else self._update_state.get("checksumStatus", "none")
                    ),
                    "finishedAt": finished_iso,
                    "error": err_text,
                    "message": "VPSAgent update failed.",
                    "logs": (
                        list(self._update_state.get("logs") or []) + extra_logs
                    )[-MAX_BUILD_LOG_LINES:],
                }
                self._persist_update_state(self._update_state)
        finally:
            if tmp_dir and os.path.exists(tmp_dir):
                shutil.rmtree(tmp_dir, ignore_errors=True)
            if staging_dir and os.path.exists(staging_dir):
                shutil.rmtree(staging_dir, ignore_errors=True)
            if backup_release_dir and os.path.exists(backup_release_dir):
                shutil.rmtree(backup_release_dir, ignore_errors=True)

    def _run_core_update_worker(self, repo_dir: str, branch: str) -> None:
        bridge_changed = False
        bridge_written = False
        old_bridge_bytes: bytes | None = None
        core_activated = False
        old_core_image_id: str | None = None
        has_rollback_image = False
        caddy_reloaded = False
        prev_commit: str | None = None
        after_commit: str | None = None
        merged_new_commit = False
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        try:
            # Record current HEAD so we can roll back cleanly if Docker build fails
            prev_proc = self._run_repo_git(repo_dir, ["rev-parse", "HEAD"], timeout=10)
            if prev_proc.returncode == 0 and (prev_proc.stdout or "").strip():
                prev_commit = (prev_proc.stdout or "").strip()

            # Step 1: Fetch and fast-forward checkout
            self._append_update_log(
                f"Fetching origin/{branch}...",
                phase="fetching",
                message="Downloading the latest VPSAgent code...",
            )
            fetch_proc = self._run_repo_git(
                repo_dir, ["fetch", "--prune", "origin", branch], timeout=60
            )
            if fetch_proc.returncode != 0:
                detail = (fetch_proc.stderr or fetch_proc.stdout or "git fetch failed").strip()
                raise RuntimeError(f"Could not download updates from Git: {detail}")

            status_proc = self._run_repo_git(
                repo_dir, ["status", "--porcelain"], timeout=10
            )
            if status_proc.returncode == 0 and (status_proc.stdout or "").strip():
                raise RuntimeError(
                    "Local edits exist in the VPSAgent source folder. Clean or commit them before updating."
                )

            merge_proc = self._run_repo_git(
                repo_dir, ["merge", "--ff-only", f"origin/{branch}"], timeout=30
            )
            if merge_proc.returncode != 0:
                detail = (merge_proc.stderr or merge_proc.stdout or "git merge failed").strip()
                raise RuntimeError(
                    f"Could not fast-forward VPSAgent cleanly: {detail}"
                )
            after_merge_proc = self._run_repo_git(
                repo_dir, ["rev-parse", "HEAD"], timeout=10
            )
            after_commit = (
                (after_merge_proc.stdout or "").strip()
                if after_merge_proc.returncode == 0
                else None
            )
            merged_new_commit = bool(
                prev_commit and after_commit and after_commit != prev_commit
            )
            for line in ((merge_proc.stdout or "") + "\n" + (merge_proc.stderr or "")).splitlines():
                if line.strip():
                    self._append_update_log(line)

            # Step 2: Snapshot existing core configs before syncing updated files into VPSAGENT_ROOT
            # Note: Never overwrite caddy/apps.d/00-default.caddy during updates so an app
            # with slug "00-default" never loses its live HTTPS route.
            self._append_update_log(
                "Syncing VPSAgent configuration files...",
                phase="syncing",
                message="Preparing updated server configuration...",
            )
            config_snapshots = self._sync_core_configs(repo_dir)
            self._snapshot_core_db()

            # Step 3: Rebuild and restart vpsagent-core stack
            self._append_update_log(
                "Rebuilding and restarting VPSAgent core container...",
                phase="building",
                message="Rebuilding VPSAgent (this usually takes 1-2 minutes)...",
            )
            old_core_image_id = self._inspect_core_image_id()
            has_rollback_image = bool(old_core_image_id and self._tag_core_rollback_image())
            compose_proc = self._run_core_compose_up(repo_dir, cleanup_old_image=False)
            if compose_proc.returncode != 0:
                raise RuntimeError(
                    f"Docker rebuild failed (exit {compose_proc.returncode})."
                )
            core_activated = True
            self._require_core_start()

            # Step 3b: Validate and reload Caddy if Caddyfile changed
            if self._caddyfile_changed_in_snapshots(config_snapshots):
                self._append_update_log("Validating and reloading Caddy configuration...")
                with self._caddy_lock:
                    self._validate_and_reload_caddy()
                caddy_reloaded = True

            # Step 4: Install updated runtime-bridge.py if changed
            bridge_changed, old_bridge_bytes = self._install_bridge_script_if_changed(
                repo_dir
            )
            bridge_written = bridge_changed
            self._forget_previous_core(old_core_image_id, has_rollback_image)

            # Record success BEFORE restarting runtime-bridge.service so status survives restart
            new_info = self._inspect_core_repo()
            finished_iso = datetime.now(timezone.utc).isoformat()
            short_sha = (new_info["currentCommit"] or "")[:7]
            ver_label = (
                f"v{new_info['currentVersion']}"
                if new_info["currentVersion"]
                else "latest version"
            )
            done_msg = (
                f"Updated VPSAgent to {ver_label} ({short_sha})."
                if short_sha
                else f"Updated VPSAgent to {ver_label}."
            )
            with self._update_lock:
                self._update_state = {
                    **self._update_state,
                    "state": "succeeded",
                    "phase": "completed",
                    "checkedAt": finished_iso,
                    "finishedAt": finished_iso,
                    "latestCommit": new_info["currentCommit"],
                    "commitsBehind": 0,
                    "updateAvailable": False,
                    "error": None,
                    "message": done_msg,
                    "logs": (list(self._update_state.get("logs") or []) + [done_msg])[
                        -MAX_BUILD_LOG_LINES:
                    ],
                }
                self._persist_update_state(self._update_state)

            if bridge_changed:
                self._schedule_bridge_restart()
        except Exception as exc:
            err_text = redact_secrets(str(exc))
            rollback_notes: list[str] = []
            if bridge_written:
                note = self._restore_bridge_script(old_bridge_bytes)
                if note:
                    rollback_notes.append(note)
            rollback_notes.extend(self._restore_core_configs(config_snapshots))
            self._rollback_restored_caddy_if_needed(
                rollback_notes, was_active=(caddy_reloaded or core_activated)
            )

            # Only roll back Git checkout if it is still clean and at the exact merged commit
            # (never discard local edits the owner made while Docker was building).
            rolled_back_git = False
            if merged_new_commit and prev_commit:
                try:
                    cur_head_proc = self._run_repo_git(
                        repo_dir, ["rev-parse", "HEAD"], timeout=10
                    )
                    cur_head = (
                        (cur_head_proc.stdout or "").strip()
                        if cur_head_proc.returncode == 0
                        else None
                    )
                    cur_status_proc = self._run_repo_git(
                        repo_dir, ["status", "--porcelain"], timeout=10
                    )
                    is_still_clean = (
                        cur_status_proc.returncode == 0
                        and not (cur_status_proc.stdout or "").strip()
                    )
                    if is_still_clean and cur_head == after_commit:
                        rb_proc = self._run_repo_git(
                            repo_dir, ["reset", "--hard", prev_commit], timeout=20
                        )
                        if rb_proc.returncode == 0:
                            rolled_back_git = True
                            rollback_notes.append(
                                f"Rolled source checkout back to running commit {prev_commit[:7]}."
                            )
                    else:
                        rollback_notes.append(
                            "Skipped automatic Git rollback because local changes were detected in the checkout during the build."
                        )
                except Exception:
                    pass
            if core_activated and os.path.isdir(repo_dir):
                _, restore_notes = self._restore_previous_core(
                    repo_dir,
                    has_rollback_image=has_rollback_image,
                    can_rebuild=rolled_back_git or not merged_new_commit,
                )
                rollback_notes.extend(restore_notes)
                err_text = f"{err_text} {restore_notes[-1]}"
            if has_rollback_image:
                self._remove_image_ref_best_effort("vpsagent/core:rollback")
            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                extra_logs = [f"ERROR: {err_text}", *rollback_notes]
                self._update_state = {
                    **self._update_state,
                    "state": "failed",
                    "phase": "failed",
                    "finishedAt": finished_iso,
                    "error": err_text,
                    "message": "VPSAgent update failed.",
                    "logs": (
                        list(self._update_state.get("logs") or []) + extra_logs
                    )[-MAX_BUILD_LOG_LINES:],
                }
                self._persist_update_state(self._update_state)


_HEALTH_RESPONSE_BYTES = b'{"ok":true,"service":"vpsagent-runtime"}'


def make_handler(service: RuntimeService) -> type[BaseHTTPRequestHandler]:
    class RuntimeBridgeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 30

        def version_string(self) -> str:
            return "vpsagent-runtime"

        def address_string(self) -> str:
            if isinstance(self.client_address, tuple) and self.client_address:
                return str(self.client_address[0])
            return "unix-socket"

        def log_message(self, format: str, *args: Any) -> None:
            message = redact_secrets(format % args)
            sys.stderr.write(f"[vpsagent-runtime] {self.address_string()} {message}\n")

        def _send_raw_json(self, status_code: int, raw: bytes) -> None:
            req_conn = (self.headers.get("Connection") or "").strip().lower()
            should_close = (
                status_code >= 400
                or "close" in req_conn
                or getattr(self, "close_connection", False)
            )
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close" if should_close else "keep-alive")
            self.end_headers()
            self.wfile.write(raw)

        def _send_json(self, status_code: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, separators=(",", ":")).encode("utf-8")
            self._send_raw_json(status_code, raw)

        def _send_file_stream(
            self,
            file_path: str,
            filename: str,
            content_type: str = "application/gzip",
        ) -> None:
            size = os.path.getsize(file_path)
            safe_filename = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(filename)) or "backup.tar.gz"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.send_header(
                "Content-Disposition", f'attachment; filename="{safe_filename}"'
            )
            self.send_header("X-VPSAgent-Backup-Filename", safe_filename)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            with open(file_path, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)

        def _start_frames(self) -> Callable[[bytes], Any]:
            """Begins an answer that can take hours; the frames themselves say when it is complete."""
            self.connection.settimeout(BIG_BACKUP_SOCKET_TIMEOUT_S)
            self.close_connection = self.is_streaming = True
            self.send_response(200)
            self.send_header("Content-Type", "application/x-vpsagent-frames")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            return self.wfile.write

        def _receive_restore(self) -> None:
            """The body is the archive itself, so the details travel in a header."""
            self.connection.settimeout(BIG_BACKUP_SOCKET_TIMEOUT_S)
            self.close_connection = True
            try:
                details = json.loads(base64.b64decode(self.headers.get("X-VPSAgent-Restore", ""), validate=True))
                length = int(self.headers.get("Content-Length", ""))
            except ValueError as exc:
                raise BridgeRequestError(400, "Invalid restore request.") from exc
            if not isinstance(details, dict):
                raise BridgeRequestError(400, "Invalid restore request.")
            self._send_json(200, service.big_backups.receive(details, length, self.rfile.read))

        def _stream_screen(self) -> None:
            """Becomes a plain two-way connection to one screen, until one side closes it."""
            with service.t3_screen_viewer(self._read_json_body()) as viewer:
                self.close_connection = self.is_streaming = True
                self.connection.settimeout(None)
                self.connection.sendall(
                    b"HTTP/1.1 101 Switching Protocols\r\n"
                    b"Connection: Upgrade\r\nUpgrade: vpsagent-screen\r\n\r\n"
                )

                def _show() -> None:
                    try:
                        while chunk := viewer.stdout.read1(65536):  # type: ignore[union-attr]
                            self.connection.sendall(chunk)
                    except (OSError, ValueError):
                        pass
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)  # ends the loop below
                    except OSError:
                        pass

                def _pass_on(chunk: bytes) -> None:
                    # A plain write could wait forever, and then nobody would notice that the
                    # viewer has left. A pipe that is ready takes 4096 bytes without waiting.
                    pipe = viewer.stdin.fileno()  # type: ignore[union-attr]
                    ready = select.poll()
                    ready.register(pipe, select.POLLOUT)
                    while chunk:
                        if not ready.poll(SCREEN_INPUT_TIMEOUT_S * 1000):
                            raise TimeoutError("The screen takes no input.")
                        chunk = chunk[os.write(pipe, chunk[:4096]):]

                shower = threading.Thread(target=_show, daemon=True)
                shower.start()
                try:
                    while chunk := self.rfile.read1(65536):
                        _pass_on(chunk)
                except OSError:
                    pass
                try:
                    viewer.stdin.close()  # type: ignore[union-attr]
                except OSError:
                    pass
                shower.join(timeout=3)

        def _require_auth(self) -> bool:
            expected = service.runtime_token
            if not expected:
                if service.allow_unauthenticated:
                    return True
                self._send_json(401, {"error": "Unauthorized."})
                return False
            provided = self.headers.get("X-VPSAgent-Runtime-Token", "").strip()
            if not provided:
                auth = self.headers.get("Authorization", "")
                if auth.startswith("Bearer "):
                    provided = auth[7:].strip()
            if not provided:
                self._send_json(401, {"error": "Unauthorized."})
                return False
            try:
                provided_bytes = provided.encode("utf-8")
                expected_bytes = expected.encode("utf-8")
            except UnicodeEncodeError:
                self._send_json(401, {"error": "Unauthorized."})
                return False
            if not hmac.compare_digest(provided_bytes, expected_bytes):
                self._send_json(401, {"error": "Unauthorized."})
                return False
            return True

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length")
            if raw_len is None:
                raise BridgeRequestError(411, "Content-Length header is required.")
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise BridgeRequestError(
                    400, "Invalid Content-Length header."
                ) from exc
            if length < 0 or length > MAX_BODY_BYTES:
                raise BridgeRequestError(413, "Payload too large.")
            raw_bytes = self.rfile.read(length) if length > 0 else b"{}"
            try:
                parsed = json.loads(raw_bytes.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise BridgeRequestError(400, "Invalid JSON payload.") from exc
            if not isinstance(parsed, dict):
                raise BridgeRequestError(400, "JSON body must be an object.")
            return parsed

        def do_GET(self) -> None:
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "service": "vpsagent-runtime",
                        "hostAdminEnabled": service.enable_host_admin,
                        "appsRoot": os.path.realpath(service.apps_root),
                        "bigBackups": 2,
                    },
                )
                return
            if self.path == "/v1/host/boot-id":
                if not self._require_auth():
                    return
                try:
                    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as boot_file:
                        boot_id = boot_file.read(64).strip()
                    self._send_json(200, {"bootId": boot_id})
                except OSError:
                    self._send_json(503, {"error": "Cannot identify the current host boot."})
                return
            if self.path == "/v1/host/wake-card":
                if self._require_auth():
                    self._send_json(200, {"card": wake_card()})
                return
            if self.path == "/v1/host/stats":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.host_stats())
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            if self.path == "/v1/host/performance":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.host_performance())
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            if self.path == "/v1/host/tailscale/status":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.tailscale_status())
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            if self.path == "/v1/core/update/status":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.core_update_status(check_remote=False))
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            self._send_json(404, {"error": "Not found."})

        def do_POST(self) -> None:
            if not self._require_auth():
                return
            self.is_streaming = False
            try:
                if self.path == "/v1/apps/restore-stream":
                    self._receive_restore()
                    return
                if self.path == "/v1/apps/t3-screen-stream":
                    self._stream_screen()
                    return
                payload = self._read_json_body()
                if self.path == "/v1/apps/lifecycle":
                    self._send_json(200, service.lifecycle(payload))
                elif self.path == "/v1/apps/build-git":
                    self._send_json(200, service.build_git(payload))
                elif self.path == "/v1/apps/inspect-git":
                    self._send_json(200, service.inspect_git(payload))
                elif self.path == "/v1/apps/logs":
                    self._send_json(200, service.logs(payload))
                elif self.path == "/v1/apps/route-caddy":
                    self._send_json(200, service.route_caddy(payload))
                elif self.path == "/v1/apps/route-protected":
                    self._send_json(200, service.route_protected_app(payload))
                elif self.path == "/v1/apps/visits":
                    self._send_json(200, service.app_visits(payload))
                elif self.path == "/v1/apps/password":
                    self._send_json(200, service.app_password(payload))
                elif self.path == "/v1/apps/check-addresses":
                    self._send_json(200, service.check_app_addresses(payload))
                elif self.path == "/v1/core/route-domain":
                    self._send_json(200, service.route_core_domain(payload))
                elif self.path == "/v1/core/tls-check":
                    self._send_json(200, service.check_core_tls(payload))
                elif self.path == "/v1/core/update/check":
                    self._send_json(200, service.core_update_status(check_remote=True))
                elif self.path == "/v1/core/update/apply":
                    self._send_json(200, service.start_core_update(payload))
                elif self.path == "/v1/apps/remove":
                    self._send_json(200, service.remove_workload(payload))
                elif self.path == "/v1/apps/rollback":
                    self._send_json(200, service.rollback_app(payload))
                elif self.path == "/v1/apps/restore":
                    self._send_json(200, service.restore_recovery_point(payload))
                elif self.path == "/v1/apps/backup-size":
                    self._send_json(200, service.big_backups.measure(payload))
                elif self.path == "/v1/apps/backup-stream":
                    service.big_backups.stream_backup(payload, self._start_frames)
                elif self.path == "/v1/apps/restore-check":
                    self._send_json(200, service.big_backups.check_restore(payload))
                elif self.path == "/v1/apps/restore-apply":
                    service.big_backups.apply(payload, self._start_frames)
                elif self.path == "/v1/apps/restore-outcome":
                    self._send_json(200, service.big_backups.outcome(payload))
                elif self.path == "/v1/apps/restore-discard":
                    self._send_json(200, service.big_backups.discard(payload))
                elif self.path in ("/v1/apps/backup", "/v1/apps/recovery-point"):
                    create = service.create_app_backup if self.path == "/v1/apps/backup" else service.create_recovery_point
                    tar_path, filename = create(payload)
                    try:
                        self._send_file_stream(tar_path, filename)
                    finally:
                        if os.path.exists(tar_path):
                            os.unlink(tar_path)
                elif self.path == "/v1/core/backup":
                    tar_path, filename = service.create_core_backup(payload)
                    try:
                        self._send_file_stream(tar_path, filename)
                    finally:
                        if os.path.exists(tar_path):
                            os.unlink(tar_path)
                elif self.path == "/v1/apps/statuses":
                    self._send_json(200, service.statuses(payload))
                elif self.path == "/v1/apps/inspect":
                    self._send_json(200, service.inspect_workload(payload))
                elif self.path == "/v1/apps/readiness":
                    self._send_json(200, service.check_readiness(payload))
                elif self.path == "/v1/apps/exec":
                    self._send_json(200, service.exec_in_app(payload))
                elif self.path == "/v1/apps/exec-task":
                    self._send_json(200, service.exec_task(payload))
                elif self.path == "/v1/apps/t3-pair":
                    self._send_json(200, service.t3_pair(payload))
                elif self.path == "/v1/apps/t3-screens":
                    self._send_json(200, service.t3_screens(payload))
                elif self.path == "/v1/host/exec":
                    self._send_json(200, service.host_exec(payload))
                elif self.path == "/v1/host/files/list":
                    self._send_json(200, service.list_files(payload))
                elif self.path == "/v1/host/files/read":
                    self._send_json(200, service.read_file(payload))
                elif self.path == "/v1/host/files/write":
                    self._send_json(200, service.write_file(payload))
                elif self.path == "/v1/host/files/delete":
                    self._send_json(200, service.delete_file(payload))
                elif self.path == "/v1/host/services/list":
                    self._send_json(200, service.list_services(payload))
                elif self.path == "/v1/host/services/manage":
                    self._send_json(200, service.manage_service(payload))
                elif self.path == "/v1/host/restart":
                    self._send_json(200, service.restart_vps(payload))
                elif self.path == "/v1/host/shutdown":
                    self._send_json(200, service.shutdown_vps(payload))
                elif self.path == "/v1/host/wake/nearby":
                    self._send_json(200, wake_target_nearby(payload))
                elif self.path == "/v1/host/wake":
                    self._send_json(200, send_wake_signal(payload))
                elif self.path == "/v1/host/docker/cleanup":
                    self._send_json(200, service.docker_cleanup(payload))
                elif self.path == "/v1/host/tailscale/serve":
                    self._send_json(200, service.set_tailscale_serve(payload))
                elif self.path == "/v1/host/tailscale/connect":
                    self._send_json(200, service.connect_tailscale(payload))
                else:
                    self._send_json(404, {"error": "Not found."})
            except BridgeRequestError as exc:
                if self.is_streaming:
                    return  # The answer has begun; without a last frame it counts as failed.
                err_body: dict[str, Any] = {"error": str(exc)}
                if exc.build_log_tail:
                    err_body["buildLogTail"] = exc.build_log_tail
                self._send_json(exc.status_code, err_body)
            except Exception as exc:  # pragma: no cover - defensive fallback
                if self.is_streaming:
                    return
                self._send_json(500, {"error": redact_secrets(str(exc))})

    return RuntimeBridgeHandler


class _LimitedThreadsMixIn(socketserver.ThreadingMixIn):
    """One thread per connection, up to a limit. More connections wait until one is free."""

    daemon_threads = True
    request_queue_size = 32
    max_handler_threads = MAX_HANDLER_THREADS

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self._free_threads = threading.BoundedSemaphore(self.max_handler_threads)
        self._is_stopping = threading.Event()
        super().__init__(*args, **kwargs)

    def process_request(self, request: Any, client_address: Any) -> None:
        # Wakes up now and then, because shutdown() waits for this very loop.
        while not self._free_threads.acquire(timeout=0.25):
            if self._is_stopping.is_set():
                self.shutdown_request(request)  # type: ignore[attr-defined]
                return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._free_threads.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._free_threads.release()

    def shutdown(self) -> None:
        self._is_stopping.set()
        super().shutdown()  # type: ignore[misc]


if hasattr(socketserver, "UnixStreamServer"):

    class ThreadingUnixHttpServer(_LimitedThreadsMixIn, socketserver.UnixStreamServer):
        pass


class ThreadingTcpHttpServer(_LimitedThreadsMixIn, socketserver.TCPServer):
    allow_reuse_address = True


def prepare_unix_socket(socket_path: str) -> None:
    parent = os.path.dirname(os.path.abspath(socket_path))
    os.makedirs(parent, mode=0o750, exist_ok=True)
    os.chmod(parent, 0o750)
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        os.chown(parent, 0, 1000)
    if os.path.lexists(socket_path):
        st = os.lstat(socket_path)
        if not stat.S_ISSOCK(st.st_mode):
            raise RuntimeError(
                f"Refusing to overwrite non-socket file at {socket_path}"
            )
        os.unlink(socket_path)


def reset_admin_password_in_db(db_path: str, new_password: str) -> dict[str, Any]:
    if not isinstance(new_password, str) or len(new_password) < 8 or len(new_password) > 256:
        raise ValueError("Password must be between 8 and 256 characters long.")
    if "\x00" in new_password:
        raise ValueError("Password cannot contain null bytes.")
    resolved = os.path.abspath(db_path)
    if not os.path.lexists(resolved) or os.path.islink(resolved) or not os.path.isfile(resolved):
        raise ValueError(f"Registry database not found at {resolved}.")

    conn = sqlite3.connect(resolved, timeout=5.0)
    try:
        conn.execute("PRAGMA busy_timeout = 5000;")
        setup_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'setup_state'"
        ).fetchone()
        claimed = False
        if setup_row and setup_row[0]:
            try:
                claimed = bool(json.loads(setup_row[0]).get("claimed"))
            except (json.JSONDecodeError, AttributeError):
                claimed = False
        if not claimed:
            raise ValueError(
                "This VPSAgent server has not been claimed yet. Complete first-time setup in your browser."
            )

        salt = os.urandom(16).hex()
        derived = hashlib.scrypt(
            new_password.encode("utf-8"),
            salt=salt.encode("utf-8"),
            n=16384,
            r=8,
            p=1,
            dklen=64,
        ).hex()
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        conn.execute(
            """
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('admin_passphrase', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (json.dumps({"salt": salt, "hash": derived}), now),
        )

        ver_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'session_version'"
        ).fetchone()
        cur_ver = 1
        if ver_row and ver_row[0]:
            try:
                parsed_ver = json.loads(ver_row[0]).get("version")
                if isinstance(parsed_ver, int) and parsed_ver >= 1:
                    cur_ver = parsed_ver
            except (json.JSONDecodeError, AttributeError):
                cur_ver = 1
        next_ver = max(1, cur_ver) + 1
        conn.execute(
            """
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('session_version', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (json.dumps({"version": next_ver}), now),
        )
        conn.execute(
            """
            INSERT INTO audit_events (id, actor, actor_token_id, action, target_slug, summary, risk_level, created_at)
            VALUES (?, 'system', NULL, 'auth.password_reset_cli', NULL, ?, 'high', ?)
            """,
            (
                f"aud_{os.urandom(8).hex()}",
                "Reset owner login password via server CLI and signed out all existing sessions",
                now,
            ),
        )
        conn.commit()
        return {"ok": True, "sessionVersion": next_ver}
    finally:
        conn.close()


def disable_2fa_in_db(db_path: str) -> dict[str, Any]:
    resolved = os.path.abspath(db_path)
    if not os.path.lexists(resolved) or os.path.islink(resolved) or not os.path.isfile(resolved):
        raise ValueError(f"Registry database not found at {resolved}.")

    conn = sqlite3.connect(resolved, timeout=5.0)
    try:
        conn.execute("PRAGMA busy_timeout = 5000;")
        now = datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")
        cur = conn.execute(
            "DELETE FROM system_settings WHERE key = 'owner_totp_v1'"
        )
        was_enabled = cur.rowcount > 0

        ver_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'session_version'"
        ).fetchone()
        cur_ver = 1
        if ver_row and ver_row[0]:
            try:
                parsed_ver = json.loads(ver_row[0]).get("version")
                if isinstance(parsed_ver, int) and parsed_ver >= 1:
                    cur_ver = parsed_ver
            except (json.JSONDecodeError, AttributeError):
                cur_ver = 1
        next_ver = max(1, cur_ver) + 1
        conn.execute(
            """
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('session_version', ?, ?)
            ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at
            """,
            (json.dumps({"version": next_ver}), now),
        )
        conn.execute(
            """
            INSERT INTO audit_events (id, actor, actor_token_id, action, target_slug, summary, risk_level, created_at)
            VALUES (?, 'system', NULL, 'auth.2fa_disabled_cli', NULL, ?, 'high', ?)
            """,
            (
                f"aud_{os.urandom(8).hex()}",
                "Disabled two-factor authentication via server CLI and signed out all existing sessions",
                now,
            ),
        )
        conn.commit()
        return {"ok": True, "wasEnabled": was_enabled, "sessionVersion": next_ver}
    finally:
        conn.close()


def set_host_admin_in_env(env_path: str, enabled: bool) -> dict[str, Any]:
    """
    CLI-only helper (never exposed over HTTP/Unix socket) that updates
    VPSAGENT_ENABLE_HOST_ADMIN in /var/lib/vpsagent/.env atomically with mode 0600.
    """
    resolved = os.path.abspath(env_path)
    if os.path.islink(resolved):
        raise ValueError(f"Refusing to modify symlinked env file: {resolved}")
    if not os.path.isfile(resolved):
        raise ValueError(f"VPSAgent env file not found at {resolved}.")

    with open(resolved, "r", encoding="utf-8") as fh:
        lines = fh.read().splitlines()

    val = "true" if enabled else "false"
    updated = False
    out_lines: list[str] = []
    for line in lines:
        if line.startswith("VPSAGENT_ENABLE_HOST_ADMIN="):
            if not updated:
                out_lines.append(f"VPSAGENT_ENABLE_HOST_ADMIN={val}")
                updated = True
        else:
            out_lines.append(line)
    if not updated:
        out_lines.append(f"VPSAGENT_ENABLE_HOST_ADMIN={val}")

    parent = os.path.dirname(resolved)
    tmp_path = os.path.join(parent, f".env.tmp.{os.getpid()}.{os.urandom(4).hex()}")
    fd = os.open(tmp_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write("\n".join(out_lines) + "\n")
        os.chmod(tmp_path, 0o600)
        os.replace(tmp_path, resolved)
    except Exception:
        if os.path.exists(tmp_path):
            try:
                os.unlink(tmp_path)
            except OSError:
                pass
        raise
    return {"ok": True, "envPath": resolved, "hostAdminEnabled": enabled}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="VPSAgent Host Runtime Bridge")
    parser.add_argument(
        "--print-tailscale",
        action="store_true",
        help="Print this server's Tailscale state for the installer, then exit",
    )
    parser.add_argument(
        "--socket",
        default=os.environ.get(
            "VPSAGENT_RUNTIME_SOCKET", "/var/lib/vpsagent/run/runtime.sock"
        ),
        help="Unix domain socket path to bind.",
    )
    parser.add_argument(
        "--tcp",
        default="",
        help="Optional loopback host:port (e.g. 127.0.0.1:0) for local testing.",
    )
    parser.add_argument(
        "--apps-root",
        default=os.environ.get("VPSAGENT_APPS_ROOT", "/var/lib/vpsagent/apps"),
    )
    parser.add_argument(
        "--caddy-apps-dir",
        default=os.environ.get(
            "VPSAGENT_CADDY_APPS_DIR", "/var/lib/vpsagent/caddy/apps.d"
        ),
    )
    parser.add_argument(
        "--caddy-core-dir",
        default=os.environ.get("VPSAGENT_CADDY_CORE_DIR", ""),
    )
    parser.add_argument(
        "--caddy-container",
        default=os.environ.get("VPSAGENT_CADDY_CONTAINER", "vpsagent-caddy"),
    )
    parser.add_argument(
        "--docker-bin",
        default=os.environ.get("VPSAGENT_DOCKER_BIN", "docker"),
    )
    parser.add_argument(
        "--git-bin",
        default=os.environ.get("VPSAGENT_GIT_BIN", "git"),
    )
    parser.add_argument(
        "--systemctl-bin",
        default=os.environ.get("VPSAGENT_SYSTEMCTL_BIN", "systemctl"),
    )
    parser.add_argument(
        "--tailscale-bin",
        default=os.environ.get("VPSAGENT_TAILSCALE_BIN", "tailscale"),
    )
    parser.add_argument(
        "--tailscale-target-url",
        default=os.environ.get(
            "VPSAGENT_TAILSCALE_TARGET_URL", DEFAULT_TAILSCALE_TARGET_URL
        ),
    )
    parser.add_argument(
        "--vpsagent-root",
        default=os.environ.get("VPSAGENT_ROOT", ""),
    )
    parser.add_argument(
        "--repo-dir",
        default=None,
    )
    parser.add_argument(
        "--release-repo",
        default=None,
    )
    parser.add_argument(
        "--release-api-base",
        default=None,
    )
    parser.add_argument(
        "--check-update",
        action="store_true",
        help="Check GitHub Releases / Git repository for a newer VPSAgent version and exit.",
    )
    parser.add_argument(
        "--json",
        action="store_true",
        help="Print JSON output when used with --check-update.",
    )
    parser.add_argument(
        "--reset-password",
        action="store_true",
        help="Reset the owner dashboard password in SQLite and sign out all existing sessions.",
    )
    parser.add_argument(
        "--disable-2fa",
        action="store_true",
        help="Disable two-factor authentication (2FA) in SQLite and sign out all existing sessions.",
    )
    parser.add_argument(
        "--db-path",
        default="",
        help="Path to registry.db for --reset-password (defaults to <vpsagent-root>/data/registry.db).",
    )
    parser.add_argument(
        "--password-stdin",
        action="store_true",
        help="Read the new password from stdin when running --reset-password.",
    )
    parser.add_argument(
        "--set-host-admin",
        choices=("on", "off"),
        default=None,
        help="CLI-only: set VPSAGENT_ENABLE_HOST_ADMIN in <vpsagent-root>/.env to true (on) or false (off) and exit.",
    )
    parser.add_argument(
        "--env-file",
        default="",
        help="Path to .env for --set-host-admin (defaults to <vpsagent-root>/.env).",
    )
    parser.add_argument(
        "--runtime-token",
        default=os.environ.get("VPSAGENT_RUNTIME_TOKEN", ""),
    )
    parser.add_argument(
        "--allow-unauthenticated",
        action="store_true",
        help="Allow starting without VPSAGENT_RUNTIME_TOKEN (tests only).",
    )
    parser.add_argument(
        "--enable-host-admin",
        action=argparse.BooleanOptionalAction,
        default=parse_bool_env(os.environ.get("VPSAGENT_ENABLE_HOST_ADMIN")),
        help="Allow host-level administration endpoints (run_host_command, write_file, delete_file, manage_service mutations, docker_cleanup, restart_vps, shutdown_vps). Off by default.",
    )
    parser.add_argument(
        "--status-deadline",
        type=float,
        default=float(
            os.environ.get("VPSAGENT_STATUS_DEADLINE_S", DEFAULT_STATUS_DEADLINE_S)
        ),
        help="Overall deadline in seconds for batch /v1/apps/statuses queries.",
    )
    parser.add_argument(
        "--health-interval",
        type=float,
        default=float(
            os.environ.get("VPSAGENT_HEALTH_INTERVAL_S", DEFAULT_HEALTH_INTERVAL_S)
        ),
        help="Interval in seconds for host-side recurring HTTP health probes.",
    )
    return parser.parse_args(argv)


def explain_wrong_chip(message: str, output: str | None = None) -> str:
    """Puts a plain explanation before `message` when Docker says the app is for another chip."""
    if not WRONG_CHIP_RE.search(message if output is None else output):
        return message
    chip = {"aarch64": "an ARM", "arm64": "an ARM", "x86_64": "an Intel/AMD"}.get(
        platform.machine().lower(), "a different"
    )
    return (
        f"This app does not seem to have a version for this server, which has {chip} chip. "
        "Look for an image that supports it, or run the app on a server with the other kind of chip. "
        f"Details: {message}"
    )


TEMP_FOLDER_NAME = ".bridge-tmp"


def keep_temp_files_on_disk(root_dir: str, mounts_path: str = "/proc/self/mounts") -> None:
    """
    Some systems (Debian 13, Ubuntu 26.04) keep /tmp in memory. App builds and backups put
    hundreds of MB there, more than a small server has, so they use a private folder on the
    disk instead. A restart does not empty that one: see remove_abandoned_temp_files.
    An owner's own TMPDIR is left alone.
    """
    if os.environ.get("TMPDIR"):
        return
    kind = ""
    try:
        with open(mounts_path, encoding="utf-8", errors="replace") as fh:
            for line in fh:
                fields = line.split()
                if len(fields) >= 3 and fields[1] == "/tmp":
                    kind = fields[2]  # The last one listed is on top.
    except OSError:
        return
    if kind != "tmpfs":
        return
    folder = os.path.join(root_dir, TEMP_FOLDER_NAME)
    try:
        os.makedirs(folder, mode=0o700, exist_ok=True)
        if os.path.islink(folder):
            return
        os.chmod(folder, 0o700)
    except OSError:
        return
    os.environ["TMPDIR"] = folder
    tempfile.tempdir = None


def remove_abandoned_temp_files(root_dir: str, owners_folder: str = "") -> None:
    """
    Copies of settings and backups can stay behind when the server stops in the middle of a job.
    Only call this while the bridge starts: its jobs never outlive it, so nothing is in use then.
    A folder that the owner chose (their own TMPDIR) can hold other things and is never emptied.
    """
    folder = os.path.join(root_dir, TEMP_FOLDER_NAME)
    if os.path.islink(folder) or not os.path.isdir(folder):
        return
    if owners_folder and os.path.realpath(owners_folder) == os.path.realpath(folder):
        return
    try:
        entries = list(os.scandir(folder))
    except OSError as exc:
        sys.stderr.write(f"[vpsagent-runtime] Could not look for old temporary files: {exc}\n")
        return
    for entry in entries:
        try:
            if entry.is_dir(follow_symlinks=False):
                shutil.rmtree(entry.path)
            else:
                os.unlink(entry.path)
        except OSError as exc:
            sys.stderr.write(f"[vpsagent-runtime] Could not remove an old temporary file: {exc}\n")


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.print_tailscale:
        return print_tailscale_info()
    owners_temp_folder = os.environ.get("TMPDIR", "")
    keep_temp_files_on_disk(
        args.vpsagent_root
        or os.environ.get("VPSAGENT_ROOT", "").strip()
        or (
            os.path.dirname(os.path.abspath(args.apps_root))
            if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
            else "/var/lib/vpsagent"
        )
    )
    if args.set_host_admin is not None:
        root_dir = (
            args.vpsagent_root
            or os.environ.get("VPSAGENT_ROOT", "").strip()
            or (
                os.path.dirname(os.path.abspath(args.apps_root))
                if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
                else "/var/lib/vpsagent"
            )
        )
        env_path = args.env_file.strip() or os.path.join(root_dir, ".env")
        enabled = args.set_host_admin == "on"
        try:
            set_host_admin_in_env(env_path, enabled)
        except (ValueError, OSError) as exc:
            sys.stderr.write(f"Failed to update host administration setting: {exc}\n")
            return 1
        state_word = "ENABLED" if enabled else "DISABLED"
        sys.stdout.write(
            f"Host administration set to {state_word} in {env_path}. "
            "Run `sudo systemctl restart vpsagent-runtime` to apply.\n"
        )
        return 0

    if args.reset_password:
        root_dir = (
            args.vpsagent_root
            or os.environ.get("VPSAGENT_ROOT", "").strip()
            or (
                os.path.dirname(os.path.abspath(args.apps_root))
                if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
                else "/var/lib/vpsagent"
            )
        )
        db_path = (
            args.db_path.strip()
            or os.environ.get("VPSAGENT_DB_PATH", "").strip()
            or os.path.join(root_dir, "data", "registry.db")
        )
        if args.password_stdin:
            raw_line = sys.stdin.readline()
            new_pw = raw_line.rstrip("\r\n")
        else:
            pw1 = getpass.getpass("New VPSAgent dashboard password (min 8 chars): ")
            pw2 = getpass.getpass("Confirm new password: ")
            if pw1 != pw2:
                sys.stderr.write("Error: passwords did not match.\n")
                return 1
            new_pw = pw1
        try:
            res = reset_admin_password_in_db(db_path, new_pw)
        except (ValueError, sqlite3.Error) as exc:
            sys.stderr.write(f"Password reset failed: {exc}\n")
            return 1
        sys.stdout.write(
            f"Dashboard password updated and all existing sessions signed out (session v{res['sessionVersion']}).\n"
        )
        return 0

    if args.disable_2fa:
        root_dir = (
            args.vpsagent_root
            or os.environ.get("VPSAGENT_ROOT", "").strip()
            or (
                os.path.dirname(os.path.abspath(args.apps_root))
                if os.path.basename(os.path.abspath(args.apps_root)) == "apps"
                else "/var/lib/vpsagent"
            )
        )
        db_path = (
            args.db_path.strip()
            or os.environ.get("VPSAGENT_DB_PATH", "").strip()
            or os.path.join(root_dir, "data", "registry.db")
        )
        try:
            res = disable_2fa_in_db(db_path)
        except (ValueError, sqlite3.Error) as exc:
            sys.stderr.write(f"Failed to disable 2FA: {exc}\n")
            return 1
        sys.stdout.write(
            f"Two-factor authentication disabled and all existing sessions signed out (session v{res['sessionVersion']}).\n"
        )
        return 0

    if args.check_update:
        service = RuntimeService(
            apps_root=args.apps_root,
            caddy_apps_dir=args.caddy_apps_dir,
            caddy_core_dir=args.caddy_core_dir or None,
            caddy_container=args.caddy_container,
            docker_bin=args.docker_bin,
            git_bin=args.git_bin,
            systemctl_bin=args.systemctl_bin,
            vpsagent_root=args.vpsagent_root or None,
            repo_dir=args.repo_dir or None,
            release_repo=args.release_repo or None,
            release_api_base=args.release_api_base or None,
            allow_unauthenticated=True,
            status_deadline_s=args.status_deadline,
            health_interval_s=args.health_interval,
        )
        try:
            status = service.core_update_status(check_remote=True)
        except BridgeRequestError as exc:
            if args.json:
                sys.stdout.write(json.dumps({"ok": False, "error": str(exc)}) + "\n")
            else:
                sys.stderr.write(f"Update check failed: {exc}\n")
            return 1
        if args.json:
            sys.stdout.write(json.dumps(status, indent=2) + "\n")
        else:
            installed = status.get("currentVersion") or "unknown"
            latest = status.get("latestReleaseTag") or status.get("latestVersion") or "none"
            sys.stdout.write(f"Installed version: {installed}\n")
            sys.stdout.write(f"Latest release:    {latest} ({status.get('releaseStatus')})\n")
            sys.stdout.write(f"Update source:     {status.get('updateSource')}\n")
            sys.stdout.write(f"Checksum status:   {status.get('checksumStatus')}\n")
            sys.stdout.write(f"Status:            {status.get('message') or 'Ready'}\n")
            if status.get("releaseNote"):
                sys.stdout.write(f"Note:              {status['releaseNote']}\n")
        return 0

    token = (args.runtime_token or "").strip()
    if not args.allow_unauthenticated and (
        not token or token.startswith("replace-with-") or len(token) < 16
    ):
        sys.stderr.write(
            "Fatal: VPSAGENT_RUNTIME_TOKEN must be a non-placeholder secret of at least 16 chars.\n"
        )
        return 1

    service = RuntimeService(
        apps_root=args.apps_root,
        caddy_apps_dir=args.caddy_apps_dir,
        caddy_core_dir=args.caddy_core_dir or None,
        caddy_container=args.caddy_container,
        docker_bin=args.docker_bin,
        git_bin=args.git_bin,
        systemctl_bin=args.systemctl_bin,
        tailscale_bin=args.tailscale_bin,
        tailscale_target_url=args.tailscale_target_url,
        vpsagent_root=args.vpsagent_root or None,
        repo_dir=args.repo_dir or None,
        release_repo=args.release_repo or None,
        release_api_base=args.release_api_base or None,
        runtime_token=token or None,
        allow_unauthenticated=bool(args.allow_unauthenticated),
        enable_host_admin=bool(args.enable_host_admin),
        status_deadline_s=args.status_deadline,
        health_interval_s=args.health_interval,
    )
    if (
        service.repo_dir
        and os.path.isdir(service.repo_dir)
        and os.path.isdir(service.vpsagent_root)
        and not os.path.lexists(_active_source_path(service.vpsagent_root))
    ):
        try:
            _write_active_source_file(
                service.vpsagent_root,
                service.repo_dir,
                release_repo=service.release_repo,
            )
        except OSError:
            pass
    handler_cls = make_handler(service)

    server: socketserver.BaseServer
    if args.tcp:
        host, _, raw_port = args.tcp.rpartition(":")
        if host not in ("127.0.0.1", "localhost", "::1"):
            sys.stderr.write("Fatal: --tcp may only bind to loopback addresses.\n")
            return 1
        port = int(raw_port)
        server = ThreadingTcpHttpServer((host, port), handler_cls)
        actual_host, actual_port = server.server_address[:2]
        sys.stdout.write(f"LISTENING http://{actual_host}:{actual_port}\n")
        sys.stdout.flush()
    else:
        if not hasattr(socketserver, "UnixStreamServer"):
            sys.stderr.write(
                "Fatal: UnixStreamServer is not supported on this platform; pass --tcp 127.0.0.1:0 for tests.\n"
            )
            return 1
        prepare_unix_socket(args.socket)
        old_umask = os.umask(0o117)
        try:
            server = ThreadingUnixHttpServer(args.socket, handler_cls)
        finally:
            os.umask(old_umask)
        os.chmod(args.socket, 0o660)
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            os.chown(args.socket, 0, 1000)
        sys.stdout.write(f"LISTENING unix://{args.socket}\n")
        sys.stdout.flush()

    def _shutdown(_signum: int, _frame: Any) -> None:
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _shutdown)
    signal.signal(signal.SIGINT, _shutdown)

    remove_abandoned_temp_files(service.vpsagent_root, owners_temp_folder)
    service.reconcile_app_passwords()
    service.big_backups.recover()
    service.start_health_monitor()
    try:
        server.serve_forever()
    finally:
        service.close()
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
