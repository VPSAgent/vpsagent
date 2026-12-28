#!/bin/sh
# VPSAgent T3 Code template: first-boot setup, then start the T3 Code server.
# Runs as the non-root "dev" user. /home/dev and /workspace are kept on disk by
# VPSAgent, so everything here only fills in what is missing and never overwrites. The one
# exception is our own note for Antigravity, which has to match the image.
set -eu

HOME_DIR="${HOME:-/home/dev}"
T3_BASE_DIR=/home/dev/.t3
SETTINGS_DIR="$T3_BASE_DIR/userdata"
SETTINGS_FILE="$SETTINGS_DIR/settings.json"

mkdir -p "$HOME_DIR" "$SETTINGS_DIR" "$HOME_DIR/.npm-global/bin" "$HOME_DIR/.local/bin"

# Prune stale temporary files (>24h old) on startup so caches like /tmp/claude-*
# do not grow indefinitely inside the container's writable disk layer.
find /tmp -mindepth 1 -maxdepth 2 -user "$(id -u)" -mtime +0 ! -path '/tmp/t3-screens*' -type f -delete 2>/dev/null || true
find /tmp -mindepth 1 -maxdepth 2 -depth -user "$(id -u)" -mtime +0 ! -path '/tmp/t3-screens*' -type d -empty -delete 2>/dev/null || true

# A brand-new kept home folder starts empty: give it the normal shell dotfiles.
for skel_file in .bashrc .profile .bash_logout; do
  if [ ! -e "$HOME_DIR/$skel_file" ] && [ -f "/etc/skel/$skel_file" ]; then
    cp "/etc/skel/$skel_file" "$HOME_DIR/$skel_file"
  fi
done

# First boot only: switch on linked environments so this server can be reached
# from the owner's other T3 Code apps without a domain. Never touch an existing file.
if [ ! -e "$SETTINGS_FILE" ]; then
  umask 077
  printf '%s\n' '{' '  "linkedEnvironmentsEnabled": true' '}' > "$SETTINGS_FILE.tmp"
  mv "$SETTINGS_FILE.tmp" "$SETTINGS_FILE"
  umask 022
fi

# Claude Code and Codex read the note about this machine from /etc. Antigravity only looks here.
RULES_DIR="$HOME_DIR/.gemini/config/rules"
if ! { mkdir -p "$RULES_DIR" &&
  cp --remove-destination /etc/vpsagent-antigravity-rule.md "$RULES_DIR/vpsagent.md"; }; then
  echo "[vpsagent] Could not add the note about this machine for Antigravity." >&2
fi

# Private agent screens: give them to every agent through T3's own list of tools. Only once, so
# they stay away if the owner removes them there. Never stop T3 from starting because of this.
screens="$(t3-screens setup)" || screens=0
SCREENS_ADDED="$T3_BASE_DIR/vpsagent-screens-added"
if [ "$screens" -gt 0 ] && [ ! -e "$SCREENS_ADDED" ]; then
  if (umask 077 && jq '.mcpServers.screen //= {"command": "/usr/local/bin/t3-screens"}' \
    "$SETTINGS_FILE" > "$SETTINGS_FILE.tmp") && [ -s "$SETTINGS_FILE.tmp" ] &&
    mv "$SETTINGS_FILE.tmp" "$SETTINGS_FILE" && touch "$SCREENS_ADDED"; then
    echo "[vpsagent] Added the agent screens to T3's settings."
  else
    rm -f "$SETTINGS_FILE.tmp"
    echo "[vpsagent] Could not finish adding the agent screens to T3's settings." >&2
  fi
fi
echo "[vpsagent] Agent screens that can be open at once: $screens"

exec "$@"
