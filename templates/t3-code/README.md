# T3 Code template

A built-in VPSAgent preset that runs a full [T3 Code](https://github.com/pingdotgg/t3code) server on your VPS with one MCP call:

```json
deploy_app({ "template": "t3-code", "slug": "t3" })
```

VPSAgent builds this folder's `Dockerfile` with its normal Git build pipeline (it clones the public VPSAgent repository), then runs it in a Locked Apartment like every other app.

The template is built from the VPSAgent release that your server runs. A server that follows the main copy uses the template from there. `rebuild_app` moves the app to the template of the release you run by then. Apps launched before this, or with a branch of your own as `gitBranch`, stay on that branch. A release tag as `gitBranch` is only for that launch: the next `rebuild_app` moves on to the release you run.

## What you get

| | |
|---|---|
| Image | Ubuntu 24.04, Node 24, pnpm, Python 3 + uv, gh, git, ripgrep, jq, tmux, ffmpeg, ImageMagick, SQLite, build tools, Chromium and fonts |
| Agent screens | each agent can open its own private screen, with mouse and keyboard, if the app has 6 GB of memory or more. You can [watch it live and take over](../../docs/03-dashboard-guide.md#agent-screens) in the dashboard ([details](../../docs/05-mcp-reference.md#private-agent-screens)) |
| User | non-root `dev` (uid/gid 1000) |
| Kept folders | `/home/dev` (settings, sign-ins, tools T3 downloads) and `/workspace` (your projects) survive restarts and rebuilds |
| Limits | 2 CPUs, 4 GB RAM, 2048 processes, 512 MB shared memory (for headless Chrome) |
| Network | private by default (no domain, no public port). You reach it through T3 Connect (step 1 below). Linked environments are switched on at first boot |
| GPU (optional) | off by default; turn on `gpu: true` (or tick the NVIDIA GPU option in **Settings**) on a server with an NVIDIA GPU and the NVIDIA Container Toolkit to enable CUDA, `nvidia-smi`, and hardware video encoding (NVENC in `ffmpeg`) |
| Safety | no root capabilities, no Docker socket, isolated network |

## Before the first deploy

Update VPSAgent first and make sure the new Runtime Bridge is running. Older bridges reject the shared-memory setting this template uses.

## After it is running

1. **Turn on T3 Connect.** This is how you reach the server, because it has no public address. Your agent asks for your T3 account email, then runs this through `exec_in_app`:

   ```sh
   t3 connect --for you@example.com --json --base-dir /home/dev/.t3
   ```

   You approve the new machine from a T3 Code app where you're already signed in. The agent checks with `t3 connect request status --base-dir /home/dev/.t3` and `t3 connect status --base-dir /home/dev/.t3`, and restarts the app once if T3 says Connect starts on the next start.
2. **Pairing link (optional).** For a device that isn't signed in to your T3 account, open the app in the VPSAgent dashboard, go to the **Pairing** tab, and click **Create pairing link**. Only you see the link. It isn't saved, it expires after 5 to 60 minutes, and it's never sent to AI agents. (This needs the latest VPSAgent server helper; update the server first if the button says it's too old.)
3. **Add keys safely.** For `GH_TOKEN` or provider API keys, the agent calls `request_app_env` and shares the dashboard link. Never paste secrets into chat.
4. **Update T3 Code.** Click **Update** in your T3 Code app, the same as for any other machine. T3 backs up its database first and goes back to the old version if the new one doesn't start. `rebuild_app` also updates it. Each build checks npm for the newest release on the channel, and the finished deployment shows the installed version.

## Good to know

- To watch agent screens live in an app from an older version, update VPSAgent and then run `rebuild_app` once. It restarts T3, so let running agents finish first.
- If the T3 app says this server "needs a manual update", it was deployed with an older version of this template. Run `rebuild_app` once, and later updates work from the app.
- Backups include the home folder (it can contain sign-ins, so keep the archive private) but **not** `/workspace`. Keep your projects in Git.
- Chrome's own sandbox is turned off because Locked Apartment containers drop the permissions it needs. The container is the security boundary.

You can still change `name`, `gitBranch`, `cpuLimit`, `memoryLimitMb`, `pidsLimit`, `shmSizeMb`, `gpu`, `domain`/`noDomain` and `envVars` when deploying. The rest (repo, Dockerfile, port, user, kept folders) is fixed by the template.

See [NVIDIA GPU Support](../../docs/06-api-and-operations.md#nvidia-gpu-support) for what must be installed on the host server before enabling GPU access.
