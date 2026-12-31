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
