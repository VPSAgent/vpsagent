#!/usr/bin/env python3
"""Tests for bootstrap/install.sh upgrade behavior across checkout paths."""

from __future__ import annotations

import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import importlib.util
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
from typing import ClassVar
import unittest
from unittest import mock


REPO_ROOT = Path(__file__).resolve().parent.parent
INSTALL_SH = REPO_ROOT / "bootstrap" / "install.sh"


class TestInstallScriptUpgrade(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-install-test-")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_upgrade_from_opt_to_home_checkout_rebuilds_new_core_and_preserves_secrets(
        self,
    ) -> None:
        vpsagent_root = Path(self.tmp) / "var-lib-vpsagent"
        vpsagent_root.mkdir(parents=True)

        # Simulate a previous install that originally ran from /opt/vpsagent
        env_file = vpsagent_root / ".env"
        original_secrets = {
            "VPSAGENT_RUNTIME_TOKEN": "orig_runtime_token_1111222233334444",
            "VPSAGENT_SESSION_SECRET": "orig_session_secret_5555666677778888",
            "VPSAGENT_ENCRYPTION_SECRET": "orig_encrypt_secret_9999aaaabbbbcccc",
            "VPSAGENT_CLAIM_TOKEN": "orig_claim_token_ddddeeeeffff",
        }
        env_file.write_text(
            "\n".join(
                [
                    "VPSAGENT_REPO_DIR=/opt/vpsagent",
                    "VPSAGENT_DOMAIN=vps.example.com",
                    "VPSAGENT_ACME_EMAIL=owner@example.com",
                    "VPSAGENT_PUBLIC_IP=203.0.113.10",
                    f"VPSAGENT_RUNTIME_TOKEN={original_secrets['VPSAGENT_RUNTIME_TOKEN']}",
                    f"VPSAGENT_SESSION_SECRET={original_secrets['VPSAGENT_SESSION_SECRET']}",
                    f"VPSAGENT_ENCRYPTION_SECRET={original_secrets['VPSAGENT_ENCRYPTION_SECRET']}",
                    f"VPSAGENT_CLAIM_TOKEN={original_secrets['VPSAGENT_CLAIM_TOKEN']}",
                    f"VPSAGENT_RUNTIME_SOCKET={vpsagent_root}/run/runtime.sock",
                    f"VPSAGENT_APPS_ROOT={vpsagent_root}/apps",
                    f"VPSAGENT_CADDY_APPS_DIR={vpsagent_root}/caddy/apps.d",
                    "VPSAGENT_CADDY_CONTAINER=vpsagent-caddy",
                ]
            )
            + "\n",
            encoding="utf-8",
        )
        os.chmod(env_file, 0o600)

        # Simulate a new checkout in ~/vpsagent with updated runtime-bridge.py marker
        home_checkout = Path(self.tmp) / "home-ubuntu" / "vpsagent"
        shutil.copytree(REPO_ROOT / "bootstrap", home_checkout / "bootstrap")
        marker = "# NEW_REVISION_MARKER_TEST_10"
        bridge_src = home_checkout / "bootstrap" / "runtime-bridge.py"
        bridge_src.write_text(
            bridge_src.read_text(encoding="utf-8") + f"\n{marker}\n",
            encoding="utf-8",
        )

        # Fake shims for chown, curl (public ip), and docker so we can run the real
        # prepare_state_and_secrets + start_core_stack functions cleanly without root.
        bin_dir = Path(self.tmp) / "bin"
        bin_dir.mkdir()
        docker_log = Path(self.tmp) / "docker-compose-call.txt"

        (bin_dir / "chown").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        os.chmod(bin_dir / "chown", 0o755)

        (bin_dir / "curl").write_text(
            "#!/usr/bin/env bash\nprintf '203.0.113.10'\n", encoding="utf-8"
        )
        os.chmod(bin_dir / "curl", 0o755)

        (bin_dir / "docker").write_text(
            f"""#!/usr/bin/env bash
if [[ "$1" == "network" && "$2" == "inspect" ]]; then
  exit 0
fi
printf 'VPSAGENT_REPO_DIR=%s\\nARGS=%s\\n' "${{VPSAGENT_REPO_DIR:-}}" "$*" >> "{docker_log}"
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "docker", 0o755)

        script = f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{home_checkout / 'bootstrap' / 'install.sh'}"
prepare_state_and_secrets
start_core_stack
"""
        proc = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"install.sh upgrade failed:\nstdout={proc.stdout}\nstderr={proc.stderr}",
        )

        # 1. .env must stay 0600, preserve all secrets, backfill VPSAGENT_CADDY_CORE_DIR,
        # and update VPSAGENT_REPO_DIR to the new ~/vpsagent checkout.
        env_mode = stat.S_IMODE(os.stat(env_file).st_mode)
        self.assertEqual(env_mode, 0o600)
        parsed: dict[str, str] = {}
        for line in env_file.read_text(encoding="utf-8").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                parsed[k] = v

        self.assertEqual(parsed["VPSAGENT_REPO_DIR"], str(home_checkout))
        self.assertEqual(
            parsed["VPSAGENT_CADDY_CORE_DIR"], str(vpsagent_root / "caddy" / "core.d")
        )
        for key, expected_val in original_secrets.items():
            self.assertEqual(parsed[key], expected_val)

        # 2. Installed runtime-bridge.py & active-source.json must point to home_checkout cleanly
        installed_bridge = (vpsagent_root / "runtime-bridge.py").read_text(
            encoding="utf-8"
        )
        self.assertIn(marker, installed_bridge)
        active_source_path = vpsagent_root / "active-source.json"
        self.assertTrue(active_source_path.is_file())
        self.assertEqual(stat.S_IMODE(os.stat(active_source_path).st_mode), 0o644)
        active_source = json.loads(active_source_path.read_text(encoding="utf-8"))
        self.assertEqual(active_source["repoDir"], str(home_checkout))

        # 3. CLI --check-update --json (with VPSAGENT_REPO_DIR unset & no --repo-dir) discovers home_checkout
        remote_dir = Path(self.tmp) / "bare-remote.git"
        git_env = {
            **os.environ,
            "GIT_AUTHOR_NAME": "Test",
            "GIT_AUTHOR_EMAIL": "test@example.com",
            "GIT_COMMITTER_NAME": "Test",
            "GIT_COMMITTER_EMAIL": "test@example.com",
        }
        subprocess.run(["git", "init", "--bare", str(remote_dir)], check=True, env=git_env)
        subprocess.run(["git", "-C", str(home_checkout), "init", "-b", "main"], check=True, env=git_env)
        (home_checkout / "package.json").write_text(
            '{"name":"vpsagent","version":"2.0.0-alpha.1"}', encoding="utf-8"
        )
        subprocess.run(["git", "-C", str(home_checkout), "add", "."], check=True, env=git_env)
        subprocess.run(["git", "-C", str(home_checkout), "commit", "-m", "init"], check=True, env=git_env)
        subprocess.run(
            ["git", "-C", str(home_checkout), "remote", "add", "origin", str(remote_dir)],
            check=True,
            env=git_env,
        )
        subprocess.run(
            ["git", "-C", str(home_checkout), "push", "-u", "origin", "main"],
            check=True,
            env=git_env,
        )
        cli_env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("VPSAGENT_REPO_DIR", "VPSAGENT_RELEASE_REPO")
        }
        cli_proc = subprocess.run(
            [
                sys.executable,
                str(REPO_ROOT / "bootstrap" / "runtime-bridge.py"),
                "--apps-root",
                str(vpsagent_root / "apps"),
                "--caddy-apps-dir",
                str(vpsagent_root / "caddy" / "apps.d"),
                "--vpsagent-root",
                str(vpsagent_root),
                "--check-update",
                "--json",
            ],
            capture_output=True,
            text=True,
            env=cli_env,
            check=False,
        )
        self.assertEqual(
            cli_proc.returncode,
            0,
            msg=f"CLI --check-update failed: stdout={cli_proc.stdout} stderr={cli_proc.stderr}",
        )
        cli_payload = json.loads(cli_proc.stdout)
        self.assertEqual(cli_payload["repoDir"], str(home_checkout))
        self.assertEqual(cli_payload["currentVersion"], "2.0.0-alpha.1")

        # 4. docker compose build and up must explicitly receive the new checkout path
        docker_call = docker_log.read_text(encoding="utf-8")
        self.assertIn(f"VPSAGENT_REPO_DIR={home_checkout}\n", docker_call)
        self.assertEqual(docker_call.count(f"VPSAGENT_REPO_DIR={home_checkout}\n"), 2)
        self.assertLess(docker_call.index("/.env build\n"), docker_call.index("/.env up -d\n"))

    def test_apt_prereq_deduplication_and_buildkit_env(self) -> None:
        bin_dir = Path(self.tmp) / "bin-dedup"
        bin_dir.mkdir()
        apt_log = Path(self.tmp) / "apt-calls.log"
        dpkg_flag = Path(self.tmp) / "dpkg-installed"
        docker_env_log = Path(self.tmp) / "docker-buildkit.log"

        (bin_dir / "apt-get").write_text(
            f"""#!/usr/bin/env bash
echo "$*" >> "{apt_log}"
if [[ "$1" == "install" && "$*" == *"ca-certificates"* ]]; then
  touch "{dpkg_flag}"
fi
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "apt-get", 0o755)

        (bin_dir / "dpkg").write_text(
            f"""#!/usr/bin/env bash
if [[ "$1" == "-s" ]]; then
  [[ -f "{dpkg_flag}" ]]
  exit $?
fi
if [[ "$1" == "--print-architecture" ]]; then
  echo "amd64"
  exit 0
fi
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "dpkg", 0o755)

        (bin_dir / "docker").write_text(
            f"""#!/usr/bin/env bash
if [[ "$1" == "network" && "$2" == "inspect" ]]; then
  exit 0
fi
printf 'DOCKER_BUILDKIT=%s\\nCOMPOSE_DOCKER_CLI_BUILD=%s\\n' "${{DOCKER_BUILDKIT:-}}" "${{COMPOSE_DOCKER_CLI_BUILD:-}}" > "{docker_env_log}"
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "docker", 0o755)

        vpsagent_root = Path(self.tmp) / "vpsagent-bk"
        vpsagent_root.mkdir(parents=True)
        (vpsagent_root / ".env").write_text("VPSAGENT_RUNTIME_TOKEN=tok\n", encoding="utf-8")
        (vpsagent_root / "docker-compose.yml").write_text("services: {}\n", encoding="utf-8")

        script = f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ensure_base_apt_prereqs
ensure_base_apt_prereqs
start_core_stack
"""
        proc = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        apt_lines = apt_log.read_text(encoding="utf-8").splitlines()
        self.assertEqual(apt_lines, ["update -y", "install -y ca-certificates curl gnupg"])
        bk_text = docker_env_log.read_text(encoding="utf-8")
        self.assertIn("DOCKER_BUILDKIT=1\n", bk_text)
        self.assertIn("COMPOSE_DOCKER_CLI_BUILD=1\n", bk_text)

    def test_ensure_docker_requires_and_installs_missing_buildx(self) -> None:
        bin_dir = Path(self.tmp) / "bin-buildx"
        bin_dir.mkdir()
        apt_log = Path(self.tmp) / "buildx-apt.log"
        buildx_flag = Path(self.tmp) / "buildx-installed"
        fail_apt_flag = Path(self.tmp) / "buildx-apt-fail"
        ubuntu_pkg_only_flag = Path(self.tmp) / "buildx-ubuntu-only"

        (bin_dir / "apt-get").write_text(
            f"""#!/usr/bin/env bash
echo "$*" >> "{apt_log}"
if [[ -f "{fail_apt_flag}" && "$1" == "install" ]]; then
  exit 1
fi
if [[ -f "{ubuntu_pkg_only_flag}" && "$1" == "install" && "$*" == *"docker-buildx-plugin"* ]]; then
  exit 100
fi
if [[ "$1" == "install" && ( "$*" == *"docker-buildx-plugin"* || "$*" == *"docker-buildx"* ) ]]; then
  touch "{buildx_flag}"
fi
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "apt-get", 0o755)

        (bin_dir / "docker").write_text(
            f"""#!/usr/bin/env bash
if [[ "$1" == "compose" && "$2" == "version" ]]; then
  exit 0
fi
if [[ "$1" == "buildx" && "$2" == "version" ]]; then
  [[ -f "{buildx_flag}" ]]
  exit $?
fi
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "docker", 0o755)

        script = f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ensure_docker
"""
        # 1. Missing buildx triggers apt-get install -y docker-buildx-plugin and succeeds
        proc_install = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc_install.returncode, 0, msg=proc_install.stderr)
        self.assertEqual(
            apt_log.read_text(encoding="utf-8").splitlines(),
            ["update -y", "install -y docker-buildx-plugin"],
        )

        # 2. Ubuntu docker.io hosts lacking docker-buildx-plugin fall back cleanly to docker-buildx
        buildx_flag.unlink()
        apt_log.unlink()
        ubuntu_pkg_only_flag.write_text("1", encoding="utf-8")
        proc_ubuntu = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc_ubuntu.returncode, 0, msg=proc_ubuntu.stderr)
        self.assertEqual(
            apt_log.read_text(encoding="utf-8").splitlines(),
            ["update -y", "install -y docker-buildx-plugin", "install -y docker-buildx"],
        )
        ubuntu_pkg_only_flag.unlink()

        # 3. When buildx is already installed, apt-get is not called again
        apt_log.unlink()
        proc_present = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc_present.returncode, 0, msg=proc_present.stderr)
        self.assertFalse(apt_log.exists())
        self.assertIn("Buildx already installed", proc_present.stdout)

        # 3. Missing buildx when apt-get install fails exits non-zero with clear error
        buildx_flag.unlink()
        fail_apt_flag.write_text("1", encoding="utf-8")
        proc_fail = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertNotEqual(proc_fail.returncode, 0)
        self.assertIn("Docker Buildx", proc_fail.stderr)

    def test_tailscale_install_configures_serve_banner_and_never_leaks_authkey(
        self,
    ) -> None:
        bin_dir = Path(self.tmp) / "bin"
        bin_dir.mkdir()
        ts_state = Path(self.tmp) / "ts-state.json"
        ts_calls = Path(self.tmp) / "ts-calls.log"
        vpsagent_root = Path(self.tmp) / "var-lib-vpsagent"
        vpsagent_root.mkdir(parents=True)
        env_file = vpsagent_root / ".env"
        env_file.write_text("VPSAGENT_CLAIM_TOKEN=claim_ts_banner_123\n", encoding="utf-8")
        os.chmod(env_file, 0o600)

        (bin_dir / "tailscale").write_text(
            f"""#!/usr/bin/env python3
import json, os, sys
state_path = {str(ts_state)!r}
calls_path = {str(ts_calls)!r}
args = sys.argv[1:]
with open(calls_path, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")

st = {{"connected": False, "serve": False}}
if os.path.exists(state_path):
    with open(state_path, "r", encoding="utf-8") as fh:
        st = json.load(fh)

if args[:1] == ["up"]:
    for arg in args[1:]:
        if arg.startswith("--auth-key=file:"):
            key_path = arg.split(":", 1)[1]
            with open(key_path, "r", encoding="utf-8") as kf:
                assert kf.read().startswith("tskey-auth-")
    st["connected"] = True
    with open(state_path, "w", encoding="utf-8") as fh:
        json.dump(st, fh)
    sys.exit(0)

if args == ["serve", "--bg", "--https=443", "http://127.0.0.1:3001"]:
    st["serve"] = True
    with open(state_path, "w", encoding="utf-8") as fh:
        json.dump(st, fh)
    sys.exit(0)

if args == ["status", "--json"]:
    if not st["connected"]:
        print(json.dumps({{"BackendState": "Stopped", "Self": {{"TailscaleIPs": []}}}}))
    else:
        print(json.dumps({{
            "BackendState": "Running",
            "Self": {{"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]}},
            "CertDomains": ["vps-node.tail99.ts.net"],
        }}))
    sys.exit(0)

if args == ["serve", "status", "--json"]:
    if st["serve"]:
        print(json.dumps({{
            "Web": {{
                "vps-node.tail99.ts.net:443": {{
                    "Handlers": {{"/": {{"Proxy": "http://127.0.0.1:3001"}}}}
                }}
            }}
        }}))
    else:
        print("{{}}")
    sys.exit(0)

sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "tailscale", 0o755)

        secret_auth_key = "tskey-auth-kInstallSecret99998888"
        script = f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
export VPSAGENT_TAILSCALE_AUTHKEY="{secret_auth_key}"
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
CLAIM_TOKEN="claim_ts_banner_123"
configure_tailscale
print_ready_banner
"""
        proc = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(
            proc.returncode,
            0,
            msg=f"configure_tailscale failed:\nstdout={proc.stdout}\nstderr={proc.stderr}",
        )
        self.assertIn(
            "https://vps-node.tail99.ts.net/#claim=claim_ts_banner_123",
            proc.stdout,
        )
        self.assertNotIn(secret_auth_key, proc.stdout)
        self.assertNotIn(secret_auth_key, proc.stderr)
        self.assertNotIn(secret_auth_key, env_file.read_text(encoding="utf-8"))
        calls_text = ts_calls.read_text(encoding="utf-8")
        self.assertIn("serve --bg --https=443 http://127.0.0.1:3001", calls_text)
        self.assertNotIn(secret_auth_key, calls_text)

    def test_tailscale_install_preserves_existing_conflicting_serve_route(
        self,
    ) -> None:
        bin_dir = Path(self.tmp) / "bin-conflict"
        bin_dir.mkdir()
        ts_calls = Path(self.tmp) / "ts-conflict-calls.log"
        vpsagent_root = Path(self.tmp) / "var-lib-vpsagent-conflict"
        vpsagent_root.mkdir(parents=True)

        (bin_dir / "tailscale").write_text(
            f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({str(ts_calls)!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")

if args == ["status", "--json"]:
    print(json.dumps({{
        "BackendState": "Running",
        "Self": {{"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]}},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }}))
    sys.exit(0)

if args == ["serve", "status", "--json"]:
    print(json.dumps({{
        "Web": {{
            "vps-node.tail99.ts.net:443": {{
                "Handlers": {{"/": {{"Proxy": "http://127.0.0.1:9000"}}}}
            }}
        }}
    }}))
    sys.exit(0)

sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "tailscale", 0o755)

        script = f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
configure_tailscale
"""
        proc = subprocess.run(
            ["bash", "-c", script],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("http://127.0.0.1:9000", proc.stdout)
        calls_text = ts_calls.read_text(encoding="utf-8")
        self.assertNotIn("serve --bg --https=443", calls_text)

    def test_tailscale_install_accepts_explicit_mcp_path_and_rejects_bare_mcp_mount(
        self,
    ) -> None:
        # Explicit /mcp -> http://127.0.0.1:3001/mcp is accepted (Tailscale strips mount prefix)
        bin_ok = Path(self.tmp) / "bin-mcp-ok"
        bin_ok.mkdir()
        (bin_ok / "tailscale").write_text(
            """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args == ["status", "--json"]:
    print(json.dumps({
        "BackendState": "Running",
        "Self": {"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({
        "Web": {
            "vps-node.tail99.ts.net:443": {
                "Handlers": {
                    "/": {"Proxy": "http://127.0.0.1:3001"},
                    "/mcp": {"Proxy": "http://127.0.0.1:3001/mcp"},
                }
            }
        }
    }))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_ok / "tailscale", 0o755)
        proc_ok = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_ok}:$PATH"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
detect_tailscale_info
printf 'SERVE=%s\\nCONFLICT=%s\\n' "$TAILSCALE_SERVE_URL" "$TAILSCALE_SERVE_CONFLICT"
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_ok.returncode, 0, msg=proc_ok.stderr)
        self.assertIn("SERVE=https://vps-node.tail99.ts.net\n", proc_ok.stdout)
        self.assertIn("CONFLICT=\n", proc_ok.stdout)

        # Bare /mcp -> http://127.0.0.1:3001 (without /mcp suffix) is flagged as a conflict
        bin_bare = Path(self.tmp) / "bin-mcp-bare"
        bin_bare.mkdir()
        (bin_bare / "tailscale").write_text(
            """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args == ["status", "--json"]:
    print(json.dumps({
        "BackendState": "Running",
        "Self": {"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({
        "Web": {
            "vps-node.tail99.ts.net:443": {
                "Handlers": {
                    "/": {"Proxy": "http://127.0.0.1:3001"},
                    "/mcp": {"Proxy": "http://127.0.0.1:3001"},
                }
            }
        }
    }))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_bare / "tailscale", 0o755)
        proc_bare = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_bare}:$PATH"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
detect_tailscale_info
printf 'SERVE=%s\\nCONFLICT=%s\\n' "$TAILSCALE_SERVE_URL" "$TAILSCALE_SERVE_CONFLICT"
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_bare.returncode, 0, msg=proc_bare.stderr)
        self.assertIn("SERVE=\n", proc_bare.stdout)
        self.assertIn("CONFLICT=/mcp -> http://127.0.0.1:3001\n", proc_bare.stdout)

    def test_tailscale_install_disables_public_funnel_and_never_prints_funnel_claim_link(
        self,
    ) -> None:
        # Case A: AllowFunnel=True is cleared by `tailscale serve --bg --https=443 http://127.0.0.1:3001`
        bin_clear = Path(self.tmp) / "bin-funnel-clear"
        bin_clear.mkdir()
        ts_state = Path(self.tmp) / "funnel-clear-state.json"
        ts_state.write_text('{"funnel": true}', encoding="utf-8")
        ts_calls = Path(self.tmp) / "funnel-clear-calls.log"
        vpsagent_root = Path(self.tmp) / "var-lib-vpsagent-funnel-clear"
        vpsagent_root.mkdir(parents=True)

        (bin_clear / "tailscale").write_text(
            f"""#!/usr/bin/env python3
import json, sys
state_path = {str(ts_state)!r}
calls_path = {str(ts_calls)!r}
args = sys.argv[1:]
with open(calls_path, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")
st = json.loads(open(state_path, "r", encoding="utf-8").read())
if args == ["status", "--json"]:
    print(json.dumps({{
        "BackendState": "Running",
        "Self": {{"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]}},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }}))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({{
        "Web": {{
            "vps-node.tail99.ts.net:443": {{
                "Handlers": {{"/": {{"Proxy": "http://127.0.0.1:3001"}}}}
            }}
        }},
        "AllowFunnel": {{"vps-node.tail99.ts.net:443": bool(st.get("funnel"))}},
    }}))
    sys.exit(0)
if args == ["serve", "--bg", "--https=443", "http://127.0.0.1:3001"]:
    st["funnel"] = False
    open(state_path, "w", encoding="utf-8").write(json.dumps(st))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_clear / "tailscale", 0o755)
        proc_clear = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_clear}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
CLAIM_TOKEN="claim_ts_funnel_clear"
configure_tailscale
print_ready_banner
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_clear.returncode, 0, msg=proc_clear.stderr)
        self.assertIn("serve --bg --https=443 http://127.0.0.1:3001", ts_calls.read_text(encoding="utf-8"))
        self.assertIn(
            "https://vps-node.tail99.ts.net/#claim=claim_ts_funnel_clear",
            proc_clear.stdout,
        )

        # Case B: If AllowFunnel stays True, never report private Serve or print claim link over public Funnel
        bin_stuck = Path(self.tmp) / "bin-funnel-stuck"
        bin_stuck.mkdir()
        (bin_stuck / "tailscale").write_text(
            """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args == ["status", "--json"]:
    print(json.dumps({
        "BackendState": "Running",
        "Self": {"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({
        "Web": {
            "vps-node.tail99.ts.net:443": {
                "Handlers": {"/": {"Proxy": "http://127.0.0.1:3001"}}
            }
        },
        "AllowFunnel": {"vps-node.tail99.ts.net:443": True},
    }))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_stuck / "tailscale", 0o755)
        proc_stuck = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_stuck}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
CLAIM_TOKEN="claim_ts_funnel_stuck"
PUBLIC_IP="203.0.113.10"
configure_tailscale
print_ready_banner
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc_stuck.returncode, 0, msg=proc_stuck.stderr)
        self.assertIn("Public Tailscale Funnel is still active", proc_stuck.stdout)
        self.assertNotIn(
            "https://vps-node.tail99.ts.net/#claim=claim_ts_funnel_stuck",
            proc_stuck.stdout,
        )
        self.assertIn("http://localhost:3002/#claim=claim_ts_funnel_stuck", proc_stuck.stdout)

    def test_tailscale_install_redacts_proxy_credentials_in_conflict_warning(
        self,
    ) -> None:
        bin_cred = Path(self.tmp) / "bin-cred-conflict"
        bin_cred.mkdir()
        (bin_cred / "tailscale").write_text(
            """#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
if args == ["status", "--json"]:
    print(json.dumps({
        "BackendState": "Running",
        "Self": {"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({
        "Web": {
            "vps-node.tail99.ts.net:443": {
                "Handlers": {
                    "/": {"Proxy": "http://alice:topsecret123@127.0.0.1:9000/ui?key=leakme#frag"}
                }
            }
        }
    }))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_cred / "tailscale", 0o755)
        proc = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_cred}:$PATH"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
configure_tailscale
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("http://[REDACTED]@127.0.0.1:9000/ui", proc.stdout)
        for secret_part in ("alice", "topsecret123", "leakme", "frag"):
            self.assertNotIn(secret_part, proc.stdout)
            self.assertNotIn(secret_part, proc.stderr)

    def test_tailscale_install_preserves_public_funnel_with_sibling_routes(
        self,
    ) -> None:
        bin_sib = Path(self.tmp) / "bin-funnel-siblings"
        bin_sib.mkdir()
        ts_calls = Path(self.tmp) / "funnel-siblings-calls.log"
        vpsagent_root = Path(self.tmp) / "var-lib-vpsagent-funnel-siblings"
        vpsagent_root.mkdir(parents=True)

        (bin_sib / "tailscale").write_text(
            f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({str(ts_calls)!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")
if args == ["status", "--json"]:
    print(json.dumps({{
        "BackendState": "Running",
        "Self": {{"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]}},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }}))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({{
        "Web": {{
            "vps-node.tail99.ts.net:443": {{
                "Handlers": {{
                    "/": {{"Proxy": "http://127.0.0.1:3001"}},
                    "/status": {{"Proxy": "http://alice:pw123@127.0.0.1:8080/status?tok=hideme"}},
                }}
            }}
        }},
        "AllowFunnel": {{"vps-node.tail99.ts.net:443": True}},
    }}))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_sib / "tailscale", 0o755)
        proc = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_sib}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
CLAIM_TOKEN="claim_ts_funnel_sib"
PUBLIC_IP="203.0.113.10"
configure_tailscale
print_ready_banner
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        calls_text = ts_calls.read_text(encoding="utf-8")
        self.assertNotIn("serve --bg --https=443", calls_text)
        self.assertIn("public Funnel sibling routes", proc.stdout)
        self.assertIn("/status -> http://[REDACTED]@127.0.0.1:8080/status", proc.stdout)
        self.assertNotIn(
            "https://vps-node.tail99.ts.net/#claim=claim_ts_funnel_sib",
            proc.stdout,
        )
        self.assertIn("http://localhost:3002/#claim=claim_ts_funnel_sib", proc.stdout)
        for secret_part in ("alice", "pw123", "hideme"):
            self.assertNotIn(secret_part, proc.stdout)
            self.assertNotIn(secret_part, proc.stderr)

    def test_tailscale_install_funnel_with_sibling_and_conflicting_mcp(
        self,
    ) -> None:
        bin_dir = Path(self.tmp) / "bin-funnel-sibling-mcp"
        bin_dir.mkdir()
        ts_calls = Path(self.tmp) / "funnel-sibling-mcp-calls.log"
        vpsagent_root = Path(self.tmp) / "var-lib-vpsagent-funnel-sibling-mcp"
        vpsagent_root.mkdir(parents=True)

        (bin_dir / "tailscale").write_text(
            f"""#!/usr/bin/env python3
import json, sys
args = sys.argv[1:]
with open({str(ts_calls)!r}, "a", encoding="utf-8") as fh:
    fh.write(" ".join(args) + "\\n")
if args == ["status", "--json"]:
    print(json.dumps({{
        "BackendState": "Running",
        "Self": {{"DNSName": "vps-node.tail99.ts.net.", "TailscaleIPs": ["100.64.0.99"]}},
        "CertDomains": ["vps-node.tail99.ts.net"],
    }}))
    sys.exit(0)
if args == ["serve", "status", "--json"]:
    print(json.dumps({{
        "Web": {{
            "vps-node.tail99.ts.net:443": {{
                "Handlers": {{
                    "/status": {{"Proxy": "http://127.0.0.1:8080/status"}},
                    "/mcp": {{"Proxy": "http://bob:pw999@127.0.0.1:9000/mcp?key=hideme"}},
                }}
            }}
        }},
        "AllowFunnel": {{"vps-node.tail99.ts.net:443": True}},
    }}))
    sys.exit(0)
sys.exit(0)
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "tailscale", 0o755)
        proc = subprocess.run(
            [
                "bash",
                "-c",
                f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_ROOT="{vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
ARG_TAILSCALE="true"
CLAIM_TOKEN="claim_ts_funnel_sib_mcp"
PUBLIC_IP="203.0.113.10"
configure_tailscale
print_ready_banner
""",
            ],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        calls_text = ts_calls.read_text(encoding="utf-8")
        self.assertNotIn("serve --bg --https=443", calls_text)
        self.assertIn(
            "public Funnel sibling routes (/status -> http://127.0.0.1:8080/status)",
            proc.stdout,
        )
        self.assertIn(
            "removed /mcp route (/mcp -> http://[REDACTED]@127.0.0.1:9000/mcp)",
            proc.stdout,
        )
        self.assertIn("even inside your tailnet", proc.stdout)
        self.assertNotIn(
            "https://vps-node.tail99.ts.net/#claim=claim_ts_funnel_sib_mcp",
            proc.stdout,
        )
        self.assertIn("http://localhost:3002/#claim=claim_ts_funnel_sib_mcp", proc.stdout)
        for secret_part in ("bob", "pw999", "hideme"):
            self.assertNotIn(secret_part, proc.stdout)
            self.assertNotIn(secret_part, proc.stderr)


class TestInstallScriptSwap(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vpsagent-swap-test-"))
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()
        self.swap_state = self.tmp / "swap-active"
        self.swapfile = self.tmp / "swapfile"
        self.fstab = self.tmp / "fstab"
        self.fstab.write_text("UUID=abc / ext4 defaults 0 1\n", encoding="utf-8")
        self.sysctl = self.tmp / "99-vpsagent-swap.conf"
        self.meminfo = self.tmp / "meminfo"

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _stub(self, name: str, body: str) -> None:
        path = self.bin_dir / name
        path.write_text(f"#!/usr/bin/env bash\n{body}\n", encoding="utf-8")
        os.chmod(path, 0o755)

    def _run(self, mem_kb: int, *, free_mb: int = 20000, swapon_fails: bool = False,
             extra_env: str = "") -> subprocess.CompletedProcess[str]:
        self.meminfo.write_text(f"MemTotal:       {mem_kb} kB\n", encoding="utf-8")
        self._stub(
            "swapon",
            f"""if [[ "$1" == "--show" ]]; then cat "{self.swap_state}" 2>/dev/null; exit 0; fi
{"exit 1" if swapon_fails else f'echo "$1 file 2G 0B -2" > "{self.swap_state}"'}""",
        )
        self._stub("mkswap", "exit 0")
        self._stub("fallocate", 'touch "$3"')
        self._stub("sysctl", "exit 0")
        self._stub(
            "df",
            f'printf "Filesystem 1M-blocks Used Available Capacity Mounted\\n/dev/vda1 25000 5000 {free_mb} 20% /\\n"',
        )
        script = f"""
set -euo pipefail
export PATH="{self.bin_dir}:$PATH"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
export VPSAGENT_SWAPFILE="{self.swapfile}"
export VPSAGENT_MEMINFO_PATH="{self.meminfo}"
export VPSAGENT_FSTAB_PATH="{self.fstab}"
export VPSAGENT_SWAP_SYSCTL_PATH="{self.sysctl}"
{extra_env}
source "{INSTALL_SH}"
ensure_swap
"""
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)

    def test_small_server_gets_swap_once_and_persisted(self) -> None:
        proc = self._run(1 * 1024 * 1024)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("Adding 2048 MB swap file", proc.stdout)
        self.assertTrue(self.swapfile.exists())
        self.assertEqual(stat.S_IMODE(os.stat(self.swapfile).st_mode), 0o600)
        self.assertIn(f"{self.swapfile} none swap sw 0 0", self.fstab.read_text(encoding="utf-8"))
        self.assertEqual(self.sysctl.read_text(encoding="utf-8"), "vm.swappiness=10\n")

        again = self._run(1 * 1024 * 1024)
        self.assertEqual(again.returncode, 0, msg=again.stderr)
        self.assertIn("Swap already configured", again.stdout)
        self.assertEqual(self.fstab.read_text(encoding="utf-8").count("swap sw"), 1)

    def test_fstab_without_trailing_newline_is_not_corrupted(self) -> None:
        self.fstab.write_text(
            "UUID=abc / ext4 defaults 0 1\nUUID=def /boot ext4 defaults 0 2", encoding="utf-8"
        )
        proc = self._run(1 * 1024 * 1024)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertEqual(
            self.fstab.read_text(encoding="utf-8").splitlines(),
            [
                "UUID=abc / ext4 defaults 0 1",
                "UUID=def /boot ext4 defaults 0 2",
                f"{self.swapfile} none swap sw 0 0",
            ],
        )

    def test_skips_large_servers_low_disk_and_opt_out(self) -> None:
        big = self._run(8 * 1024 * 1024)
        self.assertIn("swap not needed", big.stdout)
        low_disk = self._run(3 * 1024 * 1024, free_mb=1500)
        self.assertIn("not enough free disk space", low_disk.stdout)
        opt_out = self._run(1 * 1024 * 1024, extra_env="export VPSAGENT_SKIP_SWAP=true")
        self.assertIn("Skipping swap setup", opt_out.stdout)
        for proc in (big, low_disk, opt_out):
            self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertFalse(self.swapfile.exists())
        self.assertFalse(self.sysctl.exists())

    def test_container_vps_without_swap_support_continues_cleanly(self) -> None:
        proc = self._run(1 * 1024 * 1024, swapon_fails=True)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn("does not allow swap files", proc.stdout)
        self.assertFalse(self.swapfile.exists())
        self.assertNotIn("swap sw", self.fstab.read_text(encoding="utf-8"))


class TestInstallScriptHostAdminSwitch(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-install-host-admin-")
        self.bin_dir = Path(self.tmp) / "bin"
        self.bin_dir.mkdir()
        (self.bin_dir / "chown").write_text("#!/usr/bin/env bash\nexit 0\n", encoding="utf-8")
        os.chmod(self.bin_dir / "chown", 0o755)
        (self.bin_dir / "curl").write_text(
            "#!/usr/bin/env bash\nprintf '203.0.113.10'\n", encoding="utf-8"
        )
        os.chmod(self.bin_dir / "curl", 0o755)
        self.vpsagent_root = Path(self.tmp) / "var-lib-vpsagent"
        self.vpsagent_root.mkdir(parents=True)

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def _run_prepare(self, cli_args: list[str]) -> subprocess.CompletedProcess[str]:
        quoted = " ".join(f'"{a}"' for a in cli_args)
        script = f"""
set -euo pipefail
export PATH="{self.bin_dir}:$PATH"
export VPSAGENT_ROOT="{self.vpsagent_root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
parse_args {quoted}
prepare_state_and_secrets
"""
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)

    def _read_env(self) -> dict[str, str]:
        env_file = self.vpsagent_root / ".env"
        self.assertEqual(stat.S_IMODE(os.stat(env_file).st_mode), 0o600)
        parsed: dict[str, str] = {}
        for line in env_file.read_text(encoding="utf-8").splitlines():
            if "=" in line:
                k, v = line.split("=", 1)
                parsed[k] = v
        return parsed

    def test_fresh_install_defaults_off_and_flags_toggle_and_preserve(self) -> None:
        # 1. Fresh install without flag defaults to false
        p1 = self._run_prepare([])
        self.assertEqual(p1.returncode, 0, msg=p1.stderr)
        env1 = self._read_env()
        self.assertEqual(env1["VPSAGENT_ENABLE_HOST_ADMIN"], "false")

        # 2. Turning it on with --enable-host-admin flips it to true and preserves secrets
        p2 = self._run_prepare(["--enable-host-admin"])
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        env2 = self._read_env()
        self.assertEqual(env2["VPSAGENT_ENABLE_HOST_ADMIN"], "true")
        self.assertEqual(env2["VPSAGENT_RUNTIME_TOKEN"], env1["VPSAGENT_RUNTIME_TOKEN"])

        # 3. Re-running without flags preserves the owner's "true" choice
        p3 = self._run_prepare([])
        self.assertEqual(p3.returncode, 0, msg=p3.stderr)
        env3 = self._read_env()
        self.assertEqual(env3["VPSAGENT_ENABLE_HOST_ADMIN"], "true")

        # 4. Turning it off with --disable-host-admin flips it back to false
        p4 = self._run_prepare(["--disable-host-admin"])
        self.assertEqual(p4.returncode, 0, msg=p4.stderr)
        env4 = self._read_env()
        self.assertEqual(env4["VPSAGENT_ENABLE_HOST_ADMIN"], "false")

        # 5. Re-running without flags preserves "false"
        p5 = self._run_prepare([])
        self.assertEqual(p5.returncode, 0, msg=p5.stderr)
        self.assertEqual(self._read_env()["VPSAGENT_ENABLE_HOST_ADMIN"], "false")

    def test_rerun_preserves_live_00_default_app_route(self) -> None:
        route = self.vpsagent_root / "caddy" / "apps.d" / "00-default.caddy"
        p1 = self._run_prepare([])
        self.assertEqual(p1.returncode, 0, msg=p1.stderr)
        self.assertTrue(route.is_file())

        live = "default.example.com {\n\treverse_proxy vpsagent-app-00-default:8080\n}\n"
        route.write_text(live, encoding="utf-8")

        # A plain rerun (the upgrade path) must keep the app's live route.
        p2 = self._run_prepare([])
        self.assertEqual(p2.returncode, 0, msg=p2.stderr)
        self.assertEqual(route.read_text(encoding="utf-8"), live)

        # --force still resets it to the shipped placeholder.
        p3 = self._run_prepare(["--force"])
        self.assertEqual(p3.returncode, 0, msg=p3.stderr)
        self.assertNotIn("reverse_proxy", route.read_text(encoding="utf-8"))

    def test_upgrade_from_legacy_env_without_key_defaults_off_and_rejects_conflicting_flags(
        self,
    ) -> None:
        env_file = self.vpsagent_root / ".env"
        env_file.write_text(
            "VPSAGENT_RUNTIME_TOKEN=legacy_token_1111222233334444\n"
            "VPSAGENT_CLAIM_TOKEN=legacy_claim_1234\n",
            encoding="utf-8",
        )
        os.chmod(env_file, 0o600)

        p = self._run_prepare([])
        self.assertEqual(p.returncode, 0, msg=p.stderr)
        self.assertEqual(self._read_env()["VPSAGENT_ENABLE_HOST_ADMIN"], "false")

        conflict = self._run_prepare(["--enable-host-admin", "--disable-host-admin"])
        self.assertNotEqual(conflict.returncode, 0)
        self.assertIn("cannot use --enable-host-admin and --disable-host-admin together", conflict.stderr)


class TestInstallScriptSupportedSystems(unittest.TestCase):
    TESTED: ClassVar[dict[str, str]] = {
        "ubuntu-22.04": "jammy",
        "ubuntu-24.04": "noble",
        "ubuntu-26.04": "resolute",
        "debian-12": "bookworm",
        "debian-13": "trixie",
    }

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vpsagent-install-os-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.bin_dir = self.tmp / "bin"
        self.bin_dir.mkdir()
        self.calls = self.tmp / "calls.log"
        self.calls.touch()

    def _stub(self, name: str, body: str = "") -> None:
        path = self.bin_dir / name
        path.write_text(
            f"#!/bin/bash\nprintf '%s\\n' \"{name} $*\" >> \"{self.calls}\"\n{body}\n", encoding="utf-8"
        )
        os.chmod(path, 0o755)

    def _run(self, body: str, os_release: str, path: str | None = None) -> subprocess.CompletedProcess[str]:
        release = self.tmp / "os-release"
        release.write_text(os_release, encoding="utf-8")
        script = f"""
set -euo pipefail
export PATH="{path or f'{self.bin_dir}:{os.environ["PATH"]}'}"
export VPSAGENT_OS_RELEASE_PATH="{release}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
{body}
"""
        return subprocess.run(["/bin/bash", "-c", script], capture_output=True, text=True, check=False)

    @staticmethod
    def _release(system: str, codename: str) -> str:
        os_id, _, version = system.partition("-")
        lines = [f'PRETTY_NAME="{system} pretty"', f"ID={os_id}"]
        if version:
            lines.append(f'VERSION_ID="{version}"')
        if codename:
            lines.append(f"VERSION_CODENAME={codename}")
        return "\n".join(lines) + "\n"

    def test_every_tested_system_is_accepted_without_a_note(self) -> None:
        for system, codename in self.TESTED.items():
            with self.subTest(system):
                proc = self._run(
                    'require_supported_os; echo "${OS_ID} ${OS_CODENAME}"',
                    self._release(system, codename),
                )
                self.assertEqual(proc.returncode, 0, msg=proc.stderr)
                self.assertIn(f"{system.partition('-')[0]} {codename}\n", proc.stdout)
                self.assertNotIn("not tested", proc.stdout)

    def test_other_versions_get_a_note_and_other_systems_are_refused(self) -> None:
        for system, codename in (("ubuntu-25.10", "questing"), ("debian-14", "forky")):
            with self.subTest(system):
                proc = self._run("require_supported_os", self._release(system, codename))
                self.assertEqual(proc.returncode, 0, msg=proc.stderr)
                self.assertIn("not tested", proc.stdout)
        for system, codename in (
            ("debian-11", "bullseye"),
            ("debian", "forky"),  # Debian testing has no number.
            ("fedora-43", ""),
            ("rocky-10.1", ""),
            ("linuxmint-22", "wilma"),
        ):
            with self.subTest(system):
                proc = self._run("require_supported_os; echo WENT-ON", self._release(system, codename))
                self.assertNotEqual(proc.returncode, 0)
                self.assertNotIn("WENT-ON", proc.stdout)
                self.assertIn(f"{system} pretty", proc.stderr)
                self.assertIn("Debian 12 or 13", proc.stderr)
        self.assertEqual(self.calls.read_text(encoding="utf-8"), "")

    def test_64_bit_intel_amd_and_arm_are_accepted_and_other_chips_are_refused(self) -> None:
        release = self._release("debian-13", "trixie")
        for chip, accepted in (("amd64", True), ("arm64", True), ("armhf", False), ("i386", False), ("riscv64", False)):
            with self.subTest(chip):
                self._stub("dpkg", f"echo {chip}")
                proc = self._run("require_supported_os; echo WENT-ON", release)
                self.assertEqual("WENT-ON" in proc.stdout, accepted, msg=proc.stderr)
                self.assertIn(chip, proc.stdout if accepted else proc.stderr)

    def test_docker_and_tailscale_come_from_the_folder_of_the_system(self) -> None:
        install_text = INSTALL_SH.read_text(encoding="utf-8")
        self.assertNotIn("linux/ubuntu", install_text)
        self.assertNotIn("stable/ubuntu", install_text)
        # Never write to this computer's own /etc: only follow the downloads.
        self._stub("install")
        self._stub("systemctl")
        self._stub("dpkg", "echo arm64")
        self._stub("curl", "exit 22")
        for system, codename in self.TESTED.items():
            os_id = system.partition("-")[0]
            for step, expected in (
                ("ensure_docker", f"https://download.docker.com/linux/{os_id}/gpg"),
                ("ensure_tailscale", f"https://pkgs.tailscale.com/stable/{os_id}/{codename}.noarmor.gpg"),
            ):
                with self.subTest(system=system, step=step):
                    self.calls.write_text("", encoding="utf-8")
                    proc = self._run(
                        "command() { return 1; }\nARG_TAILSCALE=true\nAPT_BASE_DEPS_READY=true\n"
                        f"require_supported_os\n{step}",
                        self._release(system, codename),
                    )
                    self.assertEqual(proc.returncode, 22, msg=proc.stderr)
                    curls = [c for c in self.calls.read_text(encoding="utf-8").splitlines() if c.startswith("curl ")]
                    self.assertEqual(len(curls), 1)
                    self.assertIn(expected, curls[0])

    def test_the_firewall_tool_is_installed_when_only_that_is_missing(self) -> None:
        # Debian's own server images have everything except ufw.
        for name in ("git", "python3", "curl", "openssl", "apt-get"):
            self._stub(name)
        ensure = f'PATH="{self.bin_dir}"\nensure_packages'
        proc = self._run(ensure, "")
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        calls = self.calls.read_text(encoding="utf-8").splitlines()
        self.assertEqual(calls[0], "apt-get update -y")
        self.assertIn(" ufw", calls[1])

        self._stub("ufw")
        self.calls.write_text("", encoding="utf-8")
        proc = self._run(ensure, "")
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertEqual(self.calls.read_text(encoding="utf-8"), "")

    def test_system_tools_are_found_with_the_path_of_a_normal_user(self) -> None:
        proc = self._run('echo "${PATH}"', "", path="/usr/local/bin:/usr/bin:/bin")
        self.assertEqual(proc.stdout.strip(), "/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin")

    def test_the_lists_of_systems_agree(self) -> None:
        workflow = (REPO_ROOT / ".github/workflows/fresh-servers.yml").read_text(encoding="utf-8")
        runner = (REPO_ROOT / "scripts/fresh-servers/run.sh").read_text(encoding="utf-8")
        for system, codename in self.TESTED.items():
            self.assertIn(f"          - {system}\n", workflow)
            self.assertIn(f"  {system}) CODENAME={codename} ;;\n", runner)
        self.assertEqual(workflow.count("          - ubuntu-") + workflow.count("          - debian-"), len(self.TESTED))
        for path in ("README.md", "docs/01-getting-started.md"):
            text = (REPO_ROOT / path).read_text(encoding="utf-8")
            self.assertIn("Ubuntu 22.04, 24.04 or 26.04", text, msg=path)
            self.assertIn("Debian 12 or 13", text, msg=path)


class TestInstallScriptBusyPort(unittest.TestCase):
    BUSY = "failed to bind host port 0.0.0.0:443/tcp: address already in use"

    def _start(self, fails: str, problem: str) -> tuple[subprocess.CompletedProcess[str], list[str]]:
        """Starts VPSAgent while Docker Compose cannot do the step `fails` because of `problem`."""
        with tempfile.TemporaryDirectory() as folder:
            tmp = Path(folder)
            script = f"""
set -euo pipefail
export VPSAGENT_ROOT="{tmp}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
docker() {{
  local all="$*"
  case "$1" in
    compose) echo "${{all##*/.env }}" >> "{tmp}/calls"; [[ "$all" != *" {fails}" ]] ;;
    inspect) echo "{problem}" ;;
  esac
}}
ss() {{ echo "LISTEN nginx"; }}
reconnect_caddy_app_networks() {{ echo reconnect >> "{tmp}/calls"; }}
start_core_stack
"""
            res = subprocess.run(["/bin/bash", "-c", script], capture_output=True, text=True, check=False)
            return res, (tmp / "calls").read_text(encoding="utf-8").splitlines()

    def test_a_busy_port_names_the_program_and_keeps_the_apps_connected(self) -> None:
        res, calls = self._start("up -d", self.BUSY)
        self.assertEqual(res.returncode, 1)
        self.assertEqual(calls, ["build", "up -d", "reconnect"])
        self.assertIn("LISTEN nginx", res.stderr)
        self.assertIn("another program on this server uses a port", res.stderr)

    def test_other_problems_do_not_blame_a_port(self) -> None:
        res, calls = self._start("up -d", "no space left on device")
        self.assertEqual(res.returncode, 1)
        self.assertEqual(calls, ["build", "up -d", "reconnect"])
        self.assertIn("could not start", res.stderr)
        self.assertNotIn("another program", res.stderr)
        # An old message about a port says nothing about a failed build.
        res, calls = self._start("build", self.BUSY)
        self.assertNotEqual(res.returncode, 0)
        self.assertEqual(calls, ["build"])
        self.assertNotIn("another program", res.stderr)


class TestInstallScriptAptCleanupAndResourceLimits(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-install-cleanup-")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_cleanup_apt_cache_and_main_invocation(self) -> None:
        bin_dir = Path(self.tmp) / "bin"
        bin_dir.mkdir()
        apt_log = Path(self.tmp) / "apt-calls.log"
        lists_dir = Path(self.tmp) / "apt-lists"
        lists_dir.mkdir()
        (lists_dir / "archive.ubuntu.com_Packages").write_text("pkgdata", encoding="utf-8")
        (lists_dir / "partial").mkdir()
        (lists_dir / "partial" / "tmp").write_text("part", encoding="utf-8")

        (bin_dir / "apt-get").write_text(
            f'#!/usr/bin/env bash\necho "$*" >> "{apt_log}"\nexit 0\n',
            encoding="utf-8",
        )
        os.chmod(bin_dir / "apt-get", 0o755)

        script = f"""
set -euo pipefail
export PATH="{bin_dir}:$PATH"
export VPSAGENT_APT_LISTS_DIR="{lists_dir}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
cleanup_apt_cache
"""
        proc = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertEqual(apt_log.read_text(encoding="utf-8").splitlines(), ["clean"])
        self.assertEqual(list(lists_dir.iterdir()), [])

        install_text = INSTALL_SH.read_text(encoding="utf-8")
        self.assertIn("cleanup_apt_cache", install_text)
        main_section = install_text.split("main() {", 1)[1]
        self.assertLess(
            main_section.index("ensure_tailscale"),
            main_section.index("cleanup_apt_cache"),
        )
        self.assertLess(
            main_section.index("cleanup_apt_cache"),
            main_section.index("ensure_swap"),
        )


class TestInstallScriptCaddyNetworkReconnect(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-install-caddy-net-")

    def tearDown(self) -> None:
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_start_core_stack_reattaches_routed_app_networks_after_compose_up(self) -> None:
        root = Path(self.tmp) / "root"
        apps_dir = Path(self.tmp) / "custom-apps.d"
        apps_dir.mkdir(parents=True)
        root.mkdir()
        (root / ".env").write_text(
            f"VPSAGENT_CADDY_APPS_DIR={apps_dir.as_posix()}\nVPSAGENT_CADDY_CONTAINER=my-caddy\n",
            encoding="utf-8",
        )
        for slug in ("shop", "blog", "paused-app", "flaky"):
            (apps_dir / f"{slug}.caddy").write_text(
                f"# Managed by VPSAgent Runtime Bridge for app: {slug}\n"
                f"{slug}.example.com {{\n\treverse_proxy vpsagent-app-{slug}:8080\n}}\n",
                encoding="utf-8",
            )
        (apps_dir / "00-default.caddy").write_text(
            "# Managed by VPSAgent Host Runtime Bridge.\n", encoding="utf-8"
        )

        bin_dir = Path(self.tmp) / "bin"
        bin_dir.mkdir()
        docker_log = Path(self.tmp) / "docker.log"
        (bin_dir / "docker").write_text(
            f"""#!/usr/bin/env bash
echo "$*" >> "{docker_log.as_posix()}"
if [[ "$1" == "network" && "$2" == "connect" ]]; then
  case "$3" in
    vpsagent-blog_app_net) echo "Error response from daemon: endpoint with name $4 already exists in network $3" >&2; exit 1 ;;
    vpsagent-paused-app_app_net) echo "Error response from daemon: network $3 not found" >&2; exit 1 ;;
    vpsagent-flaky_app_net) echo "Error response from daemon: daemon busy" >&2; exit 1 ;;
  esac
fi
exit 0
""",
            encoding="utf-8",
        )
        os.chmod(bin_dir / "docker", 0o755)

        script = f"""
set -euo pipefail
export PATH="{bin_dir.as_posix()}:$PATH"
export VPSAGENT_ROOT="{root.as_posix()}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH.as_posix()}"
start_core_stack
"""
        proc = subprocess.run(["bash", "-c", script], capture_output=True, text=True, check=False)
        self.assertEqual(proc.returncode, 0, msg=f"stdout={proc.stdout}\nstderr={proc.stderr}")

        calls = docker_log.read_text(encoding="utf-8").splitlines()
        compose_idx = next(i for i, c in enumerate(calls) if c.startswith("compose ") and c.endswith("/.env up -d"))
        connect_calls = [c for c in calls if c.startswith("network connect")]
        self.assertEqual(
            connect_calls,
            [
                f"network connect vpsagent-{slug}_app_net my-caddy"
                for slug in ("blog", "flaky", "paused-app", "shop")
            ],
        )
        self.assertTrue(all(calls.index(c) > compose_idx for c in connect_calls))
        self.assertIn("Re-attached Caddy to app network vpsagent-shop_app_net.", proc.stdout)
        self.assertIn("Skipped app network vpsagent-paused-app_app_net (app is not running).", proc.stdout)
        self.assertIn("Warning: could not re-attach Caddy to vpsagent-flaky_app_net", proc.stdout)
        self.assertNotIn("vpsagent-blog_app_net", proc.stdout)


JOIN_ORIGIN = "https://main.example.com"
JOIN_SECRET = "A1B2-C3D4-E5F6-A7B8-C9D0-E1F2-A3B4-C5D6-E7F8-A9B0"
CLAIM_SECRET = "claimsecret00112233445566778899aabbcc"


def make_join_code(**overrides: object) -> str:
    payload: dict[str, object] = {
        "v": 1, "o": JOIN_ORIGIN, "i": "inv_0123456789abcdef0123", "c": JOIN_SECRET,
    }
    payload.update(overrides)
    raw = json.dumps(payload, separators=(",", ":")).encode("utf-8")
    return "vpsjoin_" + base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


class FakeCore:
    """Loopback stand-in for the core's setup listener."""

    def __init__(self) -> None:
        self.session: dict[str, object] = {"claimed": False}
        self.health_failures = 0
        self.join_reply: tuple[int, object] = (200, {"checkCode": "4821-7730", "mainServer": JOIN_ORIGIN})
        # Replies are used in order; the last one repeats.
        self.status_replies: list[tuple[int, object]] = [(200, {"state": "connected"})]
        self.link_states: list[str] = ["connected"]
        self.link_states_after_join: list[str] | None = None
        self.managed_after_status: str | None = None
        self.requests: list[tuple[str, str, object]] = []
        core = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *_args: object) -> None:
                pass

            def _reply(self, status: int, body: object) -> None:
                raw = body.encode() if isinstance(body, str) else json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def do_GET(self) -> None:
                core.requests.append(("GET", self.path, None))
                if self.path == "/api/health":
                    if core.health_failures > 0:
                        core.health_failures -= 1
                        self._reply(503, {"error": "starting"})
                    else:
                        self._reply(200, {"ok": True})
                elif self.path == "/api/auth/session":
                    self._reply(200, core.session)
                elif self.path == "/api/setup/link":
                    states = core.link_states
                    state = states.pop(0) if len(states) > 1 else states[0]
                    if state == "not_linked":
                        core.session = {"claimed": core.session["claimed"], "managedBy": None}
                    self._reply(200, {"state": state})
                else:
                    self._reply(404, {"error": "not found"})

            def do_POST(self) -> None:
                assert self.headers["Content-Type"] == "application/json"
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                core.requests.append(("POST", self.path, body))
                if self.path == "/api/setup/join":
                    if core.link_states_after_join:
                        core.link_states = core.link_states_after_join
                    self._reply(*core.join_reply)
                elif self.path == "/api/setup/join/status":
                    if core.managed_after_status:
                        core.session = {"claimed": False, "managedBy": {"origin": core.managed_after_status}}
                    replies = core.status_replies
                    self._reply(*(replies.pop(0) if len(replies) > 1 else replies[0]))
                else:
                    self._reply(404, {"error": "not found"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.url = f"http://127.0.0.1:{self.server.server_address[1]}"
        self.thread = threading.Thread(target=self.server.serve_forever, args=(0.05,), daemon=True)
        self.thread.start()

    def posts(self, path: str) -> list[object]:
        return [body for method, p, body in self.requests if method == "POST" and p == path]

    def close(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join()


class TestInstallScriptJoin(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.mkdtemp(prefix="vpsagent-install-join-")
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.root = Path(self.tmp) / "root"
        self.root.mkdir()
        self.bin_dir = Path(self.tmp) / "bin"
        self.bin_dir.mkdir()
        self.calls = Path(self.tmp) / "calls.log"
        self.calls.touch()
        # Real curl and python3, with every command line and environment recorded.
        for name in ("curl", "python3"):
            self._stub(name, f'exec "{shutil.which(name)}" "$@"', log_env=True)
        self._stub("tailscale", f'cat "{self.tmp}/tailscale.json" 2>/dev/null || true')
        self._stub("ufw", "exit 0")
        self.core = FakeCore()
        self.addCleanup(self.core.close)
        self.code = make_join_code()

    def _stub(self, name: str, body: str, *, log_env: bool = False) -> None:
        env_line = f'/usr/bin/env >> "{self.calls}"\n' if log_env else ""
        path = self.bin_dir / name
        path.write_text(
            f"#!/bin/bash\nprintf '%s\\n' \"{name} $*\" >> \"{self.calls}\"\n{env_line}{body}\n",
            encoding="utf-8",
        )
        os.chmod(path, 0o755)

    def _tailscale(self, state: str, dns: str = "", peers: tuple[str, ...] = ()) -> None:
        (Path(self.tmp) / "tailscale.json").write_text(
            json.dumps({
                "BackendState": state,
                "Self": {"DNSName": dns},
                "Peer": {str(i): {"DNSName": p} for i, p in enumerate(peers)},
            }),
            encoding="utf-8",
        )

    def _run(self, body: str, *, env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        script = f"""
set -euo pipefail
export PATH="{self.bin_dir}:$PATH"
export VPSAGENT_ROOT="{self.root}"
export VPSAGENT_INSTALL_LIBRARY_ONLY=true
source "{INSTALL_SH}"
SETUP_BASE_URL="{self.core.url}"
CORE_HEALTH_WAIT_SECONDS=5
JOIN_POLL_SECONDS=0.05
JOIN_WAIT_SECONDS=20
LINK_WAIT_SECONDS=20
CLAIM_TOKEN="{CLAIM_SECRET}"
{body}
"""
        clean_env = {k: os.environ[k] for k in ("PATH", "HOME", "LANG") if k in os.environ}
        return subprocess.run(
            ["bash", "-c", script], capture_output=True, text=True, check=False,
            env={**clean_env, **(env or {})}, timeout=60,
        )

    def _join(self, body: str = "finish_install", *, code: str | None = None, extra: str = "",
              env: dict[str, str] | None = None) -> subprocess.CompletedProcess[str]:
        proc = self._run(
            f"parse_args --join '{code or self.code}' {extra}\nvalidate_join_options\n{body}", env=env
        )
        self._assert_no_secrets(proc, code or self.code)
        return proc

    def _assert_no_secrets(self, proc: subprocess.CompletedProcess[str], code: str) -> None:
        recorded = self.calls.read_text(encoding="utf-8")
        for secret in (code, JOIN_SECRET, CLAIM_SECRET):
            self.assertNotIn(secret, proc.stdout)
            self.assertNotIn(secret, proc.stderr)
            # Not assertNotIn: a failure must not dump the recorded environment into CI logs.
            self.assertFalse(secret in recorded, "a secret reached a command line or environment")

    # --- join code checks -------------------------------------------------

    def test_good_codes_are_accepted_and_origin_is_normalized(self) -> None:
        for origin, expected in (
            (JOIN_ORIGIN, JOIN_ORIGIN),
            ("https://Main.Example.com:443/", JOIN_ORIGIN),
            ("https://main.example.com:8443", "https://main.example.com:8443"),
            ("https://hub.tail99.ts.net", "https://hub.tail99.ts.net"),
            ("https://203.0.113.9", "https://203.0.113.9"),
            ("https://[2001:db8::1]", "https://[2001:db8::1]"),
        ):
            with self.subTest(origin=origin):
                proc = self._join('printf "ORIGIN=%s\\n" "$JOIN_ORIGIN"', code=make_join_code(o=origin))
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertIn(f"ORIGIN={expected}\n", proc.stdout)
        self.assertEqual(self.core.requests, [])

    def test_bad_codes_fail_clearly_before_any_change(self) -> None:
        good = self.code
        cases = {
            "should start with vpsjoin_": ["hello-this-is-wrong", good[len("vpsjoin_"):]],
            "incomplete or damaged": [
                good[:-1], good[:-20], good[:20], "vpsjoin_%%%%", good + "=",
                "vpsjoin_W10", make_join_code(v=True), make_join_code(v="1"), make_join_code(o=5),
                make_join_code(i="short"), make_join_code(i="bad id with spaces"),
                make_join_code(c="tiny"), make_join_code(c="x" * 129), make_join_code(c='"quote"-1234567890'),
            ],
            "newer version of VPSAgent": [make_join_code(v=2)],
            "usable https:// address": [
                make_join_code(o=o) for o in (
                    "http://main.example.com", "https://user:pw@main.example.com",
                    "https://main.example.com/path", "https://main.example.com?x=1",
                    "https://main.example.com#x", "https://localhost", "https://app.localhost",
                    "https://127.0.0.1", "https://127.1", "https://0.0.0.0", "https://[::1]",
                    "https://[::ffff:127.0.0.1]", "https://169.254.169.254", "https://intranet",
                    "https://main.example.com:0", "https://main.example.com:99999",
                    "https://main.example.com\n", "https://", "",
                )
            ],
        }
        for expected, codes in cases.items():
            for code in codes:
                with self.subTest(expected=expected, code=code):
                    proc = self._join("echo REACHED", code=code)
                    self.assertEqual(proc.returncode, 1)
                    self.assertIn(expected, proc.stderr)
                    self.assertNotIn("REACHED", proc.stdout)
        proc = self._run("parse_args --join vpsjoin_\nvalidate_join_options")
        self.assertIn("incomplete or damaged", proc.stderr)
        self.assertEqual(self.core.requests, [])

    def test_option_mistakes_are_explained_without_echoing_the_code(self) -> None:
        for args, expected in (
            ("--join", "--join needs the join code"),
            ("--join --tailscale", "--join needs the join code"),
            (f"--join '{self.code[:40]}' '{self.code[40:]}'", "unexpected extra word"),
            (f"'{self.code}'", "unexpected extra word"),
            (f"--join '{self.code}' --domain vps.example.com", "--join and --domain cannot be used together"),
        ):
            with self.subTest(expected=expected, args=args[:12]):
                proc = self._run(f"parse_args {args}\nvalidate_join_options\necho REACHED")
                self.assertEqual(proc.returncode, 1)
                self.assertIn(expected, proc.stderr)
                self.assertNotIn("REACHED", proc.stdout)
                self.assertNotIn(self.code[40:], proc.stdout + proc.stderr)
        proc = self._run("parse_args --bogus")
        self.assertIn("Unknown option: --bogus", proc.stderr)

    def test_env_var_code_works_and_is_not_inherited_by_child_processes(self) -> None:
        proc = self._run(
            "parse_args\nvalidate_join_options\nfinish_install",
            env={"VPSAGENT_JOIN_CODE": f" {self.code}\n", "ARG_JOIN_CODE": "exported"},
        )
        self._assert_no_secrets(proc, self.code)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(self.core.posts("/api/setup/join")[0]["joinCode"], self.code)

    # --- join, wait, finish -----------------------------------------------

    def test_join_waits_for_health_shows_check_code_and_finishes(self) -> None:
        self.core.health_failures = 1
        self.core.status_replies = [
            (200, {"state": "waiting"}), (503, "not json"), (200, {"state": "waiting"}),
            (200, {"state": "connected"}),
        ]
        proc = self._join()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(
            self.core.posts("/api/setup/join"), [{"claimToken": CLAIM_SECRET, "joinCode": self.code}]
        )
        self.assertEqual(self.core.posts("/api/setup/join/status"), [{"claimToken": CLAIM_SECRET}] * 4)
        self.assertIn("Check code:   4821-7730", proc.stdout)
        self.assertIn("click Codes match", proc.stdout)
        self.assertEqual(proc.stdout.count("Waiting for you to click"), 1)
        self.assertIn(f"This server is now managed from {JOIN_ORIGIN}", proc.stdout)
        self.assertIn("ssh -L 3002:127.0.0.1:3002", proc.stdout)
        self.assertIn(f"sudo grep '^VPSAGENT_CLAIM_TOKEN=' {self.root}/.env", proc.stdout)
        self.assertNotIn("first-time setup", proc.stdout)
        self.assertNotIn("tailscale", self.calls.read_text(encoding="utf-8"))

    def test_join_failures_exit_nonzero_with_next_steps(self) -> None:
        ok_join = self.core.join_reply
        for name, join_reply, status_replies, expected in (
            ("refused", (410, {"error": f"Code expired. {self.code} {CLAIM_SECRET}\x1b[31m"}), [], "Code expired. [hidden] [hidden]"),
            ("crash", (500, "oops"), [], "did not answer the join request (status 500)"),
            ("no check code", (200, {}), [], "did not return a check code"),
            ("rejected", ok_join, [(200, {"state": "waiting"}), (200, {"state": "failed", "message": "Owner said no."})], "Owner said no."),
            ("status refused", ok_join, [(401, {"error": "Setup token refused."})], "Setup token refused."),
        ):
            with self.subTest(name=name):
                self.core.join_reply = join_reply
                self.core.status_replies = status_replies
                proc = self._join()
                self.assertEqual(proc.returncode, 1)
                self.assertIn(expected, proc.stderr)
                self.assertNotIn("\x1b", proc.stderr)
                self.assertIn("Running it again is safe", proc.stderr)
                self.assertNotIn("now managed", proc.stdout)

        # The very same server can then join with a fresh code.
        self.core.join_reply = ok_join
        self.core.status_replies = [(200, {"state": "connected"})]
        proc = self._join(code=make_join_code(i="inv_ffffffffffffffffffff"))
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_join_times_out_when_nobody_confirms(self) -> None:
        self.core.status_replies = [(200, {"state": "waiting"})]
        proc = self._join("JOIN_WAIT_SECONDS=1\nfinish_install")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("Nobody confirmed the check code", proc.stderr)
        self.assertIn("You can still click Codes match", proc.stderr)
        self.assertIn("connects by itself", proc.stderr)
        self.assertIn("run the same command again", proc.stderr)
        self.assertNotIn("has not joined", proc.stderr)

        # The same command again shows the same code and can still finish.
        self.core.status_replies = [(200, {"state": "connected"})]
        proc = self._join("check_join_possible\nfinish_install")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("Check code:   4821-7730", proc.stdout)
        joins = self.core.posts("/api/setup/join")
        self.assertEqual(len(joins), 2)
        self.assertEqual(joins[0], joins[1])

    def test_setup_token_retired_on_connect_still_counts_as_success(self) -> None:
        self.core.status_replies = [(401, {"error": "Setup is finished."})]
        self.core.managed_after_status = JOIN_ORIGIN
        proc = self._join()
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("now managed from", proc.stdout)

    def test_unhealthy_core_fails_join_but_only_warns_otherwise(self) -> None:
        self.core.health_failures = 1000
        proc = self._join("CORE_HEALTH_WAIT_SECONDS=1\nfinish_install")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("did not start in time", proc.stderr)
        self.assertEqual(self.core.posts("/api/setup/join"), [])

        proc = self._run("CORE_HEALTH_WAIT_SECONDS=1\nfinish_install")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("taking longer than usual", proc.stdout)
        self.assertIn("installed and running", proc.stdout)

    # --- reruns and servers with their own password -------------------------

    def test_rerun_without_join_keeps_link_and_skips_setup_banner_and_serve(self) -> None:
        self.core.session = {"claimed": False, "managedBy": {"origin": JOIN_ORIGIN}}
        self._tailscale("Running", "vps.tail99.ts.net.")
        proc = self._run("parse_args --tailscale\ncheck_join_possible\nfinish_install")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn(f"now managed from {JOIN_ORIGIN}", proc.stdout)
        self.assertNotIn("first-time setup", proc.stdout)
        self.assertNotIn("tailscale serve", self.calls.read_text(encoding="utf-8"))
        self.assertFalse(any(method == "POST" for method, _, _ in self.core.requests))

        # The answer from before the rebuild is kept if the core is slow to come back.
        self.core.health_failures = 1000
        proc = self._run(
            "check_join_possible\nSETUP_BASE_URL=http://127.0.0.1:1\nCORE_HEALTH_WAIT_SECONDS=0\nfinish_install"
        )
        self.assertIn(f"now managed from {JOIN_ORIGIN}", proc.stdout)
        self.assertNotIn("first-time setup", proc.stdout)

    def test_unjoined_server_still_gets_the_setup_banner(self) -> None:
        for session in ({"claimed": False}, {"claimed": False, "managedBy": None}):
            self.core.session = session
            proc = self._run("check_join_possible\nfinish_install")
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertIn("first-time setup link", proc.stdout)

    def test_join_on_already_joined_server(self) -> None:
        self.core.session = {"claimed": True, "managedBy": {"origin": JOIN_ORIGIN}}
        proc = self._join("check_join_possible\nfinish_install")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertIn("already connected, so the join code was not used", proc.stdout)
        self.assertIn("now managed from", proc.stdout)

        self.core.session = {"claimed": False, "managedBy": {"origin": "https://other.example.com"}}
        proc = self._join("check_join_possible\necho REACHED")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("already managed from https://other.example.com", proc.stderr)
        self.assertIn("disconnect this server there first", proc.stderr)
        self.assertNotIn("REACHED", proc.stdout)
        self.assertEqual(self.core.posts("/api/setup/join"), [])

    def test_leaves_a_main_server_that_does_not_answer(self) -> None:
        other = {"origin": "https://other.example.com"}
        steps = "LINK_WAIT_SECONDS=1\ncheck_join_possible\necho REACHED\nfinish_install"
        self.core.session = {"claimed": False, "managedBy": other}
        self.core.link_states = ["connecting"]
        self.core.link_states_after_join = ["connected"]
        proc = self._join(steps)
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout.count("https://other.example.com does not answer any more"), 1)
        self.assertEqual(
            self.core.posts("/api/setup/join"),
            [{"claimToken": CLAIM_SECRET, "joinCode": self.code, "replaceLostLink": True}],
        )
        self.assertIn(f"now managed from {JOIN_ORIGIN}", proc.stdout)

        # With its own password, or without a clear answer, nothing is changed.
        for claimed, states, expected in (
            (True, ["connecting"], "choose Main server connection, disconnect it"),
            (False, [""], "did not say if that connection still works"),
        ):
            self.core.session = {"claimed": claimed, "managedBy": other}
            self.core.link_states = states
            proc = self._join(steps)
            self.assertEqual(proc.returncode, 1)
            self.assertIn(expected, proc.stderr)
            self.assertNotIn("REACHED", proc.stdout)
        self.assertEqual(len(self.core.posts("/api/setup/join")), 1)

    def test_joins_a_main_server_that_was_set_up_again_at_the_same_address(self) -> None:
        self.core.session = {"claimed": False, "managedBy": {"origin": JOIN_ORIGIN}}
        self.core.link_states = ["connecting"]
        self.core.link_states_after_join = ["connected"]
        proc = self._join("LINK_WAIT_SECONDS=1\ncheck_join_possible\nfinish_install")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertTrue(self.core.posts("/api/setup/join")[0]["replaceLostLink"])
        self.assertIn("Check code:   4821-7730", proc.stdout)

    def test_join_code_is_used_when_the_old_link_turns_out_to_be_removed(self) -> None:
        self.core.session = {"claimed": False, "managedBy": {"origin": JOIN_ORIGIN}}
        self.core.link_states = ["connecting", "not_linked", "connecting", "connected"]
        proc = self._join("check_join_possible\nfinish_install")
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(len(self.core.posts("/api/setup/join")), 1)
        self.assertIn("Check code:   4821-7730", proc.stdout)
        self.assertIn(f"now managed from {JOIN_ORIGIN}", proc.stdout)

        # With its own password, the code belongs in this server's own dashboard.
        self.core.session = {"claimed": True, "managedBy": {"origin": JOIN_ORIGIN}}
        self.core.link_states = ["not_linked"]
        proc = self._join()
        self.assertEqual(proc.returncode, 1)
        self.assertIn("choose Add server, then Manage this server from there", proc.stderr)

    def test_no_success_without_a_live_connection(self) -> None:
        self.core.link_states = ["connecting"]
        ok_join = self.core.join_reply
        for session, expected in (
            ({"claimed": False, "managedBy": {"origin": JOIN_ORIGIN}}, f"cannot reach {JOIN_ORIGIN} right now"),
            ({"claimed": False}, "connection between them does not work yet"),
        ):
            self.core.session = session
            # Joining again cannot work either while the main server is down.
            if "managedBy" in session:
                self.core.join_reply = (502, {"error": "Main server is down."})
            else:
                self.core.join_reply = ok_join
            proc = self._join("LINK_WAIT_SECONDS=1\nfinish_install")
            self.assertEqual(proc.returncode, 1)
            self.assertIn(expected, proc.stderr)
            self.assertNotIn("now managed", proc.stdout)

    def test_claimed_server_must_join_from_its_own_dashboard(self) -> None:
        self.core.session = {"claimed": True}
        for body in ("check_join_possible\necho REACHED", "finish_install"):
            proc = self._join(body)
            self.assertEqual(proc.returncode, 1)
            self.assertIn("choose Add server, then Manage this server from there", proc.stderr)
            self.assertNotIn("REACHED", proc.stdout)
        self.assertEqual(self.core.posts("/api/setup/join"), [])

    def test_join_creates_a_missing_claim_token_and_keeps_an_existing_one(self) -> None:
        self._stub("chown", "exit 0")
        self._stub("curl", "printf '203.0.113.10'")
        env_file = self.root / ".env"
        body = f"parse_args --join '{self.code}'\nvalidate_join_options\nprepare_state_and_secrets"
        tokens = []
        env_file.write_text("VPSAGENT_CLAIM_TOKEN=\n", encoding="utf-8")
        for _ in range(2):
            proc = self._run(body)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            lines = env_file.read_text(encoding="utf-8").splitlines()
            tokens.append([line for line in lines if line.startswith("VPSAGENT_CLAIM_TOKEN=")])
            self.assertNotIn(self.code, "\n".join(lines))
        self.assertRegex(tokens[0][0], r"^VPSAGENT_CLAIM_TOKEN=[0-9a-f]{36}$")
        self.assertEqual(tokens[0], tokens[1])

    # --- Tailscale and firewall -------------------------------------------

    def test_private_main_server_needs_the_same_tailscale_network(self) -> None:
        code = make_join_code(o="https://hub.tail99.ts.net")
        steps = "check_join_possible\nensure_join_tailscale\necho REACHED"

        self._tailscale("NeedsLogin")
        proc = self._join(steps, code=code)
        self.assertEqual(proc.returncode, 1)
        self.assertIn("with --tailscale added", proc.stderr)

        proc = self._join(steps, code=code, extra="--tailscale")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("sudo tailscale up", proc.stderr)
        self.assertIn("VPSAGENT_TAILSCALE_AUTHKEY", proc.stderr)

        self._tailscale("Running", "vps.tail11.ts.net.")
        proc = self._join(steps, code=code, extra="--tailscale")
        self.assertEqual(proc.returncode, 1)
        self.assertIn("different Tailscale network", proc.stderr)

        for dns, peers in (("vps.tail99.ts.net.", ()), ("vps.tail11.ts.net.", ("hub.tail99.ts.net.",))):
            self._tailscale("Running", dns, peers)
            for extra in ("", "--tailscale"):
                proc = self._join(steps, code=code, extra=extra)
                self.assertEqual(proc.returncode, 0, proc.stderr)
                self.assertIn("REACHED", proc.stdout)

    def test_auth_key_signs_in_hands_free_without_leaking(self) -> None:
        key = "tskey-auth-kJoinSecret12345678"
        self._stub(
            "tailscale",
            f"""if [[ "$1" == "up" ]]; then
  file="${{2#--auth-key=file:}}"
  [[ "$(cat "$file")" == "{key}" && "$(stat -c %a "$file")" == "600" ]] || exit 1
  touch "{self.tmp}/up"
elif [[ -f "{self.tmp}/up" ]]; then
  echo '{{"BackendState":"Running","Self":{{"DNSName":"vps.tail99.ts.net."}}}}'
fi""",
        )
        for origin in ("https://hub.tail99.ts.net", JOIN_ORIGIN):
            Path(self.tmp, "up").unlink(missing_ok=True)
            proc = self._join(
                f"VPSAGENT_TAILSCALE_AUTHKEY={key}\nensure_join_tailscale\nfinish_install",
                code=make_join_code(o=origin), extra="--tailscale",
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)
            self.assertTrue(Path(self.tmp, "up").exists())
            self.assertNotIn(key, proc.stdout + proc.stderr + self.calls.read_text(encoding="utf-8"))
        self.assertNotIn("tailscale serve", self.calls.read_text(encoding="utf-8"))

    def test_firewall_opens_only_ssh_and_web_for_managed_servers(self) -> None:
        def ufw_allows() -> list[str]:
            lines = self.calls.read_text(encoding="utf-8").splitlines()
            self.calls.write_text("", encoding="utf-8")
            return [line for line in lines if line.startswith("ufw allow")]

        def assert_ssh_and_web_only(allows: list[str]) -> None:
            self.assertEqual(len(allows), 4)
            self.assertRegex(allows[0], r"^ufw allow \d+/tcp$")
            self.assertEqual(
                allows[1:], ["ufw allow 80/tcp", "ufw allow 443/tcp", "ufw allow 443/udp"]
            )

        self._join("configure_firewall", extra="--tailscale")
        assert_ssh_and_web_only(ufw_allows())
        self._run(f"CORE_MANAGED_BY={JOIN_ORIGIN}\nconfigure_firewall")
        assert_ssh_and_web_only(ufw_allows())
        self._run("configure_firewall")
        self.assertIn("ufw allow in on tailscale0", ufw_allows())

    def test_main_runs_join_checks_before_changes(self) -> None:
        steps = INSTALL_SH.read_text(encoding="utf-8").split("\nmain() {", 1)[1]
        order = [
            "validate_join_options", "require_root", "check_join_possible", "ensure_packages",
            # Before anything else changes: from here on the chosen version does the work itself.
            "ensure_repo_checkout",
            "ensure_tailscale\n", "ensure_join_tailscale", "configure_firewall",
            "start_core_stack", "finish_install",
        ]
        positions = [steps.index(step) for step in order]
        self.assertEqual(positions, sorted(positions))


class TestInstallScriptChoosesVersion(unittest.TestCase):
    """Which version the one-line install gets, with real Git and a pretend GitHub."""

    URL = "https://github.com/acme/vpsagent.git"

    def setUp(self) -> None:
        self.tmp = Path(tempfile.mkdtemp(prefix="vpsagent-install-version-"))
        self.addCleanup(shutil.rmtree, self.tmp, ignore_errors=True)
        self.root = self.tmp / "root"
        self.root.mkdir()
        self.checkout = self.tmp / "opt"
        self.github = self.tmp / "github"
        self.latest = "v0.3.0"
        (self.tmp / "gitconfig").write_text(
            f'[url "file://{self.github}"]\n\tinsteadOf = {self.URL}\n'
            "[user]\n\tname = Test\n\temail = test@example.com\n[advice]\n\tdetachedHead = false\n",
            encoding="utf-8",
        )
        # Every version has its own installer, which tells that it ran and with what.
        subprocess.run(["git", "init", "-q", "-b", "main", str(self.github)], check=True)
        for tag in ("v0.2.0", "v0.3.0", "v0.4.0"):
            self._publish(tag)
            self._git(self.github, "tag", *(["-a", "-m", tag] if tag == "v0.4.0" else []), tag)
        self._publish("main")
        self._git(self.github, "branch", "try-out")

    def _env(self, **extra: str) -> dict[str, str]:
        return {
            "PATH": f"{self.tmp / 'bin'}:{os.environ['PATH']}",
            "HOME": str(self.tmp),
            "GIT_CONFIG_GLOBAL": str(self.tmp / "gitconfig"),
            **extra,
        }

    def _git(self, folder: Path, *args: str) -> str:
        return subprocess.run(
            ["git", "-C", str(folder), *args], env=self._env(), check=True, capture_output=True, text=True
        ).stdout.strip()

    def _publish(self, name: str) -> None:
        bootstrap = self.github / "bootstrap"
        bootstrap.mkdir(exist_ok=True)
        (bootstrap / "docker-compose.core.yml").write_text(f"# {name}\n", encoding="utf-8")
        (bootstrap / "runtime-bridge.py").write_text(f"# {name}\n", encoding="utf-8")
        (bootstrap / "install.sh").write_text(
            f"echo 'INSTALLER {name}'\n"
            'printf "ARG %s\\n" "$@"\n'
            'echo "REF $VPSAGENT_REPO_REF"\n'
            'echo "JOIN ${VPSAGENT_JOIN_CODE:-none}"\n',
            encoding="utf-8",
        )
        self._git(self.github, "add", ".")
        self._git(self.github, "commit", "-q", "--allow-empty", "-m", name)

    def _install(self, *args: str, **env: str) -> subprocess.CompletedProcess[str]:
        """Pipes the installer into bash, as the one-line command does, up to the download."""
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir(exist_ok=True)
        curl = bin_dir / "curl"
        answer = (
            f"printf 'https://github.com/acme/vpsagent/releases/tag/{self.latest}'"
            if self.latest
            else "exit 6"
        )
        curl.write_text(f'#!/bin/bash\necho "$*" >> "{self.tmp}/curl.log"\n{answer}\n', encoding="utf-8")
        curl.chmod(0o755)
        text = INSTALL_SH.read_text(encoding="utf-8")
        body, _, end = text.rpartition('  main "$@"\n')
        self.assertEqual(end, "fi\n")
        return subprocess.run(
            ["bash", "-s", "--", *args],
            input=f'{body}  parse_args "$@"\n  ensure_repo_checkout "$@"\n  echo CAME BACK\n{end}',
            env=self._env(
                VPSAGENT_ROOT=str(self.root), VPSAGENT_REPO_DIR=str(self.checkout),
                VPSAGENT_REPO_URL=self.URL, **env,
            ),
            capture_output=True, text=True, check=False, timeout=60,
        )

    def _installed(self, folder: Path) -> None:
        """This server already has a VPSAgent, which runs from `folder`."""
        (self.root / ".env").write_text(f"VPSAGENT_REPO_DIR={folder}\n", encoding="utf-8")
        (self.root / "active-source.json").write_text(json.dumps({"repoDir": str(folder)}), encoding="utf-8")

    def _assert_version(self, proc: subprocess.CompletedProcess[str], name: str) -> None:
        self.assertEqual(proc.returncode, 0, msg=proc.stderr)
        self.assertIn(f"INSTALLER {name}\n", proc.stdout)
        self.assertIn(f"REF {name}\n", proc.stdout)
        self.assertNotIn("CAME BACK", proc.stdout)

    def test_a_new_server_gets_the_latest_release_and_its_own_installer(self) -> None:
        proc = self._install("--domain", "vps.example.com", "--email", "a b@example.com")
        self._assert_version(proc, "v0.3.0")
        self.assertIn(
            "ARG --domain\nARG vps.example.com\nARG --email\nARG a b@example.com\n", proc.stdout
        )
        self.assertIn("JOIN none", proc.stdout)
        self.assertIn("https://github.com/acme/vpsagent/releases/latest", (self.tmp / "curl.log").read_text())

    def test_a_join_code_from_the_environment_reaches_the_next_installer(self) -> None:
        proc = self._install(VPSAGENT_JOIN_CODE="vpsjoin_example")
        self._assert_version(proc, "v0.3.0")
        self.assertIn("JOIN vpsjoin_example\n", proc.stdout)

    def test_a_chosen_version_wins(self) -> None:
        self._assert_version(self._install(VPSAGENT_REPO_REF="main"), "main")
        self._assert_version(self._install(VPSAGENT_REPO_REF="v0.2.0"), "v0.2.0")
        self.assertFalse((self.tmp / "curl.log").exists(), "nobody had to ask for the latest release")

    def test_without_an_answer_nothing_is_installed(self) -> None:
        for answer in ("", "v0.5.0-beta.1", "../../evil"):
            self.latest = answer
            proc = self._install()
            self.assertNotEqual(proc.returncode, 0)
            self.assertIn("VPSAGENT_REPO_REF=main", proc.stderr)
            self.assertNotIn("INSTALLER", proc.stdout)
            self.assertFalse(self.checkout.exists())

    def test_a_server_on_a_branch_stays_on_it(self) -> None:
        self._install(VPSAGENT_REPO_REF="main")
        self._installed(self.checkout)
        self._publish("main")
        proc = self._install()
        self._assert_version(proc, "main")
        self.assertIn("follows the branch main", proc.stdout)
        self.assertEqual(self._git(self.checkout, "rev-parse", "HEAD"), self._git(self.github, "rev-parse", "main"))

        # Also when it is a clone in a home folder.
        clone = self.tmp / "clone"
        self._git(self.tmp, "clone", "-q", "-b", "try-out", self.URL, str(clone))
        self._installed(clone)
        self.assertIn("REF try-out\n", self._install().stdout)

        # A branch that is not on GitHub: explain it, do not pick another version.
        self._git(clone, "checkout", "-q", "-b", "only-here")
        proc = self._install()
        self.assertNotEqual(proc.returncode, 0)
        self.assertIn('"only-here" could not be downloaded', proc.stderr)

    def test_an_unknown_source_never_goes_back(self) -> None:
        self._installed(self.tmp / "deleted")
        self._assert_version(self._install(), "main")

    def test_a_server_on_a_release_moves_to_the_latest_but_never_back(self) -> None:
        self._install()
        self._installed(self.checkout)
        self.latest = "v0.4.0"
        self._assert_version(self._install(), "v0.4.0")
        self.latest = "v0.3.0"
        proc = self._install()
        self._assert_version(proc, "v0.4.0")
        self.assertIn("newer than the latest release v0.3.0", proc.stdout)

    def test_a_release_from_a_one_click_update_counts_not_the_old_checkout(self) -> None:
        self._install(VPSAGENT_REPO_REF="main")
        release = self.tmp / "release"
        release.mkdir()
        self._installed(release)
        for installed, latest, expected in (
            ("v0.2.0", "v0.3.0", "v0.3.0"),
            ("v0.4.0", "v0.3.0", "v0.4.0"),
            ("v0.4.0", "v0.4.0", "v0.4.0"),
            # The numbers started again after 2.0.0-alpha.5.
            ("v2.0.0-alpha.5", "v0.3.0", "v0.3.0"),
        ):
            with self.subTest(installed=installed, latest=latest):
                (release / ".vpsagent-release.json").write_text(json.dumps({"tag": installed}), encoding="utf-8")
                self.latest = latest
                self._assert_version(self._install(), expected)

    def test_versions_are_compared_as_numbers(self) -> None:
        cases = {
            ("v0.10.0", "v0.9.0"): "newer", ("v0.9.0", "v0.10.0"): "no", ("v1.0.0", "v1.0.0"): "no",
            ("v0.5.0-beta.1", "v0.5.0"): "no", ("v0.5.0-beta.1", "v0.4.0"): "newer",
            ("v2.0.0-alpha.5", "v0.0.1"): "no", ("v2.0.0", "v1.9.9"): "newer",
        }
        checks = "\n".join(f"release_is_newer {a} {b} && echo newer || echo no" for a, b in cases)
        proc = subprocess.run(
            ["bash", "-c", f'VPSAGENT_INSTALL_LIBRARY_ONLY=true; source "{INSTALL_SH}"\n{checks}'],
            capture_output=True, text=True, check=True,
        )
        self.assertEqual(proc.stdout.split(), list(cases.values()))

    def test_the_prebuilt_image_belongs_to_the_release(self) -> None:
        proc = subprocess.run(
            ["bash", "-c", f'VPSAGENT_INSTALL_LIBRARY_ONLY=true; source "{INSTALL_SH}"; resolve_prebuilt_core_image'],
            env=self._env(VPSAGENT_REPO_REF="v0.3.0"), capture_output=True, text=True, check=True,
        )
        self.assertEqual(proc.stdout.strip(), "ghcr.io/vpsagent/vpsagent-core:v0.3.0")

    def test_one_click_updates_work_from_a_release_checkout(self) -> None:
        spec = importlib.util.spec_from_file_location("bridge_for_install", REPO_ROOT / "bootstrap" / "runtime-bridge.py")
        assert spec and spec.loader
        bridge = importlib.util.module_from_spec(spec)
        sys.modules[spec.name] = bridge
        spec.loader.exec_module(bridge)
        # v0.4.0 is an annotated tag. The second round comes from the main branch.
        for first in ("v0.3.0", "v0.4.0", "main", "v0.3.0", "main"):
            with self.subTest(ref=first), mock.patch.dict(os.environ, self._env()):
                self._assert_version(self._install(VPSAGENT_REPO_REF=first), first)
                self._installed(self.checkout)
                # The bridge reads no Git settings of a user, so it needs the real address.
                self._git(self.checkout, "remote", "set-url", "origin", f"file://{self.github}")
                svc = bridge.RuntimeService(
                    apps_root=str(self.tmp / "apps"), caddy_apps_dir=str(self.tmp / "apps.d"),
                    caddy_container="caddy", vpsagent_root=str(self.root), repo_dir=str(self.checkout),
                    release_repo="acme/vpsagent", runtime_token="install-version-test-token",
                )
                self.addCleanup(svc.close)
                info = svc._inspect_core_repo()
                self.assertEqual(info["branch"], first)
                self.assertTrue(info["canGitUpdate"] and info["canReleaseUpdate"], info)
                # What the update worker does without a newer release.
                for command in (["fetch", "--prune", "origin", first], ["merge", "--ff-only", f"origin/{first}"]):
                    done = svc._run_repo_git(str(self.checkout), command, timeout=30)
                    self.assertEqual(done.returncode, 0, done.stderr)
                self.assertEqual(svc._inspect_core_repo()["branch"], first)
                nothing_new = {"status": "no_releases", "tag": None}
                with mock.patch.object(svc, "_fetch_latest_github_release", return_value=nothing_new):
                    status = svc.core_update_status(check_remote=True)
                self.assertEqual(status["latestCommit"], status["currentCommit"])
                self.assertFalse(status["updateAvailable"], status)
                release = {
                    "status": "ok", "tag": "v9.0.0", "version": "9.0.0", "name": "v9.0.0", "htmlUrl": None,
                    "notes": None, "publishedAt": None, "prerelease": False, "assetName": None,
                    "checksumAvailable": False, "downloadUrl": "https://github.com/x", "checksumUrl": None,
                    "checksumAssetName": None, "assetDigestSha256": None,
                }
                with mock.patch.object(svc, "_fetch_latest_github_release", return_value=release):
                    status = svc.core_update_status(check_remote=True)
                self.assertEqual((status["updateSource"], status["canUpdate"]), ("release", True))


if __name__ == "__main__":
    unittest.main()
