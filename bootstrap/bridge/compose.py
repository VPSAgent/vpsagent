def _strip_yaml_comment(line: str) -> str:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(line):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double:
            if idx == 0 or line[idx - 1].isspace():
                return line[:idx]
    return line


def _split_inline_yaml_list(inner: str) -> list[str]:
    items: list[str] = []
    buf: list[str] = []
    in_single = False
    in_double = False
    escaped = False
    for ch in inner:
        if escaped:
            buf.append(ch)
            escaped = False
            continue
        if ch == "\\" and in_double:
            buf.append(ch)
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
            buf.append(ch)
            continue
        if ch == '"' and not in_single:
            in_double = not in_double
            buf.append(ch)
            continue
        if ch == "," and not in_single and not in_double:
            items.append("".join(buf))
            buf.clear()
            continue
        buf.append(ch)
    if buf or items:
        items.append("".join(buf))
    return items


def _parse_yaml_scalar(raw: str) -> Any:
    val = raw.strip()
    if val == "":
        return None
    if val in ("true", "True", "TRUE"):
        return True
    if val in ("false", "False", "FALSE"):
        return False
    if val in ("null", "Null", "~"):
        return None
    if val.startswith("[") and val.endswith("]"):
        try:
            parsed = json.loads(val)
            if isinstance(parsed, list):
                return parsed
        except json.JSONDecodeError:
            pass
        inner = val[1:-1].strip()
        if not inner:
            return []
        return [_parse_yaml_scalar(part) for part in _split_inline_yaml_list(inner)]
    if (val.startswith('"') and val.endswith('"')) or (
        val.startswith("'") and val.endswith("'")
    ):
        if len(val) >= 2:
            if val.startswith('"'):
                try:
                    return json.loads(val)
                except json.JSONDecodeError:
                    return val[1:-1]
            return val[1:-1]
    if re.fullmatch(r"-?\d+", val):
        return int(val)
    if re.fullmatch(r"-?\d+\.\d+", val):
        return float(val)
    if val.startswith(("&", "*", "!")):
        raise BridgeRequestError(
            400, "YAML anchors, aliases, and custom tags are forbidden."
        )
    return val


def _split_yaml_mapping(text: str) -> tuple[str, str] | None:
    in_single = False
    in_double = False
    escaped = False
    for idx, ch in enumerate(text):
        if escaped:
            escaped = False
            continue
        if ch == "\\" and in_double:
            escaped = True
            continue
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == ":" and not in_single and not in_double:
            if idx + 1 == len(text) or text[idx + 1].isspace():
                return text[:idx].strip().strip("'\""), text[idx + 1 :].strip()
    return None


def parse_simple_yaml(content: str) -> dict[str, Any]:
    """
    Indentation-aware strict YAML subset parser for Locked Apartment Compose files.
    Rejects anchors, aliases, tags, multi-document streams, and tabs in indentation.
    """
    tokens: list[tuple[int, str]] = []
    for lineno, raw_line in enumerate(content.splitlines(), start=1):
        stripped_comment = _strip_yaml_comment(raw_line).rstrip()
        if not stripped_comment.strip():
            continue
        if stripped_comment.strip() in ("---", "..."):
            raise BridgeRequestError(400, "Multi-document YAML streams are forbidden.")
        leading = len(stripped_comment) - len(stripped_comment.lstrip(" "))
        if "\t" in stripped_comment[:leading] or stripped_comment.startswith("\t"):
            raise BridgeRequestError(
                400, f"Tabs are not permitted in YAML indentation (line {lineno})."
            )
        tokens.append((leading, stripped_comment[leading:]))

    if not tokens:
        raise BridgeRequestError(400, "docker-compose.yml cannot be empty.")

    def parse_block(index: int, expected_indent: int) -> tuple[Any, int]:
        if index >= len(tokens):
            return {}, index
        indent, text = tokens[index]
        if indent < expected_indent:
            return None, index

        if text.startswith("- ") or text == "-":
            items: list[Any] = []
            list_indent = indent
            while index < len(tokens):
                cur_indent, cur_text = tokens[index]
                if cur_indent != list_indent or not (
                    cur_text.startswith("- ") or cur_text == "-"
                ):
                    break
                after_dash = cur_text[1:].strip()
                index += 1
                if not after_dash:
                    nested, index = parse_block(index, list_indent + 1)
                    items.append(nested)
                    continue
                kv = _split_yaml_mapping(after_dash)
                if kv is not None:
                    key, val_part = kv
                    item_dict: dict[str, Any] = {}
                    if val_part == "":
                        nested, index = parse_block(index, list_indent + 2)
                        item_dict[key] = nested if nested is not None else {}
                    else:
                        item_dict[key] = _parse_yaml_scalar(val_part)
                    if index < len(tokens) and tokens[index][0] > list_indent:
                        more, index = parse_block(index, tokens[index][0])
                        if isinstance(more, dict):
                            item_dict.update(more)
                        else:
                            raise BridgeRequestError(
                                400, "Invalid list item mapping in Compose file."
                            )
                    items.append(item_dict)
                else:
                    items.append(_parse_yaml_scalar(after_dash))
            return items, index

        mapping: dict[str, Any] = {}
        map_indent = indent
        while index < len(tokens):
            cur_indent, cur_text = tokens[index]
            if cur_indent < map_indent:
                break
            if cur_indent > map_indent or cur_text.startswith("- ") or cur_text == "-":
                raise BridgeRequestError(
                    400, f"Invalid YAML structure near '{cur_text}'."
                )
            kv = _split_yaml_mapping(cur_text)
            if kv is None:
                raise BridgeRequestError(
                    400, f"Expected key: value mapping near '{cur_text}'."
                )
            key, val_part = kv
            if not key:
                raise BridgeRequestError(400, "Empty YAML key is not allowed.")
            index += 1
            if val_part == "":
                if index < len(tokens) and tokens[index][0] > map_indent:
                    nested, index = parse_block(index, tokens[index][0])
                    mapping[key] = nested
                else:
                    mapping[key] = {}
            else:
                mapping[key] = _parse_yaml_scalar(val_part)
        return mapping, index

    parsed, next_idx = parse_block(0, tokens[0][0])
    if next_idx != len(tokens) or not isinstance(parsed, dict):
        raise BridgeRequestError(
            400, "docker-compose.yml root must be a YAML mapping."
        )
    return parsed


def _unescape_double_quoted_env(inner: str) -> str:
    out: list[str] = []
    i = 0
    n = len(inner)
    while i < n:
        ch = inner[i]
        if ch == "\\" and i + 1 < n:
            nxt = inner[i + 1]
            if nxt == "n":
                out.append("\n")
            elif nxt == "r":
                out.append("\r")
            elif nxt == '"':
                out.append('"')
            elif nxt == "\\":
                out.append("\\")
            else:
                out.append("\\" + nxt)
            i += 2
            continue
        out.append(ch)
        i += 1
    return "".join(out)


def parse_and_validate_env_file(env_text: str, slug: str) -> dict[str, str]:
    env_map: dict[str, str] = {}
    for lineno, raw_line in enumerate(env_text.splitlines(), start=1):
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        if "=" not in line:
            raise BridgeRequestError(400, f"Invalid .env syntax at line {lineno}.")
        key, val = line.split("=", 1)
        key = key.strip()
        val = val.strip()
        if not ENV_KEY_PATTERN.match(key):
            raise BridgeRequestError(
                400, f'Invalid .env key "{key}" at line {lineno}.'
            )
        if key in DISALLOWED_ENV_EXACT or key.startswith(DISALLOWED_ENV_PREFIXES):
            raise BridgeRequestError(
                400, f'Forbidden environment variable "{key}" in app .env.'
            )
        if "\x00" in val:
            raise BridgeRequestError(
                400, f'Invalid null byte in .env value for "{key}".'
            )
        if len(val) >= 2 and val.startswith("'") and val.endswith("'"):
            val = val[1:-1]
        elif len(val) >= 2 and val.startswith('"') and val.endswith('"'):
            val = _unescape_double_quoted_env(val[1:-1])
        env_map[key] = val

    if "APP_SLUG" in env_map and env_map["APP_SLUG"] != slug:
        raise BridgeRequestError(
            400,
            f'App .env APP_SLUG="{env_map["APP_SLUG"]}" does not match slug "{slug}".',
        )
    if "APP_PORT" in env_map and env_map["APP_PORT"]:
        try:
            validate_port(int(env_map["APP_PORT"]))
        except ValueError as exc:
            raise BridgeRequestError(400, "Invalid APP_PORT in app .env.") from exc
    if "APP_IMAGE" in env_map and env_map["APP_IMAGE"]:
        if "$" in env_map["APP_IMAGE"] or not IMAGE_REF_PATTERN.match(
            env_map["APP_IMAGE"]
        ):
            raise BridgeRequestError(400, "Invalid APP_IMAGE in app .env.")
    return env_map


def _resolve_allowed_vars(
    value: str, env_map: dict[str, str], allowed_vars: frozenset[str] | set[str], field: str
) -> str:
    if "$" not in value:
        return value

    out: list[str] = []
    pos = 0
    for match in INTERPOLATION_RE.finditer(value):
        literal_prefix = value[pos : match.start()]
        if "$" in literal_prefix:
            raise BridgeRequestError(
                400, f"Unsupported variable expansion syntax in Compose {field}."
            )
        out.append(literal_prefix)

        var_name = match.group(1)
        default_val = match.group(2)
        if var_name not in allowed_vars:
            raise BridgeRequestError(
                400, f'Disallowed variable "${{{var_name}}}" in Compose {field}.'
            )
        if var_name in env_map and env_map[var_name] != "":
            out.append(env_map[var_name])
        elif default_val is not None:
            out.append(default_val)
        else:
            raise BridgeRequestError(
                400, f'Missing variable "{var_name}" referenced in Compose {field}.'
            )
        pos = match.end()

    trailing = value[pos:]
    if "$" in trailing:
        raise BridgeRequestError(
            400, f"Unsupported variable expansion syntax in Compose {field}."
        )
    out.append(trailing)
    return "".join(out)


def _validate_cpus(raw: Any, slug: str, svc_name: str) -> str:
    if raw is None or isinstance(raw, bool):
        raise BridgeRequestError(
            400,
            f'Compose isolation policy rejected "{slug}": service "{svc_name}" must specify cpus.',
        )
    try:
        val = float(str(raw).strip())
    except ValueError as exc:
        raise BridgeRequestError(
            400, f'Invalid cpus value for service "{svc_name}".'
        ) from exc
    if val < 0.05 or val > 64.0:
        raise BridgeRequestError(
            400, f'cpus for service "{svc_name}" must be between 0.05 and 64.0.'
        )
    return str(raw).strip()


def _validate_mem_limit(raw: Any, slug: str, svc_name: str) -> str:
    if raw is None or isinstance(raw, bool):
        raise BridgeRequestError(
            400,
            f'Compose isolation policy rejected "{slug}": service "{svc_name}" must specify mem_limit.',
        )
    text = str(raw).strip()
    m = MEM_LIMIT_PATTERN.match(text)
    if not m:
        raise BridgeRequestError(
            400, f'Invalid mem_limit "{raw}" for service "{svc_name}".'
        )
    num = int(m.group(1))
    unit = m.group(2).lower()
    if unit == "g":
        mb = num * 1024
    elif unit == "m":
        mb = num
    elif unit == "k":
        mb = num / 1024.0
    else:
        mb = num / (1024.0 * 1024.0)
    if mb < 16 or mb > 131072:
        raise BridgeRequestError(
            400, f'mem_limit for service "{svc_name}" must be between 16m and 131072m.'
        )
    return text


def _validate_pids_limit(raw: Any, svc_name: str) -> int:
    """Caps how many processes a service may start (fork-bomb protection)."""
    if raw is None:
        return DEFAULT_PIDS_LIMIT
    if isinstance(raw, bool) or not isinstance(raw, int):
        raise BridgeRequestError(
            400, f'pids_limit for service "{svc_name}" must be an integer.'
        )
    if raw < MIN_PIDS_LIMIT or raw > MAX_PIDS_LIMIT:
        raise BridgeRequestError(
            400,
            f'pids_limit for service "{svc_name}" must be between {MIN_PIDS_LIMIT} and {MAX_PIDS_LIMIT}.',
        )
    return raw


def _validate_shm_size(raw: Any, svc_name: str) -> str:
    """Bounds shared memory so an app cannot pin a large slice of host RAM via /dev/shm."""
    if isinstance(raw, bool) or not isinstance(raw, (str, int)):
        raise BridgeRequestError(
            400, f'shm_size for service "{svc_name}" must be a size such as "512m".'
        )
    text = str(raw).strip()
    m = SHM_SIZE_PATTERN.match(text)
    if not m:
        raise BridgeRequestError(
            400, f'Invalid shm_size "{raw}" for service "{svc_name}".'
        )
    num = int(m.group(1))
    unit = m.group(2).lower()
    if unit == "g":
        mb = num * 1024.0
    elif unit == "m":
        mb = float(num)
    elif unit == "k":
        mb = num / 1024.0
    else:
        mb = num / (1024.0 * 1024.0)
    if mb < MIN_SHM_SIZE_MB or mb > MAX_SHM_SIZE_MB:
        raise BridgeRequestError(
            400,
            f'shm_size for service "{svc_name}" must be between {MIN_SHM_SIZE_MB}m and {MAX_SHM_SIZE_MB}m.',
        )
    return text


def _validate_logging(raw: Any, svc_name: str) -> dict[str, Any]:
    """Forces bounded, rotated container logs so a chatty app cannot fill the disk."""
    if raw is None:
        return {
            "driver": "json-file",
            "options": {
                "max-size": DEFAULT_LOG_MAX_SIZE,
                "max-file": DEFAULT_LOG_MAX_FILE,
            },
        }
    if not isinstance(raw, dict) or set(raw.keys()) - {"driver", "options"}:
        raise BridgeRequestError(
            400, f'Invalid logging configuration for service "{svc_name}".'
        )
    driver = raw.get("driver", "json-file")
    if driver not in ALLOWED_LOGGING_DRIVERS:
        raise BridgeRequestError(
            400,
            f'Service "{svc_name}" logging driver must be one of: {", ".join(sorted(ALLOWED_LOGGING_DRIVERS))}.',
        )
    options = raw.get("options") or {}
    if not isinstance(options, dict) or set(options.keys()) - {"max-size", "max-file"}:
        raise BridgeRequestError(
            400,
            f'Service "{svc_name}" logging options may only set max-size and max-file.',
        )
    max_size = str(options.get("max-size", DEFAULT_LOG_MAX_SIZE)).strip()
    m_size = LOG_MAX_SIZE_PATTERN.match(max_size)
    if not m_size:
        raise BridgeRequestError(
            400, f'Invalid logging max-size "{max_size}" for service "{svc_name}".'
        )
    size_mb = int(m_size.group(1)) / (1024.0 if m_size.group(2).lower() == "k" else 1.0)
    if size_mb <= 0 or size_mb > MAX_LOG_SIZE_MB:
        raise BridgeRequestError(
            400,
            f'logging max-size for service "{svc_name}" must be at most {MAX_LOG_SIZE_MB}m.',
        )
    max_file = str(options.get("max-file", DEFAULT_LOG_MAX_FILE)).strip()
    if not max_file.isdigit() or not (1 <= int(max_file) <= MAX_LOG_FILES):
        raise BridgeRequestError(
            400,
            f'logging max-file for service "{svc_name}" must be between 1 and {MAX_LOG_FILES}.',
        )
    return {"driver": driver, "options": {"max-size": max_size, "max-file": max_file}}


def _validate_no_symlink_volume_source(app_dir: str, rel_path: str, slug: str) -> str:
    real_app_dir = os.path.realpath(app_dir)
    current = real_app_dir
    for part in rel_path.replace("\\", "/").split("/"):
        if not part or part == ".":
            continue
        current = os.path.join(current, part)
        if os.path.islink(current):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: volume mount path "{rel_path}" for "{slug}" contains a symlink.',
            )
    real_target = os.path.realpath(current)
    if real_target != real_app_dir and not real_target.startswith(
        real_app_dir + os.sep
    ):
        raise BridgeRequestError(
            400,
            f'Security boundary violation: volume mount path "{rel_path}" for "{slug}" escapes workspace.',
        )
    return current


T3_PAIR_BASE_DIR = "/home/dev/.t3"
T3_PAIR_MAX_TTL_MINUTES = 60
T3_PAIR_TIMEOUT_S = 60
_ANSI_ESCAPE_RE = re.compile(r"\x1b\[[0-9;]*[A-Za-z]")
# Agent screens of the T3 Code template (templates/t3-code/screens.py). Always this fixed program
# from the image, and without anything from the kept home folder that agents can change.
T3_SCREENS_ARGV = ("/usr/bin/python3", "-I", "/usr/local/bin/t3-screens")
T3_SCREENS_TIMEOUT_S = 15
# The same number is in apps/api/src/agent-screens.ts.
MAX_SCREEN_VIEWERS = 8
# A program in the app that takes no input for this long is stuck, and its viewer has to go.
SCREEN_INPUT_TIMEOUT_S = 10
_T3_SCREEN_ID_RE = re.compile(r"[A-Za-z0-9_-]{22}")

_T3_PAIR_URL_RE = re.compile(r"Pairing URL:\s*(https?://\S+)", re.IGNORECASE)
_T3_PAIR_FRAGMENT_URL_RE = re.compile(r"(https?://\S*/pair#token=\S+)", re.IGNORECASE)
_T3_PAIR_TOKEN_LINE_RE = re.compile(r"^\s*Token:\s*(\S+)\s*$", re.IGNORECASE | re.MULTILINE)
_T3_PAIR_SAFE_TOKEN_RE = re.compile(r"^[A-Za-z0-9._~+/=-]{8,512}$")
_T3_PAIR_SAFE_URL_RE = re.compile(r"^https?://[A-Za-z0-9.\-:\[\]]+(/[A-Za-z0-9._~%/-]*)?#token=[A-Za-z0-9._~+/=-]{8,512}$")


def parse_t3_pair_output(output: str) -> dict[str, str] | None:
    """
    Extracts `{pairingUrl, token}` from `t3 pair` output. Returns None unless both look
    like a real credential: redaction placeholders such as "[REDACTED]" are rejected.
    """
    clean = _ANSI_ESCAPE_RE.sub("", output or "")
    if "[REDACTED" in clean:
        return None
    url_m = _T3_PAIR_URL_RE.search(clean) or _T3_PAIR_FRAGMENT_URL_RE.search(clean)
    if not url_m:
        return None
    url = url_m.group(1).strip()
    if not _T3_PAIR_SAFE_URL_RE.match(url):
        return None
    fragment_token = url.split("#token=", 1)[1]
    tok_m = _T3_PAIR_TOKEN_LINE_RE.search(clean)
    token = tok_m.group(1) if tok_m else fragment_token
    if not _T3_PAIR_SAFE_TOKEN_RE.match(token) or token != fragment_token:
        return None
    return {"pairingUrl": url, "token": token}


def _chown_tree_no_follow(
    root: str,
    uid: int,
    gid: int,
    exclude_paths: frozenset[str] = frozenset(),
    *,
    skip_matching: bool = False,
) -> None:
    """
    Recursively chowns `root` without ever following a symlink. On Linux this walks with
    directory file descriptors (os.fwalk) so a running workload swapping a folder for a
    symlink mid-walk cannot redirect the ownership change outside the app's storage.
    Directories listed in `exclude_paths` (other services' storage, e.g. a Postgres
    companion's data/postgres) are skipped entirely; their own service prepares them.
    `root` itself is updated last so its ownership only matches once the whole walk finishes.
    """
    norm_root = os.path.normpath(root)
    norm_excludes = {os.path.normpath(p) for p in exclude_paths}

    def needs_chown(st: os.stat_result) -> bool:
        return not skip_matching or st.st_uid != uid or st.st_gid != gid

    if hasattr(os, "fwalk"):
        root_dirfd: int | None = None
        try:
            for dirpath, dirnames, filenames, dirfd in os.fwalk(root, follow_symlinks=False):
                norm_dir = os.path.normpath(dirpath)
                if norm_dir in norm_excludes:
                    dirnames[:] = []
                    continue
                dirnames[:] = [
                    d for d in dirnames
                    if os.path.normpath(os.path.join(dirpath, d)) not in norm_excludes
                ]
                if norm_dir == norm_root:
                    # Keep an O_PATH-free dup of root's fd so we chown root last as an atomic marker.
                    root_dirfd = os.dup(dirfd)
                elif needs_chown(os.fstat(dirfd)):
                    os.chown(dirfd, uid, gid)
                for name in filenames:
                    try:
                        if skip_matching:
                            st = os.stat(name, dir_fd=dirfd, follow_symlinks=False)
                            if st.st_uid == uid and st.st_gid == gid:
                                continue
                        os.chown(name, uid, gid, dir_fd=dirfd, follow_symlinks=False)
                    except FileNotFoundError:
                        continue
            if root_dirfd is not None and needs_chown(os.fstat(root_dirfd)):
                os.chown(root_dirfd, uid, gid)
        finally:
            if root_dirfd is not None:
                os.close(root_dirfd)
        return
    # Fallback (non-Linux dev hosts): path-based walk that still never follows links.
    for root_dir, dirs, files in os.walk(root):
        norm_dir = os.path.normpath(root_dir)
        if norm_dir in norm_excludes:
            dirs[:] = []
            continue
        dirs[:] = [
            d for d in dirs
            if os.path.normpath(os.path.join(root_dir, d)) not in norm_excludes
            and not os.path.islink(os.path.join(root_dir, d))
        ]
        if os.path.islink(root_dir):
            continue
        if norm_dir != norm_root and needs_chown(os.lstat(root_dir)):
            os.chown(root_dir, uid, gid, follow_symlinks=False)
        for f in files:
            p = os.path.join(root_dir, f)
            if not os.path.islink(p):
                if not skip_matching or needs_chown(os.lstat(p)):
                    os.chown(p, uid, gid, follow_symlinks=False)
    if not os.path.islink(root) and needs_chown(os.lstat(root)):
        os.chown(root, uid, gid, follow_symlinks=False)


def _prepare_service_volume_dir(
    app_dir: str,
    rel_path: str,
    user_spec: str | None,
    slug: str,
    exclude_rel_paths: frozenset[str] = frozenset(),
    *,
    recursive_chown: bool = True,
) -> str:
    """
    Validates a relative volume mount source has no symlinks and prepares private
    host storage ownership for non-root services (e.g. Postgres 70:70, Redis 999:999).
    When `recursive_chown` is False (routine app starts), skips the recursive walk if
    the directory already existed with the target uid:gid so startup stays O(1) even
    on multi-gigabyte workspaces.
    """
    abs_src = _validate_no_symlink_volume_source(app_dir, rel_path, slug)
    was_created = not os.path.exists(abs_src)
    parts = [p for p in rel_path.replace("\\", "/").split("/") if p and p != "."]
    if parts:
        # Ensure top-level ./data or ./workspace is traversable by non-root companion UIDs
        top_dir = os.path.join(os.path.realpath(app_dir), parts[0])
        if not os.path.exists(top_dir):
            os.makedirs(top_dir, mode=0o755, exist_ok=True)
        if len(parts) > 1:
            try:
                os.chmod(top_dir, 0o755)
            except OSError:
                pass
    if not os.path.exists(abs_src):
        os.makedirs(abs_src, mode=0o700 if user_spec else 0o750, exist_ok=True)

    if user_spec:
        m = NUMERIC_USER_PATTERN.match(user_spec)
        if m:
            uid = int(m.group(1))
            gid = int(m.group(2)) if m.group(2) is not None else uid
            try:
                os.chmod(abs_src, 0o700)
            except OSError:
                pass
            if hasattr(os, "geteuid") and os.geteuid() == 0:
                needs_walk = recursive_chown or was_created
                if not needs_walk:
                    try:
                        st = os.lstat(abs_src)
                        needs_walk = st.st_uid != uid or st.st_gid != gid
                    except OSError:
                        needs_walk = True
                if needs_walk:
                    real_app_dir = os.path.realpath(app_dir)
                    exclude_abs = frozenset(
                        os.path.join(real_app_dir, *[q for q in ex.split("/") if q and q != "."])
                        for ex in exclude_rel_paths
                    )
                    _chown_tree_no_follow(
                        abs_src,
                        uid,
                        gid,
                        exclude_abs,
                        skip_matching=not recursive_chown,
                    )
    return abs_src


def _escape_compose_dollars(value: Any) -> Any:
    """Escape literal `$` as `$$` in rendered Compose values so Docker Compose never re-interpolates."""
    if isinstance(value, str):
        return value.replace("$", "$$")
    if isinstance(value, list):
        return [_escape_compose_dollars(item) for item in value]
    if isinstance(value, dict):
        return {k: _escape_compose_dollars(v) for k, v in value.items()}
    return value


def _validate_gpu_env_value(key: str, raw: Any, svc_name: str) -> str:
    if not isinstance(raw, str):
        raise BridgeRequestError(
            400, f'GPU setting "{key}" for service "{svc_name}" must be a string.'
        )
    value = raw.strip()
    if key == "NVIDIA_VISIBLE_DEVICES":
        if value not in ALLOWED_NVIDIA_VISIBLE_DEVICES:
            raise BridgeRequestError(
                400,
                f'Unsupported NVIDIA_VISIBLE_DEVICES "{raw}" for service "{svc_name}".',
            )
        return value
    if key == "NVIDIA_DRIVER_CAPABILITIES":
        parts = [part.strip() for part in value.split(",")]
        if (
            not parts
            or any(not part or part not in ALLOWED_NVIDIA_DRIVER_CAPABILITIES for part in parts)
            or len(set(parts)) != len(parts)
        ):
            raise BridgeRequestError(
                400,
                f'Unsupported NVIDIA_DRIVER_CAPABILITIES "{raw}" for service "{svc_name}".',
            )
        return ",".join(parts)
    raise BridgeRequestError(400, f'Forbidden Compose environment key "{key}".')


def validate_and_render_compose(
    compose_text: str,
    slug: str,
    app_dir: str,
    env_map: dict[str, str],
    env_file_override: str | None,
    *,
    prepare_volumes: bool = False,
    recursive_chown: bool = True,
    default_docker_runtime: str | None = None,
) -> dict[str, Any]:
    """
    Structurally validates every section of an app's docker-compose.yml against
    Locked Apartment boundaries and returns a self-contained JSON-serializable
    Compose structure with canonical host paths inside `app_dir`.
    """
    doc = parse_simple_yaml(compose_text)
    unknown_top = set(doc.keys()) - ALLOWED_TOP_LEVEL_COMPOSE_KEYS
    if unknown_top:
        raise BridgeRequestError(
            400,
            f"Unsupported top-level Compose keys: {', '.join(sorted(unknown_top))}.",
        )

    networks = doc.get("networks")
    if not isinstance(networks, dict) or set(networks.keys()) != {"app_net"}:
        raise BridgeRequestError(
            400,
            'Compose networks must define only isolated bridge network "app_net".',
        )
    app_net_cfg = networks["app_net"]
    if app_net_cfg is not None:
        if not isinstance(app_net_cfg, dict):
            raise BridgeRequestError(400, "Invalid app_net configuration.")
        if set(app_net_cfg.keys()) - {"driver"}:
            raise BridgeRequestError(400, "app_net may only specify driver: bridge.")
        if app_net_cfg.get("driver", "bridge") != "bridge":
            raise BridgeRequestError(400, "app_net must use driver: bridge.")

    services = doc.get("services")
    if not isinstance(services, dict) or not (1 <= len(services) <= 4):
        raise BridgeRequestError(
            400, "Compose services must contain 1-4 service definitions."
        )

    service_names = set(str(k) for k in services.keys())
    vars_ctx = {"APP_SLUG": slug, **env_map}

    # Volume sources per service ("data/postgres", ...), so preparing one service's
    # storage never re-owns another service's nested storage (e.g. app ./data vs.
    # Postgres ./data/postgres).
    volume_sources_by_service: dict[str, list[str]] = {}
    for _svc_name, _svc_cfg in services.items():
        _srcs: list[str] = []
        if isinstance(_svc_cfg, dict) and isinstance(_svc_cfg.get("volumes"), list):
            for _vol in _svc_cfg["volumes"]:
                if isinstance(_vol, str) and _vol.startswith("./") and ":" in _vol:
                    _srcs.append(os.path.normpath(_vol.split(":", 1)[0][2:]).replace("\\", "/"))
        volume_sources_by_service[str(_svc_name)] = _srcs
    rendered_services: dict[str, Any] = {}

    for svc_name, svc_cfg in services.items():
        svc_key = str(svc_name)
        if not SERVICE_NAME_PATTERN.match(svc_key) or not isinstance(svc_cfg, dict):
            raise BridgeRequestError(
                400, f'Invalid Compose service definition "{svc_key}".'
            )
        forbidden_keys = set(svc_cfg.keys()) - ALLOWED_SERVICE_KEYS
        if forbidden_keys:
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": forbidden keys ({", ".join(sorted(forbidden_keys))}).',
            )

        out_svc: dict[str, Any] = dict(svc_cfg)

        uses_nvidia_gpu = False
        if "runtime" in svc_cfg:
            raw_runtime = svc_cfg.get("runtime")
            if svc_key != "app":
                raise BridgeRequestError(
                    400,
                    f'Compose isolation policy rejected "{slug}": only the main "app" service may set runtime.',
                )
            if not isinstance(raw_runtime, str) or raw_runtime.strip() != ALLOWED_GPU_RUNTIME:
                raise BridgeRequestError(
                    400,
                    f'Compose isolation policy rejected "{slug}": unsupported runtime "{raw_runtime}". Only "{ALLOWED_GPU_RUNTIME}" is allowed.',
                )
            out_svc["runtime"] = ALLOWED_GPU_RUNTIME
            uses_nvidia_gpu = True

        raw_image = svc_cfg.get("image")
        if not isinstance(raw_image, str):
            raise BridgeRequestError(
                400, f'Service "{svc_key}" must specify an image.'
            )
        resolved_image = _resolve_allowed_vars(
            raw_image, vars_ctx, {"APP_IMAGE"}, f"{svc_key}.image"
        )
        if not IMAGE_REF_PATTERN.match(resolved_image):
            raise BridgeRequestError(
                400, f'Invalid Docker image reference "{resolved_image}".'
            )
        out_svc["image"] = resolved_image

        if "container_name" in svc_cfg:
            raw_cname = svc_cfg["container_name"]
            if not isinstance(raw_cname, str):
                raise BridgeRequestError(400, "container_name must be a string.")
            resolved_cname = _resolve_allowed_vars(
                raw_cname, vars_ctx, {"APP_SLUG"}, f"{svc_key}.container_name"
            )
            expected_prefix = f"vpsagent-app-{slug}"
            if resolved_cname != expected_prefix and not resolved_cname.startswith(
                f"{expected_prefix}-"
            ):
                raise BridgeRequestError(
                    400,
                    f'container_name "{resolved_cname}" must be scoped to "{expected_prefix}".',
                )
            out_svc["container_name"] = resolved_cname

        if "user" in svc_cfg:
            raw_user = str(svc_cfg["user"]).strip()
            m_user = NUMERIC_USER_PATTERN.match(raw_user)
            if not m_user:
                raise BridgeRequestError(
                    400,
                    f'Service "{svc_key}" user must be numeric non-root "uid" or "uid:gid".',
                )
            uid = int(m_user.group(1))
            gid = int(m_user.group(2)) if m_user.group(2) is not None else None
            if uid < 1 or (gid is not None and gid < 1):
                raise BridgeRequestError(
                    400, f'Service "{svc_key}" cannot run as root user "{raw_user}".'
                )
            out_svc["user"] = raw_user

        out_svc["cpus"] = _validate_cpus(svc_cfg.get("cpus"), slug, svc_key)
        out_svc["mem_limit"] = _validate_mem_limit(
            svc_cfg.get("mem_limit"), slug, svc_key
        )
        out_svc["pids_limit"] = _validate_pids_limit(svc_cfg.get("pids_limit"), svc_key)
        if "shm_size" in svc_cfg:
            out_svc["shm_size"] = _validate_shm_size(svc_cfg["shm_size"], svc_key)
        out_svc["logging"] = _validate_logging(svc_cfg.get("logging"), svc_key)

        cap_drop = svc_cfg.get("cap_drop")
        if not isinstance(cap_drop, list) or "ALL" not in [
            str(c).upper() for c in cap_drop
        ]:
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": cap_drop must include ALL.',
            )

        sec_opt = svc_cfg.get("security_opt")
        if not isinstance(sec_opt, list):
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": security_opt must include no-new-privileges:true.',
            )
        sec_strings = [str(s) for s in sec_opt]
        if "no-new-privileges:true" not in sec_strings or any(
            "unconfined" in s.lower() for s in sec_strings
        ):
            raise BridgeRequestError(
                400,
                f'Compose isolation policy rejected "{slug}": insecure security_opt.',
            )

        svc_nets = svc_cfg.get("networks")
        if svc_nets != ["app_net"] and (
            not isinstance(svc_nets, dict) or set(svc_nets.keys()) != {"app_net"}
        ):
            raise BridgeRequestError(
                400,
                f'Service "{svc_key}" may only connect to isolated network app_net.',
            )

        if "depends_on" in svc_cfg:
            deps = svc_cfg["depends_on"]
            if isinstance(deps, list):
                for dep in deps:
                    dep_name = str(dep)
                    if dep_name not in service_names or dep_name == svc_key:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" has invalid depends_on target "{dep_name}".',
                        )
            elif isinstance(deps, dict):
                for dep_name, dep_cfg in deps.items():
                    dep_str = str(dep_name)
                    if dep_str not in service_names or dep_str == svc_key:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" has invalid depends_on target "{dep_str}".',
                        )
                    if not isinstance(dep_cfg, dict) or set(dep_cfg.keys()) - {
                        "condition"
                    }:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" depends_on.{dep_str} only supports condition.',
                        )
                    cond = dep_cfg.get("condition", "service_started")
                    if cond not in ALLOWED_DEPENDS_ON_CONDITIONS:
                        raise BridgeRequestError(
                            400,
                            f'Service "{svc_key}" depends_on.{dep_str} has unsupported condition "{cond}".',
                        )
            else:
                raise BridgeRequestError(
                    400, f'Service "{svc_key}" depends_on must be a list or mapping.'
                )

        if "command" in svc_cfg:
            cmd_val = svc_cfg["command"]
            if isinstance(cmd_val, list):
                out_svc["command"] = [
                    _resolve_allowed_vars(
                        str(part),
                        vars_ctx,
                        ALLOWED_COMMAND_INTERPOLATION_VARS,
                        f"{svc_key}.command",
                    )
                    for part in cmd_val
                ]
            elif isinstance(cmd_val, str):
                out_svc["command"] = _resolve_allowed_vars(
                    cmd_val,
                    vars_ctx,
                    ALLOWED_COMMAND_INTERPOLATION_VARS,
                    f"{svc_key}.command",
                )
            else:
                raise BridgeRequestError(400, "command must be a string or list.")

        uses_app_env_file = False
        if "env_file" in svc_cfg:
            env_files = svc_cfg["env_file"]
            if not isinstance(env_files, list):
                raise BridgeRequestError(400, "env_file must be a list.")
            for entry in env_files:
                if isinstance(entry, str):
                    if entry != ".env":
                        raise BridgeRequestError(
                            400, "env_file may only reference '.env'."
                        )
                    uses_app_env_file = True
                elif isinstance(entry, dict):
                    if (
                        set(entry.keys()) - {"path", "required"}
                        or entry.get("path") != ".env"
                    ):
                        raise BridgeRequestError(
                            400, "env_file entries may only reference path '.env'."
                        )
                    req_flag = entry.get("required", True)
                    if not isinstance(req_flag, bool):
                        raise BridgeRequestError(
                            400, "env_file.required must be a boolean."
                        )
                    uses_app_env_file = True
                else:
                    raise BridgeRequestError(400, "Invalid env_file entry.")
            # Never pass `.env` to Docker Compose `env_file` (which expands `${VAR}` inside
            # double quotes). Instead inject parsed literal `env_map` values directly into
            # `environment` and escape `$` -> `$$` so every quote, newline, backslash, and
            # `$` arrives verbatim in the container.
            out_svc.pop("env_file", None)

        explicit_env: dict[str, Any] = {}
        if "environment" in svc_cfg:
            env_section = svc_cfg["environment"]
            if isinstance(env_section, dict):
                for ek, ev in env_section.items():
                    ek_str = str(ek)
                    if uses_nvidia_gpu and ek_str in GPU_MANAGED_ENV_KEYS:
                        explicit_env[ek_str] = _validate_gpu_env_value(ek_str, ev, svc_key)
                        continue
                    if ek_str in DISALLOWED_ENV_EXACT or ek_str.startswith(
                        DISALLOWED_ENV_PREFIXES
                    ):
                        raise BridgeRequestError(
                            400, f'Forbidden Compose environment key "{ek_str}".'
                        )
                    if isinstance(ev, str):
                        explicit_env[ek_str] = _resolve_allowed_vars(
                            ev,
                            vars_ctx,
                            ALLOWED_ENV_INTERPOLATION_VARS,
                            f"{svc_key}.environment.{ek_str}",
                        )
                    else:
                        explicit_env[ek_str] = ev
            elif isinstance(env_section, list):
                for item in env_section:
                    item_str = str(item)
                    if "=" not in item_str:
                        raise BridgeRequestError(
                            400, f'Compose environment entry "{item_str}" must be KEY=VALUE.'
                        )
                    k, v = item_str.split("=", 1)
                    k = k.strip()
                    if uses_nvidia_gpu and k in GPU_MANAGED_ENV_KEYS:
                        explicit_env[k] = _validate_gpu_env_value(k, v, svc_key)
                        continue
                    if k in DISALLOWED_ENV_EXACT or k.startswith(
                        DISALLOWED_ENV_PREFIXES
                    ):
                        raise BridgeRequestError(
                            400, f'Forbidden Compose environment key "{k}".'
                        )
                    explicit_env[k] = _resolve_allowed_vars(
                        v,
                        vars_ctx,
                        ALLOWED_ENV_INTERPOLATION_VARS,
                        f"{svc_key}.environment.{k}",
                    )
            else:
                raise BridgeRequestError(
                    400, "environment must be a mapping or list."
                )

        if uses_nvidia_gpu:
            explicit_env.setdefault("NVIDIA_VISIBLE_DEVICES", DEFAULT_NVIDIA_VISIBLE_DEVICES)
            explicit_env.setdefault(
                "NVIDIA_DRIVER_CAPABILITIES", DEFAULT_NVIDIA_DRIVER_CAPABILITIES
            )
        elif (default_docker_runtime or "").strip().lower() == ALLOWED_GPU_RUNTIME:
            # When the host's default Docker runtime is "nvidia", images with
            # NVIDIA_VISIBLE_DEVICES baked in must not silently inherit the GPU
            # while this app's GPU setting is off.
            explicit_env["NVIDIA_VISIBLE_DEVICES"] = "void"

        if uses_app_env_file or explicit_env:
            merged_env: dict[str, Any] = {}
            if uses_app_env_file:
                merged_env.update(env_map)
            merged_env.update(explicit_env)
            out_svc["environment"] = merged_env

        if "volumes" in svc_cfg:
            vols = svc_cfg["volumes"]
            if not isinstance(vols, list):
                raise BridgeRequestError(400, "volumes must be a list.")
            rewritten_vols: list[str] = []
            for vol in vols:
                if not isinstance(vol, str) or "$" in vol or ".." in vol:
                    raise BridgeRequestError(
                        400,
                        f'Compose isolation policy rejected "{slug}": unsafe volume mount.',
                    )
                if not RELATIVE_MOUNT_PATTERN.match(vol):
                    raise BridgeRequestError(
                        400,
                        f'Compose isolation policy rejected "{slug}": volume "{vol}" escapes ./data or ./workspace.',
                    )
                rel_src, rest = vol.split(":", 1)
                if prepare_volumes:
                    own_rel = os.path.normpath(rel_src[2:]).replace("\\", "/")
                    nested_other = frozenset(
                        other
                        for other_svc, other_srcs in volume_sources_by_service.items()
                        if other_svc != svc_key
                        for other in other_srcs
                        if other != own_rel and other.startswith(own_rel + "/")
                    )
                    abs_src = _prepare_service_volume_dir(
                        app_dir,
                        rel_src[2:],
                        out_svc.get("user"),
                        slug,
                        nested_other,
                        recursive_chown=recursive_chown,
                    )
                else:
                    abs_src = _validate_no_symlink_volume_source(
                        app_dir, rel_src[2:], slug
                    )
                rewritten_vols.append(f"{abs_src}:{rest}")
            out_svc["volumes"] = rewritten_vols

        if "healthcheck" in svc_cfg:
            hc = svc_cfg["healthcheck"]
            if not isinstance(hc, dict) or (set(hc.keys()) - ALLOWED_HEALTHCHECK_KEYS):
                raise BridgeRequestError(400, "Invalid healthcheck configuration.")
            hc_allowed = {"APP_PORT", "APP_SLUG", "POSTGRES_USER", "POSTGRES_DB"}
            if isinstance(hc.get("test"), str):
                hc_copy = dict(hc)
                hc_copy["test"] = _resolve_allowed_vars(
                    hc["test"], vars_ctx, hc_allowed, f"{svc_key}.healthcheck.test"
                )
                out_svc["healthcheck"] = hc_copy
            elif isinstance(hc.get("test"), list):
                hc_copy = dict(hc)
                hc_copy["test"] = [
                    _resolve_allowed_vars(
                        str(part),
                        vars_ctx,
                        hc_allowed,
                        f"{svc_key}.healthcheck.test",
                    )
                    for part in hc["test"]
                ]
                out_svc["healthcheck"] = hc_copy

        rendered_services[svc_key] = _escape_compose_dollars(out_svc)

    return {
        "services": rendered_services,
        "networks": {"app_net": {"driver": "bridge"}},
    }
