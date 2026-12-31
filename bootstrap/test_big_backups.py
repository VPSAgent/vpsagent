#!/usr/bin/env python3
"""Tests for backups and restores of any size (BigBackups in bootstrap/runtime-bridge.py)."""

from __future__ import annotations

import base64
import errno
import gzip
import hashlib
import http.client
import importlib.util
import io
import json
import os
import shutil
import sqlite3
import stat
import sys
import tarfile
import tempfile
import threading
import time
import unittest
from http.server import ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable
from unittest import mock

HERE = Path(__file__).resolve().parent
SPEC = importlib.util.spec_from_file_location("runtime_bridge_big", HERE / "runtime-bridge.py")
assert SPEC and SPEC.loader
rb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rb)

# A Docker on the machine that runs the tests must never answer instead of the fake ones.
os.environ["VPSAGENT_DOCKER_SOCKET"] = "/nonexistent/vpsagent-tests/docker.sock"

# One test really flushes; elsewhere waiting for the disk takes long and proves nothing.
WITH_REAL_FLUSH = {"test_workspace_is_optional_and_restored_with_the_data"}

FAKE_DOCKER = '''
import json, os, sys, time
home = os.path.dirname(os.path.abspath(__file__))
def read(name, default):
    try:
        return json.load(open(os.path.join(home, name)))
    except FileNotFoundError:
        return default
rules = read("rules.json", {})
args = sys.argv[1:]
with open(os.path.join(home, "calls.log"), "a") as log:
    log.write(json.dumps(args) + "\\n")
if args[:1] != ["compose"]:
    sys.exit(0)
app = os.path.join(rules["apps"], args[args.index("-p") + 1][len("vpsagent-"):]) if "apps" in rules else ""
rest = args[args.index("-f") + 2:] if "-f" in args else args[3:]
state = os.path.join(home, "stopped")
if rest[0] == "ps":
    running = "exited" if os.path.exists(state) or rules.get("status") == "exited" else "running"
    print(json.dumps([{"Service": s, "Name": s, "State": running} for s in rules.get("services", ["app"])]))
elif rest[0] == "stop":
    if rules.get("fail") == "stop":
        sys.exit("cannot stop")
    open(state, "w").close()
elif rest[0] == "up":
    if rules.get("fail") == "up" and rest[-1] != "postgres" and "--wait" in rest:
        sys.exit("cannot start")
    if os.path.exists(state):
        os.unlink(state)
    if rules.get("fail") == "status" and "--wait" in rest and rest[-1] != "postgres":
        open(state, "w").close()
    if rest[-1] == "postgres":
        os.makedirs(os.path.join(app, "data", "postgres"), exist_ok=True)
elif rest[0] == "exec":
    command = rest[-1]
    if "pg_dump" in command:
        if rules.get("fail") == "dump":
            sys.exit("pg_dump: error: password=hunter2hunter2 connection lost")
        if rules.get("fail") == "dump-text":
            print("WARNING: something else")
            sys.exit(0)
        out = sys.stdout.buffer
        out.write(b"PGDMP" + open(os.path.join(app, "data", "postgres", "db"), "rb").read())
        out.flush()
        time.sleep(rules.get("dumpSeconds", 0))
    elif "pg_restore" in command:
        if rules.get("fail") == "pg_restore":
            sys.exit("bad dump")
        with open(os.path.join(app, "data", "postgres", "db"), "wb") as db:
            db.write(sys.stdin.buffer.read()[5:])
    elif "pg_database_size" in command:
        print(rules.get("databaseBytes", 1234))
'''


def tree(root: str) -> dict[str, Any]:
    """Everything that matters about a folder: names, kinds, contents, permissions, times."""
    found: dict[str, Any] = {}
    for folder, names, files in os.walk(root):
        for name in [*names, *files]:
            path = os.path.join(folder, name)
            info = os.lstat(path)
            key = os.path.relpath(path, root)
            if stat.S_ISLNK(info.st_mode):
                found[key] = ("link", os.readlink(path))
            elif stat.S_ISDIR(info.st_mode):
                found[key] = ("folder", stat.S_IMODE(info.st_mode))
            else:
                found[key] = ("file", Path(path).read_bytes(), stat.S_IMODE(info.st_mode), int(info.st_mtime))
    return found


class Frames:
    """What the control panel does with the frames of a backup."""

    def __init__(self) -> None:
        self.raw = b""
        self.on_write: Callable[[], None] | None = None

    def start(self) -> Callable[[bytes], int]:
        def write(data: bytes) -> int:
            if self.on_write:
                self.on_write()
            self.raw += data
            return len(data)
        return write

    # Also usable in place of `BackupFrames` for tests inside one process.
    def send(self, kind: bytes, payload: Any) -> None:
        body = payload if isinstance(payload, bytes) else json.dumps(payload).encode()
        self.raw += rb.BW_FRAME.pack(kind, len(body)) + body

    def beat(self, progress: Any) -> None:
        pass

    def split(self) -> list[tuple[bytes, bytes]]:
        found, at = [], 0
        while at < len(self.raw):
            kind, size = rb.BW_FRAME.unpack_from(self.raw, at)
            at += rb.BW_FRAME.size
            found.append((kind, self.raw[at : at + size]))
            at += size
        return found

    def last(self) -> tuple[str, dict[str, Any]]:
        kind, body = self.split()[-1]
        return kind.decode(), json.loads(body)

    def archive(self) -> bytes:
        return b"".join(body for kind, body in self.split() if kind == b"D")


class BigBackupCase(unittest.TestCase):
    def setUp(self) -> None:
        is_flushing = self._testMethodName in WITH_REAL_FLUSH
        self.home = tempfile.mkdtemp(prefix="vpsagent-big-")
        self.addCleanup(shutil.rmtree, self.home, True)
        temporary = mock.patch.object(tempfile, "tempdir", self.home)
        temporary.start()
        self.addCleanup(temporary.stop)
        self.apps = os.path.join(self.home, "apps")
        if is_flushing and os.path.isdir("/dev/shm"):
            # In memory, or the flush also waits for whatever else this computer is writing.
            self.apps = tempfile.mkdtemp(prefix="vpsagent-big-", dir="/dev/shm")
            self.addCleanup(shutil.rmtree, self.apps, True)
        os.makedirs(self.apps, exist_ok=True)
        Path(self.home, "docker.py").write_text(FAKE_DOCKER)
        docker = os.path.join(self.home, "docker")
        Path(docker).write_text(f'#!/bin/sh\nexec "{sys.executable}" "{self.home}/docker.py" "$@"\n')
        os.chmod(docker, 0o755)
        self.rules()
        self.svc = self.service()
        self.big = self.svc.big_backups
        # A test disk has room, no matter how full the machine is.
        reserve = mock.patch.object(rb.BigBackups, "_reserve", return_value=1024 * 1024)
        reserve.start()
        self.addCleanup(reserve.stop)
        if not is_flushing:
            flush = '["sync", "-f", '
            self.assertEqual(rb._BACKUP_WORKER_SOURCE.count(flush), 1)
            for patch in (
                mock.patch.object(rb, "_BACKUP_WORKER_SOURCE", rb._BACKUP_WORKER_SOURCE.replace(flush, '["true", ')),
                mock.patch.object(rb.os, "fsync"),
            ):
                patch.start()
                self.addCleanup(patch.stop)

    def service(self) -> Any:
        for folder in ("caddy/apps.d", "caddy/core.d", "root"):
            os.makedirs(os.path.join(self.home, folder), exist_ok=True)
        return rb.RuntimeService(
            apps_root=self.apps, caddy_apps_dir=f"{self.home}/caddy/apps.d",
            caddy_core_dir=f"{self.home}/caddy/core.d", caddy_container="vpsagent-caddy",
            docker_bin=f"{self.home}/docker", git_bin="/bin/true", vpsagent_root=f"{self.home}/root",
            runtime_token="big-backup-test-token", enable_host_admin=False,
        )

    def rules(self, **rules: Any) -> None:
        Path(self.home, "rules.json").write_text(json.dumps({"apps": self.apps, **rules}))

    def calls(self) -> list[list[str]]:
        log = Path(self.home, "calls.log")
        return [json.loads(line) for line in log.read_text().splitlines()] if log.exists() else []

    def app(self, slug: str = "notes", *, postgres: bool = False, redis: bool = False) -> str:
        app_dir = os.path.join(self.apps, slug)
        os.makedirs(os.path.join(app_dir, "data"))

        def service(name: str, image: str, mount: str) -> list[str]:
            return [
                f"  {name}:", f'    image: "{image}"', f'    container_name: "vpsagent-app-{slug}-{name}"',
                "    restart: unless-stopped", "    volumes:", f"      - {mount}:rw", '    cpus: "0.5"',
                '    mem_limit: "256m"', "    cap_drop:", "      - ALL", "    security_opt:",
                "      - no-new-privileges:true", "    networks:", "      - app_net",
            ]
        lines = ["services:", *service("app", f"vpsagent-app-{slug}:latest", "./data:/app/data")]
        lines[3] = f'    container_name: "vpsagent-app-{slug}"'
        services = ["app"]
        if postgres:
            services.append("postgres")
            lines += service("postgres", "postgres:16-alpine", "./data/postgres:/var/lib/postgresql/data")
            os.makedirs(os.path.join(app_dir, "data", "postgres"))
            Path(app_dir, "data", "postgres", "db").write_bytes(b"rows of the live database")
        if redis:
            services.append("redis")
            lines += service("redis", "redis:7-alpine", "./data/redis:/data")
        lines += ["networks:", "  app_net:", "    driver: bridge", ""]
        Path(app_dir, "docker-compose.yml").write_text("\n".join(lines))
        self.services = services
        self.rules(services=services)
        return app_dir

    def backup(self, slug: str = "notes", *, workspace: bool = False) -> tuple[bytes, dict[str, Any]]:
        frames = Frames()
        self.big.stream_backup({"slug": slug, "workspace": workspace}, frames.start)
        kind, result = frames.last()
        self.assertEqual(kind, "Z", result)
        data = frames.archive()
        self.assertEqual(result["sha256"], hashlib.sha256(data).hexdigest())
        self.assertEqual(result["archiveBytes"], len(data))
        return data, result

    def wanted(self, data: bytes, result: dict[str, Any], **changes: Any) -> dict[str, Any]:
        return {
            "slug": "notes", "transfer": "ab" * 16, "folders": ["data"], "sha256": hashlib.sha256(data).hexdigest(),
            "length": len(data), "unpackedBytes": result["bytes"], "entries": result["entries"],
            "databaseBytes": 0, **changes,
        }

    def receive(self, data: bytes, result: dict[str, Any], **changes: Any) -> dict[str, Any]:
        wanted = self.wanted(data, result, **changes)
        return self.big.receive(wanted, wanted["length"], io.BytesIO(data).read)

    def apply(self) -> tuple[str, dict[str, Any]]:
        frames = Frames()
        self.big.apply({"slug": "notes", "transfer": "ab" * 16}, frames.start)
        return frames.last()

    def assert_no_leftovers(self, app_dir: str) -> None:
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline:
            left = [name for name in os.listdir(app_dir) if name.startswith(".restoring-")]
            if not left:
                return
            time.sleep(0.05)
        self.fail(f"left behind: {left}")


class BackupAndRestoreTests(BigBackupCase):
    def fill(self, app_dir: str) -> None:
        data = Path(app_dir, "data")
        (data / "hello.txt").write_text("hello")
        (data / "empty").write_bytes(b"")
        (data / "empty folder").mkdir()
        (data / "private").mkdir(mode=0o700)
        (data / "private" / "run.sh").write_text("#!/bin/sh\n")
        os.chmod(data / "private" / "run.sh", 0o750)
        (data / "línea\nnueva ☃").write_text("odd name")
        Path(os.fsdecode(os.fsencode(str(data)) + b"/not-utf8-\xff\xfe")).write_text("raw name")
        deep = data.joinpath(*(["a-rather-long-folder-name"] * 12))
        deep.mkdir(parents=True)
        (deep / ("x" * 200)).write_text("deep")
        (data / "big.bin").write_bytes(os.urandom(1024 * 1024) * 20 + b"tail")
        (data / "link").symlink_to("hello.txt")
        (data / "outside").symlink_to("/etc/passwd")
        (data / "folder-link").symlink_to("private")
        os.link(data / "hello.txt", data / "second-name")
        os.utime(data / "hello.txt", (1_700_000_000, 1_700_000_000))

    def test_round_trip_keeps_everything_and_leaves_secrets_where_they_are(self) -> None:
        app_dir = self.app()
        self.fill(app_dir)
        saved = tree(os.path.join(app_dir, "data"))
        Path(app_dir, "data", ".env").write_text("TOP_SECRET=old")
        Path(app_dir, "data", "private", "site.key").write_text("old key")
        data, result = self.backup()
        self.assertEqual(result["leftOut"], 2)
        self.assertEqual(result["changed"], 0)
        plain = gzip.decompress(data)
        self.assertNotIn(b"TOP_SECRET", plain)
        self.assertNotIn(b"old key", plain)

        # Life goes on after the backup.
        Path(app_dir, "data", ".env").write_text("TOP_SECRET=new")
        Path(app_dir, "data", "hello.txt").write_text("changed later")
        Path(app_dir, "data", "added-later").write_text("x")
        shutil.rmtree(os.path.join(app_dir, "data", "empty folder"))
        os.mkdir(os.path.join(app_dir, "workspace"))
        Path(app_dir, "workspace", "project").write_text("not in this backup")

        self.assertEqual(self.receive(data, result)["ready"], True)
        self.assertEqual(Path(app_dir, "data", "hello.txt").read_text(), "changed later")
        self.assertFalse(any("stop" in call for call in self.calls()))
        self.assertEqual(self.apply(), ("Z", {"restored": True}))

        now = tree(os.path.join(app_dir, "data"))
        # Never part of a backup, so the current ones stay.
        self.assertEqual(now.pop(".env")[1], b"TOP_SECRET=new")
        self.assertEqual(now.pop(os.path.join("private", "site.key"))[1], b"old key")
        self.assertEqual(now, saved)
        self.assertEqual(Path(app_dir, "workspace", "project").read_text(), "not in this backup")
        self.assertEqual(self.big.outcome({"transfer": "ab" * 16})["state"], "done")
        self.assert_no_leftovers(app_dir)

    def test_workspace_is_optional_and_restored_with_the_data(self) -> None:
        app_dir = self.app()
        os.mkdir(os.path.join(app_dir, "workspace"))
        Path(app_dir, "workspace", "code.py").write_text("v1")
        size = self.big.measure({"slug": "notes"})
        self.assertEqual(sorted(size["folders"]), ["data", "workspace"])
        self.assertEqual(size["folders"]["workspace"], {"bytes": 2, "files": 1, "entries": 1, "complete": True})
        self.assertFalse(size["hasDatabase"])
        self.assertGreater(size["freeBytes"], 0)

        without, _ = self.backup()
        self.assertNotIn(b"code.py", gzip.decompress(without))
        data, result = self.backup(workspace=True)
        Path(app_dir, "workspace", "code.py").write_text("v2")
        self.receive(data, result, folders=["data", "workspace"])
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertEqual(Path(app_dir, "workspace", "code.py").read_text(), "v1")

    def test_databases_are_copied_by_their_own_tools(self) -> None:
        app_dir = self.app(postgres=True, redis=True)
        redis = Path(app_dir, "data", "redis", "appendonlydir")
        redis.mkdir(parents=True)
        (redis / "appendonly.aof.manifest").write_text("file appendonly.aof.1.base.rdb seq 1 type b\n")
        (redis / "appendonly.aof.1.base.rdb").write_bytes(b"REDIS-base")
        (redis / "temp-rewriteaof-7.aof").write_bytes(b"half written")
        big_database = os.urandom(5 * 1024 * 1024)
        Path(app_dir, "data", "postgres", "db").write_bytes(big_database)
        data, result = self.backup()
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            names = archive.getnames()
        self.assertEqual(names[:3], ["manifest.json", "postgres.dump/000000", "postgres.dump/000001"])
        self.assertFalse(any(name.startswith("data/postgres") or "temp-rewriteaof" in name for name in names))
        self.assertIn("data/redis/appendonlydir/appendonly.aof.1.base.rdb", names)
        self.assertEqual(self.big.measure({"slug": "notes"})["databaseBytes"], 1234)

        Path(app_dir, "data", "postgres", "db").write_bytes(b"later")
        shutil.rmtree(redis)
        self.receive(data, result, databaseBytes=1234)
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertEqual(Path(app_dir, "data", "postgres", "db").read_bytes(), big_database)
        self.assertEqual((redis / "appendonly.aof.1.base.rdb").read_bytes(), b"REDIS-base")

    def test_database_problems_stop_the_backup_with_a_reason(self) -> None:
        self.app(postgres=True)
        for fail, reason in (("dump", "Could not copy the database"), ("dump-text", "unexpected answer")):
            self.rules(services=self.services, fail=fail)
            frames = Frames()
            self.big.stream_backup({"slug": "notes"}, frames.start)
            kind, result = frames.last()
            self.assertEqual((kind, result["status"]), ("E", 502))
            self.assertIn(reason, result["error"])
            self.assertNotIn("hunter2", result["error"])
            self.assertTrue(any("pg_terminate_backend" in call[-1] for call in self.calls()))
        self.rules(services=self.services, status="exited")
        frames = Frames()
        with self.assertRaises(rb.BridgeRequestError) as caught:
            self.big.stream_backup({"slug": "notes"}, frames.start)
        self.assertEqual((caught.exception.status_code, frames.raw), (409, b""))

    def test_only_one_at_a_time_and_the_app_stays_free(self) -> None:
        app_dir = self.app()
        self.fill(app_dir)
        checked: list[str] = []

        def during() -> None:
            if checked:
                return
            checked.append("yes")
            with self.assertRaises(rb.BridgeRequestError) as caught:
                self.big.stream_backup({"slug": "notes"}, Frames().start)
            self.assertEqual(caught.exception.status_code, 409)
            with self.assertRaises(rb.BridgeRequestError):
                self.svc.restore_recovery_point({"slug": "notes", "transfer": "a" * 32, "sha256": "0" * 64})
            self.assertEqual(self.svc.lifecycle({"slug": "notes", "action": "restart"})["status"], "running")

        frames = Frames()
        frames.on_write = during
        self.big.stream_backup({"slug": "notes"}, frames.start)
        self.assertEqual((frames.last()[0], checked), ("Z", ["yes"]))

    def test_a_deleted_app_never_counts_as_a_complete_backup(self) -> None:
        app_dir = self.app()
        self.fill(app_dir)
        done = threading.Event()

        def delete() -> None:
            if not done.is_set():
                done.set()
                threading.Thread(target=self.svc.remove_workload, args=({"slug": "notes", "removeFiles": True},)).start()
                time.sleep(0.5)

        frames = Frames()
        frames.on_write = delete
        self.big.stream_backup({"slug": "notes"}, frames.start)
        self.assertEqual(frames.last(), ("E", {"status": 502, "error": "The app was deleted meanwhile."}))

        # Also when the folders are swapped behind our back.
        other = self.app("other")
        frames = Frames()
        frames.on_write = lambda: (shutil.rmtree(other + "/data", True), os.makedirs(other + "/data", exist_ok=True))
        self.big.stream_backup({"slug": "other"}, frames.start)
        self.assertEqual(frames.last()[0], "E")

    def test_hanging_up_ends_the_worker_and_frees_the_slot(self) -> None:
        app_dir = self.app(postgres=True)
        self.rules(services=self.services, dumpSeconds=60)
        Path(app_dir, "data", "postgres", "db").write_bytes(b"x" * 100)

        def gone() -> Callable[[bytes], int]:
            def write(_data: bytes) -> int:
                raise BrokenPipeError
            return write

        started = time.monotonic()
        self.big.stream_backup({"slug": "notes"}, gone)
        self.assertLess(time.monotonic() - started, 30)
        self.assertIsNone(self.big._job)
        self.assertTrue(any("pg_terminate_backend" in call[-1] for call in self.calls()))
        left = [name for name in os.listdir(tempfile.gettempdir()) if name.startswith("vpsagent-notes-")]
        self.assertEqual(left, [])

    def test_limits(self) -> None:
        app_dir = self.app()
        self.fill(app_dir)
        for name, value, reason in (
            ("MAX_BIG_BACKUP_BYTES", 1000, "larger than"), ("MAX_BIG_BACKUP_ENTRIES", 3, "more files than"),
        ):
            with mock.patch.object(rb, name, value):
                frames = Frames()
                self.big.stream_backup({"slug": "notes"}, frames.start)
                kind, result = frames.last()
                self.assertEqual((kind, result["status"]), ("E", 413))
                self.assertIn(reason, result["error"])

    def test_measuring_stops_at_the_time_limit(self) -> None:
        app_dir = self.app()
        job = {
            "appDir": app_dir, "folders": ["data"], "skip": [], "seconds": 0,
            "secretNames": [], "secretPattern": "x^",
        }
        Path(app_dir, "data", "file").write_text("x")
        result = rb.BackupMeasure(job, Frames()).run()
        self.assertEqual(result["folders"]["data"]["complete"], False)

    def test_health_says_that_big_backups_work(self) -> None:
        self.assertIn('"bigBackups": 2', (HERE / "runtime-bridge.py").read_text())


class ChangingFilesTests(BigBackupCase):
    """The collector inside this process, so that a test can change files at the right moment."""

    def collect(self, app_dir: str, meddle: Callable[[str], None], services: list[str] | None = None
                ) -> tuple[bytes, dict[str, Any]]:
        frames = Frames()
        job = {
            "slug": "notes", "appDir": app_dir, "folders": ["data"], "services": services or ["app"], "skip": [],
            "dump": None, "secretNames": sorted(rb.SECRET_FILE_BASENAMES),
            "secretPattern": rb.BACKUP_SECRET_BASENAME_RE.pattern, "maxBytes": 10**10, "maxEntries": 10**6,
        }
        archive = rb.BackupArchive(frames)
        head = archive.head

        def spying_head(name: str, *args: Any, **kwargs: Any) -> None:
            head(name, *args, **kwargs)
            meddle(name)

        archive.head = spying_head
        with mock.patch.object(rb, "BW_SMALL_FILE", 64 * 1024), mock.patch.object(rb.time, "sleep"):
            result = rb.BackupCollector(job, frames, archive).run()
        return frames.archive(), result

    def restored(self, app_dir: str, data: bytes, result: dict[str, Any]) -> Path:
        self.receive(data, result)
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        return Path(app_dir, "data")

    def test_a_file_that_changes_while_it_is_read_is_sent_again(self) -> None:
        app_dir = self.app()
        path = Path(app_dir, "data", "video.bin")
        path.write_bytes(b"a" * 500_000)
        os.utime(path, (1_700_000_000, 1_700_000_000))

        def meddle(name: str) -> None:
            if name == "data/video.bin":
                path.write_bytes(b"b" * 400_000)  # Also shorter than announced.

        data, result = self.collect(app_dir, meddle)
        self.assertEqual(result["changed"], 0)
        self.assertEqual((self.restored(app_dir, data, result) / "video.bin").read_bytes(), b"b" * 400_000)

    def test_a_file_that_changes_and_disappears_is_not_restored_half(self) -> None:
        app_dir = self.app()
        path = Path(app_dir, "data", "download.part")
        path.write_bytes(b"a" * 500_000)

        def meddle(name: str) -> None:
            if name == "data/download.part":
                path.write_bytes(b"b")
                path.unlink()

        data, result = self.collect(app_dir, meddle)
        self.assertEqual(result["changed"], 0)
        self.assertFalse((self.restored(app_dir, data, result) / "download.part").exists())

    def test_a_file_that_never_rests_is_kept_and_reported(self) -> None:
        app_dir = self.app()
        path = Path(app_dir, "data", "busy.log")
        path.write_bytes(b"0" * 100_000)
        turn = [0]

        def meddle(name: str) -> None:
            if name.endswith("busy.log"):
                turn[0] += 1
                with open(path, "ab") as log:
                    log.write(b"%d" % turn[0])

        data, result = self.collect(app_dir, meddle)
        self.assertEqual((result["changed"], result["changedNames"]), (1, ["data/busy.log"]))
        self.assertTrue((self.restored(app_dir, data, result) / "busy.log").read_bytes().startswith(b"0" * 100_000))

    def test_files_that_vanish_are_skipped(self) -> None:
        app_dir = self.app()
        for number in range(20):
            Path(app_dir, "data", f"tmp-{number}").write_text("x")

        def meddle(name: str) -> None:
            for file in Path(app_dir, "data").glob("tmp-*"):
                file.unlink()

        data, result = self.collect(app_dir, meddle)
        self.assertEqual(result["changed"], 0)
        self.receive(data, result)

    def test_a_large_sqlite_database_is_never_mixed_from_two_moments(self) -> None:
        app_dir = self.app()
        path = os.path.join(app_dir, "data", "state.sqlite")
        live = sqlite3.connect(path, isolation_level=None)
        self.addCleanup(live.close)
        live.executescript(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; PRAGMA synchronous=OFF;"
            "CREATE TABLE a(n INTEGER, fill BLOB); CREATE TABLE b(n INTEGER, fill BLOB);"
        )

        def change(n: int) -> None:
            live.execute("BEGIN")
            for table in ("a", "b"):
                live.execute(f"INSERT INTO {table} VALUES (?, randomblob(40000))", (n,))
            live.execute("COMMIT")

        for n in range(10):
            change(n)
        live.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        turn = [0]

        def meddle(name: str) -> None:
            # Moves changes into the database file while it is being read, the first two times.
            if name.endswith("state.sqlite") and turn[0] < 2:
                turn[0] += 1
                for n in range(100 * turn[0], 100 * turn[0] + 5):
                    change(n)
                live.execute("PRAGMA wal_checkpoint(TRUNCATE)")
                change(100 * turn[0] + 50)

        data, result = self.collect(app_dir, meddle)
        self.assertEqual((result["changed"], turn[0]), (0, 2))
        folder = self.restored(app_dir, data, result)
        copy = sqlite3.connect(folder / "state.sqlite")
        self.addCleanup(copy.close)
        self.assertEqual(copy.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        rows = [copy.execute(f"SELECT count(*), sum(n) FROM {table}").fetchone() for table in ("a", "b")]
        self.assertEqual(rows[0], rows[1])
        self.assertEqual(rows[0][0], 10 + 5 + 1 + 5 + 1)
        self.assertFalse((folder / "state.sqlite-shm").is_symlink())

    def test_a_busy_sqlite_database_restores_whole(self) -> None:
        """The real worker against a real writer that never pauses."""
        app_dir = self.app()
        path = os.path.join(app_dir, "data", "state.sqlite")
        setup = sqlite3.connect(path)
        setup.executescript("PRAGMA journal_mode=WAL; CREATE TABLE a(n INTEGER); CREATE TABLE b(n INTEGER);")
        setup.close()
        stop = threading.Event()
        committed = [0]

        def write() -> None:
            live = sqlite3.connect(path, isolation_level=None)
            live.execute("PRAGMA synchronous=OFF")  # Only matters for power cuts.
            n = 0
            while not stop.is_set():
                n += 1
                live.execute("BEGIN")
                live.execute("INSERT INTO a VALUES (?)", (n,))
                live.execute("INSERT INTO b VALUES (?)", (n,))
                live.execute("COMMIT")
                committed[0] = n
                if n % 7 == 0:
                    live.execute("PRAGMA wal_checkpoint(RESTART)")
                time.sleep(0.004)
            live.close()

        writer = threading.Thread(target=write)
        writer.start()
        try:
            while committed[0] < 50:
                time.sleep(0.01)
            at_start = committed[0]
            data, result = self.backup()
        finally:
            stop.set()
            writer.join()
        self.receive(data, result)
        self.apply()
        copy = sqlite3.connect(path)
        self.addCleanup(copy.close)
        self.assertEqual(copy.execute("PRAGMA integrity_check").fetchone(), ("ok",))
        if result["changed"] == 0:
            rows = [copy.execute(f"SELECT count(*), sum(n) FROM {table}").fetchone() for table in ("a", "b")]
            self.assertEqual(rows[0], rows[1])
            self.assertGreaterEqual(rows[0][0], at_start)

    def test_redis_files_are_from_one_generation(self) -> None:
        app_dir = self.app(redis=True)
        folder = Path(app_dir, "data", "redis", "appendonlydir")
        folder.mkdir(parents=True)

        def generation(n: int) -> None:
            (folder / f"appendonly.aof.{n}.base.rdb").write_bytes(b"base %d" % n)
            (folder / f"appendonly.aof.{n}.incr.aof").write_bytes(b"incr %d" % n * 30_000)
            (folder / "new").write_text(f"base {n} incr {n}")
            (folder / "new").rename(folder / "appendonly.aof.manifest")
            for old in folder.glob(f"appendonly.aof.{n - 1}.*"):
                old.unlink()

        generation(1)
        turn = [1]

        def meddle(name: str) -> None:
            if "/redis/" in name and turn[0] < 6:
                turn[0] += 1
                generation(turn[0])

        data, result = self.collect(app_dir, meddle, services=self.services)
        # Unpacked by hand: the live app has moved on, which is the point.
        with tarfile.open(fileobj=io.BytesIO(data), mode="r:gz") as archive:
            names = {name.rsplit("/", 1)[1]: archive.extractfile(name).read()
                     for name in archive.getnames() if name.startswith("data/redis/appendonlydir/")}
        self.assertEqual(names, {
            "appendonly.aof.manifest": b"base 1 incr 1", "appendonly.aof.1.base.rdb": b"base 1",
            "appendonly.aof.1.incr.aof": b"incr 1" * 30_000,
        })


class HostileArchiveTests(BigBackupCase):
    def pack(self, entries: list[tuple[tarfile.TarInfo, bytes]], *, manifest: Any = None, summary: Any = None,
             services: list[str] | None = None) -> tuple[bytes, dict[str, Any]]:
        details = {"entries": len(entries), "bytes": sum(info.size for info, _ in entries)}
        out = io.BytesIO()
        with tarfile.open(fileobj=out, mode="w:gz", format=tarfile.PAX_FORMAT) as archive:
            def add(name: str, value: Any) -> None:
                body = value if isinstance(value, bytes) else json.dumps(value).encode()
                info = tarfile.TarInfo(name)
                info.size = len(body)
                archive.addfile(info, io.BytesIO(body))
            add("manifest.json", manifest or {
                "format": rb.BIG_BACKUP_FORMAT, "slug": "notes", "services": services or ["app"], "folders": ["data"],
            })
            for info, body in entries:
                archive.addfile(info, io.BytesIO(body))
            if summary is not False:
                add("summary.json", summary or details)
        return out.getvalue(), details

    @staticmethod
    def entry(name: str, body: bytes = b"x", kind: bytes = tarfile.REGTYPE, link: str = "") -> tuple[tarfile.TarInfo, bytes]:
        info = tarfile.TarInfo(name)
        info.type, info.linkname = kind, link
        info.size = len(body) if kind == tarfile.REGTYPE else 0
        return info, body if kind == tarfile.REGTYPE else b""

    def refuse(self, data: bytes, details: dict[str, Any], **changes: Any) -> str:
        before = tree(os.path.join(self.apps, "notes"))
        with self.assertRaises(rb.BridgeRequestError) as caught:
            self.receive(data, details, **changes)
        self.assert_no_leftovers(os.path.join(self.apps, "notes"))
        self.assertEqual(tree(os.path.join(self.apps, "notes")), before)
        self.assertFalse(any("stop" in call for call in self.calls()))
        self.assertEqual(self.big.outcome({"transfer": "ab" * 16})["error"], str(caught.exception))
        self.assertEqual(self.apply_error(), 409)
        return f"{caught.exception.status_code} {caught.exception}"

    def apply_error(self) -> int:
        with self.assertRaises(rb.BridgeRequestError) as caught:
            self.apply()
        return caught.exception.status_code

    def test_refused_entries_change_nothing(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "live").write_text("live")
        victim = Path(self.home, "victim")
        victim.write_text("safe")
        entry = self.entry
        huge = tarfile.TarInfo("data/huge")
        huge.pax_headers = {"comment": "c" * 70_000}
        sparse = tarfile.TarInfo("data/sparse")
        sparse.pax_headers = {"GNU.sparse.major": "1", "GNU.sparse.minor": "0", "GNU.sparse.realsize": "99"}
        cases: dict[str, list[tuple[tarfile.TarInfo, bytes]]] = {
            "parent": [entry("data/../../victim")],
            "absolute": [entry("/data/x")],
            "dot": [entry("data/./x")],
            "other folder": [entry("docker-compose.yml")],
            "workspace that was not announced": [entry("workspace/x")],
            "secret": [entry("data/.env")],
            "secret folder": [entry("data/a.pem/x")],
            "through a link": [entry("data/a", kind=tarfile.SYMTYPE, link=self.home), entry("data/a/victim")],
            "folder over a link": [entry("data/a", kind=tarfile.SYMTYPE, link=self.home),
                                   entry("data/a", kind=tarfile.DIRTYPE)],
            "again through a link": [entry("data/a", kind=tarfile.SYMTYPE, link=self.home),
                                     entry("again-gone/data/a/victim", b"")],
            "empty link": [entry("data/a", kind=tarfile.SYMTYPE, link="")],
            "hard link": [entry("data/a", kind=tarfile.LNKTYPE, link="data/b")],
            "device": [entry("data/a", kind=tarfile.CHRTYPE)],
            "pipe": [entry("data/a", kind=tarfile.FIFOTYPE)],
            "twice": [entry("data/a"), entry("data/a")],
            "file as folder": [entry("data/a"), entry("data/a/b")],
            "root as file": [entry("data")],
            "root as link": [entry("data", kind=tarfile.SYMTYPE, link=self.home)],
            "dump without postgres": [entry("postgres.dump/000000")],
            "oversized header": [(huge, b"")],
            "sparse": [(sparse, b"")],
            "deleting a folder": [entry("again/data", b"")],
        }
        for name, entries in cases.items():
            with self.subTest(name):
                self.assertTrue(self.refuse(*self.pack(entries)).startswith("400 "), name)
                self.assertEqual(victim.read_text(), "safe")

    def test_archives_that_do_not_belong_here_or_are_incomplete(self) -> None:
        self.app()
        good = [self.entry("data/a")]
        manifest = {"format": rb.BIG_BACKUP_FORMAT, "slug": "notes", "services": ["app"], "folders": ["data"]}
        for name, changed in (
            ("other app", {"slug": "other"}), ("other services", {"services": ["app", "postgres"]}),
            ("other folders", {"folders": []}), ("other format", {"format": "vpsagent-recovery-1"}),
        ):
            with self.subTest(name):
                self.assertTrue(self.refuse(*self.pack(good, manifest={**manifest, **changed})).startswith("400 "))
        with self.subTest("no summary"):
            self.refuse(*self.pack(good, summary=False))
        with self.subTest("wrong summary"):
            self.refuse(*self.pack(good, summary={"entries": 2, "bytes": 1}))
        with self.subTest("more after the summary"):
            data, details = self.pack([*good, self.entry("summary.json", b'{"entries": 1, "bytes": 1}'), self.entry("data/b")],
                                      summary=False)
            self.refuse(data, details)
        data, details = self.pack(good)
        with self.subTest("cut off"):
            self.assertIn("cut off", self.refuse(data[:-20], details, length=len(data)))
        with self.subTest("wrong fingerprint"):
            self.assertIn("checksum", self.refuse(data, details, sha256="0" * 64))
        with self.subTest("not compressed"):
            self.refuse(b"nonsense" * 100, details)
        with self.subTest("cut inside, but announced that way"):
            self.refuse(data[: len(data) // 2], details)
        with self.subTest("more than announced"):
            self.refuse(data, {"entries": 1, "bytes": 0})
        with self.subTest("endless zeros after the end"):
            self.refuse(data + gzip.compress(bytes(5 * 1024 * 1024)), details)
        with self.subTest("more bytes than announced files"):
            self.refuse(data, {"entries": 0, "bytes": 1})

    def test_postgres_archives_need_the_dump_in_order(self) -> None:
        self.app(postgres=True)
        services = ["app", "postgres"]
        for entries in (
            [self.entry("data/a")],
            [self.entry("postgres.dump/000001")],
            [self.entry("postgres.dump/000000"), self.entry("postgres.dump/000002")],
            [self.entry("postgres.dump/000000"), self.entry("data/postgres/PG_VERSION")],
        ):
            self.assertTrue(self.refuse(*self.pack(entries, services=services)).startswith("400 "))

    def test_memory_stays_small_with_many_files(self) -> None:
        app_dir = self.app()
        many = [self.entry(f"data/f{number}", b"") for number in range(20_000)]
        data, details = self.pack(many)
        self.receive(data, details)
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertEqual(len(os.listdir(os.path.join(app_dir, "data"))), 20_000)


class FailingRestoreTests(BigBackupCase):
    def prepared(self) -> tuple[str, dict[str, Any]]:
        app_dir = self.app(postgres=True)
        Path(app_dir, "data", "file").write_text("old")
        data, result = self.backup()
        Path(app_dir, "data", "file").write_text("live")
        Path(app_dir, "data", "postgres", "db").write_bytes(b"live rows")
        self.receive(data, result, databaseBytes=100)
        return app_dir, tree(os.path.join(app_dir, "data"))

    def assert_back(self, app_dir: str, before: dict[str, Any]) -> None:
        self.assertEqual(tree(os.path.join(app_dir, "data")), before)
        self.assertFalse(os.path.exists(os.path.join(self.home, "stopped")), "the app was not started again")
        self.assert_no_leftovers(app_dir)

    def test_every_stage_that_docker_can_fail(self) -> None:
        for fail in ("stop", "pg_restore", "up", "status"):
            with self.subTest(fail):
                shutil.rmtree(os.path.join(self.apps, "notes"), True)
                app_dir, before = self.prepared()
                self.rules(services=self.services, fail=fail)
                kind, result = self.apply()
                self.assertEqual(kind, "E", result)
                self.assertIn("the app is back as it was", result["error"])
                self.assert_back(app_dir, before)
                self.assertEqual(self.big.outcome({"transfer": "ab" * 16})["state"], "failed")
                self.rules(services=self.services)

    def test_every_rename_and_save_that_the_disk_can_fail(self) -> None:
        for number in range(1, 4):
            with self.subTest(number):
                shutil.rmtree(os.path.join(self.apps, "notes"), True)
                app_dir, before = self.prepared()
                rename, saves, seen = os.rename, self.big._save, [0]

                def fragile_rename(
                    source: str,
                    target: str,
                    *,
                    _rename: Callable[..., Any] = rename,
                    _seen: list[int] = seen,
                    _number: int = number,
                    **kwargs: Any,
                ) -> None:
                    if ".restoring-" in f"{source}{target}" and not str(source).endswith(".tmp"):
                        _seen[0] += 1
                        if _seen[0] == _number and _number < 3:
                            raise OSError(errno.EIO, "disk error")
                    _rename(source, target, **kwargs)

                def fragile_save(
                    staging: str,
                    state: dict[str, Any],
                    *,
                    _number: int = number,
                    _saves: Callable[..., Any] = saves,
                ) -> None:
                    if _number == 3 and state["phase"] == "done":
                        raise OSError(errno.ENOSPC, "full")
                    _saves(staging, state)

                with mock.patch.object(rb.os, "rename", fragile_rename), \
                        mock.patch.object(self.big, "_save", fragile_save):
                    kind, result = self.apply()
                self.assertEqual(kind, "E", result)
                self.assertIn("the app is back as it was", result["error"])
                self.assert_back(app_dir, before)

    def test_when_even_undoing_fails_the_data_is_kept_and_undone_on_restart(self) -> None:
        app_dir, before = self.prepared()
        self.rules(services=self.services, fail="up")
        rename, seen = os.rename, [0]

        def broken(source: str, target: str, **kwargs: Any) -> None:
            if ".restoring-" in f"{source}{target}" and not str(source).endswith(".tmp"):
                seen[0] += 1
                if seen[0] > 2:
                    raise OSError(errno.EIO, "disk error")
            rename(source, target, **kwargs)

        with mock.patch.object(rb.os, "rename", broken):
            kind, result = self.apply()
        self.assertEqual(kind, "E")
        self.assertIn("Its data is safe in", result["error"])
        self.rules(services=self.services)
        # Meanwhile a backup would save the wrong data, and a restore would be undone later.
        os.makedirs(os.path.join(app_dir, "data"), exist_ok=True)
        Path(app_dir, "data", "written-meanwhile").write_text("x")
        for call in (
            lambda: self.big.stream_backup({"slug": "notes"}, Frames().start),
            lambda: self.big.check_restore(self.wanted(b"x", {"bytes": 1, "entries": 1})),
            lambda: self.svc.restore_recovery_point({"slug": "notes", "transfer": "a" * 32, "sha256": "0" * 64}),
        ):
            with self.assertRaisesRegex(rb.BridgeRequestError, "interrupted and is not undone yet"):
                call()
        self.restart()
        self.assert_back(app_dir, before)
        kept = [name for name in os.listdir(app_dir) if name.startswith(".before-undo-")]
        self.assertEqual(len(kept), 1)
        self.assertEqual(len(list(Path(app_dir, kept[0]).glob("failed/*/written-meanwhile"))), 1)

    def restart(self) -> None:
        self.svc = self.service()
        self.big = self.svc.big_backups
        self.big.recover()
        deadline = time.monotonic() + 30
        while self.big.outcome({"transfer": "ab" * 16})["state"] == "running" and time.monotonic() < deadline:
            time.sleep(0.05)

    def test_a_crash_at_any_point_of_the_swap_is_undone_on_start(self) -> None:
        class Crash(BaseException):
            pass

        for point in ("saved", "first rename", "second rename", "database", "started"):
            with self.subTest(point):
                shutil.rmtree(os.path.join(self.apps, "notes"), True)
                app_dir, before = self.prepared()
                rename, seen = os.rename, [0]

                def crashing(
                    source: str,
                    target: str,
                    *,
                    _point: str = point,
                    _rename: Callable[..., Any] = rename,
                    _seen: list[int] = seen,
                    **kwargs: Any,
                ) -> None:
                    is_swap = ".restoring-" in f"{source}{target}" and not str(source).endswith(".tmp")
                    if is_swap and _point == "saved":
                        raise Crash
                    _rename(source, target, **kwargs)
                    _seen[0] += is_swap
                    if is_swap and _seen[0] == {"first rename": 1, "second rename": 2}.get(_point):
                        raise Crash

                patches = [mock.patch.object(rb.os, "rename", crashing)]
                if point == "database":
                    patches.append(mock.patch.object(self.svc, "_restore_postgres", side_effect=Crash))
                if point == "started":
                    save = self.big._save

                    def crash_before_done(
                        staging: str,
                        state: dict[str, Any],
                        *,
                        _save: Callable[..., Any] = save,
                    ) -> None:
                        if state["phase"] == "done":
                            raise Crash
                        _save(staging, state)
                    patches.append(mock.patch.object(self.big, "_save", crash_before_done))
                for patch in patches:
                    patch.start()
                try:
                    with self.assertRaises(Crash):
                        self.apply()
                finally:
                    for patch in patches:
                        patch.stop()
                if point == "first rename":
                    self.assertFalse(os.path.exists(os.path.join(app_dir, "data")))
                self.restart()
                self.assertIn("back as it was", self.big.outcome({"transfer": "ab" * 16})["error"])
                self.assert_back(app_dir, before)

    def test_a_finished_restore_survives_a_restart(self) -> None:
        app_dir, _before = self.prepared()
        with mock.patch.object(self.big, "_remove_in_background"):
            self.assertEqual(self.apply(), ("Z", {"restored": True}))
        restored = tree(os.path.join(app_dir, "data"))
        self.restart()
        self.assertEqual(self.big.outcome({"transfer": "ab" * 16})["state"], "done")
        self.assertEqual(tree(os.path.join(app_dir, "data")), restored)
        self.assertEqual(Path(app_dir, "data", "file").read_text(), "old")
        self.assert_no_leftovers(app_dir)

    def test_unused_restores_are_thrown_away(self) -> None:
        app_dir, before = self.prepared()
        self.big.discard({"slug": "notes", "transfer": "ab" * 16})
        self.assert_no_leftovers(app_dir)
        with self.assertRaises(rb.BridgeRequestError) as caught:
            self.apply()
        self.assertEqual(caught.exception.status_code, 409)
        # A restart forgets a prepared restore too.
        shutil.rmtree(app_dir)
        app_dir, before = self.prepared()
        self.restart()
        self.assert_back(app_dir, before)

    def test_the_control_panel_may_hang_up_during_the_swap(self) -> None:
        app_dir, _before = self.prepared()

        def gone() -> Callable[[bytes], int]:
            raise BrokenPipeError

        self.big.apply({"slug": "notes", "transfer": "ab" * 16}, gone)
        self.assertEqual(self.big.outcome({"transfer": "ab" * 16})["state"], "done")
        self.assertEqual(Path(app_dir, "data", "file").read_text(), "old")

    def test_a_changed_setup_is_noticed_before_the_swap(self) -> None:
        app_dir, _before = self.prepared()
        compose = Path(app_dir, "docker-compose.yml")
        text = compose.read_text()
        start = text.index("  postgres:")
        compose.write_text(text[:start] + text[text.index("networks:\n  app_net"):])
        kind, result = self.apply()
        self.assertEqual((kind, result["status"]), ("E", 409))
        self.assertEqual(Path(app_dir, "data", "file").read_text(), "live")


class DiskSpaceTests(BigBackupCase):
    def test_too_little_space_is_refused_before_anything_happens(self) -> None:
        app_dir = self.app()
        data, result = self.backup()
        disk = os.statvfs(app_dir)
        free = disk.f_bavail * disk.f_frsize
        with mock.patch.object(rb, "MAX_BIG_BACKUP_BYTES", 2**60):
            wanted = self.wanted(data, result, unpackedBytes=free)
            for call in (lambda: self.big.check_restore(wanted), lambda: self.receive(data, result, unpackedBytes=free)):
                with self.assertRaises(rb.BridgeRequestError) as caught:
                    call()
                self.assertEqual(caught.exception.status_code, 507)
                self.assertRegex(str(caught.exception), r"needs [\d.]+ GB.*has [\d.]+ GB free\. Nothing was changed")
        self.assertTrue(self.big.check_restore(self.wanted(data, result))["ok"])
        self.assert_no_leftovers(app_dir)

    def test_a_disk_that_fills_up_meanwhile_stops_the_restore(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "big").write_bytes(bytes(40 * 1024 * 1024))
        data, result = self.backup()
        with mock.patch.object(rb.BigBackups, "_check_room", return_value=0), \
                mock.patch.object(rb.BigBackups, "_reserve", return_value=2**60):
            with self.assertRaises(rb.BridgeRequestError) as caught:
                self.receive(data, result)
        self.assertEqual(caught.exception.status_code, 507)
        self.assert_no_leftovers(app_dir)


class HttpTests(BigBackupCase):
    """The same calls the way the control panel makes them."""

    def setUp(self) -> None:
        super().setUp()
        self.server = ThreadingHTTPServer(("127.0.0.1", 0), rb.make_handler(self.svc))
        self.server.daemon_threads = True
        threading.Thread(target=self.server.serve_forever, daemon=True).start()
        self.addCleanup(self.server.server_close)
        self.addCleanup(self.server.shutdown)

    def call(self, path: str, body: Any = None, headers: dict[str, str] | None = None, *, token: str | None = None
             ) -> tuple[int, dict[str, str], bytes]:
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=30)
        self.addCleanup(connection.close)
        data = body if isinstance(body, bytes) else json.dumps(body or {}).encode()
        connection.request("POST", path, data, {
            "X-VPSAgent-Runtime-Token": token or "big-backup-test-token", **(headers or {}),
        })
        answer = connection.getresponse()
        return answer.status, dict(answer.getheaders()), answer.read()

    def restore_header(self, wanted: dict[str, Any]) -> dict[str, str]:
        return {"X-VPSAgent-Restore": base64.b64encode(json.dumps(wanted).encode()).decode()}

    def test_backup_and_restore(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "file").write_text("saved")
        status, _headers, body = self.call("/v1/apps/backup-size", {"slug": "notes"})
        self.assertEqual((status, json.loads(body)["folders"]["data"]["bytes"]), (200, 5))
        status, headers, body = self.call("/v1/apps/backup-stream", {"slug": "notes", "workspace": False})
        self.assertEqual((status, headers["Content-Type"]), (200, "application/x-vpsagent-frames"))
        frames = Frames()
        frames.raw = body
        kind, result = frames.last()
        self.assertEqual(kind, "Z")
        data = frames.archive()
        Path(app_dir, "data", "file").write_text("later")

        wanted = self.wanted(data, result)
        self.assertEqual(self.call("/v1/apps/restore-check", wanted)[0], 200)
        status, _headers, body = self.call("/v1/apps/restore-stream", data, self.restore_header(wanted))
        self.assertEqual((status, json.loads(body)["ready"]), (200, True))
        transfer = {"slug": "notes", "transfer": wanted["transfer"]}
        self.assertEqual(json.loads(self.call("/v1/apps/restore-outcome", transfer)[2])["state"], "ready")
        frames.raw = self.call("/v1/apps/restore-apply", transfer)[2]
        self.assertEqual(frames.last(), ("Z", {"restored": True}))
        self.assertEqual(Path(app_dir, "data", "file").read_text(), "saved")
        self.assertEqual(self.call("/v1/apps/restore-discard", transfer)[0], 200)
        self.assertEqual(self.call("/v1/apps/restore-apply", transfer)[0], 409)

    def test_strangers_and_nonsense_are_refused(self) -> None:
        self.app()
        for path in ("backup-size", "backup-stream", "restore-check", "restore-stream", "restore-apply",
                     "restore-outcome", "restore-discard"):
            with self.subTest(path):
                self.assertEqual(self.call(f"/v1/apps/{path}", {"slug": "notes"}, token="wrong")[0], 401)
        data, result = self.backup()
        wanted = self.wanted(data, result)
        for change in (
            {"slug": "../x"}, {"transfer": "../../etc"}, {"folders": ["data", "../x"]}, {"folders": ["workspace"]},
            {"folders": "data"}, {"sha256": "x"}, {"unpackedBytes": -1}, {"unpackedBytes": True},
            {"entries": 10**9}, {"length": len(data) + 1}, {"databaseBytes": "1"},
        ):
            with self.subTest(change):
                status, _headers, body = self.call(
                    "/v1/apps/restore-stream", data, self.restore_header({**wanted, **change})
                )
                self.assertGreaterEqual(status, 400, body)
                self.assertLess(status, 500, body)
        self.assertEqual(self.call("/v1/apps/restore-stream", data, {"X-VPSAgent-Restore": "%%"})[0], 400)
        self.assertEqual(self.call("/v1/apps/restore-stream", data)[0], 400)
        self.assertEqual(self.call("/v1/apps/backup-stream", {"slug": "notes", "workspace": "yes"})[0], 400)
        self.assertEqual(self.call("/v1/apps/backup-stream", {"slug": "missing"})[0], 404)

    def test_an_upload_that_breaks_off_leaves_nothing(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "file").write_bytes(os.urandom(500_000))
        before = tree(app_dir)
        data, result = self.backup()
        wanted = self.wanted(data, result)
        connection = http.client.HTTPConnection("127.0.0.1", self.server.server_port, timeout=30)
        connection.putrequest("POST", "/v1/apps/restore-stream")
        for name, value in {
            "X-VPSAgent-Runtime-Token": "big-backup-test-token", "Content-Length": str(len(data)),
            **self.restore_header(wanted),
        }.items():
            connection.putheader(name, value)
        connection.endheaders()
        connection.send(data[: len(data) // 2])
        connection.close()
        deadline = time.monotonic() + 20
        while self.big.outcome(wanted)["state"] != "failed" and time.monotonic() < deadline:
            time.sleep(0.05)
        self.assertIn("cut off on the way", self.big.outcome(wanted)["error"])
        self.assert_no_leftovers(app_dir)
        self.assertEqual(tree(app_dir), before)


class OldFormatTests(BigBackupCase):
    def test_a_recovery_point_from_the_previous_version_restores(self) -> None:
        fixture = json.loads((HERE / "testdata" / "old-recovery-point.json").read_text())
        app_dir = self.app()
        Path(app_dir, "data", "hello.txt").write_text("newer")
        transfer = "c" * 32
        Path(self.apps, f".restore-{transfer}").write_bytes(base64.b64decode(fixture["archiveBase64"]))
        result = self.svc.restore_recovery_point(
            {"slug": "notes", "transfer": transfer, "sha256": fixture["plaintextSha256"]}
        )
        self.assertEqual(result, {"restored": True})
        self.assertEqual(Path(app_dir, "data", "hello.txt").read_text(), "saved by the old version\n")
        self.assertEqual(Path(app_dir, "data", "sub", "numbers.bin").read_bytes(), bytes(range(256)) * 4)


class ReviewRegressionTests(BigBackupCase):
    def test_absent_workspace_reports_only_archived_folders(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "file.txt").write_text("hello")
        data, result = self.backup("notes", workspace=True)
        self.assertEqual(result["folders"], ["data"])
        # Restore using the reported folders succeeds cleanly.
        Path(app_dir, "data", "file.txt").write_text("changed")
        self.assertEqual(self.receive(data, result, folders=result["folders"])["ready"], True)
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertEqual(Path(app_dir, "data", "file.txt").read_text(), "hello")

    def test_newly_added_nested_secret_survives_restore(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "a.txt").write_text("v1")
        data, result = self.backup("notes")
        # Create a brand-new ordinary subfolder containing a secret key after the backup.
        new_sub = Path(app_dir, "data", "certs", "nested")
        new_sub.mkdir(parents=True)
        (new_sub / "private.key").write_text("super-secret-key")
        (new_sub / "ordinary.txt").write_text("not-secret")
        self.assertEqual(self.receive(data, result)["ready"], True)
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertEqual(Path(app_dir, "data", "a.txt").read_text(), "v1")
        self.assertEqual((new_sub / "private.key").read_text(), "super-secret-key")
        self.assertFalse((new_sub / "ordinary.txt").exists())

    def test_swap_checks_configured_readiness_and_rolls_back_on_failure(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "a.txt").write_text("v1")
        Path(app_dir, "probe.json").write_text(
            json.dumps({"internalPort": 3000, "probeHttp": True, "probePath": "/health"}),
            encoding="utf-8",
        )
        data, result = self.backup("notes")
        Path(app_dir, "data", "a.txt").write_text("live-v2")
        self.assertEqual(self.receive(data, result)["ready"], True)
        with mock.patch.object(
            self.svc,
            "check_readiness",
            side_effect=[
                {"ready": False, "reason": "HTTP 500 on /health"},
                {"ready": True},
            ],
        ) as mock_ready:
            kind, payload = self.apply()
        self.assertEqual(mock_ready.call_count, 2)
        self.assertEqual(kind, "E")
        self.assertIn("did not become ready", payload["error"])
        self.assertEqual(Path(app_dir, "data", "a.txt").read_text(), "live-v2")

    def test_late_atomically_replaced_secret_survives_restore(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "a.txt").write_text("v1")
        secret_file = Path(app_dir, "data", ".env")
        secret_file.write_text("SECRET=old-val\n")
        data, result = self.backup("notes")
        self.assertEqual(self.receive(data, result)["ready"], True)
        # After receive() but before swap(), the app atomically replaces .env and adds a new nested key.
        tmp_env = Path(app_dir, "data", ".env.tmp")
        tmp_env.write_text("SECRET=fresh-val\n")
        os.replace(tmp_env, secret_file)
        late_dir = Path(app_dir, "data", "late-dir")
        late_dir.mkdir()
        (late_dir / "api.key").write_text("late-key-123")
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertEqual(secret_file.read_text(), "SECRET=fresh-val\n")
        self.assertEqual((late_dir / "api.key").read_text(), "late-key-123")

    def test_rollback_fails_when_only_companion_runs_and_main_app_exited(self) -> None:
        app_dir = self.app(postgres=True)
        Path(app_dir, "data", "a.txt").write_text("v1")
        data, result = self.backup("notes")
        Path(app_dir, "data", "a.txt").write_text("live-v2")
        self.assertEqual(self.receive(data, result, databaseBytes=100)["ready"], True)
        # Simulate restore failing readiness AND rollback leaving main app exited while postgres runs.
        exited_main = json.dumps([
            {"Service": "app", "Name": "app", "State": "exited", "ExitCode": 0},
            {"Service": "postgres", "Name": "postgres", "State": "running", "ExitCode": 0},
        ])
        orig_run = self.svc._run_docker
        up_calls = 0

        def fake_docker(args: list[str], *a: Any, **kw: Any) -> Any:
            nonlocal up_calls
            if "up" in args:
                up_calls += 1
            if "ps" in args and up_calls >= 1:
                return mock.Mock(returncode=0, stdout=exited_main, stderr="")
            return orig_run(args, *a, **kw)

        with mock.patch.object(self.svc, "_run_docker", side_effect=fake_docker):
            kind, payload = self.apply()
        self.assertEqual(kind, "E")
        self.assertIn("putting the app back failed too", payload["error"])

    def test_unsettled_sqlite_database_is_reported(self) -> None:
        app_dir = self.app()
        db_path = Path(app_dir, "data", "app.db")
        db_path.write_bytes(b"SQLite format 3\0" + b"0" * 4096)
        frames = Frames()
        job = {
            "slug": "notes", "appDir": app_dir, "folders": ["data"], "services": ["app"], "skip": [],
            "dump": None, "secretNames": sorted(rb.SECRET_FILE_BASENAMES),
            "secretPattern": rb.BACKUP_SECRET_BASENAME_RE.pattern, "maxBytes": 10**10, "maxEntries": 10**6,
        }
        collector = rb.BackupCollector(job, frames, rb.BackupArchive(frames))
        # Always report database state as unsettled during copy and retries.
        counter = 0

        def changing_state(*_args: Any, **_kwargs: Any) -> tuple[Any, ...]:
            nonlocal counter
            counter += 1
            return (False, counter)

        with mock.patch.object(collector, "database_state", side_effect=changing_state), mock.patch.object(rb.time, "sleep"):
            res = collector.run()
        self.assertEqual(res["unsettledDatabases"], ["data/app.db"])
        self.assertEqual(res["unsettledDatabaseCount"], 1)

    def test_deleted_secret_before_swap_is_not_resurrected(self) -> None:
        app_dir = self.app()
        Path(app_dir, "data", "a.txt").write_text("v1")
        revoked = Path(app_dir, "data", "revoked.key")
        revoked.write_text("old-revoked-secret")
        data, result = self.backup("notes")
        self.assertEqual(self.receive(data, result)["ready"], True)
        # Owner revokes/deletes the key before the swap runs.
        revoked.unlink()
        self.assertEqual(self.apply(), ("Z", {"restored": True}))
        self.assertFalse(revoked.exists())

    def test_main_app_running_requires_app_service_present(self) -> None:
        app_dir = self.app(postgres=True)
        only_postgres = json.dumps([
            {"Service": "postgres", "Name": "postgres", "State": "running", "ExitCode": 0},
        ])
        with mock.patch.object(
            self.svc,
            "_run_docker",
            return_value=mock.Mock(returncode=0, stdout=only_postgres, stderr=""),
        ):
            with self.svc._validated_compose_context(app_dir, "notes") as (compose, project):
                self.assertFalse(self.svc._main_app_running("notes", project, compose))

    def test_pre_swap_rejection_cleans_up_staging(self) -> None:
        app_dir = self.app(postgres=True)
        Path(app_dir, "data", "a.txt").write_text("v1")
        data, result = self.backup("notes")
        self.assertEqual(self.receive(data, result, databaseBytes=0)["ready"], True)
        # Force the pre-swap Postgres disk check to fail with 507.
        tiny_disk = mock.Mock(f_bavail=1, f_frsize=4096, f_blocks=100, f_files=0, f_favail=0)
        with mock.patch.object(rb.os, "statvfs", return_value=tiny_disk):
            kind, payload = self.apply()
        self.assertEqual((kind, payload["status"]), ("E", 507))
        # Wait briefly for background cleanup thread to finish removing staging.
        self.assert_no_leftovers(app_dir)


if __name__ == "__main__":
    unittest.main()
