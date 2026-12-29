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

The Runtime Bridge and installer tests are separate:

```bash
python3 -m unittest discover -s bootstrap -p "test_*.py"
```

The test suite assumes Linux (Unix sockets, file permissions, symlinks and a `python3` command), so some tests fail on Windows. That is expected; GitHub runs everything on Linux for you.

## Automatic Checks (CI)

GitHub runs [`.github/workflows/ci.yml`](.github/workflows/ci.yml) on Ubuntu for every pull request and every push to `main`:

- `pnpm install --frozen-lockfile`, then `pnpm verify` (code checker, build, typecheck and the JavaScript tests)
- the Python Runtime Bridge and installer tests
- [ShellCheck](https://www.shellcheck.net) on `bootstrap/install.sh`, `templates/t3-code/*.sh` and `scripts/fresh-servers/*.sh`

The **All checks passed** job only succeeds when every check above passes. The release workflow runs the same checks on the exact commit being released and publishes nothing if any of them fail.

A separate workflow, [`ready-made-apps.yml`](.github/workflows/ready-made-apps.yml), starts every ready-made app from the shelf in real containers when a pull request touches the templates or the Compose code. It checks that each app stays locked down, answers, and keeps its data and secrets. Releases do not wait for it. To run it yourself on a Linux computer with Docker: `pnpm build && sudo env "PATH=$PATH" node scripts/ready-made-apps/check.mjs [app ...]`.

Another separate workflow, [`fresh-servers.yml`](.github/workflows/fresh-servers.yml), installs VPSAgent on a fresh virtual server of every supported system when a pull request touches the installer or the Runtime Bridge, and every Monday. It launches an app, downloads a backup, installs again, lets an app fall asleep and wakes it, and restarts the server. It also installs on GitHub's own ARM machines, without the restart. Releases do not wait for it, so look at it before you publish one. To run it yourself: `scripts/fresh-servers/run.sh debian-13`.

To support another system, add it to `require_supported_os` in `bootstrap/install.sh`, to that workflow and script, to the README and the first guide, and to `TESTED` in `bootstrap/test_install_sh.py`. That test checks that these lists agree.

## Branch & Pull Request Workflow

1. Create a feature branch from `main` using `<type>/<short-kebab-description>` (e.g., `feat/backup-retention`, `fix/caddy-reload`).
2. Make your changes and run `pnpm verify`.
3. Open a pull request against `main` and fill out the PR template checklist.
