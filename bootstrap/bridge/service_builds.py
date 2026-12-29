class RuntimeService:  # continued (build_bridge.py leaves this line out)
    def lifecycle(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        action = payload.get("action")
        if not isinstance(action, str) or action not in ALLOWED_LIFECYCLE_ACTIONS:
            raise BridgeRequestError(
                400, "Field 'action' must be one of: start, stop, restart, restart_unhealthy, status."
            )

        with self._lock_for(slug):
            app_dir = resolve_scoped_app_dir(self.apps_root, slug)
            with self._validated_compose_context(
                app_dir,
                slug,
                prepare_volumes=(action == "start"),
                recursive_chown=False,
                require_gpu_if_requested=(
                    action in ("start", "restart", "restart_unhealthy")
                ),
            ) as (
                compose_path,
                project_dir,
            ):
                base = self._compose_cmd_base(slug, project_dir, compose_path)
                if action != "status":
                    self._databases_up_for_backup.discard(slug)
                if action == "start":
                    self._clear_host_health(slug)
                    self._run_docker(
                        [*base, "up", "-d", "--remove-orphans"], timeout=180
                    )
                elif action == "stop":
                    self._clear_host_health(slug)
                    self._run_docker([*base, "stop"], timeout=60)
                elif action == "restart":
                    self._clear_host_health(slug)
                    self._run_docker([*base, "restart"], timeout=90)
                elif action == "restart_unhealthy":
                    live = self.inspect_workload({"slug": slug}, _skip_caddy=True)
                    primary = next((container for container in live["containers"]
                                    if container["name"] == f"vpsagent-app-{slug}"), None)
                    http = live.get("hostHttpHealth") or {}
                    if (
                        live["status"] != "error"
                        or not primary
                        or not primary["running"]
                        or primary["state"] != "running"
                        or primary["healthStatus"] == "starting"
                        or (primary["healthStatus"] != "unhealthy" and http.get("status") != "unhealthy")
                    ):
                        raise BridgeRequestError(409, "App no longer needs a health restart.")
                    self._clear_host_health(slug)
                    self._run_docker([*base, "restart", "--no-deps", "app"], timeout=90)

                status = self._compose_status(slug, project_dir, compose_path)
                if action == "status":
                    status = self._resolve_overall_status(slug, status)
                return {
                    "slug": slug,
                    "status": status,
                    "detail": f"Workload {slug} {action} -> {status}",
                }

    def _clone_repo(
        self,
        repo_url: str,
        repo_host: str,
        repo_port: int,
        validated_ips: list[str],
        branch: str | None,
        clone_dir: str,
        clone_timeout: float,
        *,
        git_token: str | None = None,
        sparse_paths: list[str] | None = None,
    ) -> tuple[str | None, str | None]:
        parent_dir = os.path.dirname(clone_dir)
        git_cfg_path = os.path.join(
            parent_dir, "git-auth.conf" if git_token else "git-empty.conf"
        )
        secret_values: list[str] = []
        if git_token:
            assert_github_host_for_token(repo_host, repo_port)
            basic_b64 = base64.b64encode(
                f"x-access-token:{git_token}".encode("utf-8")
            ).decode("ascii")
            secret_values = [git_token, basic_b64]
            cfg_content = (
                '[http "https://github.com/"]\n'
                f"\textraHeader = Authorization: Basic {basic_b64}\n"
            )
        else:
            cfg_content = ""

        fd = os.open(git_cfg_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fh.write(cfg_content)
        os.chmod(git_cfg_path, 0o600)

        def _translate_git_error(exc: BridgeRequestError) -> BridgeRequestError:
            scrubbed = _scrub_secret_values(str(exc), secret_values)
            if exc.status_code == 502 and GIT_AUTH_ERROR_RE.search(scrubbed):
                if git_token is None:
                    return BridgeRequestError(
                        401,
                        "Authentication required: this repository appears to be private or does not exist.",
                    )
                return BridgeRequestError(
                    401,
                    "GitHub authentication failed: the access token was rejected for this repository (verify it has not expired and has Read-only Contents permission for this repo).",
                )
            return BridgeRequestError(exc.status_code, scrubbed)

        def _run_clone_attempt(
            *,
            use_sparse: bool,
            attempt_timeout: float,
        ) -> None:
            with _PinnedGitConnectProxy(
                repo_host,
                repo_port,
                validated_ips,
                connect_timeout=min(15.0, attempt_timeout),
            ) as proxy:
                clone_args = [
                    "clone",
                    "--depth",
                    "1",
                    "--single-branch",
                ]
                if use_sparse:
                    clone_args.extend(["--filter=blob:none", "--no-checkout"])
                clone_args.extend(
                    [
                        "-c",
                        "protocol.file.allow=never",
                        "-c",
                        "http.followRedirects=false",
                        "-c",
                        "core.symlinks=false",
                        "-c",
                        f"http.proxy=http://127.0.0.1:{proxy.port}",
                    ]
                )
                if branch:
                    clone_args.extend(["--branch", branch])
                clone_args.extend(["--", repo_url, clone_dir])
                self._run_git(
                    clone_args,
                    timeout=attempt_timeout,
                    check=True,
                    extra_env={"GIT_CONFIG_GLOBAL": git_cfg_path},
                    secret_values=secret_values,
                )
                if use_sparse and sparse_paths:
                    ls_proc = self._run_git(
                        [
                            "-C",
                            clone_dir,
                            "ls-tree",
                            "-r",
                            "-z",
                            "--name-only",
                            "HEAD",
                        ],
                        timeout=min(10.0, attempt_timeout),
                        check=False,
                        extra_env={"GIT_CONFIG_GLOBAL": git_cfg_path},
                        secret_values=secret_values,
                    )
                    if ls_proc.returncode != 0:
                        raise BridgeRequestError(
                            502,
                            _scrub_secret_values(
                                (ls_proc.stderr or ls_proc.stdout or "ls-tree failed").strip(),
                                secret_values,
                            ),
                        )
                    all_paths = [p for p in ls_proc.stdout.split("\0") if p]
                    wanted = {*sparse_paths, *_project_files(all_paths)}
                    existing_paths = [p for p in all_paths if p in wanted]
                    if existing_paths:
                        self._run_git(
                            [
                                "-C",
                                clone_dir,
                                "-c",
                                "protocol.file.allow=never",
                                "-c",
                                "http.followRedirects=false",
                                "-c",
                                "core.symlinks=false",
                                "-c",
                                f"http.proxy=http://127.0.0.1:{proxy.port}",
                                "checkout",
                                "HEAD",
                                "--",
                                *existing_paths,
                            ],
                            timeout=attempt_timeout,
                            check=True,
                            extra_env={"GIT_CONFIG_GLOBAL": git_cfg_path},
                            secret_values=secret_values,
                        )

        clone_deadline = time.monotonic() + clone_timeout
        try:
            if sparse_paths:
                try:
                    _run_clone_attempt(use_sparse=True, attempt_timeout=clone_timeout)
                except BridgeRequestError as exc:
                    translated = _translate_git_error(exc)
                    if translated.status_code == 401 or translated.status_code == 504:
                        raise translated from exc
                    remaining = clone_deadline - time.monotonic()
                    if remaining < 1.0:
                        raise translated from exc
                    shutil.rmtree(clone_dir, ignore_errors=True)
                    try:
                        _run_clone_attempt(
                            use_sparse=False, attempt_timeout=remaining
                        )
                    except BridgeRequestError as fallback_exc:
                        raise _translate_git_error(fallback_exc) from fallback_exc
            else:
                try:
                    _run_clone_attempt(use_sparse=False, attempt_timeout=clone_timeout)
                except BridgeRequestError as exc:
                    raise _translate_git_error(exc) from exc
        finally:
            try:
                os.unlink(git_cfg_path)
            except FileNotFoundError:
                pass

        rev_proc = self._run_git(
            ["-C", clone_dir, "rev-parse", "HEAD", "--abbrev-ref", "HEAD"],
            timeout=10,
            check=False,
        )
        rev_lines = (
            [ln.strip() for ln in rev_proc.stdout.splitlines() if ln.strip()]
            if rev_proc.returncode == 0
            else []
        )
        commit_sha: str | None = None
        resolved_branch = branch
        if len(rev_lines) >= 2:
            commit_sha = rev_lines[0][:40]
            if rev_lines[1] != "HEAD":
                resolved_branch = rev_lines[1][:120]
        elif len(rev_lines) == 1:
            if re.fullmatch(r"[0-9a-fA-F]{7,40}", rev_lines[0]):
                commit_sha = rev_lines[0][:40]
            elif rev_lines[0] != "HEAD":
                resolved_branch = rev_lines[0][:120]
        return commit_sha, resolved_branch

    def _clone_public_repo(
        self,
        repo_url: str,
        repo_host: str,
        repo_port: int,
        validated_ips: list[str],
        branch: str | None,
        clone_dir: str,
        clone_timeout: float,
    ) -> tuple[str | None, str | None]:
        return self._clone_repo(
            repo_url,
            repo_host,
            repo_port,
            validated_ips,
            branch,
            clone_dir,
            clone_timeout,
            git_token=None,
        )

    def inspect_git(self, payload: dict[str, Any]) -> dict[str, Any]:
        repo_url, repo_host, repo_port, validated_ips = validate_git_repo_url_with_ips(
            payload.get("gitRepoUrl"), dns_resolver=self.dns_resolver
        )
        git_token = validate_git_token(payload.get("gitToken"))
        if git_token:
            assert_github_host_for_token(repo_host, repo_port)
        branch = validate_git_branch(payload.get("gitBranch"))
        dockerfile_rel = validate_dockerfile_path(payload.get("dockerfilePath"))
        raw_timeout = payload.get("timeoutSeconds", 45)
        if (
            not isinstance(raw_timeout, (int, float))
            or isinstance(raw_timeout, bool)
            or raw_timeout < 5
            or raw_timeout > 120
        ):
            raise BridgeRequestError(
                400, "Field 'timeoutSeconds' must be between 5 and 120."
            )

        build_dir = tempfile.mkdtemp(prefix="vpsagent-inspect-")
        os.chmod(build_dir, 0o700)
        clone_dir = os.path.join(build_dir, "repo")
        sparse_paths = [
            "Dockerfile",
            "package.json",
            "pnpm-lock.yaml",
            "yarn.lock",
            "package-lock.json",
            "requirements.txt",
            "pyproject.toml",
            ".env.example",
            ".env.sample",
            ".env.template",
            "env.example",
            "server.js",
            "index.js",
            "main.py",
            "app.py",
            "wsgi.py",
            "index.html",
        ]
        if dockerfile_rel not in ("Dockerfile", "auto") and dockerfile_rel not in sparse_paths:
            sparse_paths.append(dockerfile_rel)
        try:
            commit_sha, resolved_branch = self._clone_repo(
                repo_url,
                repo_host,
                repo_port,
                validated_ips,
                branch,
                clone_dir,
                float(raw_timeout),
                git_token=git_token,
                sparse_paths=sparse_paths,
            )
            info = _inspect_project(
                clone_dir, repo_url, resolved_branch, commit_sha, dockerfile_rel
            )
            for internal in ("generatedDockerfile", "build", "problem"):
                info.pop(internal, None)
            info["usedAuth"] = bool(git_token)
            return info
        finally:
            shutil.rmtree(build_dir, ignore_errors=True)

    def _require_project_variables(self, slug: str, build: dict[str, Any]) -> None:
        """Says at once which secret is missing, instead of after a long build and a failed start."""
        if not build.get("needs"):
            return
        app_dir = resolve_scoped_app_dir(self.apps_root, slug, require_exists=False)
        env_path = os.path.join(app_dir, ".env")
        if not os.path.lexists(env_path):
            return
        env = parse_and_validate_env_file(
            _read_regular_file_nofollow(env_path, MAX_ENV_BYTES, f'.env for "{slug}"'), slug
        )
        for need in build["needs"]:
            if not env.get(need["key"], "").strip():
                raise BridgeRequestError(
                    400,
                    f"This {need['label']} project needs the variable {need['key']}, a secret of its own. "
                    f"Add it to the app's variables and launch again. You can make one with: {need['make']}",
                )

    def build_git(self, payload: dict[str, Any]) -> dict[str, Any]:
        slug = validate_slug(payload.get("slug"))
        repo_url, repo_host, repo_port, validated_ips = validate_git_repo_url_with_ips(
            payload.get("gitRepoUrl"), dns_resolver=self.dns_resolver
        )
        git_token = validate_git_token(payload.get("gitToken"))
        secret_values: list[str] = []
        if git_token:
            assert_github_host_for_token(repo_host, repo_port)
            basic_b64 = base64.b64encode(
                f"x-access-token:{git_token}".encode("utf-8")
            ).decode("ascii")
            secret_values = [git_token, basic_b64]
        branch = validate_git_branch(payload.get("gitBranch"))
        raw_df = payload.get("dockerfilePath")
        dockerfile_rel = (
            "auto"
            if isinstance(raw_df, str) and raw_df.strip() == "auto"
            else validate_dockerfile_path(raw_df)
        )
        allow_auto_detect = bool(
            payload.get("allowAutoDetect", dockerfile_rel in ("Dockerfile", "auto"))
        )
        build_args = validate_build_args(payload.get("buildArgs"))

        raw_timeout = payload.get("timeoutSeconds", DEFAULT_BUILD_TIMEOUT_S)
        if (
            not isinstance(raw_timeout, (int, float))
            or isinstance(raw_timeout, bool)
            or raw_timeout < MIN_BUILD_TIMEOUT_S
            or raw_timeout > MAX_BUILD_TIMEOUT_S
        ):
            raise BridgeRequestError(
                400,
                f"Field 'timeoutSeconds' must be between {MIN_BUILD_TIMEOUT_S} and {MAX_BUILD_TIMEOUT_S}.",
            )
        total_timeout_s = float(raw_timeout)
        raw_previous_mode = payload.get("previousMode", "save")
        if raw_previous_mode not in ("save", "preserve", "clear"):
            raise BridgeRequestError(
                400,
                "Field 'previousMode' must be one of: save, preserve, clear.",
            )
        previous_mode = str(raw_previous_mode)
        raw_build_mem = payload.get("memoryLimitMb")
        build_memory_mb: int | None = None
        if raw_build_mem is not None:
            if (
                not isinstance(raw_build_mem, int)
                or isinstance(raw_build_mem, bool)
                or raw_build_mem < 64
                or raw_build_mem > 131072
            ):
                raise BridgeRequestError(
                    400, "Field 'memoryLimitMb' must be an integer between 64 and 131072."
                )
            build_memory_mb = raw_build_mem
        raw_build_cpu = payload.get("cpuLimit")
        build_cpu_quota_us: int | None = None
        if raw_build_cpu is not None:
            if not isinstance(raw_build_cpu, str) or not re.fullmatch(
                r"\d+(?:\.\d{1,3})?", raw_build_cpu.strip()
            ):
                raise BridgeRequestError(
                    400, "Field 'cpuLimit' must be a positive decimal string."
                )
            cpu_val = float(raw_build_cpu.strip())
            if cpu_val <= 0 or cpu_val > 1024:
                raise BridgeRequestError(
                    400, "Field 'cpuLimit' must be between 0.01 and 1024."
                )
            build_cpu_quota_us = max(10_000, int(round(cpu_val * 100_000)))
        image_tag = f"vpsagent-app-{slug}:latest"

        t0 = time.monotonic()
        deadline = t0 + total_timeout_s

        with self._lock_for(slug):
            build_dir = tempfile.mkdtemp(prefix=f"vpsagent-git-{slug}-")
            os.chmod(build_dir, 0o700)
            clone_dir = os.path.join(build_dir, "repo")
            try:
                clone_timeout = max(5.0, min(total_timeout_s * 0.4, 90.0))

                def _prepare_previous_image() -> str | None:
                    if previous_mode == "clear":
                        self._run_docker(
                            ["rmi", "-f", f"vpsagent-app-{slug}:previous"],
                            timeout=15,
                            check=False,
                        )
                        return None
                    if previous_mode == "save":
                        prev_proc = self._run_docker(
                            ["image", "inspect", "--format", "{{.Id}}", image_tag],
                            timeout=15,
                            check=False,
                        )
                        if prev_proc.returncode == 0 and prev_proc.stdout.strip():
                            return prev_proc.stdout.strip().splitlines()[0].strip()
                    return None

                if previous_mode in ("clear", "save"):
                    # Keep long-running git clones on the caller thread so
                    # overlapping rebuilds cannot fill up self._net_pool.
                    prev_fut = self._net_pool.submit(_prepare_previous_image)
                    try:
                        commit_sha, resolved_branch = self._clone_repo(
                            repo_url,
                            repo_host,
                            repo_port,
                            validated_ips,
                            branch,
                            clone_dir,
                            clone_timeout,
                            git_token=git_token,
                        )
                    except Exception:
                        prev_fut.cancel()
                        raise
                    prev_image_id = prev_fut.result()
                else:
                    prev_image_id = None
                    commit_sha, resolved_branch = self._clone_repo(
                        repo_url,
                        repo_host,
                        repo_port,
                        validated_ips,
                        branch,
                        clone_dir,
                        clone_timeout,
                        git_token=git_token,
                    )

                use_bounded_classic_builder = (
                    (build_memory_mb is not None or build_cpu_quota_us is not None)
                    and self._build_resource_limits_supported()
                )
                inspected = _inspect_project(
                    clone_dir,
                    repo_url,
                    resolved_branch,
                    commit_sha,
                    dockerfile_rel,
                    build_arg_keys=list(build_args.keys()),
                    use_buildkit_cache=(
                        self._host_has_buildx() and not use_bounded_classic_builder
                    ),
                    previous_kind=payload.get("previousRuntime"),
                )
                real_clone_dir = os.path.realpath(clone_dir)
                used_auto_dockerfile = False
                if inspected["hasDockerfile"]:
                    check_rel = "Dockerfile" if dockerfile_rel == "auto" else dockerfile_rel
                    real_dockerfile = os.path.realpath(
                        os.path.join(real_clone_dir, check_rel)
                    )
                elif (
                    allow_auto_detect
                    and dockerfile_rel in ("Dockerfile", "auto")
                    and inspected.get("generatedDockerfile")
                ):
                    self._require_project_variables(slug, inspected.get("build", {}))
                    auto_df_path = os.path.join(build_dir, "Dockerfile.vpsagent")
                    with open(auto_df_path, "w", encoding="utf-8") as fh:
                        fh.write(str(inspected["generatedDockerfile"]))
                    os.chmod(auto_df_path, 0o600)
                    real_dockerfile = auto_df_path
                    used_auto_dockerfile = True
                else:
                    raise BridgeRequestError(
                        400,
                        inspected["problem"]
                        if allow_auto_detect and inspected.get("problem")
                        else f'Dockerfile "{dockerfile_rel}" was not found in repository, and no supported Next.js, Vite, Node.js, Python, Go, Rust, PHP, Ruby, Bun, Deno, or static web project was detected.',
                    )

                remaining_s = deadline - time.monotonic()
                if remaining_s < 1.0:
                    raise BridgeRequestError(
                        504,
                        f"Git build timed out after {int(total_timeout_s)}s before Docker build.",
                    )

                # Strip .git metadata before docker build so private repo history never leaks into images.
                # Only preserve .git when a repository-supplied Dockerfile explicitly runs git or copies .git.
                if used_auto_dockerfile or not _dockerfile_needs_git_dir(real_dockerfile):
                    _strip_git_metadata_dir(real_clone_dir)

                # For auto-detected static sites without a custom .dockerignore, exclude all dotfiles/dotdirs
                # at every depth (except non-hidden files under root /.well-known) and repo metadata files.
                if used_auto_dockerfile and inspected["detectedRuntime"] == "static":
                    dockerignore_path = os.path.join(real_clone_dir, ".dockerignore")
                    if not os.path.lexists(dockerignore_path):
                        with open(dockerignore_path, "w", encoding="utf-8") as difh:
                            difh.write(
                                "\n".join(
                                    [
                                        ".git",
                                        ".*",
                                        ".*/**",
                                        "**/.*",
                                        "**/.*/**",
                                        "!.well-known",
                                        "!.well-known/**",
                                        ".well-known/.*",
                                        ".well-known/**/.*/**",
                                        ".well-known/**/.*",
                                        "**/.env*",
                                        "*.pem",
                                        "*.key",
                                        "README*",
                                        "LICENSE*",
                                        "Dockerfile*",
                                        "docker-compose*",
                                        "Makefile",
                                        "*.sh",
                                        "*.py",
                                        "",
                                    ]
                                )
                            )
                        os.chmod(dockerignore_path, 0o600)
                elif used_auto_dockerfile and "build" in inspected:
                    dockerignore_path = os.path.join(real_clone_dir, ".dockerignore")
                    if not os.path.lexists(dockerignore_path):
                        with open(dockerignore_path, "w", encoding="utf-8") as difh:
                            difh.write("\n".join([*inspected["build"]["ignore"], ""]))
                        os.chmod(dockerignore_path, 0o600)
                    elif os.path.isfile(dockerignore_path) and not os.path.islink(dockerignore_path):
                        # Keep repo-supplied ignores while still guaranteeing private .env files stay out.
                        mandatory = [
                            line
                            for line in inspected["build"]["ignore"]
                            if line in (".git", ".env", ".env.*", "**/.env*", "!.env")
                        ]
                        if mandatory:
                            with open(dockerignore_path, "a", encoding="utf-8") as difh:
                                difh.write("\n" + "\n".join(mandatory) + "\n")
                elif used_auto_dockerfile and inspected["detectedRuntime"] in (
                    "node",
                    "nextjs",
                    "vite-static",
                    "python",
                ):
                    dockerignore_path = os.path.join(real_clone_dir, ".dockerignore")
                    if not os.path.lexists(dockerignore_path):
                        # Only exclude dist/ when the project actually runs a
                        # build step; Node apps with checked-in compiled dist/
                        # and no build script need dist/ inside the image.
                        has_build_step = inspected["detectedRuntime"] in (
                            "nextjs",
                            "vite-static",
                        )
                        if inspected["detectedRuntime"] == "node":
                            pkg_path = os.path.join(real_clone_dir, "package.json")
                            if os.path.isfile(pkg_path) and not os.path.islink(pkg_path):
                                try:
                                    with open(pkg_path, "r", encoding="utf-8") as pfh:
                                        pkg_json = json.load(pfh)
                                    scripts = (
                                        pkg_json.get("scripts")
                                        if isinstance(pkg_json, dict)
                                        else None
                                    )
                                    has_build_step = bool(
                                        isinstance(scripts, dict)
                                        and isinstance(scripts.get("build"), str)
                                        and scripts["build"].strip()
                                    )
                                except (OSError, ValueError):
                                    has_build_step = False
                        ignore_entries = [
                            ".git",
                            "node_modules",
                            "**/node_modules",
                        ]
                        if has_build_step:
                            ignore_entries.extend(["dist", "**/dist"])
                        ignore_entries.extend(
                            [
                                ".next",
                                ".venv",
                                "__pycache__",
                                "**/__pycache__",
                                ".env",
                                ".env.*",
                                "**/.env*",
                                "",
                            ]
                        )
                        with open(dockerignore_path, "w", encoding="utf-8") as difh:
                            difh.write("\n".join(ignore_entries))
                        os.chmod(dockerignore_path, 0o600)

                if use_bounded_classic_builder and not used_auto_dockerfile:
                    try:
                        with open(real_dockerfile, "r", encoding="utf-8", errors="replace") as df_check:
                            df_text = df_check.read(262_144)
                        if re.search(r"(?im)^\s*RUN\s+--mount=", df_text):
                            raise BridgeRequestError(
                                400,
                                "This repository's Dockerfile uses BuildKit-only RUN --mount instructions, which cannot run under classic bounded builds while overload protection is enabled. Remove the BuildKit-only RUN --mount flag or temporarily disable overload protection to build with BuildKit.",
                            )
                    except BridgeRequestError:
                        raise
                    except OSError:
                        pass

                iid_path = os.path.join(build_dir, "image.iid")
                docker_build_cmd = [
                    "build",
                    "--label",
                    "vpsagent.managed=true",
                    "--label",
                    f"vpsagent.slug={slug}",
                ]
                if use_bounded_classic_builder:
                    if build_memory_mb is not None:
                        docker_build_cmd.extend(["--memory", f"{build_memory_mb}m"])
                    if build_cpu_quota_us is not None:
                        docker_build_cmd.extend(
                            [
                                "--cpu-period",
                                "100000",
                                "--cpu-quota",
                                str(build_cpu_quota_us),
                            ]
                        )
                for arg_key in sorted(build_args):
                    docker_build_cmd.extend(
                        ["--build-arg", f"{arg_key}={build_args[arg_key]}"]
                    )
                docker_build_cmd.extend(
                    [
                        "--iidfile",
                        iid_path,
                        "-t",
                        image_tag,
                        "-f",
                        real_dockerfile,
                        real_clone_dir,
                    ]
                )
                build_proc = self._run_docker(
                    docker_build_cmd,
                    timeout=remaining_s,
                    check=False,
                    force_classic_builder=use_bounded_classic_builder,
                )
                combined = "\n".join(
                    p for p in (build_proc.stdout, build_proc.stderr) if p
                )
                redacted = _scrub_secret_values(combined, secret_values)
                log_tail = [
                    line[:MAX_LOG_LINE_CHARS]
                    for line in redacted.splitlines()
                    if line.strip()
                ][-MAX_BUILD_LOG_LINES:]

                err_excerpt = (
                    log_tail[-1] if log_tail else "unknown Docker build error"
                )

                if build_args and not used_auto_dockerfile:
                    try:
                        with open(real_dockerfile, "r", encoding="utf-8", errors="ignore") as dffh:
                            custom_df_text = dffh.read(MAX_INSPECT_FILE_BYTES)
                    except OSError:
                        custom_df_text = ""
                    missing_df_args = [
                        k
                        for k in sorted(build_args)
                        if not re.search(rf"(?m)^\s*ARG\s+{re.escape(k)}(?:\s|=|$)", custom_df_text)
                    ]
                    if missing_df_args:
                        log_tail = (
                            log_tail
                            + [
                                f"[vpsagent] Note: custom Dockerfile does not declare ARG for {', '.join(missing_df_args)}. Add ARG lines to your build stage if your frontend needs them at build time."
                            ]
                        )[-MAX_BUILD_LOG_LINES:]

                if build_proc.returncode != 0:
                    raise BridgeRequestError(
                        502,
                        _scrub_secret_values(
                            f"Docker build failed (exit {build_proc.returncode}): {err_excerpt}",
                            secret_values,
                        ),
                        build_log_tail=log_tail,
                    )

                previous_image_saved = False
                if previous_mode == "save" and prev_image_id:
                    new_image_id = ""
                    try:
                        if os.path.isfile(iid_path):
                            with open(iid_path, "r", encoding="utf-8") as iid_fh:
                                new_image_id = iid_fh.read().strip()
                    except OSError:
                        new_image_id = ""
                    if not new_image_id:
                        new_proc = self._run_docker(
                            ["image", "inspect", "--format", "{{.Id}}", image_tag],
                            timeout=15,
                            check=False,
                        )
                        new_image_id = (
                            new_proc.stdout.strip().splitlines()[0].strip()
                            if new_proc.returncode == 0 and new_proc.stdout.strip()
                            else ""
                        )
                    if new_image_id and new_image_id != prev_image_id:
                        prev_tag = f"vpsagent-app-{slug}:previous"
                        tag_proc = self._run_docker(
                            ["tag", prev_image_id, prev_tag], timeout=15, check=False
                        )
                        previous_image_saved = tag_proc.returncode == 0

                return {
                    "ok": True,
                    "slug": slug,
                    "image": image_tag,
                    "commitSha": commit_sha,
                    "durationMs": round((time.monotonic() - t0) * 1000, 1),
                    "buildLogTail": log_tail,
                    "detectedRuntime": inspected["detectedRuntime"],
                    "usedAutoDockerfile": used_auto_dockerfile,
                    "usedAuth": bool(git_token),
                    "suggestedPort": inspected["suggestedPort"],
                    "envExampleKeys": [
                        item["key"] for item in inspected["envExampleKeys"]
                    ],
                    "previousImageSaved": previous_image_saved,
                }
            finally:
                shutil.rmtree(build_dir, ignore_errors=True)
