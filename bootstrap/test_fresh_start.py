#!/usr/bin/env python3
"""The Runtime Bridge as systemd starts it: no options, one process, and little memory."""

import http.client
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest

BRIDGE = Path(__file__).resolve().parent / "runtime-bridge.py"


@unittest.skipUnless(sys.platform == "linux", "Reads /proc")
class TestFreshStart(unittest.TestCase):
    def setUp(self) -> None:
        folder = tempfile.TemporaryDirectory(prefix="vpsagent-fresh-")
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "apps").mkdir()
        (self.root / "caddy" / "apps.d").mkdir(parents=True)
        self.socket_path = str(self.root / "run" / "runtime.sock")

    def _start(self, *before: str) -> subprocess.Popen[bytes]:
        env = {
            "PATH": os.environ.get("PATH", ""),
            "VPSAGENT_ROOT": str(self.root),
            "VPSAGENT_APPS_ROOT": str(self.root / "apps"),
            "VPSAGENT_CADDY_APPS_DIR": str(self.root / "caddy" / "apps.d"),
            "VPSAGENT_RUNTIME_SOCKET": self.socket_path,
            "VPSAGENT_RUNTIME_TOKEN": "fresh-start-test-token",
        }
        proc = subprocess.Popen(
            [sys.executable, "-O", *before, str(BRIDGE)],
            cwd=self.root,
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        self.addCleanup(proc.wait)
        self.addCleanup(proc.kill)
        return proc

    def _health(self, proc: subprocess.Popen[bytes]) -> int:
        deadline = time.monotonic() + 30
        while time.monotonic() < deadline and proc.poll() is None:
            conn = http.client.HTTPConnection("localhost", timeout=5)
            conn.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                conn.sock.connect(self.socket_path)
                conn.request("GET", "/health")
                return conn.getresponse().status
            except OSError:
                time.sleep(0.05)
            finally:
                conn.close()
        self.fail(f"The bridge did not answer (exit code {proc.poll()}).")

    def test_service_start_drops_the_memory_used_for_reading_the_program(self) -> None:
        proc = self._start()
        self.assertEqual(self._health(proc), 200)
        # Still the process that was started, so systemd keeps track of it.
        command = Path(f"/proc/{proc.pid}/cmdline").read_bytes().split(b"\0")
        self.assertEqual(command[1:3], [b"-O", b"-c"])
        self.assertIn(str(BRIDGE).encode(), command)
        status = Path(f"/proc/{proc.pid}/status").read_text(encoding="utf-8")
        own_kb = int(status.split("RssAnon:")[1].split()[0])
        self.assertLess(own_kb, 40_000, "Reading the program again costs about 60 MB.")
        proc.send_signal(signal.SIGTERM)
        self.assertEqual(proc.wait(timeout=15), 0)

    def test_service_still_starts_where_a_fresh_start_is_impossible(self) -> None:
        proc = self._start(
            "-c",
            "import os, runpy, sys; del os.memfd_create; sys.argv[:] = sys.argv[1:]; "
            "runpy.run_path(sys.argv[0], run_name='__main__')",
        )
        self.assertEqual(self._health(proc), 200)


if __name__ == "__main__":
    unittest.main()
