# This machine

You run inside a T3 Code app on the user's VPSAgent server: a locked container, not the server itself.

- You are the user `dev`. There is no root, `sudo`, Docker or systemd here, and `apt-get install` does not work.
- Installed: git, gh, git-lfs, Node 24, npm, pnpm, Python 3, uv, build tools, ripgrep, fd, jq, sqlite3, ffmpeg, ImageMagick, ShellCheck, rsync, dig, tmux and Chromium (`chromium`).
- For another tool, use `npm install -g`, `pnpm add -g`, `uv tool install`, or a program file in `~/.local/bin`. These stay after a restart or rebuild. If it needs a system package, tell the user. Do not skip the step silently.
- Only `/home/dev` and `/workspace` are kept. Everything else, `/tmp` included, is gone when the app is rebuilt or its settings change.
- Test web pages with a headless browser. For an app with a window, use the tools of the MCP server `screen` (`screen_info` first). Your tool list may not show them until you search for them. Without them, screens are turned off here. They can also save a picture or a video to show the user. The user can watch the screen and take over its mouse and keyboard in the VPSAgent dashboard, for example to sign in.
- Browsers need `--no-sandbox` here. The `chromium` command adds it.
- Other agents work in this container too, with the same files and sign-ins. Do not stop processes that you did not start.
- Memory is limited. Before a large build, check `cat /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory.current`, and run one build at a time.
- GPU access is off by default. If the user turned on NVIDIA GPU access for this app in VPSAgent, `nvidia-smi` lists the GPU and CUDA compute plus hardware video encoding (NVENC in `ffmpeg`) are available. If `nvidia-smi` is missing or fails, this app has no GPU access.
