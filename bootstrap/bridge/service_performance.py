class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def _enter_heavy_job(self, action: str, slug: str | None) -> None:
        key = (action, slug)
        with self._heavy_jobs_lock:
            self._active_heavy_jobs[key] = self._active_heavy_jobs.get(key, 0) + 1

    def _exit_heavy_job(self, action: str, slug: str | None) -> None:
        key = (action, slug)
        with self._heavy_jobs_lock:
            remaining = self._active_heavy_jobs.get(key, 1) - 1
            if remaining <= 0:
                self._active_heavy_jobs.pop(key, None)
            else:
                self._active_heavy_jobs[key] = remaining

    @contextmanager
    def _track_heavy_job(self, action: str, slug: str | None) -> Any:
        self._enter_heavy_job(action, slug)
        try:
            yield
        finally:
            self._exit_heavy_job(action, slug)

    def _read_docker_info(self) -> dict[str, Any] | None:
        info = self._ask_docker_socket(
            lambda docker: docker.info(deadline=time.monotonic() + 5.0)
        )
        if isinstance(info, dict):
            return info
        try:
            proc = self._run_docker(
                ["info", "--format", "{{json .}}"], timeout=5, check=False
            )
        except BridgeRequestError:
            return None
        if proc.returncode != 0 or not proc.stdout.strip():
            return None
        try:
            parsed = json.loads(proc.stdout)
            return parsed if isinstance(parsed, dict) else None
        except ValueError:
            return None

    def _probe_nvidia_smi(self) -> tuple[bool, list[dict[str, Any]], str | None]:
        smi_path = (
            self.nvidia_smi_bin
            if os.path.sep in self.nvidia_smi_bin
            else shutil.which(self.nvidia_smi_bin)
        )
        if not smi_path or not os.path.isfile(smi_path) or not os.access(smi_path, os.X_OK):
            return False, [], None
        try:
            proc = subprocess.run(
                [
                    smi_path,
                    "--query-gpu=name,memory.total",
                    "--format=csv,noheader,nounits",
                ],
                shell=False,
                env=_sanitized_subprocess_env(),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=5,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return False, [], redact_secrets(str(exc))[:240]
        if proc.returncode != 0:
            err = redact_secrets((proc.stderr or proc.stdout or "").strip())[:240]
            return False, [], err or f"nvidia-smi exited with code {proc.returncode}"
        devices: list[dict[str, Any]] = []
        for raw_line in proc.stdout.splitlines():
            line = raw_line.strip()
            if not line:
                continue
            if "," in line:
                name_part, mem_part = line.rsplit(",", 1)
                name = name_part.strip()[:200]
                mem_clean = mem_part.strip()
                try:
                    memory_mb: int | None = max(0, int(float(mem_clean)))
                except ValueError:
                    memory_mb = None
            else:
                name = line[:200]
                memory_mb = None
            if name:
                devices.append({"name": name, "memoryMb": memory_mb})
        if not devices:
            return False, [], "No NVIDIA GPUs were reported by nvidia-smi."
        return True, devices, None

    def _default_docker_runtime(self, *, force_refresh: bool = False) -> str | None:
        now = time.monotonic()
        if not force_refresh:
            with self._gpu_lock:
                cached_gpu = self._gpu_cache
                cached_rt = self._default_runtime_cache
            if cached_gpu is not None and (now - cached_gpu[0]) < GPU_PROBE_CACHE_TTL_S:
                return cached_gpu[2]
            if cached_rt is not None and (now - cached_rt[0]) < GPU_PROBE_CACHE_TTL_S:
                return cached_rt[1]
        docker_info = self._read_docker_info()
        default_runtime = (
            str(docker_info.get("DefaultRuntime") or "").strip()
            if isinstance(docker_info, dict)
            else ""
        ) or None
        with self._gpu_lock:
            self._default_runtime_cache = (time.monotonic(), default_runtime)
        return default_runtime

    def host_gpu_support(
        self, *, force_refresh: bool = False
    ) -> tuple[dict[str, Any], str | None]:
        now = time.monotonic()
        if not force_refresh:
            with self._gpu_lock:
                cached = self._gpu_cache
            if cached is not None and (now - cached[0]) < GPU_PROBE_CACHE_TTL_S:
                return dict(cached[1]), cached[2]

        docker_info = self._read_docker_info()
        runtimes_raw = (
            docker_info.get("Runtimes") if isinstance(docker_info, dict) else None
        )
        runtime_names = (
            {str(k).strip().lower() for k in runtimes_raw.keys()}
            if isinstance(runtimes_raw, dict)
            else set()
        )
        toolkit_configured = ALLOWED_GPU_RUNTIME in runtime_names
        default_runtime = (
            str(docker_info.get("DefaultRuntime") or "").strip()
            if isinstance(docker_info, dict)
            else ""
        ) or None

        driver_present, devices, smi_error = self._probe_nvidia_smi()
        available = bool(driver_present and toolkit_configured and devices)
        reason: str | None = None
        if not available:
            if driver_present and not toolkit_configured:
                first_name = devices[0]["name"] if devices else "NVIDIA GPU"
                reason = (
                    f"Found {first_name} on this server, but the NVIDIA Container Toolkit "
                    "is not configured for Docker yet. Install nvidia-container-toolkit, "
                    "run 'sudo nvidia-ctk runtime configure --runtime=docker', and restart Docker."
                )
            elif toolkit_configured and not driver_present:
                suffix = f" ({smi_error})" if smi_error else ""
                reason = (
                    "Docker has the NVIDIA runtime, but no working NVIDIA GPU was found on this server. "
                    f"Check that the NVIDIA driver is installed and 'nvidia-smi' works on the host{suffix}."
                )
            else:
                reason = (
                    "This server does not have a usable NVIDIA GPU or the NVIDIA Container Toolkit installed."
                )

        support = {
            "available": available,
            "provider": "nvidia" if (driver_present or toolkit_configured) else None,
            "driverPresent": driver_present,
            "toolkitConfigured": toolkit_configured,
            "devices": devices,
            "reason": reason,
        }
        with self._gpu_lock:
            ts = time.monotonic()
            self._gpu_cache = (ts, support, default_runtime)
            self._default_runtime_cache = (ts, default_runtime)
        return dict(support), default_runtime

    def host_stats(self) -> dict[str, Any]:
        stats = self._telemetry_collector.collect("/")
        tmp_dir = tempfile.gettempdir()
        role_paths: dict[str, str] = {
            "app_data": self.apps_root,
            "tmp": tmp_dir,
            "backup_staging": tmp_dir,
        }
        docker_root = _resolve_verified_docker_root()
        if docker_root is not None:
            role_paths["docker"] = docker_root
        stats["filesystems"] = collect_host_filesystems(role_paths)
        gpu_support, _ = self.host_gpu_support()
        stats["gpu"] = gpu_support
        stats["buildResourceLimitsSupported"] = self._build_resource_limits_supported()
        stats["restartRequired"] = os.path.exists(REBOOT_REQUIRED_FILE)
        with self._heavy_jobs_lock:
            stats["activeHeavyJobs"] = [
                {"action": action, "slug": slug}
                for (action, slug) in sorted(
                    self._active_heavy_jobs.keys(),
                    key=lambda item: (item[0], item[1] or ""),
                )
            ]
        return stats

    def _list_managed_slugs(self) -> set[str]:
        slugs: set[str] = set()
        try:
            for entry in os.listdir(self.apps_root):
                if not SLUG_PATTERN.match(entry):
                    continue
                compose_file = os.path.join(self.apps_root, entry, "docker-compose.yml")
                if os.path.isfile(compose_file) and not os.path.islink(compose_file):
                    slugs.add(entry)
        except OSError:
            pass
        return slugs

    def _parse_container_stats(
        self,
        ps_proc: subprocess.CompletedProcess[str] | None,
        stats_proc: subprocess.CompletedProcess[str] | None,
    ) -> tuple[list[dict[str, Any]], bool]:
        container_meta: dict[str, tuple[str, str]] = {}
        if ps_proc is not None and ps_proc.returncode == 0:
            for line in ps_proc.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) < 2:
                    continue
                cid = parts[0].strip()
                cname = parts[1].strip().lstrip("/")
                proj = parts[2].strip() if len(parts) > 2 else ""
                svc = parts[3].strip() if len(parts) > 3 else ""
                if cid:
                    container_meta[cid] = (proj, svc)
                    container_meta[cid[:12]] = (proj, svc)
                if cname:
                    container_meta[cname] = (proj, svc)

        if stats_proc is None or stats_proc.returncode != 0:
            return ([], False)
        managed_slugs = self._list_managed_slugs()
        return (
            parse_docker_stats_output(
                stats_proc.stdout,
                container_meta,
                managed_slugs=managed_slugs,
            ),
            True,
        )

    def _ask_docker_socket(self, ask: Callable[[DockerSocketClient], Any]) -> Any:
        """What `ask` returns, or None when the Docker CLI has to be used instead."""
        docker = self._docker_socket
        if docker is None or not docker.is_available():
            return None
        try:
            return ask(docker)
        except _DockerSocketError:
            return None

    def _container_stats_from_socket(self) -> list[dict[str, Any]] | None:
        """
        Usage of all running containers. CPU use is measured since the last time this was asked,
        so it is 0 for a container seen for the first time. None: ask the CLI instead.
        """
        deadline = time.monotonic() + 10

        def ask(docker: DockerSocketClient) -> list[dict[str, Any]]:
            containers = docker.list_containers(deadline=deadline)
            asked = [
                self._io_pool.submit(docker.container_stats, item["Id"], deadline=deadline)
                for item in containers
            ]
            managed_slugs = self._list_managed_slugs()
            cpu: dict[str, tuple[int, int]] = {}
            rows: list[dict[str, Any]] = []
            failure: Exception | None = None
            for container, future in zip(containers, asked, strict=True):
                try:
                    stats = future.result()
                except (_DockerSocketError, BridgeRequestError) as exc:
                    failure = exc
                    continue
                if stats is None:
                    continue  # It was removed in between.
                container_id = container["Id"]
                cpu[container_id] = docker_cpu_sample(stats)
                rows.append(
                    docker_stats_row(
                        container, stats, self._container_cpu.get(container_id), managed_slugs
                    )
                )
            if failure is not None and not rows:
                raise failure
            self._container_cpu = cpu
            rows.sort(key=lambda r: (r["cpuPercent"], r["memoryUsedMb"]), reverse=True)
            return rows

        return self._ask_docker_socket(ask)

    def _container_stats_from_cli(self) -> list[dict[str, Any]] | None:
        ps_fut = self._io_pool.submit(
            self._run_docker,
            [
                "ps",
                "--no-trunc",
                "--format",
                '{{.ID}}\t{{.Names}}\t{{.Label "com.docker.compose.project"}}\t{{.Label "com.docker.compose.service"}}',
            ],
            timeout=8,
            check=False,
        )
        dstats_fut = self._io_pool.submit(
            self._run_docker,
            ["stats", "--no-stream", "--format", "{{json .}}"],
            timeout=10,
            check=False,
        )
        containers, is_available = self._parse_container_stats(
            ps_fut.result(), dstats_fut.result()
        )
        return containers if is_available else None

    def _collect_top_processes(self) -> list[dict[str, Any]]:
        return self._process_tracker.collect(limit=12)

    def host_performance(self, force_refresh: bool = False) -> dict[str, Any]:
        """Collects rich host telemetry plus cached per-container stats and top host processes."""
        now = time.monotonic()
        with self._perf_lock:
            if (
                not force_refresh
                and self._perf_cache is not None
                and (now - self._perf_cache[0]) < self._perf_cache_ttl_s
            ):
                return self._perf_cache[1]

            stats_fut = self._io_pool.submit(self.host_stats)
            procs_fut = self._io_pool.submit(self._collect_top_processes)
            containers: list[dict[str, Any]] | None = None
            try:
                containers = self._container_stats_from_socket()
                if containers is None:
                    containers = self._container_stats_from_cli()
            except BridgeRequestError:
                pass
            stats = stats_fut.result()
            top_processes = procs_fut.result()

            result = {
                "metrics": stats["metrics"],
                "disk": stats["disk"],
                "filesystems": stats.get("filesystems", []),
                "gpu": stats.get("gpu"),
                "containers": containers or [],
                "topProcesses": top_processes,
                "dockerStatsAvailable": containers is not None,
                "collectedAt": datetime.now(timezone.utc).isoformat(),
            }
            self._perf_cache = (time.monotonic(), result)
            return result
