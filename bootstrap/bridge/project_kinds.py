# ---------------------------------------------------------------------------
# More kinds of projects without a Dockerfile: Go, Rust, PHP, Ruby, Bun and Deno
#
# _PROJECT_KINDS at the end has one row per kind: its file, its reader and its recipe.
# Everything in a repository is hostile. Only the files picked by _project_files() are read,
# within size limits, and text from them reaches a recipe only as a plain name (_word).
# Patterns run over hostile text, so none of them may backtrack over line breaks.
# ---------------------------------------------------------------------------
MAX_PROJECT_FILES = 400
MAX_PROJECT_BYTES = 8 * 1024 * 1024
MAX_LOCK_FILE_BYTES = 4 * 1024 * 1024
APP_USER = "1000:1000"  # owns the kept folder /app/data, which the control API creates

_PROJECT_FILES = frozenset(
    "package.json package-lock.json pnpm-lock.yaml yarn.lock bun.lock bun.lockb .bun-version "
    "server.js index.js deno.json deno.jsonc deno.lock .dvmrc go.mod go.sum vendor/modules.txt "
    "Cargo.toml Cargo.lock Trunk.toml Dioxus.toml rust-toolchain rust-toolchain.toml "
    "composer.json composer.lock artisan bin/console Gemfile Gemfile.lock .ruby-version "
    "config.ru config/application.rb config/database.yml config/credentials.yml.enc "
    "app.rb main.rb server.rb Procfile .env.example".split()
)
_PROJECT_FILE_RE = re.compile(
    r"(?:public/|web/|webroot/)?index\.php"
    r"|(?:src/)?(?:index|main|server|app|mod)\.(?:[jt]sx?|mjs)"
    r"|(?:[\w-][\w.-]*/){0,5}[\w-][\w.-]*\.(?:go|rs)"
    r"|(?:[\w-][\w.-]*/){1,4}(?:Cargo\.toml|go\.mod)",
    re.ASCII,
)
_PROJECT_SKIP_RE = re.compile(
    r"(?:^|/)(?:node_modules|vendor|target|testdata|tests?|benches|examples?|fuzz|third_party)/.*\.(?:go|rs|toml|mod)$"
    r"|_test\.go$"
)
_WORD_RE = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.-]*(?:/[A-Za-z0-9_][A-Za-z0-9_.-]*)*")


class _NotUnderstood(Exception):
    """A known kind of project that cannot be built as it is. The text says what to add."""


def _project_files(names: Any) -> list[str]:
    """The files that matter here. `inspect_git` and `build_git` must see the same ones."""
    found = {
        name
        for name in names
        if len(name) <= 200
        and (
            name in _PROJECT_FILES
            or (_PROJECT_FILE_RE.fullmatch(name) and not _PROJECT_SKIP_RE.search(name))
        )
    }
    return sorted(found, key=lambda name: (name.count("/"), name))[:MAX_PROJECT_FILES]


def _word(raw: str) -> str:
    if len(raw) > 128 or ".." in raw or not _WORD_RE.fullmatch(raw):
        raise _NotUnderstood(
            "A program or folder name in this project has unusual characters. Use only letters, "
            "numbers, dots, dashes and underscores, or add a Dockerfile."
        )
    return raw


class _Project:
    """One cloned repository, and what its recipe needs from this server."""

    def __init__(self, root: str, repo_url: str, arg_lines: list[str], cached: bool) -> None:
        names: list[str] = []
        dirs_seen = 0
        for folder, dirs, files in os.walk(root):  # never follows links
            dirs_seen += 1
            if dirs_seen > 50_000:
                break
            rel = os.path.relpath(folder, root)
            prefix = "" if rel == "." else rel.replace(os.sep, "/") + "/"
            dirs[:] = [d for d in dirs if d not in (".git", "node_modules")]
            if prefix.count("/") >= 5:
                dirs[:] = []
            names.extend(prefix + name for name in files)
            if len(names) > 200_000:
                break
        self.root, self.arg_lines, self.cached = root, arg_lines, cached
        self.files = _project_files(names)
        self.bytes_left = MAX_PROJECT_BYTES
        self.jobs = 2 if cached else 1  # the classic builder is the one with a memory limit
        self.repo_id = hashlib.sha256(repo_url.encode("utf-8")).hexdigest()[:12]
        self.package = self.json("package.json")
        self.scripts = self.table(self.package, "scripts")
        self.deps = {**self.table(self.package, "dependencies"), **self.table(self.package, "devDependencies")}

    def has(self, *names: str) -> bool:
        return any(n in self.files and _is_regular_file_inside(self.root, n) for n in names)

    def text(self, name: str, max_bytes: int = MAX_INSPECT_FILE_BYTES) -> str:
        if name not in self.files or self.bytes_left <= 0:
            return ""
        content = _safe_read_repo_text(self.root, name, min(max_bytes, self.bytes_left)) or ""
        self.bytes_left -= len(content)
        return content

    def json(self, name: str, max_bytes: int = MAX_INSPECT_FILE_BYTES) -> dict[str, Any]:
        text = self.text(name, max_bytes)
        if name.startswith("deno.json"):  # may have comments and trailing commas
            quoted = r'("(?:\\.|[^"\\])*"?)'  # an unfinished one ends the search at once
            text = re.sub(quoted + r"|//[^\n]*|/\*(?:[^*]|\*(?!/))*(?:\*/)?", lambda m: m[1] or " ", text, flags=re.DOTALL)
            text = re.sub(quoted + r"|,(?=\s{0,200}[}\]])", lambda m: m[1] or "", text, flags=re.DOTALL)
        try:
            loaded = json.loads(text)
        except (ValueError, RecursionError):
            return {}
        return loaded if isinstance(loaded, dict) else {}

    @staticmethod
    def table(parent: dict[str, Any], key: str) -> dict[str, str]:
        raw = parent.get(key)
        return {k: v for k, v in raw.items() if isinstance(v, str)} if isinstance(raw, dict) else {}

    def cache(self, name: str, target: str) -> str:
        """A build cache of this repository only, so no project can plant files in another one's."""
        if not self.cached:
            return ""
        return f"--mount=type=cache,id={name}-{self.repo_id},target={target},sharing=locked "


def _version_fits(rule: str, version: str) -> bool:
    """Compares "8.4" with a rule such as "^8.2 || ~7.4". Parts it cannot read do not count."""
    have = tuple(int(n) for n in version.split("."))
    rule = re.sub(r"([<>=~^!])[ \t]+", r"\1", rule[:300])
    rule = re.sub(r"([\d.*]+)[ \t]+-[ \t]+([\d.*]+)", r">=\1 <=\2", rule)

    def part_fits(part: str) -> bool:
        m = re.fullmatch(r"(~>|[<>=!]=|[<>=~^])?v?(\d{1,4})(?:\.(\d{1,4}|[*x]))?(\.[\d*x]+)?(?:[.@-].*)?", part)
        if not m or m[1] == "!=":
            return True
        op, minor_given = m[1] or "==", bool(m[3] and m[3].isdigit())
        want = (int(m[2]), int(m[3]) if minor_given else 0)
        if op == "<":
            return have <= want if m[4] and m[4] != ".0" else have < want
        if op == ">":
            return have >= want if m[4] else have > want if minor_given else have[0] > want[0]
        if op == "<=":
            return have <= want if minor_given else have[0] <= want[0]
        if op == ">=":
            return have >= want
        if op == "^" or (op in ("~", "~>") and not m[4]):
            return have[0] == want[0] and have >= want
        return have == want if minor_given else have[0] == want[0]

    return any(
        all(part_fits(part) for part in re.split(r"[,\s]+", option.strip()) if part)
        for option in re.split(r"\|\|?", rule)
    )


def _choose_version(what: str, rules: list[str], accepted: tuple[str, ...]) -> str:
    """The first accepted version that fits every rule. `accepted` starts with the best default."""
    for version in accepted:
        if all(_version_fits(rule, version) for rule in rules):
            return version
    asked = next((r for r in rules if not any(_version_fits(r, v) for v in accepted)), rules[0]).strip()[:40]
    if not re.fullmatch(r"[\w .,^~<>=|*!-]+", asked, re.ASCII):
        asked = "another version"
    raise _NotUnderstood(
        f"This project asks for {what} {asked}. Supported versions: {', '.join(sorted(accepted))}. "
        "Change the version the project asks for, or add a Dockerfile."
    )


def _at_least(asked: str) -> list[str]:
    """Go and Bun run projects written for an older version of the same major number."""
    m = re.match(r"v?(\d{1,3})\.(\d{1,4})", asked)
    return [f"^{m[1]}.{m[2]}"] if m else []


def _pick_program(project: _Project, what: str, programs: list[str], own_name: str) -> str:
    names = {path: path.rsplit("/", 1)[-1] for path in programs}
    if len(programs) == 1:
        return programs[0]
    procfile = re.search(r"^web:[ \t]*(\S{1,200})", project.text("Procfile"), re.MULTILINE)
    if procfile:
        named = [p for p in programs if names[p] == procfile[1].rsplit("/", 1)[-1]]
        if len(named) == 1:
            return named[0]
    usual = [p for p in programs if names[p] in (own_name, "server", "api", "web", "app", "http", "backend")]
    if len(usual) == 1:
        return usual[0]
    shown = [n for n in dict.fromkeys(names[p] for p in usual + programs) if len(n) <= 64 and _WORD_RE.fullmatch(n)][:5]
    raise _NotUnderstood(
        f"This {what} project has several programs ({', '.join(shown) or 'with unusual names'}). "
        f'Add a file named "Procfile" with the line "web: {(shown or ["name"])[0]}" to say which one '
        "answers visitors, or add a Dockerfile."
    )


_NOT_WEB_PORTS = frozenset({3306, 4317, 4318, 5432, 5672, 6379, 9092, 9200, 11211, 27017})
_READS_PORT_RE = re.compile(r"""["'.]PORT\b""")
_READS_SETTINGS_RE = re.compile(r"\bgetenv\b|\benv::var|\benv!|\.env\b|\bflag\.|\bviper\b|\bclap\b|\bfigment\b|\bconfig::", re.IGNORECASE)
_ADDRESS_RE = re.compile(
    r"""["'](?P<host>0\.0\.0\.0|127\.0\.0\.1|localhost|\[::1?\])?:(?P<port>\d{2,5})["']"""
    r"""|["'](?P<host2>0\.0\.0\.0|127\.0\.0\.1|localhost)["'][ ]?,[ ]?(?P<port2>\d{2,5})\b"""
    r"""|\[(?P<host3>127|0),[ ]?0,[ ]?0,[ ]?[01]\][ ]?,[ ]?(?P<port3>\d{2,5})\b"""
    r"""|\bport[ ]?[:=][ ]?(?P<port4>\d{2,5})\b|\.listen\([ ]?(?P<port5>\d{2,5})\b"""
)


def _find_port(sources: list[str], default: int) -> tuple[int, list[str]]:
    """The port a program listens on. `sources` starts with the files of the program itself."""
    text = "\n".join(sources)
    if _READS_PORT_RE.search(text):
        return default, []
    public: list[int] = []
    private: list[int] = []
    for m in _ADDRESS_RE.finditer(text):
        port = int(m["port"] or m["port2"] or m["port3"] or m["port4"] or m["port5"])
        host = m["host"] or m["host2"] or m["host3"] or ""
        if port <= 65535 and port not in _NOT_WEB_PORTS:
            (private if host in ("127.0.0.1", "localhost", "[::1]", "127") else public).append(port)
    reads_settings = bool(_READS_SETTINGS_RE.search(text))
    if public:
        port = public[0]
    elif private and not reads_settings:
        raise _NotUnderstood(
            f"This program listens on 127.0.0.1 (port {private[0]}), so nothing outside of it can reach "
            "it. Let it listen on 0.0.0.0 and on the port in the variable PORT, then try again."
        )
    elif private:
        return private[0] if private[0] > 1024 else default, [
            "The program seems to listen on 127.0.0.1 unless a variable says otherwise. Set that variable "
            "to 0.0.0.0, or visitors cannot reach it."
        ]
    else:
        return default, [
            f"It is not clear which port the program uses. VPSAgent assumes {default} and also passes it "
            "in the variable PORT. Set the port yourself if it is another one."
        ]
    if port <= 1024 and not reads_settings:
        raise _NotUnderstood(
            f"This program listens on port {port}. Apps here need a port above 1024. Let it use the port "
            "in the variable PORT, then try again."
        )
    return port if port > 1024 else default, []


def _apt(*packages: str) -> str:
    if not packages:
        return ""
    return (
        "RUN apt-get update && apt-get install -y --no-install-recommends "
        f"{' '.join(dict.fromkeys(packages))} && rm -rf /var/lib/apt/lists/*"
    )


def _asset_steps(project: _Project) -> tuple[list[str], list[str], str]:
    """Node.js next to PHP or Ruby, for projects whose web files are built with it."""
    manager = next(
        (
            name
            for name, lock in (("npm", "package-lock.json"), ("pnpm", "pnpm-lock.yaml"), ("yarn", "yarn.lock"), ("bun", "bun.lock"), ("bun", "bun.lockb"))
            if project.has(lock)
        ),
        "npm",
    )
    tools = [f"COPY --from=node:22-trixie-slim {path} {path}" for path in ("/usr/local/bin/", "/usr/local/lib/node_modules/", "/opt/")]
    install = _build_node_install_lines(manager, use_buildkit_cache=project.cached)
    if manager == "bun":
        tools.append(f"COPY --from=oven/bun:{_BUN_VERSIONS[0]}-slim /usr/local/bin/bun /usr/local/bin/bun")
    return tools, [line for line in install if line.startswith("RUN ")], f"RUN {manager} run build"


# Go: any 1.x compiler builds older projects, and it downloads a newer one itself when asked.
_GO_VERSIONS = ("1.26", "1.27")
_GO_NEEDS_C = ("github.com/mattn/go-sqlite3", "github.com/marcboeker/go-duckdb", "github.com/duckdb/duckdb-go", "github.com/chai2010/webp")


def _read_go(project: _Project) -> dict[str, Any]:
    mod = project.text("go.mod")
    if re.search(r"=>[ \t]*\.\./", mod):
        raise _NotUnderstood("This Go project uses a module from outside of its repository (../). Put it inside, or add a Dockerfile.")
    vendored = project.has("vendor/modules.txt")
    if not vendored and not project.has("go.sum") and re.search(r"^(?:require)?[ \t]*[\w.-]+/\S+[ \t]+v\d", mod, re.MULTILINE):
        raise _NotUnderstood('The file go.sum is missing. Run "go mod tidy", add go.sum to the repository, and try again.')
    nested = tuple(n[: -len("go.mod")] for n in project.files if n.endswith("/go.mod"))
    sources: dict[str, list[str]] = {}
    programs: list[str] = []
    for name in project.files:
        if not name.endswith(".go") or name.startswith(nested or ("\0",)):
            continue
        folder = name.rpartition("/")[0]
        text = project.text(name)
        sources.setdefault(folder, []).append(text)
        if (
            folder not in programs
            and re.search(r"^package[ \t]+main\b", text, re.MULTILINE)
            and re.search(r"^func[ \t]+main\(", text, re.MULTILINE)
            and not re.search(r"^//(?:go:build| \+build)[ \t]+ignore\b", text, re.MULTILINE)
        ):
            programs.append(folder)
    if not programs:
        raise _NotUnderstood("This Go project has no program to start. VPSAgent looks for main.go in the main folder or in cmd/<name>/.")
    own_name = re.sub(r"/v\d+$", "", (re.search(r"^module[ \t]+(\S{1,200})", mod, re.MULTILINE) or [""] * 2)[1])
    folder = "" if "" in programs else _pick_program(project, "Go", programs, own_name.rsplit("/", 1)[-1])
    port, notes = _find_port(sources[folder] + [t for f, texts in sources.items() if f not in programs for t in texts], 8080)
    asked = re.search(r"^go[ \t]+(\d+\.\d+)", mod, re.MULTILINE)
    needs_c = any(name in mod for name in _GO_NEEDS_C)
    newest = _GO_VERSIONS[-1]
    version = next((v for v in _GO_VERSIONS if not asked or _version_fits(f">={asked[1]}", v)), newest)
    if project.package:
        notes.append("Web files that are built with package.json are not built here. Keep the finished files in the repository, or add a Dockerfile.")
    mount = project.cache("go-modules", "/go/pkg/mod")
    failed = "echo 'Some Go modules could not be downloaded. Private modules are not supported.'; exit 1"
    return {
        "label": f"Go {version}",
        "port": port,
        "notes": [*notes, "Private Go modules cannot be downloaded."],
        "hints": mod,
        "VERSION": f"{version}-trixie" if needs_c else f"{version}-alpine",
        "CGO": "1" if needs_c else "0",
        "FIRST": "" if vendored or re.search(r"=>[ \t]*\./", mod) else f"COPY go.mod go.sum* ./\nRUN {mount}go mod download || {{ {failed}; }}",
        "BUILD": f"{mount}{project.cache('go-build', '/root/.cache/go-build')}go build -p {project.jobs}",
        "PACKAGE": f"./{_word(folder)}" if folder else ".",
        "FINAL": "debian:trixie-slim" if needs_c else "alpine:3.25",
        "SYSTEM": _apt("ca-certificates", "tzdata") if needs_c else "RUN apk add --no-cache ca-certificates tzdata",
    }


_GO_RECIPE = """
FROM golang:@VERSION@ AS builder
WORKDIR /src
ENV CGO_ENABLED=@CGO@ GOTOOLCHAIN=auto GOPROXY=https://proxy.golang.org
@FIRST@
COPY . .
RUN @BUILD@ -trimpath -buildvcs=false -ldflags="-s -w" -o /out/app @PACKAGE@ && find . -type f -name '*.go' -delete

FROM @FINAL@
@SYSTEM@
WORKDIR /app
ENV PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder /out/app /usr/local/bin/app
COPY --from=builder --chown=@USER@ /src /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD ["/usr/local/bin/app"]
"""

# Rust: crates that need a system library -> (to build with, to run with).
_RUST_LIBRARIES = {
    "openssl-sys": (("pkg-config", "libssl-dev"), ("libssl3t64",)),
    "pq-sys": (("pkg-config", "libpq-dev"), ("libpq5",)),
    "mysqlclient-sys": (("pkg-config", "default-libmysqlclient-dev"), ("libmariadb3",)),
    "libsqlite3-sys": (("pkg-config", "libsqlite3-dev"), ("libsqlite3-0",)),
    "prost-build": (("protobuf-compiler",), ()),
}


def _toml_tables(text: str) -> list[tuple[str, dict[str, str]]]:
    """Table names and their one-line text values, which is all that is needed from Cargo.toml."""
    tables: list[tuple[str, dict[str, str]]] = [("", {})]
    for line in text.splitlines():
        header = re.match(r"[ \t]*(\[\[?[\w.\"' -]{1,100}\]\]?)[ \t]*(?:#|$)", line)
        if header:
            tables.append((header[1].replace(" ", ""), {}))
            continue
        pair = re.match(r"[ \t]*([\w-]{1,64})[ \t]*=[ \t]*[\"']([^\"'\\]{0,200})[\"']", line)
        if pair:
            tables[-1][1].setdefault(pair[1], pair[2])
    return tables


def _read_rust(project: _Project) -> dict[str, Any]:
    root = _toml_tables(project.text("Cargo.toml"))
    manifests = ["Cargo.toml"]
    if any(name.startswith("[workspace") for name, _ in root):
        manifests += [n for n in project.files if n.endswith("/Cargo.toml")]
    folders: dict[str, str] = {}
    texts: list[str] = []
    own_name = ""
    for manifest in manifests:
        folder = manifest[: -len("Cargo.toml")]
        text = project.text(manifest)
        texts.append(text)
        tables = _toml_tables(text)
        package = next((values for name, values in tables if name == "[package]"), {})
        if "name" not in package:
            continue
        own_name = own_name or package["name"]
        declared = {v["name"]: v.get("path", "") for name, v in tables if name == "[[bin]]" and "name" in v}
        found = list(declared)
        if project.has(f"{folder}src/main.rs") and "src/main.rs" not in declared.values():
            found = [package["name"]]
        elif "src/main.rs" in declared.values():
            found = [n for n, path in declared.items() if path == "src/main.rs"]
        elif not declared:
            found = [
                m[1]
                for n in project.files
                if n.startswith(f"{folder}src/bin/")
                and (m := re.fullmatch(r"([^/]+)(?:\.rs|/main\.rs)", n[len(f"{folder}src/bin/") :]))
            ]
        for program in [package["default-run"]] if "default-run" in package else found:
            if "/" in package["name"] or "/" in program:
                raise _NotUnderstood(
                    "A name in Cargo.toml has unusual characters. Use only letters, "
                    "numbers, dots, dashes and underscores, or add a Dockerfile."
                )
            folders[f"{package['name']}/{program}"] = folder
    if not folders:
        raise _NotUnderstood("This Rust project has no program to start, only a library. Add src/main.rs or a [[bin]] entry in Cargo.toml.")
    chosen = _pick_program(project, "Rust", list(folders), own_name)
    package_name, program = chosen.split("/", 1)
    folder = folders[chosen]
    if project.has("Trunk.toml", "Dioxus.toml") or re.search(r"^\[(?:workspace|package)\.metadata\.leptos|^\[\[workspace\.metadata\.leptos|^yew[ \t]*=", "\n".join(texts), re.MULTILINE):
        raise _NotUnderstood("This Rust project builds a web page with an extra tool (Trunk, Leptos or Dioxus), which VPSAgent does not have. Add a Dockerfile.")
    sources = [project.text(n) for n in project.files if n.endswith(".rs") and n.startswith(f"{folder}src/")]
    rocket = re.search(r"^rocket[ \t]*=", "\n".join(texts), re.MULTILINE) is not None
    port, notes = (8000, []) if rocket else _find_port(sources, 8080)
    lock = project.text("Cargo.lock", MAX_LOCK_FILE_BYTES) or "\n".join(texts)
    libraries = [pair for name, pair in _RUST_LIBRARIES.items() if re.search(rf'^name = "{name}"|^{name}[ \t]*=', lock, re.MULTILINE)]
    build = _apt(*(p for to_build, _ in libraries for p in to_build))
    clean = "" if project.cached else " && rm -rf /cache/target"
    return {
        "label": "Rust",
        "port": port,
        "notes": [
            *notes,
            "Rust projects take long to build. A big one may not finish within 10 minutes, or may need more memory "
            "than a small server has. Build such a project elsewhere and launch it as a Docker image.",
        ],
        "hints": "\n".join(texts),
        "ignore": ["target"],
        "JOBS": str(project.jobs),
        "SYSTEM": build,
        "BUILD": project.cache("cargo-registry", "/usr/local/cargo/registry") + project.cache("cargo-target", "/cache/target"),
        "PACKAGE": _word(package_name),
        "PROGRAM": _word(program),
        "CLEAN": clean,
        "FINAL": _apt("ca-certificates", "tzdata", *(p for _, to_run in libraries for p in to_run)),
        # Rocket listens on 127.0.0.1 and has its own names for these settings.
        "START": 'ROCKET_ADDRESS=0.0.0.0 ROCKET_PORT="$PORT" exec /usr/local/bin/app' if rocket else '["/usr/local/bin/app"]',
    }


_RUST_RECIPE = """
FROM rust:1-slim-trixie AS builder
WORKDIR /src
ENV CARGO_TARGET_DIR=/cache/target CARGO_BUILD_JOBS=@JOBS@ CARGO_INCREMENTAL=0 CARGO_PROFILE_RELEASE_LTO=off CARGO_PROFILE_RELEASE_CODEGEN_UNITS=16 CARGO_PROFILE_RELEASE_DEBUG=0
@SYSTEM@
COPY . .
RUN @BUILD@find . -type f -exec touch {} + && cargo build --release -p @PACKAGE@ --bin @PROGRAM@ && mkdir -p /out && cp /cache/target/release/@PROGRAM@ /out/app@CLEAN@ && find . -type f -name '*.rs' -delete

FROM debian:trixie-slim
@FINAL@
WORKDIR /app
ENV PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder /out/app /usr/local/bin/app
COPY --from=builder --chown=@USER@ /src /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD @START@
"""

# PHP: extensions -> (packages to build with, packages to run with, configure options).
_PHP_VERSIONS = ("8.4", "8.3", "8.5", "8.2", "8.6")
_PHP_BUILT_IN = frozenset(
    "core ctype curl date dom fileinfo filter hash iconv json libxml mbstring mysqlnd openssl pcre pdo "
    "pdo_sqlite phar posix random readline reflection session simplexml sodium spl sqlite3 standard "
    "tokenizer xml xmlreader xmlwriter zend-opcache opcache zlib".split()
)
_PHP_EXTENSIONS: dict[str, tuple[tuple[str, ...], tuple[str, ...], str]] = {
    **{name: ((), (), "") for name in ("bcmath", "calendar", "exif", "gettext", "mysqli", "pcntl", "pdo_mysql", "sockets", "sysvsem", "sysvshm")},
    "gd": (
        ("libpng-dev", "libjpeg62-turbo-dev", "libfreetype-dev", "libwebp-dev"),
        ("libpng16-16t64", "libjpeg62-turbo", "libfreetype6", "libwebp7"),
        "--with-freetype --with-jpeg --with-webp",
    ),
    "gmp": (("libgmp-dev",), ("libgmp10",), ""),
    "intl": (("libicu-dev",), ("libicu76",), ""),
    "pdo_pgsql": (("libpq-dev",), ("libpq5",), ""),
    "pgsql": (("libpq-dev",), ("libpq5",), ""),
    "redis": ((), (), ""),  # comes from pecl.php.net, the others from PHP itself
    "soap": (("libxml2-dev",), ("libxml2",), ""),
    "xsl": (("libxslt1-dev",), ("libxslt1.1",), ""),
    "zip": (("libzip-dev",), ("libzip5",), ""),
}
_COMPOSER = "composer install --no-dev --no-interaction --no-progress --prefer-dist"


def _write_lines(path: str, *lines: str) -> str:
    return f"printf '%s\\n' {' '.join(shlex.quote(line) for line in lines)} > {path}"


def _read_php(project: _Project) -> dict[str, Any]:
    composer = project.json("composer.json")
    requires = project.table(composer, "require")
    laravel = "laravel/framework" in requires and project.has("artisan")
    symfony = "symfony/framework-bundle" in requires and project.has("bin/console")
    folder = next((f for f in ("public/", "web/", "webroot/", "") if project.has(f"{f}index.php")), None)
    if folder is None:
        raise _NotUnderstood("This PHP project has no start page. VPSAgent looks for index.php in the main folder or in public/.")
    lock = project.json("composer.lock", MAX_LOCK_FILE_BYTES)
    packages = lock.get("packages") if isinstance(lock.get("packages"), list) else []
    needed = [requires, *(project.table(p, "require") for p in packages[:1000] if isinstance(p, dict))]
    config = composer.get("config") if isinstance(composer.get("config"), dict) else {}
    pinned = project.table(config, "platform").get("php")
    rules = [pinned] if pinned else [r["php"] for r in needed if "php" in r]
    if pinned:
        rules = [re.sub(r"^(\d+\.\d+).*", r"\1", pinned[:20])]
    version = _choose_version("PHP", rules, _PHP_VERSIONS)

    wanted = {name[4:].lower() for r in needed for name in r if name.startswith("ext-")} - _PHP_BUILT_IN
    names = " ".join(requires)
    if not requires:
        wanted |= {"mysqli", "pdo_mysql", "pdo_pgsql"}
    if laravel or re.search(r"doctrine/|illuminate/database|cakephp/|yiisoft/", names):
        wanted |= {"pdo_mysql", "pdo_pgsql"}
    if laravel:
        wanted.add("bcmath")
    unknown = sorted(wanted - _PHP_EXTENSIONS.keys())
    if unknown:
        shown = ", ".join(n for n in unknown if re.fullmatch(r"[a-z][a-z0-9_-]{0,39}", n)) or "with an unusual name"
        raise _NotUnderstood(f"This project needs PHP extensions that VPSAgent does not have ({shown}). Add a Dockerfile.")
    from_php = sorted(wanted - {"redis"})
    configure = "".join(f"docker-php-ext-configure {n} {_PHP_EXTENSIONS[n][2]} && " for n in from_php if _PHP_EXTENSIONS[n][2])

    start = "exec apache2-foreground"
    settings, steps, notes, needs = "", [], [], []
    keep = ""
    if laravel:
        needs = [("APP_KEY", 'echo "base64:$(openssl rand -base64 32)"')]
        settings = "APP_ENV=production APP_DEBUG=false LOG_CHANNEL=stderr"
        steps = [f"RUN {_COMPOSER} --optimize-autoloader"]
        keep = "RUN mkdir -p storage && mv storage storage.first && ln -s /app/data/storage storage && rm -rf public/storage && ln -s /app/data/storage/app/public public/storage"
        start = (
            "mkdir -p /app/data/storage && cp -rn storage.first/. /app/data/storage/ \\\n"
            '  && if [ -n "$DATABASE_URL" ]; then export DB_CONNECTION="${DB_CONNECTION:-pgsql}" DB_URL="${DB_URL:-$DATABASE_URL}"; fi \\\n'
            '  && if [ "${DB_CONNECTION:-sqlite}" = sqlite ]; then export DB_CONNECTION=sqlite DB_DATABASE="${DB_DATABASE:-/app/data/database.sqlite}"; touch "$DB_DATABASE"; fi \\\n'
            "  && php artisan migrate --force --no-interaction && exec apache2-foreground"
        )
        notes = ["The storage folder and a SQLite database are kept in /app/data. The database is brought up to date at every start (php artisan migrate)."]
    elif symfony:
        needs = [("APP_SECRET", "openssl rand -hex 32")]
        settings = "APP_ENV=prod APP_DEBUG=0"
        # .env holds the project's own defaults, and Symfony wants the file. The secret never stays in it.
        steps = [
            "RUN touch .env && sed -i -E '/^[[:space:]]*(export[[:space:]]+)?APP_SECRET[[:space:]]*=/d' .env",
            f"RUN APP_SECRET=only-for-this-build-step {_COMPOSER} --optimize-autoloader",
        ]
        if "symfony/asset-mapper" in requires:
            steps.append("RUN APP_SECRET=only-for-this-build-step php bin/console asset-map:compile")
        steps.append("RUN mkdir -p var")
        if "doctrine/doctrine-migrations-bundle" in requires:
            start = (
                'if [ -n "$DATABASE_URL" ]; then php bin/console doctrine:migrations:migrate --no-interaction --allow-no-migration || exit 1; fi \\\n'
                "  && exec apache2-foreground"
            )
            notes = ["The database is brought up to date at every start (doctrine:migrations:migrate)."]
    elif composer:
        steps = [f"RUN {_COMPOSER} --optimize-autoloader"]
    tools: list[str] = []
    if "build" in project.scripts:
        tools, install, build = _asset_steps(project)
        steps += [*install, *project.arg_lines, build, "RUN rm -rf node_modules"]
    if not (laravel or symfony):
        notes.append("Only files in /app/data are kept when the app is rebuilt, for example uploads.")

    hidden = r"/\.(?!well-known(?:/|$))"
    if not folder:
        hidden += r"|^/data(?:/|$)|^/vendor/.*\.php$|/composer\.(?:json|lock)$|(?i:\.(?:sql|sqlite3?|db|log|sh|bak|ini))$"
    site = _write_lines(
        "/etc/apache2/sites-available/000-default.conf",
        "<VirtualHost *:${PORT}>",
        "  ServerName localhost",
        f"  DocumentRoot /app/{folder}".rstrip("/"),
        '  SetEnvIf X-Forwarded-Proto "^https$" HTTPS=on',
        "  <Directory /app>",
        "    Options -Indexes +FollowSymLinks",
        "    AllowOverride All",
        "    Require all granted",
        *(["    FallbackResource /index.php"] if folder else []),
        "  </Directory>",
        f'  <LocationMatch "{hidden}">',
        "    Require all denied",
        "  </LocationMatch>",
        *(['  <LocationMatch "^/storage/">', "    php_admin_flag engine off", "  </LocationMatch>"] if laravel else []),
        "</VirtualHost>",
        "StartServers 2",
        "MinSpareServers 1",
        "MaxSpareServers 3",
        "MaxRequestWorkers 16",
    )
    settings_file = _write_lines(
        "/usr/local/etc/php/conf.d/zz-app.ini",
        "expose_php=Off", "display_errors=Off", "log_errors=On", "variables_order=EGPCS",
        "upload_max_filesize=32M", "post_max_size=34M",
    )
    local_packages = re.search(r'"type"\s?:\s?"path"', project.text("composer.json"))
    mount = project.cache("composer", "/root/.composer/cache")
    name = "Laravel" if laravel else "Symfony" if symfony else ""
    database = re.search(r"^DB_CONNECTION=[\"']?(?:pgsql|mysql|mariadb)\b", project.text(".env.example", MAX_ENV_EXAMPLE_BYTES), re.MULTILINE)
    return {
        "label": f"{name} (PHP {version})" if name else f"PHP {version}",
        "port": 8080,
        "notes": notes,
        "needs": needs,
        "hints": names + (" postgres" if database or (symfony and "doctrine/" in names) else ""),
        "only_hints": laravel,  # its example file names Redis and databases even if they are not used
        "ignore": [*(["vendor"] if composer else []), *(["var", "!.env"] if symfony else []), *(["public/storage"] if laravel else [])],
        "VERSION": version,
        "SETTINGS": f"ENV {settings}" if settings else "",
        "SYSTEM": _apt("git", "unzip", *(p for n in from_php for p in _PHP_EXTENSIONS[n][0])),
        "EXTENSIONS": f"RUN {configure}docker-php-ext-install -j{project.jobs} {' '.join(from_php)}" if from_php else "",
        "PECL": "RUN pecl install redis && docker-php-ext-enable redis" if "redis" in wanted else "",
        "TOOLS": "\n".join((["COPY --from=composer:2 /usr/bin/composer /usr/local/bin/composer"] if composer else []) + tools),
        "FIRST": f"COPY composer.json composer.lock* ./\nRUN {mount}{_COMPOSER} --no-scripts --no-autoloader" if composer and not local_packages else "",
        "STEPS": "\n".join([*steps, *([keep] if keep else [])]),
        "FINAL": _apt(*(p for n in from_php for p in _PHP_EXTENSIONS[n][1])),
        "SITE": f"RUN a2enmod rewrite headers expires && sed -i 's/^Listen 80$/Listen ${{PORT}}/' /etc/apache2/ports.conf\nRUN {site}\nRUN {settings_file}",
        "START": start,
    }


_PHP_RECIPE = """
FROM php:@VERSION@-apache-trixie AS builder
WORKDIR /app
ENV COMPOSER_ALLOW_SUPERUSER=1 COMPOSER_HOME=/root/.composer
@SETTINGS@
@SYSTEM@
@EXTENSIONS@
@PECL@
@TOOLS@
@FIRST@
COPY . .
@STEPS@

FROM php:@VERSION@-apache-trixie
@FINAL@
COPY --from=builder /usr/local/lib/php/extensions/ /usr/local/lib/php/extensions/
COPY --from=builder /usr/local/etc/php/conf.d/ /usr/local/etc/php/conf.d/
@SITE@
WORKDIR /app
ENV PORT=@PORT@ HOME=/tmp
@SETTINGS@
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD @START@
"""

# Ruby: gems that need a system library -> (to build with, to run with).
_RUBY_VERSIONS = ("3.4", "3.3", "4.0", "3.2")
_RUBY_LIBRARIES = {
    "pg": (("libpq-dev",), ("libpq5",)),
    "mysql2": (("default-libmysqlclient-dev",), ("libmariadb3",)),
    "ruby-vips": ((), ("libvips",)),
    "mini_magick": ((), ("imagemagick",)),
}
_RUBY_SERVERS = ("puma", "falcon", "unicorn", "thin", "iodine", "webrick")


def _read_ruby(project: _Project) -> dict[str, Any]:
    gemfile = project.text("Gemfile")
    lock = project.text("Gemfile.lock", MAX_LOCK_FILE_BYTES)
    gems = set(re.findall(r"^[ \t]*gem[ (][ ]*[\"']([\w.-]{1,80})[\"']", gemfile, re.MULTILINE))
    gems |= set(re.findall(r"^ {4}([\w.-]{1,80}) \(", lock, re.MULTILINE))
    if "jruby" in gemfile or "truffleruby" in gemfile:
        raise _NotUnderstood("This project needs JRuby or TruffleRuby. VPSAgent only has standard Ruby. Add a Dockerfile.")
    asked = (
        re.search(r"^[ \t]*ruby[ (][ ]*[\"']([^\"'\n]{1,40})[\"']", gemfile, re.MULTILINE)
        or re.match(r"[ \t]*(?:ruby-)?(\d[\w.]{0,20})", project.text(".ruby-version", 1024))
        or re.search(r"^RUBY VERSION\n[ ]{1,8}ruby (\d[\w.]{0,20})", lock, re.MULTILINE)
    )
    version = _choose_version("Ruby", [asked[1]] if asked else [], _RUBY_VERSIONS)
    libraries = [pair for name, pair in _RUBY_LIBRARIES.items() if name in gems]
    rails = "rails" in gems and project.has("config/application.rb")
    settings, steps, notes, needs = "RACK_ENV=production APP_ENV=production", [], [], []
    tools: list[str] = []
    if rails:
        needs = [("SECRET_KEY_BASE", "openssl rand -hex 64")]
        settings = "RAILS_ENV=production RAILS_LOG_TO_STDOUT=1 RAILS_SERVE_STATIC_FILES=1"
        if gems & {"jsbundling-rails", "cssbundling-rails", "vite_rails", "shakapacker", "webpacker"} and project.package:
            tools, steps, _ = _asset_steps(project)
        if gems & {"jsbundling-rails", "cssbundling-rails"}:
            steps.append("RUN mkdir -p app/assets/builds")
        if "bootsnap" in gems:
            steps.append("RUN bundle exec bootsnap precompile --gemfile app/ lib/")
        if gems & {"sprockets-rails", "propshaft", "vite_rails", "shakapacker", "webpacker"}:
            steps += [*project.arg_lines, "RUN SECRET_KEY_BASE=only-for-this-build-step bundle exec rails assets:precompile"]
        steps.append("RUN rm -rf node_modules && mkdir -p storage tmp log && mv storage storage.first && ln -s /app/data/storage storage")
        prepare = " && bundle exec rails db:prepare" if project.has("config/database.yml") else ""
        start = (
            f"rm -f tmp/pids/server.pid && mkdir -p /app/data/storage && cp -rn storage.first/. /app/data/storage/{prepare} \\\n"
            '  && exec bundle exec rails server -b 0.0.0.0 -p "$PORT"'
        )
        notes = ["The storage folder is kept in /app/data. The database is brought up to date at every start (rails db:prepare)."]
        if "db/production.sqlite3" in project.text("config/database.yml"):
            notes.append("The database file db/production.sqlite3 is lost at every rebuild. Move it to storage/ or use Postgres.")
    elif not gems & set(_RUBY_SERVERS):
        raise _NotUnderstood('This Ruby project has no web server in its Gemfile. Add the line: gem "puma"')
    elif project.has("config.ru"):
        start = 'exec bundle exec puma -b "tcp://0.0.0.0:$PORT"' if "puma" in gems else 'exec bundle exec rackup -o 0.0.0.0 -p "$PORT"'
    else:
        program = next(
            (n for n in ("app.rb", "main.rb", "server.rb") if re.search(r"^require [\"']sinatra[\"']", project.text(n), re.MULTILINE)), None
        )
        if program is None:
            raise _NotUnderstood("This Ruby project does not say how it starts. Add a file named config.ru, or add a Dockerfile.")
        start = f'exec bundle exec ruby {program} -o 0.0.0.0 -p "$PORT"'
    first = not re.search(r"\bpath:|:path\b|\bgemspec\b|\beval_gemfile\b", gemfile)
    # The image has the newest release of the version asked for, so an exact "3.4.2" must not stop it.
    install = (
        f"RUN {project.cache('bundle', '/usr/local/bundle/cache')}sed -i -E '/^[[:space:]]*ruby[[:space:](]/d' Gemfile"
        " && { BUNDLE_FROZEN=true bundle install || bundle install; } && cp Gemfile Gemfile.lock /tmp/"
        + ("" if project.cached else " && rm -rf /usr/local/bundle/cache")
    )
    return {
        "label": f"Rails (Ruby {version})" if rails else f"Ruby {version}",
        "port": 3000,
        "notes": notes,
        "needs": needs,
        "hints": " ".join(gems),
        "ignore": ["vendor/bundle", "log/*", "tmp/*"],
        "VERSION": version,
        "SETTINGS": settings,
        "FINAL": _apt("tzdata", *(p for _, to_run in libraries for p in to_run)),
        "SYSTEM": _apt("build-essential", "git", "libyaml-dev", "pkg-config", *(p for to_build, _ in libraries for p in to_build)),
        "TOOLS": "\n".join(tools),
        "INSTALL": f"COPY Gemfile Gemfile.lock* ./\n{install}\nCOPY . .\nRUN cp /tmp/Gemfile /tmp/Gemfile.lock ." if first else f"COPY . .\n{install}",
        "STEPS": "\n".join(steps),
        "START": start,
    }


_RUBY_RECIPE = """
FROM ruby:@VERSION@-slim-trixie AS base
WORKDIR /app
ENV @SETTINGS@ BUNDLE_WITHOUT=development:test MALLOC_ARENA_MAX=2 PORT=@PORT@ HOME=/tmp
@FINAL@

FROM base AS builder
@SYSTEM@
@TOOLS@
@INSTALL@
@STEPS@

FROM base
COPY --from=builder /usr/local/bundle/ /usr/local/bundle/
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
CMD @START@
"""

_BUN_VERSIONS = ("1.5", "1.4", "1.3", "1.2")
_SCRIPT_FILES = tuple(f"{folder}{name}.{end}" for end in ("ts", "tsx", "js") for folder in ("", "src/") for name in ("index", "server", "main", "app"))


def _first_command(script: str) -> str:
    """The program a package.json script starts, without the variables in front of it."""
    m = re.match(r"[ ]*(?:cross-env[ ]+)?(?:[A-Za-z_]\w{0,60}=[^\s\"']{0,200}[ ]+){0,10}([\w-]{1,40})\b", script)
    return m[1] if m else ""


def _read_bun(project: _Project) -> dict[str, Any]:
    manager = project.package.get("packageManager")
    manager = manager if isinstance(manager, str) else ""
    version_file = project.text(".bun-version", 1024)
    start = project.scripts.get("start", "")
    entry = ""
    if start:
        if _first_command(start) not in ("bun", "bunx"):
            raise _NotUnderstood('This project uses Bun, but its "start" script starts something else. Add a Dockerfile.')
        named = re.search(r"(?:^|[ /])((?:src/)?(?:index|main|server|app)\.(?:[jt]sx?|mjs))\b", start)
        entry = named[1] if named and project.has(named[1]) else ""
        command = '["bun", "run", "start"]'
    else:
        named_files = [str(project.package.get(key, "")).removeprefix("./") for key in ("module", "main")]
        entry = next((n for n in (*named_files, *_SCRIPT_FILES) if n in project.files and project.has(n)), "")
        if not entry:
            raise _NotUnderstood('This Bun project does not say how it starts. Add a "start" script to package.json, for example "start": "bun run src/index.ts".')
        command = f'["bun", "run", "{_word(entry)}"]'
    engines = project.table(project.package, "engines")
    asked = manager[4:] if manager.startswith("bun@") else version_file.strip() or re.sub(r"^[^\d]*", "", engines.get("bun", ""))
    rules = _at_least(asked)
    version = _choose_version("Bun", rules, _BUN_VERSIONS)
    named_port = re.search(r"--port[ =](\d{4,5})\b", start)
    port, notes = (int(named_port[1]), []) if named_port and 1024 < int(named_port[1]) <= 65535 else _find_port([project.text(entry)] if entry else [], 3000)
    if not entry and not named_port:
        notes = []  # Bun itself reads PORT, so 3000 is right unless the program says otherwise
    build = "build" in project.scripts
    mount = project.cache("bun", "/root/.bun/install/cache")
    options = "" if build else " --production"
    install = f"RUN {mount}bun install --frozen-lockfile{options} || bun install{options}"
    whole = "workspaces" in project.package or "patchedDependencies" in project.package or any(
        v.startswith(("file:", "link:", "workspace:")) for v in project.deps.values()
    )
    return {
        "label": f"Bun {version}",
        "port": port,
        "notes": notes,
        "hints": " ".join(project.deps),
        "VERSION": version,
        "INSTALL": f"COPY . .\n{install}" if whole else f"COPY package.json bun.lock* bun.lockb* bunfig.toml* .npmrc* ./\n{install}\nCOPY . .",
        "STEPS": "\n".join([*project.arg_lines, "RUN bun run build"]) if build else "",
        "START": command,
    }


_BUN_RECIPE = """
FROM oven/bun:@VERSION@-alpine AS builder
WORKDIR /app
@INSTALL@
@STEPS@

FROM oven/bun:@VERSION@-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app
USER @USER@
EXPOSE @PORT@
ENTRYPOINT []
CMD @START@
"""

_DENO_VERSION = "2.9.10"  # its images have no shorter tag


def _read_deno(project: _Project) -> dict[str, Any]:
    name = "deno.json" if project.has("deno.json") else "deno.jsonc"
    config = project.json(name)
    raw_tasks = config.get("tasks") if isinstance(config.get("tasks"), dict) else {}
    tasks = {k: v.get("command") if isinstance(v, dict) else v for k, v in raw_tasks.items()}
    tasks = {**project.scripts, **{k: v for k, v in tasks.items() if isinstance(v, str)}}
    asked = re.match(r"[ \t]*v?(\d{1,3})", project.text(".dvmrc", 1024))
    if asked and asked[1] != "2":
        raise _NotUnderstood(f"This project asks for Deno {asked[1]}. VPSAgent has Deno 2. Change .dvmrc, or add a Dockerfile.")
    start = tasks.get("start", "")
    if start:
        named = re.search(r"(?:^|[ /])((?:src/)?(?:index|main|server|app|mod)\.(?:[jt]sx?|mjs))\b", start)
        entry = named[1] if named and project.has(named[1]) else ""
        command = "deno task start"
    else:
        serves = re.compile(r"\bDeno\.serve\b|\.listen\(|\bserve\(|^export default\b.{0,300}\bfetch\b", re.MULTILINE | re.DOTALL)
        entry = next((n for n in _SCRIPT_FILES if project.has(n) and serves.search(project.text(n))), "")
        if not entry:
            raise _NotUnderstood(f'This Deno project does not say how it starts. Add a "start" task to {name}, for example "start": "deno run -A main.ts".')
        source = project.text(entry)
        exports = re.search(r"^export default\b", source, re.MULTILINE) and not re.search(r"\bDeno\.serve\b|\.listen\(", source)
        start = command = f"deno serve -A --host 0.0.0.0 --port \"$PORT\" {_word(entry)}" if exports else f"deno run -A {_word(entry)}"
    named_port = re.search(r"--port[ =](\d{4,5})\b", start)
    port, notes = (int(named_port[1]), []) if named_port and 1024 < int(named_port[1]) <= 65535 else _find_port([project.text(entry)] if entry else [], 8000)
    # Deno.serve() can be told where to listen, unless the task fixes or limits that itself.
    if not re.search(r"\bdeno serve\b|--allow-net=|-N=", start):
        command = f'DENO_SERVE_ADDRESS="tcp:0.0.0.0:$PORT" exec {command}'
        notes = []
    else:
        command, notes = f"exec {command}", [n for n in notes if "not clear" not in n]
    whole = project.has("package.json") or re.search(r'"(?:importMap|workspace|links|patch)"', project.text(name))
    install = ["COPY . .", "RUN deno install"] if whole else ["COPY deno.json* deno.lock* ./", "RUN deno install", "COPY . ."]
    if not project.has("deno.json", "deno.jsonc", "package.json"):
        install = ["COPY . ."]
    return {
        "label": "Deno 2",
        "port": port,
        "notes": notes,
        "hints": project.text(name) + " ".join(project.deps),
        "VERSION": f"debian-{_DENO_VERSION}",
        "INSTALL": "\n".join([*install, *([f"RUN deno cache {_word(entry)}"] if entry else [])]),
        "STEPS": "\n".join([*project.arg_lines, "RUN deno task build"]) if "build" in tasks else "",
        "START": command,
    }


_DENO_RECIPE = """
FROM denoland/deno:@VERSION@ AS builder
WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_UPDATE_CHECK=1
@INSTALL@
@STEPS@

FROM denoland/deno:@VERSION@
WORKDIR /app
ENV DENO_DIR=/deno-dir DENO_NO_UPDATE_CHECK=1 PORT=@PORT@ HOST=0.0.0.0 HOME=/tmp
COPY --from=builder --chown=@USER@ /deno-dir /deno-dir
COPY --from=builder --chown=@USER@ /app /app
RUN chown @USER@ /app /deno-dir
USER @USER@
EXPOSE @PORT@
ENTRYPOINT []
CMD @START@
"""

# Tried from top to bottom: kind, what gives it away, reader, recipe.
_PROJECT_KINDS: tuple[tuple[str, Callable[[_Project], bool], Callable[[_Project], dict[str, Any]], str], ...] = (
    ("go", lambda p: p.has("go.mod"), _read_go, _GO_RECIPE),
    ("rust", lambda p: p.has("Cargo.toml"), _read_rust, _RUST_RECIPE),
    ("deno", lambda p: p.has("deno.json", "deno.jsonc") or _first_command(p.scripts.get("start", "")) == "deno", _read_deno, _DENO_RECIPE),
    (
        "bun",
        lambda p: bool(p.package)
        and (p.has("bun.lock", "bun.lockb") or str(p.package.get("packageManager")).startswith("bun@") or _first_command(p.scripts.get("start", "")) in ("bun", "bunx")),
        _read_bun,
        _BUN_RECIPE,
    ),
    ("ruby", lambda p: p.has("Gemfile"), _read_ruby, _RUBY_RECIPE),
    ("php", lambda p: p.has("composer.json", "index.php", "public/index.php"), _read_php, _PHP_RECIPE),
)
_FRAMEWORK_VITE_PLUGINS = ("laravel-vite-plugin", "vite-plugin-symfony", "vite-plugin-ruby", "vite-plugin-rails")


def _older_recipe_runs(project: _Project, found: dict[str, Any]) -> str:
    """
    Whether the recipe of the kinds VPSAgent knew first can start this project: "yes", "no",
    or "files" when it only shows files (a web page, or the Python file server).
    """
    kind, recipe = found["detectedRuntime"], found["generatedDockerfile"] or ""
    if kind == "unknown":
        return "no"
    if kind == "static" or (kind == "python" and '"http.server"' in recipe):
        return "files"
    if kind == "vite-static":  # it needs dist/, and these plugins write somewhere else
        return "no" if any(name in project.deps for name in _FRAMEWORK_VITE_PLUGINS) else "yes"
    if kind == "node":
        first = _first_command(project.scripts.get("start", ""))
        if "start" in project.scripts:
            missing = first in ("bun", "bunx", "deno", "php", "ruby", "bundle", "go", "cargo")
            return "no" if missing and first.removesuffix("x") not in project.deps else "yes"
        return "yes" if project.has("server.js", "index.js") else "no"
    return "yes"


def _inspect_project(
    clone_dir: str,
    repo_url: str,
    resolved_branch: str | None,
    commit_sha: str | None,
    dockerfile_rel: str,
    build_arg_keys: list[str] | None = None,
    *,
    use_buildkit_cache: bool = True,
    previous_kind: Any = None,
) -> dict[str, Any]:
    """
    `_inspect_cloned_repo`, plus the kinds above. What was recognized before them stays as it was,
    with two exceptions: a project whose old recipe cannot start, and a project that only had its
    files shown. An app that already runs (`previous_kind`) keeps its kind in the second case too.
    """
    found = _inspect_cloned_repo(
        clone_dir, repo_url, resolved_branch, commit_sha, dockerfile_rel, build_arg_keys, use_buildkit_cache=use_buildkit_cache
    )
    older = found["detectedRuntime"]
    if older in ("dockerfile", "nextjs"):
        return found
    arg_lines = [
        f"ARG {k}"
        for k in sorted(set(build_arg_keys or []))
        if ENV_KEY_PATTERN.match(k) and k.startswith(tuple(BUILD_TIME_PUBLIC_ENV_PREFIXES))
    ]
    project = _Project(clone_dir, repo_url, arg_lines, use_buildkit_cache)
    runs = _older_recipe_runs(project, found)
    requires = project.table(project.json("composer.json"), "require")
    # These frameworks use package.json only for their web files, so they come before Node.js.
    framework = (
        "php"
        if (project.has("artisan") and "laravel/framework" in requires) or (project.has("bin/console") and "symfony/framework-bundle" in requires)
        else "ruby"
        if project.has("config/application.rb") and re.search(r"^[ \t]*gem[ (][ ]*[\"']rails[\"']", project.text("Gemfile"), re.MULTILINE)
        else None
    )
    if runs != "no" and (previous_kind == older or (runs == "yes" and not framework)):
        return found

    problem: _NotUnderstood | None = None
    for kind, gives_away, read, recipe in _PROJECT_KINDS:
        if (framework and kind != framework) or not gives_away(project):
            continue
        try:
            plan = read(project)
            return {**found, **_describe_project(kind, plan, recipe, found)}
        except _NotUnderstood as exc:
            problem = problem or exc
    if problem is None or runs != "no":
        return found
    return {
        **found,
        "dockerfilePath": "auto",
        "detectedRuntime": "unknown",
        "suggestedPort": 8080,
        "buildPlanSummary": str(problem),
        "notes": [],
        "generatedDockerfile": None,
        "problem": str(problem),
    }


def _describe_project(kind: str, plan: dict[str, Any], recipe: str, found: dict[str, Any]) -> dict[str, Any]:
    values = {**plan, "PORT": str(plan["port"]), "USER": APP_USER}
    filled = re.sub(r"@([A-Z]+)@", lambda m: values[m[1]], recipe.strip("\n"))
    # A value may be empty. Its line goes away, the blank line between two stages stays.
    filled = re.sub(r"\n{2,}(?!FROM )", "\n", filled)
    label, port, needs = plan["label"], plan["port"], plan.get("needs", [])
    asks = [f"It needs the variable {key}, a secret of its own. You can make one with: {make}" for key, make in needs]
    known = [item for item in found["envExampleKeys"] if item["key"] not in {key for key, _ in needs}]
    companions = [] if plan.get("only_hints") else list(found["suggestedCompanions"])
    for name, pattern in (("postgres", r"postgres|pgsql|\bpgx\b|\blib/pq\b|\bpg\b"), ("redis", r"redis|redigo|\bsidekiq\b")):
        if name not in companions and re.search(pattern, plan["hints"]):
            companions.append(name)
    return {
        "dockerfilePath": "auto",
        "detectedRuntime": kind,
        "suggestedPort": port,
        "envExampleKeys": [*({"key": key, "isSecret": True} for key, _ in needs), *known],
        "suggestedCompanions": sorted(companions),
        "buildPlanSummary": f"Auto-detected {label} — runs on port {port}.",
        "notes": [
            f"No Dockerfile found — auto-detected {label} and generated a non-root Locked-Apartment build recipe.",
            *asks,
            *plan["notes"],
        ],
        "generatedDockerfile": filled + "\n",
        "build": {
            "needs": [{"key": key, "make": make, "label": label} for key, make in needs],
            "ignore": [".git", "node_modules", "**/node_modules", ".env", ".env.*", "**/.env*", *plan.get("ignore", [])],
        },
    }
