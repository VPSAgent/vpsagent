class RuntimeService:  # continued (build_bridge.py leaves this line out)
    # ------------------------------------------------------------------
    # VPSAgent Self-Update (GitHub Releases + Safe Git Branch Fallback)
    # ------------------------------------------------------------------

    def _default_update_state(self) -> dict[str, Any]:
        return {
            "state": "idle",
            "phase": None,
            "updateSource": "none",
            "releaseRepo": None,
            "releaseStatus": "unchecked",
            "releaseNote": None,
            "checkedAt": None,
            "startedAt": None,
            "finishedAt": None,
            "latestVersion": None,
            "latestReleaseTag": None,
            "latestReleaseName": None,
            "latestReleaseUrl": None,
            "latestReleaseNotes": None,
            "latestReleasePublishedAt": None,
            "latestReleasePrerelease": False,
            "latestReleaseAssetName": None,
            "checksumAvailable": False,
            "checksumStatus": "none",
            "checksumSha256": None,
            "latestCommit": None,
            "latestCommitSubject": None,
            "latestCommitDate": None,
            "commitsBehind": 0,
            "updateAvailable": False,
            "message": None,
            "error": None,
            "logs": [],
            "_releaseDownloadUrl": None,
            "_releaseChecksumUrl": None,
            "_releaseChecksumAssetName": None,
            "_releaseAssetDigest": None,
        }

    def _load_persisted_update_state(self) -> dict[str, Any]:
        base = self._default_update_state()
        try:
            if not os.path.isfile(self._update_status_file):
                return base
            with open(self._update_status_file, "r", encoding="utf-8") as fh:
                loaded = json.load(fh)
            if not isinstance(loaded, dict):
                return base
            for key in base:
                if key in loaded:
                    base[key] = loaded[key]
            # If the bridge restarted while an update was marked in-progress, don't stay stuck forever.
            if base.get("state") == "updating":
                base["state"] = "idle"
                base["phase"] = None
                base["message"] = "Previous update session was interrupted by a service restart."
            if not isinstance(base.get("logs"), list):
                base["logs"] = []
        except (OSError, json.JSONDecodeError, TypeError, ValueError):
            return base
        return base

    def _persist_update_state(self, state: dict[str, Any]) -> None:
        try:
            parent = os.path.dirname(self._update_status_file)
            os.makedirs(parent, exist_ok=True)
            tmp_path = f"{self._update_status_file}.tmp.{os.getpid()}"
            with open(tmp_path, "w", encoding="utf-8") as fh:
                json.dump(state, fh, indent=2)
            os.chmod(tmp_path, 0o640)
            os.replace(tmp_path, self._update_status_file)
        except OSError:
            pass

    def _read_repo_package_version(self, repo_dir: str) -> str | None:
        pkg_path = os.path.join(repo_dir, "package.json")
        if not os.path.isfile(pkg_path):
            return None
        try:
            with open(pkg_path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            version = data.get("version")
            if isinstance(version, str) and version.strip():
                return version.strip()
        except (OSError, json.JSONDecodeError, TypeError):
            return None
        return None

    def _read_release_metadata(self, repo_dir: str) -> dict[str, Any] | None:
        meta_path = os.path.join(repo_dir, ".vpsagent-release.json")
        if not os.path.lexists(meta_path):
            return None
        try:
            raw = _read_regular_file_nofollow(meta_path, 32 * 1024, ".vpsagent-release.json")
            data = json.loads(raw)
            return data if isinstance(data, dict) else None
        except (BridgeRequestError, json.JSONDecodeError, TypeError, ValueError):
            return None

    def _run_repo_git(
        self,
        repo_dir: str,
        git_args: list[str],
        *,
        timeout: float = 30,
    ) -> subprocess.CompletedProcess[str]:
        """
        Runs Git inside `repo_dir`. When the bridge runs as root on a user-owned
        checkout (e.g. `/home/ubuntu/vpsagent`), drops privileges to the checkout
        owner so Git trusts the repository, uses the owner's SSH/Git credentials,
        and never parses user-controlled `.git/config` as root.
        """
        extra_env: dict[str, str] = {"GIT_TERMINAL_PROMPT": "0"}
        run_kwargs: dict[str, Any] = {}
        try:
            st = os.stat(repo_dir)
            if (
                pwd is not None
                and hasattr(os, "geteuid")
                and os.geteuid() == 0
                and st.st_uid != 0
            ):
                pw = pwd.getpwuid(st.st_uid)
                extra_env["HOME"] = pw.pw_dir
                extra_env["USER"] = pw.pw_name
                extra_env["LOGNAME"] = pw.pw_name
                if os.path.basename(os.environ.get("TMPDIR", "")) == TEMP_FOLDER_NAME:
                    extra_env["TMPDIR"] = "/tmp"  # The bridge's own folder is closed to this user.
                run_kwargs["user"] = st.st_uid
                run_kwargs["group"] = st.st_gid
        except (OSError, KeyError):
            pass

        cmd = [self.git_bin, "-C", repo_dir, *git_args]
        try:
            return subprocess.run(
                cmd,
                shell=False,
                env=_sanitized_subprocess_env(extra_env),
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                timeout=timeout,
                **run_kwargs,
            )
        except FileNotFoundError as exc:
            raise BridgeRequestError(
                503, f"git CLI binary not found ({self.git_bin})."
            ) from exc
        except subprocess.TimeoutExpired as exc:
            raise BridgeRequestError(
                504, f"git command timed out after {format_seconds(timeout)}."
            ) from exc

    def _resolve_release_repo(self, repo_info: dict[str, Any]) -> str | None:
        if self.release_repo:
            return self.release_repo
        origin_url = repo_info.get("originUrl")
        if isinstance(origin_url, str) and origin_url.strip():
            match = GITHUB_REMOTE_URL_RE.match(origin_url.strip())
            if match:
                return match.group(1)
            # Local filesystem or non-GitHub git remotes stay offline in git mode unless overridden
            return None
        meta_repo = repo_info.get("releaseRepo")
        if isinstance(meta_repo, str) and RELEASE_REPO_PATTERN.match(meta_repo.strip()):
            return meta_repo.strip()
        return DEFAULT_RELEASE_REPO

    def _fetch_release_http(
        self,
        url: str,
        *,
        accept: str = "application/vnd.github+json",
        max_bytes: int = MAX_RELEASE_JSON_BYTES,
        timeout: float = 15.0,
        stream_to_file: str | None = None,
    ) -> tuple[int, dict[str, str], bytes | None, str | None]:
        """
        Performs a strict SSRF-safe, redirect-verified HTTP(S) GET request to GitHub
        Releases API or release asset CDNs. Strips Authorization headers whenever a
        redirect leaves the configured API origin and pins non-loopback connections
        to validated public IPs.
        """
        api_parsed = urlparse(self.release_api_base)
        api_host = (api_parsed.hostname or "").lower().strip("[]").rstrip(".")
        api_port = api_parsed.port or (443 if api_parsed.scheme.lower() == "https" else 80)

        current_url = url.strip()
        for _ in range(6):
            if not current_url or any(ch.isspace() or ord(ch) < 32 for ch in current_url):
                raise RuntimeError("Release URL contains invalid whitespace or control characters.")
            parsed = urlparse(current_url)
            if parsed.username or parsed.password:
                raise RuntimeError("Release URL must not embed credentials.")
            scheme = parsed.scheme.lower()
            host = (parsed.hostname or "").lower().strip("[]").rstrip(".")
            if not host:
                raise RuntimeError("Release URL is missing a hostname.")
            try:
                port = parsed.port or (443 if scheme == "https" else 80)
            except ValueError as exc:
                raise RuntimeError("Release URL has an invalid port.") from exc

            is_loopback_hop = host in ("127.0.0.1", "localhost", "::1")
            if self._allow_loopback_release_api and is_loopback_hop:
                if scheme not in ("http", "https"):
                    raise RuntimeError(f'Unsupported scheme "{scheme}" in release URL.')
            else:
                if scheme != "https":
                    raise RuntimeError("Release downloads must use https://.")
                if host not in ALLOWED_RELEASE_DOWNLOAD_HOSTS and host != api_host:
                    raise RuntimeError(f'Blocked disallowed release download host "{host}".')

            req_path = parsed.path or "/"
            if parsed.query:
                req_path = f"{req_path}?{parsed.query}"

            headers: dict[str, str] = {
                "Accept": accept,
                "User-Agent": "VPSAgent/2.1",
                "Connection": "close",
            }
            if (
                self.release_github_token
                and host == api_host
                and port == api_port
                and (scheme == "https" or self._allow_loopback_release_api)
            ):
                headers["Authorization"] = f"Bearer {self.release_github_token}"

            conn: http.client.HTTPConnection
            if self._allow_loopback_release_api and is_loopback_hop:
                if scheme == "https":
                    conn = http.client.HTTPSConnection(host, port=port, timeout=timeout)
                else:
                    conn = http.client.HTTPConnection(host, port=port, timeout=timeout)
            else:
                resolver = self.dns_resolver or default_dns_resolver
                resolved_ips = resolver(host, port)
                if not resolved_ips:
                    raise RuntimeError(f'Could not resolve release host "{host}".')
                validated_ips: list[str] = []
                for ip_str in resolved_ips:
                    _assert_public_ip_address(ip_str, host)
                    clean_ip = ip_str.strip().strip("[]").split("%", 1)[0]
                    if clean_ip not in validated_ips:
                        validated_ips.append(clean_ip)
                conn = _PinnedHTTPSConnection(host, port, validated_ips, timeout=timeout)

            try:
                conn.request("GET", req_path, headers=headers)
                resp = conn.getresponse()
                resp_headers = {k.lower(): v for k, v in resp.getheaders()}
                if resp.status in (301, 302, 303, 307, 308):
                    resp.read(8192)
                    location = resp.getheader("Location")
                    if not location:
                        raise RuntimeError(
                            f"Release download returned redirect ({resp.status}) without Location."
                        )
                    current_url = urljoin(current_url, location.strip())
                    continue

                if stream_to_file is not None and 200 <= resp.status < 300:
                    hasher = hashlib.sha256()
                    total = 0
                    with open(stream_to_file, "wb") as out_fh:
                        while True:
                            chunk = resp.read(65536)
                            if not chunk:
                                break
                            total += len(chunk)
                            if total > max_bytes:
                                raise RuntimeError(
                                    "Release download exceeded maximum allowed size."
                                )
                            hasher.update(chunk)
                            out_fh.write(chunk)
                    return resp.status, resp_headers, None, hasher.hexdigest()

                chunks: list[bytes] = []
                total = 0
                while True:
                    chunk = resp.read(65536)
                    if not chunk:
                        break
                    total += len(chunk)
                    if total > max_bytes:
                        raise RuntimeError(
                            "Release response exceeded maximum allowed size."
                        )
                    chunks.append(chunk)
                return resp.status, resp_headers, b"".join(chunks), None
            finally:
                try:
                    conn.close()
                except Exception:
                    pass

        raise RuntimeError("Release download exceeded maximum redirect limit.")

    def _select_asset_download_url(self, asset: dict[str, Any]) -> str | None:
        raw_api = asset.get("url")
        raw_browser = asset.get("browser_download_url")
        api_url = (
            raw_api.strip()
            if isinstance(raw_api, str) and raw_api.strip()
            else None
        )
        browser_url = (
            raw_browser.strip()
            if isinstance(raw_browser, str) and raw_browser.strip()
            else None
        )
        if self.release_github_token and api_url:
            try:
                api_base = urlparse(self.release_api_base)
                base_scheme = api_base.scheme.lower()
                base_host = (api_base.hostname or "").lower().strip("[]").rstrip(".")
                base_port = api_base.port or (443 if base_scheme == "https" else 80)

                cand = urlparse(api_url)
                cand_scheme = cand.scheme.lower()
                cand_host = (cand.hostname or "").lower().strip("[]").rstrip(".")
                cand_port = cand.port or (443 if cand_scheme == "https" else 80)
                if (cand_scheme, cand_host, cand_port) == (
                    base_scheme,
                    base_host,
                    base_port,
                ):
                    return api_url
            except ValueError:
                pass
        return browser_url or api_url

    def _parse_github_release_payload(
        self, release_repo: str, rel: dict[str, Any]
    ) -> dict[str, Any] | None:
        raw_tag = rel.get("tag_name")
        if not isinstance(raw_tag, str) or not RELEASE_TAG_PATTERN.match(raw_tag.strip()):
            return None
        tag = raw_tag.strip()
        raw_html = rel.get("html_url")
        html_url = (
            raw_html.strip()
            if isinstance(raw_html, str)
            and (
                raw_html.strip().startswith("https://")
                or (
                    self._allow_loopback_release_api
                    and raw_html.strip().startswith("http://")
                )
            )
            else None
        )
        raw_name = rel.get("name")
        release_name = (
            redact_secrets(raw_name.strip())[:200]
            if isinstance(raw_name, str) and raw_name.strip()
            else tag
        )
        raw_body = rel.get("body")
        release_notes: str | None = None
        if isinstance(raw_body, str) and raw_body.strip():
            cleaned_body = redact_secrets(raw_body.strip())
            if len(cleaned_body) > MAX_RELEASE_NOTES_CHARS:
                cleaned_body = cleaned_body[:MAX_RELEASE_NOTES_CHARS].rstrip() + "..."
            release_notes = cleaned_body
        published_at = (
            rel.get("published_at").strip()
            if isinstance(rel.get("published_at"), str)
            and rel.get("published_at").strip()
            else None
        )
        prerelease = bool(rel.get("prerelease"))

        assets_raw = rel.get("assets")
        assets = (
            [a for a in assets_raw if isinstance(a, dict)]
            if isinstance(assets_raw, list)
            else []
        )

        tar_candidates: list[dict[str, Any]] = []
        checksum_assets: list[dict[str, Any]] = []
        for asset in assets:
            name = asset.get("name")
            dl_s = self._select_asset_download_url(asset)
            if not isinstance(name, str) or not dl_s:
                continue
            name_s = name.strip()
            if not name_s:
                continue
            lower_name = name_s.lower()
            if lower_name.endswith((".sha256", ".sha256sum")) or lower_name in (
                "sha256sums",
                "sha256sums.txt",
                "checksums.txt",
            ):
                checksum_assets.append(asset)
                continue
            if lower_name.endswith((".tar.gz", ".tgz")):
                tar_candidates.append(asset)

        chosen_asset: dict[str, Any] | None = None
        if tar_candidates:
            tar_candidates.sort(
                key=lambda a: (
                    0 if str(a.get("name", "")).lower().startswith("vpsagent") else 1,
                    str(a.get("name", "")).lower(),
                )
            )
            chosen_asset = tar_candidates[0]

        asset_name: str | None = None
        download_url: str | None = None
        asset_digest_sha256: str | None = None
        checksum_url: str | None = None
        checksum_asset_name: str | None = None

        if chosen_asset is not None:
            asset_name = str(chosen_asset.get("name", "")).strip() or None
            download_url = self._select_asset_download_url(chosen_asset)
            raw_digest = chosen_asset.get("digest")
            if isinstance(raw_digest, str) and raw_digest.lower().startswith("sha256:"):
                hex_part = raw_digest.split(":", 1)[1].strip()
                if SHA256_HEX_PATTERN.match(hex_part):
                    asset_digest_sha256 = hex_part.lower()

            if asset_name and checksum_assets:
                exact_names = (f"{asset_name}.sha256", f"{asset_name}.sha256sum")
                for cs in checksum_assets:
                    cs_name = str(cs.get("name", "")).strip()
                    if cs_name in exact_names:
                        checksum_url = self._select_asset_download_url(cs)
                        checksum_asset_name = cs_name
                        break
                if checksum_url is None:
                    for cs in checksum_assets:
                        cs_name = str(cs.get("name", "")).strip()
                        if cs_name.lower() in (
                            "sha256sums",
                            "sha256sums.txt",
                            "checksums.txt",
                        ):
                            checksum_url = self._select_asset_download_url(cs)
                            checksum_asset_name = cs_name
                            break
        else:
            raw_tarball = rel.get("tarball_url")
            if isinstance(raw_tarball, str) and raw_tarball.strip():
                download_url = raw_tarball.strip()

        if not download_url:
            return None

        return {
            "status": "ok",
            "releaseRepo": release_repo,
            "tag": tag,
            "version": normalize_version_label(tag) or tag,
            "name": release_name,
            "htmlUrl": html_url,
            "notes": release_notes,
            "publishedAt": published_at,
            "prerelease": prerelease,
            "assetName": asset_name,
            "downloadUrl": download_url,
            "checksumUrl": checksum_url,
            "checksumAssetName": checksum_asset_name,
            "assetDigestSha256": asset_digest_sha256,
            "checksumAvailable": bool(checksum_url or asset_digest_sha256),
        }

    def _fetch_latest_github_release(self, release_repo: str) -> dict[str, Any]:
        latest_url = f"{self.release_api_base}/repos/{release_repo}/releases/latest"
        try:
            status, _headers, body, _ = self._fetch_release_http(
                latest_url,
                accept="application/vnd.github+json",
                max_bytes=MAX_RELEASE_JSON_BYTES,
                timeout=15.0,
            )
            if status == 200 and body is not None:
                parsed = json.loads(body.decode("utf-8"))
                if isinstance(parsed, dict) and not parsed.get("draft"):
                    info = self._parse_github_release_payload(release_repo, parsed)
                    if info is not None:
                        return info

            if status in (403, 429):
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": "GitHub Releases API rate limit reached. Try again later.",
                }

            if status != 404 and status != 200:
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": f"GitHub Releases check returned HTTP {status}.",
                }

            # Fallback to releases list (handles pre-releases or when /latest has no stable release)
            list_url = f"{self.release_api_base}/repos/{release_repo}/releases?per_page=10"
            list_status, _lh, list_body, _ = self._fetch_release_http(
                list_url,
                accept="application/vnd.github+json",
                max_bytes=MAX_RELEASE_JSON_BYTES,
                timeout=15.0,
            )
            if list_status == 404:
                return {
                    "status": "no_releases",
                    "releaseRepo": release_repo,
                    "note": f"No GitHub release published yet for {release_repo}.",
                }
            if list_status in (403, 429):
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": "GitHub Releases API rate limit reached. Try again later.",
                }
            if list_status != 200 or list_body is None:
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": f"GitHub Releases check returned HTTP {list_status}.",
                }

            raw_list = json.loads(list_body.decode("utf-8"))
            if not isinstance(raw_list, list):
                return {
                    "status": "unavailable",
                    "releaseRepo": release_repo,
                    "note": "GitHub Releases returned an unexpected response.",
                }

            candidates: list[dict[str, Any]] = []
            for item in raw_list:
                if not isinstance(item, dict) or item.get("draft"):
                    continue
                parsed_rel = self._parse_github_release_payload(release_repo, item)
                if parsed_rel is not None:
                    candidates.append(parsed_rel)

            if not candidates:
                return {
                    "status": "no_releases",
                    "releaseRepo": release_repo,
                    "note": f"No GitHub release published yet for {release_repo}.",
                }

            best = candidates[0]
            for cand in candidates[1:]:
                cmp_val = compare_versions(best["version"], cand["version"])
                if cmp_val is not None and cmp_val < 0:
                    best = cand
            return best
        except (
            OSError,
            http.client.HTTPException,
            RuntimeError,
            json.JSONDecodeError,
            UnicodeDecodeError,
        ) as exc:
            scrubbed = _scrub_secret_values(
                str(exc),
                [self.release_github_token] if self.release_github_token else None,
            )
            return {
                "status": "unavailable",
                "releaseRepo": release_repo,
                "note": f"Could not reach GitHub Releases: {scrubbed}",
            }

    def _inspect_core_repo(self) -> dict[str, Any]:
        repo_dir = self.repo_dir
        has_core_env = os.path.isfile(os.path.join(self.vpsagent_root, ".env"))
        if not repo_dir or not os.path.isdir(repo_dir):
            return {
                "hasGit": False,
                "hasLocalSource": False,
                "canGitUpdate": False,
                "canReleaseUpdate": bool(has_core_env),
                "canUpdate": False,
                "unavailableReason": (
                    "Click \"Check for updates\" to look for a published GitHub release."
                    if has_core_env
                    else "VPSAgent source folder is not configured on this server."
                ),
                "repoDir": repo_dir,
                "branch": None,
                "originUrl": None,
                "installedFrom": "unknown",
                "releaseRepo": None,
                "currentReleaseTag": None,
                "currentVersion": None,
                "currentCommit": None,
                "dirtyWorkingTree": False,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }

        has_local_source = os.path.isfile(
            os.path.join(repo_dir, "bootstrap", "docker-compose.core.yml")
        )
        pkg_version = self._read_repo_package_version(repo_dir)
        release_meta = self._read_release_metadata(repo_dir)
        current_release_tag = (
            str(release_meta.get("tag")).strip()
            if release_meta and isinstance(release_meta.get("tag"), str) and release_meta.get("tag").strip()
            else None
        )
        meta_release_repo = (
            str(release_meta.get("releaseRepo")).strip()
            if release_meta
            and isinstance(release_meta.get("releaseRepo"), str)
            and release_meta.get("releaseRepo").strip()
            else None
        )
        meta_commit = (
            str(release_meta.get("commit")).strip()
            if release_meta and isinstance(release_meta.get("commit"), str) and release_meta.get("commit").strip()
            else None
        )
        tag_version = (
            normalize_version_label(current_release_tag)
            if current_release_tag and parse_semver(current_release_tag) is not None
            else None
        )
        meta_version = (
            release_meta["version"].strip() or None
            if release_meta and isinstance(release_meta.get("version"), str)
            else None
        )

        git_dir = os.path.join(repo_dir, ".git")
        if not os.path.exists(git_dir):
            installed_from = "release" if release_meta else "unknown"
            version = (
                tag_version or meta_version or pkg_version
                if release_meta
                else pkg_version or tag_version or meta_version
            )
            can_release = bool(has_core_env)
            reason = (
                None
                if can_release
                else f"Core .env file not found in {self.vpsagent_root}."
            )
            return {
                "hasGit": False,
                "hasLocalSource": has_local_source,
                "canGitUpdate": False,
                "canReleaseUpdate": can_release,
                "canUpdate": can_release,
                "unavailableReason": reason,
                "repoDir": repo_dir,
                "branch": None,
                "originUrl": None,
                "installedFrom": installed_from,
                "releaseRepo": meta_release_repo,
                "currentReleaseTag": current_release_tag,
                "currentVersion": version,
                "currentCommit": meta_commit,
                "dirtyWorkingTree": False,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }

        version = pkg_version or tag_version or meta_version
        rev_fut = self._net_pool.submit(
            self._run_repo_git,
            repo_dir,
            ["rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
            timeout=10,
        )
        status_fut = self._net_pool.submit(
            self._run_repo_git,
            repo_dir,
            ["status", "--porcelain"],
            timeout=10,
        )
        remote_fut = self._net_pool.submit(
            self._run_repo_git,
            repo_dir,
            ["remote", "get-url", "origin"],
            timeout=10,
        )
        rev_proc = rev_fut.result()
        status_proc = status_fut.result()
        remote_proc = remote_fut.result()

        rev_err = (rev_proc.stderr or "").strip()
        if rev_proc.returncode != 0 and "dubious ownership" in rev_err.lower():
            return {
                "hasGit": True,
                "hasLocalSource": has_local_source,
                "canGitUpdate": False,
                "canReleaseUpdate": bool(has_core_env),
                "canUpdate": False,
                "unavailableReason": "Git refused access to the VPSAgent folder due to directory ownership mismatch.",
                "repoDir": repo_dir,
                "branch": None,
                "originUrl": None,
                "installedFrom": "git",
                "releaseRepo": meta_release_repo,
                "currentReleaseTag": current_release_tag,
                "currentVersion": version,
                "currentCommit": None,
                "dirtyWorkingTree": False,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }
        rev_lines = (
            [ln.strip() for ln in (rev_proc.stdout or "").splitlines() if ln.strip()]
            if rev_proc.returncode == 0
            else []
        )
        current_commit = rev_lines[0] if len(rev_lines) >= 1 else None
        raw_branch = rev_lines[1] if len(rev_lines) >= 2 else ""
        if not raw_branch or raw_branch == "HEAD":
            branch = os.environ.get("VPSAGENT_REPO_REF", "main").strip() or "main"
        else:
            branch = raw_branch

        dirty = (
            bool((status_proc.stdout or "").strip())
            if status_proc.returncode == 0
            else False
        )
        if remote_proc.returncode != 0 or not (remote_proc.stdout or "").strip():
            remote_err = (remote_proc.stderr or "").strip()
            if "dubious ownership" in remote_err.lower():
                reason = "Git refused access to the VPSAgent folder due to directory ownership mismatch."
            elif "permission denied" in remote_err.lower():
                reason = "Permission denied while inspecting the VPSAgent Git repository."
            else:
                reason = "No 'origin' Git remote is configured for VPSAgent."
            return {
                "hasGit": True,
                "hasLocalSource": has_local_source,
                "canGitUpdate": False,
                "canReleaseUpdate": bool(has_core_env and not dirty),
                "canUpdate": False,
                "unavailableReason": reason,
                "repoDir": repo_dir,
                "branch": branch,
                "originUrl": None,
                "installedFrom": "git",
                "releaseRepo": meta_release_repo,
                "currentReleaseTag": current_release_tag,
                "currentVersion": version,
                "currentCommit": current_commit,
                "dirtyWorkingTree": dirty,
                "divergedBranch": False,
                "hasCoreEnv": has_core_env,
            }

        origin_url = (remote_proc.stdout or "").strip()
        diverged = False
        if current_commit:
            remote_ref = f"origin/{branch}"
            ref_exists = self._run_repo_git(
                repo_dir, ["rev-parse", "--verify", remote_ref], timeout=10
            )
            if ref_exists.returncode == 0:
                anc_proc = self._run_repo_git(
                    repo_dir,
                    ["merge-base", "--is-ancestor", "HEAD", remote_ref],
                    timeout=10,
                )
                if anc_proc.returncode == 1:
                    diverged = True

        if dirty:
            unavailable_reason: str | None = (
                "Local edits exist in the VPSAgent source folder. Clean or commit them before updating."
            )
        elif diverged:
            unavailable_reason = (
                f"Local commits on '{branch}' have diverged from origin/{branch}. "
                "Reconcile the branch before using one-click updates."
            )
        else:
            unavailable_reason = None

        return {
            "hasGit": True,
            "hasLocalSource": has_local_source,
            "canGitUpdate": not dirty and not diverged,
            "canReleaseUpdate": bool(has_core_env and not dirty),
            "canUpdate": not dirty and not diverged,
            "unavailableReason": unavailable_reason,
            "repoDir": repo_dir,
            "branch": branch,
            "originUrl": origin_url,
            "installedFrom": "git",
            "releaseRepo": meta_release_repo,
            "currentReleaseTag": current_release_tag,
            "currentVersion": version,
            "currentCommit": current_commit,
            "dirtyWorkingTree": dirty,
            "divergedBranch": diverged,
            "hasCoreEnv": has_core_env,
        }

    def _build_update_status_response(
        self, repo_info: dict[str, Any], state: dict[str, Any]
    ) -> dict[str, Any]:
        resolved_release_repo = state.get("releaseRepo") or self._resolve_release_repo(repo_info)
        update_source = state.get("updateSource") or "none"
        if update_source not in ("release", "git", "none"):
            update_source = "none"
        release_status = state.get("releaseStatus") or "unchecked"
        if release_status not in (
            "unchecked",
            "available",
            "up_to_date",
            "no_releases",
            "unavailable",
        ):
            release_status = "unchecked"

        if update_source == "none":
            if repo_info.get("installedFrom") == "release" or not repo_info.get("hasGit"):
                update_source = "release" if resolved_release_repo else "none"
            else:
                update_source = "git"

        can_update = bool(repo_info.get("canUpdate"))
        unavailable_reason = repo_info.get("unavailableReason")
        if repo_info.get("dirtyWorkingTree"):
            can_update = False
        elif update_source == "release":
            if not repo_info.get("hasCoreEnv"):
                can_update = False
                unavailable_reason = f"Core .env file not found in {self.vpsagent_root}."
            elif state.get("_releaseDownloadUrl"):
                can_update = True
                unavailable_reason = None
            elif not repo_info.get("hasGit") and repo_info.get("hasLocalSource"):
                can_update = True
                unavailable_reason = None
            elif release_status in ("no_releases", "unavailable"):
                can_update = False
                unavailable_reason = (
                    state.get("releaseNote")
                    or "No GitHub release is published yet to update from."
                )
            elif release_status == "up_to_date":
                can_update = False
                unavailable_reason = (
                    state.get("releaseNote")
                    or "Installed version is newer than the latest published release."
                )
            elif resolved_release_repo and release_status == "unchecked":
                can_update = True
                unavailable_reason = None
            else:
                can_update = False
        else:
            can_update = bool(repo_info.get("canGitUpdate"))

        return {
            "state": state.get("state", "idle"),
            "phase": state.get("phase"),
            "canUpdate": can_update,
            "unavailableReason": unavailable_reason,
            "repoDir": repo_info["repoDir"],
            "branch": repo_info["branch"],
            "updateSource": update_source,
            "releaseRepo": resolved_release_repo,
            "releaseStatus": release_status,
            "releaseNote": redact_secrets(state["releaseNote"])
            if isinstance(state.get("releaseNote"), str)
            else None,
            "installedFrom": repo_info.get("installedFrom", "unknown"),
            "currentVersion": repo_info["currentVersion"],
            "currentReleaseTag": repo_info.get("currentReleaseTag"),
            "currentCommit": repo_info["currentCommit"],
            "latestVersion": state.get("latestVersion"),
            "latestReleaseTag": state.get("latestReleaseTag"),
            "latestReleaseName": redact_secrets(state["latestReleaseName"])
            if isinstance(state.get("latestReleaseName"), str)
            else None,
            "latestReleaseUrl": state.get("latestReleaseUrl"),
            "latestReleaseNotes": redact_secrets(state["latestReleaseNotes"])
            if isinstance(state.get("latestReleaseNotes"), str)
            else None,
            "latestReleasePublishedAt": state.get("latestReleasePublishedAt"),
            "latestReleasePrerelease": bool(state.get("latestReleasePrerelease")),
            "latestReleaseAssetName": state.get("latestReleaseAssetName"),
            "checksumAvailable": bool(state.get("checksumAvailable")),
            "checksumStatus": state.get("checksumStatus") or "none",
            "checksumSha256": state.get("checksumSha256"),
            "latestCommit": state.get("latestCommit"),
            "latestCommitSubject": state.get("latestCommitSubject"),
            "latestCommitDate": state.get("latestCommitDate"),
            "commitsBehind": int(state.get("commitsBehind") or 0),
            "updateAvailable": bool(state.get("updateAvailable")),
            "dirtyWorkingTree": bool(repo_info["dirtyWorkingTree"]),
            "checkedAt": state.get("checkedAt"),
            "startedAt": state.get("startedAt"),
            "finishedAt": state.get("finishedAt"),
            "message": redact_secrets(state["message"])
            if isinstance(state.get("message"), str)
            else None,
            "error": redact_secrets(state["error"])
            if isinstance(state.get("error"), str)
            else None,
            "logs": [
                redact_secrets(str(line))[:MAX_LOG_LINE_CHARS]
                for line in (state.get("logs") or [])
            ][-MAX_BUILD_LOG_LINES:],
        }

    def core_update_status(self, *, check_remote: bool = False) -> dict[str, Any]:
        with self._update_lock:
            is_updating = self._update_state.get("state") == "updating"
            snapshot = dict(self._update_state)

        release_result: dict[str, Any] | None = None
        if check_remote and not is_updating and self.release_repo:
            # Run _inspect_core_repo on the caller thread so its own _net_pool tasks cannot nest.
            rel_fut = self._net_pool.submit(
                self._fetch_latest_github_release, self.release_repo
            )
            repo_info = self._inspect_core_repo()
            release_result = rel_fut.result()
        else:
            repo_info = self._inspect_core_repo()

        if check_remote and not is_updating:
            release_repo = self._resolve_release_repo(repo_info)
            if release_repo and release_result is None:
                release_result = self._fetch_latest_github_release(release_repo)

            has_installable_release = bool(
                release_result and release_result.get("status") == "ok"
            )
            release_newer = False
            if has_installable_release and release_result is not None:
                release_newer = is_release_newer(
                    repo_info["currentVersion"],
                    release_result["tag"],
                    current_release_tag=repo_info.get("currentReleaseTag"),
                )

            latest_commit: str | None = None
            latest_subject: str | None = None
            latest_date: str | None = None
            commits_behind = 0

            # Skip git fetch completely once GitHub Releases already offers a newer release
            if (
                not (has_installable_release and release_newer)
                and repo_info.get("hasGit")
                and repo_info["repoDir"]
                and repo_info["branch"]
            ):
                repo_dir = repo_info["repoDir"]
                branch = repo_info["branch"]
                git_fetch_timeout = 15 if has_installable_release else 30
                fetch_proc: subprocess.CompletedProcess[str] | None = None
                try:
                    fetch_proc = self._run_repo_git(
                        repo_dir,
                        ["fetch", "--prune", "origin", branch],
                        timeout=git_fetch_timeout,
                    )
                except BridgeRequestError:
                    if not has_installable_release:
                        raise
                    fetch_proc = None

                if fetch_proc is not None and fetch_proc.returncode != 0:
                    if not has_installable_release:
                        detail = (
                            fetch_proc.stderr
                            or fetch_proc.stdout
                            or "git fetch failed"
                        ).strip()
                        raise BridgeRequestError(
                            502,
                            f"Could not check for updates: {redact_secrets(detail)}",
                        )
                elif fetch_proc is not None:
                    remote_ref = f"origin/{branch}"
                    show_fut = self._net_pool.submit(
                        self._run_repo_git,
                        repo_dir,
                        # A release tag can carry its own text, which would come before the commit.
                        ["show", "-s", "--format=%H%n%s%n%cI", f"{remote_ref}^{{commit}}"],
                        timeout=10,
                    )
                    anc_fut = (
                        self._net_pool.submit(
                            self._run_repo_git,
                            repo_dir,
                            ["merge-base", "--is-ancestor", "HEAD", remote_ref],
                            timeout=10,
                        )
                        if repo_info["currentCommit"]
                        else None
                    )
                    count_fut = (
                        self._net_pool.submit(
                            self._run_repo_git,
                            repo_dir,
                            ["rev-list", "--count", f"HEAD..{remote_ref}"],
                            timeout=10,
                        )
                        if repo_info["currentCommit"]
                        else None
                    )
                    show_proc = show_fut.result()
                    anc_proc = anc_fut.result() if anc_fut is not None else None
                    count_proc = count_fut.result() if count_fut is not None else None

                    if show_proc.returncode == 0:
                        show_lines = (show_proc.stdout or "").splitlines()
                        if len(show_lines) >= 1 and show_lines[0].strip():
                            latest_commit = show_lines[0].strip()
                        if len(show_lines) >= 2 and show_lines[1].strip():
                            latest_subject = redact_secrets(show_lines[1].strip())[:200]
                        if len(show_lines) >= 3 and show_lines[2].strip():
                            latest_date = show_lines[2].strip()

                    if anc_proc is not None:
                        diverged = anc_proc.returncode == 1
                        repo_info["divergedBranch"] = diverged
                        if not repo_info.get("dirtyWorkingTree"):
                            if diverged:
                                repo_info["canGitUpdate"] = False
                                repo_info["canUpdate"] = False
                                repo_info["unavailableReason"] = (
                                    f"Local commits on '{branch}' have diverged from origin/{branch}. "
                                    "Reconcile the branch before using one-click updates."
                                )
                            else:
                                repo_info["canGitUpdate"] = True
                                repo_info["canUpdate"] = True
                                repo_info["unavailableReason"] = None

                    if (
                        count_proc is not None
                        and latest_commit
                        and count_proc.returncode == 0
                    ):
                        try:
                            commits_behind = max(
                                0, int((count_proc.stdout or "0").strip())
                            )
                        except ValueError:
                            commits_behind = 0

            can_fast_forward = bool(
                repo_info.get("hasGit") and not repo_info.get("divergedBranch", False)
            )
            git_update_available = bool(
                can_fast_forward
                and latest_commit
                and repo_info["currentCommit"]
                and latest_commit != repo_info["currentCommit"]
                and commits_behind > 0
            )

            now_iso = datetime.now(timezone.utc).isoformat()
            update_source = "none"
            release_status = "unchecked"
            release_note: str | None = None
            update_available = False
            message: str | None = None
            latest_version: str | None = None
            latest_tag: str | None = None
            latest_name: str | None = None
            latest_url: str | None = None
            latest_notes: str | None = None
            latest_published_at: str | None = None
            latest_prerelease = False
            latest_asset_name: str | None = None
            checksum_available = False
            checksum_status = "none"
            dl_url: str | None = None
            cs_url: str | None = None
            cs_asset_name: str | None = None
            asset_digest: str | None = None

            if has_installable_release and release_result is not None:
                latest_tag = release_result["tag"]
                latest_version = release_result["version"]
                latest_name = release_result["name"]
                latest_url = release_result["htmlUrl"]
                latest_notes = release_result["notes"]
                latest_published_at = release_result["publishedAt"]
                latest_prerelease = bool(release_result["prerelease"])
                latest_asset_name = release_result["assetName"]
                checksum_available = bool(release_result["checksumAvailable"])
                checksum_status = "available" if checksum_available else "not_provided"
                dl_url = release_result["downloadUrl"]
                cs_url = release_result["checksumUrl"]
                cs_asset_name = release_result["checksumAssetName"]
                asset_digest = release_result["assetDigestSha256"]

                if release_newer:
                    release_status = "available"
                    update_source = "release"
                    update_available = True
                    message = f"New VPSAgent release {latest_tag} is ready to install."
                else:
                    release_status = "up_to_date"
                    release_older = is_release_older(
                        repo_info["currentVersion"],
                        latest_tag,
                        current_release_tag=repo_info.get("currentReleaseTag"),
                    )
                    if release_older or repo_info.get("hasLocalSource"):
                        # Never cache an older release (or redundant download when local source exists)
                        dl_url = None
                        cs_url = None
                        cs_asset_name = None
                        asset_digest = None
                    if release_older:
                        checksum_available = False
                        checksum_status = "none"

                    if git_update_available:
                        update_source = "git"
                        update_available = True
                        branch_name = repo_info.get("branch") or "main"
                        release_note = (
                            f"Latest published release is {latest_tag}; "
                            f"{commits_behind} newer commit{'s' if commits_behind != 1 else ''} available on {branch_name}."
                        )
                        message = (
                            f"{commits_behind} new update{'s' if commits_behind != 1 else ''} ready to install."
                        )
                    else:
                        update_source = (
                            "release"
                            if not repo_info.get("hasGit")
                            or repo_info.get("installedFrom") == "release"
                            else "git"
                        )
                        update_available = False
                        if release_older:
                            release_note = (
                                f"Installed version is newer than the latest published release ({latest_tag})."
                            )
                        ver = repo_info["currentVersion"]
                        message = (
                            f"VPSAgent v{ver} is up to date."
                            if ver
                            else "VPSAgent is up to date."
                        )
            else:
                if release_result is not None:
                    raw_status = release_result.get("status")
                    release_status = (
                        "no_releases"
                        if raw_status == "no_releases"
                        else "unavailable"
                    )
                    base_note = release_result.get("note")
                else:
                    release_status = "unchecked"
                    base_note = None

                if repo_info.get("hasGit"):
                    update_source = "git"
                    update_available = git_update_available
                    branch_name = repo_info.get("branch") or "main"
                    if release_status == "no_releases":
                        release_note = (
                            f"No GitHub release published yet for {release_repo} — "
                            f"tracking {branch_name} branch instead."
                        )
                    elif release_status == "unavailable" and base_note:
                        release_note = f"{base_note} Tracking {branch_name} branch instead."
                    if not can_fast_forward:
                        message = repo_info["unavailableReason"]
                    elif update_available:
                        message = (
                            f"{commits_behind} new update{'s' if commits_behind != 1 else ''} ready to install."
                        )
                    else:
                        message = "VPSAgent is up to date."
                else:
                    update_source = "release" if release_repo else "none"
                    release_note = base_note
                    message = base_note or repo_info["unavailableReason"]

            with self._update_lock:
                if self._update_state.get("state") != "updating":
                    self._update_state["checkedAt"] = now_iso
                    self._update_state["updateSource"] = update_source
                    self._update_state["releaseRepo"] = release_repo
                    self._update_state["releaseStatus"] = release_status
                    self._update_state["releaseNote"] = release_note
                    self._update_state["latestVersion"] = latest_version
                    self._update_state["latestReleaseTag"] = latest_tag
                    self._update_state["latestReleaseName"] = latest_name
                    self._update_state["latestReleaseUrl"] = latest_url
                    self._update_state["latestReleaseNotes"] = latest_notes
                    self._update_state["latestReleasePublishedAt"] = latest_published_at
                    self._update_state["latestReleasePrerelease"] = latest_prerelease
                    self._update_state["latestReleaseAssetName"] = latest_asset_name
                    self._update_state["checksumAvailable"] = checksum_available
                    self._update_state["checksumStatus"] = checksum_status
                    if self._update_state.get("state") != "succeeded":
                        self._update_state["checksumSha256"] = None
                    self._update_state["latestCommit"] = latest_commit
                    self._update_state["latestCommitSubject"] = latest_subject
                    self._update_state["latestCommitDate"] = latest_date
                    self._update_state["commitsBehind"] = commits_behind
                    self._update_state["updateAvailable"] = update_available
                    self._update_state["_releaseDownloadUrl"] = dl_url
                    self._update_state["_releaseChecksumUrl"] = cs_url
                    self._update_state["_releaseChecksumAssetName"] = cs_asset_name
                    self._update_state["_releaseAssetDigest"] = asset_digest
                    if self._update_state.get("state") in ("idle", "succeeded", "failed"):
                        self._update_state["message"] = message
                    self._persist_update_state(self._update_state)
                snapshot = dict(self._update_state)

        return self._build_update_status_response(repo_info, snapshot)
