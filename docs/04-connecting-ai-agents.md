# Connecting Your AI Agent (Remote MCP)

**MCP (Model Context Protocol)** is the standard doorway that lets AI tools like **Claude Code**, **Cursor**, and **Codex** talk to external servers safely. VPSAgent includes a built-in **Remote MCP Gateway** at `POST /mcp` so you don't need to install any plugins on your laptop or hand your AI an SSH key.

---

## 1. Create an AI Visitor Pass

The dashboard calls a Visitor Pass an **access key**.

1. Open **Access keys** in the dashboard of your main server.
2. Under **New key**, give it a friendly name (for example, `Laptop Claude Code`).
3. Choose how long it works: until you turn it off, or 1 hour, 1 day or 1 week.
4. Choose what it may do:

| Permission level (name in the dashboard) | Best For |
| :--- | :--- |
| **`read-only`** (Read only) | Auditing, checking logs, reading server health, or inspecting repos without changing anything. |
| **`approval-required`** (Ask first) *(Safest way to start)* | Everyday use — your AI can inspect everything, and any app change waits for your **Approve** click. |
| **`safe-auto-deploy`** (Deploy freely) *(Already selected in the form)* | Fast iteration — your AI can deploy, rebuild, restart, and set domains/env right away, while `delete_app` still waits for your approval. |
| **`auto-approve`** (Trusted) | Trusted app automation — all isolated app actions (including `delete_app`) run immediately; host-level admin actions are blocked while host administration is off (and require approval if you turn host administration on). |
| **`host-admin`** (Full admin) *(Off by default)* | Full server administration — unavailable until you explicitly enable host administration over SSH (`sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime`, or `install.sh --enable-host-admin`). When enabled, allows immediate execution of host-level tools (`run_host_command`, `write_file`, `delete_file`, `manage_service`, `docker_cleanup`). |

> **Note on Host Administration:** Host administration is **turned off by default** inside the host Runtime Bridge so AI tools can manage apps safely without root host access. While it is off, host-admin tool calls return a clear error instead of queueing an approval, and **Full admin** cannot be selected in the dashboard. See [Operations Guide → Turning Host Administration On or Off](06-api-and-operations.md#turning-host-administration-on-or-off) if you want to enable it.

5. *(Optional)* Tick **Only for certain apps** and choose them, to lock the pass to those apps.
6. *(Only with several servers)* Choose which servers the pass covers: the main server (the default), all servers, or certain ones. "All" includes servers you add later. A pass locked to certain apps covers exactly one server. If you remove a server, passes stop covering it.
7. Click **Create key** and copy the generated `vpsmcp_...` token immediately — **for your security, it is shown only once.**

---

## 2. Paste Into Your AI Client

After creating a pass, the **Access keys** page shows copy-paste snippets with your exact server URL (`https://your-domain/mcp` or `https://your-machine.tailnet.ts.net/mcp`).

### Claude Code (CLI)

```bash
claude mcp add --transport http vpsagent https://vps.yourdomain.com/mcp \
  --header "Authorization: Bearer vpsmcp_YOUR_TOKEN_HERE"
```

### Cursor (`~/.cursor/mcp.json` or `.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "vpsagent": {
      "url": "https://vps.yourdomain.com/mcp",
      "headers": {
        "Authorization": "Bearer vpsmcp_YOUR_TOKEN_HERE"
      }
    }
  }
}
```

### OpenAI Codex (`~/.codex/config.toml`)

```toml
[mcp_servers.vpsagent]
url = "https://vps.yourdomain.com/mcp"
bearer_token_env_var = "VPSAGENT_MCP_TOKEN"
```

Then export `VPSAGENT_MCP_TOKEN="vpsmcp_YOUR_TOKEN_HERE"` in your shell profile.

### Generic Streamable HTTP MCP Client

- **Endpoint:** `POST https://vps.yourdomain.com/mcp`
- **Headers:**
  - `Authorization: Bearer vpsmcp_YOUR_TOKEN_HERE`
  - `Content-Type: application/json`
  - `Accept: application/json, text/event-stream`
- **Supported Protocol Versions:** `2025-11-25`, `2025-06-18`, `2025-03-26`

---

## 3. How the AI Deploy Workflow Works

When you ask your AI to deploy a GitHub repository, VPSAgent guides it through a safe, non-blocking pipeline:

```mermaid
sequenceDiagram
    actor You
    participant AI as Your AI Agent
    participant MCP as VPSAgent /mcp
    participant Bridge as Runtime Bridge
    participant App as Locked Apartment

    You->>AI: "Deploy my GitHub repo https://github.com/me/my-app"
    AI->>MCP: get_server_info()
    MCP-->>AI: CPU/RAM headroom, appsBaseDomain, pass scope
    AI->>MCP: inspect_git_repo(gitRepoUrl)
    MCP->>Bridge: Clone & inspect
    Bridge-->>MCP: Detected runtime (e.g. nextjs), port 3000, .env.example keys
    AI->>MCP: deploy_app(slug, name, sourceType="git", ...)
    alt Scope requires approval
        MCP-->>AI: status: "pending_approval", approvalId
        AI->>MCP: wait_for_approval(approvalId)
        You->>MCP: Click "Approve" in Dashboard
    end
    MCP-->>AI: status: "deploying", deploymentId
    AI->>MCP: get_deployment(deploymentId)
    Bridge->>App: Build non-root image, start container, probe HTTP, route Caddy HTTPS
    MCP-->>AI: status: "succeeded", live URL & envSettingsUrl
    AI-->>You: "Deployed! Visit https://my-app.apps.yourdomain.com"
```

> **Security Tip for Secrets:** Never paste database passwords, API keys, or GitHub tokens into your AI chat. When an app needs `.env` values (detected from `.env.example`), VPSAgent gives your AI an encrypted dashboard link (`envSettingsUrl` or `githubSettingsUrl`) to share with you so you can enter secrets directly in your browser.

### Several servers

Your AI connects to your main server only, with one address and one pass. If the pass covers more servers, just name the server: *"Restart `blog` on London."* Your AI can call `list_servers` to see its servers and `find_room` to pick one for a new app. Approvals from every server wait in the main dashboard, and links your AI gives you open there with the right server selected.

---

## 4. Example Prompts to Try

- *"Check my VPS health and tell me which apps are currently running."*
- *"Inspect `https://github.com/vercel/next-learn` and tell me what runtime and env vars it needs."*
- *"Deploy my private repo `my-org/billing-api` with a Postgres companion database and attach `api.yourdomain.com`."*
- *"Show me the last 50 log lines for `billing-api` and check if its Locked Apartment security checks pass."*
- *"Which of my servers has room for a new app with a Postgres database?"*
- *"Restart `billing-api` and wait for my approval in the dashboard."*

---

## 5. Troubleshooting AI Connections

If your AI client cannot connect to `/mcp`, run **Check connection** on the **Access keys** page first, then check these common causes:

| Symptom | Likely Cause & Fix |
| :--- | :--- |
| **`401 Unauthorized`** | The token is missing, mistyped, expired, or revoked. Make sure the header is `Authorization: Bearer vpsmcp_...` (with the `Bearer ` prefix) and create a new key if needed. |
| **`403 Forbidden` on a tool call** | Either your Visitor Pass is **`read-only`**, locked to specific apps (`allowedSlugs`), or trying to run a host-admin tool while host administration is off. Check the pass scope under **Access keys**. |
| **TLS / HTTPS error or refused connection** | VPSAgent requires `https://` for remote `/mcp` requests. Finish **Settings → Web address** (Custom Domain or Tailscale) and verify ports `80` and `443` are open if using a custom domain. |
| **Tailscale URL cannot be reached** | Make sure both your laptop (running the AI client) and the VPS are signed in to the same Tailscale network, and that `tailscale funnel` is not occupying port `443`. |
| **AI says "waiting for approval"** | Your pass uses **Ask first** (`approval-required`) or tried a protected action like `delete_app`. Open **Approvals** in the dashboard to review and click **Approve** or **Reject**. |

---

**Next:** [Complete MCP Tools & Resources Reference →](05-mcp-reference.md)
