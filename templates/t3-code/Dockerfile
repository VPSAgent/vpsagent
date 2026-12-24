# VPSAgent built-in template: T3 Code server
#
# Built by VPSAgent's normal Git build pipeline from the VPSAgent repository root
# (docker build -f templates/t3-code/Dockerfile .). Runs as non-root user "dev"
# (uid/gid 1000) inside a Locked Apartment: no capabilities, no Docker socket,
# no host ports. /home/dev and /workspace are kept on disk by VPSAgent.
FROM ubuntu:24.04

ARG DEBIAN_FRONTEND=noninteractive
ARG NODE_MAJOR=24
# Which T3 Code CLI channel to install (later updates come from the T3 app or a rebuild).
ARG T3_VERSION=nightly

ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    TZ=Etc/UTC

# Base tools, build toolchain, and every system library + font that T3's bundled
# headless Chrome (chrome-headless-shell) needs.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl wget gnupg git git-lfs openssh-client \
      python3 python3-pip python3-venv \
      ripgrep jq tmux less nano vim-tiny unzip zip xz-utils procps lsof file tree \
      build-essential pkg-config \
      libglib2.0-0t64 libnss3 libnspr4 libatk1.0-0t64 libatk-bridge2.0-0t64 \
      libatspi2.0-0t64 libcups2t64 libdbus-1-3 libdrm2 libexpat1 \
      libx11-6 libxcomposite1 libxdamage1 libxext6 libxfixes3 libxrandr2 \
      libxcb1 libxkbcommon0 libgbm1 libasound2t64 libpango-1.0-0 libcairo2 \
      fontconfig fonts-liberation fonts-dejavu-core fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/*

# Node.js 24 (NodeSource) and the GitHub CLI (official apt repository).
RUN install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key \
      | gpg --dearmor -o /etc/apt/keyrings/nodesource.gpg \
 && echo "deb [signed-by=/etc/apt/keyrings/nodesource.gpg] https://deb.nodesource.com/node_${NODE_MAJOR}.x nodistro main" \
      > /etc/apt/sources.list.d/nodesource.list \
 && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
      -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
 && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
      > /etc/apt/sources.list.d/github-cli.list \
 && apt-get update \
 && apt-get install -y --no-install-recommends nodejs gh \
 && rm -rf /var/lib/apt/lists/*

# uv / uvx (fast Python package manager) from Astral's official image.
COPY --from=ghcr.io/astral-sh/uv:latest /uv /uvx /usr/local/bin/

# pnpm and the non-root "dev" user (uid/gid 1000, replacing Ubuntu 24.04's default
# "ubuntu" user) stay above the T3 release check so T3 rebuilds reuse these layers.
RUN npm install -g pnpm \
 && npm cache clean --force \
 && (userdel -r ubuntu 2>/dev/null || true) \
 && groupadd --gid 1000 dev \
 && useradd --uid 1000 --gid 1000 --create-home --shell /bin/bash dev \
 && install -d -o 1000 -g 1000 -m 0755 /workspace

# T3 Code CLI, installed system-wide (outside the kept home folder).
# ADD fetches the channel's current release record from the npm registry on every
# build. Docker compares its content, so when the channel moves (e.g. a new nightly),
# this and the install step below miss the build cache and rebuild_app really updates
# T3. The exact installed version is written to /etc/vpsagent-t3-version.
ADD https://registry.npmjs.org/t3/${T3_VERSION} /tmp/t3-release.json
RUN T3_RESOLVED="$(node -e 'process.stdout.write(String(require("/tmp/t3-release.json").version || ""))')" \
 && test -n "$T3_RESOLVED" \
 && npm install -g "t3@${T3_RESOLVED}" \
 && npm cache clean --force \
 && printf '%s\n' "$T3_RESOLVED" > /etc/vpsagent-t3-version \
 && chmod 0644 /etc/vpsagent-t3-version \
 && rm -f /tmp/t3-release.json \
 && echo "[vpsagent] Installed T3 Code CLI version: $T3_RESOLVED"

# Keep T3's program files in the image too. Otherwise the first start downloads them and can
# miss the readiness check. server.sh copies them into the kept home folder when needed.
RUN T3CODE_HOME=/opt/t3-code t3 --version \
 && chmod -R a+rX /opt/t3-code

# (plain COPY + chmod so it also builds on hosts without BuildKit)
COPY templates/t3-code/entrypoint.sh /usr/local/bin/t3-code-entrypoint
COPY templates/t3-code/server.sh /usr/local/bin/t3-code-server
COPY templates/t3-code/t3.sh /usr/local/bin/t3
RUN chmod 0755 /usr/local/bin/t3-code-entrypoint /usr/local/bin/t3-code-server /usr/local/bin/t3

# Tools agents install later (npm -g, pnpm, pip --user, uv tool) land in the kept home folder.
ENV HOME=/home/dev \
    T3CODE_HOME=/home/dev/.t3 \
    T3CODE_SERVER_BROWSER_SANDBOX=0 \
    NPM_CONFIG_PREFIX=/home/dev/.npm-global \
    PNPM_HOME=/home/dev/.local/share/pnpm \
    PATH=/home/dev/.local/bin:/home/dev/.npm-global/bin:/home/dev/.local/share/pnpm:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

USER 1000:1000
WORKDIR /workspace
EXPOSE 3773

ENTRYPOINT ["/usr/local/bin/t3-code-entrypoint"]
# Runs T3 under its own updater, so the T3 app can update this server (see server.sh).
CMD ["t3-code-server"]
