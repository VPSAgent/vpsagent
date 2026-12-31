# Operations, Upgrades, Backups & API Reference

This guide covers day-to-day server maintenance, upgrading VPSAgent safely, backing up your data, troubleshooting Tailscale/TLS, and the complete REST API.

---

## 1. Upgrading VPSAgent

Every upgrade path preserves your `.env` secrets, SQLite database (`registry.db`), deployed apps, and active sessions.

### One-Click Dashboard Update (Recommended)

1. Open **Settings → Updates**.
2. Click **Check for updates**.
   - If a GitHub Release is published, VPSAgent downloads the release archive. When the release ships a checksum (`SHA256SUMS` or a GitHub asset digest), it verifies the **SHA-256 checksum** before applying. If no checksum is available, whichever archive is used (the uploaded release archive, or GitHub's source tarball when the release has no uploaded archive) is applied **without** hash verification, so check the checksum status shown in **Settings → Updates** first. Official VPSAgent releases always publish `SHA256SUMS`.
   - If no release is published yet, it checks your configured repository branch.
3. Click **Install update** (or **Update VPSAgent**) to rebuild `vpsagent-core`, restart `vpsagent-runtime.service`, and reconnect automatically.

### Updating Several Servers

Each server is updated on its own. The **Servers** page shows which ones run an older version, with a link to update them. You can do this from the main dashboard. A watch-only server is updated from its own dashboard.

Keep the main server and the managed servers on the same version. A short difference during an update is fine. If a tool or page is missing on one server, update that server first.

### Moving From Version 0.1.0 With Several Servers

Version 0.1.0 had a separate dashboard, approvals list and AI address on every server. Now the main server does this for all of them.

**You can update in any order.** Updating the main server first is easiest.

- **Main server first:** servers still on 0.1.0 keep reporting their health.
- **Other server first:** it keeps reporting. It can only be managed after the main server is updated too.

**Existing connections stay "watch only".** The update never gives the main server more power by itself. To manage a server from the main dashboard:

1. Update both servers.
2. Sign in on the *other* server's own dashboard.
3. Choose **Add server**, then **Manage this server from there**.
4. Turn on **Let the main server manage this server**, enter your password and click **Save**.

**What was removed:**

- Asking another server to restart an app, and approving that there. You now restart the app directly, or your AI asks and you approve on the main server.
- The special permission that let an AI look at other servers. Older passes now cover only the main server. Create a new pass and choose its servers.
- The AI tools whose names began with `fleet_`. Use `list_servers` and `find_room` instead. All other tools now accept a `server` name.

**What to check afterwards:**

- Connect your AI tool to the main server only. Passes made on another server still work at that server's own address, until you turn them off there.
- Set up alerts on the main server. Managed servers then send theirs through it.
- GitHub push updates that are already set up on another server keep using that server's own address. If you turn them on again while it is managed, GitHub calls the main server, which passes the message on. The main server then needs a public address. Tailscale alone is not enough.

### One-Time Step: Moving From 2.0.0-alpha to 0.0.1

VPSAgent restarted its version numbers at **0.0.1** after `2.0.0-alpha.5`. Servers that still run a `2.0.0-alpha.N` Runtime Bridge rank `v0.0.1` as *older*, so the **release** updater (the one-click update and `--check-update`) will **not** offer it. Servers installed from a Git checkout can still update from their branch as usual. Update each release-based server once by hand. After that, automatic updates resume.

1. Over SSH, run the **current** installer: the one-line command from the README, which always fetches the newest `install.sh` and installs the latest release. Don't reuse an old saved copy of the installer or an old release download.
   ```bash
   curl -fsSL https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh | sudo bash
   ```
   Before running it, if `/opt/vpsagent` already exists, check that it points at the official repository: `sudo git -C /opt/vpsagent remote get-url origin` should print `https://github.com/VPSAgent/vpsagent.git` (`sudo` is needed because the installer created the folder as root; without it Git reports "dubious ownership"). The installer reuses an existing checkout and updates it from that address, so a stale or forked address would install someone else's code. An error from that command is not the same as a different address. Only if the command works and prints an address other than `https://github.com/VPSAgent/vpsagent.git`, move the folder aside (`sudo mv /opt/vpsagent /opt/vpsagent.old`) and let the installer clone a fresh copy.

   Run it exactly as shown: **leave out the `--domain` and `--email` flags** you used on the first install. Passing an old domain again would overwrite the dashboard route, and if you've changed the domain since, the dashboard and MCP would stop answering on the current one. Also run it **without `--force`**. `--force` rewrites your config and creates a new encryption key, so saved app Variables would stop working. Without it, the installer keeps your existing `.env`, domain and routes. This works even without a Git checkout at `$HOME/vpsagent`: the installer clones the repository to `/opt/vpsagent` when no checkout exists there. This is **not** the "no release published" Git fallback described above.

   Note that the installer also (re)applies the host firewall (UFW): it allows SSH and web ports 80/443 and turns UFW on. A normal dashboard update doesn't touch the firewall. If you deliberately keep ports 80/443 closed on this server, re-check `sudo ufw status` afterward and restore your rules.

   **Before running it, make sure you can't lock yourself out of SSH.** The installer turns on UFW with "deny incoming" and only allows the SSH port it finds on the first `Port` line of `/etc/ssh/sshd_config` (or 22). It doesn't read `sshd_config.d` drop-in files. Check the port SSH really uses with `sudo sshd -T | grep '^port '`, and if `sudo ufw status` has no rule for it, add one first with `sudo ufw allow <port>/tcp`. Other services you run on this server without a UFW rule may also become unreachable. Keep your VPS provider's web console handy in case SSH drops.
2. The installer updates things in a fixed order: it installs the new Runtime Bridge first, restarts `vpsagent-runtime.service`, and then rebuilds `vpsagent-core`. The bridge must be updated before the automatic updater can see 0.0.1 and later releases.
3. Wait for the installer to **finish without errors**. That is the real completion check, because the version label comes from the downloaded source and can already be the new one if the run was interrupted before the dashboard was rebuilt. If it stopped early, run the same command again. Then reload the dashboard and check that **Settings → Updates** shows the version of the latest release (or run `sudo python3 /var/lib/vpsagent/runtime-bridge.py --check-update`, which should report that version and nothing to install).

After this step the server keeps a copy of the release at `/opt/vpsagent`, just like a fresh one-line install, and the dashboard offers each newer release.

Don't use a dashboard **local rebuild** in the middle of this move: rebuilding from the old alpha source copies the old bridge back. If that happens, re-run the installer.

### When an Update Does Not Work

After an update from the dashboard, VPSAgent waits up to 3 minutes until the new version answers. If it crashes or stays silent, the previous version is put back by itself, and **Settings → Updates** shows what went wrong. Your apps keep running meanwhile. The installer does not go back by itself: it only warns you.

A copy of the control panel's database from before each update is kept in `/var/lib/vpsagent/db-snapshots/` (the newest 3, readable by root only).

### Check from Server Shell

```bash
sudo python3 /var/lib/vpsagent/runtime-bridge.py --check-update
```

Add `--json` for machine-readable output.

### Manual Shell Upgrade

```bash
git -C "$HOME/vpsagent" pull --ff-only
sudo bash "$HOME/vpsagent/bootstrap/install.sh"
```

### Running the Installer Again

You can run the one-line install command again at any time. It keeps your settings and apps, and it never installs an older version than the one you have:

| Your server runs | The installer |
| --- | --- |
| A release (from the one-line install or a one-click update) | installs the latest release, or the same one again if yours is the latest or newer |
| A branch, such as `main` (servers installed before releases were the default, or from a Git clone) | downloads the newest code of that branch. Its code can be newer than the latest release, and going back could break saved data |
| Something the installer does not recognise | uses `main`, which is never older |

To move from `main` to releases, use the one-click update when the dashboard offers a newer release. From then on the server stays on releases.

To choose yourself, set `VPSAGENT_REPO_REF` to a branch or a release. This always wins, **also when it is an older version**, so be careful with it:

```bash
curl -fsSL https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh | sudo VPSAGENT_REPO_REF=main bash
```

The script itself always comes from the main copy. After downloading the chosen version it hands over to the installer of that version, so the two never mix. Running `install.sh` from a folder with VPSAgent's code installs the code in that folder.

### Turning Host Administration On or Off

For safety, host-level administration (`run_host_command`, `write_file`, `delete_file`, changing systemd services with `manage_service`, `docker_cleanup`, `restart_vps`, and `shutdown_vps`) is **turned off by default** inside the host Runtime Bridge (`vpsagent-runtime.service`). The web container cannot flip this switch — only you can change it from the server itself over SSH.

- **Turn host administration ON (works on every install — one-line, Git clone, or one-click release):**
  ```bash
  sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin on && sudo systemctl restart vpsagent-runtime
  ```
- **Turn host administration OFF:**
  ```bash
  sudo python3 /var/lib/vpsagent/runtime-bridge.py --set-host-admin off && sudo systemctl restart vpsagent-runtime
  ```
- **Or pass flags to the installer directly** (during fresh install or manual shell upgrade):
  ```bash
  sudo bash /opt/vpsagent/bootstrap/install.sh --enable-host-admin   # or ~/vpsagent/bootstrap/install.sh
  sudo bash /opt/vpsagent/bootstrap/install.sh --disable-host-admin
  ```

**Upgrade behavior:** Re-running `install.sh` without either flag, or running a one-click update in **Settings → Updates**, keeps whatever you previously chose. A server that has never chosen defaults to **off**. If you already created a **Full admin (`host-admin`)** pass before updating, it continues working immediately for all isolated app actions, while host-level actions (including Docker clean-up) stay blocked until you turn host administration on. Read-only host inspection (`list_files`, `read_file`, `list_services`, and `manage_service` with `action: "status"`) continues working while host administration is off.

---

## 2. Backups, Restore & Password Recovery

### One-Click Dashboard Backups

- **App Backup:** Open an app's **Settings** section and click **Download backup** to get a `.tar.gz` containing its `docker-compose.yml`, `probe.json`, `/app/data` files, and a clean `postgres.sql` dump (when Postgres is running; a [sleeping app](03-dashboard-guide.md#sleeping-apps) keeps sleeping: only its database is started for a moment, one app after the other in a server backup with app data). Direct app downloads are capped at **100 MB**; for bigger apps, use **Verified recovery points** below (up to **50 GB** per app).
- **Server Backup:** Open **Settings → Backups** and click **Download backup** to export a consistent SQLite `registry.db` snapshot, Caddy route files, app blueprints, and optionally all app data + Postgres dumps.

**With several servers,** both downloads only work for the main server for now. For apps on managed servers, use the recovery points below. You can set them up, check them and restore them from the main dashboard. To download a file anyway, sign in on that server directly through [emergency access](01-getting-started.md#emergency-access).

> **Security Note:** Downloadable backups intentionally **exclude** `/var/lib/vpsagent/.env` and per-app `.env` files so encryption keys and secrets never travel in archive downloads. [Passwords for visitors](03-dashboard-guide.md#a-password-for-visitors) and the web server files of those apps are left out too: after a restore on a new server, set each password again under **Address**. Until then these apps are not published. If you plan to migrate to a brand-new server, store an offline copy of `/var/lib/vpsagent/.env` separately.

### Verified recovery points

In **Settings > Backups**, connect an S3-compatible bucket. Use **Test connection** to check that VPSAgent can write, read and delete a small test file. Choose the daily hour (UTC) and how many recovery points to keep per app. You can also save a point from the app's **Settings** tab.

**Big apps (up to 50 GB per app):** With a current Runtime Bridge, recovery points stream directly from the host through compression and chunked authenticated encryption (`VPB3`) into S3 multipart uploads (8 MiB parts, up to 10,000 parts) without staging the whole archive in memory or on temporary disk. Before starting a backup, the app's **Settings** tab shows an estimated size (app files, `/workspace`, and database) alongside free disk space, lets you choose whether `/workspace` is included (remembered for both manual and daily backups), shows live progress, and lets you **Cancel** while uploading, checking, or downloading. Only one big backup or restore runs at a time, at lower CPU and disk priority on the host so other apps stay responsive.

**While a big backup runs:** Your app stays running and is not locked for hours. Postgres is copied consistently with `pg_dump` while active; if regular files keep changing while being read, VPSAgent retries reading them briefly and notes how many files kept changing on the saved recovery point. If the app's folder is deleted or replaced mid-backup, the backup is aborted so a half-deleted app never becomes a recovery point.

**Safe restores for big apps:** Before downloading anything, the Runtime Bridge checks that the server has enough free disk space and inodes to unpack the restored copy **next to** the live data (leaving a safety reserve on the disk). If there is not enough space, restore stops immediately without touching the app. Otherwise, the verified archive is unpacked next to the live folders and swapped in only at the very end (cancellation is disabled during the short swap). If the swap or database import fails, VPSAgent automatically puts the original files back.

**Older Runtime Bridges & older recovery points:** If a server runs an older Runtime Bridge, small apps (up to 100 MB) keep working with the previous single-file format (`VPB2`), while size estimates, `/workspace` backups, and restoring `VPB3` points explain that the Runtime Bridge needs an update. Existing `VPB2` recovery points remain verifiable and restorable after upgrading.

For each new recovery point, VPSAgent downloads the encrypted upload once, decrypts it in memory and compares its size and SHA-256 checksum with the original. This requires read access and may incur download charges. Only a successful check counts as a new backup and allows older points to be removed. If verification fails, VPSAgent tries to remove just the new upload and keeps the previous points. Unfinished multipart uploads (including after a crash or restart mid-upload) are tracked in SQLite and aborted automatically.

Downloads for legacy `VPB2` points have a two-minute limit, including hostname lookup, even if data is still arriving; streaming `VPB3` downloads use a two-minute idle limit so multi-hour transfers succeed while stalled connections still fail cleanly. If the upload confirmation is lost, VPSAgent attempts to remove only the new file. If storage could not be reached before sending the upload, no cleanup is scheduled. Open **Activity** and select **Backups** to find backup cleanup failures.

After a verified backup, cleanup has ten seconds in total. VPSAgent can remove two expired backups at a time while also retrying one unverified upload for that app and one leftover connection test file in the same storage location. A slow response can use the full remaining time without blocking the other requests. Failed deletes stay on record and move behind other waiting backups. A successful connection test also retries one leftover test file.

Recovery points and cleanup are separate for each storage endpoint and bucket. To see a previous bucket's points again, reconnect it in **Settings > Backups** with the original key. Switching storage does not move or delete backups. If a daily backup overlaps a check or deletion, VPSAgent retries the busy app in 15 minutes without repeating successful backups.

On upgrade, VPSAgent matches older records and pending cleanup to the saved storage address, including hostname capitalization and the default HTTPS port (`:443`). If a previously disconnected bucket's backups are missing, save its original address exactly as you used it, with the same bucket and prefix. Once reconnected, equivalent spellings work. Different paths and nondefault ports stay separate.

**Deleting an app keeps its backup records and encrypted files in every bucket.** Storage charges may continue. To recover them, recreate the app with the same slug (its short ID), reconnect the original bucket and key, then open the app's **Settings**. An archived backup stays protected from automatic cleanup until **Check** succeeds or **Restore** finishes successfully. If the app rejects a restore, the backup stays protected even if its contents passed the check. Delete a recovery point separately to remove its stored file.

Older versions did not record where a point was stored. These points remain visible across buckets and are excluded from automatic cleanup. Reconnect the original storage and click **Check**. Only a successful content check (including the check during a restore) links that individual point to the selected destination. A failed check leaves it unassigned. Check an unassigned point before deleting it.

Click **Check** next to an existing point to repeat the check without pausing your app or writing decrypted data to disk. Older points start as **Not checked yet**. A failed check doesn't delete the point: test your storage connection, confirm the original bucket and encryption key, then retry. Changing the key can make older points unreadable.

**Checked, works** means the stored copy matched at the time shown. It is not a test of whether the database will import or the app will start. Restore checks the bytes again before it changes anything. Damaged data updates the result to **Check failed**; an app startup failure does not. These checks apply to encrypted recovery points, not the separate `.tar.gz` downloads.

### How Long History Is Kept

Once a day, VPSAgent forgets old history that is already finished. Anything still in progress is never touched.

- Answered AI requests: 90 days, and always at least the newest 2,000 requests
- Backup runs: the newest 500 finished ones (the backups themselves follow your backup settings)
- Used or expired server invites and finished capacity reservations: 30 days

### Forgot Your Dashboard Password?

SSH into your server and run:

```bash
sudo python3 /var/lib/vpsagent/runtime-bridge.py --reset-password
```

This resets your login password in `registry.db` and immediately signs out all existing browser sessions.

### Manual Shell Backup

All persistent state lives inside `/var/lib/vpsagent`:

- `/var/lib/vpsagent/.env` — Master runtime, session, and encryption secrets (losing `VPSAGENT_ENCRYPTION_SECRET` means encrypted `.env` values and GitHub tokens cannot be decrypted).
- `/var/lib/vpsagent/data/registry.db` — SQLite WAL database.
- `/var/lib/vpsagent/apps/` — Per-app Compose files, `.env` files, and `/app/data` persistent volumes.

To create a safe backup of your database and config:

```bash
TMP_BAK_DIR="$(sudo mktemp -d /tmp/vpsagent-bak-XXXXXX)"
sudo chmod 700 "$TMP_BAK_DIR"
sudo sqlite3 /var/lib/vpsagent/data/registry.db ".backup '${TMP_BAK_DIR}/registry-backup.db'"
sudo chmod 600 "${TMP_BAK_DIR}/registry-backup.db"
(
  umask 077
  sudo tar -czf "$HOME/vpsagent-backup-$(date +%F).tar.gz" \
    /var/lib/vpsagent/.env \
    "${TMP_BAK_DIR}/registry-backup.db" \
    /var/lib/vpsagent/apps
)
sudo rm -rf "$TMP_BAK_DIR"
```

---

## 3. Troubleshooting Tailscale & HTTPS

- **Public Tailscale Funnel conflict on port 443:** If `tailscale funnel` was previously enabled on port 443, Tailscale Serve refuses to restrict `/mcp` to private tailnet-only traffic. Run:
  ```bash
  sudo tailscale funnel --https=443 off
  sudo tailscale serve --bg --https=443 http://127.0.0.1:3001
  ```
- **Custom Domain TLS still `pending`:** Verify your DNS `A` record points to your server's public IPv4 address and ports `80` and `443` are open in your cloud firewall. Then open **Access keys** and click **Check again**.
- **A managed server shows "Not reachable":** check that it is running and has internet access, and that the main server's web address has not changed. With Tailscale, both servers must be signed in to the same network. Also check the clock with `timedatectl`: messages are refused if the clocks differ by more than a minute.
- **Adding a server was interrupted** (the window closed or SSH dropped): click **Codes match** on the main server while the code is valid. The new server connects by itself. To see the check code again, run the same command again.
- **The main server is gone or has a new address:** on each other server, run the command from **Add server** on the new main server. If the old connection no longer works, the installer replaces it. A server that has its own password is moved from its own dashboard: **Main server connection**, disconnect, then paste the join code.
- **A server shows "Blocked for safety"** (you also get one alert): two servers used the same identity, usually because one was copied. On the copy, open **Main server connection** or **Add server → Manage this server from there** and disconnect it. Then disconnect the blocked server on the main server and on itself, and add it again.
- **Check Runtime Bridge health:**
  ```bash
  sudo systemctl status vpsagent-runtime.service
  sudo curl --unix-socket /var/lib/vpsagent/run/runtime.sock http://localhost/health
  ```

### NVIDIA GPU Support

VPSAgent can pass the host server's NVIDIA GPU into individual app containers (including the built-in **T3 Code** template) as a per-app setting (`gpu: true`, off by default) while keeping every Locked Apartment safeguard (`cap_drop: [ALL]`, `no-new-privileges:true`, non-root user, isolated network, no Docker socket).

#### What the host server must have installed

1. **Working NVIDIA Linux driver** on the host, so `nvidia-smi` lists your card(s):
   ```bash
   nvidia-smi -L
   ```
2. **NVIDIA Container Toolkit** (`nvidia-container-toolkit`) installed from NVIDIA's package repository and registered with Docker:
   ```bash
   sudo nvidia-ctk runtime configure --runtime=docker
   sudo systemctl restart docker
   ```
3. **Verify Docker sees the `nvidia` runtime:**
   ```bash
   docker info --format '{{json .Runtimes}}'
   ```
   The output should include `"nvidia"`. Docker's **default runtime can stay `runc`** — VPSAgent explicitly selects `runtime: "nvidia"` only for apps where GPU access is turned on, and explicitly isolates non-GPU apps with `NVIDIA_VISIBLE_DEVICES=void` if the host's default runtime is set to `nvidia`.

> **Note:** On servers without a usable NVIDIA GPU or without the NVIDIA Container Toolkit configured in Docker, the dashboard hides the GPU toggle and API/MCP requests with `gpu: true` fail immediately with a plain-English explanation.

#### What an app gets when GPU access is enabled

- **Driver capabilities:** VPSAgent sets `NVIDIA_VISIBLE_DEVICES=all` and `NVIDIA_DRIVER_CAPABILITIES=compute,utility,video`:
  - `compute` — CUDA / PyTorch / llama.cpp / ONNX / TensorRT compute libraries (`libcuda.so`).
  - `utility` — `nvidia-smi` and NVML monitoring.
  - `video` — NVENC/NVDEC hardware video encoding and decoding (`libnvidia-encode.so`, `libnvcuvid.so`, usable directly with `ffmpeg -hwaccel cuda` and `h264_nvenc` / `hevc_nvenc` in the T3 Code template).
- **What else to consider for GPU workloads:**
  - **Memory (`memoryLimitMb`):** GPU libraries, ML frameworks, and video transcoders still use host RAM for loading models and buffers. Increase the app's memory limit above the 512 MB default (T3 Code defaults to 4096 MB).
  - **Shared memory (`shmSizeMb`):** PyTorch data loaders and multi-process CUDA workloads often need more than Docker's 64 MB `/dev/shm` (T3 Code defaults to 512 MB; you can set up to 1024 MB).
  - **In-container CUDA runtime packages:** The host driver provides `libcuda.so`, while frameworks such as PyTorch (`uv pip install torch`) or `llama.cpp` bundle or install their own userspace CUDA runtime inside the container or kept home folder (`/home/dev`).
  - **Companion databases stay isolated:** Postgres and Redis companions never receive GPU access.
  - **Persistence:** The `gpu` setting is saved with the app and survives restarts, rebuilds, updates, and rollbacks.

---

## 4. Environment Variables (`bootstrap/.env.example`)

| Variable | Description |
| :--- | :--- |
| `VPSAGENT_DOMAIN` | Dashboard domain (`localhost` until configured). |
| `VPSAGENT_ACME_EMAIL` | Email used for Let's Encrypt TLS notices. |
| `VPSAGENT_PUBLIC_IP` | Detected public IPv4 address of the server. |
| `VPSAGENT_RUNTIME_TOKEN` | 64-char hex bearer token authenticating `vpsagent-core` → `runtime-bridge.py`. |
| `VPSAGENT_SESSION_SECRET` | 64-char hex secret signing browser session cookies. |
| `VPSAGENT_ENCRYPTION_SECRET` | 64-char hex key used for AES-256-GCM encryption of app secrets and GitHub tokens. |
| `VPSAGENT_CLAIM_TOKEN` | Single-use token for Step 1 first-time setup. |
| `VPSAGENT_RUNTIME_SOCKET` | Path to the Runtime Bridge Unix socket (`/var/lib/vpsagent/run/runtime.sock`). |
| `VPSAGENT_APPS_ROOT` | Root folder for isolated app directories (`/var/lib/vpsagent/apps`). |
| `VPSAGENT_CADDY_APPS_DIR` | Directory where per-app Caddy route files are written (`/var/lib/vpsagent/caddy/apps.d`). |
| `VPSAGENT_ENABLE_HOST_ADMIN` | Host administration switch read by `vpsagent-runtime` (`false` by default). Set to `true` only from the server itself via `install.sh --enable-host-admin` or by editing `/var/lib/vpsagent/.env` and restarting `vpsagent-runtime`. |

---

## 5. Control API Endpoints

The routes are in the `*-routes.ts` files under `apps/api/src/`, one file per topic. `app.ts` puts them together and holds the security checks that run before every route.

All `/api/*` endpoints require an authenticated dashboard session cookie, except:

- `/api/health`, `/api/auth/session`, `/api/setup/claim`, `/api/auth/login` and `/api/auth/login/verify-2fa`
- `/api/webhooks/*`, which check GitHub's signature
- `/api/fleet/ingress/*`, which other servers use with signed messages
- `/api/setup/join` and `/api/setup/join/status`, which only the installer can use, on the server itself and before a password is set
- `/api/setup/link`, which only answers on the server itself and tells whether the connection to the main server works

| Group | Method & Path | Purpose |
| :--- | :--- | :--- |
| **Health & Auth** | `GET /api/health` | Server & Runtime Bridge health check |
| | `GET /api/auth/session` | Current claim, login, and HTTPS/Tailscale state |
| | `POST /api/setup/claim` | Step 1: claim server with token & password |
| | `POST /api/auth/login` / `logout` | Sign in or sign out of the dashboard |
| | `POST /api/auth/change-password` | Change owner password and invalidate older sessions |
| | `POST /api/auth/logout-all` | Sign out all active browser sessions |
| | `GET /api/auth/2fa/status`, `POST /api/auth/2fa/{setup/start,setup/confirm,disable,recovery-codes/regenerate}` | Two-step login (2FA) |
| **Setup & TLS** | `POST /api/setup/domain` | Set dashboard domain & trigger Caddy TLS |
| | `POST /api/setup/tls-recheck` | Actively re-verify live HTTPS certificate |
| | `POST /api/setup/apps-base-domain` | Set default base domain for auto app subdomains |
| **Overview & Apps** | `GET /api/overview` | Live CPU, RAM, disk, uptime, and app list |
| | `GET /api/apps` / `POST /api/apps` | List apps or deploy a new app |
| | `GET /api/apps/_ready-made` | List the ready-made apps this server offers |
| | `GET /api/apps/:slug/first-steps` / `POST /api/apps/:slug/first-password` | A ready-made app's first steps and version / its first password (owner only, noted in the activity log) |
| | `GET` / `PATCH` / `DELETE /api/apps/:slug` | Get details, update settings, or delete an app. `sleepAfterHours` (1, 6, 24, 72, 168 or `null`) sets when it [sleeps](03-dashboard-guide.md#sleeping-apps); `sleep` in the answer says whether it does and when somebody last visited |
| | `POST /api/apps/:slug/{start,stop,restart,rebuild,rollback}` | App lifecycle controls & one-click rollback |
| | `POST` / `DELETE /api/apps/:slug/webhook` | Enable/rotate or disable GitHub push auto-deploy webhook |
| | `POST /api/webhooks/github/:slug` | Public HMAC-SHA256 verified GitHub push webhook receiver |
| | `POST /api/webhooks/servers/:serverId/github/:slug` | The same for an app on a managed server. The main server passes it on; the managed server checks the signature |
| | `POST /api/apps/:slug/backup` | Download single-app `.tar.gz` backup (excludes `.env` secrets) |
| | `GET /api/apps/:slug/backup-size` | Estimate backup size (`/data`, `/workspace`, database) and free disk space |
| | `GET` / `POST /api/apps/:slug/recovery-points` | List recovery points, active job, and `/workspace` preference, or save and verify a new point (`async: true` returns `202 { job }`) |
| | `PUT /api/apps/:slug/recovery-points/settings` | Save whether `/workspace` is included in manual and daily backups for this app |
| | `POST /api/apps/:slug/recovery-points/:id/verify` | Owner-only check (`async: true` returns `202 { job }`; sync returns `{ verified, recoveryPoint }`) |
| | `POST /api/apps/:slug/recovery-points/:id/restore` | Recheck and restore the selected point (`async: true` returns `202 { job }` for `VPB3`) |
| | `GET /api/apps/:slug/backup-jobs/:jobId`, `POST .../cancel` | Poll live progress or cancel a running backup, check, or restore (before swap) |
| | `DELETE /api/apps/:slug/recovery-points/:id` | Remove the stored point and its local record |
| | `GET /api/apps/:slug/logs` | Read redacted container logs. With `since=start`, and then `since=<cursor>` from the last answer, it returns only new lines, plus `cursor`, `skipped` (lines are missing), `restartAt` (how many of the lines are from before a restart) and `state`. An answer without `cursor` comes from an older server. At most 3 of these requests at once and 120 a minute per server; above that `429` |
| | `GET /api/apps/:slug/screens` | T3 Code apps: the open [agent screens](03-dashboard-guide.md#agent-screens) (`id`, `folder`, `window`, `startedAt`, `controlled`), how many are allowed (`limit`), and whether the app can show them (`supported`) |
| | `GET /api/apps/:slug/screens/:id/live` | WebSocket: one agent screen, watch only until control is taken. Owner sign-in, HTTPS and the dashboard's own `Origin` are required. For a managed server: `/api/servers/:serverId/apps/:slug/screens/:id/live` |
| | `GET` / `POST /api/apps/:slug/tasks` | List the scheduled tasks of an app, or add one |
| | `POST /api/apps/:slug/tasks/check` | Say in plain words when a schedule runs next. Saves nothing |
| | `PATCH` / `DELETE /api/apps/:slug/tasks/:id` | Change a task (send the `revision` you saw; 409 if it changed since) or delete it |
| | `POST /api/apps/:slug/tasks/:id/run` | Run a task now. Answers at once; follow it in the history |
| | `GET /api/apps/:slug/tasks/:id/runs` | History of a task, newest first |
| | `GET /api/apps/:slug/inspect` | Inspect container health & Locked Apartment status |
| | `PUT /api/apps/:slug/domain` | Connect or remove the main domain and extra domains (`extraDomains`; leave it out to keep them) |
| | `POST /api/apps/:slug/address-check` | Visit every saved domain of the app and say whether it works (up to 20 seconds). The request cannot name a domain |
| | `GET /api/apps/:slug/access` | Read the server's public IP, whether visitors need a password, and their user name. Never returns the password or its hash |
| | `PUT` / `DELETE /api/apps/:slug/password` | Set (`user`, `password`) or remove the password for visitors of the app and its previews |
| | `GET` / `PUT` / `DELETE /api/apps/:slug/env` | Manage encrypted environment variables |
| **Deployments** | `GET /api/deployments` / `GET /api/deployments/:id` | List or poll build deployments. The list cuts very long build logs; a single deployment has the full log |
| **GitHub** | `POST /api/git/inspect` | Inspect a public/private GitHub repo |
| | `GET` / `POST` / `DELETE /api/git/credentials` | Manage saved GitHub tokens (`ghc_...`) |
| | `POST /api/git/credentials/:id/{default,test}` | Set default token or test token access |
| | `GET /api/git/repos` | List accessible GitHub repositories |
| **Approvals & Audit** | `GET /api/approvals` | List approval requests of this server. Long ones are cut and have `truncated: true` |
| | `GET /api/approvals/:id` | One request in full |
| | `POST /api/approvals/:id/{approve,reject}` | Approve or reject a pending AI request. A cut request needs `expectedPayloadSha256` from the full one, or `reviewedInFull: true` only if it has none. Otherwise the answer is 409 `full_review_required` |
| | `GET /api/audit` | Search activity & audit history |
| **MCP & Passes** | `POST` / `GET` / `DELETE /mcp` | Streamable HTTP Remote MCP Gateway |
| | `GET` / `POST /api/mcp/tokens`, `DELETE /api/mcp/tokens/:id` | List, create, or revoke AI Visitor Passes. `serverAccess` is `"main"` (default), `"all"` or a list of server ids |
| | `GET /api/mcp/snippets` | Get Claude Code, Cursor, and Codex snippets |
| | `POST /api/mcp/test` | Run a live MCP connection test |
| **Alerts & Backups** | `GET` / `PUT /api/notifications` | Read or update instant alert settings, with one `notifyOn…` switch for each kind |
| | `POST /api/notifications/test` | Send a test notification |
| | `POST /api/system/backup` | Download server-wide `.tar.gz` backup (excludes `.env` secrets) |
| **Tailscale** | `GET /api/tailscale/status` | Check Tailscale daemon, IP, and Serve status |
| | `POST /api/tailscale/serve` | Enable or disable Tailscale private HTTPS |
| | `POST /api/tailscale/connect` | Start Tailscale login or auth-key sign-in |
| **Power** | `POST /api/system/restart`, `POST /api/system/shutdown` | Restart or shut down the server in 10 seconds (`{"confirm": true}`; needs host administration) |
| | `GET /api/system/restart/status` | Progress of the latest restart or shutdown |
| **Updates** | `GET /api/system/update/status` | Current version & update check status |
| | `POST /api/system/update/check` | Check GitHub Releases / branch for updates |
| | `POST /api/system/update/apply` | Download, verify SHA-256, and apply update |

### Several Servers

These run on the main server:

| Method & Path | Purpose |
| :--- | :--- |
| `ANY /api/servers/:serverId/<rest>` | Run `/api/<rest>` on a managed server. Only a fixed list of actions is allowed; others return 403 `not_allowed` |
| `GET /api/fleet/servers` | All servers with connection, version and use |
| `GET /api/fleet/apps` | Apps on all servers |
| `GET /api/fleet/approvals` | Approval requests on all servers |
| `GET /api/fleet/status` | This server's role, open invites and connection |
| `POST /api/fleet/recommend` | Rank servers for a new app |
| `POST /api/fleet/join-codes` | Start adding a server. Needs the password; returns the command once. With `replaces` (the id of an unused or expired request) that request ends; 409 `invite_in_use` if a server already answered |
| `POST /api/fleet/invites/:id/confirm`, `DELETE /api/fleet/invites/:id` | Confirm that the codes match, or cancel (also clears an expired request) |
| `PATCH /api/fleet/members/:serverId` | Rename a server |
| `POST /api/fleet/members/:serverId/{pause,resume}`, `POST /api/fleet/local/{pause,resume}` | Pause or allow new apps on a managed server, or on the main server |
| `POST /api/fleet/members/:serverId/revoke` | Disconnect a server. Needs the password |
| `POST /api/fleet/members/:serverId/git-credentials` | Copy a saved GitHub access to a server |
| `GET` / `POST /api/fleet/members/:serverId/wake` | Whether a server that is off can be turned on from here, and send it the signal. Only on the same local network |

These run on a managed server, in its own dashboard:

| Method & Path | Purpose |
| :--- | :--- |
| `POST /api/fleet/member/join` | Join with a `vpsjoin_` code. Needs the password |
| `POST /api/fleet/member/confirm` | Finish joining after the codes match |
| `POST /api/fleet/member/management` | Switch between `managed` and `monitor` (watch only). Needs the password |
| `POST /api/fleet/member/rotate-key` | Renew the connection's security key. Needs the password |
| `POST /api/fleet/member/revoke` | Disconnect from the main server. Needs the password |

**Answers to know** when a request goes to a managed server:

- **503** with a `code` (`server_offline` or `server_busy`): nothing was changed. You can try again.
- **504 `outcome_unknown`:** the change may or may not have finished. Look before you try again.
- **409 `watch_only`:** management is not turned on for that server.

**Removed since 0.1.0:** everything under `/api/fleet/grants`, `/api/fleet/proposals` and `/api/fleet/member/proposals`, plus `POST /api/fleet/member/proposal-policy`, `POST /api/fleet/hub/enable`, `POST /api/fleet/invites` (now `join-codes`) and `POST /api/fleet/member/pair` (now `member/join`). Three old message routes under `/api/fleet/ingress/` still answer, only so that servers on 0.1.0 keep reporting.

---

## 6. Scheduled Tasks

How to add a task is in the [dashboard guide](03-dashboard-guide.md#scheduled-tasks). Who may do what is in the [security guide](02-architecture-and-security.md#scheduled-tasks). This part says how tasks behave.

### Limits

| What | Limit |
| :--- | :--- |
| Tasks per app | 10 |
| Shortest interval | 1 minute |
| How long a command may take | 5 minutes, up to 30 if you choose so |
| Scheduled commands running at once | 2 per server, so a small server is not overloaded. One more can run through **Run now** |
| History per task | The newest 20 runs. The last 3 failures stay, even if they are older |
| Saved output per run | The last 4,000 characters |

A single command (`exec_in_app`) still ends after 180 seconds at most. Tasks may take longer because they do not hold up anything: you can rebuild, restart or back up the app while a task runs.

### When a Task Does Not Run as Planned

| Situation | What happens |
| :--- | :--- |
| The app is stopped | The run is skipped. No alert. |
| The app is [asleep](03-dashboard-guide.md#sleeping-apps) | The task wakes it, runs, and the app falls asleep again within about 10 minutes. |
| The app is being built, restarted or backed up | The task waits and starts when that is done, up to 15 minutes late. After that it is skipped. |
| The app is rebuilt, restarted or stopped during a run | The run ends as **Interrupted**. No failure, no alert, no second try before its next time. |
| The app goes down by itself during a run, for example out of memory | The run **failed**, with an alert. |
| The run before it is still going | The new run is skipped. Runs never pile up. |
| Many tasks are due at once | Two run, the others wait their turn, up to 15 minutes. |
| VPSAgent or the server was off | Missed runs are not made up for. One run that is less than 15 minutes late still starts. |
| VPSAgent restarts during a run | The run is marked **Interrupted**, because nobody saw how it ended. The next one waits until the old one must be over. |
| The app is deleted | Its tasks and history are deleted too. |

The next time is written down before a command starts. So after a crash a run can be missing, but it never happens twice.

### Clock Changes and Short Months

- **When the clock goes forward,** a time can be missing. A task at 02:30 then runs at 03:30.
- **When the clock goes back,** a time happens twice. The task runs the first time only.
- Tasks that run every few minutes or hours around the clock simply keep their pace.
- **Once a month on the 29th, 30th or 31st:** in a shorter month the task runs on its last day. A cron expression with day 31 skips shorter months, as cron always does.

### Alerts

You get one alert when a task starts to fail and one when it works again, not one per run. If a task keeps switching between the two, you hear about it at most once an hour. The switch is in **Settings → Alerts**.

### Backups and Moving a Server

- The **server backup** and the manual shell backup contain all tasks and their history, because they are in `registry.db`. Commands are encrypted with `VPSAGENT_ENCRYPTION_SECRET`, so without that key they cannot be read.
- **App backups** and **recovery points** do not contain tasks. Restoring one leaves the app's current tasks as they are.
- If you restore a server backup on a second server while the first is still running, both run the same tasks. Turn them off on one of the two.

### Watching Agent Screens After an Update

[Live agent screens](03-dashboard-guide.md#agent-screens) need three new parts. Do these steps in this order:

1. **Update VPSAgent** on the main server under **Settings → Updates**. This also installs the new Runtime Bridge.
2. **Update each managed server** that runs a T3 Code app.
3. **Rebuild each T3 Code app once.** This restarts T3 Code and closes open screens, so let running agents finish first.

Nothing has to be opened in a firewall: the picture uses the dashboard's normal HTTPS address. If you put your own proxy in front of VPSAgent, it must pass on WebSockets. Until all steps are done, everything else works as before, and the **Screens** page says what is missing.

### Several Servers and Updates

Every server runs its own tasks, also while the main server is away. Alerts go through the main server.

Tasks need the Runtime Bridge of the same version. The one-click update installs it. If a task says that the Runtime Bridge needs a one-time update, install the update again under **Settings → Updates**, or run the installer. If a managed server is too old for tasks, its app page says so.
