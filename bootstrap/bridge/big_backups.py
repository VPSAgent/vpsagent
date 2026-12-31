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
