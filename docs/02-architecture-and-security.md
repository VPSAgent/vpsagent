# How It Works & Security Model

VPSAgent is built around one core promise: **let your AI agent deploy and manage real apps on your VPS without ever giving it root SSH keys or raw Docker access.**

---

## 1. The Apartment Building Analogy

Think of your server like an apartment building:

| Real-World Concept | What It Is in VPSAgent |
| :--- | :--- |
| **The Building** | Your VPS (Ubuntu LTS or Debian). |
| **Locked Apartments** | Each app runs in its own isolated Docker container (`vpsagent-app-<slug>`) with strict resource caps, no root capabilities, and its own private network. |
| **The Front Desk** | `vpsagent-core` — serves the React web dashboard, Control API, and the Remote MCP doorway (`POST /mcp`). |
| **The Trusted Handyman** | `vpsagent-runtime` (`runtime-bridge.py`) — a small host service that only accepts an allowlist of safe actions over a permissioned Unix socket. |
| **Visitor Passes** | Scoped AI bearer tokens, called **access keys** in the dashboard (`vpsmcp_...`) that control whether an AI can only look, must ask you first, or can deploy automatically. |

---

## 2. System Architecture

`vpsagent-core` **never mounts `/var/run/docker.sock`** and **never mounts `/var/lib/vpsagent/.env`**. All Docker, Caddy, and host operations pass through the host `vpsagent-runtime` daemon (`runtime-bridge.py`) over a Unix socket (`runtime.sock`) authenticated with `VPSAGENT_RUNTIME_TOKEN`.

**Important boundary (what happens if `vpsagent-core` is compromised):**
AI Visitor Pass scopes (`read-only`, `approval-required`, etc.) and the approval queue are enforced inside `vpsagent-core` to constrain *external AI agents*. If an attacker compromised the `vpsagent-core` container itself, they would hold `runtime.sock` and `VPSAGENT_RUNTIME_TOKEN`. To limit that blast radius, **host administration is turned OFF by default inside the host `vpsagent-runtime` service** (`VPSAGENT_ENABLE_HOST_ADMIN=false` in `/var/lib/vpsagent/.env`, which `vpsagent-core` cannot read or edit) and can only be turned on from the server itself over SSH.

With host administration off (the default):
- **Blocked by the host Runtime Bridge:** running host shell commands (`/v1/host/exec`), writing or deleting host files (`/v1/host/files/write`, `/v1/host/files/delete`), changing systemd services (`/v1/host/services/manage` for anything other than `status`), and pruning host Docker resources (`/v1/host/docker/cleanup`). `vpsagent-core` also has no route or mount that can flip `VPSAGENT_ENABLE_HOST_ADMIN` or edit `/etc/systemd/system/vpsagent-runtime.service`.
- **What a compromised `vpsagent-core` CAN still do:** use the remaining Runtime Bridge routes to build, start, stop, remove, roll back, and run commands inside Locked Apartment app containers (still subject to the bridge's Compose validator — no Docker socket, `cap_drop: ALL`, `no-new-privileges`, no arbitrary host bind mounts); change Caddy web routes for apps and the dashboard; read non-secret files in allowed host directories (`/var/lib/vpsagent/apps`, `/srv`, `/opt/apps`, `/tmp/vpsagent-work` — `.env`, keys, and DB files stay blocked) and view host metrics/service status; start a VPSAgent self-update from the configured release/Git source; download app/core backups (which exclude `.env` files); manage Tailscale connection/Serve routing; and read or modify the SQLite registry, app data, and encrypted app secrets inside its own mounted volumes (`./data`, `./config`, `./apps`).

```mermaid
flowchart TB
    subgraph External["External Clients"]
        Browser["You (Web Browser)"]
        AI["Your AI Agent<br/>(Claude Code, Cursor, Codex)"]
    end

    subgraph Edge["HTTPS Termination"]
        Caddy["Caddy 2 (vpsagent-caddy)<br/>Auto Let's Encrypt TLS (80/443)"]
        TS["Tailscale Serve (Optional)<br/>Private *.ts.net HTTPS"]
    end

    subgraph Core["vpsagent-core Container (Zero Docker Socket)"]
        Web["React Dashboard"]
        API["Hono Control API"]
        MCP["Remote MCP Gateway (POST /mcp)"]
        DB[("SQLite WAL<br/>registry.db + AES-256-GCM Secrets")]
    end

    subgraph Host["Your Server (Ubuntu or Debian)"]
        Sock{{"Unix Socket<br/>/var/lib/vpsagent/run/runtime.sock"}}
        Bridge["vpsagent-runtime.service<br/>(runtime-bridge.py Allowlist)"]
        subgraph Apt1["Locked Apartment: app-1"]
            C1["App Container<br/>cap_drop: ALL, CPU/RAM caps"]
            PG1["Optional Postgres / Redis"]
        end
        subgraph Apt2["Locked Apartment: app-2"]
            C2["App Container"]
        end
    end

    Browser -->|HTTPS| Caddy
    Browser -.->|Private HTTPS| TS
    AI -->|HTTPS + vpsmcp_ Token| Caddy
    AI -.->|Private HTTPS + Token| TS
    Caddy --> Web
    Caddy --> API
    Caddy --> MCP
    TS --> Web
    TS --> MCP
    API <--> DB
    MCP <--> DB
    API -->|Bearer Runtime Token| Sock
    MCP -->|Bearer Runtime Token| Sock
    Sock --> Bridge
    Bridge -->|Docker Compose v2| Apt1
    Bridge -->|Docker Compose v2| Apt2
    Bridge -->|Writes route files| Caddy
```

### Watching Agent Screens

The private screens of agents in a T3 Code app can show and do anything the agent can. So [watching and using them](03-dashboard-guide.md#agent-screens) is only for the signed-in owner, never for an AI pass.

- **No open port.** A screen is a private socket file inside the app's container. The picture takes this way: your browser → the dashboard's HTTPS address → `vpsagent-core` → Runtime Bridge → one fixed program inside the app's own container.
- **Watch only is enforced on the server.** `vpsagent-core` reads every message from the browser and throws away mouse and keyboard input until you take control. A changed web page cannot get around that. The clipboard and changes of the screen size never pass, and anything unknown ends the connection.
- **The right screen, or none.** Each screen has a random id that is never used again. When an agent's session ends, its id leads nowhere, also if the next agent gets the same place.
- **It ends with your access.** Your sign-in is checked again every 10 seconds. Signing out, changing the password, deleting the app or disconnecting a managed server ends open views.
- **Other websites cannot use your sign-in.** The connection is refused unless it comes from the dashboard's own page over HTTPS.
- **Taking and giving back control** is noted in the activity list. What you type is not.
- **Managed servers** still accept no connections. The main server asks over the signed relay, and the managed server calls back with a ticket that works once. It enforces watch only itself. The picture is protected by HTTPS on this way, but not signed piece by piece.

---

## 3. "Locked Apartment" Container Isolation

Every app deployed through VPSAgent (whether from a Docker image or a GitHub repository) gets a generated `docker-compose.yml` from `packages/shared/src/compose.ts` with these mandatory guardrails:

| Guardrail | Setting | Why It Matters |
| :--- | :--- | :--- |
| **No Linux root capabilities** | `cap_drop: [ALL]` | Prevents privilege escalation inside the container. |
| **No new privileges** | `no-new-privileges:true` | Blocks `setuid` binaries or capability elevation. |
| **Zero Docker socket** | Never mounted | Apps cannot inspect, start, or escape into other containers. |
| **Isolated bridge network** | `vpsagent-<slug>_app_net` | Apps cannot talk to other apps' internal networks or databases. |
| **CPU & memory caps** | Default `0.5` CPU, `512 MB` RAM | One runaway app cannot crash your entire $5 VPS. |
| **Non-root auto-builds** | `USER appuser` (`uid 10001`) | Auto-generated Dockerfiles for Node, Python, Next.js, Vite, and Static sites run as an unprivileged user. |
| **Persistent app storage** | `/var/lib/vpsagent/apps/<slug>/data` → `/app/data` | App data survives rebuilds without touching the rest of the host. |
| **Private companion DBs** | Postgres 16 / Redis 7 on `app_net` | Databases are never exposed to the public internet and get auto-generated random passwords. |
| **Opt-in NVIDIA GPU** | Off by default (`runtime: nvidia`, `compute,utility,video`) | Only the main `app` container gets the host GPU when explicitly enabled, while keeping `cap_drop: [ALL]`, `no-new-privileges:true`, and the app's configured non-root user (auto-builds, templates, and images configured with `runAsUser`). Companion databases never receive GPU access. When Docker's default runtime is `nvidia`, apps with GPU off receive `NVIDIA_VISIBLE_DEVICES=void` so images cannot silently grab the GPU, and apps cannot set `NVIDIA_VISIBLE_DEVICES` or `NVIDIA_DRIVER_CAPABILITIES` in `.env`. |

---

## 4. AI Visitor Passes & Approval Flow

Every AI key you create is a **Visitor Pass** with one of five permission levels, plus an optional list of **allowed app slugs** (`allowedSlugs`) so you can restrict an AI to specific apps only.

**Host administration is OFF by default** on the server (`VPSAGENT_ENABLE_HOST_ADMIN=false`). While it is off, all seven host-admin actions (`run_host_command`, `write_file`, `delete_file`, non-status `manage_service`, `docker_cleanup`, `restart_vps`, and `shutdown_vps`) are refused by both the gateway and the host Runtime Bridge (never queued for approval), and creating new `host-admin` passes is disabled. Existing `host-admin` passes keep working for isolated app actions. Read-only host tools (`list_files`, `read_file`, `list_services`, and `manage_service` with `action: "status"`) continue working within pass boundaries. See [Operations Guide → Host Administration Switch](06-api-and-operations.md#turning-host-administration-on-or-off) to enable it over SSH.

| Visitor Pass Level | Read / Inspect (Apps Root) | Read Host Folders (`/srv`, `/opt/apps`, `/tmp/vpsagent-work`) | App Deploy / Restart / Env / Domain | Delete App | Host Admin (`run_host_command`, `write_file`, `delete_file`, non-status `manage_service`, `docker_cleanup`, `restart_vps`, `shutdown_vps`) |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`read-only`** | Allowed | Blocked | Blocked | Blocked | Blocked |
| **`approval-required`** *(Safest way to start)* | Allowed | Blocked | Queued for 1-click Approval | Queued for 1-click Approval | Blocked while host admin is off; queued for Approval when enabled |
| **`safe-auto-deploy`** | Allowed | Blocked | Runs immediately | Queued for 1-click Approval | Blocked while host admin is off; queued for Approval when enabled |
| **`auto-approve`** | Allowed | Allowed | Runs immediately | Runs immediately | Blocked while host admin is off; queued for Approval when enabled |
| **`host-admin`** *(Only creatable when host admin is enabled)* | Allowed | Allowed | Runs immediately | Runs immediately | Blocked while host admin is off; runs immediately when enabled |

**App-Locked Passes (`allowedSlugs` non-empty):**
- Denied **all** host-level tools (`run_host_command`, `write_file`, `delete_file`, `manage_service`, `docker_cleanup`, `restart_vps`, `shutdown_vps`, and `list_services`), even if created with `host-admin` scope.
- `read_file` and `list_files` are restricted strictly to the allowed apps' own directories (enforced with symlink-resolving `realpath` checks in the Host Runtime Bridge).
- `get_audit_history`, `list_approvals`, `list_apps`, `list_deployments`, `get_host_health`, `get_server_info`, and all three MCP resources (`vpsagent://apps/list`, `vpsagent://audit/recent`, `vpsagent://server/overview`) only return records and counts belonging to the pass's allowed apps (excluding global host events, other apps, and private owner setup details).

### Scheduled Tasks

A scheduled task is a command that runs inside one app at set times, without anyone watching. So it has its own rules.

**Where it runs.** Only inside the app's own running container, as the app's own user, with the app's own limits. The Runtime Bridge has one fixed action for it (`/v1/apps/exec-task`). There is no crontab, no command on the server itself and no extra container. When the time limit is reached, the command is stopped. When it ends, anything it left running in the background inside the app is stopped too.

**What an AI may do:**

| Visitor Pass Level | Add or change a task | Run now or delete |
| :--- | :---: | :---: |
| **`read-only`** | Blocked | Blocked |
| **`approval-required`** | Queued for 1-click Approval | Queued for 1-click Approval |
| **`safe-auto-deploy`** | Queued for 1-click Approval | Runs immediately |
| **`auto-approve`**, **`host-admin`** | Runs immediately | Runs immediately |

This is stricter than a single command: `safe-auto-deploy` may run `exec_in_app` by itself, but may not make a command repeat without you.

- **You approve the whole task.** The request shows the exact command, the schedule with its next run, the time limit and, for a change, the command it replaces. Command and schedule are sealed together with a SHA-256 checksum. What you approve is what is saved.
- **No change without the same check.** Changing a task follows the same rules as adding one, also when you approved it before. So with `approval-required` and `safe-auto-deploy`, every change is a new request. If `auto-approve` or `host-admin` changes a task you approved, it counts as not checked by you again, and its page says so.
- **Nothing outdated is approved.** If the task was changed after the request was made, approving it does nothing and says so.
- **App-locked passes** only see and change the tasks of their own apps.

**When you revoke a pass,** its tasks are handled by one rule: *what you have seen stays, what you have not seen stops.*

- Tasks the pass saved **without asking you** (`auto-approve`, `host-admin`) are switched off at once. They are not deleted. The task and **Activity** say why.
- Tasks you approved, saved yourself, or marked with **I checked it, keep it** go on.
- A pass that only runs out does not switch off its tasks. They stay marked as not checked by you, and you can switch them off under **Tasks**.
- On a managed server this happens when the main server tells it that the pass is gone. If that server is out of reach, it happens once it is connected again.

**What is stored.** Commands are encrypted, like app secrets. Output is scrubbed before it is saved: first by the Runtime Bridge, then again for the values of the app's own secret variables. Only the last 4,000 characters are kept. An AI sees commands and output with secrets removed. Even so, do not write passwords into a command: put them under **Variables** and use them from there.

```mermaid
flowchart TD
    Req["AI calls an MCP Tool"] --> Auth{"Valid vpsmcp_ Token<br/>& Allowed App Slug?"}
    Auth -- No --> Deny["401 / 403 Rejected"]
    Auth -- Yes --> Type{"Is it a Read-Only tool?"}
    Type -- Yes --> RunNow["Runs immediately<br/>(secrets redacted)"]
    Type -- No --> Scope{"Check Visitor Pass Scope"}
    Scope -- "read-only" --> Block["Blocked: read-only pass"]
    Scope -- "approval-required<br/>(or action requires approval)" --> Queue["Queued on the Approvals page<br/>AI can poll wait_for_approval"]
    Queue --> Human{"You click Approve or Reject"}
    Human -- Approve --> Exec["Executes via Runtime Bridge<br/>& logs Audit Event"]
    Human -- Reject --> Stop["Cancelled & logged"]
    Scope -- "Allowed immediately<br/>for this scope" --> Exec
```

---

## 5. Secret Protection & Safety Guards

VPSAgent enforces multiple layers of secret hygiene (`packages/shared/src/safety.ts`):

1. **At-Rest Encryption:** App environment secrets, the commands of scheduled tasks and saved GitHub personal access tokens are encrypted with **AES-256-GCM** using `VPSAGENT_ENCRYPTION_SECRET` before being written to SQLite.
2. **Automatic Log & Output Redaction:** All container logs, build logs, host command output, MCP replies, and audit summaries are scrubbed for:
   - `Bearer` / `Basic` authorization headers
   - Known token prefixes (`vpsmcp_`, `ghp_`, `github_pat_`, `sk-`, `sk-ant-`, `xoxb-`, `AIza...`, `tskey-`, etc.)
   - PEM private keys (`-----BEGIN ... PRIVATE KEY-----`)
   - Embedded URL credentials (`https://user:pass@...`)
   - Key/value secrets (`PASSWORD=...`, `SECRET=...`, `API_KEY=...`)
   - Password hashes (bcrypt)
3. **Protected Host Files:** `read_file` and `write_file` block reading or modifying `.env`, `.env.*`, SSH keys, TLS private keys, everything in `/var/lib/vpsagent/caddy/`, and `/var/lib/vpsagent/.env` or `registry.db`.
4. **Forbidden App Env Keys:** Apps cannot override `VPSAGENT_*`, `VPS_OS_*`, `DOCKER_*`, `LD_*`, `PATH`, `HOME`, `HOSTALIASES`, `IFS`, `ENV`, or `BASH_ENV`.
5. **SSRF & Path Traversal Prevention:** All app slugs (`2–48` lowercase alphanumeric + hyphens), domain names, Git branches, and container paths are strictly validated. Cloud metadata IPs (`169.254.169.254`, `100.100.100.200`, `metadata.google.internal`) and private/loopback IPs are blocked for external probes.
6. **Remote MCP Transport Security:** `POST /mcp` requires `https://` (or `X-Forwarded-Proto: https`) for all non-loopback requests and validates the `Host` / `Origin` headers against your configured domain or Tailscale domain.

### A Password on an App

You can ask visitors for a user name and a password before they see anything of an app (see [Dashboard Guide](03-dashboard-guide.md#a-password-for-visitors)). Caddy, the web server in front of all apps, does the asking.

**Where the password is.** It is not kept. The server only stores a bcrypt hash: a scrambled form that can confirm the password but does not reveal it. The hash stays on that server, in files that only root and the web server can open. It is never sent to the dashboard, an AI, another server or a log, and it is not in any download backup.

**An app with a password never becomes public by accident:**

- The host Runtime Bridge adds the password to every address it switches on, also after a rebuild, a rollback, or a change of port or address, and also when an older dashboard asks.
- If the bridge cannot confirm the password, the address is switched off and you get a message.
- An outdated bridge refuses to publish such an app.
- If a change fails halfway, the settings from before come back.
- Previews always get the password of their main app.
- If the server lost the password, for example after a restore, the app is not published again until you set a new one or turn the password off.
- If an app is deleted and created again with the same short ID, the password is still on. Only you can end that: turn the password off, or delete the app together with its files in the dashboard.

**What an AI can do.** It sees that the password is on, but no tool can set, change or remove it. Exception: a `host-admin` pass has full control of the server while host administration is on, so it could change the files of the web server.

**Limits you should know:**

- **Guessing is not slowed down.** That is why the password needs at least 12 characters and easy ones are refused.
- **Only people with a browser get in.** Webhooks (messages from other websites), phone apps and other programs are locked out.
- **The `Authorization` header is removed** before a visit reaches the app, so the app never sees the password. An app that uses this header for its own sign-in does not work with a password in front.
- Addresses that only forward do not ask. The main address does.
- A service in front of your server, such as Cloudflare, can still show pages it saved before you turned the password on. Empty its cache once.
- VPSAgent versions from before this feature do not know the password. If you go back to one, remove the app's address first.

### Sleeping Apps

An app that [sleeps when nobody visits](03-dashboard-guide.md#sleeping-apps) can be started by a visit from the internet. This is how that stays small and safe:

- **A visit can wake that one app and nothing else.** Caddy, the web server in front of all apps, asks VPSAgent's "wake door" on port 3004. The app's name is fixed in Caddy's own settings, so a visitor cannot choose it. The door only knows this one question. It is not published on the server, and apps cannot reach it because they are on other networks.
- **Only a sleeping app wakes.** An app that you stopped, that crashed or that is being built stays as it is.
- **The password comes first.** Without the right [password for visitors](#a-password-on-an-app) nothing wakes. The password and cookies are not sent to the wake door.
- **Many visits cause one start.** At most 50 requests per app and 200 in all wait at the same time. After a failed start VPSAgent waits a minute before the next try.
- **Enough memory comes first.** VPSAgent remembers how much the app used and checks that this much is free.
- **Little is written down.** For apps that may sleep, Caddy notes the time, size, duration and result of each request. It does not note the page, the visitor's address, cookies or user name. The notes stay in Caddy's own storage (at most about 2 MB per app) and are deleted with the app.
- **No Docker access.** Starting and stopping goes through the host Runtime Bridge, as always.

Overload protection keeps room for the largest sleeping app only, not for all of them. That is what makes more apps fit. The price: if many wake at once, some may have to wait for free memory.

### Checking Web Addresses

The dashboard says for each address of an app whether visitors get through. The server looks the name up and opens the address over HTTPS, like a visitor. Then it looks for a random mark that only its own web server adds for this app. So a parked domain does not count as working, even with a valid certificate, and a site behind Cloudflare does. When the server cannot tell, it says so.

- Only addresses saved on that app are visited. The request cannot name one.
- Private and internal IP addresses are never contacted, and forwarding is not followed.
- One check runs at a time and stops after 20 seconds.

---

## 6. Several Servers

You can manage several servers from one dashboard. It has one approvals list and one address for your AI. The **main server** holds the dashboard, your password, the access keys and the alert settings. Each **managed server** runs its own apps through its own Runtime Bridge.

```mermaid
flowchart LR
    You["You"] -->|HTTPS| Main
    AI["Your AI"] -->|"HTTPS + Visitor Pass"| Main
    subgraph Main["Main server"]
        UI["Dashboard, approvals,<br/>passes, alerts"]
    end
    subgraph Managed["Managed server"]
        Core["vpsagent-core"] --> Bridge["Runtime Bridge"] --> Apps["Locked Apartments"]
    end
    Core -->|"signed HTTPS, outbound only"| Main
    Visitors["App visitors"] -->|HTTPS| Apps
```

### The trade-off

**Whoever controls the main server controls the apps on all your servers.** They can change, delete or read the data of those apps, and approve AI requests. In return you have one login and one list instead of one per server.

So protect the main server first: turn on two-step login, keep it updated, and use private Tailscale access if you can. If you do not want this for a server, do not connect it, or switch it to **watch only** in its own dashboard.

### What stays protected

- A managed server cannot control the main server or any other server. If it is hacked, it can still lie about itself.
- Servers connect **outward** to the main server. A managed server opens no port for management.
- Every message is signed with a key made for that one connection. Old or copied messages are refused.
- A new server only joins after you compare a code on both sides. The join command alone is not enough.
- If a server is copied and both copies report, the connection is blocked.
- Host administration stays off on each server until you turn it on there over SSH. If you do turn it on, the main server can use it too.

### What cannot be done from the main server

These only work on the managed server itself:

- changing its own password, two-step login or connection to the main server
- making access keys that belong to it
- turning host administration on
- changing its dashboard address or Tailscale connection
- downloading `.tar.gz` backups (not supported through the connection yet)

The managed server checks a fixed list of allowed actions and refuses everything else.

### Confirming important actions

For sensitive actions, such as adding or disconnecting a server, you enter your main server's password again (and 2FA code). The password never travels to a managed server. That server only learns that you confirmed.

### Requests and AI passes

An approval request is stored on the server that will run it. What you approve is exactly what runs there. A pass covers only the main server unless you choose more. When you revoke a pass, the main server refuses it at once for every server.

### If a server is down

- **Main server down:** apps, automatic restarts, scheduled tasks and backups on the others go on. You cannot change or approve anything from the main dashboard until it is back.
- **Managed server down:** you see its last known data. Nothing is moved, queued or repeated.
- **Main server lost for good:** the connection keys are not part of any backup. Set up a new main server and add the other servers again. Use [emergency access](01-getting-started.md#emergency-access) meanwhile.

Technical details are in the [multi-server design](07-multi-vps-design.md).

---

## 7. Encrypted Backup Format (`VPB3` & Legacy `VPB2`)

Recovery points uploaded to S3-compatible storage are encrypted before leaving the server using Node's built-in `node:crypto` (AES-256-GCM) with the owner's backup encryption key:

- **Chunked format (`VPB3`, current):** Used whenever the host Runtime Bridge supports streaming big backups (up to 50 GB per app). Streams directly from the Runtime Bridge through gzip compression and chunked AES-256-GCM into S3 multipart uploads (8 MiB parts, `Content-MD5` + AWS SigV4 per part) with fixed low memory and zero temporary disk files.
  - **Header (20 bytes):** 4-byte ASCII magic `"VPB3"`, 4-byte big-endian chunk size (default 1 MiB), 12-byte random base nonce.
  - **Chunk frames (index `i = 0, 1, 2, ...`):** 4-byte big-endian plaintext length, 1-byte flags (`0x00` more chunks, `0x01` final chunk), ciphertext, and 16-byte GCM authentication tag.
  - **Per-chunk IV:** `baseNonce XOR (0x00000000 || uint64_be(i))`.
  - **Per-chunk AAD:** `header || uint64_be(i) || flags || utf8("vpsagent-recovery-v3:<slug>:<id>")`.
  - Any removed, reordered, duplicated, truncated, appended, or cross-app/cross-point swapped chunk fails authentication immediately.
- **Legacy single-envelope format (`VPB2`):** Used by older Runtime Bridges (up to 100 MB per app): `[4B "VPB2"][12B IV][ciphertext...][16B GCM tag]` with AAD `"vpsagent-recovery-v1:<slug>:<id>"`. Existing `VPB2` recovery points remain verifiable and restorable automatically.
- **Interrupted multipart cleanup:** In-flight S3 multipart upload IDs are recorded in SQLite (`backup_multipart_uploads`) and aborted on failure, cancellation, or next startup after a crash or restart.

---

**Next:** [Dashboard User Guide →](03-dashboard-guide.md)
