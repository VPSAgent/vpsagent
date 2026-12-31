#!/usr/bin/env python3
"""
Builds and starts every sample project in test-fixtures/project-kinds with real Docker.

It uses the real Runtime Bridge (its recipe, its build and its start check) and the real Locked
Apartment rules from packages/shared. Only Git is replaced, by a copy of the sample folder.

    pnpm --filter @vpsagent/shared build
    sudo env "PATH=$PATH" python3 bootstrap/check_project_kinds.py               # every sample
    sudo env "PATH=$PATH" python3 bootstrap/check_project_kinds.py php rust-axum # only these
    ... --small-server   builds with 512 MB and half a CPU, as overload protection does
    ... --write-recipes  needs no Docker: writes the expected recipes for test_project_kinds.py

It needs root because the kept folder of an app belongs to user 1000, as on a real server.
"""

from __future__ import annotations

import argparse
import base64
import concurrent.futures
import importlib.util
import json
import os
import shlex
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any

HERE = Path(__file__).resolve().parent
SAMPLES_DIR = HERE / "test-fixtures" / "project-kinds"
RECIPES_FILE = HERE / "test-fixtures" / "project-kinds-recipes.txt"
SHARED_DIST = HERE.parent / "packages" / "shared" / "dist" / "index.js"

SPEC = importlib.util.spec_from_file_location("runtime_bridge_for_samples", HERE / "runtime-bridge.py")
assert SPEC and SPEC.loader
rb = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(rb)

# The kind each sample must be recognized as, its secret, and pages that visitors must not get.
SAMPLES: dict[str, dict[str, Any]] = {
    "bun-next": {"kind": "nextjs"},
    "bun-server": {"kind": "bun"},
    "bun-vite": {"kind": "vite-static"},
    "deno-export": {"kind": "deno"},
    "deno-task": {"kind": "deno"},
    "go-cmd": {"kind": "go"},
    "go-root": {"kind": "go"},
    "php-laravel": {"kind": "php", "secret": "APP_KEY", "hidden": ["/.env", "/.env.example"]},
    "php-plain": {"kind": "php", "hidden": ["/backup.sql", "/data/", "/.git/config"]},
    "php-symfony": {"kind": "php", "secret": "APP_SECRET", "hidden": ["/.env"]},
    "ruby-rack": {"kind": "ruby"},
    "ruby-rails": {"kind": "ruby", "secret": "SECRET_KEY_BASE"},
    "ruby-sinatra": {"kind": "ruby"},
    "rust-axum": {"kind": "rust"},
    "rust-workspace": {"kind": "rust"},
}

BLUEPRINT_JS = """
import fs from "node:fs";
import { pathToFileURL } from "node:url";
const { dist, appsRoot, app } = JSON.parse(fs.readFileSync(0, "utf8"));
const shared = await import(pathToFileURL(dist).href);
shared.writeApartmentBlueprint(appsRoot, shared.generateApartmentBlueprint(app));
"""


def repo_url(name: str) -> str:
    return f"https://github.com/example/{name}"


def recipe(name: str, *, cached: bool = True) -> str:
    info = rb._inspect_project(
        str(SAMPLES_DIR / name), repo_url(name), "main", "0" * 40, "auto", use_buildkit_cache=cached
    )
    return str(info["generatedDockerfile"])


def all_recipes() -> str:
    parts = [f"=== {name}\n{recipe(name)}" for name in sorted(SAMPLES)]
    parts += [f"=== {name}, without build cache\n{recipe(name, cached=False)}" for name in sorted(SAMPLES)]
    return "\n".join(parts)


def make_service(root: str, project: str, *, docker_bin: str) -> Any:
    """The real bridge. Its Git "clones" the folder `project`."""
    git = os.path.join(root, "git")
    with open(git, "w", encoding="utf-8") as fh:
        fh.write(
            "#!/bin/sh\nfor last; do :; done\n"
            f'case " $* " in\n*" clone "*) cp -R {shlex.quote(project)} "$last" ;;\n'
            f"*\" rev-parse \"*) echo {'0' * 40} ;;\nesac\n"
        )
    os.chmod(git, 0o755)
    for folder in ("apps", "caddy"):
        os.makedirs(os.path.join(root, folder), exist_ok=True)
    return rb.RuntimeService(
        apps_root=os.path.join(root, "apps"),
        caddy_apps_dir=os.path.join(root, "caddy"),
        caddy_container="vpsagent-caddy",
        docker_bin=docker_bin,
        git_bin=git,
        allow_unauthenticated=True,
        dns_resolver=lambda _host, _port: ["140.82.121.4"],
    )


def write_apartment(root: str, name: str, port: int, env: dict[str, str]) -> None:
    app = {
        "slug": name,
        "sourceType": "git",
        "image": None,
        "gitRepoUrl": repo_url(name),
        "gitBranch": "main",
        "dockerfilePath": "auto",
        "internalPort": port,
        "envVars": env,
        "companions": [],
    }
    subprocess.run(
        ["node", "--input-type=module", "-e", BLUEPRINT_JS],
        input=json.dumps({"dist": str(SHARED_DIST), "appsRoot": os.path.join(root, "apps"), "app": app}),
        text=True,
        check=True,
    )
    data = os.path.join(root, "apps", name, "data")
    os.chown(data, 1000, 1000)


def ask(address: str) -> tuple[int, str]:
    request = urllib.request.Request(address, headers={"X-Forwarded-Proto": "https"})
    try:
        with urllib.request.urlopen(request, timeout=20) as response:
            return response.status, response.read(20_000).decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        return exc.code, ""


def docker(*args: str) -> str:
    done = subprocess.run(["docker", *args], capture_output=True, text=True, check=True)
    return done.stdout.strip()


def check(name: str, *, small_server: bool) -> None:
    sample = SAMPLES[name]
    container = f"vpsagent-app-{name}"
    env = {}
    if "secret" in sample:
        env[sample["secret"]] = "base64:" + base64.b64encode(os.urandom(32)).decode("ascii")
    root = tempfile.mkdtemp(prefix="vpsagent-samples-")
    service = make_service(root, str(SAMPLES_DIR / name), docker_bin="docker")
    try:
        write_apartment(root, name, 8080, env)
        started = time.monotonic()
        built = service.build_git(
            {
                "slug": name,
                "gitRepoUrl": repo_url(name),
                "gitBranch": "main",
                "dockerfilePath": "auto",
                "allowAutoDetect": True,
                "timeoutSeconds": 600,
                "previousMode": "clear",
                **({"memoryLimitMb": 512, "cpuLimit": "0.5"} if small_server else {}),
            }
        )
        seconds = round(time.monotonic() - started)
        assert built["detectedRuntime"] == sample["kind"], built["detectedRuntime"]
        port = built["suggestedPort"]
        write_apartment(root, name, port, env)
        service.lifecycle({"slug": name, "action": "start"})
        ready = service.check_readiness({"slug": name, "internalPort": port, "timeoutSeconds": 60})
        assert ready["ready"], ready.get("reason")

        live = json.loads(docker("inspect", container))[0]
        rules = live["HostConfig"]
        assert "ALL" in rules["CapDrop"] and not rules["Privileged"], "the apartment rules are not in force"
        assert "no-new-privileges:true" in rules["SecurityOpt"], "the apartment rules are not in force"
        who = docker("exec", container, "id", "-u")
        expected = "101" if sample["kind"] == "vite-static" else "1000"  # 101 is the web server of plain pages
        assert who == expected, f"runs as user {who}"
        if who == "1000":
            docker("exec", container, "sh", "-c", "echo kept > /app/data/kept.txt")

        ip = next(n["IPAddress"] for n in live["NetworkSettings"]["Networks"].values() if n["IPAddress"])
        status, page = ask(f"http://{ip}:{port}/")
        assert status == 200 and f"sample {name} works" in page, f"answered {status}: {page[:300]}"
        for path in sample.get("hidden", []):
            status, _ = ask(f"http://{ip}:{port}{path}")
            assert status in (403, 404), f"{path} must not be readable, but answered {status}"
        megabytes = int(docker("image", "inspect", "--format", "{{.Size}}", built["image"])) // 1_000_000
        print(f"OK    {name}: built in {seconds}s, {megabytes} MB, ready after {ready['elapsedMs'] / 1000:.0f}s", flush=True)
    except Exception:
        log = subprocess.run(["docker", "logs", "--tail", "60", container], capture_output=True, text=True)
        print(rb.redact_secrets(log.stdout + log.stderr), flush=True)
        raise
    finally:
        subprocess.run(["docker", "compose", "-p", f"vpsagent-{name}", "down", "--volumes"], capture_output=True)
        subprocess.run(["docker", "rmi", "-f", f"{container}:latest"], capture_output=True)
        shutil.rmtree(root, ignore_errors=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="Builds and starts the sample projects with real Docker.")
    parser.add_argument("names", nargs="*", help="a sample, or the start of its name such as php")
    parser.add_argument("--small-server", action="store_true", help="build with 512 MB and half a CPU")
    parser.add_argument("--write-recipes", action="store_true", help="write the expected recipes and stop")
    parser.add_argument(
        "-j",
        "--jobs",
        type=int,
        default=1,
        help="number of language families to build and test in parallel (default: 1)",
    )
    options = parser.parse_args()
    if options.write_recipes:
        RECIPES_FILE.write_text(all_recipes(), encoding="utf-8")
        print(f"Wrote {RECIPES_FILE}")
        return 0
    chosen = [n for n in SAMPLES if not options.names or any(n.startswith(wanted) for wanted in options.names)]
    if not chosen:
        parser.error("no sample has that name")
    if os.geteuid() != 0:
        parser.error("run it with sudo, see the top of this file")
    if not SHARED_DIST.exists():
        parser.error("build packages/shared first, see the top of this file")

    # Group by language family (e.g. php, ruby, go) so samples in the same family share pulled
    # base image layers sequentially while independent families run in parallel.
    families: dict[str, list[str]] = {}
    for name in chosen:
        family = name.split("-", 1)[0]
        families.setdefault(family, []).append(name)
    ordered_families = sorted(families.values(), key=lambda items: (-len(items), items[0]))

    failed: list[str] = []
    lock = threading.Lock()

    def run_family(names: list[str]) -> None:
        for name in names:
            try:
                check(name, small_server=options.small_server)
            except Exception as exc:  # noqa: BLE001 - one broken sample must not hide the others
                with lock:
                    failed.append(name)
                    print(f"FAIL  {name}: {rb.redact_secrets(str(exc))}", flush=True)
                    print("\n".join(getattr(exc, "build_log_tail", [])[-60:]), flush=True)

    workers = max(1, min(options.jobs, len(ordered_families)))
    if workers == 1:
        for group in ordered_families:
            run_family(group)
    else:
        with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as pool:
            list(pool.map(run_family, ordered_families))

    print(f"{len(chosen) - len(failed)} of {len(chosen)} samples work." + (f" Broken: {', '.join(failed)}" if failed else ""))
    return 1 if failed else 0


if __name__ == "__main__":
    sys.exit(main())
