ENV_SECRET_KEY_HINT_RE = re.compile(
    r"(?:key|token|secret|password|passwd|pass|passphrase|credential|auth|private|database_url|redis_url)",
    re.IGNORECASE,
)
EXPOSE_PORT_RE = re.compile(r"^\s*EXPOSE\s+(\d{1,5})(?:/tcp)?(?:\s|$)", re.IGNORECASE | re.MULTILINE)
MAX_INSPECT_FILE_BYTES = 256 * 1024
MAX_ENV_EXAMPLE_BYTES = 32 * 1024


def _derive_slug_and_name_from_repo_url(repo_url: str) -> tuple[str, str]:
    parsed = urlparse(repo_url)
    segments = [seg for seg in parsed.path.split("/") if seg]
    raw_repo = segments[-1] if segments else "github-app"
    if raw_repo.lower().endswith(".git"):
        raw_repo = raw_repo[:-4]
    cleaned = re.sub(r"[^a-z0-9]+", "-", raw_repo.lower()).strip("-")
    if len(cleaned) < 2:
        cleaned = f"{cleaned or 'my'}-app"
    slug = cleaned[:48].rstrip("-")
    if len(slug) < 2 or not SLUG_PATTERN.match(slug) or slug in RESERVED_SLUGS:
        base = re.sub(r"[^a-z0-9-]", "", slug)[:40].strip("-") or "repo"
        slug = f"{base}-app"
        if slug in RESERVED_SLUGS:
            slug = "github-app"
    words = [w for w in re.split(r"[-_.\s]+", raw_repo) if w]
    display_name = " ".join(w[:1].upper() + w[1:] for w in words)[:100] or "GitHub App"
    return slug, display_name


def _is_regular_file_inside(repo_root: str, rel_path: str) -> str | None:
    real_root = os.path.realpath(repo_root)
    current = real_root
    for part in rel_path.split("/"):
        current = os.path.join(current, part)
        if os.path.islink(current):
            return None
    if not os.path.isfile(current):
        return None
    real_target = os.path.realpath(current)
    if not real_target.startswith(real_root + os.sep):
        return None
    return real_target


def _safe_read_repo_text(repo_root: str, rel_path: str, max_bytes: int) -> str | None:
    target = _is_regular_file_inside(repo_root, rel_path)
    if target is None:
        return None
    try:
        return _read_regular_file_nofollow(target, max_bytes, rel_path)
    except BridgeRequestError:
        return None


def _extract_env_example_keys(repo_root: str) -> list[dict[str, Any]]:
    seen: set[str] = set()
    keys: list[dict[str, Any]] = []
    for candidate in (".env.example", ".env.sample", ".env.template", "env.example"):
        content = _safe_read_repo_text(repo_root, candidate, MAX_ENV_EXAMPLE_BYTES)
        if not content:
            continue
        for raw_line in content.splitlines():
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[len("export ") :].strip()
            if "=" not in line:
                continue
            key = line.split("=", 1)[0].strip()
            if not key or not ENV_KEY_PATTERN.match(key):
                continue
            if key in DISALLOWED_ENV_EXACT or any(
                key.startswith(prefix) for prefix in DISALLOWED_ENV_PREFIXES
            ):
                continue
            if key in seen:
                continue
            seen.add(key)
            keys.append(
                {
                    "key": key,
                    "isSecret": bool(ENV_SECRET_KEY_HINT_RE.search(key)),
                }
            )
            if len(keys) >= 60:
                return keys
    return keys


def _detect_dockerfile_exposed_port(dockerfile_text: str) -> int:
    match = EXPOSE_PORT_RE.search(dockerfile_text)
    if match:
        port = int(match.group(1))
        if 1 <= port <= 65535:
            return port
    return 8080


_LOCAL_ARCHIVE_RE = re.compile(
    r"\.(?:whl|tar\.gz|tgz|tar\.bz2|tar\.xz|zip)(?:$|[;#\s])", re.IGNORECASE
)
_URL_SCHEME_RE = re.compile(r"^[a-zA-Z][a-zA-Z0-9+.-]*://")


def _token_references_local_path(token: str) -> bool:
    t = token.strip()
    if not t:
        return False
    low = t.lower()
    if "file:" in low:
        return True
    if t in (".", "..") or t.startswith(("./", "../", "/", "~/")):
        return True
    if "\\" in t:
        return True
    target = t.split("@", 1)[1].strip() if "@" in t else t
    target_low = target.lower()
    if (
        "file:" in target_low
        or target in (".", "..")
        or target.startswith(("./", "../", "/", "~/"))
    ):
        return True
    has_url_scheme = bool(_URL_SCHEME_RE.match(target))
    if "/" in target and not has_url_scheme:
        return True
    if _LOCAL_ARCHIVE_RE.search(target) and not has_url_scheme:
        return True
    return False


def _is_self_contained_requirements_txt(req_text: str) -> bool:
    """Return True only when requirements.txt has no local includes, constraints, editables, or path refs."""
    joined = re.sub(r"\\\r?\n", " ", req_text)
    for raw_line in joined.splitlines():
        cleaned = re.sub(r"(?:^|\s)#.*$", "", raw_line).strip()
        if not cleaned:
            continue
        try:
            tokens = shlex.split(cleaned)
        except ValueError:
            return False
        idx = 0
        while idx < len(tokens):
            tok = tokens[idx]
            low = tok.lower()
            if (
                tok == "-r"
                or tok.startswith("-r")
                or tok == "--requirement"
                or low.startswith("--requirement=")
                or tok == "-c"
                or tok.startswith("-c")
                or tok == "--constraint"
                or low.startswith("--constraint=")
                or tok == "-e"
                or tok.startswith("-e")
                or tok == "--editable"
                or low.startswith("--editable=")
            ):
                return False
            if tok in ("-f", "--find-links"):
                if idx + 1 >= len(tokens):
                    return False
                next_val = tokens[idx + 1]
                if not next_val.lower().startswith(("http://", "https://")):
                    return False
                idx += 2
                continue
            if low.startswith(("-f", "--find-links=")):
                val = tok.split("=", 1)[1] if "=" in tok else tok[2:]
                if not val.lower().startswith(("http://", "https://")):
                    return False
            if "=" in tok and tok.startswith("--"):
                _, opt_val = tok.split("=", 1)
                if _token_references_local_path(opt_val):
                    return False
            elif _token_references_local_path(tok):
                return False
            idx += 1
    return True


def _build_node_install_lines(
    pkg_manager: str,
    *,
    use_buildkit_cache: bool = True,
    repo_id: str | None = None,
) -> list[str]:
    suffix = f"-{repo_id}" if repo_id else ""
    if pkg_manager == "pnpm":
        mount = (
            f"--mount=type=cache,id=pnpm{suffix},target=/root/.local/share/pnpm/store "
            if use_buildkit_cache
            else ""
        )
        return [
            "RUN corepack enable",
            "COPY package.json pnpm-lock.yaml* ./",
            f"RUN {mount}pnpm install --frozen-lockfile || pnpm install",
        ]
    if pkg_manager == "yarn":
        mount = (
            f"--mount=type=cache,id=yarn{suffix},target=/usr/local/share/.cache/yarn "
            if use_buildkit_cache
            else ""
        )
        return [
            "RUN corepack enable",
            "COPY package.json yarn.lock* ./",
            f"RUN {mount}yarn install --frozen-lockfile || yarn install",
        ]
    if pkg_manager == "bun":
        # No shared cache: Bun does not check cached packages again, so one project could plant files
        # in another one's. The build needs the development packages, whatever NODE_ENV says.
        return [
            f"COPY --from=oven/bun:{_BUN_VERSIONS[0]}-alpine /usr/local/bin/bun /usr/local/bin/bun",
            "COPY package.json bun.lock* bun.lockb* ./",
            "RUN NODE_ENV=development bun install --frozen-lockfile || NODE_ENV=development bun install",
        ]
    mount = (
        f"--mount=type=cache,id=npm{suffix},target=/root/.npm "
        if use_buildkit_cache
        else ""
    )
    return [
        "COPY package.json package-lock.json* ./",
        f"RUN {mount}if [ -f package-lock.json ]; then npm ci --no-audit --no-fund; else npm install --no-audit --no-fund; fi",
    ]


def _inspect_cloned_repo(
    clone_dir: str,
    repo_url: str,
    resolved_branch: str | None,
    commit_sha: str | None,
    dockerfile_rel: str,
    build_arg_keys: list[str] | None = None,
    *,
    use_buildkit_cache: bool = True,
) -> dict[str, Any]:
    """
    Safely inspects a cloned public repository (strictly no symlink escapes, bounded reads,
    never extracts .env.example values) to detect its runtime, port, companion databases,
    required env key names, and optional auto-generated Locked-Apartment Dockerfile.
    """
    arg_lines = [
        f"ARG {k}"
        for k in sorted(set(build_arg_keys or []))
        if ENV_KEY_PATTERN.match(k)
        and any(k.startswith(prefix) for prefix in BUILD_TIME_PUBLIC_ENV_PREFIXES)
    ]
    suggested_slug, suggested_name = _derive_slug_and_name_from_repo_url(repo_url)
    env_example_keys = _extract_env_example_keys(clone_dir)
    env_key_names = {item["key"] for item in env_example_keys}
    notes: list[str] = []

    check_df_rel = "Dockerfile" if dockerfile_rel == "auto" else dockerfile_rel
    # Verify explicit dockerfile path does not escape via symlinks
    real_clone_dir = os.path.realpath(clone_dir)
    df_current = real_clone_dir
    for part in check_df_rel.split("/"):
        df_current = os.path.join(df_current, part)
        if os.path.islink(df_current):
            raise BridgeRequestError(
                400,
                f'Security boundary violation: Dockerfile path "{check_df_rel}" contains a symlink.',
            )
    has_dockerfile = os.path.isfile(df_current) and os.path.realpath(
        df_current
    ).startswith(real_clone_dir + os.sep)

    # Gather dependency hints from package.json and Python files for companion suggestions
    pkg_text = _safe_read_repo_text(clone_dir, "package.json", MAX_INSPECT_FILE_BYTES)
    pkg_data: dict[str, Any] | None = None
    if pkg_text:
        try:
            loaded = json.loads(pkg_text)
            if isinstance(loaded, dict):
                pkg_data = loaded
        except json.JSONDecodeError:
            pkg_data = None

    deps: dict[str, Any] = {}
    scripts: dict[str, str] = {}
    if pkg_data is not None:
        for field in ("dependencies", "devDependencies"):
            val = pkg_data.get(field)
            if isinstance(val, dict):
                deps.update(val)
        raw_scripts = pkg_data.get("scripts")
        if isinstance(raw_scripts, dict):
            scripts = {
                str(k): str(v) for k, v in raw_scripts.items() if isinstance(v, str)
            }

    req_text = _safe_read_repo_text(clone_dir, "requirements.txt", MAX_INSPECT_FILE_BYTES) or ""
    pyproject_text = _safe_read_repo_text(clone_dir, "pyproject.toml", MAX_INSPECT_FILE_BYTES) or ""
    py_deps_lower = f"{req_text}\n{pyproject_text}".lower()

    suggested_companions: list[str] = []
    if (
        any(k in env_key_names or k.startswith("POSTGRES_") for k in ("DATABASE_URL",))
        or any(k.startswith("POSTGRES_") for k in env_key_names)
        or any(d in deps for d in ("pg", "postgres", "prisma", "@prisma/client", "drizzle-orm"))
        or any(p in py_deps_lower for p in ("psycopg", "asyncpg", "sqlalchemy", "sqlmodel"))
    ):
        suggested_companions.append("postgres")
    if (
        "REDIS_URL" in env_key_names
        or any(k.startswith("REDIS_") for k in env_key_names)
        or any(d in deps for d in ("redis", "ioredis", "bullmq"))
        or re.search(r"\bredis\b", py_deps_lower)
    ):
        suggested_companions.append("redis")

    if has_dockerfile:
        df_text = _safe_read_repo_text(clone_dir, check_df_rel, MAX_INSPECT_FILE_BYTES) or ""
        suggested_port = _detect_dockerfile_exposed_port(df_text)
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": True,
            "dockerfilePath": check_df_rel,
            "detectedRuntime": "dockerfile",
            "suggestedPort": suggested_port,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": f"Uses repository {check_df_rel} (port {suggested_port}).",
            "notes": notes,
            "generatedDockerfile": None,
        }

    # Auto-detect common runtimes when no Dockerfile exists
    if pkg_data is not None:
        if _is_regular_file_inside(clone_dir, "pnpm-lock.yaml"):
            pkg_manager = "pnpm"
            run_prefix = "pnpm"
        elif _is_regular_file_inside(clone_dir, "yarn.lock"):
            pkg_manager = "yarn"
            run_prefix = "yarn"
        elif (
            ("next" in deps or "vite" in deps)
            and not _is_regular_file_inside(clone_dir, "package-lock.json")
            and any(_is_regular_file_inside(clone_dir, lock) for lock in ("bun.lock", "bun.lockb"))
        ):
            pkg_manager = "bun"
            run_prefix = "bun run"
        else:
            pkg_manager = "npm"
            run_prefix = "npm run"

        repo_cache_id = hashlib.sha256(repo_url.encode("utf-8")).hexdigest()[:12]
        install_lines = _build_node_install_lines(
            pkg_manager, use_buildkit_cache=use_buildkit_cache, repo_id=repo_cache_id
        )

        if "next" in deps:
            build_cmd = f"{run_prefix} build" if "build" in scripts else "npx next build"
            start_cmd = (
                '["sh", "-c", "npx next start -H 0.0.0.0 -p ${PORT:-3000}"]'
                if pkg_manager in ("npm", "bun")
                else f'["sh", "-c", "{pkg_manager} exec next start -H 0.0.0.0 -p ${{PORT:-3000}}"]'
            )
            generated_df = "\n".join(
                [
                    "FROM node:22-alpine",
                    "WORKDIR /app",
                    "ENV NODE_ENV=production NEXT_TELEMETRY_DISABLED=1 PORT=3000 HOSTNAME=0.0.0.0",
                    *install_lines,
                    "COPY . .",
                    *arg_lines,
                    f"RUN {build_cmd} && rm -rf .next/cache",
                    "RUN chown -R node:node /app",
                    "USER node",
                    "EXPOSE 3000",
                    f"CMD {start_cmd}",
                    "",
                ]
            )
            notes.append(
                f"No Dockerfile found — auto-detected Next.js ({pkg_manager}) and generated a non-root Locked-Apartment build recipe."
            )
            return {
                "ok": True,
                "gitRepoUrl": repo_url,
                "resolvedBranch": resolved_branch,
                "commitSha": commit_sha,
                "hasDockerfile": False,
                "dockerfilePath": "auto",
                "detectedRuntime": "nextjs",
                "suggestedPort": 3000,
                "suggestedSlug": suggested_slug,
                "suggestedName": suggested_name,
                "envExampleKeys": env_example_keys,
                "suggestedCompanions": suggested_companions,
                "buildPlanSummary": f"Auto-detected Next.js ({pkg_manager}) — runs on port 3000.",
                "notes": notes,
                "generatedDockerfile": generated_df,
            }

        backend_deps = {
            "express",
            "fastify",
            "hono",
            "@nestjs/core",
            "koa",
            "nuxt",
            "astro",
            "@sveltejs/kit",
        }
        start_script = scripts.get("start", "")
        has_server_start = bool(
            re.search(r"\b(node|tsx|ts-node|bun|fastify|nest)\b", start_script)
        )
        if (
            "vite" in deps
            and "build" in scripts
            and not any(d in deps for d in backend_deps)
            and not has_server_start
        ):
            build_cmd = f"{run_prefix} build"
            generated_df = "\n".join(
                [
                    "FROM node:22-alpine AS builder",
                    "WORKDIR /app",
                    *install_lines,
                    "COPY . .",
                    *arg_lines,
                    f"RUN {build_cmd}",
                    "",
                    "FROM nginxinc/nginx-unprivileged:alpine",
                    "COPY --from=builder /app/dist /usr/share/nginx/html",
                    r'RUN printf "server {\n  listen 8080;\n  server_name _;\n  root /usr/share/nginx/html;\n  index index.html;\n  sendfile on;\n  etag on;\n  location /assets/ {\n    add_header Cache-Control \"public, max-age=31536000, immutable\" always;\n    try_files \$uri =404;\n  }\n  location = /index.html {\n    add_header Cache-Control \"no-cache\" always;\n  }\n  location / {\n    try_files \$uri \$uri/ /index.html;\n  }\n}\n" > /etc/nginx/conf.d/default.conf',
                    "USER 101",
                    "EXPOSE 8080",
                    "",
                ]
            )
            notes.append(
                f"No Dockerfile found — auto-detected Vite web app ({pkg_manager}) and packaged it with an unprivileged static web server."
            )
            return {
                "ok": True,
                "gitRepoUrl": repo_url,
                "resolvedBranch": resolved_branch,
                "commitSha": commit_sha,
                "hasDockerfile": False,
                "dockerfilePath": "auto",
                "detectedRuntime": "vite-static",
                "suggestedPort": 8080,
                "suggestedSlug": suggested_slug,
                "suggestedName": suggested_name,
                "envExampleKeys": env_example_keys,
                "suggestedCompanions": suggested_companions,
                "buildPlanSummary": f"Auto-detected Vite frontend ({pkg_manager}) — builds dist/ and serves on port 8080.",
                "notes": notes,
                "generatedDockerfile": generated_df,
            }

        has_build = "build" in scripts
        if "start" in scripts:
            start_cmd = (
                '["pnpm", "start"]'
                if pkg_manager == "pnpm"
                else '["yarn", "start"]'
                if pkg_manager == "yarn"
                else '["npm", "start"]'
            )
        elif _is_regular_file_inside(clone_dir, "server.js"):
            start_cmd = '["node", "server.js"]'
        elif _is_regular_file_inside(clone_dir, "index.js"):
            start_cmd = '["node", "index.js"]'
        else:
            start_cmd = '["npm", "start"]'

        node_lines = [
            "FROM node:22-alpine",
            "WORKDIR /app",
            "ENV NODE_ENV=production PORT=3000 HOST=0.0.0.0",
            *install_lines,
            "COPY . .",
        ]
        if has_build:
            node_lines.extend(arg_lines)
            node_lines.append(f"RUN {run_prefix} build")
        node_lines.extend(
            [
                "RUN chown -R node:node /app",
                "USER node",
                "EXPOSE 3000",
                f"CMD {start_cmd}",
                "",
            ]
        )
        notes.append(
            f"No Dockerfile found — auto-detected Node.js ({pkg_manager}) and generated a non-root Locked-Apartment build recipe."
        )
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": False,
            "dockerfilePath": "auto",
            "detectedRuntime": "node",
            "suggestedPort": 3000,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": f"Auto-detected Node.js ({pkg_manager}) — runs on port 3000.",
            "notes": notes,
            "generatedDockerfile": "\n".join(node_lines),
        }

    if req_text or pyproject_text:
        has_main = _is_regular_file_inside(clone_dir, "main.py") is not None
        has_app = _is_regular_file_inside(clone_dir, "app.py") is not None
        has_wsgi = _is_regular_file_inside(clone_dir, "wsgi.py") is not None
        if ("fastapi" in py_deps_lower or "uvicorn" in py_deps_lower) and (
            has_main or has_app
        ):
            mod = "main" if has_main else "app"
            py_cmd = f'["python", "-m", "uvicorn", "{mod}:app", "--host", "0.0.0.0", "--port", "8000"]'
            py_desc = f"FastAPI / Uvicorn ({mod}:app)"
        elif "gunicorn" in py_deps_lower and (has_wsgi or has_app or has_main):
            mod = "wsgi" if has_wsgi else ("app" if has_app else "main")
            py_cmd = f'["python", "-m", "gunicorn", "--bind", "0.0.0.0:8000", "{mod}:app"]'
            py_desc = f"Gunicorn ({mod}:app)"
        elif "flask" in py_deps_lower and (has_app or has_main):
            mod = "app" if has_app else "main"
            py_cmd = f'["python", "-m", "flask", "--app", "{mod}", "run", "--host", "0.0.0.0", "--port", "8000"]'
            py_desc = f"Flask ({mod}.py)"
        elif has_main:
            py_cmd = '["python", "main.py"]'
            py_desc = "Python (main.py)"
        elif has_app:
            py_cmd = '["python", "app.py"]'
            py_desc = "Python (app.py)"
        else:
            py_cmd = '["python", "-m", "http.server", "8000"]'
            py_desc = "Python"

        py_lines = [
            "FROM python:3.12-slim",
            "WORKDIR /app",
            "ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 PORT=8000",
            "RUN useradd --create-home --uid 10001 appuser",
        ]
        py_cache_id = hashlib.sha256(repo_url.encode("utf-8")).hexdigest()[:12]
        pip_mount = (
            f"--mount=type=cache,id=pip-{py_cache_id},target=/root/.cache/pip "
            if use_buildkit_cache
            else ""
        )
        if req_text:
            if _is_self_contained_requirements_txt(req_text):
                py_lines.extend(
                    [
                        "COPY requirements.txt ./",
                        f"RUN {pip_mount}pip install -r requirements.txt",
                        "COPY . .",
                    ]
                )
            else:
                py_lines.extend(
                    [
                        "COPY . .",
                        f"RUN {pip_mount}pip install -r requirements.txt",
                    ]
                )
        elif pyproject_text:
            py_lines.extend(
                [
                    "COPY . .",
                    f"RUN {pip_mount}pip install .",
                ]
            )
        else:
            py_lines.append("COPY . .")
        py_lines.extend(
            [
                "RUN chown -R appuser:appuser /app",
                "USER appuser",
                "EXPOSE 8000",
                f"CMD {py_cmd}",
                "",
            ]
        )
        notes.append(
            f"No Dockerfile found — auto-detected {py_desc} and generated a non-root Locked-Apartment build recipe."
        )
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": False,
            "dockerfilePath": "auto",
            "detectedRuntime": "python",
            "suggestedPort": 8000,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": f"Auto-detected {py_desc} — runs on port 8000.",
            "notes": notes,
            "generatedDockerfile": "\n".join(py_lines),
        }

    if _is_regular_file_inside(clone_dir, "index.html"):
        generated_df = "\n".join(
            [
                "FROM nginxinc/nginx-unprivileged:alpine",
                "COPY . /usr/share/nginx/html",
                "RUN printf '%s\\n' 'server {' '  listen 8080;' '  server_name _;' '  root /usr/share/nginx/html;' '  index index.html;' '  sendfile on;' '  etag on;' '  location ~ (^/\\.(?!well-known(/|$))|.+/\\.) {' '    deny all;' '    return 404;' '  }' '  location ~* \\.(?:css|js|svg|png|jpg|jpeg|webp|avif|woff2|ico)$ {' '    add_header Cache-Control \"public, max-age=604800\" always;' '    try_files $uri =404;' '  }' '  location / {' '    try_files $uri $uri/ =404;' '  }' '}' > /etc/nginx/conf.d/default.conf",
                "USER 101",
                "EXPOSE 8080",
                "",
            ]
        )
        notes.append(
            "No Dockerfile found — auto-detected static HTML site (index.html) and packaged it with an unprivileged web server (hidden dotfiles and repo metadata excluded)."
        )
        return {
            "ok": True,
            "gitRepoUrl": repo_url,
            "resolvedBranch": resolved_branch,
            "commitSha": commit_sha,
            "hasDockerfile": False,
            "dockerfilePath": "auto",
            "detectedRuntime": "static",
            "suggestedPort": 8080,
            "suggestedSlug": suggested_slug,
            "suggestedName": suggested_name,
            "envExampleKeys": env_example_keys,
            "suggestedCompanions": suggested_companions,
            "buildPlanSummary": "Auto-detected static website (index.html) — serves on port 8080.",
            "notes": notes,
            "generatedDockerfile": generated_df,
        }

    notes.append(
        "No Dockerfile found and no Node.js (package.json), Python (requirements.txt/pyproject.toml), Go (go.mod), Rust (Cargo.toml), PHP (index.php/composer.json), Ruby (Gemfile), Bun (bun.lock), Deno (deno.json), or static (index.html) project was detected. Add a Dockerfile to this repository to deploy it."
    )
    return {
        "ok": True,
        "gitRepoUrl": repo_url,
        "resolvedBranch": resolved_branch,
        "commitSha": commit_sha,
        "hasDockerfile": False,
        "dockerfilePath": check_df_rel,
        "detectedRuntime": "unknown",
        "suggestedPort": 8080,
        "suggestedSlug": suggested_slug,
        "suggestedName": suggested_name,
        "envExampleKeys": env_example_keys,
        "suggestedCompanions": suggested_companions,
        "buildPlanSummary": "Could not auto-detect project type — a Dockerfile is required.",
        "notes": notes,
        "generatedDockerfile": None,
    }
