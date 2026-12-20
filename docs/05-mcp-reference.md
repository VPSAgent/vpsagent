# Complete MCP Tools & Resources Reference

VPSAgent exposes MCP tools and **3 MCP resources** over Streamable HTTP at `POST /mcp`. Every tool respects your Visitor Pass scope (`read-only`, `approval-required`, `safe-auto-deploy`, `auto-approve`, `host-admin`) and optional `allowedSlugs` restriction.

---

## 1. MCP Resources (Read-Only Context)

| Resource URI | Name | Description |
| :--- | :--- | :--- |
| `vpsagent://server/overview` | Server Overview | Live VPS CPU, memory, disk space, uptime, `hostAdminEnabled`, domain/HTTPS status, and running app / pending approval counts (all counts and setup details are scoped to `allowedSlugs` for app-locked passes). |
| `vpsagent://apps/list` | Managed Apps | Live list of apps managed by VPSAgent (filtered to `allowedSlugs` for app-locked passes). |
| `vpsagent://audit/recent` | Recent Activity History | Latest 30 audit events recorded on the VPS (filtered to `allowedSlugs` for app-locked passes, excluding global host events and other apps). |

---

## 2. Read-Only Inspection Tools (16 Tools)

All 16 tools below are available to **every** Visitor Pass scope, including `read-only` (subject to `allowedSlugs` restrictions where noted).

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `get_server_info` | Server capabilities, CPU/RAM/disk headroom, `appsBaseDomain`, dashboard URL, `hostAdminEnabled`, `githubConnected`, and your pass permissions (`canRunHostAdminActions`, `allowedSlugs`). | *(none)* |
| `get_host_health` | Live server CPU, memory, uptime, disk space, and running app counts. | *(none)* |
| `get_setup_status` | Configured domain, HTTPS/TLS certificate status, and Tailscale status. | `recheckTls?: boolean` (default `false`) |
| `list_github_repos` | List public and private GitHub repos accessible via saved GitHub tokens (never exposes raw tokens). | `query?: string`, `credentialId?: string`, `limit?: integer` (`1..100`, default `30`) |
| `inspect_git_repo` | Inspect a public/private GitHub repo before deploying: detects `Dockerfile` or auto-build runtime (`nextjs`, `vite-static`, `node`, `python`, `static`), suggested port, slug, DB hints, preview domain, and `.env.example` key names. | `gitRepoUrl: string` *(required)*, `gitBranch?: string`, `gitCredentialId?: string`, `dockerfilePath?: string` |
| `list_apps` | List managed apps (filtered by `allowedSlugs`) with live status, commit SHA, and detected runtime. | *(none)* |
| `get_deployment` | Check live progress, phase, commit SHA, detected runtime, redacted build logs, live URL, and `envSettingsUrl` for a deployment. | `deploymentId: string` *(required)* |
| `list_deployments` | List recent deployments and build statuses. | `slug?: string`, `limit?: integer` (`1..50`, default `10`) |
| `get_app_logs` | Read recent container logs for an app (automatically secret-scrubbed and byte-budgeted). | `slug: string` *(required)*, `tail?: integer` (`1..500`, default `100`) |
| `inspect_app` | Inspect live container health, Locked Apartment security compliance, masked env variable names, missing `.env.example` keys, and `envSettingsUrl`. | `slug: string` *(required)*, `probeHttp?: boolean` (default `false`), `probePath?: string` (default `"/"`) |
| `list_approvals` | List pending and recent approval requests in the dashboard queue. | `status?: "pending" \| "approved" \| "rejected" \| "executed" \| "failed"` |
| `wait_for_approval` | Wait up to 60s for a queued human approval request to be decided and executed. | `approvalId: string` *(required)*, `timeoutSeconds?: integer` (`1..60`, default `30`) |
| `get_audit_history` | Search and read recent activity and audit history (app-locked passes only see events for their `allowedSlugs` and cannot query other apps or global events). | `query?: string`, `targetSlug?: string`, `limit?: integer` (`1..200`, default `50`) |
| `list_files` | List files and folders inside allowed directories on the VPS host (app-locked passes are restricted to their own app folders; unlocked `read-only` / `approval-required` / `safe-auto-deploy` passes are restricted to the apps root; `/srv`, `/opt/apps`, and `/tmp/vpsagent-work` require `auto-approve` or `host-admin`; enforced with `realpath` symlink checks in the Runtime Bridge). | `path: string` *(required)*, `showHidden?: boolean` (default `false`), `maxEntries?: integer` (`1..500`, default `200`) |
| `read_file` | Read a text file inside allowed directories on the VPS host (`.env`, private keys, and DB files are blocked; embedded secrets are redacted; same app-lock and scope directory rules as `list_files`, enforced with `realpath` symlink checks). | `path: string` *(required)*, `startLine?: integer` (default `1`), `endLine?: integer`, `maxBytes?: integer` (`256..131072`, default `65536`) |
| `list_services` | List systemd background services on the VPS host (blocked for app-locked passes). | `filter?: string`, `state?: "all" \| "running" \| "failed"` (default `"all"`), `limit?: integer` (`1..300`, default `100`) |



---

## 3. App Lifecycle & Configuration Tools (11 Tools)

Blocked for `read-only`. Queued for approval under `approval-required`. Run immediately under `safe-auto-deploy` (except `delete_app`), `auto-approve`, and `host-admin`.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `deploy_app` | Deploy a Docker image or public/private GitHub repo into a Locked Apartment. Long builds continue in the background and return `deploymentId`. With `template: "t3-code"` only `slug` is needed (see [Built-in templates](#built-in-templates)). | `template?: "t3-code"`, `slug: string` *(required)*, `name: string` *(required unless `template`)*, `sourceType: "image" \| "git"` *(required unless `template`)*, `image?: string`, `gitRepoUrl?: string`, `gitBranch?: string`, `gitCredentialId?: string`, `dockerfilePath?: string` (default `"auto"`), `domain?: string \| null`, `noDomain?: boolean`, `internalPort?: integer`, `probeHttp?: boolean` (default `true`), `probePath?: string` (default `"/"`), `cpuLimit?: string` (default `"0.5"`), `memoryLimitMb?: integer` (default `512`), `companions?: Array<{ type: "postgres" \| "redis", version?: string, envKey?: string }>`, `envVars?: Record<string, string>`, `runAsUser?: string` (numeric non-root `"uid"` or `"uid:gid"`), `dataMountTarget?: string` (`"/app/data"` default, `"/data"`, or `"/home/<name>"` with `runAsUser`), `mountWorkspace?: boolean` (keeps `./workspace` at `/workspace`), `pidsLimit?: integer` (`64..4096`, default `512`), `shmSizeMb?: integer` (`16..1024`, default Docker's 64) |
| `rebuild_app` | Rebuild and restart an existing app (re-cloning Git if applicable). Returns `deploymentId` if build runs in background. | `slug: string` *(required)* |
| `rollback_app` | Roll back an app to its previous working build/image and verify startup health. | `slug: string` *(required)* |
| `update_app_settings` | Update an existing app's display name, CPU/RAM limits, internal port, health check path, Git branch, Dockerfile path, image, or Postgres/Redis companions without losing data or secrets. | `slug: string` *(required)*, `name?: string`, `cpuLimit?: string`, `memoryLimitMb?: integer`, `internalPort?: integer`, `probeHttp?: boolean`, `probePath?: string`, `image?: string`, `gitBranch?: string \| null`, `dockerfilePath?: string`, `gitCredentialId?: string \| null`, `companions?: Array<{ type: "postgres" \| "redis", version?: string, envKey?: string }>`, `pidsLimit?: integer \| null`, `shmSizeMb?: integer \| null` (`null` resets to the default) |
| `update_app_env` | Set or remove encrypted environment variables for an app and re-apply its `.env` file. | `slug: string` *(required)*, `vars?: Array<{ key: string, value: string, isSecret?: boolean }>`, `deleteKeys?: string[]` |
| `set_app_domain` | Connect a public HTTPS domain to an app, or pass `null` to unroute it. | `slug: string` *(required)*, `domain: string \| null` *(required)* |
| `start_app` | Start a stopped app container. | `slug: string` *(required)* |
| `restart_app` | Restart an app container. | `slug: string` *(required)* |
| `stop_app` | Stop an app container. | `slug: string` *(required)* |
| `delete_app` | Stop and remove an app, its Caddy route, and optionally its files. **Requires approval** for `approval-required` and `safe-auto-deploy`. | `slug: string` *(required)*, `removeFiles?: boolean` (default `true`) |
| `exec_in_app` | Run a shell command inside a running app container or companion service (`postgres`, `redis`). | `slug: string` *(required)*, `command: string` *(required)*, `service?: string` (default `"app"`), `timeoutSeconds?: integer` (`1..180`, default `30`) |

### Built-in templates

A template is a ready-made recipe for `deploy_app`. VPSAgent builds it with the normal Git pipeline from its own public repository (`templates/<name>/Dockerfile`), with the same Locked Apartment rules as any app: no root, no Docker socket, no host ports.

| Template | What it runs | Defaults |
| :--- | :--- | :--- |
| `t3-code` | A full [T3 Code](https://github.com/pingdotgg/t3code) server: Ubuntu 24.04, Node 24, pnpm, Python + uv, gh, git, ripgrep, jq, tmux, build tools, headless-Chrome libraries and fonts. Runs as non-root `dev` (uid 1000). | Private (no domain), 2 CPUs, 4 GB RAM, `pidsLimit` 2048, `shmSizeMb` 512, kept `/home/dev` and `/workspace` folders, 10-minute build window |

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
- **Saved settings win on redeploy.** Re-running the template keeps the app's saved `pidsLimit` / `shmSizeMb` (including a reset to `null`) unless you pass new values.
- **Private means private.** Deploying the template onto a short ID that still has a public address is refused until you remove the address with `set_app_domain` (`domain: null`) or pass that domain on purpose.
- **Fixed recipe.** On a T3 app, `update_app_settings` refuses to change the port or Dockerfile. Redeploying the short ID as an ordinary app removes its T3 label.
- **Failed changes roll back.** If a deploy that changes the user or kept folders fails, the previous settings and compose file are put back.
- **Backups.** The app backup includes the kept home folder (`data/`, which can contain sign-ins: keep the archive private) but **not** `/workspace`. Keep projects in Git or copy them separately.
- **Browser sandbox.** The template turns off Chrome's own sandbox (`T3CODE_SERVER_BROWSER_SANDBOX=0`) because Locked Apartment containers drop the kernel capabilities it needs. The container itself is the security boundary.

You may still set `name`, `gitBranch`, `cpuLimit`, `memoryLimitMb`, `pidsLimit`, `shmSizeMb`, `domain`/`noDomain` and `envVars`. The repository, Dockerfile, port, user and kept folders are fixed by the template.

---

## 4. Host Administration Tools (6 Tools)

These tools operate directly on the VPS host. **Host administration is OFF by default** in the host Runtime Bridge (`VPSAGENT_ENABLE_HOST_ADMIN=false`), so all six mutating host actions below — including `docker_cleanup` and any `manage_service` action other than `"status"` — are **refused with a clear error** (never queued for approval) until the owner turns host administration on from the server itself over SSH (`sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime`, or `install.sh --enable-host-admin`). Read-only host inspection (`list_files`, `read_file`, `list_services`, and `manage_service` with `action: "status"`) keeps working when host administration is off.

When host administration is **enabled** on the server, these tools are still **always blocked for app-locked passes** (`allowedSlugs` non-empty) regardless of scope, blocked for `read-only`, **require human approval** for `approval-required`, `safe-auto-deploy`, and `auto-approve`, and run immediately **only** with an unlocked `host-admin` Visitor Pass.

| Tool | Description | Parameters |
| :--- | :--- | :--- |
| `run_host_command` | Run a shell command on the VPS host (blocked while host admin is off; output is secret-redacted and logged). | `command: string` *(required)*, `cwd?: string`, `timeoutSeconds?: integer` (`1..180`, default `30`) |
| `write_file` | Create, overwrite, or append to a text file on the host (blocked while host admin is off; up to 256 KB; secret files blocked). | `path: string` *(required)*, `content: string` *(required)*, `append?: boolean` (default `false`), `createDirs?: boolean` (default `false`) |
| `delete_file` | Delete a file or directory on the host (blocked while host admin is off; critical system directories and secret files protected). | `path: string` *(required)*, `recursive?: boolean` (default `false`) |
| `manage_service` | Control a systemd service on the host (`action: "status"` stays available while host admin is off; all other actions require host admin to be enabled; `stop`/`disable` on critical services like `ssh`, `docker`, `tailscaled`, `ufw`, and `vpsagent-runtime` are always blocked). | `service: string` *(required)*, `action: "start" \| "stop" \| "restart" \| "reload" \| "enable" \| "disable" \| "status"` *(required)* |
| `restart_vps` | Schedule a full VPS reboot in 10 seconds. All apps, the dashboard and MCP disconnect temporarily. Confirm with the owner first. A scheduled response does not mean the VPS is back online. Do not retry on disconnect. The dashboard equivalent is **Settings → General → Restart VPS**. | `confirm: true` *(required)* |
| `docker_cleanup` | Prune stopped containers and unused Docker images, build cache, or volumes (blocked while host admin is off). | `pruneImages?: boolean` (default `true`), `pruneBuildCache?: boolean` (default `true`), `pruneVolumes?: boolean` (default `false`) |
