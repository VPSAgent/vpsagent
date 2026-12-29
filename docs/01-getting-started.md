# Getting Started — Install & First-Time Setup

This guide walks you through installing VPSAgent on a fresh **$5 cloud server (VPS)** with Ubuntu LTS or Debian and completing the 2-step first-time setup. Everything is explained in plain English, with no prior server-management experience required.

---

## 1. What You Need Before You Start

| Requirement | Details |
| :--- | :--- |
| **A fresh VPS** | Ubuntu 22.04, 24.04 or 26.04, or Debian 12 or 13, on a 64-bit Intel, AMD or ARM chip. You pick these when you create the server at your hosting company. It needs 1 vCPU / 1 GB RAM or more — any $4–$6/month server works. |
| **Root / `sudo` access** | You can log in to your server over SSH as `root` or a user with `sudo`. |
| **One of two HTTPS options** | **Option A:** A domain or subdomain (like `vps.yourdomain.com`) pointed at your server's IP address.<br>**Option B:** **Tailscale** (free private network) — no domain name or DNS records needed! |

> **Firewall ports to allow** (if your cloud provider has an external firewall):
> - **Port `22` (SSH)** — for your terminal connection and initial setup tunnel
> - **Port `80` (HTTP)** & **Port `443` (HTTPS)** — for automatic padlock (`https://`) certificates and public app traffic (not needed if you only use Tailscale)

---

## 2. Choose Your Install Command

Log in to your server via SSH and run **one** of the commands below. The installer automatically sets up Docker Engine, Docker Compose v2, the UFW firewall, the host Runtime Bridge (`vpsagent-runtime.service`), Caddy Auto-TLS, and the VPSAgent dashboard.

### Option A — Standard Install with a Domain (Works for Public or Private Repos)

Clone the repository into your home folder and run the installer with your domain and email:

```bash
git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
sudo bash "$HOME/vpsagent/bootstrap/install.sh" --domain vps.yourdomain.com --email you@yourdomain.com
```

### Option B — Install Without a Domain Yet (SSH Tunnel Setup)

If you haven't pointed a domain yet, run the installer with no flags:

```bash
git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
sudo bash "$HOME/vpsagent/bootstrap/install.sh"
```

At the end, the installer prints a private SSH tunnel command so your first-time password never travels over unencrypted `http://`:

```bash
ssh -N -L 3002:127.0.0.1:3002 root@YOUR_SERVER_IP
```

Then open `http://127.0.0.1:3002/#claim=...` on your own computer.

### Option C — Private HTTPS via Tailscale (No Domain or DNS Needed)

If you don't want to buy a domain or edit DNS records, pass `--tailscale`:

```bash
git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
sudo bash "$HOME/vpsagent/bootstrap/install.sh" --tailscale
```

- **Headless / automated Tailscale sign-in:** Set `VPSAGENT_TAILSCALE_AUTHKEY=tskey-auth-...` before running `sudo -E bash ...` so the server joins your tailnet automatically.
- Once connected, your dashboard and AI doorway are served privately at `https://<machine>.<tailnet>.ts.net` and `https://<machine>.<tailnet>.ts.net/mcp`.

### Option D — One-Line Public Repo Install

When installing from a public repository:

```bash
curl -fsSL https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh | sudo bash -s -- --domain vps.yourdomain.com --email you@yourdomain.com
```

**Which version you get:** the latest [release](https://github.com/VPSAgent/vpsagent/releases/latest). If the installer cannot find out which one that is, it stops and changes nothing in VPSAgent. To choose a version yourself, put `VPSAGENT_REPO_REF` right after `sudo`, for example `sudo VPSAGENT_REPO_REF=main bash -s -- ...` for the newest, less tested code. Options A to C install the code you cloned, which is the main copy.

**Running it again** on a server that already has VPSAgent is safe. It never goes back to an older version: a server that runs a release gets the latest one, and a server that follows the main copy stays on it. [More about this](06-api-and-operations.md#running-the-installer-again).

### ARM Servers

Some hosting companies offer cheaper servers with an ARM chip (sold as "ARM", "Ampere" or "Graviton"). VPSAgent, its databases and all ready-made apps run on them. Projects from GitHub are built on the server itself, so most work without changes.

The one thing to look out for is a prebuilt image from somebody else that is only made for Intel/AMD chips. It cannot start on an ARM server, and VPSAgent tells you so. If you need such an app, run it on an Intel/AMD server. You can manage both kinds from one dashboard.

### If the Server Says a Command Is Not Found

Very small Debian installations can come without `sudo`, `curl` or `git`. Log in as `root`, run this once, and then run your install command again:

```bash
apt-get update && apt-get install -y sudo curl git
```

If `git clone` answers `Permission denied (publickey)`, the server has no GitHub key yet. Use the [one-line install](#option-d--one-line-public-repo-install) instead, which needs none.

### Installer Flags Reference

| Flag | Description |
| :--- | :--- |
| `--domain <host>` | Optional dashboard domain for automatic HTTPS (e.g. `vps.yourdomain.com`). |
| `--email <email>` | Optional Let's Encrypt certificate notice email. |
| `--tailscale` | Install Tailscale and configure private HTTPS (`*.ts.net`) without needing a domain. |
| `--join <code>` | Add this server to your main dashboard. Copy the whole command from there (see [Add another server](#5-add-another-server)). Cannot be used with `--domain`. |
| `--enable-host-admin` / `--disable-host-admin` | Turn [host administration](06-api-and-operations.md#turning-host-administration-on-or-off) on or off (default: off). |
| `--no-swap` | Do not set up a swap file (disk space used as extra memory). |
| `--force` | Overwrite existing config and systemd unit files during reinstall. |
| `--help`, `-h` | Print installer options and exit. |

---

## 3. How the Network & HTTPS Choices Work

```mermaid
flowchart LR
    U["Your Browser & AI Agent"]
    subgraph Public["Option 1: Custom Domain (Public HTTPS)"]
        DNS["DNS A Record -> Server IP"]
        Caddy["Caddy 2 (Ports 80 / 443)<br/>Auto Let's Encrypt TLS"]
    end
    subgraph Private["Option 2: Tailscale (Private HTTPS)"]
        TS["Tailscale Serve (Port 443)<br/>*.ts.net TLS Certificate"]
    end
    subgraph Tunnel["Option 3: SSH Tunnel (Setup Only)"]
        SSH["ssh -L 3002:127.0.0.1:3002"]
    end
    Core["vpsagent-core<br/>Dashboard + Control API + /mcp"]

    U --> DNS --> Caddy --> Core
    U --> TS --> Core
    U --> SSH --> Core
```

---

## 4. Complete the 2-Step First-Time Setup

When you open the private setup link printed by the installer, you'll see a 2-step wizard:

### Step 1: Claim Your Server & Create a Password

Choose a strong password (at least 8 characters). This locks your server so nobody else can claim it. The one-time claim token is automatically consumed as soon as you submit.

### Step 2: Connect Your Domain or Enable Tailscale

Next, choose how you want to reach your dashboard and AI doorway (`POST /mcp`):

- **Custom Domain:** Enter your domain (e.g. `vps.yourdomain.com`) and email. VPSAgent configures Caddy and checks that your live `https://` padlock certificate is active.
- **Tailscale (No Domain):** Click **Sign in to Tailscale**, then **Turn on and finish**, to get an instant `https://<machine>.<tailnet>.ts.net` address.

> **You can change or add either option later** inside **Settings → Web address** in the dashboard.

---

## 5. Add Another Server

You can manage several servers from one dashboard. The server where you sign in is the **main server**. The others are **managed servers**: they run apps, and you control them from the main server.

> **Before you start:** the main server controls the apps on every server you add. Protect it well: turn on two-step login under **Settings → Account**. More in [Several servers](02-architecture-and-security.md#6-several-servers).

### What you need

- **An `https://` address on the main server**, through a domain or Tailscale. The other servers connect to it. Set it up under **Settings → Web address** first.
- **Another server** with one of the [supported systems](#1-what-you-need-before-you-start). It does not have to be the same system as the main server. It does not need its own domain, and it opens no extra port for management.
- If the main server uses **Tailscale**, the new server must be in the same Tailscale network.

### A new, empty server

1. On the main server, choose **Add server**. Type a name, and confirm with your password (and 2FA code).
2. Copy the command that is shown and run it on the new server as root. It looks like this:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh | sudo bash -s -- --join vpsjoin_...
   ```

   The command works once, for 60 minutes. Do not share it, also not with an AI chat.
3. The installer shows a short **check code**. Your dashboard shows a code too. If they are the same, click **Codes match**. If not, click **They are different**.
4. The new server connects by itself. You do not need a password for it.

With Tailscale, the command ends in `--tailscale`. If the new server is not signed in to Tailscale yet, the installer stops and tells you what to do. You can also set `VPSAGENT_TAILSCALE_AUTHKEY` to sign in without a browser.

You can reload or close the dashboard at any time, or go on from another device. As long as the server is not connected, it is listed under **Servers → Being added** with its state and the time left. There you can compare the codes, or cancel. Only the command itself is not shown again, because the main server does not keep it. If you had not used it yet, click **Create new command** and confirm with your password. The old command then stops working. When the time is over, the list says so for a day, or until you dismiss it.

If something goes wrong, nothing needs to be undone. Start again in the dashboard and run the new command.

### A server that already has VPSAgent

Update that server first if it runs version 0.1.0 or older. Its apps keep running.

1. On the main server, choose **Add server**, type a name and confirm. Then click **This server already has VPSAgent** and copy the code.
2. Open the dashboard of the other server. Choose **Add server**, then **Manage this server from there**. Paste the code and enter that server's password.
3. Compare the codes. Click **Codes match** on the main server, then **Confirm and connect** on the other one.

After a reload, the other server shows its code again under **Main server connection**. If you cancelled on the main server, **Confirm and connect** says so and clears the request there too.

A server that manages others cannot be managed itself. Disconnect its servers first.

### After adding

- Existing AI access keys only cover the new server if you made them for **all servers**.
- Private GitHub projects need GitHub access on that server. Copy it under **Settings → GitHub** with **Also use on**.
- Daily backups are set up per server.
- Keep the main server's web address. Managed servers remember the address they joined with. If you change it, they lose contact, and you must disconnect them and add them again. A server that had its own password must also be disconnected in its own dashboard.

### Emergency access

If the main server is broken, the apps on your other servers keep running. To control one of them directly:

1. On your computer, run `ssh -L 3002:127.0.0.1:3002 root@SERVER_IP`.
2. If the server had its own password before joining, open `http://localhost:3002`, choose **Emergency access** and sign in.
3. If it joined with the installer, it has no password yet. Show its private setup token on that server:

   ```bash
   sudo grep '^VPSAGENT_CLAIM_TOKEN=' /var/lib/vpsagent/.env
   ```

   Open `http://localhost:3002/#claim=TOKEN`, choose a password, and skip the address step.

### Removing a server

- **From the main server:** open **Servers**, click **Disconnect** on its card, type its name and confirm with your password.
- **From the server itself:** use emergency access, open **Main server connection** and click **Disconnect**. Then disconnect it on the main server too, so it leaves the list.

Its apps, databases, addresses and backups stay as they are. After that you manage it from its own dashboard. If it joined with the installer, use the setup token from step 3 above to give it a password. GitHub push updates that you turned on while it was managed go through the main server, so turn them on again with a new link.

---

## 6. What the Installer Places on Your Server

Everything lives cleanly in `/var/lib/vpsagent` and two systemd/Docker services:

| Path / Service | Purpose |
| :--- | :--- |
| `/var/lib/vpsagent/.env` | Auto-generated random secrets (`VPSAGENT_RUNTIME_TOKEN`, `VPSAGENT_SESSION_SECRET`, `VPSAGENT_ENCRYPTION_SECRET`, `VPSAGENT_CLAIM_TOKEN`). Never shared or committed. |
| `/var/lib/vpsagent/data/registry.db` | Built-in SQLite (WAL) database storing your apps, deployments, encrypted secrets, approvals, audit log, and AI visitor passes. |
| `/var/lib/vpsagent/apps/<slug>/` | Isolated folder for each app you deploy (its `docker-compose.yml`, `.env`, and `/app/data` volume). |
| `/var/lib/vpsagent/caddy/apps.d/` | Auto-generated Caddy HTTPS route files for each app with a public domain. |
| `vpsagent-runtime.service` | Host systemd service running `runtime-bridge.py` and listening on `/var/lib/vpsagent/run/runtime.sock`. |
| `vpsagent-core` & `vpsagent-caddy` | Docker Compose containers for the dashboard/API/MCP gateway and Caddy reverse proxy. |

---

**Next:** [How It Works & Security Model →](02-architecture-and-security.md)
