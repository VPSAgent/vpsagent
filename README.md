<div align="center">

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset=".github/assets/hero-light.svg">
  <img alt="VPSAgent — Give your AI agent a $5 VPS, safely." src=".github/assets/hero-dark.svg" width="100%">
</picture>

<br/>

[![CI](https://img.shields.io/github/actions/workflow/status/VPSAgent/vpsagent/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/VPSAgent/vpsagent/actions/workflows/ci.yml)
[![License: AGPL-3.0](https://img.shields.io/badge/License-AGPL--3.0-111111?style=flat-square)](LICENSE)
[![Release](https://img.shields.io/github/v/release/VPSAgent/vpsagent?include_prereleases&style=flat-square&color=111111&label=Release)](https://github.com/VPSAgent/vpsagent/releases)
[![Ubuntu LTS](https://img.shields.io/badge/Ubuntu-22.04%20%7C%2024.04%20%7C%2026.04-111111?style=flat-square)](docs/01-getting-started.md)
[![Debian](https://img.shields.io/badge/Debian-12%20%7C%2013-111111?style=flat-square)](docs/01-getting-started.md)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D24%20LTS-111111?style=flat-square)](package.json)
[![MCP](https://img.shields.io/badge/MCP-Streamable%20HTTP-111111?style=flat-square)](docs/05-mcp-reference.md)

**A lean, self-hosted VPS control plane and Remote MCP Gateway for Ubuntu LTS and Debian.**
Install it once, hand a scoped **Visitor Pass** to **Claude Code, Cursor, or Codex**, and let your AI deploy and manage isolated apps — without ever giving it root SSH keys or `/var/run/docker.sock`.

[Quick Start](#quick-start) · [How It Works](#how-it-works) · [Connect Your AI](#connect-your-ai-agent) · [Documentation](#documentation) · [Contributing](CONTRIBUTING.md)

</div>

---

## How It Works

Think of VPSAgent like a well-run **apartment building**:

| Concept | Role in VPSAgent |
| :--- | :--- |
| **Your VPS** | The building itself — hardened Ubuntu LTS or Debian. |
| **Every App** | Lives in a **Locked Apartment** container (`cap_drop: ALL`, `no-new-privileges`, isolated network, CPU/RAM/process caps, size-capped rotating logs, zero Docker socket). |
| **VPSAgent** | The front desk (`vpsagent-core`) paired with a strictly allowlisted host handyman (`vpsagent-runtime`) over a Unix socket (with host-level admin actions turned **off by default**). |
| **Your AI** | Carries a scoped **Visitor Pass** (`read-only`, `approval-required`, `safe-auto-deploy`, `auto-approve`, or `host-admin` when host administration is explicitly enabled over SSH). |

```mermaid
flowchart LR
    You["You (Browser)"] -->|HTTPS| Edge["Caddy 2 Auto-TLS<br/>or Tailscale (*.ts.net)"]
    AI["AI Agent (Claude, Cursor, Codex)"] -->|HTTPS + vpsmcp_ Pass| Edge
    Edge --> Core["vpsagent-core<br/>Dashboard + Control API + POST /mcp"]
    Core -->|"Unix Socket (No Docker Socket)"| Bridge["vpsagent-runtime.service"]
    Bridge --> App1["Locked Apartment: App 1<br/>+ Optional Postgres / Redis"]
    Bridge --> App2["Locked Apartment: App 2"]
```

---

## Why VPSAgent?

- **Zero Docker Socket & Host Admin Off by Default** — Core containers never mount `/var/run/docker.sock` or `/var/lib/vpsagent/.env`. Host-level admin actions (host shell commands, file writes/deletes, service changes, and Docker clean-up) are disabled inside the host Runtime Bridge by default and can only be turned on from the server itself over SSH (`--enable-host-admin`). See [Architecture & Security Model](docs/02-architecture-and-security.md) for the exact security boundaries.
- **Scoped AI Visitor Passes** — Start with `approval-required` (every app change waits for your **Approve** click showing the exact unredacted command with SHA-256 verification; unanswered requests expire after 24 hours) or grant `safe-auto-deploy` for trusted apps, optionally locked to specific app slugs.
- **One Dashboard for All Your Servers** — One dashboard, one approvals list and one AI connection cover every server. [Add another server](#add-another-server) with one command.
- **49 MCP Tools & 4 Resources** — Native Streamable HTTP Remote MCP (`POST /mcp`) for deploying from GitHub, attaching Postgres/Redis, inspecting logs, managing domains, and rolling back releases.
- **Auto-Build & GitHub Webhooks** — Deploys public or private GitHub repos (`Dockerfile`, Next.js, Vite, Node.js, Python, Go, Rust, PHP, Ruby, Bun, Deno, Static HTML) with push-to-deploy webhooks and one-click rollback.
- **Encrypted Secrets & Scrubbed Logs** — App environment secrets are encrypted at rest with `AES-256-GCM`, masked in the UI, and automatically redacted from logs and MCP responses.
- **Built-in Operations** — One-click backups, instant alerts (Discord, Slack, Telegram, webhook), Tailscale private HTTPS, and one-click SHA-256 verified updates.

---

## Quick Start

Requires a fresh server with **Ubuntu 22.04, 24.04 or 26.04**, or **Debian 12 or 13**, on an Intel, AMD or ARM chip (64-bit). Pick the setup that fits your network:

### Option 1: One-Line Public Install (Custom Domain + Auto-TLS)

```bash
curl -fsSL https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh \
  | sudo bash -s -- --domain vps.yourdomain.com --email you@yourdomain.com
```

This installs the latest [release](https://github.com/VPSAgent/vpsagent/releases/latest). Want the newest, less tested code instead? Put `VPSAGENT_REPO_REF=main` right after `sudo`. A Git clone, as in the options below, installs the code you cloned.

<details>
<summary><strong>More install options (Git clone, Tailscale private HTTPS, SSH tunnel)</strong></summary>

#### Custom Domain (Public HTTPS via Caddy)

```bash
git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
sudo bash "$HOME/vpsagent/bootstrap/install.sh" --domain vps.yourdomain.com --email you@yourdomain.com
```

#### Tailscale (Private HTTPS, No Domain Needed)

```bash
git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
sudo bash "$HOME/vpsagent/bootstrap/install.sh" --tailscale
```

#### No Domain Yet (Private SSH Tunnel)

```bash
git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
sudo bash "$HOME/vpsagent/bootstrap/install.sh"
```

</details>

---

## Add Another Server

Your first server is the **main server**. You manage all the others from its dashboard.

1. Give the main server an `https://` address (a domain or Tailscale).
2. In the dashboard, choose **Add server** and give it a name.
3. Run the command you get on the new server.
4. Compare the short code on both sides and click **Codes match**.

The new server needs no login or domain of its own, and opens no port for management.

> **Good to know:** whoever controls the main server controls the apps on all of them. Turn on two-step login there. See [Several Servers](docs/02-architecture-and-security.md#6-several-servers).

Already have VPSAgent on the other server, or updating from 0.1.0? See [Getting Started](docs/01-getting-started.md#5-add-another-server) and the [upgrade notes](docs/06-api-and-operations.md#moving-from-version-010-with-several-servers).

---

## Connect Your AI Agent

After the 2-step setup in the dashboard, create a **Visitor Pass** (`vpsmcp_...`) under **Access keys** and paste the generated config into your client:

```json
{
  "mcpServers": {
    "vpsagent": {
      "type": "http",
      "url": "https://vps.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer vpsmcp_your_visitor_pass_here"
      }
    }
  }
}
```

> See **[Connecting Your AI Agent](docs/04-connecting-ai-agents.md)** for copy-paste setups for **Claude Code**, **Cursor**, and **Codex**.

### One-call T3 Code server

Ask your agent to run `deploy_app({ "template": "t3-code", "slug": "t3" })`. VPSAgent builds a full [T3 Code](https://github.com/pingdotgg/t3code) server (Node 24, pnpm, Python + uv, gh, ffmpeg, build tools, Chromium) as a private, non-root app with kept `/home/dev` and `/workspace` folders. With 6 GB of memory or more, each agent can also open its own private screen to use apps with a window, and you can watch it live or take over in the dashboard. The agent then turns on T3 Connect (you approve it from your signed-in T3 app). For other devices, you create a one-time pairing link yourself in the dashboard's **Pairing** tab. Update VPSAgent (including the Runtime Bridge) before your first T3 deploy. See **[Built-in templates](docs/05-mcp-reference.md#built-in-templates)**.

---

## Documentation

Browse the **[Documentation Index](docs/README.md)** — or open the built-in **Docs** page right inside your VPSAgent dashboard (with full-text search and one-click command copy).

| Guide | What You'll Learn |
| :--- | :--- |
| **[1. Getting Started & Install](docs/01-getting-started.md)** | Prerequisites, 4 install options (Domain, SSH Tunnel, Tailscale, Public 1-liner), 2-step first-time setup, and adding more servers. |
| **[2. Architecture & Security Model](docs/02-architecture-and-security.md)** | Zero-Root Safety Wall, Locked Apartment rules, 5 AI Visitor Pass scopes, AES-256-GCM secret encryption, log redaction, and how several servers trust each other. |
| **[3. Dashboard User Guide](docs/03-dashboard-guide.md)** | Every page: Home, Apps, Previews, Agent screens, Approvals, Servers, Access keys, Activity, Settings (including 2FA & automatic recovery), and built-in Docs. |
| **[4. Connecting Your AI Agent](docs/04-connecting-ai-agents.md)** | Creating Visitor Passes, copy-paste configs for Claude Code, Cursor, and Codex, the AI deploy workflow, and troubleshooting. |
| **[5. MCP Tools & Resources Reference](docs/05-mcp-reference.md)** | **49 MCP tools** and **4 MCP resources** with parameters, defaults, and permission rules. |
| **[6. Operations, Upgrades & API](docs/06-api-and-operations.md)** | One-click SHA-256 updates, backups, Tailscale troubleshooting, `.env` variables, and REST API endpoints. |
| **[7. Several Servers: Design](docs/07-multi-vps-design.md)** | Technical details of how the main server and managed servers work together. |

---

## Project Structure

```text
vpsagent/
├── apps/
│   ├── api/          # Hono Control API, SQLite WAL registry, Remote MCP Gateway
│   └── web/          # React 19 + Vite + Tailwind v4 sidebar dashboard
├── packages/
│   └── shared/       # Shared types, schemas, and redaction/security helpers
├── bootstrap/        # Installer (Ubuntu LTS, Debian) & host Python Runtime Bridge
├── templates/        # Built-in deploy_app presets (e.g. t3-code Dockerfile)
└── docs/             # User guides, architecture docs, and MCP reference
```

---

## Deliberately Lean

VPSAgent is the secure server & MCP layer that *external* AI agents connect to. Built-in AI chat UIs, LLM provider settings, and heavy PaaS bloat are **excluded by design** — bring the AI agent you already use.

---

## Contributing & Security

- Contributions are welcome! Please read **[CONTRIBUTING.md](CONTRIBUTING.md)** before opening a pull request.
- Found a security issue? Please report it privately per **[SECURITY.md](SECURITY.md)**.
- Licensed under **[GNU Affero General Public License v3.0](LICENSE)**. The dashboard shows agent screens with [noVNC](https://github.com/novnc/noVNC) 1.7, unchanged, under the [Mozilla Public License 2.0](https://www.mozilla.org/MPL/2.0/).
