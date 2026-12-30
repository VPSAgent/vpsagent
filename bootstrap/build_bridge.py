#!/usr/bin/env python3
"""Join the source parts in bootstrap/bridge/ into bootstrap/runtime-bridge.py.

Servers install and update the Runtime Bridge as one single file, so that file stays in the
repository. Edit the parts, never the joined file:

    python3 bootstrap/build_bridge.py           # write bootstrap/runtime-bridge.py again
    python3 bootstrap/build_bridge.py --check   # only say whether both sides match

The parts are plain text joined in the order below. They share one namespace and cannot be
imported or run on their own.
"""

from __future__ import annotations

import argparse
from itertools import zip_longest
from pathlib import Path
import sys

HERE = Path(__file__).resolve().parent
PARTS_DIR = HERE / "bridge"
BRIDGE = HERE / "runtime-bridge.py"

# RuntimeService is one class spread over several parts. Each part after its first one starts
# with this line, which keeps the part valid Python for editors. It is not copied.
CONTINUED = "class RuntimeService:  # continued (build_bridge.py leaves this line out)\n"

PARTS = (
    "settings.py",  # imports, limits, allowlists and the patterns for names and secrets
    "tailscale.py",  # reading Tailscale's answers
    "redaction.py",  # certificate check, request errors, hiding secrets in text and logs
    "validation.py",  # checks on names, domains, ports and other request fields
    "project_detection.py",  # what a repository is: Dockerfile, Node.js, Python, static
    "project_kinds.py",  # Go, Rust, PHP, Ruby, Bun and Deno recipes
    "network.py",  # safe Git addresses, the pinned Git connection, HTTP probes
    "compose.py",  # reading .env and Compose files, and the locked-down Compose output
    "app_routes.py",  # app folders and status, Caddy routes, web address checks
    "wake_on_lan.py",  # turning on a server on the same local network
    "telemetry.py",  # processor, memory, disk and network numbers
    "releases.py",  # version numbers, release archives, the pinned HTTPS connection
    "backup_worker.py",  # the program that runs inside a backup container; keep its markers
    "big_backups.py",  # backups and restores of any size
    "docker_socket.py",  # talking to Docker directly instead of through its command
    "service_core.py",  # RuntimeService starts here: setup, health checks, running commands
    "service_performance.py",  # heavy jobs, graphics cards, live numbers
    "service_builds.py",  # start and stop, Git clone, builds
    "service_logs.py",  # app logs
    "service_routes.py",  # domains, visits and app passwords
    "service_remove_rollback.py",  # removing an app and going back to an older version
    "service_backups.py",  # app backups, recovery points and VPSAgent's own backup
    "service_status.py",  # app status, inspection and readiness
    "service_guards.py",  # which files may be opened, commands with limited output
    "service_app_commands.py",  # commands, scheduled tasks and T3 Code inside an app
    "service_host_tools.py",  # full-admin commands, files, system services, cleanup
    "service_tailscale.py",  # Tailscale status and settings
    "service_update_status.py",  # looking for a new VPSAgent version
    "service_update_files.py",  # settings, images and bridge file during an update
    "service_update_run.py",  # doing the update; RuntimeService ends here
    "http_server.py",  # the socket, sign-in and the list of requests
    "command_line.py",  # owner commands such as --reset-password, and main()
)


class PartsError(Exception):
    """The folder and the list above do not match."""


def join_parts() -> tuple[str, list[tuple[str, int]]]:
    """The whole bridge, and for each of its lines the part and line it comes from."""
    found = {path.name for path in PARTS_DIR.glob("*.py")}
    if missing := [name for name in PARTS if name not in found]:
        raise PartsError(f"Missing in bootstrap/bridge/: {', '.join(missing)}")
    if extra := sorted(found - set(PARTS)):
        raise PartsError(f"Add to PARTS in bootstrap/build_bridge.py, in the right place: {', '.join(extra)}")
    text = ""
    origins: list[tuple[str, int]] = []
    for name in PARTS:
        part = (PARTS_DIR / name).read_text(encoding="utf-8")
        body = part.removeprefix(CONTINUED)
        # Blank lines around a part do not count: one goes between methods, two between the rest.
        gap = 0 if not text else 1 if body != part else 2
        first = 1 + part[: len(part) - len(body.lstrip("\n"))].count("\n")
        body = body.strip("\n") + "\n"
        text += "\n" * gap + body
        origins += [(name, first)] * gap
        origins += [(name, first + index) for index in range(body.count("\n"))]
    return text, origins


def describe_difference(text: str, origins: list[tuple[str, int]], current: str) -> str | None:
    """None when both sides match, else what to do about it."""
    if text == current:
        return None
    pairs = zip_longest(text.split("\n"), current.split("\n"))
    line = next(index for index, (ours, theirs) in enumerate(pairs) if ours != theirs)
    part, part_line = origins[min(line, len(origins) - 1)]
    return (
        "bootstrap/runtime-bridge.py does not match its source parts in bootstrap/bridge/.\n"
        f"First difference: line {line + 1}, which belongs to bootstrap/bridge/{part} near line {part_line}.\n"
        "- If you edited a part, run: python3 bootstrap/build_bridge.py\n"
        "- If you edited runtime-bridge.py itself, first make the same change in the part.\n"
        "  Then run that command. It replaces runtime-bridge.py, so your change would be lost.\n"
        "Commit both sides together."
    )


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Join bootstrap/bridge/ into bootstrap/runtime-bridge.py.")
    parser.add_argument("--check", action="store_true", help="change nothing, fail when both sides differ")
    args = parser.parse_args(argv)
    try:
        text, origins = join_parts()
    except PartsError as exc:
        print(exc, file=sys.stderr)
        return 1
    if args.check:
        # As bytes, so that changed line endings count as a difference too.
        current = BRIDGE.read_bytes().decode("utf-8", "replace") if BRIDGE.is_file() else ""
        problem = describe_difference(text, origins, current)
        if problem:
            print(problem, file=sys.stderr)
            return 1
        print("runtime-bridge.py matches its source parts.")
        return 0
    BRIDGE.write_text(text, encoding="utf-8", newline="\n")
    BRIDGE.chmod(0o755)
    print(f"Wrote bootstrap/runtime-bridge.py from {len(PARTS)} parts.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
