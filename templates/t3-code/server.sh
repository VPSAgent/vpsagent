#!/bin/sh
# Starts the T3 Code server under T3's own service launcher.
#
# T3 only offers its in-app "Update" button for servers its launcher started; a plain
# `t3 serve` shows up as "needs a manual update". The launcher normally runs under systemd,
# which containers do not have, so it runs here as the main process instead. It downloads
# updates into the kept home folder, backs up the database first, and goes back to the
# previous version if the new one does not start.
set -eu

T3CODE_HOME="${T3CODE_HOME:-$HOME/.t3}"
T3CODE_HOST="${T3CODE_HOST:-0.0.0.0}"
T3CODE_PORT="${T3CODE_PORT:-3773}"
export T3CODE_HOME T3CODE_HOST T3CODE_PORT

IMAGE_CLI="${T3_IMAGE_CLI:-/usr/bin/t3}"
IMAGE_VERSIONS_DIR="/opt/t3-code/runtime/versions"
VERSIONS_DIR="$T3CODE_HOME/runtime/versions"
STATE_FILE="$T3CODE_HOME/runtime/service-state.json"
image_version="$(cat "${T3_IMAGE_VERSION_FILE:-/etc/vpsagent-t3-version}")"

is_ready() {
  [ -n "$1" ] && [ -x "$VERSIONS_DIR/$1/t3" ] &&
    [ "$(cat "$VERSIONS_DIR/$1/.install-complete" 2>/dev/null)" = "$1" ]
}

# Puts the image's T3 version into the kept home folder: copied from the image, or downloaded
# by the npm package (any command does that) if the image does not carry it.
prepare_image_version() {
  is_ready "$image_version" && return 0
  staging="$VERSIONS_DIR/.vpsagent-staging"
  if [ -d "$IMAGE_VERSIONS_DIR/$image_version" ] &&
    mkdir -p "$VERSIONS_DIR" && rm -rf "$staging" "$VERSIONS_DIR/$image_version" &&
    cp -R "$IMAGE_VERSIONS_DIR/$image_version" "$staging" &&
    mv "$staging" "$VERSIONS_DIR/$image_version"; then
    is_ready "$image_version" && return 0
  fi
  rm -rf "$staging"
  "$IMAGE_CLI" --version >/dev/null && is_ready "$image_version"
}

# True when version $1 is newer than $2 (nightlies compare by date, then build number).
is_newer() {
  [ "$1" != "$2" ] && node -e '
    const parse = (v) => { const [core, ...pre] = v.split("+")[0].split("-"); return [core.split("."), pre.join("-")]; };
    const order = (a, b) => a.localeCompare(b, "en", { numeric: true });
    const [[a, aPre], [b, bPre]] = process.argv.slice(1).map(parse);
    let diff = 0;
    for (let i = 0; i < 3 && diff === 0; i++) diff = Number(a[i]) - Number(b[i]);
    if (diff === 0) diff = aPre === bPre ? 0 : aPre === "" ? 1 : bPre === "" ? -1 : order(aPre, bPre);
    process.exit(diff > 0 ? 0 : 1);
  ' "$1" "$2"
}

active="$(jq -r '.activeVersion // empty' "$STATE_FILE" 2>/dev/null || true)"
update_status="$(jq -r '.update.status // empty' "$STATE_FILE" 2>/dev/null || true)"

# The image's version is used on first boot and after a rebuild that brought a newer one.
# An update made from the T3 app is newer than the image and must survive restarts, and an
# update interrupted half-way belongs to the launcher, which finishes it or rolls it back.
if ! is_ready "$active" ||
  { [ "$update_status" != "pending" ] && is_newer "$image_version" "$active"; }; then
  if prepare_image_version; then
    # Without a selection, the launcher picks the newest installed runtime and records it.
    rm -f "$STATE_FILE"
    active="$image_version"
  elif is_ready "$active"; then
    echo "[vpsagent] Could not prepare T3 Code $image_version; starting $active instead." >&2
  else
    echo "[vpsagent] Could not download T3 Code $image_version. Check the server's internet access." >&2
    exit 1
  fi
fi

# T3's installer leaves a `t3` command in the home folder that is tied to one version and comes
# first on PATH. Drop it so the image's `t3` command, which follows the active version, is used.
home_cli="$HOME/.local/bin/t3"
if [ -f "$home_cli" ] && head -c 4096 "$home_cli" | grep -qaF "$VERSIONS_DIR/"; then
  rm -f "$home_cli"
fi

echo "[vpsagent] Starting T3 Code $active with in-app updates."
exec "$VERSIONS_DIR/$active/t3" __service-launcher
