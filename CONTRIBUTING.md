# Contributing to VPSAgent

Thank you for helping make VPSAgent safer, leaner, and easier to run.

## Project Philosophy

VPSAgent is deliberately lean: it is the secure server and Remote MCP layer that **external** AI agents connect to. Please keep PRs focused and avoid adding built-in AI chat UIs, LLM provider settings, or unrelated PaaS features.

## Non-Negotiable Security Rules

1. **Zero Docker Socket Exposure** — Core containers must never mount `/var/run/docker.sock`. All host Docker and Caddy operations must flow through the allowlisted Unix-socket Runtime Bridge (`bootstrap/runtime-bridge.py`).
2. **No Secrets in Code or Logs** — Never commit `.env`, `.env.*`, SSH keys, TLS private keys, or bearer tokens (`vpsmcp_*`). Ensure any new log or MCP response redacts secrets.

## Development Setup

Requirements: **Node.js `>=24` LTS** and **pnpm `10.x`**.

```bash
pnpm install
```

Run the full verification suite before pushing:

```bash
pnpm verify
```

This runs:
- `pnpm lint`, a fast code checker ([`.oxlintrc.json`](.oxlintrc.json) has its rules)
- `pnpm build`, which also type-checks the code and stops on any type error
- `pnpm typecheck`, which type-checks the tests as well
- `pnpm test`

The Runtime Bridge and installer tests are separate (and [Ruff](https://docs.astral.sh/ruff/) checks the joined Python file and tests using [`ruff.toml`](ruff.toml)):

```bash
ruff check
python3 -m unittest discover -s bootstrap -p "test_*.py"
```

The test suite assumes Linux (Unix sockets, file permissions, symlinks and a `python3` command), so some tests fail on Windows. That is expected; GitHub runs everything on Linux for you.

## Changing the Runtime Bridge

Servers install the Runtime Bridge as one file, `bootstrap/runtime-bridge.py`. **Do not edit that file by hand.** It is joined from the smaller files in [`bootstrap/bridge/`](bootstrap/bridge):

1. Edit the part in `bootstrap/bridge/`. The list in [`bootstrap/build_bridge.py`](bootstrap/build_bridge.py) says what each part is about.
2. Run `python3 bootstrap/build_bridge.py` to write `runtime-bridge.py` again.
3. Commit both. `python3 bootstrap/build_bridge.py --check` tells you whether they match, and the Python tests fail when they do not.

The parts are joined as plain text, in the order of that list. They share one set of names, so do not import one from another. The `RuntimeService` class is spread over the `service_*.py` parts: each one after `service_core.py` starts with the line `class RuntimeService:  # continued ...`, which is left out of the joined file. Add a new part to the list, or the command stops and says so.

If a merge changed `runtime-bridge.py` but not the parts, make the same change in the parts before you run the command, because it replaces the whole file.

## Automatic Checks (CI)

GitHub runs [`.github/workflows/ci.yml`](.github/workflows/ci.yml) on Ubuntu for every pull request and every push to `main`:

- `pnpm install --frozen-lockfile`, then `pnpm verify` (code checker, build, typecheck and the JavaScript tests)
- Ruff (`ruff check`, rules in [`ruff.toml`](ruff.toml)) and the Python Runtime Bridge and installer tests, which also check that `runtime-bridge.py` matches its parts
- [ShellCheck](https://www.shellcheck.net) on `bootstrap/install.sh`, `templates/t3-code/*.sh` and `scripts/fresh-servers/*.sh`

The **All checks passed** job only succeeds when every check above passes. The release workflow runs the same checks on the exact commit being released and publishes nothing if any of them fail.

A separate workflow, [`ready-made-apps.yml`](.github/workflows/ready-made-apps.yml), starts every ready-made app from the shelf in real containers when a pull request touches the templates or the Compose code. It checks that each app stays locked down, answers, and keeps its data and secrets. Releases do not wait for it. To run it yourself on a Linux computer with Docker: `pnpm build && sudo env "PATH=$PATH" node scripts/ready-made-apps/check.mjs [app ...]`.

Another separate workflow, [`fresh-servers.yml`](.github/workflows/fresh-servers.yml), installs VPSAgent on a fresh virtual server of every supported system when a pull request touches the installer or the Runtime Bridge, and every Monday. It launches an app, downloads a backup, installs again, lets an app fall asleep and wakes it, and restarts the server. It also installs on GitHub's own ARM machines, without the restart. Releases do not wait for it, so look at it before you publish one. To run it yourself: `scripts/fresh-servers/run.sh debian-13`.

To support another system, add it to `require_supported_os` in `bootstrap/install.sh`, to that workflow and script, to the README and the first guide, and to `TESTED` in `bootstrap/test_install_sh.py`. That test checks that these lists agree.

## Branch & Pull Request Workflow

1. Create a feature branch from `main` using `<type>/<short-kebab-description>` (e.g., `feat/backup-retention`, `fix/caddy-reload`).
2. Make your changes and run `pnpm verify`.
3. Open a pull request against `main` and fill out the PR template checklist.
