class RuntimeService:  # continued (build_bridge.py leaves this line out)
    # -------------------------------------------------------------------------
    # VPS Manager Endpoints (Command Exec, File Management, Services, Cleanup)
    # -------------------------------------------------------------------------

    @staticmethod
    def _truncate_redacted_output(
        text: str, max_bytes: int = MAX_COMMAND_OUTPUT_BYTES
    ) -> tuple[str, bool]:
        redacted = redact_secrets(text)
        encoded = redacted.encode("utf-8", errors="replace")
        if len(encoded) <= max_bytes:
            return redacted, False
        clipped = encoded[:max_bytes].decode("utf-8", errors="ignore")
        return clipped + "\n...[output truncated]", True

    @staticmethod
    def _validate_abs_path(raw: Any, field: str = "path") -> str:
        if not isinstance(raw, str) or not raw.strip():
            raise BridgeRequestError(400, f"Field '{field}' must be a non-empty string.")
        cleaned = raw.strip()
        if "\x00" in cleaned or len(cleaned) > 1024:
            raise BridgeRequestError(400, f"Field '{field}' is invalid.")
        if not os.path.isabs(cleaned):
            raise BridgeRequestError(400, f"Field '{field}' must be an absolute path.")
        return os.path.normpath(cleaned)

    @staticmethod
    def _is_secret_path(target_path: str) -> bool:
        for candidate in (target_path, os.path.realpath(target_path)):
            if (
                candidate in ("/etc/shadow", "/etc/gshadow")
                or candidate.startswith("/var/lib/vpsagent/run/")
                or candidate == "/var/lib/vpsagent/run"
                or candidate.startswith("/var/lib/vpsagent/data/")
                or candidate == "/var/lib/vpsagent/data"
                # Password hashes of apps. Changing these files could also remove a password.
                or f"{candidate}/".startswith("/var/lib/vpsagent/caddy/")
            ):
                return True
            for part in candidate.split(os.sep):
                if not part:
                    continue
                lower_part = part.lower()
                if (
                    lower_part in SECRET_FILE_BASENAMES
                    or lower_part == ".env"
                    or lower_part.startswith(".env.")
                    or lower_part.endswith(".pem")
                    or lower_part.endswith(".key")
                    or lower_part.endswith(".p12")
                    or lower_part.endswith(".pfx")
                    or lower_part.endswith(".sqlite")
                    or lower_part.endswith(".sqlite-wal")
                    or lower_part.endswith(".sqlite-shm")
                    or lower_part == "registry.db"
                    # Also its journal files and the copies made before an update.
                    or lower_part.startswith(("registry.db-", "registry.db."))
                ):
                    return True
        return False

    def _assert_not_secret_file(self, abs_path: str) -> None:
        if self._is_secret_path(abs_path):
            raise BridgeRequestError(
                403,
                "Access to sensitive secret or credential files is blocked for safety.",
            )

    @staticmethod
    def _is_within_roots(resolved_path: str, roots: list[str]) -> bool:
        for root in roots:
            try:
                if os.path.commonpath([resolved_path, root]) == root:
                    return True
            except ValueError:
                continue
        return False

    def _is_within_allowed_roots(self, resolved_path: str) -> bool:
        return self._is_within_roots(resolved_path, self.allowed_file_roots)

    def _resolve_restricted_file_roots(self, payload: dict[str, Any]) -> list[str] | None:
        raw_slugs = payload.get("restrictToSlugs")
        if raw_slugs is not None:
            if not isinstance(raw_slugs, list) or len(raw_slugs) == 0:
                raise BridgeRequestError(
                    400, "Field 'restrictToSlugs' must be a non-empty list of app slugs."
                )
            real_apps_root = os.path.realpath(self.apps_root)
            roots: list[str] = []
            for raw_slug in raw_slugs:
                slug = validate_slug(raw_slug)
                candidate = os.path.normpath(os.path.join(real_apps_root, slug))
                if os.path.islink(candidate):
                    raise BridgeRequestError(
                        403, f"App folder for '{slug}' cannot be a symbolic link."
                    )
                real_candidate = os.path.realpath(candidate)
                if real_candidate != candidate:
                    raise BridgeRequestError(
                        403, f"App folder for '{slug}' escapes its assigned directory."
                    )
                roots.append(real_candidate)
            return roots
        if payload.get("restrictToAppsRoot") is True:
            return [os.path.realpath(self.apps_root)]
        return None

    def _open_scoped_fd(
        self,
        target_path: str,
        *,
        expect_dir: bool,
        restricted_roots: list[str] | None = None,
    ) -> tuple[int, str]:
        """
        Validates `target_path` against allowed/restricted roots and opens it via
        directory-fd traversal with O_NOFOLLOW at every component so concurrent
        symlink swaps cannot escape the permitted directory between check and open.
        """
        resolved = self._assert_allowed_file_path(
            target_path, restricted_roots=restricted_roots
        )
        matching_allowed = [
            root
            for root in self.allowed_file_roots
            if self._is_within_roots(resolved, [root])
        ]
        if not matching_allowed:
            raise BridgeRequestError(
                403,
                f"Path '{target_path}' is outside the allowed file scope.",
            )
        # Start from the shallowest matching allowed root so nested allowlists
        # never skip ancestor secret-directory or symlink checks.
        allowed_root = min(matching_allowed, key=len)

        if restricted_roots is not None:
            matching_restricted = [
                root
                for root in restricted_roots
                if self._is_within_roots(resolved, [root])
            ]
            if not matching_restricted:
                raise BridgeRequestError(
                    403,
                    f"Path '{target_path}' is outside the allowed file scope.",
                )
            pass_root = min(matching_restricted, key=len)
            # Both allowed_root and pass_root are canonical ancestors of resolved;
            # pick the deeper one as their intersection.
            base_root = (
                pass_root if len(pass_root) >= len(allowed_root) else allowed_root
            )
        else:
            base_root = allowed_root

        # Ensure the anchor itself (and all of its ancestors) are not protected.
        self._assert_not_secret_file(base_root)

        # When restricted_roots is active and base_root lies inside real_apps_root
        # (either an app folder or a narrower allowlisted subfolder inside it),
        # anchor at real_apps_root and traverse through the app slug and all
        # intermediate components with O_NOFOLLOW so symlink swaps cannot redirect
        # the anchor itself.
        real_apps_root = os.path.realpath(self.apps_root)
        anchor_dir = base_root
        prefix_parts: list[str] = []
        if (
            restricted_roots is not None
            and base_root != real_apps_root
            and self._is_within_roots(base_root, [real_apps_root])
        ):
            anchor_dir = real_apps_root
            rel_base = os.path.relpath(base_root, real_apps_root)
            prefix_parts = [p for p in rel_base.split(os.sep) if p and p != "."]

        rel_target = os.path.relpath(resolved, base_root)
        target_parts = (
            []
            if rel_target in ("", ".")
            else [p for p in rel_target.split(os.sep) if p and p != "."]
        )
        all_parts = [*prefix_parts, *target_parts]
        if any(p == ".." for p in all_parts):
            raise BridgeRequestError(
                403, f"Path '{target_path}' escapes the allowed directory."
            )

        base_flags = os.O_RDONLY | getattr(os, "O_CLOEXEC", 0)
        dir_flags = base_flags | getattr(os, "O_DIRECTORY", 0)
        nofollow_flag = getattr(os, "O_NOFOLLOW", 0)
        nonblock_flag = getattr(os, "O_NONBLOCK", 0)

        try:
            cur_fd = os.open(anchor_dir, dir_flags)
        except OSError as exc:
            if exc.errno == errno.ENOENT:
                raise BridgeRequestError(
                    404,
                    f"{'Directory' if expect_dir else 'File'} not found: {target_path}",
                ) from exc
            if exc.errno == errno.ENOTDIR:
                raise BridgeRequestError(
                    400, f"Path is not a directory: {target_path}"
                ) from exc
            raise BridgeRequestError(500, redact_secrets(str(exc))) from exc

        cur_logical = anchor_dir
        try:
            if not all_parts:
                if not expect_dir:
                    raise BridgeRequestError(
                        400, f"Path is not a regular file: {target_path}"
                    )
                return cur_fd, resolved

            for idx, part in enumerate(all_parts):
                cur_logical = os.path.join(cur_logical, part)
                self._assert_not_secret_file(cur_logical)
                is_last = idx == len(all_parts) - 1
                if not is_last or expect_dir:
                    flags = dir_flags | nofollow_flag
                else:
                    flags = base_flags | nofollow_flag | nonblock_flag
                try:
                    next_fd = os.open(part, flags, dir_fd=cur_fd)
                except OSError as exc:
                    if exc.errno == errno.ENOENT:
                        raise BridgeRequestError(
                            404,
                            f"{'Directory' if expect_dir else 'File'} not found: {target_path}",
                        ) from exc
                    if exc.errno == errno.ELOOP:
                        raise BridgeRequestError(
                            403,
                            f"Refusing to follow symlink during scoped file access: {target_path}",
                        ) from exc
                    if exc.errno == errno.ENOTDIR:
                        raise BridgeRequestError(
                            400,
                            f"Path is not a directory: {target_path}",
                        ) from exc
                    if exc.errno == errno.ENXIO:
                        raise BridgeRequestError(
                            400,
                            f"Path is not a regular file: {target_path}",
                        ) from exc
                    if exc.errno in (errno.EACCES, errno.EPERM):
                        raise BridgeRequestError(
                            403, redact_secrets(str(exc))
                        ) from exc
                    raise BridgeRequestError(500, redact_secrets(str(exc))) from exc
                os.close(cur_fd)
                cur_fd = next_fd

            st = os.fstat(cur_fd)
            if expect_dir:
                if not stat.S_ISDIR(st.st_mode):
                    raise BridgeRequestError(
                        400, f"Path is not a directory: {target_path}"
                    )
            else:
                if not stat.S_ISREG(st.st_mode):
                    raise BridgeRequestError(
                        400, f"Path is not a regular file: {target_path}"
                    )
            return cur_fd, resolved
        except Exception:
            os.close(cur_fd)
            raise

    def _assert_allowed_file_path(
        self,
        abs_path: str,
        *,
        allow_root_self: bool = True,
        restricted_roots: list[str] | None = None,
    ) -> str:
        resolved = os.path.realpath(abs_path)
        if not self._is_within_allowed_roots(resolved):
            raise BridgeRequestError(
                403,
                f"Path '{abs_path}' is outside the allowed file directories ({', '.join(self.allowed_file_roots)}).",
            )
        if restricted_roots is not None and not self._is_within_roots(
            resolved, restricted_roots
        ):
            raise BridgeRequestError(
                403,
                f"Path '{abs_path}' is outside the allowed file scope for this AI pass.",
            )
        if not allow_root_self and resolved in self.allowed_file_roots:
            raise BridgeRequestError(
                403, f"Refusing to delete an allowed root directory: {abs_path}"
            )
        self._assert_not_secret_file(abs_path)
        self._assert_not_secret_file(resolved)
        return resolved

    def _run_cmd_bounded(
        self,
        cmd: list[str],
        *,
        label: str,
        timeout: float,
        cwd: str | None = None,
        max_bytes: int = MAX_COMMAND_OUTPUT_BYTES,
        redact: bool = True,
    ) -> tuple[int, str, str, bool]:
        """
        Run a subprocess in its own process group, streaming output with a hard memory cap.
        Output is redacted unless `redact=False`, which only fixed-argv operations that parse
        the output themselves and never return it raw (e.g. `t3_pair`) may use.
        """
        buf_cap = max_bytes + 4096
        try:
            proc = subprocess.Popen(
                cmd,
                cwd=cwd,
                shell=False,
                env=_sanitized_subprocess_env(),
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"{label} CLI binary not found ({cmd[0]})."
            ) from exc

        out_chunks: list[bytes] = []
        err_chunks: list[bytes] = []
        trunc_flags = [False, False]

        def _drain(stream: Any, bucket: list[bytes], flag_idx: int) -> None:
            kept = 0
            try:
                while True:
                    chunk = stream.read(4096)
                    if not chunk:
                        break
                    if kept < buf_cap:
                        take = min(len(chunk), buf_cap - kept)
                        bucket.append(chunk[:take])
                        kept += take
                        if take < len(chunk):
                            trunc_flags[flag_idx] = True
                    else:
                        trunc_flags[flag_idx] = True
            finally:
                try:
                    stream.close()
                except OSError:
                    pass

        t_out = threading.Thread(
            target=_drain, args=(proc.stdout, out_chunks, 0), daemon=True
        )
        t_err = threading.Thread(
            target=_drain, args=(proc.stderr, err_chunks, 1), daemon=True
        )
        t_out.start()
        t_err.start()

        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired as exc:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except OSError:
                proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
            t_out.join(timeout=2)
            t_err.join(timeout=2)
            raise BridgeRequestError(
                504, f"{label} command timed out after {format_seconds(timeout)}."
            ) from exc

        t_out.join(timeout=2)
        t_err.join(timeout=2)
        raw_out = b"".join(out_chunks).decode("utf-8", errors="replace")
        raw_err = b"".join(err_chunks).decode("utf-8", errors="replace")
        if not redact:
            return (
                int(proc.returncode or 0),
                raw_out[:max_bytes],
                raw_err[:max_bytes],
                len(raw_out) > max_bytes
                or len(raw_err) > max_bytes
                or trunc_flags[0]
                or trunc_flags[1],
            )
        stdout, out_trunc = self._truncate_redacted_output(raw_out, max_bytes=max_bytes)
        stderr, err_trunc = self._truncate_redacted_output(raw_err, max_bytes=max_bytes)
        return (
            int(proc.returncode or 0),
            stdout,
            stderr,
            out_trunc or err_trunc or trunc_flags[0] or trunc_flags[1],
        )
