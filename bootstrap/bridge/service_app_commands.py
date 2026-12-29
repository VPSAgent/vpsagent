class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def exec_in_app(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise BridgeRequestError(
                400, "Field 'command' must be a non-empty string (max 8000 chars)."
            )
        service = payload.get("service", "app")
        if not isinstance(service, str) or not SERVICE_NAME_PATTERN.fullmatch(service):
            raise BridgeRequestError(400, "Field 'service' is invalid.")
        raw_timeout = payload.get("timeoutSeconds", DEFAULT_HOST_CMD_TIMEOUT_S)
        if not isinstance(raw_timeout, (int, float)) or isinstance(raw_timeout, bool):
            raise BridgeRequestError(400, "Field 'timeoutSeconds' must be a number.")
        timeout_s = max(1, min(int(raw_timeout), MAX_HOST_CMD_TIMEOUT_S))

        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            with self._validated_compose_context(app_dir, slug) as (
                compose_path,
                project_dir,
            ):
                base = self._compose_cmd_base(slug, project_dir, compose_path)
                # Enforce timeout INSIDE the container using a dedicated process group
                # (`setsid`) so both the shell and all child processes are killed on timeout,
                # and emit a unique per-call sentinel only when the deadline actually expires
                # (avoiding false positives on commands that intentionally exit 124).
                sentinel = f"__VPSAGENT_EXEC_TIMEOUT_{os.urandom(8).hex()}__"
                inner_wrapper = (
                    'if command -v setsid >/dev/null 2>&1; then '
                    'setsid sh -lc "$1" & pid=$!; '
                    'else sh -lc "$1" & pid=$!; fi; '
                    f'(sleep {timeout_s}; '
                    'if kill -0 "$pid" 2>/dev/null; then '
                    f'printf "\\n{sentinel}\\n" >&2; '
                    'kill -TERM -"$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; '
                    'sleep 1; '
                    'kill -KILL -"$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; '
                    'fi) & watcher=$!; '
                    'wait "$pid"; rc=$?; '
                    'kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; '
                    'exit "$rc"'
                )
                t0 = time.monotonic()
                rc, stdout, stderr, truncated = self._run_cmd_bounded(
                    [
                        self.docker_bin,
                        *base,
                        "exec",
                        "-T",
                        service,
                        "sh",
                        "-c",
                        inner_wrapper,
                        "vpsagent-exec",
                        command,
                    ],
                    label="Docker exec",
                    timeout=timeout_s + 4,
                )
                if sentinel in stderr:
                    raise BridgeRequestError(
                        504,
                        f'Command inside "{slug}" timed out after {timeout_s}s.',
                    )
                elapsed_ms = round((time.monotonic() - t0) * 1000, 1)
                return {
                    "exitCode": rc,
                    "stdout": stdout,
                    "stderr": stderr,
                    "durationMs": elapsed_ms,
                    "truncated": truncated,
                }

    # -- Scheduled tasks ------------------------------------------------------

    @contextmanager
    def _brief_lock_for(self, slug: str, wait_s: float) -> Iterator[None]:
        """Like `_lock_for`, but gives up when a build or another change holds the app."""
        with self._locks_guard:
            entry = self._slug_locks.setdefault(slug, _SlugLockEntry())
            entry.refs += 1
        try:
            if not entry.lock.acquire(timeout=wait_s):
                raise BridgeRequestError(
                    423, f'App "{slug}" is busy with another change.'
                )
            try:
                yield
            finally:
                entry.lock.release()
        finally:
            with self._locks_guard:
                entry.refs -= 1
                if entry.refs == 0:
                    self._slug_locks.pop(slug, None)

    def _app_container_state(self, slug: str) -> dict[str, Any] | None:
        """The app's own container, or None when there is none that VPSAgent made."""
        res = self._run_docker(
            ["inspect", "--type", "container", f"vpsagent-app-{slug}"],
            timeout=15,
            check=False,
        )
        if res.returncode != 0:
            return None
        try:
            found = json.loads(res.stdout)[0]
            labels = found["Config"].get("Labels") or {}
            state = found["State"]
            if labels.get("com.docker.compose.project") != f"vpsagent-{slug}":
                return None
            return {
                "id": str(found["Id"]),
                "running": bool(state["Running"])
                and not state.get("Paused")
                and not state.get("Restarting"),
                "startedAt": str(state.get("StartedAt")),
            }
        except (ValueError, KeyError, IndexError, TypeError, AttributeError):
            return None

    @staticmethod
    def _task_wrapper(timeout_s: int, sentinel: str) -> str:
        """
        The same time limit inside the container as `exec_in_app`: the command gets its own
        process group, which is stopped when the time is up. Because a task runs again and
        again, nothing may stay behind: the watcher takes its own `sleep` with it, and
        whatever the command left in the background is stopped when the command ends.
        """
        return (
            'if command -v setsid >/dev/null 2>&1; then '
            'setsid sh -lc "$1" & pid=$!; '
            'else sh -lc "$1" & pid=$!; fi; '
            "(trap 'kill \"$!\" 2>/dev/null; wait \"$!\" 2>/dev/null; exit 0' TERM; "
            f'sleep {timeout_s} & wait "$!"; '
            'if kill -0 "$pid" 2>/dev/null; then '
            f'printf "\\n{sentinel}\\n" >&2; '
            'kill -TERM -"$pid" 2>/dev/null; kill -TERM "$pid" 2>/dev/null; '
            'sleep 1; '
            'kill -KILL -"$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null; '
            'fi) & watcher=$!; '
            'wait "$pid"; rc=$?; '
            'kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; '
            'kill -KILL -"$pid" 2>/dev/null; '
            'exit "$rc"'
        )

    @staticmethod
    def _redacted_tail(raw: bytes, was_cut: bool) -> tuple[str, bool]:
        """
        The last part of the output, redacted. Where the start is missing, a secret could be
        cut in half and no longer be recognised, so the first, incomplete line goes too.
        """
        text = raw.decode("utf-8", errors="replace").replace("\x00", "")
        if was_cut:
            newline = text.find("\n")
            text = text[newline + 1 :] if 0 <= newline < len(text) - 1 else text[1024:]
        end = re.search(r"-----END [A-Z0-9 ]*PRIVATE KEY-----", text)
        if end and "PRIVATE KEY" not in text[: end.start()]:
            text = "[REDACTED_PRIVATE_KEY]" + text[end.end() :]
        redacted = redact_secrets(text)
        redacted = re.sub(
            r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----.*",
            "[REDACTED_PRIVATE_KEY]",
            redacted,
            flags=re.S,
        )
        encoded = redacted.encode("utf-8", errors="replace")
        if len(encoded) <= MAX_TASK_OUTPUT_BYTES:
            return redacted, was_cut
        return encoded[-MAX_TASK_OUTPUT_BYTES:].decode("utf-8", errors="ignore"), True

    def exec_task(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Runs one scheduled task inside the app's own container: the same shell, user,
        container limits and redaction as `exec_in_app`. The differences:

        - The app lock is held only while the container is looked up, never while the command
          runs, so a long task cannot hold up a build, a restart or a backup. When one of
          those replaces the container, the command ends with it and `containerChanged` says so.
        - It may take up to MAX_TASK_TIMEOUT_S. Reaching the limit is an answer, not an error.
        - The END of the output is kept, because that is where a script says how it went.
        """
        slug = validate_slug(payload.get("slug"))
        command = payload.get("command")
        if not isinstance(command, str) or not command.strip() or len(command) > 8000:
            raise BridgeRequestError(
                400, "Field 'command' must be a non-empty string (max 8000 chars)."
            )
        if "\x00" in command:
            raise BridgeRequestError(400, "Field 'command' is invalid.")
        timeout_s = payload.get("timeoutSeconds")
        if (
            isinstance(timeout_s, bool)
            or not isinstance(timeout_s, int)
            or not 1 <= timeout_s <= MAX_TASK_TIMEOUT_S
        ):
            raise BridgeRequestError(
                400,
                f"Field 'timeoutSeconds' must be a whole number from 1 to {MAX_TASK_TIMEOUT_S}.",
            )
        if not self._task_slots.acquire(blocking=False):
            raise BridgeRequestError(423, "Too many tasks are running on this server.")
        try:
            with self._brief_lock_for(slug, 5):
                resolve_scoped_app_dir(self.apps_root, slug)
                before = self._app_container_state(slug)
            if before is None or not before["running"]:
                raise BridgeRequestError(409, f'App "{slug}" is not running.')
            return self._run_task(slug, command, timeout_s, before)
        finally:
            self._task_slots.release()

    def _run_task(
        self, slug: str, command: str, timeout_s: int, before: dict[str, Any]
    ) -> dict[str, Any]:
        sentinel = f"__VPSAGENT_TASK_TIMEOUT_{os.urandom(8).hex()}__"
        keep = 2 * MAX_TASK_OUTPUT_BYTES
        tails = [bytearray(), bytearray()]
        cut = [False, False]
        t0 = time.monotonic()
        try:
            proc = subprocess.Popen(
                [
                    self.docker_bin,
                    "exec",
                    before["id"],
                    "sh",
                    "-c",
                    self._task_wrapper(timeout_s, sentinel),
                    "vpsagent-task",
                    command,
                ],
                shell=False,
                env=_sanitized_subprocess_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                start_new_session=True,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(503, "Docker CLI binary not found.") from exc

        def _drain(stream: Any, index: int) -> None:
            tail = tails[index]
            with stream:
                while chunk := stream.read1(65536):
                    tail += chunk
                    if len(tail) > keep:
                        del tail[: len(tail) - keep]
                        cut[index] = True

        readers = [
            threading.Thread(target=_drain, args=(stream, index), daemon=True)
            for index, stream in enumerate((proc.stdout, proc.stderr))
        ]
        for reader in readers:
            reader.start()
        timed_out = False
        try:
            # The limit inside the container comes first; this one is for a stuck Docker.
            proc.wait(timeout=timeout_s + 10)
        except subprocess.TimeoutExpired:
            timed_out = True
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except OSError:
                proc.kill()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                pass
        for reader in readers:
            reader.join(timeout=2)
        elapsed_ms = round((time.monotonic() - t0) * 1000, 1)

        stdout, out_cut = self._redacted_tail(bytes(tails[0]), cut[0])
        stderr, err_cut = self._redacted_tail(bytes(tails[1]), cut[1])
        if sentinel.encode() in tails[1]:
            timed_out = True
            stderr = stderr.replace(f"\n{sentinel}\n", "")
        exit_code = -9 if proc.returncode is None else int(proc.returncode)
        # A command that was ended from outside (128 + signal) can finish a moment before
        # Docker reports that the container stopped.
        changed = False
        if exit_code != 0 and not timed_out:
            changed = self._task_container_changed(slug, before)
            if not changed and (exit_code < 0 or exit_code in (137, 143)):
                time.sleep(1)
                changed = self._task_container_changed(slug, before)
        return {
            "exitCode": exit_code,
            "stdout": stdout,
            "stderr": stderr,
            "durationMs": elapsed_ms,
            "truncated": out_cut or err_cut,
            "timedOut": timed_out,
            "containerChanged": changed,
        }

    def _task_container_changed(self, slug: str, before: dict[str, Any]) -> bool:
        try:
            return self._app_container_state(slug) != before
        except BridgeRequestError:
            # Docker does not answer: it is not known whether the app is still the same.
            return True

    def t3_pair(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Owner-only T3 Code pairing: runs the FIXED argv
        `t3 pair --base-dir /home/dev/.t3 --ttl <N>m --label "VPSAgent dashboard"` in the
        app container (no shell, no caller-supplied command) and returns only the parsed
        pairing URL, code and expiry. Raw output is never returned or logged, and generic
        exec redaction is unchanged. The Control API only calls this for t3-code apps from
        the owner's dashboard session (never from MCP).
        """
        slug = validate_slug(payload.get("slug"))
        raw_ttl = payload.get("ttlMinutes", 15)
        if (
            isinstance(raw_ttl, bool)
            or not isinstance(raw_ttl, int)
            or raw_ttl < 1
            or raw_ttl > T3_PAIR_MAX_TTL_MINUTES
        ):
            raise BridgeRequestError(
                400,
                f"Field 'ttlMinutes' must be an integer between 1 and {T3_PAIR_MAX_TTL_MINUTES}.",
            )
        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            with self._validated_compose_context(app_dir, slug) as (
                compose_path,
                project_dir,
            ):
                base = self._compose_cmd_base(slug, project_dir, compose_path)
                rc, stdout, stderr, _truncated = self._run_cmd_bounded(
                    [
                        self.docker_bin,
                        *base,
                        "exec",
                        "-T",
                        "app",
                        "t3",
                        "pair",
                        "--base-dir",
                        T3_PAIR_BASE_DIR,
                        "--ttl",
                        f"{raw_ttl}m",
                        "--label",
                        "VPSAgent dashboard",
                    ],
                    label="T3 pairing",
                    timeout=T3_PAIR_TIMEOUT_S,
                    max_bytes=65536,
                    redact=False,
                )
        parsed = parse_t3_pair_output(f"{stdout}\n{stderr}")
        if rc != 0 or parsed is None:
            raise BridgeRequestError(
                502,
                f'T3 Code in "{slug}" did not return a pairing link (exit {rc}). Is the app running the t3-code template?',
            )
        expires_at = (
            (datetime.now(timezone.utc) + timedelta(minutes=raw_ttl))
            .isoformat()
            .replace("+00:00", "Z")
        )
        return {
            "pairingUrl": parsed["pairingUrl"],
            "token": parsed["token"],
            "expiresAt": expires_at,
        }

    def _running_app_container(self, slug: str) -> str:
        """The id of the app's own container. Needs no lock, because nothing is changed: a screen
        stays visible while a new version is being built, and ends with its container."""
        resolve_scoped_app_dir(self.apps_root, slug)
        state = self._app_container_state(slug)
        if state is None or not state["running"]:
            raise BridgeRequestError(409, f'App "{slug}" is not running.')
        return state["id"]

    def t3_screens(self, payload: dict[str, Any]) -> dict[str, Any]:
        """Owner-only: the agent screens that are open in a T3 Code app."""
        slug = validate_slug(payload.get("slug"))
        rc, stdout, _stderr, cut = self._run_cmd_bounded(
            [self.docker_bin, "exec", self._running_app_container(slug), *T3_SCREENS_ARGV, "list"],
            label="Agent screens",
            timeout=T3_SCREENS_TIMEOUT_S,
            max_bytes=65536,
            redact=False,
        )
        # An image from before live viewing has no such program, or one that says nothing here.
        if rc in (126, 127) or not stdout.strip():
            return {"supported": False, "limit": 0, "screens": []}
        try:
            found = json.loads(stdout)
        except ValueError:
            found = None
        if rc != 0 or cut or not isinstance(found, dict) or not isinstance(found.get("screens"), list):
            raise BridgeRequestError(502, f'The agent screens of "{slug}" could not be read.')
        return {"supported": True, "limit": found.get("limit"), "screens": found["screens"]}

    @contextmanager
    def t3_screen_viewer(self, payload: dict[str, Any]) -> Iterator[subprocess.Popen[bytes]]:
        """
        Owner-only: a running `t3-screens view <id>` in the app's container, for one viewer. It
        talks to the screen through a private socket file, so no port is opened anywhere. The
        Control API decides which mouse and keyboard messages get this far.
        """
        slug = validate_slug(payload.get("slug"))
        screen_id = payload.get("screenId")
        if not isinstance(screen_id, str) or not _T3_SCREEN_ID_RE.fullmatch(screen_id):
            raise BridgeRequestError(400, "Field 'screenId' is invalid.")
        if not self._screen_slots.acquire(blocking=False):
            raise BridgeRequestError(423, "Too many screens are being watched on this server.")
        try:
            try:
                proc = subprocess.Popen(
                    [
                        self.docker_bin,
                        "exec",
                        "-i",
                        self._running_app_container(slug),
                        *T3_SCREENS_ARGV,
                        "view",
                        screen_id,
                    ],
                    shell=False,
                    env=_sanitized_subprocess_env(),
                    stdin=subprocess.PIPE,
                    stdout=subprocess.PIPE,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
            except FileNotFoundError as exc:
                raise BridgeRequestError(503, "Docker CLI binary not found.") from exc
            try:
                yield proc
            finally:
                # The end of its input makes the program in the container stop by itself. Its
                # output is closed last, because that waits for a thread that still reads it.
                try:
                    proc.stdin.close()  # type: ignore[union-attr]
                except OSError:
                    pass
                try:
                    proc.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    try:
                        os.killpg(proc.pid, signal.SIGKILL)
                    except OSError:
                        proc.kill()
                    proc.wait(timeout=5)
                proc.stdout.close()  # type: ignore[union-attr]
        finally:
            self._screen_slots.release()
