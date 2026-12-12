#!/bin/sh
# VPSAgent T3 Code template: first-boot setup, then start the T3 Code server.
# Runs as the non-root "dev" user. /home/dev and /workspace are kept on disk by
# VPSAgent, so everything here only fills in what is missing and never overwrites.
set -eu

HOME_DIR="${HOME:-/home/dev}"
T3_BASE_DIR="${T3CODE_HOME:-$HOME_DIR/.t3}"
SETTINGS_DIR="$T3_BASE_DIR/userdata"
SETTINGS_FILE="$SETTINGS_DIR/settings.json"

mkdir -p "$HOME_DIR" "$SETTINGS_DIR" "$HOME_DIR/.npm-global/bin" "$HOME_DIR/.local/bin"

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

exec "$@"
