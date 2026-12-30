class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def _require_host_admin(self, action_label: str) -> None:
        if not self.enable_host_admin:
            raise BridgeRequestError(
                403,
                f"Host administration is turned off on this server, so '{action_label}' is blocked. "
                "To turn it on, connect to your server over SSH and run "
                f"`{ENABLE_HOST_ADMIN_CMD_HINT}` "
                "(or re-run install.sh with `--enable-host-admin`, or set "
                "VPSAGENT_ENABLE_HOST_ADMIN=true in /var/lib/vpsagent/.env and restart vpsagent-runtime).",
            )

    def host_exec(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("run_host_command")
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise BridgeRequestError(
                400, "Field 'command' must be a non-empty string (max 8000 chars)."
            )
        cwd_raw = payload.get("cwd")
        cwd: str | None = None
        if cwd_raw is not None:
            cwd = self._validate_abs_path(cwd_raw, "cwd")
            if not os.path.isdir(cwd):
                raise BridgeRequestError(
                    400, f"Working directory does not exist: {cwd}"
                )
        raw_timeout = payload.get("timeoutSeconds", DEFAULT_HOST_CMD_TIMEOUT_S)
        if not isinstance(raw_timeout, (int, float)) or isinstance(raw_timeout, bool):
            raise BridgeRequestError(400, "Field 'timeoutSeconds' must be a number.")
        timeout_s = max(1, min(int(raw_timeout), MAX_HOST_CMD_TIMEOUT_S))

        shell_bin = "/bin/bash" if os.path.exists("/bin/bash") else "/bin/sh"
        t0 = time.monotonic()
        rc, stdout, stderr, truncated = self._run_cmd_bounded(
            [shell_bin, "-lc", command],
            label="Host shell",
            timeout=timeout_s,
            cwd=cwd,
        )
        elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
        return {
            "exitCode": rc,
            "stdout": stdout,
            "stderr": stderr,
            "durationMs": elapsed_ms,
            "truncated": truncated,
        }

    def list_files(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)
        show_hidden = bool(payload.get("showHidden", False))
        raw_max = payload.get("maxEntries", 200)
        if not isinstance(raw_max, int) or isinstance(raw_max, bool):
            raise BridgeRequestError(400, "Field 'maxEntries' must be an integer.")
        max_entries = max(1, min(raw_max, 500))

        dir_fd, _resolved = self._open_scoped_fd(
            target_path, expect_dir=True, restricted_roots=restricted_roots
        )
        try:
            try:
                with os.scandir(dir_fd) as it:
                    raw_entries = list(it)
            except OSError as exc:
                raise BridgeRequestError(500, redact_secrets(str(exc))) from exc

            entries: list[dict[str, Any]] = []
            for item in raw_entries:
                if not show_hidden and item.name.startswith("."):
                    continue
                try:
                    st = item.stat(follow_symlinks=False)
                    if stat.S_ISLNK(st.st_mode):
                        entry_type = "symlink"
                    elif stat.S_ISDIR(st.st_mode):
                        entry_type = "dir"
                    elif stat.S_ISREG(st.st_mode):
                        entry_type = "file"
                    else:
                        entry_type = "other"
                    size_bytes = int(st.st_size) if entry_type == "file" else 0
                    mod_at = datetime.fromtimestamp(
                        st.st_mtime, tz=timezone.utc
                    ).isoformat()
                except OSError:
                    entry_type = "other"
                    size_bytes = 0
                    mod_at = None
                entries.append(
                    {
                        "name": item.name,
                        "path": os.path.join(target_path, item.name),
                        "type": entry_type,
                        "sizeBytes": size_bytes,
                        "modifiedAt": mod_at,
                    }
                )
        finally:
            os.close(dir_fd)

        entries.sort(key=lambda e: (0 if e["type"] == "dir" else 1, e["name"].lower()))
        truncated = len(entries) > max_entries
        return {
            "path": target_path,
            "entries": entries[:max_entries],
            "truncated": truncated,
        }

    def read_file(self, payload: dict[str, Any]) -> dict[str, Any]:
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)

        raw_start = payload.get("startLine", 1)
        raw_end = payload.get("endLine")
        raw_max_bytes = payload.get("maxBytes", 65536)
        if not isinstance(raw_start, int) or isinstance(raw_start, bool) or raw_start < 1:
            raise BridgeRequestError(400, "Field 'startLine' must be an integer >= 1.")
        if raw_end is not None and (
            not isinstance(raw_end, int)
            or isinstance(raw_end, bool)
            or raw_end < raw_start
        ):
            raise BridgeRequestError(
                400, "Field 'endLine' must be an integer >= startLine."
            )
        if not isinstance(raw_max_bytes, int) or isinstance(raw_max_bytes, bool):
            raise BridgeRequestError(400, "Field 'maxBytes' must be an integer.")
        max_bytes = max(256, min(raw_max_bytes, MAX_READ_FILE_BYTES))

        file_fd, _resolved = self._open_scoped_fd(
            target_path, expect_dir=False, restricted_roots=restricted_roots
        )
        try:
            with os.fdopen(file_fd, "rb") as fh:
                size_bytes = os.fstat(fh.fileno()).st_size
                raw_chunk = fh.read(MAX_READ_SCAN_BYTES + 1)
        except OSError as exc:
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc

        scan_truncated = len(raw_chunk) > MAX_READ_SCAN_BYTES
        if scan_truncated:
            raw_chunk = raw_chunk[:MAX_READ_SCAN_BYTES]
        decoded = raw_chunk.decode("utf-8", errors="replace")
        all_lines = decoded.splitlines()

        total_lines = len(all_lines)
        start_idx = raw_start - 1
        end_idx = raw_end if raw_end is not None else total_lines
        selected = all_lines[start_idx:end_idx]
        joined = "\n".join(selected)
        content, truncated = self._truncate_redacted_output(joined, max_bytes=max_bytes)
        actual_end = min(end_idx, total_lines)
        return {
            "path": target_path,
            "content": content,
            "sizeBytes": int(size_bytes),
            "totalLines": total_lines,
            "startLine": raw_start,
            "endLine": actual_end,
            "truncated": scan_truncated or truncated or (actual_end < total_lines),
        }

    def _open_scoped_parent_fd(
        self,
        target_path: str,
        *,
        restricted_roots: list[str] | None = None,
        create_dirs: bool = False,
        inherit_owner: tuple[int, int] | None = None,
        missing_parent_status: int = 400,
    ) -> tuple[int, str, str]:
        """Walks from a canonical allowed root to `dirname(target_path)` with O_NOFOLLOW.

        Resolves only the parent directory so the final component (`leaf`) is never
        followed across symlinks; callers operate on `leaf` relative to `parent_fd`.
        """
        norm_target = os.path.normpath(target_path)
        parent_dir, leaf = os.path.split(norm_target)
        if not leaf or leaf in (".", ".."):
            raise BridgeRequestError(
                403, f"Path '{target_path}' escapes the allowed directory."
            )
        resolved_parent = os.path.realpath(parent_dir)
        resolved_leaf_path = os.path.join(resolved_parent, leaf)
        matching_allowed = [
            root
            for root in self.allowed_file_roots
            if self._is_within_roots(resolved_parent, [root])
        ]
        if not matching_allowed:
            raise BridgeRequestError(
                403, f"Path '{target_path}' is outside allowed host directories."
            )
        base_root = min(matching_allowed, key=len)
        if restricted_roots is not None:
            matching_restricted = [
                root
                for root in restricted_roots
                if self._is_within_roots(resolved_parent, [root])
            ]
            if not matching_restricted:
                raise BridgeRequestError(
                    403, f"Path '{target_path}' is outside the allowed file scope."
                )
            pass_root = min(matching_restricted, key=len)
            base_root = pass_root if len(pass_root) >= len(base_root) else base_root

        self._assert_not_secret_file(base_root)
        rel_parent = os.path.relpath(resolved_parent, base_root)
        parent_parts = [p for p in rel_parent.split(os.sep) if p and p != "."]
        if any(p == ".." for p in parent_parts):
            raise BridgeRequestError(
                403, f"Path '{target_path}' escapes the allowed directory."
            )
        dir_flags = (
            os.O_RDONLY
            | getattr(os, "O_CLOEXEC", 0)
            | getattr(os, "O_DIRECTORY", 0)
        )
        nofollow_flag = getattr(os, "O_NOFOLLOW", 0)
        if create_dirs and not os.path.exists(base_root):
            os.makedirs(base_root, exist_ok=True)
        try:
            cur_fd = os.open(base_root, dir_flags)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                msg = (
                    f"Path not found: {target_path}"
                    if missing_parent_status == 404
                    else f"Parent directory does not exist: {parent_dir}"
                )
                raise BridgeRequestError(missing_parent_status, msg) from exc
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
        cur_logical = base_root
        try:
            for part in parent_parts:
                cur_logical = os.path.join(cur_logical, part)
                self._assert_not_secret_file(cur_logical)
                try:
                    next_fd = os.open(part, dir_flags | nofollow_flag, dir_fd=cur_fd)
                except OSError as exc:
                    if exc.errno == errno.ENOENT and create_dirs:
                        try:
                            os.mkdir(part, 0o755, dir_fd=cur_fd)
                        except FileExistsError:
                            pass
                        next_fd = os.open(part, dir_flags | nofollow_flag, dir_fd=cur_fd)
                        if inherit_owner is not None:
                            try:
                                os.fchown(next_fd, inherit_owner[0], inherit_owner[1])
                            except OSError:
                                pass
                    elif exc.errno == errno.ENOENT:
                        msg = (
                            f"Path not found: {target_path}"
                            if missing_parent_status == 404
                            else f"Parent directory does not exist: {parent_dir}"
                        )
                        raise BridgeRequestError(missing_parent_status, msg) from exc
                    elif exc.errno == errno.ELOOP:
                        raise BridgeRequestError(
                            403, f"Refusing to follow symlink during scoped file access: {target_path}"
                        ) from exc
                    else:
                        raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
                os.close(cur_fd)
                cur_fd = next_fd
            self._assert_not_secret_file(os.path.join(cur_logical, leaf))
            return cur_fd, leaf, resolved_leaf_path
        except Exception:
            os.close(cur_fd)
            raise

    def write_file(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("write_file")
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)
        self._assert_allowed_file_path(target_path, restricted_roots=restricted_roots)

        content = payload.get("content")
        if not isinstance(content, str):
            raise BridgeRequestError(400, "Field 'content' must be a string.")
        encoded = content.encode("utf-8")
        if len(encoded) > MAX_WRITE_FILE_BYTES:
            raise BridgeRequestError(
                413,
                f"File content exceeds maximum size ({MAX_WRITE_FILE_BYTES} bytes).",
            )
        append = bool(payload.get("append", False))
        create_dirs = bool(payload.get("createDirs", False))

        parent_dir = os.path.dirname(target_path)
        inherit_owner: tuple[int, int] | None = None
        if hasattr(os, "geteuid") and os.geteuid() == 0:
            # Inherit the nearest existing ancestor's non-root owner (e.g. an app's data/
            # or workspace/ owned by 1000:1000) so newly created files stay writable by the app.
            probe = parent_dir
            while probe and not os.path.exists(probe):
                nxt = os.path.dirname(probe)
                if nxt == probe:
                    break
                probe = nxt
            if probe and os.path.isdir(probe):
                try:
                    pst = os.lstat(probe)
                    if pst.st_uid != 0 or pst.st_gid != 0:
                        inherit_owner = (pst.st_uid, pst.st_gid)
                except OSError:
                    inherit_owner = None

        parent_fd, leaf, _ = self._open_scoped_parent_fd(
            target_path,
            restricted_roots=restricted_roots,
            create_dirs=create_dirs,
            inherit_owner=inherit_owner,
        )
        try:
            existed_before = True
            try:
                os.lstat(leaf, dir_fd=parent_fd)
            except FileNotFoundError:
                existed_before = False
            open_flags = (
                os.O_WRONLY
                | os.O_CREAT
                | (os.O_APPEND if append else os.O_TRUNC)
                | getattr(os, "O_NOFOLLOW", 0)
                | getattr(os, "O_CLOEXEC", 0)
            )
            file_fd = os.open(leaf, open_flags, 0o644, dir_fd=parent_fd)
            try:
                fst = os.fstat(file_fd)
                if not stat.S_ISREG(fst.st_mode):
                    raise BridgeRequestError(
                        400, f"Path is not a regular file: {target_path}"
                    )
                if inherit_owner is not None and not existed_before:
                    try:
                        os.fchown(file_fd, inherit_owner[0], inherit_owner[1])
                    except OSError:
                        pass
                with os.fdopen(file_fd, "wb") as fh:
                    file_fd = -1
                    fh.write(encoded)
            finally:
                if file_fd >= 0:
                    os.close(file_fd)
        except BridgeRequestError:
            raise
        except OSError as exc:
            if exc.errno == errno.ELOOP:
                raise BridgeRequestError(
                    403, f"Refusing to follow symlink while writing file: {target_path}"
                ) from exc
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
        finally:
            os.close(parent_fd)

        return {
            "ok": True,
            "path": target_path,
            "bytesWritten": len(encoded),
            "appended": append,
        }

    def delete_file(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("delete_file")
        target_path = self._validate_abs_path(payload.get("path"))
        restricted_roots = self._resolve_restricted_file_roots(payload)
        if target_path in PROTECTED_DELETE_PATHS or os.path.realpath(
            target_path
        ) in PROTECTED_DELETE_PATHS:
            raise BridgeRequestError(
                403, f"Refusing to delete protected system path: {target_path}"
            )
        self._assert_allowed_file_path(
            target_path, allow_root_self=False, restricted_roots=restricted_roots
        )

        recursive = bool(payload.get("recursive", False))
        parent_fd, leaf, resolved_target = self._open_scoped_parent_fd(
            target_path,
            restricted_roots=restricted_roots,
            create_dirs=False,
            missing_parent_status=404,
        )
        try:
            try:
                st = os.lstat(leaf, dir_fd=parent_fd)
            except FileNotFoundError as exc:
                raise BridgeRequestError(404, f"Path not found: {target_path}") from exc

            if stat.S_ISLNK(st.st_mode):
                os.unlink(leaf, dir_fd=parent_fd)
                deleted_type = "symlink"
            elif stat.S_ISDIR(st.st_mode):
                if recursive:
                    for dirpath, dirnames, filenames in os.walk(
                        resolved_target, followlinks=False
                    ):
                        for entry_name in (*dirnames, *filenames):
                            entry_path = os.path.join(dirpath, entry_name)
                            if self._is_secret_path(entry_path):
                                raise BridgeRequestError(
                                    403,
                                    f"Refusing recursive delete because directory contains protected file: {entry_name}",
                                )
                            if not self._is_within_allowed_roots(os.path.realpath(entry_path)):
                                raise BridgeRequestError(
                                    403,
                                    f"Refusing recursive delete because entry resolves outside allowed directories: {entry_name}",
                                )
                    shutil.rmtree(resolved_target)
                else:
                    os.rmdir(leaf, dir_fd=parent_fd)
                deleted_type = "dir"
            else:
                os.unlink(leaf, dir_fd=parent_fd)
                deleted_type = "file"
        except BridgeRequestError:
            raise
        except OSError as exc:
            raise BridgeRequestError(400, redact_secrets(str(exc))) from exc
        finally:
            os.close(parent_fd)

        return {
            "ok": True,
            "path": target_path,
            "deletedType": deleted_type,
        }

    def list_services(self, payload: dict[str, Any]) -> dict[str, Any]:
        filter_str = payload.get("filter")
        if filter_str is not None and not isinstance(filter_str, str):
            raise BridgeRequestError(400, "Field 'filter' must be a string.")
        filter_lower = filter_str.strip().lower() if filter_str else ""

        state = payload.get("state", "all")
        if state not in ("all", "running", "failed"):
            raise BridgeRequestError(
                400, "Field 'state' must be one of: all, running, failed."
            )

        raw_limit = payload.get("limit", 100)
        if not isinstance(raw_limit, int) or isinstance(raw_limit, bool):
            raise BridgeRequestError(400, "Field 'limit' must be an integer.")
        limit = max(1, min(raw_limit, 300))

        cmd = [
            self.systemctl_bin,
            "list-units",
            "--type=service",
            "--all",
            "--no-pager",
            "--no-legend",
            "--plain",
        ]
        if state == "running":
            cmd.append("--state=running")
        elif state == "failed":
            cmd.append("--state=failed")

        proc = self._run_cmd(cmd, label="systemd", timeout=20, check=False)
        if proc.returncode != 0:
            detail = (proc.stderr or proc.stdout or "systemctl failed").strip()
            raise BridgeRequestError(502, redact_secrets(detail))

        services: list[dict[str, str]] = []
        for line in (proc.stdout or "").splitlines():
            parts = line.strip().split(None, 4)
            if len(parts) < 4:
                continue
            name, load_state, active_state, sub_state = parts[:4]
            description = parts[4] if len(parts) > 4 else ""
            if filter_lower and filter_lower not in name.lower() and filter_lower not in description.lower():
                continue
            services.append(
                {
                    "name": name,
                    "loadState": load_state,
                    "activeState": active_state,
                    "subState": sub_state,
                    "description": redact_secrets(description),
                }
            )

        truncated = len(services) > limit
        return {
            "services": services[:limit],
            "truncated": truncated,
        }

    def manage_service(self, payload: dict[str, Any]) -> dict[str, Any]:
        service = payload.get("service")
        if not isinstance(service, str) or not SERVICE_UNIT_PATTERN.fullmatch(
            service.strip()
        ):
            raise BridgeRequestError(400, "Field 'service' is invalid.")
        service = service.strip()
        action = payload.get("action")
        if not isinstance(action, str) or action not in ALLOWED_SERVICE_ACTIONS:
            raise BridgeRequestError(
                400,
                "Field 'action' must be one of: start, stop, restart, reload, enable, disable, status.",
            )
        if action != "status":
            self._require_host_admin("manage_service")
        if is_protected_service(service) and action in ("stop", "disable"):
            raise BridgeRequestError(
                403,
                f"Cannot {action} protected system service '{service}' because it could lock you out or break VPSAgent.",
            )

        cmd = [self.systemctl_bin, action, "--", service]
        if action == "status":
            cmd.insert(1, "--no-pager")
        proc = self._run_cmd(cmd, label="systemd", timeout=60, check=False)
        state_proc = self._run_cmd(
            [self.systemctl_bin, "is-active", "--", service],
            label="systemd",
            timeout=10,
            check=False,
        )
        active_state = (state_proc.stdout or state_proc.stderr or "unknown").strip()
        raw_out = (proc.stdout or "") + ("\n" + proc.stderr if proc.stderr else "")
        output, _ = self._truncate_redacted_output(raw_out.strip(), max_bytes=16 * 1024)
        ok = proc.returncode == 0 or (action == "status" and proc.returncode in (0, 3))
        return {
            "ok": ok,
            "service": service,
            "action": action,
            "activeState": active_state,
            "output": output,
        }

    def restart_vps(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("restart_vps")
        if payload.keys() != {"confirm"} or payload["confirm"] is not True:
            raise BridgeRequestError(400, "Confirm the VPS restart first.")
        self._run_cmd(
            ["systemd-run", "--unit=vpsagent-restart-vps", "--on-active=10s",
             "--timer-property=AccuracySec=1s", self.systemctl_bin, "reboot"],
            label="Schedule VPS restart",
            timeout=5,
        )
        return {"scheduled": True, "delaySeconds": 10}

    def shutdown_vps(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("shutdown_vps")
        if payload.keys() != {"confirm"} or payload["confirm"] is not True:
            raise BridgeRequestError(400, "Confirm the VPS shutdown first.")
        allow_wake_up()
        self._run_cmd(
            ["systemd-run", "--unit=vpsagent-shutdown-vps", "--on-active=10s",
             "--timer-property=AccuracySec=1s", self.systemctl_bin, "poweroff"],
            label="Schedule VPS shutdown",
            timeout=5,
        )
        return {"scheduled": True, "delaySeconds": 10}

    def docker_cleanup(self, payload: dict[str, Any]) -> dict[str, Any]:
        self._require_host_admin("docker_cleanup")
        prune_images = payload.get("pruneImages", True) is not False
        prune_build_cache = payload.get("pruneBuildCache", True) is not False
        prune_volumes = bool(payload.get("pruneVolumes", False))

        outputs: list[str] = []
        reclaimed_lines: list[str] = []

        steps: list[tuple[str, list[str]]] = [
            ("containers", ["container", "prune", "-f"]),
            ("networks", ["network", "prune", "-f"]),
        ]
        if prune_images:
            steps.append(("dangling-images", ["image", "prune", "-f"]))
            steps.append(
                ("images", ["image", "prune", "-af", "--filter", "label!=vpsagent.managed=true"])
            )
        if prune_build_cache:
            steps.append(("build-cache", ["builder", "prune", "-f"]))
        if prune_volumes:
            steps.append(("volumes", ["volume", "prune", "-f"]))

        all_ok = True
        failed_steps: list[str] = []
        for label, docker_args in steps:
            proc = self._run_docker(docker_args, timeout=120, check=False)
            if proc.returncode != 0:
                all_ok = False
                failed_steps.append(f"{label} (exit {proc.returncode})")
            combined = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
            outputs.append(f"[{label}] (exit {proc.returncode})\n{combined}")
            for line in combined.splitlines():
                if "reclaimed" in line.lower() or "total" in line.lower():
                    reclaimed_lines.append(f"{label}: {line.strip()}")

        full_output, _ = self._truncate_redacted_output(
            "\n\n".join(outputs), max_bytes=32 * 1024
        )
        if not all_ok:
            reclaimed_summary = (
                f"Docker cleanup failed on: {', '.join(failed_steps)}"
                + (f"; {'; '.join(reclaimed_lines)}" if reclaimed_lines else "")
            )
        else:
            reclaimed_summary = (
                "; ".join(reclaimed_lines)
                if reclaimed_lines
                else "Docker cleanup completed."
            )
        return {
            "ok": all_ok,
            "output": full_output,
            "reclaimedSummary": redact_secrets(reclaimed_summary),
        }
