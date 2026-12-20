#!/bin/sh
# `t3` command: runs the version the server is on, which an in-app update can move past the
# one built into the image. Falls back to the image's own copy before the first start.
home="${T3CODE_HOME:-$HOME/.t3}"
active="$(jq -r '.activeVersion // empty' "$home/runtime/service-state.json" 2>/dev/null || true)"
if [ -n "$active" ] && [ -x "$home/runtime/versions/$active/t3" ]; then
  exec "$home/runtime/versions/$active/t3" "$@"
fi
exec /usr/bin/t3 "$@"
