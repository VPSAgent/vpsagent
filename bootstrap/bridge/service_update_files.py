class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def _append_update_log(self, line: str, *, phase: str | None = None, message: str | None = None) -> None:
        cleaned = redact_secrets(line).strip()
        with self._update_lock:
            if phase is not None:
                self._update_state["phase"] = phase
            if message is not None:
                self._update_state["message"] = redact_secrets(message)
            if cleaned:
                logs = list(self._update_state.get("logs") or [])
                logs.append(cleaned[:MAX_LOG_LINE_CHARS])
                self._update_state["logs"] = logs[-MAX_BUILD_LOG_LINES:]
            self._persist_update_state(self._update_state)

    @staticmethod
    def _caddyfile_changed_in_snapshots(
        config_snapshots: list[tuple[str, bytes | None, bytes]],
    ) -> bool:
        for dst_path, old_content, written_content in config_snapshots:
            if (
                os.path.basename(dst_path) == "Caddyfile"
                and old_content != written_content
            ):
                return True
        return False

    def _sync_core_configs(self, repo_dir: str) -> list[tuple[str, bytes | None, bytes]]:
        """
        Copies updated Caddyfile and docker-compose.core.yml into `self.vpsagent_root`
        while snapshotting originals for safe rollback (never touching `00-default.caddy`).
        If any file write fails, restores all previously written files before raising.
        """
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        bootstrap_dir = os.path.join(repo_dir, "bootstrap")
        compose_src = os.path.join(bootstrap_dir, "docker-compose.core.yml")
        compose_dst = os.path.join(self.vpsagent_root, "docker-compose.yml")
        caddyfile_src = os.path.join(bootstrap_dir, "Caddyfile")
        caddyfile_dst = os.path.join(self.vpsagent_root, "Caddyfile")

        for src_path, dst_path in (
            (caddyfile_src, caddyfile_dst),
            (compose_src, compose_dst),
        ):
            if os.path.isfile(src_path) and os.path.isdir(self.vpsagent_root):
                old_content: bytes | None = None
                write_started = False
                try:
                    if os.path.isfile(dst_path):
                        with open(dst_path, "rb") as fh:
                            old_content = fh.read()
                    with open(src_path, "rb") as fh:
                        written_content = fh.read()
                    write_started = True
                    with open(dst_path, "wb") as fh:
                        fh.write(written_content)
                except OSError:
                    if write_started:
                        try:
                            if old_content is None:
                                if os.path.isfile(dst_path):
                                    os.unlink(dst_path)
                            else:
                                with open(dst_path, "wb") as rfh:
                                    rfh.write(old_content)
                        except OSError:
                            pass
                    if config_snapshots:
                        self._restore_core_configs(config_snapshots)
                    raise
                config_snapshots.append((dst_path, old_content, written_content))
        return config_snapshots

    def _restore_core_configs(
        self, config_snapshots: list[tuple[str, bytes | None, bytes]]
    ) -> list[str]:
        """
        Restores snapshotted Compose & Caddy config files ONLY if they still match what we wrote
        (never overwrite edits the owner made to active server config during the build).
        """
        rollback_notes: list[str] = []
        restored_files: list[str] = []
        for dst_path, old_content, written_content in reversed(config_snapshots):
            fname = os.path.basename(dst_path)
            try:
                if not os.path.isfile(dst_path):
                    rollback_notes.append(
                        f"Preserved {fname} because it was modified during the build."
                    )
                    continue
                with open(dst_path, "r+b") as fh:
                    current_content = fh.read()
                    if current_content != written_content:
                        rollback_notes.append(
                            f"Preserved {fname} because it was modified during the build."
                        )
                        continue
                    if old_content is not None:
                        fh.seek(0)
                        fh.write(old_content)
                        fh.truncate()
                if old_content is None:
                    os.unlink(dst_path)
                restored_files.append(fname)
            except OSError as restore_exc:
                rollback_notes.append(
                    f"Failed to restore {fname}: {redact_secrets(str(restore_exc))}"
                )
        if restored_files:
            rollback_notes.append(
                f"Restored previous configuration files: {', '.join(restored_files)}."
            )
        return rollback_notes

    def _snapshot_core_db(self) -> str | None:
        """
        Saves a consistent SQLite snapshot of `data/registry.db` before a core update.
        Keeps at most the 3 newest snapshots so disk usage stays bounded.

        The copy is for the owner to use by hand. A failed update never puts it back
        by itself: the control panel is running by then, so swapping the file would
        lose newer records and bring back AI passes revoked since the copy was made.
        A failed migration is undone by the control panel (`store-migrations.ts`).

        Snapshots live outside `data/`, which the core container can write to, so it
        cannot plant a symlink where root is about to write.
        """
        data_dir = os.path.join(self.vpsagent_root, "data")
        db_path = os.path.join(data_dir, "registry.db")
        if os.path.islink(db_path) or not os.path.isfile(db_path):
            return None
        stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        snapshot_dir = os.path.join(self.vpsagent_root, "db-snapshots")
        snapshot_path = os.path.join(
            snapshot_dir, f"registry.db.pre-update-{stamp}-{os.getpid()}.bak"
        )
        tmp_path = f"{snapshot_path}.tmp"
        try:
            os.makedirs(snapshot_dir, mode=0o700, exist_ok=True)
            src = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True, timeout=10.0)
            try:
                dst = sqlite3.connect(tmp_path, timeout=10.0)
                try:
                    src.backup(dst)
                finally:
                    dst.close()
            finally:
                src.close()
            os.chmod(tmp_path, 0o600)
            os.replace(tmp_path, snapshot_path)
            self._prune_old_db_snapshots(snapshot_dir)
            self._append_update_log(f"Saved a database safety copy: {snapshot_path}")
            return snapshot_path
        except (OSError, sqlite3.Error) as exc:
            try:
                if os.path.lexists(tmp_path):
                    os.unlink(tmp_path)
            except OSError:
                pass
            self._append_update_log(
                f"Warning: could not snapshot registry.db before update: {redact_secrets(str(exc))}"
            )
            return None

    @staticmethod
    def _prune_old_db_snapshots(snapshot_dir: str, keep: int = 3) -> None:
        try:
            snaps: list[tuple[float, str]] = []
            for name in os.listdir(snapshot_dir):
                if name.startswith("registry.db.pre-update-") and name.endswith(".bak"):
                    full = os.path.join(snapshot_dir, name)
                    if not os.path.islink(full) and os.path.isfile(full):
                        try:
                            snaps.append((os.stat(full).st_mtime, full))
                        except OSError:
                            pass
            snaps.sort(key=lambda item: item[0], reverse=True)
            for _, old_path in snaps[keep:]:
                try:
                    os.unlink(old_path)
                except OSError:
                    pass
        except OSError:
            pass

    def _prune_old_releases(self, releases_dir: str, *, keep_dir: str) -> None:
        try:
            real_releases = os.path.realpath(releases_dir)
            real_keep = os.path.realpath(keep_dir)
            previous_dirs: list[tuple[float, str]] = []
            for entry in os.listdir(real_releases):
                full_path = os.path.join(real_releases, entry)
                if os.path.islink(full_path):
                    continue
                real_entry = os.path.realpath(full_path)
                if not real_entry.startswith(real_releases + os.sep):
                    continue
                if entry.startswith((".tmp-", ".staging-", ".prev-")):
                    shutil.rmtree(real_entry, ignore_errors=True)
                    continue
                if os.path.isdir(real_entry) and real_entry != real_keep:
                    try:
                        mtime = os.stat(real_entry).st_mtime
                    except OSError:
                        mtime = 0.0
                    previous_dirs.append((mtime, real_entry))
            previous_dirs.sort(key=lambda item: item[0], reverse=True)
            for _, old_path in previous_dirs[1:]:
                shutil.rmtree(old_path, ignore_errors=True)
        except OSError:
            pass

    def _inspect_core_image_id(self) -> str | None:
        try:
            proc = self._run_docker(
                ["image", "inspect", "--format", "{{.Id}}", "vpsagent/core:local"],
                timeout=15,
                check=False,
            )
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            return None
        if proc.returncode == 0 and proc.stdout.strip():
            return proc.stdout.strip().splitlines()[0].strip() or None
        return None

    @staticmethod
    def _prebuilt_core_image_ref(
        release_repo: str | None,
        tag: str | None,
        *,
        digest: str | None = None,
    ) -> str | None:
        if os.environ.get("VPSAGENT_SKIP_PREBUILT_IMAGE") == "1":
            return None
        if not release_repo or not tag:
            return None
        if "/" not in release_repo:
            return None
        owner = release_repo.split("/", 1)[0].strip().lower()
        clean_tag = tag.strip()
        if not owner or not re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", owner):
            return None
        if not re.fullmatch(r"v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z._-]+)?", clean_tag):
            return None
        if digest:
            clean_digest = digest.strip().lower()
            if clean_digest.startswith("sha256:"):
                clean_digest = clean_digest[len("sha256:") :]
            if not re.fullmatch(r"[a-f0-9]{64}", clean_digest):
                return None
            return f"ghcr.io/{owner}/vpsagent-core@sha256:{clean_digest}"
        return f"ghcr.io/{owner}/vpsagent-core:{clean_tag}"

    def _tag_core_rollback_image(self) -> bool:
        try:
            proc = self._run_docker(
                ["tag", "vpsagent/core:local", "vpsagent/core:rollback"],
                timeout=30,
                check=False,
            )
            return proc.returncode == 0
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            return False

    def _restore_core_rollback_image(self) -> bool:
        try:
            proc = self._run_docker(
                ["tag", "vpsagent/core:rollback", "vpsagent/core:local"],
                timeout=30,
                check=False,
            )
            return proc.returncode == 0
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            return False

    def _core_answers(self) -> bool:
        """Whether the control panel answers on its own port of this server."""
        conn = http.client.HTTPConnection("127.0.0.1", CORE_HEALTH_PORT, timeout=10)
        try:
            conn.request("GET", "/api/health")
            response = conn.getresponse()
            answer = json.loads(response.read(MAX_BODY_BYTES))
            return (
                response.status == 200
                and isinstance(answer, dict)
                and answer.get("ok") is True
                and answer.get("service") == "vpsagent-api"
            )
        except (OSError, http.client.HTTPException, ValueError):
            return False
        finally:
            conn.close()

    def _core_run(self) -> tuple[int, str] | None:
        """How often Docker restarted the control panel, and since when it runs now."""
        try:
            proc = self._run_docker(
                ["inspect", "--format", "{{.RestartCount}} {{.State.StartedAt}}", "vpsagent-core"],
                timeout=15,
                check=False,
            )
            restarts, _, started_at = (proc.stdout or "").strip().partition(" ")
            return (int(restarts), started_at) if proc.returncode == 0 else None
        except (BridgeRequestError, OSError, ValueError, subprocess.SubprocessError):
            return None

    def _wait_for_core_start(self, timeout_s: float = CORE_START_TIMEOUT_S) -> str | None:
        """
        Waits until the control panel answers twice in the same run, a moment apart: one that
        crashes over and over can answer in between. Returns what is wrong, or None.
        """
        deadline = time.monotonic() + timeout_s
        first_restarts: int | None = None
        answered_in: tuple[tuple[int, str] | None] | None = None
        while True:
            run = self._core_run()
            if run is not None:
                if first_restarts is None:
                    first_restarts = run[0]
                elif run[0] - first_restarts >= CORE_START_MAX_CRASHES:
                    return "it keeps stopping right after it starts"
            if not self._core_answers():
                answered_in = None
            elif answered_in == (run,):
                return None
            else:
                answered_in = (run,)
            if time.monotonic() >= deadline:
                return f"it did not answer within {timeout_s:.0f} seconds"
            time.sleep(CORE_START_POLL_S)

    def _require_core_start(self) -> None:
        """Ends the update when the new version does not work, with its last words in the log."""
        self._append_update_log(
            "Checking that the new version works...",
            phase="restarting",
            message="Checking that the new version works...",
        )
        problem = self._wait_for_core_start()
        if problem is None:
            self._append_update_log("The new version is up and answering.")
            return
        try:
            proc = self._run_docker(
                ["logs", "--tail", "15", "vpsagent-core"], timeout=15, check=False
            )
            for line in f"{proc.stdout or ''}\n{proc.stderr or ''}".splitlines():
                # The link for the first setup works like a password.
                if line.strip() and "claim=" not in line:
                    self._append_update_log(redact_secrets(line)[:500])
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            pass  # Only the explanation is missing.
        raise RuntimeError(f"The new version did not work: {problem}.")

    def _restore_previous_core(
        self, source_dir: str, *, has_rollback_image: bool, can_rebuild: bool = True
    ) -> tuple[bool, list[str]]:
        """
        Starts the previous control panel again after a failed update: from its saved image, or
        else built from `source_dir` when that still holds the previous version.
        """
        notes: list[str] = []
        attempts: list[tuple[bool, int, str]] = []
        if has_rollback_image and self._restore_core_rollback_image():
            attempts.append((True, 120, "Restored previous core container image."))
        if can_rebuild:
            attempts.append((False, 300, "Rebuilt core container back to previous source."))
        for no_build, timeout, done in attempts:
            try:
                proc = self._run_core_compose_up(
                    source_dir,
                    log_output=False,
                    timeout=timeout,
                    no_build=no_build,
                    cleanup_old_image=False,
                )
            except Exception as exc:
                notes.append(
                    f"Could not restore previous core container: {redact_secrets(str(exc))}"
                )
                continue
            if proc.returncode != 0:
                continue
            notes.append(done)
            problem = self._wait_for_core_start()
            notes.append(
                "The previous version is running again."
                if problem is None
                else f"Warning: the previous version does not work either: {problem}. "
                "To see why, run: sudo docker logs --tail 50 vpsagent-core"
            )
            return True, notes
        notes.append("Warning: the previous version could not be started again.")
        return False, notes

    def _remove_image_ref_best_effort(self, image_ref: str) -> None:
        try:
            self._run_docker(["image", "rm", image_ref], timeout=30, check=False)
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            pass

    def _forget_previous_core(
        self, old_image_id: str | None, has_rollback_image: bool
    ) -> None:
        """After an update that worked, the previous image only takes up disk space."""
        if has_rollback_image:
            self._remove_image_ref_best_effort("vpsagent/core:rollback")
        if old_image_id:
            new_image_id = self._inspect_core_image_id()
            if new_image_id and new_image_id != old_image_id:
                self._remove_image_ref_best_effort(old_image_id)

    def _try_pull_prebuilt_core_image(
        self, image_ref: str, *, log_output: bool = True
    ) -> bool:
        try:
            pull_proc = self._run_docker(
                ["pull", image_ref], timeout=180, check=False
            )
            if pull_proc.returncode != 0:
                if log_output:
                    self._append_update_log(
                        f"Prebuilt image {image_ref} unavailable; building locally instead."
                    )
                return False
            tag_proc = self._run_docker(
                ["tag", image_ref, "vpsagent/core:local"], timeout=30, check=False
            )
            if tag_proc.returncode != 0:
                return False
            if log_output:
                self._append_update_log(
                    f"Downloaded prebuilt VPSAgent core image ({image_ref})."
                )
            return True
        except (BridgeRequestError, OSError, subprocess.SubprocessError):
            if log_output:
                self._append_update_log(
                    f"Prebuilt image {image_ref} could not be pulled; building locally instead."
                )
            return False

    def _run_core_compose_up(
        self,
        source_dir: str,
        *,
        log_output: bool = True,
        timeout: int = 600,
        prebuilt_image: str | None = None,
        no_build: bool = False,
        cleanup_old_image: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        compose_dst = os.path.join(self.vpsagent_root, "docker-compose.yml")
        env_file = os.path.join(self.vpsagent_root, ".env")
        if not os.path.isfile(compose_dst) or not os.path.isfile(env_file):
            raise RuntimeError(
                f"Core stack files not found in {self.vpsagent_root} (expected docker-compose.yml and .env)."
            )
        old_image_id = (
            self._inspect_core_image_id() if (log_output and cleanup_old_image) else None
        )
        used_prebuilt = bool(
            not no_build
            and prebuilt_image
            and self._try_pull_prebuilt_core_image(prebuilt_image, log_output=log_output)
        )
        skip_build = no_build or used_prebuilt
        compose_env = {
            k: v
            for k, v in os.environ.items()
            if k not in ("DOCKER_BUILDKIT", "COMPOSE_DOCKER_CLI_BUILD")
        }
        compose_env["VPSAGENT_REPO_DIR"] = source_dir
        if not skip_build and self._host_has_buildx():
            compose_env["DOCKER_BUILDKIT"] = "1"
            compose_env["COMPOSE_DOCKER_CLI_BUILD"] = "1"
        proc = subprocess.run(
            [
                self.docker_bin,
                "compose",
                "--project-directory",
                self.vpsagent_root,
                "-f",
                compose_dst,
                "--env-file",
                env_file,
                "up",
                "-d",
                "--no-build" if skip_build else "--build",
            ],
            capture_output=True,
            text=True,
            timeout=timeout,
            check=False,
            env=compose_env,
        )
        if log_output:
            combined_out = (
                (proc.stdout or "") + "\n" + (proc.stderr or "")
            ).splitlines()
            for line in combined_out[-40:]:
                if line.strip():
                    self._append_update_log(line)
        if proc.returncode == 0 and log_output and cleanup_old_image and old_image_id:
            new_image_id = self._inspect_core_image_id()
            if new_image_id and new_image_id != old_image_id:
                self._remove_image_ref_best_effort(old_image_id)
        # `compose up` may recreate the Caddy container, which silently drops every
        # per-app network attached at runtime by route_caddy. Re-attach them so routed
        # apps keep working instead of returning 502 after an update or rollback.
        try:
            self._reconnect_caddy_app_networks()
        except Exception as exc:
            self._append_update_log(
                f"Warning: could not re-attach Caddy to app networks: {redact_secrets(str(exc))}"
            )
        return proc

    def _caddy_routed_app_slugs(self) -> list[str]:
        try:
            real_caddy_dir = ensure_real_directory(self.caddy_apps_dir, "caddyAppsDir")
            entries = sorted(os.listdir(real_caddy_dir))
        except (BridgeRequestError, OSError):
            return []
        slugs: list[str] = []
        for entry in entries:
            if not entry.endswith(".caddy"):
                continue
            slug = entry[:-6]
            if not SLUG_PATTERN.match(slug) or slug in RESERVED_SLUGS:
                continue
            try:
                route_text = _read_regular_file_nofollow(
                    os.path.join(real_caddy_dir, entry),
                    MAX_BODY_BYTES,
                    f'Caddy route for "{slug}"',
                )
            except BridgeRequestError:
                continue
            if f"reverse_proxy vpsagent-app-{slug}:" in route_text:
                slugs.append(slug)
        return slugs

    def _reconnect_caddy_app_networks(self) -> dict[str, list[str]]:
        result: dict[str, list[str]] = {
            "connected": [],
            "alreadyConnected": [],
            "skipped": [],
            "failed": [],
        }
        slugs = self._caddy_routed_app_slugs()
        if not slugs:
            return result
        with self._caddy_lock:
            for slug in slugs:
                network_name = f"vpsagent-{slug}_app_net"
                try:
                    proc = self._run_docker(
                        ["network", "connect", network_name, self.caddy_container],
                        timeout=15,
                        check=False,
                    )
                except (BridgeRequestError, OSError, subprocess.SubprocessError) as exc:
                    result["failed"].append(slug)
                    self._append_update_log(
                        f"Warning: could not re-attach Caddy to {network_name}: {redact_secrets(str(exc))}"
                    )
                    continue
                if proc.returncode == 0:
                    result["connected"].append(slug)
                    continue
                err_text = (proc.stderr or proc.stdout or "").strip()
                lowered = err_text.lower()
                if "already exists" in lowered or "already connected" in lowered:
                    result["alreadyConnected"].append(slug)
                elif (
                    "no such network" in lowered
                    or f"network {network_name} not found" in lowered
                ):
                    result["skipped"].append(slug)
                    self._append_update_log(
                        f'Skipped Caddy network for app "{slug}": {network_name} does not exist (app is not running).'
                    )
                else:
                    result["failed"].append(slug)
                    self._append_update_log(
                        f"Warning: could not re-attach Caddy to {network_name}: {redact_secrets(err_text or 'unknown error')}"
                    )
        attached = len(result["connected"]) + len(result["alreadyConnected"])
        self._append_update_log(
            f"Caddy app networks: {attached} of {len(slugs)} routed app(s) attached"
            f" ({len(result['connected'])} re-attached, {len(result['skipped'])} skipped, {len(result['failed'])} failed)."
        )
        return result

    def _install_bridge_script_if_changed(
        self, source_dir: str
    ) -> tuple[bool, bytes | None]:
        bridge_src = os.path.join(source_dir, "bootstrap", "runtime-bridge.py")
        bridge_dst = os.path.join(self.vpsagent_root, "runtime-bridge.py")
        if not (os.path.isfile(bridge_src) and os.path.isdir(self.vpsagent_root)):
            return False, None
        with open(bridge_src, "rb") as fh:
            new_bytes = fh.read()
        old_bytes: bytes | None = None
        if os.path.isfile(bridge_dst):
            with open(bridge_dst, "rb") as fh:
                old_bytes = fh.read()
        if old_bytes == new_bytes:
            return False, old_bytes
        tmp_bridge = f"{bridge_dst}.tmp.{os.getpid()}"
        try:
            with open(tmp_bridge, "wb") as fh:
                fh.write(new_bytes)
            os.chmod(tmp_bridge, 0o750)
            os.replace(tmp_bridge, bridge_dst)
            tmp_bridge = None
        finally:
            if tmp_bridge and os.path.lexists(tmp_bridge):
                try:
                    os.unlink(tmp_bridge)
                except OSError:
                    pass
        self._append_update_log(
            "Updated host Runtime Bridge script; scheduling seamless restart...",
            phase="restarting",
            message="Finishing update and restarting background bridge...",
        )
        return True, old_bytes

    def _restore_bridge_script(self, old_bytes: bytes | None) -> str | None:
        bridge_dst = os.path.join(self.vpsagent_root, "runtime-bridge.py")
        rb_tmp = f"{bridge_dst}.rollback.{os.getpid()}"
        try:
            if old_bytes is not None:
                with open(rb_tmp, "wb") as fh:
                    fh.write(old_bytes)
                os.chmod(rb_tmp, 0o750)
                os.replace(rb_tmp, bridge_dst)
                return "Restored previous runtime-bridge.py script."
            if os.path.lexists(bridge_dst):
                os.unlink(bridge_dst)
                return "Removed newly installed runtime-bridge.py script."
        except OSError as exc:
            try:
                if os.path.lexists(rb_tmp):
                    os.unlink(rb_tmp)
            except OSError:
                pass
            return f"Failed to restore runtime-bridge.py: {redact_secrets(str(exc))}"
        return None

    def _rollback_restored_caddy_if_needed(
        self, rollback_notes: list[str], *, was_active: bool
    ) -> None:
        if not was_active:
            return
        if not any(
            "Caddyfile" in note and "Restored previous configuration files" in note
            for note in rollback_notes
        ):
            return
        try:
            with self._caddy_lock:
                self._validate_and_reload_caddy()
            rollback_notes.append("Reloaded Caddy with restored configuration.")
        except Exception as exc:
            rollback_notes.append(
                f"Warning: Caddy reload during rollback failed: {redact_secrets(str(exc))}"
            )

    def _schedule_bridge_restart(self) -> None:
        time.sleep(0.25)
        try:
            is_active = self._run_cmd(
                [self.systemctl_bin, "is-active", "vpsagent-runtime.service"],
                label="systemd",
                timeout=5,
                check=False,
            )
            if is_active.returncode == 0:
                self._run_cmd(
                    [
                        self.systemctl_bin,
                        "restart",
                        "--no-block",
                        "vpsagent-runtime.service",
                    ],
                    label="systemd",
                    timeout=10,
                    check=False,
                )
        except Exception:
            pass
