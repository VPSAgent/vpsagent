class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def start_core_update(self, payload: dict[str, Any]) -> dict[str, Any]:
        requested_source: str | None = None
        if isinstance(payload, dict) and payload.get("source") is not None:
            raw_src = payload.get("source")
            if raw_src not in ("auto", "release", "git"):
                raise BridgeRequestError(
                    400, "Field 'source' must be one of: auto, release, git."
                )
            requested_source = raw_src

        repo_info = self._inspect_core_repo()
        if repo_info.get("dirtyWorkingTree"):
            raise BridgeRequestError(
                400,
                repo_info["unavailableReason"]
                or "Local edits exist in the VPSAgent source folder. Clean or commit them before updating.",
            )

        with self._update_lock:
            if self._update_state.get("state") == "updating":
                raise BridgeRequestError(
                    409, "A VPSAgent update is already in progress."
                )
            prev_source = self._update_state.get("updateSource")
            cached_dl_url = self._update_state.get("_releaseDownloadUrl")
            state_snapshot = dict(self._update_state)

        if requested_source == "release":
            use_release = True
        elif requested_source == "git":
            use_release = False
        else:
            use_release = bool(
                (prev_source == "release" and cached_dl_url)
                or not repo_info.get("hasGit")
            )

        if use_release:
            if not repo_info.get("hasCoreEnv"):
                raise BridgeRequestError(
                    400, f"Core .env file not found in {self.vpsagent_root}."
                )

            if (
                requested_source in (None, "auto")
                and not repo_info.get("hasGit")
                and state_snapshot.get("checkedAt")
                and not state_snapshot.get("updateAvailable")
                and repo_info.get("hasLocalSource")
                and repo_info.get("repoDir")
            ):
                return self._start_local_release_rebuild(repo_info)

            release_target: dict[str, Any]
            if cached_dl_url and state_snapshot.get("latestReleaseTag"):
                release_target = {
                    "releaseRepo": state_snapshot.get("releaseRepo")
                    or self._resolve_release_repo(repo_info)
                    or DEFAULT_RELEASE_REPO,
                    "tag": state_snapshot["latestReleaseTag"],
                    "version": state_snapshot.get("latestVersion")
                    or normalize_version_label(state_snapshot["latestReleaseTag"]),
                    "name": state_snapshot.get("latestReleaseName")
                    or state_snapshot["latestReleaseTag"],
                    "htmlUrl": state_snapshot.get("latestReleaseUrl"),
                    "notes": state_snapshot.get("latestReleaseNotes"),
                    "publishedAt": state_snapshot.get("latestReleasePublishedAt"),
                    "prerelease": bool(state_snapshot.get("latestReleasePrerelease")),
                    "assetName": state_snapshot.get("latestReleaseAssetName"),
                    "downloadUrl": cached_dl_url,
                    "checksumUrl": state_snapshot.get("_releaseChecksumUrl"),
                    "checksumAssetName": state_snapshot.get("_releaseChecksumAssetName"),
                    "assetDigestSha256": state_snapshot.get("_releaseAssetDigest"),
                    "checksumAvailable": bool(state_snapshot.get("checksumAvailable")),
                }
            else:
                release_repo = self._resolve_release_repo(repo_info) or DEFAULT_RELEASE_REPO
                fetched = self._fetch_latest_github_release(release_repo)
                if fetched.get("status") != "ok":
                    raise BridgeRequestError(
                        400,
                        fetched.get("note")
                        or "No GitHub release is available to install yet.",
                    )
                release_target = fetched

            if is_release_older(
                repo_info.get("currentVersion"),
                release_target.get("tag"),
                current_release_tag=repo_info.get("currentReleaseTag"),
            ):
                if (
                    requested_source in (None, "auto")
                    and not repo_info.get("hasGit")
                    and repo_info.get("hasLocalSource")
                    and repo_info.get("repoDir")
                ):
                    return self._start_local_release_rebuild(repo_info)
                cur_label = (
                    repo_info.get("currentReleaseTag")
                    or (
                        f"v{repo_info['currentVersion']}"
                        if repo_info.get("currentVersion")
                        else "current install"
                    )
                )
                raise BridgeRequestError(
                    400,
                    f"Refusing to downgrade VPSAgent from {cur_label} to older release {release_target['tag']}.",
                )

            if (
                not is_release_newer(
                    repo_info.get("currentVersion"),
                    release_target.get("tag"),
                    current_release_tag=repo_info.get("currentReleaseTag"),
                )
                and not repo_info.get("hasGit")
                and repo_info.get("hasLocalSource")
                and repo_info.get("repoDir")
            ):
                return self._start_local_release_rebuild(repo_info)

            now_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                if self._update_state.get("state") == "updating":
                    raise BridgeRequestError(
                        409, "A VPSAgent update is already in progress."
                    )
                self._update_state = {
                    **self._update_state,
                    "state": "updating",
                    "phase": "downloading",
                    "updateSource": "release",
                    "releaseRepo": release_target["releaseRepo"],
                    "latestVersion": release_target["version"],
                    "latestReleaseTag": release_target["tag"],
                    "latestReleaseName": release_target["name"],
                    "latestReleaseUrl": release_target["htmlUrl"],
                    "latestReleaseNotes": release_target["notes"],
                    "latestReleasePublishedAt": release_target["publishedAt"],
                    "latestReleasePrerelease": bool(release_target["prerelease"]),
                    "latestReleaseAssetName": release_target["assetName"],
                    "checksumAvailable": bool(release_target["checksumAvailable"]),
                    "checksumStatus": (
                        "available"
                        if release_target["checksumAvailable"]
                        else "not_provided"
                    ),
                    "checksumSha256": None,
                    "_releaseDownloadUrl": release_target["downloadUrl"],
                    "_releaseChecksumUrl": release_target["checksumUrl"],
                    "_releaseChecksumAssetName": release_target["checksumAssetName"],
                    "_releaseAssetDigest": release_target["assetDigestSha256"],
                    "startedAt": now_iso,
                    "finishedAt": None,
                    "error": None,
                    "message": f"Downloading VPSAgent {release_target['tag']}...",
                    "logs": [
                        f"Starting VPSAgent update to release {release_target['tag']}..."
                    ],
                }
                self._persist_update_state(self._update_state)
                snapshot = dict(self._update_state)

            worker = threading.Thread(
                target=self._run_core_update_release_worker,
                args=(release_target,),
                name="vpsagent-release-update",
                daemon=False,
            )
            worker.start()

            return {
                "ok": True,
                "started": True,
                "status": self._build_update_status_response(repo_info, snapshot),
            }

        if (
            not repo_info.get("canGitUpdate")
            or not repo_info["repoDir"]
            or not repo_info["branch"]
        ):
            raise BridgeRequestError(
                400,
                repo_info["unavailableReason"]
                or "Automatic updates are not available on this server.",
            )

        now_iso = datetime.now(timezone.utc).isoformat()
        with self._update_lock:
            if self._update_state.get("state") == "updating":
                raise BridgeRequestError(
                    409, "A VPSAgent update is already in progress."
                )
            self._update_state = {
                **self._update_state,
                "state": "updating",
                "phase": "fetching",
                "updateSource": "git",
                "checksumStatus": "none",
                "checksumSha256": None,
                "startedAt": now_iso,
                "finishedAt": None,
                "error": None,
                "message": "Downloading the latest VPSAgent version...",
                "logs": [f"Starting VPSAgent update on branch {repo_info['branch']}..."],
            }
            self._persist_update_state(self._update_state)
            snapshot = dict(self._update_state)

        worker = threading.Thread(
            target=self._run_core_update_worker,
            args=(repo_info["repoDir"], repo_info["branch"]),
            name="vpsagent-self-update",
            daemon=False,
        )
        worker.start()

        return {
            "ok": True,
            "started": True,
            "status": self._build_update_status_response(repo_info, snapshot),
        }

    def _start_local_release_rebuild(self, repo_info: dict[str, Any]) -> dict[str, Any]:
        repo_dir = str(repo_info["repoDir"])
        label = (
            repo_info.get("currentReleaseTag")
            or (
                f"v{repo_info['currentVersion']}"
                if repo_info.get("currentVersion")
                else "installed build"
            )
        )
        now_iso = datetime.now(timezone.utc).isoformat()
        with self._update_lock:
            if self._update_state.get("state") == "updating":
                raise BridgeRequestError(
                    409, "A VPSAgent update is already in progress."
                )
            self._update_state = {
                **self._update_state,
                "state": "updating",
                "phase": "syncing",
                "updateSource": "release",
                "startedAt": now_iso,
                "finishedAt": None,
                "error": None,
                "message": f"Rebuilding VPSAgent {label}...",
                "logs": [f"Starting local rebuild of installed VPSAgent {label}..."],
            }
            self._persist_update_state(self._update_state)
            snapshot = dict(self._update_state)

        worker = threading.Thread(
            target=self._run_core_rebuild_local_worker,
            args=(repo_dir,),
            name="vpsagent-release-rebuild",
            daemon=False,
        )
        worker.start()
        return {
            "ok": True,
            "started": True,
            "status": self._build_update_status_response(repo_info, snapshot),
        }

    def _run_core_rebuild_local_worker(self, repo_dir: str) -> None:
        bridge_changed = False
        bridge_written = False
        old_bridge_bytes: bytes | None = None
        core_activated = False
        caddy_reloaded = False
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        db_snapshot_path: str | None = None
        try:
            env_file = os.path.join(self.vpsagent_root, ".env")
            if not os.path.isdir(repo_dir):
                raise RuntimeError(f"VPSAgent source directory not found: {repo_dir}.")
            if not os.path.isfile(env_file):
                raise RuntimeError(f"Core .env file not found in {self.vpsagent_root}.")

            self._append_update_log(
                "Syncing VPSAgent configuration files...",
                phase="syncing",
                message="Preparing updated server configuration...",
            )
            config_snapshots = self._sync_core_configs(repo_dir)
            db_snapshot_path = self._snapshot_core_db()

            self._append_update_log(
                "Rebuilding and restarting VPSAgent core container...",
                phase="building",
                message="Rebuilding VPSAgent (this usually takes 1-2 minutes)...",
            )
            compose_proc = self._run_core_compose_up(repo_dir)
            if compose_proc.returncode != 0:
                raise RuntimeError(
                    f"Docker rebuild failed (exit {compose_proc.returncode})."
                )
            core_activated = True

            if self._caddyfile_changed_in_snapshots(config_snapshots):
                self._append_update_log("Validating and reloading Caddy configuration...")
                with self._caddy_lock:
                    self._validate_and_reload_caddy()
                caddy_reloaded = True

            bridge_changed, old_bridge_bytes = self._install_bridge_script_if_changed(
                repo_dir
            )
            bridge_written = bridge_changed

            new_info = self._inspect_core_repo()
            label = (
                new_info.get("currentReleaseTag")
                or (
                    f"v{new_info['currentVersion']}"
                    if new_info.get("currentVersion")
                    else "installed build"
                )
            )
            done_msg = f"Rebuilt VPSAgent {label}."
            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                self._update_state = {
                    **self._update_state,
                    "state": "succeeded",
                    "phase": "completed",
                    "checkedAt": finished_iso,
                    "finishedAt": finished_iso,
                    "updateAvailable": False,
                    "error": None,
                    "message": done_msg,
                    "logs": (list(self._update_state.get("logs") or []) + [done_msg])[
                        -MAX_BUILD_LOG_LINES:
                    ],
                }
                self._persist_update_state(self._update_state)

            if bridge_changed:
                self._schedule_bridge_restart()
        except Exception as exc:
            err_text = redact_secrets(str(exc))
            rollback_notes: list[str] = []
            if bridge_written:
                note = self._restore_bridge_script(old_bridge_bytes)
                if note:
                    rollback_notes.append(note)
            rollback_notes.extend(self._restore_core_configs(config_snapshots))
            self._rollback_restored_caddy_if_needed(
                rollback_notes, was_active=(caddy_reloaded or core_activated)
            )
            if core_activated and os.path.isdir(repo_dir):
                db_note = self._restore_core_db(db_snapshot_path)
                if db_note:
                    rollback_notes.append(db_note)
                try:
                    self._run_core_compose_up(repo_dir, log_output=False, timeout=300)
                except Exception:
                    pass
            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                extra_logs = [f"ERROR: {err_text}", *rollback_notes]
                self._update_state = {
                    **self._update_state,
                    "state": "failed",
                    "phase": "failed",
                    "finishedAt": finished_iso,
                    "error": err_text,
                    "message": "VPSAgent rebuild failed.",
                    "logs": (
                        list(self._update_state.get("logs") or []) + extra_logs
                    )[-MAX_BUILD_LOG_LINES:],
                }
                self._persist_update_state(self._update_state)

    def _run_core_update_release_worker(self, release_target: dict[str, Any]) -> None:
        bridge_changed = False
        bridge_written = False
        old_bridge_bytes: bytes | None = None
        core_activated = False
        caddy_reloaded = False
        source_persisted = False
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        db_snapshot_path: str | None = None
        tmp_dir: str | None = None
        staging_dir: str | None = None
        backup_release_dir: str | None = None
        final_release_dir: str | None = None
        swapped_new_release = False
        checksum_status = "not_provided"
        actual_sha256: str | None = None
        tag = str(release_target["tag"]).strip()
        release_repo = str(release_target.get("releaseRepo") or DEFAULT_RELEASE_REPO)
        prev_repo_dir = self.repo_dir
        active_src_path = _active_source_path(self.vpsagent_root)
        had_active_source = os.path.isfile(active_src_path) and not os.path.islink(
            active_src_path
        )
        prev_active_source_bytes: bytes | None = None
        if had_active_source:
            try:
                with open(active_src_path, "rb") as afh:
                    prev_active_source_bytes = afh.read()
            except OSError:
                prev_active_source_bytes = None

        try:
            repo_info_now = self._inspect_core_repo()
            if is_release_older(
                repo_info_now.get("currentVersion"),
                tag,
                current_release_tag=repo_info_now.get("currentReleaseTag"),
            ):
                cur_label = (
                    repo_info_now.get("currentReleaseTag")
                    or (
                        f"v{repo_info_now['currentVersion']}"
                        if repo_info_now.get("currentVersion")
                        else "current install"
                    )
                )
                raise RuntimeError(
                    f"Refusing to downgrade VPSAgent from {cur_label} to older release {tag}."
                )

            env_file = os.path.join(self.vpsagent_root, ".env")
            if not os.path.isfile(env_file):
                raise RuntimeError(
                    f"Core .env file not found in {self.vpsagent_root}."
                )

            releases_dir = os.path.join(self.vpsagent_root, "releases")
            if os.path.islink(releases_dir):
                raise RuntimeError(
                    f"Security boundary violation: {releases_dir} cannot be a symlink."
                )
            os.makedirs(releases_dir, mode=0o750, exist_ok=True)
            safe_tag = re.sub(r"[^A-Za-z0-9._+-]", "-", tag).strip(".-") or "release"
            if safe_tag in (".", "..") or ".." in safe_tag:
                safe_tag = "release"

            tmp_dir = tempfile.mkdtemp(prefix=".tmp-", dir=releases_dir)
            os.chmod(tmp_dir, 0o700)
            archive_name = release_target.get("assetName") or f"vpsagent-{safe_tag}.tar.gz"
            safe_archive_name = (
                re.sub(r"[^A-Za-z0-9._-]", "_", os.path.basename(archive_name)).strip(".")
                or f"vpsagent-{safe_tag}.tar.gz"
            )
            archive_path = os.path.join(tmp_dir, safe_archive_name)

            # Step 1: Download release tarball while computing SHA-256
            self._append_update_log(
                f"Downloading release archive for {tag} from {release_repo}...",
                phase="downloading",
                message=f"Downloading VPSAgent {tag}...",
            )
            dl_status, _headers, _body, actual_sha256 = self._fetch_release_http(
                release_target["downloadUrl"],
                accept="application/octet-stream",
                max_bytes=MAX_RELEASE_ARCHIVE_BYTES,
                timeout=120.0,
                stream_to_file=archive_path,
            )
            if dl_status < 200 or dl_status >= 300 or not actual_sha256:
                raise RuntimeError(
                    f"Release download failed with HTTP {dl_status}."
                )
            self._append_update_log(f"Downloaded archive (SHA-256: {actual_sha256[:16]}...).")

            # Step 2: Verify SHA-256 checksum
            self._append_update_log(
                "Verifying release archive integrity...",
                phase="verifying",
                message="Verifying SHA-256 checksum...",
            )
            checksum_url = release_target.get("checksumUrl")
            checksum_asset_name = release_target.get("checksumAssetName") or ""
            asset_digest = release_target.get("assetDigestSha256")
            parsed_checksum: str | None = None
            core_image_digest: str | None = None

            if checksum_url:
                try:
                    cs_status, _cs_headers, cs_body, _ = self._fetch_release_http(
                        checksum_url,
                        accept="application/octet-stream",
                        max_bytes=MAX_CHECKSUM_FILE_BYTES,
                        timeout=20.0,
                    )
                except Exception as cs_exc:
                    checksum_status = "failed"
                    raise RuntimeError(
                        f"Could not download release checksum file: {cs_exc}"
                    ) from cs_exc
                if cs_status < 200 or cs_status >= 300 or cs_body is None:
                    checksum_status = "failed"
                    raise RuntimeError(
                        f"Could not download release checksum file ({cs_status})."
                    )
                cs_text = cs_body.decode("utf-8", errors="replace")
                allow_bare = checksum_asset_name.lower().endswith(
                    (".sha256", ".sha256sum")
                )
                parsed_checksum = parse_sha256_checksum(
                    cs_text, archive_name, allow_bare_hash=allow_bare
                )
                if not parsed_checksum:
                    checksum_status = "failed"
                    raise RuntimeError(
                        f'Release checksum file "{checksum_asset_name or "SHA256SUMS"}" did not contain a valid SHA-256 entry for {archive_name}.'
                    )
                core_image_digest = parse_sha256_checksum(
                    cs_text, "vpsagent-core-image", allow_bare_hash=False
                )

            if parsed_checksum and asset_digest and not hmac.compare_digest(
                parsed_checksum.lower(), str(asset_digest).lower()
            ):
                checksum_status = "failed"
                raise RuntimeError(
                    "Release checksum file disagrees with GitHub asset digest. Update aborted safely."
                )

            expected_sha256 = parsed_checksum or asset_digest
            if expected_sha256:
                if not hmac.compare_digest(
                    actual_sha256.lower(), str(expected_sha256).lower()
                ):
                    checksum_status = "failed"
                    raise RuntimeError(
                        "Release checksum verification failed (SHA-256 mismatch). Update aborted safely."
                    )
                checksum_status = "verified"
                self._append_update_log(
                    f"Verified SHA-256 checksum ({actual_sha256[:16]}...)."
                )
            else:
                checksum_status = "not_provided"
                self._append_update_log(
                    f"Archive SHA-256: {actual_sha256[:16]}... (no checksum asset published for this release)."
                )

            # Step 3: Safely extract into staging dir and validate structure
            self._append_update_log(
                f"Extracting VPSAgent {tag}...",
                phase="extracting",
                message=f"Extracting VPSAgent {tag}...",
            )
            staging_dir = tempfile.mkdtemp(prefix=f".staging-{safe_tag}-", dir=releases_dir)
            os.chmod(staging_dir, 0o755)
            extracted = safe_extract_release_tarball(archive_path, staging_dir)
            tag_version = (
                normalize_version_label(tag) if parse_semver(tag) is not None else None
            )
            resolved_ver = (
                tag_version
                or release_target.get("version")
                or extracted.get("version")
                or normalize_version_label(tag)
                or tag
            )
            meta_payload = {
                "tag": tag,
                "version": resolved_ver,
                "releaseRepo": release_repo,
                "releaseUrl": release_target.get("htmlUrl"),
                "sha256": actual_sha256,
                "checksumStatus": checksum_status,
                "installedAt": datetime.now(timezone.utc).isoformat(),
            }
            meta_path = os.path.join(staging_dir, ".vpsagent-release.json")
            with open(meta_path, "w", encoding="utf-8") as mfh:
                json.dump(meta_payload, mfh, indent=2)
            os.chmod(meta_path, 0o644)

            final_release_dir = os.path.join(releases_dir, safe_tag)
            real_releases = os.path.realpath(releases_dir)
            if not os.path.abspath(final_release_dir).startswith(real_releases + os.sep):
                raise RuntimeError("Invalid release directory path.")
            if os.path.lexists(final_release_dir):
                backup_release_dir = os.path.join(
                    releases_dir, f".prev-{safe_tag}-{os.getpid()}"
                )
                os.replace(final_release_dir, backup_release_dir)
            os.replace(staging_dir, final_release_dir)
            staging_dir = None
            swapped_new_release = True
            os.chmod(final_release_dir, 0o755)

            # Step 4: Snapshot & sync Caddyfile + docker-compose.yml (never touches 00-default.caddy)
            self._append_update_log(
                "Syncing VPSAgent configuration files...",
                phase="syncing",
                message="Preparing updated server configuration...",
            )
            config_snapshots = self._sync_core_configs(final_release_dir)
            db_snapshot_path = self._snapshot_core_db()

            # Step 5: Pull prebuilt image (digest-pinned when verified in SHA256SUMS)
            # or rebuild & restart vpsagent-core container. Preserve the previous image
            # under `vpsagent/core:rollback` until the whole update is committed.
            prebuilt_image: str | None = None
            if self.release_api_base == DEFAULT_GITHUB_API_BASE:
                if core_image_digest:
                    prebuilt_image = self._prebuilt_core_image_ref(
                        release_repo, tag, digest=core_image_digest
                    )
                elif checksum_status != "verified":
                    prebuilt_image = self._prebuilt_core_image_ref(release_repo, tag)

            old_core_image_id = self._inspect_core_image_id()
            has_rollback_image = bool(old_core_image_id and self._tag_core_rollback_image())
            core_touch_started = True
            self._append_update_log(
                "Updating and restarting VPSAgent core container...",
                phase="building",
                message="Updating VPSAgent container...",
            )
            compose_proc = self._run_core_compose_up(
                final_release_dir,
                prebuilt_image=prebuilt_image,
                cleanup_old_image=False,
            )
            if compose_proc.returncode != 0:
                raise RuntimeError(
                    f"Docker rebuild failed (exit {compose_proc.returncode})."
                )
            core_activated = True

            # Step 5b: Validate and reload Caddy if Caddyfile changed
            if self._caddyfile_changed_in_snapshots(config_snapshots):
                self._append_update_log("Validating and reloading Caddy configuration...")
                with self._caddy_lock:
                    self._validate_and_reload_caddy()
                caddy_reloaded = True

            # Step 6: Install updated runtime-bridge.py if changed (before persisting active-source.json)
            bridge_changed, old_bridge_bytes = self._install_bridge_script_if_changed(
                final_release_dir
            )
            bridge_written = bridge_changed

            # Step 7: Persist non-secret active-source pointer cleanly (never reads or rewrites .env)
            _write_active_source_file(
                self.vpsagent_root,
                final_release_dir,
                release_tag=tag,
                release_repo=release_repo,
            )
            self.repo_dir = final_release_dir
            source_persisted = True

            # Safe to drop rollback tag and superseded image only after the update is committed.
            if has_rollback_image:
                self._remove_image_ref_best_effort("vpsagent/core:rollback")
            if old_core_image_id:
                new_core_image_id = self._inspect_core_image_id()
                if new_core_image_id and new_core_image_id != old_core_image_id:
                    self._remove_image_ref_best_effort(old_core_image_id)

            if backup_release_dir and os.path.isdir(backup_release_dir):
                shutil.rmtree(backup_release_dir, ignore_errors=True)
                backup_release_dir = None
            self._prune_old_releases(releases_dir, keep_dir=final_release_dir)

            finished_iso = datetime.now(timezone.utc).isoformat()
            done_msg = (
                f"Updated VPSAgent to {tag} (SHA-256 verified)."
                if checksum_status == "verified"
                else f"Updated VPSAgent to {tag}."
            )
            with self._update_lock:
                self._update_state = {
                    **self._update_state,
                    "state": "succeeded",
                    "phase": "completed",
                    "updateSource": "release",
                    "releaseStatus": "up_to_date",
                    "releaseNote": None,
                    "checkedAt": finished_iso,
                    "finishedAt": finished_iso,
                    "latestVersion": resolved_ver,
                    "latestReleaseTag": tag,
                    "checksumStatus": checksum_status,
                    "checksumSha256": actual_sha256,
                    "commitsBehind": 0,
                    "updateAvailable": False,
                    "error": None,
                    "message": done_msg,
                    "logs": (list(self._update_state.get("logs") or []) + [done_msg])[
                        -MAX_BUILD_LOG_LINES:
                    ],
                }
                self._persist_update_state(self._update_state)

            if bridge_changed:
                self._schedule_bridge_restart()
        except Exception as exc:
            err_text = _scrub_secret_values(
                str(exc),
                [self.release_github_token] if self.release_github_token else None,
            )
            rollback_notes: list[str] = []
            if source_persisted:
                self.repo_dir = prev_repo_dir
                try:
                    if had_active_source and prev_active_source_bytes is not None:
                        tmp_act = f"{active_src_path}.rollback.{os.getpid()}"
                        with open(tmp_act, "wb") as afh:
                            afh.write(prev_active_source_bytes)
                        os.chmod(tmp_act, 0o644)
                        os.replace(tmp_act, active_src_path)
                    elif os.path.lexists(active_src_path):
                        os.unlink(active_src_path)
                    rollback_notes.append("Restored previous active source pointer.")
                except OSError as src_exc:
                    rollback_notes.append(
                        f"Failed to restore active source pointer: {redact_secrets(str(src_exc))}"
                    )

            if bridge_written:
                note = self._restore_bridge_script(old_bridge_bytes)
                if note:
                    rollback_notes.append(note)

            rollback_notes.extend(self._restore_core_configs(config_snapshots))
            self._rollback_restored_caddy_if_needed(
                rollback_notes, was_active=(caddy_reloaded or core_activated)
            )

            stack_rolled_back = False
            if (core_activated or locals().get("core_touch_started")) and prev_repo_dir and os.path.isdir(prev_repo_dir):
                if core_activated:
                    db_note = self._restore_core_db(db_snapshot_path)
                    if db_note:
                        rollback_notes.append(db_note)
                restored_from_tag = bool(
                    locals().get("has_rollback_image") and self._restore_core_rollback_image()
                )
                try:
                    rb_proc = self._run_core_compose_up(
                        prev_repo_dir,
                        log_output=False,
                        timeout=120 if restored_from_tag else 300,
                        no_build=restored_from_tag,
                        cleanup_old_image=False,
                    )
                    if rb_proc.returncode == 0:
                        stack_rolled_back = True
                        rollback_notes.append(
                            "Restored previous core container image."
                            if restored_from_tag
                            else "Rebuilt core container back to previous source."
                        )
                    elif restored_from_tag:
                        rb_proc2 = self._run_core_compose_up(
                            prev_repo_dir,
                            log_output=False,
                            timeout=300,
                            cleanup_old_image=False,
                        )
                        if rb_proc2.returncode == 0:
                            stack_rolled_back = True
                            rollback_notes.append(
                                "Rebuilt core container back to previous source."
                            )
                except Exception as rb_exc:
                    rollback_notes.append(
                        f"Could not restore previous core container: {redact_secrets(str(rb_exc))}"
                    )
            if locals().get("has_rollback_image"):
                self._remove_image_ref_best_effort("vpsagent/core:rollback")
            if locals().get("prebuilt_image"):
                self._remove_image_ref_best_effort(locals()["prebuilt_image"])

            has_same_tag_backup = bool(
                backup_release_dir and os.path.isdir(backup_release_dir)
            )
            can_remove_new_release = bool(
                not core_activated
                or has_same_tag_backup
                or (stack_rolled_back and self.repo_dir != final_release_dir)
            )
            if final_release_dir and can_remove_new_release and (
                swapped_new_release or has_same_tag_backup
            ):
                try:
                    if os.path.isdir(final_release_dir):
                        shutil.rmtree(final_release_dir, ignore_errors=True)
                    if backup_release_dir and os.path.isdir(backup_release_dir):
                        os.replace(backup_release_dir, final_release_dir)
                        backup_release_dir = None
                        rollback_notes.append(
                            f"Restored previous release directory {tag}."
                        )
                except OSError:
                    pass
            elif (
                core_activated
                and final_release_dir
                and os.path.isdir(final_release_dir)
                and not can_remove_new_release
            ):
                rollback_notes.append(
                    f"Preserved {final_release_dir} because the new core container was already started and rollback did not revert it."
                )

            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                extra_logs = [f"ERROR: {err_text}", *rollback_notes]
                self._update_state = {
                    **self._update_state,
                    "state": "failed",
                    "phase": "failed",
                    "checksumStatus": (
                        "failed"
                        if checksum_status == "failed"
                        else self._update_state.get("checksumStatus", "none")
                    ),
                    "finishedAt": finished_iso,
                    "error": err_text,
                    "message": "VPSAgent update failed.",
                    "logs": (
                        list(self._update_state.get("logs") or []) + extra_logs
                    )[-MAX_BUILD_LOG_LINES:],
                }
                self._persist_update_state(self._update_state)
        finally:
            if tmp_dir and os.path.exists(tmp_dir):
                shutil.rmtree(tmp_dir, ignore_errors=True)
            if staging_dir and os.path.exists(staging_dir):
                shutil.rmtree(staging_dir, ignore_errors=True)
            if backup_release_dir and os.path.exists(backup_release_dir):
                shutil.rmtree(backup_release_dir, ignore_errors=True)

    def _run_core_update_worker(self, repo_dir: str, branch: str) -> None:
        bridge_changed = False
        bridge_written = False
        old_bridge_bytes: bytes | None = None
        core_activated = False
        caddy_reloaded = False
        prev_commit: str | None = None
        after_commit: str | None = None
        merged_new_commit = False
        config_snapshots: list[tuple[str, bytes | None, bytes]] = []
        db_snapshot_path: str | None = None
        try:
            # Record current HEAD so we can roll back cleanly if Docker build fails
            prev_proc = self._run_repo_git(repo_dir, ["rev-parse", "HEAD"], timeout=10)
            if prev_proc.returncode == 0 and (prev_proc.stdout or "").strip():
                prev_commit = (prev_proc.stdout or "").strip()

            # Step 1: Fetch and fast-forward checkout
            self._append_update_log(
                f"Fetching origin/{branch}...",
                phase="fetching",
                message="Downloading the latest VPSAgent code...",
            )
            fetch_proc = self._run_repo_git(
                repo_dir, ["fetch", "--prune", "origin", branch], timeout=60
            )
            if fetch_proc.returncode != 0:
                detail = (fetch_proc.stderr or fetch_proc.stdout or "git fetch failed").strip()
                raise RuntimeError(f"Could not download updates from Git: {detail}")

            status_proc = self._run_repo_git(
                repo_dir, ["status", "--porcelain"], timeout=10
            )
            if status_proc.returncode == 0 and (status_proc.stdout or "").strip():
                raise RuntimeError(
                    "Local edits exist in the VPSAgent source folder. Clean or commit them before updating."
                )

            merge_proc = self._run_repo_git(
                repo_dir, ["merge", "--ff-only", f"origin/{branch}"], timeout=30
            )
            if merge_proc.returncode != 0:
                detail = (merge_proc.stderr or merge_proc.stdout or "git merge failed").strip()
                raise RuntimeError(
                    f"Could not fast-forward VPSAgent cleanly: {detail}"
                )
            after_merge_proc = self._run_repo_git(
                repo_dir, ["rev-parse", "HEAD"], timeout=10
            )
            after_commit = (
                (after_merge_proc.stdout or "").strip()
                if after_merge_proc.returncode == 0
                else None
            )
            merged_new_commit = bool(
                prev_commit and after_commit and after_commit != prev_commit
            )
            for line in ((merge_proc.stdout or "") + "\n" + (merge_proc.stderr or "")).splitlines():
                if line.strip():
                    self._append_update_log(line)

            # Step 2: Snapshot existing core configs before syncing updated files into VPSAGENT_ROOT
            # Note: Never overwrite caddy/apps.d/00-default.caddy during updates so an app
            # with slug "00-default" never loses its live HTTPS route.
            self._append_update_log(
                "Syncing VPSAgent configuration files...",
                phase="syncing",
                message="Preparing updated server configuration...",
            )
            config_snapshots = self._sync_core_configs(repo_dir)
            db_snapshot_path = self._snapshot_core_db()

            # Step 3: Rebuild and restart vpsagent-core stack
            self._append_update_log(
                "Rebuilding and restarting VPSAgent core container...",
                phase="building",
                message="Rebuilding VPSAgent (this usually takes 1-2 minutes)...",
            )
            compose_proc = self._run_core_compose_up(repo_dir)
            if compose_proc.returncode != 0:
                raise RuntimeError(
                    f"Docker rebuild failed (exit {compose_proc.returncode})."
                )
            core_activated = True

            # Step 3b: Validate and reload Caddy if Caddyfile changed
            if self._caddyfile_changed_in_snapshots(config_snapshots):
                self._append_update_log("Validating and reloading Caddy configuration...")
                with self._caddy_lock:
                    self._validate_and_reload_caddy()
                caddy_reloaded = True

            # Step 4: Install updated runtime-bridge.py if changed
            bridge_changed, old_bridge_bytes = self._install_bridge_script_if_changed(
                repo_dir
            )
            bridge_written = bridge_changed

            # Record success BEFORE restarting runtime-bridge.service so status survives restart
            new_info = self._inspect_core_repo()
            finished_iso = datetime.now(timezone.utc).isoformat()
            short_sha = (new_info["currentCommit"] or "")[:7]
            ver_label = (
                f"v{new_info['currentVersion']}"
                if new_info["currentVersion"]
                else "latest version"
            )
            done_msg = (
                f"Updated VPSAgent to {ver_label} ({short_sha})."
                if short_sha
                else f"Updated VPSAgent to {ver_label}."
            )
            with self._update_lock:
                self._update_state = {
                    **self._update_state,
                    "state": "succeeded",
                    "phase": "completed",
                    "checkedAt": finished_iso,
                    "finishedAt": finished_iso,
                    "latestCommit": new_info["currentCommit"],
                    "commitsBehind": 0,
                    "updateAvailable": False,
                    "error": None,
                    "message": done_msg,
                    "logs": (list(self._update_state.get("logs") or []) + [done_msg])[
                        -MAX_BUILD_LOG_LINES:
                    ],
                }
                self._persist_update_state(self._update_state)

            if bridge_changed:
                self._schedule_bridge_restart()
        except Exception as exc:
            err_text = redact_secrets(str(exc))
            rollback_notes: list[str] = []
            if bridge_written:
                note = self._restore_bridge_script(old_bridge_bytes)
                if note:
                    rollback_notes.append(note)
            rollback_notes.extend(self._restore_core_configs(config_snapshots))
            self._rollback_restored_caddy_if_needed(
                rollback_notes, was_active=(caddy_reloaded or core_activated)
            )

            # Only roll back Git checkout if it is still clean and at the exact merged commit
            # (never discard local edits the owner made while Docker was building).
            rolled_back_git = False
            if merged_new_commit and prev_commit:
                try:
                    cur_head_proc = self._run_repo_git(
                        repo_dir, ["rev-parse", "HEAD"], timeout=10
                    )
                    cur_head = (
                        (cur_head_proc.stdout or "").strip()
                        if cur_head_proc.returncode == 0
                        else None
                    )
                    cur_status_proc = self._run_repo_git(
                        repo_dir, ["status", "--porcelain"], timeout=10
                    )
                    is_still_clean = (
                        cur_status_proc.returncode == 0
                        and not (cur_status_proc.stdout or "").strip()
                    )
                    if is_still_clean and cur_head == after_commit:
                        rb_proc = self._run_repo_git(
                            repo_dir, ["reset", "--hard", prev_commit], timeout=20
                        )
                        if rb_proc.returncode == 0:
                            rolled_back_git = True
                            rollback_notes.append(
                                f"Rolled source checkout back to running commit {prev_commit[:7]}."
                            )
                    else:
                        rollback_notes.append(
                            "Skipped automatic Git rollback because local changes were detected in the checkout during the build."
                        )
                except Exception:
                    pass
            if core_activated and rolled_back_git and os.path.isdir(repo_dir):
                db_note = self._restore_core_db(db_snapshot_path)
                if db_note:
                    rollback_notes.append(db_note)
                try:
                    self._run_core_compose_up(repo_dir, log_output=False, timeout=300)
                except Exception:
                    pass
            finished_iso = datetime.now(timezone.utc).isoformat()
            with self._update_lock:
                extra_logs = [f"ERROR: {err_text}", *rollback_notes]
                self._update_state = {
                    **self._update_state,
                    "state": "failed",
                    "phase": "failed",
                    "finishedAt": finished_iso,
                    "error": err_text,
                    "message": "VPSAgent update failed.",
                    "logs": (
                        list(self._update_state.get("logs") or []) + extra_logs
                    )[-MAX_BUILD_LOG_LINES:],
                }
                self._persist_update_state(self._update_state)
