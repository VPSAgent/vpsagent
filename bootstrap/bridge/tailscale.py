def _validate_tailscale_target_url(raw: str) -> tuple[str, str, int]:
    """
    Validates that the Tailscale Serve upstream target is strictly an HTTP loopback
    host:port (e.g. http://127.0.0.1:3001) with no credentials, path, query, or fragment.
    """
    cleaned = raw.strip()
    parsed = urlparse(cleaned)
    if parsed.scheme != "http":
        raise ValueError("Tailscale target URL must use http:// on loopback.")
    if parsed.username or parsed.password:
        raise ValueError("Tailscale target URL cannot contain credentials.")
    host = (parsed.hostname or "").lower()
    if host not in ("127.0.0.1", "localhost"):
        raise ValueError(
            "Tailscale target URL must point to 127.0.0.1 or localhost."
        )
    if parsed.path not in ("", "/") or parsed.params or parsed.query or parsed.fragment:
        raise ValueError(
            "Tailscale target URL cannot include a path, query, or fragment."
        )
    try:
        port = parsed.port
    except ValueError as exc:
        raise ValueError("Invalid Tailscale target port.") from exc
    if port is None or port < 1 or port > 65535:
        raise ValueError(
            "Tailscale target URL must specify a port between 1 and 65535."
        )
    return f"http://{host}:{port}", host, port


def _default_loopback_port_checker(
    host: str, port: int, timeout_s: float = 1.0
) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout_s):
            return True
    except OSError:
        return False


def _normalize_tailscale_url(raw: str | None) -> str | None:
    if not raw or not isinstance(raw, str):
        return None
    cleaned = raw.strip().rstrip(".,);]")
    if not cleaned:
        return None
    parsed = urlparse(cleaned)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not host:
        return None
    if host != "tailscale.com" and not host.endswith(".tailscale.com"):
        return None
    return cleaned


def _sanitize_proxy_target_for_display(raw: str) -> str:
    """
    Strips URL userinfo, query strings, and fragments from a Tailscale Serve proxy
    target before showing or persisting it in conflict messages.
    """
    cleaned = raw.strip()
    if not cleaned:
        return ""
    try:
        parts = urlsplit(cleaned)
    except ValueError:
        parts = None
    if parts is not None and parts.scheme and parts.netloc:
        has_userinfo = (
            parts.username is not None
            or parts.password is not None
            or "@" in parts.netloc
        )
        try:
            hostname = parts.hostname
            port = parts.port
        except ValueError:
            hostname = None
            port = None
        if hostname:
            host_part = f"[{hostname}]" if ":" in hostname else hostname
            host_port = f"{host_part}:{port}" if port is not None else host_part
        else:
            host_port = parts.netloc.rsplit("@", 1)[-1]
        prefix = "[REDACTED]@" if has_userinfo else ""
        return redact_secrets(f"{parts.scheme}://{prefix}{host_port}{parts.path}")
    fallback = re.sub(
        r"([A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+@",
        r"\1[REDACTED]@",
        cleaned,
    )
    fallback = re.split(r"[?#]", fallback, maxsplit=1)[0]
    return redact_secrets(fallback)


def parse_tailscale_serve(
    raw: str | None, dns_name: str | None, port: int
) -> dict[str, Any]:
    """What `tailscale serve status --json` says about port 443, seen from VPSAgent on `port`."""
    root_targets = (f"http://127.0.0.1:{port}", f"http://localhost:{port}")
    # Tailscale strips the /mcp mount prefix before forwarding, so an explicit /mcp
    # mount only reaches VPSAgent's /mcp endpoint when its upstream target keeps /mcp.
    mcp_targets = tuple(f"{target}/mcp" for target in root_targets)
    default_details: dict[str, Any] = {
        "serve_enabled": False,
        "serve_target": None,
        "serve_conflict": None,
        "serve_conflict_details": None,
        "root_matched": False,
        "mcp_conflict": None,
        "mcp_explicit_match": False,
        "funnel_active": False,
        "funnel_siblings": [],
    }
    if not (raw or "").strip():
        return default_details
    try:
        data = json.loads(raw)
    except json.JSONDecodeError:
        return default_details
    if not isinstance(data, dict):
        return default_details
    web = data.get("Web")
    allow_funnel = data.get("AllowFunnel")
    preferred_key = f"{dns_name}:443" if dns_name else None
    candidate_keys: list[str] = []
    if isinstance(web, dict):
        if preferred_key and preferred_key in web:
            candidate_keys.append(preferred_key)
        for key in web:
            if (
                isinstance(key, str)
                and key.endswith(":443")
                and key not in candidate_keys
            ):
                candidate_keys.append(key)

    funnel_active = False
    if isinstance(allow_funnel, dict):
        for fk, fv in allow_funnel.items():
            if bool(fv) is True and isinstance(fk, str) and (
                fk in candidate_keys or fk.endswith(":443")
            ):
                funnel_active = True
                break

    if not isinstance(web, dict) or not web:
        default_details["funnel_active"] = funnel_active
        return default_details

    other_proxy: str | None = None
    root_matched = False
    root_proxy: str | None = None
    mcp_conflict: str | None = None
    mcp_explicit_match = False
    any_handler_key: str | None = None
    funnel_siblings: list[str] = []
    for key in candidate_keys:
        entry = web.get(key)
        if not isinstance(entry, dict):
            continue
        handlers = entry.get("Handlers")
        if not isinstance(handlers, dict):
            continue
        if handlers and any_handler_key is None:
            any_handler_key = key
        root_handler = handlers.get("/")
        if isinstance(root_handler, dict):
            proxy = root_handler.get("Proxy")
            if isinstance(proxy, str) and proxy.strip():
                cleaned_proxy = proxy.strip()
                if cleaned_proxy.rstrip("/").lower() in root_targets:
                    root_matched = True
                    root_proxy = cleaned_proxy
                elif other_proxy is None:
                    other_proxy = _sanitize_proxy_target_for_display(cleaned_proxy)
            elif other_proxy is None:
                other_proxy = f"existing handler on {key}"
        mcp_handler = handlers.get("/mcp")
        if isinstance(mcp_handler, dict):
            mcp_proxy = mcp_handler.get("Proxy")
            if isinstance(mcp_proxy, str) and mcp_proxy.strip():
                cleaned_mcp = mcp_proxy.strip()
                if cleaned_mcp.lower() in mcp_targets:
                    mcp_explicit_match = True
                elif mcp_conflict is None:
                    mcp_conflict = (
                        f"/mcp -> {_sanitize_proxy_target_for_display(cleaned_mcp)}"
                    )
            elif mcp_conflict is None:
                mcp_conflict = f"/mcp on {key}"
        for path_key, handler_val in sorted(handlers.items()):
            if not isinstance(path_key, str) or path_key in ("/", "/mcp"):
                continue
            if isinstance(handler_val, dict):
                sib_proxy = handler_val.get("Proxy")
                if isinstance(sib_proxy, str) and sib_proxy.strip():
                    summary = (
                        f"{path_key} -> "
                        f"{_sanitize_proxy_target_for_display(sib_proxy)}"
                    )
                else:
                    summary = f"{path_key} on {key}"
            else:
                summary = f"{path_key} on {key}"
            if summary not in funnel_siblings:
                funnel_siblings.append(summary)

    root_display = (
        f"/ ({other_proxy})"
        if other_proxy is not None and other_proxy.startswith("existing handler on ")
        else (f"/ -> {other_proxy}" if other_proxy is not None else None)
    )
    serve_conflict_details: dict[str, Any] | None = None
    if funnel_active and funnel_siblings:
        parts = [f"public Funnel sibling routes ({', '.join(funnel_siblings)})"]
        if root_display is not None:
            parts.append(f"replaced root route ({root_display})")
        if mcp_conflict is not None:
            parts.append(f"removed /mcp route ({mcp_conflict})")
        funnel_conflict = "; ".join(parts)
        serve_enabled = False
        serve_target: str | None = funnel_conflict
        serve_conflict: str | None = funnel_conflict
        serve_conflict_details = {
            "funnelActive": True,
            "preservedFunnelSiblings": list(funnel_siblings),
            "replacedRootRoute": root_display,
            "removedMcpRoute": mcp_conflict,
        }
    elif other_proxy is not None and mcp_conflict is not None:
        both_conflict = f"{root_display}; {mcp_conflict}"
        serve_enabled = False
        serve_target = both_conflict
        serve_conflict = both_conflict
        serve_conflict_details = {
            "funnelActive": funnel_active,
            "preservedFunnelSiblings": [],
            "replacedRootRoute": root_display,
            "removedMcpRoute": mcp_conflict,
        }
    elif mcp_conflict is not None:
        serve_enabled = False
        serve_target = mcp_conflict
        serve_conflict = mcp_conflict
        serve_conflict_details = {
            "funnelActive": funnel_active,
            "preservedFunnelSiblings": [],
            "replacedRootRoute": None,
            "removedMcpRoute": mcp_conflict,
        }
    elif root_matched:
        if funnel_active:
            serve_enabled = False
            serve_target = root_proxy
            serve_conflict = None
        else:
            serve_enabled = True
            serve_target = root_proxy
            serve_conflict = None
    elif other_proxy is not None:
        serve_enabled = False
        serve_target = other_proxy
        serve_conflict = other_proxy
        serve_conflict_details = {
            "funnelActive": funnel_active,
            "preservedFunnelSiblings": [],
            "replacedRootRoute": root_display,
            "removedMcpRoute": None,
        }
    elif any_handler_key is not None:
        serve_enabled = False
        serve_target = f"tailscale-serve:{any_handler_key}"
        serve_conflict = f"existing handler on {any_handler_key}"
    else:
        serve_enabled = False
        serve_target = None
        serve_conflict = None

    return {
        "serve_enabled": serve_enabled,
        "serve_target": serve_target,
        "serve_conflict": serve_conflict,
        "serve_conflict_details": serve_conflict_details,
        "root_matched": root_matched,
        "mcp_conflict": mcp_conflict,
        "mcp_explicit_match": mcp_explicit_match,
        "funnel_active": funnel_active,
        "funnel_siblings": funnel_siblings,
    }


def print_tailscale_info() -> int:
    """
    Answers `--print-tailscale` for install.sh, one value per line: state, IP, DNS name,
    private address, conflict on port 443, and whether that port is public ("true"/"false").
    """

    def ask(*args: str) -> str:
        try:
            return subprocess.run(
                ["tailscale", *args, "--json"], capture_output=True, text=True, timeout=15, check=False
            ).stdout
        except (OSError, subprocess.SubprocessError):
            return ""

    try:
        status = json.loads(ask("status"))
    except json.JSONDecodeError:
        return 0
    if not isinstance(status, dict):
        return 0
    own = status.get("Self") if isinstance(status.get("Self"), dict) else {}
    dns_name = str(own.get("DNSName") or "").strip().rstrip(".").lower()
    addresses = []
    for item in own.get("TailscaleIPs") or status.get("TailscaleIPs") or []:
        try:
            addresses.append(ipaddress.ip_address(str(item).strip()))
        except ValueError:
            continue
    addresses.sort(key=lambda address: address.version)
    port = urlparse(DEFAULT_TAILSCALE_TARGET_URL).port or 3001
    serve = parse_tailscale_serve(ask("serve", "status"), dns_name or None, port)
    for value in (
        status.get("BackendState"),
        addresses[0] if addresses else "",
        dns_name,
        f"https://{dns_name}" if serve["serve_enabled"] and dns_name else "",
        serve["serve_conflict"],
        str(serve["funnel_active"]).lower(),
    ):
        print(" ".join(str(value or "").split()))
    return 0
