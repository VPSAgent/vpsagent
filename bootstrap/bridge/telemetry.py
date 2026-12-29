WHOLE_DISK_DEVICE_RE = re.compile(
    r"^(?:sd[a-z]+|vd[a-z]+|xvd[a-z]+|hd[a-z]+|nvme\d+n\d+)$"
)
IGNORED_NET_PREFIXES = (
    "lo",
    "docker",
    "veth",
    "br-",
    "virbr",
    "cni",
    "flannel",
    "tailscale",
    "wg",
    "tun",
    "tap",
    "utun",
    "sit",
    "gre",
)
HUMAN_SIZE_RE = re.compile(
    r"^\s*([0-9]+(?:\.[0-9]+)?)\s*([A-Za-z]+)?\s*$"
)
PSI_VALUE_RE = re.compile(r"\b(avg10|avg60|avg300)=([0-9]+(?:\.[0-9]+)?)")


def parse_proc_stat_cpu(text: str) -> tuple[int, int, int, int, int, int] | None:
    """Parses the aggregate `cpu` line of /proc/stat -> (user, system, iowait, steal, idle, total)."""
    for line in text.splitlines():
        if not line.startswith("cpu "):
            continue
        parts = line.split()[1:]
        if len(parts) < 4:
            return None
        try:
            vals = [int(p) for p in parts]
        except ValueError:
            return None
        user = vals[0] + (vals[1] if len(vals) > 1 else 0)
        system = (
            vals[2]
            + (vals[5] if len(vals) > 5 else 0)
            + (vals[6] if len(vals) > 6 else 0)
        )
        idle = vals[3]
        iowait = vals[4] if len(vals) > 4 else 0
        steal = vals[7] if len(vals) > 7 else 0
        total = user + system + idle + iowait + steal
        return (user, system, iowait, steal, idle, total)
    return None

def compute_cpu_breakdown(
    prev: tuple[int, int, int, int, int, int],
    curr: tuple[int, int, int, int, int, int],
) -> tuple[float, dict[str, float]] | None:
    d_user = max(0, curr[0] - prev[0])
    d_sys = max(0, curr[1] - prev[1])
    d_iowait = max(0, curr[2] - prev[2])
    d_steal = max(0, curr[3] - prev[3])
    d_idle = max(0, curr[4] - prev[4])
    d_total = d_user + d_sys + d_iowait + d_steal + d_idle
    if d_total <= 0:
        return None
    user_pct = round(min(100.0, (d_user / d_total) * 100.0), 1)
    sys_pct = round(min(100.0, (d_sys / d_total) * 100.0), 1)
    iowait_pct = round(min(100.0, (d_iowait / d_total) * 100.0), 1)
    steal_pct = round(min(100.0, (d_steal / d_total) * 100.0), 1)
    idle_pct = round(min(100.0, (d_idle / d_total) * 100.0), 1)
    busy_pct = round(min(100.0, max(0.0, ((d_total - d_idle) / d_total) * 100.0)), 1)
    return (
        busy_pct,
        {
            "userPercent": user_pct,
            "systemPercent": sys_pct,
            "iowaitPercent": iowait_pct,
            "stealPercent": steal_pct,
            "idlePercent": idle_pct,
        },
    )


def parse_proc_diskstats(text: str) -> tuple[int, int]:
    """Parses /proc/diskstats into total (read_bytes, write_bytes) avoiding partition double-counting."""
    whole_read = 0
    whole_write = 0
    whole_found = False
    fallback_read = 0
    fallback_write = 0
    for line in text.splitlines():
        parts = line.split()
        if len(parts) < 10:
            continue
        dev = parts[2]
        if dev.startswith(("loop", "ram", "zram")):
            continue
        try:
            sectors_read = int(parts[5])
            sectors_written = int(parts[9])
        except ValueError:
            continue
        if WHOLE_DISK_DEVICE_RE.match(dev):
            whole_found = True
            whole_read += sectors_read * 512
            whole_write += sectors_written * 512
        else:
            fallback_read += sectors_read * 512
            fallback_write += sectors_written * 512
    if whole_found:
        return (whole_read, whole_write)
    return (fallback_read, fallback_write)


def parse_proc_net_dev(text: str) -> tuple[int, int]:
    """Parses /proc/net/dev into external (rx_bytes, tx_bytes), ignoring loopback & Docker bridges."""
    rx_total = 0
    tx_total = 0
    for line in text.splitlines():
        if ":" not in line:
            continue
        iface, rest = line.split(":", 1)
        name = iface.strip()
        if not name or name == "lo" or name.startswith(IGNORED_NET_PREFIXES):
            continue
        cols = rest.split()
        if len(cols) < 9:
            continue
        try:
            rx_total += int(cols[0])
            tx_total += int(cols[8])
        except ValueError:
            continue
    return (rx_total, tx_total)


def parse_proc_pressure_text(text: str) -> dict[str, float | None] | None:
    """Parses a single /proc/pressure/{cpu,memory,io} file."""
    some: dict[str, float] = {}
    full: dict[str, float] = {}
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("some "):
            for key, val in PSI_VALUE_RE.findall(stripped):
                some[key] = round(float(val), 2)
        elif stripped.startswith("full "):
            for key, val in PSI_VALUE_RE.findall(stripped):
                full[key] = round(float(val), 2)
    if "avg10" not in some:
        return None
    return {
        "someAvg10": some.get("avg10", 0.0),
        "someAvg60": some.get("avg60", 0.0),
        "someAvg300": some.get("avg300", 0.0),
        "fullAvg10": full.get("avg10") if "avg10" in full else None,
        "fullAvg60": full.get("avg60") if "avg60" in full else None,
        "fullAvg300": full.get("avg300") if "avg300" in full else None,
    }


def read_host_pressure() -> dict[str, dict[str, float | None] | None]:
    result: dict[str, dict[str, float | None] | None] = {
        "cpu": None,
        "memory": None,
        "io": None,
    }
    for key in ("cpu", "memory", "io"):
        try:
            with open(f"/proc/pressure/{key}", "r", encoding="utf-8") as fh:
                result[key] = parse_proc_pressure_text(fh.read())
        except OSError:
            result[key] = None
    return result


def parse_human_size_to_mb(raw: str) -> float:
    """Parses Docker stats byte strings like '128.4MiB', '1.2GiB', '45.6kB', '0B' into MB."""
    match = HUMAN_SIZE_RE.match(raw or "")
    if not match:
        return 0.0
    value = float(match.group(1))
    unit = (match.group(2) or "B").strip()
    scale_map = {
        "B": 1.0 / (1024.0 * 1024.0),
        "KiB": 1.0 / 1024.0,
        "MiB": 1.0,
        "GiB": 1024.0,
        "TiB": 1024.0 * 1024.0,
        "kB": 1000.0 / (1024.0 * 1024.0),
        "KB": 1000.0 / (1024.0 * 1024.0),
        "MB": 1_000_000.0 / (1024.0 * 1024.0),
        "GB": 1_000_000_000.0 / (1024.0 * 1024.0),
        "TB": 1_000_000_000_000.0 / (1024.0 * 1024.0),
    }
    factor = scale_map.get(unit)
    if factor is None:
        factor = scale_map.get(unit.upper(), 1.0 / (1024.0 * 1024.0))
    return round(max(0.0, value * factor), 2)


def parse_docker_pair_to_mb(raw: str) -> tuple[float, float]:
    """Parses '12.4MB / 3.1MB' or '128MiB / 512MiB' pairs."""
    if not raw or "/" not in raw:
        return (0.0, 0.0)
    left, right = raw.split("/", 1)
    return (parse_human_size_to_mb(left), parse_human_size_to_mb(right))


def parse_percent_string(raw: str) -> float:
    cleaned = (raw or "").strip().rstrip("%").strip()
    try:
        return round(max(0.0, float(cleaned)), 2)
    except ValueError:
        return 0.0


def classify_container_role(
    name: str,
    compose_project: str = "",
    compose_service: str = "",
    managed_slugs: set[str] | None = None,
) -> tuple[str | None, str]:
    """
    Maps a Docker container to (appSlug, role) where role in app|companion|core|other.
    Security: Never assigns an appSlug from an untrusted container name alone — requires
    authoritative Compose project & service labels (and managed_slugs membership when supplied).
    """
    proj = (compose_project or "").strip().lower()
    svc = (compose_service or "").strip().lower()
    cname = (name or "").strip().lstrip("/")
    cname_lower = cname.lower()

    if (
        proj in ("vpsagent", "vpsagent-core", "bootstrap")
        or cname_lower in ("vpsagent-api", "vpsagent-caddy", "vpsagent-core")
        or cname_lower.startswith("vpsagent-core-")
    ):
        return (None, "core")

    if proj.startswith("vpsagent-") and svc in ("app", "postgres", "redis"):
        slug = proj[len("vpsagent-") :]
        if SLUG_PATTERN.match(slug) and (
            managed_slugs is None or slug in managed_slugs
        ):
            if svc in ("postgres", "redis"):
                return (slug, "companion")
            return (slug, "app")

    return (None, "other")


def parse_docker_stats_output(
    stats_stdout: str,
    container_meta: dict[str, tuple[str, str]] | None = None,
    managed_slugs: set[str] | None = None,
) -> list[dict[str, Any]]:
    """Parses `docker stats --no-stream --format '{{json .}}'` lines into structured records."""
    meta = container_meta or {}
    rows: list[dict[str, Any]] = []
    for line in stats_stdout.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
        except json.JSONDecodeError:
            continue
        if not isinstance(obj, dict):
            continue
        cid = str(obj.get("ID") or obj.get("Container") or "").strip()
        cname = str(obj.get("Name") or cid).strip().lstrip("/")
        if not cid and not cname:
            continue

        proj, svc = meta.get(cid) or meta.get(cid[:12]) or meta.get(cname) or ("", "")
        app_slug, role = classify_container_role(
            cname, proj, svc, managed_slugs=managed_slugs
        )
        mem_used_mb, mem_limit_mb = parse_docker_pair_to_mb(str(obj.get("MemUsage") or ""))
        net_rx_mb, net_tx_mb = parse_docker_pair_to_mb(str(obj.get("NetIO") or ""))
        blk_read_mb, blk_write_mb = parse_docker_pair_to_mb(str(obj.get("BlockIO") or ""))
        try:
            pids = max(0, int(str(obj.get("PIDs") or "0").strip()))
        except ValueError:
            pids = 0

        rows.append(
            {
                "id": cid[:12] if cid else cname,
                "name": cname,
                "appSlug": app_slug,
                "role": role,
                "cpuPercent": parse_percent_string(str(obj.get("CPUPerc") or "0%")),
                "memoryUsedMb": mem_used_mb,
                "memoryLimitMb": mem_limit_mb if mem_limit_mb > 0 else None,
                "memoryPercent": parse_percent_string(str(obj.get("MemPerc") or "0%")),
                "netRxMb": net_rx_mb,
                "netTxMb": net_tx_mb,
                "blockReadMb": blk_read_mb,
                "blockWriteMb": blk_write_mb,
                "pids": pids,
            }
        )

    rows.sort(key=lambda r: (r["cpuPercent"], r["memoryUsedMb"]), reverse=True)
    return rows


def parse_proc_pid_stat(
    stat_text: str,
) -> tuple[int, str, str, int, int, int] | None:
    """
    Parses a single /proc/<pid>/stat line into:
      (pid, comm, state, cpu_ticks, starttime_ticks, rss_pages)
    Uses short `comm` name only — never touches cmdline or environment variables.
    """
    lparen = stat_text.find("(")
    rparen = stat_text.rfind(")")
    if lparen <= 0 or rparen <= lparen:
        return None
    try:
        pid = int(stat_text[:lparen].strip())
    except ValueError:
        return None
    comm = stat_text[lparen + 1 : rparen].strip()[:40]
    after = stat_text[rparen + 1 :].split()
    # Field indices after "(comm)": 0=state(3), 6=flags(9), 11=utime(14), 12=stime(15), 19=starttime(22), 21=rss(24)
    if len(after) < 22 or not comm:
        return None
    try:
        state = after[0][:8]
        flags = int(after[6])
        utime = int(after[11])
        stime = int(after[12])
        starttime = int(after[19])
        rss_pages = max(0, int(after[21]))
    except ValueError:
        return None
    if (flags & 0x200000) and rss_pages == 0:
        return None
    return (pid, comm, state, max(0, utime + stime), starttime, rss_pages)


def compute_process_cpu_deltas(
    prev_snapshot: dict[tuple[int, int], tuple[str, str, int, int]],
    curr_snapshot: dict[tuple[int, int], tuple[str, str, int, int]],
    elapsed_s: float,
    *,
    clk_tck: float = 100.0,
    page_size: int = 4096,
    mem_total_kb: int = 0,
    limit: int = 12,
) -> list[dict[str, Any]]:
    """
    Computes live interval CPU% for processes matched by (pid, starttime_ticks)
    so PID reuse never corrupts deltas and spikes on long-running workers rank accurately.
    """
    all_procs: list[dict[str, Any]] = []
    safe_elapsed = max(0.01, float(elapsed_s))
    safe_clk = max(1.0, float(clk_tck))
    for key, (comm, state, cpu_ticks, rss_pages) in curr_snapshot.items():
        pid = key[0]
        prev = prev_snapshot.get(key)
        if prev is not None:
            d_ticks = max(0, cpu_ticks - prev[2])
            cpu_pct = round((d_ticks / safe_clk) / safe_elapsed * 100.0, 1)
        else:
            cpu_pct = 0.0
        rss_kb = (rss_pages * page_size) / 1024.0
        mem_mb = round(rss_kb / 1024.0, 1)
        mem_pct = (
            round(min(100.0, max(0.0, (rss_kb / mem_total_kb) * 100.0)), 1)
            if mem_total_kb > 0
            else 0.0
        )
        if cpu_pct == 0.0 and rss_pages == 0:
            continue
        all_procs.append(
            {
                "pid": pid,
                "name": comm,
                "cpuPercent": cpu_pct,
                "memoryPercent": mem_pct,
                "memoryMb": mem_mb,
                "state": state,
            }
        )

    by_cpu = heapq.nlargest(
        8, all_procs, key=lambda p: (p["cpuPercent"], p["memoryMb"])
    )
    by_mem = heapq.nlargest(
        8, all_procs, key=lambda p: (p["memoryMb"], p["cpuPercent"])
    )

    picked: list[dict[str, Any]] = []
    seen_pids: set[int] = set()
    for bucket in (by_cpu, by_mem):
        for proc in bucket:
            if proc["pid"] in seen_pids:
                continue
            seen_pids.add(proc["pid"])
            picked.append(proc)
            if len(picked) >= limit:
                break
        if len(picked) >= limit:
            break

    picked.sort(key=lambda p: (p["cpuPercent"], p["memoryMb"]), reverse=True)
    return picked[:limit]


class ProcessCpuTracker:
    """Thread-safe /proc/<pid>/stat interval CPU tracker keyed by (pid, starttime)."""

    def __init__(self, cold_sample_sleep_s: float = 0.1) -> None:
        self._lock = threading.Lock()
        self._cold_sample_sleep_s = max(0.0, float(cold_sample_sleep_s))
        self._prev_snapshot: dict[tuple[int, int], tuple[str, str, int, int]] | None = None
        self._prev_mono: float | None = None
        self._last_result: list[dict[str, Any]] = []
        self._mem_total_kb: int | None = None
        try:
            self._clk_tck = float(os.sysconf("SC_CLK_TCK"))
        except (AttributeError, ValueError, OSError):
            self._clk_tck = 100.0
        try:
            self._page_size = int(os.sysconf("SC_PAGE_SIZE"))
        except (AttributeError, ValueError, OSError):
            self._page_size = 4096

    def _read_mem_total_kb(self) -> int:
        if self._mem_total_kb is not None:
            return self._mem_total_kb
        try:
            with open("/proc/meminfo", "r", encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    if line.startswith("MemTotal:"):
                        parts = line.split()
                        if len(parts) >= 2 and parts[1].isdigit():
                            val = int(parts[1])
                            if val > 0:
                                self._mem_total_kb = val
                            return val
        except OSError:
            pass
        return 0

    @staticmethod
    def _scan_proc() -> dict[tuple[int, int], tuple[str, str, int, int]]:
        snap: dict[tuple[int, int], tuple[str, str, int, int]] = {}
        try:
            entries = os.listdir("/proc")
        except OSError:
            return snap
        for entry in entries:
            if not entry.isdigit():
                continue
            try:
                with open(
                    f"/proc/{entry}/stat", "r", encoding="utf-8", errors="replace"
                ) as fh:
                    parsed = parse_proc_pid_stat(fh.read())
            except (OSError, UnicodeError):
                continue
            if parsed is None:
                continue
            pid, comm, state, cpu_ticks, starttime, rss_pages = parsed
            snap[(pid, starttime)] = (comm, state, cpu_ticks, rss_pages)
        return snap

    def collect(self, limit: int = 12) -> list[dict[str, Any]]:
        need_cold_sleep = False
        with self._lock:
            now = time.monotonic()
            curr = self._scan_proc()
            if not curr:
                return []
            if self._prev_snapshot is None:
                self._prev_snapshot = curr
                self._prev_mono = now
                need_cold_sleep = self._cold_sample_sleep_s > 0
            else:
                elapsed = (
                    now - self._prev_mono if self._prev_mono is not None else 0.0
                )
                if elapsed >= 0.05:
                    mem_total_kb = self._read_mem_total_kb()
                    self._last_result = compute_process_cpu_deltas(
                        self._prev_snapshot,
                        curr,
                        elapsed,
                        clk_tck=self._clk_tck,
                        page_size=self._page_size,
                        mem_total_kb=mem_total_kb,
                        limit=limit,
                    )
                    self._prev_snapshot = curr
                    self._prev_mono = now
                return list(self._last_result)

        if need_cold_sleep:
            time.sleep(self._cold_sample_sleep_s)

        with self._lock:
            now = time.monotonic()
            curr = self._scan_proc()
            if not curr:
                return list(self._last_result)
            elapsed = (
                now - self._prev_mono if self._prev_mono is not None else 0.0
            )
            if self._prev_snapshot is not None and elapsed >= 0.05:
                mem_total_kb = self._read_mem_total_kb()
                self._last_result = compute_process_cpu_deltas(
                    self._prev_snapshot,
                    curr,
                    elapsed,
                    clk_tck=self._clk_tck,
                    page_size=self._page_size,
                    mem_total_kb=mem_total_kb,
                    limit=limit,
                )
                self._prev_snapshot = curr
                self._prev_mono = now
            return list(self._last_result)


def parse_ps_output(stdout: str, limit: int = 12) -> list[dict[str, Any]]:
    """Legacy fallback parser kept for unit tests and non-Linux hosts."""
    all_procs: list[dict[str, Any]] = []
    for line in stdout.splitlines():
        parts = line.split()
        if len(parts) < 6:
            continue
        try:
            pid = int(parts[0])
            cpu = max(0.0, round(float(parts[-4]), 1))
            mem_pct = max(0.0, round(float(parts[-3]), 1))
            rss_kb = max(0, int(parts[-2]))
            state = parts[-1][:8]
            comm = " ".join(parts[1:-4]).strip()[:40]
        except ValueError:
            continue
        if not comm or comm == "ps":
            continue
        if cpu == 0.0 and rss_kb == 0:
            continue
        all_procs.append(
            {
                "pid": pid,
                "name": comm,
                "cpuPercent": cpu,
                "memoryPercent": mem_pct,
                "memoryMb": round(rss_kb / 1024.0, 1),
                "state": state,
            }
        )

    by_cpu = sorted(all_procs, key=lambda p: (p["cpuPercent"], p["memoryMb"]), reverse=True)
    by_mem = sorted(all_procs, key=lambda p: (p["memoryMb"], p["cpuPercent"]), reverse=True)

    picked: list[dict[str, Any]] = []
    seen_pids: set[int] = set()
    for bucket in (by_cpu[:8], by_mem[:8]):
        for proc in bucket:
            if proc["pid"] in seen_pids:
                continue
            seen_pids.add(proc["pid"])
            picked.append(proc)
            if len(picked) >= limit:
                break
        if len(picked) >= limit:
            break

    picked.sort(key=lambda p: (p["cpuPercent"], p["memoryMb"]), reverse=True)
    return picked[:limit]


_HOST_PLATFORM = f"{platform.system().lower()}-{platform.machine()}"
_HOST_CPU_COUNT = max(1, os.cpu_count() or 1)
_MEMINFO_NEEDED_KEYS = frozenset(
    {"MemTotal", "MemAvailable", "MemFree", "Buffers", "Cached", "SReclaimable", "SwapTotal", "SwapFree"}
)


class HostTelemetryCollector:
    """Thread-safe, zero-subprocess host /proc telemetry collector with per-stream delta baselines."""

    def __init__(self, cold_sample_sleep_s: float = 0.08) -> None:
        self._lock = threading.Lock()
        self._cold_sample_sleep_s = max(0.0, float(cold_sample_sleep_s))
        self._prev_cpu: tuple[tuple[int, int, int, int, int, int], float] | None = None
        self._prev_disk: tuple[tuple[int, int], float] | None = None
        self._prev_net: tuple[tuple[int, int], float] | None = None
        self._last_cpu_pct: float | None = None
        self._last_cpu_breakdown: dict[str, float] | None = None
        self._last_io: dict[str, float] = {
            "diskReadKbPerSec": 0.0,
            "diskWriteKbPerSec": 0.0,
            "netRxKbPerSec": 0.0,
            "netTxKbPerSec": 0.0,
        }
        self._mem_total_kb: int | None = None
        self._hostname: str | None = None

    @staticmethod
    def _read_counters() -> tuple[
        tuple[int, int, int, int, int, int] | None,
        tuple[int, int] | None,
        tuple[int, int] | None,
        float,
    ]:
        now = time.monotonic()
        cpu_now: tuple[int, int, int, int, int, int] | None = None
        disk_now: tuple[int, int] | None = None
        net_now: tuple[int, int] | None = None

        try:
            with open("/proc/stat", "r", encoding="utf-8", errors="replace") as fh:
                first_line = fh.readline()
                if first_line.startswith("cpu "):
                    cpu_now = parse_proc_stat_cpu(first_line)
                else:
                    for line in fh:
                        if line.startswith("cpu "):
                            cpu_now = parse_proc_stat_cpu(line)
                            break
        except OSError:
            cpu_now = None

        try:
            with open("/proc/diskstats", "r", encoding="utf-8", errors="replace") as fh:
                disk_now = parse_proc_diskstats(fh.read())
        except OSError:
            disk_now = None

        try:
            with open("/proc/net/dev", "r", encoding="utf-8", errors="replace") as fh:
                net_now = parse_proc_net_dev(fh.read())
        except OSError:
            net_now = None

        return (cpu_now, disk_now, net_now, now)

    def _apply_counters_locked(
        self,
        cpu_now: tuple[int, int, int, int, int, int] | None,
        disk_now: tuple[int, int] | None,
        net_now: tuple[int, int] | None,
        now: float,
    ) -> bool:
        """
        Applies newly read counters under self._lock using independent per-stream
        baselines and timestamps. Returns True if a cold-start sleep is needed.
        """
        need_cold_sleep = False

        if cpu_now is not None:
            if self._prev_cpu is None:
                self._prev_cpu = (cpu_now, now)
                need_cold_sleep = self._cold_sample_sleep_s > 0
            else:
                prev_val, prev_ts = self._prev_cpu
                if now - prev_ts >= 0.05:
                    res = compute_cpu_breakdown(prev_val, cpu_now)
                    if res is not None:
                        self._last_cpu_pct, self._last_cpu_breakdown = res
                    self._prev_cpu = (cpu_now, now)

        if disk_now is not None:
            if self._prev_disk is None:
                self._prev_disk = (disk_now, now)
            else:
                prev_val, prev_ts = self._prev_disk
                elapsed = now - prev_ts
                if elapsed >= 0.05:
                    d_read = max(0, disk_now[0] - prev_val[0])
                    d_write = max(0, disk_now[1] - prev_val[1])
                    self._last_io["diskReadKbPerSec"] = round(
                        (d_read / 1024.0) / elapsed, 1
                    )
                    self._last_io["diskWriteKbPerSec"] = round(
                        (d_write / 1024.0) / elapsed, 1
                    )
                    self._prev_disk = (disk_now, now)

        if net_now is not None:
            if self._prev_net is None:
                self._prev_net = (net_now, now)
            else:
                prev_val, prev_ts = self._prev_net
                elapsed = now - prev_ts
                if elapsed >= 0.05:
                    d_rx = max(0, net_now[0] - prev_val[0])
                    d_tx = max(0, net_now[1] - prev_val[1])
                    self._last_io["netRxKbPerSec"] = round(
                        (d_rx / 1024.0) / elapsed, 1
                    )
                    self._last_io["netTxKbPerSec"] = round(
                        (d_tx / 1024.0) / elapsed, 1
                    )
                    self._prev_net = (net_now, now)

        return need_cold_sleep

    def _sample_deltas(self) -> tuple[float | None, dict[str, float] | None, dict[str, float]]:
        with self._lock:
            cpu_now, disk_now, net_now, now = self._read_counters()
            need_cold_sleep = self._apply_counters_locked(
                cpu_now, disk_now, net_now, now
            )
            if not need_cold_sleep:
                return (
                    self._last_cpu_pct,
                    dict(self._last_cpu_breakdown)
                    if self._last_cpu_breakdown is not None
                    else None,
                    dict(self._last_io),
                )

        time.sleep(self._cold_sample_sleep_s)

        with self._lock:
            cpu_now, disk_now, net_now, now = self._read_counters()
            self._apply_counters_locked(cpu_now, disk_now, net_now, now)
            return (
                self._last_cpu_pct,
                dict(self._last_cpu_breakdown)
                if self._last_cpu_breakdown is not None
                else None,
                dict(self._last_io),
            )

    def collect(self, disk_mount: str = "/") -> dict[str, Any]:
        """Collects rich host CPU, RAM, swap, I/O, PSI pressure, uptime, and disk metrics."""
        uptime_seconds = 0.0
        try:
            with open("/proc/uptime", "r", encoding="utf-8") as fh:
                uptime_seconds = max(0.0, float(fh.read().split()[0]))
        except (OSError, ValueError, IndexError):
            uptime_seconds = 0.0

        load_1m = 0.0
        load_5m = 0.0
        load_15m = 0.0
        if hasattr(os, "getloadavg"):
            try:
                l1, l5, l15 = os.getloadavg()
                load_1m = max(0.0, round(float(l1), 2))
                load_5m = max(0.0, round(float(l5), 2))
                load_15m = max(0.0, round(float(l15), 2))
            except OSError:
                load_1m = load_5m = load_15m = 0.0

        mem_total_kb = self._mem_total_kb or 0
        mem_avail_kb = 0
        mem_cached_kb = 0
        swap_total_kb = 0
        swap_free_kb = 0
        try:
            needed_keys = (
                _MEMINFO_NEEDED_KEYS - {"MemTotal"}
                if self._mem_total_kb is not None
                else _MEMINFO_NEEDED_KEYS
            )
            meminfo: dict[str, int] = {}
            with open("/proc/meminfo", "r", encoding="utf-8") as fh:
                for line in fh:
                    colon = line.find(":")
                    if colon <= 0:
                        continue
                    key = line[:colon].strip()
                    if key not in needed_keys:
                        continue
                    val_tokens = line[colon + 1 :].split()
                    if val_tokens and val_tokens[0].isdigit():
                        meminfo[key] = int(val_tokens[0])
                        if len(meminfo) == len(needed_keys):
                            break
            if self._mem_total_kb is None:
                parsed_total = meminfo.get("MemTotal", 0)
                if parsed_total > 0:
                    self._mem_total_kb = parsed_total
                mem_total_kb = parsed_total
            mem_cached_kb = (
                meminfo.get("Buffers", 0)
                + meminfo.get("Cached", 0)
                + meminfo.get("SReclaimable", 0)
            )
            if "MemAvailable" in meminfo:
                mem_avail_kb = meminfo["MemAvailable"]
            else:
                mem_avail_kb = meminfo.get("MemFree", 0) + mem_cached_kb
            swap_total_kb = meminfo.get("SwapTotal", 0)
            swap_free_kb = meminfo.get("SwapFree", 0)
        except OSError:
            mem_avail_kb = mem_cached_kb = 0
            swap_total_kb = swap_free_kb = 0

        mem_total_mb = round(mem_total_kb / 1024.0, 1)
        mem_avail_mb = round(max(0, mem_avail_kb) / 1024.0, 1)
        mem_cached_mb = round(max(0, mem_cached_kb) / 1024.0, 1)
        mem_used_mb = round(max(0, mem_total_kb - mem_avail_kb) / 1024.0, 1)
        mem_pct = (
            round(min(100.0, max(0.0, (mem_used_mb / mem_total_mb) * 100.0)), 1)
            if mem_total_mb > 0
            else 0.0
        )

        swap_total_mb = round(max(0, swap_total_kb) / 1024.0, 1)
        swap_used_mb = round(max(0, swap_total_kb - swap_free_kb) / 1024.0, 1)
        swap_pct = (
            round(min(100.0, max(0.0, (swap_used_mb / swap_total_mb) * 100.0)), 1)
            if swap_total_mb > 0
            else 0.0
        )

        cpu_usage_pct, cpu_breakdown, io_rates = self._sample_deltas()
        pressure = read_host_pressure()

        mount_target = disk_mount if os.path.exists(disk_mount) else "/"
        usage = shutil.disk_usage(mount_target)
        total_gb = round(usage.total / (1024.0**3), 2)
        used_gb = round(usage.used / (1024.0**3), 2)
        free_gb = round(usage.free / (1024.0**3), 2)
        used_pct = (
            round(min(100.0, max(0.0, (usage.used / usage.total) * 100.0)), 1)
            if usage.total > 0
            else 0.0
        )
        disk_payload: dict[str, Any] = {
            "totalGb": total_gb,
            "usedGb": used_gb,
            "freeGb": free_gb,
            "usedPercent": used_pct,
            "mount": mount_target,
        }
        try:
            disk_payload["deviceId"] = f"dev:{os.stat(mount_target).st_dev}"
            if hasattr(os, "statvfs"):
                stv = os.statvfs(mount_target)
                if stv.f_files > 0:
                    disk_payload["totalInodes"] = int(stv.f_files)
                    disk_payload["freeInodes"] = int(stv.f_favail)
        except OSError:
            pass

        if self._hostname is None:
            self._hostname = socket.gethostname()

        metrics: dict[str, Any] = {
            "hostname": self._hostname,
            "platform": _HOST_PLATFORM,
            "uptimeSeconds": round(uptime_seconds, 1),
            "cpuCount": _HOST_CPU_COUNT,
            "loadAverage1m": load_1m,
            "loadAverage5m": load_5m,
            "loadAverage15m": load_15m,
            "memoryTotalMb": mem_total_mb,
            "memoryUsedMb": mem_used_mb,
            "memoryAvailableMb": mem_avail_mb,
            "memoryCachedMb": mem_cached_mb,
            "memoryUsagePercent": mem_pct,
            "swapTotalMb": swap_total_mb,
            "swapUsedMb": swap_used_mb,
            "swapUsagePercent": swap_pct,
            "io": io_rates,
            "pressure": pressure,
            "collectedAt": datetime.now(timezone.utc).isoformat(),
        }
        if cpu_usage_pct is not None:
            metrics["cpuUsagePercent"] = cpu_usage_pct
        if cpu_breakdown is not None:
            metrics["cpuBreakdown"] = cpu_breakdown

        return {
            "metrics": metrics,
            "disk": disk_payload,
        }


def _resolve_existing_ancestor(target_path: str) -> str:
    candidate = os.path.abspath(target_path)
    for _ in range(16):
        if os.path.exists(candidate):
            return candidate
        parent = os.path.dirname(candidate)
        if parent == candidate:
            break
        candidate = parent
    return "/"


def _resolve_verified_docker_root() -> Optional[str]:
    """Resolves the verified Docker storage root without falling back to an ancestor mount.

    Returns None when the Docker root cannot be verified so admission reports missing
    coverage instead of measuring free space on the wrong filesystem.
    """
    override = os.environ.get("VPSAGENT_DOCKER_ROOT", "").strip()
    if override:
        resolved = os.path.abspath(override)
        return resolved if os.path.isdir(resolved) else None

    daemon_cfg = "/etc/docker/daemon.json"
    if os.path.isfile(daemon_cfg):
        try:
            with open(daemon_cfg, "r", encoding="utf-8") as fh:
                parsed = json.load(fh)
            if isinstance(parsed, dict):
                custom = parsed.get("data-root") or parsed.get("graph")
                if isinstance(custom, str) and custom.strip():
                    resolved = os.path.abspath(custom.strip())
                    return resolved if os.path.isdir(resolved) else None
        except (OSError, ValueError):
            return None

    default_root = "/var/lib/docker"
    return default_root if os.path.isdir(default_root) else None


def collect_host_filesystems(role_paths: dict[str, str]) -> list[dict[str, Any]]:
    """Groups affected host paths by underlying filesystem (st_dev) using stdlib statvfs.

    Always reports unprivileged available space (f_bavail) and free inodes (f_favail) so
    filesystem-reserved blocks are never counted as free room for new apps.
    """
    mib = 1024 * 1024
    by_device: dict[str, dict[str, Any]] = {}
    ordered_devices: list[str] = []

    for role, raw_path in role_paths.items():
        try:
            resolved = _resolve_existing_ancestor(raw_path)
            st = os.stat(resolved)
            device_id = f"dev:{st.st_dev}"
            existing = by_device.get(device_id)
            if existing is not None:
                if role not in existing["coveredRoles"]:
                    existing["coveredRoles"].append(role)
                continue

            total_inodes: int | None = None
            free_inodes: int | None = None
            if hasattr(os, "statvfs"):
                stv = os.statvfs(resolved)
                block_size = stv.f_frsize or stv.f_bsize
                total_bytes = max(0, int(stv.f_blocks) * int(block_size))
                free_bytes = max(0, int(stv.f_bavail) * int(block_size))
                used_bytes = max(0, int(stv.f_blocks - stv.f_bfree) * int(block_size))
                if stv.f_files > 0:
                    total_inodes = int(stv.f_files)
                    free_inodes = int(stv.f_favail)
            else:
                usage = shutil.disk_usage(resolved)
                total_bytes = max(0, int(usage.total))
                free_bytes = max(0, int(usage.free))
                used_bytes = max(0, int(usage.used))

            entry = {
                "deviceId": device_id,
                "coveredRoles": [role],
                "totalMb": total_bytes // mib,
                "freeMb": free_bytes // mib,
                "usedMb": (used_bytes + mib - 1) // mib,
                "totalInodes": total_inodes,
                "freeInodes": free_inodes,
            }
            by_device[device_id] = entry
            ordered_devices.append(device_id)
        except OSError:
            continue

    return [by_device[dev_id] for dev_id in ordered_devices]


_DEFAULT_TELEMETRY_COLLECTOR = HostTelemetryCollector()


def collect_host_stats(disk_mount: str = "/") -> dict[str, Any]:
    """Collects host CPU, RAM, swap, I/O, pressure, uptime, and disk metrics using Python stdlib only."""
    return _DEFAULT_TELEMETRY_COLLECTOR.collect(disk_mount)
