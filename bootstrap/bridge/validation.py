def validate_git_token(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Invalid GitHub access token format.")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if not GIT_TOKEN_PATTERN.match(trimmed):
        raise BridgeRequestError(400, "Invalid GitHub access token format.")
    return trimmed


def assert_github_host_for_token(repo_host: str, repo_port: int) -> None:
    if repo_host != "github.com" or repo_port != 443:
        raise BridgeRequestError(
            400,
            "GitHub access tokens can only be used with https://github.com repositories.",
        )


def validate_slug(raw: Any) -> str:
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'slug' must be a string.")
    if not SLUG_PATTERN.match(raw):
        raise BridgeRequestError(
            400,
            f'Invalid app slug "{raw}": must be 2-48 lowercase alphanumeric characters or hyphens.',
        )
    if raw in RESERVED_SLUGS:
        raise BridgeRequestError(400, f'Reserved app slug "{raw}" cannot be used.')
    return raw


def validate_domain(raw: Any) -> str:
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'domain' must be a string or null.")
    normalized = raw.strip().lower()
    if not DOMAIN_PATTERN.match(normalized):
        raise BridgeRequestError(400, f'Invalid domain name "{raw}".')
    try:
        ipaddress.ip_address(normalized)
        raise BridgeRequestError(400, "IP addresses cannot be used as domain names.")
    except ValueError:
        pass
    return normalized


def validate_extra_domains(raw: Any, main_domain: str | None) -> list[dict[str, Any]]:
    """Extra web addresses of an app. `redirect` sends visitors on to the main address."""
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise BridgeRequestError(400, "Field 'extraDomains' must be a list.")
    if raw and main_domain is None:
        raise BridgeRequestError(
            400, "A main web address is required before adding extra ones."
        )
    if len(raw) > MAX_EXTRA_DOMAINS:
        raise BridgeRequestError(
            400, f"An app cannot have more than {MAX_EXTRA_DOMAINS} extra web addresses."
        )
    seen = {main_domain}
    extras: list[dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict) or not isinstance(item.get("redirect"), bool):
            raise BridgeRequestError(
                400, "Each extra address needs a 'domain' and a true or false 'redirect'."
            )
        domain = validate_domain(item.get("domain"))
        if domain in seen:
            raise BridgeRequestError(400, f'Duplicate web address "{domain}".')
        seen.add(domain)
        extras.append({"domain": domain, "redirect": item["redirect"]})
    return extras


def validate_email(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'acmeEmail' must be a string or null.")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if not EMAIL_PATTERN.match(trimmed):
        raise BridgeRequestError(400, f'Invalid email address "{raw}".')
    return trimmed


def validate_port(raw: Any) -> int:
    if not isinstance(raw, int) or isinstance(raw, bool) or raw < 1 or raw > 65535:
        raise BridgeRequestError(
            400, "Field 'internalPort' must be an integer between 1 and 65535."
        )
    return raw


def validate_tail(raw: Any) -> int:
    if raw is None:
        return 100
    if (
        not isinstance(raw, int)
        or isinstance(raw, bool)
        or raw < 1
        or raw > MAX_TAIL_LINES
    ):
        raise BridgeRequestError(
            400, f"Field 'tail' must be an integer between 1 and {MAX_TAIL_LINES}."
        )
    return raw


def validate_probe_path(raw: Any) -> str:
    if raw is None:
        return "/"
    if not isinstance(raw, str):
        raise BridgeRequestError(
            400, "Field 'probePath' must be a valid HTTP path starting with '/'."
        )
    if (
        not raw
        or any(ch.isspace() for ch in raw)
        or not PROBE_PATH_PATTERN.match(raw)
    ):
        raise BridgeRequestError(
            400, "Field 'probePath' must be a valid HTTP path starting with '/'."
        )
    return raw


def validate_build_args(raw: Any) -> dict[str, str]:
    """
    Validates optional public build-time Docker build arguments (`NEXT_PUBLIC_*`,
    `VITE_*`, etc.). Strictly rejects server secrets, forbidden keys, and control
    characters so secrets can never be baked into Docker image layer history.
    """
    if raw is None:
        return {}
    if not isinstance(raw, dict):
        raise BridgeRequestError(400, "Field 'buildArgs' must be an object of key/value strings.")
    if len(raw) > MAX_BUILD_ARGS:
        raise BridgeRequestError(
            400, f"Too many buildArgs (max {MAX_BUILD_ARGS})."
        )
    out: dict[str, str] = {}
    total_bytes = 0
    for k, v in raw.items():
        if not isinstance(k, str) or not isinstance(v, str):
            raise BridgeRequestError(
                400, "Each entry in 'buildArgs' must have a string key and string value."
            )
        if not ENV_KEY_PATTERN.match(k):
            raise BridgeRequestError(400, f'Invalid buildArg key "{k}".')
        if k in DISALLOWED_ENV_EXACT or any(
            k.startswith(prefix) for prefix in DISALLOWED_ENV_PREFIXES
        ):
            raise BridgeRequestError(
                400, f'Reserved environment variable "{k}" cannot be used as a buildArg.'
            )
        if not any(k.startswith(prefix) for prefix in BUILD_TIME_PUBLIC_ENV_PREFIXES):
            raise BridgeRequestError(
                400,
                f'Build argument "{k}" is not an allowed public build-time variable (must start with NEXT_PUBLIC_, VITE_, PUBLIC_, NUXT_PUBLIC_, REACT_APP_, EXPO_PUBLIC_, or GATSBY_).',
            )
        if "\0" in v or "\n" in v or "\r" in v:
            raise BridgeRequestError(
                400, f'Build argument "{k}" cannot contain null bytes or newlines.'
            )
        entry_bytes = len(f"{k}={v}\n".encode("utf-8"))
        if total_bytes + entry_bytes > MAX_BUILD_ARGS_BYTES:
            raise BridgeRequestError(
                400, f"Total 'buildArgs' size exceeds {MAX_BUILD_ARGS_BYTES} bytes."
            )
        total_bytes += entry_bytes
        out[k] = v
    return out


def validate_git_branch(raw: Any) -> str | None:
    if raw is None:
        return None
    if not isinstance(raw, str):
        raise BridgeRequestError(400, "Field 'gitBranch' must be a string or null.")
    trimmed = raw.strip()
    if not trimmed:
        return None
    if (
        not GIT_BRANCH_PATTERN.match(trimmed)
        or trimmed.startswith("-")
        or trimmed.startswith("/")
        or trimmed.endswith("/")
        or trimmed.endswith(".lock")
        or ".." in trimmed
        or "//" in trimmed
        or "@{" in trimmed
    ):
        raise BridgeRequestError(400, f'Invalid Git branch name "{raw}".')
    return trimmed
