# Complete MCP Tools & Resources Reference

VPSAgent exposes **50 MCP tools** and **4 MCP resources** over Streamable HTTP at `POST /mcp`. Every tool respects your Visitor Pass scope (`read-only`, `approval-required`, `safe-auto-deploy`, `auto-approve`, `host-admin`), its optional `allowedSlugs` restriction, and the servers it covers.

48 tools work on one server. The other two, `list_servers` and `find_room`, appear only for passes that cover something other than the main server alone (see [Working with several servers](#6-working-with-several-servers)).

---

## 1. MCP Resources (Read-Only Context)

| Resource URI | Name | Description |
| :--- | :--- | :--- |
| `vpsagent://server/overview` | Server Overview | Live VPS CPU, memory, disk space, uptime, `hostAdminEnabled`, domain/HTTPS status, and running app / pending approval counts (all counts and setup details are scoped to `allowedSlugs` for app-locked passes). |
| `vpsagent://server/performance` | Server Performance & Telemetry | CPU breakdown, swap, stalls, disk and network activity, use per container, top processes, and plain-English findings for the last hour. |
| `vpsagent://apps/list` | Managed Apps | Live list of apps managed by VPSAgent (filtered to `allowedSlugs` for app-locked passes). |
| `vpsagent://audit/recent` | Recent Activity History | Latest 30 audit events recorded on the VPS (filtered to `allowedSlugs` for app-locked passes, excluding global host events and other apps). |

Resources always describe the main server. A pass that does not cover it sees none; use the tools instead.

---

## 2. Read-Only Inspection Tools (22 Tools)

All 22 tools below are available to **every** Visitor Pass scope, including `read-only` (subject to `allowedSlugs` restrictions where noted).

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `get_server_info` | VPSAgent version (`server.vpsagentVersion`), server capabilities, CPU/RAM/disk headroom, NVIDIA GPU availability (`server.gpuAvailable`, `server.gpu`), `appsBaseDomain`, dashboard URL, `hostAdminEnabled`, `githubConnected`, and your pass permissions (`canRunHostAdminActions`, `allowedSlugs`). | *(none)* |
| `diagnose` | Check-up of the server, or of one app with `slug`: health, pressure and recent deployments, with severity, reason and next steps. App-locked passes must name an allowed app. | `slug?: string` |
| `get_host_health` | Live server CPU, memory, uptime, disk space, and running app counts. | *(none)* |
| `get_host_performance` | Detailed live performance report: CPU breakdown, memory and swap, stalls, disk and network speed, use per container, top processes, and what is slowing the server down. | `range?: "15m" \| "1h" \| "6h" \| "24h"` (default `"1h"`) |
| `get_telemetry_history` | Saved performance samples over time with min/avg/p95/max, for slowdowns that come and go. | `range?: "15m" \| "1h" \| "6h" \| "24h"` (default `"1h"`), `maxPoints?: integer` (`10..120`, default `60`) |
| `get_vps_restart_status` | Whether the latest server restart or shutdown (`kind`) finished with a new start, and which apps came back. Never retries either one. | *(none)* |
| `get_setup_status` | Configured domain, HTTPS/TLS certificate status, and Tailscale status. | `recheckTls?: boolean` (default `false`) |
| `list_github_repos` | List public and private GitHub repos accessible via saved GitHub tokens (never exposes raw tokens). | `query?: string`, `credentialId?: string`, `limit?: integer` (`1..100`, default `30`) |
| `inspect_git_repo` | Inspect a public/private GitHub repo before deploying: detects `Dockerfile` or auto-build runtime (`nextjs`, `vite-static`, `node`, `python`, `go`, `rust`, `php`, `ruby`, `bun`, `deno`, `static`), suggested port, slug, DB hints, preview domain, and `.env.example` key names. When it cannot tell how to start the project, `detectedRuntime` is `"unknown"` and `buildPlanSummary` says what to add. | `gitRepoUrl: string` *(required)*, `gitBranch?: string`, `gitCredentialId?: string`, `dockerfilePath?: string` |
| `list_apps` | List managed apps (filtered by `allowedSlugs`) with live status, commit SHA, and detected runtime. Status `asleep` means nothing is wrong: the next visit wakes the app. | *(none)* |
| `get_deployment` | Check live progress, phase, commit SHA, detected runtime, redacted build logs, live URL, and `envSettingsUrl` for a deployment. | `deploymentId: string` *(required)* |
| `list_deployments` | List recent deployments and build statuses. | `slug?: string`, `limit?: integer` (`1..50`, default `10`) |
| `get_app_logs` | Read recent container logs for an app (automatically secret-scrubbed and byte-budgeted). To get only new lines, pass `since: "start"` first and then the `cursor` of the last answer; `skipped` means that lines are missing in between. | `slug: string` *(required)*, `tail?: integer` (`1..500`, default `100`), `since?: string` |
| `inspect_app` | Inspect live container health, Locked Apartment security compliance, masked env variable names, missing `.env.example` keys, and `envSettingsUrl`. `app.passwordProtected` means visitors need a password; only the owner can change that, in the dashboard. With `checkAddresses`, `addressCheck` says for each saved domain whether visitors get through: `working`, `not_pointing`, `tls_failed`, `unprotected` or `unknown`, with a reason and a message. | `slug: string` *(required)*, `probeHttp?: boolean` (default `false`), `probePath?: string` (default `"/"`), `checkAddresses?: boolean` (default `false`, takes up to 20 seconds) |
| `list_previews` | List active temporary branch previews with their links and expiry times. | `parentSlug?: string` |
| `list_app_tasks` | List the [scheduled tasks](#scheduled-tasks-3-tools) of an app with their next run and last result. With `taskId`: one task with its history and the last part of each run's output. | `slug: string` *(required)*, `taskId?: string` |
| `list_approvals` | List pending and recent approval requests in the dashboard queue. | `status?: "pending" \| "approved" \| "rejected" \| "executed" \| "failed"` |
| `wait_for_approval` | Wait up to 60s for a queued human approval request to be decided and executed. | `approvalId: string` *(required)*, `timeoutSeconds?: integer` (`1..60`, default `30`) |
| `get_audit_history` | Search and read recent activity and audit history (app-locked passes only see events for their `allowedSlugs` and cannot query other apps or global events). | `query?: string`, `targetSlug?: string`, `limit?: integer` (`1..200`, default `50`) |
| `list_files` | List files and folders inside allowed directories on the VPS host (app-locked passes are restricted to their own app folders; unlocked `read-only` / `approval-required` / `safe-auto-deploy` passes are restricted to the apps root; `/srv`, `/opt/apps`, and `/tmp/vpsagent-work` require `auto-approve` or `host-admin`; enforced with `realpath` symlink checks in the Runtime Bridge). | `path: string` *(required)*, `showHidden?: boolean` (default `false`), `maxEntries?: integer` (`1..500`, default `200`) |
| `read_file` | Read a text file inside allowed directories on the VPS host (`.env`, private keys, and DB files are blocked; embedded secrets are redacted; same app-lock and scope directory rules as `list_files`, enforced with `realpath` symlink checks). | `path: string` *(required)*, `startLine?: integer` (default `1`), `endLine?: integer`, `maxBytes?: integer` (`256..131072`, default `65536`) |
| `list_services` | List systemd background services on the VPS host (blocked for app-locked passes). | `filter?: string`, `state?: "all" \| "running" \| "failed"` (default `"all"`), `limit?: integer` (`1..300`, default `100`) |



---

## 3. App Lifecycle & Configuration Tools (12 Tools)

Blocked for `read-only`. Queued for approval under `approval-required`. Run immediately under `safe-auto-deploy` (except `delete_app`), `auto-approve`, and `host-admin`. The three tools for [scheduled tasks](#scheduled-tasks-3-tools) are listed below with their own rules.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `deploy_app` | Deploy a Docker image or public/private GitHub repo (with a `Dockerfile` or auto-detected Next.js, Vite, Node.js, Python, Go, Rust, PHP, Ruby, Bun, Deno, or static HTML) into a Locked Apartment. Long builds continue in the background and return `deploymentId`. With a `template` only `slug` is needed (see [Built-in templates](#built-in-templates)); deploying it again updates the app. | `template?: "t3-code" \| "uptime-kuma" \| "vaultwarden" \| "miniflux" \| "actual-budget" \| "trilium"`, `allowMajorUpdate?: boolean` (only for a big version step of a ready-made app, after asking the owner), `slug: string` *(required)*, `name: string` *(required unless `template`)*, `sourceType: "image" \| "git"` *(required unless `template`)*, `image?: string`, `gitRepoUrl?: string`, `gitBranch?: string`, `gitCredentialId?: string`, `dockerfilePath?: string` (default `"auto"`), `domain?: string \| null`, `noDomain?: boolean`, `internalPort?: integer`, `probeHttp?: boolean` (default `true`), `probePath?: string` (default `"/"`), `cpuLimit?: string` (default `"0.5"`), `memoryLimitMb?: integer` (default `512`), `companions?: Array<{ type: "postgres" \| "redis", version?: string, envKey?: string }>`, `envVars?: Record<string, string>`, `runAsUser?: string` (numeric non-root `"uid"` or `"uid:gid"`), `dataMountTarget?: string` (`"/app/data"` default, `"/data"`, or `"/home/<name>"` with `runAsUser`), `mountWorkspace?: boolean` (keeps `./workspace` at `/workspace`), `pidsLimit?: integer` (`64..4096`, default `512`), `shmSizeMb?: integer` (`16..1024`, default Docker's 64), `gpu?: boolean` (default `false`; requires a host NVIDIA GPU and NVIDIA Container Toolkit — enables CUDA, `nvidia-smi`, and NVENC video encoding) |
| `rebuild_app` | Rebuild and restart an existing app (re-cloning Git if applicable). Returns `deploymentId` if build runs in background. | `slug: string` *(required)* |
| `rollback_app` | Roll back an app to its previous working build/image and verify startup health. | `slug: string` *(required)* |
| `update_app_settings` | Update an existing app's display name, CPU/RAM limits, internal port, health check path, Git branch, Dockerfile path, image, NVIDIA GPU access (`gpu`), or Postgres/Redis companions without losing data or secrets. `sleepAfterHours` lets the app [sleep](03-dashboard-guide.md#sleeping-apps) after that many hours without visitors and wake on the next visit; not for apps that work without visitors. | `slug: string` *(required)*, `name?: string`, `cpuLimit?: string`, `memoryLimitMb?: integer`, `internalPort?: integer`, `probeHttp?: boolean`, `probePath?: string`, `image?: string`, `gitBranch?: string \| null`, `dockerfilePath?: string`, `gitCredentialId?: string \| null`, `companions?: Array<{ type: "postgres" \| "redis", version?: string, envKey?: string }>`, `pidsLimit?: integer \| null`, `shmSizeMb?: integer \| null` (`null` resets to the default), `gpu?: boolean` (turn NVIDIA GPU access on or off; fails clearly on servers without a usable GPU or toolkit), `sleepAfterHours?: 1 \| 6 \| 24 \| 72 \| 168 \| null` (`null`: never sleep) |
| `update_app_env` | Set or remove encrypted environment variables for an app and re-apply its `.env` file. | `slug: string` *(required)*, `vars?: Array<{ key: string, value: string, isSecret?: boolean }>`, `deleteKeys?: string[]` |
| `request_app_env` | Prepare a checklist of variable names in the dashboard and return its link, so the owner enters the values without showing them in chat. Changes nothing in the app, so it never waits for approval. | `slug: string` *(required)*, `keys: Array<{ key: string, description?: string, isSecret?: boolean, required?: boolean }>` *(required)*, `note?: string`, `rebuildAfterSave?: boolean` |
| `set_app_domain` | Connect public HTTPS domains to an app: one main domain and up to 10 extra ones that serve the app too, or forward to the main domain with `redirect: true` (e.g. `www`). `extraDomains` replaces the whole list; leave it out to keep the current ones. Pass `domain: null` to unroute them all. | `slug: string` *(required)*, `domain: string \| null` *(required)*, `extraDomains?: Array<{ domain: string, redirect?: boolean }>` (`redirect` default `false`) |
| `start_app` | Start a stopped app container, or wake a sleeping one. | `slug: string` *(required)* |
| `restart_app` | Restart an app container. | `slug: string` *(required)* |
| `stop_app` | Stop an app container. No visit wakes it afterwards, also if it was asleep. | `slug: string` *(required)* |
| `delete_app` | Stop and remove an app, its Caddy route, and optionally its files. **Requires approval** for `approval-required` and `safe-auto-deploy`. | `slug: string` *(required)*, `removeFiles?: boolean` (default `true`) |
| `exec_in_app` | Run a shell command inside a running app container or companion service (`postgres`, `redis`). Wakes the app if it sleeps. | `slug: string` *(required)*, `command: string` *(required)*, `service?: string` (default `"app"`), `timeoutSeconds?: integer` (`1..180`, default `30`) |

### Built-in templates

A template is a finished recipe for `deploy_app`, with the same Locked Apartment rules as any app: no root, no Docker socket, no host ports. T3 Code is built with the normal Git pipeline from VPSAgent's own public repository (`templates/t3-code/Dockerfile`). The others run their maker's own image, pinned to an exact version and its checksum.

| Template | What it runs | Defaults |
| :--- | :--- | :--- |
| `t3-code` | A full [T3 Code](https://github.com/pingdotgg/t3code) server: Ubuntu 24.04, Node 24, pnpm, Python + uv, gh, git, ripgrep, jq, tmux, ffmpeg, ImageMagick, SQLite, build tools, Chromium and fonts. Agents can open [private screens](#private-agent-screens) if the app has 6 GB of memory or more. Runs as non-root `dev` (uid 1000). | Private (no domain), 2 CPUs, 4 GB RAM, `pidsLimit` 2048, `shmSizeMb` 512, kept `/home/dev` and `/workspace` folders, 10-minute build window |
| `uptime-kuma` | [Uptime Kuma](https://uptime.kuma.pet) 2.5.13 (MIT): watches websites and apps, and warns when one goes down. | Private until the owner connects a web address, 0.5 CPU, 512 MB RAM, port 3001, user 1000 |
| `vaultwarden` | [Vaultwarden](https://github.com/dani-garcia/vaultwarden) 1.38.0 (AGPL-3.0): a password manager for the Bitwarden apps. Sign-up is off except for people the owner invites. | 0.5 CPU, 256 MB RAM, port 8080, user 1000 |
| `miniflux` | [Miniflux](https://miniflux.app) 2.3.6 (Apache-2.0): a news reader for RSS and Atom feeds. | 0.5 CPU, 256 MB RAM, port 8080, user 65534, plus Postgres 16 (256 MB) |
| `actual-budget` | [Actual Budget](https://actualbudget.org) 26.12.0 (MIT): a budgeting app that syncs between devices. | Private until the owner connects a web address, 0.5 CPU, 512 MB RAM, port 5006, user 1001 |
| `trilium` | [Trilium Notes](https://triliumnotes.org) 0.108.1 (AGPL-3.0): a personal notebook. | Private until the owner connects a web address, 0.5 CPU, 512 MB RAM, port 8080, user 1000 |

#### Ready-made apps

```json
deploy_app({ "template": "miniflux", "slug": "news", "domain": "news.example.com" })
```

Without a `domain`, Vaultwarden and Miniflux get the server's default address when a base domain is set. Uptime Kuma, Actual Budget and Trilium always start private (no public address) on first install because their first visitor chooses the owner password — the owner connects a web address under **Address** when ready to open the app immediately. The answer holds `afterDeploySteps` and `firstStepsUrl` (`/#apps/<slug>/start`). Send the owner that link: the first steps are theirs.

- **Passwords stay with the owner.** Secrets such as `ADMIN_TOKEN` or `ADMIN_PASSWORD` are made up on the server at the first install, stored encrypted, and never returned over MCP. The owner sees them on the First steps page. `update_app_env` refuses to change or remove them, and no rebuild, redeploy or update ever replaces them.
- **Update with the same call.** Deploying the same `template` and `slug` again installs the version this VPSAgent offers and keeps the name, address, limits, settings and data. `rebuild_app` stays on the installed version.
- **Big steps need a yes.** When the first version number changes, the call is refused until you have asked the owner and pass `allowMajorUpdate: true`. Suggest that the owner saves a recovery point first, on the app's **Settings** page. Going back to an older version than the installed one is always refused. The Postgres version never changes.
- **The address is filled in.** `DOMAIN` (Vaultwarden) and `BASE_URL` (Miniflux) follow the app's address, also after `set_app_domain`, which then restarts the app once.
- **Fixed recipe.** Image, port, user, kept folder and database cannot be overridden, neither in this call nor with `update_app_settings`. You may set `name`, `domain`/`noDomain`, `cpuLimit`, `memoryLimitMb` and extra `envVars`, but not the ones the template sets itself.
- **Older servers.** A managed server that does not know a template refuses with a clear message. Update VPSAgent there first.

#### T3 Code

```json
deploy_app({ "template": "t3-code", "slug": "t3" })
```

> **Before your first T3 deploy:** update VPSAgent and make sure the updated Runtime Bridge is the one running (the one-click update restarts it; on a manual install run `sudo systemctl restart vpsagent-runtime`). An older bridge rejects the `shm_size` setting that this template and `shmSizeMb` use. If you ever roll the bridge back, first clear `shmSizeMb` on affected apps.

After the deployment succeeds (the result's `afterDeploySteps` repeats this):

1. **Turn on T3 Connect.** The server has no public address, so T3 Connect is how the owner reaches it. Ask the owner for the email of their T3 account (an email is not a secret), then call `exec_in_app` with `t3 connect --for <email> --json --base-dir /home/dev/.t3`. The owner approves the new machine from a T3 Code app where they are already signed in. Check progress with `t3 connect request status --base-dir /home/dev/.t3`, then confirm with `t3 connect status --base-dir /home/dev/.t3`. If it says T3 Connect starts on the next start, call `restart_app` once and check again. (`t3 serve` has no flag for this; T3 Connect is switched on by `t3 connect`.)
2. **Pairing links (optional, for devices not signed in to that T3 account).** A pairing link contains a one-time credential, so it is never returned over MCP (VPSAgent redacts it from `exec_in_app` output anyway). Send the owner the `pairingDashboardUrl` from the deploy result (`/#apps/<slug>/pairing`). There they click **Create pairing link**; the link is shown only to them, is not stored, and expires after 5–60 minutes. The dashboard asks the Runtime Bridge to run a fixed `t3 pair` command through its own owner-only operation, so the link arrives whole (generic `exec_in_app` output stays redacted). This needs the updated Runtime Bridge; an older bridge returns a clear "Runtime Bridge is too old" error instead of a broken link.
3. For keys such as `GH_TOKEN`, call `request_app_env` and share the dashboard link. Never ask for secrets in chat.
4. To update T3 Code, the owner clicks **Update** in their T3 Code app. The server runs under T3's own updater, which backs up the T3 database first and returns to the previous version if the new one does not start. The update lives in the kept home folder, so restarts keep it. `rebuild_app` also works, and is how changes to the rest of the image are picked up. Each build checks the npm channel, so a new release is always installed, and the finished deployment's message reports the installed T3 Code CLI version.

Good to know:

- **"Needs a manual update" in the T3 app.** T3 Code shows this for servers started with plain `t3 serve`, including T3 apps deployed before this template ran T3's updater. Run `rebuild_app` once; later updates work from the T3 app.
- **Rolling back T3.** After a rebuild, `rollback_app` also returns to the previous image's T3 version, unless the newer T3 already converted its database; then T3 stays on the newer version, because the older one could not open it. Updates made from the T3 app are kept.
- **Which template version you get.** The template is built from the VPSAgent release that your server runs. A server that follows the main copy uses the template from there. `rebuild_app` moves the app to the template of the release that runs by then. Apps launched before this, or with a branch of their own as `gitBranch`, stay on that branch. A release tag as `gitBranch` is only for that launch: the next `rebuild_app` moves on to the release that runs. Previews always stay on what they were made for.
- **Saved settings win on redeploy.** Re-running the template keeps the app's saved `pidsLimit`, `shmSizeMb`, and `gpu` setting unless you pass new values.
- **NVIDIA GPU (optional).** On a server with a working NVIDIA GPU and NVIDIA Container Toolkit (check `get_server_info`), pass `gpu: true` when deploying or call `update_app_settings({ slug, gpu: true })` to give T3 Code CUDA, `nvidia-smi`, and NVENC video encoding while keeping all container locks. See [NVIDIA GPU Support](06-api-and-operations.md#nvidia-gpu-support).
- **Private means private.** Deploying the template onto a short ID that still has a public address is refused until you remove the address with `set_app_domain` (`domain: null`) or pass that domain on purpose.
- **Fixed recipe.** On a T3 app, `update_app_settings` refuses to change the port or Dockerfile. Redeploying the short ID as an ordinary app removes its T3 label.
- **Failed changes roll back.** If a deploy that changes the user or kept folders fails, the previous settings and compose file are put back.
- **Backups.** The app backup includes the kept home folder (`data/`, which can contain sign-ins: keep the archive private) but **not** `/workspace`. Keep projects in Git or copy them separately.
- **Browser sandbox.** The template turns off Chrome's own sandbox (`T3CODE_SERVER_BROWSER_SANDBOX=0`) because Locked Apartment containers drop the kernel capabilities it needs. The container itself is the security boundary.

##### Private agent screens

An agent in the T3 app can open its own screen, with a mouse and a keyboard, to use apps with a window. Each agent session gets a separate one at its first use. It closes when the session ends, when the agent closes it, or after 30 minutes without use. No other agent types or clicks on it.

- **Every agent gets them:** T3 Code hands them to Claude, Codex, Antigravity and the other agents you use there.
- **How many at once** depends on the app's memory limit: none up to 5 GB, 1 at 6 GB, 2 at 8 GB, 3 at 10 GB, 4 at 12 GB or more. The variable `T3_SCREENS` sets another number, from `0` (off) to `8`. A change counts from the next start.
- **Nothing is opened to the network.** Screens need no extra rights, no port and no root.
- **They are not a wall between agents.** All agents in one T3 app are the same user and share its files and sign-ins. For work that must stay apart, deploy a second T3 app.
- **You can watch them live** in the VPSAgent dashboard: open the T3 app and choose **[Screens](03-dashboard-guide.md#agent-screens)**. There you can also take over mouse and keyboard, for example to sign in somewhere, and give them back. Meanwhile the agent's own mouse, keyboard and start tools answer with an error that says so; its screenshots and recordings go on. Only the owner can do this. There is no MCP tool for it.
- **Or let the agent show you:** ask for a screenshot or a recorded video. It saves the file in the app and shows it in the T3 Code chat.
- **To remove them,** delete the tool `screen` in T3 Code's settings for this server. It does not come back.
- **Existing T3 apps** get the screens, live viewing and new tools with `rebuild_app`. Update VPSAgent first. This restarts T3, so let running agents finish first.
- **If you go back** with `rollback_app` to an image from before the screens, two things stay behind: the tool `screen` in T3 Code's settings, which then cannot start, and the note `/home/dev/.gemini/config/rules/vpsagent.md`, which tells Antigravity about tools that are gone. Delete both. Deleted from the settings, `screen` does not come back by itself later.

On a T3 app you may still set `name`, `gitBranch`, `cpuLimit`, `memoryLimitMb`, `pidsLimit`, `shmSizeMb`, `gpu`, `domain`/`noDomain` and `envVars`. The repository, Dockerfile, port, user and kept folders are fixed by the template.

### Scheduled tasks (3 tools)

A scheduled task is a command that runs inside one app at set times, like `exec_in_app` but again and again. `list_app_tasks` is in section 2.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `save_app_task` | Add a task, or change one by passing its `taskId` (fields you leave out stay as they are). | `slug: string` *(required)*, `taskId?: string`, `name?: string` (needed for a new task, max 60 characters), `command?: string` (needed for a new task, max 8000 characters), `schedule?: object` (needed for a new task, see below), `timeZone?: string` (needed for a new task, e.g. `"Europe/Madrid"`), `timeoutSeconds?: integer` (`5..1800`, default `300`), `enabled?: boolean` (default `true`) |
| `delete_app_task` | Delete a task and its history. | `slug: string` *(required)*, `taskId: string` *(required)* |
| `run_app_task` | Run a saved task once, now. Returns the result, or says after a few seconds that it is still running. | `slug: string` *(required)*, `taskId: string` *(required)* |

`schedule` is one of:

| Schedule | Example |
| :--- | :--- |
| Every few minutes (1, 2, 3, 5, 10, 15, 20 or 30) | `{ "kind": "minutes", "every": 15 }` |
| Every few hours (1, 2, 3, 4, 6, 8 or 12) | `{ "kind": "hours", "every": 6 }` |
| Every day | `{ "kind": "daily", "time": "08:00" }` |
| On certain weekdays | `{ "kind": "weekly", "days": ["mon", "fri"], "time": "08:00" }` |
| Once a month (a day the month does not have becomes its last day) | `{ "kind": "monthly", "day": 31, "time": "08:00" }` |
| Cron expression with five parts | `{ "kind": "cron", "expression": "0 8 * * 1-5" }` |

**Permissions.** Nobody watches a task when it runs, so saving one is stricter than `exec_in_app`:

| Pass | `save_app_task` | `run_app_task`, `delete_app_task` |
| :--- | :---: | :---: |
| **`read-only`** | Blocked | Blocked |
| **`approval-required`** | Waits for approval | Waits for approval |
| **`safe-auto-deploy`** | Waits for approval | Runs immediately |
| **`auto-approve`**, **`host-admin`** | Runs immediately | Runs immediately |

- Every change needs the same approval as a new task, also a new name or switching it on.
- The request shows the owner the exact command, the schedule, the next run and the time limit. If the task changes before the owner decides, the request fails and nothing is saved.
- An app-locked pass only sees and changes tasks of its own apps.
- Commands and output come back with secrets removed. If a command says it was shortened or had secrets removed, do not save it back.
- When a pass is revoked, the tasks it saved without the owner's approval are switched off. See [Security](02-architecture-and-security.md#scheduled-tasks).

An app can have 10 tasks. Limits, missed runs and clock changes are explained in the [operations guide](06-api-and-operations.md#6-scheduled-tasks).

---

## 4. Preview Tools (4 Tools)

Temporary copies of a GitHub app, built from a branch. They follow the same permission rules as the app tools above; `delete_preview` waits for approval wherever `delete_app` does. `list_previews` is in section 2.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `create_preview` | Launch or refresh a preview of a branch with its own link, its own database and an expiry time. | `parentSlug: string` *(required)*, `branch: string` *(required)*, `ttlHours?: number` (`1..168`, default `24`), `domain?: string`, `copyEnv?: boolean` (default `true`), `env?: Array<{ key: string, value: string, isSecret?: boolean }>` |
| `extend_preview` | Keep a preview longer, up to 7 days from now. | `slug: string` *(required)*, `ttlHours?: number` (`1..168`, default `24`) |
| `delete_preview` | Delete a preview now. Refuses apps that are not previews. | `slug: string` *(required)* |
| `promote_preview` | Switch the live app to the preview's branch and rebuild it. | `slug: string` *(required)*, `deletePreviewAfter?: boolean` (default `false`) |

---

## 5. Host Administration Tools (7 Tools)

These tools operate directly on the VPS host. **Host administration is OFF by default** in the host Runtime Bridge (`VPSAGENT_ENABLE_HOST_ADMIN=false`), so all seven mutating host actions below — including `docker_cleanup` and any `manage_service` action other than `"status"` — are **refused with a clear error** (never queued for approval) until the owner turns host administration on from the server itself over SSH (`sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime`, or `install.sh --enable-host-admin`). Read-only host inspection (`list_files`, `read_file`, `list_services`, and `manage_service` with `action: "status"`) keeps working when host administration is off.

When host administration is **enabled** on the server, these tools are still **always blocked for app-locked passes** (`allowedSlugs` non-empty) regardless of scope, blocked for `read-only`, **require human approval** for `approval-required`, `safe-auto-deploy`, and `auto-approve`, and run immediately **only** with an unlocked `host-admin` Visitor Pass.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `run_host_command` | Run a shell command on the VPS host (blocked while host admin is off; output is secret-redacted and logged). | `command: string` *(required)*, `cwd?: string`, `timeoutSeconds?: integer` (`1..180`, default `30`) |
| `write_file` | Create, overwrite, or append to a text file on the host (blocked while host admin is off; up to 256 KB; secret files blocked). | `path: string` *(required)*, `content: string` *(required)*, `append?: boolean` (default `false`), `createDirs?: boolean` (default `false`) |
| `delete_file` | Delete a file or directory on the host (blocked while host admin is off; critical system directories and secret files protected). | `path: string` *(required)*, `recursive?: boolean` (default `false`) |
| `manage_service` | Control a systemd service on the host (`action: "status"` stays available while host admin is off; all other actions require host admin to be enabled; `stop`/`disable` on critical services like `ssh`, `docker`, `tailscaled`, `ufw`, and `vpsagent-runtime` are always blocked). | `service: string` *(required)*, `action: "start" \| "stop" \| "restart" \| "reload" \| "enable" \| "disable" \| "status"` *(required)* |
| `restart_vps` | Schedule a full VPS reboot in 10 seconds. All apps, the dashboard and MCP disconnect temporarily. Confirm with the owner first. A scheduled response does not mean the VPS is back online. Do not retry on disconnect. The dashboard equivalent is **Settings → General → Restart server**. | `confirm: true` *(required)* |
| `shutdown_vps` | Shut down (power off) the whole VPS in 10 seconds. Unlike `restart_vps` it does **not** come back by itself: someone must turn it on from outside, such as in the hosting provider's control panel. No AI tool can turn it on again. Confirm with the owner first. The dashboard equivalent is **Settings → General → Shut down**. | `confirm: true` *(required)* |
| `docker_cleanup` | Prune stopped containers and unused Docker images, build cache, or volumes (blocked while host admin is off). | `pruneImages?: boolean` (default `true`), `pruneBuildCache?: boolean` (default `true`), `pruneVolumes?: boolean` (default `false`) |

---

## 6. Working with several servers

Your AI always connects to the **main server**. If its pass also covers managed servers, every tool in sections 2 to 5 takes one more optional parameter:

- `server?: string`: the server's name or id. Upper and lower case do not matter in names.
- Left out, it means the only server the pass covers, otherwise the main server. If the pass covers several servers but not the main one, `server` is required.
- An unknown server, a name used twice, or a server the pass does not cover is an error that lists the servers this pass may use. Nothing runs.
- Results from a managed server end with a line saying which server they ran on. Apps, approvals and deployments belong to one server, so use the same `server` for follow-up calls such as `wait_for_approval`.
- "Nothing was changed" means the server was not reached. "May or may not have finished" means the connection was lost on the way: check before trying again. VPSAgent never repeats a change by itself.
- Host administration is switched on or off separately on each server.

A pass that covers only the main server sees none of this: its tool list is unchanged.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `list_servers` | The servers this pass can use: name, id, connection (`connected`, `offline`, `watch-only`), free room and number of apps. An app-locked pass sees no server totals. | *(none)* |
| `find_room` | Rank the covered servers for a new app, with reasons. Advice only: nothing is reserved. Only for passes that cover more than one server and are not locked to apps. | `template?: "t3-code" \| "uptime-kuma" \| "vaultwarden" \| "miniflux" \| "actual-budget" \| "trilium"`, `sourceType?: "image" \| "git"`, `cpuLimit?: string` (default `"0.5"`), `memoryLimitMb?: integer` (default `512`), `companions?: Array<{ type: "postgres" \| "redis" }>`, `requiredArch?: "amd64" \| "arm64"`, `diskGrowthMb?: integer` (without it no server is a confirmed fit) |
