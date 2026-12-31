class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def logs(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        tail = validate_tail(payload.get("tail"))
        if payload.get("since") is not None:
            return self._logs_since(slug, tail, payload["since"])

        app_dir = resolve_scoped_app_dir(self.apps_root, slug)
        with self._validated_compose_context(app_dir, slug) as (
            compose_path,
            project_dir,
        ):
            base = self._compose_cmd_base(slug, project_dir, compose_path)
            proc = self._run_docker(
                [*base, "logs", "--no-color", "--tail", str(tail)],
                timeout=20,
            )
            combined = "\n".join(part for part in (proc.stdout, proc.stderr) if part)
            # A colour code right before a token would hide it from the redaction.
            redacted_blob = redact_secrets(_ANSI_ESCAPE_RE.sub("", combined))
            truncated = False
            raw_lines: list[str] = []
            for line in redacted_blob.splitlines():
                if not line:
                    continue
                if len(line) > MAX_LOG_LINE_CHARS:
                    raw_lines.append(line[:MAX_LOG_LINE_CHARS])
                    truncated = True
                else:
                    raw_lines.append(line)

            if len(raw_lines) > tail:
                raw_lines = raw_lines[-tail:]

            # Enforce strict UTF-8 JSON byte budget on the finished log list (keeping newest lines)
            kept_reversed: list[str] = []
            used_bytes = 256  # overhead for JSON wrapper
            for line in reversed(raw_lines):
                line_bytes = len(json.dumps(line).encode("utf-8")) + 1
                if used_bytes + line_bytes > MAX_LOGS_RESPONSE_BYTES:
                    truncated = True
                    break
                kept_reversed.append(line)
                used_bytes += line_bytes
            kept_reversed.reverse()
            return {"slug": slug, "lines": kept_reversed, "truncated": truncated}

    def _logs_since(self, slug: str, tail: int, since: Any) -> dict[str, Any]:
        """
        New log lines since a cursor from an earlier answer, or the newest ones for "start".
        Position means file order, not time, so lines with equal, missing or unordered times are
        neither repeated nor lost.
        """
        if not isinstance(since, str) or not (
            since == "start" or LOG_CURSOR_RE.fullmatch(since)
        ):
            raise BridgeRequestError(400, "Invalid log cursor in field 'since'.")
        resolve_scoped_app_dir(self.apps_root, slug)
        is_start = since == "start"
        seen: dict[str, tuple[int, int, int]] = {}
        for entry in [] if is_start else since.split(".")[1:]:
            short_id, started, last, count = entry.split("-")
            seen[short_id] = (int(started), int(last), int(count))

        ids = self._log_container_ids(slug)
        reads = tail + LOG_CONTEXT_LINES
        if len(ids) > 1:
            asked = [self._io_pool.submit(self._read_container_log, i, reads) for i in ids]
            try:
                logs = {i: future.result() for i, future in zip(ids, asked, strict=True)}
            finally:
                for future in asked:
                    future.cancel()
        else:
            logs = {i: self._read_container_log(i, reads) for i in ids}
        # Asked after reading: a restart in between is then reported with the next lines.
        containers = self._log_container_states(ids)

        fresh: list[tuple[int, str, str]] = []
        cursor = ["1"]
        skipped = False
        restarted_ns: list[int] = []
        for container_id, state in containers.items():
            records, is_complete = logs[container_id]
            started, last, count = seen.get(container_id[:12], (0, 0, 0))
            if not is_start and started != state["started"]:
                restarted_ns.append(state["started"])
            first = 0
            if count:
                left = count
                for index, record in enumerate(records):
                    if record[0] == last:
                        first = index + 1
                        left -= 1
                        if left == 0:
                            break
            if first == 0:
                # The place is not in the lines read now: too many new ones, or an emptied log.
                skipped = skipped or count > 0 or not (is_start or is_complete)
                if not is_complete:
                    # The oldest lines only show whether a secret was still open.
                    first = min(LOG_CONTEXT_LINES, max(len(records) - tail, len(records) // 2))
            if first < len(records):
                base = max(0, first - LOG_CONTEXT_LINES)
                texts = _redact_log_lines([(text, was_cut) for _, text, was_cut in records[base:]])
                # Sorting must not change the order within one container.
                order = 0
                for (time_ns, _, _), text in list(zip(records[base:], texts, strict=True))[first - base:]:
                    order = max(order, time_ns)
                    if text is not None and text.strip():
                        fresh.append((order, state["service"], text))
            last = records[-1][0] if records else 0
            count = sum(1 for record in records if record[0] == last)
            cursor.append(f"{container_id[:12]}-{state['started']}-{last}-{count}")

        fresh.sort(key=lambda item: item[0])
        lines: list[str] = []
        used_bytes = 1024
        is_cut = False
        for _, service, text in reversed(fresh):
            line = f"{service}  | {text}" if len(containers) > 1 else text
            is_cut = is_cut or len(line) > MAX_LOG_LINE_CHARS
            line = line[:MAX_LOG_LINE_CHARS]
            used_bytes += len(json.dumps(line)) + 1
            if len(lines) >= tail or used_bytes > MAX_LOGS_RESPONSE_BYTES:
                is_cut = True
                skipped = skipped or not is_start
                break
            lines.append(line)
        lines.reverse()
        kept = fresh[len(fresh) - len(lines):]
        states = {state["state"] for state in containers.values()}
        return {
            "slug": slug,
            "lines": lines,
            "truncated": is_cut or skipped,
            "cursor": ".".join(cursor),
            "skipped": skipped,
            # The first line after a restart, so the note about it can go in the right place.
            "restartAt": sum(1 for item in kept if item[0] < min(restarted_ns))
            if restarted_ns
            else None,
            "state": next(
                (name for name in ("running", "restarting") if name in states), "stopped"
            ),
        }

    def _log_container_ids(self, slug: str) -> list[str]:
        label = f"{COMPOSE_PROJECT_LABEL}=vpsagent-{slug}"
        found = self._ask_docker_socket(
            lambda docker: docker.list_containers(
                label=label, include_stopped=True, deadline=time.monotonic() + 8
            )
        )
        if found is not None:
            rows = [[c["Id"], _docker_label(c, "com.docker.compose.oneoff")] for c in found]
        else:
            listed = self._run_docker(
                [
                    "ps", "-a", "--no-trunc",
                    "--filter", f"label={label}",
                    "--format", '{{.ID}}\t{{.Label "com.docker.compose.oneoff"}}',
                ],
                timeout=8,
            )
            rows = [row.split("\t") for row in listed.stdout.splitlines()]
        return [
            row[0].strip()
            for row in rows
            if re.fullmatch(r"[0-9a-f]{12,64}", row[0].strip())
            and row[-1].strip().lower() != "true"
        ][:MAX_LOG_CONTAINERS]

    def _inspect_for_logs(self, ids: list[str]) -> list[list[str]]:
        """(Id, state, start time, service) of the containers that still exist."""

        def ask(docker: DockerSocketClient) -> list[list[str]]:
            deadline = time.monotonic() + 8
            found = [docker.inspect_container(i, deadline=deadline) for i in ids]
            return [
                [
                    str(item.get("Id") or ""),
                    str((item.get("State") or {}).get("Status") or ""),
                    str((item.get("State") or {}).get("StartedAt") or ""),
                    _docker_label(item.get("Config") or {}, COMPOSE_SERVICE_LABEL),
                ]
                for item in found
                if item is not None
            ]

        rows = self._ask_docker_socket(ask)
        if rows is not None:
            return rows
        inspected = self._run_docker(
            [
                "inspect", "--type", "container", "--format",
                '{{.Id}}\t{{.State.Status}}\t{{.State.StartedAt}}\t{{index .Config.Labels "com.docker.compose.service"}}',
                *ids,
            ],
            timeout=8,
            check=False,
        )
        return [row.split("\t") for row in inspected.stdout.splitlines()]

    def _log_container_states(self, ids: list[str]) -> dict[str, dict[str, Any]]:
        """State of the containers that still exist. Only the app's own one counts, if known."""
        if not ids:
            return {}
        out: dict[str, dict[str, Any]] = {}
        for parts in self._inspect_for_logs(ids):
            if len(parts) != 4 or parts[0] not in ids:
                continue
            service = parts[3] if SERVICE_NAME_PATTERN.fullmatch(parts[3]) else "app"
            out[parts[0]] = {
                "state": parts[1],
                "started": _log_time_ns(parts[2]) or 0,
                "service": service,
            }
        if not out:
            raise BridgeRequestError(502, "The app's containers changed while reading. Try again.")
        if any(state["service"] == "app" for state in out.values()):
            for state in out.values():
                if state["service"] != "app":
                    state["state"] = ""
        return out

    def _read_container_log(
        self, container_id: str, tail: int
    ) -> tuple[list[tuple[int, str, bool]], bool]:
        """
        The newest lines of one container as (time, text, was cut off), and whether these are all
        lines it has. Memory stays limited however much the app writes.
        """

        def ask(docker: DockerSocketClient) -> tuple[list[tuple[int, str, bool]], bool]:
            deadline = time.monotonic() + 10
            with docker.open_logs(container_id, tail=tail, deadline=deadline) as stream:
                return self._newest_log_records(stream, tail)

        read = self._ask_docker_socket(ask)
        if read is not None:
            return read
        try:
            proc = subprocess.Popen(
                [self.docker_bin, "logs", "--timestamps", "--tail", str(tail), container_id],
                shell=False,
                env=_sanitized_subprocess_env(),
                stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"Docker CLI binary not found ({self.docker_bin})."
            ) from exc
        assert proc.stdout is not None
        killer = threading.Timer(10, proc.kill)
        killer.start()
        try:
            read = self._newest_log_records(proc.stdout, tail)
            code = proc.wait()
        finally:
            killer.cancel()
            if proc.poll() is None:
                proc.kill()
                proc.wait()
            proc.stdout.close()
        if code != 0:
            # What was read may be a message of the app, so it does not belong in the error.
            raise BridgeRequestError(
                504 if code == -signal.SIGKILL else 502,
                "Docker could not read the messages of this app.",
            )
        return read

    @staticmethod
    def _newest_log_records(
        stream: Any, tail: int
    ) -> tuple[list[tuple[int, str, bool]], bool]:
        """Reads a log to its end. See `_read_container_log`."""
        kept: deque[bytes] = deque()
        kept_bytes = 0
        parts = 0
        is_line_start = True
        while part := stream.readline(MAX_LOG_RECORD_BYTES):
            parts += 1
            if is_line_start:
                kept.append(part)
                kept_bytes += len(part)
                while kept_bytes > MAX_LOG_READ_BYTES:
                    kept_bytes -= len(kept.popleft())
                    parts = tail
            is_line_start = part.endswith(b"\n")
        records: list[tuple[int, str, bool]] = []
        time_ns = 0
        for raw in kept:
            text = raw.decode("utf-8", errors="replace")
            own_time = _log_time_ns(text)
            if own_time is not None:
                time_ns = own_time
                text = text[LOG_TIME_RE.match(text).end():]  # type: ignore[union-attr]
            clean = _ANSI_ESCAPE_RE.sub("", text.rstrip("\r\n"))
            records.append((time_ns, clean, not raw.endswith(b"\n")))
        return records, parts < tail
