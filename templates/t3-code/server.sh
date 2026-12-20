#!/bin/sh
# Starts the T3 Code server under T3's own service launcher.
#
# T3 only offers its in-app "Update" button for servers its launcher started; a plain
# `t3 serve` shows up as "needs a manual update". The launcher normally runs under systemd,
# which containers do not have, so it runs here as the main process instead. It downloads
# updates into the kept home folder, backs up the database first, and goes back to the
# previous version if the new one does not start.
#
# shellcheck disable=SC2016  # jq filters use their own $variables
set -eu

# Fixed by the template: VPSAgent's health check, T3 Connect and pairing all rely on these,
# so saved app variables must not change them.
export T3CODE_HOME=/home/dev/.t3 T3CODE_HOST=0.0.0.0 T3CODE_PORT=3773

IMAGE_CLI=/usr/bin/t3
IMAGE_PACKAGE=/usr/lib/node_modules/t3/package.json
IMAGE_VERSIONS_DIR=/opt/t3-code/runtime/versions
VERSIONS_DIR="$T3CODE_HOME/runtime/versions"
STATE_FILE="$T3CODE_HOME/runtime/service-state.json"
DATABASE="$T3CODE_HOME/userdata/statev2.sqlite"
# The last version an image (not the T3 app) selected; tells a rollback from an in-app update.
ORIGIN_FILE="$T3CODE_HOME/runtime/vpsagent-image-version"

log() { echo "[vpsagent] $*"; }

image_version="$(cat /etc/vpsagent-t3-version)"
case "$image_version" in
  "" | .* | *[!0-9A-Za-z.+-]*) log "Invalid T3 Code version in the image." >&2; exit 1 ;;
esac

state() { jq -r "$1 // empty" "$STATE_FILE" 2>/dev/null || true; }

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
    mkdir -p "$VERSIONS_DIR" &&
    rm -rf "$staging" "${VERSIONS_DIR:?}/${image_version:?}" &&
    cp -R "$IMAGE_VERSIONS_DIR/$image_version" "$staging" &&
    mv "$staging" "$VERSIONS_DIR/$image_version"; then
    is_ready "$image_version" && return 0
  fi
  rm -rf "$staging"
  "$IMAGE_CLI" --version >/dev/null && is_ready "$image_version"
}

# True when version $1 is newer than $2 (nightlies compare by date, then build number).
is_newer() {
  node -e '
    const parse = (v) => { const [core, ...pre] = v.split("+")[0].split("-"); return [core.split("."), pre.join("-")]; };
    const order = (a, b) => a.localeCompare(b, "en", { numeric: true });
    const [[a, aPre], [b, bPre]] = process.argv.slice(1).map(parse);
    let diff = 0;
    for (let i = 0; i < 3 && diff === 0; i++) diff = Number(a[i]) - Number(b[i]);
    if (diff === 0) diff = aPre === bPre ? 0 : aPre === "" ? 1 : bPre === "" ? -1 : order(aPre, bPre);
    process.exit(diff > 0 ? 0 : 1);
  ' "$1" "$2"
}

# True when the image's T3 version can open the database. T3 refuses one a newer version changed.
image_fits_database() {
  [ -e "$DATABASE" ] || return 0
  node -e '
    const { DatabaseSync } = require("node:sqlite");
    const supported = require(process.argv[1]).t3code.databaseMigration;
    const db = new DatabaseSync(process.argv[2], { readOnly: true });
    const { head } = db.prepare("SELECT MAX(migration_id) AS head FROM effect_sql_migrations").get();
    process.exit(Number(head) <= supported ? 0 : 1);
  ' "$IMAGE_PACKAGE" "$DATABASE" 2>/dev/null
}

# Rewrites the launcher's state with a jq filter, keeping the format version it already uses.
write_state() {
  (umask 077 && jq --arg image "$image_version" --arg db "$DATABASE" \
    --arg id "vpsagent-$(date +%s)-$$" "$1" "$STATE_FILE" > "$STATE_FILE.vpsagent") &&
    mv "$STATE_FILE.vpsagent" "$STATE_FILE"
}
select_image_version() {
  write_state '{protocol, activeVersion: $image}'
  active="$image_version"
}

active="$(state .activeVersion)"
origin="$(cat "$ORIGIN_FILE" 2>/dev/null || true)"

if ! is_ready "$active"; then
  # First boot, or the selected version is gone from the home folder.
  if ! prepare_image_version; then
    log "Could not download T3 Code $image_version. Check the server's internet access." >&2
    exit 1
  fi
  if [ -n "$active" ]; then
    select_image_version
  else
    # Without a state file, the launcher selects the newest installed version and records it.
    # Name the image's version if there are others, unless only a newer one can open the database.
    rm -f "$STATE_FILE"
    set -- "$VERSIONS_DIR"/*
    if [ "$#" -gt 1 ] && image_fits_database; then
      (umask 077 && printf '{"protocol":4,"activeVersion":"%s"}\n' "$image_version" > "$STATE_FILE")
    fi
    active="$image_version"
  fi
  echo "$image_version" > "$ORIGIN_FILE"
elif [ "$(state .update.status)" = pending ]; then
  # An interrupted update belongs to the launcher, which finishes it or rolls it back.
  log "Finishing an interrupted T3 Code update."
elif [ "$image_version" = "$active" ]; then
  : # Nothing to switch. Leave the origin alone: the T3 app may have installed this version first.
elif is_newer "$image_version" "$active"; then
  # A rebuild brought a newer version. Hand it to the launcher as an update, so a version that
  # does not start is undone, database included. One that already failed is not tried again.
  if [ "$(state 'select(.update.status != "committed") | .update.targetVersion')" = "$image_version" ]; then
    log "T3 Code $image_version did not start before; staying on $active."
  elif ! prepare_image_version; then
    log "Could not prepare T3 Code $image_version; staying on $active." >&2
  else
    if [ -e "$DATABASE" ]; then
      log "Updating T3 Code $active to $image_version."
      write_state '{protocol, activeVersion, update: {id: $id, fromVersion: .activeVersion,
        targetVersion: $image, dbPath: $db, status: "pending"}}'
    else
      select_image_version
    fi
    echo "$image_version" > "$ORIGIN_FILE"
  fi
elif [ "$origin" = "$active" ]; then
  # The active version came from a newer image, so this older image is a VPSAgent rollback.
  # (An update made from the T3 app is also newer than the image, but must survive restarts.)
  if image_fits_database && prepare_image_version; then
    log "Rolling T3 Code back from $active to $image_version."
    select_image_version
    echo "$image_version" > "$ORIGIN_FILE"
  else
    log "Staying on T3 Code $active: $image_version cannot open the database it already changed." >&2
  fi
fi

# T3's installer leaves a `t3` command in the home folder that is tied to one version and comes
# first on PATH. Drop it so the image's `t3` command, which follows the active version, is used.
# Only T3's exact two-line script or a link to a T3 version is removed, never the user's own.
home_cli=/home/dev/.local/bin/t3
if [ -L "$home_cli" ]; then
  case "$(readlink "$home_cli")" in "$VERSIONS_DIR"/*) rm -f "$home_cli" ;; esac
elif [ -f "$home_cli" ]; then
  pinned="$(sed -n "2s|^exec '$VERSIONS_DIR/\([0-9A-Za-z.+-]*\)/t3' \"\\\$@\"\$|\1|p" "$home_cli" 2>/dev/null || true)"
  if [ -n "$pinned" ] &&
    printf '#!/bin/sh\nexec '\''%s/%s/t3'\'' "$@"\n' "$VERSIONS_DIR" "$pinned" | cmp -s - "$home_cli"; then
    rm -f "$home_cli"
  fi
fi

log "Starting T3 Code $active with in-app updates."
exec "$VERSIONS_DIR/$active/t3" __service-launcher
