class _DockerSocketError(Exception):
    """The direct connection gave no usable answer, so the Docker CLI should be asked."""


class _DockerSocketConnection(http.client.HTTPConnection):
    """HTTP over Docker's Unix socket on this host."""

    def __init__(self, socket_path: str, timeout: float) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = socket_path
        # Kept here too: http.client forgets its own once an answer says "Connection: close".
        self.raw_sock: socket.socket | None = None

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            sock.settimeout(self.timeout)
            sock.connect(self._socket_path)
        except BaseException:
            sock.close()
            raise
        self.sock = self.raw_sock = sock


def _docker_time_left(deadline: float) -> float:
    left = deadline - time.monotonic()
    if left <= 0:
        raise socket.timeout("Docker took too long.")
    return left


class _DockerBody(io.RawIOBase):
    """The body of one answer. However slowly it arrives, no read goes past the deadline."""

    def __init__(
        self, response: http.client.HTTPResponse, sock: socket.socket, deadline: float
    ) -> None:
        super().__init__()
        self._response = response
        self._sock = sock
        self._deadline = deadline

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        self._sock.settimeout(_docker_time_left(self._deadline))
        part = self._response.read1(len(buffer))
        buffer[: len(part)] = part
        return len(part)


class _DockerLogText(io.RawIOBase):
    """
    The plain text of a log answer. Docker puts 8 bytes before every piece (which stream it is
    from, and its length), except for an app with a terminal. Every line starts with its time
    here, so the first byte tells which of the two it is.
    """

    def __init__(self, body: io.BufferedReader) -> None:
        super().__init__()
        self._body = body
        self._is_framed: bool | None = None
        self._left = 0

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:
        if self._is_framed is None:
            first = self._body.peek(1)[:1]
            if not first:
                return 0
            self._is_framed = first[0] <= 3
        size = len(buffer)
        if self._is_framed:
            while self._left == 0:
                header = self._body.read(8)
                if not header:
                    return 0
                # 1 is stdout and 2 is stderr. 3 is a message of Docker itself: reading failed.
                if len(header) < 8 or header[0] > 2 or any(header[1:4]):
                    raise _DockerSocketError("Docker could not read the whole log.")
                self._left = int.from_bytes(header[4:8], "big")
            size = min(size, self._left)
        part = self._body.read1(size)
        if self._is_framed:
            if not part:
                raise _DockerSocketError("The log answer ended too early.")
            self._left -= len(part)
        buffer[: len(part)] = part
        return len(part)


class DockerSocketClient:
    """
    Reads from Docker without starting its CLI, which takes much longer than the answer itself.
    It only ever sends GET requests: everything that changes something stays with the CLI.
    """

    def __init__(self, socket_path: str) -> None:
        self.socket_path = socket_path

    def is_available(self) -> bool:
        try:
            return stat.S_ISSOCK(os.stat(self.socket_path).st_mode)
        except OSError:
            return False

    @contextmanager
    def _get(
        self, path: str, query: dict[str, str], deadline: float
    ) -> Iterator[io.BufferedReader | None]:
        """The body of the answer, or None when Docker does not know this container (any more)."""
        conn: _DockerSocketConnection | None = None
        try:
            conn = _DockerSocketConnection(self.socket_path, _docker_time_left(deadline))
            conn.request("GET", f"{path}?{urlencode(query)}" if query else path)
            assert conn.raw_sock is not None
            conn.raw_sock.settimeout(_docker_time_left(deadline))
            with conn.getresponse() as response:
                if response.status == 404:
                    yield None
                    return
                if response.status != 200:
                    raise _DockerSocketError(f"Docker answered with HTTP {response.status}.")
                yield io.BufferedReader(_DockerBody(response, conn.raw_sock, deadline), 65536)
        except (socket.timeout, TimeoutError) as exc:
            # The CLI would wait for the same Docker once more.
            raise BridgeRequestError(504, "Docker took too long to answer.") from exc
        except (OSError, http.client.HTTPException) as exc:
            raise _DockerSocketError(f"No answer from Docker: {type(exc).__name__}") from exc
        finally:
            if conn is not None:
                conn.close()

    def _get_json(self, path: str, query: dict[str, str], deadline: float) -> Any:
        with self._get(path, query, deadline) as body:
            if body is None:
                return None
            raw = body.read(MAX_DOCKER_ANSWER_BYTES + 1)
        if len(raw) > MAX_DOCKER_ANSWER_BYTES:
            raise _DockerSocketError("The answer of Docker is too large.")
        try:
            return json.loads(raw)
        except ValueError as exc:
            raise _DockerSocketError("The answer of Docker cannot be read.") from exc

    def list_containers(
        self, *, label: str | None = None, include_stopped: bool = False, deadline: float
    ) -> list[dict[str, Any]]:
        query: dict[str, str] = {}
        if include_stopped:
            query["all"] = "1"
        if label is not None:
            query["filters"] = json.dumps({"label": [label]})
        listed = self._get_json("/containers/json", query, deadline)
        if not isinstance(listed, list) or not all(
            isinstance(item, dict) and isinstance(item.get("Id"), str) and item["Id"]
            for item in listed
        ):
            raise _DockerSocketError("The container list of Docker cannot be read.")
        return listed

    def _get_of_container(
        self, container: str, what: str, query: dict[str, str], deadline: float
    ) -> dict[str, Any] | None:
        answer = self._get_json(
            f"/containers/{quote(container, safe='')}/{what}", query, deadline
        )
        if answer is not None and not isinstance(answer, dict):
            raise _DockerSocketError("The answer of Docker cannot be read.")
        return answer

    def inspect_container(self, container: str, *, deadline: float) -> dict[str, Any] | None:
        return self._get_of_container(container, "json", {}, deadline)

    def info(self, *, deadline: float) -> dict[str, Any] | None:
        answer = self._get_json("/info", {}, deadline)
        if answer is not None and not isinstance(answer, dict):
            raise _DockerSocketError("The answer of Docker cannot be read.")
        return answer

    def container_stats(self, container: str, *, deadline: float) -> dict[str, Any] | None:
        """One sample at once. Without `one-shot`, Docker takes two with a second in between."""
        return self._get_of_container(
            container, "stats", {"stream": "false", "one-shot": "true"}, deadline
        )

    @contextmanager
    def open_logs(
        self, container: str, *, tail: int, deadline: float
    ) -> Iterator[io.BufferedReader]:
        query = {"stdout": "1", "stderr": "1", "timestamps": "1", "tail": str(tail)}
        path = f"/containers/{quote(container, safe='')}/logs"
        with self._get(path, query, deadline) as body:
            if body is None:
                raise _DockerSocketError("Docker does not know this container.")
            yield io.BufferedReader(_DockerLogText(body), 65536)


def _resolve_docker_socket(docker_socket: str | None, docker_bin: str) -> str | None:
    """
    Path of the socket to read from directly, or None to always use the CLI. Another Docker
    binary or DOCKER_HOST can mean another Docker, so the usual socket would be the wrong one.
    """
    explicit = (docker_socket or "").strip()
    if explicit:
        return explicit
    if docker_bin != "docker" or not hasattr(socket, "AF_UNIX"):
        return None
    from_env = os.environ.get("VPSAGENT_DOCKER_SOCKET", "").strip()
    if from_env:
        return from_env
    docker_host = os.environ.get("DOCKER_HOST", "").strip()
    if docker_host:
        return docker_host[len("unix://") :] if docker_host.startswith("unix://") else None
    return DEFAULT_DOCKER_SOCKET


def _docker_label(container: dict[str, Any], label: str) -> str:
    labels = container.get("Labels")
    value = labels.get(label) if isinstance(labels, dict) else None
    return value.strip() if isinstance(value, str) else ""


def _docker_names(container: dict[str, Any]) -> list[str]:
    """Own names of a listed container. One like "/other/alias" is a link from another one."""
    names = container.get("Names")
    return [
        name.lstrip("/")
        for name in (names if isinstance(names, list) else [])
        if isinstance(name, str) and name.lstrip("/") and "/" not in name.lstrip("/")
    ]


def _docker_number(source: Any, *path: str) -> int:
    """A counter from a stats answer. Docker leaves out what the host does not measure."""
    for key in path:
        source = source.get(key) if isinstance(source, dict) else None
    is_number = isinstance(source, (int, float)) and not isinstance(source, bool)
    return max(0, int(source)) if is_number else 0


def docker_cpu_sample(stats: dict[str, Any]) -> tuple[int, int]:
    """CPU time used so far by the container and by the whole server, in nanoseconds."""
    return (
        _docker_number(stats, "cpu_stats", "cpu_usage", "total_usage"),
        _docker_number(stats, "cpu_stats", "system_cpu_usage"),
    )


def docker_cpu_percent(
    previous: tuple[int, int] | None, current: tuple[int, int], cpu_count: int
) -> float:
    """
    Like `docker stats`: 100% is one full CPU. 0 for a first sample, and after a restart, when
    the counter begins again.
    """
    if previous is None:
        return 0.0
    used = current[0] - previous[0]
    total = current[1] - previous[1]
    if used <= 0 or total <= 0:
        return 0.0
    return round(used / total * max(1, cpu_count) * 100.0, 2)


def docker_stats_row(
    container: dict[str, Any],
    stats: dict[str, Any],
    previous_cpu: tuple[int, int] | None,
    managed_slugs: set[str] | None = None,
) -> dict[str, Any]:
    """The same record as `parse_docker_stats_output` makes from the CLI."""
    container_id = container["Id"][:12]
    name = next(iter(_docker_names(container)), container_id)
    app_slug, role = classify_container_role(
        name,
        _docker_label(container, COMPOSE_PROJECT_LABEL),
        _docker_label(container, COMPOSE_SERVICE_LABEL),
        managed_slugs=managed_slugs,
    )

    def to_mb(size: float) -> float:
        return round(size / (1024 * 1024), 2)

    cpu_usage = (stats.get("cpu_stats") or {}).get("cpu_usage") or {}
    cpu_count = _docker_number(stats, "cpu_stats", "online_cpus") or len(
        cpu_usage.get("percpu_usage") or []
    )
    # Files the kernel keeps in memory but can drop at any time do not count as used.
    used = _docker_number(stats, "memory_stats", "usage")
    droppable = _docker_number(
        stats, "memory_stats", "stats", "total_inactive_file"  # cgroup v1
    ) or _docker_number(stats, "memory_stats", "stats", "inactive_file")
    if droppable < used:
        used -= droppable
    limit = _docker_number(stats, "memory_stats", "limit")

    networks = stats.get("networks")
    networks = list(networks.values()) if isinstance(networks, dict) else []
    disk = (stats.get("blkio_stats") or {}).get("io_service_bytes_recursive") or []

    def disk_bytes(operation: str) -> int:
        return sum(
            _docker_number(entry, "value")
            for entry in disk
            if isinstance(entry, dict) and str(entry.get("op", "")).lower() == operation
        )

    return {
        "id": container_id,
        "name": name,
        "appSlug": app_slug,
        "role": role,
        "cpuPercent": docker_cpu_percent(previous_cpu, docker_cpu_sample(stats), cpu_count),
        "memoryUsedMb": to_mb(used),
        "memoryLimitMb": to_mb(limit) if limit > 0 else None,
        "memoryPercent": round(used / limit * 100.0, 2) if limit > 0 else 0.0,
        "netRxMb": to_mb(sum(_docker_number(net, "rx_bytes") for net in networks)),
        "netTxMb": to_mb(sum(_docker_number(net, "tx_bytes") for net in networks)),
        "blockReadMb": to_mb(disk_bytes("read")),
        "blockWriteMb": to_mb(disk_bytes("write")),
        "pids": _docker_number(stats, "pids_stats", "current"),
    }
