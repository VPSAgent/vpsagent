#!/usr/bin/env bash
# Runs as root INSIDE a fresh throwaway server and uses VPSAgent like an owner would.
# Never run it on a server you use: it installs VPSAgent and sets a random password.
#
#   check.sh install        install, set a password, launch an app, back it up, install again
#   check.sh after-restart  check that everything came back by itself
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
COOKIES="$(mktemp)"
trap 'rm -f "${COOKIES}"' EXIT

# What uses the two web ports, which VPSAgent needs for itself.
web_ports() { ss -tanp '( sport = :80 or sport = :443 )' || true; }

step() { printf '\n[check] %s\n' "$1"; }
fail() {
  printf '\n[check] FAILED: %s\n' "$1" >&2
  systemctl status vpsagent-runtime --no-pager -n 30 >&2 || true
  docker ps -a >&2 || true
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

# api <method> <path> [json]
api() {
  curl -sS --fail-with-body --max-time 900 -b "${COOKIES}" -c "${COOKIES}" -X "$1" \
    -H "Origin: ${API}" -H "Content-Type: application/json" ${3:+--data "$3"} "${API}$2"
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
}

case "${1:-}" in
  install) install_and_use ;;
  after-restart)
    step "Check that everything came back after a restart"
    check_running
    wait_for 180 "the app answering after a restart" app_answers
    ;;
  *) echo "Usage: check.sh install | after-restart" >&2; exit 2 ;;
esac
step "OK"
