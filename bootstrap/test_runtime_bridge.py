#!/usr/bin/env python3
"""Unit tests for bootstrap/runtime-bridge.py (VPSAgent Host Runtime Bridge)."""

from __future__ import annotations

import calendar
import contextlib
import hashlib
import http.server
import importlib.util
import json
import os
import re
import shutil
import socket
import socketserver
import sqlite3
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import threading
import unittest
from collections.abc import Iterator
from pathlib import Path
from typing import Any, ClassVar
from unittest import mock
from urllib.parse import parse_qs, unquote, urlsplit

BRIDGE_PATH = Path(__file__).resolve().parent / "runtime-bridge.py"
SPEC = importlib.util.spec_from_file_location("runtime_bridge", BRIDGE_PATH)
assert SPEC and SPEC.loader
rb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rb)

# A Docker on the machine that runs the tests must never answer instead of the fake ones.
os.environ["VPSAGENT_DOCKER_SOCKET"] = "/nonexistent/vpsagent-tests/docker.sock"


@contextlib.contextmanager
def _docker_answers_at_once(svc: object, docker_py: str) -> Iterator[None]:
    """
    Records what the fake Docker says and repeats it without starting a process. For tests with a
    readiness deadline that has to pass: on a busy machine, starting one process can take longer.
    """
    answers = {
        command: subprocess.run(
            [sys.executable, docker_py, command], capture_output=True, text=True, check=True
        )
        for command in ("ps", "inspect")
    }
    with mock.patch.object(svc, "_run_docker", side_effect=lambda args, **_: answers[args[0]]):
        yield


def _write_fake_git_and_docker(tmp_dir: str, *, build_sleep_s: float = 0.0, create_dockerfile: bool = True) -> tuple[str, str]:
    git_py = os.path.join(tmp_dir, "fake_git.py")
    with open(git_py, "w", encoding="utf-8") as fh:
        fh.write(
            f"""import os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    if {create_dockerfile!r}:
        with open(os.path.join(dst, "Dockerfile"), "w", encoding="utf-8") as df:
            df.write("FROM alpine:3.20\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("abc1234567890def1234567890abcdef12345678")
    sys.exit(0)
sys.exit(0)
"""
        )
    git_sh = os.path.join(tmp_dir, "fake-git")
    with open(git_sh, "w", encoding="utf-8") as fh:
        fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n')
    os.chmod(git_sh, 0o755)

    docker_py = os.path.join(tmp_dir, "fake_docker.py")
    with open(docker_py, "w", encoding="utf-8") as fh:
        fh.write(
            f"""import json, sys, time
args = sys.argv[1:]
if args[:1] == ["build"]:
    if {build_sleep_s!r} > 0:
        time.sleep({build_sleep_s!r})
    print("Built image ok token=vpsmcp_1234567890abcdefghij")
    sys.exit(0)
if args[:1] == ["ps"]:
    print("cid-test")
    sys.exit(0)
if args[:1] == ["inspect"]:
    print(json.dumps([{{
        "Id": "1234567890abcdef",
        "Name": "/vpsagent-app-demo-api",
        "RestartCount": 0,
        "Config": {{"Image": "vpsagent-app-demo-api:latest"}},
        "State": {{"Status": "running", "Running": True, "ExitCode": 0, "Health": {{"Status": "none"}}}},
        "HostConfig": {{
            "CapDrop": ["ALL"],
            "SecurityOpt": ["no-new-privileges:true"],
            "Privileged": False,
            "Memory": 268435456,
            "NanoCpus": 500000000,
            "Binds": [],
        }},
        "Mounts": [],
        "NetworkSettings": {{"Networks": {{"vpsagent-demo-api_app_net": {{"IPAddress": "127.0.0.1"}}}}}},
    }}]))
    sys.exit(0)
sys.exit(0)
"""
        )
    docker_sh = os.path.join(tmp_dir, "fake-docker")
    with open(docker_sh, "w", encoding="utf-8") as fh:
        fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n')
    os.chmod(docker_sh, 0o755)
    return git_sh, docker_sh


def setUpModule() -> None:
    """These tests have no real control panel to answer after an update (see test_update_check.py)."""
    for target, name, value in (
        (rb, "CORE_START_POLL_S", 0),
        (rb.RuntimeService, "_core_answers", lambda _self: True),
    ):
        patcher = mock.patch.object(target, name, value)
        patcher.start()
        unittest.addModuleCleanup(patcher.stop)


class TestRuntimeBridgeSecurityAndFeatures(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-py-test-")
        self.apps_root = os.path.join(self.tmp, "apps")
        self.caddy_dir = os.path.join(self.tmp, "caddy")
        os.makedirs(self.apps_root, exist_ok=True)
        os.makedirs(self.caddy_dir, exist_ok=True)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_dns_checked_git_repo_url_blocks_private_loopback_and_metadata(self) -> None:
        public_dns = lambda host, port: ["140.82.121.4"]
        private_dns = lambda host, port: ["10.0.0.42"]
        cgnat_dns = lambda host, port: ["100.64.0.12"]
        metadata_dns = lambda host, port: ["169.254.169.254"]
        mapped_v6_dns = lambda host, port: ["::ffff:169.254.169.254"]
        ula_v6_dns = lambda host, port: ["fd12:3456:789a::1"]
        aws_v6_meta = lambda host, port: ["fd00:ec2::254"]

        self.assertEqual(
            rb.validate_git_repo_url("https://github.com/acme/demo.git", dns_resolver=public_dns),
            "https://github.com/acme/demo.git",
        )

        # Scheme, credentials, single-label, loopback
        for bad_url in [
            "http://github.com/acme/demo.git",
            "file:///etc/passwd",
            "ssh://git@github.com/acme/demo.git",
            "https://user:pass@github.com/acme/demo.git",
            "https://localhost/acme/demo.git",
            "https://internal-git/acme/demo.git",
            "https://169.254.169.254/latest/meta-data",
            "https://127.0.0.1/repo.git",
            "https://[::1]/repo.git",
        ]:
            with self.assertRaises(rb.BridgeRequestError, msg=f"Expected rejection for {bad_url}"):
                rb.validate_git_repo_url(bad_url, dns_resolver=public_dns)

        # DNS rebinding / private resolutions
        for resolver in [private_dns, cgnat_dns, metadata_dns, mapped_v6_dns, ula_v6_dns, aws_v6_meta]:
            with self.assertRaises(rb.BridgeRequestError):
                rb.validate_git_repo_url("https://evil.example.com/repo.git", dns_resolver=resolver)

    def test_env_parser_preserves_literal_quotes_and_blocks_forbidden_keys(self) -> None:
        env_text = (
            "APP_SLUG='my-app'\n"
            "APP_PORT='3000'\n"
            "SECRET_VAL='p@ss$word#123 with spaces'\n"
            'MULTI="it\'s\\nline2"\n'
        )
        parsed = rb.parse_and_validate_env_file(env_text, "my-app")
        self.assertEqual(parsed["SECRET_VAL"], "p@ss$word#123 with spaces")
        self.assertEqual(parsed["MULTI"], "it's\nline2")

        with self.assertRaises(rb.BridgeRequestError):
            rb.parse_and_validate_env_file("VPSAGENT_RUNTIME_TOKEN='abc'\n", "my-app")
        with self.assertRaises(rb.BridgeRequestError):
            rb.parse_and_validate_env_file("DOCKER_HOST='tcp://1.2.3.4:2375'\n", "my-app")
        with self.assertRaises(rb.BridgeRequestError):
            rb.parse_and_validate_env_file("APP_SLUG='wrong-slug'\n", "my-app")

    def test_compose_validator_accepts_locked_apartment_with_companions_and_rejects_escapes(self) -> None:
        app_dir = os.path.join(self.apps_root, "shop-api")
        os.makedirs(os.path.join(app_dir, "data", "postgres"), exist_ok=True)
        os.makedirs(os.path.join(app_dir, "data", "redis"), exist_ok=True)

        compose = """services:
  app:
    image: "vpsagent-app-shop-api:latest"
    container_name: "vpsagent-app-shop-api"
    restart: unless-stopped
    init: true
    env_file:
      - .env
    volumes:
      - ./data:/app/data:rw
    cpus: "0.5"
    mem_limit: "512m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    depends_on:
      postgres:
        condition: service_healthy
      redis:
        condition: service_healthy
    networks:
      - app_net
  postgres:
    image: "postgres:16-alpine"
    container_name: "vpsagent-app-shop-api-postgres"
    restart: unless-stopped
    user: "70:70"
    environment:
      POSTGRES_DB: "${POSTGRES_DB}"
      POSTGRES_USER: "${POSTGRES_USER}"
      POSTGRES_PASSWORD: "${POSTGRES_PASSWORD}"
    volumes:
      - ./data/postgres:/var/lib/postgresql/data:rw
    cpus: "0.5"
    mem_limit: "256m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U ${POSTGRES_USER} -d ${POSTGRES_DB}"]
      interval: "5s"
      timeout: "5s"
      retries: 10
    networks:
      - app_net
  redis:
    image: "redis:7-alpine"
    container_name: "vpsagent-app-shop-api-redis"
    restart: unless-stopped
    user: "999:999"
    command: ["redis-server", "--requirepass", "${REDIS_PASSWORD}"]
    environment:
      REDISCLI_AUTH: "${REDIS_PASSWORD}"
    volumes:
      - ./data/redis:/data:rw
    cpus: "0.25"
    mem_limit: "128m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - app_net
networks:
  app_net:
    driver: bridge
"""
        env_map = {
            "APP_PORT": "8080",
            "TRICKY_LITERAL": "it's ${APP_PORT}\nline2\\end",
            "POSTGRES_DB": "app_shop_api",
            "POSTGRES_USER": "vps_shop_api",
            "POSTGRES_PASSWORD": "p$ss#word_with_dollar",
            "REDIS_PASSWORD": "r$dis_pass",
        }
        rendered = rb.validate_and_render_compose(compose, "shop-api", app_dir, env_map, None)
        # Literal `$` inside resolved passwords & injected app env is escaped as `$$` so Docker Compose never expands `${APP_PORT}`!
        self.assertEqual(rendered["services"]["postgres"]["environment"]["POSTGRES_PASSWORD"], "p$$ss#word_with_dollar")
        self.assertEqual(rendered["services"]["redis"]["command"][-1], "r$$dis_pass")
        self.assertNotIn("env_file", rendered["services"]["app"])
        self.assertEqual(
            rendered["services"]["app"]["environment"]["TRICKY_LITERAL"],
            "it's $${APP_PORT}\nline2\\end",
        )

        # Root user must be rejected
        root_compose = compose.replace('user: "70:70"', 'user: "0:0"')
        with self.assertRaises(rb.BridgeRequestError):
            rb.validate_and_render_compose(root_compose, "shop-api", app_dir, env_map, None)

        # Missing cpus/mem_limit must be rejected
        no_caps = compose.replace('    cpus: "0.5"\n', "", 1)
        with self.assertRaises(rb.BridgeRequestError):
            rb.validate_and_render_compose(no_caps, "shop-api", app_dir, env_map, None)

        # docker.sock volume mount must be rejected
        sock_compose = compose.replace("./data:/app/data:rw", "/var/run/docker.sock:/var/run/docker.sock")
        with self.assertRaises(rb.BridgeRequestError):
            rb.validate_and_render_compose(sock_compose, "shop-api", app_dir, env_map, None)

    def test_compose_validator_injects_and_bounds_pids_and_log_caps(self) -> None:
        app_dir = os.path.join(self.apps_root, "caps-app")
        os.makedirs(app_dir, exist_ok=True)
        base = """services:
  app:
    image: "nginx:alpine"
    cpus: "0.5"
    mem_limit: "128m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - app_net
networks:
  app_net:
    driver: bridge
"""
        # Legacy recipes without caps get safe defaults injected.
        rendered = rb.validate_and_render_compose(base, "caps-app", app_dir, {}, None)
        app = rendered["services"]["app"]
        self.assertEqual(app["pids_limit"], rb.DEFAULT_PIDS_LIMIT)
        self.assertEqual(
            app["logging"],
            {"driver": "json-file", "options": {"max-size": "10m", "max-file": "3"}},
        )

        explicit = base.replace(
            '    mem_limit: "128m"\n',
            '    mem_limit: "128m"\n    pids_limit: 64\n    logging:\n      driver: "local"\n      options:\n        max-size: "5m"\n        max-file: "2"\n',
        )
        rendered = rb.validate_and_render_compose(explicit, "caps-app", app_dir, {}, None)
        self.assertEqual(rendered["services"]["app"]["pids_limit"], 64)
        self.assertEqual(rendered["services"]["app"]["logging"]["driver"], "local")

        bad_variants = [
            base.replace('    mem_limit: "128m"\n', '    mem_limit: "128m"\n    pids_limit: -1\n'),
            base.replace('    mem_limit: "128m"\n', '    mem_limit: "128m"\n    pids_limit: 100000\n'),
            base.replace('    mem_limit: "128m"\n', '    mem_limit: "128m"\n    logging:\n      driver: "syslog"\n'),
            base.replace('    mem_limit: "128m"\n', '    mem_limit: "128m"\n    logging:\n      driver: "json-file"\n      options:\n        max-size: "5g"\n'),
            base.replace('    mem_limit: "128m"\n', '    mem_limit: "128m"\n    logging:\n      driver: "json-file"\n      options:\n        max-file: "500"\n'),
            base.replace('    mem_limit: "128m"\n', '    mem_limit: "128m"\n    logging:\n      driver: "json-file"\n      options:\n        syslog-address: "tcp://1.2.3.4:514"\n'),
        ]
        for variant in bad_variants:
            with self.assertRaises(rb.BridgeRequestError):
                rb.validate_and_render_compose(variant, "caps-app", app_dir, {}, None)

    def test_compose_validator_bounds_shm_size(self) -> None:
        app_dir = os.path.join(self.apps_root, "shm-app")
        os.makedirs(app_dir, exist_ok=True)
        base = """services:
  app:
    image: "nginx:alpine"
    cpus: "0.5"
    mem_limit: "128m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - app_net
networks:
  app_net:
    driver: bridge
"""
        rendered = rb.validate_and_render_compose(base, "shm-app", app_dir, {}, None)
        self.assertNotIn("shm_size", rendered["services"]["app"])

        for ok_value, expected in (('"512m"', "512m"), ('"1g"', "1g"), ('"64m"', "64m")):
            text = base.replace(
                '    mem_limit: "128m"\n', f'    mem_limit: "128m"\n    shm_size: {ok_value}\n'
            )
            rendered = rb.validate_and_render_compose(text, "shm-app", app_dir, {}, None)
            self.assertEqual(rendered["services"]["app"]["shm_size"], expected)

        for bad_value in ('"2g"', '"4096m"', '"1m"', '"lots"', '"512mb"', "true", '"-1m"'):
            text = base.replace(
                '    mem_limit: "128m"\n', f'    mem_limit: "128m"\n    shm_size: {bad_value}\n'
            )
            with self.assertRaises(rb.BridgeRequestError, msg=bad_value):
                rb.validate_and_render_compose(text, "shm-app", app_dir, {}, None)

    def test_volume_prep_skips_companion_storage_and_never_follows_symlinks(self) -> None:
        """App-user ownership prep must not re-own Postgres data or anything via a symlink."""
        app_dir = os.path.join(self.apps_root, "own-app")
        pg_dir = os.path.join(app_dir, "data", "postgres")
        os.makedirs(pg_dir, exist_ok=True)
        Path(os.path.join(pg_dir, "PG_VERSION")).write_text("16", encoding="utf-8")
        Path(os.path.join(app_dir, "data", "app-file.txt")).write_text("x", encoding="utf-8")
        outside = os.path.join(self.tmp, "outside-secret.txt")
        Path(outside).write_text("host", encoding="utf-8")
        has_symlink = True
        try:
            os.symlink(outside, os.path.join(app_dir, "data", "escape-link"))
        except (OSError, NotImplementedError):
            has_symlink = False
        compose = """services:
  app:
    image: "vpsagent-app-own-app:latest"
    user: "1000:1000"
    volumes:
      - ./data:/home/dev:rw
    cpus: "1"
    mem_limit: "512m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - app_net
  postgres:
    image: "postgres:16-alpine"
    user: "70:70"
    volumes:
      - ./data/postgres:/var/lib/postgresql/data:rw
    cpus: "0.5"
    mem_limit: "256m"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - app_net
networks:
  app_net:
    driver: bridge
"""
        from unittest import mock

        calls: list[tuple[object, int, int, dict[str, object]]] = []

        def fake_chown(target: object, uid: int, gid: int, **kwargs: object) -> None:
            calls.append((target, uid, gid, kwargs))

        with mock.patch.object(rb.os, "geteuid", return_value=0, create=True), mock.patch.object(
            rb.os, "chown", side_effect=fake_chown, create=True
        ):
            rb.validate_and_render_compose(
                compose, "own-app", app_dir, {}, None, prepare_volumes=True
            )

        # On Linux, directories are changed through file descriptors (ints) and entries by
        # name; elsewhere by path. Either way names identify what was touched.
        app_user_targets = [str(t) for t, uid, _gid, _kw in calls if uid == 1000]
        pg_user_targets = [str(t) for t, uid, _gid, _kw in calls if uid == 70]
        # The app user's pass never touches Postgres files or the symlink's target.
        self.assertFalse(any("PG_VERSION" in t for t in app_user_targets), app_user_targets)
        self.assertFalse(any("postgres" in t for t in app_user_targets), app_user_targets)
        self.assertFalse(any("outside-secret" in t for t in app_user_targets))
        self.assertTrue(any("app-file.txt" in t for t in app_user_targets), app_user_targets)
        # Postgres storage is still prepared for its own user.
        self.assertTrue(any("PG_VERSION" in t for t in pg_user_targets), pg_user_targets)
        # Every by-name ownership change refuses to follow symlinks.
        for target, _uid, _gid, kw in calls:
            if isinstance(target, str):
                self.assertIs(kw.get("follow_symlinks"), False, target)
        if has_symlink:
            self.assertTrue(
                all(
                    kw.get("follow_symlinks") is False
                    for t, _u, _g, kw in calls
                    if isinstance(t, str) and t.endswith("escape-link")
                )
            )

    def test_prepare_volume_warm_start_skips_deep_walk_when_already_owned(self) -> None:
        """Routine starts skip recursive chown when the volume root already matches uid:gid."""
        from unittest import mock

        app_dir = os.path.join(self.apps_root, "warm-start-app")
        data_dir = os.path.join(app_dir, "data")
        os.makedirs(os.path.join(data_dir, "nested"), exist_ok=True)
        Path(os.path.join(data_dir, "nested", "big.txt")).write_text("hello", encoding="utf-8")
        st = os.lstat(data_dir)
        matching_user = f"{st.st_uid}:{st.st_gid}"
        different_user = f"{st.st_uid + 1}:{st.st_gid + 1}"

        with mock.patch.object(rb.os, "geteuid", return_value=0, create=True), mock.patch.object(
            rb, "_chown_tree_no_follow"
        ) as walk_mock:
            # Already-owned directory with recursive_chown=False skips walking completely.
            rb._prepare_service_volume_dir(
                app_dir, "data", matching_user, "warm-start-app", recursive_chown=False
            )
            walk_mock.assert_not_called()

            # Different owner still triggers a recursive chown pass.
            rb._prepare_service_volume_dir(
                app_dir, "data", different_user, "warm-start-app", recursive_chown=False
            )
            walk_mock.assert_called_once()

            # Newly created directory always runs recursive chown even when recursive_chown=False.
            walk_mock.reset_mock()
            rb._prepare_service_volume_dir(
                app_dir, "workspace", matching_user, "warm-start-app", recursive_chown=False
            )
            walk_mock.assert_called_once()

    def test_compose_validator_accepts_t3_template_blueprint(self) -> None:
        """The compose file VPSAgent writes for the built-in t3-code template passes the bridge."""
        app_dir = os.path.join(self.apps_root, "t3")
        os.makedirs(app_dir, exist_ok=True)
        compose = """# Managed by VPSAgent \u2014 Locked Apartment Blueprint (t3)
services:
  app:
    image: "vpsagent-app-t3:latest"
    container_name: "vpsagent-app-t3"
    restart: unless-stopped
    init: true
    user: "1000:1000"
    env_file:
      - .env
    volumes:
      - ./data:/home/dev:rw
      - ./workspace:/workspace:rw
    cpus: "2"
    mem_limit: "4096m"
    shm_size: "512m"
    pids_limit: 2048
    logging:
      driver: "json-file"
      options:
        max-size: "10m"
        max-file: "3"
    cap_drop:
      - ALL
    security_opt:
      - no-new-privileges:true
    networks:
      - app_net
networks:
  app_net:
    driver: bridge
"""
        rendered = rb.validate_and_render_compose(
            compose, "t3", app_dir, {"APP_SLUG": "t3", "APP_PORT": "3773"}, None,
            prepare_volumes=True,
        )
        app = rendered["services"]["app"]
        self.assertEqual(app["user"], "1000:1000")
        self.assertEqual(app["pids_limit"], 2048)
        self.assertEqual(app["shm_size"], "512m")
        real_dir = os.path.realpath(app_dir)
        self.assertEqual(
            app["volumes"],
            [
                f"{os.path.join(real_dir, 'data')}:/home/dev:rw",
                f"{os.path.join(real_dir, 'workspace')}:/workspace:rw",
            ],
        )
        self.assertTrue(os.path.isdir(os.path.join(app_dir, "data")))
        self.assertTrue(os.path.isdir(os.path.join(app_dir, "workspace")))
        self.assertFalse(any("docker.sock" in v for v in app["volumes"]))

        # Root users and process caps above the bridge maximum are still refused.
        for bad in (
            compose.replace('user: "1000:1000"', 'user: "0:0"'),
            compose.replace('user: "1000:1000"', 'user: "root"'),
            compose.replace("pids_limit: 2048", "pids_limit: 8192"),
            compose.replace("./workspace:/workspace:rw", "/var/run/docker.sock:/workspace:rw"),
        ):
            with self.assertRaises(rb.BridgeRequestError):
                rb.validate_and_render_compose(bad, "t3", app_dir, {}, None)

    def test_build_git_succeeds_redacts_logs_and_enforces_timeout_and_missing_dockerfile(self) -> None:
        git_sh, docker_sh = _write_fake_git_and_docker(self.tmp)
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda host, port: ["140.82.121.4"],
        )

        res = svc.build_git(
            {
                "slug": "demo-api",
                "gitRepoUrl": "https://github.com/acme/demo-api.git",
                "gitBranch": "main",
                "dockerfilePath": "Dockerfile",
                "timeoutSeconds": 20,
            }
        )
        self.assertTrue(res["ok"])
        self.assertEqual(res["image"], "vpsagent-app-demo-api:latest")
        self.assertEqual(res["commitSha"], "abc1234567890def1234567890abcdef12345678")
        joined = "\n".join(res["buildLogTail"])
        self.assertNotIn("vpsmcp_1234567890abcdefghij", joined)
        self.assertIn("[REDACTED]", joined)

        # Missing Dockerfile -> 400
        git_missing, docker_ok = _write_fake_git_and_docker(
            tempfile.mkdtemp(dir=self.tmp), create_dockerfile=False
        )
        svc_missing = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_ok,
            git_bin=git_missing,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda host, port: ["140.82.121.4"],
        )
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            svc_missing.build_git(
                {
                    "slug": "demo-api",
                    "gitRepoUrl": "https://github.com/acme/demo-api.git",
                }
            )
        self.assertEqual(ctx.exception.status_code, 400)

    def test_readiness_retries_500_and_accepts_4xx_api_root_and_times_out_on_persistent_500(self) -> None:
        git_sh, docker_sh = _write_fake_git_and_docker(self.tmp)
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
        )

        # Mock HTTP server: first 2 calls -> 503, 3rd call -> 401 (auth-gated API root!)
        state = {"hits": 0, "always_500": False}

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, format: str, *args: object) -> None:
                return

            def do_GET(self) -> None:
                state["hits"] += 1
                if state["always_500"] or state["hits"] < 3:
                    self.send_response(503)
                else:
                    self.send_response(401)
                self.send_header("Content-Type", "application/json")
                self.end_headers()
                self.wfile.write(b'{"status":"api"}')

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            ready = svc.check_readiness(
                {
                    "slug": "demo-api",
                    "internalPort": port,
                    "timeoutSeconds": 3.0,
                    "pollIntervalMs": 20,
                }
            )
            self.assertTrue(ready["ready"])
            self.assertEqual(ready["attempts"], 3)
            self.assertEqual(ready["httpProbe"]["statusCode"], 401)

            # Persistent 503 times out cleanly
            state["always_500"] = True
            timed_out = svc.check_readiness(
                {
                    "slug": "demo-api",
                    "internalPort": port,
                    "timeoutSeconds": 0.35,
                    "pollIntervalMs": 30,
                }
            )
            self.assertFalse(timed_out["ready"])
            self.assertGreaterEqual(timed_out["attempts"], 2)
            self.assertIn("Timed out", timed_out["reason"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_host_stats_and_secret_redaction(self) -> None:
        stats = rb.collect_host_stats("/")
        self.assertGreaterEqual(stats["metrics"]["cpuCount"], 1)
        self.assertGreaterEqual(stats["metrics"]["memoryUsagePercent"], 0)
        self.assertLessEqual(stats["metrics"]["memoryUsagePercent"], 100)
        self.assertGreater(stats["disk"]["totalGb"], 0)

        redacted = rb.redact_secrets(
            "Bearer vpsmcp_supersecret1234567890abcd passphrase=mysecretvalue"
        )
        self.assertNotIn("vpsmcp_supersecret1234567890abcd", redacted)
        self.assertNotIn("mysecretvalue", redacted)

    def test_core_domain_routing_and_atomic_rollback(self) -> None:
        core_dir = os.path.join(self.tmp, "caddy-core")
        os.makedirs(core_dir, exist_ok=True)
        fail_flag = os.path.join(self.tmp, "fail-validate")
        docker_py = os.path.join(self.tmp, "caddy_docker.py")
        with open(docker_py, "w", encoding="utf-8") as fh:
            fh.write(
                f"""import os, sys
args = sys.argv[1:]
if any("validate" in a for a in args) and os.path.exists({fail_flag!r}):
    sys.stderr.write("invalid caddy config\\n")
    sys.exit(1)
sys.exit(0)
"""
            )
        docker_sh = os.path.join(self.tmp, "caddy-docker")
        with open(docker_sh, "w", encoding="utf-8") as fh:
            fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n')
        os.chmod(docker_sh, 0o755)

        tls_state = {"result": (True, "active", None)}
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_core_dir=core_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            runtime_token="secret-token-for-unit-test-1234",
            tls_checker=lambda domain, timeout: tls_state["result"],
        )

        # Successful TLS verification reports httpsActive=True, tlsStatus="active"
        res = svc.route_core_domain({"domain": "vps.example.com", "acmeEmail": "ops@example.com"})
        self.assertTrue(res["httpsActive"])
        self.assertEqual(res["tlsStatus"], "active")
        dash_caddy = os.path.join(core_dir, "dashboard.caddy")
        content = Path(dash_caddy).read_text(encoding="utf-8")
        self.assertIn("vps.example.com {", content)
        self.assertIn("tls ops@example.com", content)
        self.assertIn("request_body {", content)
        self.assertIn("max_size 2MB", content)
        # Answers of /mcp are passed on at once, also before a domain is set.
        self.assertIn("handle /mcp {\n\t\treverse_proxy vpsagent-core:3001 {\n\t\t\tflush_interval -1\n", content)
        shipped = (BRIDGE_PATH.parent / "caddy" / "core.d" / "dashboard.caddy").read_text(encoding="utf-8")
        svc.route_core_domain({"domain": None})
        local = Path(dash_caddy).read_text(encoding="utf-8")
        self.assertEqual(local[local.index("127.0.0.1:80") :], shipped[shipped.index("127.0.0.1:80") :])

        # Failed TLS issuance reports httpsActive=False and tlsStatus="failed" even though Caddy reloaded
        tls_state["result"] = (False, "failed", "TLS handshake failed: unknown ca")
        res_failed_tls = svc.route_core_domain({"domain": "pending.example.com", "acmeEmail": None})
        self.assertFalse(res_failed_tls["httpsActive"])
        self.assertEqual(res_failed_tls["tlsStatus"], "failed")
        self.assertIn("TLS handshake failed", res_failed_tls["tlsError"])

        # Restore vps.example.com before testing rollback
        tls_state["result"] = (True, "active", None)
        svc.route_core_domain({"domain": "vps.example.com", "acmeEmail": "ops@example.com"})

        # Failed caddy validate restores prior working dashboard.caddy
        Path(fail_flag).write_text("1", encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            svc.route_core_domain({"domain": "broken.example.com", "acmeEmail": None})
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertIn("vps.example.com {", Path(dash_caddy).read_text(encoding="utf-8"))

        # Conflict with an app domain returns 409
        Path(fail_flag).unlink()
        Path(os.path.join(self.caddy_dir, "blog.caddy")).write_text(
            "blog.example.com {\n\treverse_proxy vpsagent-app-blog:3000\n}\n", encoding="utf-8"
        )
        with self.assertRaises(rb.BridgeRequestError) as ctx2:
            svc.route_core_domain({"domain": "blog.example.com"})
        self.assertEqual(ctx2.exception.status_code, 409)

    def test_tls_check_reports_the_validity_of_a_working_certificate(self) -> None:
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin="/bin/false",
            allow_unauthenticated=True,
        )
        self.addCleanup(svc.close)
        key, cert = (os.path.join(self.tmp, name) for name in ("key.pem", "cert.pem"))
        subprocess.run(
            ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
             "-keyout", key, "-out", cert, "-days", "30", "-subj", "/CN=vps.example.com",
             "-addext", "subjectAltName=DNS:vps.example.com"],
            check=True, capture_output=True,
        )
        server_ctx = rb.ssl.SSLContext(rb.ssl.PROTOCOL_TLS_SERVER)
        server_ctx.load_cert_chain(cert, key)
        listener = socket.create_server(("127.0.0.1", 0))
        listener.settimeout(20)
        self.addCleanup(listener.close)
        connect = socket.create_connection

        def check(trusted: bool) -> dict[str, object]:
            def answer() -> None:
                with contextlib.suppress(OSError):
                    conn, _ = listener.accept()
                    with server_ctx.wrap_socket(conn, server_side=True) as tls:
                        tls.recv(1)

            client_ctx = rb.ssl.create_default_context(cafile=cert if trusted else None)
            thread = threading.Thread(target=answer)
            thread.start()
            with mock.patch.object(rb.ssl, "create_default_context", return_value=client_ctx), mock.patch.object(
                rb.socket, "create_connection", side_effect=lambda _addr, timeout: connect(listener.getsockname(), timeout)
            ):
                result = svc.check_core_tls({"domain": "vps.example.com"})
            thread.join(20)
            return result

        good = check(trusted=True)
        self.assertEqual((good["httpsActive"], good["tlsStatus"], good["tlsError"]), (True, "active", None))
        parse = "%Y-%m-%dT%H:%M:%SZ"
        issued, expires = (time.strptime(str(good[name]), parse) for name in ("issuedAt", "expiresAt"))
        self.assertEqual(calendar.timegm(expires) - calendar.timegm(issued), 30 * 86400)
        bad = check(trusted=False)
        self.assertEqual((bad["httpsActive"], bad["tlsStatus"]), (False, "failed"))
        self.assertNotIn("expiresAt", bad)
        # A certificate without readable dates is not a problem of its own.
        self.assertEqual(rb._certificate_validity({"notAfter": "soon"}), {"issuedAt": None, "expiresAt": None})

    def test_companion_volume_ownership_and_private_permissions(self) -> None:
        from unittest import mock

        app_dir = os.path.join(self.apps_root, "db-app")
        os.makedirs(app_dir, exist_ok=True)
        chown_calls: list[tuple[tuple[int, int], int, int]] = []

        def _dir_identity(st: os.stat_result) -> tuple[int, int]:
            return (st.st_dev, st.st_ino)

        def fake_chown(p: str | int, uid: int, gid: int, *, dir_fd: int | None = None, follow_symlinks: bool = True) -> None:
            # On Linux the bridge chowns through open directory descriptors (os.fwalk), so
            # `p` can be a descriptor instead of a path. Record which directory was targeted
            # either way, so the assertions below hold on both code paths.
            st = os.fstat(p) if isinstance(p, int) else os.stat(p, dir_fd=dir_fd, follow_symlinks=False)
            chown_calls.append((_dir_identity(st), uid, gid))

        with mock.patch.object(os, "geteuid", return_value=0), mock.patch.object(
            os, "chown", side_effect=fake_chown
        ):
            pg_dir = rb._prepare_service_volume_dir(app_dir, "data/postgres", "70:70", "db-app")
            redis_dir = rb._prepare_service_volume_dir(app_dir, "data/redis", "999:999", "db-app")

        self.assertEqual(stat.S_IMODE(os.stat(os.path.join(app_dir, "data")).st_mode), 0o755)
        self.assertEqual(stat.S_IMODE(os.stat(pg_dir).st_mode), 0o700)
        self.assertEqual(stat.S_IMODE(os.stat(redis_dir).st_mode), 0o700)
        self.assertIn((_dir_identity(os.stat(pg_dir)), 70, 70), chown_calls)
        self.assertIn((_dir_identity(os.stat(redis_dir)), 999, 999), chown_calls)

    def test_pinned_git_connect_proxy_enforces_host_and_public_ip(self) -> None:
        import socket as sock_mod

        with rb._PinnedGitConnectProxy("github.com", 443, ["140.82.121.4"], connect_timeout=1.0) as proxy:
            # Connecting to a mismatched host via CONNECT must return 403 Forbidden
            with sock_mod.create_connection(("127.0.0.1", proxy.port), timeout=2.0) as conn:
                conn.sendall(b"CONNECT evil.internal:443 HTTP/1.1\r\nHost: evil.internal:443\r\n\r\n")
                resp = conn.recv(1024).decode("latin-1")
                self.assertIn("403 Forbidden", resp)

        # Even if a private IP were passed, proxy re-asserts public IP at connect time -> 502
        with rb._PinnedGitConnectProxy("rebind.example.com", 443, ["127.0.0.1"], connect_timeout=1.0) as proxy2:
            with sock_mod.create_connection(("127.0.0.1", proxy2.port), timeout=2.0) as conn:
                conn.sendall(b"CONNECT rebind.example.com:443 HTTP/1.1\r\nHost: rebind.example.com:443\r\n\r\n")
                resp = conn.recv(1024).decode("latin-1")
                self.assertIn("502 Bad Gateway", resp)

    def test_compose_context_separates_app_env_and_omits_cli_env_file(self) -> None:
        app_dir = os.path.join(self.apps_root, "iso-app")
        os.makedirs(os.path.join(app_dir, "data"), exist_ok=True)
        Path(os.path.join(app_dir, ".env")).write_text("APP_SLUG='iso-app'\nSECRET='a$b'\n", encoding="utf-8")
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            'services:\n  app:\n    image: "nginx:alpine"\n    env_file:\n      - .env\n    cpus: "0.5"\n    mem_limit: "128m"\n    cap_drop:\n      - ALL\n    security_opt:\n      - no-new-privileges:true\n    networks:\n      - app_net\nnetworks:\n  app_net:\n    driver: bridge\n',
            encoding="utf-8",
        )
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="secret-token-for-unit-test-1234",
        )
        with svc._validated_compose_context(app_dir, "iso-app") as (compose_path, project_dir):
            self.assertNotEqual(project_dir, app_dir)
            self.assertFalse(os.path.exists(os.path.join(project_dir, ".env")))
            self.assertFalse(os.path.exists(os.path.join(project_dir, "app.env")))
            rendered = json.loads(Path(compose_path).read_text(encoding="utf-8"))
            self.assertEqual(rendered["services"]["app"]["environment"]["SECRET"], "a$$b")
            cmd = svc._compose_cmd_base("iso-app", project_dir, compose_path)
            self.assertNotIn("--env-file", cmd)
            self.assertEqual(cmd[cmd.index("--project-directory") + 1], project_dir)

    def test_timeout_message_shows_a_short_budget(self) -> None:
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="secret-token-for-unit-test-1234",
        )
        with self.assertRaises(rb.BridgeRequestError) as caught:
            svc._run_cmd(["sleep", "5"], label="Docker", timeout=0.2)
        self.assertEqual(str(caught.exception), "Docker command timed out after 0.2s.")
        self.assertEqual(rb.format_seconds(120), "120s")

    def test_logs_budget_and_readiness_starting_healthcheck_and_worker(self) -> None:
        # 1. Byte-budgeted logs
        app_dir = os.path.join(self.apps_root, "noisy-app")
        os.makedirs(app_dir, exist_ok=True)
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            'services:\n  app:\n    image: "nginx:alpine"\n    cpus: "0.5"\n    mem_limit: "128m"\n    cap_drop:\n      - ALL\n    security_opt:\n      - no-new-privileges:true\n    networks:\n      - app_net\nnetworks:\n  app_net:\n    driver: bridge\n',
            encoding="utf-8",
        )
        health_state_file = os.path.join(self.tmp, "health-state.txt")
        Path(health_state_file).write_text("starting", encoding="utf-8")
        docker_py = os.path.join(self.tmp, "noisy_docker.py")
        with open(docker_py, "w", encoding="utf-8") as fh:
            fh.write(
                f"""import json, sys
from pathlib import Path
args = sys.argv[1:]
if "logs" in args:
    for i in range(120):
        print(f"line-{{i:04d}}-" + ("x" * 1000))
    sys.exit(0)
if args[:1] == ["ps"]:
    print("cid-noisy")
    sys.exit(0)
if args[:1] == ["inspect"]:
    h = Path({health_state_file!r}).read_text().strip()
    print(json.dumps([{{
        "Id": "1234567890abcdef",
        "Name": "/vpsagent-app-noisy-app",
        "RestartCount": 0,
        "Config": {{"Image": "nginx:alpine"}},
        "State": {{"Status": "running", "Running": True, "ExitCode": 0, "Health": {{"Status": h}}}},
        "HostConfig": {{"CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"], "Privileged": False, "Binds": []}},
        "Mounts": [],
        "NetworkSettings": {{"Networks": {{"vpsagent-noisy-app_app_net": {{"IPAddress": "127.0.0.1"}}}}}},
    }}]))
    sys.exit(0)
sys.exit(0)
"""
            )
        docker_sh = os.path.join(self.tmp, "noisy-docker")
        with open(docker_sh, "w", encoding="utf-8") as fh:
            fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n')
        os.chmod(docker_sh, 0o755)

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            runtime_token="secret-token-for-unit-test-1234",
        )

        log_res = svc.logs({"slug": "noisy-app", "tail": 200})
        self.assertTrue(log_res["truncated"])
        self.assertLessEqual(len(json.dumps(log_res).encode("utf-8")), rb.MAX_LOGS_RESPONSE_BYTES + 256)

        # 2. Readiness must NOT return ready while Docker healthStatus is still "starting"
        with _docker_answers_at_once(svc, docker_py):
            starting_res = svc.check_readiness(
                {"slug": "noisy-app", "internalPort": 8080, "probeHttp": False, "timeoutSeconds": 0.4, "pollIntervalMs": 30}
            )
        self.assertFalse(starting_res["ready"])
        self.assertIn("starting", starting_res["reason"])

        # 3. Once Docker healthStatus transitions to "healthy", non-HTTP worker succeeds with probeHttp=False
        Path(health_state_file).write_text("healthy", encoding="utf-8")
        healthy_worker = svc.check_readiness(
            {"slug": "noisy-app", "internalPort": 8080, "probeHttp": False, "timeoutSeconds": 30, "pollIntervalMs": 20}
        )
        self.assertTrue(healthy_worker["ready"])
        self.assertIsNone(healthy_worker["httpProbe"])

        # 4. Delayed inspection that exceeds timeoutSeconds MUST return ready=False (never ready=True past deadline!),
        # AND a still-starting container preserves its "starting" diagnostic even when the deadline expires mid-inspect.
        from unittest import mock

        def slow_inspect(payload: dict, *, timeout_budget_s: float | None = None, **_kwargs: object) -> dict:
            import time as _t
            _t.sleep(0.14)
            return {
                "slug": "noisy-app",
                "status": "running",
                "containers": [{"healthStatus": "healthy"}],
                "httpProbe": {"attempted": True, "ok": True, "statusCode": 200, "error": None},
            }

        def slow_starting_inspect(payload: dict, *, timeout_budget_s: float | None = None, **_kwargs: object) -> dict:
            import time as _t
            _t.sleep(0.14)
            return {
                "slug": "noisy-app",
                "status": "running",
                "containers": [{"healthStatus": "starting"}],
                "httpProbe": None,
            }

        with mock.patch.object(svc, "inspect_workload", side_effect=slow_inspect):
            overdue = svc.check_readiness(
                {"slug": "noisy-app", "internalPort": 8080, "probeHttp": True, "timeoutSeconds": 0.1, "pollIntervalMs": 20}
            )
            self.assertFalse(overdue["ready"])
            self.assertIn("deadline", overdue["reason"])

        with mock.patch.object(svc, "inspect_workload", side_effect=slow_starting_inspect):
            overdue_starting = svc.check_readiness(
                {"slug": "noisy-app", "internalPort": 8080, "probeHttp": False, "timeoutSeconds": 0.1, "pollIntervalMs": 20}
            )
            self.assertFalse(overdue_starting["ready"])
            self.assertIn("starting", overdue_starting["reason"])

    def test_host_recurring_http_health_minimal_image_and_special_path(self) -> None:
        """
        Minimal/distroless/scratch images have no curl/wget/node/python3/sh inside the container
        and therefore no in-container Docker HEALTHCHECK (`healthStatus == "none"`).
        VPSAgent's host Runtime Bridge performs both startup readiness and recurring HTTP health
        checks directly against the container's private IP (including special paths like `/health(v2)`).
        """
        app_dir = os.path.join(self.apps_root, "mini-http")
        os.makedirs(app_dir, exist_ok=True)
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            'services:\n  app:\n    image: "hashicorp/http-echo:latest"\n    cpus: "0.5"\n    mem_limit: "128m"\n    cap_drop:\n      - ALL\n    security_opt:\n      - no-new-privileges:true\n    networks:\n      - app_net\nnetworks:\n  app_net:\n    driver: bridge\n',
            encoding="utf-8",
        )

        # Live local HTTP server simulating a minimal container with NO in-container tools
        state = {"status": 200, "paths": []}

        class _MinimalAppHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                state["paths"].append(self.path)
                code = state["status"]
                body = b"ok" if code == 200 else b"broken"
                self.send_response(code)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _MinimalAppHandler)
        port = srv.server_address[1]
        t = threading.Thread(target=srv.serve_forever, daemon=True)
        t.start()
        try:
            Path(os.path.join(app_dir, "probe.json")).write_text(
                json.dumps(
                    {
                        "probeHttp": True,
                        "internalPort": port,
                        "probePath": "/health(v2)",
                    }
                ),
                encoding="utf-8",
            )

            docker_py = os.path.join(self.tmp, "mini_docker.py")
            with open(docker_py, "w", encoding="utf-8") as fh:
                fh.write(
                    """import json, sys
args = sys.argv[1:]
if "ps" in args and "--format" in args and "json" in args:
    print(json.dumps([{"State": "running", "Health": "", "ExitCode": 0}]))
    sys.exit(0)
if args[:1] == ["ps"] and any("{{.State}}" in a for a in args):
    print("cid-mini\\tvpsagent-mini-http\\trunning\\tUp 1 minute")
    sys.exit(0)
if args[:1] == ["ps"]:
    print("cid-mini")
    sys.exit(0)
if args[:1] == ["inspect"]:
    # Note: NO State.Health block (container has no in-container HEALTHCHECK)
    print(json.dumps([{
        "Id": "abcdef1234567890",
        "Name": "/vpsagent-app-mini-http",
        "RestartCount": 0,
        "Config": {"Image": "hashicorp/http-echo:latest"},
        "State": {"Status": "running", "Running": True, "ExitCode": 0},
        "HostConfig": {"CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"], "Privileged": False, "Binds": []},
        "Mounts": [],
        "NetworkSettings": {"Networks": {"vpsagent-mini-http_app_net": {"IPAddress": "127.0.0.1"}}},
    }]))
    sys.exit(0)
sys.exit(0)
"""
                )
            docker_sh = os.path.join(self.tmp, "mini-docker")
            with open(docker_sh, "w", encoding="utf-8") as fh:
                fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n')
            os.chmod(docker_sh, 0o755)

            svc = rb.RuntimeService(
                apps_root=self.apps_root,
                caddy_apps_dir=self.caddy_dir,
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                runtime_token="secret-token-for-unit-test-1234",
                health_retries=3,
            )

            # 1. Startup readiness succeeds for minimal image with special path `/health(v2)`
            ready = svc.check_readiness(
                {
                    "slug": "mini-http",
                    "internalPort": port,
                    "probeHttp": True,
                    "probePath": "/health(v2)",
                    "timeoutSeconds": 30,
                    "pollIntervalMs": 20,
                }
            )
            self.assertTrue(ready["ready"])
            self.assertEqual(ready["httpProbe"]["statusCode"], 200)
            self.assertIn("/health(v2)", state["paths"])

            inspected_ok = svc.inspect_workload(
                {
                    "slug": "mini-http",
                    "internalPort": port,
                    "probeHttp": True,
                    "probePath": "/health(v2)",
                }
            )
            self.assertEqual(inspected_ok["status"], "running")
            self.assertEqual(inspected_ok["containers"][0]["healthStatus"], "none")
            self.assertEqual(inspected_ok["hostHttpHealth"]["status"], "healthy")
            self.assertIn("/health(v2)", inspected_ok["hostHttpHealth"]["lastOutput"])

            # 2. Recurring host health monitor detects 3 consecutive HTTP 500s -> marks unhealthy/error
            state["status"] = 500
            r1 = svc.run_recurring_health_check_once("mini-http")
            r2 = svc.run_recurring_health_check_once("mini-http")
            self.assertEqual(r1["consecutiveFailures"], 1)
            self.assertEqual(r2["consecutiveFailures"], 2)
            self.assertEqual(svc.statuses({"slugs": ["mini-http"]})["statuses"]["mini-http"], "running")

            r3 = svc.run_recurring_health_check_once("mini-http")
            self.assertEqual(r3["status"], "unhealthy")
            self.assertEqual(r3["consecutiveFailures"], 3)
            self.assertEqual(svc.statuses({"slugs": ["mini-http"]})["statuses"]["mini-http"], "error")

            inspected_bad = svc.inspect_workload(
                {
                    "slug": "mini-http",
                    "internalPort": port,
                    "probeHttp": False,
                }
            )
            self.assertEqual(inspected_bad["status"], "error")
            self.assertEqual(inspected_bad["containers"][0]["healthStatus"], "none")
            self.assertEqual(inspected_bad["hostHttpHealth"]["status"], "unhealthy")

            # 3. Initial deploy readiness of a broken minimal image returning 500 NEVER falsely succeeds
            with _docker_answers_at_once(svc, docker_py):
                broken_ready = svc.check_readiness(
                    {
                        "slug": "mini-http",
                        "internalPort": port,
                        "probeHttp": True,
                        "probePath": "/health(v2)",
                        "timeoutSeconds": 0.4,
                        "pollIntervalMs": 30,
                    }
                )
            self.assertFalse(broken_ready["ready"])
            self.assertIn("500", broken_ready["reason"])

            # 4. Once HTTP 200 returns, recurring host check recovers status to running/healthy
            state["status"] = 200
            r_ok = svc.run_recurring_health_check_once("mini-http")
            self.assertEqual(r_ok["status"], "healthy")
            self.assertEqual(r_ok["consecutiveFailures"], 0)
            self.assertEqual(svc.statuses({"slugs": ["mini-http"]})["statuses"]["mini-http"], "running")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_docker_healthy_vs_host_http_three_failures_and_recovery(self) -> None:
        """
        When an image has its own Docker liveness check reporting 'healthy' while
        VPSAgent's host HTTP check fails 3 times, both `/v1/apps/statuses` (Apps list)
        and `/v1/apps/inspect` (Safety Check) must agree on overall status='error',
        while reporting Docker liveness ('healthy') separately from host HTTP health
        ('unhealthy'), and both must recover together when HTTP 200 returns.
        """
        app_dir = os.path.join(self.apps_root, "dual-check")
        os.makedirs(app_dir, exist_ok=True)
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            'services:\n  app:\n    image: "nginx:alpine"\n    cpus: "0.5"\n    mem_limit: "128m"\n    cap_drop:\n      - ALL\n    security_opt:\n      - no-new-privileges:true\n    networks:\n      - app_net\nnetworks:\n  app_net:\n    driver: bridge\n',
            encoding="utf-8",
        )

        http_state = {"status": 200}

        class _DualHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                code = http_state["status"]
                body = b"ok" if code == 200 else b"fail"
                self.send_response(code)
                self.send_header("Content-Type", "text/plain")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _DualHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            Path(os.path.join(app_dir, "probe.json")).write_text(
                json.dumps(
                    {
                        "probeHttp": True,
                        "internalPort": port,
                        "probePath": "/health(v2)",
                    }
                ),
                encoding="utf-8",
            )

            docker_py = os.path.join(self.tmp, "dual_docker.py")
            with open(docker_py, "w", encoding="utf-8") as fh:
                fh.write(
                    """import json, sys
args = sys.argv[1:]
if "ps" in args and "--format" in args and "json" in args:
    print(json.dumps([{"State": "running", "Health": "healthy", "ExitCode": 0}]))
    sys.exit(0)
if args[:1] == ["ps"] and any("{{.State}}" in a for a in args):
    print("cid-dual\\tvpsagent-dual-check\\trunning\\tUp 1 minute (healthy)")
    sys.exit(0)
if args[:1] == ["ps"]:
    print("cid-dual")
    sys.exit(0)
if args[:1] == ["inspect"]:
    print(json.dumps([{
        "Id": "fedcba0987654321",
        "Name": "/vpsagent-app-dual-check",
        "RestartCount": 0,
        "Config": {"Image": "nginx:alpine"},
        "State": {"Status": "running", "Running": True, "ExitCode": 0, "Health": {"Status": "healthy"}},
        "HostConfig": {"CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"], "Privileged": False, "Binds": []},
        "Mounts": [],
        "NetworkSettings": {"Networks": {"vpsagent-dual-check_app_net": {"IPAddress": "127.0.0.1"}}},
    }]))
    sys.exit(0)
sys.exit(0)
"""
                )
            docker_sh = os.path.join(self.tmp, "dual-docker")
            with open(docker_sh, "w", encoding="utf-8") as fh:
                fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n')
            os.chmod(docker_sh, 0o755)

            svc = rb.RuntimeService(
                apps_root=self.apps_root,
                caddy_apps_dir=self.caddy_dir,
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                runtime_token="secret-token-for-unit-test-1234",
                health_retries=3,
            )

            # Healthy start: both Docker liveness and host HTTP agree on running/healthy
            ready = svc.check_readiness(
                {
                    "slug": "dual-check",
                    "internalPort": port,
                    "probeHttp": True,
                    "probePath": "/health(v2)",
                    "timeoutSeconds": 2.0,
                    "pollIntervalMs": 20,
                }
            )
            self.assertTrue(ready["ready"])
            self.assertEqual(svc.statuses({"slugs": ["dual-check"]})["statuses"]["dual-check"], "running")
            ins_ok = svc.inspect_workload(
                {"slug": "dual-check", "internalPort": port, "probeHttp": True, "probePath": "/health(v2)"}
            )
            self.assertEqual(ins_ok["status"], "running")
            self.assertEqual(ins_ok["containers"][0]["healthStatus"], "healthy")
            self.assertEqual(ins_ok["hostHttpHealth"]["status"], "healthy")
            self.assertEqual(ins_ok["httpProbe"]["statusCode"], 200)

            # Fail host HTTP 3 times while Docker liveness stays 'healthy'
            http_state["status"] = 500
            svc.run_recurring_health_check_once("dual-check")
            svc.run_recurring_health_check_once("dual-check")
            self.assertEqual(svc.statuses({"slugs": ["dual-check"]})["statuses"]["dual-check"], "running")
            svc.run_recurring_health_check_once("dual-check")

            # Both Apps list (`statuses`) and Safety Check (`inspect_workload`) MUST report 'error'
            list_status = svc.statuses({"slugs": ["dual-check"]})["statuses"]["dual-check"]
            ins_fail = svc.inspect_workload(
                {"slug": "dual-check", "internalPort": port, "probeHttp": True, "probePath": "/health(v2)"}
            )
            self.assertEqual(list_status, "error")
            self.assertEqual(ins_fail["status"], "error")
            # Docker liveness and host HTTP health remain reported separately
            self.assertEqual(ins_fail["containers"][0]["healthStatus"], "healthy")
            self.assertEqual(ins_fail["hostHttpHealth"]["status"], "unhealthy")
            self.assertEqual(ins_fail["hostHttpHealth"]["consecutiveFailures"], 3)
            self.assertEqual(ins_fail["httpProbe"]["statusCode"], 500)

            # Recover to HTTP 200: both Apps list and Safety Check recover together
            http_state["status"] = 200
            svc.run_recurring_health_check_once("dual-check")
            list_recovered = svc.statuses({"slugs": ["dual-check"]})["statuses"]["dual-check"]
            ins_recovered = svc.inspect_workload(
                {"slug": "dual-check", "internalPort": port, "probeHttp": True, "probePath": "/health(v2)"}
            )
            self.assertEqual(list_recovered, "running")
            self.assertEqual(ins_recovered["status"], "running")
            self.assertEqual(ins_recovered["containers"][0]["healthStatus"], "healthy")
            self.assertEqual(ins_recovered["hostHttpHealth"]["status"], "healthy")
            self.assertEqual(ins_recovered["hostHttpHealth"]["consecutiveFailures"], 0)
            self.assertEqual(ins_recovered["httpProbe"]["statusCode"], 200)

            # Before first monitor pass (e.g. right after bridge restart), a live HTTP 500
            # must NOT be counted as a monitor failure: hostHttpHealth stays starting with 0 failures.
            svc._clear_host_health("dual-check")
            http_state["status"] = 500
            ins_before_first_pass = svc.inspect_workload(
                {"slug": "dual-check", "internalPort": port, "probeHttp": True, "probePath": "/health(v2)"}
            )
            self.assertEqual(ins_before_first_pass["status"], "running")
            self.assertEqual(ins_before_first_pass["httpProbe"]["statusCode"], 500)
            self.assertFalse(ins_before_first_pass["httpProbe"]["ok"])
            self.assertEqual(ins_before_first_pass["hostHttpHealth"]["status"], "starting")
            self.assertEqual(ins_before_first_pass["hostHttpHealth"]["consecutiveFailures"], 0)
            self.assertIsNone(ins_before_first_pass["hostHttpHealth"]["lastOutput"])

            # When monitoring is disabled in probe.json (`probeHttp: false`), hostHttpHealth is None.
            Path(os.path.join(app_dir, "probe.json")).write_text(
                json.dumps({"probeHttp": False, "internalPort": port, "probePath": "/health(v2)"}),
                encoding="utf-8",
            )
            ins_disabled = svc.inspect_workload(
                {"slug": "dual-check", "internalPort": port, "probeHttp": False}
            )
            self.assertEqual(ins_disabled["status"], "running")
            self.assertIsNone(ins_disabled["hostHttpHealth"])
            self.assertIsNone(ins_disabled["httpProbe"])
        finally:
            srv.shutdown()
            srv.server_close()

    def test_inspect_and_auto_detect_build_without_dockerfile_and_failure_logs(self) -> None:
        # 1. Next.js repo with .env.example (no Dockerfile) -> auto-detected port 3000, postgres hint, key-only env extraction
        next_dir = tempfile.mkdtemp(dir=self.tmp)
        docker_seen_file = os.path.join(next_dir, "captured-dockerfile.txt")
        git_py = os.path.join(next_dir, "fake_git.py")
        Path(git_py).write_text(
            """import json, os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    with open(os.path.join(dst, "package.json"), "w", encoding="utf-8") as fh:
        json.dump({
            "name": "cool-next-app",
            "dependencies": {"next": "15.0.0", "react": "19.0.0", "pg": "8.13.0"},
            "scripts": {"build": "next build", "start": "next start"}
        }, fh)
    with open(os.path.join(dst, "pnpm-lock.yaml"), "w", encoding="utf-8") as fh:
        fh.write("lockfileVersion: '9.0'\\n")
    with open(os.path.join(dst, ".env.example"), "w", encoding="utf-8") as fh:
        fh.write("OPENAI_API_KEY=sk-example-never-return-value\\nDATABASE_URL=postgres://x\\nPUBLIC_TITLE=Hello\\n")
    sys.exit(0)
if "rev-parse" in args:
    if "--abbrev-ref" in args:
        print("main")
    else:
        print("deadbeefcafebabe1234567890abcdef12345678")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        git_sh = os.path.join(next_dir, "fake-git")
        Path(git_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n', encoding="utf-8")
        os.chmod(git_sh, 0o755)

        docker_py = os.path.join(next_dir, "fake_docker.py")
        Path(docker_py).write_text(
            f"""import os, sys
args = sys.argv[1:]
if args[:1] == ["build"] and "-f" in args:
    df_path = args[args.index("-f") + 1]
    with open(df_path, "r", encoding="utf-8") as src:
        content = src.read()
    with open({docker_seen_file!r}, "w", encoding="utf-8") as out:
        out.write(content)
    print("Step 1/4 : FROM node:22-alpine")
    print("Successfully built auto-next")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        docker_sh = os.path.join(next_dir, "fake-docker")
        Path(docker_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n', encoding="utf-8")
        os.chmod(docker_sh, 0o755)

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )

        inspected = svc.inspect_git({"gitRepoUrl": "https://github.com/acme/my-next-app"})
        self.assertEqual(inspected["detectedRuntime"], "nextjs")
        self.assertFalse(inspected["hasDockerfile"])
        self.assertEqual(inspected["suggestedPort"], 3000)
        self.assertEqual(inspected["suggestedSlug"], "my-next-app")
        self.assertIn("postgres", inspected["suggestedCompanions"])
        env_keys = [item["key"] for item in inspected["envExampleKeys"]]
        self.assertEqual(env_keys, ["OPENAI_API_KEY", "DATABASE_URL", "PUBLIC_TITLE"])
        self.assertNotIn("sk-example-never-return-value", json.dumps(inspected))

        built = svc.build_git(
            {
                "slug": "my-next-app",
                "gitRepoUrl": "https://github.com/acme/my-next-app",
                "dockerfilePath": "auto",
            }
        )
        self.assertTrue(built["ok"])
        self.assertTrue(built["usedAutoDockerfile"])
        self.assertEqual(built["detectedRuntime"], "nextjs")
        self.assertEqual(built["suggestedPort"], 3000)
        self.assertIn("OPENAI_API_KEY", built["envExampleKeys"])
        generated_df = Path(docker_seen_file).read_text(encoding="utf-8")
        self.assertIn("USER node", generated_df)
        self.assertIn("pnpm", generated_df)

        # 2. Failed Docker build preserves redacted buildLogTail on BridgeRequestError
        fail_docker_py = os.path.join(next_dir, "fail_docker.py")
        Path(fail_docker_py).write_text(
            """import sys
print("Step 1/2 : RUN npm run build")
sys.stderr.write("ERROR: failed with API_KEY=sk-never-leak-build-err-12345\\n")
sys.exit(1)
""",
            encoding="utf-8",
        )
        fail_docker_sh = os.path.join(next_dir, "fail-docker")
        Path(fail_docker_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{fail_docker_py}" "$@"\n', encoding="utf-8")
        os.chmod(fail_docker_sh, 0o755)
        svc_fail = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=fail_docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            svc_fail.build_git(
                {
                    "slug": "my-next-app",
                    "gitRepoUrl": "https://github.com/acme/my-next-app",
                    "dockerfilePath": "auto",
                }
            )
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertTrue(len(ctx.exception.build_log_tail) >= 1)
        joined_tail = "\n".join(ctx.exception.build_log_tail)
        self.assertNotIn("sk-never-leak-build-err-12345", joined_tail)
        self.assertIn("[REDACTED]", joined_tail)

    def test_vps_manager_host_exec_files_and_protections(self) -> None:
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            allow_unauthenticated=True,
            enable_host_admin=True,
            allowed_file_roots=[self.apps_root],
        )

        # 1. host_exec runs commands and redacts secrets in stdout
        res = svc.host_exec(
            {
                "command": "echo 'hello-vps' && echo 'API_KEY=sk-live-secret-1234567890'",
                "cwd": self.tmp,
                "timeoutSeconds": 10,
            }
        )
        self.assertEqual(res["exitCode"], 0)
        self.assertIn("hello-vps", res["stdout"])
        self.assertNotIn("sk-live-secret-1234567890", res["stdout"])

        # 1b. Noisy command output is bounded while streaming (not buffered unbounded)
        noisy = svc.host_exec(
            {
                "command": "python3 -c \"print('A' * 120000)\"",
                "timeoutSeconds": 10,
            }
        )
        self.assertEqual(noisy["exitCode"], 0)
        self.assertTrue(noisy["truncated"])
        self.assertLessEqual(len(noisy["stdout"].encode("utf-8")), rb.MAX_COMMAND_OUTPUT_BYTES + 128)

        # 1c. Timeout kills the subprocess group and returns 504
        with self.assertRaises(rb.BridgeRequestError) as ctx_to:
            svc.host_exec({"command": "sleep 30", "timeoutSeconds": 1})
        self.assertEqual(ctx_to.exception.status_code, 504)

        # 2. write_file -> list_files -> read_file -> delete_file lifecycle inside allowed root
        nested_file = os.path.join(self.apps_root, "managed", "notes.txt")
        written = svc.write_file(
            {
                "path": nested_file,
                "content": "line1\nline2\nTOKEN=vpsmcp_secret1234567890123456\n",
                "createDirs": True,
            }
        )
        self.assertTrue(written["ok"])
        self.assertGreater(written["bytesWritten"], 0)

        listed = svc.list_files({"path": os.path.join(self.apps_root, "managed")})
        self.assertEqual(len(listed["entries"]), 1)
        self.assertEqual(listed["entries"][0]["name"], "notes.txt")

        read_back = svc.read_file({"path": nested_file, "startLine": 1, "endLine": 3})
        self.assertIn("line1", read_back["content"])
        self.assertNotIn("vpsmcp_secret1234567890123456", read_back["content"])

        # 2b. Large disposable file (> MAX_READ_SCAN_BYTES) is capped before reading whole file
        big_file = os.path.join(self.apps_root, "managed", "big.log")
        Path(big_file).write_text("X" * (rb.MAX_READ_SCAN_BYTES + 4096), encoding="utf-8")
        big_read = svc.read_file({"path": big_file})
        self.assertTrue(big_read["truncated"])

        deleted = svc.delete_file({"path": nested_file})
        self.assertTrue(deleted["ok"])
        self.assertEqual(deleted["deletedType"], "file")
        self.assertFalse(os.path.exists(nested_file))

        # 3. Allowlist blocks paths outside allowed roots and symlinks escaping allowed roots
        outside_file = os.path.join(self.tmp, "outside.txt")
        Path(outside_file).write_text("outside", encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError) as ctx_out:
            svc.read_file({"path": outside_file})
        self.assertEqual(ctx_out.exception.status_code, 403)

        escape_link = os.path.join(self.apps_root, "managed", "escape-link")
        os.symlink(outside_file, escape_link)
        with self.assertRaises(rb.BridgeRequestError) as ctx_link:
            svc.read_file({"path": escape_link})
        self.assertEqual(ctx_link.exception.status_code, 403)

        # 4. Secret files (.env, *.key, registry.db) are blocked, including inside recursive delete
        secret_dir = os.path.join(self.apps_root, "has-secret")
        os.makedirs(secret_dir, exist_ok=True)
        secret_env = os.path.join(secret_dir, ".env")
        Path(secret_env).write_text("SECRET=123\n", encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError) as ctx_read:
            svc.read_file({"path": secret_env})
        self.assertEqual(ctx_read.exception.status_code, 403)

        reg_db = os.path.join(self.apps_root, "registry.db")
        Path(reg_db).write_text("sqlite", encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError) as ctx_db:
            svc.read_file({"path": reg_db})
        self.assertEqual(ctx_db.exception.status_code, 403)

        with self.assertRaises(rb.BridgeRequestError) as ctx_rec:
            svc.delete_file({"path": secret_dir, "recursive": True})
        self.assertEqual(ctx_rec.exception.status_code, 403)

        with self.assertRaises(rb.BridgeRequestError) as ctx_write:
            svc.write_file({"path": os.path.join(self.apps_root, "server.key"), "content": "nope"})
        self.assertEqual(ctx_write.exception.status_code, 403)

        # 5. Protected system paths and allowlist roots cannot be deleted
        with self.assertRaises(rb.BridgeRequestError) as ctx_del:
            svc.delete_file({"path": "/", "recursive": True})
        self.assertEqual(ctx_del.exception.status_code, 403)
        with self.assertRaises(rb.BridgeRequestError) as ctx_root:
            svc.delete_file({"path": self.apps_root, "recursive": True})
        self.assertEqual(ctx_root.exception.status_code, 403)

        # 6. Protected vpsagent-runtime service cannot be stopped or disabled
        with self.assertRaises(rb.BridgeRequestError) as ctx_svc:
            svc.manage_service({"service": "vpsagent-runtime.service", "action": "stop"})
        self.assertEqual(ctx_svc.exception.status_code, 403)

        # 7. exec_in_app timeout stops the command INSIDE the container (delayed marker never appears)
        app_slug = "timeout-exec-app"
        app_dir = os.path.join(self.apps_root, app_slug)
        os.makedirs(app_dir, exist_ok=True)
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            (
                "services:\n"
                "  app:\n"
                "    image: alpine:3.20\n"
                f"    container_name: vpsagent-app-{app_slug}\n"
                "    cap_drop:\n"
                "      - ALL\n"
                "    security_opt:\n"
                "      - no-new-privileges:true\n"
                "    mem_limit: 256m\n"
                "    cpus: '0.5'\n"
                "    networks:\n"
                "      - app_net\n"
                "networks:\n"
                "  app_net:\n"
                "    driver: bridge\n"
            ),
            encoding="utf-8",
        )
        exec_docker_py = os.path.join(self.tmp, "exec_docker.py")
        Path(exec_docker_py).write_text(
            """import subprocess, sys
args = sys.argv[1:]
if "exec" in args:
    idx = args.index("exec")
    # Forward everything after `-T <service>` directly to local sh to simulate in-container exec
    inner = args[idx + 3:]
    proc = subprocess.run(inner)
    sys.exit(proc.returncode)
sys.exit(0)
""",
            encoding="utf-8",
        )
        exec_docker_sh = os.path.join(self.tmp, "exec-docker")
        Path(exec_docker_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{exec_docker_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(exec_docker_sh, 0o755)
        svc_exec = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=exec_docker_sh,
            allow_unauthenticated=True,
            allowed_file_roots=[self.apps_root],
        )
        # 7a. Ordinary `exit 124` is NOT misreported as a timeout
        res_124 = svc_exec.exec_in_app(
            {"slug": app_slug, "command": "exit 124", "timeoutSeconds": 5}
        )
        self.assertEqual(res_124["exitCode"], 124)

        # 7b. exec_in_app timeout stops the ENTIRE command tree (parent + spawned child)
        parent_marker = os.path.join(self.apps_root, "parent-never.marker")
        child_marker = os.path.join(self.apps_root, "child-never.marker")
        with self.assertRaises(rb.BridgeRequestError) as ctx_exec_to:
            svc_exec.exec_in_app(
                {
                    "slug": app_slug,
                    "command": f"(sleep 2 && touch {child_marker}) & sleep 2 && touch {parent_marker}",
                    "timeoutSeconds": 1,
                }
            )
        self.assertEqual(ctx_exec_to.exception.status_code, 504)
        # Wait past both delayed sleeps and verify NEITHER parent nor child wrote its marker
        time.sleep(2.4)
        self.assertFalse(os.path.exists(parent_marker))
        self.assertFalse(os.path.exists(child_marker))

    # -- Scheduled tasks (exec_task) ------------------------------------------

    def _task_service(self, slug: str = "task-app") -> tuple[Any, str]:
        """A service whose fake Docker runs `docker exec` commands in a local shell."""
        os.makedirs(os.path.join(self.apps_root, slug), exist_ok=True)
        state_path = os.path.join(self.tmp, "task-container.json")
        self._write_task_container(state_path, slug)
        fake_py = os.path.join(self.tmp, "task_docker.py")
        Path(fake_py).write_text(
            """import os, subprocess, sys
args = sys.argv[1:]
state = os.environ.get("TASK_STATE") or os.path.join(os.path.dirname(__file__), "task-container.json")
if args[0] == "inspect":
    if not os.path.exists(state):
        sys.stderr.write("No such container")
        sys.exit(1)
    print(open(state).read())
    sys.exit(0)
if args[0] == "exec":
    sys.exit(subprocess.run(args[2:]).returncode)
sys.exit(9)
""",
            encoding="utf-8",
        )
        fake = os.path.join(self.tmp, "task-docker")
        Path(fake).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{fake_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(fake, 0o755)
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=fake,
            allow_unauthenticated=True,
            allowed_file_roots=[self.apps_root],
        )
        return svc, state_path

    def _write_task_container(
        self,
        state_path: str,
        slug: str,
        *,
        container_id: str = "abc123",
        running: bool = True,
        project: str | None = None,
    ) -> None:
        Path(state_path).write_text(
            json.dumps(
                [
                    {
                        "Id": container_id,
                        "State": {
                            "Running": running,
                            "Paused": False,
                            "Restarting": False,
                            "StartedAt": "2026-12-23T10:00:00Z",
                        },
                        "Config": {
                            "Labels": {
                                "com.docker.compose.project": project
                                or f"vpsagent-{slug}"
                            }
                        },
                    }
                ]
            ),
            encoding="utf-8",
        )

    def test_exec_task_returns_result_and_keeps_the_end_of_the_output(self) -> None:
        svc, _ = self._task_service()
        ok = svc.exec_task(
            {
                "slug": "task-app",
                "command": "echo done; echo note >&2",
                "timeoutSeconds": 20,
            }
        )
        self.assertEqual(
            (ok["exitCode"], ok["stdout"], ok["stderr"]), (0, "done\n", "note\n")
        )
        self.assertFalse(ok["timedOut"] or ok["containerChanged"] or ok["truncated"])

        long_output = svc.exec_task(
            {
                "slug": "task-app",
                "command": "i=0; while [ $i -lt 9000 ]; do echo line-$i; i=$((i+1)); done; exit 3",
                "timeoutSeconds": 20,
            }
        )
        self.assertEqual(long_output["exitCode"], 3)
        self.assertTrue(long_output["truncated"])
        self.assertTrue(long_output["stdout"].endswith("line-8999\n"))
        self.assertLessEqual(len(long_output["stdout"]), rb.MAX_TASK_OUTPUT_BYTES)
        self.assertFalse(long_output["containerChanged"])

    def test_exec_task_redacts_and_never_shows_half_a_secret(self) -> None:
        svc, _ = self._task_service()
        res = svc.exec_task(
            {
                "slug": "task-app",
                "command": "echo API_TOKEN=supersecretvalue123",
                "timeoutSeconds": 20,
            }
        )
        self.assertNotIn("supersecretvalue123", res["stdout"])
        self.assertIn("[REDACTED]", res["stdout"])

        tail = rb.RuntimeService._redacted_tail
        text, was_cut = tail(b"rsecretvalue123\nnext line\n", True)
        self.assertEqual((text, was_cut), ("next line\n", True))
        text, _ = tail(
            b"cut\nMIIabc\n-----END RSA PRIVATE KEY-----\nafter\n", True
        )
        self.assertEqual(text, "[REDACTED_PRIVATE_KEY]\nafter\n")
        text, _ = tail(b"before\n-----BEGIN PRIVATE KEY-----\nMIIabc", False)
        self.assertEqual(text, "before\n[REDACTED_PRIVATE_KEY]")

    def test_exec_task_stops_at_the_time_limit_and_leaves_nothing_behind(self) -> None:
        svc, _ = self._task_service()
        marker = os.path.join(self.apps_root, "late.marker")
        res = svc.exec_task(
            {
                "slug": "task-app",
                "command": f"echo started; (sleep 3; touch {marker}) & sleep 30",
                "timeoutSeconds": 1,
            }
        )
        self.assertTrue(res["timedOut"])
        self.assertEqual(res["stdout"], "started\n")
        self.assertNotIn("VPSAGENT_TASK_TIMEOUT", res["stderr"])

        # A command that ends early takes its background work and the watcher's sleep along.
        limit = 1234
        started = time.monotonic()
        res = svc.exec_task(
            {
                "slug": "task-app",
                "command": f"(sleep 3; touch {marker}) & echo ok",
                "timeoutSeconds": limit,
            }
        )
        self.assertEqual((res["exitCode"], res["stdout"]), (0, "ok\n"))
        self.assertLess(time.monotonic() - started, 2)
        time.sleep(0.2)
        running = subprocess.run(
            ["pgrep", "-f", f"^sleep {limit}$"], capture_output=True, text=True
        )
        self.assertEqual(running.stdout, "")
        time.sleep(3)
        self.assertFalse(os.path.exists(marker))

    def test_exec_task_ordinary_exit_codes_are_not_timeouts(self) -> None:
        svc, _ = self._task_service()
        for code in (124, 143):
            res = svc.exec_task(
                {"slug": "task-app", "command": f"exit {code}", "timeoutSeconds": 20}
            )
            self.assertEqual((res["exitCode"], res["timedOut"]), (code, False))

    def test_exec_task_refuses_stopped_missing_and_foreign_containers(self) -> None:
        svc, state = self._task_service()
        call = {"slug": "task-app", "command": "true", "timeoutSeconds": 5}

        def status(payload: dict[str, Any]) -> int:
            with self.assertRaises(rb.BridgeRequestError) as ctx:
                svc.exec_task(payload)
            return ctx.exception.status_code

        self._write_task_container(state, "task-app", running=False)
        self.assertEqual(status(call), 409)
        self._write_task_container(state, "task-app", project="someone-else")
        self.assertEqual(status(call), 409)
        os.unlink(state)
        self.assertEqual(status(call), 409)
        for bad in (
            {"timeoutSeconds": 1801},
            {"timeoutSeconds": 0},
            {"timeoutSeconds": True},
            {"timeoutSeconds": "5"},
            {"command": " "},
            {"command": "a\x00b"},
            {"slug": "../etc"},
        ):
            self.assertEqual(status({**call, **bad}), 400, bad)

    def test_exec_task_does_not_hold_the_app_lock_and_notices_a_new_container(self) -> None:
        svc, state = self._task_service()
        flag = os.path.join(self.apps_root, "go.flag")
        results: list[dict[str, Any]] = []
        worker = threading.Thread(
            target=lambda: results.append(
                svc.exec_task(
                    {
                        "slug": "task-app",
                        "command": f"while [ ! -e {flag} ]; do sleep 0.05; done; exit 137",
                        "timeoutSeconds": 20,
                    }
                )
            )
        )
        worker.start()
        time.sleep(0.4)
        # A build takes the app lock at once although the task is still running.
        started = time.monotonic()
        with svc._lock_for("task-app"):
            self.assertLess(time.monotonic() - started, 0.5)
            self._write_task_container(state, "task-app", container_id="def456")
            Path(flag).write_text("", encoding="utf-8")
            worker.join(timeout=10)
        self.assertEqual(results[0]["exitCode"], 137)
        self.assertTrue(results[0]["containerChanged"])

    def test_exec_task_says_busy_during_a_build_and_when_slots_are_full(self) -> None:
        svc, _ = self._task_service()
        call = {"slug": "task-app", "command": "true", "timeoutSeconds": 5}
        with svc._lock_for("task-app"):
            with self.assertRaises(rb.BridgeRequestError) as ctx:
                with svc._brief_lock_for("task-app", 0.05):
                    pass
        self.assertEqual(ctx.exception.status_code, 423)
        self.assertEqual(svc._slug_locks, {})
        for _slot in range(rb.MAX_TASKS_AT_ONCE):
            svc._task_slots.acquire()
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            svc.exec_task(call)
        self.assertEqual(ctx.exception.status_code, 423)
        for _slot in range(rb.MAX_TASKS_AT_ONCE):
            svc._task_slots.release()
        # Every way out gives its slot back.
        for _again in range(rb.MAX_TASKS_AT_ONCE + 1):
            self.assertEqual(svc.exec_task(call)["exitCode"], 0)

    def test_core_update_check_and_apply_and_dirty_guard(self) -> None:
        import subprocess

        remote_dir = os.path.join(self.tmp, "remote.git")
        work_dir = os.path.join(self.tmp, "upstream-work")
        clone_dir = os.path.join(self.tmp, "vpsagent-clone")
        vpsagent_root = os.path.join(self.tmp, "vpsagent-root")
        os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
        os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
        os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
        Path(os.path.join(vpsagent_root, ".env")).write_text(
            "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n",
            encoding="utf-8",
        )

        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(["git", "init", "--bare", remote_dir], check=True, env=git_env)
        subprocess.run(["git", "clone", remote_dir, work_dir], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "checkout", "-b", "main"], check=True, env=git_env)
        os.makedirs(os.path.join(work_dir, "bootstrap", "caddy", "apps.d"), exist_ok=True)
        Path(os.path.join(work_dir, "package.json")).write_text(
            json.dumps({"name": "vpsagent", "version": "2.0.0-alpha.1"}),
            encoding="utf-8",
        )
        Path(os.path.join(work_dir, "bootstrap", "docker-compose.core.yml")).write_text(
            "services:\n  vpsagent-core:\n    image: vpsagent/core:local\n",
            encoding="utf-8",
        )
        Path(os.path.join(work_dir, "bootstrap", "Caddyfile")).write_text(
            "# v1\n", encoding="utf-8"
        )
        Path(os.path.join(work_dir, "bootstrap", "caddy", "apps.d", "00-default.caddy")).write_text(
            "# default\n", encoding="utf-8"
        )
        Path(os.path.join(work_dir, "bootstrap", "runtime-bridge.py")).write_text(
            "# bridge v1\n", encoding="utf-8"
        )
        subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "commit", "-m", "initial release"], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "push", "-u", "origin", "main"], check=True, env=git_env)
        subprocess.run(
            ["git", "--git-dir", remote_dir, "symbolic-ref", "HEAD", "refs/heads/main"],
            check=True,
            env=git_env,
        )

        # Clone initial revision as server's VPSAGENT_REPO_DIR
        subprocess.run(["git", "clone", "--branch", "main", remote_dir, clone_dir], check=True, env=git_env)
        Path(os.path.join(vpsagent_root, "runtime-bridge.py")).write_text(
            "# bridge v1\n", encoding="utf-8"
        )
        Path(os.path.join(vpsagent_root, "Caddyfile")).write_text(
            "# v1\n", encoding="utf-8"
        )
        Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text(
            "services:\n  vpsagent-core:\n    image: vpsagent/core:local\n",
            encoding="utf-8",
        )
        # Seed a live per-app route for slug "00-default" to ensure updates never overwrite it
        app_default_route = os.path.join(vpsagent_root, "caddy", "apps.d", "00-default.caddy")
        Path(app_default_route).write_text(
            "default.example.com {\n  reverse_proxy vpsagent-app-00-default:8080\n}\n",
            encoding="utf-8",
        )

        # Push a newer commit to remote (changing Caddyfile & docker-compose.core.yml too)
        Path(os.path.join(work_dir, "package.json")).write_text(
            json.dumps({"name": "vpsagent", "version": "2.0.0-alpha.2"}),
            encoding="utf-8",
        )
        Path(os.path.join(work_dir, "bootstrap", "Caddyfile")).write_text(
            "# v2\n", encoding="utf-8"
        )
        Path(os.path.join(work_dir, "bootstrap", "docker-compose.core.yml")).write_text(
            "services:\n  vpsagent-core:\n    image: vpsagent/core:v2\n",
            encoding="utf-8",
        )
        Path(os.path.join(work_dir, "bootstrap", "runtime-bridge.py")).write_text(
            "# bridge v2\n", encoding="utf-8"
        )
        subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
        subprocess.run(
            ["git", "-C", work_dir, "commit", "-m", "feat: add self-update v2"],
            check=True,
            env=git_env,
        )
        subprocess.run(["git", "-C", work_dir, "push", "origin", "main"], check=True, env=git_env)

        docker_log = os.path.join(self.tmp, "docker-calls.log")
        docker_fail_flag = os.path.join(self.tmp, "docker-fail.flag")
        docker_dirty_edit_flag = os.path.join(self.tmp, "docker-dirty-edit.flag")
        docker_installed_cfg_edit_flag = os.path.join(self.tmp, "docker-installed-cfg-edit.flag")
        systemctl_log = os.path.join(self.tmp, "systemctl-calls.log")

        fake_docker_py = os.path.join(self.tmp, "update_fake_docker.py")
        Path(fake_docker_py).write_text(
            f"""import os, sys
with open({docker_log!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(sys.argv[1:]) + "\\n")
if os.path.exists({docker_installed_cfg_edit_flag!r}):
    with open({os.path.join(vpsagent_root, "Caddyfile")!r}, "w", encoding="utf-8") as ef:
        ef.write("# owner live caddy edit\\n")
    sys.stderr.write("simulated build fail after live caddy edit\\n")
    sys.exit(1)
if os.path.exists({docker_dirty_edit_flag!r}):
    with open({os.path.join(clone_dir, "bootstrap", "Caddyfile")!r}, "w", encoding="utf-8") as ef:
        ef.write("# owner mid-build edit\\n")
    sys.stderr.write("simulated build fail after mid-build edit\\n")
    sys.exit(1)
if os.path.exists({docker_fail_flag!r}):
    sys.stderr.write("simulated docker build failure\\n")
    sys.exit(1)
print("Rebuilt vpsagent-core ok")
sys.exit(0)
""",
            encoding="utf-8",
        )
        fake_docker_sh = os.path.join(self.tmp, "update-fake-docker")
        Path(fake_docker_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{fake_docker_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(fake_docker_sh, 0o755)

        fake_sys_py = os.path.join(self.tmp, "update_fake_systemctl.py")
        Path(fake_sys_py).write_text(
            f"""import sys
with open({systemctl_log!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(sys.argv[1:]) + "\\n")
if sys.argv[1:2] == ["is-active"]:
    print("active")
sys.exit(0)
""",
            encoding="utf-8",
        )
        fake_sys_sh = os.path.join(self.tmp, "update-fake-systemctl")
        Path(fake_sys_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{fake_sys_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(fake_sys_sh, 0o755)

        svc = rb.RuntimeService(
            apps_root=os.path.join(vpsagent_root, "apps"),
            caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
            caddy_container="vpsagent-caddy",
            docker_bin=fake_docker_sh,
            systemctl_bin=fake_sys_sh,
            vpsagent_root=vpsagent_root,
            repo_dir=clone_dir,
            allow_unauthenticated=True,
        )

        # 1. Check for updates sees 1 new commit
        checked = svc.core_update_status(check_remote=True)
        self.assertTrue(checked["canUpdate"])
        self.assertTrue(checked["updateAvailable"])
        self.assertEqual(checked["commitsBehind"], 1)
        self.assertEqual(checked["currentVersion"], "2.0.0-alpha.1")
        self.assertEqual(checked["latestCommitSubject"], "feat: add self-update v2")

        # 1b. Failed Docker build rolls back checkout AND restores installed Caddyfile & docker-compose.yml
        Path(docker_fail_flag).write_text("fail", encoding="utf-8")
        failed_start = svc.start_core_update({})
        self.assertTrue(failed_start["ok"])
        deadline = time.monotonic() + 10.0
        failed_status = failed_start["status"]
        while time.monotonic() < deadline:
            failed_status = svc.core_update_status(check_remote=False)
            if failed_status["state"] in ("succeeded", "failed"):
                break
            time.sleep(0.05)
        self.assertEqual(failed_status["state"], "failed")
        self.assertEqual(failed_status["currentVersion"], "2.0.0-alpha.1")
        self.assertEqual(
            Path(os.path.join(vpsagent_root, "Caddyfile")).read_text(encoding="utf-8"),
            "# v1\n",
        )
        self.assertIn(
            "vpsagent/core:local",
            Path(os.path.join(vpsagent_root, "docker-compose.yml")).read_text(encoding="utf-8"),
        )
        rechecked_after_fail = svc.core_update_status(check_remote=True)
        self.assertTrue(rechecked_after_fail["updateAvailable"])
        self.assertEqual(rechecked_after_fail["commitsBehind"], 1)
        os.unlink(docker_fail_flag)

        # 1c. If owner edits a tracked file mid-build and Docker fails, rollback must NOT discard their edit
        Path(docker_dirty_edit_flag).write_text("dirty", encoding="utf-8")
        dirty_fail_start = svc.start_core_update({})
        self.assertTrue(dirty_fail_start["ok"])
        deadline = time.monotonic() + 10.0
        dirty_fail_status = dirty_fail_start["status"]
        while time.monotonic() < deadline:
            dirty_fail_status = svc.core_update_status(check_remote=False)
            if dirty_fail_status["state"] in ("succeeded", "failed"):
                break
            time.sleep(0.05)
        self.assertEqual(dirty_fail_status["state"], "failed")
        self.assertEqual(
            Path(os.path.join(clone_dir, "bootstrap", "Caddyfile")).read_text(encoding="utf-8"),
            "# owner mid-build edit\n",
        )
        self.assertEqual(
            Path(os.path.join(vpsagent_root, "Caddyfile")).read_text(encoding="utf-8"),
            "# v1\n",
        )
        os.unlink(docker_dirty_edit_flag)
        # Clean up simulated owner edit and reset back to v1 before testing installed-config protection
        subprocess.run(["git", "-C", clone_dir, "reset", "--hard", "HEAD~1"], check=True, env=git_env)

        # 1d. If owner edits an installed config file (Caddyfile) mid-build and Docker fails, preserve that edit
        Path(docker_installed_cfg_edit_flag).write_text("cfg-edit", encoding="utf-8")
        cfg_edit_start = svc.start_core_update({})
        self.assertTrue(cfg_edit_start["ok"])
        deadline = time.monotonic() + 10.0
        cfg_edit_status = cfg_edit_start["status"]
        while time.monotonic() < deadline:
            cfg_edit_status = svc.core_update_status(check_remote=False)
            if cfg_edit_status["state"] in ("succeeded", "failed"):
                break
            time.sleep(0.05)
        self.assertEqual(cfg_edit_status["state"], "failed")
        self.assertEqual(
            Path(os.path.join(vpsagent_root, "Caddyfile")).read_text(encoding="utf-8"),
            "# owner live caddy edit\n",
        )
        # Unmodified docker-compose.yml was still restored to v1
        self.assertIn(
            "vpsagent/core:local",
            Path(os.path.join(vpsagent_root, "docker-compose.yml")).read_text(encoding="utf-8"),
        )
        self.assertTrue(
            any("Preserved Caddyfile" in line for line in cfg_edit_status["logs"]),
            cfg_edit_status["logs"],
        )
        os.unlink(docker_installed_cfg_edit_flag)
        Path(os.path.join(vpsagent_root, "Caddyfile")).write_text("# v1\n", encoding="utf-8")

        # 2. Apply update succeeds, preserves 00-default.caddy, and survives bridge restart recovery
        started = svc.start_core_update({})
        self.assertTrue(started["ok"])
        self.assertTrue(started["started"])

        deadline = time.monotonic() + 10.0
        final_status = started["status"]
        while time.monotonic() < deadline:
            final_status = svc.core_update_status(check_remote=False)
            if final_status["state"] in ("succeeded", "failed"):
                break
            time.sleep(0.05)

        self.assertEqual(final_status["state"], "succeeded", final_status)
        self.assertEqual(final_status["currentVersion"], "2.0.0-alpha.2")
        self.assertFalse(final_status["updateAvailable"])
        self.assertEqual(final_status["commitsBehind"], 0)
        docker_calls_text = Path(docker_log).read_text(encoding="utf-8")
        self.assertIn("up -d --build", docker_calls_text)
        self.assertTrue(
            any(
                "exec vpsagent-caddy" in line
                and "caddy validate" in line
                and "caddy reload" in line
                for line in docker_calls_text.splitlines()
            ),
            docker_calls_text,
        )
        self.assertEqual(
            Path(os.path.join(vpsagent_root, "runtime-bridge.py")).read_text(encoding="utf-8"),
            "# bridge v2\n",
        )
        # Live app route for slug "00-default" must be untouched!
        self.assertIn(
            "default.example.com",
            Path(app_default_route).read_text(encoding="utf-8"),
        )
        # Wait deterministically for the post-success --no-block systemctl restart
        sys_deadline = time.monotonic() + 5.0
        sys_log_text = ""
        while time.monotonic() < sys_deadline:
            if os.path.isfile(systemctl_log):
                sys_log_text = Path(systemctl_log).read_text(encoding="utf-8")
                if "restart --no-block vpsagent-runtime.service" in sys_log_text:
                    break
            time.sleep(0.05)
        self.assertIn(
            "restart --no-block vpsagent-runtime.service",
            sys_log_text,
        )

        # Simulate restarted bridge loading persisted update state cleanly
        restarted_svc = rb.RuntimeService(
            apps_root=os.path.join(vpsagent_root, "apps"),
            caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
            caddy_container="vpsagent-caddy",
            docker_bin=fake_docker_sh,
            systemctl_bin=fake_sys_sh,
            vpsagent_root=vpsagent_root,
            repo_dir=clone_dir,
            allow_unauthenticated=True,
        )
        recovered = restarted_svc.core_update_status(check_remote=False)
        self.assertEqual(recovered["state"], "succeeded")
        self.assertEqual(recovered["currentVersion"], "2.0.0-alpha.2")

        # 3. Diverged branch (local commit + upstream commit) is rejected cleanly instead of advertising unusable update
        Path(os.path.join(work_dir, "package.json")).write_text(
            json.dumps({"name": "vpsagent", "version": "2.0.0-alpha.3"}),
            encoding="utf-8",
        )
        subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
        subprocess.run(
            ["git", "-C", work_dir, "commit", "-m", "upstream v3"],
            check=True,
            env=git_env,
        )
        subprocess.run(["git", "-C", work_dir, "push", "origin", "main"], check=True, env=git_env)

        Path(os.path.join(clone_dir, "local-note.txt")).write_text("local commit\n", encoding="utf-8")
        subprocess.run(["git", "-C", clone_dir, "add", "local-note.txt"], check=True, env=git_env)
        subprocess.run(
            ["git", "-C", clone_dir, "commit", "-m", "local diverged commit"],
            check=True,
            env=git_env,
        )
        diverged = restarted_svc.core_update_status(check_remote=True)
        self.assertFalse(diverged["canUpdate"])
        self.assertFalse(diverged["updateAvailable"])
        self.assertIn("diverged", (diverged["unavailableReason"] or "").lower())

        # 4. Dirty working tree blocks self-update safely
        Path(os.path.join(clone_dir, "package.json")).write_text(
            '{"name":"vpsagent","version":"dirty"}\n', encoding="utf-8"
        )
        dirty_status = restarted_svc.core_update_status(check_remote=False)
        self.assertFalse(dirty_status["canUpdate"])
        self.assertTrue(dirty_status["dirtyWorkingTree"])
        with self.assertRaises(rb.BridgeRequestError) as ctx_dirty:
            restarted_svc.start_core_update({})
        self.assertEqual(ctx_dirty.exception.status_code, 400)

    def test_run_repo_git_drops_privileges_for_user_owned_checkout(self) -> None:
        from types import SimpleNamespace
        from unittest import mock

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            repo_dir=self.tmp,
            allow_unauthenticated=True,
        )
        fake_stat = SimpleNamespace(st_uid=1000, st_gid=1000)
        fake_pw = SimpleNamespace(pw_name="ubuntu", pw_dir="/home/ubuntu")
        fake_proc = SimpleNamespace(returncode=0, stdout="main\n", stderr="")

        with (
            mock.patch.object(rb.os, "geteuid", return_value=0),
            mock.patch.object(rb.os, "stat", return_value=fake_stat),
            mock.patch.object(rb.pwd, "getpwuid", return_value=fake_pw),
            mock.patch.object(rb.subprocess, "run", return_value=fake_proc) as run_mock,
        ):
            proc = svc._run_repo_git(self.tmp, ["rev-parse", "--abbrev-ref", "HEAD"])

        self.assertEqual(proc.returncode, 0)
        run_mock.assert_called_once()
        _, kwargs = run_mock.call_args
        self.assertEqual(kwargs["user"], 1000)
        self.assertEqual(kwargs["group"], 1000)
        self.assertEqual(kwargs["env"]["HOME"], "/home/ubuntu")
        self.assertEqual(kwargs["env"]["USER"], "ubuntu")
        self.assertEqual(kwargs["env"]["LOGNAME"], "ubuntu")
        self.assertEqual(kwargs["env"]["GIT_TERMINAL_PROMPT"], "0")

    def test_core_update_restores_config_when_write_fails_after_truncation(self) -> None:
        import builtins
        import subprocess
        from unittest import mock

        remote_dir = os.path.join(self.tmp, "wfail-remote.git")
        work_dir = os.path.join(self.tmp, "wfail-work")
        clone_dir = os.path.join(self.tmp, "wfail-clone")
        vpsagent_root = os.path.join(self.tmp, "wfail-root")
        os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
        os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
        os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
        Path(os.path.join(vpsagent_root, ".env")).write_text(
            "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n", encoding="utf-8"
        )
        caddy_dst = os.path.join(vpsagent_root, "Caddyfile")
        Path(caddy_dst).write_text("# original v1 caddyfile\n", encoding="utf-8")

        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(["git", "init", "--bare", remote_dir], check=True, env=git_env)
        subprocess.run(["git", "clone", remote_dir, work_dir], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "checkout", "-b", "main"], check=True, env=git_env)
        os.makedirs(os.path.join(work_dir, "bootstrap"), exist_ok=True)
        Path(os.path.join(work_dir, "bootstrap", "Caddyfile")).write_text("# v1\n", encoding="utf-8")
        Path(os.path.join(work_dir, "bootstrap", "docker-compose.core.yml")).write_text("services: {}\n", encoding="utf-8")
        subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "commit", "-m", "v1"], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "push", "-u", "origin", "main"], check=True, env=git_env)
        subprocess.run(["git", "--git-dir", remote_dir, "symbolic-ref", "HEAD", "refs/heads/main"], check=True, env=git_env)
        subprocess.run(["git", "clone", "--branch", "main", remote_dir, clone_dir], check=True, env=git_env)

        Path(os.path.join(work_dir, "bootstrap", "Caddyfile")).write_text("# v2\n", encoding="utf-8")
        subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "commit", "-m", "v2"], check=True, env=git_env)
        subprocess.run(["git", "-C", work_dir, "push", "origin", "main"], check=True, env=git_env)

        svc = rb.RuntimeService(
            apps_root=os.path.join(vpsagent_root, "apps"),
            caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
            caddy_container="vpsagent-caddy",
            vpsagent_root=vpsagent_root,
            repo_dir=clone_dir,
            allow_unauthenticated=True,
        )

        real_open = builtins.open
        fail_once = {"triggered": False}

        class FailingWriter:
            def __init__(self, inner: object) -> None:
                self._inner = inner

            def __enter__(self) -> "FailingWriter":
                return self

            def __exit__(self, *args: object) -> None:
                self._inner.close()  # type: ignore[attr-defined]

            def write(self, _data: bytes) -> int:
                raise OSError("simulated disk full after truncation")

        def guarded_open(file: object, mode: str = "r", *args: object, **kwargs: object) -> object:
            fh = real_open(file, mode, *args, **kwargs)  # type: ignore[call-overload]
            if (
                not fail_once["triggered"]
                and mode == "wb"
                and os.path.abspath(str(file)) == os.path.abspath(caddy_dst)
            ):
                fail_once["triggered"] = True
                return FailingWriter(fh)
            return fh

        with mock.patch.object(builtins, "open", side_effect=guarded_open):
            svc._run_core_update_worker(clone_dir, "main")

        self.assertTrue(fail_once["triggered"])
        self.assertEqual(
            Path(caddy_dst).read_text(encoding="utf-8"),
            "# original v1 caddyfile\n",
        )
        self.assertEqual(svc.core_update_status(check_remote=False)["state"], "failed")

    def test_private_github_clone_auth_pinning_cleanup_and_redaction(self) -> None:
        import base64

        priv_dir = os.path.join(self.tmp, "private-git")
        os.makedirs(priv_dir, exist_ok=True)
        record_file = os.path.join(priv_dir, "git_seen.json")
        docker_seen_file = os.path.join(priv_dir, "docker_seen.json")

        token = "github_pat_11PRIVATETOKEN_99887766"
        expected_b64 = base64.b64encode(f"x-access-token:{token}".encode("utf-8")).decode("ascii")

        git_py = os.path.join(priv_dir, "fake_git.py")
        Path(git_py).write_text(
            f"""import json, os, stat, sys
args = sys.argv[1:]
if "clone" in args:
    cfg_path = os.environ.get("GIT_CONFIG_GLOBAL", "")
    cfg_text = ""
    cfg_mode = None
    if cfg_path and os.path.exists(cfg_path):
        cfg_mode = stat.S_IMODE(os.stat(cfg_path).st_mode)
        with open(cfg_path, "r", encoding="utf-8") as fh:
            cfg_text = fh.read()
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    with open(os.path.join(dst, "Dockerfile"), "w", encoding="utf-8") as df:
        df.write("FROM alpine:3.20\\nEXPOSE 8080\\n")
    with open({record_file!r}, "w", encoding="utf-8") as out:
        json.dump({{
            "args": args,
            "cfgPath": cfg_path,
            "cfgInsideClone": bool(cfg_path and os.path.abspath(cfg_path).startswith(os.path.abspath(dst))),
            "cfgMode": cfg_mode,
            "cfgText": cfg_text,
            "envVals": list(os.environ.values()),
        }}, out)
    sys.exit(0)
if "rev-parse" in args:
    if "--abbrev-ref" in args:
        print("main")
    else:
        print("11223344556677889900aabbccddeeff00112233")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        git_sh = os.path.join(priv_dir, "fake-git")
        Path(git_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n', encoding="utf-8")
        os.chmod(git_sh, 0o755)

        docker_py = os.path.join(priv_dir, "fake_docker.py")
        Path(docker_py).write_text(
            f"""import json, os, sys
args = sys.argv[1:]
if args[:1] == ["build"]:
    ctx_dir = args[-1]
    parent_dir = os.path.dirname(ctx_dir)
    auth_conf_exists = os.path.exists(os.path.join(parent_dir, "git-auth.conf"))
    with open({docker_seen_file!r}, "w", encoding="utf-8") as out:
        json.dump({{"authConfStillPresent": auth_conf_exists, "filesInCtx": os.listdir(ctx_dir)}}, out)
    print("Built private app image")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        docker_sh = os.path.join(priv_dir, "fake-docker")
        Path(docker_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n', encoding="utf-8")
        os.chmod(docker_sh, 0o755)

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )

        inspected = svc.inspect_git(
            {"gitRepoUrl": "https://github.com/acme/private-demo", "gitToken": token}
        )
        self.assertTrue(inspected["usedAuth"])
        self.assertEqual(inspected["detectedRuntime"], "dockerfile")
        seen = json.loads(Path(record_file).read_text(encoding="utf-8"))
        self.assertFalse(seen["cfgInsideClone"])
        self.assertEqual(seen["cfgMode"], 0o600)
        self.assertIn('[http "https://github.com/"]', seen["cfgText"])
        self.assertIn(f"Authorization: Basic {expected_b64}", seen["cfgText"])
        self.assertFalse(any(token in a for a in seen["args"]))
        self.assertFalse(any(token in v for v in seen["envVals"]))

        built = svc.build_git(
            {
                "slug": "priv-demo",
                "gitRepoUrl": "https://github.com/acme/private-demo",
                "gitToken": token,
            }
        )
        self.assertTrue(built["ok"])
        self.assertTrue(built["usedAuth"])
        docker_seen = json.loads(Path(docker_seen_file).read_text(encoding="utf-8"))
        self.assertFalse(docker_seen["authConfStillPresent"])
        self.assertNotIn("git-auth.conf", docker_seen["filesInCtx"])

        # Token cannot be sent to non-github.com hosts or non-443 ports
        for bad_url in (
            "https://gitlab.com/acme/private-demo",
            "https://github.com:8443/acme/private-demo",
        ):
            with self.assertRaises(rb.BridgeRequestError) as host_ctx:
                svc.inspect_git({"gitRepoUrl": bad_url, "gitToken": token})
            self.assertEqual(host_ctx.exception.status_code, 400)

        # Invalid token characters (newlines / quotes / spaces) rejected
        for bad_tok in ("bad token\n[http]", 'ghp_1234"quote', "short"):
            with self.assertRaises(rb.BridgeRequestError) as tok_ctx:
                svc.inspect_git(
                    {"gitRepoUrl": "https://github.com/acme/private-demo", "gitToken": bad_tok}
                )
            self.assertEqual(tok_ctx.exception.status_code, 400)

        # Git 401/403 errors return HTTP 401 and scrub both raw token and basic base64
        fail_git_py = os.path.join(priv_dir, "fail_git.py")
        Path(fail_git_py).write_text(
            f"""import sys
sys.stderr.write("remote: Repository not found. fatal: Authentication failed for token={token} basic={expected_b64}\\n")
sys.exit(128)
""",
            encoding="utf-8",
        )
        fail_git_sh = os.path.join(priv_dir, "fail-git")
        Path(fail_git_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{fail_git_py}" "$@"\n', encoding="utf-8")
        os.chmod(fail_git_sh, 0o755)
        svc_fail = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=fail_git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        with self.assertRaises(rb.BridgeRequestError) as anon_ctx:
            svc_fail.inspect_git({"gitRepoUrl": "https://github.com/acme/private-demo"})
        self.assertEqual(anon_ctx.exception.status_code, 401)

        with self.assertRaises(rb.BridgeRequestError) as auth_ctx:
            svc_fail.inspect_git(
                {"gitRepoUrl": "https://github.com/acme/private-demo", "gitToken": token}
            )
        self.assertEqual(auth_ctx.exception.status_code, 401)
        self.assertNotIn(token, str(auth_ctx.exception))
        self.assertNotIn(expected_b64, str(auth_ctx.exception))

        # Docker build output also scrubs raw token and basic base64
        leak_docker_py = os.path.join(priv_dir, "leak_docker.py")
        Path(leak_docker_py).write_text(
            f"""import sys
print("Step 1: token={token}")
sys.stderr.write("ERROR basic={expected_b64}\\n")
sys.exit(1)
""",
            encoding="utf-8",
        )
        leak_docker_sh = os.path.join(priv_dir, "leak-docker")
        Path(leak_docker_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{leak_docker_py}" "$@"\n', encoding="utf-8")
        os.chmod(leak_docker_sh, 0o755)
        svc_leak = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=leak_docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        with self.assertRaises(rb.BridgeRequestError) as leak_ctx:
            svc_leak.build_git(
                {
                    "slug": "priv-demo",
                    "gitRepoUrl": "https://github.com/acme/private-demo",
                    "gitToken": token,
                }
            )
        self.assertEqual(leak_ctx.exception.status_code, 502)
        joined = "\n".join([str(leak_ctx.exception), *leak_ctx.exception.build_log_tail])
        self.assertNotIn(token, joined)
        self.assertNotIn(expected_b64, joined)

    def test_real_git_sends_basic_auth_header_from_git_config_global(self) -> None:
        """
        Verify the real system `git` binary reads our GIT_CONFIG_GLOBAL file format
        and transmits the expected `Authorization: Basic ...` header over HTTP(S).
        """
        import base64
        import shutil
        import subprocess

        git_bin = shutil.which("git")
        if not git_bin:
            self.skipTest("git binary not available")

        token = "github_pat_11REALGIT_AUTH_TEST_9999"
        expected_b64 = base64.b64encode(f"x-access-token:{token}".encode("utf-8")).decode("ascii")
        captured: dict[str, str | None] = {"auth": None, "path": None}

        class _GitAuthHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                captured["auth"] = self.headers.get("Authorization")
                captured["path"] = self.path
                # Return 401 so git stops cleanly right after sending the request
                self.send_response(401)
                self.send_header("Content-Length", "0")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _GitAuthHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            cfg_path = os.path.join(self.tmp, "real-git-auth.conf")
            base_url = f"http://127.0.0.1:{port}/"
            fd = os.open(cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            try:
                os.write(
                    fd,
                    (
                        f'[http "{base_url}"]\n'
                        f"\textraHeader = Authorization: Basic {expected_b64}\n"
                    ).encode("utf-8"),
                )
            finally:
                os.close(fd)

            env = {
                "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
                "HOME": self.tmp,
                "GIT_TERMINAL_PROMPT": "0",
                "GIT_CONFIG_NOSYSTEM": "1",
                "GIT_CONFIG_GLOBAL": cfg_path,
            }
            subprocess.run(
                [git_bin, "ls-remote", f"{base_url}acme/private-demo.git"],
                env=env,
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            self.assertEqual(captured["auth"], f"Basic {expected_b64}")
            self.assertIn("/acme/private-demo.git/info/refs", captured["path"] or "")
        finally:
            srv.shutdown()
            srv.server_close()

    def test_static_build_strips_git_dir_and_blocks_dotfiles(self) -> None:
        """
        Static auto-detected deployments must strip `.git`, create a protective `.dockerignore`
        excluding dotfiles/repo metadata, and configure Nginx to deny dotfile requests.
        """
        static_dir = os.path.join(self.tmp, "static-sec-test")
        os.makedirs(static_dir, exist_ok=True)
        docker_seen_file = os.path.join(static_dir, "docker_seen.json")

        git_py = os.path.join(static_dir, "fake_static_git.py")
        Path(git_py).write_text(
            """import os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(os.path.join(dst, ".git"), exist_ok=True)
    with open(os.path.join(dst, ".git", "config"), "w", encoding="utf-8") as fh:
        fh.write("[core]\\n")
    with open(os.path.join(dst, "index.html"), "w", encoding="utf-8") as fh:
        fh.write("<h1>Hello</h1>\\n")
    with open(os.path.join(dst, ".env"), "w", encoding="utf-8") as fh:
        fh.write("SECRET=should-not-ship\\n")
    with open(os.path.join(dst, "README.md"), "w", encoding="utf-8") as fh:
        fh.write("# Private Repo Notes\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("main" if "--abbrev-ref" in args else "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        git_sh = os.path.join(static_dir, "fake-static-git")
        Path(git_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n', encoding="utf-8")
        os.chmod(git_sh, 0o755)

        docker_py = os.path.join(static_dir, "fake_static_docker.py")
        Path(docker_py).write_text(
            f"""import json, os, sys
args = sys.argv[1:]
if args[:1] == ["build"]:
    ctx_dir = args[-1]
    df_path = args[args.index("-f") + 1]
    dockerignore_path = os.path.join(ctx_dir, ".dockerignore")
    with open({docker_seen_file!r}, "w", encoding="utf-8") as out:
        json.dump({{
            "hasGitDir": os.path.exists(os.path.join(ctx_dir, ".git")),
            "dockerignore": open(dockerignore_path, "r", encoding="utf-8").read() if os.path.exists(dockerignore_path) else "",
            "dockerfile": open(df_path, "r", encoding="utf-8").read(),
        }}, out)
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        docker_sh = os.path.join(static_dir, "fake-static-docker")
        Path(docker_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n', encoding="utf-8")
        os.chmod(docker_sh, 0o755)

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )

        built = svc.build_git(
            {
                "slug": "static-private",
                "gitRepoUrl": "https://github.com/acme/static-site",
                "gitToken": "github_pat_11STATIC_TEST_TOKEN_1234",
            }
        )
        self.assertTrue(built["ok"])
        self.assertEqual(built["detectedRuntime"], "static")
        seen = json.loads(Path(docker_seen_file).read_text(encoding="utf-8"))
        self.assertFalse(seen["hasGitDir"])
        self.assertIn(".git", seen["dockerignore"])
        self.assertIn(".*", seen["dockerignore"])
        self.assertIn("**/.*", seen["dockerignore"])
        self.assertIn("**/.*/**", seen["dockerignore"])
        self.assertIn("!.well-known", seen["dockerignore"])
        self.assertIn("!.well-known/**", seen["dockerignore"])
        self.assertIn(".well-known/.*", seen["dockerignore"])
        self.assertIn(".well-known/**/.*", seen["dockerignore"])
        self.assertIn("README*", seen["dockerignore"])

        # Execute the generated Dockerfile's `printf` command to render the real nginx config
        # and verify its dotfile location regex against root /.well-known vs nested/hidden paths.
        run_lines = [
            line[len("RUN ") :].strip()
            for line in seen["dockerfile"].splitlines()
            if line.startswith("RUN printf ")
        ]
        self.assertEqual(len(run_lines), 1)
        printf_cmd = run_lines[0].split(" > ", 1)[0]
        rendered_conf = subprocess.run(
            ["/bin/sh", "-c", printf_cmd],
            check=True,
            capture_output=True,
            text=True,
        ).stdout
        m = re.search(r"location\s+~\s+(\S+)\s+\{", rendered_conf)
        self.assertIsNotNone(m, f"Expected location regex in rendered nginx config: {rendered_conf!r}")
        deny_re = re.compile(m.group(1))
        for allowed_path in (
            "/index.html",
            "/assets/v1.2/app.js",
            "/.well-known/assetlinks.json",
            "/.well-known/apple-app-site-association",
            "/.well-known/acme-challenge/token123",
        ):
            self.assertIsNone(deny_re.search(allowed_path), f"Should allow {allowed_path}")
        for blocked_path in (
            "/.git/HEAD",
            "/.env",
            "/sub/.env",
            "/nested/.well-known/secret.txt",
            "/a/b/.well-known/assetlinks.json",
            "/.well-known/.env",
            "/.well-known/sub/.hidden",
            "/.well-known-fake/file.txt",
        ):
            self.assertIsNotNone(deny_re.search(blocked_path), f"Should block {blocked_path}")

        # Custom static Dockerfile that does NOT use git must still strip `.git` to prevent leaks
        static_df_git_py = os.path.join(static_dir, "fake_static_df_git.py")
        Path(static_df_git_py).write_text(
            """import os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(os.path.join(dst, ".git"), exist_ok=True)
    with open(os.path.join(dst, ".git", "HEAD"), "w", encoding="utf-8") as fh:
        fh.write("ref: refs/heads/main\\n")
    with open(os.path.join(dst, "Dockerfile"), "w", encoding="utf-8") as fh:
        fh.write("FROM nginx:alpine\\nCOPY . /usr/share/nginx/html\\nEXPOSE 80\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("main" if "--abbrev-ref" in args else "cccccccccccccccccccccccccccccccccccccccc")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        static_df_git_sh = os.path.join(static_dir, "fake-static-df-git")
        Path(static_df_git_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{static_df_git_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(static_df_git_sh, 0o755)
        svc_static_df = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=static_df_git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        built_static_df = svc_static_df.build_git(
            {
                "slug": "custom-static-df",
                "gitRepoUrl": "https://github.com/acme/custom-static",
                "gitToken": "github_pat_11STATIC_TEST_TOKEN_1234",
            }
        )
        self.assertTrue(built_static_df["ok"])
        self.assertFalse(built_static_df["usedAutoDockerfile"])
        seen_static_df = json.loads(Path(docker_seen_file).read_text(encoding="utf-8"))
        self.assertFalse(seen_static_df["hasGitDir"])

        # Repository-supplied Dockerfile that explicitly copies .git / invokes git preserves `.git`
        df_git_py = os.path.join(static_dir, "fake_df_git.py")
        Path(df_git_py).write_text(
            """import os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(os.path.join(dst, ".git"), exist_ok=True)
    with open(os.path.join(dst, ".git", "HEAD"), "w", encoding="utf-8") as fh:
        fh.write("ref: refs/heads/main\\n")
    with open(os.path.join(dst, "Dockerfile"), "w", encoding="utf-8") as fh:
        fh.write("FROM alpine:3.20\\nCOPY .git /tmp/.git\\nRUN git rev-parse --short HEAD > /version.txt\\nEXPOSE 8080\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("main" if "--abbrev-ref" in args else "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        df_git_sh = os.path.join(static_dir, "fake-df-git")
        Path(df_git_sh).write_text(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{df_git_py}" "$@"\n', encoding="utf-8")
        os.chmod(df_git_sh, 0o755)
        svc_df = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=df_git_sh,
            runtime_token="secret-token-for-unit-test-1234",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        built_df = svc_df.build_git(
            {
                "slug": "custom-df-version",
                "gitRepoUrl": "https://github.com/acme/versioned-app",
                "gitToken": "github_pat_11STATIC_TEST_TOKEN_1234",
            }
        )
        self.assertTrue(built_df["ok"])
        self.assertFalse(built_df["usedAutoDockerfile"])
        seen_df = json.loads(Path(docker_seen_file).read_text(encoding="utf-8"))
        self.assertTrue(seen_df["hasGitDir"])

    def test_release_semver_checksum_and_safe_tarball_helpers(self) -> None:
        import io
        import tarfile

        # SemVer ordering & prerelease rules
        self.assertEqual(rb.compare_versions("2.0.0-alpha.1", "v2.0.0-alpha.2"), -1)
        self.assertEqual(rb.compare_versions("2.0.0-alpha.2", "v2.0.0-alpha.10"), -1)
        self.assertEqual(rb.compare_versions("2.0.0-alpha.1", "v2.0.0"), -1)
        self.assertEqual(rb.compare_versions("v2.1.0", "2.1.0+build123"), 0)
        self.assertTrue(rb.is_release_newer("2.0.0-alpha.1", "v2.0.0"))
        self.assertTrue(rb.is_release_newer("2.0.0-alpha.1", "v2.0.0-alpha.2"))
        self.assertFalse(rb.is_release_newer("2.1.0", "v2.0.9"))
        self.assertFalse(
            rb.is_release_newer("2.1.0", "v2.1.0", current_release_tag="v2.1.0")
        )

        # Numbering restarted at 0.0.1: retired 2.0.0-alpha.N builds rank lower
        self.assertEqual(rb.compare_versions("2.0.0-alpha.5", "v0.0.1"), -1)
        self.assertEqual(rb.compare_versions("v0.0.1", "2.0.0-alpha.5"), 1)
        self.assertEqual(rb.compare_versions("0.0.1", "v0.0.2"), -1)
        self.assertTrue(rb.is_release_newer("2.0.0-alpha.5", "v0.0.1"))
        self.assertTrue(
            rb.is_release_newer(
                "2.0.0-alpha.5", "v0.0.1", current_release_tag="v2.0.0-alpha.5"
            )
        )
        self.assertFalse(rb.is_release_older("2.0.0-alpha.5", "v0.0.1"))
        self.assertTrue(rb.is_release_older("0.0.1", "v2.0.0-alpha.5"))
        self.assertFalse(rb.is_release_newer("0.0.1", "v2.0.0-alpha.5"))

        # Checksum parsing across GNU, BSD, and bare hash modes
        digest = "a" * 64
        self.assertEqual(
            rb.parse_sha256_checksum(
                f"{digest}  ./vpsagent-v2.1.0.tar.gz\n", "vpsagent-v2.1.0.tar.gz"
            ),
            digest,
        )
        self.assertEqual(
            rb.parse_sha256_checksum(
                f"SHA256 (vpsagent-v2.1.0.tar.gz) = {digest.upper()}\n",
                "vpsagent-v2.1.0.tar.gz",
            ),
            digest,
        )
        self.assertIsNone(
            rb.parse_sha256_checksum(digest, "vpsagent-v2.1.0.tar.gz", allow_bare_hash=False)
        )
        self.assertEqual(
            rb.parse_sha256_checksum(digest, "vpsagent-v2.1.0.tar.gz", allow_bare_hash=True),
            digest,
        )
        self.assertIsNone(
            rb.parse_sha256_checksum(f"{digest}  other-file.tar.gz\n", "vpsagent-v2.1.0.tar.gz")
        )

        def _make_tar_bytes(entries: list[tuple[str, bytes, str]]) -> bytes:
            buf = io.BytesIO()
            with tarfile.open(fileobj=buf, mode="w:gz") as tf:
                for name, data, kind in entries:
                    ti = tarfile.TarInfo(name=name)
                    if kind == "sym":
                        ti.type = tarfile.SYMTYPE
                        ti.linkname = "/etc/passwd"
                        tf.addfile(ti)
                    elif kind == "hard":
                        ti.type = tarfile.LNKTYPE
                        ti.linkname = "package.json"
                        tf.addfile(ti)
                    else:
                        ti.size = len(data)
                        ti.mode = 0o755 if name.endswith(".sh") else 0o644
                        tf.addfile(ti, io.BytesIO(data))
            return buf.getvalue()

        # Reject path traversal
        traversal_tar = os.path.join(self.tmp, "traversal.tar.gz")
        Path(traversal_tar).write_bytes(
            _make_tar_bytes([("vpsagent-v2.1.0/../../evil", b"x", "file")])
        )
        with self.assertRaises(RuntimeError):
            rb.safe_extract_release_tarball(traversal_tar, os.path.join(self.tmp, "ext1"))

        # Reject symlinks
        symlink_tar = os.path.join(self.tmp, "symlink.tar.gz")
        Path(symlink_tar).write_bytes(
            _make_tar_bytes([("vpsagent-v2.1.0/leak", b"", "sym")])
        )
        with self.assertRaises(RuntimeError):
            rb.safe_extract_release_tarball(symlink_tar, os.path.join(self.tmp, "ext2"))

        # Reject hardlinks
        hardlink_tar = os.path.join(self.tmp, "hardlink.tar.gz")
        Path(hardlink_tar).write_bytes(
            _make_tar_bytes([("vpsagent-v2.1.0/link", b"", "hard")])
        )
        with self.assertRaises(RuntimeError):
            rb.safe_extract_release_tarball(hardlink_tar, os.path.join(self.tmp, "ext3"))

        # Reject incomplete archive missing bootstrap files
        incomplete_tar = os.path.join(self.tmp, "incomplete.tar.gz")
        Path(incomplete_tar).write_bytes(
            _make_tar_bytes(
                [("vpsagent-v2.1.0/package.json", b'{"name":"vpsagent","version":"2.1.0"}', "file")]
            )
        )
        with self.assertRaises(RuntimeError):
            rb.safe_extract_release_tarball(incomplete_tar, os.path.join(self.tmp, "ext4"))

        # Valid archive strips top-level directory cleanly
        good_tar = os.path.join(self.tmp, "good.tar.gz")
        Path(good_tar).write_bytes(
            _make_tar_bytes(
                [
                    ("vpsagent-v2.1.0/package.json", b'{"name":"vpsagent","version":"2.1.0"}', "file"),
                    ("vpsagent-v2.1.0/bootstrap/Dockerfile", b"FROM node:24-alpine\n", "file"),
                    ("vpsagent-v2.1.0/bootstrap/docker-compose.core.yml", b"services: {}\n", "file"),
                    ("vpsagent-v2.1.0/bootstrap/Caddyfile", b"# caddy\n", "file"),
                    ("vpsagent-v2.1.0/bootstrap/runtime-bridge.py", b"# bridge\n", "file"),
                ]
            )
        )
        out_dir = os.path.join(self.tmp, "ext-good")
        info = rb.safe_extract_release_tarball(good_tar, out_dir)
        self.assertEqual(info["version"], "2.1.0")
        self.assertTrue(os.path.isfile(os.path.join(out_dir, "bootstrap", "runtime-bridge.py")))

    def test_github_release_check_verify_apply_fallback_and_cli(self) -> None:
        import hashlib
        import io
        import subprocess
        import tarfile

        def _build_release_archive(version: str, marker: str) -> tuple[bytes, str]:
            buf = io.BytesIO()
            prefix = f"vpsagent-v{version}"
            files = {
                f"{prefix}/package.json": json.dumps(
                    {"name": "vpsagent", "version": version}
                ).encode("utf-8"),
                f"{prefix}/bootstrap/Dockerfile": b"FROM node:24-alpine\n",
                f"{prefix}/bootstrap/docker-compose.core.yml": (
                    f"services:\n  vpsagent-core:\n    image: vpsagent/core:{version}\n"
                ).encode("utf-8"),
                f"{prefix}/bootstrap/Caddyfile": f"# caddy {version}\n".encode("utf-8"),
                f"{prefix}/bootstrap/runtime-bridge.py": f"# {marker}\n".encode("utf-8"),
            }
            with tarfile.open(fileobj=buf, mode="w:gz") as tf:
                for name, content in files.items():
                    ti = tarfile.TarInfo(name=name)
                    ti.size = len(content)
                    ti.mode = 0o644
                    tf.addfile(ti, io.BytesIO(content))
            raw = buf.getvalue()
            return raw, hashlib.sha256(raw).hexdigest()

        tar_v210, sha_v210 = _build_release_archive("2.1.0", "bridge-release-2.1.0")
        tar_pre, sha_pre = _build_release_archive("2.0.0-alpha.2", "bridge-pre-2.0.0a2")

        mock_state: dict[str, object] = {
            "mode": "release_v210",
            "tamper_checksum": False,
            "api_auth_seen": [],
            "cdn_auth_seen": [],
        }

        class MockGitHubServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                mode = str(mock_state["mode"])
                if self.path.startswith("/repos/"):
                    cast_list = mock_state["api_auth_seen"]
                    assert isinstance(cast_list, list)
                    cast_list.append(self.headers.get("Authorization"))
                    if mode == "no_releases":
                        self.send_response(404)
                        self.end_headers()
                        self.wfile.write(b'{"message":"Not Found"}')
                        return
                    if mode == "prerelease_only":
                        if self.path.endswith("/releases/latest"):
                            self.send_response(404)
                            self.end_headers()
                            self.wfile.write(b'{"message":"Not Found"}')
                            return
                        payload = [
                            {
                                "tag_name": "v2.0.0-alpha.2",
                                "name": "VPSAgent v2.0.0-alpha.2",
                                "html_url": "https://github.com/VPSAgent/vpsagent/releases/tag/v2.0.0-alpha.2",
                                "body": "Preview bug fixes",
                                "published_at": "2026-11-26T12:00:00Z",
                                "prerelease": True,
                                "draft": False,
                                "assets": [
                                    {
                                        "name": "vpsagent-v2.0.0-alpha.2.tar.gz",
                                        "browser_download_url": f"http://127.0.0.1:{cdn_port}/dl/vpsagent-v2.0.0-alpha.2.tar.gz",
                                    },
                                    {
                                        "name": "SHA256SUMS",
                                        "browser_download_url": f"http://127.0.0.1:{cdn_port}/dl/SHA256SUMS-pre",
                                    },
                                ],
                            }
                        ]
                        raw = json.dumps(payload).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return

                    if self.path.endswith("/releases/latest"):
                        rel = {
                            "tag_name": "v2.1.0",
                            "name": "VPSAgent v2.1.0",
                            "html_url": "https://github.com/VPSAgent/vpsagent/releases/tag/v2.1.0",
                            "body": "Adds one-click release updates.",
                            "published_at": "2026-11-26T12:00:00Z",
                            "prerelease": False,
                            "draft": False,
                            "assets": [
                                {
                                    "name": "vpsagent-v2.1.0.tar.gz",
                                    "browser_download_url": f"http://127.0.0.1:{api_port}/redirect/v210",
                                },
                                {
                                    "name": "SHA256SUMS",
                                    "browser_download_url": f"http://127.0.0.1:{cdn_port}/dl/SHA256SUMS",
                                },
                            ],
                        }
                        raw = json.dumps(rel).encode("utf-8")
                        self.send_response(200)
                        self.send_header("Content-Type", "application/json")
                        self.send_header("Content-Length", str(len(raw)))
                        self.end_headers()
                        self.wfile.write(raw)
                        return

                if self.path == "/redirect/v210":
                    self.send_response(302)
                    self.send_header(
                        "Location", f"http://127.0.0.1:{cdn_port}/dl/vpsagent-v2.1.0.tar.gz"
                    )
                    self.end_headers()
                    return
                if self.path == "/redirect/bad-host":
                    self.send_response(302)
                    self.send_header("Location", "https://evil.example.com/archive.tar.gz")
                    self.end_headers()
                    return

                self.send_response(404)
                self.end_headers()

        class MockCdnServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                cast_list = mock_state["cdn_auth_seen"]
                assert isinstance(cast_list, list)
                cast_list.append(self.headers.get("Authorization"))
                if self.path == "/dl/vpsagent-v2.1.0.tar.gz":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(tar_v210)))
                    self.end_headers()
                    self.wfile.write(tar_v210)
                    return
                if self.path == "/dl/vpsagent-v2.0.0-alpha.2.tar.gz":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(tar_pre)))
                    self.end_headers()
                    self.wfile.write(tar_pre)
                    return
                if self.path == "/dl/SHA256SUMS":
                    digest = ("f" * 64) if mock_state["tamper_checksum"] else sha_v210
                    body = f"{digest}  vpsagent-v2.1.0.tar.gz\n".encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                if self.path == "/dl/SHA256SUMS-pre":
                    body = f"{sha_pre}  vpsagent-v2.0.0-alpha.2.tar.gz\n".encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        api_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockGitHubServer)
        cdn_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockCdnServer)
        api_port = int(api_srv.server_address[1])
        cdn_port = int(cdn_srv.server_address[1])
        threading.Thread(target=api_srv.serve_forever, daemon=True).start()
        threading.Thread(target=cdn_srv.serve_forever, daemon=True).start()

        try:
            vpsagent_root = os.path.join(self.tmp, "rel-vpsagent-root")
            current_repo = os.path.join(self.tmp, "rel-git-checkout")
            remote_dir = os.path.join(self.tmp, "rel-remote.git")
            work_dir = os.path.join(self.tmp, "rel-work")
            os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
            env_file = os.path.join(vpsagent_root, ".env")
            initial_env = (
                f"VPSAGENT_REPO_DIR={current_repo}\n"
                "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n"
                "VPSAGENT_SESSION_SECRET=keep-session-secret-intact\n"
                "VPSAGENT_ENCRYPTION_SECRET=keep-encryption-secret-intact\n"
            )
            Path(env_file).write_text(initial_env, encoding="utf-8")
            os.chmod(env_file, 0o600)
            Path(os.path.join(vpsagent_root, "Caddyfile")).write_text("# v1\n", encoding="utf-8")
            Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text(
                "services:\n  vpsagent-core:\n    image: vpsagent/core:local\n",
                encoding="utf-8",
            )
            app_default_route = os.path.join(vpsagent_root, "caddy", "apps.d", "00-default.caddy")
            Path(app_default_route).write_text(
                "app.example.com {\n  reverse_proxy vpsagent-app-00-default:8080\n}\n",
                encoding="utf-8",
            )

            git_env = {
                **os.environ,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }
            subprocess.run(["git", "init", "--bare", remote_dir], check=True, env=git_env)
            subprocess.run(["git", "clone", remote_dir, work_dir], check=True, env=git_env)
            subprocess.run(["git", "-C", work_dir, "checkout", "-b", "main"], check=True, env=git_env)
            os.makedirs(os.path.join(work_dir, "bootstrap"), exist_ok=True)
            Path(os.path.join(work_dir, "package.json")).write_text(
                json.dumps({"name": "vpsagent", "version": "2.0.0-alpha.1"}),
                encoding="utf-8",
            )
            Path(os.path.join(work_dir, "bootstrap", "Caddyfile")).write_text("# v1\n", encoding="utf-8")
            Path(os.path.join(work_dir, "bootstrap", "docker-compose.core.yml")).write_text(
                "services:\n  vpsagent-core:\n    image: vpsagent/core:local\n",
                encoding="utf-8",
            )
            Path(os.path.join(work_dir, "bootstrap", "runtime-bridge.py")).write_text(
                "# bridge v1\n", encoding="utf-8"
            )
            subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
            subprocess.run(["git", "-C", work_dir, "commit", "-m", "v1"], check=True, env=git_env)
            subprocess.run(["git", "-C", work_dir, "push", "-u", "origin", "main"], check=True, env=git_env)
            subprocess.run(
                ["git", "--git-dir", remote_dir, "symbolic-ref", "HEAD", "refs/heads/main"],
                check=True,
                env=git_env,
            )
            subprocess.run(["git", "clone", "--branch", "main", remote_dir, current_repo], check=True, env=git_env)

            docker_fail_flag = os.path.join(self.tmp, "rel-docker-fail.flag")
            docker_call_log = os.path.join(self.tmp, "rel-docker-calls.log")
            docker_py = os.path.join(self.tmp, "rel_fake_docker.py")
            Path(docker_py).write_text(
                f"""import os, sys
with open({docker_call_log!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(sys.argv[1:]) + "\\n")
if os.path.exists({docker_fail_flag!r}):
    sys.stderr.write("simulated release docker fail\\n")
    sys.exit(1)
print("Release container rebuilt")
sys.exit(0)
""",
                encoding="utf-8",
            )
            docker_sh = os.path.join(self.tmp, "rel-fake-docker")
            Path(docker_sh).write_text(
                f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n',
                encoding="utf-8",
            )
            os.chmod(docker_sh, 0o755)

            systemctl_log = os.path.join(self.tmp, "rel-systemctl.log")
            sys_py = os.path.join(self.tmp, "rel_fake_sys.py")
            Path(sys_py).write_text(
                f"""import sys
with open({systemctl_log!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(sys.argv[1:]) + "\\n")
if sys.argv[1:2] == ["is-active"]:
    print("active")
sys.exit(0)
""",
                encoding="utf-8",
            )
            sys_sh = os.path.join(self.tmp, "rel-fake-sys")
            Path(sys_sh).write_text(
                f'#!/usr/bin/env sh\nexec "{sys.executable}" "{sys_py}" "$@"\n',
                encoding="utf-8",
            )
            os.chmod(sys_sh, 0o755)

            svc = rb.RuntimeService(
                apps_root=os.path.join(vpsagent_root, "apps"),
                caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                systemctl_bin=sys_sh,
                vpsagent_root=vpsagent_root,
                repo_dir=current_repo,
                release_repo="VPSAgent/vpsagent",
                release_api_base=f"http://127.0.0.1:{api_port}",
                release_github_token="ghp_test_release_token_12345678",
                allow_unauthenticated=True,
            )

            # 1. Check finds v2.1.0 release and strips token on redirected CDN
            checked = svc.core_update_status(check_remote=True)
            self.assertEqual(checked["updateSource"], "release")
            self.assertEqual(checked["releaseStatus"], "available")
            self.assertTrue(checked["updateAvailable"])
            self.assertTrue(checked["canUpdate"])
            self.assertEqual(checked["latestReleaseTag"], "v2.1.0")
            self.assertEqual(checked["latestVersion"], "2.1.0")
            self.assertTrue(checked["checksumAvailable"])
            self.assertEqual(checked["checksumStatus"], "available")

            # 2. Tampered SHA256SUMS aborts cleanly before extracting or editing .env/Caddyfile
            mock_state["tamper_checksum"] = True
            bad_cs_start = svc.start_core_update({"source": "release"})
            self.assertTrue(bad_cs_start["ok"])
            deadline = time.monotonic() + 10.0
            bad_cs_status = bad_cs_start["status"]
            while time.monotonic() < deadline:
                bad_cs_status = svc.core_update_status(check_remote=False)
                if bad_cs_status["state"] in ("succeeded", "failed"):
                    break
                time.sleep(0.05)
            self.assertEqual(bad_cs_status["state"], "failed")
            self.assertEqual(bad_cs_status["checksumStatus"], "failed")
            self.assertIn("checksum", (bad_cs_status["error"] or "").lower())
            self.assertEqual(Path(env_file).read_text(encoding="utf-8"), initial_env)
            self.assertEqual(
                Path(os.path.join(vpsagent_root, "Caddyfile")).read_text(encoding="utf-8"),
                "# v1\n",
            )
            # Confirm Authorization header was sent to API host and NEVER sent to redirected CDN host
            self.assertTrue(
                any(v == "Bearer ghp_test_release_token_12345678" for v in mock_state["api_auth_seen"])  # type: ignore[arg-type]
            )
            self.assertTrue(all(v is None for v in mock_state["cdn_auth_seen"]))  # type: ignore[arg-type]
            mock_state["tamper_checksum"] = False

            # Redirect safety: disallowed non-GitHub redirect host is blocked even in loopback test mode
            with self.assertRaises(RuntimeError):
                svc._fetch_release_http(f"http://127.0.0.1:{api_port}/redirect/bad-host")

            # 3. Valid checksum + simulated Docker failure restores Caddyfile & compose, removes release dir, keeps .env intact
            Path(docker_fail_flag).write_text("fail", encoding="utf-8")
            fail_start = svc.start_core_update({"source": "release"})
            deadline = time.monotonic() + 10.0
            fail_status = fail_start["status"]
            while time.monotonic() < deadline:
                fail_status = svc.core_update_status(check_remote=False)
                if fail_status["state"] in ("succeeded", "failed"):
                    break
                time.sleep(0.05)
            self.assertEqual(fail_status["state"], "failed")
            self.assertFalse(os.path.exists(os.path.join(vpsagent_root, "releases", "v2.1.0")))
            self.assertEqual(Path(env_file).read_text(encoding="utf-8"), initial_env)
            self.assertEqual(
                Path(os.path.join(vpsagent_root, "Caddyfile")).read_text(encoding="utf-8"),
                "# v1\n",
            )
            os.unlink(docker_fail_flag)

            # 4. Successful release apply updates VPSAGENT_REPO_DIR cleanly while keeping secrets, 0600 perms, and 00-default.caddy
            ok_start = svc.start_core_update({"source": "release"})
            self.assertTrue(ok_start["ok"])
            deadline = time.monotonic() + 10.0
            ok_status = ok_start["status"]
            while time.monotonic() < deadline:
                ok_status = svc.core_update_status(check_remote=False)
                if ok_status["state"] in ("succeeded", "failed"):
                    break
                time.sleep(0.05)
            self.assertEqual(ok_status["state"], "succeeded", ok_status)
            self.assertEqual(ok_status["checksumStatus"], "verified")
            self.assertEqual(ok_status["checksumSha256"], sha_v210)
            self.assertEqual(ok_status["currentVersion"], "2.1.0")
            self.assertEqual(ok_status["currentReleaseTag"], "v2.1.0")
            self.assertEqual(ok_status["installedFrom"], "release")
            self.assertFalse(ok_status["updateAvailable"])

            expected_rel_dir = os.path.join(vpsagent_root, "releases", "v2.1.0")
            # Core .env must remain byte-for-byte untouched and 0600 (never read/rewritten by bridge)
            self.assertEqual(stat.S_IMODE(os.stat(env_file).st_mode), 0o600)
            self.assertEqual(Path(env_file).read_text(encoding="utf-8"), initial_env)

            active_source_file = os.path.join(vpsagent_root, "active-source.json")
            self.assertEqual(stat.S_IMODE(os.stat(active_source_file).st_mode), 0o644)
            active_source = json.loads(
                Path(active_source_file).read_text(encoding="utf-8")
            )
            self.assertEqual(active_source["repoDir"], expected_rel_dir)
            self.assertEqual(active_source["releaseTag"], "v2.1.0")
            self.assertEqual(active_source["releaseRepo"], "VPSAgent/vpsagent")
            self.assertNotIn("keep-session-secret-intact", Path(active_source_file).read_text(encoding="utf-8"))

            rel_docker_text = Path(docker_call_log).read_text(encoding="utf-8")
            self.assertTrue(
                any(
                    "exec vpsagent-caddy" in line
                    and "caddy validate" in line
                    and "caddy reload" in line
                    for line in rel_docker_text.splitlines()
                ),
                rel_docker_text,
            )

            self.assertEqual(
                Path(os.path.join(vpsagent_root, "runtime-bridge.py")).read_text(encoding="utf-8"),
                "# bridge-release-2.1.0\n",
            )
            self.assertIn("app.example.com", Path(app_default_route).read_text(encoding="utf-8"))

            sys_deadline = time.monotonic() + 5.0
            sys_log = ""
            while time.monotonic() < sys_deadline:
                if os.path.isfile(systemctl_log):
                    sys_log = Path(systemctl_log).read_text(encoding="utf-8")
                    if "restart --no-block vpsagent-runtime.service" in sys_log:
                        break
                time.sleep(0.05)
            self.assertIn("restart --no-block vpsagent-runtime.service", sys_log)

            # Restarted service (even with stale VPSAGENT_REPO_DIR in env) reads active-source.json
            from unittest import mock

            with mock.patch.dict(os.environ, {"VPSAGENT_REPO_DIR": current_repo}):
                restarted_svc = rb.RuntimeService(
                    apps_root=os.path.join(vpsagent_root, "apps"),
                    caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                    caddy_container="vpsagent-caddy",
                    docker_bin=docker_sh,
                    systemctl_bin=sys_sh,
                    vpsagent_root=vpsagent_root,
                    repo_dir=None,
                    release_repo="VPSAgent/vpsagent",
                    release_api_base=f"http://127.0.0.1:{api_port}",
                    allow_unauthenticated=True,
                )
                self.assertEqual(restarted_svc.repo_dir, os.path.abspath(expected_rel_dir))
                rechecked = restarted_svc.core_update_status(check_remote=True)
                self.assertEqual(rechecked["releaseStatus"], "up_to_date")
                self.assertFalse(rechecked["updateAvailable"])
                self.assertTrue(rechecked["canUpdate"])
                self.assertEqual(rechecked["installedFrom"], "release")

            # 5. CLI --check-update --json discovers active-source.json WITHOUT --repo-dir
            import contextlib
            stdout_buf = io.StringIO()
            with contextlib.redirect_stdout(stdout_buf):
                exit_code = rb.main(
                    [
                        "--apps-root",
                        os.path.join(vpsagent_root, "apps"),
                        "--caddy-apps-dir",
                        os.path.join(vpsagent_root, "caddy", "apps.d"),
                        "--vpsagent-root",
                        vpsagent_root,
                        "--release-repo",
                        "VPSAgent/vpsagent",
                        "--release-api-base",
                        f"http://127.0.0.1:{api_port}",
                        "--check-update",
                        "--json",
                    ]
                )
            self.assertEqual(exit_code, 0)
            cli_payload = json.loads(stdout_buf.getvalue())
            self.assertEqual(cli_payload["repoDir"], os.path.abspath(expected_rel_dir))
            self.assertEqual(cli_payload["currentVersion"], "2.1.0")
            self.assertEqual(cli_payload["latestReleaseTag"], "v2.1.0")
            self.assertEqual(cli_payload["releaseStatus"], "up_to_date")

            # 6. Prerelease-only repo picks v2.0.0-alpha.2 > 2.0.0-alpha.1
            mock_state["mode"] = "prerelease_only"
            svc_git = rb.RuntimeService(
                apps_root=os.path.join(vpsagent_root, "apps"),
                caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                systemctl_bin=sys_sh,
                vpsagent_root=vpsagent_root,
                repo_dir=current_repo,
                release_repo="VPSAgent/vpsagent",
                release_api_base=f"http://127.0.0.1:{api_port}",
                allow_unauthenticated=True,
            )
            pre_res = svc_git.core_update_status(check_remote=True)
            self.assertEqual(pre_res["updateSource"], "release")
            self.assertEqual(pre_res["latestReleaseTag"], "v2.0.0-alpha.2")
            self.assertTrue(pre_res["latestReleasePrerelease"])
            self.assertTrue(pre_res["updateAvailable"])

            # 7. No published GitHub releases yet falls back cleanly to Git branch tracking
            mock_state["mode"] = "no_releases"
            Path(os.path.join(work_dir, "package.json")).write_text(
                json.dumps({"name": "vpsagent", "version": "2.0.0-alpha.2"}),
                encoding="utf-8",
            )
            subprocess.run(["git", "-C", work_dir, "add", "."], check=True, env=git_env)
            subprocess.run(["git", "-C", work_dir, "commit", "-m", "branch fallback commit"], check=True, env=git_env)
            subprocess.run(["git", "-C", work_dir, "push", "origin", "main"], check=True, env=git_env)

            fallback_res = svc_git.core_update_status(check_remote=True)
            self.assertEqual(fallback_res["releaseStatus"], "no_releases")
            self.assertEqual(fallback_res["updateSource"], "git")
            self.assertTrue(fallback_res["updateAvailable"])
            self.assertEqual(fallback_res["commitsBehind"], 1)
            self.assertIn("no github release", (fallback_res["releaseNote"] or "").lower())
        finally:
            api_srv.shutdown()
            api_srv.server_close()
            cdn_srv.shutdown()
            cdn_srv.server_close()

    def test_release_downgrade_prevention_and_local_rebuild(self) -> None:
        import hashlib
        import io
        import tarfile

        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, content in {
                "vpsagent-v1.9.0/package.json": b'{"name":"vpsagent","version":"1.9.0"}',
                "vpsagent-v1.9.0/bootstrap/Dockerfile": b"FROM node:24-alpine\n",
                "vpsagent-v1.9.0/bootstrap/docker-compose.core.yml": b"services: {}\n",
                "vpsagent-v1.9.0/bootstrap/Caddyfile": b"# v1.9\n",
                "vpsagent-v1.9.0/bootstrap/runtime-bridge.py": b"# bridge v1.9\n",
            }.items():
                ti = tarfile.TarInfo(name=name)
                ti.size = len(content)
                ti.mode = 0o644
                tf.addfile(ti, io.BytesIO(content))
        old_tar = buf.getvalue()
        old_sha = hashlib.sha256(old_tar).hexdigest()

        download_hits: list[str] = []

        class MockServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path.endswith("/releases/latest"):
                    rel = {
                        "tag_name": "v1.9.0",
                        "name": "VPSAgent v1.9.0",
                        "html_url": "https://github.com/VPSAgent/vpsagent/releases/tag/v1.9.0",
                        "body": "Older stable release.",
                        "published_at": "2026-10-01T12:00:00Z",
                        "prerelease": False,
                        "draft": False,
                        "assets": [
                            {
                                "name": "vpsagent-v1.9.0.tar.gz",
                                "browser_download_url": f"http://127.0.0.1:{srv_port}/dl/vpsagent-v1.9.0.tar.gz",
                            },
                            {
                                "name": "SHA256SUMS",
                                "browser_download_url": f"http://127.0.0.1:{srv_port}/dl/SHA256SUMS",
                            },
                        ],
                    }
                    raw = json.dumps(rel).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if self.path.startswith("/dl/"):
                    download_hits.append(self.path)
                    body = (
                        f"{old_sha}  vpsagent-v1.9.0.tar.gz\n".encode("utf-8")
                        if self.path.endswith("SHA256SUMS")
                        else old_tar
                    )
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockServer)
        srv_port = int(srv.server_address[1])
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        try:
            vpsagent_root = os.path.join(self.tmp, "dg-root")
            rel_dir = os.path.join(vpsagent_root, "releases", "v2.0.0-beta.1")
            os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
            os.makedirs(os.path.join(rel_dir, "bootstrap"), exist_ok=True)
            Path(os.path.join(vpsagent_root, ".env")).write_text(
                "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n", encoding="utf-8"
            )
            Path(os.path.join(vpsagent_root, "Caddyfile")).write_text("# beta1\n", encoding="utf-8")
            Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text(
                "services:\n  vpsagent-core:\n    image: vpsagent/core:beta1\n", encoding="utf-8"
            )
            Path(os.path.join(rel_dir, "package.json")).write_text(
                json.dumps({"name": "vpsagent", "version": "2.0.0-beta.1"}), encoding="utf-8"
            )
            Path(os.path.join(rel_dir, ".vpsagent-release.json")).write_text(
                json.dumps({"tag": "v2.0.0-beta.1", "version": "2.0.0-beta.1", "releaseRepo": "VPSAgent/vpsagent"}),
                encoding="utf-8",
            )
            Path(os.path.join(rel_dir, "bootstrap", "Caddyfile")).write_text("# beta1\n", encoding="utf-8")
            Path(os.path.join(rel_dir, "bootstrap", "docker-compose.core.yml")).write_text(
                "services:\n  vpsagent-core:\n    image: vpsagent/core:beta1\n", encoding="utf-8"
            )
            Path(os.path.join(rel_dir, "bootstrap", "runtime-bridge.py")).write_text(
                "# bridge beta1\n", encoding="utf-8"
            )
            Path(os.path.join(vpsagent_root, "runtime-bridge.py")).write_text(
                "# bridge beta1\n", encoding="utf-8"
            )

            docker_calls = os.path.join(self.tmp, "dg-docker.log")
            docker_py = os.path.join(self.tmp, "dg_fake_docker.py")
            Path(docker_py).write_text(
                f"""import os, sys
with open({docker_calls!r}, "a", encoding="utf-8") as fh:
    fh.write(os.environ.get("VPSAGENT_REPO_DIR", "") + "::" + " ".join(sys.argv[1:]) + "\\n")
sys.exit(0)
""",
                encoding="utf-8",
            )
            docker_sh = os.path.join(self.tmp, "dg-fake-docker")
            Path(docker_sh).write_text(
                f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n', encoding="utf-8"
            )
            os.chmod(docker_sh, 0o755)

            svc = rb.RuntimeService(
                apps_root=os.path.join(vpsagent_root, "apps"),
                caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                vpsagent_root=vpsagent_root,
                repo_dir=rel_dir,
                release_repo="VPSAgent/vpsagent",
                release_api_base=f"http://127.0.0.1:{srv_port}",
                allow_unauthenticated=True,
            )

            status = svc.core_update_status(check_remote=True)
            self.assertEqual(status["releaseStatus"], "up_to_date")
            self.assertFalse(status["updateAvailable"])
            self.assertTrue(status["canUpdate"])
            self.assertEqual(status["checksumStatus"], "none")
            self.assertIn("newer than", (status["releaseNote"] or "").lower())

            # Explicit release apply refuses downgrade to v1.9.0
            with self.assertRaises(rb.BridgeRequestError) as ctx:
                svc.start_core_update({"source": "release"})
            self.assertEqual(ctx.exception.status_code, 400)
            self.assertIn("downgrade", str(ctx.exception).lower())
            self.assertEqual(download_hits, [])

            # Rebuild action ("auto") rebuilds local v2.0.0-beta.1 without downloading v1.9.0
            rebuild_start = svc.start_core_update({"source": "auto"})
            self.assertTrue(rebuild_start["ok"])
            deadline = time.monotonic() + 10.0
            rebuild_res = rebuild_start["status"]
            while time.monotonic() < deadline:
                rebuild_res = svc.core_update_status(check_remote=False)
                if rebuild_res["state"] in ("succeeded", "failed"):
                    break
                time.sleep(0.05)
            self.assertEqual(rebuild_res["state"], "succeeded", rebuild_res)
            self.assertEqual(rebuild_res["currentReleaseTag"], "v2.0.0-beta.1")
            self.assertEqual(rebuild_res["currentVersion"], "2.0.0-beta.1")
            self.assertEqual(download_hits, [])
            docker_log_text = Path(docker_calls).read_text(encoding="utf-8")
            self.assertIn(f"{os.path.abspath(rel_dir)}::compose", docker_log_text)
        finally:
            srv.shutdown()
            srv.server_close()

    def test_release_private_repo_api_asset_download_and_tag_version_priority(self) -> None:
        import hashlib
        import io
        import tarfile

        # Build release archive tagged v2.0.0-alpha.2 where package.json was still left at 2.0.0-alpha.1
        buf = io.BytesIO()
        prefix = "vpsagent-v2.0.0-alpha.2"
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, content in {
                f"{prefix}/package.json": b'{"name":"vpsagent","version":"2.0.0-alpha.1"}',
                f"{prefix}/bootstrap/Dockerfile": b"FROM node:24-alpine\n",
                f"{prefix}/bootstrap/docker-compose.core.yml": b"services: {}\n",
                f"{prefix}/bootstrap/Caddyfile": b"# caddy a2\n",
                f"{prefix}/bootstrap/runtime-bridge.py": b"# bridge a2\n",
            }.items():
                ti = tarfile.TarInfo(name=name)
                ti.size = len(content)
                ti.mode = 0o644
                tf.addfile(ti, io.BytesIO(content))
        tar_bytes = buf.getvalue()
        tar_sha = hashlib.sha256(tar_bytes).hexdigest()

        asset_accept_seen: list[str | None] = []
        cdn_auth_seen: list[str | None] = []
        token = "ghp_private_repo_token_9988776655"

        class PrivateApiServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.headers.get("Authorization") != f"Bearer {token}":
                    self.send_response(401)
                    self.end_headers()
                    return
                if self.path.endswith("/releases/latest"):
                    rel = {
                        "tag_name": "v2.0.0-alpha.2",
                        "name": "VPSAgent v2.0.0-alpha.2",
                        "html_url": "https://github.com/VPSAgent/private-vpsagent/releases/tag/v2.0.0-alpha.2",
                        "body": "Private release",
                        "published_at": "2026-11-26T12:00:00Z",
                        "prerelease": True,
                        "draft": False,
                        "assets": [
                            {
                                "name": "vpsagent-v2.0.0-alpha.2.tar.gz",
                                "url": f"http://127.0.0.1:{api_port}/repos/VPSAgent/private-vpsagent/releases/assets/101",
                                "browser_download_url": f"http://127.0.0.1:{cdn_port}/blocked-browser/tar",
                            },
                            {
                                "name": "SHA256SUMS",
                                "url": f"http://127.0.0.1:{api_port}/repos/VPSAgent/private-vpsagent/releases/assets/102",
                                "browser_download_url": f"http://127.0.0.1:{cdn_port}/blocked-browser/sums",
                            },
                        ],
                    }
                    raw = json.dumps(rel).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if self.path.endswith("/releases/assets/101"):
                    asset_accept_seen.append(self.headers.get("Accept"))
                    if self.headers.get("Accept") != "application/octet-stream":
                        self.send_response(406)
                        self.end_headers()
                        return
                    self.send_response(302)
                    self.send_header("Location", f"http://127.0.0.1:{cdn_port}/signed/tar")
                    self.end_headers()
                    return
                if self.path.endswith("/releases/assets/102"):
                    asset_accept_seen.append(self.headers.get("Accept"))
                    if self.headers.get("Accept") != "application/octet-stream":
                        self.send_response(406)
                        self.end_headers()
                        return
                    self.send_response(302)
                    self.send_header("Location", f"http://127.0.0.1:{cdn_port}/signed/sums")
                    self.end_headers()
                    return
                self.send_response(404)
                self.end_headers()

        class PrivateCdnServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path.startswith("/blocked-browser/"):
                    self.send_response(404)
                    self.end_headers()
                    return
                cdn_auth_seen.append(self.headers.get("Authorization"))
                if self.path == "/signed/tar":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(tar_bytes)))
                    self.end_headers()
                    self.wfile.write(tar_bytes)
                    return
                if self.path == "/signed/sums":
                    body = f"{tar_sha}  vpsagent-v2.0.0-alpha.2.tar.gz\n".encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        api_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), PrivateApiServer)
        cdn_srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), PrivateCdnServer)
        api_port = int(api_srv.server_address[1])
        cdn_port = int(cdn_srv.server_address[1])
        threading.Thread(target=api_srv.serve_forever, daemon=True).start()
        threading.Thread(target=cdn_srv.serve_forever, daemon=True).start()

        try:
            vpsagent_root = os.path.join(self.tmp, "priv-rel-root")
            os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
            Path(os.path.join(vpsagent_root, ".env")).write_text(
                "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n", encoding="utf-8"
            )
            Path(os.path.join(vpsagent_root, "Caddyfile")).write_text("# old\n", encoding="utf-8")
            Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text(
                "services:\n  vpsagent-core:\n    image: vpsagent/core:local\n", encoding="utf-8"
            )

            docker_sh = os.path.join(self.tmp, "priv-rel-docker")
            Path(docker_sh).write_text("#!/usr/bin/env sh\nexit 0\n", encoding="utf-8")
            os.chmod(docker_sh, 0o755)

            svc = rb.RuntimeService(
                apps_root=os.path.join(vpsagent_root, "apps"),
                caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                vpsagent_root=vpsagent_root,
                release_repo="VPSAgent/private-vpsagent",
                release_api_base=f"http://127.0.0.1:{api_port}",
                release_github_token=token,
                allow_unauthenticated=True,
            )

            started = svc.start_core_update({"source": "release"})
            self.assertTrue(started["ok"])
            deadline = time.monotonic() + 10.0
            res = started["status"]
            while time.monotonic() < deadline:
                res = svc.core_update_status(check_remote=False)
                if res["state"] in ("succeeded", "failed"):
                    break
                time.sleep(0.05)

            self.assertEqual(res["state"], "succeeded", res)
            self.assertEqual(res["checksumStatus"], "verified")
            self.assertEqual(res["currentReleaseTag"], "v2.0.0-alpha.2")
            self.assertEqual(res["currentVersion"], "2.0.0-alpha.2")
            self.assertEqual(asset_accept_seen, ["application/octet-stream", "application/octet-stream"])
            self.assertTrue(all(v is None for v in cdn_auth_seen))
        finally:
            api_srv.shutdown()
            api_srv.server_close()
            cdn_srv.shutdown()
            cdn_srv.server_close()

    def test_core_update_db_snapshot_is_complete_and_outside_the_container_folder(self) -> None:
        """Core updates save a WAL-consistent, root-only DB copy the core container cannot reach."""
        vpsagent_root = os.path.join(self.tmp, "db-snap-root")
        data_dir = os.path.join(vpsagent_root, "data")
        apps_dir = os.path.join(vpsagent_root, "apps")
        caddy_dir = os.path.join(vpsagent_root, "caddy", "apps.d")
        os.makedirs(data_dir, exist_ok=True)
        os.makedirs(apps_dir, exist_ok=True)
        os.makedirs(caddy_dir, exist_ok=True)
        svc = rb.RuntimeService(
            apps_root=apps_dir,
            caddy_apps_dir=caddy_dir,
            caddy_container="vpsagent-caddy",
            vpsagent_root=vpsagent_root,
            runtime_token="test-token-db-snapshot",
        )
        self.addCleanup(svc.close)

        db_path = os.path.join(data_dir, "registry.db")
        conn = sqlite3.connect(db_path)
        conn.execute("PRAGMA journal_mode = WAL;")
        conn.execute("CREATE TABLE notes (k TEXT PRIMARY KEY, v TEXT NOT NULL);")
        conn.execute("INSERT INTO notes (k, v) VALUES ('before', 'safe');")
        conn.commit()
        try:
            snap = svc._snapshot_core_db()
            self.assertIsNotNone(snap)
            assert snap is not None
            self.assertTrue(os.path.isfile(snap))
            self.assertEqual(stat.S_IMODE(os.stat(snap).st_mode), 0o600)

            snap_dir = os.path.join(vpsagent_root, "db-snapshots")
            self.assertEqual(os.path.dirname(snap), snap_dir)
            self.assertEqual(stat.S_IMODE(os.stat(snap_dir).st_mode), 0o700)
            # Nobody may read it through the file tools, whatever folders the owner opened up.
            self.assertTrue(svc._is_secret_path(snap))

            # The row was still only in the WAL file: the copy must hold it anyway.
            self.assertGreater(os.path.getsize(f"{db_path}-wal"), 0)
            copy = sqlite3.connect(snap)
            try:
                row = copy.execute("SELECT v FROM notes WHERE k = 'before';").fetchone()
                self.assertEqual(row, ("safe",))
            finally:
                copy.close()

            for n in range(5):
                Path(snap_dir, f"registry.db.pre-update-old{n}.bak").write_text("", encoding="utf-8")
                os.utime(os.path.join(snap_dir, f"registry.db.pre-update-old{n}.bak"), (n, n))
            svc._prune_old_db_snapshots(snap_dir)
            self.assertEqual(len(os.listdir(snap_dir)), 3)
            self.assertTrue(os.path.isfile(snap))
        finally:
            conn.close()

    def test_release_post_activation_bridge_failure_rollback_preserves_valid_source(self) -> None:
        import builtins
        import hashlib
        import io
        import tarfile
        from unittest import mock

        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, content in {
                "vpsagent-v2.1.0/package.json": b'{"name":"vpsagent","version":"2.1.0"}',
                "vpsagent-v2.1.0/bootstrap/Dockerfile": b"FROM node:24-alpine\n",
                "vpsagent-v2.1.0/bootstrap/docker-compose.core.yml": b"services: { v: 2 }\n",
                "vpsagent-v2.1.0/bootstrap/Caddyfile": b"# caddy 2.1\n",
                "vpsagent-v2.1.0/bootstrap/runtime-bridge.py": b"# bridge 2.1\n",
            }.items():
                ti = tarfile.TarInfo(name=name)
                ti.size = len(content)
                ti.mode = 0o644
                tf.addfile(ti, io.BytesIO(content))
        tar_bytes = buf.getvalue()
        tar_sha = hashlib.sha256(tar_bytes).hexdigest()

        class MockServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path.endswith("/releases/latest"):
                    rel = {
                        "tag_name": "v2.1.0",
                        "name": "VPSAgent v2.1.0",
                        "html_url": "https://github.com/VPSAgent/vpsagent/releases/tag/v2.1.0",
                        "body": "v2.1.0",
                        "published_at": "2026-11-26T12:00:00Z",
                        "prerelease": False,
                        "draft": False,
                        "assets": [
                            {
                                "name": "vpsagent-v2.1.0.tar.gz",
                                "browser_download_url": f"http://127.0.0.1:{srv_port}/dl/v2.1.0.tar.gz",
                            },
                            {
                                "name": "SHA256SUMS",
                                "browser_download_url": f"http://127.0.0.1:{srv_port}/dl/SHA256SUMS",
                            },
                        ],
                    }
                    raw = json.dumps(rel).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                if self.path == "/dl/v2.1.0.tar.gz":
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(tar_bytes)))
                    self.end_headers()
                    self.wfile.write(tar_bytes)
                    return
                if self.path == "/dl/SHA256SUMS":
                    body = f"{tar_sha}  vpsagent-v2.1.0.tar.gz\n".encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Length", str(len(body)))
                    self.end_headers()
                    self.wfile.write(body)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), MockServer)
        srv_port = int(srv.server_address[1])
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        try:
            vpsagent_root = os.path.join(self.tmp, "postfail-root")
            prev_rel_dir = os.path.join(vpsagent_root, "releases", "v2.0.0")
            os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
            os.makedirs(os.path.join(prev_rel_dir, "bootstrap"), exist_ok=True)
            Path(os.path.join(vpsagent_root, ".env")).write_text(
                "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n", encoding="utf-8"
            )
            Path(os.path.join(vpsagent_root, "Caddyfile")).write_text("# v2.0\n", encoding="utf-8")
            Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text(
                "services: { v: 1 }\n", encoding="utf-8"
            )
            Path(os.path.join(vpsagent_root, "runtime-bridge.py")).write_text(
                "# bridge 2.0\n", encoding="utf-8"
            )
            Path(os.path.join(prev_rel_dir, "package.json")).write_text(
                '{"name":"vpsagent","version":"2.0.0"}', encoding="utf-8"
            )
            Path(os.path.join(prev_rel_dir, ".vpsagent-release.json")).write_text(
                '{"tag":"v2.0.0","version":"2.0.0"}', encoding="utf-8"
            )
            Path(os.path.join(prev_rel_dir, "bootstrap", "docker-compose.core.yml")).write_text(
                "services: { v: 1 }\n", encoding="utf-8"
            )
            rb._write_active_source_file(vpsagent_root, prev_rel_dir, release_tag="v2.0.0")

            docker_calls = os.path.join(self.tmp, "postfail-docker.log")
            rollback_compose_fail = os.path.join(self.tmp, "postfail-rb-fail.flag")
            docker_py = os.path.join(self.tmp, "postfail_fake_docker.py")
            Path(docker_py).write_text(
                f"""import os, sys
repo = os.environ.get("VPSAGENT_REPO_DIR", "")
with open({docker_calls!r}, "a", encoding="utf-8") as fh:
    fh.write(repo + "::" + " ".join(sys.argv[1:]) + "\\n")
if repo == {os.path.abspath(prev_rel_dir)!r} and os.path.exists({rollback_compose_fail!r}):
    sys.exit(1)
sys.exit(0)
""",
                encoding="utf-8",
            )
            docker_sh = os.path.join(self.tmp, "postfail-fake-docker")
            Path(docker_sh).write_text(
                f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n', encoding="utf-8"
            )
            os.chmod(docker_sh, 0o755)

            svc = rb.RuntimeService(
                apps_root=os.path.join(vpsagent_root, "apps"),
                caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                caddy_container="vpsagent-caddy",
                docker_bin=docker_sh,
                vpsagent_root=vpsagent_root,
                release_repo="VPSAgent/vpsagent",
                release_api_base=f"http://127.0.0.1:{srv_port}",
                allow_unauthenticated=True,
            )

            target_meta = svc._fetch_latest_github_release("VPSAgent/vpsagent")
            real_open = builtins.open

            class FailBridgeWriter:
                def __init__(self, inner: object) -> None:
                    self._inner = inner

                def __enter__(self) -> "FailBridgeWriter":
                    return self

                def __exit__(self, *args: object) -> None:
                    self._inner.close()  # type: ignore[attr-defined]

                def write(self, _data: bytes) -> int:
                    raise OSError("ENOSPC simulated during runtime-bridge.py write")

            def fail_bridge_open(file: object, mode: str = "r", *args: object, **kwargs: object) -> object:
                fh = real_open(file, mode, *args, **kwargs)  # type: ignore[call-overload]
                if mode == "wb" and os.path.basename(str(file)).startswith("runtime-bridge.py.tmp."):
                    return FailBridgeWriter(fh)
                return fh

            with mock.patch.object(builtins, "open", side_effect=fail_bridge_open):
                svc._run_core_update_release_worker(target_meta)

            res = svc.core_update_status(check_remote=False)
            self.assertEqual(res["state"], "failed")
            # Active source and Caddyfile/compose must remain cleanly pointing to prev_rel_dir
            self.assertEqual(svc.repo_dir, os.path.abspath(prev_rel_dir))
            self.assertTrue(os.path.isdir(svc.repo_dir))
            self.assertFalse(os.path.exists(os.path.join(vpsagent_root, "releases", "v2.1.0")))
            self.assertEqual(
                json.loads(Path(os.path.join(vpsagent_root, "active-source.json")).read_text(encoding="utf-8"))["repoDir"],
                os.path.abspath(prev_rel_dir),
            )
            self.assertEqual(Path(os.path.join(vpsagent_root, "Caddyfile")).read_text(encoding="utf-8"), "# v2.0\n")
            docker_log_text = Path(docker_calls).read_text(encoding="utf-8")
            self.assertIn(f"{os.path.abspath(prev_rel_dir)}::compose", docker_log_text)

            # When rollback compose fails after activation, v2.1.0 is preserved rather than leaving a dangling path
            Path(rollback_compose_fail).write_text("1", encoding="utf-8")
            with mock.patch.object(builtins, "open", side_effect=fail_bridge_open):
                svc._run_core_update_release_worker(target_meta)
            res2 = svc.core_update_status(check_remote=False)
            self.assertEqual(res2["state"], "failed")
            self.assertTrue(os.path.isdir(os.path.join(vpsagent_root, "releases", "v2.1.0")))
            self.assertTrue(os.path.isdir(svc.repo_dir))
        finally:
            srv.shutdown()
            srv.server_close()

    def test_sync_core_configs_partial_failure_restores_caddyfile(self) -> None:
        import builtins
        from unittest import mock

        vpsagent_root = os.path.join(self.tmp, "partial-sync-root")
        src_dir = os.path.join(self.tmp, "partial-sync-src")
        os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
        os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
        os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
        os.makedirs(os.path.join(src_dir, "bootstrap"), exist_ok=True)

        caddy_dst = os.path.join(vpsagent_root, "Caddyfile")
        compose_dst = os.path.join(vpsagent_root, "docker-compose.yml")
        Path(caddy_dst).write_text("# original v1 caddyfile\n", encoding="utf-8")
        Path(compose_dst).write_text("services: { v: 1 }\n", encoding="utf-8")
        Path(os.path.join(src_dir, "bootstrap", "Caddyfile")).write_text("# new v2 caddyfile\n", encoding="utf-8")
        Path(os.path.join(src_dir, "bootstrap", "docker-compose.core.yml")).write_text(
            "services: { v: 2 }\n", encoding="utf-8"
        )

        svc = rb.RuntimeService(
            apps_root=os.path.join(vpsagent_root, "apps"),
            caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
            caddy_container="vpsagent-caddy",
            vpsagent_root=vpsagent_root,
            allow_unauthenticated=True,
        )

        real_open = builtins.open
        fail_once = {"triggered": False}

        class FailWriter:
            def __init__(self, inner: object) -> None:
                self._inner = inner

            def __enter__(self) -> "FailWriter":
                return self

            def __exit__(self, *args: object) -> None:
                self._inner.close()  # type: ignore[attr-defined]

            def write(self, _data: bytes) -> int:
                raise OSError("simulated compose write error")

        def fail_compose_open(file: object, mode: str = "r", *args: object, **kwargs: object) -> object:
            fh = real_open(file, mode, *args, **kwargs)  # type: ignore[call-overload]
            if (
                not fail_once["triggered"]
                and mode == "wb"
                and os.path.abspath(str(file)) == os.path.abspath(compose_dst)
            ):
                fail_once["triggered"] = True
                return FailWriter(fh)
            return fh

        with mock.patch.object(builtins, "open", side_effect=fail_compose_open):
            with self.assertRaises(OSError):
                svc._sync_core_configs(src_dir)

        self.assertTrue(fail_once["triggered"])
        self.assertEqual(Path(caddy_dst).read_text(encoding="utf-8"), "# original v1 caddyfile\n")
        self.assertEqual(Path(compose_dst).read_text(encoding="utf-8"), "services: { v: 1 }\n")

    def test_release_check_skips_git_fetch_when_newer_release_found(self) -> None:
        import subprocess
        from unittest import mock

        class ReleaseOnlyServer(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                return

            def do_GET(self) -> None:
                if self.path.endswith("/releases/latest"):
                    rel = {
                        "tag_name": "v9.9.9",
                        "name": "VPSAgent v9.9.9",
                        "html_url": "https://github.com/VPSAgent/vpsagent/releases/tag/v9.9.9",
                        "body": "Major update",
                        "published_at": "2026-11-26T12:00:00Z",
                        "prerelease": False,
                        "draft": False,
                        "assets": [
                            {
                                "name": "vpsagent-v9.9.9.tar.gz",
                                "browser_download_url": "https://github.com/VPSAgent/vpsagent/releases/download/v9.9.9/vpsagent-v9.9.9.tar.gz",
                            }
                        ],
                    }
                    raw = json.dumps(rel).encode("utf-8")
                    self.send_response(200)
                    self.send_header("Content-Type", "application/json")
                    self.send_header("Content-Length", str(len(raw)))
                    self.end_headers()
                    self.wfile.write(raw)
                    return
                self.send_response(404)
                self.end_headers()

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), ReleaseOnlyServer)
        srv_port = int(srv.server_address[1])
        threading.Thread(target=srv.serve_forever, daemon=True).start()

        try:
            vpsagent_root = os.path.join(self.tmp, "skipfetch-root")
            repo_dir = os.path.join(self.tmp, "skipfetch-repo")
            os.makedirs(os.path.join(vpsagent_root, "apps"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "caddy", "apps.d"), exist_ok=True)
            os.makedirs(os.path.join(vpsagent_root, "run"), exist_ok=True)
            os.makedirs(repo_dir, exist_ok=True)
            Path(os.path.join(vpsagent_root, ".env")).write_text(
                "VPSAGENT_RUNTIME_TOKEN=test-secret-token-value-123456\n", encoding="utf-8"
            )
            git_env = {
                **os.environ,
                "GIT_AUTHOR_NAME": "Test",
                "GIT_AUTHOR_EMAIL": "test@example.com",
                "GIT_COMMITTER_NAME": "Test",
                "GIT_COMMITTER_EMAIL": "test@example.com",
            }
            subprocess.run(["git", "-C", repo_dir, "init", "-b", "main"], check=True, env=git_env)
            Path(os.path.join(repo_dir, "package.json")).write_text(
                '{"name":"vpsagent","version":"2.0.0-alpha.1"}', encoding="utf-8"
            )
            subprocess.run(["git", "-C", repo_dir, "add", "package.json"], check=True, env=git_env)
            subprocess.run(["git", "-C", repo_dir, "commit", "-m", "init"], check=True, env=git_env)
            subprocess.run(
                ["git", "-C", repo_dir, "remote", "add", "origin", "https://github.com/VPSAgent/vpsagent.git"],
                check=True,
                env=git_env,
            )

            svc = rb.RuntimeService(
                apps_root=os.path.join(vpsagent_root, "apps"),
                caddy_apps_dir=os.path.join(vpsagent_root, "caddy", "apps.d"),
                caddy_container="vpsagent-caddy",
                vpsagent_root=vpsagent_root,
                repo_dir=repo_dir,
                release_repo="VPSAgent/vpsagent",
                release_api_base=f"http://127.0.0.1:{srv_port}",
                allow_unauthenticated=True,
            )

            seen_git_cmds: list[list[str]] = []
            orig_run_git = svc._run_repo_git

            def spy_git(rdir: str, args: list[str], *, timeout: float = 30) -> subprocess.CompletedProcess[str]:
                seen_git_cmds.append(list(args))
                return orig_run_git(rdir, args, timeout=timeout)

            with mock.patch.object(svc, "_run_repo_git", side_effect=spy_git):
                res = svc.core_update_status(check_remote=True)

            self.assertEqual(res["updateSource"], "release")
            self.assertEqual(res["latestReleaseTag"], "v9.9.9")
            self.assertTrue(res["updateAvailable"])
            self.assertFalse(any(cmd and cmd[0] == "fetch" for cmd in seen_git_cmds), seen_git_cmds)
        finally:
            srv.shutdown()
            srv.server_close()


class TestRuntimeBridgeTailscale(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.mkdtemp(prefix="vpsagent-ts-py-test-")
        self.apps_root = os.path.join(self.tmp_dir, "apps")
        self.caddy_dir = os.path.join(self.tmp_dir, "caddy-apps")
        os.makedirs(self.apps_root, exist_ok=True)
        os.makedirs(self.caddy_dir, exist_ok=True)
        self.git_sh, self.docker_sh = _write_fake_git_and_docker(self.tmp_dir)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _make_fake_tailscale(
        self,
        *,
        status_rc: int = 0,
        status_stdout: str = "",
        status_stderr: str = "",
        serve_stdout: str = "{}",
        up_rc: int = 0,
        up_stdout: str = "",
        up_stderr: str = "",
        serve_cmd_rc: int = 0,
        serve_cmd_stderr: str = "",
        systemctl_active: bool = False,
        serve_stateful: bool = False,
        serve_apply_state: bool = True,
        keep_funnel_on_serve: bool = False,
    ) -> tuple[str, str, str, str]:
        sub_dir = tempfile.mkdtemp(dir=self.tmp_dir)
        calls_file = os.path.join(sub_dir, "ts-calls.jsonl")
        seen_key_file = os.path.join(sub_dir, "ts-seen-key.txt")
        serve_state_file = os.path.join(sub_dir, "ts-serve-state.json")
        Path(serve_state_file).write_text(serve_stdout, encoding="utf-8")
        ts_py = os.path.join(sub_dir, "fake_tailscale.py")
        Path(ts_py).write_text(
            f"""import json, os, sys
args = sys.argv[1:]
with open({calls_file!r}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")

if args == ["status", "--json"]:
    sys.stdout.write({status_stdout!r})
    sys.stderr.write({status_stderr!r})
    sys.exit({status_rc!r})

if args == ["serve", "status", "--json"]:
    if {serve_stateful!r} and os.path.exists({serve_state_file!r}):
        sys.stdout.write(open({serve_state_file!r}, "r", encoding="utf-8").read())
    else:
        sys.stdout.write({serve_stdout!r})
    sys.exit(0)

if args[:1] == ["up"]:
    for arg in args[1:]:
        if arg.startswith("--auth-key=file:"):
            path = arg.split(":", 1)[1]
            with open(path, "r", encoding="utf-8") as fh:
                content = fh.read()
            with open({seen_key_file!r}, "w", encoding="utf-8") as out:
                out.write(content)
    sys.stdout.write({up_stdout!r})
    sys.stderr.write({up_stderr!r})
    sys.exit({up_rc!r})

if args[:1] == ["serve"]:
    if {serve_stateful!r} and {serve_apply_state!r} and {serve_cmd_rc!r} == 0:
        data = json.loads(open({serve_state_file!r}, "r", encoding="utf-8").read() or "{{}}")
        web = data.setdefault("Web", {{}})
        host_key = "my-vps.tail42.ts.net:443"
        entry = web.setdefault(host_key, {{}})
        handlers = entry.setdefault("Handlers", {{}})
        if args == ["serve", "--https=443", "--set-path=/", "off"]:
            handlers.pop("/", None)
        elif args == ["serve", "--https=443", "--set-path=/mcp", "off"]:
            handlers.pop("/mcp", None)
        elif len(args) >= 4 and args[1] == "--bg" and args[2] == "--https=443":
            handlers["/"] = {{"Proxy": args[3]}}
            if not {keep_funnel_on_serve!r} and isinstance(data.get("AllowFunnel"), dict):
                data["AllowFunnel"][host_key] = False
        open({serve_state_file!r}, "w", encoding="utf-8").write(json.dumps(data))
    sys.stderr.write({serve_cmd_stderr!r})
    sys.exit({serve_cmd_rc!r})

sys.exit(0)
""",
            encoding="utf-8",
        )
        ts_sh = os.path.join(sub_dir, "fake-tailscale")
        Path(ts_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{ts_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(ts_sh, 0o755)

        sys_py = os.path.join(sub_dir, "fake_systemctl.py")
        Path(sys_py).write_text(
            f"""import sys
args = sys.argv[1:]
if args[:2] == ["is-active", "tailscaled"]:
    if {systemctl_active!r}:
        print("active")
        sys.exit(0)
    print("inactive")
    sys.exit(3)
sys.exit(0)
""",
            encoding="utf-8",
        )
        sys_sh = os.path.join(sub_dir, "fake-systemctl")
        Path(sys_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{sys_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(sys_sh, 0o755)
        return ts_sh, sys_sh, calls_file, seen_key_file

    def _service(
        self,
        *,
        tailscale_bin: str,
        systemctl_bin: str = "systemctl",
        target_reachable: bool = True,
    ) -> rb.RuntimeService:
        return rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=self.docker_sh,
            git_bin=self.git_sh,
            systemctl_bin=systemctl_bin,
            tailscale_bin=tailscale_bin,
            tailscale_target_url="http://127.0.0.1:3001",
            tailscale_target_checker=lambda _h, _p: target_reachable,
            runtime_token="secret-token-for-unit-test-1234",
        )

    def test_tailscale_key_redaction(self) -> None:
        raw = "auth=tskey-auth-kSecret1234567890 api=tskey-api-kApiSecret987654"
        redacted = rb.redact_secrets(raw)
        self.assertNotIn("tskey-auth-kSecret1234567890", redacted)
        self.assertNotIn("tskey-api-kApiSecret987654", redacted)
        self.assertIn("[REDACTED]", redacted)

    def test_tailscale_status_variants(self) -> None:
        # 1. Not installed
        svc_missing = self._service(
            tailscale_bin=os.path.join(self.tmp_dir, "does-not-exist-tailscale")
        )
        missing_status = svc_missing.tailscale_status()
        self.assertFalse(missing_status["installed"])
        self.assertFalse(missing_status["connected"])
        self.assertEqual(missing_status["backendState"], "not_installed")

        # 2. Daemon stopped (non-JSON error)
        ts_stopped, sys_stopped, _, _ = self._make_fake_tailscale(
            status_rc=1,
            status_stderr="failed to connect to local tailscaled; it doesn't appear to be running",
        )
        stopped_status = self._service(
            tailscale_bin=ts_stopped, systemctl_bin=sys_stopped
        ).tailscale_status()
        self.assertTrue(stopped_status["installed"])
        self.assertFalse(stopped_status["serviceActive"])
        self.assertFalse(stopped_status["connected"])
        self.assertEqual(stopped_status["backendState"], "stopped")

        # 3. NeedsLogin with loginUrl (must NOT redact loginUrl!) and non-zero rc
        ts_login, sys_login, _, _ = self._make_fake_tailscale(
            status_rc=1,
            status_stdout=json.dumps(
                {
                    "Version": "1.78.0",
                    "BackendState": "NeedsLogin",
                    "AuthURL": "https://login.tailscale.com/a/abc987def",
                    "Self": {"HostName": "box", "DNSName": "", "TailscaleIPs": []},
                    "CertDomains": [],
                }
            ),
        )
        login_status = self._service(
            tailscale_bin=ts_login, systemctl_bin=sys_login
        ).tailscale_status()
        self.assertTrue(login_status["installed"])
        self.assertTrue(login_status["serviceActive"])
        self.assertFalse(login_status["connected"])
        self.assertEqual(login_status["backendState"], "needs_login")
        self.assertEqual(
            login_status["loginUrl"], "https://login.tailscale.com/a/abc987def"
        )

        # 4. Connected without Serve
        running_json = json.dumps(
            {
                "Version": "1.78.0",
                "BackendState": "Running",
                "Self": {
                    "HostName": "my-vps",
                    "DNSName": "my-vps.tail42.ts.net.",
                    "TailscaleIPs": ["100.64.10.5", "fd7a:115c:a1e0::5"],
                },
                "CurrentTailnet": {
                    "Name": "tail42.ts.net",
                    "MagicDNSSuffix": "tail42.ts.net",
                    "MagicDNSEnabled": True,
                },
                "CertDomains": ["my-vps.tail42.ts.net"],
            }
        )
        ts_conn, sys_conn, _, _ = self._make_fake_tailscale(
            status_stdout=running_json, serve_stdout="{}"
        )
        conn_status = self._service(
            tailscale_bin=ts_conn, systemctl_bin=sys_conn
        ).tailscale_status()
        self.assertTrue(conn_status["connected"])
        self.assertEqual(conn_status["tailscaleIp"], "100.64.10.5")
        self.assertEqual(conn_status["dnsName"], "my-vps.tail42.ts.net")
        self.assertTrue(conn_status["magicDnsEnabled"])
        self.assertTrue(conn_status["httpsCertsAvailable"])
        self.assertFalse(conn_status["serveEnabled"])
        self.assertIsNone(conn_status["serveConflict"])

        # 5. Connected with Serve matching http://127.0.0.1:3001
        ts_serve, sys_serve, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:3001"}}
                        }
                    }
                }
            ),
        )
        serve_status = self._service(
            tailscale_bin=ts_serve, systemctl_bin=sys_serve
        ).tailscale_status()
        self.assertTrue(serve_status["serveEnabled"])
        self.assertEqual(serve_status["serveUrl"], "https://my-vps.tail42.ts.net")
        self.assertEqual(serve_status["mcpUrl"], "https://my-vps.tail42.ts.net/mcp")
        self.assertIsNone(serve_status["serveConflict"])

        # 6. Connected with port 443 conflict
        ts_conflict, sys_conflict, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:9000"}}
                        }
                    }
                }
            ),
        )
        conflict_status = self._service(
            tailscale_bin=ts_conflict, systemctl_bin=sys_conflict
        ).tailscale_status()
        self.assertFalse(conflict_status["serveEnabled"])
        self.assertEqual(conflict_status["serveConflict"], "http://127.0.0.1:9000")

    def test_set_tailscale_serve_enable_disable_conflict_and_errors(self) -> None:
        running_json = json.dumps(
            {
                "BackendState": "Running",
                "Self": {
                    "HostName": "my-vps",
                    "DNSName": "my-vps.tail42.ts.net.",
                    "TailscaleIPs": ["100.64.10.5"],
                },
                "CurrentTailnet": {"Name": "tail42.ts.net", "MagicDNSEnabled": True},
                "CertDomains": ["my-vps.tail42.ts.net"],
            }
        )

        # Enable succeeds and passes --bg --https=443 http://127.0.0.1:3001
        ts_ok, sys_ok, calls_file, _ = self._make_fake_tailscale(
            status_stdout=running_json, serve_stdout="{}", serve_stateful=True
        )
        svc_ok = self._service(tailscale_bin=ts_ok, systemctl_bin=sys_ok)
        res_on = svc_ok.set_tailscale_serve({"enabled": True})
        self.assertTrue(res_on["ok"])
        res_off = svc_ok.set_tailscale_serve({"enabled": False})
        self.assertTrue(res_off["ok"])
        calls = [
            json.loads(line)
            for line in Path(calls_file).read_text(encoding="utf-8").splitlines()
        ]
        self.assertIn(
            ["serve", "--bg", "--https=443", "http://127.0.0.1:3001"], calls
        )
        self.assertIn(["serve", "--https=443", "--set-path=/", "off"], calls)

        # /mcp path conflict is detected even when / points to VPSAgent, and force=True clears /mcp
        ts_mcp_conflict, sys_mcp_conflict, calls_mcp_conflict, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {"Proxy": "http://127.0.0.1:3001"},
                                "/mcp": {"Proxy": "http://127.0.0.1:9000"},
                            }
                        }
                    }
                }
            ),
        )
        svc_mcp_conflict = self._service(
            tailscale_bin=ts_mcp_conflict, systemctl_bin=sys_mcp_conflict
        )
        mcp_conflict_status = svc_mcp_conflict.tailscale_status()
        self.assertFalse(mcp_conflict_status["serveEnabled"])
        self.assertEqual(
            mcp_conflict_status["serveConflict"], "/mcp -> http://127.0.0.1:9000"
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_mcp_conflict:
            svc_mcp_conflict.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_mcp_conflict.exception.status_code, 409)
        svc_mcp_conflict.set_tailscale_serve({"enabled": True, "force": True})
        mcp_calls = [
            json.loads(line)
            for line in Path(calls_mcp_conflict).read_text(encoding="utf-8").splitlines()
        ]
        serve_idx = mcp_calls.index(
            ["serve", "--bg", "--https=443", "http://127.0.0.1:3001"]
        )
        rm_mcp_idx = mcp_calls.index(
            ["serve", "--https=443", "--set-path=/mcp", "off"]
        )
        self.assertLess(serve_idx, rm_mcp_idx)

        # Conflict returns 409 unless force=True
        ts_conflict, sys_conflict, calls_conflict, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:9000"}}
                        }
                    }
                }
            ),
        )
        svc_conflict = self._service(
            tailscale_bin=ts_conflict, systemctl_bin=sys_conflict
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_conflict:
            svc_conflict.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_conflict.exception.status_code, 409)
        forced = svc_conflict.set_tailscale_serve({"enabled": True, "force": True})
        self.assertTrue(forced["ok"])
        conflict_calls = [
            json.loads(line)
            for line in Path(calls_conflict).read_text(encoding="utf-8").splitlines()
        ]
        self.assertIn(
            ["serve", "--bg", "--https=443", "http://127.0.0.1:3001"], conflict_calls
        )

        # Unreachable loopback target returns 422
        svc_unreach = self._service(
            tailscale_bin=ts_ok, systemctl_bin=sys_ok, target_reachable=False
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_unreach:
            svc_unreach.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_unreach.exception.status_code, 422)

        # Tailscale admin enablement link surfaced cleanly on error
        ts_admin_err, sys_admin_err, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout="{}",
            serve_cmd_rc=1,
            serve_cmd_stderr="Serve is not enabled on your tailnet. To enable, visit: https://login.tailscale.com/f/serve?node=n123",
        )
        svc_admin_err = self._service(
            tailscale_bin=ts_admin_err, systemctl_bin=sys_admin_err
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_admin:
            svc_admin_err.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_admin.exception.status_code, 422)
        self.assertIn(
            "https://login.tailscale.com/f/serve?node=n123",
            str(cm_admin.exception),
        )

        # Even when tailscale serve exits 0 after printing instructions, must fail closed (422)
        ts_zero_exit, sys_zero_exit, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout="{}",
            serve_cmd_rc=0,
            serve_cmd_stderr="To enable Serve, visit: https://login.tailscale.com/f/serve?node=zero",
        )
        svc_zero_exit = self._service(
            tailscale_bin=ts_zero_exit, systemctl_bin=sys_zero_exit
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_zero:
            svc_zero_exit.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_zero.exception.status_code, 422)
        self.assertIn(
            "https://login.tailscale.com/f/serve?node=zero",
            str(cm_zero.exception),
        )

    def test_connect_tailscale_login_and_authkey_security(self) -> None:
        needs_login_json = json.dumps(
            {
                "BackendState": "Stopped",
                "Self": {"HostName": "my-vps", "DNSName": "", "TailscaleIPs": []},
            }
        )
        ts_login, sys_login, _, _ = self._make_fake_tailscale(
            status_stdout=needs_login_json,
            up_rc=0,
            up_stderr="To authenticate, visit:\n\thttps://login.tailscale.com/a/interactive777\n",
        )
        svc_login = self._service(tailscale_bin=ts_login, systemctl_bin=sys_login)
        login_res = svc_login.connect_tailscale({"mode": "login"})
        self.assertTrue(login_res["ok"])
        self.assertEqual(
            login_res["loginUrl"], "https://login.tailscale.com/a/interactive777"
        )

        # authkey uses --auth-key=file:<tmp>, deletes temp file, and scrubs key from errors
        secret_key = "tskey-auth-kSuperSecretUnitKey-9999"
        ts_key_err, sys_key_err, calls_file, seen_key_file = self._make_fake_tailscale(
            status_stdout=needs_login_json,
            up_rc=1,
            up_stderr=f"invalid key {secret_key}",
        )
        svc_key_err = self._service(
            tailscale_bin=ts_key_err, systemctl_bin=sys_key_err
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_err:
            svc_key_err.connect_tailscale({"mode": "authkey", "authKey": secret_key})
        self.assertEqual(cm_err.exception.status_code, 422)
        self.assertNotIn(secret_key, str(cm_err.exception))

        calls = [
            json.loads(line)
            for line in Path(calls_file).read_text(encoding="utf-8").splitlines()
        ]
        up_call = next(c for c in calls if c[:1] == ["up"])
        auth_arg = next(a for a in up_call if a.startswith("--auth-key=file:"))
        self.assertNotIn(secret_key, " ".join(up_call))
        temp_key_path = auth_arg.split(":", 1)[1]
        self.assertFalse(os.path.exists(temp_key_path))
        self.assertEqual(
            Path(seen_key_file).read_text(encoding="utf-8"),
            secret_key,
        )

        # Invalid authKey returns 400
        with self.assertRaises(rb.BridgeRequestError) as cm_bad:
            svc_key_err.connect_tailscale(
                {"mode": "authkey", "authKey": "bad-invalid-key"}
            )
        self.assertEqual(cm_bad.exception.status_code, 400)

    def test_tailscale_serve_explicit_mcp_mount_and_bare_mcp_rejection(self) -> None:
        running_json = json.dumps(
            {
                "BackendState": "Running",
                "Self": {
                    "HostName": "my-vps",
                    "DNSName": "my-vps.tail42.ts.net.",
                    "TailscaleIPs": ["100.64.10.5"],
                },
                "CurrentTailnet": {"Name": "tail42.ts.net", "MagicDNSEnabled": True},
                "CertDomains": ["my-vps.tail42.ts.net"],
            }
        )

        # Explicit /mcp -> http://127.0.0.1:3001/mcp is accepted as working alongside sibling /wiki,
        # and disabling Serve removes both / and /mcp while keeping /wiki.
        ts_explicit, sys_explicit, calls_explicit, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {"Proxy": "http://127.0.0.1:3001"},
                                "/mcp": {"Proxy": "http://127.0.0.1:3001/mcp"},
                                "/wiki": {"Proxy": "http://127.0.0.1:8080"},
                            }
                        }
                    }
                }
            ),
        )
        svc_explicit = self._service(
            tailscale_bin=ts_explicit, systemctl_bin=sys_explicit
        )
        explicit_status = svc_explicit.tailscale_status()
        self.assertTrue(explicit_status["serveEnabled"])
        self.assertIsNone(explicit_status["serveConflict"])

        off_res = svc_explicit.set_tailscale_serve({"enabled": False})
        self.assertTrue(off_res["ok"])
        self.assertFalse(off_res["status"]["serveEnabled"])
        explicit_calls = [
            json.loads(line)
            for line in Path(calls_explicit).read_text(encoding="utf-8").splitlines()
        ]
        self.assertIn(["serve", "--https=443", "--set-path=/", "off"], explicit_calls)
        self.assertIn(["serve", "--https=443", "--set-path=/mcp", "off"], explicit_calls)

        # Bare /mcp -> http://127.0.0.1:3001 (missing /mcp suffix) is flagged as a conflict
        # because Tailscale strips /mcp before proxying upstream.
        ts_bare, sys_bare, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {"Proxy": "http://127.0.0.1:3001"},
                                "/mcp": {"Proxy": "http://127.0.0.1:3001"},
                            }
                        }
                    }
                }
            ),
        )
        bare_status = self._service(
            tailscale_bin=ts_bare, systemctl_bin=sys_bare
        ).tailscale_status()
        self.assertFalse(bare_status["serveEnabled"])
        self.assertEqual(bare_status["serveConflict"], "/mcp -> http://127.0.0.1:3001")

    def test_tailscale_serve_failed_replacement_preserves_existing_mcp_route(
        self,
    ) -> None:
        running_json = json.dumps(
            {
                "BackendState": "Running",
                "Self": {
                    "HostName": "my-vps",
                    "DNSName": "my-vps.tail42.ts.net.",
                    "TailscaleIPs": ["100.64.10.5"],
                },
                "CurrentTailnet": {"Name": "tail42.ts.net", "MagicDNSEnabled": True},
                "CertDomains": ["my-vps.tail42.ts.net"],
            }
        )
        initial_serve = json.dumps(
            {
                "Web": {
                    "my-vps.tail42.ts.net:443": {
                        "Handlers": {
                            "/mcp": {"Proxy": "http://127.0.0.1:9000"},
                        }
                    }
                }
            }
        )

        # Zero-exit with HTTPS approval link must fail closed AND never delete existing /mcp route
        ts_https_req, sys_https_req, calls_https_req, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_apply_state=False,
            serve_stdout=initial_serve,
            serve_cmd_rc=0,
            serve_cmd_stderr="To enable HTTPS, visit: https://login.tailscale.com/f/serve?node=httpsreq",
        )
        svc_https_req = self._service(
            tailscale_bin=ts_https_req, systemctl_bin=sys_https_req
        )
        with self.assertRaises(rb.BridgeRequestError) as cm_https:
            svc_https_req.set_tailscale_serve({"enabled": True, "force": True})
        self.assertEqual(cm_https.exception.status_code, 422)
        self.assertIn(
            "https://login.tailscale.com/f/serve?node=httpsreq",
            str(cm_https.exception),
        )
        calls_zero = [
            json.loads(line)
            for line in Path(calls_https_req).read_text(encoding="utf-8").splitlines()
        ]
        self.assertNotIn(
            ["serve", "--https=443", "--set-path=/mcp", "off"], calls_zero
        )
        preserved = svc_https_req.tailscale_status()
        self.assertEqual(preserved["serveConflict"], "/mcp -> http://127.0.0.1:9000")

        # Non-zero serve failure must likewise leave existing /mcp route intact
        ts_err, sys_err, calls_err, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_stdout=initial_serve,
            serve_cmd_rc=1,
            serve_cmd_stderr="HTTPS cert approval pending",
        )
        svc_err = self._service(tailscale_bin=ts_err, systemctl_bin=sys_err)
        with self.assertRaises(rb.BridgeRequestError) as cm_err:
            svc_err.set_tailscale_serve({"enabled": True, "force": True})
        self.assertEqual(cm_err.exception.status_code, 422)
        calls_rc1 = [
            json.loads(line)
            for line in Path(calls_err).read_text(encoding="utf-8").splitlines()
        ]
        self.assertNotIn(
            ["serve", "--https=443", "--set-path=/mcp", "off"], calls_rc1
        )
        self.assertEqual(
            svc_err.tailscale_status()["serveConflict"],
            "/mcp -> http://127.0.0.1:9000",
        )

    def test_tailscale_funnel_and_credential_redaction_in_conflicts(self) -> None:
        running_json = json.dumps(
            {
                "BackendState": "Running",
                "Self": {
                    "HostName": "my-vps",
                    "DNSName": "my-vps.tail42.ts.net.",
                    "TailscaleIPs": ["100.64.10.5"],
                },
                "CurrentTailnet": {"Name": "tail42.ts.net", "MagicDNSEnabled": True},
                "CertDomains": ["my-vps.tail42.ts.net"],
            }
        )

        # Public Funnel active -> serveEnabled must be False until switched to private Serve
        # Realistic Tailscale CLI writes Funnel removal notice to stderr even on success.
        ts_funnel, sys_funnel, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_cmd_rc=0,
            serve_cmd_stderr="Disabled Funnel on port 443; serving privately to your tailnet.\n",
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:3001"}}
                        }
                    },
                    "AllowFunnel": {"my-vps.tail42.ts.net:443": True},
                }
            ),
        )
        svc_funnel = self._service(tailscale_bin=ts_funnel, systemctl_bin=sys_funnel)
        funnel_status = svc_funnel.tailscale_status()
        self.assertFalse(funnel_status["serveEnabled"])
        self.assertIsNone(funnel_status["serveUrl"])
        self.assertIsNone(funnel_status["mcpUrl"])
        self.assertIsNone(funnel_status["serveConflict"])
        self.assertIn("Funnel", funnel_status["detail"] or "")

        switched = svc_funnel.set_tailscale_serve({"enabled": True})
        self.assertTrue(switched["ok"])
        self.assertTrue(switched["status"]["serveEnabled"])
        self.assertEqual(switched["status"]["serveUrl"], "https://my-vps.tail42.ts.net")

        # Public Funnel + non-VPSAgent sibling routes must surface as a port-wide conflict (409)
        # unless force=True, and credentials on sibling routes must be redacted.
        ts_funnel_sib, sys_funnel_sib, calls_funnel_sib, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_cmd_rc=0,
            serve_cmd_stderr="Disabled Funnel on port 443; serving privately to your tailnet.\n",
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {"Proxy": "http://127.0.0.1:3001"},
                                "/status": {
                                    "Proxy": "http://bot:secret99@127.0.0.1:8080/health?key=leakme"
                                },
                            }
                        }
                    },
                    "AllowFunnel": {"my-vps.tail42.ts.net:443": True},
                }
            ),
        )
        svc_funnel_sib = self._service(
            tailscale_bin=ts_funnel_sib, systemctl_bin=sys_funnel_sib
        )
        sib_status = svc_funnel_sib.tailscale_status()
        self.assertFalse(sib_status["serveEnabled"])
        self.assertTrue(
            (sib_status["serveConflict"] or "").startswith(
                "public Funnel sibling routes"
            )
        )
        self.assertIn(
            "/status -> http://[REDACTED]@127.0.0.1:8080/health",
            sib_status["serveConflict"] or "",
        )
        self.assertEqual(
            sib_status["serveConflictDetails"],
            {
                "funnelActive": True,
                "preservedFunnelSiblings": [
                    "/status -> http://[REDACTED]@127.0.0.1:8080/health"
                ],
                "replacedRootRoute": None,
                "removedMcpRoute": None,
            },
        )
        self.assertIn("tailnet only", sib_status["detail"] or "")
        for leaked in ("bot", "secret99", "leakme"):
            self.assertNotIn(leaked, str(sib_status))

        with self.assertRaises(rb.BridgeRequestError) as cm_sib_409:
            svc_funnel_sib.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_sib_409.exception.status_code, 409)
        self.assertIn("entire port 443 listener", str(cm_sib_409.exception))
        for leaked in ("bot", "secret99", "leakme"):
            self.assertNotIn(leaked, str(cm_sib_409.exception))
        sib_calls_before = [
            json.loads(line)
            for line in Path(calls_funnel_sib).read_text(encoding="utf-8").splitlines()
        ]
        self.assertFalse(any(c[:2] == ["serve", "--bg"] for c in sib_calls_before))

        sib_forced = svc_funnel_sib.set_tailscale_serve({"enabled": True, "force": True})
        self.assertTrue(sib_forced["ok"])
        self.assertTrue(sib_forced["status"]["serveEnabled"])
        self.assertIsNone(sib_forced["status"]["serveConflict"])
        self.assertIsNone(sib_forced["status"]["serveConflictDetails"])

        # Public Funnel + preserved sibling /status + conflicting /mcp must separate
        # preserved sibling from removed /mcp route, keep secrets redacted, and preserve /status on force=True
        ts_funnel_mcp, sys_funnel_mcp, calls_funnel_mcp, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_cmd_rc=0,
            serve_cmd_stderr="Disabled Funnel on port 443; serving privately to your tailnet.\n",
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {"Proxy": "http://127.0.0.1:3001"},
                                "/status": {"Proxy": "http://127.0.0.1:8080/health"},
                                "/mcp": {
                                    "Proxy": "http://mcpbot:mcpsecret@127.0.0.1:9000/mcp?tok=mcpquery"
                                },
                            }
                        }
                    },
                    "AllowFunnel": {"my-vps.tail42.ts.net:443": True},
                }
            ),
        )
        svc_funnel_mcp = self._service(
            tailscale_bin=ts_funnel_mcp, systemctl_bin=sys_funnel_mcp
        )
        fm_status = svc_funnel_mcp.tailscale_status()
        self.assertFalse(fm_status["serveEnabled"])
        self.assertIn(
            "public Funnel sibling routes (/status -> http://127.0.0.1:8080/health)",
            fm_status["serveConflict"] or "",
        )
        self.assertIn(
            "removed /mcp route (/mcp -> http://[REDACTED]@127.0.0.1:9000/mcp)",
            fm_status["serveConflict"] or "",
        )
        self.assertEqual(
            fm_status["serveConflictDetails"],
            {
                "funnelActive": True,
                "preservedFunnelSiblings": [
                    "/status -> http://127.0.0.1:8080/health"
                ],
                "replacedRootRoute": None,
                "removedMcpRoute": "/mcp -> http://[REDACTED]@127.0.0.1:9000/mcp",
            },
        )
        self.assertIn("tailnet only", fm_status["detail"] or "")
        self.assertIn("will be removed", fm_status["detail"] or "")
        self.assertIn("even inside your tailnet", fm_status["detail"] or "")
        for leaked in ("mcpbot", "mcpsecret", "mcpquery"):
            self.assertNotIn(leaked, str(fm_status))

        with self.assertRaises(rb.BridgeRequestError) as cm_fm_409:
            svc_funnel_mcp.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_fm_409.exception.status_code, 409)
        self.assertIn("tailnet only", str(cm_fm_409.exception))
        self.assertIn("will be removed", str(cm_fm_409.exception))
        self.assertIn("even inside your tailnet", str(cm_fm_409.exception))
        for leaked in ("mcpbot", "mcpsecret", "mcpquery"):
            self.assertNotIn(leaked, str(cm_fm_409.exception))
        fm_calls_before = [
            json.loads(line)
            for line in Path(calls_funnel_mcp).read_text(encoding="utf-8").splitlines()
        ]
        self.assertFalse(any(c[:2] == ["serve", "--bg"] for c in fm_calls_before))
        self.assertNotIn(
            ["serve", "--https=443", "--set-path=/mcp", "off"], fm_calls_before
        )

        fm_forced = svc_funnel_mcp.set_tailscale_serve({"enabled": True, "force": True})
        self.assertTrue(fm_forced["ok"])
        self.assertTrue(fm_forced["status"]["serveEnabled"])
        self.assertIsNone(fm_forced["status"]["serveConflict"])
        self.assertIsNone(fm_forced["status"]["serveConflictDetails"])
        fm_state = json.loads(
            (Path(calls_funnel_mcp).parent / "ts-serve-state.json").read_text(
                encoding="utf-8"
            )
        )
        fm_handlers = fm_state["Web"]["my-vps.tail42.ts.net:443"]["Handlers"]
        self.assertEqual(fm_handlers["/"], {"Proxy": "http://127.0.0.1:3001"})
        self.assertEqual(
            fm_handlers["/status"], {"Proxy": "http://127.0.0.1:8080/health"}
        )
        self.assertNotIn("/mcp", fm_handlers)
        self.assertFalse(fm_state["AllowFunnel"]["my-vps.tail42.ts.net:443"])

        # Public Funnel + preserved sibling + conflicting / + conflicting /mcp
        ts_funnel_all, sys_funnel_all, calls_funnel_all, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            serve_cmd_rc=0,
            serve_cmd_stderr="Disabled Funnel on port 443; serving privately to your tailnet.\n",
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {"Proxy": "http://127.0.0.1:9000"},
                                "/status": {"Proxy": "http://127.0.0.1:8080/health"},
                                "/mcp": {"Proxy": "http://127.0.0.1:9001/mcp"},
                            }
                        }
                    },
                    "AllowFunnel": {"my-vps.tail42.ts.net:443": True},
                }
            ),
        )
        svc_funnel_all = self._service(
            tailscale_bin=ts_funnel_all, systemctl_bin=sys_funnel_all
        )
        fa_status = svc_funnel_all.tailscale_status()
        self.assertEqual(
            fa_status["serveConflictDetails"],
            {
                "funnelActive": True,
                "preservedFunnelSiblings": [
                    "/status -> http://127.0.0.1:8080/health"
                ],
                "replacedRootRoute": "/ -> http://127.0.0.1:9000",
                "removedMcpRoute": "/mcp -> http://127.0.0.1:9001/mcp",
            },
        )
        self.assertIn("will be replaced by VPSAgent", fa_status["detail"] or "")
        self.assertIn("will be removed", fa_status["detail"] or "")
        with self.assertRaises(rb.BridgeRequestError) as cm_fa_409:
            svc_funnel_all.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_fa_409.exception.status_code, 409)
        self.assertIn("will be replaced by VPSAgent", str(cm_fa_409.exception))
        self.assertIn("will be removed", str(cm_fa_409.exception))

        fa_forced = svc_funnel_all.set_tailscale_serve({"enabled": True, "force": True})
        self.assertTrue(fa_forced["ok"])
        self.assertTrue(fa_forced["status"]["serveEnabled"])
        fa_state = json.loads(
            (Path(calls_funnel_all).parent / "ts-serve-state.json").read_text(
                encoding="utf-8"
            )
        )
        fa_handlers = fa_state["Web"]["my-vps.tail42.ts.net:443"]["Handlers"]
        self.assertEqual(fa_handlers["/"], {"Proxy": "http://127.0.0.1:3001"})
        self.assertEqual(
            fa_handlers["/status"], {"Proxy": "http://127.0.0.1:8080/health"}
        )
        self.assertNotIn("/mcp", fa_handlers)

        # If Funnel stays active after serve command, fail closed with 422
        ts_stuck, sys_stuck, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stateful=True,
            keep_funnel_on_serve=True,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {"/": {"Proxy": "http://127.0.0.1:3001"}}
                        }
                    },
                    "AllowFunnel": {"my-vps.tail42.ts.net:443": True},
                }
            ),
        )
        svc_stuck = self._service(tailscale_bin=ts_stuck, systemctl_bin=sys_stuck)
        with self.assertRaises(rb.BridgeRequestError) as cm_stuck:
            svc_stuck.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_stuck.exception.status_code, 422)
        self.assertIn("Funnel", str(cm_stuck.exception))

        # Proxy URL credentials & query secrets are redacted from status and 409 conflict messages
        ts_creds, sys_creds, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {
                                    "Proxy": "http://admin:supersecret@127.0.0.1:9000/app?token=querysecret"
                                },
                                "/mcp": {
                                    "Proxy": "http://tokensecret@127.0.0.1:9000/mcp?code=fragsecret#hash"
                                },
                            }
                        }
                    }
                }
            ),
        )
        svc_creds = self._service(tailscale_bin=ts_creds, systemctl_bin=sys_creds)
        cred_status = svc_creds.tailscale_status()
        self.assertIn("[REDACTED]@127.0.0.1:9000/mcp", cred_status["serveConflict"] or "")
        for leaked in (
            "admin",
            "supersecret",
            "querysecret",
            "tokensecret",
            "fragsecret",
            "hash",
        ):
            self.assertNotIn(leaked, str(cred_status))
        with self.assertRaises(rb.BridgeRequestError) as cm_cred_409:
            svc_creds.set_tailscale_serve({"enabled": True})
        self.assertEqual(cm_cred_409.exception.status_code, 409)
        for leaked in ("tokensecret", "fragsecret", "hash"):
            self.assertNotIn(leaked, str(cm_cred_409.exception))

        # Root-only proxy URL with credentials & query string also redacts cleanly
        ts_root_creds, sys_root_creds, _, _ = self._make_fake_tailscale(
            status_stdout=running_json,
            serve_stdout=json.dumps(
                {
                    "Web": {
                        "my-vps.tail42.ts.net:443": {
                            "Handlers": {
                                "/": {
                                    "Proxy": "http://admin:supersecret@127.0.0.1:9000/app?token=querysecret#frag"
                                }
                            }
                        }
                    }
                }
            ),
        )
        root_cred_status = self._service(
            tailscale_bin=ts_root_creds, systemctl_bin=sys_root_creds
        ).tailscale_status()
        self.assertEqual(
            root_cred_status["serveConflict"],
            "http://[REDACTED]@127.0.0.1:9000/app",
        )
        for leaked in ("admin", "supersecret", "querysecret", "frag"):
            self.assertNotIn(leaked, str(root_cred_status))


class TestCoreOperationsBridge(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.mkdtemp(prefix="vpsagent-alpha2-py-")
        self.vpsagent_root = os.path.join(self.tmp_dir, "vpsagent")
        self.apps_root = os.path.join(self.vpsagent_root, "apps")
        self.caddy_core_dir = os.path.join(self.vpsagent_root, "caddy", "core.d")
        self.caddy_apps_dir = os.path.join(self.vpsagent_root, "caddy", "apps.d")
        os.makedirs(self.apps_root, exist_ok=True)
        os.makedirs(self.caddy_core_dir, exist_ok=True)
        os.makedirs(self.caddy_apps_dir, exist_ok=True)
        self.state_file = os.path.join(self.tmp_dir, "docker-state.json")
        self.calls_file = os.path.join(self.tmp_dir, "docker-calls.jsonl")
        Path(self.state_file).write_text(
            json.dumps(
                {
                    "images": {},
                    "allImageIds": [],
                    "buildSeq": 0,
                    "failBuild": False,
                    "runningProjects": [],
                    "serviceStates": {},
                    "failPgDump": False,
                    "oversizedPgDump": False,
                }
            ),
            encoding="utf-8",
        )

        git_py = os.path.join(self.tmp_dir, "fake_git.py")
        Path(git_py).write_text(
            """import os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    with open(os.path.join(dst, "Dockerfile"), "w", encoding="utf-8") as fh:
        fh.write("FROM alpine:3.20\\n")
    sys.exit(0)
if "rev-parse" in args:
    if "--abbrev-ref" in args:
        print("main")
    else:
        print("deadbeef1234567890abcdef1234567890abcdef")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        self.git_sh = os.path.join(self.tmp_dir, "fake-git")
        Path(self.git_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(self.git_sh, 0o755)

        docker_py = os.path.join(self.tmp_dir, "fake_docker.py")
        Path(docker_py).write_text(
            f"""import json, os, sys
state_file = {self.state_file!r}
calls_file = {self.calls_file!r}
args = sys.argv[1:]
with open(calls_file, "a", encoding="utf-8") as cfh:
    cfh.write(json.dumps(args) + "\\n")

with open(state_file, "r", encoding="utf-8") as fh:
    st = json.load(fh)

def save():
    with open(state_file, "w", encoding="utf-8") as fh:
        json.dump(st, fh)

if args[:1] == ["build"]:
    if st.get("failBuild"):
        sys.stderr.write("Simulated build error\\n")
        sys.exit(1)
    tag = args[args.index("-t") + 1]
    st["buildSeq"] += 1
    img_id = f"sha256:img{{st['buildSeq']}}"
    st["images"][tag] = img_id
    if img_id not in st.setdefault("allImageIds", []):
        st["allImageIds"].append(img_id)
    save()
    print(f"Built {{tag}} -> {{st['images'][tag]}}")
    sys.exit(0)

if args[:2] == ["image", "inspect"]:
    ref = args[-1]
    img_id = st["images"].get(ref)
    if not img_id:
        sys.exit(1)
    print(img_id)
    sys.exit(0)

if args[:1] == ["tag"]:
    src, dst = args[1], args[2]
    # Support tagging by sha256 id or tag name
    resolved = src if src.startswith("sha256:") else st["images"].get(src)
    if not resolved:
        sys.exit(1)
    st["images"][dst] = resolved
    save()
    sys.exit(0)

if args[:1] == ["rmi"]:
    for target in args[1:]:
        if not target.startswith("-"):
            st["images"].pop(target, None)
    save()
    sys.exit(0)

if args[:2] == ["image", "prune"]:
    if "-a" not in args:
        referenced = set(st["images"].values())
        st["allImageIds"] = [i for i in st.get("allImageIds", []) if i in referenced]
        save()
    print("Total reclaimed space: 12MB")
    sys.exit(0)

if args[:2] in (["container", "prune"], ["builder", "prune"], ["volume", "prune"]):
    print("Total reclaimed space: 0B")
    sys.exit(0)

if args[:1] == ["compose"]:
    proj = args[args.index("-p") + 1] if "-p" in args else ""
    if "up" in args:
        if proj not in st["runningProjects"]:
            st["runningProjects"].append(proj)
        save()
        sys.exit(0)
    if "ps" in args:
        svc_rows = st.get("serviceStates", {{}}).get(proj)
        if svc_rows is not None:
            target_svc = args[-1] if args[-1] in ("postgres", "redis", "app") else None
            for row in svc_rows:
                if target_svc is None or row.get("Service") == target_svc:
                    print(json.dumps(row))
        elif proj in st["runningProjects"]:
            print(json.dumps({{"Name": proj, "State": "running", "Health": "healthy", "ExitCode": 0}}))
        sys.exit(0)
    if "stop" in args:
        st["runningProjects"] = [name for name in st["runningProjects"] if name != proj]
        save()
        sys.exit(0)
    if "exec" in args:
        if "pg_isready" in args[-1]:
            sys.exit(0)
        if st.get("failPgDump"):
            sys.stderr.write("pg_dump: simulated connection refused\\n")
            sys.exit(1)
        if st.get("oversizedPgDump"):
            chunk = b"X" * (1024 * 1024)
            try:
                for _ in range(210):
                    sys.stdout.buffer.write(chunk)
                    sys.stdout.buffer.flush()
            except BrokenPipeError:
                pass
            sys.exit(0)
        if st.get("noisyPgDumpStderr"):
            # >128 KiB of stderr exceeds typical 64 KiB OS pipe buffer; must not deadlock stdout
            sys.stderr.write("NOTICE: verbose pg_dump trace\\n" * 6000)
            sys.stderr.flush()
        sys.stdout.write("-- PostgreSQL database dump\\nSELECT 1;\\n")
        sys.exit(0)

sys.exit(0)
""",
            encoding="utf-8",
        )
        self.docker_sh = os.path.join(self.tmp_dir, "fake-docker")
        Path(self.docker_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(self.docker_sh, 0o755)

        self.svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_apps_dir,
            caddy_core_dir=self.caddy_core_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=self.docker_sh,
            git_bin=self.git_sh,
            vpsagent_root=self.vpsagent_root,
            runtime_token="alpha2-python-bridge-secret-token",
            enable_host_admin=True,
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _write_minimal_app(self, slug: str, *, with_postgres: bool = False) -> None:
        app_dir = os.path.join(self.apps_root, slug)
        os.makedirs(os.path.join(app_dir, "data"), exist_ok=True)
        compose_lines = [
            "services:",
            "  app:",
            f'    image: "vpsagent-app-{slug}:latest"',
            f'    container_name: "vpsagent-app-{slug}"',
            "    restart: unless-stopped",
            "    env_file:",
            "      - .env",
            "    volumes:",
            "      - ./data:/app/data:rw",
            '    cpus: "0.5"',
            '    mem_limit: "256m"',
            "    cap_drop:",
            "      - ALL",
            "    security_opt:",
            "      - no-new-privileges:true",
            "    networks:",
            "      - app_net",
        ]
        if with_postgres:
            os.makedirs(os.path.join(app_dir, "data", "postgres"), exist_ok=True)
            Path(os.path.join(app_dir, "data", "postgres", "PG_VERSION")).write_text(
                "16\n", encoding="utf-8"
            )
            compose_lines.extend(
                [
                    "  postgres:",
                    '    image: "postgres:16-alpine"',
                    f'    container_name: "vpsagent-app-{slug}-postgres"',
                    "    restart: unless-stopped",
                    '    user: "70:70"',
                    "    volumes:",
                    "      - ./data/postgres:/var/lib/postgresql/data:rw",
                    '    cpus: "0.5"',
                    '    mem_limit: "256m"',
                    "    cap_drop:",
                    "      - ALL",
                    "    security_opt:",
                    "      - no-new-privileges:true",
                    "    networks:",
                    "      - app_net",
                ]
            )
        compose_lines.extend(["networks:", "  app_net:", "    driver: bridge", ""])
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            "\n".join(compose_lines), encoding="utf-8"
        )
        Path(os.path.join(app_dir, ".env")).write_text(
            "APP_PORT='8080'\nTOP_SECRET='never-put-in-backup'\nPOSTGRES_DB='app_db'\nPOSTGRES_USER='vps_user'\nPOSTGRES_PASSWORD='pg_secret_password'\n",
            encoding="utf-8",
        )
        Path(os.path.join(app_dir, "probe.json")).write_text(
            json.dumps({"probeHttp": True, "internalPort": 8080, "probePath": "/"}),
            encoding="utf-8",
        )
        Path(os.path.join(app_dir, "data", "hello.txt")).write_text(
            "persistent app data", encoding="utf-8"
        )

    def test_start_and_rollback_skip_recursive_chown_for_existing_owned_volumes(self) -> None:
        """Warm starts and rollbacks stay O(1) when the volume root already has the target owner."""
        slug = "warm-rb"
        self._write_minimal_app(slug)
        app_dir = os.path.join(self.apps_root, slug)
        data_dir = os.path.join(app_dir, "data")
        os.makedirs(os.path.join(data_dir, "nested", "deep"), exist_ok=True)
        Path(os.path.join(data_dir, "nested", "deep", "big.bin")).write_text(
            "existing data", encoding="utf-8"
        )
        if os.geteuid() == 0:  # An app may not run as root, so its folder is not root's either.
            os.chown(data_dir, 1000, 1000)
        st = os.lstat(data_dir)
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        compose_text = Path(compose_path).read_text(encoding="utf-8").replace(
            '    restart: unless-stopped\n',
            f'    restart: unless-stopped\n    user: "{st.st_uid}:{st.st_gid}"\n',
            1,
        )
        Path(compose_path).write_text(compose_text, encoding="utf-8")

        for _ in range(2):
            self.svc.build_git(
                {
                    "slug": slug,
                    "gitRepoUrl": f"https://github.com/acme/{slug}.git",
                }
            )

        with mock.patch.object(rb.os, "geteuid", return_value=0, create=True), mock.patch.object(
            rb, "_chown_tree_no_follow"
        ) as walk_mock:
            start_res = self.svc.lifecycle({"slug": slug, "action": "start"})
            self.assertEqual(start_res["status"], "running")
            walk_mock.assert_not_called()

            rb_res = self.svc.rollback_app({"slug": slug})
            self.assertTrue(rb_res["ok"])
            self.assertEqual(rb_res["status"], "running")
            walk_mock.assert_not_called()

    def test_build_git_rollback_and_protected_docker_cleanup(self) -> None:
        self._write_minimal_app("demo-rb")
        with self.assertRaises(rb.BridgeRequestError) as cm_missing:
            self.svc.rollback_app({"slug": "demo-rb"})
        self.assertEqual(cm_missing.exception.status_code, 404)

        # Build #1 -> no previous image yet
        b1 = self.svc.build_git(
            {
                "slug": "demo-rb",
                "gitRepoUrl": "https://github.com/acme/demo-rb.git",
            }
        )
        self.assertFalse(b1["previousImageSaved"])

        # Build #2 -> saves build #1 as :previous
        b2 = self.svc.build_git(
            {
                "slug": "demo-rb",
                "gitRepoUrl": "https://github.com/acme/demo-rb.git",
            }
        )
        self.assertTrue(b2["previousImageSaved"])
        st = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertEqual(st["images"]["vpsagent-app-demo-rb:latest"], "sha256:img2")
        self.assertEqual(st["images"]["vpsagent-app-demo-rb:previous"], "sha256:img1")

        # Failed build #3 leaves :latest and :previous intact
        st["failBuild"] = True
        Path(self.state_file).write_text(json.dumps(st), encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError):
            self.svc.build_git(
                {
                    "slug": "demo-rb",
                    "gitRepoUrl": "https://github.com/acme/demo-rb.git",
                }
            )
        st_after_fail = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertEqual(
            st_after_fail["images"]["vpsagent-app-demo-rb:previous"], "sha256:img1"
        )

        # docker_cleanup protects vpsagent.managed=true images
        self.svc.docker_cleanup({"pruneImages": True})
        calls = [
            json.loads(line)
            for line in Path(self.calls_file).read_text(encoding="utf-8").splitlines()
        ]
        self.assertIn(
            ["image", "prune", "-af", "--filter", "label!=vpsagent.managed=true"],
            calls,
        )

        # Rollback swaps :previous <-> :latest and brings compose up
        rb_res = self.svc.rollback_app({"slug": "demo-rb"})
        self.assertTrue(rb_res["ok"])
        self.assertTrue(rb_res["swapped"])
        self.assertEqual(rb_res["status"], "running")
        st_after_rb = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertEqual(
            st_after_rb["images"]["vpsagent-app-demo-rb:latest"], "sha256:img1"
        )
        self.assertEqual(
            st_after_rb["images"]["vpsagent-app-demo-rb:previous"], "sha256:img2"
        )

        # Build #3 supersedes img2 -> docker_cleanup reclaims dangling img2 while keeping :latest (img3) & :previous (img1)
        st_after_rb["failBuild"] = False
        Path(self.state_file).write_text(json.dumps(st_after_rb), encoding="utf-8")
        b3 = self.svc.build_git(
            {
                "slug": "demo-rb",
                "gitRepoUrl": "https://github.com/acme/demo-rb.git",
            }
        )
        self.assertTrue(b3["previousImageSaved"])
        self.svc.docker_cleanup({"pruneImages": True})
        calls_after = [
            json.loads(line)
            for line in Path(self.calls_file).read_text(encoding="utf-8").splitlines()
        ]
        self.assertIn(["image", "prune", "-f"], calls_after)
        st_after_prune = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertEqual(
            sorted(st_after_prune["allImageIds"]), ["sha256:img1", "sha256:img3"]
        )

        # previousMode="preserve" keeps :previous intact; previousMode="clear" removes :previous
        b4 = self.svc.build_git(
            {
                "slug": "demo-rb",
                "gitRepoUrl": "https://github.com/acme/demo-rb.git",
                "previousMode": "preserve",
            }
        )
        self.assertFalse(b4["previousImageSaved"])
        st_preserve = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertEqual(
            st_preserve["images"]["vpsagent-app-demo-rb:previous"], "sha256:img1"
        )

        b5 = self.svc.build_git(
            {
                "slug": "demo-rb",
                "gitRepoUrl": "https://github.com/acme/demo-rb.git",
                "previousMode": "clear",
            }
        )
        self.assertFalse(b5["previousImageSaved"])
        st_clear = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertNotIn("vpsagent-app-demo-rb:previous", st_clear["images"])
        self.assertIn("vpsagent-app-demo-rb:latest", st_clear["images"])

        # remove_workload deletes both :latest and :previous tags
        self.svc.remove_workload({"slug": "demo-rb", "removeFiles": True})
        st_removed = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        self.assertNotIn("vpsagent-app-demo-rb:latest", st_removed["images"])
        self.assertNotIn("vpsagent-app-demo-rb:previous", st_removed["images"])

    def test_packing_a_backup_frees_each_copy_as_soon_as_it_is_in_the_archive(self) -> None:
        staging = os.path.join(self.tmp_dir, "staging-frees-space")
        os.makedirs(os.path.join(staging, "data"))
        contents = {"manifest.json": b"{}", "data/a.bin": b"a" * 5000, "data/b.bin": b"b" * 5000}
        for name, content in contents.items():
            with open(os.path.join(staging, name), "wb") as fh:
                fh.write(content)

        tar_path = self.svc._package_staging_dir_to_tar_gz(staging, "stem")
        self.addCleanup(os.unlink, tar_path)

        with tarfile.open(tar_path) as archive:
            packed = {m.name: archive.extractfile(m).read() for m in archive.getmembers()}
        self.assertEqual(packed, {f"stem/{name}": content for name, content in contents.items()})
        self.assertEqual([files for _, _, files in os.walk(staging) if files], [])

    def test_app_backup_marks_kept_workspace_as_excluded(self) -> None:
        self._write_minimal_app("ws-app")
        ws_dir = os.path.join(self.apps_root, "ws-app", "workspace")
        os.makedirs(ws_dir, exist_ok=True)
        Path(os.path.join(ws_dir, "project.txt")).write_text("code", encoding="utf-8")
        tar_path, _ = self.svc.create_app_backup({"slug": "ws-app"})
        try:
            with tarfile.open(tar_path, "r:gz") as tf:
                names = tf.getnames()
                manifest_name = next(n for n in names if n.endswith("/manifest.json"))
                manifest = json.loads(tf.extractfile(manifest_name).read().decode("utf-8"))
                restore_name = next(n for n in names if n.endswith("/RESTORE.txt"))
                restore_txt = tf.extractfile(restore_name).read().decode("utf-8")
            self.assertTrue(manifest["workspaceExcluded"])
            self.assertFalse(any("/workspace/" in n for n in names))
            self.assertIn("NOT included: the kept workspace/ folder", restore_txt)
        finally:
            if os.path.exists(tar_path):
                os.unlink(tar_path)

    def _names_in(self, tar_path: str) -> list[str]:
        with tarfile.open(tar_path, "r:gz") as tf:
            names = tf.getnames()
        os.unlink(tar_path)
        return names

    def test_backup_of_a_sleeping_app_starts_only_its_database_for_a_moment(self) -> None:
        for slug in ("nap-app", "off-app"):
            self._write_minimal_app(slug, with_postgres=True)

        def database_calls() -> list[tuple[str, str]]:
            found = []
            for line in Path(self.calls_file).read_text(encoding="utf-8").splitlines():
                args = json.loads(line)
                project = next((a for a in args if a.startswith("vpsagent-")), "")
                for word in ("up", "pg_isready", "pg_dump", "stop"):
                    if any(a == word or a.startswith(f"{word} ") for a in args):
                        found.append((project, word))
                        if word in ("up", "stop"):
                            self.assertEqual(args[-1], "postgres")
            Path(self.calls_file).write_text("", encoding="utf-8")
            return found

        once = [("vpsagent-nap-app", word) for word in ("up", "pg_isready", "pg_dump", "stop")]
        names = self._names_in(self.svc.create_app_backup({"slug": "nap-app", "startDatabase": True})[0])
        self.assertTrue(any(n.endswith("/postgres.sql") for n in names))
        self.assertEqual(database_calls(), once)

        names = self._names_in(
            self.svc.create_core_backup({"includeAppData": True, "startDatabases": ["nap-app"]})[0]
        )
        self.assertTrue(any(n.endswith("/apps/nap-app/postgres.sql") for n in names))
        self.assertFalse(any(n.endswith("/apps/off-app/postgres.sql") for n in names))
        self.assertEqual(database_calls(), once)
        self.assertEqual(self.svc._databases_up_for_backup, set())

        # A copy that fails stops the database again too.
        st = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        Path(self.state_file).write_text(json.dumps({**st, "failPgDump": True}), encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError):
            self.svc.create_app_backup({"slug": "nap-app", "startDatabase": True})
        self.assertEqual(database_calls(), once)

        # Its state is not guessed meanwhile.
        self.svc._databases_up_for_backup.add("nap-app")
        self.assertNotIn("nap-app", self.svc.statuses({"slugs": ["nap-app"]})["statuses"])

    def test_a_removed_app_leaves_no_backup_mark_behind(self) -> None:
        self._write_minimal_app("nap-app", with_postgres=True)
        self.svc._databases_up_for_backup.add("nap-app")
        self.svc.remove_workload({"slug": "nap-app", "removeFiles": True})
        self.assertEqual(self.svc._databases_up_for_backup, set())

    def test_a_database_that_only_runs_for_a_backup_is_not_the_app(self) -> None:
        self._write_minimal_app("nap-app", with_postgres=True)

        def container(name: str, running: bool, ip: str) -> dict[str, Any]:
            return {
                "Id": name,
                "Name": f"/{name}",
                "State": {"Status": "running" if running else "exited", "Running": running, "ExitCode": 0},
                "NetworkSettings": {"Networks": {"vpsagent-nap-app_app_net": {"IPAddress": ip}}},
            }

        found = [
            container("vpsagent-app-nap-app", False, ""),
            container("vpsagent-app-nap-app-postgres", True, "172.20.0.2"),
        ]
        rows = [("vpsagent-nap-app", "exited", "Exited (0)"), ("vpsagent-nap-app", "running", "Up 2 seconds")]

        def backup_begins() -> None:
            self.svc._start_database_for_backup("nap-app", "/tmp", "/tmp/docker-compose.yml")

        def backup_ends() -> None:
            self.svc._stop_database_after_backup("nap-app", "/tmp", "/tmp/docker-compose.yml")

        def look(*during: Any) -> tuple[Any, dict[str, Any]]:
            """What both questions answer when `during` happens while Docker is asked."""

            def seen(answer: Any) -> Any:
                def ask(*_: Any, **__: Any) -> Any:
                    for step in during:
                        step()
                    return answer

                return ask

            with mock.patch.object(self.svc, "_run_docker", return_value=subprocess.CompletedProcess([], 0, "", "")):
                with mock.patch.object(self.svc, "_list_container_states", side_effect=seen(rows)):
                    status = self.svc.statuses({"slugs": ["nap-app"]})["statuses"].get("nap-app")
                if backup_ends in during and backup_begins not in during:
                    backup_begins()
                with mock.patch.object(self.svc, "_inspect_from_socket", side_effect=seen(found)), mock.patch.object(
                    rb, "_probe_container_http"
                ) as probe:
                    inspected = self.svc.inspect_workload(
                        {"slug": "nap-app", "probeHttp": True, "internalPort": 3000}
                    )
                # The database is never asked whether the app works.
                probe.assert_not_called()
            return status, inspected

        # Without a backup, a running database without its app is a half-running app as before.
        self.assertEqual(look()[0], "running")

        # The regular check of all apps leaves it alone too, instead of asking the database.
        Path(self.apps_root, "nap-app", "probe.json").write_text(
            json.dumps({"probeHttp": True, "internalPort": 3000, "probePath": "/"}), encoding="utf-8"
        )
        listed = [
            {
                "Id": "db",
                "State": "running",
                "Names": ["/vpsagent-app-nap-app-postgres"],
                "Labels": {rb.COMPOSE_PROJECT_LABEL: "vpsagent-nap-app"},
            }
        ]

        def list_during_backup(*_: Any) -> Any:
            backup_begins()
            backup_ends()
            return listed

        with mock.patch.object(
            self.svc, "_run_docker", return_value=subprocess.CompletedProcess([], 0, "", "")
        ), mock.patch.object(self.svc, "_ask_docker_socket", side_effect=list_during_backup) as asked:
            self.assertEqual(self.svc.run_recurring_health_sweep(), {})
            asked.assert_called_once()
        self.assertIsNone(self.svc._get_host_health("nap-app"))

        for during in ((backup_begins, backup_ends), (backup_begins,), (), (backup_ends,)):
            with self.subTest(during=[step.__name__ for step in during]):
                status, inspected = look(*during)
                self.assertIsNone(status)
                self.assertEqual(inspected["status"], "stopped")
                self.assertFalse(inspected["httpProbe"]["attempted"])
        self.assertEqual(look()[0], "running")

    def test_backups_exclude_env_secrets_and_symlinks_and_include_dumps(self) -> None:
        self._write_minimal_app("pg-app", with_postgres=True)
        # Mark pg-app as running in fake docker so pg_dump executes
        st = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        st["runningProjects"] = ["vpsagent-pg-app"]
        Path(self.state_file).write_text(json.dumps(st), encoding="utf-8")

        # Add secret .pem and symlink inside data/ to verify exclusion
        Path(os.path.join(self.apps_root, "pg-app", "data", "private.pem")).write_text(
            "PRIVATE KEY", encoding="utf-8"
        )
        os.symlink(
            "/etc/passwd",
            os.path.join(self.apps_root, "pg-app", "data", "escape-link"),
        )

        # Create SQLite registry.db & Caddy route files
        data_dir = os.path.join(self.vpsagent_root, "data")
        os.makedirs(data_dir, exist_ok=True)
        db_path = os.path.join(data_dir, "registry.db")
        conn = sqlite3.connect(db_path)
        conn.execute("CREATE TABLE sample (id INTEGER PRIMARY KEY, name TEXT)")
        conn.execute("INSERT INTO sample (name) VALUES ('ok')")
        conn.commit()
        conn.close()
        Path(os.path.join(self.caddy_apps_dir, "pg-app.caddy")).write_text(
            "pg.example.com {\n  reverse_proxy vpsagent-app-pg-app:8080\n}\n",
            encoding="utf-8",
        )
        Path(os.path.join(self.vpsagent_root, ".env")).write_text(
            "VPSAGENT_ENCRYPTION_SECRET=super-secret-master-key\n",
            encoding="utf-8",
        )

        app_tar, app_name = self.svc.create_app_backup({"slug": "pg-app"})
        try:
            self.assertTrue(app_name.endswith(".tar.gz"))
            with tarfile.open(app_tar, "r:gz") as tf:
                names = tf.getnames()
            self.assertTrue(any(n.endswith("/manifest.json") for n in names))
            self.assertTrue(any(n.endswith("/RESTORE.txt") for n in names))
            self.assertTrue(any(n.endswith("/docker-compose.yml") for n in names))
            self.assertTrue(any(n.endswith("/postgres.sql") for n in names))
            self.assertTrue(any(n.endswith("/data/hello.txt") for n in names))
            self.assertFalse(any(".env" in n for n in names))
            self.assertFalse(any("private.pem" in n for n in names))
            self.assertFalse(any("escape-link" in n for n in names))
            # Hot PG data dir skipped when pg_dump succeeded
            self.assertFalse(any("data/postgres" in n for n in names))
        finally:
            if os.path.exists(app_tar):
                os.unlink(app_tar)

        core_tar, core_name = self.svc.create_core_backup({"includeAppData": True})
        try:
            self.assertTrue(core_name.endswith(".tar.gz"))
            with tarfile.open(core_tar, "r:gz") as tf:
                names = tf.getnames()
            self.assertTrue(any(n.endswith("/registry.db") for n in names))
            self.assertTrue(any(n.endswith("/caddy/apps.d/pg-app.caddy") for n in names))
            self.assertTrue(any(n.endswith("/apps/pg-app/postgres.sql") for n in names))
            self.assertFalse(any(".env" in n for n in names))
        finally:
            if os.path.exists(core_tar):
                os.unlink(core_tar)

        # Even if the app container crashed (overall status=error) while Postgres is running,
        # backup MUST still run pg_dump and NEVER copy live data/postgres files.
        st_pg = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        st_pg["serviceStates"] = {
            "vpsagent-pg-app": [
                {
                    "Service": "app",
                    "Name": "vpsagent-app-pg-app",
                    "State": "exited",
                    "Health": "unhealthy",
                    "ExitCode": 1,
                },
                {
                    "Service": "postgres",
                    "Name": "vpsagent-app-pg-app-postgres",
                    "State": "running",
                    "Health": "healthy",
                    "ExitCode": 0,
                },
            ]
        }
        Path(self.state_file).write_text(json.dumps(st_pg), encoding="utf-8")
        crashed_app_tar, _ = self.svc.create_app_backup({"slug": "pg-app"})
        try:
            with tarfile.open(crashed_app_tar, "r:gz") as tf:
                crashed_names = tf.getnames()
            self.assertTrue(any(n.endswith("/postgres.sql") for n in crashed_names))
            self.assertFalse(any("data/postgres" in n for n in crashed_names))
        finally:
            if os.path.exists(crashed_app_tar):
                os.unlink(crashed_app_tar)

        # Failed pg_dump against a running Postgres must fail 502 instead of copying live DB files
        st_pg["failPgDump"] = True
        Path(self.state_file).write_text(json.dumps(st_pg), encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError) as cm_dump_fail:
            self.svc.create_app_backup({"slug": "pg-app"})
        self.assertEqual(cm_dump_fail.exception.status_code, 502)

        # Oversized pg_dump (>200 MB) must abort mid-stream with 413
        st_pg["failPgDump"] = False
        st_pg["oversizedPgDump"] = True
        Path(self.state_file).write_text(json.dumps(st_pg), encoding="utf-8")
        with self.assertRaises(rb.BridgeRequestError) as cm_dump_big:
            self.svc.create_app_backup({"slug": "pg-app"})
        self.assertEqual(cm_dump_big.exception.status_code, 413)

        # Heavy stderr output (>128 KiB) must drain concurrently without deadlocking pg_dump
        st_pg["oversizedPgDump"] = False
        st_pg["noisyPgDumpStderr"] = True
        Path(self.state_file).write_text(json.dumps(st_pg), encoding="utf-8")
        noisy_tar, _ = self.svc.create_app_backup({"slug": "pg-app"})
        try:
            with tarfile.open(noisy_tar, "r:gz") as tf:
                noisy_names = tf.getnames()
                manifest_raw = tf.extractfile(
                    next(n for n in noisy_names if n.endswith("/manifest.json"))
                )
                assert manifest_raw is not None
                noisy_manifest = json.loads(manifest_raw.read().decode("utf-8"))
            self.assertEqual(noisy_manifest["postgresDump"], "pg_dump")
            self.assertTrue(any(n.endswith("/postgres.sql") for n in noisy_names))
        finally:
            if os.path.exists(noisy_tar):
                os.unlink(noisy_tar)

    def test_disabling_probe_http_clears_cached_unhealthy_status(self) -> None:
        self._write_minimal_app("probe-off")
        st = json.loads(Path(self.state_file).read_text(encoding="utf-8"))
        st["runningProjects"] = ["vpsagent-probe-off"]
        Path(self.state_file).write_text(json.dumps(st), encoding="utf-8")

        for _ in range(3):
            self.svc._record_host_health(
                "probe-off",
                "/",
                {"statusCode": 502, "ok": False, "error": "bad gateway"},
            )
        self.assertEqual(
            self.svc._resolve_overall_status("probe-off", "running"), "error"
        )

        Path(os.path.join(self.apps_root, "probe-off", "probe.json")).write_text(
            json.dumps({"probeHttp": False, "internalPort": 8080, "probePath": "/"}),
            encoding="utf-8",
        )
        self.assertIsNone(self.svc.run_recurring_health_check_once("probe-off"))
        self.assertIsNone(self.svc._get_host_health("probe-off"))
        self.assertEqual(
            self.svc._resolve_overall_status("probe-off", "running"), "running"
        )

    def test_core_backup_strips_link_data_with_or_without_link_tables(self) -> None:
        data_dir = os.path.join(self.vpsagent_root, "data")
        os.makedirs(data_dir, exist_ok=True)
        db_path = os.path.join(data_dir, "registry.db")
        conn = sqlite3.connect(db_path)
        conn.execute("CREATE TABLE apps (slug TEXT)")
        conn.execute("INSERT INTO apps VALUES ('blog')")
        conn.commit()

        def backed_up_registry() -> bytes:
            tar_path, _ = self.svc.create_core_backup({})
            try:
                with tarfile.open(tar_path, "r:gz") as tf:
                    names = tf.getnames()
                    self.assertFalse(any("fleet-link.key" in n for n in names))
                    member = next(n for n in names if n.endswith("/registry.db"))
                    extracted = tf.extractfile(member)
                    assert extracted is not None
                    return extracted.read()
            finally:
                os.unlink(tar_path)

        self.assertIn(b"blog", backed_up_registry())

        Path(data_dir, "fleet-link.key").write_text("LINKSECRET-key", encoding="utf-8")
        # The extra column stands for any link field added by a later version.
        conn.executescript(
            """
            CREATE TABLE fleet_invites (id TEXT, genesis_ack_token TEXT);
            INSERT INTO fleet_invites VALUES ('inv_1', 'LINKSECRET-invite');
            CREATE TABLE fleet_member_link (id INTEGER, next_ack_token TEXT, later_column TEXT);
            INSERT INTO fleet_member_link VALUES (1, 'LINKSECRET-ack', 'LINKSECRET-later');
            """
        )
        conn.close()
        raw = backed_up_registry()
        self.assertIn(b"blog", raw)
        self.assertNotIn(b"LINKSECRET", raw)
        with contextlib.closing(sqlite3.connect(db_path)) as live:
            self.assertEqual(live.execute("SELECT COUNT(*) FROM fleet_member_link").fetchone()[0], 1)

    def test_reset_password_cli_updates_hash_and_bumps_session_version(self) -> None:
        data_dir = os.path.join(self.vpsagent_root, "data")
        os.makedirs(data_dir, exist_ok=True)
        db_path = os.path.join(data_dir, "registry.db")
        conn = sqlite3.connect(db_path)
        conn.executescript(
            """
            CREATE TABLE system_settings (
              key TEXT PRIMARY KEY,
              value_json TEXT NOT NULL,
              updated_at TEXT NOT NULL
            );
            CREATE TABLE audit_events (
              id TEXT PRIMARY KEY,
              actor TEXT NOT NULL,
              actor_token_id TEXT,
              action TEXT NOT NULL,
              target_slug TEXT,
              summary TEXT NOT NULL,
              risk_level TEXT NOT NULL,
              created_at TEXT NOT NULL
            );
            INSERT INTO system_settings (key, value_json, updated_at)
            VALUES ('setup_state', '{"claimed": false}', '2026-11-26T00:00:00Z');
            """
        )
        conn.commit()
        conn.close()

        # Unclaimed DB must reject password reset
        proc_unclaimed = subprocess.run(
            [
                sys.executable,
                str(BRIDGE_PATH),
                "--reset-password",
                "--db-path",
                db_path,
                "--password-stdin",
            ],
            input="new-valid-password-123\n",
            text=True,
            capture_output=True,
            timeout=10,
        )
        self.assertNotEqual(proc_unclaimed.returncode, 0)

        # Claim DB, then reset password via CLI
        conn = sqlite3.connect(db_path)
        conn.execute(
            "UPDATE system_settings SET value_json = ? WHERE key = 'setup_state'",
            (json.dumps({"claimed": True}),),
        )
        conn.commit()
        conn.close()

        proc_ok = subprocess.run(
            [
                sys.executable,
                str(BRIDGE_PATH),
                "--reset-password",
                "--db-path",
                db_path,
                "--password-stdin",
            ],
            input="new-valid-password-123\n",
            text=True,
            capture_output=True,
            timeout=10,
        )
        self.assertEqual(proc_ok.returncode, 0, msg=proc_ok.stderr)

        conn = sqlite3.connect(db_path)
        pw_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'admin_passphrase'"
        ).fetchone()
        ver_row = conn.execute(
            "SELECT value_json FROM system_settings WHERE key = 'session_version'"
        ).fetchone()
        audit_row = conn.execute(
            "SELECT action FROM audit_events WHERE action = 'auth.password_reset_cli'"
        ).fetchone()
        conn.close()

        self.assertIsNotNone(pw_row)
        self.assertIsNotNone(ver_row)
        self.assertIsNotNone(audit_row)
        self.assertEqual(json.loads(ver_row[0])["version"], 2)

    def test_validate_build_args_and_auto_dockerfile_arg_injection(self) -> None:
        # Allowed public build-time vars pass validation
        validated = rb.validate_build_args(
            {
                "NEXT_PUBLIC_SUPABASE_URL": "https://demo.supabase.co",
                "NEXT_PUBLIC_SUPABASE_ANON_KEY": "anon-key-123",
                "VITE_API_URL": "https://api.example.com",
            }
        )
        self.assertEqual(
            validated,
            {
                "NEXT_PUBLIC_SUPABASE_URL": "https://demo.supabase.co",
                "NEXT_PUBLIC_SUPABASE_ANON_KEY": "anon-key-123",
                "VITE_API_URL": "https://api.example.com",
            },
        )

        # Server secrets and forbidden keys are strictly rejected
        for bad_args in (
            {"SUPABASE_SERVICE_ROLE_KEY": "secret"},
            {"DATABASE_URL": "postgres://secret"},
            {"VPSAGENT_TOKEN": "secret"},
            {"NEXT_PUBLIC_BAD": "line1\nline2"},
        ):
            with self.assertRaises(rb.BridgeRequestError):
                rb.validate_build_args(bad_args)

        # Auto-detected Next.js and Vite Dockerfiles declare ARG lines before RUN build
        with tempfile.TemporaryDirectory() as tmp:
            next_dir = os.path.join(tmp, "next-app")
            os.makedirs(next_dir)
            with open(os.path.join(next_dir, "package.json"), "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "name": "next-app",
                        "dependencies": {"next": "15.0.0", "react": "19.0.0"},
                        "scripts": {"build": "next build"},
                    },
                    fh,
                )
            next_info = rb._inspect_cloned_repo(
                next_dir,
                "https://github.com/acme/next-app",
                "main",
                "abc123",
                "auto",
                build_arg_keys=["NEXT_PUBLIC_SUPABASE_URL", "NEXT_PUBLIC_SUPABASE_ANON_KEY"],
            )
            df = next_info["generatedDockerfile"]
            self.assertIn("ARG NEXT_PUBLIC_SUPABASE_ANON_KEY\n", df)
            self.assertIn("ARG NEXT_PUBLIC_SUPABASE_URL\n", df)
            self.assertLess(
                df.index("ARG NEXT_PUBLIC_SUPABASE_URL"),
                df.index("RUN npm run build"),
            )

            vite_dir = os.path.join(tmp, "vite-app")
            os.makedirs(vite_dir)
            with open(os.path.join(vite_dir, "package.json"), "w", encoding="utf-8") as fh:
                json.dump(
                    {
                        "name": "vite-app",
                        "devDependencies": {"vite": "6.0.0"},
                        "scripts": {"build": "vite build"},
                    },
                    fh,
                )
            vite_info = rb._inspect_cloned_repo(
                vite_dir,
                "https://github.com/acme/vite-app",
                "main",
                "def456",
                "auto",
                build_arg_keys=["VITE_API_URL"],
            )
            vite_df = vite_info["generatedDockerfile"]
            self.assertIn("ARG VITE_API_URL\n", vite_df)
            self.assertLess(
                vite_df.index("ARG VITE_API_URL"),
                vite_df.index("RUN npm run build"),
            )

    def test_file_scope_restrictions_and_symlink_realpath_enforcement(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vpsagent-file-scope-") as tmp:
            apps_root = os.path.join(tmp, "apps")
            extra_root = os.path.join(tmp, "srv")
            caddy_dir = os.path.join(tmp, "caddy")
            os.makedirs(os.path.join(apps_root, "app-a"), exist_ok=True)
            os.makedirs(os.path.join(apps_root, "app-b"), exist_ok=True)
            os.makedirs(extra_root, exist_ok=True)
            os.makedirs(caddy_dir, exist_ok=True)

            Path(os.path.join(apps_root, "app-a", "ok.txt")).write_text(
                "app-a content\n", encoding="utf-8"
            )
            Path(os.path.join(apps_root, "app-b", "data.db")).write_text(
                "app-b private data\n", encoding="utf-8"
            )
            Path(os.path.join(extra_root, "host.txt")).write_text(
                "host srv data\n", encoding="utf-8"
            )
            # Symlink inside app-a pointing to app-b and to extra_root
            symlink_to_b = os.path.join(apps_root, "app-a", "escape-b")
            os.symlink(os.path.join(apps_root, "app-b", "data.db"), symlink_to_b)
            symlink_to_srv = os.path.join(apps_root, "app-a", "escape-srv")
            os.symlink(os.path.join(extra_root, "host.txt"), symlink_to_srv)
            symlink_dir_to_b = os.path.join(apps_root, "app-a", "dir-b")
            os.symlink(os.path.join(apps_root, "app-b"), symlink_dir_to_b)

            svc = rb.RuntimeService(
                apps_root=apps_root,
                caddy_apps_dir=caddy_dir,
                caddy_container="vpsagent-caddy",
                runtime_token="secret-token-for-unit-test-1234",
                allowed_file_roots=[apps_root, extra_root],
            )

            # restrictToSlugs allows own file and directory
            res = svc.read_file(
                {
                    "path": os.path.join(apps_root, "app-a", "ok.txt"),
                    "restrictToSlugs": ["app-a"],
                }
            )
            self.assertIn("app-a content", res["content"])
            listed = svc.list_files(
                {
                    "path": os.path.join(apps_root, "app-a"),
                    "restrictToSlugs": ["app-a"],
                }
            )
            self.assertEqual(listed["path"], os.path.join(apps_root, "app-a"))

            # restrictToSlugs blocks other app, host root, and symlink escapes
            for bad_path in (
                os.path.join(apps_root, "app-b", "data.db"),
                os.path.join(extra_root, "host.txt"),
                symlink_to_b,
                symlink_to_srv,
            ):
                with self.assertRaises(rb.BridgeRequestError) as ctx:
                    svc.read_file({"path": bad_path, "restrictToSlugs": ["app-a"]})
                self.assertEqual(ctx.exception.status_code, 403)

            with self.assertRaises(rb.BridgeRequestError) as ctx:
                svc.list_files({"path": symlink_dir_to_b, "restrictToSlugs": ["app-a"]})
            self.assertEqual(ctx.exception.status_code, 403)

            # restrictToAppsRoot allows apps_root but blocks extra_root and symlink into extra_root
            ok_any_app = svc.read_file(
                {
                    "path": os.path.join(apps_root, "app-b", "data.db"),
                    "restrictToAppsRoot": True,
                }
            )
            self.assertIn("app-b private data", ok_any_app["content"])

            for bad_path in (os.path.join(extra_root, "host.txt"), symlink_to_srv):
                with self.assertRaises(rb.BridgeRequestError) as ctx:
                    svc.read_file({"path": bad_path, "restrictToAppsRoot": True})
                self.assertEqual(ctx.exception.status_code, 403)

    def test_manage_service_protects_critical_services_from_stop_and_disable(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vpsagent-svc-protect-") as tmp:
            svc = rb.RuntimeService(
                apps_root=os.path.join(tmp, "apps"),
                caddy_apps_dir=os.path.join(tmp, "caddy"),
                caddy_container="vpsagent-caddy",
                runtime_token="secret-token-for-unit-test-1234",
                enable_host_admin=True,
            )
            ran_cmds: list[list[str]] = []

            def fake_run_cmd(cmd, **_kwargs):
                ran_cmds.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="active\n", stderr="")

            svc._run_cmd = fake_run_cmd  # type: ignore[method-assign]

            protected = [
                "ssh",
                "SSH.service",
                "ssh.socket",
                "sshd",
                "sshd.service",
                "sshd.socket",
                "docker",
                "DOCKER.SERVICE",
                "docker.socket",
                "containerd",
                "containerd.service",
                "tailscaled",
                "ufw",
                "systemd-journald",
                "systemd-journald.socket",
                "systemd-networkd",
                "systemd-networkd.socket",
                "systemd-resolved",
                "networking",
                "vpsagent-runtime",
                "vpsagent-runtime.service",
            ]
            for unit in protected:
                for action in ("stop", "disable"):
                    with self.assertRaises(rb.BridgeRequestError) as ctx:
                        svc.manage_service({"service": unit, "action": action})
                    self.assertEqual(ctx.exception.status_code, 403)
            self.assertEqual(ran_cmds, [])

            # restart, reload, and status stay allowed on protected services
            for action in ("restart", "reload", "status"):
                res = svc.manage_service({"service": "ssh.service", "action": action})
                self.assertTrue(res["ok"])
            # stopping a non-protected service stays allowed
            res_nginx = svc.manage_service({"service": "nginx.service", "action": "stop"})
            self.assertTrue(res_nginx["ok"])

    def test_redact_secrets_closes_db_stripe_aws_webhook_and_jwt_gaps(self) -> None:
        samples = [
            (
                "DATABASE_URL=postgresql://appuser:fakeDbPass123@postgres:5432/appdb",
                "fakeDbPass123",
                "postgresql://appuser:[REDACTED]@postgres:5432/appdb",
            ),
            (
                "REDIS_URL=redis://:fakeRedisPass99@redis:6379/0",
                "fakeRedisPass99",
                "redis://:[REDACTED]@redis:6379/0",
            ),
            (
                "mongodb+srv://mongo:fakeMongoSecret88@cluster.example.net/db",
                "fakeMongoSecret88",
                "mongodb+srv://mongo:[REDACTED]@cluster.example.net/db",
            ),
            (
                "sk_live_FakeStripeKey1234567890 sk_test_FakeStripeTest123456 rk_live_FakeRestricted123456",
                "FakeStripeKey1234567890",
                "[REDACTED]",
            ),
            (
                "AKIAIOSFODNN7EXAMPLE ASIAIOSFODNN7EXAMPLE",
                "AKIAIOSFODNN7EXAMPLE",
                "[REDACTED]",
            ),
            (
                "https://hooks.slack.com/services/T00000000/B00000000/FakeSlackToken123456789",
                "FakeSlackToken123456789",
                "https://hooks.slack.com/services/[REDACTED]",
            ),
            (
                "https://discord.com/api/webhooks/123456789012345678/FakeDiscordWebhookToken_abc123",
                "FakeDiscordWebhookToken_abc123",
                "https://discord.com/api/webhooks/[REDACTED]",
            ),
            (
                "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1c2VyXzEyMyJ9.FakeJwtSignature123456789",
                "FakeJwtSignature123456789",
                "[REDACTED]",
            ),
        ]
        for raw, leaked, expected_contains in samples:
            out = rb.redact_secrets(raw)
            self.assertNotIn(leaked, out)
            self.assertIn(expected_contains, out)

        stripe_out = rb.redact_secrets(samples[3][0])
        self.assertNotIn("FakeStripeTest123456", stripe_out)
        self.assertNotIn("FakeRestricted123456", stripe_out)
        aws_out = rb.redact_secrets(samples[4][0])
        self.assertNotIn("ASIAIOSFODNN7EXAMPLE", aws_out)

    def test_restart_vps_requires_confirmation_and_schedules_fixed_reboot(self) -> None:
        from unittest import mock

        with mock.patch.object(self.svc, "_run_cmd") as run:
            for payload in ({}, {"confirm": 1}, {"confirm": True, "command": "other"}):
                with self.assertRaises(rb.BridgeRequestError):
                    self.svc.restart_vps(payload)
            run.assert_not_called()
            result = self.svc.restart_vps({"confirm": True})
            self.assertEqual(result, {"scheduled": True, "delaySeconds": 10})
            run.assert_called_once_with(
                ["systemd-run", "--unit=vpsagent-restart-vps", "--on-active=10s",
                 "--timer-property=AccuracySec=1s", self.svc.systemctl_bin, "reboot"],
                label="Schedule VPS restart", timeout=5,
            )

    def test_shutdown_vps_requires_confirmation_and_schedules_fixed_poweroff(self) -> None:
        from unittest import mock

        with mock.patch.object(self.svc, "_run_cmd") as run, mock.patch.object(
            rb, "allow_wake_up"
        ) as allow_wake_up:
            for payload in ({}, {"confirm": 1}, {"confirm": True, "command": "other"}):
                with self.assertRaises(rb.BridgeRequestError):
                    self.svc.shutdown_vps(payload)
            run.assert_not_called()
            allow_wake_up.assert_not_called()
            result = self.svc.shutdown_vps({"confirm": True})
            self.assertEqual(result, {"scheduled": True, "delaySeconds": 10})
            run.assert_called_once_with(
                ["systemd-run", "--unit=vpsagent-shutdown-vps", "--on-active=10s",
                 "--timer-property=AccuracySec=1s", self.svc.systemctl_bin, "poweroff"],
                label="Schedule VPS shutdown", timeout=5,
            )

    def test_wake_signal_goes_only_to_one_card_on_a_local_network(self) -> None:
        from unittest import mock

        good = {"mac": "52:54:00:12:34:56", "ip": "192.168.1.20"}
        for change in (
            {"mac": "ff:ff:ff:ff:ff:ff"},
            {"mac": "52:54:00:12:34"},
            {"ip": "8.8.8.8"},
            {"ip": "100.100.1.1"},  # Tailscale
            {"ip": "127.0.0.1"},
            {"extra": 1},
        ):
            for action in (rb.send_wake_signal, rb.wake_target_nearby):
                with self.assertRaises(rb.BridgeRequestError):
                    action({**good, **change})

        with mock.patch.object(rb.socket, "socket") as make_socket:
            sock = make_socket.return_value.__enter__.return_value
            sock.getsockname.return_value = ("192.168.1.10", 40000)
            self.assertEqual(rb.send_wake_signal(good), {"sent": True})
            sock.bind.assert_called_once_with(("192.168.1.10", 0))
            packet = b"\xff" * 6 + bytes.fromhex("525400123456") * 16
            sock.sendto.assert_called_with(packet, ("255.255.255.255", 9))

            arp = (
                "IP address       HW type     Flags       HW address            Mask     Device\n"
                "192.168.1.20     0x1         0x2         52:54:00:12:34:56     *        eth0\n"
            )
            with mock.patch.object(rb, "open", mock.mock_open(read_data=arp), create=True):
                self.assertEqual(rb.wake_target_nearby(good), {"nearby": True})
                with mock.patch.object(rb.time, "sleep"):
                    self.assertEqual(
                        rb.wake_target_nearby({**good, "mac": "52:54:00:12:34:57"}),
                        {"nearby": False},
                    )

    def test_shutdown_lets_the_network_card_wake_the_server(self) -> None:
        from unittest import mock

        with mock.patch.object(rb, "_default_route_device", return_value="eth0"):
            with mock.patch.object(rb, "_wol_ioctl", return_value=(rb.WAKE_MAGIC, 0)) as ioctl:
                rb.allow_wake_up()
                ioctl.assert_called_with("eth0", rb.ETHTOOL_SWOL, rb.WAKE_MAGIC)
            with mock.patch.object(rb, "_wol_ioctl", return_value=(0, 0)) as ioctl:
                rb.allow_wake_up()
                ioctl.assert_called_once_with("eth0", rb.ETHTOOL_GWOL)
                self.assertIsNone(rb.wake_card())
            # A shutdown must never fail because of this.
            with mock.patch.object(rb, "_wol_ioctl", side_effect=OSError("not supported")):
                rb.allow_wake_up()
                self.assertIsNone(rb.wake_card())

    def test_host_admin_disabled_by_default_blocks_mutations_and_keeps_readonly_working(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory(prefix="vpsagent-host-admin-off-") as tmp:
            apps_root = os.path.join(tmp, "apps")
            caddy_dir = os.path.join(tmp, "caddy", "apps.d")
            blog_dir = os.path.join(apps_root, "blog")
            os.makedirs(blog_dir, exist_ok=True)
            os.makedirs(caddy_dir, exist_ok=True)
            existing_file = os.path.join(blog_dir, "hello.txt")
            Path(existing_file).write_text("safe content\n", encoding="utf-8")

            token = "host-admin-off-test-token-123456"
            svc = rb.RuntimeService(
                apps_root=apps_root,
                caddy_apps_dir=caddy_dir,
                caddy_container="vpsagent-caddy",
                runtime_token=token,
                allowed_file_roots=[apps_root],
            )
            self.assertFalse(svc.enable_host_admin)

            ran_cmds: list[list[str]] = []

            def fake_run_cmd(cmd, **_kwargs):
                ran_cmds.append(cmd)
                if cmd[:2] == ["systemctl", "list-units"]:
                    return subprocess.CompletedProcess(
                        cmd,
                        0,
                        stdout="nginx.service loaded active running A high performance web server\n",
                        stderr="",
                    )
                return subprocess.CompletedProcess(cmd, 0, stdout="active\n", stderr="")

            def fake_run_docker(args, **_kwargs):
                ran_cmds.append(["docker", *args])
                return subprocess.CompletedProcess(["docker", *args], 0, stdout="Total reclaimed space: 0B\n", stderr="")

            svc._run_cmd = fake_run_cmd  # type: ignore[method-assign]
            svc._run_docker = fake_run_docker  # type: ignore[method-assign]

            handler_cls = rb.make_handler(svc)
            server = rb.ThreadingTcpHttpServer(("127.0.0.1", 0), handler_cls)
            port = server.server_address[1]
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                def req(method: str, path: str, body: dict | None = None):
                    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
                    headers = {"X-VPSAgent-Runtime-Token": token}
                    payload = None
                    if body is not None:
                        payload = json.dumps(body).encode("utf-8")
                        headers["Content-Type"] = "application/json"
                        headers["Content-Length"] = str(len(payload))
                    conn.request(method, path, body=payload, headers=headers)
                    resp = conn.getresponse()
                    raw = resp.read().decode("utf-8")
                    conn.close()
                    return resp.status, json.loads(raw)

                # /health reports hostAdminEnabled: False
                st_health, health_body = req("GET", "/health")
                self.assertEqual(st_health, 200)
                self.assertEqual(health_body["ok"], True)
                self.assertIs(health_body["hostAdminEnabled"], False)

                # All 5 host-admin actions return 403 with plain-English instructions
                blocked_calls = [
                    ("/v1/host/exec", {"command": "echo should-not-run"}),
                    (
                        "/v1/host/files/write",
                        {"path": os.path.join(blog_dir, "new.txt"), "content": "nope"},
                    ),
                    ("/v1/host/files/delete", {"path": existing_file}),
                    ("/v1/host/services/manage", {"service": "nginx", "action": "restart"}),
                    ("/v1/host/services/manage", {"service": "nginx", "action": "stop"}),
                    ("/v1/host/services/manage", {"service": "nginx", "action": "start"}),
                    ("/v1/host/services/manage", {"service": "nginx", "action": "reload"}),
                    ("/v1/host/services/manage", {"service": "nginx", "action": "enable"}),
                    ("/v1/host/services/manage", {"service": "nginx", "action": "disable"}),
                    ("/v1/host/docker/cleanup", {"pruneImages": True}),
                    ("/v1/host/restart", {"confirm": True}),
                    ("/v1/host/shutdown", {"confirm": True}),
                ]
                for route, payload in blocked_calls:
                    status, data = req("POST", route, payload)
                    self.assertEqual(status, 403, msg=f"expected 403 for {route} {payload}")
                    self.assertIn("Host administration is turned off", data["error"])
                    self.assertIn("--enable-host-admin", data["error"])
                    self.assertIn("VPSAGENT_ENABLE_HOST_ADMIN=true", data["error"])

                # No side effects happened
                self.assertFalse(os.path.exists(os.path.join(blog_dir, "new.txt")))
                self.assertTrue(os.path.exists(existing_file))
                self.assertEqual(ran_cmds, [])

                # Read-only host endpoints KEEP WORKING while host admin is off
                st_stats, _ = req("GET", "/v1/host/stats")
                self.assertEqual(st_stats, 200)

                st_list, list_data = req("POST", "/v1/host/files/list", {"path": blog_dir})
                self.assertEqual(st_list, 200)
                self.assertEqual([e["name"] for e in list_data["entries"]], ["hello.txt"])

                st_read, read_data = req("POST", "/v1/host/files/read", {"path": existing_file})
                self.assertEqual(st_read, 200)
                self.assertIn("safe content", read_data["content"])

                st_svcs, svcs_data = req("POST", "/v1/host/services/list", {})
                self.assertEqual(st_svcs, 200)
                self.assertEqual(svcs_data["services"][0]["name"], "nginx.service")

                st_status, status_data = req(
                    "POST",
                    "/v1/host/services/manage",
                    {"service": "nginx", "action": "status"},
                )
                self.assertEqual(st_status, 200)
                self.assertTrue(status_data["ok"])
                self.assertEqual(status_data["action"], "status")
            finally:
                server.shutdown()
                server.server_close()

        # Verify CLI / env parsing for --enable-host-admin and VPSAGENT_ENABLE_HOST_ADMIN
        old_env = os.environ.get("VPSAGENT_ENABLE_HOST_ADMIN")
        try:
            os.environ.pop("VPSAGENT_ENABLE_HOST_ADMIN", None)
            self.assertFalse(rb.parse_args([]).enable_host_admin)
            self.assertTrue(rb.parse_args(["--enable-host-admin"]).enable_host_admin)

            for falsy in ("", "false", "0", "no", "maybe"):
                os.environ["VPSAGENT_ENABLE_HOST_ADMIN"] = falsy
                self.assertFalse(rb.parse_args([]).enable_host_admin)

            for truthy in ("true", "TRUE", "1", "yes"):
                os.environ["VPSAGENT_ENABLE_HOST_ADMIN"] = truthy
                self.assertTrue(rb.parse_args([]).enable_host_admin)
                self.assertFalse(
                    rb.parse_args(["--no-enable-host-admin"]).enable_host_admin
                )
        finally:
            if old_env is None:
                os.environ.pop("VPSAGENT_ENABLE_HOST_ADMIN", None)
            else:
                os.environ["VPSAGENT_ENABLE_HOST_ADMIN"] = old_env

    def test_app_directory_symlink_alias_and_cli_set_host_admin(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vpsagent-alias-cli-") as tmp:
            apps_root = os.path.join(tmp, "apps")
            caddy_dir = os.path.join(tmp, "caddy", "apps.d")
            billing_dir = os.path.join(apps_root, "billing")
            os.makedirs(os.path.join(billing_dir, "data"), exist_ok=True)
            os.makedirs(caddy_dir, exist_ok=True)
            billing_file = os.path.join(billing_dir, "data", "customers.csv")
            Path(billing_file).write_text("alice@billing.example,4242\n", encoding="utf-8")

            # Make apps/blog a symlink alias pointing directly to apps/billing
            blog_alias = os.path.join(apps_root, "blog")
            os.symlink(billing_dir, blog_alias)

            svc = rb.RuntimeService(
                apps_root=apps_root,
                caddy_apps_dir=caddy_dir,
                caddy_container="vpsagent-caddy",
                runtime_token="alias-test-runtime-token-123456",
                allowed_file_roots=[apps_root],
            )
            with self.assertRaises(rb.BridgeRequestError) as cm_read:
                svc.read_file(
                    {
                        "path": os.path.join(blog_alias, "data", "customers.csv"),
                        "restrictToSlugs": ["blog"],
                    }
                )
            self.assertEqual(cm_read.exception.status_code, 403)

            with self.assertRaises(rb.BridgeRequestError) as cm_list:
                svc.list_files(
                    {
                        "path": os.path.join(blog_alias, "data"),
                        "restrictToSlugs": ["blog"],
                    }
                )
            self.assertEqual(cm_list.exception.status_code, 403)

            # Verify CLI --set-host-admin on / off atomically updates .env with mode 0600 and refuses symlinks
            env_file = os.path.join(tmp, ".env")
            Path(env_file).write_text(
                "VPSAGENT_RUNTIME_TOKEN=fake_token_keep_me\nVPSAGENT_ENABLE_HOST_ADMIN=false\n",
                encoding="utf-8",
            )
            os.chmod(env_file, 0o600)

            rc_on = rb.main(["--set-host-admin", "on", "--env-file", env_file])
            self.assertEqual(rc_on, 0)
            self.assertEqual(stat.S_IMODE(os.stat(env_file).st_mode), 0o600)
            env_text_on = Path(env_file).read_text(encoding="utf-8")
            self.assertIn("VPSAGENT_ENABLE_HOST_ADMIN=true\n", env_text_on)
            self.assertIn("VPSAGENT_RUNTIME_TOKEN=fake_token_keep_me\n", env_text_on)

            rc_off = rb.main(["--set-host-admin", "off", "--env-file", env_file])
            self.assertEqual(rc_off, 0)
            self.assertIn(
                "VPSAGENT_ENABLE_HOST_ADMIN=false\n",
                Path(env_file).read_text(encoding="utf-8"),
            )

            env_link = os.path.join(tmp, ".env.link")
            os.symlink(env_file, env_link)
            rc_link = rb.main(["--set-host-admin", "on", "--env-file", env_link])
            self.assertEqual(rc_link, 1)

    def test_fifo_nonblocking_and_narrow_file_allowlist(self) -> None:
        with tempfile.TemporaryDirectory(prefix="vpsagent-fifo-narrow-") as tmp:
            apps_root = os.path.join(tmp, "apps")
            caddy_dir = os.path.join(tmp, "caddy", "apps.d")
            blog_public = os.path.join(apps_root, "blog", "public")
            blog_private = os.path.join(apps_root, "blog", "private.txt")
            outside_file = os.path.join(tmp, "outside.txt")
            os.makedirs(blog_public, exist_ok=True)
            os.makedirs(caddy_dir, exist_ok=True)
            index_file = os.path.join(blog_public, "index.html")
            Path(index_file).write_text("<h1>hello</h1>\n", encoding="utf-8")
            Path(blog_private).write_text("private\n", encoding="utf-8")
            Path(outside_file).write_text("outside\n", encoding="utf-8")

            # Create a named pipe (FIFO) with no writer inside blog/public
            fifo_path = os.path.join(blog_public, "stall.pipe")
            os.mkfifo(fifo_path)

            # Configure an allowlist narrower than the app folder itself
            svc = rb.RuntimeService(
                apps_root=apps_root,
                caddy_apps_dir=caddy_dir,
                caddy_container="vpsagent-caddy",
                runtime_token="fifo-narrow-runtime-token-123456",
                allowed_file_roots=[blog_public],
            )

            # Reading a named pipe must fail fast with 400 rather than blocking
            t0 = time.monotonic()
            with self.assertRaises(rb.BridgeRequestError) as cm_fifo:
                svc.read_file({"path": fifo_path, "restrictToSlugs": ["blog"]})
            elapsed = time.monotonic() - t0
            self.assertEqual(cm_fifo.exception.status_code, 400)
            self.assertLess(elapsed, 2.0)

            # Scoped list_files and read_file inside the narrower allowlist succeed
            listed = svc.list_files({"path": blog_public, "restrictToSlugs": ["blog"]})
            names = [entry["name"] for entry in listed["entries"]]
            self.assertIn("index.html", names)

            read_slug = svc.read_file(
                {"path": index_file, "restrictToSlugs": ["blog"]}
            )
            self.assertEqual(read_slug["content"], "<h1>hello</h1>")

            read_apps = svc.read_file(
                {"path": index_file, "restrictToAppsRoot": True}
            )
            self.assertEqual(read_apps["content"], "<h1>hello</h1>")

            # Files inside blog but outside the narrower host allowlist stay blocked
            with self.assertRaises(rb.BridgeRequestError) as cm_priv:
                svc.read_file({"path": blog_private, "restrictToSlugs": ["blog"]})
            self.assertEqual(cm_priv.exception.status_code, 403)

            # Symlinks inside blog/public escaping outside stay blocked
            escape_link = os.path.join(blog_public, "escape.txt")
            os.symlink(outside_file, escape_link)
            with self.assertRaises(rb.BridgeRequestError) as cm_esc:
                svc.read_file({"path": escape_link, "restrictToSlugs": ["blog"]})
            self.assertEqual(cm_esc.exception.status_code, 403)

            # Nested allowlist inside a protected directory (.env.d) must still be blocked
            srv_root = os.path.join(tmp, "srv")
            nested_protected = os.path.join(srv_root, ".env.d", "public")
            os.makedirs(nested_protected, exist_ok=True)
            nested_file = os.path.join(nested_protected, "notes.txt")
            Path(nested_file).write_text("hidden\n", encoding="utf-8")

            svc_nested = rb.RuntimeService(
                apps_root=apps_root,
                caddy_apps_dir=caddy_dir,
                caddy_container="vpsagent-caddy",
                runtime_token="nested-protected-token-123456",
                allowed_file_roots=[srv_root, nested_protected],
            )
            with self.assertRaises(rb.BridgeRequestError) as cm_nested_read:
                svc_nested.read_file({"path": nested_file})
            self.assertEqual(cm_nested_read.exception.status_code, 403)

            with self.assertRaises(rb.BridgeRequestError) as cm_nested_list:
                svc_nested.list_files({"path": nested_protected})
            self.assertEqual(cm_nested_list.exception.status_code, 403)


class HostPerformanceTelemetryTests(unittest.TestCase):
    def test_proc_parsers_and_cpu_breakdown(self) -> None:
        s1 = rb.parse_proc_stat_cpu("cpu  100 10 50 700 40 5 5 90 0 0\ncpu0 50 5 25 350 20 2 3 45 0 0\n")
        s2 = rb.parse_proc_stat_cpu("cpu  150 15 70 720 60 5 5 110 0 0\n")
        self.assertIsNotNone(s1)
        self.assertIsNotNone(s2)
        res = rb.compute_cpu_breakdown(s1, s2)
        self.assertIsNotNone(res)
        busy_pct, breakdown = res
        # d_user=55, d_sys=20, d_iowait=20, d_steal=20, d_idle=20 -> total=135
        self.assertGreater(busy_pct, 80.0)
        self.assertAlmostEqual(breakdown["stealPercent"], round((20 / 135) * 100, 1))
        self.assertAlmostEqual(breakdown["iowaitPercent"], round((20 / 135) * 100, 1))

        diskstats = (
            "   7       0 loop0 100 0 800 0 0 0 0 0 0 0 0\n"
            " 252       0 vda 100 0 2000 0 50 0 4000 0 0 0 0\n"
            " 252       1 vda1 100 0 2000 0 50 0 4000 0 0 0 0\n"
        )
        r_bytes, w_bytes = rb.parse_proc_diskstats(diskstats)
        self.assertEqual(r_bytes, 2000 * 512)
        self.assertEqual(w_bytes, 4000 * 512)

        netdev = (
            "Inter-|   Receive                                                |  Transmit\n"
            " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets\n"
            "    lo: 999999 10 0 0 0 0 0 0 999999 10\n"
            "docker0: 555555 10 0 0 0 0 0 0 555555 10\n"
            "veth1234: 444444 10 0 0 0 0 0 0 444444 10\n"
            "tailscale0: 333333 10 0 0 0 0 0 0 333333 10\n"
            "   wg0: 222222 10 0 0 0 0 0 0 222222 10\n"
            "  eth0: 102400 100 0 0 0 0 0 0 204800 120\n"
        )
        rx_b, tx_b = rb.parse_proc_net_dev(netdev)
        self.assertEqual(rx_b, 102400)
        self.assertEqual(tx_b, 204800)

        psi = rb.parse_proc_pressure_text(
            "some avg10=4.25 avg60=2.10 avg300=1.05 total=12345\n"
            "full avg10=1.50 avg60=0.75 avg300=0.25 total=4567\n"
        )
        self.assertEqual(
            psi,
            {
                "someAvg10": 4.25,
                "someAvg60": 2.1,
                "someAvg300": 1.05,
                "fullAvg10": 1.5,
                "fullAvg60": 0.75,
                "fullAvg300": 0.25,
            },
        )

    def test_docker_stats_and_ps_parsers(self) -> None:
        stats_json = "\n".join(
            [
                json.dumps(
                    {
                        "ID": "aaaaaaaaaaaa1111",
                        "Name": "vpsagent-blog-app-1",
                        "CPUPerc": "42.5%",
                        "MemUsage": "450MiB / 512MiB",
                        "MemPerc": "87.89%",
                        "NetIO": "12.5MB / 3.2MB",
                        "BlockIO": "100MB / 50MB",
                        "PIDs": "18",
                    }
                ),
                json.dumps(
                    {
                        "ID": "bbbbbbbbbbbb2222",
                        "Name": "vpsagent-blog-postgres-1",
                        "CPUPerc": "8.1%",
                        "MemUsage": "256MiB / 1GiB",
                        "MemPerc": "25.0%",
                        "NetIO": "1MB / 2MB",
                        "BlockIO": "20MB / 40MB",
                        "PIDs": "9",
                    }
                ),
                json.dumps(
                    {
                        "ID": "cccccccccccc3333",
                        "Name": "vpsagent-api",
                        "CPUPerc": "3.0%",
                        "MemUsage": "120MiB / 512MiB",
                        "MemPerc": "23.4%",
                        "NetIO": "5MB / 5MB",
                        "BlockIO": "0B / 0B",
                        "PIDs": "12",
                    }
                ),
            ]
        )
        meta = {
            "aaaaaaaaaaaa": ("vpsagent-blog", "app"),
            "bbbbbbbbbbbb": ("vpsagent-blog", "postgres"),
            "cccccccccccc": ("vpsagent-core", "api"),
        }
        rows = rb.parse_docker_stats_output(stats_json, meta)
        self.assertEqual(len(rows), 3)
        self.assertEqual(rows[0]["appSlug"], "blog")
        self.assertEqual(rows[0]["role"], "app")
        self.assertEqual(rows[0]["cpuPercent"], 42.5)
        self.assertEqual(rows[0]["memoryUsedMb"], 450.0)
        self.assertEqual(rows[0]["memoryLimitMb"], 512.0)
        self.assertEqual(rows[1]["appSlug"], "blog")
        self.assertEqual(rows[1]["role"], "companion")
        self.assertIsNone(rows[2]["appSlug"])
        self.assertEqual(rows[2]["role"], "core")

        # Unmanaged container spoofed with a vpsagent-* name MUST NOT be mapped to an appSlug
        self.assertEqual(
            rb.classify_container_role("vpsagent-blog-app-1", "", ""),
            (None, "other"),
        )
        self.assertEqual(
            rb.classify_container_role(
                "vpsagent-unmanaged-app-1",
                "vpsagent-unmanaged",
                "app",
                managed_slugs={"blog"},
            ),
            (None, "other"),
        )

        # Interval /proc/<pid>/stat CPU deltas match by (pid, starttime) and catch live spikes
        parsed_stat = rb.parse_proc_pid_stat(
            "101 (node (worker)) R 1 1 1 0 -1 0 0 0 0 0 250 50 0 0 20 0 1 0 99999 0 65536 0"
        )
        self.assertIsNotNone(parsed_stat)
        self.assertEqual(parsed_stat[0], 101)
        self.assertEqual(parsed_stat[1], "node (worker)")
        self.assertEqual(parsed_stat[3], 300)
        self.assertEqual(parsed_stat[4], 99999)
        self.assertEqual(parsed_stat[5], 65536)

        prev_snap = {
            (101, 1000): ("worker-spike", "R", 500, 10000),
            (202, 2000): ("idle-heavy", "S", 90000, 20000),
            (303, 3000): ("reused-old", "S", 5000, 1000),
        }
        curr_snap = {
            # Spiked by 90 ticks in 1.0s (= 90% CPU) despite tiny lifetime total
            (101, 1000): ("worker-spike", "R", 590, 10000),
            # No new ticks in interval (= 0% CPU) despite huge lifetime total
            (202, 2000): ("idle-heavy", "S", 90000, 20000),
            # Different starttime for PID 303 -> must not subtract old PID's ticks
            (303, 9999): ("reused-new", "S", 10, 1000),
        }
        procs = rb.compute_process_cpu_deltas(
            prev_snap,
            curr_snap,
            1.0,
            clk_tck=100.0,
            page_size=4096,
            mem_total_kb=8 * 1024 * 1024,
            limit=10,
        )
        self.assertEqual(procs[0]["name"], "worker-spike")
        self.assertEqual(procs[0]["cpuPercent"], 90.0)
        reused = next(p for p in procs if p["pid"] == 303)
        self.assertEqual(reused["cpuPercent"], 0.0)

    def test_host_performance_method_and_caching(self) -> None:
        from unittest import mock

        calls: list[list[str]] = []

        def fake_run_cmd(cmd: list[str], **kwargs: Any) -> subprocess.CompletedProcess[str]:
            calls.append(cmd)
            if len(cmd) >= 2 and cmd[1] == "ps":
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout="aaa111222333\tvpsagent-demo-app-1\tvpsagent-demo\tapp\n",
                    stderr="",
                )
            if len(cmd) >= 2 and cmd[1] == "stats":
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout=json.dumps(
                        {
                            "ID": "aaa111222333",
                            "Name": "vpsagent-demo-app-1",
                            "CPUPerc": "15.2%",
                            "MemUsage": "128MiB / 512MiB",
                            "MemPerc": "25.0%",
                            "NetIO": "2MB / 1MB",
                            "BlockIO": "4MB / 2MB",
                            "PIDs": "7",
                        }
                    )
                    + "\n",
                    stderr="",
                )
            if cmd[0] == "ps":
                return subprocess.CompletedProcess(
                    cmd,
                    0,
                    stdout="  123 node 14.5 3.2 262144 Sl\n",
                    stderr="",
                )
            return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

        with tempfile.TemporaryDirectory() as tmp:
            apps_root = os.path.join(tmp, "apps")
            demo_dir = os.path.join(apps_root, "demo")
            os.makedirs(demo_dir, exist_ok=True)
            Path(os.path.join(demo_dir, "docker-compose.yml")).write_text(
                "services:\n  app:\n    image: nginx:alpine\n", encoding="utf-8"
            )
            svc = rb.RuntimeService(
                apps_root=apps_root,
                caddy_apps_dir=os.path.join(tmp, "caddy"),
                caddy_container="vpsagent-caddy",
                runtime_token="perf-test-token-123456",
            )
            with mock.patch.object(svc, "_run_cmd", side_effect=fake_run_cmd):
                first = svc.host_performance()
                self.assertTrue(first["dockerStatsAvailable"])
                self.assertEqual(len(first["containers"]), 1)
                self.assertEqual(first["containers"][0]["appSlug"], "demo")
                self.assertGreaterEqual(len(first["topProcesses"]), 1)
                self.assertIn("loadAverage5m", first["metrics"])
                self.assertIn("swapTotalMb", first["metrics"])

                # Second call within TTL hits cache without re-invoking docker/ps
                call_count_after_first = len(calls)
                second = svc.host_performance()
                self.assertEqual(len(calls), call_count_after_first)
                self.assertEqual(second["collectedAt"], first["collectedAt"])

    def test_per_stream_baselines_and_non_utf8_proc_stat(self) -> None:
        collector = rb.HostTelemetryCollector(cold_sample_sleep_s=0.0)
        # First tick: CPU succeeds, disk & net fail -> must NOT lock disk/net at zero forever
        collector._apply_counters_locked((10, 5, 0, 0, 85, 100), None, None, 100.0)
        # Second tick at t=110s: disk & net succeed for the first time -> initializes baselines
        collector._apply_counters_locked(
            (20, 10, 0, 0, 170, 200), (102400, 204800), (51200, 102400), 110.0
        )
        # Third tick at t=120s: disk read fails temporarily while CPU/net succeed
        collector._apply_counters_locked(
            (30, 15, 0, 0, 255, 300), None, (153600, 204800), 120.0
        )
        # Fourth tick at t=130s (20s since disk baseline at t=110s!): +204800 bytes read -> 200 KB / 20s = 10.0 KB/s
        collector._apply_counters_locked(
            (40, 20, 0, 0, 340, 400),
            (102400 + 204800, 204800),
            (256000, 307200),
            130.0,
        )
        self.assertAlmostEqual(collector._last_io["diskReadKbPerSec"], 10.0, places=1)
        self.assertAlmostEqual(collector._last_io["netRxKbPerSec"], 10.0, places=1)

        # Truncated non-UTF-8 bytes in /proc/<pid>/stat must decode with replacement instead of crashing
        raw_stat = b"4242 (bad\xffname) R 1 1 1 0 -1 0 0 0 0 0 120 30 0 0 20 0 1 0 55555 0 2048 0\n"
        decoded = raw_stat.decode("utf-8", errors="replace")
        parsed = rb.parse_proc_pid_stat(decoded)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed[0], 4242)
        self.assertEqual(parsed[3], 150)


class TestSpeedOptimizations(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-speed-test-")
        self.apps_root = os.path.join(self.tmp, "apps")
        self.caddy_dir = os.path.join(self.tmp, "caddy")
        os.makedirs(self.apps_root, exist_ok=True)
        os.makedirs(self.caddy_dir, exist_ok=True)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_statuses_batch_single_docker_ps_and_mixed_states(self) -> None:
        from unittest import mock

        for slug in (
            "app-run",
            "app-unhealthy",
            "app-crashed",
            "app-clean-exit",
            "app-host-bad",
        ):
            app_dir = os.path.join(self.apps_root, slug)
            os.makedirs(app_dir, exist_ok=True)
            Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
                "services:\n  app:\n    image: nginx:alpine\n", encoding="utf-8"
            )

        # Missing compose dir
        os.makedirs(os.path.join(self.apps_root, "app-missing"), exist_ok=True)
        # Symlink compose file -> unsafe -> error
        sym_dir = os.path.join(self.apps_root, "app-symlink")
        os.makedirs(sym_dir, exist_ok=True)
        outside = os.path.join(self.tmp, "outside.yml")
        Path(outside).write_text("services: {}\n", encoding="utf-8")
        os.symlink(outside, os.path.join(sym_dir, "docker-compose.yml"))

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="batch-status-token-123456",
            health_retries=3,
        )
        # Record 3 consecutive HTTP failures for app-host-bad
        for _ in range(3):
            svc._record_host_health(
                "app-host-bad",
                "/",
                {"attempted": True, "ok": False, "statusCode": 500, "error": None},
            )

        docker_calls: list[list[str]] = []

        def fake_run_docker(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
            docker_calls.append(list(args))
            stdout = "\n".join(
                [
                    "cid1\tvpsagent-app-run\trunning\tUp 5 minutes (healthy)",
                    "cid2\tvpsagent-app-unhealthy\trunning\tUp 3 minutes (unhealthy)",
                    "cid3\tvpsagent-app-crashed\texited\tExited (1) 2 minutes ago",
                    "cid4\tvpsagent-app-clean-exit\texited\tExited (0) 2 minutes ago",
                    "cid5\tvpsagent-app-host-bad\trunning\tUp 4 minutes",
                ]
            )
            return subprocess.CompletedProcess(["docker", *args], 0, stdout=stdout, stderr="")

        with mock.patch.object(svc, "_run_docker", side_effect=fake_run_docker):
            res = svc.statuses(
                {
                    "slugs": [
                        "app-run",
                        "app-unhealthy",
                        "app-crashed",
                        "app-clean-exit",
                        "app-missing",
                        "app-symlink",
                        "app-host-bad",
                    ]
                }
            )

        self.assertEqual(len(docker_calls), 1)
        self.assertEqual(docker_calls[0][:2], ["ps", "-a"])
        self.assertEqual(
            res["statuses"],
            {
                "app-run": "running",
                "app-unhealthy": "error",
                "app-crashed": "error",
                "app-clean-exit": "stopped",
                "app-missing": "stopped",
                "app-symlink": "error",
                "app-host-bad": "error",
            },
        )

    def test_inspect_git_sparse_clone_and_fallback(self) -> None:
        sparse_dir = tempfile.mkdtemp(dir=self.tmp)
        calls_log = os.path.join(sparse_dir, "git-calls.jsonl")
        fail_filter_flag = os.path.join(sparse_dir, "fail-filter.flag")
        git_py = os.path.join(sparse_dir, "sparse_git.py")
        Path(git_py).write_text(
            f"""import json, os, sys
args = sys.argv[1:]
with open({calls_log!r}, "a", encoding="utf-8") as fh:
    fh.write(json.dumps(args) + "\\n")
if "clone" in args:
    if "--filter=blob:none" in args and os.path.exists({fail_filter_flag!r}):
        sys.stderr.write("fatal: remote does not support filter\\n")
        sys.exit(128)
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    if "--no-checkout" not in args:
        with open(os.path.join(dst, "package.json"), "w", encoding="utf-8") as fh:
            fh.write('{{"name":"fallback-app","scripts":{{"start":"node index.js"}}}}')
    sys.exit(0)
if "ls-tree" in args:
    sys.stdout.write("package.json\\0index.js\\0")
    sys.exit(0)
if "checkout" in args:
    dst = args[args.index("-C") + 1]
    with open(os.path.join(dst, "package.json"), "w", encoding="utf-8") as fh:
        fh.write('{{"name":"sparse-app","scripts":{{"start":"node index.js"}}}}')
    with open(os.path.join(dst, "index.js"), "w", encoding="utf-8") as fh:
        fh.write("console.log('hi');\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("deadbeef1234567890abcdef1234567890abcdef")
    print("main")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        git_sh = os.path.join(sparse_dir, "sparse-git")
        Path(git_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(git_sh, 0o755)
        _, docker_sh = _write_fake_git_and_docker(sparse_dir)

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="sparse-test-token-123456",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )

        # 1. Sparse/blobless path checks out only matched detection files
        res1 = svc.inspect_git({"gitRepoUrl": "https://github.com/acme/sparse-app"})
        self.assertEqual(res1["detectedRuntime"], "node")
        self.assertEqual(res1["commitSha"], "deadbeef1234567890abcdef1234567890abcdef")
        self.assertEqual(res1["resolvedBranch"], "main")
        calls1 = [
            json.loads(line)
            for line in Path(calls_log).read_text(encoding="utf-8").splitlines()
        ]
        self.assertTrue(any("--filter=blob:none" in c and "--no-checkout" in c for c in calls1))
        self.assertTrue(any("ls-tree" in c for c in calls1))
        self.assertTrue(any("checkout" in c for c in calls1))

        # 2. If --filter=blob:none fails, falls back automatically to full shallow clone
        Path(calls_log).write_text("", encoding="utf-8")
        Path(fail_filter_flag).write_text("1", encoding="utf-8")
        res2 = svc.inspect_git({"gitRepoUrl": "https://github.com/acme/fallback-app"})
        self.assertEqual(res2["detectedRuntime"], "node")
        calls2 = [
            json.loads(line)
            for line in Path(calls_log).read_text(encoding="utf-8").splitlines()
        ]
        clone_calls = [c for c in calls2 if "clone" in c]
        self.assertEqual(len(clone_calls), 2)
        self.assertIn("--filter=blob:none", clone_calls[0])
        self.assertNotIn("--filter=blob:none", clone_calls[1])

    def test_http_keep_alive_and_error_close(self) -> None:
        import http.client

        token = "keepalive-test-token-123456"
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token=token,
        )
        handler_cls = rb.make_handler(svc)
        server = rb.ThreadingTcpHttpServer(("127.0.0.1", 0), handler_cls)
        port = server.server_address[1]
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        conn = http.client.HTTPConnection("127.0.0.1", port, timeout=5)
        try:
            conn.request("GET", "/health", headers={"Connection": "keep-alive"})
            r1 = conn.getresponse()
            r1.read()
            self.assertEqual(r1.status, 200)
            self.assertEqual((r1.getheader("Connection") or "").lower(), "keep-alive")
            sock1 = conn.sock.fileno() if conn.sock else None

            body = json.dumps({"slugs": []}).encode("utf-8")
            conn.request(
                "POST",
                "/v1/apps/statuses",
                body=body,
                headers={
                    "X-VPSAgent-Runtime-Token": token,
                    "Content-Type": "application/json",
                    "Content-Length": str(len(body)),
                },
            )
            r2 = conn.getresponse()
            self.assertEqual(r2.status, 200)
            self.assertEqual((r2.getheader("Connection") or "").lower(), "keep-alive")
            self.assertEqual(json.loads(r2.read().decode("utf-8")), {"statuses": {}})
            sock2 = conn.sock.fileno() if conn.sock else None
            self.assertIsNotNone(sock1)
            self.assertEqual(sock1, sock2)

            conn.request("GET", "/does-not-exist")
            r3 = conn.getresponse()
            r3.read()
            self.assertEqual(r3.status, 404)
            self.assertEqual((r3.getheader("Connection") or "").lower(), "close")
        finally:
            conn.close()
            server.shutdown()
            server.server_close()

    def test_route_caddy_serves_and_forwards_extra_addresses(self) -> None:
        from unittest import mock

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="caddy-extra-test-token-1234",
        )
        route_file = Path(self.caddy_dir) / "blog.caddy"
        ok = subprocess.CompletedProcess(["docker"], 0, stdout="", stderr="")
        base = {"slug": "blog", "domain": "blog.com", "internalPort": 3000}
        www = {"domain": "WWW.blog.com", "redirect": True}
        shop = {"domain": "shop.blog.com", "redirect": False}

        with mock.patch.object(svc, "_run_docker", return_value=ok) as docker:
            # The main server's part may be older and send no extra addresses.
            self.assertEqual(svc.route_caddy(base)["extraDomains"], [])
            def without_marker(text: str) -> str:
                return "".join(
                    line for line in text.splitlines(True) if "@vpsagent_check" not in line
                )

            self.assertEqual(
                without_marker(route_file.read_text(encoding="utf-8")),
                "# Managed by VPSAgent Runtime Bridge for app: blog\n"
                "blog.com {\n"
                "\tencode zstd gzip\n"
                "\theader {\n"
                '\t\t?Strict-Transport-Security "max-age=31536000"\n'
                '\t\t?X-Content-Type-Options "nosniff"\n'
                '\t\t?Referrer-Policy "strict-origin-when-cross-origin"\n'
                "\t\t-Server\n"
                "\t}\n"
                "\treverse_proxy vpsagent-app-blog:3000\n"
                "}\n",
            )

            res = svc.route_caddy({**base, "extraDomains": [www, shop]})
            self.assertEqual(
                res["extraDomains"], [{"domain": "www.blog.com", "redirect": True}, shop]
            )
            routes = route_file.read_text(encoding="utf-8")
            self.assertEqual(
                rb._extract_domains_from_caddy_text(routes),
                {"blog.com", "www.blog.com", "shop.blog.com"},
            )
            self.assertIn(
                "www.blog.com {\n"
                '\theader Cache-Control "max-age=3600"\n'
                "\tredir https://blog.com{uri} 308\n"
                "}\n",
                without_marker(routes),
            )
            self.assertEqual(svc._caddy_routed_app_slugs(), ["blog"])

            too_many = [
                {"domain": f"a{n}.blog.com", "redirect": False}
                for n in range(rb.MAX_EXTRA_DOMAINS + 1)
            ]
            docker.reset_mock()
            for domain, extras in [
                ("blog.com", "www.blog.com"),
                ("blog.com", ["www.blog.com"]),
                ("blog.com", [{"domain": "www.blog.com"}]),
                ("blog.com", [{"domain": "www.blog.com", "redirect": "no"}]),
                ("blog.com", [{"domain": "x.com {\n}\nevil.com", "redirect": False}]),
                ("blog.com", [{"domain": "blog.com", "redirect": True}]),
                ("blog.com", [www, www]),
                ("blog.com", too_many),
                (None, [www]),
            ]:
                with self.subTest(domain=domain, extras=extras):
                    with self.assertRaises(rb.BridgeRequestError) as ctx:
                        svc.route_caddy({**base, "domain": domain, "extraDomains": extras})
                    self.assertEqual(ctx.exception.status_code, 400)
            docker.assert_not_called()
            self.assertEqual(route_file.read_text(encoding="utf-8"), routes)

            self.assertFalse(svc.route_caddy({**base, "domain": None})["routed"])
            self.assertFalse(route_file.exists())

    def test_route_caddy_direct_network_connect_and_auto_node_dockerignore(self) -> None:
        from unittest import mock

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="caddy-direct-test-token-1234",
        )
        seen_calls: list[list[str]] = []

        def fake_docker_missing_net(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
            seen_calls.append(list(args))
            return subprocess.CompletedProcess(
                ["docker", *args],
                1,
                stdout="",
                stderr="Error response from daemon: network vpsagent-demo-net_app_net not found",
            )

        with mock.patch.object(svc, "_run_docker", side_effect=fake_docker_missing_net):
            with self.assertRaises(rb.BridgeRequestError) as ctx:
                svc.route_caddy(
                    {"slug": "demo-net", "domain": "demo.example.com", "internalPort": 3000}
                )
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertIn("not running yet", str(ctx.exception))
        self.assertEqual(seen_calls, [["network", "connect", "vpsagent-demo-net_app_net", "vpsagent-caddy"]])

        # BuildKit env vars are only set in sanitized subprocess env when explicitly enabled
        env_default = rb._sanitized_subprocess_env()
        self.assertNotIn("DOCKER_BUILDKIT", env_default)
        self.assertNotIn("COMPOSE_DOCKER_CLI_BUILD", env_default)
        env = rb._sanitized_subprocess_env(enable_buildkit=True)
        self.assertEqual(env.get("DOCKER_BUILDKIT"), "1")
        self.assertEqual(env.get("COMPOSE_DOCKER_CLI_BUILD"), "1")

        # Auto-detected Node build creates .dockerignore & uses --no-audit --no-fund + cache mount
        node_dir = tempfile.mkdtemp(dir=self.tmp)
        captured: dict[str, Any] = {}
        git_py = os.path.join(node_dir, "node_git.py")
        Path(git_py).write_text(
            """import json, os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    with open(os.path.join(dst, "package.json"), "w", encoding="utf-8") as fh:
        json.dump({"name": "node-app", "scripts": {"start": "node server.js"}}, fh)
    with open(os.path.join(dst, "server.js"), "w", encoding="utf-8") as fh:
        fh.write("require('http').createServer().listen(3000);\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("0123456789abcdef0123456789abcdef01234567")
    print("main")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        git_sh = os.path.join(node_dir, "node-git")
        Path(git_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(git_sh, 0o755)
        docker_py = os.path.join(node_dir, "node_docker.py")
        seen_file = os.path.join(node_dir, "seen.json")
        Path(docker_py).write_text(
            f"""import json, os, sys
args = sys.argv[1:]
if args[:1] == ["build"]:
    ctx = args[-1]
    df = args[args.index("-f") + 1]
    di = os.path.join(ctx, ".dockerignore")
    with open({seen_file!r}, "w", encoding="utf-8") as fh:
        json.dump({{
            "dockerignore": open(di).read() if os.path.exists(di) else "",
            "dockerfile": open(df).read(),
        }}, fh)
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        docker_sh = os.path.join(node_dir, "node-docker")
        Path(docker_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(docker_sh, 0o755)

        svc_node = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="node-build-token-123456",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        built = svc_node.build_git(
            {
                "slug": "node-app",
                "gitRepoUrl": "https://github.com/acme/node-app",
                "dockerfilePath": "auto",
            }
        )
        self.assertTrue(built["ok"])
        captured = json.loads(Path(seen_file).read_text(encoding="utf-8"))
        self.assertIn("node_modules", captured["dockerignore"])
        self.assertIn(".env.*", captured["dockerignore"])
        self.assertIn("--no-audit --no-fund", captured["dockerfile"])
        self.assertIn("--mount=type=cache", captured["dockerfile"])

    def test_batched_recurring_health_sweep_skips_stopped_and_prunes_stale(self) -> None:
        from unittest import mock

        state_a = {"code": 200}
        state_b = {"code": 500}

        class _SweepHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                code = state_a["code"] if self.path.startswith("/a") else state_b["code"]
                self.send_response(code)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _SweepHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        try:
            # 1. Zero probeHttp:true apps -> 0 docker calls, clears falsy & stale _host_health
            off_dir = os.path.join(self.apps_root, "app-off")
            os.makedirs(off_dir, exist_ok=True)
            Path(os.path.join(off_dir, "probe.json")).write_text(
                json.dumps({"probeHttp": False, "internalPort": port, "probePath": "/"}),
                encoding="utf-8",
            )
            no_probe_dir = os.path.join(self.apps_root, "app-no-probe")
            os.makedirs(no_probe_dir, exist_ok=True)

            svc = rb.RuntimeService(
                apps_root=self.apps_root,
                caddy_apps_dir=self.caddy_dir,
                caddy_container="vpsagent-caddy",
                runtime_token="sweep-test-token-123456",
                health_retries=3,
            )
            try:
                svc._record_host_health("deleted-app", "/", {"ok": False, "statusCode": 500})
                svc._record_host_health("app-off", "/", {"ok": False, "statusCode": 500})

                docker_calls: list[list[str]] = []

                def fake_docker(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                    docker_calls.append(list(args))
                    if args[:1] == ["ps"]:
                        stdout = "\n".join(
                            [
                                "cid-a\tvpsagent-run-a\tvpsagent-app-run-a",
                                "cid-b\tvpsagent-run-b\tvpsagent-app-run-b",
                            ]
                        )
                        return subprocess.CompletedProcess(["docker", *args], 0, stdout=stdout, stderr="")
                    if args[:1] == ["inspect"]:
                        if "--format" in args:
                            stdout = "\n".join(
                                [
                                    '/vpsagent-app-run-a\t{"vpsagent-run-a_app_net":{"IPAddress":"127.0.0.1"}}',
                                    '/vpsagent-app-run-b\t{"vpsagent-run-b_app_net":{"IPAddress":"127.0.0.1"}}',
                                ]
                            )
                            return subprocess.CompletedProcess(["docker", *args], 0, stdout=stdout, stderr="")
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr="")

                with mock.patch.object(svc, "_run_docker", side_effect=fake_docker):
                    empty_res = svc.run_recurring_health_sweep()
                self.assertEqual(empty_res, {})
                self.assertEqual(docker_calls, [])
                self.assertIsNone(svc._get_host_health("deleted-app"))
                self.assertIsNone(svc._get_host_health("app-off"))

                # 2. Mixed running + stopped + disabled -> 1 ps + 1 batched inspect (only running!)
                for slug, path in (("run-a", "/a"), ("run-b", "/b"), ("stopped-c", "/c")):
                    d = os.path.join(self.apps_root, slug)
                    os.makedirs(d, exist_ok=True)
                    Path(os.path.join(d, "probe.json")).write_text(
                        json.dumps({"probeHttp": True, "internalPort": port, "probePath": path}),
                        encoding="utf-8",
                    )
                svc._record_host_health("stopped-c", "/c", {"ok": True, "statusCode": 200})

                docker_calls.clear()
                with mock.patch.object(svc, "_run_docker", side_effect=fake_docker):
                    sweep_res = svc.run_recurring_health_sweep()

                self.assertEqual(len(docker_calls), 2)
                self.assertEqual(docker_calls[0][:1], ["ps"])
                self.assertEqual(docker_calls[1][:1], ["inspect"])
                self.assertIn("cid-a", docker_calls[1])
                self.assertIn("cid-b", docker_calls[1])
                self.assertNotIn("stopped-c", " ".join(docker_calls[1]))
                self.assertIsNone(svc._get_host_health("stopped-c"))
                self.assertEqual(sweep_res["run-a"]["status"], "healthy")
                self.assertEqual(sweep_res["run-b"]["consecutiveFailures"], 1)

                # 3. Legacy mock returning JSON array on inspect falls back cleanly
                def fake_legacy_docker(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                    if args[:1] == ["ps"] and any("{{.ID}}\t{{.Label" in a for a in args):
                        return subprocess.CompletedProcess(
                            ["docker", *args],
                            0,
                            stdout="cid-a\tvpsagent-run-a\tvpsagent-app-run-a\n",
                            stderr="",
                        )
                    if args[:1] == ["ps"]:
                        return subprocess.CompletedProcess(["docker", *args], 0, stdout="cid-a\n", stderr="")
                    if args[:1] == ["inspect"]:
                        return subprocess.CompletedProcess(
                            ["docker", *args],
                            0,
                            stdout=json.dumps(
                                [
                                    {
                                        "Id": "cid-a",
                                        "Name": "/vpsagent-app-run-a",
                                        "State": {"Status": "running", "Running": True, "ExitCode": 0},
                                        "HostConfig": {"CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"], "Privileged": False, "Binds": []},
                                        "Mounts": [],
                                        "NetworkSettings": {"Networks": {"vpsagent-run-a_app_net": {"IPAddress": "127.0.0.1"}}},
                                    }
                                ]
                            ),
                            stderr="",
                        )
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr="")

                with mock.patch.object(svc, "_run_docker", side_effect=fake_legacy_docker):
                    fallback_res = svc.run_recurring_health_sweep()
                self.assertEqual(fallback_res["run-a"]["status"], "healthy")
            finally:
                svc.close()
        finally:
            srv.shutdown()
            srv.server_close()

    def test_auto_dockerfiles_cache_pip_and_prune_nextjs_cache(self) -> None:
        with tempfile.TemporaryDirectory(dir=self.tmp) as tmp:
            # 1. Self-contained requirements.txt -> layer-cached COPY requirements.txt before COPY . .
            py_req = os.path.join(tmp, "py-req")
            os.makedirs(py_req)
            Path(os.path.join(py_req, "requirements.txt")).write_text(
                "fastapi\nuvicorn\n# comment referencing ./dev.txt\n", encoding="utf-8"
            )
            Path(os.path.join(py_req, "main.py")).write_text("app = None\n", encoding="utf-8")
            req_info = rb._inspect_cloned_repo(py_req, "https://github.com/acme/py-req", "main", "abc", "auto")
            req_df = req_info["generatedDockerfile"]
            self.assertIn("COPY requirements.txt ./\n", req_df)
            self.assertRegex(req_df, r"--mount=type=cache,id=pip-[0-9a-f]{12},target=/root/\.cache/pip")
            self.assertLess(req_df.index("pip install -r requirements.txt"), req_df.index("COPY . ."))

            # 2. requirements.txt referencing -r requirements/base.txt -> COPY . . before pip install
            py_nested = os.path.join(tmp, "py-nested")
            os.makedirs(py_nested)
            Path(os.path.join(py_nested, "requirements.txt")).write_text(
                "-r requirements/base.txt\ngunicorn\n", encoding="utf-8"
            )
            Path(os.path.join(py_nested, "app.py")).write_text("app = None\n", encoding="utf-8")
            nested_info = rb._inspect_cloned_repo(py_nested, "https://github.com/acme/py-nested", "main", "abc2", "auto")
            nested_df = nested_info["generatedDockerfile"]
            self.assertNotIn("COPY requirements.txt ./", nested_df)
            self.assertRegex(nested_df, r"--mount=type=cache,id=pip-[0-9a-f]{12},target=/root/\.cache/pip")
            self.assertLess(nested_df.index("COPY . ."), nested_df.index("pip install -r requirements.txt"))

            # 2b. requirements.txt with editable/local references (-e ., ../shared, file:...) -> COPY . . first
            for idx, bad_req in enumerate(("-e .\n", "../shared_pkg\n", "pkg @ file:///tmp/pkg.whl\n")):
                py_local = os.path.join(tmp, f"py-local-{idx}")
                os.makedirs(py_local)
                Path(os.path.join(py_local, "requirements.txt")).write_text(bad_req, encoding="utf-8")
                local_df = rb._inspect_cloned_repo(
                    py_local, "https://github.com/acme/py-local", "main", "abc3", "auto"
                )["generatedDockerfile"]
                self.assertLess(
                    local_df.index("COPY . ."),
                    local_df.index("pip install -r requirements.txt"),
                    msg=f"Expected COPY . . before pip install for {bad_req!r}:\n{local_df}",
                )

            # 3. Python with pyproject.toml only -> COPY . . before pip install . (for src/ layouts)
            py_proj = os.path.join(tmp, "py-proj")
            os.makedirs(py_proj)
            Path(os.path.join(py_proj, "pyproject.toml")).write_text("[project]\nname='demo'\n", encoding="utf-8")
            Path(os.path.join(py_proj, "app.py")).write_text("print('hi')\n", encoding="utf-8")
            proj_info = rb._inspect_cloned_repo(py_proj, "https://github.com/acme/py-proj", "main", "def", "auto")
            proj_df = proj_info["generatedDockerfile"]
            self.assertNotIn("COPY pyproject.toml ./", proj_df)
            self.assertRegex(proj_df, r"--mount=type=cache,id=pip-[0-9a-f]{12},target=/root/\.cache/pip")
            self.assertLess(proj_df.index("COPY . ."), proj_df.index("pip install ."))

            # 4. Next.js prunes .next/cache in build step
            next_dir = os.path.join(tmp, "next-cache")
            os.makedirs(next_dir)
            Path(os.path.join(next_dir, "package.json")).write_text(
                json.dumps({"name": "next-cache", "dependencies": {"next": "15.0.0"}, "scripts": {"build": "next build"}}),
                encoding="utf-8",
            )
            next_info = rb._inspect_cloned_repo(next_dir, "https://github.com/acme/next-cache", "main", "ghi", "auto")
            self.assertIn("RUN npm run build && rm -rf .next/cache\n", next_info["generatedDockerfile"])

    def test_proc_kernel_thread_skip_readline_and_throttled_readiness(self) -> None:
        from unittest import mock

        # 1. Idle kernel thread (flags & 0x200000 and rss == 0) is skipped; flags == 0 synthetic still works
        kthread_stat = "12 (kworker/0:1) I 2 0 0 0 -1 69238880 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0 18446744073709551615"
        self.assertIsNone(rb.parse_proc_pid_stat(kthread_stat))
        synth_zero_rss = "102 (synth) S 1 1 1 0 -1 0 0 0 0 0 10 5 0 0 20 0 1 0 100 0 0 0"
        self.assertIsNotNone(rb.parse_proc_pid_stat(synth_zero_rss))

        # 2. HostTelemetryCollector caches hostname & MemTotal and uses readline() on /proc/stat
        collector = rb.HostTelemetryCollector(cold_sample_sleep_s=0.0)
        c1 = collector.collect("/")
        c2 = collector.collect("/")
        self.assertEqual(c1["metrics"]["hostname"], c2["metrics"]["hostname"])
        self.assertIsNotNone(collector._mem_total_kb)

        # 3. check_readiness throttles inspect_workload when any_starting and timeoutSeconds >= 2.0
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="throttle-test-token-1234",
        )
        try:
            call_count = 0

            def fake_inspect(_payload: dict[str, Any], **_kwargs: Any) -> dict[str, Any]:
                nonlocal call_count
                call_count += 1
                health = "starting" if call_count == 1 else "healthy"
                return {
                    "slug": "starting-app",
                    "status": "running",
                    "containers": [{"healthStatus": health, "running": True, "ipAddress": "127.0.0.1"}],
                    "httpProbe": None,
                }

            with mock.patch.object(svc, "inspect_workload", side_effect=fake_inspect):
                res = svc.check_readiness(
                    {
                        "slug": "starting-app",
                        "internalPort": 8080,
                        "probeHttp": False,
                        "timeoutSeconds": 2.2,
                        "pollIntervalMs": 50,
                    }
                )
            self.assertTrue(res["ready"])
            self.assertEqual(call_count, 2)
            self.assertGreaterEqual(res["elapsedMs"], 1400.0)
        finally:
            svc.close()

    def test_core_compose_up_removes_only_superseded_core_image_and_limits_present(self) -> None:
        from unittest import mock

        vpsagent_root = os.path.join(self.tmp, "core-root")
        os.makedirs(vpsagent_root, exist_ok=True)
        Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text("services: {}\n", encoding="utf-8")
        Path(os.path.join(vpsagent_root, ".env")).write_text("VPSAGENT_RUNTIME_TOKEN=tok\n", encoding="utf-8")

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            vpsagent_root=vpsagent_root,
            runtime_token="prune-test-token-1234",
        )
        try:
            docker_calls: list[list[str]] = []
            inspect_seq = ["sha256:core-old-111", "sha256:core-new-222"]

            def fake_run_docker(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                docker_calls.append(list(args))
                if args[:2] == ["image", "inspect"]:
                    out = inspect_seq.pop(0) if inspect_seq else ""
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout=out + "\n", stderr="")
                return subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr="")

            with mock.patch.object(svc, "_host_has_buildx", return_value=True), \
                 mock.patch("subprocess.run", return_value=subprocess.CompletedProcess(["docker"], 0, stdout="", stderr="")) as sub_run, \
                 mock.patch.object(svc, "_run_docker", side_effect=fake_run_docker):
                proc = svc._run_core_compose_up(self.tmp)
            self.assertEqual(proc.returncode, 0)
            self.assertEqual(
                docker_calls,
                [
                    ["image", "inspect", "--format", "{{.Id}}", "vpsagent/core:local"],
                    ["image", "inspect", "--format", "{{.Id}}", "vpsagent/core:local"],
                    ["image", "rm", "sha256:core-old-111"],
                ],
            )
            self.assertNotIn(["image", "prune", "-f"], docker_calls)
            self.assertEqual(sub_run.call_args.kwargs["env"].get("DOCKER_BUILDKIT"), "1")

            # Unchanged image ID must NOT remove the image
            docker_calls.clear()
            inspect_seq = ["sha256:core-same", "sha256:core-same"]
            with mock.patch.object(svc, "_host_has_buildx", return_value=False), \
                 mock.patch("subprocess.run", return_value=subprocess.CompletedProcess(["docker"], 0, stdout="", stderr="")) as sub_run_nobx, \
                 mock.patch.object(svc, "_run_docker", side_effect=fake_run_docker):
                proc2 = svc._run_core_compose_up(self.tmp)
            self.assertEqual(proc2.returncode, 0)
            self.assertFalse(any(c[:2] == ["image", "rm"] for c in docker_calls))
            self.assertNotIn("DOCKER_BUILDKIT", sub_run_nobx.call_args.kwargs["env"])
            self.assertNotIn("COMPOSE_DOCKER_CLI_BUILD", sub_run_nobx.call_args.kwargs["env"])
            # Prebuilt release image: pull + tag skips local build (--no-build)
            docker_calls.clear()
            inspect_seq = ["sha256:core-old-111", "sha256:core-prebuilt-333"]
            with mock.patch("subprocess.run", return_value=subprocess.CompletedProcess(["docker"], 0, stdout="", stderr="")) as sub_run_pull, \
                 mock.patch.object(svc, "_run_docker", side_effect=fake_run_docker):
                proc3 = svc._run_core_compose_up(
                    self.tmp, prebuilt_image="ghcr.io/vpsagent/vpsagent-core:v2.1.0"
                )
            self.assertEqual(proc3.returncode, 0)
            self.assertIn(["pull", "ghcr.io/vpsagent/vpsagent-core:v2.1.0"], docker_calls)
            self.assertIn(["tag", "ghcr.io/vpsagent/vpsagent-core:v2.1.0", "vpsagent/core:local"], docker_calls)
            self.assertIn("--no-build", sub_run_pull.call_args.args[0])
            self.assertNotIn("--build", sub_run_pull.call_args.args[0])

            # Prebuilt pull failure falls back cleanly to local --build
            def fail_pull_docker(args: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                docker_calls.append(args)
                if args[:1] == ["pull"]:
                    return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr="manifest unknown")
                return subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr="")

            docker_calls.clear()
            with mock.patch.object(svc, "_host_has_buildx", return_value=False), \
                 mock.patch("subprocess.run", return_value=subprocess.CompletedProcess(["docker"], 0, stdout="", stderr="")) as sub_run_fb, \
                 mock.patch.object(svc, "_run_docker", side_effect=fail_pull_docker):
                proc4 = svc._run_core_compose_up(
                    self.tmp, prebuilt_image="ghcr.io/vpsagent/vpsagent-core:v9.9.9"
                )
            self.assertEqual(proc4.returncode, 0)
            self.assertIn("--build", sub_run_fb.call_args.args[0])
            self.assertNotIn("--no-build", sub_run_fb.call_args.args[0])
        finally:
            svc.close()

        bootstrap_dir = BRIDGE_PATH.parent
        dockerfile_text = (bootstrap_dir / "Dockerfile").read_text(encoding="utf-8")
        self.assertIn("--max-old-space-size=128", dockerfile_text)
        self.assertIn("/usr/local/lib/node_modules/npm", dockerfile_text)
        self.assertIn("dist/server.mjs", dockerfile_text)
        self.assertNotIn("node_modules ./node_modules", dockerfile_text)

        compose_text = (bootstrap_dir / "docker-compose.core.yml").read_text(encoding="utf-8")
        self.assertIn('mem_limit: "128m"', compose_text)
        self.assertIn('mem_limit: "256m"', compose_text)
        self.assertIn("pids_limit: 128", compose_text)
        self.assertEqual(compose_text.count("interval: 60s"), 2)

    def test_release_worker_pulls_verified_digest_and_rolls_back_without_rebuilding(self) -> None:
        """Default GitHub release updates pull the SHA256SUMS-verified image digest and roll back via :rollback without a cold build."""
        import hashlib
        import io
        import tarfile
        from unittest import mock

        vpsagent_root = os.path.join(self.tmp, "rel-prebuilt-root")
        prev_repo = os.path.join(vpsagent_root, "releases", "v0.1.0")
        os.makedirs(os.path.join(prev_repo, "bootstrap"), exist_ok=True)
        Path(os.path.join(vpsagent_root, "docker-compose.yml")).write_text("services: {}\n", encoding="utf-8")
        Path(os.path.join(vpsagent_root, "Caddyfile")).write_text("old-caddy\n", encoding="utf-8")
        Path(os.path.join(vpsagent_root, ".env")).write_text("VPSAGENT_RUNTIME_TOKEN=tok\n", encoding="utf-8")

        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, content in [
                ("vpsagent-v0.2.0/package.json", b'{"name":"vpsagent","version":"0.2.0"}\n'),
                ("vpsagent-v0.2.0/bootstrap/Dockerfile", b"FROM node:24-alpine\n"),
                ("vpsagent-v0.2.0/bootstrap/docker-compose.core.yml", b"services: {}\n"),
                ("vpsagent-v0.2.0/bootstrap/Caddyfile", b"new-caddy\n"),
                ("vpsagent-v0.2.0/bootstrap/runtime-bridge.py", b"#!/usr/bin/env python3\n"),
            ]:
                info = tarfile.TarInfo(name)
                info.size = len(content)
                tf.addfile(info, io.BytesIO(content))
        tar_bytes = buf.getvalue()
        tar_sha = hashlib.sha256(tar_bytes).hexdigest()
        img_digest = "a" * 64
        sums_bytes = f"{tar_sha}  vpsagent-v0.2.0.tar.gz\n{img_digest}  vpsagent-core-image\n".encode("utf-8")

        apps_dir = os.path.join(vpsagent_root, "apps")
        caddy_dir = os.path.join(vpsagent_root, "caddy")
        os.makedirs(apps_dir, exist_ok=True)
        os.makedirs(caddy_dir, exist_ok=True)
        svc = rb.RuntimeService(
            apps_root=apps_dir,
            caddy_apps_dir=caddy_dir,
            caddy_container="vpsagent-caddy",
            vpsagent_root=vpsagent_root,
            repo_dir=prev_repo,
            release_repo="VPSAgent/vpsagent",
            allow_unauthenticated=True,
            docker_socket="",
        )
        try:
            docker_calls: list[list[str]] = []
            compose_cmds: list[list[str]] = []

            def fake_run_docker(args: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                docker_calls.append(args)
                if args[:2] == ["image", "inspect"]:
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout="sha256:old-img\n", stderr="")
                return subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr="")

            def fake_fetch(url: str, **kwargs: object) -> tuple[int, dict[str, str], bytes | None, str | None]:
                stream_to = kwargs.get("stream_to_file")
                if isinstance(stream_to, str):
                    Path(stream_to).write_bytes(tar_bytes)
                    return 200, {}, None, tar_sha
                return 200, {}, sums_bytes, None

            def fake_sub_run(cmd: list[str], **kwargs: object) -> subprocess.CompletedProcess[str]:
                compose_cmds.append(cmd)
                return subprocess.CompletedProcess(cmd, 0, stdout="", stderr="")

            target = {
                "tag": "v0.2.0",
                "version": "0.2.0",
                "releaseRepo": "VPSAgent/vpsagent",
                "assetName": "vpsagent-v0.2.0.tar.gz",
                "downloadUrl": "https://github.com/VPSAgent/vpsagent/releases/download/v0.2.0/vpsagent-v0.2.0.tar.gz",
                "checksumUrl": "https://github.com/VPSAgent/vpsagent/releases/download/v0.2.0/SHA256SUMS",
                "checksumAssetName": "SHA256SUMS",
                "assetDigestSha256": None,
            }

            # Simulate Caddy reload failure after pulling the verified digest image:
            # rollback must restore `vpsagent/core:rollback` and bring compose up with `--no-build`.
            with mock.patch.object(svc, "_fetch_release_http", side_effect=fake_fetch), \
                 mock.patch.object(svc, "_run_docker", side_effect=fake_run_docker), \
                 mock.patch.object(svc, "_validate_and_reload_caddy", side_effect=RuntimeError("bad caddy")), \
                 mock.patch("subprocess.run", side_effect=fake_sub_run):
                svc._run_core_update_release_worker(target)

            expected_ref = f"ghcr.io/vpsagent/vpsagent-core@sha256:{img_digest}"
            self.assertIn(["tag", "vpsagent/core:local", "vpsagent/core:rollback"], docker_calls)
            self.assertIn(["pull", expected_ref], docker_calls)
            self.assertIn(["tag", expected_ref, "vpsagent/core:local"], docker_calls)
            self.assertIn(["tag", "vpsagent/core:rollback", "vpsagent/core:local"], docker_calls)
            self.assertIn(["image", "rm", "vpsagent/core:rollback"], docker_calls)
            self.assertIn(["image", "rm", expected_ref], docker_calls)
            self.assertEqual(len(compose_cmds), 2)
            self.assertIn("--no-build", compose_cmds[0])
            self.assertIn("--no-build", compose_cmds[1])
            self.assertEqual(svc._update_state["state"], "failed")
        finally:
            svc.close()

    def test_no_buildx_fallback_skips_buildkit_env_and_cache_mounts(self) -> None:
        nb_dir = tempfile.mkdtemp(dir=self.tmp)
        git_py = os.path.join(nb_dir, "nb_git.py")
        Path(git_py).write_text(
            """import os, sys
args = sys.argv[1:]
if "clone" in args:
    dst = args[-1]
    os.makedirs(dst, exist_ok=True)
    with open(os.path.join(dst, "requirements.txt"), "w", encoding="utf-8") as fh:
        fh.write("fastapi\\n")
    with open(os.path.join(dst, "main.py"), "w", encoding="utf-8") as fh:
        fh.write("app = None\\n")
    sys.exit(0)
if "rev-parse" in args:
    print("0123456789abcdef0123456789abcdef01234567")
    print("main")
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        git_sh = os.path.join(nb_dir, "nb-git")
        Path(git_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{git_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(git_sh, 0o755)

        seen_file = os.path.join(nb_dir, "docker-seen.json")
        buildx_calls_file = os.path.join(nb_dir, "buildx-calls.log")
        docker_py = os.path.join(nb_dir, "nb_docker.py")
        Path(docker_py).write_text(
            f"""import json, os, sys
args = sys.argv[1:]
if args == ["buildx", "version"]:
    with open({buildx_calls_file!r}, "a", encoding="utf-8") as fh:
        fh.write("buildx\\n")
    sys.stderr.write("docker: 'buildx' is not a docker command.\\n")
    sys.exit(1)
if args[:1] == ["build"]:
    df = args[args.index("-f") + 1]
    with open({seen_file!r}, "w", encoding="utf-8") as fh:
        json.dump({{
            "DOCKER_BUILDKIT": os.environ.get("DOCKER_BUILDKIT"),
            "COMPOSE_DOCKER_CLI_BUILD": os.environ.get("COMPOSE_DOCKER_CLI_BUILD"),
            "dockerfile": open(df, encoding="utf-8").read(),
        }}, fh)
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        docker_sh = os.path.join(nb_dir, "nb-docker")
        Path(docker_sh).write_text(
            f'#!/usr/bin/env sh\nexec "{sys.executable}" "{docker_py}" "$@"\n',
            encoding="utf-8",
        )
        os.chmod(docker_sh, 0o755)

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=docker_sh,
            git_bin=git_sh,
            runtime_token="nobx-token-123456",
            dns_resolver=lambda _host, _port: ["140.82.121.4"],
        )
        try:
            self.assertFalse(svc._host_has_buildx())
            self.assertFalse(svc._host_has_buildx())
            self.assertEqual(len(Path(buildx_calls_file).read_text(encoding="utf-8").splitlines()), 1)

            built = svc.build_git(
                {
                    "slug": "nobx-py",
                    "gitRepoUrl": "https://github.com/acme/nobx-py",
                    "dockerfilePath": "auto",
                }
            )
            self.assertTrue(built["ok"])
            captured = json.loads(Path(seen_file).read_text(encoding="utf-8"))
            self.assertIsNone(captured["DOCKER_BUILDKIT"])
            self.assertIsNone(captured["COMPOSE_DOCKER_CLI_BUILD"])
            self.assertNotIn("--mount=type=cache", captured["dockerfile"])
        finally:
            svc.close()

    def test_inspect_workload_id_matching_and_speculative_failure_fallback(self) -> None:
        from unittest import mock

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="inspect-spec-token-1234",
        )
        try:
            # (a) Mismatched container ID during replacement is NOT reused
            calls: list[list[str]] = []

            def fake_docker_mismatch(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                calls.append(list(args))
                if args[:1] == ["ps"]:
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout="newcid123456\n", stderr="")
                if args == ["inspect", "vpsagent-app-swap-app"]:
                    return subprocess.CompletedProcess(
                        ["docker", *args],
                        0,
                        stdout=json.dumps([
                            {
                                "Id": "oldcid9999990000000000000000000000000000000000000000000000000000",
                                "Name": "/vpsagent-app-swap-app",
                                "State": {"Status": "exited", "Running": False, "ExitCode": 1},
                                "HostConfig": {},
                                "Config": {"Image": "old:img"},
                                "NetworkSettings": {"Networks": {}},
                            }
                        ]),
                        stderr="",
                    )
                if args == ["inspect", "newcid123456"]:
                    return subprocess.CompletedProcess(
                        ["docker", *args],
                        0,
                        stdout=json.dumps([
                            {
                                "Id": "newcid1234560000000000000000000000000000000000000000000000000000",
                                "Name": "/vpsagent-app-swap-app",
                                "State": {"Status": "running", "Running": True, "ExitCode": 0},
                                "HostConfig": {},
                                "Config": {"Image": "new:img"},
                                "NetworkSettings": {"Networks": {"vpsagent-swap-app_app_net": {"IPAddress": "172.18.0.5"}}},
                            }
                        ]),
                        stderr="",
                    )
                return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr="")

            with mock.patch.object(svc, "_run_docker", side_effect=fake_docker_mismatch):
                res = svc.inspect_workload({"slug": "swap-app", "probeHttp": False}, timeout_budget_s=5.0)
            self.assertEqual(res["status"], "running")
            self.assertEqual(res["containers"][0]["id"], "newcid123456")
            self.assertIn(["inspect", "newcid123456"], calls)

            # (b) Speculative primary lookup failure/timeout does NOT abort authoritative ID inspection
            calls.clear()

            def fake_docker_spec_fail(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                calls.append(list(args))
                if args[:1] == ["ps"]:
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout="authcid12345\n", stderr="")
                if args == ["inspect", "vpsagent-app-spec-app"]:
                    raise rb.BridgeRequestError(504, "speculative timeout")
                if args == ["inspect", "authcid12345"]:
                    return subprocess.CompletedProcess(
                        ["docker", *args],
                        0,
                        stdout=json.dumps([
                            {
                                "Id": "authcid123450000000000000000000000000000000000000000000000000000",
                                "Name": "/vpsagent-app-spec-app",
                                "State": {"Status": "running", "Running": True, "ExitCode": 0},
                                "HostConfig": {},
                                "Config": {"Image": "auth:img"},
                                "NetworkSettings": {"Networks": {"vpsagent-spec-app_app_net": {"IPAddress": "172.18.0.6"}}},
                            }
                        ]),
                        stderr="",
                    )
                return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr="")

            with mock.patch.object(svc, "_run_docker", side_effect=fake_docker_spec_fail):
                res2 = svc.inspect_workload({"slug": "spec-app", "probeHttp": False}, timeout_budget_s=5.0)
            self.assertEqual(res2["status"], "running")
            self.assertEqual(res2["containers"][0]["id"], "authcid12345")
            self.assertIn(["inspect", "authcid12345"], calls)

            # (c) Worker-queue saturation honors absolute deadline and skips expired subprocesses
            release_pool = threading.Event()
            blockers = [svc._io_pool.submit(release_pool.wait, 2.0) for _ in range(4)]
            queued_calls: list[list[str]] = []
            try:
                with mock.patch.object(
                    svc,
                    "_run_docker",
                    side_effect=lambda args, **_kw: queued_calls.append(list(args))
                    or subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr=""),
                ):
                    with self.assertRaises(rb.BridgeRequestError) as qctx:
                        svc.inspect_workload({"slug": "queue-app", "probeHttp": False}, timeout_budget_s=0.1)
                self.assertEqual(qctx.exception.status_code, 504)
            finally:
                release_pool.set()
                for b in blockers:
                    b.result(timeout=2.0)
            self.assertEqual(queued_calls, [])
        finally:
            svc.close()

    def test_check_readiness_rechecks_companion_health_before_cached_ip_200(self) -> None:
        from unittest import mock

        probe_calls = {"count": 0}
        inspect_calls = {"count": 0}

        class _CachedIpHandler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                probe_calls["count"] += 1
                code = 503 if probe_calls["count"] <= 2 else 200
                self.send_response(code)
                self.send_header("Content-Length", "2")
                self.end_headers()
                self.wfile.write(b"ok")

            def log_message(self, format: str, *args: object) -> None:
                return

        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _CachedIpHandler)
        port = srv.server_address[1]
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            runtime_token="companion-health-token-123",
        )
        try:
            def fake_docker(args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
                if args[:1] == ["ps"]:
                    return subprocess.CompletedProcess(["docker", *args], 0, stdout="appcid111\npgcid222\n", stderr="")
                if args[:1] == ["inspect"]:
                    if "appcid111" not in args or "pgcid222" not in args:
                        return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr="")
                    inspect_calls["count"] += 1
                    pg_health = "healthy" if inspect_calls["count"] == 1 else "unhealthy"
                    return subprocess.CompletedProcess(
                        ["docker", *args],
                        0,
                        stdout=json.dumps([
                            {
                                "Id": "appcid1110000000000000000000000000000000000000000000000000000000",
                                "Name": "/vpsagent-app-comp-app",
                                "State": {"Status": "running", "Running": True, "ExitCode": 0},
                                "HostConfig": {},
                                "Config": {"Image": "app:latest"},
                                "NetworkSettings": {"Networks": {"vpsagent-comp-app_app_net": {"IPAddress": "127.0.0.1"}}},
                            },
                            {
                                "Id": "pgcid22200000000000000000000000000000000000000000000000000000000",
                                "Name": "/vpsagent-comp-app-postgres-1",
                                "State": {
                                    "Status": "running",
                                    "Running": True,
                                    "ExitCode": 0,
                                    "Health": {"Status": pg_health},
                                },
                                "HostConfig": {},
                                "Config": {"Image": "postgres:16"},
                                "NetworkSettings": {"Networks": {"vpsagent-comp-app_app_net": {"IPAddress": "172.18.0.9"}}},
                            },
                        ]),
                        stderr="",
                    )
                return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr="")

            with mock.patch.object(svc, "_run_docker", side_effect=fake_docker):
                res = svc.check_readiness(
                    {
                        "slug": "comp-app",
                        "internalPort": port,
                        "probeHttp": True,
                        "timeoutSeconds": 3.0,
                        "pollIntervalMs": 20,
                    }
                )
            self.assertFalse(res["ready"])
            self.assertIn("unhealthy=true", res["reason"])
            # Attempt 1 inspected, attempt 2 used cached IP (503 -> no inspect), attempt 3 got 200 and re-inspected
            self.assertEqual(inspect_calls["count"], 2)
        finally:
            svc.close()
            srv.shutdown()
            srv.server_close()


class TestCaddyAppNetworkReconnect(unittest.TestCase):
    """Recreating Caddy via core `compose up` must re-attach every routed app network."""

    ROUTED: ClassVar[dict[str, str]] = {
        "shop": "running",
        "blog": "already",
        "paused-app": "missing",
        "flaky": "error",
    }

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-caddy-net-test-")
        self.root = os.path.join(self.tmp, "root")
        self.apps_root = os.path.join(self.root, "apps")
        self.caddy_dir = os.path.join(self.root, "caddy", "apps.d")
        self.repo_dir = os.path.join(self.tmp, "src")
        for d in (self.apps_root, self.caddy_dir, self.repo_dir):
            os.makedirs(d, exist_ok=True)
        Path(os.path.join(self.root, "docker-compose.yml")).write_text("services: {}\n", encoding="utf-8")
        Path(os.path.join(self.root, ".env")).write_text("VPSAGENT_RUNTIME_TOKEN=tok\n", encoding="utf-8")
        for slug in self.ROUTED:
            Path(os.path.join(self.caddy_dir, f"{slug}.caddy")).write_text(
                f"# Managed by VPSAgent Runtime Bridge for app: {slug}\n"
                f"{slug}.example.com {{\n\tencode zstd gzip\n\treverse_proxy vpsagent-app-{slug}:8080\n}}\n",
                encoding="utf-8",
            )
        # Placeholder/non-route files must never trigger a network connect.
        Path(os.path.join(self.caddy_dir, "00-default.caddy")).write_text(
            "# Managed by VPSAgent Host Runtime Bridge.\n", encoding="utf-8"
        )
        Path(os.path.join(self.caddy_dir, "notes.txt")).write_text(
            "reverse_proxy vpsagent-app-notes:1\n", encoding="utf-8"
        )
        self.events: list[str] = []
        self.svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            vpsagent_root=self.root,
            repo_dir=self.repo_dir,
            runtime_token="caddy-net-test-token-1234",
        )

    def tearDown(self) -> None:
        self.svc.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _fake_run_docker(self, args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        if args[:2] == ["network", "connect"]:
            network, container = args[2], args[3]
            self.events.append(f"connect:{network}:{container}")
            slug = network[len("vpsagent-"):-len("_app_net")]
            mode = self.ROUTED.get(slug, "running")
            if mode == "already":
                stderr = f"Error response from daemon: endpoint with name {container} already exists in network {network}"
                return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr=stderr)
            if mode == "missing":
                stderr = f"Error response from daemon: network {network} not found"
                return subprocess.CompletedProcess(["docker", *args], 1, stdout="", stderr=stderr)
            if mode == "error":
                return subprocess.CompletedProcess(
                    ["docker", *args], 1, stdout="", stderr="Error response from daemon: daemon busy token=vpsmcp_abcdefghij1234567890"
                )
        return subprocess.CompletedProcess(["docker", *args], 0, stdout="", stderr="")

    def _fake_subprocess_run(self, args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
        if "compose" in args:
            self.events.append(f"compose:{_kwargs.get('env', {}).get('VPSAGENT_REPO_DIR', '')}")
        return subprocess.CompletedProcess(list(args), 0, stdout="", stderr="")

    def _patched(self) -> Any:
        from contextlib import ExitStack
        from unittest import mock

        stack = ExitStack()
        stack.enter_context(mock.patch.object(self.svc, "_run_docker", side_effect=self._fake_run_docker))
        stack.enter_context(mock.patch.object(self.svc, "_host_has_buildx", return_value=False))
        stack.enter_context(mock.patch.object(rb.subprocess, "run", side_effect=self._fake_subprocess_run))
        stack.enter_context(mock.patch.object(self.svc, "_sync_core_configs", return_value=[]))
        stack.enter_context(mock.patch.object(self.svc, "_schedule_bridge_restart"))
        return stack

    def _expected_connects(self) -> list[str]:
        return [f"connect:vpsagent-{slug}_app_net:vpsagent-caddy" for slug in sorted(self.ROUTED)]

    def _assert_reconnected_after_compose(self, repo_dir: str, *, compose_runs: int = 1) -> None:
        expected: list[str] = []
        for _ in range(compose_runs):
            expected.append(f"compose:{repo_dir}")
            expected.extend(self._expected_connects())
        self.assertEqual(self.events, expected)

    def test_reconnect_is_idempotent_and_skips_stopped_apps_without_failing(self) -> None:
        with self._patched():
            first = self.svc._reconnect_caddy_app_networks()
            second = self.svc._reconnect_caddy_app_networks()
        self.assertEqual(first, second)
        self.assertEqual(first["connected"], ["shop"])
        self.assertEqual(first["alreadyConnected"], ["blog"])
        self.assertEqual(first["skipped"], ["paused-app"])
        self.assertEqual(first["failed"], ["flaky"])
        self.assertEqual(self.events, self._expected_connects() * 2)
        logs = "\n".join(self.svc._update_state.get("logs") or [])
        self.assertIn("vpsagent-paused-app_app_net does not exist (app is not running)", logs)
        self.assertIn("could not re-attach Caddy to vpsagent-flaky_app_net", logs)
        self.assertIn("2 of 4 routed app(s) attached", logs)
        self.assertNotIn("vpsmcp_abcdefghij1234567890", logs)

    def test_reconnect_ignores_unrelated_route_files_and_missing_dir(self) -> None:
        Path(os.path.join(self.caddy_dir, "core.caddy")).write_text(
            "reverse_proxy vpsagent-app-core:3000\n", encoding="utf-8"
        )
        Path(os.path.join(self.caddy_dir, "Bad_Slug.caddy")).write_text(
            "reverse_proxy vpsagent-app-Bad_Slug:3000\n", encoding="utf-8"
        )
        Path(os.path.join(self.caddy_dir, "other.caddy")).write_text(
            "reverse_proxy vpsagent-app-shop:8080\n", encoding="utf-8"
        )
        self.assertEqual(self.svc._caddy_routed_app_slugs(), sorted(self.ROUTED))

        shutil.rmtree(self.caddy_dir)
        with self._patched():
            res = self.svc._reconnect_caddy_app_networks()
        self.assertEqual(res, {"connected": [], "alreadyConnected": [], "skipped": [], "failed": []})
        self.assertEqual(self.events, [])

    def test_core_compose_up_reconnects_and_survives_reconnect_errors(self) -> None:
        from unittest import mock

        with self._patched():
            proc = self.svc._run_core_compose_up(self.repo_dir)
        self.assertEqual(proc.returncode, 0)
        self._assert_reconnected_after_compose(self.repo_dir)

        with self._patched(), mock.patch.object(
            self.svc, "_caddy_routed_app_slugs", side_effect=RuntimeError("boom")
        ):
            proc = self.svc._run_core_compose_up(self.repo_dir)
        self.assertEqual(proc.returncode, 0)
        self.assertIn(
            "Warning: could not re-attach Caddy to app networks: boom",
            self.svc._update_state.get("logs") or [],
        )

    def test_local_rebuild_reconnects_caddy_networks(self) -> None:
        from unittest import mock

        with self._patched(), \
             mock.patch.object(self.svc, "_install_bridge_script_if_changed", return_value=(False, None)), \
             mock.patch.object(self.svc, "_inspect_core_repo", return_value={"currentVersion": "2.0.0"}):
            self.svc._run_core_rebuild_local_worker(self.repo_dir)
        self.assertEqual(self.svc._update_state["state"], "succeeded")
        self._assert_reconnected_after_compose(self.repo_dir)

    def test_local_rebuild_rollback_reconnects_caddy_networks_again(self) -> None:
        from unittest import mock

        with self._patched(), mock.patch.object(
            self.svc, "_install_bridge_script_if_changed", side_effect=RuntimeError("bridge install failed")
        ):
            self.svc._run_core_rebuild_local_worker(self.repo_dir)
        self.assertEqual(self.svc._update_state["state"], "failed")
        self._assert_reconnected_after_compose(self.repo_dir, compose_runs=2)

    def test_git_update_reconnects_caddy_networks(self) -> None:
        from unittest import mock

        def fake_git(_repo: str, args: list[str], **_kwargs: Any) -> subprocess.CompletedProcess[str]:
            out = "" if args[:1] == ["status"] else "abc1234567890\n"
            return subprocess.CompletedProcess(["git", *args], 0, stdout=out, stderr="")

        with self._patched(), \
             mock.patch.object(self.svc, "_run_repo_git", side_effect=fake_git), \
             mock.patch.object(self.svc, "_install_bridge_script_if_changed", return_value=(False, None)), \
             mock.patch.object(
                 self.svc,
                 "_inspect_core_repo",
                 return_value={"currentCommit": "abc1234567890", "currentVersion": "2.0.0"},
             ):
            self.svc._run_core_update_worker(self.repo_dir, "main")
        self.assertEqual(self.svc._update_state["state"], "succeeded")
        self._assert_reconnected_after_compose(self.repo_dir)

    def _release_target(self) -> tuple[dict[str, Any], bytes]:
        import io

        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tf:
            for name, content in {
                "vpsagent-v2.1.0/package.json": b'{"name":"vpsagent","version":"2.1.0"}',
                "vpsagent-v2.1.0/bootstrap/Dockerfile": b"FROM node:24-alpine\n",
                "vpsagent-v2.1.0/bootstrap/docker-compose.core.yml": b"services: {}\n",
                "vpsagent-v2.1.0/bootstrap/Caddyfile": b"# caddy\n",
                "vpsagent-v2.1.0/bootstrap/runtime-bridge.py": b"# bridge\n",
            }.items():
                ti = tarfile.TarInfo(name=name)
                ti.size = len(content)
                ti.mode = 0o644
                tf.addfile(ti, io.BytesIO(content))
        target = {
            "tag": "v2.1.0",
            "downloadUrl": "https://example.invalid/vpsagent-v2.1.0.tar.gz",
            "assetName": "vpsagent-v2.1.0.tar.gz",
        }
        return target, buf.getvalue()

    def _fake_fetch(self, tar_bytes: bytes) -> Any:
        import hashlib

        def fetch(_url: str, *, stream_to_file: str | None = None, **_kwargs: Any) -> tuple[int, dict[str, str], bytes | None, str | None]:
            assert stream_to_file
            Path(stream_to_file).write_bytes(tar_bytes)
            return 200, {}, None, hashlib.sha256(tar_bytes).hexdigest()

        return fetch

    def test_release_update_reconnects_caddy_networks(self) -> None:
        from unittest import mock

        target, tar_bytes = self._release_target()
        release_dir = os.path.join(self.root, "releases", "v2.1.0")
        with self._patched(), \
             mock.patch.object(self.svc, "_fetch_release_http", side_effect=self._fake_fetch(tar_bytes)), \
             mock.patch.object(self.svc, "_install_bridge_script_if_changed", return_value=(False, None)), \
             mock.patch.object(self.svc, "_inspect_core_repo", return_value={"currentVersion": "2.0.0"}):
            self.svc._run_core_update_release_worker(target)
        self.assertEqual(self.svc._update_state["state"], "succeeded", self.svc._update_state.get("logs"))
        self._assert_reconnected_after_compose(release_dir)

    def test_release_update_rollback_reconnects_caddy_networks_for_previous_source(self) -> None:
        from unittest import mock

        target, tar_bytes = self._release_target()
        release_dir = os.path.join(self.root, "releases", "v2.1.0")
        with self._patched(), \
             mock.patch.object(self.svc, "_fetch_release_http", side_effect=self._fake_fetch(tar_bytes)), \
             mock.patch.object(
                 self.svc, "_install_bridge_script_if_changed", side_effect=RuntimeError("bridge install failed")
             ), \
             mock.patch.object(self.svc, "_inspect_core_repo", return_value={"currentVersion": "2.0.0"}):
            self.svc._run_core_update_release_worker(target)
        self.assertEqual(self.svc._update_state["state"], "failed")
        connects = self._expected_connects()
        self.assertEqual(
            self.events,
            [f"compose:{release_dir}", *connects, f"compose:{os.path.abspath(self.repo_dir)}", *connects],
        )



class TestAgentScreenBridgeOperations(unittest.TestCase):
    """Watching the private screens of agents in a T3 Code app, through a fake `docker exec`."""

    ID = "abcdefghijklmnopqrstu-"
    PROGRAM = """import json, os, sys, time
args = sys.argv[1:]
here = os.path.dirname(__file__)
with open(os.path.join(here, "calls"), "a") as f:
    f.write(json.dumps(args) + "\\n")
if args[0] == "inspect":
    try:
        print(open(os.path.join(here, args[-1])).read())
    except OSError:
        sys.exit(1)
elif args[-1] == "list":
    print(open(os.path.join(here, "list")).read(), end="")
    sys.exit(int(open(os.path.join(here, "code")).read()))
else:
    out = sys.stdout.buffer
    out.write(b"hello")
    out.flush()
    while data := sys.stdin.buffer.read1(100):
        if data == b"stop":
            sys.exit(0)
        if data == b"hang":
            time.sleep(60)
        out.write(data.upper())
        out.flush()
    open(os.path.join(here, "ended"), "w").close()
"""

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-screens-", dir="/tmp")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        for slug in ("t3", "off", "foreign", "gone"):
            os.makedirs(os.path.join(self.tmp, "apps", slug))
        self.write("docker.py", self.PROGRAM)
        self.write("docker", f'#!/bin/sh\nexec "{sys.executable}" "{self.tmp}/docker.py" "$@"\n')
        os.chmod(os.path.join(self.tmp, "docker"), 0o755)
        self.write("code", "0")
        for slug, running, project in (("t3", True, "vpsagent-t3"), ("off", False, "vpsagent-off"),
                                       ("foreign", True, "someone-else")):
            self.write(f"vpsagent-app-{slug}", json.dumps([{
                "Id": f"id-{slug}", "State": {"Running": running},
                "Config": {"Labels": {"com.docker.compose.project": project}}}]))
        self.service = rb.RuntimeService(
            apps_root=os.path.join(self.tmp, "apps"),
            caddy_apps_dir=os.path.join(self.tmp, "caddy"),
            caddy_container="vpsagent-caddy",
            docker_bin=os.path.join(self.tmp, "docker"),
            runtime_token="secret-token-for-unit-test-1234",
        )
        path = os.path.join(self.tmp, "bridge.sock")
        self.server = rb.ThreadingUnixHttpServer(path, rb.make_handler(self.service))
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def write(self, name: str, content: str) -> None:
        Path(self.tmp, name).write_text(content, encoding="utf-8")

    def execs(self) -> list[list[str]]:
        try:
            lines = Path(self.tmp, "calls").read_text().splitlines()
        except OSError:
            return []
        return [args for args in map(json.loads, lines) if args[0] == "exec"]

    def ask(self, path: str, token: str = "secret-token-for-unit-test-1234", **body: object) -> socket.socket:
        client = socket.socket(socket.AF_UNIX)
        self.addCleanup(client.close)
        client.settimeout(10)
        client.connect(os.path.join(self.tmp, "bridge.sock"))
        content = json.dumps(body).encode()
        client.sendall(
            f"POST {path} HTTP/1.1\r\nHost: x\r\nX-VPSAgent-Runtime-Token: {token}\r\n"
            f"Content-Type: application/json\r\nContent-Length: {len(content)}\r\n\r\n".encode() + content
        )
        return client

    def answer(self, path: str, **body: object) -> tuple[int, str]:
        client = self.ask(path, **body)
        client.shutdown(socket.SHUT_WR)
        text = b""
        while chunk := client.recv(65536):
            text += chunk
        return int(text.split()[1]), text.partition(b"\r\n\r\n")[2].decode()

    def wait_until(self, check: Any) -> None:
        deadline = time.monotonic() + 8
        while not check() and time.monotonic() < deadline:
            time.sleep(0.02)
        self.assertTrue(check())

    def open_viewer(self) -> socket.socket:
        client = self.ask("/v1/apps/t3-screen-stream", slug="t3", screenId=self.ID)
        start = b""
        while not start.endswith(b"\r\n\r\nhello"):
            chunk = client.recv(4096)
            self.assertTrue(chunk, start)
            start += chunk
        self.assertTrue(start.startswith(b"HTTP/1.1 101 "), start)
        return client

    def test_lists_screens_with_a_fixed_command_in_the_apps_own_container(self) -> None:
        found = [{"id": self.ID, "window": "token=abcdefghijklmnop"}]
        self.write("list", json.dumps({"version": 1, "limit": 2, "screens": found}))
        self.assertEqual(self.service.t3_screens({"slug": "t3"}),
                         {"supported": True, "limit": 2, "screens": found})
        self.assertEqual(self.execs(), [["exec", "id-t3", "/usr/bin/python3", "-I",
                                         "/usr/local/bin/t3-screens", "list"]])

    def test_says_when_the_image_is_too_old_and_when_the_answer_is_broken(self) -> None:
        self.write("list", "")
        for code in ("0", "2", "126", "127"):
            self.write("code", code)
            self.assertEqual(self.service.t3_screens({"slug": "t3"}),
                             {"supported": False, "limit": 0, "screens": []})
        for code, output in (("0", "{oops"), ("0", "[]"), ("0", '{"screens": 1}'), ("1", '{"screens": []}')):
            self.write("code", code)
            self.write("list", output)
            with self.assertRaises(rb.BridgeRequestError) as error:
                self.service.t3_screens({"slug": "t3"})
            self.assertEqual(error.exception.status_code, 502)

    def test_passes_everything_both_ways_and_stops_the_program_with_the_connection(self) -> None:
        client = self.open_viewer()
        self.assertEqual(self.execs(), [["exec", "-i", "id-t3", "/usr/bin/python3", "-I",
                                         "/usr/local/bin/t3-screens", "view", self.ID]])
        client.sendall(b"abc")
        self.assertEqual(client.recv(100), b"ABC")
        client.close()
        self.wait_until(lambda: Path(self.tmp, "ended").exists())
        # And the other way round: the connection ends with the program.
        client = self.open_viewer()
        client.sendall(b"stop")
        self.assertEqual(client.recv(100), b"")

    def test_refuses_wrong_ids_apps_and_tokens_without_starting_anything(self) -> None:
        stream = "/v1/apps/t3-screen-stream"
        for bad in ("", "1", "../../etc/passwd/aaaaaa", "-" * 21, "a" * 23, "a" * 21 + "\n", None, 5, ["a"]):
            self.assertEqual(self.answer(stream, slug="t3", screenId=bad)[0], 400, bad)
        for path in (stream, "/v1/apps/t3-screens"):
            for slug, status in (("../t3", 400), ("nope", 404), ("off", 409), ("foreign", 409), ("gone", 409)):
                self.assertEqual(self.answer(path, slug=slug, screenId=self.ID)[0], status, slug)
            self.assertIn(self.answer(path, token="wrong", slug="t3", screenId=self.ID)[0], (401, 403))
        self.assertEqual(self.execs(), [])

    def test_limits_viewers_and_frees_their_places(self) -> None:
        clients = [self.open_viewer() for _ in range(rb.MAX_SCREEN_VIEWERS)]
        self.assertEqual(self.answer("/v1/apps/t3-screen-stream", slug="t3", screenId=self.ID)[0], 423)
        for client in clients:
            client.close()
        free = lambda: self.service._screen_slots._value == rb.MAX_SCREEN_VIEWERS
        self.wait_until(free)

    def test_a_program_that_hangs_does_not_keep_its_place(self) -> None:
        with unittest.mock.patch.object(rb, "SCREEN_INPUT_TIMEOUT_S", 0.3):
            client = self.open_viewer()
            client.sendall(b"hang")
            time.sleep(0.2)
            client.settimeout(0.2)
            with self.assertRaises(OSError):  # more than all the buffers on the way hold
                client.sendall(b"x" * 8_000_000)
            client.close()
            self.wait_until(lambda: self.service._screen_slots._value == rb.MAX_SCREEN_VIEWERS)


class TestT3PairingBridgeOperation(unittest.TestCase):
    """The dedicated owner-only `t3_pair` op must return a usable (unredacted) link,
    while generic exec output stays redacted."""

    GOOD_OUTPUT = (
        "\x1b[1mPairing URL:\x1b[0m https://t3.example.net/pair#token=pairtok_ABC123xyz\n"
        "Token: pairtok_ABC123xyz\n"
    )

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-t3pair-")
        self.apps_root = os.path.join(self.tmp, "apps")
        os.makedirs(os.path.join(self.apps_root, "t3"), exist_ok=True)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _service(self, output: str, rc: int = 0):
        from contextlib import contextmanager
        from unittest import mock

        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=os.path.join(self.tmp, "caddy"),
            caddy_container="vpsagent-caddy",
            docker_bin="docker",
            git_bin="git",
            runtime_token="secret-token-for-unit-test-1234",
        )
        calls: list[dict] = []

        @contextmanager
        def fake_ctx(app_dir, slug, **_kw):
            yield ("/run/validated/docker-compose.yml", "/run/validated")

        def fake_run(cmd, **kwargs):
            calls.append({"cmd": list(cmd), **kwargs})
            redact = kwargs.get("redact", True)
            text = rb.redact_secrets(output) if redact and hasattr(rb, "redact_secrets") else output
            return rc, text, "", False

        mock.patch.object(svc, "_validated_compose_context", fake_ctx).start()
        mock.patch.object(svc, "_run_cmd_bounded", side_effect=fake_run).start()
        self.addCleanup(mock.patch.stopall)
        return svc, calls

    def test_parser_accepts_real_output_and_rejects_redacted_or_mismatched(self) -> None:
        self.assertEqual(
            rb.parse_t3_pair_output(self.GOOD_OUTPUT),
            {
                "pairingUrl": "https://t3.example.net/pair#token=pairtok_ABC123xyz",
                "token": "pairtok_ABC123xyz",
            },
        )
        for bad in (
            "Pairing URL: https://t3.example.net/pair#token=[REDACTED]\nToken: [REDACTED]\n",
            "Pairing URL: https://t3.example.net/pair#token=pairtok_ABC123xyz\nToken: [REDACTED]\n",
            "Pairing URL: https://t3.example.net/pair#token=pairtok_ABC123xyz\nToken: othertoken99\n",
            "Pairing URL: javascript:alert(1)#token=pairtok_ABC123xyz\n",
            "nothing useful",
            "",
        ):
            self.assertIsNone(rb.parse_t3_pair_output(bad), bad)

    def test_t3_pair_runs_fixed_argv_without_redaction_and_returns_structured_link(self) -> None:
        svc, calls = self._service(self.GOOD_OUTPUT)
        res = svc.t3_pair({"slug": "t3", "ttlMinutes": 30})
        self.assertEqual(set(res), {"pairingUrl", "token", "expiresAt"})
        self.assertEqual(res["pairingUrl"], "https://t3.example.net/pair#token=pairtok_ABC123xyz")
        self.assertEqual(res["token"], "pairtok_ABC123xyz")
        self.assertTrue(res["expiresAt"].endswith("Z"))
        self.assertEqual(len(calls), 1)
        cmd = calls[0]["cmd"]
        self.assertFalse(calls[0]["redact"])
        # Fixed argv, no shell, nothing caller-supplied except the validated TTL.
        self.assertEqual(
            cmd[-11:],
            ["exec", "-T", "app", "t3", "pair", "--base-dir", "/home/dev/.t3",
             "--ttl", "30m", "--label", "VPSAgent dashboard"],
        )
        self.assertNotIn("sh", cmd)
        self.assertNotIn("-c", cmd)

    def test_t3_pair_validates_input_and_fails_on_unusable_output(self) -> None:
        svc, calls = self._service(self.GOOD_OUTPUT)
        for bad in ({"slug": "t3", "ttlMinutes": 0}, {"slug": "t3", "ttlMinutes": 61},
                    {"slug": "t3", "ttlMinutes": "30; rm -rf /"}, {"slug": "t3", "ttlMinutes": True},
                    {"slug": "../etc", "ttlMinutes": 5}):
            with self.assertRaises(rb.BridgeRequestError):
                svc.t3_pair(bad)
        self.assertEqual(calls, [])

        svc_bad, _ = self._service("Pairing URL: https://x.example/pair#token=[REDACTED]\nToken: [REDACTED]\n")
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            svc_bad.t3_pair({"slug": "t3", "ttlMinutes": 5})
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertNotIn("REDACTED", str(ctx.exception))

        svc_fail, _ = self._service(self.GOOD_OUTPUT, rc=1)
        with self.assertRaises(rb.BridgeRequestError):
            svc_fail.t3_pair({"slug": "t3", "ttlMinutes": 5})

    def test_generic_exec_in_app_still_redacts(self) -> None:
        svc, calls = self._service(self.GOOD_OUTPUT)
        svc.exec_in_app({"slug": "t3", "command": "t3 pair --base-dir /home/dev/.t3"})
        self.assertEqual(len(calls), 1)
        self.assertNotIn("redact", calls[0])  # default: redacted
        self.assertIn("sh", calls[0]["cmd"])

    def test_run_cmd_bounded_redacts_unless_explicitly_disabled(self) -> None:
        svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=os.path.join(self.tmp, "caddy"),
            caddy_container="vpsagent-caddy",
            docker_bin="docker",
            git_bin="git",
            runtime_token="secret-token-for-unit-test-1234",
        )
        cmd = [sys.executable, "-c", "print('Pairing URL: https://h.example/pair#token=pairtok_ABC123xyz')"]
        _rc, redacted, _err, _t = svc._run_cmd_bounded(cmd, label="t", timeout=20)
        self.assertNotIn("pairtok_ABC123xyz", redacted)
        _rc, raw, _err, _t = svc._run_cmd_bounded(cmd, label="t", timeout=20, redact=False)
        self.assertIn("#token=pairtok_ABC123xyz", raw)


class TestVersionResetUpdateOffers(unittest.TestCase):
    """What the update check offers across the 2.0.0-alpha -> 0.0.1 numbering reset."""

    REPO = "VPSAgent/vpsagent"

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-version-reset-")
        self.root = os.path.join(self.tmp, "root")
        self.repo_dir = os.path.join(self.tmp, "src")
        for d in (os.path.join(self.root, "apps"), os.path.join(self.root, "caddy", "apps.d"), self.repo_dir):
            os.makedirs(d, exist_ok=True)
        Path(os.path.join(self.root, ".env")).write_text("VPSAGENT_RUNTIME_TOKEN=tok\n", encoding="utf-8")
        self.svc = rb.RuntimeService(
            apps_root=os.path.join(self.root, "apps"),
            caddy_apps_dir=os.path.join(self.root, "caddy", "apps.d"),
            caddy_container="vpsagent-caddy",
            vpsagent_root=self.root,
            repo_dir=self.repo_dir,
            release_repo=self.REPO,
            runtime_token="version-reset-test-token-1234",
        )

    def tearDown(self) -> None:
        self.svc.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _release(self, tag: str, *, prerelease: bool) -> dict[str, Any]:
        asset = f"vpsagent-{tag}.tar.gz"
        return {
            "tag_name": tag,
            "name": f"VPSAgent {tag}",
            "draft": False,
            "prerelease": prerelease,
            "html_url": f"https://github.com/{self.REPO}/releases/tag/{tag}",
            "assets": [
                {"name": asset, "browser_download_url": f"https://github.com/{self.REPO}/releases/download/{tag}/{asset}"},
                {"name": "SHA256SUMS", "browser_download_url": f"https://github.com/{self.REPO}/releases/download/{tag}/SHA256SUMS"},
            ],
        }

    def _status(
        self, installed: str, releases: list[dict[str, Any]], *, latest: dict[str, Any] | None
    ) -> dict[str, Any]:
        from unittest import mock

        Path(os.path.join(self.repo_dir, "package.json")).write_text(
            json.dumps({"name": "vpsagent", "version": installed}), encoding="utf-8"
        )

        def fake_fetch(url: str, **_kwargs: Any) -> tuple[int, dict[str, str], bytes | None, str | None]:
            if url.endswith("/releases/latest"):
                if latest is None:
                    return 404, {}, b'{"message":"Not Found"}', None
                return 200, {}, json.dumps(latest).encode("utf-8"), None
            if "/releases?" in url:
                return 200, {}, json.dumps(releases).encode("utf-8"), None
            raise AssertionError(f"unexpected fetch {url}")

        with mock.patch.object(self.svc, "_fetch_release_http", side_effect=fake_fetch):
            return self.svc.core_update_status(check_remote=True)

    def test_alpha_install_is_offered_v0_0_1(self) -> None:
        rel = self._release("v0.0.1", prerelease=False)
        res = self._status("2.0.0-alpha.5", [rel, self._release("v2.0.0-alpha.5", prerelease=True)], latest=rel)
        self.assertEqual(res["latestReleaseTag"], "v0.0.1")
        self.assertTrue(res["updateAvailable"])

    def test_new_install_is_not_offered_old_alpha(self) -> None:
        old = self._release("v2.0.0-alpha.5", prerelease=True)
        res = self._status("0.0.1", [old], latest=None)
        self.assertEqual(res["latestReleaseTag"], "v2.0.0-alpha.5")
        self.assertFalse(res["updateAvailable"])

    def test_same_version_is_not_offered(self) -> None:
        rel = self._release("v0.0.1", prerelease=False)
        res = self._status("0.0.1", [rel], latest=rel)
        self.assertFalse(res["updateAvailable"])

    def test_next_release_is_offered(self) -> None:
        rel = self._release("v0.0.2", prerelease=False)
        res = self._status("0.0.1", [rel, self._release("v0.0.1", prerelease=False)], latest=rel)
        self.assertEqual(res["latestReleaseTag"], "v0.0.2")
        self.assertTrue(res["updateAvailable"])

    def test_prerelease_list_prefers_new_numbering_over_old_alpha(self) -> None:
        releases = [
            self._release("v2.0.0-alpha.5", prerelease=True),
            self._release("v0.0.2-alpha.1", prerelease=True),
        ]
        res = self._status("0.0.1", releases, latest=None)
        self.assertEqual(res["latestReleaseTag"], "v0.0.2-alpha.1")
        self.assertTrue(res["updateAvailable"])


class AppPasswordAndAddressCheckTests(unittest.TestCase):
    HASH = "$2a$10$RccE7U9llzbjBExgqinOAOiPIosYzEOOF7gFt7MRJfXcfvIKGi1ae"
    PASSWORD = "correct horse 'battery\" 9"

    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-access-")
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.apps_root = os.path.join(self.tmp, "apps")
        self.routes = Path(self.tmp) / "caddy" / "apps.d"
        os.makedirs(self.apps_root)
        self.routes.mkdir(parents=True)
        self.svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=str(self.routes),
            caddy_container="vpsagent-caddy",
            vpsagent_root=self.tmp,
            runtime_token="app-password-test-token-1234",
        )
        self.calls: list[tuple[list[str], str | None]] = []
        self.caddy_error: str | None = None
        self.old_caddy = False
        self.svc._run_cmd = self._fake_cmd  # type: ignore[method-assign]
        self.route = {"slug": "blog", "domain": "blog.com", "internalPort": 3000}

    def _fake_cmd(self, cmd: list[str], *, stdin_text: str | None = None, check: bool = True, **_: Any):
        self.calls.append((list(cmd), stdin_text))
        code, out, err = 0, "", ""
        if "hash-password" in cmd:
            if self.old_caddy and "--algorithm" in cmd:
                code, err = 1, "Error: unknown flag: --algorithm"
            else:
                out = f"{self.HASH}\n"
        elif any("caddy validate" in part for part in cmd) and self.caddy_error:
            code, err = 1, self.caddy_error
        if check and code:
            raise rb.BridgeRequestError(502, err)
        return subprocess.CompletedProcess(cmd, code, stdout=out, stderr=err)

    def _text(self, slug: str = "blog") -> str:
        return (self.routes / f"{slug}.caddy").read_text(encoding="utf-8")

    def _turn_on(self, **more: Any) -> dict[str, Any]:
        return self.svc.app_password(
            {"slug": "blog", "action": "set", "user": "visitor", "password": self.PASSWORD, **more}
        )

    def _files(self) -> dict[str, str]:
        root = Path(self.tmp) / "caddy"
        return {str(f.relative_to(root)): f.read_text() for f in root.rglob("*") if f.is_file()}

    def test_password_is_hashed_through_stdin_and_never_leaves(self) -> None:
        self.svc.route_caddy(self.route)
        answer = self._turn_on()
        self.assertEqual(
            answer, {"slug": "blog", "passwordProtected": True, "passwordUser": "visitor"}
        )
        self.assertNotIn(self.PASSWORD, json.dumps([cmd for cmd, _ in self.calls]))
        self.assertIn(f"{self.PASSWORD}\n", [text for _, text in self.calls])
        self.assertNotIn(self.PASSWORD, json.dumps(self._files()))

        saved = Path(self.svc.app_passwords_dir) / "blog.json"
        self.assertEqual(stat.S_IMODE(saved.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(saved.parent.stat().st_mode), 0o700)
        self.assertIn(f"\t\tvisitor {self.HASH}\n", self._text())
        self.assertIn("header_up -Authorization", self._text())
        # Errors of Caddy can quote a line of its settings.
        self.assertNotIn("$2a", str(rb.BridgeRequestError(422, f"wrong argument '{self.HASH}'")))

        self.old_caddy = True
        self.assertTrue(self._turn_on()["passwordProtected"])

    def test_refuses_unsafe_names_and_passwords_before_running_anything(self) -> None:
        for user, password in [
            ("a:b", self.PASSWORD),
            ("a b", self.PASSWORD),
            ("x {", self.PASSWORD),
            ("import", self.PASSWORD),
            ("", self.PASSWORD),
            ("visitor", "short"),
            ("visitor", "a" * 73),
            ("visitor", "twelve\nlines12"),
            ("visitor", "contraseña-larga"),
            ("visitor", None),
        ]:
            with self.subTest(user=user), self.assertRaises(rb.BridgeRequestError) as ctx:
                self._turn_on(user=user, password=password)
            self.assertEqual(ctx.exception.status_code, 400)
            if password:
                self.assertNotIn(password, str(ctx.exception))
        self.assertEqual(self.calls, [])
        self.assertEqual(self._files(), {})

    def test_every_later_route_keeps_the_password(self) -> None:
        self._turn_on()
        extras = [
            {"domain": "www.blog.com", "redirect": True},
            {"domain": "shop.blog.com", "redirect": False},
        ]
        # Also a request of an older dashboard, which does not know about passwords.
        for change in (
            {},
            {"internalPort": 8080},
            {"domain": "new.com"},
            {"extraDomains": extras},
        ):
            res = self.svc.route_caddy({**self.route, **change})
            self.assertTrue(res["passwordProtected"])
            self.assertNotIn("$2a", json.dumps(res))
            text = self._text()
            # Every address that serves the app asks for the password.
            self.assertEqual(text.count("encode zstd gzip"), text.count("basic_auth bcrypt"))
        self.assertEqual(text.count("basic_auth bcrypt"), 2)

        self.assertTrue(self.svc.route_caddy({**self.route, "domain": None})["passwordProtected"])
        self.assertTrue(self.svc.route_caddy(self.route)["passwordProtected"])
        self.assertIn("basic_auth", self._text())

    def test_missing_or_damaged_password_keeps_the_address_off(self) -> None:
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            self.svc.route_protected_app(self.route)
        self.assertEqual(ctx.exception.status_code, 409)
        self.assertFalse((self.routes / "blog.caddy").exists())

        self._turn_on()
        saved = Path(self.svc.app_passwords_dir) / "blog.json"
        for damaged in ("", "{}", "null", '{"user":"visitor","hash":"x"}'):
            saved.write_text(damaged, encoding="utf-8")
            with self.subTest(damaged=damaged), self.assertRaises(rb.BridgeRequestError):
                self.svc.route_caddy(self.route)
            self.assertFalse((self.routes / "blog.caddy").exists())

    def test_failed_reload_changes_nothing(self) -> None:
        self.svc.route_caddy(self.route)
        public = self._files()
        self.caddy_error = f"adapt: unexpected {self.HASH}"
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            self._turn_on()
        self.assertEqual(ctx.exception.status_code, 422)
        self.assertNotIn("$2a", str(ctx.exception))
        self.assertEqual(self._files(), public)

        self.caddy_error = None
        self._turn_on()
        protected = self._files()
        self.caddy_error = "boom"
        for run in (
            lambda: self.svc.app_password({"slug": "blog", "action": "remove"}),
            lambda: self._turn_on(user="other"),
            lambda: self.svc.route_caddy({**self.route, "domain": "new.com"}),
        ):
            with self.assertRaises(rb.BridgeRequestError):
                run()
            self.assertEqual(self._files(), protected)

    def test_previews_get_change_and_lose_the_same_password(self) -> None:
        self.svc.route_caddy(self.route)
        preview = {"slug": "blog-pr", "domain": "pr.blog.com", "internalPort": 3000}
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            self.svc.app_password({"slug": "blog-pr", "action": "copy", "copyFrom": "blog"})
        self.assertEqual(ctx.exception.status_code, 409)

        self._turn_on()
        self.svc.app_password({"slug": "blog-pr", "action": "copy", "copyFrom": "blog"})
        self.svc.route_protected_app(preview)
        self.assertIn("basic_auth", self._text("blog-pr"))
        self._turn_on(user="team", alsoSlugs=["blog-pr"])
        self.assertIn(f"team {self.HASH}", self._text("blog-pr"))
        self.svc.app_password({"slug": "blog", "action": "remove", "alsoSlugs": ["blog-pr"]})
        self.assertNotIn("basic_auth", self._text() + self._text("blog-pr"))
        self.assertEqual(os.listdir(self.svc.app_passwords_dir), [])

    def test_deleting_an_app(self) -> None:
        def status() -> bool:
            return self.svc.app_password({"slug": "blog", "action": "status"})["passwordProtected"]

        self._turn_on()
        for kept in ({"removeFiles": False}, {"removeFiles": True, "keepPassword": True}):
            self.svc.remove_workload({"slug": "blog", **kept})
            self.assertTrue(status())
        self.svc.remove_workload({"slug": "blog", "removeFiles": True})
        self.assertFalse(status())

    def test_server_backup_and_file_tools_leave_the_hash_out(self) -> None:
        self.svc.route_caddy(self.route)
        self.svc.route_caddy({"slug": "shop", "domain": "shop.com", "internalPort": 3000})
        self._turn_on()
        archive, _ = self.svc.create_core_backup({})
        self.addCleanup(os.unlink, archive)
        with tarfile.open(archive) as tar:
            names = tar.getnames()
            for member in tar.getmembers():
                if member.isfile():
                    self.assertNotIn(b"$2a", tar.extractfile(member).read())
        self.assertTrue(any(name.endswith("apps.d/shop.caddy") for name in names))
        self.assertFalse(any("blog" in name for name in names))
        for path in ("caddy", "caddy/apps.d/blog.caddy", "caddy/app-passwords/blog.json"):
            self.assertTrue(rb.RuntimeService._is_secret_path(f"/var/lib/vpsagent/{path}"))
        self.assertFalse(rb.RuntimeService._is_secret_path("/var/lib/vpsagent/caddyshack"))

    # ----- Address check -----

    def _check(
        self,
        ips: list[str] | Exception,
        reply: Any,
        *,
        redirect: bool = False,
        needs_password: bool = False,
        server_ips: tuple[str, ...] = ("203.0.114.9",),
    ) -> tuple[str, str]:
        def resolver(_domain: str, _port: int) -> list[str]:
            if isinstance(ips, Exception):
                raise ips
            return ips

        def probe(domain: str, ip: str, path: str, *, verify: bool) -> dict[str, Any]:
            answer = reply(ip, f"https://{domain}{path}", verify) if callable(reply) else reply
            return {"status": 200, "headers": {}, **answer}

        res = rb._check_address(
            {"domain": "www.blog.com" if redirect else "blog.com", "redirect": redirect},
            main_domain="blog.com",
            token="tok",
            needs_password=needs_password,
            server_ips=set(server_ips),
            resolver=resolver,
            probe=probe,
        )
        self.assertLessEqual(len(res["pointsTo"]), 4)
        return res["state"], res["reason"]

    def test_address_check_tells_real_and_false_success_apart(self) -> None:
        import socket

        own, proxy = ["203.0.114.9"], ["104.16.1.1"]
        mark = {"x-vpsagent-check": "tok"}

        def answer(status: int = 200, **headers: str) -> dict[str, Any]:
            return {
                "kind": "answer",
                "status": status,
                "headers": {k.replace("_", "-"): v for k, v in headers.items()},
            }

        def ours(status: int = 200, **headers: str) -> dict[str, Any]:
            res = answer(status, **headers)
            return {**res, "headers": {**res["headers"], **mark}}

        here = {"redirect": True}
        locked = {"needs_password": True}
        unknown_ip = {"server_ips": ()}
        for expected, ips, reply, options in [
            (("working", "ok"), own, ours(), {}),
            (("working", "ok"), proxy, ours(cf_ray="1"), {}),
            (("working", "app_down"), own, ours(502), {}),
            (("not_pointing", "other_site"), proxy, answer(), {}),
            (("not_pointing", "other_site"), proxy, answer(x_vpsagent_check="another"), {}),
            (("not_pointing", "other_site"), proxy, answer(302, location="https://parked.example/"), {}),
            (("not_pointing", "no_record"), socket.gaierror(socket.EAI_NONAME, ""), {}, {}),
            (("unknown", "dns_failed"), socket.gaierror(socket.EAI_AGAIN, ""), {}, {}),
            (("unknown", "own_name"), ["127.0.1.1"], {}, {}),
            (("not_pointing", "private_ip"), ["10.0.0.4"], {}, {}),
            (("not_pointing", "private_ip"), ["169.254.169.254"], {}, {}),
            (("unknown", "unexpected_answer"), own, answer(), {}),
            (("tls_failed", "not_ready"), own, {"kind": "tls"}, {}),
            (("not_pointing", "other_ip"), proxy, {"kind": "tls"}, {}),
            (("tls_failed", "not_ready_or_elsewhere"), proxy, {"kind": "tls"}, unknown_ip),
            (("unknown", "port_closed"), own, {"kind": "closed"}, {}),
            (("not_pointing", "other_ip"), proxy, {"kind": "closed"}, {}),
            (("unknown", "no_answer"), proxy, {"kind": "closed"}, unknown_ip),
            (("unknown", "no_answer"), proxy, {"kind": "slow"}, {}),
            (("unknown", "proxy_blocked"), proxy, answer(403, cf_ray="1"), {}),
            (("not_pointing", "proxy_no_server"), proxy, answer(522, cf_ray="1"), {}),
            (("tls_failed", "proxy_tls"), proxy, answer(526, cf_ray="1"), {}),
            (("working", "forwards"), own, ours(308, location="https://blog.com/x"), here),
            (("unknown", "wrong_forward"), own, ours(308, location="https://blog.com.evil.net/"), here),
            (("unknown", "wrong_forward"), own, ours(200), here),
            (("working", "forwards_elsewhere"), proxy, answer(301, location="https://blog.com/"), here),
            (("not_pointing", "other_site"), proxy, answer(301, location="https://other.com/"), here),
            (("working", "asks_password"), own, ours(401), locked),
            (("unprotected", "no_password"), own, ours(200), locked),
        ]:
            with self.subTest(expected=expected, ips=ips, reply=reply):
                self.assertEqual(self._check(ips, reply, **options), expected)

        # Cloudflare set to talk to this server without encryption sends visitors in circles.
        circle = lambda ip, url, verify: answer(308, location=url)
        self.assertEqual(self._check(proxy, circle), ("tls_failed", "proxy_unencrypted"))
        # A bad certificate in front of this very server.
        bad = lambda ip, url, verify: {"kind": "tls"} if verify else ours()
        self.assertEqual(self._check(proxy, bad), ("tls_failed", "not_ready"))

    def test_address_check_sees_a_leftover_record(self) -> None:
        mark = {"kind": "answer", "headers": {"x-vpsagent-check": "tok"}}
        own, old, v6 = "203.0.114.9", "198.41.0.4", "2606:4700::1"
        old_site = lambda ip, *_: mark if ip == own else {"kind": "answer"}
        self.assertEqual(self._check([own, old], old_site), ("not_pointing", "mixed"))
        no_v6 = lambda ip, *_: {"kind": "no_route"} if ":" in ip else mark
        self.assertEqual(self._check([own, v6], no_v6), ("not_pointing", "mixed"))
        # Behind a proxy neither address is this server's, so an unreachable one says nothing.
        self.assertEqual(self._check([old, v6], no_v6), ("working", "ok"))
        closed_v6 = lambda ip, *_: {"kind": "closed"} if ":" in ip else mark
        self.assertEqual(
            self._check([own, v6], closed_v6, server_ips=(own, v6)), ("working", "ok")
        )

    def test_only_saved_addresses_are_checked_and_time_is_limited(self) -> None:
        asked: list[str] = []
        active = most = 0
        lock = threading.Lock()

        def resolver(domain: str, _port: int) -> list[str]:
            nonlocal active, most
            with lock:
                asked.append(domain)
                active += 1
                most = max(most, active)
            time.sleep(0.01)
            with lock:
                active -= 1
            return ["10.0.0.1"]

        self.svc.address_resolver = resolver
        request = {"slug": "blog", "domain": "victim.net", "addresses": ["victim.net"]}
        self.assertEqual(self.svc.check_app_addresses(request)["addresses"], [])
        self.assertEqual(asked, [])

        extras = [{"domain": f"a{n}.blog.com", "redirect": False} for n in range(10)]
        self.svc.route_caddy({**self.route, "extraDomains": extras})
        res = self.svc.check_app_addresses(request)["addresses"]
        self.assertEqual([a["domain"] for a in res], ["blog.com", *(e["domain"] for e in extras)])
        self.assertEqual(sorted(asked), sorted(a["domain"] for a in res))
        self.assertLessEqual(most, 6)

    def test_route_from_an_older_version_gets_its_marker_first(self) -> None:
        self.svc.address_resolver = lambda _domain, _port: ["93.184.215.14"]
        seen: list[str] = []

        def probe(domain: str, ip: str, path: str, *, verify: bool) -> dict[str, Any]:
            token = rb._parse_app_route("blog", self._text())["checkToken"]
            seen.append(token)
            return {"kind": "answer", "status": 200, "headers": {"x-vpsagent-check": token}}

        self.svc.address_probe = probe
        old = (
            "# Managed by VPSAgent Runtime Bridge for app: blog\n"
            "blog.com {\n\tencode zstd gzip\n\treverse_proxy vpsagent-app-blog:3000\n}\n"
            'www.blog.com {\n\theader Cache-Control "max-age=3600"\n'
            "\tredir https://blog.com{uri} 308\n}\n"
        )
        (self.routes / "blog.caddy").write_text(old, encoding="utf-8")
        res = self.svc.check_app_addresses({"slug": "blog"})["addresses"]
        self.assertEqual(res[0]["state"], "working")
        self.assertTrue(res[1]["redirect"])
        token = seen[0]
        self.svc.route_caddy({**self.route, "internalPort": 4000})
        self.assertIn(token, self._text())

        # When Caddy refuses, the route stays as it was and the answer says "not known".
        (self.routes / "blog.caddy").write_text(old, encoding="utf-8")
        self.caddy_error = "boom"
        self.svc.address_probe = lambda *_a, **_k: {"kind": "answer", "status": 200, "headers": {}}
        res = self.svc.check_app_addresses({"slug": "blog"})["addresses"]
        self.assertEqual((res[0]["state"], res[0]["reason"]), ("unknown", "no_marker"))
        self.assertEqual(self._text(), old)

    def test_failed_rewrite_keeps_corrupt_or_empty_password_file_intact(self) -> None:
        self.svc.route_caddy(self.route)
        self.svc.route_caddy({**self.route, "slug": "blog-prev", "domain": "prev.blog.com"})
        self.svc.app_password({"slug": "blog-prev", "action": "set", "user": "old", "password": self.PASSWORD})
        passwords_dir = Path(self.svc.app_passwords_dir)
        prev_before = (passwords_dir / "blog-prev.json").read_text(encoding="utf-8")
        for broken in ("{corrupt", ""):
            with self.subTest(broken=repr(broken)):
                (passwords_dir / "blog.json").write_text(broken, encoding="utf-8")
                self.caddy_error = "caddy refused"
                with self.assertRaises(rb.BridgeRequestError) as cm:
                    self.svc.app_password({
                        "slug": "blog",
                        "action": "set",
                        "user": "visitor",
                        "password": self.PASSWORD,
                        "alsoSlugs": ["blog-prev"],
                    })
                self.assertEqual(cm.exception.status_code, 422)
                self.assertEqual((passwords_dir / "blog.json").read_text(encoding="utf-8"), broken)
                self.assertEqual((passwords_dir / "blog-prev.json").read_text(encoding="utf-8"), prev_before)
                self.caddy_error = None

    def test_address_check_flags_missing_expected_password_and_skips_legacy_rewrite(self) -> None:
        self.svc.address_resolver = lambda _domain, _port: ["93.184.215.14"]
        old = (
            "# Managed by VPSAgent Runtime Bridge for app: blog\n"
            "blog.com {\n\tencode zstd gzip\n\treverse_proxy vpsagent-app-blog:3000\n}\n"
        )
        (self.routes / "blog.caddy").write_text(old, encoding="utf-8")
        self.svc.address_probe = lambda *_a, **_k: {"kind": "answer", "status": 200, "headers": {}}
        res = self.svc.check_app_addresses({"slug": "blog", "expectPassword": True})["addresses"]
        self.assertEqual(self._text(), old)
        self.assertEqual((res[0]["state"], res[0]["reason"]), ("unknown", "no_marker"))

        # With a route that has a check token and answers 200 without a password:
        self.svc.route_caddy(self.route)
        token = rb._parse_app_route("blog", self._text())["checkToken"]
        self.svc.address_probe = lambda *_a, **_k: {
            "kind": "answer",
            "status": 200,
            "headers": {"x-vpsagent-check": token},
        }
        res = self.svc.check_app_addresses({"slug": "blog", "expectPassword": True})["addresses"]
        self.assertEqual((res[0]["state"], res[0]["reason"]), ("unprotected", "no_password"))

    def test_parse_app_route_ignores_whitespace_only_lines(self) -> None:
        route_with_spaces = (
            "# Managed by VPSAgent Runtime Bridge for app: blog\n"
            "blog.com {\n   \n\tencode zstd gzip\n\t\t\n\treverse_proxy vpsagent-app-blog:3000\n}\n"
        )
        parsed = rb._parse_app_route("blog", route_with_spaces)
        self.assertIsNotNone(parsed)
        self.assertEqual(parsed["domain"], "blog.com")
        self.assertEqual(parsed["internalPort"], 3000)

    def test_status_detects_public_route_after_crash_and_reconcile_heals_it(self) -> None:
        self.svc.route_caddy(self.route)
        # Simulate crash between writing password file and updating Caddy route.
        self.svc._write_app_password("blog", {"user": "visitor", "hash": self.HASH})
        status = self.svc.app_password({"slug": "blog", "action": "status"})
        self.assertEqual(status["passwordProtected"], False)
        self.svc.reconcile_app_passwords()
        healed = self.svc.app_password({"slug": "blog", "action": "status"})
        self.assertEqual(healed["passwordProtected"], True)
        self.assertIn("basic_auth", self._text())

    def test_status_fails_closed_after_crash_before_caddy_reload_and_reconcile_reloads(self) -> None:
        self.svc.route_caddy(self.route)
        self.svc.app_password({
            "slug": "blog",
            "action": "set",
            "user": "visitor",
            "password": "a-very-good-password",
        })
        # Simulate fresh bridge restart where route file has basic_auth on disk
        # but Caddy has not yet reloaded it.
        self.svc._caddy_passwords_synced = False
        with mock.patch.object(
            self.svc,
            "_validate_and_reload_caddy",
            side_effect=rb.BridgeRequestError(502, "Caddy down"),
        ):
            status = self.svc.app_password({"slug": "blog", "action": "status"})
            self.assertEqual(status["passwordProtected"], False)
        # Once Caddy is reachable again, startup reconciliation reloads it and confirms protection.
        with mock.patch.object(
            self.svc,
            "_validate_and_reload_caddy",
            wraps=self.svc._validate_and_reload_caddy,
        ) as reload_spy:
            self.svc.reconcile_app_passwords()
            self.assertEqual(reload_spy.call_count, 1)
        healed = self.svc.app_password({"slug": "blog", "action": "status"})
        self.assertEqual(healed["passwordProtected"], True)

    def test_a_damaged_route_of_one_app_does_not_stop_the_bridge_from_starting(self) -> None:
        self.svc.route_caddy(self.route)
        self.svc._write_app_password("blog", {"user": "visitor", "hash": self.HASH})
        # "aaa" is looked at first and must not keep "blog" from being closed again.
        self.svc._write_app_password("aaa", {"user": "visitor", "hash": self.HASH})
        os.symlink("/etc/hostname", os.path.join(self.svc.caddy_apps_dir, "aaa.caddy"))
        self.svc.reconcile_app_passwords()
        self.assertIn("basic_auth", self._text())
        with mock.patch.object(self.svc, "caddy_apps_dir", "/does/not/exist"):
            self.svc.reconcile_app_passwords()

    def test_failed_remove_and_failed_rollback_reload_does_not_report_protected(self) -> None:
        self.svc.route_caddy(self.route)
        self.svc.app_password({
            "slug": "blog",
            "action": "set",
            "user": "visitor",
            "password": "a-very-good-password",
        })
        self.assertEqual(self.svc._caddy_passwords_synced, True)
        # Simulate remove reload timing out AND rollback reload also failing.
        with mock.patch.object(
            self.svc,
            "_validate_and_reload_caddy",
            side_effect=rb.BridgeRequestError(502, "Caddy reload timed out"),
        ):
            with self.assertRaises(rb.BridgeRequestError):
                self.svc.app_password({"slug": "blog", "action": "remove"})
            self.assertEqual(self.svc._caddy_passwords_synced, False)
            status = self.svc.app_password({"slug": "blog", "action": "status"})
            self.assertEqual(status["passwordProtected"], False)

    def test_failed_password_unlink_after_caddy_reload_clears_sync_flag(self) -> None:
        self.svc.route_caddy(self.route)
        self.svc.app_password({
            "slug": "blog",
            "action": "set",
            "user": "visitor",
            "password": "a-very-good-password",
        })
        self.assertEqual(self.svc._caddy_passwords_synced, True)
        # Caddy accepts removal, then deleting the password file fails AND rollback reload fails.
        reload_calls = 0
        real_reload = self.svc._validate_and_reload_caddy

        def flaky_reload() -> None:
            nonlocal reload_calls
            reload_calls += 1
            if reload_calls == 1:
                real_reload()
                return
            raise rb.BridgeRequestError(502, "rollback reload failed")

        with mock.patch.object(self.svc, "_validate_and_reload_caddy", side_effect=flaky_reload):
            with mock.patch.object(
                self.svc,
                "_write_app_password",
                side_effect=OSError("permission denied"),
            ):
                with self.assertRaises(rb.BridgeRequestError) as ctx:
                    self.svc.app_password({"slug": "blog", "action": "remove"})
            self.assertIn("visitors may currently have access", str(ctx.exception))
            self.assertEqual(self.svc._caddy_passwords_synced, False)
            status = self.svc.app_password({"slug": "blog", "action": "status"})
            self.assertEqual(status["passwordProtected"], False)


class SleepingAppRouteTests(AppPasswordAndAddressCheckTests):
    """Runs every password and address test again for an app that wakes on a visit."""

    def setUp(self) -> None:
        super().setUp()
        self.route["wakeOnVisit"] = True


class SleepingAppBridgeTests(unittest.TestCase):
    setUp = AppPasswordAndAddressCheckTests.setUp
    _text = AppPasswordAndAddressCheckTests._text
    _turn_on = AppPasswordAndAddressCheckTests._turn_on
    HASH = AppPasswordAndAddressCheckTests.HASH
    PASSWORD = AppPasswordAndAddressCheckTests.PASSWORD
    exec_output = ""

    def _fake_cmd(self, cmd: list[str], **kwargs: Any):
        proc = AppPasswordAndAddressCheckTests._fake_cmd(self, cmd, **kwargs)  # type: ignore[arg-type]
        if rb._READ_VISITS_SCRIPT in cmd:
            proc.stdout = self.exec_output
        return proc

    def test_only_apps_that_ask_for_it_wake_on_a_visit(self) -> None:
        answer = self.svc.route_caddy(self.route)
        self.assertFalse(answer["wakesOnVisit"])
        for word in ("handle_errors", "/wake/", "output file"):
            self.assertNotIn(word, self._text())
        for value in ("true", 1, None):
            self.assertFalse(self.svc.route_caddy({**self.route, "wakeOnVisit": value})["wakesOnVisit"])

        self.assertTrue(self.svc.route_caddy({**self.route, "wakeOnVisit": True})["wakesOnVisit"])
        text = self._text()
        # The address of the wake door holds this app's own name and nothing from the visitor.
        self.assertEqual(re.findall(r"uri (\S+)", text), ["/wake/blog"])
        self.assertIn("forward_auth vpsagent-core:3004 {", text)
        self.assertIn("roll_uncompressed", text)
        for private in ("request delete", "resp_headers delete", "user_id delete"):
            self.assertIn(private, text)

    def test_a_password_change_keeps_waking_and_the_password_stays_in_front(self) -> None:
        self.svc.route_caddy({**self.route, "wakeOnVisit": True})
        self._turn_on()
        text = self._text()
        self.assertTrue(rb._parse_app_route("blog", text)["wakesOnVisit"])
        self.assertLess(text.index("basic_auth"), text.index("handle_errors"))
        # Also the request that is sent on after waking hides the password from the app.
        self.assertEqual(text.count("reverse_proxy vpsagent-app-blog:3000 {"), 2)
        self.assertEqual(text.count("header_up -Authorization\n\t\theader_down"), 1)
        self.assertEqual(text.count("header_up -Authorization"), 3)

    def test_reads_visits(self) -> None:
        self.svc.route_caddy({**self.route, "wakeOnVisit": True})
        self.svc.route_caddy({"slug": "shop", "domain": "shop.com", "internalPort": 3000})
        self.exec_output = (
            'blog {"ts":1790000000.5,"status":200}\nshop ?\nchat <{"ts":1780000000.5,"status":404}\n\n==\n'
            + json.dumps(
                [
                    {"address": "vpsagent-app-chat:3000", "num_requests": 2, "fails": 0},
                    {"address": "vpsagent-app-other:3000", "num_requests": 9, "fails": 0},
                    {"address": "vpsagent-core:3000", "num_requests": 1, "fails": 0},
                ]
            )
        )
        self.assertEqual(
            self.svc.app_visits({"slugs": ["blog", "shop", "chat", "blog"]})["visits"],
            {
                "blog": {"lastVisitAt": 1790000000.5, "notesSince": None, "openRequests": 0, "wakesOnVisit": True},
                # It has no notes because its route does not wake it. It is reported to be repaired.
                "shop": {"lastVisitAt": None, "notesSince": None, "openRequests": 0, "wakesOnVisit": False},
                "chat": {"lastVisitAt": None, "notesSince": 1780000000.5, "openRequests": 2, "wakesOnVisit": False},
            },
        )
        self.exec_output = "blog ?\nshop \n\n==\n[]"
        self.assertEqual(list(self.svc.app_visits({"slugs": ["blog", "shop"]})["visits"]), ["shop"])

    def test_an_unreadable_answer_is_never_no_visitors(self) -> None:
        for output in ("", "blog \n\n==\n", "blog {broken\n\n==\n[]", 'blog \n\n==\n{"error":1}'):
            with self.subTest(output=output), self.assertRaises(rb.BridgeRequestError) as ctx:
                self.exec_output = output
                self.svc.app_visits({"slugs": ["blog"]})
            self.assertEqual(ctx.exception.status_code, 502)

    def test_refuses_other_names(self) -> None:
        for slugs in (None, [], "blog", ["../x"], ["a b"], ["$(id)"], ["x" * 3] * 1000):
            with self.subTest(slugs=slugs), self.assertRaises((rb.BridgeRequestError, ValueError)):
                self.svc.app_visits({"slugs": slugs})
        self.assertEqual(self.calls, [])

    def test_the_script_finds_the_newest_visit_that_worked(self) -> None:
        slugs = ["blog", "bad", "new", "busy", "rolled", "rolled-2", "flooded", "none", "odd"]
        notes = Path(self.tmp) / "visits"
        notes.mkdir()
        tools = Path(self.tmp) / "tools"
        tools.mkdir()
        (tools / "wget").write_text("#!/bin/sh\necho '[]'\n")
        (tools / "wget").chmod(0o755)
        lines = [
            {"level": "info", "ts": 10.5, "msg": "handled request", "size": 5, "status": 200},
            {"level": "info", "ts": 20.5, "msg": "handled request", "size": 5, "status": 101},
            {"level": "error", "ts": 30.5, "msg": "handled request", "size": 5, "status": 404},
            {"level": "error", "ts": 40.5, "msg": "handled request", "size": 5, "status": 502},
        ]
        (notes / "blog.log").write_text(
            "".join(json.dumps(line, separators=(",", ":")) + "\n" for line in lines)
        )
        failed = json.dumps(lines[2], separators=(",", ":")) + "\n"
        (notes / "bad.log").write_text(failed)
        (notes / "new.log").write_text("")
        # Far more failed requests after the visit than the end of the file would show.
        worked = json.dumps(lines[0], separators=(",", ":")) + "\n"
        (notes / "busy.log").write_text(worked + failed * 10_000)
        # The visit is in the older file, or was in one that is gone.
        for name in ("rolled", "flooded", "rolled-2"):
            (notes / f"{name}.log").write_text(failed)
        (notes / "rolled-2026-12-27T10-00-00.000-size.log").write_text(worked + failed)
        (notes / "flooded-2026-12-26T10-00-00.000-size.log").write_text(worked)
        (notes / "flooded-2026-12-27T10-00-00.000-size.log").write_text(failed * 2)
        (notes / "odd.log").write_text(failed)
        (notes / "odd-2026-12-27T10-00-00.000-size.log").write_text("")
        script = rb._READ_VISITS_SCRIPT.replace(rb.VISIT_NOTES_DIR, str(notes))
        self.exec_output = subprocess.run(
            ["sh", "-c", script, "visits", *slugs],
            env={"PATH": f"{tools}:{os.environ['PATH']}"},
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        with mock.patch.object(self.svc, "_route_wakes", return_value=True):
            visits = self.svc.app_visits({"slugs": slugs})["visits"]
        self.assertEqual(
            {slug: (seen["lastVisitAt"], seen["notesSince"]) for slug, seen in visits.items()},
            {
                "blog": (20.5, None),
                "bad": (None, None),
                "new": (None, None),
                "busy": (10.5, None),
                "rolled": (10.5, None),
                "rolled-2": (None, None),
                "flooded": (None, 30.5),
                # "none" and "odd" are missing: not known is not the same as no visitors.
            },
        )

    def test_removing_the_app_removes_its_notes_and_no_others(self) -> None:
        # Also when it no longer sleeps.
        self.svc.route_caddy(self.route)
        self.svc.remove_workload({"slug": "blog", "removeFiles": True})
        self.assertTrue(any(cmd[-3:] == [rb._REMOVE_VISITS_SCRIPT, "visits", "blog"] for cmd, _ in self.calls))

        notes = Path(self.tmp) / "visits"
        notes.mkdir()
        date = "2026-12-27T10-00-00.000"
        for name in ("blog.log", f"blog-{date}.log", f"blog-{date}-size.log.gz", "blog-2.log", f"blog-2-{date}.log"):
            (notes / name).write_text("x")
        script = rb._REMOVE_VISITS_SCRIPT.replace(rb.VISIT_NOTES_DIR, str(notes))
        subprocess.run(["sh", "-c", script, "visits", "blog"], check=True)
        self.assertEqual(sorted(f.name for f in notes.iterdir()), [f"blog-2-{date}.log", "blog-2.log"])


class WrongChipTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        for name in ("apps", "caddy"):
            os.mkdir(os.path.join(folder.name, name))
        self.svc = rb.RuntimeService(
            apps_root=os.path.join(folder.name, "apps"), caddy_apps_dir=os.path.join(folder.name, "caddy"),
            caddy_container="caddy",
            allow_unauthenticated=True,
        )

    def test_a_failed_download_is_explained_for_the_servers_own_chip(self) -> None:
        for error in (
            "no matching manifest for linux/arm64/v8 in the manifest list entries",
            "image with reference x was found but does not provide the specified platform (linux/arm64)",
        ):
            for machine, words in (("aarch64", "has an ARM chip"), ("x86_64", "has an Intel/AMD chip")):
                failed = subprocess.CompletedProcess([], 1, stdout="", stderr=error)
                with self.subTest(error=error, machine=machine), mock.patch.object(
                    rb.subprocess, "run", return_value=failed
                ), mock.patch.object(rb.platform, "machine", return_value=machine):
                    with self.assertRaises(rb.BridgeRequestError) as caught:
                        self.svc._run_docker(["compose", "up"])
                    self.assertIn(words, str(caught.exception))
                    self.assertIn(error, str(caught.exception))

    def test_other_docker_errors_stay_as_they_are(self) -> None:
        failed = subprocess.CompletedProcess([], 1, stdout="", stderr="port is already allocated")
        with mock.patch.object(rb.subprocess, "run", return_value=failed):
            with self.assertRaises(rb.BridgeRequestError) as caught:
                self.svc._run_docker(["compose", "up"])
        self.assertEqual(str(caught.exception), "port is already allocated")

    def test_an_app_that_stops_at_once_is_explained_from_its_log(self) -> None:
        def ready(status: str, log: str) -> tuple[str, int]:
            waited = {"ready": False, "slug": "shop", "status": status, "reason": "It stopped."}
            answer = subprocess.CompletedProcess([], 0, stdout="", stderr=log)
            with mock.patch.object(self.svc, "_wait_until_ready", return_value=waited), mock.patch.object(
                self.svc, "_run_docker", return_value=answer
            ) as docker:
                return self.svc.check_readiness({"slug": "shop"})["reason"], docker.call_count

        reason, _ = ready("error", "exec /app/server: exec format error")
        self.assertIn("does not seem to have a version for this server", reason)
        self.assertIn("It stopped.", reason)
        self.assertEqual(ready("error", "Error: no database"), ("It stopped.", 1))
        # A running app started, so its chip is fine: its log is not read.
        self.assertEqual(ready("running", "exec format error"), ("It stopped.", 0))

    def test_the_log_is_only_read_in_the_time_that_is_left(self) -> None:
        waited = {"ready": False, "slug": "shop", "status": "error", "reason": "It stopped."}
        answer = subprocess.CompletedProcess([], 0, stdout="", stderr="exec format error")
        for limit, now, expected in ((15.0, [0.0, 13.0, 14.0], 2.0), (60.0, [0.0, 1.0, 2.0], 5.0), (15.0, [0.0, 15.0], None)):
            with self.subTest(limit=limit, now=now), mock.patch.object(
                self.svc, "_wait_until_ready", return_value=dict(waited)
            ), mock.patch.object(self.svc, "_run_docker", return_value=answer) as docker, mock.patch.object(
                rb.time, "monotonic", side_effect=now
            ):
                result = self.svc.check_readiness({"slug": "shop", "timeoutSeconds": limit})
                if expected is None:
                    docker.assert_not_called()
                    self.assertEqual(result["reason"], "It stopped.")
                else:
                    self.assertEqual(docker.call_args.kwargs["timeout"], expected)
                    self.assertEqual(result["elapsedMs"], now[-1] * 1000)

    def test_a_missing_log_keeps_the_first_reason(self) -> None:
        waited = {"ready": False, "slug": "shop", "status": "error", "reason": "It stopped."}
        with mock.patch.object(self.svc, "_wait_until_ready", return_value=waited), mock.patch.object(
            self.svc, "_run_docker", side_effect=rb.BridgeRequestError(504, "too slow")
        ):
            self.assertEqual(self.svc.check_readiness({"slug": "shop"})["reason"], "It stopped.")


class TempFilesOnDiskTests(unittest.TestCase):
    DISK = "/dev/vda1 / ext4 rw 0 0\n"
    MEMORY = "tmpfs /tmp tmpfs rw,nosuid,nodev,size=1000k 0 0\n"

    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = folder.name
        self.own = os.path.join(self.root, rb.TEMP_FOLDER_NAME)

    def _chosen(self, mounts: str | None, env: dict[str, str] | None = None) -> str | None:
        """What TMPDIR is after the bridge looked at this list of mounted folders."""
        path = os.path.join(self.root, "mounts")
        if mounts is not None:
            Path(path).write_text(mounts, encoding="utf-8")
        before = tempfile.tempdir
        clean = {k: v for k, v in os.environ.items() if k != "TMPDIR"}
        try:
            tempfile.tempdir = None  # Python remembers its first answer.
            with mock.patch.dict(os.environ, {**clean, **(env or {})}, clear=True):
                rb.keep_temp_files_on_disk(self.root, path if mounts is not None else path + "-missing")
                if os.environ.get("TMPDIR"):
                    self.assertEqual(tempfile.gettempdir(), os.environ["TMPDIR"])
                return os.environ.get("TMPDIR")
        finally:
            tempfile.tempdir = before

    def test_temp_files_leave_a_tmp_that_is_in_memory(self) -> None:
        self.assertIsNone(self._chosen(self.DISK))
        self.assertIsNone(self._chosen(self.DISK + "/dev/vdb1 /tmp ext4 rw 0 0\n"))
        # A disk mounted over it later is what programs see.
        self.assertIsNone(self._chosen(self.DISK + self.MEMORY + "/dev/vdb1 /tmp ext4 rw 0 0\n"))
        self.assertIsNone(self._chosen(None))
        self.assertFalse(os.path.exists(self.own))

        self.assertEqual(self._chosen(self.DISK + self.MEMORY), self.own)
        self.assertEqual(stat.S_IMODE(os.stat(self.own).st_mode), 0o700)

    def test_the_owners_own_choice_and_an_unusable_folder_change_nothing(self) -> None:
        self.assertEqual(self._chosen(self.MEMORY, {"TMPDIR": self.root}), self.root)
        elsewhere = os.path.join(self.root, "elsewhere")
        os.mkdir(elsewhere)
        os.symlink(elsewhere, self.own)
        self.assertIsNone(self._chosen(self.MEMORY))

    def test_a_start_removes_what_an_interrupted_job_left_behind(self) -> None:
        kept = os.path.join(self.root, "kept")
        os.mkdir(kept)
        Path(kept, "file").write_text("x", encoding="utf-8")
        rb.remove_abandoned_temp_files(self.root)  # No folder: nothing to do.
        os.makedirs(os.path.join(self.own, "vpsagent-shop-1"))
        Path(self.own, "vpsagent-shop-1", ".env").write_text("SECRET=1", encoding="utf-8")
        Path(self.own, "vpsagent-backup-1.tar.gz").write_text("x", encoding="utf-8")
        os.symlink(kept, os.path.join(self.own, "link"))
        rb.remove_abandoned_temp_files(self.root, self.own)  # The owner chose it: hands off.
        self.assertEqual(len(os.listdir(self.own)), 3)
        with mock.patch.object(rb.os, "scandir", side_effect=PermissionError("no")):
            rb.remove_abandoned_temp_files(self.root)  # Must not stop the bridge from starting.
        rb.remove_abandoned_temp_files(self.root, "/somewhere/else")
        self.assertEqual(os.listdir(self.own), [])
        self.assertEqual(os.listdir(kept), ["file"])

        os.rmdir(self.own)
        os.symlink(kept, self.own)
        rb.remove_abandoned_temp_files(self.root)
        self.assertEqual(os.listdir(kept), ["file"])


class RecoveryAndSelfHealingTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.mkdtemp(prefix="vpsagent-recovery-test-")
        self.apps_root = os.path.join(self.tmp_dir, "apps")
        self.caddy_apps_dir = os.path.join(self.tmp_dir, "caddy", "apps.d")
        self.caddy_core_dir = os.path.join(self.tmp_dir, "caddy", "core.d")
        self.vpsagent_root = os.path.join(self.tmp_dir, "vpsagent-root")
        os.makedirs(self.apps_root, exist_ok=True)
        os.makedirs(self.caddy_apps_dir, exist_ok=True)
        os.makedirs(self.caddy_core_dir, exist_ok=True)
        os.makedirs(self.vpsagent_root, exist_ok=True)
        self.svc = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_apps_dir,
            caddy_core_dir=self.caddy_core_dir,
            caddy_container="vpsagent-caddy",
            docker_bin="/bin/true",
            git_bin="/bin/true",
            vpsagent_root=self.vpsagent_root,
            runtime_token="recovery-test-token",
            enable_host_admin=False,
        )

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp_dir, ignore_errors=True)

    def _write_app(self, slug: str, data_content: str = "v1") -> str:
        app_dir = os.path.join(self.apps_root, slug)
        os.makedirs(os.path.join(app_dir, "data"), exist_ok=True)
        Path(os.path.join(app_dir, "docker-compose.yml")).write_text(
            "\n".join(
                [
                    "services:",
                    "  app:",
                    f'    image: "vpsagent-app-{slug}:latest"',
                    f'    container_name: "vpsagent-app-{slug}"',
                    "    restart: unless-stopped",
                    "    volumes:",
                    "      - ./data:/app/data:rw",
                    '    cpus: "0.5"',
                    '    mem_limit: "256m"',
                    "    cap_drop:",
                    "      - ALL",
                    "    security_opt:",
                    "      - no-new-privileges:true",
                    "    networks:",
                    "      - app_net",
                    "networks:",
                    "  app_net:",
                    "    driver: bridge",
                    "",
                ]
            ),
            encoding="utf-8",
        )
        Path(os.path.join(app_dir, "data", "hello.txt")).write_text(
            data_content, encoding="utf-8"
        )
        Path(os.path.join(app_dir, "data", ".env")).write_text(
            "SECRET=must-not-be-archived\n", encoding="utf-8"
        )
        return app_dir

    def test_recovery_point_roundtrip_and_checksum_and_rollback(self) -> None:
        app_dir = self._write_app("blog", "original-v1")
        tar_path, filename = self.svc.create_recovery_point({"slug": "blog"})
        self.assertEqual(filename, "blog.tar.gz")
        try:
            with tarfile.open(tar_path, "r:gz") as tf:
                names = set(tf.getnames())
            self.assertIn("manifest.json", names)
            self.assertIn("data/hello.txt", names)
            self.assertNotIn("data/.env", names)

            raw_bytes = Path(tar_path).read_bytes()
            sha = hashlib.sha256(raw_bytes).hexdigest()

            # Mutate app data to v2, then restore v1
            Path(os.path.join(app_dir, "data", "hello.txt")).write_text(
                "mutated-v2", encoding="utf-8"
            )
            transfer = "a" * 32
            transfer_path = os.path.join(self.apps_root, f".restore-{transfer}")
            Path(transfer_path).write_bytes(raw_bytes)

            # Wrong checksum must fail with 400 before touching live data
            with self.assertRaises(rb.BridgeRequestError) as bad_ctx:
                self.svc.restore_recovery_point(
                    {"slug": "blog", "transfer": transfer, "sha256": "0" * 64}
                )
            self.assertEqual(bad_ctx.exception.status_code, 400)
            self.assertEqual(
                Path(os.path.join(app_dir, "data", "hello.txt")).read_text(encoding="utf-8"),
                "mutated-v2",
            )

            # Successful restore swaps back original-v1
            with mock.patch.object(self.svc, "_run_docker"), mock.patch.object(
                self.svc, "_compose_status", return_value="running"
            ):
                res = self.svc.restore_recovery_point(
                    {"slug": "blog", "transfer": transfer, "sha256": sha}
                )
            self.assertEqual(res, {"restored": True})
            self.assertEqual(
                Path(os.path.join(app_dir, "data", "hello.txt")).read_text(encoding="utf-8"),
                "original-v1",
            )

            # Failed startup automatically rolls back data/ to the previous version,
            # even if cleanup `docker compose stop` times out/raises during rollback!
            Path(os.path.join(app_dir, "data", "hello.txt")).write_text(
                "keep-me-on-rollback", encoding="utf-8"
            )
            stop_count = [0]

            def flaky_docker(args: list[str], **_kwargs: Any) -> Any:
                if args and args[-1] == "stop":
                    stop_count[0] += 1
                    if stop_count[0] == 2:
                        raise subprocess.TimeoutExpired(args, 90)
                return subprocess.CompletedProcess(args, 0, "", "")

            with mock.patch.object(
                self.svc, "_run_docker", side_effect=flaky_docker
            ), mock.patch.object(
                self.svc, "_compose_status", side_effect=["running", "error"]
            ):
                with self.assertRaises(rb.BridgeRequestError) as fail_ctx:
                    self.svc.restore_recovery_point(
                        {"slug": "blog", "transfer": transfer, "sha256": sha}
                    )
            self.assertEqual(fail_ctx.exception.status_code, 502)
            self.assertEqual(
                Path(os.path.join(app_dir, "data", "hello.txt")).read_text(encoding="utf-8"),
                "keep-me-on-rollback",
            )
        finally:
            if os.path.exists(tar_path):
                os.unlink(tar_path)

    def test_restart_unhealthy_rejects_healthy_and_restarts_unhealthy(self) -> None:
        self._write_app("shop")
        healthy_inspect = {
            "slug": "shop",
            "status": "running",
            "containers": [
                {
                    "name": "vpsagent-app-shop",
                    "running": True,
                    "state": "running",
                    "healthStatus": "healthy",
                }
            ],
            "hostHttpHealth": {"status": "healthy"},
        }
        with mock.patch.object(self.svc, "inspect_workload", return_value=healthy_inspect):
            with self.assertRaises(rb.BridgeRequestError) as ctx:
                self.svc.lifecycle({"slug": "shop", "action": "restart_unhealthy"})
        self.assertEqual(ctx.exception.status_code, 409)

        unhealthy_inspect = {
            "slug": "shop",
            "status": "error",
            "containers": [
                {
                    "name": "vpsagent-app-shop",
                    "running": True,
                    "state": "running",
                    "healthStatus": "unhealthy",
                }
            ],
            "hostHttpHealth": {"status": "unhealthy"},
        }
        docker_calls: list[list[str]] = []

        def fake_docker(args: list[str], **_kwargs: Any) -> Any:
            docker_calls.append(args)
            return subprocess.CompletedProcess(args, 0, "", "")

        with mock.patch.object(
            self.svc, "inspect_workload", return_value=unhealthy_inspect
        ), mock.patch.object(
            self.svc, "_run_docker", side_effect=fake_docker
        ), mock.patch.object(
            self.svc, "_compose_status", return_value="running"
        ):
            res = self.svc.lifecycle({"slug": "shop", "action": "restart_unhealthy"})
        self.assertEqual(res["status"], "running")
        self.assertTrue(
            any(args[-3:] == ["restart", "--no-deps", "app"] for args in docker_calls)
        )


APP_ID = "a" * 64
DB_ID = "b" * 64


def _log_frame(stream: int, text: bytes) -> bytes:
    """One piece of a Docker log answer: which stream, three zeros, the length, the text."""
    return bytes([stream, 0, 0, 0]) + len(text).to_bytes(4, "big") + text


def _docker_stats(cpu: int, system: int, **more: Any) -> dict[str, Any]:
    return {
        "cpu_stats": {
            "cpu_usage": {"total_usage": cpu},
            "system_cpu_usage": system,
            "online_cpus": 2,
        },
        # With one-shot, Docker leaves this empty.
        "precpu_stats": {"cpu_usage": {"total_usage": 0}},
        **more,
    }


class _FakeDockerSocket:
    """Docker's HTTP API on a real Unix socket. Everything it is asked is in `requests`."""

    def __init__(self, path: str) -> None:
        self.containers: list[dict[str, Any]] = []
        self.inspects: dict[str, dict[str, Any]] = {}
        self.stats: dict[str, dict[str, Any]] = {}
        self.logs: dict[str, bytes] = {}
        self.info: dict[str, Any] = {
            "Runtimes": {"runc": {"path": "runc"}},
            "DefaultRuntime": "runc",
        }
        self.fail_with: int | None = None
        self.hold: threading.Barrier | None = None
        self.delay_s = 0.0
        self.requests: list[tuple[str, str, dict[str, str]]] = []
        fake = self

        class Handler(http.server.BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def address_string(self) -> str:
                return "unix"

            def log_message(self, *_args: Any) -> None:
                pass

            def do_GET(self) -> None:
                url = urlsplit(self.path)
                query = {key: values[0] for key, values in parse_qs(url.query).items()}
                fake.requests.append(("GET", url.path, query))
                time.sleep(fake.delay_s)
                if fake.fail_with is not None:
                    return self.answer({"message": "broken"}, fake.fail_with)
                if url.path == "/info":
                    return self.answer(fake.info)
                if url.path == "/containers/json":
                    return self.answer(fake.listed(query))
                _, _, ref, what = url.path.split("/")
                ref = unquote(ref)
                if what == "logs" and ref in fake.logs:
                    return self.answer_logs(fake.logs[ref])
                found = {"json": fake.inspects, "stats": fake.stats}.get(what, {}).get(ref)
                if found is None:
                    return self.answer({"message": "No such container"}, 404)
                return self.answer(found)

            def answer(self, body: Any, status: int = 200) -> None:
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def answer_logs(self, raw: bytes) -> None:
                if fake.hold is not None:
                    fake.hold.wait(timeout=5)
                self.send_response(200)
                self.send_header("Transfer-Encoding", "chunked")
                self.end_headers()
                # Chunks that end in the middle of headers and lines, like on a real network.
                for at in range(0, len(raw), 7):
                    part = raw[at : at + 7]
                    self.wfile.write(b"%x\r\n%s\r\n" % (len(part), part))
                self.wfile.write(b"0\r\n\r\n")

        class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
            daemon_threads = True

            def handle_error(self, *_args: Any) -> None:
                pass  # The bridge hangs up when it has waited long enough.

        self.server = Server(path, Handler)
        self.thread = threading.Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True
        )
        self.thread.start()

    def listed(self, query: dict[str, str]) -> list[dict[str, Any]]:
        out = [c for c in self.containers if query.get("all") == "1" or c["State"] == "running"]
        for label in json.loads(query.get("filters", "{}")).get("label", []):
            key, has_value, value = label.partition("=")
            out = [
                c for c in out
                if key in c["Labels"] and (not has_value or c["Labels"][key] == value)
            ]
        return out

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2)


class DirectDockerSocketTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="vpsagent-sock-")
        self.addCleanup(folder.cleanup)
        self.tmp = os.path.realpath(folder.name)
        self.cli_calls = os.path.join(self.tmp, "cli-calls")
        self.cli = os.path.join(self.tmp, "fake-docker")
        self.socket_path = os.path.join(self.tmp, "docker.sock")
        for name in ("apps", "caddy"):
            os.makedirs(os.path.join(self.tmp, name))
        self.docker = _FakeDockerSocket(self.socket_path)
        self.addCleanup(self.docker.close)
        self.write_cli("exit 1")
        self.svc = self.make_service(self.socket_path)

    def make_service(self, docker_socket: str | None) -> Any:
        svc = rb.RuntimeService(
            apps_root=os.path.join(self.tmp, "apps"),
            caddy_apps_dir=os.path.join(self.tmp, "caddy"),
            caddy_container="vpsagent-caddy",
            docker_bin=self.cli,
            docker_socket=docker_socket,
            allow_unauthenticated=True,
        )
        self.addCleanup(svc.close)
        # Not about Docker, and slow the first time.
        svc._build_resource_limits_cache = True
        return svc

    def write_cli(self, body: str) -> None:
        with open(self.cli, "w", encoding="utf-8") as fh:
            fh.write(f'#!/bin/sh\necho "$*" >> "{self.cli_calls}"\n{body}\n')
        os.chmod(self.cli, 0o755)

    def cli_was_used(self) -> bool:
        return os.path.exists(self.cli_calls)

    def asked(self, path: str) -> list[dict[str, str]]:
        return [query for _, asked, query in self.docker.requests if asked == path]

    def add_app(self, slug: str, *, probe: bool = False) -> None:
        folder = Path(self.tmp, "apps", slug)
        folder.mkdir()
        (folder / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8")
        if probe:
            (folder / "probe.json").write_text(
                json.dumps({"probeHttp": True, "internalPort": 8080, "probePath": "/"}),
                encoding="utf-8",
            )

    def add_container(
        self,
        container_id: str,
        slug: str,
        service: str = "app",
        *,
        state: str = "running",
        status: str = "Up 3 minutes",
        ip: str = "172.18.0.5",
        **labels: str,
    ) -> None:
        name = f"/vpsagent-app-{slug}" if service == "app" else f"/vpsagent-{service}-{slug}"
        all_labels = {
            "com.docker.compose.project": f"vpsagent-{slug}",
            "com.docker.compose.service": service,
            **labels,
        }
        self.docker.containers.append(
            {"Id": container_id, "Names": ["/other/link", name], "Labels": all_labels,
             "State": state, "Status": status}
        )
        self.docker.inspects[container_id] = {
            "Id": container_id,
            "Name": name,
            "RestartCount": 2,
            "State": {"Status": state, "Running": state == "running", "ExitCode": 0,
                      "StartedAt": "2026-12-23T10:00:00.5Z"},
            "HostConfig": {"CapDrop": ["ALL"], "SecurityOpt": ["no-new-privileges:true"],
                           "Memory": 256 * 1024 * 1024},
            "Config": {"Image": f"{service}:1", "Labels": all_labels},
            "NetworkSettings": {"Networks": {f"vpsagent-{slug}_app_net": {"IPAddress": ip}}},
        }

    def test_statuses(self) -> None:
        for slug in ("blog", "shop", "wiki", "idle"):
            self.add_app(slug)
        self.add_container("1" * 64, "blog", status="Up 3 minutes (healthy)")
        self.add_container("2" * 64, "shop", status="Up 3 minutes (unhealthy)")
        self.add_container("3" * 64, "wiki", state="exited", status="Exited (1) 2 hours ago")
        self.docker.containers.append(
            {"Id": "4" * 64, "Names": ["/idle"], "Labels": {}, "State": "running", "Status": "Up"}
        )
        res = self.svc.statuses({"slugs": ["blog", "shop", "wiki", "idle"]})["statuses"]
        self.assertEqual(
            res, {"blog": "running", "shop": "error", "wiki": "error", "idle": "stopped"}
        )
        self.assertEqual(
            self.asked("/containers/json"),
            [{"all": "1", "filters": '{"label": ["com.docker.compose.project"]}'}],
        )
        self.assertFalse(self.cli_was_used())

    def test_inspect_workload(self) -> None:
        self.add_app("blog")
        self.add_container(APP_ID, "blog")
        self.add_container(DB_ID, "blog", "postgres", ip="172.18.0.6")
        self.add_container("c" * 64, "shop")
        res = self.svc.inspect_workload({"slug": "blog"})
        self.assertEqual(res["status"], "running")
        self.assertTrue(res["lockedApartmentCompliant"])
        self.assertEqual(
            [(c["id"], c["name"], c["ipAddress"], c["restartCount"]) for c in res["containers"]],
            [(APP_ID[:12], "vpsagent-app-blog", "172.18.0.5", 2),
             (DB_ID[:12], "vpsagent-postgres-blog", "172.18.0.6", 2)],
        )
        self.assertEqual(res["containers"][0]["security"]["memoryLimitMb"], 256)
        # One question for the list and one per container, none on suspicion.
        self.assertEqual(
            [path for _, path, _ in self.docker.requests],
            ["/containers/json", f"/containers/{APP_ID}/json", f"/containers/{DB_ID}/json"],
        )
        self.assertFalse(self.cli_was_used())

    def test_inspect_without_labels_or_container(self) -> None:
        self.assertEqual(self.svc.inspect_workload({"slug": "gone"})["status"], "stopped")
        self.add_container(APP_ID, "old")
        self.docker.containers.clear()
        self.docker.inspects["vpsagent-app-old"] = self.docker.inspects[APP_ID]
        self.assertEqual(self.svc.inspect_workload({"slug": "old"})["status"], "running")
        self.assertFalse(self.cli_was_used())

    def test_recurring_health_sweep(self) -> None:
        for slug in ("blog", "shop"):
            self.add_app(slug, probe=True)
        self.add_container(APP_ID, "blog", ip="172.18.0.9")
        self.add_container(DB_ID, "blog", "postgres", ip="172.18.0.6")
        self.add_container("c" * 64, "shop", state="exited", status="Exited (0)")
        ok = {"attempted": True, "ok": True, "statusCode": 200, "error": None}
        with mock.patch.object(rb, "_probe_container_http", return_value=ok) as probe:
            res = self.svc.run_recurring_health_sweep()
        self.assertEqual(list(res), ["blog"])
        self.assertEqual(probe.call_args.args[:2], ("172.18.0.9", 8080))
        self.assertEqual(self.asked(f"/containers/{DB_ID}/json"), [])
        self.assertFalse(self.cli_was_used())

    def test_host_performance(self) -> None:
        self.add_app("blog")
        self.add_container(APP_ID, "blog")
        self.add_container(DB_ID, "blog", "postgres")
        self.add_container("c" * 64, "blog", "redis")  # Removed before its turn: no stats.
        mib = 1024 * 1024
        usage = {
            "memory_stats": {"usage": 100 * mib, "limit": 200 * mib,
                             "stats": {"inactive_file": 40 * mib}},
            "networks": {"eth0": {"rx_bytes": 3 * mib, "tx_bytes": mib},
                         "eth1": {"rx_bytes": mib, "tx_bytes": mib}},
            "blkio_stats": {"io_service_bytes_recursive": [
                {"op": "read", "value": 5 * mib}, {"op": "write", "value": 6 * mib},
                {"op": "Read", "value": mib}, {"op": "Total", "value": 99 * mib}]},
            "pids_stats": {"current": 7},
        }
        self.docker.stats[APP_ID] = _docker_stats(1_000, 100_000, **usage)
        self.docker.stats[DB_ID] = _docker_stats(
            500, 100_000, memory_stats={}, blkio_stats={"io_service_bytes_recursive": None}
        )
        started = time.monotonic()
        first = self.svc.host_performance(force_refresh=True)
        self.assertLess(time.monotonic() - started, 1.0)
        self.assertTrue(first["dockerStatsAvailable"])
        # Nothing to compare with yet.
        self.assertEqual([c["cpuPercent"] for c in first["containers"]], [0.0, 0.0])

        # Used 2,500 of 10,000 on a server with 2 CPUs. The other one restarted.
        self.docker.stats[APP_ID] = _docker_stats(3_500, 110_000, **usage)
        self.docker.stats[DB_ID] = _docker_stats(20, 110_000)
        app, database = self.svc.host_performance(force_refresh=True)["containers"]
        self.assertEqual(
            app,
            {
                "id": APP_ID[:12], "name": "vpsagent-app-blog", "appSlug": "blog", "role": "app",
                "cpuPercent": 50.0,
                "memoryUsedMb": 60.0, "memoryLimitMb": 200.0, "memoryPercent": 30.0,
                "netRxMb": 4.0, "netTxMb": 2.0, "blockReadMb": 6.0, "blockWriteMb": 6.0,
                "pids": 7,
            },
        )
        self.assertEqual(
            (database["role"], database["cpuPercent"], database["memoryLimitMb"]),
            ("companion", 0.0, None),
        )
        self.assertEqual(
            self.asked(f"/containers/{APP_ID}/stats"),
            [{"stream": "false", "one-shot": "true"}] * 2,
        )
        self.assertFalse(self.cli_was_used())

    def test_one_container_without_stats_does_not_hide_the_others(self) -> None:
        self.add_container(APP_ID, "blog")
        self.add_container(DB_ID, "blog", "postgres")
        self.docker.stats[APP_ID] = _docker_stats(1, 1)
        self.docker.stats[DB_ID] = ["not", "stats"]  # type: ignore[assignment]
        res = self.svc.host_performance(force_refresh=True)
        self.assertEqual([c["id"] for c in res["containers"]], [APP_ID[:12]])
        self.assertFalse(self.cli_was_used())

    def test_logs_of_two_containers_are_read_at_the_same_time(self) -> None:
        self.add_app("blog")
        self.add_container(APP_ID, "blog")
        self.add_container(DB_ID, "blog", "postgres")
        self.add_container("c" * 64, "blog", **{"com.docker.compose.oneoff": "True"})
        long_text = b"x" * 5_000
        self.docker.logs[APP_ID] = (
            _log_frame(1, b"2026-12-23T10:00:01.000000000Z hello \xc3\xa4\n")
            + _log_frame(1, b"")
            + _log_frame(2, b"2026-12-23T10:00:03.000000000Z an error\n")
            # A long line comes in two pieces, each with its own time.
            + _log_frame(1, b"2026-12-23T10:00:04.000000000Z " + long_text)
            + _log_frame(1, b"end\n")
        )
        self.docker.logs[DB_ID] = _log_frame(2, b"2026-12-23T10:00:02.000000000Z ready\n")
        # Neither answer comes before both were asked for.
        self.docker.hold = threading.Barrier(2)
        res = self.svc.logs({"slug": "blog", "tail": 50, "since": "start"})
        self.assertEqual(
            res["lines"][:3],
            ["app  | hello \u00e4", "postgres  | ready", "app  | an error"],
        )
        self.assertEqual(res["lines"][3], ("app  | " + "x" * 5_000)[: rb.MAX_LOG_LINE_CHARS])
        self.assertEqual((len(res["lines"]), res["state"]), (4, "running"))
        self.assertEqual(
            self.asked(f"/containers/{APP_ID}/logs"),
            [{"stdout": "1", "stderr": "1", "timestamps": "1",
              "tail": str(50 + rb.LOG_CONTEXT_LINES)}],
        )
        self.docker.hold = None
        again = self.svc.logs({"slug": "blog", "tail": 50, "since": res["cursor"]})
        self.assertEqual((again["lines"], again["skipped"]), ([], False))
        self.assertFalse(self.cli_was_used())

    def test_logs_of_an_app_with_a_terminal(self) -> None:
        self.add_app("blog")
        self.add_container(APP_ID, "blog")
        self.docker.logs[APP_ID] = (
            b"2026-12-23T10:00:01.000000000Z plain\r\n2026-12-23T10:00:02.000000000Z text\r\n"
        )
        res = self.svc.logs({"slug": "blog", "tail": 50, "since": "start"})
        self.assertEqual(res["lines"], ["plain", "text"])
        self.docker.logs[APP_ID] = b""
        self.assertEqual(self.svc.logs({"slug": "blog", "since": "start"})["lines"], [])
        self.assertFalse(self.cli_was_used())

    def test_a_broken_log_answer_is_read_again_with_the_cli(self) -> None:
        self.add_app("blog")
        self.add_container(APP_ID, "blog")
        self.write_cli('echo "2026-12-23T10:00:01.000000000Z from the cli"')
        whole = _log_frame(1, b"2026-12-23T10:00:01.000000000Z half\n")
        for broken in (
            whole[:-3], whole + b"\x01\x00\x00", _log_frame(3, b"error from daemon"),
        ):
            with self.subTest(broken=broken[:4]):
                self.docker.logs[APP_ID] = broken
                res = self.svc.logs({"slug": "blog", "tail": 50, "since": "start"})
                self.assertEqual(res["lines"], ["from the cli"])

    def test_cli_is_used_when_the_socket_cannot_be(self) -> None:
        self.add_app("blog")
        self.write_cli("printf 'abc\\tvpsagent-blog\\trunning\\tUp 1 minute\\n'")
        not_a_socket = os.path.join(self.tmp, "plain-file")
        Path(not_a_socket).touch()
        nobody_listens = os.path.join(self.tmp, "dead.sock")
        with socket.socket(socket.AF_UNIX) as dead:
            dead.bind(nobody_listens)
        for path in (os.path.join(self.tmp, "missing.sock"), not_a_socket, nobody_listens):
            with self.subTest(path=path):
                Path(self.cli_calls).unlink(missing_ok=True)
                res = self.make_service(path).statuses({"slugs": ["blog"]})
                self.assertEqual(res, {"statuses": {"blog": "running"}})
                self.assertTrue(self.cli_was_used())
        with self.subTest("Docker answers with an error"):
            Path(self.cli_calls).unlink()
            self.docker.fail_with = 500
            self.assertEqual(
                self.svc.statuses({"slugs": ["blog"]}), {"statuses": {"blog": "running"}}
            )
            self.assertTrue(self.cli_was_used())

    def test_a_docker_that_hangs_is_not_asked_twice(self) -> None:
        self.docker.delay_s = 0.5
        started = time.monotonic()
        with self.assertRaises(rb.BridgeRequestError) as failed:
            self.svc.inspect_workload({"slug": "blog"}, timeout_budget_s=0.1)
        self.assertEqual(failed.exception.status_code, 504)
        self.assertLess(time.monotonic() - started, 0.45)
        self.assertFalse(self.cli_was_used())

    def test_which_socket_is_used(self) -> None:
        def resolve(env: dict[str, str], arg: str | None = None, cli: str = "docker") -> Any:
            with mock.patch.dict(os.environ, env):
                for key in {"VPSAGENT_DOCKER_SOCKET", "DOCKER_HOST"} - set(env):
                    os.environ.pop(key, None)
                return rb._resolve_docker_socket(arg, cli)

        self.assertEqual(resolve({}), "/var/run/docker.sock")
        self.assertEqual(resolve({"VPSAGENT_DOCKER_SOCKET": "/x.sock"}), "/x.sock")
        self.assertIsNone(resolve({"VPSAGENT_DOCKER_SOCKET": "/x.sock"}, cli="/tmp/fake"))
        self.assertEqual(resolve({}, arg="/y.sock", cli="/tmp/fake"), "/y.sock")
        self.assertEqual(resolve({"DOCKER_HOST": "unix:///z.sock"}), "/z.sock")
        self.assertIsNone(resolve({"DOCKER_HOST": "tcp://10.0.0.1:2376"}))


class BridgeConcurrencyTests(unittest.TestCase):
    def test_slow_network_work_does_not_hold_up_host_questions(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            svc = rb.RuntimeService(
                apps_root=tmp,
                caddy_apps_dir=tmp,
                caddy_container="vpsagent-caddy",
                allow_unauthenticated=True,
            )
            release = threading.Event()
            try:
                for _ in range(20):
                    svc._net_pool.submit(release.wait, 5)
                self.assertEqual(svc._io_pool.submit(lambda: "quick").result(timeout=1), "quick")
            finally:
                release.set()
                svc.close()

    def test_connections_beyond_the_limit_wait_for_a_free_thread(self) -> None:
        release = threading.Event()
        running: list[int] = []

        class Handler(socketserver.BaseRequestHandler):
            def handle(self) -> None:
                running.append(1)
                release.wait(5)
                self.request.sendall(b"done")

        class SmallServer(rb.ThreadingUnixHttpServer):
            max_handler_threads = 2

            def handle_error(self, *_args: Any) -> None:
                pass  # The clients are gone at the end.

        self.assertEqual(rb.ThreadingUnixHttpServer.max_handler_threads, 32)
        with tempfile.TemporaryDirectory() as tmp:
            path = os.path.join(tmp, "s.sock")
            server = SmallServer(path, Handler)
            thread = threading.Thread(target=server.serve_forever, args=(0.01,), daemon=True)
            thread.start()
            clients = [socket.socket(socket.AF_UNIX) for _ in range(5)]
            try:
                for client in clients:
                    client.settimeout(5)
                    client.connect(path)
                time.sleep(0.2)
                self.assertEqual(len(running), 2)
                release.set()
                self.assertEqual([client.recv(4) for client in clients], [b"done"] * 5)

                # Stopping also works while every thread is taken.
                release.clear()
                for client in clients:
                    client.close()
                clients = [socket.socket(socket.AF_UNIX) for _ in range(3)]
                for client in clients:
                    client.connect(path)
                time.sleep(0.1)
                stopper = threading.Thread(target=server.shutdown, daemon=True)
                stopper.start()
                stopper.join(timeout=2)
                self.assertFalse(stopper.is_alive())
            finally:
                release.set()
                for client in clients:
                    client.close()
                server.server_close()


class GpuSupportTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="vpsagent-gpu-")
        self.addCleanup(folder.cleanup)
        self.tmp = os.path.realpath(folder.name)
        self.apps_root = os.path.join(self.tmp, "apps")
        self.caddy_dir = os.path.join(self.tmp, "caddy")
        os.makedirs(self.apps_root)
        os.makedirs(self.caddy_dir)

    def _write_exe(self, name: str, body: str) -> str:
        exe = os.path.join(self.tmp, name)
        with open(exe, "w", encoding="utf-8") as fh:
            fh.write(f"#!/bin/sh\n{body}\n")
        os.chmod(exe, 0o755)
        return exe

    def _make_app(self, slug: str, compose_text: str, env_text: str = "") -> str:
        app_dir = os.path.join(self.apps_root, slug)
        os.makedirs(app_dir, exist_ok=True)
        with open(os.path.join(app_dir, "docker-compose.yml"), "w", encoding="utf-8") as fh:
            fh.write(compose_text)
        if env_text:
            with open(os.path.join(app_dir, ".env"), "w", encoding="utf-8") as fh:
                fh.write(env_text)
        return app_dir

    def _gpu_compose(self, slug: str, *, runtime: str | None = "nvidia", caps: str = "compute,utility,video") -> str:
        runtime_line = f'    runtime: "{runtime}"\n' if runtime else ""
        env_block = (
            "    environment:\n"
            '      NVIDIA_VISIBLE_DEVICES: "all"\n'
            f'      NVIDIA_DRIVER_CAPABILITIES: "{caps}"\n'
            if runtime
            else ""
        )
        return (
            "services:\n"
            "  app:\n"
            '    image: "ubuntu:24.04"\n'
            f'    container_name: "vpsagent-app-{slug}"\n'
            "    restart: unless-stopped\n"
            "    init: true\n"
            f"{runtime_line}"
            '    user: "1000:1000"\n'
            "    env_file:\n"
            "      - .env\n"
            f"{env_block}"
            '    cpus: "2"\n'
            '    mem_limit: "4096m"\n'
            "    pids_limit: 2048\n"
            "    cap_drop:\n"
            "      - ALL\n"
            "    security_opt:\n"
            "      - no-new-privileges:true\n"
            "    networks:\n"
            "      - app_net\n"
            "networks:\n"
            "  app_net:\n"
            "    driver: bridge\n"
        )

    def test_validate_compose_allows_locked_nvidia_gpu_and_blocks_unsafe_variants(self) -> None:
        app_dir = self._make_app("t3", self._gpu_compose("t3"))
        rendered = rb.validate_and_render_compose(
            self._gpu_compose("t3"),
            "t3",
            app_dir,
            {"APP_SLUG": "t3", "NVIDIA_API_KEY": "ok-key"},
            None,
        )
        app_svc = rendered["services"]["app"]
        self.assertEqual(app_svc["runtime"], "nvidia")
        self.assertEqual(app_svc["user"], "1000:1000")
        self.assertEqual(app_svc["cap_drop"], ["ALL"])
        self.assertEqual(app_svc["security_opt"], ["no-new-privileges:true"])
        self.assertEqual(app_svc["environment"]["NVIDIA_VISIBLE_DEVICES"], "all")
        self.assertEqual(
            app_svc["environment"]["NVIDIA_DRIVER_CAPABILITIES"],
            "compute,utility,video",
        )
        self.assertEqual(app_svc["environment"]["NVIDIA_API_KEY"], "ok-key")

        # Reject any runtime other than nvidia.
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            rb.validate_and_render_compose(
                self._gpu_compose("t3", runtime="sysbox-runc"), "t3", app_dir, {}, None
            )
        self.assertEqual(ctx.exception.status_code, 400)

        # Reject unsupported capabilities or duplicates.
        for bad_caps in ("all", "compute,graphics", "compute,compute", ""):
            with self.assertRaises(rb.BridgeRequestError):
                rb.validate_and_render_compose(
                    self._gpu_compose("t3", caps=bad_caps), "t3", app_dir, {}, None
                )

        # Reject runtime on companion services.
        bad_companion = self._gpu_compose("t3", runtime=None).replace(
            "networks:\n  app_net:",
            '  postgres:\n'
            '    image: "postgres:16-alpine"\n'
            '    runtime: "nvidia"\n'
            '    user: "70:70"\n'
            '    cpus: "0.5"\n'
            '    mem_limit: "256m"\n'
            "    cap_drop:\n      - ALL\n"
            "    security_opt:\n      - no-new-privileges:true\n"
            "    networks:\n      - app_net\n"
            "networks:\n  app_net:",
        )
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            rb.validate_and_render_compose(bad_companion, "t3", app_dir, {}, None)
        self.assertIn('only the main "app" service', str(ctx.exception))

        # Reject NVIDIA toolkit control keys in .env or non-GPU service environment.
        for key in (
            "NVIDIA_VISIBLE_DEVICES",
            "NVIDIA_DRIVER_CAPABILITIES",
            "NVIDIA_DISABLE_REQUIRE",
            "NVIDIA_REQUIRE_CUDA",
        ):
            with self.assertRaises(rb.BridgeRequestError):
                rb.parse_and_validate_env_file(f"{key}='all'\n", "t3")

        # When Docker's default runtime is "nvidia", non-GPU services get NVIDIA_VISIBLE_DEVICES=void.
        rendered_off = rb.validate_and_render_compose(
            self._gpu_compose("t3", runtime=None),
            "t3",
            app_dir,
            {"APP_SLUG": "t3"},
            None,
            default_docker_runtime="nvidia",
        )
        self.assertNotIn("runtime", rendered_off["services"]["app"])
        self.assertEqual(
            rendered_off["services"]["app"]["environment"]["NVIDIA_VISIBLE_DEVICES"],
            "void",
        )

    def test_host_gpu_detection_and_lifecycle_enforcement(self) -> None:
        socket_path = os.path.join(self.tmp, "docker.sock")
        docker = _FakeDockerSocket(socket_path)
        self.addCleanup(docker.close)
        fake_docker = self._write_exe(
            "fake-docker",
            'if [ "$1" = "compose" ] && echo "$*" | grep -q " ps "; then\n'
            '  echo \'{"Service":"app","State":"running","Health":"","ExitCode":0}\'\n'
            "fi\n"
            "exit 0",
        )
        fake_smi_ok = self._write_exe(
            "fake-nvidia-smi",
            'echo "NVIDIA GeForce RTX 4060, 8192"',
        )
        fake_smi_missing = os.path.join(self.tmp, "no-such-nvidia-smi")

        # Case 1: Working NVIDIA GPU + "nvidia" runtime registered (with default runtime "runc")
        docker.info = {
            "Runtimes": {"nvidia": {"path": "nvidia-container-runtime"}, "runc": {}},
            "DefaultRuntime": "runc",
        }
        svc_ok = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=fake_docker,
            docker_socket=socket_path,
            nvidia_smi_bin=fake_smi_ok,
            allow_unauthenticated=True,
        )
        self.addCleanup(svc_ok.close)
        svc_ok._build_resource_limits_cache = True
        stats_ok = svc_ok.host_stats()
        self.assertTrue(stats_ok["gpu"]["available"])
        self.assertEqual(stats_ok["gpu"]["provider"], "nvidia")
        self.assertEqual(
            stats_ok["gpu"]["devices"],
            [{"name": "NVIDIA GeForce RTX 4060", "memoryMb": 8192}],
        )
        self.assertIsNone(stats_ok["gpu"]["reason"])

        self._make_app("t3", self._gpu_compose("t3"))
        started = svc_ok.lifecycle({"slug": "t3", "action": "start"})
        self.assertEqual(started["status"], "running")

        # Case 2: GPU present, but NVIDIA Container Toolkit NOT registered in Docker
        docker.info = {"Runtimes": {"runc": {}}, "DefaultRuntime": "runc"}
        gpu_no_toolkit, _ = svc_ok.host_gpu_support(force_refresh=True)
        self.assertFalse(gpu_no_toolkit["available"])
        self.assertTrue(gpu_no_toolkit["driverPresent"])
        self.assertFalse(gpu_no_toolkit["toolkitConfigured"])
        self.assertIn("NVIDIA Container Toolkit", gpu_no_toolkit["reason"])

        # Starting a GPU app fails clearly with 400; stopping it still succeeds!
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            svc_ok.lifecycle({"slug": "t3", "action": "start"})
        self.assertEqual(ctx.exception.status_code, 400)
        self.assertIn("NVIDIA Container Toolkit", str(ctx.exception))

        stopped = svc_ok.lifecycle({"slug": "t3", "action": "stop"})
        self.assertIn(stopped["status"], ("running", "stopped"))

        # Case 3: Small VPS with neither NVIDIA driver nor toolkit
        svc_none = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=fake_docker,
            docker_socket=socket_path,
            nvidia_smi_bin=fake_smi_missing,
            allow_unauthenticated=True,
        )
        self.addCleanup(svc_none.close)
        svc_none._build_resource_limits_cache = True
        reboot_file = os.path.join(self.tmp, "reboot-required")
        with mock.patch.object(rb, "REBOOT_REQUIRED_FILE", reboot_file):
            self.assertIs(svc_none.host_stats()["restartRequired"], False)
            Path(reboot_file).touch()
            self.assertIs(svc_none.host_stats()["restartRequired"], True)
        stats_none = svc_none.host_stats()
        self.assertFalse(stats_none["gpu"]["available"])
        self.assertFalse(stats_none["gpu"]["driverPresent"])
        self.assertFalse(stats_none["gpu"]["toolkitConfigured"])
        self.assertIn("usable NVIDIA GPU", stats_none["gpu"]["reason"])

        # Case 4: inspect_workload reports gpuEnabled=True while staying lockedApartmentCompliant
        docker.containers = [
            {
                "Id": APP_ID,
                "Names": ["/vpsagent-app-t3"],
                "Labels": {
                    "com.docker.compose.project": "vpsagent-t3",
                    "com.docker.compose.service": "app",
                },
                "State": "running",
                "Status": "Up 1 minute",
            }
        ]
        docker.inspects[APP_ID] = {
            "Id": APP_ID,
            "Name": "/vpsagent-app-t3",
            "RestartCount": 0,
            "State": {"Status": "running", "Running": True, "ExitCode": 0},
            "HostConfig": {
                "Runtime": "nvidia",
                "CapDrop": ["ALL"],
                "SecurityOpt": ["no-new-privileges:true"],
                "Memory": 4096 * 1024 * 1024,
            },
            "Config": {
                "Image": "vpsagent-app-t3:latest",
                "Env": [
                    "NVIDIA_VISIBLE_DEVICES=all",
                    "NVIDIA_DRIVER_CAPABILITIES=compute,utility,video",
                ],
            },
            "NetworkSettings": {
                "Networks": {"vpsagent-t3_app_net": {"IPAddress": "172.20.0.2"}}
            },
        }
        inspected = svc_ok.inspect_workload({"slug": "t3"})
        self.assertTrue(inspected["lockedApartmentCompliant"])
        self.assertTrue(inspected["containers"][0]["gpuEnabled"])

        # Case 5: Restore contexts (prepare_volumes=True without require_gpu_if_requested)
        # still mask GPU-off apps with NVIDIA_VISIBLE_DEVICES=void on default-nvidia hosts,
        # without blocking GPU-on apps on hosts whose GPU is currently unavailable.
        docker.info = {
            "Runtimes": {"nvidia": {"path": "nvidia-container-runtime"}, "runc": {}},
            "DefaultRuntime": "nvidia",
        }
        svc_default_nv = rb.RuntimeService(
            apps_root=self.apps_root,
            caddy_apps_dir=self.caddy_dir,
            caddy_container="vpsagent-caddy",
            docker_bin=fake_docker,
            docker_socket=socket_path,
            nvidia_smi_bin=fake_smi_missing,
            allow_unauthenticated=True,
        )
        self.addCleanup(svc_default_nv.close)
        off_dir = self._make_app("cpu-app", self._gpu_compose("cpu-app", runtime=None))
        with svc_default_nv._validated_compose_context(
            off_dir, "cpu-app", prepare_volumes=True
        ) as (compose_json, _tmp_dir):
            with open(compose_json, encoding="utf-8") as fh:
                rendered_off = json.load(fh)
        self.assertEqual(
            rendered_off["services"]["app"]["environment"]["NVIDIA_VISIBLE_DEVICES"],
            "void",
        )
        # And a GPU-on app's restore context does not raise the availability refusal.
        on_dir = os.path.join(self.apps_root, "t3")
        with svc_default_nv._validated_compose_context(
            on_dir, "t3", prepare_volumes=True
        ) as (compose_json, _tmp_dir):
            with open(compose_json, encoding="utf-8") as fh:
                rendered_on = json.load(fh)
        self.assertEqual(rendered_on["services"]["app"]["runtime"], "nvidia")


if __name__ == "__main__":
    unittest.main()
