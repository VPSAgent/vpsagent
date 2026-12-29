class RuntimeService:  # continued (build_bridge.py leaves this line out)
    # ------------------------------------------------------------------
    # Tailscale Status & Serve Management (Allowlisted Host Integration)
    # ------------------------------------------------------------------

    def _is_tailscale_installed(self) -> bool:
        if os.sep in self.tailscale_bin:
            return os.path.isfile(self.tailscale_bin) and os.access(
                self.tailscale_bin, os.X_OK
            )
        return shutil.which(self.tailscale_bin) is not None

    def _inspect_tailscale_serve_details(
        self,
        dns_name: str | None,
        *,
        serve_proc: subprocess.CompletedProcess[str] | None = None,
    ) -> dict[str, Any]:
        proc = (
            serve_proc
            if serve_proc is not None
            else self._run_cmd(
                [self.tailscale_bin, "serve", "status", "--json"],
                label="Tailscale",
                timeout=8,
                check=False,
            )
        )
        return parse_tailscale_serve(
            proc.stdout if proc.returncode == 0 else "", dns_name, self._tailscale_target_port
        )

    def _format_tailscale_conflict_summary(
        self,
        serve_conflict: str,
        conflict_details: dict[str, Any] | None,
        *,
        for_error: bool = False,
    ) -> str:
        if isinstance(conflict_details, dict):
            funnel_active = bool(conflict_details.get("funnelActive"))
            preserved = [
                str(item)
                for item in (conflict_details.get("preservedFunnelSiblings") or [])
                if isinstance(item, str) and item.strip()
            ]
            replaced_root = conflict_details.get("replacedRootRoute")
            removed_mcp = conflict_details.get("removedMcpRoute")
            parts: list[str] = []
            if funnel_active and preserved:
                parts.append(
                    "Port 443 is currently open to the public internet via Tailscale Funnel. "
                    "Switching port 443 to private Tailscale HTTPS turns off public Funnel for the "
                    "entire port 443 listener, keeping sibling routes ("
                    + ", ".join(preserved)
                    + ") available privately inside your tailnet only (stopping public internet access)."
                )
            elif funnel_active:
                parts.append(
                    "Port 443 is currently open to the public internet via Tailscale Funnel. "
                    "Switching port 443 to private Tailscale HTTPS turns off public Funnel for the "
                    "entire port 443 listener."
                )
            if isinstance(replaced_root, str) and replaced_root:
                parts.append(
                    f"The existing root route ({replaced_root}) will be replaced by VPSAgent, "
                    "so that service will lose / access even inside your tailnet."
                )
            if isinstance(removed_mcp, str) and removed_mcp:
                parts.append(
                    f"The conflicting /mcp route ({removed_mcp}) will be removed so VPSAgent's /mcp works, "
                    "so that service will lose /mcp access even inside your tailnet."
                )
            if parts:
                if for_error:
                    if funnel_active and preserved and not replaced_root and not removed_mcp:
                        parts.append("Confirm to make port 443 private anyway.")
                    elif funnel_active and (replaced_root or removed_mcp):
                        parts.append(
                            "Confirm to make port 443 private and apply these route changes."
                        )
                    else:
                        parts.append(
                            "Confirm to apply these port 443 route changes for VPSAgent."
                        )
                return " ".join(parts)

        if for_error:
            return (
                f"Tailscale Serve port 443 is currently forwarding to {serve_conflict}. "
                "Confirm replacement to switch port 443 to VPSAgent."
            )
        return f"Tailscale Serve port 443 is currently forwarding to {serve_conflict}."

    def _inspect_tailscale_serve(
        self, dns_name: str | None
    ) -> tuple[bool, str | None, str | None]:
        details = self._inspect_tailscale_serve_details(dns_name)
        return (
            bool(details["serve_enabled"]),
            details["serve_target"],
            details["serve_conflict"],
        )

    def tailscale_status(self) -> dict[str, Any]:
        if not self._is_tailscale_installed():
            return {
                "installed": False,
                "serviceActive": False,
                "connected": False,
                "backendState": "not_installed",
                "tailscaleIp": None,
                "tailscaleIps": [],
                "hostname": None,
                "dnsName": None,
                "tailnetName": None,
                "magicDnsEnabled": False,
                "httpsCertsAvailable": False,
                "loginUrl": None,
                "serveEnabled": False,
                "serveTarget": None,
                "serveUrl": None,
                "mcpUrl": None,
                "serveConflict": None,
                "serveConflictDetails": None,
                "cliVersion": None,
                "detail": None,
            }

        status_fut = self._net_pool.submit(
            self._run_cmd,
            [self.tailscale_bin, "status", "--json"],
            label="Tailscale",
            timeout=8,
            check=False,
        )
        serve_fut = self._net_pool.submit(
            self._run_cmd,
            [self.tailscale_bin, "serve", "status", "--json"],
            label="Tailscale",
            timeout=8,
            check=False,
        )
        proc = status_fut.result()
        serve_proc: subprocess.CompletedProcess[str] | None = None
        try:
            serve_proc = serve_fut.result()
        except BridgeRequestError:
            serve_proc = None
        parsed_status: dict[str, Any] | None = None
        raw_stdout = (proc.stdout or "").strip()
        if raw_stdout:
            try:
                loaded = json.loads(raw_stdout)
                if isinstance(loaded, dict):
                    parsed_status = loaded
            except json.JSONDecodeError:
                parsed_status = None

        if parsed_status is None:
            combined_err = redact_secrets(
                ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
            )
            err_lower = combined_err.lower()
            service_active = False
            if not any(
                marker in err_lower
                for marker in (
                    "failed to connect to local tailscaled",
                    "not running",
                    "stopped",
                )
            ):
                try:
                    svc_proc = self._run_cmd(
                        [self.systemctl_bin, "is-active", "tailscaled"],
                        label="systemd",
                        timeout=5,
                        check=False,
                    )
                    service_active = (
                        svc_proc.returncode == 0
                        and (svc_proc.stdout or "").strip() == "active"
                    )
                except BridgeRequestError:
                    service_active = False
            return {
                "installed": True,
                "serviceActive": service_active,
                "connected": False,
                "backendState": "stopped",
                "tailscaleIp": None,
                "tailscaleIps": [],
                "hostname": None,
                "dnsName": None,
                "tailnetName": None,
                "magicDnsEnabled": False,
                "httpsCertsAvailable": False,
                "loginUrl": None,
                "serveEnabled": False,
                "serveTarget": None,
                "serveUrl": None,
                "mcpUrl": None,
                "serveConflict": None,
                "serveConflictDetails": None,
                "cliVersion": None,
                "detail": combined_err
                or "Tailscale background service (tailscaled) is not running yet.",
            }

        raw_backend = str(parsed_status.get("BackendState") or "").strip()
        backend_map = {
            "running": "running",
            "needslogin": "needs_login",
            "needsmachineauth": "needs_machine_auth",
            "stopped": "stopped",
            "starting": "starting",
        }
        backend_state = backend_map.get(raw_backend.lower(), "unknown")
        service_active = True

        self_info = (
            parsed_status.get("Self")
            if isinstance(parsed_status.get("Self"), dict)
            else {}
        )
        raw_hostname = self_info.get("HostName")
        hostname = (
            raw_hostname.strip()
            if isinstance(raw_hostname, str) and raw_hostname.strip()
            else None
        )

        raw_dns = self_info.get("DNSName")
        dns_name: str | None = None
        if isinstance(raw_dns, str):
            candidate_dns = raw_dns.strip().rstrip(".").lower()
            if candidate_dns and DOMAIN_PATTERN.match(candidate_dns):
                dns_name = candidate_dns

        raw_ips = self_info.get("TailscaleIPs")
        if not isinstance(raw_ips, list):
            raw_ips = parsed_status.get("TailscaleIPs")
        tailscale_ips: list[str] = []
        if isinstance(raw_ips, list):
            for item in raw_ips:
                if isinstance(item, str) and item.strip():
                    candidate_ip = item.strip()
                    try:
                        ipaddress.ip_address(candidate_ip)
                        tailscale_ips.append(candidate_ip)
                    except ValueError:
                        continue

        tailscale_ip: str | None = None
        for ip in tailscale_ips:
            if ipaddress.ip_address(ip).version == 4:
                tailscale_ip = ip
                break
        if tailscale_ip is None and tailscale_ips:
            tailscale_ip = tailscale_ips[0]

        current_tailnet = (
            parsed_status.get("CurrentTailnet")
            if isinstance(parsed_status.get("CurrentTailnet"), dict)
            else {}
        )
        raw_tailnet_name = current_tailnet.get("Name")
        tailnet_name = (
            raw_tailnet_name.strip()
            if isinstance(raw_tailnet_name, str) and raw_tailnet_name.strip()
            else None
        )
        magic_dns_suffix = (
            current_tailnet.get("MagicDNSSuffix")
            or parsed_status.get("MagicDNSSuffix")
        )
        if "MagicDNSEnabled" in current_tailnet:
            magic_dns_enabled = bool(current_tailnet.get("MagicDNSEnabled"))
        else:
            magic_dns_enabled = bool(
                dns_name
                or (isinstance(magic_dns_suffix, str) and magic_dns_suffix.strip())
            )

        cert_domains = parsed_status.get("CertDomains")
        https_certs_available = isinstance(cert_domains, list) and any(
            isinstance(d, str) and d.strip() for d in cert_domains
        )
        login_url = _normalize_tailscale_url(parsed_status.get("AuthURL"))

        raw_version = parsed_status.get("Version")
        cli_version = (
            raw_version.strip()
            if isinstance(raw_version, str) and raw_version.strip()
            else None
        )

        connected = backend_state == "running" and tailscale_ip is not None
        if connected:
            serve_details = self._inspect_tailscale_serve_details(
                dns_name, serve_proc=serve_proc
            )
            serve_enabled = bool(serve_details["serve_enabled"])
            serve_target = serve_details["serve_target"]
            serve_conflict = serve_details["serve_conflict"]
            serve_conflict_details = serve_details["serve_conflict_details"]
            funnel_active = bool(serve_details["funnel_active"] and serve_details["root_matched"])
        else:
            serve_enabled, serve_target, serve_conflict = False, None, None
            serve_conflict_details = None
            funnel_active = False

        serve_url = f"https://{dns_name}" if (serve_enabled and dns_name) else None
        mcp_url = f"https://{dns_name}/mcp" if (serve_enabled and dns_name) else None

        detail: str | None = None
        if backend_state == "needs_machine_auth":
            detail = "This server is waiting for device approval in your Tailscale admin console."
        elif connected and not magic_dns_enabled:
            detail = (
                "MagicDNS is currently turned off in your tailnet. Enable MagicDNS and HTTPS "
                "Certificates in Tailscale DNS settings for automatic private HTTPS."
            )
        elif connected and not https_certs_available:
            detail = (
                "Tailscale HTTPS Certificates are not enabled for this tailnet yet. "
                "Enable MagicDNS and HTTPS Certificates in Tailscale DNS settings."
            )
        elif serve_conflict:
            detail = self._format_tailscale_conflict_summary(
                str(serve_conflict),
                serve_conflict_details,
                for_error=False,
            )
        elif connected and funnel_active:
            detail = (
                "Public Tailscale Funnel is currently active on port 443. Enable private "
                "Tailscale HTTPS to disable public Funnel and restrict access to your tailnet."
            )

        return {
            "installed": True,
            "serviceActive": service_active,
            "connected": connected,
            "backendState": backend_state,
            "tailscaleIp": tailscale_ip,
            "tailscaleIps": tailscale_ips,
            "hostname": hostname,
            "dnsName": dns_name,
            "tailnetName": tailnet_name,
            "magicDnsEnabled": magic_dns_enabled,
            "httpsCertsAvailable": https_certs_available,
            "loginUrl": login_url,
            "serveEnabled": serve_enabled,
            "serveTarget": serve_target,
            "serveUrl": serve_url,
            "mcpUrl": mcp_url,
            "serveConflict": serve_conflict,
            "serveConflictDetails": serve_conflict_details,
            "cliVersion": cli_version,
            "detail": detail,
        }

    def set_tailscale_serve(self, payload: dict[str, Any]) -> dict[str, Any]:
        enabled = payload.get("enabled")
        if not isinstance(enabled, bool):
            raise BridgeRequestError(400, "Field 'enabled' must be a boolean.")
        force = bool(payload.get("force", False))

        with self._tailscale_lock:
            status = self.tailscale_status()
            if enabled:
                if not status["installed"]:
                    raise BridgeRequestError(
                        400, "Tailscale is not installed on this server yet."
                    )
                if not status["connected"]:
                    raise BridgeRequestError(
                        400,
                        "Tailscale is not connected yet. Sign in to Tailscale first.",
                    )
                if not status["dnsName"]:
                    raise BridgeRequestError(
                        400,
                        "MagicDNS hostname is not available yet. Enable MagicDNS and HTTPS Certificates at https://login.tailscale.com/admin/dns and refresh.",
                    )
                if status["serveConflict"] and not force:
                    raise BridgeRequestError(
                        409,
                        self._format_tailscale_conflict_summary(
                            str(status["serveConflict"]),
                            status.get("serveConflictDetails"),
                            for_error=True,
                        ),
                    )
                if not self._tailscale_target_checker(
                    self._tailscale_target_host, self._tailscale_target_port
                ):
                    raise BridgeRequestError(
                        422,
                        f"VPSAgent's private local proxy port ({self._tailscale_target_host}:{self._tailscale_target_port}) is not open yet. Run the VPSAgent updater or re-run bootstrap/install.sh once so Docker publishes the private loopback port.",
                    )

                # Configure the root proxy FIRST before deleting any existing /mcp mount
                # so an HTTPS approval failure or CLI error never leaves an existing route deleted.
                proc = self._run_cmd(
                    [
                        self.tailscale_bin,
                        "serve",
                        "--bg",
                        "--https=443",
                        self.tailscale_target_url,
                    ],
                    label="Tailscale",
                    timeout=25,
                    check=False,
                )
                raw_out = (proc.stderr or "") + "\n" + (proc.stdout or "")
                action_match = TAILSCALE_LOGIN_URL_RE.search(raw_out)
                action_url = (
                    _normalize_tailscale_url(action_match.group(0))
                    if action_match
                    else None
                )
                if proc.returncode != 0:
                    if action_url:
                        raise BridgeRequestError(
                            422,
                            f"Tailscale Serve needs HTTPS enabled in your Tailscale DNS settings first. Open {action_url} to enable it, then try again.",
                        )
                    combined = redact_secrets(raw_out.strip())
                    raise BridgeRequestError(
                        422,
                        combined or "Could not enable Tailscale Serve on port 443.",
                    )
                if action_url is not None:
                    raise BridgeRequestError(
                        422,
                        f"Tailscale Serve needs HTTPS enabled in your Tailscale DNS settings first. Open {action_url} to enable it, then try again.",
                    )

                after_root = self._inspect_tailscale_serve_details(status["dnsName"])
                if not after_root["root_matched"]:
                    raise BridgeRequestError(
                        422,
                        redact_secrets(raw_out.strip())
                        or "Tailscale Serve did not activate on port 443. Check MagicDNS and HTTPS Certificates in your Tailscale DNS settings.",
                    )

                if force and after_root["mcp_conflict"]:
                    rm_proc = self._run_cmd(
                        [
                            self.tailscale_bin,
                            "serve",
                            "--https=443",
                            "--set-path=/mcp",
                            "off",
                        ],
                        label="Tailscale",
                        timeout=15,
                        check=False,
                    )
                    rm_out = (
                        (rm_proc.stderr or "") + "\n" + (rm_proc.stdout or "")
                    ).strip()
                    if rm_proc.returncode != 0 and not any(
                        msg in rm_out.lower()
                        for msg in (
                            "not serving",
                            "no serve config",
                            "nothing to turn off",
                        )
                    ):
                        raise BridgeRequestError(
                            422,
                            redact_secrets(rm_out)
                            or "Could not clear the conflicting /mcp Tailscale Serve route.",
                        )

                updated = self.tailscale_status()
                final_details = self._inspect_tailscale_serve_details(status["dnsName"])
                if not updated["serveEnabled"]:
                    if final_details["funnel_active"]:
                        raise BridgeRequestError(
                            422,
                            "Public Tailscale Funnel is still active on port 443. Run 'tailscale funnel --https=443 off' on the host and try again.",
                        )
                    raise BridgeRequestError(
                        422,
                        redact_secrets(raw_out.strip())
                        or "Tailscale Serve did not activate on port 443. Check MagicDNS and HTTPS Certificates in your Tailscale DNS settings.",
                    )
                return {
                    "ok": True,
                    "status": updated,
                    "actionUrl": None,
                }

            if not status["installed"]:
                return {"ok": True, "status": status, "actionUrl": None}
            if status["serveConflict"] and not force:
                raise BridgeRequestError(
                    409,
                    f'Refusing to turn off Tailscale Serve port 443 because it is forwarding to another service ({status["serveConflict"]}).',
                )
            disable_details = (
                self._inspect_tailscale_serve_details(status["dnsName"])
                if status["connected"]
                else {"mcp_explicit_match": False}
            )
            proc = self._run_cmd(
                [self.tailscale_bin, "serve", "--https=443", "--set-path=/", "off"],
                label="Tailscale",
                timeout=20,
                check=False,
            )
            raw_out = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()
            if proc.returncode != 0 and not any(
                msg in raw_out.lower()
                for msg in ("not serving", "no serve config", "nothing to turn off")
            ):
                raise BridgeRequestError(
                    422,
                    redact_secrets(raw_out)
                    or "Could not turn off Tailscale Serve on port 443.",
                )
            if disable_details.get("mcp_explicit_match"):
                rm_mcp_proc = self._run_cmd(
                    [
                        self.tailscale_bin,
                        "serve",
                        "--https=443",
                        "--set-path=/mcp",
                        "off",
                    ],
                    label="Tailscale",
                    timeout=15,
                    check=False,
                )
                rm_mcp_out = (
                    (rm_mcp_proc.stderr or "") + "\n" + (rm_mcp_proc.stdout or "")
                ).strip()
                if rm_mcp_proc.returncode != 0 and not any(
                    msg in rm_mcp_out.lower()
                    for msg in (
                        "not serving",
                        "no serve config",
                        "nothing to turn off",
                    )
                ):
                    raise BridgeRequestError(
                        422,
                        redact_secrets(rm_mcp_out)
                        or "Could not turn off the Tailscale Serve /mcp route on port 443.",
                    )
            updated = self.tailscale_status()
            return {"ok": True, "status": updated, "actionUrl": None}

    def connect_tailscale(self, payload: dict[str, Any]) -> dict[str, Any]:
        mode = payload.get("mode", "login")
        if not isinstance(mode, str) or mode not in ("login", "authkey"):
            raise BridgeRequestError(
                400, "Field 'mode' must be either 'login' or 'authkey'."
            )

        auth_key = ""
        if mode == "authkey":
            raw_key = payload.get("authKey")
            if not isinstance(raw_key, str) or not TAILSCALE_AUTHKEY_PATTERN.match(
                raw_key.strip()
            ):
                raise BridgeRequestError(
                    400,
                    "Invalid Tailscale auth key format: expected a tskey-auth-... key.",
                )
            auth_key = raw_key.strip()

        with self._tailscale_lock:
            status = self.tailscale_status()
            if not status["installed"]:
                raise BridgeRequestError(
                    400, "Tailscale is not installed on this server yet."
                )

            if not status["serviceActive"]:
                try:
                    self._run_cmd(
                        [self.systemctl_bin, "start", "tailscaled"],
                        label="systemd",
                        timeout=15,
                        check=False,
                    )
                except BridgeRequestError:
                    pass
                status = self.tailscale_status()

            if mode == "login":
                if status["connected"]:
                    return {"ok": True, "status": status, "loginUrl": None}
                if status["loginUrl"] and status["backendState"] == "needs_login":
                    return {
                        "ok": True,
                        "status": status,
                        "loginUrl": status["loginUrl"],
                    }

                proc = self._run_cmd(
                    [self.tailscale_bin, "up", "--timeout=4s"],
                    label="Tailscale",
                    timeout=12,
                    check=False,
                )
                raw_out = (proc.stdout or "") + "\n" + (proc.stderr or "")
                extracted_match = TAILSCALE_LOGIN_URL_RE.search(raw_out)
                updated = self.tailscale_status()
                login_url = updated["loginUrl"] or _normalize_tailscale_url(
                    extracted_match.group(0) if extracted_match else None
                )
                if not updated["connected"] and not login_url and proc.returncode != 0:
                    raise BridgeRequestError(
                        422,
                        redact_secrets(
                            (
                                proc.stderr
                                or proc.stdout
                                or "Could not start Tailscale sign-in."
                            ).strip()
                        ),
                    )
                return {
                    "ok": True,
                    "status": updated,
                    "loginUrl": login_url,
                }

            tmp_dir = tempfile.mkdtemp(prefix="vpsagent-ts-")
            os.chmod(tmp_dir, 0o700)
            key_file = os.path.join(tmp_dir, "authkey")
            try:
                fd = os.open(
                    key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600
                )
                try:
                    os.write(fd, auth_key.encode("utf-8"))
                finally:
                    os.close(fd)
                os.chmod(key_file, 0o600)

                proc = self._run_cmd(
                    [
                        self.tailscale_bin,
                        "up",
                        f"--auth-key=file:{key_file}",
                        "--timeout=25s",
                    ],
                    label="Tailscale",
                    timeout=35,
                    check=False,
                )
            finally:
                try:
                    if os.path.exists(key_file):
                        os.unlink(key_file)
                except OSError:
                    pass
                shutil.rmtree(tmp_dir, ignore_errors=True)

            if proc.returncode != 0:
                detail = _scrub_secret_values(
                    (
                        proc.stderr
                        or proc.stdout
                        or "Tailscale sign-in with auth key failed."
                    ).strip(),
                    [auth_key],
                )
                raise BridgeRequestError(422, detail)

            updated = self.tailscale_status()
            return {
                "ok": True,
                "status": updated,
                "loginUrl": updated["loginUrl"],
            }
