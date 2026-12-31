#!/usr/bin/env python3
"""An update only counts when the new version works; otherwise the previous one comes back."""

from collections.abc import Callable
import http.server
import importlib.util
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any
import unittest
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "runtime_bridge_update_check", Path(__file__).resolve().parent / "runtime-bridge.py"
)
assert SPEC and SPEC.loader
rb = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = rb
SPEC.loader.exec_module(rb)

GOOD = (200, {"ok": True, "service": "vpsagent-api"})


class FakeServer:
    """Docker and the control panel: `versions` says how each image behaves on each look."""

    def __init__(self, versions: dict[str, Callable[[int], tuple[int, Any]]]) -> None:
        self.versions = versions
        self.tags = {"local": "old"}
        self.running = "old"
        self.looks = 0
        self.restarts = 0
        self.ups: list[bool] = []
        server = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def do_GET(self) -> None:
                status, body = server.versions[server.running](server.looks)
                raw = json.dumps(body).encode()
                self.send_response(status)
                self.send_header("Content-Length", str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def log_message(self, format: str, *args: Any) -> None:
                pass

        self.http = http.server.ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        threading.Thread(target=self.http.serve_forever, daemon=True).start()

    def docker(self, args: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
        out = ""
        if args[0] == "inspect":
            self.looks += 1
            if self.running == "crashing":
                self.restarts += 1
            out = f"{self.restarts} run-{self.restarts}\n"
        elif args[:2] == ["image", "inspect"]:
            out = self.tags["local"]
        elif args[0] == "tag":
            self.tags[args[2].split(":")[1]] = self.tags[args[1].split(":")[1]]
        elif args[:2] == ["image", "rm"]:
            self.tags.pop(args[2].split(":")[1], None) if ":" in args[2] else None
        elif args[0] == "logs":
            out = "first setup: /#claim=private-link\nError: the database is broken\n"
        return subprocess.CompletedProcess(args, 0, stdout=out, stderr="")

    def compose(self, new: str) -> Callable[..., subprocess.CompletedProcess[str]]:
        def up(_source: str, *, no_build: bool = False, **_: Any) -> subprocess.CompletedProcess[str]:
            self.ups.append(no_build)
            if not no_build:
                self.tags["local"] = new
            self.running = self.tags["local"]
            self.restarts = 0
            return subprocess.CompletedProcess([], 0, stdout="", stderr="")

        return up


class UpdateCheckTests(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="vpsagent-update-check-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.repo = self.root / "source"
        for path in (self.repo, self.root / "apps", self.root / "caddy"):
            path.mkdir()
        (self.root / ".env").write_text("A=b\n")
        self.svc = rb.RuntimeService(
            apps_root=str(self.root / "apps"),
            caddy_apps_dir=str(self.root / "caddy"),
            caddy_container="vpsagent-caddy",
            vpsagent_root=str(self.root),
            repo_dir=str(self.repo),
            allow_unauthenticated=True,
            docker_socket="",
        )
        self.addCleanup(self.svc.close)

    def _use(self, server: FakeServer, new: str) -> None:
        self.addCleanup(server.http.server_close)
        self.addCleanup(server.http.shutdown)
        for target, name, value in (
            (rb, "CORE_HEALTH_PORT", server.http.server_address[1]),
            (rb, "CORE_START_POLL_S", 0.01),
            (self.svc, "_run_docker", server.docker),
            (self.svc, "_run_core_compose_up", server.compose(new)),
            (self.svc, "_sync_core_configs", lambda _dir: []),
            (self.svc, "_install_bridge_script_if_changed", lambda _dir: (False, None)),
            (self.svc, "_inspect_core_repo", lambda: {"currentVersion": "2.0.0", "currentCommit": "b" * 40}),
        ):
            patcher = mock.patch.object(target, name, value)
            patcher.start()
            self.addCleanup(patcher.stop)

    def _logs(self) -> str:
        return "\n".join(self.svc._update_state["logs"])

    def test_a_version_that_starts_slowly_is_fine(self) -> None:
        server = FakeServer({"new": lambda look: GOOD if look > 4 else (502, {})})
        self._use(server, "new")
        self.svc._run_core_rebuild_local_worker(str(self.repo))
        self.assertEqual(self.svc._update_state["state"], "succeeded", self._logs())
        self.assertEqual((server.running, server.ups), ("new", [False]))
        self.assertNotIn("rollback", server.tags)

    def test_a_crashing_version_is_replaced_by_the_previous_one_without_a_build(self) -> None:
        # It answers in between, which must not count.
        server = FakeServer({"crashing": lambda _: GOOD, "old": lambda _: GOOD})
        self._use(server, "crashing")
        self.svc._run_core_rebuild_local_worker(str(self.repo))
        state = self.svc._update_state
        self.assertEqual(state["state"], "failed")
        self.assertIn("keeps stopping", state["error"])
        self.assertEqual((server.running, server.ups), ("old", [False, True]))
        self.assertIn("The previous version is running again.", state["error"])
        self.assertIn("the database is broken", self._logs())
        self.assertNotIn("private-link", self._logs())

    def test_a_git_update_goes_back_even_when_the_source_cannot(self) -> None:
        server = FakeServer({"crashing": lambda _: GOOD, "old": lambda _: GOOD})
        self._use(server, "crashing")
        heads = iter(["a" * 40])

        def git(_repo: str, args: list[str], **_: Any) -> subprocess.CompletedProcess[str]:
            out = next(heads, "b" * 40) if args[0] == "rev-parse" else ""
            # Edited by the owner while the new version was being built.
            if args[0] == "status" and server.ups:
                out = " M README.md"
            return subprocess.CompletedProcess(args, 0, stdout=out, stderr="")

        with mock.patch.object(self.svc, "_run_repo_git", git):
            self.svc._run_core_update_worker(str(self.repo), "main")
        self.assertEqual(self.svc._update_state["state"], "failed")
        self.assertEqual((server.running, server.ups), ("old", [False, True]), self._logs())

    def test_says_so_when_the_previous_version_does_not_work_either(self) -> None:
        server = FakeServer({"new": lambda _: (500, {}), "old": lambda _: (500, {})})
        self._use(server, "new")
        wait = self.svc._wait_for_core_start
        with mock.patch.object(self.svc, "_wait_for_core_start", lambda: wait(0.05)):
            self.svc._run_core_rebuild_local_worker(str(self.repo))
        self.assertIn("did not answer within", self.svc._update_state["error"])
        self.assertIn("the previous version does not work either", self._logs())

    def test_only_the_control_panel_counts_as_an_answer(self) -> None:
        for status, body, expected in (
            (*GOOD, True),
            (200, {"ok": True, "service": "something-else"}, False),
            (200, ["ok"], False),
            (503, GOOD[1], False),
        ):
            with self.subTest(status=status, body=body):
                server = FakeServer({"old": lambda _, s=status, b=body: (s, b)})
                try:
                    with mock.patch.object(rb, "CORE_HEALTH_PORT", server.http.server_address[1]):
                        self.assertEqual(self.svc._core_answers(), expected)
                finally:
                    server.http.shutdown()
                    server.http.server_close()
        started = time.monotonic()
        with mock.patch.object(rb, "CORE_HEALTH_PORT", 1):
            self.assertFalse(self.svc._core_answers())
        self.assertLess(time.monotonic() - started, 5)


if __name__ == "__main__":
    unittest.main()
