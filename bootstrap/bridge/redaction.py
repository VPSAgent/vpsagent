DnsResolver = Callable[[str, int], list[str]]
# Active, state, error, and then the validity of a working certificate if it is known.
TlsChecker = Callable[[str, float], tuple[Any, ...]]
REBOOT_REQUIRED_FILE = "/var/run/reboot-required"


def _certificate_validity(cert: dict[str, Any] | None) -> dict[str, str | None]:
    def to_iso(name: str) -> str | None:
        try:
            seconds = ssl.cert_time_to_seconds(str((cert or {})[name]))
        except (KeyError, ValueError):
            return None
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(seconds))

    return {"issuedAt": to_iso("notBefore"), "expiresAt": to_iso("notAfter")}


def default_tls_checker(
    domain: str, timeout_s: float = 4.0
) -> tuple[Any, ...]:
    """
    Verifies a live TLS certificate handshake against `(domain, 443)` with full
    hostname verification. Returns `(https_active, tls_status, tls_error)`, and for a
    working certificate also `{"issuedAt": ..., "expiresAt": ...}`.
    """
    ctx = ssl.create_default_context()
    try:
        with socket.create_connection((domain, 443), timeout=timeout_s) as raw_sock:
            with ctx.wrap_socket(raw_sock, server_hostname=domain) as tls_sock:
                return True, "active", None, _certificate_validity(tls_sock.getpeercert())
    except ssl.SSLError as exc:
        return False, "failed", redact_secrets(f"TLS handshake failed: {exc}")
    except OSError as exc:
        return False, "pending", redact_secrets(f"HTTPS not reachable yet: {exc}")


class BridgeRequestError(Exception):
    def __init__(
        self,
        status_code: int,
        message: str,
        build_log_tail: list[str] | None = None,
    ) -> None:
        super().__init__(redact_secrets(message))
        self.status_code = status_code
        self.build_log_tail = [
            redact_secrets(line)[:MAX_LOG_LINE_CHARS]
            for line in (build_log_tail or [])
        ][-MAX_BUILD_LOG_LINES:]


def format_seconds(seconds: float) -> str:
    """"120s", or "0.4s" for a short remaining budget, which must not read as "0s"."""
    return f"{round(seconds, 2):g}s"


def redact_secrets(text: str) -> str:
    if not text:
        return ""
    if len(text) < 5:
        return text
    result = text
    if "PRIVATE KEY" in result:
        result = PEM_KEY_RE.sub("[REDACTED_PRIVATE_KEY]", result)
        result = TRUNCATED_PEM_KEY_RE.sub("[REDACTED_PRIVATE_KEY]", result)
    lower = result.lower()
    if "://" in result:
        if "@" in result:
            result = URL_CREDS_RE.sub(r"\1\2:[REDACTED]@", result)
        if "slack.com" in lower:
            result = SLACK_WEBHOOK_RE.sub(
                "https://hooks.slack.com/services/[REDACTED]", result
            )
        if "discord" in lower:
            result = DISCORD_WEBHOOK_RE.sub(
                "https://discord.com/api/webhooks/[REDACTED]", result
            )
    if "bearer" in lower or "basic" in lower:
        result = AUTH_HEADER_RE.sub(r"\1 [REDACTED]", result)
    if '"' in result and ":" in result:
        result = JSON_SECRET_RE.sub(r'"\1":"[REDACTED]"', result)
    if "=" in result or ":" in result:
        result = ENV_OR_YAML_SECRET_RE.sub(
            lambda m: f"{m.group(1)}{m.group(2)}{' ' if m.group(2) == ':' else ''}[REDACTED]",
            result,
        )
    if "eyJ" in result and "." in result:
        result = JWT_RE.sub("[REDACTED]", result)
    if "$2" in result:
        result = BCRYPT_HASH_RE.sub("[REDACTED]", result)
    if (
        "-" in result
        or "_" in result
        or ":" in result
        or "AIza" in result
        or "AKIA" in result
        or "ASIA" in result
    ):
        result = KNOWN_TOKEN_RE.sub("[REDACTED]", result)
    return result


def _scrub_secret_values(text: str, secret_values: list[str] | None = None) -> str:
    scrubbed = redact_secrets(text)
    if secret_values:
        for val in secret_values:
            if val:
                scrubbed = scrubbed.replace(val, "[REDACTED]")
    return scrubbed


# --- Live logs: "what is new since this cursor" ---------------------------------------------
# A cursor has one entry per container: its id, when it was started, the time of the last line
# that was read, and how many lines with exactly that time were read. Times are nanoseconds.
# It comes back from a client, so it is only compared with what Docker says and is never part
# of a Docker command.
LOG_CURSOR_RE = re.compile(
    r"1(?:\.[0-9a-f]{12}-[0-9]{1,19}-[0-9]{1,19}-[0-9]{1,6}){0,6}"
)
LOG_TIME_RE = re.compile(
    r"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2})(?:\.([0-9]{1,9}))?(Z|[+-][0-9]{2}:[0-9]{2})(?: |$)"
)
MAX_LOG_CONTAINERS = 6
# A secret over several lines is hidden for at most this many lines. As many older lines are
# read along with every answer, so its start is always seen.
LOG_CONTEXT_LINES = 250
MAX_LOG_READ_BYTES = 4 * 1024 * 1024
# Docker cuts longer lines into parts of 16 KB and puts a time between them.
MAX_LOG_RECORD_BYTES = 16 * 1024
PEM_BEGIN_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")
PEM_END_RE = re.compile(r"-----END [A-Z0-9 ]*PRIVATE KEY-----")
PEM_BODY_RE = re.compile(
    r"^\s*(?:[A-Za-z0-9+/=]{16,}|(?:Proc-Type|DEK-Info):.*)\s*$|[A-Za-z0-9+/]{40,}"
)
OPEN_QUOTED_SECRET_RE = re.compile(
    r"(?:key|token|secret|password|passwd|pass|passphrase|credential|auth)[A-Za-z0-9_]{0,64}[\"']?\s*[:=]\s*([\"'])(?:(?!\1).)*$",
    re.IGNORECASE,
)


def _log_time_ns(text: str) -> int | None:
    """Nanoseconds of the time Docker puts before a line, or None when there is none."""
    match = LOG_TIME_RE.match(text)
    if match is None:
        return None
    seconds, fraction, zone = match.groups()
    try:
        moment = datetime.fromisoformat(seconds + ("+00:00" if zone == "Z" else zone))
    except ValueError:
        return None
    return max(0, int(moment.timestamp())) * 10**9 + int((fraction or "0").ljust(9, "0"))


def _redact_log_lines(lines: list[tuple[str, bool]]) -> list[str | None]:
    """
    Redacts lines of one container that belong together, given as (text, was cut off). A private
    key or quoted secret over several lines is hidden even when its end is not written yet, so
    it cannot slip through between two answers. None means: part of the secret in a line before.
    """
    out: list[str | None] = []
    hide_until: re.Pattern[str] | None = None
    hide_left = 0
    for index, (line, was_cut) in enumerate(lines):
        if hide_until is not None and hide_left > 0:
            hide_left -= 1
            if hide_until.search(line):
                hide_until = None
            out.append(None)
            continue
        hide_until = None
        text = PEM_KEY_RE.sub("[REDACTED_PRIVATE_KEY]", line)
        begin = PEM_BEGIN_RE.search(text)
        if begin is not None:
            # An error message can name this header too. Then no key follows it.
            after = [text[begin.end():], *(item[0] for item in lines[index + 1 : index + 6])]
            if (
                len(after) == 1
                or any(PEM_BODY_RE.search(item) for item in after)
                or any(PEM_END_RE.search(item[0]) for item in lines[index + 1 : index + 1 + LOG_CONTEXT_LINES])
            ):
                text = text[: begin.start()] + "[REDACTED_PRIVATE_KEY]"
                hide_until = None if was_cut else PEM_END_RE
        else:
            has_quote = '"' in text or "'" in text
            quoted = OPEN_QUOTED_SECRET_RE.search(text) if has_quote else None
            if quoted is not None:
                text = text[: quoted.start(1)] + "[REDACTED]"
                hide_until = None if was_cut else re.compile(quoted.group(1))
        hide_left = LOG_CONTEXT_LINES if hide_until is PEM_END_RE else 50
        text = redact_secrets(text)
        if was_cut:
            # The end may hold the first half of a secret.
            text = text[: max(0, len(text) - 4096)]
        out.append(text)
    return out
