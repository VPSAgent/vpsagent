def ensure_real_directory(dir_path: str, label: str) -> str:
    if not os.path.exists(dir_path):
        raise BridgeRequestError(500, f"{label} directory does not exist: {dir_path}")
    if os.path.islink(dir_path) or not os.path.isdir(dir_path):
        raise BridgeRequestError(
            400, f"Security boundary violation: {label} must be a real directory."
        )
    return os.path.realpath(dir_path)


def resolve_scoped_app_dir(
    apps_root: str, slug: str, *, require_exists: bool = True
) -> str:
    safe_slug = validate_slug(slug)
    real_root = ensure_real_directory(apps_root, "appsRoot")
    candidate = os.path.join(real_root, safe_slug)
    if not os.path.lexists(candidate):
        if require_exists:
            raise BridgeRequestError(
                404, f'App workspace "{safe_slug}" does not exist.'
            )
        return candidate
    if os.path.islink(candidate) or not os.path.isdir(candidate):
        raise BridgeRequestError(
            400,
            f'Security boundary violation: workspace "{safe_slug}" is not a real directory.',
        )
    real_candidate = os.path.realpath(candidate)
    if real_candidate != os.path.join(real_root, safe_slug):
        raise BridgeRequestError(
            400,
            f'Security boundary violation: workspace "{safe_slug}" escapes appsRoot.',
        )
    return real_candidate


def parse_compose_ps_output(raw_stdout: str) -> list[dict[str, Any]]:
    text = raw_stdout.strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
            if isinstance(parsed, list):
                return [item for item in parsed if isinstance(item, dict)]
        except json.JSONDecodeError:
            return []
    items: list[dict[str, Any]] = []
    for line in text.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        try:
            obj = json.loads(stripped)
            if isinstance(obj, dict):
                items.append(obj)
        except json.JSONDecodeError:
            continue
    return items


def derive_app_status(containers: list[dict[str, Any]]) -> str:
    if not containers:
        return "stopped"
    has_running = False
    for entry in containers:
        state = str(entry.get("State", "")).strip().lower()
        health = str(entry.get("Health", "")).strip().lower()
        exit_code = entry.get("ExitCode", 0)
        if state in ("restarting", "dead") or health == "unhealthy":
            return "error"
        if (
            state == "exited"
            and isinstance(exit_code, int)
            and exit_code not in (0, 143)
        ):
            return "error"
        if state == "running":
            has_running = True
    return "running" if has_running else "stopped"


def _extract_domains_from_caddy_text(text: str) -> set[str]:
    domains: set[str] = set()
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if line.endswith("{"):
            host = line[:-1].strip().lower()
            if DOMAIN_PATTERN.match(host):
                domains.add(host)
    return domains


# Inside Caddy's container, on its own data volume.
VISIT_NOTES_DIR = "/data/vpsagent-visits"
# VPSAgent's wake door. It has no port on the server, so only Caddy reaches it.
WAKE_UPSTREAM = "vpsagent-core:3004"
# Requests that failed do not count: scanners looking for weak spots must not keep apps awake.
# Per app: its newest visit that worked, else "<" and the oldest note there is, else nothing.
# "?" when the notes cannot be read. The older file is looked up last, because Caddy may move
# the current one there at any moment.
_READ_VISITS_SCRIPT = (
    """worked='^[{].*"status":[123][0-9][0-9][,}]'
newest() {
  [ -r "$1" ] || { echo '?'; return; }
  grep -qE "$worked" "$1"
  case $? in 0) grep -E "$worked" "$1" | tail -n 1 ;; 1) ;; *) echo '?' ;; esac
}
for slug in "$@"; do
"""
    f'  notes="{VISIT_NOTES_DIR}/$slug"\n'
    """  found=$(newest "$notes.log")
  if [ -z "$found" ]; then
    for old in "$notes"-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*.log; do :; done
    if [ -e "$old" ]; then
      found=$(newest "$old")
      [ -n "$found" ] || found="<$(head -n 1 "$old")"
      [ "$found" != "<" ] || found='?'
    fi
  fi
  printf '%s %s\n' "$slug" "$found"
done
echo; echo ==
exec wget -qO- http://127.0.0.1:2019/reverse_proxy/upstreams"""
)

_REMOVE_VISITS_SCRIPT = (
    f'rm -f "{VISIT_NOTES_DIR}/$1.log" '
    f'"{VISIT_NOTES_DIR}/$1"-[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]T*'
)


def _render_app_route(
    slug: str,
    domain: str,
    extra_domains: list[dict[str, Any]],
    internal_port: int,
    password: dict[str, str] | None = None,
    check_token: str | None = None,
    wakes_on_visit: bool = False,
) -> str:
    """
    One Caddy block per address, so `_extract_domains_from_caddy_text` finds them all and a
    certificate that cannot be issued for one address does not affect the others.
    """
    # Lets `check_app_addresses` recognise an answer of this server behind any proxy.
    # `header` runs before the password and the forwarding, so all of them carry it.
    check = (
        f"\t@vpsagent_check path {ADDRESS_CHECK_PATH}*\n"
        f"\theader @vpsagent_check {ADDRESS_CHECK_HEADER} {check_token or secrets.token_hex(16)}\n"
    )
    security_headers = (
        "\theader {\n"
        '\t\t?Strict-Transport-Security "max-age=31536000"\n'
        '\t\t?X-Content-Type-Options "nosniff"\n'
        '\t\t?Referrer-Policy "strict-origin-when-cross-origin"\n'
        "\t\t-Server\n"
        "\t}\n"
    )
    upstream = f"\treverse_proxy vpsagent-app-{slug}:{internal_port}"
    if password is None:
        upstream = f"{upstream}\n"
        serve = f"{check}\tencode zstd gzip\n{security_headers}{upstream}"
    else:
        upstream = (
            f"{upstream} {{\n"
            # The app must not learn the password, and no proxy in front may keep a copy of
            # a page and show it to somebody who never entered it.
            "\t\theader_up -Authorization\n"
            '\t\theader_down Cache-Control "private, no-store"\n'
            "\t\theader_down CDN-Cache-Control no-store\n"
            "\t}\n"
        )
        serve = (
            f"{check}"
            "\tencode zstd gzip\n"
            f"{security_headers}"
            '\tbasic_auth bcrypt "Private app" {\n'
            f"\t\t{password['user']} {password['hash']}\n"
            "\t}\n"
            f"{upstream}"
        )
    if wakes_on_visit:
        serve += _render_wake_on_visit(slug, upstream)
    # Browsers remember a permanent redirect. The time limit lets the owner swap addresses
    # later without sending returning visitors in circles.
    forward = (
        f"{check}"
        '\theader Cache-Control "max-age=3600"\n'
        f"\tredir https://{domain}{{uri}} 308\n"
    )
    blocks = [f"{domain} {{\n{serve}}}\n"]
    for extra in extra_domains:
        body = forward if extra["redirect"] else serve
        blocks.append(f"{extra['domain']} {{\n{body}}}\n")
    return f"# Managed by VPSAgent Runtime Bridge for app: {slug}\n" + "".join(blocks)


def _render_wake_on_visit(slug: str, upstream: str) -> str:
    """
    For an app that may sleep. Falling asleep and waking never change this file: loading Caddy
    again would cut the live connections of every app.

    - Notes when a request came and whether it worked, and nothing else about it.
    - When the app cannot be reached at all, asks VPSAgent to wake this one app and then sends
      the same request on. The visitor cannot choose the app, and a wrong app password
      ends before this point. A request the app already began to answer is never repeated.
    """
    return (
        "\tlog_skip @vpsagent_check\n"
        "\tlog {\n"
        f"\t\toutput file {VISIT_NOTES_DIR}/{slug}.log {{\n"
        "\t\t\troll_size 1MiB\n"
        "\t\t\troll_keep 1\n"
        # `app_visits` reads the older file too.
        "\t\t\troll_uncompressed\n"
        "\t\t}\n"
        "\t\tformat filter {\n"
        "\t\t\twrap json\n"
        "\t\t\tfields {\n"
        "\t\t\t\trequest delete\n"
        "\t\t\t\tresp_headers delete\n"
        "\t\t\t\tuser_id delete\n"
        "\t\t\t}\n"
        "\t\t}\n"
        "\t}\n"
        "\thandle_errors {\n"
        "\t\t@vpsagent_asleep {\n"
        '\t\t\texpression `{err.status_code} == 502 && {err.message}.contains("dial")`\n'
        f"\t\t\tnot path {ADDRESS_CHECK_PATH}*\n"
        "\t\t}\n"
        "\t\thandle @vpsagent_asleep {\n"
        f"\t\t\tforward_auth {WAKE_UPSTREAM} {{\n"
        f"\t\t\t\turi /wake/{slug}\n"
        "\t\t\t\theader_up -Authorization\n"
        "\t\t\t\theader_up -Cookie\n"
        "\t\t\t}\n"
        + "".join(f"\t\t{line}\n" for line in upstream.splitlines())
        + "\t\t}\n"
        "\t}\n"
    )


def _parse_app_route(slug: str, text: str) -> dict[str, Any] | None:
    """Reads a file of `_render_app_route`, also an older one. None if it has another shape."""
    upstream = re.compile(rf"reverse_proxy vpsagent-app-{re.escape(slug)}:(\d{{1,5}})(?: \{{)?")
    blocks: list[dict[str, Any]] = []
    port: int | None = None
    token: str | None = None
    wakes_on_visit = False
    for line in text.splitlines():
        if not line or line.startswith(("#", "}")):
            continue
        if not line[0].isspace():
            host = line[:-2] if line.endswith(" {") else ""
            if not DOMAIN_PATTERN.match(host):
                return None
            blocks.append({"domain": host, "redirect": None})
            continue
        words = line.split()
        if not words:
            continue
        served = upstream.fullmatch(line.strip())
        if not blocks:
            return None
        if served:
            blocks[-1]["redirect"] = False
            port = int(served.group(1))
        elif words[0] == "redir":
            blocks[-1]["redirect"] = True
        elif words[0] == "header" and ADDRESS_CHECK_HEADER in words:
            token = words[-1]
        elif words[:2] == ["forward_auth", WAKE_UPSTREAM]:
            wakes_on_visit = True
    if port is None or blocks[0]["redirect"] or any(b["redirect"] is None for b in blocks):
        return None
    return {
        "domain": blocks[0]["domain"],
        "extraDomains": blocks[1:],
        "internalPort": port,
        "checkToken": token,
        "wakesOnVisit": wakes_on_visit,
    }


def _host_public_ips() -> set[str]:
    """Public addresses this machine itself has. Empty behind the NAT of some clouds."""
    found: list[str] = []
    for family, target in ((socket.AF_INET, "192.0.2.1"), (socket.AF_INET6, "2001:db8::1")):
        try:
            # Connecting a UDP socket sends nothing. It only picks the outgoing address.
            with socket.socket(family, socket.SOCK_DGRAM) as sock:
                sock.connect((target, 9))
                found.append(sock.getsockname()[0])
        except OSError:
            continue
    try:
        with open("/proc/net/if_inet6", encoding="ascii") as fh:
            found.extend(str(ipaddress.IPv6Address(int(line.split()[0], 16))) for line in fh)
    except (OSError, ValueError, IndexError):
        pass
    return {ip for ip in found if ipaddress.ip_address(ip).is_global}


def _https_probe(domain: str, ip: str, path: str, *, verify: bool, port: int = 443) -> dict[str, Any]:
    """
    One HTTPS request to exactly this IP address, without following redirects. `kind` is
    "answer", "slow" (secure connection, but no answer), "tls", "closed" or "no_route".
    """
    deadline = time.monotonic() + 6.0
    context = ssl.create_default_context()
    if not verify:
        context.check_hostname = False
        context.verify_mode = ssl.CERT_NONE
    try:
        raw_sock = socket.create_connection((ip, port), timeout=3.0)
    except OSError as exc:
        unreachable = (errno.ENETUNREACH, errno.EHOSTUNREACH, errno.EADDRNOTAVAIL)
        return {"kind": "no_route" if exc.errno in unreachable else "closed"}
    with raw_sock:
        try:
            sock = context.wrap_socket(raw_sock, server_hostname=domain)
        except (OSError, ValueError):
            return {"kind": "tls"}
        with sock:
            data = b""
            try:
                sock.sendall(
                    f"GET {path} HTTP/1.1\r\nHost: {domain}\r\nAccept: */*\r\n"
                    "User-Agent: VPSAgent-address-check\r\nConnection: close\r\n\r\n".encode("ascii")
                )
                while b"\r\n\r\n" not in data and len(data) < 32_768:
                    sock.settimeout(max(0.05, deadline - time.monotonic()))
                    chunk = sock.recv(4096)
                    if not chunk:
                        break
                    data += chunk
            except OSError:
                pass
    head, found, _ = data.partition(b"\r\n\r\n")
    lines = head.decode("latin-1").split("\r\n")
    status = re.match(r"HTTP/1\.[01] (\d{3})\b", lines[0])
    if not found or status is None:
        return {"kind": "slow"}
    headers = {
        name.strip().lower(): value.strip()
        for name, colon, value in (line.partition(":") for line in lines[1:])
        if colon
    }
    return {"kind": "answer", "status": int(status.group(1)), "headers": headers}


def _judge_address_probe(
    reply: dict[str, Any],
    *,
    url: str,
    token: str | None,
    forward_to: str | None,
    needs_password: bool,
    is_own_ip: bool | None,
) -> tuple[str, str]:
    """State and reason for one IP address of a domain. `is_own_ip` is None when not known."""
    kind = reply["kind"]
    if kind == "answer":
        status = reply["status"]
        headers = reply["headers"]
        location = headers.get("location", "") if 300 <= status < 400 else ""
        forwards = forward_to is not None and location.startswith(f"https://{forward_to}/")
        if token is not None and headers.get(ADDRESS_CHECK_HEADER.lower()) == token:
            if forward_to is not None:
                return ("working", "forwards") if forwards else ("unknown", "wrong_forward")
            if needs_password:
                return ("working", "asks_password") if status == 401 else ("unprotected", "no_password")
            return ("working", "app_down" if status in (502, 503, 504) else "ok")
        if location == url:
            return "tls_failed", "proxy_unencrypted"
        if forwards:
            return "working", "forwards_elsewhere"
        # Cloudflare sets this header on every answer, and uses 52x for "no server behind me".
        if "cf-ray" in headers:
            if status in (525, 526):
                return "tls_failed", "proxy_tls"
            if 520 <= status <= 530:
                return "not_pointing", "proxy_no_server"
            if status in (403, 429, 503):
                return "unknown", "proxy_blocked"
        if token is None:
            return "unknown", "no_marker"
        return ("unknown", "unexpected_answer") if is_own_ip else ("not_pointing", "other_site")
    if kind == "slow":
        return ("working", "app_down") if is_own_ip else ("unknown", "no_answer")
    if kind == "tls":
        if is_own_ip is None:
            return "tls_failed", "not_ready_or_elsewhere"
        return ("tls_failed", "not_ready") if is_own_ip else ("not_pointing", "other_ip")
    if is_own_ip:
        return "unknown", "port_closed"
    return ("unknown", "no_answer") if is_own_ip is None else ("not_pointing", "other_ip")


def _check_address(
    address: dict[str, Any],
    *,
    main_domain: str,
    token: str | None,
    needs_password: bool,
    server_ips: set[str],
    resolver: DnsResolver,
    probe: Callable[..., dict[str, Any]],
) -> dict[str, Any]:
    """Visits one saved address the way a visitor would and says where it ends up."""
    domain = address["domain"]
    forward_to = main_domain if address["redirect"] else None

    def result(state: str, reason: str, points_to: list[str] | None = None) -> dict[str, Any]:
        return {
            "domain": domain,
            "redirect": address["redirect"],
            "state": state,
            "reason": reason,
            "pointsTo": points_to or [],
        }

    try:
        found = list(dict.fromkeys(ip.split("%", 1)[0] for ip in resolver(domain, 443)))
    except socket.gaierror as exc:
        missing = (socket.EAI_NONAME, getattr(socket, "EAI_NODATA", socket.EAI_NONAME))
        if exc.errno in missing:
            return result("not_pointing", "no_record")
        return result("unknown", "dns_failed")
    except (OSError, UnicodeError):
        return result("unknown", "dns_failed")
    # Two of each kind are enough to notice an old record that was left behind.
    ips = [ip for ip in found if ":" not in ip][:2] + [ip for ip in found if ":" in ip][:2]
    if not ips:
        return result("not_pointing", "no_record")
    if any(ipaddress.ip_address(ip).is_loopback for ip in ips):
        # The name of this machine in /etc/hosts. Other computers get another answer.
        return result("unknown", "own_name")
    for ip in ips:
        try:
            _assert_public_ip_address(ip, domain)
        except BridgeRequestError:
            return result("not_pointing", "private_ip", ips)

    path = f"{ADDRESS_CHECK_PATH}{secrets.token_hex(8)}"
    verdicts: dict[str, tuple[str, str]] = {}
    unreachable: list[str] = []
    for ip in ips:
        reply = probe(domain, ip, path, verify=True)
        if reply["kind"] == "no_route":
            unreachable.append(ip)
            continue
        verdict = _judge_address_probe(
            reply,
            url=f"https://{domain}{path}",
            token=token,
            forward_to=forward_to,
            needs_password=needs_password,
            is_own_ip=(ip in server_ips) if server_ips else None,
        )
        if reply["kind"] == "tls" and ip not in server_ips:
            # Browsers refuse a bad certificate too, but it can still be this server.
            again = probe(domain, ip, path, verify=False)
            if token and again.get("headers", {}).get(ADDRESS_CHECK_HEADER.lower()) == token:
                verdict = ("tls_failed", "not_ready")
        verdicts[ip] = verdict

    if not verdicts:
        return result("unknown", "no_answer", ips)
    good = [ip for ip, (state, _) in verdicts.items() if state == "working"]
    # Browsers skip a closed address of this same server and use the one that works.
    bad = [ip for ip, (_, why) in verdicts.items() if ip not in good and why != "port_closed"]
    if any(ip in server_ips for ip in good):
        # Nobody but this server is behind its own IP address, so a second one that cannot
        # be reached from here (often IPv6) is a leftover that some visitors do get.
        bad += [ip for ip in unreachable if ip not in server_ips]
    if good and bad:
        return result("not_pointing", "mixed", bad)
    here = [ip for ip in verdicts if ip in server_ips]
    if here and len(here) < len(verdicts):
        return result("not_pointing", "mixed", [ip for ip in verdicts if ip not in here])
    state, reason = verdicts[good[0] if good else next(iter(verdicts))]
    return result(state, reason, ips)
