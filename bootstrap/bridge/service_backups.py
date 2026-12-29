class RuntimeService:  # continued (build_bridge.py leaves this line out)
    @staticmethod
    def _is_backup_excluded_filename(name: str) -> bool:
        return name in SECRET_FILE_BASENAMES or bool(
            BACKUP_SECRET_BASENAME_RE.match(name)
        )

    def _copy_regular_file_for_backup(
        self, src_path: str, dst_path: str, remaining_budget: list[int]
    ) -> bool:
        name = os.path.basename(src_path)
        if self._is_backup_excluded_filename(name):
            return False
        open_flags = (
            os.O_RDONLY
            | getattr(os, "O_NOFOLLOW", 0)
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_NONBLOCK", 0)
        )
        try:
            fd = os.open(src_path, open_flags)
        except OSError as exc:
            if exc.errno in (
                errno.ENOENT,
                errno.ELOOP,
                errno.ENOTDIR,
                errno.ENXIO,
                errno.EISDIR,
            ):
                return False
            raise
        try:
            st = os.fstat(fd)
            if not stat.S_ISREG(st.st_mode):
                return False
            remaining_budget[0] -= st.st_size
            if remaining_budget[0] < 0:
                raise BridgeRequestError(
                    413,
                    "Backup data exceeds maximum staging size limit (200 MB).",
                )
            os.makedirs(os.path.dirname(dst_path), mode=0o750, exist_ok=True)
            with os.fdopen(fd, "rb") as src_fh:
                fd = -1
                with open(dst_path, "wb") as dst_fh:
                    shutil.copyfileobj(src_fh, dst_fh, length=65536)
            return True
        finally:
            if fd >= 0:
                os.close(fd)

    def _copy_safe_tree_for_backup(
        self,
        src_dir: str,
        dst_dir: str,
        *,
        remaining_budget: list[int],
        skip_rel_prefixes: tuple[str, ...] = (),
    ) -> int:
        if not os.path.lexists(src_dir) or os.path.islink(src_dir) or not os.path.isdir(src_dir):
            return 0
        copied = 0
        for root, dirs, files in os.walk(src_dir, followlinks=False):
            rel_root = os.path.relpath(root, src_dir)
            if rel_root == ".":
                rel_root = ""
            # Prune symlinks and skipped prefixes
            kept_dirs: list[str] = []
            for d in sorted(dirs):
                full_d = os.path.join(root, d)
                if os.path.islink(full_d):
                    continue
                rel_d = os.path.join(rel_root, d) if rel_root else d
                norm_d = rel_d.replace(os.sep, "/")
                if any(
                    norm_d == p or norm_d.startswith(p + "/")
                    for p in skip_rel_prefixes
                ):
                    continue
                kept_dirs.append(d)
            dirs[:] = kept_dirs

            for fname in sorted(files):
                full_f = os.path.join(root, fname)
                if os.path.islink(full_f):
                    continue
                if self._is_backup_excluded_filename(fname):
                    continue
                rel_f = os.path.join(rel_root, fname) if rel_root else fname
                out_f = os.path.join(dst_dir, rel_f)
                if self._copy_regular_file_for_backup(
                    full_f, out_f, remaining_budget
                ):
                    copied += 1
        return copied

    def _postgres_service_state(
        self, slug: str, project_dir: str, compose_path: str
    ) -> str:
        proc = self._run_docker(
            [
                *self._compose_cmd_base(slug, project_dir, compose_path),
                "ps",
                "-a",
                "--format",
                "json",
                "postgres",
            ],
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            return "unknown"
        rows = parse_compose_ps_output(proc.stdout)
        if not rows:
            return "stopped"
        matched = [
            r
            for r in rows
            if str(r.get("Service", "")).strip().lower() == "postgres"
            or "postgres" in str(r.get("Name", "")).strip().lower()
        ]
        if not matched:
            has_service_field = any(
                bool(str(r.get("Service", "")).strip()) for r in rows
            )
            if has_service_field:
                return "stopped"
            matched = rows
        for r in matched:
            state = str(r.get("State", "")).strip().lower()
            if state in ("running", "restarting", "paused", "created"):
                return "running"
        return "stopped"

    def _start_database_for_backup(self, slug: str, project_dir: str, compose_path: str) -> None:
        """Only the database of a sleeping app, not the app. The caller holds the app's lock."""
        base = self._compose_cmd_base(slug, project_dir, compose_path)
        # In this order, and `_database_backup_mark` reads the other way round: whoever sees the
        # new count then also sees the flag.
        self._databases_up_for_backup.add(slug)
        self._database_backup_starts[slug] = self._database_backup_starts.get(slug, 0) + 1
        try:
            self._run_docker([*base, "up", "-d", "--no-deps", "--no-recreate", "postgres"], timeout=60)
            give_up_at = time.monotonic() + 45
            while True:
                ready = self._run_docker(
                    [
                        *base, "exec", "-T", "postgres", "sh", "-c",
                        # Over TCP, because the first start answers on its socket before it is done.
                        'pg_isready -h 127.0.0.1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
                    ],
                    timeout=10,
                    check=False,
                )
                if ready.returncode == 0:
                    return
                if time.monotonic() >= give_up_at:
                    raise BridgeRequestError(502, "It did not get ready in time.")
                time.sleep(0.5)
        except (BridgeRequestError, OSError, subprocess.TimeoutExpired) as exc:
            raise BridgeRequestError(
                502, f'The database of the sleeping app "{slug}" could not be started for the backup: {exc}'
            ) from exc

    def _database_backup_mark(self, slug: str) -> tuple[bool, int]:
        starts = self._database_backup_starts.get(slug, 0)
        return slug in self._databases_up_for_backup, starts

    def _database_was_up_for_backup(self, slug: str, before: tuple[bool, int]) -> bool:
        """Whether Docker's answer since `before` may show a database that only runs to be copied."""
        return before[0] or self._database_backup_mark(slug) != before

    def _stop_database_after_backup(self, slug: str, project_dir: str, compose_path: str) -> None:
        try:
            self._run_docker(
                [*self._compose_cmd_base(slug, project_dir, compose_path), "stop", "postgres"], timeout=60
            )
        except (BridgeRequestError, OSError, subprocess.TimeoutExpired) as exc:
            # The backup itself is fine. The next start or stop of the app puts this right.
            sys.stderr.write(f"[vpsagent-runtime] Database of {slug} still runs after its backup: {redact_secrets(str(exc))}\n")
        else:
            self._databases_up_for_backup.discard(slug)

    def _collect_app_backup_into(
        self,
        slug: str,
        target_dir: str,
        remaining_budget: list[int],
        *,
        recovery: bool = False,
        start_database: bool = False,
    ) -> dict[str, Any]:
        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=True)
        os.makedirs(target_dir, mode=0o750, exist_ok=True)
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        has_compose = os.path.isfile(compose_path) and not os.path.islink(compose_path)
        copied_compose = (
            has_compose
            if recovery
            else self._copy_regular_file_for_backup(
                compose_path,
                os.path.join(target_dir, "docker-compose.yml"),
                remaining_budget,
            )
        )
        if not recovery:
            self._copy_regular_file_for_backup(
                os.path.join(app_dir, "probe.json"),
                os.path.join(target_dir, "probe.json"),
                remaining_budget,
            )

        pg_status = "none"
        pg_state = "none"
        has_postgres = False
        if has_compose:
            try:
                with self._validated_compose_context(app_dir, slug) as (
                    tmp_compose,
                    project_dir,
                ), ExitStack() as afterwards:
                    with open(tmp_compose, "r", encoding="utf-8") as cfh:
                        rendered_doc = json.load(cfh)
                    services = (
                        rendered_doc.get("services")
                        if isinstance(rendered_doc, dict)
                        else None
                    )
                    has_postgres = isinstance(services, dict) and "postgres" in services
                    if has_postgres:
                        pg_state = self._postgres_service_state(
                            slug, project_dir, tmp_compose
                        )
                        if pg_state == "stopped" and start_database:
                            afterwards.callback(self._stop_database_after_backup, slug, project_dir, tmp_compose)
                            self._start_database_for_backup(slug, project_dir, tmp_compose)
                            pg_state = "running"
                        if pg_state == "running":
                            dump_path = os.path.join(target_dir, "postgres.dump" if recovery else "postgres.sql")
                            base = self._compose_cmd_base(slug, project_dir, tmp_compose)
                            proc: subprocess.Popen[bytes] | None = None
                            timed_out = False
                            timer: threading.Timer | None = None
                            stderr_thread: threading.Thread | None = None
                            stderr_chunks: list[bytes] = []
                            stderr_kept = 0
                            try:
                                proc = subprocess.Popen(
                                    [
                                        self.docker_bin,
                                        *base,
                                        "exec",
                                        "-T",
                                        "postgres",
                                        "sh",
                                        "-c",
                                        ('pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"'
                                         if recovery else 'pg_dump -U "$POSTGRES_USER" -d "$POSTGRES_DB"'),
                                    ],
                                    shell=False,
                                    env=_sanitized_subprocess_env(),
                                    stdout=subprocess.PIPE,
                                    stderr=subprocess.PIPE,
                                )

                                def _kill_on_timeout() -> None:
                                    nonlocal timed_out
                                    timed_out = True
                                    if proc is not None and proc.poll() is None:
                                        try:
                                            proc.kill()
                                        except OSError:
                                            pass

                                def _drain_stderr() -> None:
                                    nonlocal stderr_kept
                                    assert proc is not None and proc.stderr is not None
                                    try:
                                        while True:
                                            err_chunk = proc.stderr.read(4096)
                                            if not err_chunk:
                                                break
                                            if stderr_kept < 4096:
                                                take = err_chunk[: 4096 - stderr_kept]
                                                stderr_chunks.append(take)
                                                stderr_kept += len(take)
                                    except OSError:
                                        pass

                                timer = threading.Timer(90.0, _kill_on_timeout)
                                timer.daemon = True
                                timer.start()

                                stderr_thread = threading.Thread(
                                    target=_drain_stderr, daemon=True
                                )
                                stderr_thread.start()

                                written = 0
                                assert proc.stdout is not None
                                with open(dump_path, "wb") as dfh:
                                    while True:
                                        chunk = proc.stdout.read(65536)
                                        if not chunk:
                                            break
                                        if written + len(chunk) > remaining_budget[0]:
                                            proc.kill()
                                            raise BridgeRequestError(
                                                413,
                                                "Database dump exceeds backup size limit (200 MB).",
                                            )
                                        dfh.write(chunk)
                                        written += len(chunk)

                                rc = proc.wait(timeout=10)
                                stderr_thread.join(timeout=2)
                                stderr_bytes = b"".join(stderr_chunks)
                                if timed_out or rc != 0:
                                    err_detail = redact_secrets(
                                        stderr_bytes.decode(
                                            "utf-8", errors="replace"
                                        ).strip()
                                    )[:200]
                                    raise BridgeRequestError(
                                        502,
                                        f'Failed to dump running Postgres database for "{slug}"'
                                        + (f": {err_detail}" if err_detail else "")
                                        + "; refusing to copy live database files.",
                                    )
                                remaining_budget[0] -= written
                                pg_status = "pg_dump"
                            except BridgeRequestError:
                                if proc is not None and proc.poll() is None:
                                    proc.kill()
                                    try:
                                        proc.wait(timeout=5)
                                    except (OSError, subprocess.TimeoutExpired):
                                        pass
                                if os.path.exists(dump_path):
                                    os.unlink(dump_path)
                                raise
                            except (OSError, subprocess.TimeoutExpired) as exc:
                                if proc is not None and proc.poll() is None:
                                    proc.kill()
                                    try:
                                        proc.wait(timeout=5)
                                    except (OSError, subprocess.TimeoutExpired):
                                        pass
                                if os.path.exists(dump_path):
                                    os.unlink(dump_path)
                                raise BridgeRequestError(
                                    502,
                                    f'Failed to dump running Postgres database for "{slug}": {exc}; refusing to copy live database files.',
                                ) from exc
                            finally:
                                if timer is not None:
                                    timer.cancel()
                                if proc is not None:
                                    if proc.stdout is not None:
                                        proc.stdout.close()
                                    if proc.stderr is not None:
                                        proc.stderr.close()
                                if stderr_thread is not None:
                                    stderr_thread.join(timeout=1)
                        elif pg_state == "unknown":
                            raise BridgeRequestError(
                                502,
                                f'Could not verify Postgres container state for "{slug}"; refusing to copy potentially live database files.',
                            )
                        else:
                            pg_status = "skipped_stopped"
            except BridgeRequestError as exc:
                if recovery or exc.status_code in (413, 502):
                    raise
                pg_state = "unknown"
                pg_status = "skipped_stopped" if has_postgres else "none"

        if recovery:
            if not copied_compose or (has_postgres and pg_status != "pg_dump"):
                raise BridgeRequestError(409, "Recovery points require a valid app and a running attached Postgres.")
            return {
                "slug": slug,
                "services": sorted(services),
                "format": "vpsagent-recovery-1",
            }
        skip_prefixes = ("postgres",) if (has_postgres and pg_state != "stopped") else ()
        data_files = self._copy_safe_tree_for_backup(
            os.path.join(app_dir, "data"),
            os.path.join(target_dir, "data"),
            remaining_budget=remaining_budget,
            skip_rel_prefixes=skip_prefixes,
        )
        workspace_dir = os.path.join(app_dir, "workspace")
        return {
            "slug": slug,
            "composeIncluded": copied_compose,
            "postgresDump": pg_status,
            "dataFilesCopied": data_files,
            # The kept ./workspace folder (e.g. T3 Code projects) is deliberately NOT
            # archived: it is usually large (dependencies, build output) and would blow the
            # 100 MB download cap. Projects should live in Git; this flag says so explicitly.
            "workspaceExcluded": os.path.isdir(workspace_dir)
            and not os.path.islink(workspace_dir),
        }

    def _package_staging_dir_to_tar_gz(
        self, staging_dir: str, prefix_name: str
    ) -> str:
        fd, tar_path = tempfile.mkstemp(prefix="vpsagent-backup-", suffix=".tar.gz")
        os.close(fd)
        os.chmod(tar_path, 0o600)
        try:
            with tarfile.open(tar_path, "w:gz", compresslevel=1) as tf:
                for root, dirs, files in os.walk(staging_dir, followlinks=False):
                    dirs.sort()
                    for fname in sorted(files):
                        full_path = os.path.join(root, fname)
                        if os.path.islink(full_path):
                            continue
                        rel = os.path.relpath(full_path, staging_dir)
                        arcname = f"{prefix_name}/{rel.replace(os.sep, '/')}"
                        tf.add(full_path, arcname=arcname, recursive=False)
                        # Packed: free the copy now, so the copy and the archive never
                        # need the full space at the same time.
                        os.unlink(full_path)
            archive_size = os.path.getsize(tar_path)
            if archive_size > MAX_BACKUP_ARCHIVE_BYTES:
                raise BridgeRequestError(
                    413,
                    "Backup archive exceeds the 100 MB download limit.",
                )
            return tar_path
        except Exception:
            if os.path.exists(tar_path):
                os.unlink(tar_path)
            raise

    def _archive_data(self, archive: tarfile.TarFile, data: str, budget: list[int], postgres: bool) -> None:
        if not os.path.exists(data):
            return

        def fail(error: OSError) -> None:
            raise error

        count = 0
        for root, dirs, files, parent in os.fwalk(data, onerror=fail, follow_symlinks=False):
            if postgres and root == data and "postgres" in dirs:
                dirs.remove("postgres")
            dirs[:] = [name for name in dirs if not self._is_backup_excluded_filename(name)]
            for name in files:
                if self._is_backup_excluded_filename(name):
                    continue
                if not stat.S_ISREG(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
                    continue
                flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
                with os.fdopen(os.open(name, flags, dir_fd=parent), "rb") as source:
                    info = os.fstat(source.fileno())
                    if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                        raise BridgeRequestError(409, "Cannot safely archive linked data files.")
                    budget[0] -= info.st_size
                    count += 1
                    if budget[0] < 0 or count > 20000:
                        raise BridgeRequestError(413, "App exceeds recovery point limits.")
                    relative = os.path.relpath(os.path.join(root, name), data)
                    member = tarfile.TarInfo("data/" + relative)
                    member.mode = info.st_mode & 0o777
                    member.size = info.st_size
                    member.mtime = int(info.st_mtime)
                    archive.addfile(member, source)

    def create_recovery_point(self, payload: dict[str, Any]) -> tuple[str, str]:
        slug = validate_slug(payload.get("slug"))
        budget = [MAX_BACKUP_STAGING_BYTES]
        with self._track_heavy_job("backup", slug), self._lock_for(slug), tempfile.TemporaryDirectory() as staging:
            app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=True)
            data = _validate_no_symlink_volume_source(app_dir, "data", slug)
            manifest = self._collect_app_backup_into(slug, staging, budget, recovery=True)
            manifest_path = os.path.join(staging, "manifest.json")
            with open(manifest_path, "w", encoding="utf-8") as output:
                json.dump(manifest, output)
            descriptor, path = tempfile.mkstemp(prefix="vpsagent-recovery-")
            try:
                with os.fdopen(descriptor, "wb") as output, tarfile.open(
                    fileobj=output, mode="w:gz", compresslevel=1
                ) as archive:
                    archive.add(manifest_path, arcname="manifest.json")
                    postgres = "postgres" in manifest["services"]
                    if postgres:
                        archive.add(os.path.join(staging, "postgres.dump"), arcname="postgres.dump")
                    self._archive_data(archive, data, budget, postgres)
                if os.path.getsize(path) > MAX_BACKUP_ARCHIVE_BYTES:
                    raise BridgeRequestError(413, "Recovery point exceeds 100 MB.")
                return path, f"{slug}.tar.gz"
            except Exception:
                os.unlink(path)
                raise

    def _unpack_recovery(self, source: Any, staging: str, slug: str, services: list[str]) -> None:
        invalid = BridgeRequestError(400, "Invalid or incompatible recovery point.")
        remaining = MAX_BACKUP_STAGING_BYTES + 4096
        seen: set[str] = set()
        postgres = "postgres" in services
        os.mkdir(os.path.join(staging, "data"), 0o755)
        with tarfile.open(fileobj=source, mode="r|gz") as archive:
            for member in archive:
                parts = member.name.split("/")
                remaining -= member.size
                if (not member.isreg() or member.issparse() or member.size < 0 or remaining < 0
                        or len(seen) >= 20002 or member.name in seen or len(parts) > 128
                        or any(part in ("", ".", "..") or self._is_backup_excluded_filename(part) for part in parts)):
                    raise invalid
                if member.name == "manifest.json":
                    if member.size > 4096:
                        raise invalid
                elif member.name == "postgres.dump":
                    if not postgres or not member.size:
                        raise invalid
                elif parts[0] != "data" or len(parts) < 2 or (postgres and parts[1] == "postgres"):
                    raise invalid
                seen.add(member.name)
                destination = os.path.join(staging, *parts)
                os.makedirs(os.path.dirname(destination), exist_ok=True)
                with archive.extractfile(member) as content, open(destination, "xb") as output:
                    shutil.copyfileobj(content, output)
                os.chmod(destination, member.mode & 0o777)
        if "manifest.json" not in seen or postgres != ("postgres.dump" in seen):
            raise invalid
        with open(os.path.join(staging, "manifest.json"), encoding="utf-8") as handle:
            if json.load(handle) != {"slug": slug, "services": services, "format": "vpsagent-recovery-1"}:
                raise invalid

    def _restore_postgres(self, base: list[str], dump: str, *, timeout: float = 180) -> None:
        self._run_docker([*base, "up", "-d", "--force-recreate", "postgres"], timeout=90)
        execute = [*base, "exec", "-T", "postgres"]
        deadline = time.monotonic() + 60
        while self._run_docker([*execute, "pg_isready", "-h", "127.0.0.1"], timeout=5, check=False).returncode:
            if time.monotonic() >= deadline:
                raise BridgeRequestError(502, "Postgres did not become ready.")
            time.sleep(1)
        with open(dump, "rb") as source:
            result = subprocess.run(
                [self.docker_bin, *execute, "sh", "-c",
                 'exec pg_restore --single-transaction --no-owner -U "$POSTGRES_USER" -d "$POSTGRES_DB"'],
                stdin=source, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env=_sanitized_subprocess_env(), timeout=timeout, check=False,
            )
        if result.returncode:
            raise BridgeRequestError(502, "Postgres restore failed.")

    def restore_recovery_point(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        transfer = payload.get("transfer")
        if not isinstance(transfer, str) or not re.fullmatch(r"[a-f0-9]{32}", transfer):
            raise BridgeRequestError(400, "Invalid recovery transfer.")
        path = os.path.join(self.apps_root, ".restore-" + transfer)
        self.big_backups.refuse_during_job(slug)
        with self._track_heavy_job("restore", slug), self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=True)
            self.big_backups._refuse_half_restored(app_dir)
            data = _validate_no_symlink_volume_source(app_dir, "data", slug)
            staging = tempfile.mkdtemp(dir=app_dir, prefix=".recovery-")
            previous = os.path.join(staging, "previous")
            try:
                with self._validated_compose_context(app_dir, slug) as (compose, project):
                    with open(compose, encoding="utf-8") as handle:
                        services = sorted(json.load(handle)["services"])
                    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as source:
                        info = os.fstat(source.fileno())
                        if not stat.S_ISREG(info.st_mode) or info.st_size > MAX_BACKUP_ARCHIVE_BYTES:
                            raise BridgeRequestError(400, "Invalid recovery archive.")
                        digest = hashlib.sha256()
                        for chunk in iter(lambda: source.read(65536), b""):
                            digest.update(chunk)
                        if digest.hexdigest() != payload.get("sha256"):
                            raise BridgeRequestError(400, "Recovery checksum mismatch.")
                        source.seek(0)
                        self._unpack_recovery(source, staging, slug, services)
                    base = self._compose_cmd_base(slug, project, compose)
                    status = self._compose_status(slug, project, compose)
                    self._run_docker([*base, "stop"], timeout=90)
                    self._clear_host_health(slug)
                    self._databases_up_for_backup.discard(slug)
                    installed = False
                    try:
                        if os.path.exists(data):
                            os.rename(data, previous)
                        os.rename(os.path.join(staging, "data"), data)
                        installed = True
                        with self._validated_compose_context(app_dir, slug, prepare_volumes=True) as (prepared, root):
                            ready = self._compose_cmd_base(slug, root, prepared)
                            if "postgres" in services:
                                self._restore_postgres(ready, os.path.join(staging, "postgres.dump"))
                            self._run_docker([*ready, "up", "-d", "--force-recreate", "--wait", "--wait-timeout", "90"], timeout=150)
                            if self._compose_status(slug, root, prepared) != "running":
                                raise BridgeRequestError(502, "Restored app failed to start.")
                    except Exception:
                        if installed:
                            try:
                                self._run_docker([*base, "stop"], timeout=90, check=False)
                            except Exception:
                                pass
                            if os.path.exists(data):
                                os.rename(data, os.path.join(staging, "failed"))
                        if os.path.exists(previous):
                            os.rename(previous, data)
                        if status == "running":
                            try:
                                self._run_docker([*base, "up", "-d", "--force-recreate"], timeout=120, check=False)
                            except Exception:
                                pass
                        raise
                    shutil.rmtree(previous, ignore_errors=True)
                    return {"restored": True}
            except BridgeRequestError as error:
                if error.status_code < 500:
                    raise
                raise BridgeRequestError(502, "Recovery failed. Check the app before retrying.") from error
            except Exception as error:
                raise BridgeRequestError(502, "Recovery failed. Check the app before retrying.") from error
            finally:
                if not os.path.exists(previous):
                    shutil.rmtree(staging, ignore_errors=True)

    def create_app_backup(self, payload: dict[str, Any]) -> tuple[str, str]:
        slug = validate_slug(payload.get("slug"))
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        archive_stem = f"vpsagent-app-{slug}-{timestamp}"
        filename = f"{archive_stem}.tar.gz"
        budget = [MAX_BACKUP_STAGING_BYTES]
        staging_dir = tempfile.mkdtemp(prefix=f"vpsagent-appbak-{slug}-")
        os.chmod(staging_dir, 0o700)
        self._enter_heavy_job("backup", slug)
        try:
            with self._lock_for(slug):
                info = self._collect_app_backup_into(
                    slug, staging_dir, budget, start_database=payload.get("startDatabase") is True
                )
            manifest = {
                "type": "app-backup",
                "createdAt": datetime.now(timezone.utc)
                .isoformat()
                .replace("+00:00", "Z"),
                "excludesSecrets": True,
                **info,
            }
            with open(
                os.path.join(staging_dir, "manifest.json"), "w", encoding="utf-8"
            ) as mfh:
                json.dump(manifest, mfh, indent=2)
                mfh.write("\n")
            with open(
                os.path.join(staging_dir, "RESTORE.txt"), "w", encoding="utf-8"
            ) as rfh:
                rfh.write(
                    f"VPSAgent App Backup ({slug})\n"
                    "=============================\n\n"
                    "For your security, secret environment variables (.env) are NOT inside this archive.\n"
                    "Keep a separate copy of your app secrets or re-enter them in the dashboard.\n\n"
                    "Contents:\n"
                    "- docker-compose.yml & probe.json: container blueprint & health check settings\n"
                    "- data/: the app's kept data folder (/app/data, or the home folder for apps such as T3 Code)\n"
                    "- postgres.sql (if Postgres was running): clean database dump\n\n"
                    "NOT included: the kept workspace/ folder (projects mounted at /workspace).\n"
                    "Push those projects to Git or copy them separately before moving or deleting the app.\n"
                    "A home folder can hold app sign-ins and tool settings: keep this archive private.\n\n"
                    "To restore a Postgres dump into a running Postgres companion:\n"
                    f"  docker compose -p vpsagent-{slug} exec -T postgres sh -c 'psql -U \"$POSTGRES_USER\" -d \"$POSTGRES_DB\"' < postgres.sql\n"
                )
            tar_path = self._package_staging_dir_to_tar_gz(staging_dir, archive_stem)
            return tar_path, filename
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)
            self._exit_heavy_job("backup", slug)

    def create_core_backup(self, payload: dict[str, Any]) -> tuple[str, str]:
        include_app_data = bool(payload.get("includeAppData", False))
        start_databases = payload.get("startDatabases") or []
        if not isinstance(start_databases, list):
            raise BridgeRequestError(400, "Field 'startDatabases' must be an array.")
        start_databases = {validate_slug(item) for item in start_databases}
        timestamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
        archive_stem = f"vpsagent-server-backup-{timestamp}"
        filename = f"{archive_stem}.tar.gz"
        budget = [MAX_BACKUP_STAGING_BYTES]
        staging_dir = tempfile.mkdtemp(prefix="vpsagent-corebak-")
        os.chmod(staging_dir, 0o700)
        self._enter_heavy_job("backup", None)
        try:
            db_candidates = [
                os.path.join(self.vpsagent_root, "data", "registry.db"),
                os.path.join(self.vpsagent_root, "registry.db"),
            ]
            db_path = next(
                (
                    p
                    for p in db_candidates
                    if os.path.lexists(p)
                    and not os.path.islink(p)
                    and os.path.isfile(p)
                ),
                None,
            )
            registry_included = False
            if db_path:
                dst_db = os.path.join(staging_dir, "registry.db")
                src_conn: sqlite3.Connection | None = None
                dst_conn: sqlite3.Connection | None = None
                try:
                    src_conn = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
                    dst_conn = sqlite3.connect(dst_db)
                    src_conn.backup(dst_conn)
                    # Defense in depth: strip fleet pairing invites, member link credentials,
                    # and active ack tokens from portable backups so restored nodes must re-pair.
                    existing_tables = {
                        row[0]
                        for row in dst_conn.execute(
                            "SELECT name FROM sqlite_master WHERE type = 'table'"
                        ).fetchall()
                    }
                    if "fleet_invites" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_invites")
                    if "fleet_member_link" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_member_link")
                    if "fleet_grants" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_grants")
                    if "fleet_hub_proposals" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_hub_proposals")
                    if "fleet_member_proposals" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_member_proposals")
                    if "fleet_member_proposal_rate" in existing_tables:
                        dst_conn.execute("DELETE FROM fleet_member_proposal_rate")
                    if "fleet_members" in existing_tables:
                        dst_conn.execute(
                            "UPDATE fleet_members "
                            "SET status = 'revoked', expected_ack_hash = '', "
                            "last_ack_cache_json = NULL, member_public_key = '', "
                            "previous_public_key = NULL, previous_key_expires_at = NULL"
                        )
                    dst_conn.commit()
                    dst_conn.execute("VACUUM")
                    registry_included = True
                finally:
                    if dst_conn is not None:
                        dst_conn.close()
                    if src_conn is not None:
                        src_conn.close()
                budget[0] -= os.path.getsize(dst_db)
                if budget[0] < 0:
                    raise BridgeRequestError(
                        413, "Registry database exceeds backup staging size limit."
                    )

            password_apps: list[str] = []
            for sub_name, dir_path in (
                ("core.d", self.caddy_core_dir),
                ("apps.d", self.caddy_apps_dir),
            ):
                if dir_path and os.path.isdir(dir_path) and not os.path.islink(dir_path):
                    for fname in sorted(os.listdir(dir_path)):
                        if not fname.endswith(".caddy"):
                            continue
                        if sub_name == "apps.d" and os.path.lexists(
                            os.path.join(self.app_passwords_dir, f"{fname[:-6]}.json")
                        ):
                            password_apps.append(fname[:-6])
                            continue
                        self._copy_regular_file_for_backup(
                            os.path.join(dir_path, fname),
                            os.path.join(staging_dir, "caddy", sub_name, fname),
                            budget,
                        )

            app_summaries: list[dict[str, Any]] = []
            if os.path.isdir(self.apps_root) and not os.path.islink(self.apps_root):
                for entry in sorted(os.listdir(self.apps_root)):
                    if not SLUG_PATTERN.match(entry) or entry in RESERVED_SLUGS:
                        continue
                    app_dir = os.path.join(self.apps_root, entry)
                    if os.path.islink(app_dir) or not os.path.isdir(app_dir):
                        continue
                    target_app_dir = os.path.join(staging_dir, "apps", entry)
                    if include_app_data:
                        with self._lock_for(entry):
                            info = self._collect_app_backup_into(
                                entry,
                                target_app_dir,
                                budget,
                                start_database=entry in start_databases,
                            )
                        app_summaries.append(info)
                    else:
                        os.makedirs(target_app_dir, mode=0o750, exist_ok=True)
                        composed = self._copy_regular_file_for_backup(
                            os.path.join(app_dir, "docker-compose.yml"),
                            os.path.join(target_app_dir, "docker-compose.yml"),
                            budget,
                        )
                        self._copy_regular_file_for_backup(
                            os.path.join(app_dir, "probe.json"),
                            os.path.join(target_app_dir, "probe.json"),
                            budget,
                        )
                        app_summaries.append(
                            {
                                "slug": entry,
                                "composeIncluded": composed,
                                "postgresDump": "none",
                                "dataFilesCopied": 0,
                            }
                        )

            manifest = {
                "type": "core-backup",
                "createdAt": datetime.now(timezone.utc)
                .isoformat()
                .replace("+00:00", "Z"),
                "excludesSecrets": True,
                "includeAppData": include_app_data,
                "registryDbIncluded": registry_included,
                "routesLeftOutBecauseOfPassword": password_apps,
                "apps": app_summaries,
            }
            with open(
                os.path.join(staging_dir, "manifest.json"), "w", encoding="utf-8"
            ) as mfh:
                json.dump(manifest, mfh, indent=2)
                mfh.write("\n")
            with open(
                os.path.join(staging_dir, "RESTORE.txt"), "w", encoding="utf-8"
            ) as rfh:
                rfh.write(
                    "VPSAgent Server Backup\n"
                    "======================\n\n"
                    "IMPORTANT SECURITY NOTE:\n"
                    "This backup intentionally EXCLUDES /var/lib/vpsagent/.env and per-app .env files\n"
                    "so encryption keys and raw secrets are never stored in a downloadable file.\n\n"
                    "If you move to a brand-new server, also save a separate offline copy of\n"
                    "/var/lib/vpsagent/.env (especially VPSAGENT_ENCRYPTION_SECRET) so VPSAgent can\n"
                    "decrypt your saved app variables, alert webhooks, and GitHub tokens.\n\n"
                    "Contents:\n"
                    "- registry.db: clean SQLite snapshot of apps, deployments, approvals, and settings\n"
                    "- caddy/: reverse-proxy site routes (without those of apps that have a password:\n"
                    "  turn the password on again on the new server, then save the address again)\n"
                    "- apps/<slug>/: compose blueprints (plus /data and postgres.sql if selected)\n"
                )
            tar_path = self._package_staging_dir_to_tar_gz(staging_dir, archive_stem)
            return tar_path, filename
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)
            self._exit_heavy_job("backup", None)
