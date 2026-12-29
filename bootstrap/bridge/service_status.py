class RuntimeService:  # continued (build_bridge.py leaves this line out)
    @staticmethod
    def _parse_docker_ps_row(state_raw: str, status_raw: str) -> dict[str, Any]:
        state = state_raw.strip().lower()
        status_lower = status_raw.strip().lower()
        health = ""
        if "(unhealthy)" in status_lower:
            health = "unhealthy"
        elif "(healthy)" in status_lower:
            health = "healthy"
        elif "(health: starting)" in status_lower:
            health = "starting"
        exit_code = 0
        match = re.search(r"\bexited\s*\((-?\d+)\)", status_lower)
        if match:
            try:
                exit_code = int(match.group(1))
            except ValueError:
                exit_code = 0
        return {"State": state, "Health": health, "ExitCode": exit_code}

    def _single_status(self, slug: str) -> tuple[str, str]:
        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=False)
        compose_path = os.path.join(app_dir, "docker-compose.yml")
        if not os.path.exists(app_dir) or not os.path.lexists(compose_path):
            return slug, "stopped"
        try:
            with self._validated_compose_context(app_dir, slug) as (
                validated_compose,
                project_dir,
            ):
                status = self._compose_status(slug, project_dir, validated_compose)
                return slug, self._resolve_overall_status(slug, status)
        except BridgeRequestError:
            return slug, "error"

    def _list_container_states(self) -> list[tuple[str, str, str]] | None:
        """(Compose project, state, status text) of all containers, or None when Docker fails."""
        timeout = min(20.0, self.status_deadline_s)
        listed = self._ask_docker_socket(
            lambda docker: docker.list_containers(
                label=COMPOSE_PROJECT_LABEL,
                include_stopped=True,
                deadline=time.monotonic() + timeout,
            )
        )
        if listed is not None:
            return [
                (
                    _docker_label(item, COMPOSE_PROJECT_LABEL),
                    str(item.get("State") or ""),
                    str(item.get("Status") or ""),
                )
                for item in listed
            ]
        ps_proc = self._run_docker(
            [
                "ps",
                "-a",
                "--filter",
                "label=com.docker.compose.project",
                "--format",
                '{{.ID}}\t{{.Label "com.docker.compose.project"}}\t{{.State}}\t{{.Status}}',
            ],
            timeout=timeout,
            check=False,
        )
        if ps_proc.returncode != 0:
            return None
        rows: list[tuple[str, str, str]] = []
        for line in ps_proc.stdout.splitlines():
            parts = line.split("\t")
            if len(parts) >= 3:
                rows.append((parts[1].strip(), parts[2], parts[3] if len(parts) > 3 else ""))
        return rows

    def statuses(self, payload: dict[str, Any]) -> dict[str, Any]:
        raw_slugs = payload.get("slugs")
        if not isinstance(raw_slugs, list):
            raise BridgeRequestError(400, "Field 'slugs' must be an array.")
        if len(raw_slugs) > MAX_STATUS_SLUGS:
            raise BridgeRequestError(
                400, f"At most {MAX_STATUS_SLUGS} slugs may be queried at once."
            )

        validated_slugs = list(dict.fromkeys(validate_slug(item) for item in raw_slugs))
        if not validated_slugs:
            return {"statuses": {}}

        out: dict[str, str] = {}
        active_slugs: list[str] = []
        for slug in validated_slugs:
            try:
                app_dir = resolve_scoped_app_dir(
                    self.apps_root, slug, require_exists=False
                )
            except BridgeRequestError:
                out[slug] = "error"
                continue
            compose_path = os.path.join(app_dir, "docker-compose.yml")
            if not os.path.exists(app_dir) or not os.path.lexists(compose_path):
                out[slug] = "stopped"
                continue
            if os.path.islink(compose_path) or not os.path.isfile(compose_path):
                out[slug] = "error"
                continue
            if os.path.realpath(compose_path) != os.path.join(
                app_dir, "docker-compose.yml"
            ):
                out[slug] = "error"
                continue
            active_slugs.append(slug)

        if not active_slugs:
            return {"statuses": out}

        backup_marks = {slug: self._database_backup_mark(slug) for slug in active_slugs}
        rows = self._list_container_states()
        if rows is None:
            for slug in active_slugs:
                out[slug] = "error"
            return {"statuses": out}

        project_to_slug = {f"vpsagent-{slug}": slug for slug in active_slugs}
        grouped: dict[str, list[dict[str, Any]]] = {slug: [] for slug in active_slugs}
        for project, state_raw, status_raw in rows:
            matched_slug = project_to_slug.get(project)
            if matched_slug is not None:
                grouped[matched_slug].append(
                    self._parse_docker_ps_row(state_raw, status_raw)
                )

        for slug in active_slugs:
            if self._database_was_up_for_backup(slug, backup_marks[slug]):
                # Neither running nor stopped. No answer means "as before".
                continue
            raw_status = derive_app_status(grouped.get(slug, []))
            out[slug] = self._resolve_overall_status(slug, raw_status)
        return {"statuses": out}

    def _select_primary_container(
        self, slug: str, containers: list[dict[str, Any]]
    ) -> dict[str, Any] | None:
        primary_name = f"vpsagent-app-{slug}"
        exact = next(
            (
                c
                for c in containers
                if c.get("name") == primary_name
                and c.get("running")
                and c.get("ipAddress")
            ),
            None,
        )
        if exact is not None:
            return exact
        # Its database or cache must never answer for the app.
        companions = (f"{primary_name}-postgres", f"{primary_name}-redis")
        return next(
            (
                c
                for c in containers
                if c.get("running")
                and c.get("ipAddress")
                and c.get("name") not in companions
            ),
            None,
        )

    def _inspect_from_socket(
        self, slug: str, primary_name: str, deadline: float
    ) -> list[dict[str, Any]] | None:
        """The app's containers as `docker inspect` shows them. None: ask the CLI instead."""

        def ask(docker: DockerSocketClient) -> list[dict[str, Any]]:
            listed = docker.list_containers(
                label=f"{COMPOSE_PROJECT_LABEL}=vpsagent-{slug}",
                include_stopped=True,
                deadline=deadline,
            )
            wanted = [item["Id"] for item in listed[:4]] or [primary_name]
            found = [docker.inspect_container(ref, deadline=deadline) for ref in wanted]
            return [item for item in found if item is not None]

        return self._ask_docker_socket(ask)

    def _inspect_from_cli(
        self, slug: str, primary_name: str, deadline: float | None
    ) -> list[Any]:
        def _remaining_wait() -> float | None:
            if deadline is None:
                return None
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise BridgeRequestError(504, "Readiness timeout budget exhausted.")
            return rem

        def _run_docker_with_deadline(
            args: list[str], default_s: float = 15.0
        ) -> subprocess.CompletedProcess[str]:
            if deadline is not None:
                rem = deadline - time.monotonic()
                if rem <= 0:
                    raise BridgeRequestError(504, "Readiness timeout budget exhausted.")
                cmd_timeout = min(default_s, rem)
            else:
                cmd_timeout = default_s
            return self._run_docker(args, timeout=cmd_timeout, check=False)

        ps_fut = self._io_pool.submit(
            _run_docker_with_deadline,
            [
                "ps",
                "-a",
                "--filter",
                f"label=com.docker.compose.project=vpsagent-{slug}",
                "--format",
                "{{.ID}}",
            ],
        )
        primary_inspect_fut = self._io_pool.submit(
            _run_docker_with_deadline,
            ["inspect", primary_name],
        )
        try:
            ps_proc = ps_fut.result(timeout=_remaining_wait())
        except FuturesTimeoutError as exc:
            ps_fut.cancel()
            primary_inspect_fut.cancel()
            raise BridgeRequestError(504, "Readiness timeout budget exhausted.") from exc
        except Exception:
            primary_inspect_fut.cancel()
            raise

        listed_ids: list[str] = []
        if ps_proc.returncode == 0 and ps_proc.stdout.strip():
            seen_ids: set[str] = set()
            for raw_line in ps_proc.stdout.splitlines():
                cid = raw_line.strip()
                if cid and cid not in seen_ids:
                    seen_ids.add(cid)
                    listed_ids.append(cid)
                    if len(listed_ids) >= 4:
                        break

        inspect_proc: subprocess.CompletedProcess[str] | None = None
        if len(listed_ids) > 1:
            primary_inspect_fut.cancel()
        else:
            primary_inspect_proc: subprocess.CompletedProcess[str] | None = None
            try:
                primary_inspect_proc = primary_inspect_fut.result(
                    timeout=_remaining_wait()
                )
            except FuturesTimeoutError as exc:
                primary_inspect_fut.cancel()
                if not listed_ids or (
                    deadline is not None and deadline - time.monotonic() <= 0
                ):
                    raise BridgeRequestError(
                        504, "Readiness timeout budget exhausted."
                    ) from exc
            except BridgeRequestError:
                primary_inspect_fut.cancel()
                if not listed_ids or (
                    deadline is not None and deadline - time.monotonic() <= 0
                ):
                    raise
            except (OSError, subprocess.SubprocessError):
                primary_inspect_fut.cancel()
                if not listed_ids or (
                    deadline is not None and deadline - time.monotonic() <= 0
                ):
                    raise

            if (
                primary_inspect_proc is not None
                and primary_inspect_proc.returncode == 0
                and primary_inspect_proc.stdout.strip()
            ):
                try:
                    parsed_primary = json.loads(primary_inspect_proc.stdout)
                except json.JSONDecodeError:
                    parsed_primary = []
                if (
                    isinstance(parsed_primary, list)
                    and len(parsed_primary) == 1
                    and isinstance(parsed_primary[0], dict)
                ):
                    item_id = str(parsed_primary[0].get("Id") or "").strip()
                    item_name = str(parsed_primary[0].get("Name") or "").lstrip("/")
                    if listed_ids:
                        listed_id = listed_ids[0]
                        if (
                            item_id
                            and listed_id
                            and (
                                item_id.startswith(listed_id)
                                or listed_id.startswith(item_id)
                            )
                        ):
                            inspect_proc = primary_inspect_proc
                    elif item_name == primary_name:
                        inspect_proc = primary_inspect_proc
            elif (
                not listed_ids
                and primary_inspect_proc is not None
                and primary_inspect_proc.returncode != 0
            ):
                inspect_proc = primary_inspect_proc

        if inspect_proc is None:
            targets = listed_ids if listed_ids else [primary_name]
            inspect_proc = self._run_docker(
                ["inspect", *targets], timeout=min(15.0, _remaining_wait() or 15.0), check=False
            )
        if inspect_proc.returncode != 0:
            return []
        try:
            inspected_raw = json.loads(inspect_proc.stdout or "[]")
        except json.JSONDecodeError:
            return []
        return inspected_raw if isinstance(inspected_raw, list) else []

    def inspect_workload(
        self,
        payload: dict[str, Any],
        *,
        timeout_budget_s: float | None = None,
        _apply_host_health: bool = True,
        _skip_caddy: bool = False,
    ) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        raw_probe_http = payload.get("probeHttp", False)
        if not isinstance(raw_probe_http, bool):
            raise BridgeRequestError(400, "Field 'probeHttp' must be a boolean.")
        probe_http = raw_probe_http
        probe_path = validate_probe_path(payload.get("probePath"))
        raw_port = payload.get("internalPort")
        internal_port = 8080 if raw_port is None else validate_port(raw_port)

        deadline = (
            time.monotonic() + max(0.05, float(timeout_budget_s))
            if timeout_budget_s is not None
            else None
        )

        def _budget(default_s: float) -> float:
            if deadline is None:
                return default_s
            rem = deadline - time.monotonic()
            if rem <= 0:
                raise BridgeRequestError(504, "Readiness timeout budget exhausted.")
            return min(default_s, rem)

        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=False)
        workspace_exists = os.path.isdir(app_dir)
        compose_exists = os.path.lexists(os.path.join(app_dir, "docker-compose.yml"))

        caddy_route_configured = False
        caddy_domains: list[str] = []
        if not _skip_caddy:
            route_path = self._resolve_caddy_route_path(slug)
            caddy_route_configured = os.path.isfile(route_path)
            if caddy_route_configured:
                try:
                    route_text = _read_regular_file_nofollow(
                        route_path, MAX_BODY_BYTES, f'Caddy route for "{slug}"'
                    )
                    caddy_domains = sorted(_extract_domains_from_caddy_text(route_text))
                except BridgeRequestError:
                    caddy_domains = []

        primary_name = f"vpsagent-app-{slug}"

        backup_mark = self._database_backup_mark(slug)
        inspected_raw = self._inspect_from_socket(
            slug, primary_name, time.monotonic() + _budget(15.0)
        )
        if inspected_raw is None:
            inspected_raw = self._inspect_from_cli(slug, primary_name, deadline)
        containers: list[dict[str, Any]] = []
        expected_net = f"vpsagent-{slug}_app_net"

        for item in inspected_raw:
            if not isinstance(item, dict):
                continue
            state_obj = item.get("State")
            if not isinstance(state_obj, dict):
                state_obj = {}
            host_cfg = item.get("HostConfig")
            if not isinstance(host_cfg, dict):
                host_cfg = {}
            config_obj = item.get("Config")
            if not isinstance(config_obj, dict):
                config_obj = {}
            net_settings = item.get("NetworkSettings")
            if not isinstance(net_settings, dict):
                net_settings = {}
            networks_map = net_settings.get("Networks")
            if not isinstance(networks_map, dict):
                networks_map = {}

            networks = sorted(str(k) for k in networks_map.keys())
            ip_address = self._extract_ip_from_networks(
                networks_map, expected_net
            )

            cap_drop_raw = host_cfg.get("CapDrop")
            cap_drop_list = (
                [str(x).upper() for x in cap_drop_raw]
                if isinstance(cap_drop_raw, list)
                else []
            )
            cap_drop_all = "ALL" in cap_drop_list

            sec_opt_raw = host_cfg.get("SecurityOpt")
            sec_opt_list = (
                [str(x).lower() for x in sec_opt_raw]
                if isinstance(sec_opt_raw, list)
                else []
            )
            no_new_privileges = any(
                opt in ("no-new-privileges:true", "no-new-privileges=true")
                for opt in sec_opt_list
            )
            privileged = bool(host_cfg.get("Privileged", False))

            has_docker_socket_mount = False
            mounts = item.get("Mounts")
            if isinstance(mounts, list):
                for mount in mounts:
                    if isinstance(mount, dict):
                        src = str(mount.get("Source") or "")
                        dst = str(mount.get("Destination") or "")
                        if "docker.sock" in src or "docker.sock" in dst:
                            has_docker_socket_mount = True
                            break
            if not has_docker_socket_mount:
                binds = host_cfg.get("Binds")
                if isinstance(binds, list):
                    for bind in binds:
                        if "docker.sock" in str(bind):
                            has_docker_socket_mount = True
                            break

            mem_bytes = host_cfg.get("Memory")
            memory_limit_mb = (
                round(mem_bytes / (1024 * 1024))
                if isinstance(mem_bytes, (int, float))
                and not isinstance(mem_bytes, bool)
                and mem_bytes > 0
                else None
            )
            nano_cpus_raw = host_cfg.get("NanoCpus")
            nano_cpus = (
                int(nano_cpus_raw)
                if isinstance(nano_cpus_raw, (int, float))
                and not isinstance(nano_cpus_raw, bool)
                and nano_cpus_raw > 0
                else None
            )

            isolated_network_only = len(networks) > 0 and all(
                n == expected_net for n in networks
            )
            locked_compliant = (
                cap_drop_all
                and no_new_privileges
                and (not privileged)
                and (not has_docker_socket_mount)
                and (not bool(host_cfg.get("CapAdd")))
                and ((host_cfg.get("PidMode") or "") != "host")
                and ((host_cfg.get("IpcMode") or "") != "host")
                and isolated_network_only
            )

            health_obj = state_obj.get("Health")
            if not isinstance(health_obj, dict):
                health_obj = {}
            raw_health = str(health_obj.get("Status") or "none").strip().lower()
            health_status = (
                raw_health
                if raw_health in ("healthy", "unhealthy", "starting", "none")
                else "none"
            )
            health_log = health_obj.get("Log")
            last_health_output: str | None = None
            if (
                isinstance(health_log, list)
                and health_log
                and isinstance(health_log[-1], dict)
            ):
                raw_out = str(health_log[-1].get("Output") or "").strip()
                if raw_out:
                    last_health_output = redact_secrets(raw_out)[:300] or None

            raw_state = str(state_obj.get("Status") or "unknown").strip().lower()
            running = bool(state_obj.get("Running", raw_state == "running"))
            raw_exit = state_obj.get("ExitCode", 0)
            exit_code = (
                int(raw_exit)
                if isinstance(raw_exit, int) and not isinstance(raw_exit, bool)
                else 0
            )
            raw_restarts = item.get("RestartCount", 0)
            restart_count = (
                int(raw_restarts)
                if isinstance(raw_restarts, int)
                and not isinstance(raw_restarts, bool)
                and raw_restarts >= 0
                else 0
            )
            raw_started = state_obj.get("StartedAt")
            started_at = (
                raw_started
                if isinstance(raw_started, str) and raw_started
                else None
            )

            gpu_runtime = (
                str(host_cfg.get("Runtime") or "").strip().lower()
                == ALLOWED_GPU_RUNTIME
            )
            device_requests = host_cfg.get("DeviceRequests")
            has_nvidia_device_request = isinstance(device_requests, list) and any(
                isinstance(req, dict)
                and str(req.get("Driver") or "").strip().lower() == ALLOWED_GPU_RUNTIME
                for req in device_requests
            )
            env_list = config_obj.get("Env")
            nvidia_visible: str | None = None
            if isinstance(env_list, list):
                for entry in env_list:
                    if isinstance(entry, str) and entry.startswith(
                        "NVIDIA_VISIBLE_DEVICES="
                    ):
                        nvidia_visible = entry.split("=", 1)[1].strip().lower()
                        break
            gpu_enabled = bool(
                has_nvidia_device_request
                or (
                    gpu_runtime
                    and nvidia_visible is not None
                    and nvidia_visible not in ("void", "none", "")
                )
            )

            containers.append(
                {
                    "id": str(item.get("Id") or "")[:12],
                    "name": str(item.get("Name") or "").lstrip("/"),
                    "image": str(config_obj.get("Image") or ""),
                    "state": raw_state,
                    "running": running,
                    "exitCode": exit_code,
                    "restartCount": restart_count,
                    "startedAt": started_at,
                    "healthStatus": health_status,
                    "lastHealthOutput": last_health_output,
                    "networks": networks,
                    "ipAddress": ip_address,
                    "gpuEnabled": gpu_enabled,
                    "security": {
                        "capDropAll": cap_drop_all,
                        "noNewPrivileges": no_new_privileges,
                        "privileged": privileged,
                        "hasDockerSocketMount": has_docker_socket_mount,
                        "isolatedNetworkOnly": isolated_network_only,
                        "memoryLimitMb": memory_limit_mb,
                        "nanoCpus": nano_cpus,
                        "lockedApartmentCompliant": locked_compliant,
                    },
                }
            )

        only_for_backup = (
            f"{primary_name}-postgres" if self._database_was_up_for_backup(slug, backup_mark) else None
        )
        status = derive_app_status(
            [
                {
                    "State": c["state"],
                    "Health": "" if c["healthStatus"] == "none" else c["healthStatus"],
                    "ExitCode": c["exitCode"],
                }
                for c in containers
                if c["name"] != only_for_backup
            ]
        )
        locked_apartment_compliant = len(containers) > 0 and all(
            c["security"]["lockedApartmentCompliant"] for c in containers
        )

        http_probe: dict[str, Any] | None = None
        target_container = self._select_primary_container(slug, containers)
        if probe_http:
            if target_container is not None:
                if deadline is not None and deadline - time.monotonic() <= 0:
                    http_probe = {
                        "attempted": False,
                        "ok": False,
                        "statusCode": None,
                        "latencyMs": None,
                        "contentType": None,
                        "error": "Readiness timeout budget exhausted before HTTP probe.",
                    }
                else:
                    http_probe = _probe_container_http(
                        str(target_container["ipAddress"]),
                        internal_port,
                        probe_path,
                        timeout_s=_budget(DEFAULT_PROBE_TIMEOUT_S),
                    )
            else:
                http_probe = {
                    "attempted": False,
                    "ok": False,
                    "statusCode": None,
                    "latencyMs": None,
                    "contentType": None,
                    "error": "Container is not running or has no bridge IP.",
                }

        # Keep Docker container liveness (`containers[i].healthStatus`) separate from
        # VPSAgent's recurring host HTTP monitor (`hostHttpHealth`) and the live
        # `httpProbe`, while applying the exact same overall status rule used by
        # `/v1/apps/statuses` so the Apps list and Safety Check never disagree.
        host_http_health: dict[str, Any] | None = None
        if _apply_host_health:
            probe_cfg = self._read_app_probe_config(app_dir, slug)
            if probe_cfg is not None and not probe_cfg["probeHttp"]:
                self._clear_host_health(slug)
            cached_host_health = self._get_host_health(slug)
            if cached_host_health is not None:
                host_http_health = {
                    "status": str(cached_host_health.get("status") or "none"),
                    "consecutiveFailures": int(
                        cached_host_health.get("consecutiveFailures") or 0
                    ),
                    "lastOutput": cached_host_health.get("lastOutput"),
                }
            else:
                monitoring_enabled = (
                    probe_cfg["probeHttp"]
                    if probe_cfg is not None
                    else bool(probe_http)
                )
                if monitoring_enabled:
                    # Recurring monitor is enabled but has not completed its first
                    # pass yet — never synthesize a monitor failure from live `httpProbe`.
                    host_http_health = {
                        "status": "starting",
                        "consecutiveFailures": 0,
                        "lastOutput": None,
                    }
            status = self._resolve_overall_status(slug, status)

        return {
            "slug": slug,
            "status": status,
            "workspaceExists": workspace_exists,
            "composeExists": compose_exists,
            "caddyRouteConfigured": caddy_route_configured,
            "caddyDomains": caddy_domains,
            "containers": containers,
            "lockedApartmentCompliant": locked_apartment_compliant,
            "httpProbe": http_probe,
            "hostHttpHealth": host_http_health,
        }

    def check_readiness(self, payload: dict[str, Any]) -> dict[str, Any]:
        started = time.monotonic()
        result = self._wait_until_ready(payload)
        left = float(payload.get("timeoutSeconds", DEFAULT_READINESS_TIMEOUT_S)) - (time.monotonic() - started)
        if not result["ready"] and result["status"] != "running" and left > 0.05:
            # An app made for another kind of chip downloads fine, but stops at once.
            try:
                logs = self._run_docker(
                    ["logs", "--tail", "20", f"vpsagent-app-{result['slug']}"],
                    timeout=min(5.0, left),
                    check=False,
                )
                result["reason"] = explain_wrong_chip(
                    result["reason"], f"{logs.stdout or ''}{logs.stderr or ''}"
                )
            except BridgeRequestError:
                pass  # Only the extra explanation is missing.
            result["elapsedMs"] = round((time.monotonic() - started) * 1000, 1)
        return result

    def _wait_until_ready(self, payload: dict[str, Any]) -> dict[str, Any]:
        """
        Bounded startup readiness wait:
        - Fails fast if container is stopped/error or reports healthStatus == 'unhealthy'.
        - Waits while any configured container health check is still 'starting'.
        - When probeHttp is True (default), retries while the app is still binding its port
          and accepts any non-5xx HTTP response (100 <= status < 500, including 4xx API roots).
        - When probeHttp is False (non-HTTP workers), completes once running and healthy.
        - Strictly budgets remaining time before and after each inspection.
        """
        slug = validate_slug(payload.get("slug"))
        internal_port = validate_port(payload.get("internalPort"))
        raw_probe_http = payload.get("probeHttp", True)
        if not isinstance(raw_probe_http, bool):
            raise BridgeRequestError(400, "Field 'probeHttp' must be a boolean.")
        probe_http = raw_probe_http
        probe_path = validate_probe_path(payload.get("probePath"))

        raw_timeout = payload.get("timeoutSeconds", DEFAULT_READINESS_TIMEOUT_S)
        if (
            not isinstance(raw_timeout, (int, float))
            or isinstance(raw_timeout, bool)
            or raw_timeout < 0.1
            or raw_timeout > 60.0
        ):
            raise BridgeRequestError(
                400, "Field 'timeoutSeconds' must be between 0.1 and 60."
            )
        timeout_s = float(raw_timeout)

        raw_poll_ms = payload.get("pollIntervalMs", DEFAULT_READINESS_POLL_MS)
        if (
            not isinstance(raw_poll_ms, int)
            or isinstance(raw_poll_ms, bool)
            or raw_poll_ms < 10
            or raw_poll_ms > 5000
        ):
            raise BridgeRequestError(
                400, "Field 'pollIntervalMs' must be an integer between 10 and 5000."
            )
        poll_s = raw_poll_ms / 1000.0

        t0 = time.monotonic()
        deadline = t0 + timeout_s
        attempts = 0
        last_status = "stopped"
        last_probe: dict[str, Any] | None = None
        last_reason = "Readiness probe did not succeed before timeout."
        cached_ip: str | None = None
        any_starting = False
        any_unhealthy = False
        last_inspect_at = 0.0

        def _run_inspect(budget_s: float, *, with_probe: bool = True) -> None:
            nonlocal last_status, last_probe, cached_ip, any_starting, any_unhealthy, last_inspect_at
            inspected = self.inspect_workload(
                {
                    "slug": slug,
                    "probeHttp": probe_http if with_probe else False,
                    "internalPort": internal_port,
                    "probePath": probe_path,
                },
                timeout_budget_s=max(0.05, budget_s),
                _apply_host_health=False,
                _skip_caddy=True,
            )
            last_inspect_at = time.monotonic()
            last_status = str(inspected["status"])
            if with_probe:
                last_probe = inspected.get("httpProbe")
            containers = inspected.get("containers") or []
            any_unhealthy = any(
                c.get("healthStatus") == "unhealthy" for c in containers
            )
            any_starting = any(
                c.get("healthStatus") == "starting" for c in containers
            )
            primary = self._select_primary_container(slug, containers)
            raw_ip = primary.get("ipAddress") if primary is not None else None
            cached_ip = str(raw_ip) if raw_ip else None

        while True:
            remaining_before = deadline - time.monotonic()
            if attempts > 0 and remaining_before <= 0:
                return {
                    "ready": False,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe,
                    "reason": redact_secrets(
                        f'Timed out waiting for "{slug}" on port {internal_port}: {last_reason}'
                    ),
                }

            attempts += 1
            try:
                skip_starting_inspect = (
                    attempts > 1
                    and any_starting
                    and timeout_s >= 2.0
                    and (time.monotonic() - last_inspect_at) < 1.5
                )
                use_probe_first = (
                    attempts > 1
                    and not any_starting
                    and cached_ip is not None
                    and probe_http
                    and (time.monotonic() - last_inspect_at) < 2.0
                )
                if skip_starting_inspect:
                    pass
                elif use_probe_first and cached_ip is not None:
                    last_probe = _probe_container_http(
                        cached_ip,
                        internal_port,
                        probe_path,
                        timeout_s=min(DEFAULT_PROBE_TIMEOUT_S, max(0.05, remaining_before)),
                    )
                    code = (
                        last_probe.get("statusCode")
                        if isinstance(last_probe, dict)
                        else None
                    )
                    probe_ok = bool(
                        isinstance(last_probe, dict)
                        and last_probe.get("attempted")
                        and (
                            last_probe.get("ok")
                            or (isinstance(code, int) and 100 <= code < 500)
                        )
                    )
                    conn_err = (
                        isinstance(last_probe, dict)
                        and last_probe.get("attempted")
                        and last_probe.get("statusCode") is None
                        and bool(last_probe.get("error"))
                    )
                    rem_mid = deadline - time.monotonic()
                    if probe_ok:
                        if rem_mid <= 0:
                            raise BridgeRequestError(
                                504, "Readiness timeout budget exhausted."
                            )
                        # Confirm container/companion health without running a
                        # duplicate HTTP probe that could time out near the
                        # deadline; only re-probe if the primary IP changed.
                        probed_ip = cached_ip
                        _run_inspect(rem_mid, with_probe=False)
                        if cached_ip and cached_ip != probed_ip:
                            rem_reprobe = deadline - time.monotonic()
                            if rem_reprobe <= 0:
                                raise BridgeRequestError(
                                    504, "Readiness timeout budget exhausted."
                                )
                            last_probe = _probe_container_http(
                                cached_ip,
                                internal_port,
                                probe_path,
                                timeout_s=min(
                                    DEFAULT_PROBE_TIMEOUT_S,
                                    max(0.05, rem_reprobe),
                                ),
                            )
                    elif conn_err and rem_mid > 0.05:
                        _run_inspect(rem_mid)
                else:
                    _run_inspect(remaining_before)
            except BridgeRequestError as exc:
                if exc.status_code == 504:
                    if attempts == 1:
                        last_reason = str(exc)
                    return {
                        "ready": False,
                        "slug": slug,
                        "status": last_status,
                        "attempts": attempts,
                        "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                        "httpProbe": last_probe,
                        "reason": redact_secrets(
                            f'Timed out waiting for "{slug}" on port {internal_port}: {last_reason}'
                        ),
                    }
                raise

            if last_status != "running" or any_unhealthy:
                reason = (
                    f'Container for "{slug}" failed readiness check '
                    f"(status={last_status}, unhealthy={str(any_unhealthy).lower()})."
                )
                return {
                    "ready": False,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe,
                    "reason": reason,
                }

            candidate_ready = False
            if any_starting:
                last_reason = "Waiting for container health check to finish starting."
            elif not probe_http:
                candidate_ready = True
            elif isinstance(last_probe, dict) and last_probe.get("attempted"):
                code = last_probe.get("statusCode")
                if last_probe.get("ok") or (
                    isinstance(code, int) and 100 <= code < 500
                ):
                    candidate_ready = True
                elif last_probe.get("error"):
                    last_reason = f"HTTP probe error: {last_probe['error']}"
                else:
                    last_reason = f"HTTP probe returned status {code}."
            elif isinstance(last_probe, dict) and last_probe.get("error"):
                last_reason = str(last_probe["error"])

            # Strictly check remaining deadline AFTER inspection and BEFORE any success return,
            # while preserving any more specific diagnostic (e.g. still starting / probe error).
            remaining_after = deadline - time.monotonic()
            if remaining_after <= 0:
                timeout_detail = (
                    f"readiness deadline ({timeout_s}s) exceeded during inspection."
                    if candidate_ready
                    else last_reason
                )
                return {
                    "ready": False,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe,
                    "reason": redact_secrets(
                        f'Timed out waiting for "{slug}" on port {internal_port}: {timeout_detail}'
                    ),
                }

            if candidate_ready:
                if probe_http and isinstance(last_probe, dict):
                    self._record_host_health(slug, probe_path, last_probe)
                return {
                    "ready": True,
                    "slug": slug,
                    "status": last_status,
                    "attempts": attempts,
                    "elapsedMs": round((time.monotonic() - t0) * 1000, 1),
                    "httpProbe": last_probe if probe_http else None,
                    "reason": None,
                }

            sleep_for = min(poll_s, remaining_after)
            if any_starting and timeout_s >= 2.0:
                since_inspect = time.monotonic() - last_inspect_at
                if since_inspect < 1.5:
                    sleep_for = min(remaining_after, max(poll_s, 1.5 - since_inspect))
            time.sleep(sleep_for)
