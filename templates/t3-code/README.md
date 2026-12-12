# T3 Code template

A built-in VPSAgent preset that runs a full [T3 Code](https://github.com/pingdotgg/t3code) server on your VPS with one MCP call:

```json
deploy_app({ "template": "t3-code", "slug": "t3" })
```

VPSAgent builds this folder's `Dockerfile` with its normal Git build pipeline (it clones the public VPSAgent repository), then runs it in a Locked Apartment like every other app.

## What you get

| | |
|---|---|
| Image | Ubuntu 24.04, Node 24, pnpm, Python 3 + uv, gh, git, ripgrep, jq, tmux, build tools, all headless-Chrome libraries and fonts |
| User | non-root `dev` (uid/gid 1000) |
| Kept folders | `/home/dev` (settings, sign-ins, tools T3 downloads) and `/workspace` (your projects) survive restarts and rebuilds |
| Limits | 2 CPUs, 4 GB RAM, 2048 processes, 512 MB shared memory (for headless Chrome) |
| Network | private by default (no domain, no public port). T3 Code opens its own outbound tunnel; linked environments are switched on at first boot |
| Safety | no root capabilities, no Docker socket, isolated network |

## After it is running

1. **Pair your T3 Code app.** An agent calls `exec_in_app` with:

   ```sh
   t3 pair --base-dir /home/dev/.t3
   ```

   and shares the pairing link it prints (valid for 5 minutes; add `--ttl 30m` for longer).
2. **Add keys safely.** For `GH_TOKEN` or provider API keys, the agent calls `request_app_env` and shares the dashboard link. Never paste secrets into chat.
3. **Update T3 Code.** Run `rebuild_app` to install the newest T3 Code CLI.

You can still change `name`, `gitBranch`, `cpuLimit`, `memoryLimitMb`, `pidsLimit`, `shmSizeMb`, `domain`/`noDomain` and `envVars` when deploying. The rest (repo, Dockerfile, port, user, kept folders) is fixed by the template.
