class RuntimeService:
    def __init__(
        self,
        *,
        apps_root: str,
        caddy_apps_dir: str,
        caddy_core_dir: str | None = None,
        caddy_container: str,
        docker_bin: str = "docker",
        docker_socket: str | None = None,
        git_bin: str = "git",
        systemctl_bin: str = "systemctl",
        tailscale_bin: str = "tailscale",
        nvidia_smi_bin: str = "nvidia-smi",
        tailscale_target_url: str | None = None,
        tailscale_target_checker: Callable[[str, int], bool] | None = None,
        vpsagent_root: str | None = None,
        repo_dir: str | None = None,
        release_repo: str | None = None,
        release_api_base: str | None = None,
        release_github_token: str | None = None,
        runtime_token: str | None = None,
        allow_unauthenticated: bool = False,
        enable_host_admin: bool = False,
        status_deadline_s: float = DEFAULT_STATUS_DEADLINE_S,
        health_interval_s: float = DEFAULT_HEALTH_INTERVAL_S,
        health_retries: int = DEFAULT_HEALTH_RETRIES,
        dns_resolver: DnsResolver | None = None,
        tls_checker: TlsChecker | None = None,
        allowed_file_roots: list[str] | None = None,
    ) -> None:
        if not CONTAINER_NAME_PATTERN.match(caddy_container):
            raise ValueError(f"Invalid caddy container name: {caddy_container}")
        if not docker_bin or any(ch.isspace() for ch in docker_bin):
            raise ValueError("Invalid docker binary path.")
        if not git_bin or any(ch.isspace() for ch in git_bin):
            raise ValueError("Invalid git binary path.")
        if not systemctl_bin or any(ch.isspace() for ch in systemctl_bin):
            raise ValueError("Invalid systemctl binary path.")
        if not tailscale_bin or any(ch.isspace() for ch in tailscale_bin):
            raise ValueError("Invalid tailscale binary path.")
        if not nvidia_smi_bin or any(ch.isspace() for ch in nvidia_smi_bin):
            raise ValueError("Invalid nvidia-smi binary path.")
        cleaned_token = (runtime_token or "").strip() or None
        if not cleaned_token and not allow_unauthenticated:
            raise ValueError(
                "RuntimeService requires runtime_token unless allow_unauthenticated=True."
            )
        self.apps_root = apps_root
        self.caddy_apps_dir = caddy_apps_dir
        self.caddy_core_dir = caddy_core_dir or os.path.join(
            os.path.dirname(os.path.abspath(caddy_apps_dir)), "core.d"
        )
        self.caddy_container = caddy_container
        self.docker_bin = docker_bin
        docker_socket_path = _resolve_docker_socket(docker_socket, docker_bin)
        self._docker_socket = (
            DockerSocketClient(docker_socket_path) if docker_socket_path else None
        )
        self.git_bin = git_bin
        self.systemctl_bin = systemctl_bin
        raw_ts_target = (
            tailscale_target_url
            if isinstance(tailscale_target_url, str) and tailscale_target_url.strip()
            else os.environ.get(
                "VPSAGENT_TAILSCALE_TARGET_URL", DEFAULT_TAILSCALE_TARGET_URL
            )
        )
        normalized_ts_target, ts_host, ts_port = _validate_tailscale_target_url(
            raw_ts_target
        )
        self.tailscale_bin = tailscale_bin
        self.nvidia_smi_bin = nvidia_smi_bin
        self.tailscale_target_url = normalized_ts_target
        self._tailscale_target_host = ts_host
        self._tailscale_target_port = ts_port
        self._tailscale_target_checker = (
            tailscale_target_checker or _default_loopback_port_checker
        )
        self._tailscale_lock = threading.Lock()
        if vpsagent_root:
            self.vpsagent_root = os.path.abspath(vpsagent_root)
        else:
            env_root = os.environ.get("VPSAGENT_ROOT", "").strip()
            if env_root:
                self.vpsagent_root = os.path.abspath(env_root)
            elif os.path.basename(os.path.abspath(apps_root)) == "apps":
                self.vpsagent_root = os.path.dirname(os.path.abspath(apps_root))
            else:
                self.vpsagent_root = "/var/lib/vpsagent"
        active_source = _read_active_source_file(self.vpsagent_root)
        active_repo_raw = (
            active_source.get("repoDir")
            if active_source and isinstance(active_source.get("repoDir"), str)
            else ""
        ).strip()
        active_repo = (
            active_repo_raw
            if active_repo_raw and os.path.isdir(active_repo_raw)
            else ""
        )

        resolved_repo = (
            repo_dir.strip()
            if isinstance(repo_dir, str) and repo_dir.strip()
            else active_repo or os.environ.get("VPSAGENT_REPO_DIR", "").strip()
        )
        if not resolved_repo and os.path.isdir("/opt/vpsagent/.git"):
            resolved_repo = "/opt/vpsagent"
        self.repo_dir = os.path.abspath(resolved_repo) if resolved_repo else None
        active_release_repo = (
            active_source.get("releaseRepo")
            if active_source and isinstance(active_source.get("releaseRepo"), str)
            else ""
        ).strip()
        raw_release_repo = (
            release_repo.strip()
            if release_repo is not None
            else os.environ.get("VPSAGENT_RELEASE_REPO", "").strip()
        )
        if (
            not raw_release_repo
            and release_repo is None
            and RELEASE_REPO_PATTERN.match(active_release_repo)
        ):
            raw_release_repo = active_release_repo
        if raw_release_repo and not RELEASE_REPO_PATTERN.match(raw_release_repo):
            raise ValueError(f"Invalid release repository slug: {raw_release_repo}")
        self.release_repo: str | None = raw_release_repo or None

        raw_api_base = (
            release_api_base.strip()
            if release_api_base is not None
            else os.environ.get("VPSAGENT_RELEASE_API_BASE", "").strip()
        ) or DEFAULT_GITHUB_API_BASE
        raw_api_base = raw_api_base.rstrip("/")
        parsed_api = urlparse(raw_api_base)
        api_scheme = parsed_api.scheme.lower()
        api_host = (parsed_api.hostname or "").lower().strip("[]").rstrip(".")
        is_loopback_api = api_host in ("127.0.0.1", "localhost", "::1")
        if not api_host or (api_scheme != "https" and not (is_loopback_api and api_scheme == "http")):
            raise ValueError(f"Invalid release API base URL: {raw_api_base}")
        self.release_api_base = raw_api_base
        self._allow_loopback_release_api = is_loopback_api

        raw_gh_token = (
            release_github_token.strip()
            if release_github_token is not None
            else os.environ.get("VPSAGENT_RELEASE_GITHUB_TOKEN", "").strip()
        )
        self.release_github_token: str | None = raw_gh_token or None
        self.runtime_token = cleaned_token
        self.allow_unauthenticated = allow_unauthenticated
        self.enable_host_admin = bool(enable_host_admin)
        self.status_deadline_s = max(0.2, float(status_deadline_s))
        self.health_interval_s = max(0.2, float(health_interval_s))
        self.health_retries = max(1, int(health_retries))
        self.dns_resolver = dns_resolver
        self.tls_checker = tls_checker or default_tls_checker
        if allowed_file_roots is not None:
            raw_roots = allowed_file_roots
        else:
            env_roots = os.environ.get("VPSAGENT_ALLOWED_FILE_ROOTS", "").strip()
            raw_roots = (
                [p.strip() for p in env_roots.split(":") if p.strip()]
                if env_roots
                else [apps_root, "/srv", "/opt/apps", "/tmp/vpsagent-work"]
            )
        self.allowed_file_roots: list[str] = [
            os.path.realpath(r) for r in raw_roots if os.path.isabs(r)
        ]
        self._locks_guard = threading.Lock()
        self._slug_locks: dict[str, _SlugLockEntry] = {}
        # Sleeping apps whose database runs for a moment, only to be copied.
        self._databases_up_for_backup: set[str] = set()
        # How often that happened, to notice one that began and ended during a look at Docker.
        self._database_backup_starts: dict[str, int] = {}
        self._caddy_lock = threading.Lock()
        self._caddy_passwords_synced = False
        # Next to apps.d, which Caddy's container can read, but not inside it.
        self.app_passwords_dir = os.path.join(
            os.path.dirname(os.path.abspath(caddy_apps_dir)), "app-passwords"
        )
        self._address_check_lock = threading.Lock()
        self.address_resolver: DnsResolver = default_dns_resolver
        self.address_probe: Callable[..., dict[str, Any]] = _https_probe
        self._host_health_lock = threading.Lock()
        self._host_health: dict[str, dict[str, Any]] = {}
        self._health_stop_event = threading.Event()
        self._health_thread: threading.Thread | None = None
        self._update_lock = threading.Lock()
        self._update_status_file = os.path.join(
            self.vpsagent_root, "run", "update-status.json"
        )
        self._update_state: dict[str, Any] = self._load_persisted_update_state()
        self._telemetry_collector = HostTelemetryCollector()
        self._process_tracker = ProcessCpuTracker()
        self._perf_lock = threading.Lock()
        self._perf_cache: tuple[float, dict[str, Any]] | None = None
        self._perf_cache_ttl_s = 5.0
        # Last (container, whole server) CPU time by container id. Protected by _perf_lock.
        self._container_cpu: dict[str, tuple[int, int]] = {}
        self._buildx_lock = threading.Lock()
        self._has_buildx_cache: bool | None = None
        self._build_resource_limits_cache: bool | None = None
        self._gpu_lock = threading.Lock()
        self._gpu_cache: tuple[float, dict[str, Any], str | None] | None = None
        self._default_runtime_cache: tuple[float, str | None] | None = None
        self._heavy_jobs_lock = threading.Lock()
        self._active_heavy_jobs: dict[tuple[str, str | None], int] = {}
        self._task_slots = threading.BoundedSemaphore(MAX_TASKS_AT_ONCE)
        self._screen_slots = threading.BoundedSemaphore(MAX_SCREEN_VIEWERS)
        self.big_backups = BigBackups(self)
        # Quick questions to this host and its Docker.
        self._io_pool = ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="vpsagent-io"
        )
        # Work that can wait for the network, Git or an image, so it never holds up the above.
        self._net_pool = ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="vpsagent-net"
        )
        self._sweep_pool = ThreadPoolExecutor(
            max_workers=4, thread_name_prefix="vpsagent-sweep"
        )

    def _read_app_probe_config(self, app_dir: str, slug: str) -> dict[str, Any] | None:
        probe_file = os.path.join(app_dir, "probe.json")
        if not os.path.lexists(probe_file):
            return None
        try:
            raw_text = _read_regular_file_nofollow(
                probe_file, MAX_PROBE_CONFIG_BYTES, f'probe.json for "{slug}"'
            )
            data = json.loads(raw_text)
            if not isinstance(data, dict):
                return None
            probe_http = data.get("probeHttp")
            if not isinstance(probe_http, bool):
                return None
            internal_port = validate_port(data.get("internalPort"))
            probe_path = validate_probe_path(data.get("probePath"))
            return {
                "probeHttp": probe_http,
                "internalPort": internal_port,
                "probePath": probe_path,
            }
        except (BridgeRequestError, json.JSONDecodeError, ValueError, TypeError):
            return None

    def _clear_host_health(self, slug: str) -> None:
        with self._host_health_lock:
            self._host_health.pop(slug, None)

    def _get_host_health(self, slug: str) -> dict[str, Any] | None:
        with self._host_health_lock:
            entry = self._host_health.get(slug)
            return dict(entry) if entry is not None else None

    def _resolve_overall_status(self, slug: str, docker_status: str) -> str:
        """
        Single source of truth for overall app status shared by the Apps list
        (`/v1/apps/statuses`), lifecycle status, and Safety Check (`/v1/apps/inspect`).
        """
        if docker_status == "running":
            app_dir = resolve_scoped_app_dir(
                self.apps_root, slug, require_exists=False
            )
            probe_cfg = (
                self._read_app_probe_config(app_dir, slug)
                if os.path.isdir(app_dir)
                else None
            )
            if probe_cfg is not None and not probe_cfg["probeHttp"]:
                self._clear_host_health(slug)
                return docker_status
            host_health = self._get_host_health(slug)
            if host_health is not None and host_health.get("status") == "unhealthy":
                return "error"
        return docker_status

    def _record_host_health(
        self, slug: str, probe_path: str, probe_result: dict[str, Any]
    ) -> dict[str, Any]:
        code = probe_result.get("statusCode")
        is_ok = bool(probe_result.get("ok")) or (
            isinstance(code, int) and 100 <= code < 500
        )
        now = time.time()
        with self._host_health_lock:
            prev = self._host_health.get(slug) or {}
            if is_ok:
                entry = {
                    "status": "healthy",
                    "consecutiveFailures": 0,
                    "lastCheckedAt": now,
                    "lastOutput": redact_secrets(
                        f"Host HTTP probe GET {probe_path} -> {code}"
                    )[:300],
                }
            else:
                failures = int(prev.get("consecutiveFailures", 0)) + 1
                detail = probe_result.get("error") or f"HTTP {code}"
                prev_status = str(prev.get("status") or "starting")
                new_status = (
                    "unhealthy" if failures >= self.health_retries else prev_status
                )
                entry = {
                    "status": new_status,
                    "consecutiveFailures": failures,
                    "lastCheckedAt": now,
                    "lastOutput": redact_secrets(
                        f"Host HTTP probe GET {probe_path} failed "
                        f"({failures}/{self.health_retries}): {detail}"
                    )[:300],
                }
            self._host_health[slug] = entry
            return dict(entry)

    def run_recurring_health_check_once(self, slug: str) -> dict[str, Any] | None:
        """
        Runs one host-side HTTP health probe for an app configured via `probe.json`.
        Works identically for minimal/distroless/scratch images with no in-container tools.
        """
        safe_slug = validate_slug(slug)
        app_dir = resolve_scoped_app_dir(self.apps_root, safe_slug, require_exists=False)
        if not os.path.isdir(app_dir):
            self._clear_host_health(safe_slug)
            return None
        cfg = self._read_app_probe_config(app_dir, safe_slug)
        if cfg is None or not cfg["probeHttp"]:
            self._clear_host_health(safe_slug)
            return None

        inspected = self.inspect_workload(
            {
                "slug": safe_slug,
                "probeHttp": True,
                "internalPort": cfg["internalPort"],
                "probePath": cfg["probePath"],
            },
            timeout_budget_s=min(10.0, self.status_deadline_s),
            _apply_host_health=False,
            _skip_caddy=True,
        )
        containers = inspected.get("containers") or []
        primary = self._select_primary_container(safe_slug, containers)
        if primary is None or not primary.get("running"):
            self._clear_host_health(safe_slug)
            return None

        probe_result = inspected.get("httpProbe") or {
            "attempted": False,
            "ok": False,
            "statusCode": None,
            "error": "No HTTP probe result.",
        }
        return self._record_host_health(safe_slug, cfg["probePath"], probe_result)

    @staticmethod
    def _extract_ip_from_networks(
        networks_map: dict[str, Any], expected_net: str
    ) -> str | None:
        preferred_net = networks_map.get(expected_net)
        if isinstance(preferred_net, dict):
            candidate_ip = str(preferred_net.get("IPAddress") or "").strip()
            if candidate_ip:
                return candidate_ip
        for net_entry in networks_map.values():
            if isinstance(net_entry, dict):
                candidate_ip = str(net_entry.get("IPAddress") or "").strip()
                if candidate_ip:
                    return candidate_ip
        return None

    def _fallback_recurring_health_sweep(
        self, slugs: list[str]
    ) -> dict[str, dict[str, Any]]:
        results: dict[str, dict[str, Any]] = {}
        if not slugs:
            return results
        if len(slugs) == 1:
            try:
                res = self.run_recurring_health_check_once(slugs[0])
                if res is not None:
                    results[slugs[0]] = res
            except (BridgeRequestError, OSError):
                pass
            return results

        def _probe_one(slug_name: str) -> tuple[str, dict[str, Any] | None]:
            try:
                return slug_name, self.run_recurring_health_check_once(slug_name)
            except (BridgeRequestError, OSError):
                return slug_name, None

        futures = [self._sweep_pool.submit(_probe_one, s) for s in slugs]
        for fut in futures:
            slug_name, res = fut.result()
            if res is not None:
                results[slug_name] = res
        return results

    def run_recurring_health_sweep(self) -> dict[str, dict[str, Any]]:
        results: dict[str, dict[str, Any]] = {}
        if not os.path.isdir(self.apps_root):
            with self._host_health_lock:
                self._host_health.clear()
            return results
        try:
            entries = sorted(os.listdir(self.apps_root))
        except OSError:
            return results

        present_slugs: set[str] = set()
        targets: dict[str, dict[str, Any]] = {}
        for name in entries:
            if not SLUG_PATTERN.match(name):
                continue
            app_dir = os.path.join(self.apps_root, name)
            if os.path.islink(app_dir) or not os.path.isdir(app_dir):
                continue
            present_slugs.add(name)
            if not os.path.lexists(os.path.join(app_dir, "probe.json")):
                self._clear_host_health(name)
                continue
            cfg = self._read_app_probe_config(app_dir, name)
            if cfg is None or not cfg["probeHttp"]:
                self._clear_host_health(name)
                continue
            targets[name] = cfg

        with self._host_health_lock:
            for stale_slug in [
                k for k in self._host_health if k not in present_slugs
            ]:
                self._host_health.pop(stale_slug, None)

        if not targets:
            return results

        timeout = min(20.0, self.status_deadline_s)
        backup_marks = {slug: self._database_backup_mark(slug) for slug in targets}
        try:
            listed = self._ask_docker_socket(
                lambda docker: docker.list_containers(
                    label=COMPOSE_PROJECT_LABEL, deadline=time.monotonic() + timeout
                )
            )
        except BridgeRequestError:
            return results

        running_by_project: dict[str, list[tuple[str, list[str]]]] = {}
        if listed is not None:
            for item in listed:
                if item.get("State") == "running":
                    running_by_project.setdefault(
                        _docker_label(item, COMPOSE_PROJECT_LABEL), []
                    ).append((item["Id"], _docker_names(item)))
        else:
            try:
                ps_proc = self._run_docker(
                    [
                        "ps",
                        "--filter",
                        "status=running",
                        "--filter",
                        "label=com.docker.compose.project",
                        "--format",
                        '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.Names}}',
                    ],
                    timeout=timeout,
                    check=False,
                )
            except BridgeRequestError:
                return results

            if ps_proc.returncode != 0:
                return results

            ps_lines = [ln for ln in (ps_proc.stdout or "").splitlines() if ln.strip()]
            if ps_lines and not any("\t" in ln for ln in ps_lines):
                return self._fallback_recurring_health_sweep(list(targets.keys()))

            for line in ps_lines:
                parts = line.split("\t")
                if len(parts) < 2:
                    continue
                cid = parts[0].strip()
                proj = parts[1].strip()
                raw_names = parts[2].strip() if len(parts) > 2 else ""
                names = [n.strip().lstrip("/") for n in raw_names.split(",") if n.strip()]
                if proj and (cid or names):
                    running_by_project.setdefault(proj, []).append((cid, names))

        running_targets: list[str] = []
        inspect_ids: list[str] = []
        seen_inspect_ids: set[str] = set()
        name_to_slug: dict[str, str] = {}

        for slug in targets:
            proj = f"vpsagent-{slug}"
            proj_containers = running_by_project.get(proj)
            # A database that only runs to be copied is not the app, which sleeps.
            if not proj_containers or self._database_was_up_for_backup(slug, backup_marks[slug]):
                self._clear_host_health(slug)
                continue
            running_targets.append(slug)
            primary_name = f"vpsagent-app-{slug}"
            name_to_slug.setdefault(primary_name, slug)
            chosen_pairs = [
                (cid, names)
                for cid, names in proj_containers
                if primary_name in names
            ] or proj_containers[:4]
            for cid, names in chosen_pairs:
                ref = cid or (names[0] if names else "")
                if ref and ref not in seen_inspect_ids:
                    seen_inspect_ids.add(ref)
                    inspect_ids.append(ref)
                for cname in names:
                    name_to_slug[cname] = slug
                if cid:
                    name_to_slug[cid] = slug

        if not running_targets:
            return results

        def _inspect_directly(docker: DockerSocketClient) -> list[tuple[str, Any]]:
            deadline = time.monotonic() + timeout
            found = [docker.inspect_container(ref, deadline=deadline) for ref in inspect_ids]
            return [
                (
                    str(item.get("Name") or ""),
                    (item.get("NetworkSettings") or {}).get("Networks"),
                )
                for item in found
                if item is not None
            ]

        inspect_failed = False
        try:
            # Only ids from the direct list: a mix could mean two different Dockers.
            networks_by_name = (
                self._ask_docker_socket(_inspect_directly) if listed is not None else None
            )
            if networks_by_name is None:
                inspect_proc = self._run_docker(
                    [
                        "inspect",
                        "--format",
                        "{{.Name}}\t{{json .NetworkSettings.Networks}}",
                        *inspect_ids,
                    ],
                    timeout=timeout,
                    check=False,
                )
                inspect_failed = inspect_proc.returncode != 0
                raw_inspect = (inspect_proc.stdout or "").strip()
                if raw_inspect.startswith("["):
                    return self._fallback_recurring_health_sweep(running_targets)
                networks_by_name = []
                for line in raw_inspect.splitlines():
                    raw_cname, has_tab, raw_nets = line.partition("\t")
                    if not has_tab:
                        continue
                    try:
                        networks_by_name.append((raw_cname, json.loads(raw_nets.strip())))
                    except json.JSONDecodeError:
                        continue
        except BridgeRequestError:
            return results

        slug_ips: dict[str, str] = {}
        parsed_any_line = False
        for raw_cname, nets_obj in networks_by_name:
            matched_slug = name_to_slug.get(raw_cname.strip().lstrip("/"))
            if matched_slug is None or not isinstance(nets_obj, dict):
                continue
            parsed_any_line = True
            if matched_slug not in slug_ips:
                ip = self._extract_ip_from_networks(
                    nets_obj, f"vpsagent-{matched_slug}_app_net"
                )
                if ip:
                    slug_ips[matched_slug] = ip

        if not parsed_any_line:
            if inspect_failed:
                return self._fallback_recurring_health_sweep(running_targets)
            for slug in running_targets:
                self._clear_host_health(slug)
            return results

        probe_timeout = min(DEFAULT_PROBE_TIMEOUT_S, min(10.0, self.status_deadline_s))
        probe_items: list[tuple[str, str, dict[str, Any]]] = []
        for slug in running_targets:
            ip = slug_ips.get(slug)
            if not ip:
                self._clear_host_health(slug)
                continue
            probe_items.append((slug, ip, targets[slug]))

        if not probe_items:
            return results

        def _do_probe(
            item: tuple[str, str, dict[str, Any]],
        ) -> tuple[str, dict[str, Any] | None]:
            slug_name, ip_addr, cfg = item
            try:
                probe_res = _probe_container_http(
                    ip_addr,
                    cfg["internalPort"],
                    cfg["probePath"],
                    timeout_s=probe_timeout,
                )
                recorded = self._record_host_health(
                    slug_name, cfg["probePath"], probe_res
                )
                return slug_name, recorded
            except (BridgeRequestError, OSError):
                return slug_name, None

        if len(probe_items) == 1:
            slug_name, res = _do_probe(probe_items[0])
            if res is not None:
                results[slug_name] = res
            return results

        futures = [self._sweep_pool.submit(_do_probe, item) for item in probe_items]
        for fut in futures:
            slug_name, res = fut.result()
            if res is not None:
                results[slug_name] = res
        return results

    def start_health_monitor(self) -> None:
        if self._health_thread is not None and self._health_thread.is_alive():
            return
        self._health_stop_event.clear()

        def _loop() -> None:
            while not self._health_stop_event.wait(self.health_interval_s):
                try:
                    self.run_recurring_health_sweep()
                except Exception:
                    continue

        self._health_thread = threading.Thread(
            target=_loop, name="vpsagent-host-health-monitor", daemon=True
        )
        self._health_thread.start()

    def stop_health_monitor(self) -> None:
        self._health_stop_event.set()
        if self._health_thread is not None and self._health_thread.is_alive():
            self._health_thread.join(timeout=2.0)
        self._health_thread = None
        self._sweep_pool.shutdown(wait=True)
        self._io_pool.shutdown(wait=True)
        self._net_pool.shutdown(wait=True)

    def close(self) -> None:
        self.stop_health_monitor()

    @contextmanager
    def _lock_for(self, slug: str) -> Iterator[None]:
        with self._locks_guard:
            entry = self._slug_locks.get(slug)
            if entry is None:
                entry = _SlugLockEntry()
                self._slug_locks[slug] = entry
            entry.refs += 1
        try:
            entry.lock.acquire()
            try:
                yield
            finally:
                entry.lock.release()
        finally:
            with self._locks_guard:
                entry.refs -= 1
                if entry.refs == 0:
                    self._slug_locks.pop(slug, None)

    @contextmanager
    def _validated_compose_context(
        self,
        app_dir: str,
        slug: str,
        *,
        prepare_volumes: bool = False,
        recursive_chown: bool = True,
        require_gpu_if_requested: bool = False,
    ) -> Iterator[tuple[str, str]]:
        """
        Reads `.env` and `docker-compose.yml` with O_NOFOLLOW, structurally
        validates every field, resolves only allowlisted interpolation variables,
        and writes canonical validated copies into a root-owned 0700 temporary
        directory. The container env file is named `app.env` (never `.env`) and
        Docker Compose uses `tmp_dir` as `--project-directory` with NO `--env-file`
        so Compose can never implicitly rediscover or interpolate app secrets.
        """
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        compose_text = _read_regular_file_nofollow(
            compose_path, MAX_COMPOSE_BYTES, f'docker-compose.yml for "{slug}"'
        )
        env_path = os.path.join(app_dir, ".env")
        env_text: str | None = None
        env_map: dict[str, str] = {}
        if os.path.lexists(env_path):
            env_text = _read_regular_file_nofollow(
                env_path, MAX_ENV_BYTES, f'.env for "{slug}"'
            )
            env_map = parse_and_validate_env_file(env_text, slug)

        default_docker_runtime = self._default_docker_runtime()

        tmp_dir = tempfile.mkdtemp(prefix=f"vpsagent-{slug}-")
        os.chmod(tmp_dir, 0o700)
        try:
            rendered_doc = validate_and_render_compose(
                compose_text,
                slug,
                app_dir,
                env_map,
                None,
                prepare_volumes=prepare_volumes,
                recursive_chown=recursive_chown,
                default_docker_runtime=default_docker_runtime,
            )
            app_svc = rendered_doc.get("services", {}).get("app")
            requests_gpu = (
                isinstance(app_svc, dict)
                and app_svc.get("runtime") == ALLOWED_GPU_RUNTIME
            )
            if requests_gpu and require_gpu_if_requested:
                gpu_support, _ = self.host_gpu_support()
                if not gpu_support.get("available"):
                    gpu_support, _ = self.host_gpu_support(force_refresh=True)
                if not gpu_support.get("available"):
                    raise BridgeRequestError(
                        400,
                        str(
                            gpu_support.get("reason")
                            or "NVIDIA GPU access is not available on this server."
                        ),
                    )
            tmp_compose_path = os.path.join(tmp_dir, "docker-compose.json")
            with open(tmp_compose_path, "w", encoding="utf-8") as fh:
                json.dump(rendered_doc, fh, separators=(",", ":"))
            os.chmod(tmp_compose_path, 0o600)
            yield tmp_compose_path, tmp_dir
        finally:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    def _run_cmd(
        self,
        cmd: list[str],
        *,
        label: str,
        timeout: float = 120,
        check: bool = True,
        cwd: str | None = None,
        extra_env: dict[str, str] | None = None,
        stdin_text: str | None = None,
    ) -> subprocess.CompletedProcess[str]:
        try:
            proc = subprocess.run(
                cmd,
                input=stdin_text,
                cwd=cwd,
                shell=False,
                env=_sanitized_subprocess_env(extra_env),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"{label} CLI binary not found ({cmd[0]})."
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise BridgeRequestError(
                504, f"{label} command timed out after {format_seconds(timeout)}."
            ) from exc

        if check and proc.returncode != 0:
            detail = (
                proc.stderr or proc.stdout or f"exit code {proc.returncode}"
            ).strip()
            detail = redact_secrets(detail)
            if label == "Docker":
                detail = explain_wrong_chip(detail)
            raise BridgeRequestError(502, detail)
        return proc

    def _host_has_buildx(self) -> bool:
        """Check once whether host Docker has Buildx so BuildKit is only forced when supported."""
        with self._buildx_lock:
            cached = self._has_buildx_cache
        if cached is not None:
            return cached
        has_buildx = False
        try:
            proc = subprocess.run(
                [self.docker_bin, "buildx", "version"],
                shell=False,
                env=_sanitized_subprocess_env(),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            has_buildx = proc.returncode == 0
        except (OSError, subprocess.SubprocessError):
            has_buildx = False
        with self._buildx_lock:
            if self._has_buildx_cache is None:
                self._has_buildx_cache = has_buildx
            return self._has_buildx_cache

    def _build_resource_limits_supported(self) -> bool:
        """Return True when classic Docker builder (DOCKER_BUILDKIT=0) supports --memory/--cpu-quota.

        Buildx (DOCKER_BUILDKIT=1) accepts legacy --memory/--cpu-quota flags on the
        default docker driver for CLI compatibility but ignores them during builds.
        When bounded resource limits are requested for a Git build, we invoke Docker
        with DOCKER_BUILDKIT=0 so the daemon's classic builder actually enforces the
        cgroup memory and CPU quota limits even on standard Buildx installations.
        """
        with self._buildx_lock:
            cached = self._build_resource_limits_cache
        if cached is not None:
            return cached

        supported = False
        try:
            env = _sanitized_subprocess_env()
            env["DOCKER_BUILDKIT"] = "0"
            proc = subprocess.run(
                [self.docker_bin, "build", "--help"],
                shell=False,
                env=env,
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=10,
                check=False,
            )
            help_out = (proc.stdout or "") + "\n" + (proc.stderr or "")
            supported = (
                proc.returncode == 0
                and "--memory" in help_out
                and "--cpu-quota" in help_out
            )
        except (OSError, subprocess.SubprocessError):
            supported = False

        with self._buildx_lock:
            if self._build_resource_limits_cache is None:
                self._build_resource_limits_cache = supported
            return self._build_resource_limits_cache

    def _run_docker(
        self,
        args: list[str],
        *,
        timeout: float = 120,
        check: bool = True,
        cwd: str | None = None,
        force_classic_builder: bool = False,
    ) -> subprocess.CompletedProcess[str]:
        is_build_cmd = bool(
            args
            and (
                args[0] == "build"
                or (
                    args[0] == "compose"
                    and any(a in ("build", "--build") for a in args)
                )
            )
        )
        if is_build_cmd and force_classic_builder:
            extra_env: dict[str, str] | None = {
                "DOCKER_BUILDKIT": "0",
                "COMPOSE_DOCKER_CLI_BUILD": "0",
            }
        elif is_build_cmd and self._host_has_buildx():
            extra_env = {"DOCKER_BUILDKIT": "1", "COMPOSE_DOCKER_CLI_BUILD": "1"}
        else:
            extra_env = None
        return self._run_cmd(
            [self.docker_bin, *args],
            label="Docker",
            timeout=timeout,
            check=check,
            cwd=cwd,
            extra_env=extra_env,
        )

    def _run_git(
        self,
        args: list[str],
        *,
        timeout: float = 120,
        check: bool = True,
        cwd: str | None = None,
        extra_env: dict[str, str] | None = None,
        secret_values: list[str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        env = {
            "GIT_TERMINAL_PROMPT": "0",
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_ALLOW_PROTOCOL": "https",
        }
        if extra_env:
            env.update(extra_env)
        try:
            return self._run_cmd(
                [self.git_bin, *args],
                label="Git",
                timeout=timeout,
                check=check,
                cwd=cwd,
                extra_env=env,
            )
        except BridgeRequestError as exc:
            raise BridgeRequestError(
                exc.status_code,
                _scrub_secret_values(str(exc), secret_values),
            ) from exc

    def _compose_down_by_project(self, slug: str) -> None:
        with tempfile.TemporaryDirectory(
            prefix=f"vpsagent-down-{slug}-"
        ) as empty_cwd:
            self._run_docker(
                ["compose", "-p", f"vpsagent-{slug}", "down", "--remove-orphans"],
                timeout=60,
                check=True,
                cwd=empty_cwd,
            )

    def _compose_cmd_base(
        self, slug: str, project_dir: str, compose_path: str
    ) -> list[str]:
        return [
            "compose",
            "-p",
            f"vpsagent-{slug}",
            "--project-directory",
            project_dir,
            "-f",
            compose_path,
        ]

    def _compose_status(
        self, slug: str, project_dir: str, compose_path: str
    ) -> str:
        proc = self._run_docker(
            [
                *self._compose_cmd_base(slug, project_dir, compose_path),
                "ps",
                "-a",
                "--format",
                "json",
            ],
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            return "error"
        return derive_app_status(parse_compose_ps_output(proc.stdout))

    def _main_app_running(
        self, slug: str, project_dir: str, compose_path: str
    ) -> bool:
        proc = self._run_docker(
            [
                *self._compose_cmd_base(slug, project_dir, compose_path),
                "ps",
                "-a",
                "--format",
                "json",
            ],
            timeout=20,
            check=False,
        )
        if proc.returncode != 0:
            return False
        containers = parse_compose_ps_output(proc.stdout)
        if derive_app_status(containers) != "running":
            return False
        if any(c.get("Service") is not None for c in containers):
            app_containers = [
                c for c in containers
                if str(c.get("Service", "")).strip().lower() == "app"
            ]
            if not app_containers:
                return False
            return any(
                str(c.get("State", "")).strip().lower() == "running"
                and str(c.get("Health", "")).strip().lower() != "unhealthy"
                for c in app_containers
            )
        return all(
            str(c.get("State", "")).strip().lower() == "running"
            and str(c.get("Health", "")).strip().lower() != "unhealthy"
            for c in containers
        )
