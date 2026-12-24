"""Live logs in the Runtime Bridge: the cursor, and redaction across two answers."""

from __future__ import annotations

import importlib.util
import json
import os
import sys
import tempfile
import unittest

BRIDGE_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "runtime-bridge.py")
SPEC = importlib.util.spec_from_file_location("runtime_bridge_live_logs", BRIDGE_PATH)
assert SPEC and SPEC.loader
rb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rb)

# A Docker on the machine that runs the tests must never answer instead of the fake ones.
os.environ["VPSAGENT_DOCKER_SOCKET"] = "/nonexistent/vpsagent-tests/docker.sock"

APP = "a" * 64
DB = "b" * 64
STARTED = "2026-12-23T10:00:00.5Z"

# Answers like the Docker CLI: `--tail` counts records, and times come before every line.
FAKE_DOCKER = """import json, os, sys
state = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "state.json")))
args = sys.argv[1:]
with open(state["calls"], "a") as fh:
    fh.write(json.dumps(args) + "\\n")
containers = state["containers"]
if args[0] == "ps":
    for cid, c in containers.items():
        print(cid + "\\t" + c.get("oneoff", "False"))
elif args[0] == "logs":
    lines = containers[args[-1]]["lines"]
    tail = int(args[args.index("--tail") + 1])
    # Both streams, in the order they were written.
    for i, line in enumerate(lines[-tail:]):
        out = sys.stderr if i % 2 else sys.stdout
        out.write(line + "\\n")
        out.flush()
    sys.exit(containers[args[-1]].get("exit", 0))
elif args[0] == "inspect":
    for cid in args[args.index("--format") + 2:]:
        c = containers[cid]
        print("\\t".join([cid, c.get("state", "running"), c["started"], c.get("service", "app")]))
"""


def at(second: int, text: str, nanos: int = 0) -> str:
    return f"2026-12-23T10:{second // 60:02d}:{second % 60:02d}.{nanos:09d}Z {text}"


class LiveLogsTest(unittest.TestCase):
    def setUp(self) -> None:
        self._dir = tempfile.TemporaryDirectory()
        self.addCleanup(self._dir.cleanup)
        tmp = os.path.realpath(self._dir.name)
        self.state_path = os.path.join(tmp, "state.json")
        self.calls_path = os.path.join(tmp, "calls.jsonl")
        os.makedirs(os.path.join(tmp, "apps", "blog"))
        os.makedirs(os.path.join(tmp, "caddy"))
        with open(os.path.join(tmp, "docker.py"), "w", encoding="utf-8") as fh:
            fh.write(FAKE_DOCKER)
        docker = os.path.join(tmp, "docker")
        with open(docker, "w", encoding="utf-8") as fh:
            fh.write(f'#!/usr/bin/env sh\nexec "{sys.executable}" "{tmp}/docker.py" "$@"\n')
        os.chmod(docker, 0o755)
        self.svc = rb.RuntimeService(
            apps_root=os.path.join(tmp, "apps"),
            caddy_apps_dir=os.path.join(tmp, "caddy"),
            caddy_container="vpsagent-caddy",
            docker_bin=docker,
            runtime_token="secret-token-for-unit-test-1234",
        )
        self.lines: list[str] = []
        self.app = {"lines": self.lines, "started": STARTED}
        self.containers = {APP: self.app}
        self.cursor = "start"

    def ask(self, tail: int = 300, since: str | None = None) -> dict:
        """Asks what is new since the last answer, like the dashboard does."""
        with open(self.state_path, "w", encoding="utf-8") as fh:
            json.dump({"containers": self.containers, "calls": self.calls_path}, fh)
        res = self.svc.logs({"slug": "blog", "tail": tail, "since": since or self.cursor})
        self.assertIsNotNone(rb.LOG_CURSOR_RE.fullmatch(res["cursor"]))
        self.cursor = res["cursor"]
        return res

    def docker_calls(self) -> list[list[str]]:
        with open(self.calls_path, encoding="utf-8") as fh:
            return [json.loads(line) for line in fh]

    def test_every_line_comes_exactly_once(self) -> None:
        self.lines += [at(1, "one"), at(2, "two")]
        self.assertEqual(self.ask()["lines"], ["one", "two"])
        self.assertEqual(self.ask()["lines"], [])
        self.lines += [at(3, "three")]
        res = self.ask()
        self.assertEqual((res["lines"], res["skipped"], res["restartAt"]), (["three"], False, None))
        self.assertEqual(res["state"], "running")

    def test_lines_with_the_same_time(self) -> None:
        self.lines += [at(1, "a"), at(1, "b")]
        self.ask()
        # Two more in the very same nanosecond, also with the same text as before.
        self.lines += [at(1, "b"), at(1, "c")]
        self.assertEqual(self.ask()["lines"], ["b", "c"])
        self.assertEqual(self.ask()["lines"], [])

    def test_lines_without_a_time_or_out_of_order(self) -> None:
        self.lines += ["no time at all", at(5, "five"), "still no time"]
        self.assertEqual(self.ask()["lines"], ["no time at all", "five", "still no time"])
        self.lines += ["again no time", at(4, "late line from the other stream"), "2026-99-99T00:00:00Z odd"]
        self.assertEqual(
            self.ask()["lines"],
            ["again no time", "late line from the other stream", "2026-99-99T00:00:00Z odd"],
        )
        self.lines += [at(6, "six")]
        self.assertEqual(self.ask()["lines"], ["six"])

    def test_first_lines_of_an_app_that_was_silent(self) -> None:
        self.assertEqual(self.ask()["lines"], [])
        self.lines += [at(1, "hello")]
        res = self.ask()
        self.assertEqual((res["lines"], res["skipped"], res["restartAt"]), (["hello"], False, None))

    def test_times_with_another_zone_are_understood(self) -> None:
        self.lines += ["2026-12-23T12:00:00.000000005+02:00 local driver"]
        self.ask()
        self.assertIn(f"-{rb._log_time_ns('2026-12-23T10:00:00.000000005Z x')}-1", self.cursor)

    def test_more_than_fits_says_that_lines_were_skipped(self) -> None:
        self.lines += [at(1, "old")]
        self.ask(tail=20)
        self.lines += [at(2, f"new {i}", i) for i in range(21)]
        res = self.ask(tail=20)
        self.assertEqual(res["lines"], [f"new {i}" for i in range(1, 21)])
        self.assertTrue(res["skipped"])
        # Far more than is read at once, so the place in the log is gone.
        self.lines += [at(3, f"flood {i}", i) for i in range(2000)]
        res = self.ask(tail=20)
        self.assertEqual(res["lines"][-1], "flood 1999")
        self.assertEqual((len(res["lines"]), res["skipped"]), (20, True))
        res = self.ask(tail=20)
        self.assertEqual((res["lines"], res["skipped"]), ([], False))

    def test_answer_size_is_limited(self) -> None:
        self.lines += [at(1, "start")]
        self.ask()
        self.lines += [at(2, "\u20ac" * 1900 + f" {i}", i) for i in range(200)]
        res = self.ask()
        self.assertLessEqual(len(json.dumps(res)), rb.MAX_LOGS_RESPONSE_BYTES)
        self.assertTrue(res["skipped"])
        self.assertTrue(res["lines"][-1].endswith(" 199"))
        self.lines += [at(3, "x" * 100_000)]
        res = self.ask()
        self.assertEqual((len(res["lines"][0]), res["skipped"]), (rb.MAX_LOG_LINE_CHARS, False))

    def test_long_logs_do_not_fill_the_memory(self) -> None:
        self.lines += [at(1, f"{i} " + "x" * 60_000, i) for i in range(400)]
        self.assertTrue(self.ask()["lines"][-1].startswith("399 x"))
        records, is_complete = self.svc._read_container_log(APP, 400)
        self.assertFalse(is_complete)
        self.assertLessEqual(sum(len(text) for _, text, _ in records), rb.MAX_LOG_READ_BYTES)
        self.lines += [at(2, "short")]
        res = self.ask()
        self.assertEqual((res["lines"], res["skipped"]), (["short"], False))

    def test_restart_stop_and_new_container(self) -> None:
        self.lines += [at(1, "running")]
        self.ask()
        self.app["state"] = "exited"
        self.lines += [at(2, "bye")]
        res = self.ask()
        self.assertEqual((res["lines"], res["state"], res["restartAt"]), (["bye"], "stopped", None))

        self.app.update(state="running", started="2026-12-23T10:00:09Z")
        self.lines += [at(8, "last words"), at(10, "hello again")]
        res = self.ask()
        self.assertEqual(res["lines"], ["last words", "hello again"])
        self.assertEqual((res["restartAt"], res["state"]), (1, "running"))
        self.assertIsNone(self.ask()["restartAt"])

        self.app["state"] = "restarting"
        self.assertEqual(self.ask()["state"], "restarting")

        # A rebuild replaces the container. For a moment there is none.
        self.containers.clear()
        res = self.ask()
        self.assertEqual((res["lines"], res["state"], res["cursor"]), ([], "stopped", "1"))
        self.containers["c" * 64] = {"lines": [at(20, "version 2")], "started": "2026-12-23T10:00:19Z"}
        res = self.ask()
        self.assertEqual((res["lines"], res["restartAt"], res["skipped"]), (["version 2"], 0, False))

    def test_several_containers_are_mixed_by_time(self) -> None:
        self.containers[DB] = {"lines": [at(2, "db ready")], "started": STARTED, "service": "postgres"}
        self.containers["d" * 64] = {"lines": [at(1, "one-time job")], "started": STARTED, "oneoff": "True"}
        self.lines += [at(1, "app waits"), at(3, "app ready")]
        res = self.ask()
        self.assertEqual(
            res["lines"], ["app  | app waits", "postgres  | db ready", "app  | app ready"]
        )
        self.containers[DB]["lines"].append(at(4, "query"))
        self.assertEqual(self.ask()["lines"], ["postgres  | query"])
        # A running database does not make a stopped app look alive.
        self.app["state"] = "exited"
        self.assertEqual(self.ask()["state"], "stopped")

    def test_key_over_two_answers_stays_hidden(self) -> None:
        body = ["MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSj", "AgEAAoIBAQCsecondsecondsecondsecondseco", "c2hvcnQ="]
        pem = ["before", "-----BEGIN PRIVATE KEY-----", *body, "-----END PRIVATE KEY-----", "after"]
        # Cut at every possible place, and also asked after every single line.
        for cut in range(len(pem) + 1):
            for step in (len(pem), 1):
                self.cursor = "start"
                self.lines.clear()
                shown: list[str] = []
                for i, line in enumerate(pem):
                    if i == cut or (i > cut and step == 1):
                        shown += self.ask()["lines"]
                    self.lines.append(at(i, line))
                shown += self.ask()["lines"]
                text = "\n".join(shown)
                for part in body:
                    self.assertNotIn(part, text)
                self.assertEqual(shown, ["before", "[REDACTED_PRIVATE_KEY]", "after"])

    def test_key_that_began_before_the_part_that_was_read(self) -> None:
        self.lines += [at(1, "hello")]
        self.ask(tail=5)
        body = [f"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC{i:04d}" for i in range(40)]
        self.lines += [at(2, "-----BEGIN RSA PRIVATE KEY-----")]
        self.lines += [at(3, line, i) for i, line in enumerate(body)]
        for since in ("start", self.cursor):
            res = self.ask(tail=5, since=since)
            self.assertNotIn("MIIEv", json.dumps(res["lines"]))
        self.lines += [at(4, "-----END RSA PRIVATE KEY-----"), at(5, "fine")]
        self.assertEqual(self.ask(tail=5)["lines"], ["fine"])

    def test_naming_the_key_header_hides_nothing_else(self) -> None:
        self.lines += [at(1, "Expected -----BEGIN PRIVATE KEY-----"), at(2, "Listening"), at(3, "GET / 200")]
        lines = self.ask()["lines"]
        self.assertEqual(lines[1:], ["Listening", "GET / 200"])

    def test_quoted_secret_over_two_answers_stays_hidden(self) -> None:
        self.lines += [at(1, 'DB_PASSWORD="first half')]
        self.assertEqual(self.ask()["lines"], ["DB_PASSWORD=[REDACTED]"])
        self.lines += [at(2, "middle part"), at(3, 'second half"'), at(4, "ready")]
        self.assertEqual(self.ask()["lines"], ["ready"])

    def test_tokens_are_hidden_in_every_answer(self) -> None:
        token = "vpsmcp_supersecret1234567890abcd"
        self.lines += [at(1, "start")]
        self.ask()
        self.lines += [at(2, f"\x1b[32m{token}\x1b[0m ok"), at(3, f"Authorization: Bearer {token}")]
        lines = self.ask()["lines"]
        self.assertNotIn(token, json.dumps(lines))
        self.assertEqual(lines[0], "[REDACTED] ok")
        # A line that Docker cut into parts: the end could be half a token.
        self.lines += [at(4, "PASSWORD=" + "s" * 14_500 + " " + "y" * 1_830 + " " + token)]
        self.assertNotIn("vpsmcp_", json.dumps(self.ask()["lines"]))

    def test_bad_cursors_never_reach_docker(self) -> None:
        good = "1." + "a" * 12 + "-1-2-3"
        for bad in (
            "", "2", "1.", "now", "1; rm -rf /", good + "\n", good + ".--since=1", "--help",
            good.upper(), good.replace("-1-", "--1-"), good.replace("2", "\u0662"),
            "1" + good[1:] * 7, "1." + "a" * 12 + "-1-2-" + "9" * 40, 5, ["1"], True,
        ):
            with self.subTest(bad=bad), self.assertRaises(rb.BridgeRequestError) as ctx:
                self.svc.logs({"slug": "blog", "tail": 10, "since": bad})
            self.assertEqual(ctx.exception.status_code, 400)
        self.assertFalse(os.path.exists(self.calls_path))

        # A made-up but well-formed cursor only decides which of the read lines are new.
        self.lines += [at(1, "one")]
        res = self.ask(since=good)
        self.assertEqual(res["lines"], ["one"])
        self.assertNotIn("a" * 12 + "-1-2-3", json.dumps(self.docker_calls()))

    def test_docker_trouble_is_an_error_and_keeps_the_place(self) -> None:
        self.lines += [at(1, "one")]
        self.ask()
        cursor = self.cursor
        self.lines += [at(2, "PASSWORD=hunter2secret")]
        self.app["exit"] = 1
        with self.assertRaises(rb.BridgeRequestError) as ctx:
            self.ask()
        self.assertEqual(ctx.exception.status_code, 502)
        self.assertNotIn("hunter2", str(ctx.exception))
        del self.app["exit"]
        self.assertEqual(self.cursor, cursor)
        self.assertEqual(self.ask()["lines"], ["PASSWORD=[REDACTED]"])
        with self.assertRaises(rb.BridgeRequestError) as missing:
            self.svc.logs({"slug": "nothing", "since": "start"})
        self.assertEqual(missing.exception.status_code, 404)


if __name__ == "__main__":
    unittest.main()
