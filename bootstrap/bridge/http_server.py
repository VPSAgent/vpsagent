_HEALTH_RESPONSE_BYTES = b'{"ok":true,"service":"vpsagent-runtime"}'


def make_handler(service: RuntimeService) -> type[BaseHTTPRequestHandler]:
    class RuntimeBridgeHandler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        timeout = 30

        def version_string(self) -> str:
            return "vpsagent-runtime"

        def address_string(self) -> str:
            if isinstance(self.client_address, tuple) and self.client_address:
                return str(self.client_address[0])
            return "unix-socket"

        def log_message(self, format: str, *args: Any) -> None:
            message = redact_secrets(format % args)
            sys.stderr.write(f"[vpsagent-runtime] {self.address_string()} {message}\n")

        def _send_raw_json(self, status_code: int, raw: bytes) -> None:
            req_conn = (self.headers.get("Connection") or "").strip().lower()
            should_close = (
                status_code >= 400
                or "close" in req_conn
                or getattr(self, "close_connection", False)
            )
            self.send_response(status_code)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(raw)))
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close" if should_close else "keep-alive")
            self.end_headers()
            self.wfile.write(raw)

        def _send_json(self, status_code: int, body: dict[str, Any]) -> None:
            raw = json.dumps(body, separators=(",", ":")).encode("utf-8")
            self._send_raw_json(status_code, raw)

        def _send_file_stream(
            self,
            file_path: str,
            filename: str,
            content_type: str = "application/gzip",
        ) -> None:
            size = os.path.getsize(file_path)
            safe_filename = re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(filename)) or "backup.tar.gz"
            self.send_response(200)
            self.send_header("Content-Type", content_type)
            self.send_header("Content-Length", str(size))
            self.send_header(
                "Content-Disposition", f'attachment; filename="{safe_filename}"'
            )
            self.send_header("X-VPSAgent-Backup-Filename", safe_filename)
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            with open(file_path, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    self.wfile.write(chunk)

        def _start_frames(self) -> Callable[[bytes], Any]:
            """Begins an answer that can take hours; the frames themselves say when it is complete."""
            self.connection.settimeout(BIG_BACKUP_SOCKET_TIMEOUT_S)
            self.close_connection = self.is_streaming = True
            self.send_response(200)
            self.send_header("Content-Type", "application/x-vpsagent-frames")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Connection", "close")
            self.end_headers()
            return self.wfile.write

        def _receive_restore(self) -> None:
            """The body is the archive itself, so the details travel in a header."""
            self.connection.settimeout(BIG_BACKUP_SOCKET_TIMEOUT_S)
            self.close_connection = True
            try:
                details = json.loads(base64.b64decode(self.headers.get("X-VPSAgent-Restore", ""), validate=True))
                length = int(self.headers.get("Content-Length", ""))
            except ValueError as exc:
                raise BridgeRequestError(400, "Invalid restore request.") from exc
            if not isinstance(details, dict):
                raise BridgeRequestError(400, "Invalid restore request.")
            self._send_json(200, service.big_backups.receive(details, length, self.rfile.read))

        def _stream_screen(self) -> None:
            """Becomes a plain two-way connection to one screen, until one side closes it."""
            with service.t3_screen_viewer(self._read_json_body()) as viewer:
                self.close_connection = self.is_streaming = True
                self.connection.settimeout(None)
                self.connection.sendall(
                    b"HTTP/1.1 101 Switching Protocols\r\n"
                    b"Connection: Upgrade\r\nUpgrade: vpsagent-screen\r\n\r\n"
                )

                def _show() -> None:
                    try:
                        while chunk := viewer.stdout.read1(65536):  # type: ignore[union-attr]
                            self.connection.sendall(chunk)
                    except (OSError, ValueError):
                        pass
                    try:
                        self.connection.shutdown(socket.SHUT_RDWR)  # ends the loop below
                    except OSError:
                        pass

                def _pass_on(chunk: bytes) -> None:
                    # A plain write could wait forever, and then nobody would notice that the
                    # viewer has left. A pipe that is ready takes 4096 bytes without waiting.
                    pipe = viewer.stdin.fileno()  # type: ignore[union-attr]
                    ready = select.poll()
                    ready.register(pipe, select.POLLOUT)
                    while chunk:
                        if not ready.poll(SCREEN_INPUT_TIMEOUT_S * 1000):
                            raise TimeoutError("The screen takes no input.")
                        chunk = chunk[os.write(pipe, chunk[:4096]):]

                shower = threading.Thread(target=_show, daemon=True)
                shower.start()
                try:
                    while chunk := self.rfile.read1(65536):
                        _pass_on(chunk)
                except OSError:
                    pass
                try:
                    viewer.stdin.close()  # type: ignore[union-attr]
                except OSError:
                    pass
                shower.join(timeout=3)

        def _require_auth(self) -> bool:
            expected = service.runtime_token
            if not expected:
                if service.allow_unauthenticated:
                    return True
                self._send_json(401, {"error": "Unauthorized."})
                return False
            provided = self.headers.get("X-VPSAgent-Runtime-Token", "").strip()
            if not provided:
                auth = self.headers.get("Authorization", "")
                if auth.startswith("Bearer "):
                    provided = auth[7:].strip()
            if not provided:
                self._send_json(401, {"error": "Unauthorized."})
                return False
            try:
                provided_bytes = provided.encode("utf-8")
                expected_bytes = expected.encode("utf-8")
            except UnicodeEncodeError:
                self._send_json(401, {"error": "Unauthorized."})
                return False
            if not hmac.compare_digest(provided_bytes, expected_bytes):
                self._send_json(401, {"error": "Unauthorized."})
                return False
            return True

        def _read_json_body(self) -> dict[str, Any]:
            raw_len = self.headers.get("Content-Length")
            if raw_len is None:
                raise BridgeRequestError(411, "Content-Length header is required.")
            try:
                length = int(raw_len)
            except ValueError as exc:
                raise BridgeRequestError(
                    400, "Invalid Content-Length header."
                ) from exc
            if length < 0 or length > MAX_BODY_BYTES:
                raise BridgeRequestError(413, "Payload too large.")
            raw_bytes = self.rfile.read(length) if length > 0 else b"{}"
            try:
                parsed = json.loads(raw_bytes.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                raise BridgeRequestError(400, "Invalid JSON payload.") from exc
            if not isinstance(parsed, dict):
                raise BridgeRequestError(400, "JSON body must be an object.")
            return parsed

        def do_GET(self) -> None:
            if self.path == "/health":
                self._send_json(
                    200,
                    {
                        "ok": True,
                        "service": "vpsagent-runtime",
                        "hostAdminEnabled": service.enable_host_admin,
                        "appsRoot": os.path.realpath(service.apps_root),
                        "bigBackups": 2,
                    },
                )
                return
            if self.path == "/v1/host/boot-id":
                if not self._require_auth():
                    return
                try:
                    with open("/proc/sys/kernel/random/boot_id", encoding="ascii") as boot_file:
                        boot_id = boot_file.read(64).strip()
                    self._send_json(200, {"bootId": boot_id})
                except OSError:
                    self._send_json(503, {"error": "Cannot identify the current host boot."})
                return
            if self.path == "/v1/host/wake-card":
                if self._require_auth():
                    self._send_json(200, {"card": wake_card()})
                return
            if self.path == "/v1/host/stats":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.host_stats())
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            if self.path == "/v1/host/performance":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.host_performance())
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            if self.path == "/v1/host/tailscale/status":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.tailscale_status())
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            if self.path == "/v1/core/update/status":
                if not self._require_auth():
                    return
                try:
                    self._send_json(200, service.core_update_status(check_remote=False))
                except BridgeRequestError as exc:
                    self._send_json(exc.status_code, {"error": str(exc)})
                except Exception as exc:  # pragma: no cover
                    self._send_json(500, {"error": redact_secrets(str(exc))})
                return
            self._send_json(404, {"error": "Not found."})

        def do_POST(self) -> None:
            if not self._require_auth():
                return
            self.is_streaming = False
            try:
                if self.path == "/v1/apps/restore-stream":
                    self._receive_restore()
                    return
                if self.path == "/v1/apps/t3-screen-stream":
                    self._stream_screen()
                    return
                payload = self._read_json_body()
                if self.path == "/v1/apps/lifecycle":
                    self._send_json(200, service.lifecycle(payload))
                elif self.path == "/v1/apps/build-git":
                    self._send_json(200, service.build_git(payload))
                elif self.path == "/v1/apps/inspect-git":
                    self._send_json(200, service.inspect_git(payload))
                elif self.path == "/v1/apps/logs":
                    self._send_json(200, service.logs(payload))
                elif self.path == "/v1/apps/route-caddy":
                    self._send_json(200, service.route_caddy(payload))
                elif self.path == "/v1/apps/route-protected":
                    self._send_json(200, service.route_protected_app(payload))
                elif self.path == "/v1/apps/visits":
                    self._send_json(200, service.app_visits(payload))
                elif self.path == "/v1/apps/password":
                    self._send_json(200, service.app_password(payload))
                elif self.path == "/v1/apps/check-addresses":
                    self._send_json(200, service.check_app_addresses(payload))
                elif self.path == "/v1/core/route-domain":
                    self._send_json(200, service.route_core_domain(payload))
                elif self.path == "/v1/core/tls-check":
                    self._send_json(200, service.check_core_tls(payload))
                elif self.path == "/v1/core/update/check":
                    self._send_json(200, service.core_update_status(check_remote=True))
                elif self.path == "/v1/core/update/apply":
                    self._send_json(200, service.start_core_update(payload))
                elif self.path == "/v1/apps/remove":
                    self._send_json(200, service.remove_workload(payload))
                elif self.path == "/v1/apps/rollback":
                    self._send_json(200, service.rollback_app(payload))
                elif self.path == "/v1/apps/restore":
                    self._send_json(200, service.restore_recovery_point(payload))
                elif self.path == "/v1/apps/backup-size":
                    self._send_json(200, service.big_backups.measure(payload))
                elif self.path == "/v1/apps/backup-stream":
                    service.big_backups.stream_backup(payload, self._start_frames)
                elif self.path == "/v1/apps/restore-check":
                    self._send_json(200, service.big_backups.check_restore(payload))
                elif self.path == "/v1/apps/restore-apply":
                    service.big_backups.apply(payload, self._start_frames)
                elif self.path == "/v1/apps/restore-outcome":
                    self._send_json(200, service.big_backups.outcome(payload))
                elif self.path == "/v1/apps/restore-discard":
                    self._send_json(200, service.big_backups.discard(payload))
                elif self.path in ("/v1/apps/backup", "/v1/apps/recovery-point"):
                    create = service.create_app_backup if self.path == "/v1/apps/backup" else service.create_recovery_point
                    tar_path, filename = create(payload)
                    try:
                        self._send_file_stream(tar_path, filename)
                    finally:
                        if os.path.exists(tar_path):
                            os.unlink(tar_path)
                elif self.path == "/v1/core/backup":
                    tar_path, filename = service.create_core_backup(payload)
                    try:
                        self._send_file_stream(tar_path, filename)
                    finally:
                        if os.path.exists(tar_path):
                            os.unlink(tar_path)
                elif self.path == "/v1/apps/statuses":
                    self._send_json(200, service.statuses(payload))
                elif self.path == "/v1/apps/inspect":
                    self._send_json(200, service.inspect_workload(payload))
                elif self.path == "/v1/apps/readiness":
                    self._send_json(200, service.check_readiness(payload))
                elif self.path == "/v1/apps/exec":
                    self._send_json(200, service.exec_in_app(payload))
                elif self.path == "/v1/apps/exec-task":
                    self._send_json(200, service.exec_task(payload))
                elif self.path == "/v1/apps/t3-pair":
                    self._send_json(200, service.t3_pair(payload))
                elif self.path == "/v1/apps/t3-screens":
                    self._send_json(200, service.t3_screens(payload))
                elif self.path == "/v1/host/exec":
                    self._send_json(200, service.host_exec(payload))
                elif self.path == "/v1/host/files/list":
                    self._send_json(200, service.list_files(payload))
                elif self.path == "/v1/host/files/read":
                    self._send_json(200, service.read_file(payload))
                elif self.path == "/v1/host/files/write":
                    self._send_json(200, service.write_file(payload))
                elif self.path == "/v1/host/files/delete":
                    self._send_json(200, service.delete_file(payload))
                elif self.path == "/v1/host/services/list":
                    self._send_json(200, service.list_services(payload))
                elif self.path == "/v1/host/services/manage":
                    self._send_json(200, service.manage_service(payload))
                elif self.path == "/v1/host/restart":
                    self._send_json(200, service.restart_vps(payload))
                elif self.path == "/v1/host/shutdown":
                    self._send_json(200, service.shutdown_vps(payload))
                elif self.path == "/v1/host/wake/nearby":
                    self._send_json(200, wake_target_nearby(payload))
                elif self.path == "/v1/host/wake":
                    self._send_json(200, send_wake_signal(payload))
                elif self.path == "/v1/host/docker/cleanup":
                    self._send_json(200, service.docker_cleanup(payload))
                elif self.path == "/v1/host/tailscale/serve":
                    self._send_json(200, service.set_tailscale_serve(payload))
                elif self.path == "/v1/host/tailscale/connect":
                    self._send_json(200, service.connect_tailscale(payload))
                else:
                    self._send_json(404, {"error": "Not found."})
            except BridgeRequestError as exc:
                if self.is_streaming:
                    return  # The answer has begun; without a last frame it counts as failed.
                err_body: dict[str, Any] = {"error": str(exc)}
                if exc.build_log_tail:
                    err_body["buildLogTail"] = exc.build_log_tail
                self._send_json(exc.status_code, err_body)
            except Exception as exc:  # pragma: no cover - defensive fallback
                if self.is_streaming:
                    return
                self._send_json(500, {"error": redact_secrets(str(exc))})

    return RuntimeBridgeHandler


class _LimitedThreadsMixIn(socketserver.ThreadingMixIn):
    """One thread per connection, up to a limit. More connections wait until one is free."""

    daemon_threads = True
    request_queue_size = 32
    max_handler_threads = MAX_HANDLER_THREADS

    def __init__(self, *args: Any, **kwargs: Any) -> None:
        self._free_threads = threading.BoundedSemaphore(self.max_handler_threads)
        self._is_stopping = threading.Event()
        super().__init__(*args, **kwargs)

    def process_request(self, request: Any, client_address: Any) -> None:
        # Wakes up now and then, because shutdown() waits for this very loop.
        while not self._free_threads.acquire(timeout=0.25):
            if self._is_stopping.is_set():
                self.shutdown_request(request)  # type: ignore[attr-defined]
                return
        try:
            super().process_request(request, client_address)
        except BaseException:
            self._free_threads.release()
            raise

    def process_request_thread(self, request: Any, client_address: Any) -> None:
        try:
            super().process_request_thread(request, client_address)
        finally:
            self._free_threads.release()

    def shutdown(self) -> None:
        self._is_stopping.set()
        super().shutdown()  # type: ignore[misc]


if hasattr(socketserver, "UnixStreamServer"):

    class ThreadingUnixHttpServer(_LimitedThreadsMixIn, socketserver.UnixStreamServer):
        pass


class ThreadingTcpHttpServer(_LimitedThreadsMixIn, socketserver.TCPServer):
    allow_reuse_address = True


def prepare_unix_socket(socket_path: str) -> None:
    parent = os.path.dirname(os.path.abspath(socket_path))
    os.makedirs(parent, mode=0o750, exist_ok=True)
    os.chmod(parent, 0o750)
    if hasattr(os, "geteuid") and os.geteuid() == 0:
        os.chown(parent, 0, 1000)
    if os.path.lexists(socket_path):
        st = os.lstat(socket_path)
        if not stat.S_ISSOCK(st.st_mode):
            raise RuntimeError(
                f"Refusing to overwrite non-socket file at {socket_path}"
            )
        os.unlink(socket_path)
