#!/usr/bin/env bash
# Runs as root INSIDE a fresh throwaway server and uses VPSAgent like an owner would.
# Never run it on a server you use: it installs VPSAgent and sets a random password.
#
#   check.sh install        install, set a password, launch an app, back it up, install again,
#                           go through a broken and a good update, wake a sleeping app by opening its page, and leave it asleep
#   check.sh after-restart  check that everything came back by itself and the sleeping app still
#                           sleeps, then do the same as webhook
#   check.sh webhook        send the sleeping app a message, then stop it for good
#
# See run.sh, which starts the server and calls this script.
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
INSTALLER="${HERE}/../../bootstrap/install.sh"
ROOT="/var/lib/vpsagent"
API="http://127.0.0.1:3002"
SLUG="sample"
# GitHub's own sample project: one web page.
SAMPLE_REPO="https://github.com/octocat/Spoon-Knife"
# An app that sleeps. It answers every request with a copy of it (Intel/AMD and ARM, no root).
NAP="napper"
NAP_IMAGE="mendhak/http-https-echo:37@sha256:f55000d9196bd3c853d384af7315f509d21ffb85de315c26e9874033b9f83e15"
# Caddy makes its own certificate for a name that ends like this. Nothing outside is asked.
NAP_DOMAIN="napper.internal"
# Kept, so that the check after the restart is still signed in. The server is thrown away.
COOKIES="/root/vpsagent-check-cookies"
# Check idle apps every 2s instead of 5m so the test does not sit idle for ~10 minutes.
export VPSAGENT_SLEEP_CHECK_INTERVAL_MS=2000

# What uses the two web ports, which VPSAgent needs for itself.
web_ports() { ss -tanp '( sport = :80 or sport = :443 )' || true; }

step() { printf '\n[check] %s\n' "$1"; }
fail() {
  printf '\n[check] FAILED: %s\n' "$1" >&2
  systemctl status vpsagent-runtime --no-pager -n 30 >&2 || true
  docker ps -a >&2 || true
  docker logs --tail 30 vpsagent-core >&2 || true
  web_ports >&2
  exit 1
}

# wait_for <seconds> <what> <command...>
wait_for() {
  local until=$((SECONDS + $1)) what="$2"
  shift 2
  until "$@" >/dev/null 2>&1; do
    (( SECONDS < until )) || fail "${what} did not happen in time"
    sleep 2
  done
}

core_healthy() { curl -fsS --max-time 5 "${API}/api/health"; }
bridge_healthy() { curl -fsS --max-time 5 --unix-socket "${ROOT}/run/runtime.sock" http://localhost/health; }
app_answers() {
  local address
  address="$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' "vpsagent-app-${SLUG}" | awk '{print $1}')"
  curl -fsS --max-time 5 "http://${address}:8080/" | grep -i "<html"
}

check_running() {
  wait_for 300 "the dashboard answering" core_healthy
  wait_for 60 "the Runtime Bridge answering" bridge_healthy
  local unit
  for unit in docker vpsagent-runtime; do
    systemctl is-enabled --quiet "${unit}" || fail "${unit} does not start by itself"
  done
  ufw status | grep -q "^Status: active" || fail "the firewall is off"
  ufw status | grep -qE "^22/tcp +ALLOW" || fail "the firewall blocks SSH"
}

# App builds and backups must not fill the memory (Debian 13 and Ubuntu 26.04 keep /tmp there).
check_temp_on_disk() {
  local folder="/tmp"
  if tr '\0' '\n' < "/proc/$(systemctl show -P MainPID vpsagent-runtime)/environ" | grep -q '^TMPDIR='; then
    fail "TMPDIR is set from outside, so this check proves nothing"
  fi
  # The bridge decides while it starts, so ask it the same way instead of reading its environment.
  folder="$(python3 -I - "${ROOT}/runtime-bridge.py" "${ROOT}" <<'PY'
import importlib.util, sys, tempfile
spec = importlib.util.spec_from_file_location("bridge", sys.argv[1])
bridge = importlib.util.module_from_spec(spec)
sys.modules["bridge"] = bridge
spec.loader.exec_module(bridge)
bridge.keep_temp_files_on_disk(sys.argv[2])
print(tempfile.gettempdir())
PY
)"
  [[ "$(stat -f -c %T "${folder}")" != "tmpfs" ]] || fail "temporary files go to ${folder}, which is in memory"
  echo "Temporary files go to ${folder} (on the disk)."
  if [[ "${folder}" == "${ROOT}/"* ]]; then
    touch "${folder}/left-by-a-crash"
    systemctl restart vpsagent-runtime
    wait_for 60 "the Runtime Bridge answering" bridge_healthy
    [[ ! -e "${folder}/left-by-a-crash" ]] || fail "a file of an interrupted job stays on the disk"
  fi
}

# update_core <source folder>: rebuilds VPSAgent like the update button, and prints how it ended.
update_core() {
  python3 -I - "${ROOT}" "$1" <<'PY'
import importlib.util, sys
root, source = sys.argv[1:]
spec = importlib.util.spec_from_file_location("bridge", f"{root}/runtime-bridge.py")
bridge = importlib.util.module_from_spec(spec)
sys.modules["bridge"] = bridge
spec.loader.exec_module(bridge)
service = bridge.RuntimeService(
    apps_root=f"{root}/apps",
    caddy_apps_dir=f"{root}/caddy/apps.d",
    caddy_core_dir=f"{root}/caddy/core.d",
    caddy_container="vpsagent-caddy",
    vpsagent_root=root,
    repo_dir=source,
    allow_unauthenticated=True,
)
service._run_core_rebuild_local_worker(source)
print("\n".join(service._update_state["logs"]), file=sys.stderr)
print(service._update_state["state"])
service.close()
PY
}

# The program that really runs. Docker's own image number can differ for the same contents.
running_program() { docker exec vpsagent-core sha256sum /srv/vpsagent/apps/api/dist/server.mjs; }
show_images() {
  echo "$1: runs $(docker inspect -f '{{.Image}}' vpsagent-core), next start $(docker image inspect -f '{{.Id}}' vpsagent/core:local)"
}

update_and_survive_a_broken_one() {
  local source entry saved program
  source="$(cd "${HERE}/../.." && pwd)"
  entry="${source}/apps/api/src/index.ts"
  saved="$(mktemp)"
  cp "${entry}" "${saved}"

  step "Update to a version that crashes: the previous one must come back"
  program="$(running_program)"
  [[ -n "${program}" ]] || fail "the running program could not be read"
  show_images "Before"
  printf '\nthrow new Error("broken on purpose");\n' >> "${entry}"
  [[ "$(update_core "${source}")" == "failed" ]] || fail "a broken update was called a success"
  cat "${saved}" > "${entry}"
  rm -f "${saved}"
  show_images "After"
  [[ "$(running_program)" == "${program}" ]] || fail "the previous version did not come back"
  check_running
  api GET "/api/apps/${SLUG}" >/dev/null || fail "the broken update lost the app or the password"

  step "Update to a version that works"
  [[ "$(update_core "${source}")" == "succeeded" ]] || fail "a good update was called a failure"
  check_running
}

# api <method> <path> [json]
api() {
  curl -sS --fail-with-body --max-time 900 -b "${COOKIES}" -c "${COOKIES}" -X "$1" \
    -H "Origin: ${API}" -H "Content-Type: application/json" ${3:+--data "$3"} "${API}$2"
}

# visit <path> [curl option...]: comes from outside, through Caddy and https.
visit() {
  local path="$1" address
  shift
  address="$(ip -4 route get 1.1.1.1 | sed -nE 's/.* src ([0-9.]+).*/\1/p')"
  curl -sSk --max-time 90 --resolve "${NAP_DOMAIN}:443:${address}" "$@" "https://${NAP_DOMAIN}${path}"
}

# "asleep" when VPSAgent stopped the app for lack of visitors, else the plain status. An app that
# somebody stopped has the status "stopped", and no visit may start it.
nap_state() {
  api GET "/api/apps/${NAP}" | python3 -I -c '
import json, sys
app = json.load(sys.stdin)["app"]
asleep = app["status"] == "stopped" and (app.get("sleep") or {}).get("asleepSince")
print("asleep" if asleep else app["status"])'
}
nap_is() { [[ "$(nap_state)" == "$1" ]]; }
nap_runs() { [[ "$(docker inspect -f '{{.State.Running}}' "vpsagent-app-${NAP}")" == "true" ]]; }
nap_answers() { visit / --fail | grep '"method": "GET"'; }
caddy_answers() { visit /.well-known/vpsagent-check/ready; }

# The shortest nap starts after an hour without visitors, which is too long to wait here. So this
# moves the last visit two hours back, in VPSAgent's database and in Caddy's notes about visits.
# VPSAgent then finds out by itself on its next sleep-check tick (every 2s here via
# VPSAGENT_SLEEP_CHECK_INTERVAL_MS, 5 minutes on real servers).
fall_asleep() {
  sleep 2 # Caddy writes a visit down when it is over.
  # shellcheck disable=SC2016 # The container fills in $1.
  docker exec vpsagent-caddy sh -c 'for f in "$1".log "$1"-*.log; do [ ! -e "$f" ] || : > "$f"; done' \
    sh "/data/vpsagent-visits/${NAP}"
  python3 -I - "${ROOT}/data/registry.db" "${NAP}" <<'PY'
import sqlite3, sys, time
db = sqlite3.connect(sys.argv[1], timeout=30)
with db:
    changed = db.execute(
        "UPDATE app_sleep SET active_at = ? WHERE slug = ? AND after_hours = 1",
        (int(time.time() * 1000) - 2 * 3600 * 1000, sys.argv[2]),
    ).rowcount
db.close()
sys.exit(0 if changed == 1 else "The app has no saved nap of 1 hour.")
PY
  wait_for 660 "the app falling asleep" nap_is asleep
  ! nap_runs || fail "the app is called asleep, but it still runs"
}

sleep_and_open() {
  step "Launch an app that sleeps when nobody visits"
  api POST /api/apps "{\"slug\":\"${NAP}\",\"name\":\"Napper\",\"sourceType\":\"image\",\"image\":\"${NAP_IMAGE}\",\"domain\":\"${NAP_DOMAIN}\",\"internalPort\":8080,\"memoryLimitMb\":128}" \
    > /tmp/deploy.json || { cat /tmp/deploy.json; fail "the app that sleeps did not launch"; }
  api PATCH "/api/apps/${NAP}" '{"sleepAfterHours":1}' >/dev/null || fail "sleeping could not be turned on"
  wait_for 120 "the web address of the app answering" nap_answers

  step "Let it fall asleep and open its page"
  fall_asleep
  visit / -H "Accept: text/html" | grep "This app is waking up" >/dev/null || fail "the visitor did not see that the app wakes up"
  wait_for 90 "the page opening after the nap" nap_answers
  wait_for 10 "the app being called running again" nap_is running

  step "Let it fall asleep again"
  fall_asleep
}

send_webhook() {
  step "Send the sleeping app a message, as other websites do"
  nap_is asleep || fail "the app is not asleep before the message"
  local secret answer
  secret="$(openssl rand -hex 16)"
  # Once only: whoever sends it does not try again.
  answer="$(visit /hook --fail -X POST -H "Content-Type: application/json" --data "{\"word\":\"${secret}\"}")" \
    || fail "the message to the sleeping app did not arrive"
  printf '%s' "${answer}" | python3 -I -c '
import json, sys
seen = json.load(sys.stdin)
wanted = ("POST", "/hook", json.dumps({"word": sys.argv[1]}, separators=(",", ":")))
sys.exit((seen["method"], seen["path"], seen["body"]) != wanted)' "${secret}" \
    || fail "the message arrived changed or without its content"
  wait_for 10 "the app being called running again" nap_is running

  step "Stop the app: that is not the same as asleep"
  api POST "/api/apps/${NAP}/stop" >/dev/null || fail "the app could not be stopped"
  nap_is stopped || fail "the stopped app is not called stopped"
  if visit / --fail >/dev/null 2>&1; then fail "the stopped app answered a visit"; fi
  sleep 5
  if nap_runs || ! nap_is stopped; then fail "a visit started an app that was stopped on purpose"; fi
}

install_and_use() {
  step "Look at the web ports before the install"
  web_ports

  step "Install VPSAgent"
  bash "${INSTALLER}" || fail "the installer stopped"
  check_running
  check_temp_on_disk

  step "Set the dashboard password"
  local claim passphrase
  claim="$(sed -n 's/^VPSAGENT_CLAIM_TOKEN=//p' "${ROOT}/.env")"
  passphrase="$(openssl rand -hex 16)"
  api POST /api/setup/claim "{\"claimToken\":\"${claim}\",\"passphrase\":\"${passphrase}\"}" >/dev/null

  step "Launch an app from GitHub"
  api POST /api/apps "{\"slug\":\"${SLUG}\",\"name\":\"Sample\",\"sourceType\":\"git\",\"gitRepoUrl\":\"${SAMPLE_REPO}\",\"noDomain\":true,\"memoryLimitMb\":128}" \
    > /tmp/deploy.json || { cat /tmp/deploy.json; fail "the app did not launch"; }
  wait_for 120 "the app answering" app_answers

  step "Back up the app"
  api POST "/api/apps/${SLUG}/backup" > /var/tmp/backup.tar.gz || fail "the backup did not work"
  tar -tzf /var/tmp/backup.tar.gz | grep -q docker-compose.yml || fail "the backup is empty"

  step "Run the installer again (this is also how a manual update works)"
  local before
  before="$(sha256sum < "${ROOT}/.env")"
  bash "${INSTALLER}" >/dev/null
  [[ "$(sha256sum < "${ROOT}/.env")" == "${before}" ]] || fail "installing again changed the saved secrets"
  check_running
  api GET "/api/apps/${SLUG}" >/dev/null || fail "installing again lost the app or the password"
  wait_for 60 "the app answering after installing again" app_answers

  update_and_survive_a_broken_one

  sleep_and_open
}

case "${1:-}" in
  install) install_and_use ;;
  after-restart)
    step "Check that everything came back after a restart"
    check_running
    wait_for 180 "the app answering after a restart" app_answers
    wait_for 60 "the web server answering after a restart" caddy_answers
    if nap_runs || ! nap_is asleep; then fail "the sleeping app did not stay asleep during the restart"; fi
    send_webhook
    ;;
  webhook) send_webhook ;;
  *) echo "Usage: check.sh install | after-restart | webhook" >&2; exit 2 ;;
esac
step "OK"
