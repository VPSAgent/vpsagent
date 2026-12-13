#!/usr/bin/env python3
"""Tests for bootstrap/install.sh upgrade behavior across checkout paths."""

from __future__ import annotations

import json
import os
from pathlib import Path
import shutil
import stat
import subprocess
import sys
import tempfile
import unittest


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
printf 'VPSAGENT_REPO_DIR=%s\\nARGS=%s\\n' "${{VPSAGENT_REPO_DIR:-}}" "$*" > "{docker_log}"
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

        # 4. docker compose up -d --build must explicitly receive the new checkout path
        docker_call = docker_log.read_text(encoding="utf-8")
        self.assertIn(f"VPSAGENT_REPO_DIR={home_checkout}\n", docker_call)
        self.assertIn("up -d --build", docker_call)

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
        compose_idx = next(i for i, c in enumerate(calls) if c.startswith("compose ") and c.endswith("up -d --build"))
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


if __name__ == "__main__":
    unittest.main()
