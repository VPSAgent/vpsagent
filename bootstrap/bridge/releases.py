class _SlugLockEntry:
    __slots__ = ("lock", "refs")

    def __init__(self) -> None:
        self.lock = threading.Lock()
        self.refs = 0


def _dockerfile_needs_git_dir(dockerfile_path: str) -> bool:
    """Return True only if a repository-supplied Dockerfile explicitly invokes git or copies .git."""
    try:
        with open(dockerfile_path, "r", encoding="utf-8", errors="ignore") as fh:
            raw = fh.read(65536)
    except OSError:
        return False
    lines = [line for line in raw.splitlines() if not line.lstrip().startswith("#")]
    unfolded = re.sub(r"\\\s*\n", " ", "\n".join(lines))
    for line in unfolded.splitlines():
        stripped = line.strip()
        if not stripped:
            continue
        upper = stripped.upper()
        if upper.startswith(("RUN ", "RUN\t", "RUN[")):
            if re.search(r"(?<![.\w/-])git(?=\s|\"|'|$)", stripped) or re.search(
                r"(?:^|[\s/\"'])\.git(?:/|\s|\"|'|$)", stripped
            ):
                return True
        elif upper.startswith(("COPY ", "COPY\t", "COPY[", "ADD ", "ADD\t", "ADD[")):
            if re.search(r"(?:^|[\s/\"'])\.git(?:/|\s|\"|'|$)", stripped):
                return True
    return False


def _strip_git_metadata_dir(clone_dir: str) -> None:
    git_meta_dir = os.path.join(clone_dir, ".git")
    if not os.path.lexists(git_meta_dir):
        return
    if os.path.isdir(git_meta_dir) and not os.path.islink(git_meta_dir):
        shutil.rmtree(git_meta_dir, ignore_errors=True)
    else:
        try:
            os.unlink(git_meta_dir)
        except OSError:
            pass


def normalize_version_label(raw: str | None) -> str | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    if len(cleaned) >= 2 and cleaned[0] in ("v", "V") and cleaned[1].isdigit():
        return cleaned[1:]
    return cleaned


def parse_semver(
    raw: str | None,
) -> tuple[int, int, int, tuple[tuple[int, int | str], ...]] | None:
    if not isinstance(raw, str):
        return None
    cleaned = raw.strip()
    if not cleaned:
        return None
    match = SEMVER_PATTERN.match(cleaned)
    if not match:
        return None
    major = int(match.group(1))
    minor = int(match.group(2))
    patch = int(match.group(3))
    pre_raw = match.group(4)
    if not pre_raw:
        return (major, minor, patch, ())
    pre_parts: list[tuple[int, int | str]] = []
    for ident in pre_raw.split("."):
        if ident.isdigit():
            pre_parts.append((0, int(ident)))
        else:
            pre_parts.append((1, ident))
    return (major, minor, patch, tuple(pre_parts))


def is_legacy_version(
    parsed: tuple[int, int, int, tuple[tuple[int, int | str], ...]],
) -> bool:
    """True for the retired 2.0.0-alpha.N numbering.

    VPSAgent restarted its numbering at 0.0.1 after 2.0.0-alpha.5. Those old
    alpha builds rank below every release in the new numbering so that
    existing installs still see 0.0.1+ as an update, not a downgrade.
    """
    major, minor, patch, pre = parsed
    return (
        (major, minor, patch) == (2, 0, 0)
        and bool(pre)
        and pre[0] == (1, "alpha")
    )


def compare_versions(a: str | None, b: str | None) -> int | None:
    pa = parse_semver(a)
    pb = parse_semver(b)
    if pa is None or pb is None:
        return None
    legacy_a = is_legacy_version(pa)
    legacy_b = is_legacy_version(pb)
    if legacy_a != legacy_b:
        return -1 if legacy_a else 1
    core_a = pa[:3]
    core_b = pb[:3]
    if core_a < core_b:
        return -1
    if core_a > core_b:
        return 1
    pre_a = pa[3]
    pre_b = pb[3]
    if not pre_a and not pre_b:
        return 0
    if not pre_a:
        return 1
    if not pre_b:
        return -1
    for item_a, item_b in zip(pre_a, pre_b, strict=False):
        if item_a < item_b:
            return -1
        if item_a > item_b:
            return 1
    if len(pre_a) < len(pre_b):
        return -1
    if len(pre_a) > len(pre_b):
        return 1
    return 0


def is_release_newer(
    current_version: str | None,
    latest_tag: str | None,
    *,
    current_release_tag: str | None = None,
) -> bool:
    if not isinstance(latest_tag, str) or not latest_tag.strip():
        return False
    latest = latest_tag.strip()
    cur_tag = (
        current_release_tag.strip()
        if isinstance(current_release_tag, str) and current_release_tag.strip()
        else None
    )
    if cur_tag and cur_tag == latest:
        return False
    cur_candidate = (
        cur_tag
        if cur_tag and parse_semver(cur_tag) is not None
        else current_version
    )
    cmp_val = compare_versions(cur_candidate, latest)
    if cmp_val is not None:
        return cmp_val < 0
    cur_norm = normalize_version_label(cur_candidate)
    lat_norm = normalize_version_label(latest)
    if not cur_norm:
        return bool(lat_norm)
    return cur_norm != lat_norm


def is_release_older(
    current_version: str | None,
    target_tag: str | None,
    *,
    current_release_tag: str | None = None,
) -> bool:
    if not isinstance(target_tag, str) or not target_tag.strip():
        return False
    target = target_tag.strip()
    cur_tag = (
        current_release_tag.strip()
        if isinstance(current_release_tag, str) and current_release_tag.strip()
        else None
    )
    if cur_tag and cur_tag == target:
        return False
    cur_candidate = (
        cur_tag
        if cur_tag and parse_semver(cur_tag) is not None
        else current_version
    )
    cmp_val = compare_versions(cur_candidate, target)
    if cmp_val is None:
        return False
    return cmp_val > 0


def parse_sha256_checksum(
    text: str, asset_name: str, *, allow_bare_hash: bool = False
) -> str | None:
    if not isinstance(text, str) or not asset_name:
        return None
    target_name = asset_name.strip()
    target_base = os.path.basename(target_name)
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#"):
            continue
        m_gnu = re.match(r"^([0-9a-fA-F]{64})\s+[* ]?(.+?)$", line)
        if m_gnu:
            digest = m_gnu.group(1).lower()
            cand = m_gnu.group(2).strip()
            if cand.startswith("./"):
                cand = cand[2:]
            if cand == target_name or os.path.basename(cand) == target_base:
                return digest
            continue
        m_bsd = re.match(
            r"^SHA256\s*\((.+?)\)\s*=\s*([0-9a-fA-F]{64})$",
            line,
            re.IGNORECASE,
        )
        if m_bsd:
            cand = m_bsd.group(1).strip()
            if cand.startswith("./"):
                cand = cand[2:]
            if cand == target_name or os.path.basename(cand) == target_base:
                return m_bsd.group(2).lower()
    if allow_bare_hash:
        stripped = text.strip()
        if SHA256_HEX_PATTERN.match(stripped):
            return stripped.lower()
    return None


def safe_extract_release_tarball(archive_path: str, dest_dir: str) -> dict[str, Any]:
    """
    Safely extracts a VPSAgent release `.tar.gz` archive into `dest_dir`.
    Rejects symlinks, hardlinks, device nodes, FIFOs, `..` traversal, absolute
    paths, and oversized archives, strips a single common wrapper directory if
    present, and validates core VPSAgent manifest & bootstrap files.
    """
    os.makedirs(dest_dir, mode=0o750, exist_ok=True)
    real_dest = os.path.realpath(dest_dir)
    if not os.path.isdir(real_dest):
        raise RuntimeError(f"Release destination is not a directory: {dest_dir}")

    validated_entries: list[tuple[tarfile.TarInfo, list[str]]] = []
    total_bytes = 0

    try:
        with tarfile.open(archive_path, "r:gz") as tf:
            members = tf.getmembers()
            if len(members) > MAX_RELEASE_EXTRACT_MEMBERS:
                raise RuntimeError(
                    f"Release archive contains too many entries ({len(members)})."
                )
            for member in members:
                if (
                    member.type == getattr(tarfile, "XGLTYPE", b"g")
                    or member.name == "pax_global_header"
                ):
                    continue
                if (
                    member.issym()
                    or member.islnk()
                    or member.isdev()
                    or member.isfifo()
                    or member.ischr()
                    or member.isblk()
                    or not (member.isdir() or member.isfile())
                ):
                    raise RuntimeError(
                        f'Release archive contains unsupported entry type for "{member.name}".'
                    )
                raw_name = member.name
                if (
                    not raw_name
                    or "\x00" in raw_name
                    or "\\" in raw_name
                    or raw_name.startswith("/")
                ):
                    raise RuntimeError(
                        f'Release archive contains unsafe path "{raw_name}".'
                    )
                stripped = raw_name.rstrip("/")
                while stripped.startswith("./"):
                    stripped = stripped[2:]
                if not stripped or stripped == ".":
                    continue
                parts = stripped.split("/")
                if any(part in ("", ".", "..") for part in parts):
                    raise RuntimeError(
                        f'Release archive contains unsafe path segment in "{raw_name}".'
                    )
                if member.isfile():
                    if member.size < 0:
                        raise RuntimeError("Release archive contains invalid file size.")
                    total_bytes += member.size
                    if total_bytes > MAX_RELEASE_EXTRACT_BYTES:
                        raise RuntimeError(
                            "Release archive uncompressed size exceeds safety limit."
                        )
                validated_entries.append((member, parts))

            if not validated_entries:
                raise RuntimeError("Release archive is empty.")

            first_parts = {parts[0] for _, parts in validated_entries}
            strip_prefix = len(first_parts) == 1 and any(
                len(parts) > 1 for _, parts in validated_entries
            )

            extracted_bytes = 0
            for member, parts in validated_entries:
                rel_parts = parts[1:] if strip_prefix else parts
                if not rel_parts:
                    continue
                target_path = os.path.join(real_dest, *rel_parts)
                # Walk every component to confirm no symlinks exist along target path
                walk = real_dest
                for seg in rel_parts[:-1]:
                    walk = os.path.join(walk, seg)
                    if os.path.islink(walk):
                        raise RuntimeError(
                            f'Refused symlink directory "{walk}" during release extraction.'
                        )
                    if not os.path.exists(walk):
                        os.makedirs(walk, mode=0o755, exist_ok=True)
                if os.path.islink(target_path):
                    raise RuntimeError(
                        f'Refused symlink target "{target_path}" during release extraction.'
                    )
                real_target = os.path.realpath(os.path.dirname(target_path))
                if real_target != real_dest and not real_target.startswith(
                    real_dest + os.sep
                ):
                    raise RuntimeError(
                        f'Release entry "{member.name}" escapes destination directory.'
                    )

                if member.isdir():
                    os.makedirs(target_path, mode=0o755, exist_ok=True)
                    continue

                src_stream = tf.extractfile(member)
                if src_stream is None:
                    raise RuntimeError(
                        f'Could not read "{member.name}" from release archive.'
                    )
                with src_stream, open(target_path, "wb") as dst_fh:
                    remaining = member.size
                    while True:
                        chunk = src_stream.read(65536)
                        if not chunk:
                            break
                        extracted_bytes += len(chunk)
                        if extracted_bytes > MAX_RELEASE_EXTRACT_BYTES:
                            raise RuntimeError(
                                "Release archive uncompressed size exceeds safety limit."
                            )
                        remaining -= len(chunk)
                        dst_fh.write(chunk)
                safe_mode = 0o755 if (member.mode & 0o111) else 0o644
                os.chmod(target_path, safe_mode)
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise RuntimeError(
            f"Could not extract release archive cleanly: {redact_secrets(str(exc))}"
        ) from exc

    required_files = (
        "package.json",
        os.path.join("bootstrap", "Dockerfile"),
        os.path.join("bootstrap", "docker-compose.core.yml"),
        os.path.join("bootstrap", "Caddyfile"),
        os.path.join("bootstrap", "runtime-bridge.py"),
    )
    for rel in required_files:
        candidate = os.path.join(real_dest, rel)
        if os.path.islink(candidate) or not os.path.isfile(candidate):
            raise RuntimeError(
                f'Release archive is missing required file "{rel}".'
            )

    pkg_text = _read_regular_file_nofollow(
        os.path.join(real_dest, "package.json"), 128 * 1024, "package.json"
    )
    try:
        pkg_json = json.loads(pkg_text)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Release package.json is not valid JSON.") from exc
    if not isinstance(pkg_json, dict) or pkg_json.get("name") != "vpsagent":
        raise RuntimeError("Release archive does not appear to be VPSAgent.")
    raw_ver = pkg_json.get("version")
    version = raw_ver.strip() if isinstance(raw_ver, str) and raw_ver.strip() else None
    return {"version": version}


def _active_source_path(vpsagent_root: str) -> str:
    return os.path.join(vpsagent_root, ACTIVE_SOURCE_FILENAME)


def _read_active_source_file(vpsagent_root: str) -> dict[str, Any] | None:
    if not vpsagent_root or not os.path.isdir(vpsagent_root):
        return None
    path = _active_source_path(vpsagent_root)
    if not os.path.lexists(path):
        return None
    try:
        raw = _read_regular_file_nofollow(
            path, MAX_ACTIVE_SOURCE_BYTES, ACTIVE_SOURCE_FILENAME
        )
        data = json.loads(raw)
        return data if isinstance(data, dict) else None
    except (BridgeRequestError, OSError, json.JSONDecodeError, TypeError, ValueError):
        return None


def _write_active_source_file(
    vpsagent_root: str,
    repo_dir: str,
    *,
    release_tag: str | None = None,
    release_repo: str | None = None,
) -> None:
    if not isinstance(repo_dir, str) or not repo_dir.strip():
        raise ValueError("Active source repoDir cannot be empty.")
    clean_repo = os.path.abspath(repo_dir.strip())
    if any(ch in clean_repo for ch in ("\r", "\n", "\x00")):
        raise ValueError("Active source repoDir contains invalid characters.")
    path = _active_source_path(vpsagent_root)
    if os.path.islink(path):
        raise RuntimeError(f"Security boundary violation: {path} cannot be a symlink.")
    payload: dict[str, Any] = {
        "repoDir": clean_repo,
        "updatedAt": datetime.now(timezone.utc).isoformat(),
    }
    if isinstance(release_tag, str) and release_tag.strip():
        payload["releaseTag"] = release_tag.strip()
    if isinstance(release_repo, str) and RELEASE_REPO_PATTERN.match(release_repo.strip()):
        payload["releaseRepo"] = release_repo.strip()
    parent = os.path.dirname(os.path.abspath(path))
    tmp_path = os.path.join(parent, f".{ACTIVE_SOURCE_FILENAME}.tmp.{os.getpid()}")
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            json.dump(payload, fh, indent=2)
            fh.write("\n")
        os.chmod(tmp_path, 0o644)
        os.replace(tmp_path, path)
    except Exception:
        try:
            if os.path.lexists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise


class _PinnedHTTPSConnection(http.client.HTTPSConnection):
    def __init__(
        self,
        host: str,
        port: int,
        pinned_ips: list[str],
        timeout: float,
    ) -> None:
        super().__init__(
            host,
            port=port,
            timeout=timeout,
            context=ssl.create_default_context(),
        )
        self._pinned_ips = list(pinned_ips)

    def connect(self) -> None:
        last_err: OSError | None = None
        for ip in self._pinned_ips:
            raw_sock = None
            try:
                _assert_public_ip_address(ip, self.host)
                raw_sock = socket.create_connection(
                    (ip, self.port), self.timeout, self.source_address
                )
                self.sock = self._context.wrap_socket(
                    raw_sock, server_hostname=self.host
                )
                return
            except (OSError, BridgeRequestError) as exc:
                last_err = exc if isinstance(exc, OSError) else OSError(str(exc))
                if raw_sock is not None:
                    try:
                        raw_sock.close()
                    except OSError:
                        pass
        if last_err is not None:
            raise last_err
        raise OSError(f"No reachable IP address for {self.host}")
