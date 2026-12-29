def validate_dockerfile_path(raw: Any) -> str:
    if raw is None:
        return "Dockerfile"
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'dockerfilePath' must be a string.")
    trimmed = raw.strip()
    if (
        not trimmed
        or not DOCKERFILE_PATH_PATTERN.match(trimmed)
        or trimmed.startswith("/")
        or trimmed.startswith("-")
        or "\\" in trimmed
        or ".." in trimmed
        or any(seg in ("", ".", "..") for seg in trimmed.split("/"))
    ):
        raise BridgeRequestError(
            400,
            f'Invalid Dockerfile path "{raw}": must be a safe relative path inside the repository.',
        )
    return trimmed


def _assert_public_ip_address(ip_str: str, raw_host: str) -> None:
    clean_ip = ip_str.strip().strip("[]").split("%", 1)[0]
    try:
        addr = ipaddress.ip_address(clean_ip)
    except ValueError as exc:
        raise BridgeRequestError(
            400, f'Invalid resolved IP address for host "{raw_host}".'
        ) from exc

    # Unwrap IPv4-mapped IPv6 addresses (e.g. ::ffff:169.254.169.254 or ::ffff:10.0.0.1)
    if isinstance(addr, ipaddress.IPv6Address) and addr.ipv4_mapped is not None:
        addr = addr.ipv4_mapped

    # Cloud metadata checks (AWS/GCP/Azure 169.254.0.0/16, Alibaba 100.100.100.200, AWS IMDSv2 IPv6)
    if isinstance(addr, ipaddress.IPv4Address):
        octets = addr.packed
        if octets[0] == 169 and octets[1] == 254:
            raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_host}".')
        if (octets[0], octets[1], octets[2], octets[3]) == (100, 100, 100, 200):
            raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_host}".')
        # CGNAT 100.64.0.0/10
        if octets[0] == 100 and 64 <= octets[1] <= 127:
            raise BridgeRequestError(400, f'Blocked private network host "{raw_host}".')
    else:
        if addr == ipaddress.IPv6Address("fd00:ec2::254"):
            raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_host}".')

    if addr.is_link_local:
        raise BridgeRequestError(400, f'Blocked link-local host "{raw_host}".')
    if addr.is_loopback or addr.is_unspecified:
        raise BridgeRequestError(400, f'Blocked loopback host "{raw_host}".')
    if addr.is_private or addr.is_multicast or addr.is_reserved:
        raise BridgeRequestError(400, f'Blocked private network host "{raw_host}".')


def default_dns_resolver(hostname: str, port: int) -> list[str]:
    infos = socket.getaddrinfo(hostname, port, type=socket.SOCK_STREAM)
    ips: list[str] = []
    for info in infos:
        sockaddr = info[4]
        if sockaddr and isinstance(sockaddr[0], str):
            ips.append(sockaddr[0])
    return ips


def validate_git_repo_url_with_ips(
    raw: Any, dns_resolver: DnsResolver | None = None
) -> tuple[str, str, int, list[str]]:
    """
    Validates a public HTTPS Git repository URL and returns
    `(normalized_url, host, port, validated_public_ips)` so the subsequent
    TCP connection can be pinned strictly to the validated public IP(s).
    """
    if not isinstance(raw, str) or not raw.strip():
        raise BridgeRequestError(400, "Field 'gitRepoUrl' must be a non-empty string.")
    trimmed = raw.strip()
    if any(ch.isspace() or ord(ch) < 32 for ch in trimmed):
        raise BridgeRequestError(
            400,
            "Git repository URL contains invalid whitespace or control characters.",
        )

    parsed = urlparse(trimmed)
    if parsed.scheme.lower() != "https":
        raise BridgeRequestError(400, "Git repository URL must use https://.")
    if parsed.username or parsed.password:
        raise BridgeRequestError(400, "Git repository URL must not embed credentials.")
    if not parsed.hostname:
        raise BridgeRequestError(400, "Git repository URL is missing a hostname.")

    raw_hostname = parsed.hostname.lower()
    host = raw_hostname.strip("[]").rstrip(".")
    if not host:
        raise BridgeRequestError(400, "Git repository URL is missing a hostname.")
    if host in BLOCKED_METADATA_HOSTS:
        raise BridgeRequestError(400, f'Blocked cloud metadata host "{raw_hostname}".')
    if host == "localhost" or host.endswith(".localhost"):
        raise BridgeRequestError(400, f'Blocked loopback host "{raw_hostname}".')

    try:
        port = parsed.port or 443
    except ValueError as exc:
        raise BridgeRequestError(400, "Git repository URL has an invalid port.") from exc

    is_literal_ip = False
    try:
        ipaddress.ip_address(host.split("%", 1)[0])
        is_literal_ip = True
    except ValueError:
        is_literal_ip = False

    validated_ips: list[str] = []
    if is_literal_ip:
        _assert_public_ip_address(host, raw_hostname)
        validated_ips.append(host.split("%", 1)[0])
    else:
        if "." not in host:
            raise BridgeRequestError(
                400, f'Blocked single-label internal host "{raw_hostname}".'
            )
        resolver = dns_resolver or default_dns_resolver
        try:
            resolved_ips = resolver(host, port)
        except OSError as exc:
            raise BridgeRequestError(
                400, f'Could not resolve Git host "{raw_hostname}": {exc}'
            ) from exc
        if not resolved_ips:
            raise BridgeRequestError(
                400, f'Could not resolve Git host "{raw_hostname}".'
            )
        seen: set[str] = set()
        for ip_str in resolved_ips:
            _assert_public_ip_address(ip_str, raw_hostname)
            clean = ip_str.strip().strip("[]").split("%", 1)[0]
            if clean not in seen:
                seen.add(clean)
                validated_ips.append(clean)

    return trimmed, host, port, validated_ips


def validate_git_repo_url(
    raw: Any, dns_resolver: DnsResolver | None = None
) -> str:
    """
    Validates a public HTTPS Git repository URL and checks every DNS-resolved IP
    against loopback, RFC1918/ULA private networks, CGNAT, and cloud metadata endpoints.
    """
    url, _, _, _ = validate_git_repo_url_with_ips(raw, dns_resolver=dns_resolver)
    return url


class _PinnedGitConnectProxy:
    """
    Single-purpose ephemeral loopback HTTP CONNECT proxy used during `git clone`.
    Enforces that Git/libcurl can ONLY connect to the exact validated hostname,
    port, and pre-validated public IP(s) — eliminating DNS rebinding TOCTOU while
    preserving full hostname SNI and TLS certificate verification.
    """

    def __init__(
        self,
        expected_host: str,
        expected_port: int,
        validated_ips: list[str],
        connect_timeout: float = 15.0,
    ) -> None:
        self.expected_host = expected_host.lower().strip("[]").rstrip(".")
        self.expected_port = expected_port
        self.validated_ips = list(validated_ips)
        self.connect_timeout = connect_timeout
        self._sock: socket.socket | None = None
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None
        self.port = 0

    def __enter__(self) -> "_PinnedGitConnectProxy":
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        srv.bind(("127.0.0.1", 0))
        srv.listen(8)
        srv.settimeout(0.5)
        self._sock = srv
        self.port = int(srv.getsockname()[1])
        self._thread = threading.Thread(target=self._accept_loop, daemon=True)
        self._thread.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self._stop.set()
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        if self._thread is not None:
            self._thread.join(timeout=2.0)

    def _accept_loop(self) -> None:
        assert self._sock is not None
        while not self._stop.is_set():
            try:
                client, _ = self._sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            threading.Thread(
                target=self._handle_client, args=(client,), daemon=True
            ).start()

    def _handle_client(self, client: socket.socket) -> None:
        upstream: socket.socket | None = None
        try:
            client.settimeout(10.0)
            req_buf = b""
            while b"\r\n\r\n" not in req_buf and len(req_buf) < 8192:
                chunk = client.recv(2048)
                if not chunk:
                    return
                req_buf += chunk
            first_line = req_buf.split(b"\r\n", 1)[0].decode("latin-1", "replace")
            parts = first_line.split()
            if len(parts) < 2 or parts[0].upper() != "CONNECT":
                client.sendall(b"HTTP/1.1 405 Method Not Allowed\r\n\r\n")
                return
            authority = parts[1]
            if authority.startswith("["):
                host_part, _, port_part = authority[1:].partition("]:")
            else:
                host_part, _, port_part = authority.rpartition(":")
            req_host = host_part.lower().rstrip(".")
            try:
                req_port = int(port_part)
            except ValueError:
                client.sendall(b"HTTP/1.1 400 Bad Request\r\n\r\n")
                return
            if req_host != self.expected_host or req_port != self.expected_port:
                client.sendall(b"HTTP/1.1 403 Forbidden\r\n\r\n")
                return

            last_err: OSError | None = None
            for ip in self.validated_ips:
                try:
                    _assert_public_ip_address(ip, self.expected_host)
                    upstream = socket.create_connection(
                        (ip, self.expected_port), timeout=self.connect_timeout
                    )
                    break
                except (OSError, BridgeRequestError) as exc:
                    last_err = exc if isinstance(exc, OSError) else OSError(str(exc))
                    upstream = None
            if upstream is None:
                client.sendall(b"HTTP/1.1 502 Bad Gateway\r\n\r\n")
                return

            client.sendall(b"HTTP/1.1 200 Connection Established\r\n\r\n")
            client.setblocking(False)
            upstream.setblocking(False)
            sockets = [client, upstream]
            while not self._stop.is_set():
                readable, _, exceptional = select.select(sockets, [], sockets, 1.0)
                if exceptional:
                    break
                for src in readable:
                    dst = upstream if src is client else client
                    try:
                        data = src.recv(65536)
                    except BlockingIOError:
                        continue
                    except OSError:
                        return
                    if not data:
                        return
                    view = memoryview(data)
                    sent = 0
                    while sent < len(view):
                        try:
                            n = dst.send(view[sent:])
                        except BlockingIOError:
                            _, writable, exc_socks = select.select([], [dst], [dst], 10.0)
                            if exc_socks or not writable:
                                return
                            continue
                        if n <= 0:
                            return
                        sent += n
        except OSError:
            pass
        finally:
            if upstream is not None:
                try:
                    upstream.close()
                except OSError:
                    pass
            try:
                client.close()
            except OSError:
                pass


def _probe_container_http(
    ip_addr: str,
    port: int,
    probe_path: str,
    timeout_s: float = DEFAULT_PROBE_TIMEOUT_S,
) -> dict[str, Any]:
    """
    Probes an app container's private bridge IP over HTTP.
    Treats any non-5xx HTTP status (`100 <= status < 500`, including 4xx API roots)
    as `ok: True` (server is listening and routable).
    """
    try:
        parsed_ip = ipaddress.ip_address(ip_addr)
    except ValueError:
        return {
            "attempted": False,
            "ok": False,
            "statusCode": None,
            "latencyMs": None,
            "contentType": None,
            "error": "Container IP address is invalid.",
        }
    if (
        parsed_ip.is_link_local
        or parsed_ip.is_multicast
        or parsed_ip.is_unspecified
        or not (parsed_ip.is_private or parsed_ip.is_loopback)
    ):
        return {
            "attempted": False,
            "ok": False,
            "statusCode": None,
            "latencyMs": None,
            "contentType": None,
            "error": "Refused HTTP probe against non-private container address.",
        }

    t0 = time.perf_counter()
    conn: http.client.HTTPConnection | None = None
    try:
        conn = http.client.HTTPConnection(ip_addr, port, timeout=timeout_s)
        conn.request(
            "GET",
            probe_path,
            headers={
                "Host": "localhost",
                "User-Agent": "vpsagent-probe/2",
                "Connection": "close",
            },
        )
        resp = conn.getresponse()
        resp.read(MAX_PROBE_BODY_BYTES)
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "attempted": True,
            "ok": 100 <= resp.status < 500,
            "statusCode": resp.status,
            "latencyMs": elapsed_ms,
            "contentType": resp.getheader("Content-Type"),
            "error": None,
        }
    except (OSError, http.client.HTTPException) as exc:
        elapsed_ms = round((time.perf_counter() - t0) * 1000, 2)
        return {
            "attempted": True,
            "ok": False,
            "statusCode": None,
            "latencyMs": elapsed_ms,
            "contentType": None,
            "error": redact_secrets(str(exc)),
        }
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


def _sanitized_subprocess_env(
    extra: dict[str, str] | None = None, *, enable_buildkit: bool = False
) -> dict[str, str]:
    """Never inherit core secrets from systemd EnvironmentFile into docker/git subprocesses."""
    allowlist = [
        "PATH",
        "HOME",
        "DOCKER_HOST",
        "DOCKER_CONFIG",
        "TMPDIR",
        "LANG",
        "LC_ALL",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    ]
    if sys.platform == "win32":
        allowlist.extend(["SYSTEMROOT", "PATHEXT", "COMSPEC", "TEMP", "TMP"])
    env = {k: os.environ[k] for k in allowlist if k in os.environ}
    if enable_buildkit:
        env.setdefault("DOCKER_BUILDKIT", "1")
        env.setdefault("COMPOSE_DOCKER_CLI_BUILD", "1")
    if extra:
        env.update(extra)
    return env


def _read_regular_file_nofollow(path: str, max_bytes: int, label: str) -> str:
    if not os.path.lexists(path):
        raise BridgeRequestError(404, f"{label} does not exist.")
    if os.path.islink(path):
        raise BridgeRequestError(
            400, f"Security boundary violation: {label} cannot be a symlink."
        )
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(path, flags)
    except OSError as exc:
        raise BridgeRequestError(400, f"Could not safely open {label}: {exc}") from exc
    try:
        st = os.fstat(fd)
        if not stat.S_ISREG(st.st_mode):
            raise BridgeRequestError(
                400, f"Security boundary violation: {label} must be a regular file."
            )
        if st.st_size > max_bytes:
            raise BridgeRequestError(400, f"{label} exceeds maximum allowed size.")
        chunks: list[bytes] = []
        total = 0
        while True:
            chunk = os.read(fd, 65536)
            if not chunk:
                break
            total += len(chunk)
            if total > max_bytes:
                raise BridgeRequestError(400, f"{label} exceeds maximum allowed size.")
            chunks.append(chunk)
        return b"".join(chunks).decode("utf-8")
    except UnicodeDecodeError as exc:
        raise BridgeRequestError(400, f"{label} must be valid UTF-8 text.") from exc
    finally:
        os.close(fd)
