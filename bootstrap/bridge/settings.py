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
