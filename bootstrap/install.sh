#!/usr/bin/env bash
set -euo pipefail

# VPSAgent — Lean One-Command Installer for Ubuntu LTS and Debian
# Usage (from an authenticated clone as a standard user — works for private repos):
#   git clone git@github.com:VPSAgent/vpsagent.git "$HOME/vpsagent"
#   sudo bash "$HOME/vpsagent/bootstrap/install.sh" [--domain vps.yourdomain.com --email you@yourdomain.com]
# Usage (when repository or release asset is public):
#   curl -fsSL https://raw.githubusercontent.com/VPSAgent/vpsagent/main/bootstrap/install.sh | sudo bash
# Usage (add this server to your main dashboard; copy the command from Add server):
#   curl -fsSL .../install.sh | sudo bash -s -- --join vpsjoin_...

VPSAGENT_ROOT="${VPSAGENT_ROOT:-/var/lib/vpsagent}"
VPSAGENT_REPO_URL="${VPSAGENT_REPO_URL:-https://github.com/VPSAgent/vpsagent.git}"
VPSAGENT_REPO_REF="${VPSAGENT_REPO_REF:-main}"
VPSAGENT_REPO_DIR="${VPSAGENT_REPO_DIR:-/opt/vpsagent}"
CORE_NETWORK="${CORE_NETWORK:-vpsagent-core}"

# On Debian, `su` keeps the normal user's PATH, which has no ufw, sysctl, mkswap or swapon in it.
export PATH="${PATH}:/usr/local/sbin:/usr/sbin:/sbin"
export DEBIAN_FRONTEND="${DEBIAN_FRONTEND:-noninteractive}"
export NEEDRESTART_MODE="${NEEDRESTART_MODE:-a}"

FORCE_OVERWRITE="false"
ARG_DOMAIN=""
ARG_EMAIL=""
ARG_TAILSCALE="false"
ARG_NO_SWAP="${VPSAGENT_SKIP_SWAP:-false}"
ARG_HOST_ADMIN=""
# Read the one-time join code, then drop it from the environment so no child process inherits it.
ARG_JOIN_CODE="${VPSAGENT_JOIN_CODE:-}"
export -n ARG_JOIN_CODE
unset VPSAGENT_JOIN_CODE
JOIN_ORIGIN=""
JOIN_HOST=""
SETUP_BASE_URL="http://127.0.0.1:3002"
CORE_HEALTH_WAIT_SECONDS=180
JOIN_POLL_SECONDS=3
JOIN_WAIT_SECONDS=1200
LINK_WAIT_SECONDS=60
CORE_HTTP_STATUS=""
CORE_HTTP_BODY=""
CORE_CLAIMED=""
CORE_MANAGED_BY=""
# True once the link to the earlier main server turned out not to work.
CORE_LINK_LOST="false"
APT_BASE_DEPS_READY="${APT_BASE_DEPS_READY:-false}"

OS_RELEASE_PATH="${VPSAGENT_OS_RELEASE_PATH:-/etc/os-release}"
# Set by require_supported_os. OS_ID is also the folder name on the Docker and Tailscale servers.
OS_ID=""
OS_CODENAME=""

SWAPFILE_PATH="${VPSAGENT_SWAPFILE:-/swapfile}"
MEMINFO_PATH="${VPSAGENT_MEMINFO_PATH:-/proc/meminfo}"
FSTAB_PATH="${VPSAGENT_FSTAB_PATH:-/etc/fstab}"
SWAP_SYSCTL_PATH="${VPSAGENT_SWAP_SYSCTL_PATH:-/etc/sysctl.d/99-vpsagent-swap.conf}"

TAILSCALE_BACKEND_STATE=""
TAILSCALE_IP=""
TAILSCALE_DNS_NAME=""
TAILSCALE_SERVE_URL=""
TAILSCALE_SERVE_CONFLICT=""

SOURCE_PATH="${BASH_SOURCE[0]:-}"
if [[ -n "${SOURCE_PATH}" && -f "${SOURCE_PATH}" ]]; then
  SCRIPT_DIR="$(cd "$(dirname "${SOURCE_PATH}")" && pwd)"
  REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
else
  SCRIPT_DIR=""
  REPO_ROOT=""
fi

log() {
  printf '[vpsagent-install] %s\n' "$1"
}

die() {
  printf 'Error: %s\n' "$1" >&2
  exit 1
}

parse_args() {
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --domain)
        ARG_DOMAIN="${2:-}"
        shift 2
        ;;
      --email)
        ARG_EMAIL="${2:-}"
        shift 2
        ;;
      --tailscale)
        ARG_TAILSCALE="true"
        shift
        ;;
      --join)
        if [[ -z "${2:-}" || "${2:-}" == --* ]]; then
          die "--join needs the join code after it. Copy the whole command from your main dashboard under Add server."
        fi
        ARG_JOIN_CODE="$2"
        shift 2
        ;;
      --force)
        FORCE_OVERWRITE="true"
        shift
        ;;
      --no-swap)
        ARG_NO_SWAP="true"
        shift
        ;;
      --enable-host-admin)
        if [[ "${ARG_HOST_ADMIN}" == "false" ]]; then
          echo "Error: cannot use --enable-host-admin and --disable-host-admin together." >&2
          exit 1
        fi
        ARG_HOST_ADMIN="true"
        shift
        ;;
      --disable-host-admin)
        if [[ "${ARG_HOST_ADMIN}" == "true" ]]; then
          echo "Error: cannot use --enable-host-admin and --disable-host-admin together." >&2
          exit 1
        fi
        ARG_HOST_ADMIN="false"
        shift
        ;;
      --help|-h)
        cat <<'EOF'
VPSAgent — One-Command Installer for Ubuntu LTS and Debian

Options:
  --domain <host>       Optional dashboard domain for automatic HTTPS (e.g. vps.yourdomain.com)
  --email <email>       Optional Let's Encrypt notice email
  --tailscale           Install Tailscale and configure private HTTPS without needing a domain
                        (optional env var VPSAGENT_TAILSCALE_AUTHKEY for headless sign-in)
  --join <code>         Add this server to your main dashboard (get the code there under
                        Add server). To keep the code out of your shell history, set
                        the env var VPSAGENT_JOIN_CODE instead. Cannot be used with --domain.
  --enable-host-admin   Allow host-level admin actions (host shell commands, file writes/deletes,
                        service changes, Docker cleanup). Off by default.
  --disable-host-admin  Turn off host-level admin actions (default). Re-running without either
                        flag keeps your previous choice.
  --force               Overwrite existing config and systemd unit files
  --no-swap             Do not add a swap file on small (<4 GB RAM) servers
  --help, -h            Show this help text
EOF
        exit 0
        ;;
      *)
        # A join code broken over two lines arrives as an extra word: never echo it.
        if [[ -n "${ARG_JOIN_CODE}" || "$1" == *vpsjoin_* ]]; then
          die "there is an unexpected extra word in the command. If you pasted a join code, make sure it is in one piece right after --join."
        fi
        echo "Unknown option: $1" >&2
        exit 1
        ;;
    esac
  done
}

# Checks the join code before anything on this server is changed. Never prints the code.
validate_join_options() {
  if [[ -z "${ARG_JOIN_CODE}" ]]; then
    return 0
  fi
  if [[ -n "${ARG_DOMAIN}" ]]; then
    die "--join and --domain cannot be used together. A server you add to your main dashboard does not need its own dashboard address. Run the command again without --domain. (You can still give each app its own domain later.)"
  fi
  ARG_JOIN_CODE="${ARG_JOIN_CODE//[[:space:]]/}"
  if [[ "${ARG_JOIN_CODE}" != vpsjoin_* ]]; then
    die "this is not a VPSAgent join code (it should start with vpsjoin_). Copy the whole command from your main dashboard under Add server."
  fi
  if ! command -v python3 >/dev/null 2>&1; then
    return 0 # Checked in full by main() as soon as python3 is installed.
  fi

  local parsed="" result=""
  parsed="$(printf '%s' "${ARG_JOIN_CODE}" | python3 -c '
import base64, ipaddress, json, re, sys
from urllib.parse import urlsplit


def stop(kind):
    print(kind)
    raise SystemExit(0)


raw = sys.stdin.read()[len("vpsjoin_"):]
if len(raw) > 4096 or not re.fullmatch(r"[A-Za-z0-9_-]+", raw):
    stop("damaged")
try:
    data = json.loads(base64.urlsafe_b64decode(raw + "=" * (-len(raw) % 4)).decode("utf-8"))
except (ValueError, RecursionError):
    stop("damaged")
if not isinstance(data, dict):
    stop("damaged")
version = data.get("v")
if type(version) is int and version > 1:
    stop("version")
origin, invite_id, code = data.get("o"), data.get("i"), data.get("c")
if type(version) is not int or version != 1:
    stop("damaged")
if not all(isinstance(value, str) for value in (origin, invite_id, code)):
    stop("damaged")
if not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", invite_id):
    stop("damaged")
if not re.fullmatch(r"[A-Za-z0-9_-]{16,128}", code):
    stop("damaged")

# Exactly https://host[:port], where host is a name or a bracketed IPv6 address.
match = re.fullmatch(
    r"https://([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::([0-9]{1,5}))?/?", origin
)
if not match:
    stop("origin")
host = match.group(1).lower().rstrip(".")
port = int(match.group(2) or 443)
if not 1 <= port <= 65535:
    stop("origin")
try:
    address = ipaddress.ip_address(host.strip("[]"))
except ValueError:
    address = None
if address is not None:
    address = getattr(address, "ipv4_mapped", None) or address
    if address.is_loopback or address.is_unspecified or address.is_link_local:
        stop("origin")
elif (
    "." not in host
    or host.endswith(".localhost")
    or host.rsplit(".", 1)[-1].isdigit()
    or host.startswith("[")
):
    stop("origin")
print("ok")
print(f"https://{host}" + ("" if port == 443 else f":{port}"))
print(host)
' 2>/dev/null || true)"
  { IFS= read -r result; IFS= read -r JOIN_ORIGIN; IFS= read -r JOIN_HOST; } <<< "${parsed}" || true
  case "${result}" in
    ok) ;;
    version)
      die "this join code was made by a newer version of VPSAgent. Update this installer (or use the exact command shown by your main dashboard) and try again."
      ;;
    origin)
      die "this join code does not contain a usable https:// address for your main server. Set up HTTPS on the main server first, then create a new code under Add server."
      ;;
    *)
      die "this join code is incomplete or damaged. Part of it was probably cut off when copying. Copy the whole command again from your main dashboard under Add server."
      ;;
  esac
}

join_needs_tailscale() {
  [[ -n "${ARG_JOIN_CODE}" && "${JOIN_HOST}" == *.ts.net ]]
}

# Stops before any change when joining cannot work: no --tailscale for a private main server,
# or this server already has its own password or another main server.
check_join_possible() {
  refresh_core_state
  if [[ -z "${ARG_JOIN_CODE}" ]]; then
    return 0
  fi
  assert_join_allowed
  if join_needs_tailscale && [[ "${ARG_TAILSCALE}" != "true" ]]; then
    detect_tailscale_info
    if [[ "${TAILSCALE_BACKEND_STATE}" != "Running" ]]; then
      die "your main server (${JOIN_ORIGIN}) is only reachable over Tailscale, and this server is not connected to Tailscale. Run the same command again with --tailscale added at the end."
    fi
  fi
}

assert_join_allowed() {
  if [[ -n "${CORE_MANAGED_BY}" ]]; then
    if [[ "${CORE_MANAGED_BY}" != "${JOIN_ORIGIN}" && "${CORE_LINK_LOST}" != "true" ]]; then
      check_other_main_server
    fi
  elif [[ "${CORE_CLAIMED}" == "true" ]]; then
    die "this server already has its own dashboard and password, so the installer cannot add it for you. Sign in to this server's own dashboard, choose Add server, then Manage this server from there, and paste the join code. Nothing was changed by the join code."
  fi
}

# Another main server manages this one. Goes on only if that connection does not work any more.
check_other_main_server() {
  local link=0
  log "This server is managed from ${CORE_MANAGED_BY}. Checking if that still works..."
  wait_for_live_link || link=$?
  if (( link == 1 )); then
    CORE_MANAGED_BY=""
    assert_join_allowed
    return 0
  fi
  if (( link == 0 )); then
    print_emergency_access >&2
    die "this server is already managed from ${CORE_MANAGED_BY}, and that connection works. To leave, disconnect this server there first. (Or open its own dashboard as shown above and choose Main server connection.) Then run this command again."
  fi
  if (( link == 3 )); then
    die "this server is managed from ${CORE_MANAGED_BY}, and VPSAgent here did not say if that connection still works. Wait a minute and run this command again. Nothing was changed by the join code."
  fi
  if [[ "${CORE_CLAIMED}" == "true" ]]; then
    print_emergency_access >&2
    die "this server is managed from ${CORE_MANAGED_BY}, which does not answer, and it has its own password. Open its own dashboard as shown above, choose Main server connection, disconnect it, and paste the join code there."
  fi
  CORE_LINK_LOST="true"
  log "Note: ${CORE_MANAGED_BY} does not answer any more, so this server will leave it and join ${JOIN_ORIGIN}."
}

require_root() {
  if [[ "${EUID}" -ne 0 ]]; then
    echo "Error: run this installer with sudo (as root)." >&2
    exit 1
  fi
}

# Keep this list the same as in README.md, docs/01-getting-started.md and
# .github/workflows/fresh-servers.yml, which installs on each of these systems.
require_supported_os() {
  local supported="Ubuntu 22.04, 24.04 or 26.04, or Debian 12 or 13"
  if [[ ! -f "${OS_RELEASE_PATH}" ]]; then
    die "this system has no ${OS_RELEASE_PATH}, so the installer cannot tell what it is. VPSAgent needs ${supported}."
  fi
  local ID="" VERSION_ID="" VERSION_CODENAME="" PRETTY_NAME=""
  # shellcheck source=/dev/null
  source "${OS_RELEASE_PATH}"
  local name="${PRETTY_NAME:-${ID:-unknown} ${VERSION_ID}}"
  if [[ "${ID}" != "ubuntu" && "${ID}" != "debian" ]]; then
    die "VPSAgent does not run on this system yet (${name}). It needs ${supported}. Nothing was changed on this server."
  fi
  # Debian's test versions have no number.
  if [[ -z "${VERSION_CODENAME}" ]] \
    || { [[ "${ID}" == "debian" ]] && { [[ ! "${VERSION_ID}" =~ ^[0-9]+$ ]] || (( VERSION_ID < 12 )); }; }; then
    die "this version is not supported (${name}). VPSAgent needs ${supported}. Nothing was changed on this server."
  fi
  # The kind of the installed system, not of the chip: a 64-bit chip can run a 32-bit system.
  local chip=""
  chip="$(dpkg --print-architecture)"
  if [[ "${chip}" != "amd64" && "${chip}" != "arm64" ]]; then
    die "VPSAgent needs a 64-bit system for an Intel, AMD or ARM chip (this one is ${chip:-unknown}). Nothing was changed on this server."
  fi
  OS_ID="${ID}"
  OS_CODENAME="${VERSION_CODENAME}"
  log "Detected ${name} (${chip})"
  case "${ID}-${VERSION_ID}" in
    ubuntu-22.04 | ubuntu-24.04 | ubuntu-26.04 | debian-12 | debian-13) ;;
    *) log "Note: VPSAgent is not tested on this version. The tested ones are ${supported}." ;;
  esac
}

ensure_base_apt_prereqs() {
  if [[ "${APT_BASE_DEPS_READY}" == "true" ]]; then
    return
  fi
  if command -v dpkg >/dev/null 2>&1 && dpkg -s ca-certificates curl gnupg >/dev/null 2>&1; then
    APT_BASE_DEPS_READY="true"
    return
  fi
  apt-get update -y
  apt-get install -y ca-certificates curl gnupg
  APT_BASE_DEPS_READY="true"
}

ensure_packages() {
  local tool
  # Debian comes without ufw, also when all the others are there.
  for tool in git python3 curl openssl ufw; do
    if ! command -v "${tool}" >/dev/null 2>&1; then
      log "Installing prerequisite packages (git, python3, curl, openssl, ufw)..."
      apt-get update -y
      apt-get install -y ca-certificates curl gnupg git python3 openssl ufw
      APT_BASE_DEPS_READY="true"
      return
    fi
  done
}

ensure_docker() {
  if command -v docker >/dev/null 2>&1 && docker compose version >/dev/null 2>&1; then
    if docker buildx version >/dev/null 2>&1; then
      log "Docker Engine, Compose v2, and Buildx already installed."
      return
    fi
    log "Docker Engine and Compose v2 found, but Docker Buildx is missing; installing Buildx..."
    if ! command -v apt-get >/dev/null 2>&1; then
      echo "Error: Docker Buildx is missing and apt-get is unavailable to install Buildx." >&2
      exit 1
    fi
    if ! apt-get update -y; then
      echo "Error: Docker Buildx is required for BuildKit builds, and apt-get update failed." >&2
      exit 1
    fi
    if ! (apt-get install -y docker-buildx-plugin || apt-get install -y docker-buildx) || ! docker buildx version >/dev/null 2>&1; then
      echo "Error: Docker Buildx is required for BuildKit builds, and installing Buildx (docker-buildx-plugin / docker-buildx) failed." >&2
      exit 1
    fi
    log "Docker Buildx installed successfully."
    return
  fi
  log "Installing Docker Engine and Docker Compose v2..."
  ensure_base_apt_prereqs
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL "https://download.docker.com/linux/${OS_ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
    "$(dpkg --print-architecture)" "${OS_ID}" "${OS_CODENAME}" > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
  systemctl enable --now docker
}

ensure_tailscale() {
  if [[ "${ARG_TAILSCALE}" != "true" ]]; then
    return
  fi
  if ! command -v tailscale >/dev/null 2>&1; then
    log "Installing Tailscale for private HTTPS access..."
    ensure_base_apt_prereqs
    install -m 0755 -d /usr/share/keyrings
    local packages="https://pkgs.tailscale.com/stable/${OS_ID}/${OS_CODENAME}"
    curl -fsSL "${packages}.noarmor.gpg" -o /usr/share/keyrings/tailscale-archive-keyring.gpg
    curl -fsSL "${packages}.tailscale-keyring.list" -o /etc/apt/sources.list.d/tailscale.list
    apt-get update -y
    apt-get install -y tailscale
  else
    log "Tailscale is already installed."
  fi
  systemctl enable --now tailscaled || true
}

# Prints one word: ok, signed-out, or other-network.
join_tailscale_state() {
  { tailscale status --json 2>/dev/null || true; } | python3 -c '
import json, sys

host = sys.argv[1]
try:
    status = json.load(sys.stdin)
    running = status.get("BackendState") == "Running"
except (ValueError, AttributeError):
    running = False
if not running:
    print("signed-out")
    raise SystemExit(0)


def name(node):
    return str((node or {}).get("DNSName") or "").rstrip(".").lower()


own_network = name(status.get("Self")).partition(".")[2]
# A main server shared from another Tailscale network shows up as a peer.
peers = {name(peer) for peer in (status.get("Peer") or {}).values()}
print("ok" if host.partition(".")[2] == own_network or host in peers else "other-network")
' "${JOIN_HOST}"
}

# A *.ts.net main server is private: this server must be on the same Tailscale network.
# Runs before the slow build, and before the core container copies the host DNS settings.
ensure_join_tailscale() {
  if [[ -z "${ARG_JOIN_CODE}" ]] || { ! join_needs_tailscale && [[ "${ARG_TAILSCALE}" != "true" ]]; }; then
    return 0
  fi
  local state=""
  state="$(join_tailscale_state)"
  if [[ "${state}" == "signed-out" && -n "${VPSAGENT_TAILSCALE_AUTHKEY:-}" ]]; then
    tailscale_up_with_authkey || log "Note: Tailscale sign-in with the provided key did not finish."
    state="$(join_tailscale_state)"
  fi
  if ! join_needs_tailscale; then
    return 0 # Tailscale was asked for, but this main server is reachable without it.
  fi
  case "${state}" in
    ok)
      log "Connected to the same Tailscale network as your main server."
      ;;
    other-network)
      die "this server is signed in to a different Tailscale network than your main server (${JOIN_ORIGIN}). Run 'sudo tailscale logout', then 'sudo tailscale up' and sign in with the account your main server uses. Then run the same install command again."
      ;;
    *)
      die "this server is not signed in to Tailscale yet, so it cannot reach your main server (${JOIN_ORIGIN}).
  1. Run: sudo tailscale up
  2. Open the link it shows and sign in with the same Tailscale account as your main server.
  3. Run the same install command again (if the code has expired, get a new one).
  Hands-free way: create an auth key in the Tailscale admin page and set VPSAGENT_TAILSCALE_AUTHKEY when you run the installer."
      ;;
  esac
}

cleanup_apt_cache() {
  local apt_lists_dir="${VPSAGENT_APT_LISTS_DIR:-/var/lib/apt/lists}"
  if command -v apt-get >/dev/null 2>&1; then
    apt-get clean
    rm -rf "${apt_lists_dir:?}"/*
  fi
}

ensure_repo_checkout() {
  if [[ -n "${REPO_ROOT}" && -f "${REPO_ROOT}/bootstrap/docker-compose.core.yml" && -f "${REPO_ROOT}/bootstrap/runtime-bridge.py" ]]; then
    return
  fi
  if [[ -d "${VPSAGENT_REPO_DIR}/.git" ]]; then
    log "Updating VPSAgent repository in ${VPSAGENT_REPO_DIR}..."
    git -C "${VPSAGENT_REPO_DIR}" fetch --depth 1 origin "${VPSAGENT_REPO_REF}"
    git -C "${VPSAGENT_REPO_DIR}" checkout -B "${VPSAGENT_REPO_REF}" "origin/${VPSAGENT_REPO_REF}"
  else
    log "Cloning VPSAgent into ${VPSAGENT_REPO_DIR}..."
    git clone --depth 1 --branch "${VPSAGENT_REPO_REF}" "${VPSAGENT_REPO_URL}" "${VPSAGENT_REPO_DIR}"
  fi
  REPO_ROOT="${VPSAGENT_REPO_DIR}"
  SCRIPT_DIR="${REPO_ROOT}/bootstrap"
}

# Small VPS plans (1-2 GB RAM) often run out of memory while building apps.
# Adds a modest swap file once, only when no swap exists and the disk has room.
ensure_swap() {
  if [[ "${ARG_NO_SWAP}" == "true" ]]; then
    log "Skipping swap setup (--no-swap)."
    return 0
  fi
  if [[ -n "$(swapon --show --noheadings 2>/dev/null || true)" ]]; then
    log "Swap already configured; leaving it unchanged."
    return 0
  fi
  if [[ -e "${SWAPFILE_PATH}" ]]; then
    log "Warning: ${SWAPFILE_PATH} already exists but is not active swap; leaving it untouched."
    return 0
  fi

  local mem_kb
  mem_kb="$(awk '/^MemTotal:/ {print $2}' "${MEMINFO_PATH}" 2>/dev/null || true)"
  if [[ -z "${mem_kb}" || ! "${mem_kb}" =~ ^[0-9]+$ ]]; then
    log "Warning: could not read total memory; skipping swap setup."
    return 0
  fi
  if (( mem_kb >= 4 * 1024 * 1024 )); then
    log "Server has 4 GB+ RAM; swap not needed."
    return 0
  fi

  local swap_mb=1024
  if (( mem_kb < 2 * 1024 * 1024 )); then
    swap_mb=2048
  fi

  local free_mb
  free_mb="$(df -Pm "$(dirname "${SWAPFILE_PATH}")" 2>/dev/null | awk 'NR==2 {print $4}' || true)"
  if [[ -z "${free_mb}" || ! "${free_mb}" =~ ^[0-9]+$ ]] || (( free_mb < swap_mb + 2048 )); then
    log "Warning: not enough free disk space for a ${swap_mb} MB swap file; skipping."
    return 0
  fi

  log "Adding ${swap_mb} MB swap file at ${SWAPFILE_PATH} (helps app builds on small servers)..."
  if ! { fallocate -l "${swap_mb}M" "${SWAPFILE_PATH}" 2>/dev/null \
      || dd if=/dev/zero of="${SWAPFILE_PATH}" bs=1M count="${swap_mb}" status=none; } \
    || ! chmod 600 "${SWAPFILE_PATH}" \
    || ! mkswap "${SWAPFILE_PATH}" >/dev/null \
    || ! swapon "${SWAPFILE_PATH}"; then
    log "Warning: this server does not allow swap files (common on container-based VPS); continuing without swap."
    rm -f "${SWAPFILE_PATH}"
    return 0
  fi

  if ! awk -v p="${SWAPFILE_PATH}" '$1 == p { found = 1 } END { exit !found }' "${FSTAB_PATH}" 2>/dev/null; then
    # Never glue our entry onto an existing last line that lacks a trailing newline.
    if [[ -s "${FSTAB_PATH}" && -n "$(tail -c 1 "${FSTAB_PATH}")" ]]; then
      printf '\n' >> "${FSTAB_PATH}"
    fi
    printf '%s none swap sw 0 0\n' "${SWAPFILE_PATH}" >> "${FSTAB_PATH}"
  fi
  printf 'vm.swappiness=10\n' > "${SWAP_SYSCTL_PATH}"
  sysctl -q -p "${SWAP_SYSCTL_PATH}" >/dev/null 2>&1 || true
}

detect_public_ip() {
  local ip=""
  for probe in "https://api.ipify.org" "https://ipv4.icanhazip.com"; do
    ip="$(curl -fsS --max-time 3 "${probe}" 2>/dev/null | tr -d '[:space:]' || true)"
    if [[ "${ip}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
      printf '%s' "${ip}"
      return
    fi
  done
}

configure_firewall() {
  local ssh_port="22"
  if [[ -f /etc/ssh/sshd_config ]]; then
    ssh_port="$(awk '/^[[:space:]]*Port[[:space:]]+[0-9]+/ {print $2; exit}' /etc/ssh/sshd_config || true)"
    ssh_port="${ssh_port:-22}"
  fi
  log "Configuring UFW firewall (allowing SSH ${ssh_port}/tcp, 80/tcp, 443/tcp)..."
  ufw default deny incoming
  ufw default allow outgoing
  ufw allow "${ssh_port}/tcp"
  ufw allow 80/tcp
  ufw allow 443/tcp
  # A managed server only calls out to its main server, so it needs no private dashboard access.
  if [[ -z "${ARG_JOIN_CODE}" && -z "${CORE_MANAGED_BY}" ]] \
    && { [[ "${ARG_TAILSCALE}" == "true" ]] || command -v tailscale >/dev/null 2>&1; }; then
    ufw allow in on tailscale0 || true
  fi
  ufw --force enable
}

write_core_caddy_route() {
  local core_route="${VPSAGENT_ROOT}/caddy/core.d/dashboard.caddy"
  if [[ -n "${ARG_DOMAIN}" ]]; then
    local tls_line=""
    if [[ -n "${ARG_EMAIL}" ]]; then
      tls_line="	tls ${ARG_EMAIL}"$'\n'
    fi
    cat > "${core_route}" <<EOF
# Managed by VPSAgent Installer / Host Runtime Bridge (Core Dashboard & MCP)
${ARG_DOMAIN} {
${tls_line}	encode zstd gzip
	request_body {
		max_size 2MB
	}
	handle /mcp {
		reverse_proxy vpsagent-core:3001 {
			flush_interval -1
		}
	}
	handle {
		reverse_proxy vpsagent-core:3001
	}
}
EOF
    chmod 644 "${core_route}"
  elif [[ ! -f "${core_route}" || "${FORCE_OVERWRITE}" == "true" ]]; then
    cp "${SCRIPT_DIR}/caddy/core.d/dashboard.caddy" "${core_route}"
    chmod 644 "${core_route}"
  fi
}

upsert_env_var() {
  local file="$1"
  local key="$2"
  local val="$3"
  local tmp_file
  tmp_file="$(mktemp "${VPSAGENT_ROOT}/.env.tmp.XXXXXX")"
  chmod 600 "${tmp_file}"
  ENV_KEY="${key}" ENV_VAL="${val}" awk '
    BEGIN {
      k = ENVIRON["ENV_KEY"]
      v = ENVIRON["ENV_VAL"]
      updated = 0
    }
    index($0, k "=") == 1 {
      print k "=" v
      updated = 1
      next
    }
    { print }
    END {
      if (!updated) {
        print k "=" v
      }
    }
  ' "${file}" > "${tmp_file}"
  mv "${tmp_file}" "${file}"
  chmod 600 "${file}"
}

prepare_state_and_secrets() {
  log "Preparing ${VPSAGENT_ROOT} directories and secrets..."
  mkdir -p "${VPSAGENT_ROOT}/data" "${VPSAGENT_ROOT}/config" "${VPSAGENT_ROOT}/apps" \
    "${VPSAGENT_ROOT}/run" "${VPSAGENT_ROOT}/caddy/core.d" "${VPSAGENT_ROOT}/caddy/apps.d"
  chmod 750 "${VPSAGENT_ROOT}" "${VPSAGENT_ROOT}/config" "${VPSAGENT_ROOT}/run" "${VPSAGENT_ROOT}/apps"
  chown 0:1000 "${VPSAGENT_ROOT}/run"
  chown 1000:1000 "${VPSAGENT_ROOT}/data" "${VPSAGENT_ROOT}/config" "${VPSAGENT_ROOT}/apps"

  PUBLIC_IP="$(detect_public_ip || true)"
  ENV_FILE="${VPSAGENT_ROOT}/.env"
  local existing_host_admin=""
  if [[ -f "${ENV_FILE}" ]]; then
    existing_host_admin="$(awk -F= '/^VPSAGENT_ENABLE_HOST_ADMIN=/{print $2; exit}' "${ENV_FILE}" || true)"
  fi

  if [[ ! -f "${ENV_FILE}" || "${FORCE_OVERWRITE}" == "true" ]]; then
    RUNTIME_TOKEN="$(openssl rand -hex 32)"
    SESSION_SECRET="$(openssl rand -hex 32)"
    ENCRYPTION_SECRET="$(openssl rand -hex 32)"
    CLAIM_TOKEN="$(openssl rand -hex 18)"
    DOMAIN_VAL="${ARG_DOMAIN:-localhost}"
    EMAIL_VAL="${ARG_EMAIL:-admin@example.com}"
    HOST_ADMIN_VAL="${ARG_HOST_ADMIN:-${existing_host_admin:-false}}"

    cat > "${ENV_FILE}" <<EOF
VPSAGENT_REPO_DIR=${REPO_ROOT}
VPSAGENT_DOMAIN=${DOMAIN_VAL}
VPSAGENT_ACME_EMAIL=${EMAIL_VAL}
VPSAGENT_PUBLIC_IP=${PUBLIC_IP}
VPSAGENT_RUNTIME_TOKEN=${RUNTIME_TOKEN}
VPSAGENT_SESSION_SECRET=${SESSION_SECRET}
VPSAGENT_ENCRYPTION_SECRET=${ENCRYPTION_SECRET}
VPSAGENT_CLAIM_TOKEN=${CLAIM_TOKEN}
VPSAGENT_RUNTIME_SOCKET=${VPSAGENT_ROOT}/run/runtime.sock
VPSAGENT_APPS_ROOT=${VPSAGENT_ROOT}/apps
VPSAGENT_CADDY_CORE_DIR=${VPSAGENT_ROOT}/caddy/core.d
VPSAGENT_CADDY_APPS_DIR=${VPSAGENT_ROOT}/caddy/apps.d
VPSAGENT_CADDY_CONTAINER=vpsagent-caddy
VPSAGENT_ENABLE_HOST_ADMIN=${HOST_ADMIN_VAL}
EOF
    chmod 600 "${ENV_FILE}"
  else
    # Preserve existing secrets on upgrade, update VPSAGENT_REPO_DIR to the checkout
    # launching this installer so vpsagent-core rebuilds from the current revision,
    # and backfill any newly added non-secret keys.
    CLAIM_TOKEN="$(awk -F= '/^VPSAGENT_CLAIM_TOKEN=/{print $2; exit}' "${ENV_FILE}" || true)"
    if [[ -z "${CLAIM_TOKEN}" && -n "${ARG_JOIN_CODE}" ]]; then
      CLAIM_TOKEN="$(openssl rand -hex 18)"
      upsert_env_var "${ENV_FILE}" "VPSAGENT_CLAIM_TOKEN" "${CLAIM_TOKEN}"
    fi
    upsert_env_var "${ENV_FILE}" "VPSAGENT_REPO_DIR" "${REPO_ROOT}"
    if ! grep -q '^VPSAGENT_CADDY_CORE_DIR=' "${ENV_FILE}"; then
      upsert_env_var "${ENV_FILE}" "VPSAGENT_CADDY_CORE_DIR" "${VPSAGENT_ROOT}/caddy/core.d"
    fi
    if [[ -n "${ARG_HOST_ADMIN}" ]]; then
      upsert_env_var "${ENV_FILE}" "VPSAGENT_ENABLE_HOST_ADMIN" "${ARG_HOST_ADMIN}"
    elif ! grep -q '^VPSAGENT_ENABLE_HOST_ADMIN=' "${ENV_FILE}"; then
      upsert_env_var "${ENV_FILE}" "VPSAGENT_ENABLE_HOST_ADMIN" "false"
    fi
  fi

  cp "${SCRIPT_DIR}/Caddyfile" "${VPSAGENT_ROOT}/Caddyfile"
  cp "${SCRIPT_DIR}/docker-compose.core.yml" "${VPSAGENT_ROOT}/docker-compose.yml"
  # apps.d/ holds live per-app routes (an app may own 00-default.caddy); only seed
  # the placeholder on a fresh install or with --force, never on a rerun/upgrade.
  if [[ ! -f "${VPSAGENT_ROOT}/caddy/apps.d/00-default.caddy" || "${FORCE_OVERWRITE}" == "true" ]]; then
    cp "${SCRIPT_DIR}/caddy/apps.d/00-default.caddy" "${VPSAGENT_ROOT}/caddy/apps.d/00-default.caddy"
  fi
  write_core_caddy_route
  install -m 0750 "${SCRIPT_DIR}/runtime-bridge.py" "${VPSAGENT_ROOT}/runtime-bridge.py"
  ACTIVE_SOURCE_ROOT="${VPSAGENT_ROOT}" ACTIVE_SOURCE_REPO="${REPO_ROOT}" python3 - <<'PY'
import datetime
import json
import os

root = os.environ["ACTIVE_SOURCE_ROOT"]
repo = os.path.abspath(os.environ["ACTIVE_SOURCE_REPO"])
path = os.path.join(root, "active-source.json")
if os.path.islink(path):
    raise SystemExit(f"Refusing to overwrite symlink {path}")
tmp_path = os.path.join(root, f".active-source.json.tmp.{os.getpid()}")
with open(tmp_path, "w", encoding="utf-8") as fh:
    json.dump(
        {
            "repoDir": repo,
            "updatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        },
        fh,
        indent=2,
    )
    fh.write("\n")
os.chmod(tmp_path, 0o644)
os.replace(tmp_path, path)
PY
}

configure_runtime_bridge_service() {
  local unit_file="/etc/systemd/system/vpsagent-runtime.service"
  log "Installing and starting host Runtime Bridge daemon (${unit_file})..."
  cat > "${unit_file}" <<EOF
[Unit]
Description=VPSAgent Host Runtime Bridge
After=network-online.target docker.service
Requires=docker.service

[Service]
Type=simple
EnvironmentFile=${VPSAGENT_ROOT}/.env
ExecStart=/usr/bin/python3 -O ${VPSAGENT_ROOT}/runtime-bridge.py
Restart=always
RestartSec=3
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
EOF
  chmod 644 "${unit_file}"
  systemctl daemon-reload
  systemctl enable vpsagent-runtime.service
  systemctl restart vpsagent-runtime.service
  wait_for_runtime_bridge
}

wait_for_runtime_bridge() {
  local sock="${VPSAGENT_ROOT}/run/runtime.sock"
  log "Verifying restarted host Runtime Bridge health on ${sock}..."
  local tries=0
  while (( tries < 100 )); do
    if [[ -S "${sock}" ]] && curl --unix-socket "${sock}" -fsS --max-time 2 http://localhost/health | grep -q '"ok"[[:space:]]*:[[:space:]]*true'; then
      log "Host Runtime Bridge is healthy and accepting requests."
      return 0
    fi
    tries=$((tries + 1))
    sleep 0.15
  done
  echo "Error: host Runtime Bridge did not become healthy on ${sock} after restart." >&2
  systemctl status vpsagent-runtime.service --no-pager >&2 || true
  exit 1
}

core_compose() {
  DOCKER_BUILDKIT=1 COMPOSE_DOCKER_CLI_BUILD=1 VPSAGENT_REPO_DIR="${REPO_ROOT}" docker compose --project-directory "${VPSAGENT_ROOT}" \
    -f "${VPSAGENT_ROOT}/docker-compose.yml" \
    --env-file "${VPSAGENT_ROOT}/.env" "$@"
}

resolve_prebuilt_core_image() {
  if [[ "${VPSAGENT_SKIP_PREBUILT_IMAGE:-0}" == "1" ]]; then
    return 1
  fi
  if [[ -n "${VPSAGENT_CORE_IMAGE:-}" ]]; then
    printf '%s\n' "${VPSAGENT_CORE_IMAGE}"
    return 0
  fi
  if [[ "${VPSAGENT_REPO_REF:-}" =~ ^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z._-]+)?$ ]]; then
    local repo_url="${VPSAGENT_REPO_URL:-https://github.com/VPSAgent/vpsagent.git}"
    local owner=""
    if [[ "${repo_url}" =~ github\.com[:/]([A-Za-z0-9_.-]+)/[A-Za-z0-9_.-]+ ]]; then
      owner="${BASH_REMATCH[1],,}"
    fi
    if [[ -n "${owner}" ]]; then
      printf 'ghcr.io/%s/vpsagent-core:%s\n' "${owner}" "${VPSAGENT_REPO_REF}"
      return 0
    fi
  fi
  return 1
}

try_pull_prebuilt_core_image() {
  local prebuilt_image=""
  if ! prebuilt_image="$(resolve_prebuilt_core_image)"; then
    return 1
  fi
  log "Downloading prebuilt VPSAgent core image (${prebuilt_image})..."
  if docker pull "${prebuilt_image}" && docker tag "${prebuilt_image}" "vpsagent/core:local"; then
    return 0
  fi
  log "Prebuilt image unavailable; falling back to local build."
  return 1
}

start_core_stack() {
  if ! docker network inspect "${CORE_NETWORK}" >/dev/null 2>&1; then
    docker network create "${CORE_NETWORK}"
  fi
  local up_args=(up -d)
  if try_pull_prebuilt_core_image; then
    log "Starting VPSAgent core stack using prebuilt image (vpsagent-core + Caddy Auto-TLS)..."
    up_args=(up -d --no-build)
  else
    log "Building and starting VPSAgent core stack from ${REPO_ROOT} (vpsagent-core + Caddy Auto-TLS)..."
    core_compose build
  fi
  if ! core_compose "${up_args[@]}"; then
    # The apps must stay reachable when only the other container has a problem.
    reconnect_caddy_app_networks
    local problem
    problem="$(docker inspect -f '{{if not .State.Running}}{{.State.Error}}{{end}}' vpsagent-caddy vpsagent-core 2>/dev/null || true)"
    if [[ "${problem}" == *"address already in use"* || "${problem}" == *"port is already allocated"* ]]; then
      ss -tlnp '( sport = :80 or sport = :443 or sport = :3001 or sport = :3002 )' >&2 || true
      die "another program on this server uses a port that VPSAgent needs (80, 443, 3001 or 3002). The list above shows which one. Stop that program (often another web server, such as nginx or Apache), then run the installer again."
    fi
    die "VPSAgent could not start. The reason is in the lines above."
  fi
  reconnect_caddy_app_networks
}

# Re-running the installer can recreate the Caddy container, which drops the per-app
# networks the Runtime Bridge attached at runtime. Re-attach every routed app's network.
reconnect_caddy_app_networks() {
  local env_file="${VPSAGENT_ROOT}/.env"
  local apps_dir="${VPSAGENT_ROOT}/caddy/apps.d"
  local caddy_container="vpsagent-caddy"
  local value=""
  if [[ -f "${env_file}" ]]; then
    value="$(awk -F= '/^VPSAGENT_CADDY_APPS_DIR=/{print $2; exit}' "${env_file}" || true)"
    if [[ -n "${value}" ]]; then apps_dir="${value}"; fi
    value="$(awk -F= '/^VPSAGENT_CADDY_CONTAINER=/{print $2; exit}' "${env_file}" || true)"
    if [[ -n "${value}" ]]; then caddy_container="${value}"; fi
  fi
  if [[ ! -d "${apps_dir}" ]]; then
    return 0
  fi
  local route slug network out lowered
  for route in "${apps_dir}"/*.caddy; do
    if [[ ! -f "${route}" || -L "${route}" ]]; then continue; fi
    slug="$(basename "${route}" .caddy)"
    if [[ ! "${slug}" =~ ^[a-z0-9][a-z0-9-]{0,46}[a-z0-9]$ ]]; then continue; fi
    if ! grep -qF "reverse_proxy vpsagent-app-${slug}:" "${route}"; then continue; fi
    network="vpsagent-${slug}_app_net"
    if out="$(docker network connect "${network}" "${caddy_container}" 2>&1)"; then
      log "Re-attached Caddy to app network ${network}."
      continue
    fi
    lowered="${out,,}"
    if [[ "${lowered}" == *"already exists"* || "${lowered}" == *"already connected"* ]]; then
      continue
    elif [[ "${lowered}" == *"no such network"* || "${lowered}" == *"network ${network} not found"* ]]; then
      log "Skipped app network ${network} (app is not running)."
    else
      log "Warning: could not re-attach Caddy to ${network}: ${out}"
    fi
  done
}

detect_tailscale_info() {
  TAILSCALE_BACKEND_STATE=""
  TAILSCALE_IP=""
  TAILSCALE_DNS_NAME=""
  TAILSCALE_SERVE_URL=""
  TAILSCALE_SERVE_CONFLICT=""
  TAILSCALE_FUNNEL_ACTIVE="false"

  if ! command -v tailscale >/dev/null 2>&1; then
    return
  fi

  local status_json=""
  local serve_json=""
  status_json="$(tailscale status --json 2>/dev/null || true)"
  if [[ -z "${status_json}" ]]; then
    return
  fi
  serve_json="$(tailscale serve status --json 2>/dev/null || true)"

  local parsed_lines=""
  parsed_lines="$(
    TS_STATUS_JSON="${status_json}" TS_SERVE_JSON="${serve_json}" python3 - <<'PY' 2>/dev/null || true
import ipaddress
import json
import os
import re
from urllib.parse import urlsplit

KNOWN_TOKEN_RE = re.compile(
    r"\b(sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{10,}|github_pat_[A-Za-z0-9_]{12,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{20,}|vpsmcp_[A-Za-z0-9_-]{16,}|tskey-[a-z]+-[A-Za-z0-9_-]{8,})\b"
)


def sanitize_proxy_display(raw):
    cleaned = raw.strip()
    if not cleaned:
        return ""
    try:
        parts = urlsplit(cleaned)
    except ValueError:
        parts = None
    if parts is not None and parts.scheme and parts.netloc:
        has_userinfo = (
            parts.username is not None
            or parts.password is not None
            or "@" in parts.netloc
        )
        try:
            hostname = parts.hostname
            port = parts.port
        except ValueError:
            hostname = None
            port = None
        if hostname:
            host_part = f"[{hostname}]" if ":" in hostname else hostname
            host_port = f"{host_part}:{port}" if port is not None else host_part
        else:
            host_port = parts.netloc.rsplit("@", 1)[-1]
        prefix = "[REDACTED]@" if has_userinfo else ""
        sanitized = f"{parts.scheme}://{prefix}{host_port}{parts.path}"
        return KNOWN_TOKEN_RE.sub("[REDACTED]", sanitized)
    fallback = re.sub(
        r"([A-Za-z][A-Za-z0-9+.-]*://)[^/@\s]+@",
        r"\1[REDACTED]@",
        cleaned,
    )
    fallback = re.split(r"[?#]", fallback, maxsplit=1)[0]
    return KNOWN_TOKEN_RE.sub("[REDACTED]", fallback)


def is_matching_root_target(val):
    return val.strip().rstrip("/").lower() in (
        "http://127.0.0.1:3001",
        "http://localhost:3001",
    )


def is_matching_mcp_target(val):
    # Tailscale strips explicit mount prefixes before forwarding, so /mcp needs an upstream /mcp path.
    return val.strip().lower() in (
        "http://127.0.0.1:3001/mcp",
        "http://localhost:3001/mcp",
    )


try:
    st = json.loads(os.environ.get("TS_STATUS_JSON") or "{}")
except Exception:
    raise SystemExit(0)

if not isinstance(st, dict):
    raise SystemExit(0)

backend = str(st.get("BackendState") or "").strip()
self_info = st.get("Self") if isinstance(st.get("Self"), dict) else {}
raw_dns = str(self_info.get("DNSName") or "").strip().rstrip(".").lower()
raw_ips = self_info.get("TailscaleIPs")
if not isinstance(raw_ips, list):
    raw_ips = st.get("TailscaleIPs")
ts_ip = ""
if isinstance(raw_ips, list):
    for item in raw_ips:
        if isinstance(item, str) and item.strip():
            try:
                addr = ipaddress.ip_address(item.strip())
                if addr.version == 4:
                    ts_ip = str(addr)
                    break
                if not ts_ip:
                    ts_ip = str(addr)
            except ValueError:
                continue

cert_domains = st.get("CertDomains")
https_certs = (
    "true"
    if isinstance(cert_domains, list)
    and any(isinstance(d, str) and d.strip() for d in cert_domains)
    else "false"
)

serve_url = ""
serve_conflict = ""
funnel_active = False
raw_serve = os.environ.get("TS_SERVE_JSON") or ""
if raw_serve.strip():
    try:
        sv = json.loads(raw_serve)
    except Exception:
        sv = {}
    web = sv.get("Web") if isinstance(sv, dict) else None
    allow_funnel = sv.get("AllowFunnel") if isinstance(sv, dict) else None
    candidate_keys = []
    if isinstance(web, dict):
        if raw_dns and f"{raw_dns}:443" in web:
            candidate_keys.append(f"{raw_dns}:443")
        for k in web:
            if isinstance(k, str) and k.endswith(":443") and k not in candidate_keys:
                candidate_keys.append(k)
    if isinstance(allow_funnel, dict):
        for fk, fv in allow_funnel.items():
            if bool(fv) is True and isinstance(fk, str) and (
                fk in candidate_keys or fk.endswith(":443")
            ):
                funnel_active = True
                break
    if isinstance(web, dict):
        root_matched = False
        other_proxy = ""
        mcp_conflict = ""
        any_handler_key = ""
        funnel_siblings = []
        for k in candidate_keys:
            entry = web.get(k)
            if not isinstance(entry, dict):
                continue
            handlers = entry.get("Handlers")
            if not isinstance(handlers, dict):
                continue
            if handlers and not any_handler_key:
                any_handler_key = k
            root_h = handlers.get("/")
            if isinstance(root_h, dict):
                proxy = root_h.get("Proxy")
                if isinstance(proxy, str) and proxy.strip():
                    cleaned = proxy.strip()
                    if is_matching_root_target(cleaned):
                        root_matched = True
                    elif not other_proxy:
                        other_proxy = sanitize_proxy_display(cleaned)
                elif not other_proxy:
                    other_proxy = f"existing handler on {k}"
            mcp_h = handlers.get("/mcp")
            if isinstance(mcp_h, dict):
                mcp_proxy = mcp_h.get("Proxy")
                if isinstance(mcp_proxy, str) and mcp_proxy.strip():
                    cleaned_mcp = mcp_proxy.strip()
                    if not is_matching_mcp_target(cleaned_mcp):
                        mcp_conflict = f"/mcp -> {sanitize_proxy_display(cleaned_mcp)}"
                elif not mcp_conflict:
                    mcp_conflict = f"/mcp on {k}"
            for path_key, handler_val in sorted(handlers.items()):
                if not isinstance(path_key, str) or path_key in ("/", "/mcp"):
                    continue
                if isinstance(handler_val, dict):
                    sib_proxy = handler_val.get("Proxy")
                    if isinstance(sib_proxy, str) and sib_proxy.strip():
                        summary = f"{path_key} -> {sanitize_proxy_display(sib_proxy)}"
                    else:
                        summary = f"{path_key} on {k}"
                else:
                    summary = f"{path_key} on {k}"
                if summary not in funnel_siblings:
                    funnel_siblings.append(summary)

        root_display = (
            f"/ ({other_proxy})"
            if other_proxy.startswith("existing handler on ")
            else (f"/ -> {other_proxy}" if other_proxy else "")
        )
        if funnel_active and funnel_siblings:
            parts = [f"public Funnel sibling routes ({', '.join(funnel_siblings)})"]
            if root_display:
                parts.append(f"replaced root route ({root_display})")
            if mcp_conflict:
                parts.append(f"removed /mcp route ({mcp_conflict})")
            serve_conflict = "; ".join(parts)
            serve_url = ""
        elif other_proxy and mcp_conflict:
            serve_conflict = f"{root_display}; {mcp_conflict}"
            serve_url = ""
        elif mcp_conflict:
            serve_conflict = mcp_conflict
            serve_url = ""
        elif root_matched:
            if funnel_active:
                serve_url = ""
            elif raw_dns:
                serve_url = f"https://{raw_dns}"
        elif other_proxy:
            serve_conflict = other_proxy
            serve_url = ""
        elif any_handler_key:
            serve_conflict = f"existing handler on {any_handler_key}"
            serve_url = ""

print(backend)
print(ts_ip)
print(raw_dns)
print(https_certs)
print(serve_url)
print(serve_conflict)
print("true" if funnel_active else "false")
PY
  )"

  if [[ -n "${parsed_lines}" ]]; then
    {
      IFS= read -r TAILSCALE_BACKEND_STATE || true
      IFS= read -r TAILSCALE_IP || true
      IFS= read -r TAILSCALE_DNS_NAME || true
      IFS= read -r _ || true
      IFS= read -r TAILSCALE_SERVE_URL || true
      IFS= read -r TAILSCALE_SERVE_CONFLICT || true
      IFS= read -r TAILSCALE_FUNNEL_ACTIVE || true
    } <<< "${parsed_lines}"
  fi
}

# Signs in with VPSAGENT_TAILSCALE_AUTHKEY; the key travels in a private temp file.
tailscale_up_with_authkey() {
  local tmp_key result=0
  log "Signing server into Tailscale with provided auth key..."
  tmp_key="$(mktemp)"
  chmod 600 "${tmp_key}"
  printf '%s' "${VPSAGENT_TAILSCALE_AUTHKEY}" > "${tmp_key}"
  tailscale up --auth-key="file:${tmp_key}" --timeout=30s >/dev/null 2>&1 || result=1
  rm -f "${tmp_key}"
  return "${result}"
}

configure_tailscale() {
  detect_tailscale_info
  if [[ "${ARG_TAILSCALE}" != "true" ]]; then
    return
  fi

  if [[ "${TAILSCALE_BACKEND_STATE}" != "Running" && -n "${VPSAGENT_TAILSCALE_AUTHKEY:-}" ]]; then
    if ! tailscale_up_with_authkey; then
      log "Note: Tailscale sign-in did not finish automatically. You can finish signing in from the VPSAgent dashboard."
    fi
    detect_tailscale_info
  fi

  if [[ "${TAILSCALE_BACKEND_STATE}" == "Running" && -n "${TAILSCALE_DNS_NAME}" ]]; then
    if [[ -n "${TAILSCALE_SERVE_CONFLICT}" ]]; then
      if [[ "${TAILSCALE_SERVE_CONFLICT}" == "public Funnel sibling routes"* ]]; then
        if [[ "${TAILSCALE_SERVE_CONFLICT}" == *"; replaced root route "* || "${TAILSCALE_SERVE_CONFLICT}" == *"; removed /mcp route "* ]]; then
          log "Warning: Port 443 is currently open to the public internet via Tailscale Funnel (${TAILSCALE_SERVE_CONFLICT}). Turning on private Tailscale HTTPS would disable public Funnel across port 443 (making sibling routes tailnet-only) and replace/remove the conflicting / or /mcp route(s) even inside your tailnet. Leaving your existing routes untouched; move those services or confirm the exact changes in AI Keys & Settings -> Tailscale private access."
        else
          log "Warning: Port 443 is currently open to the public internet via Tailscale Funnel with ${TAILSCALE_SERVE_CONFLICT}. Turning on private Tailscale HTTPS would disable public Funnel for the entire port 443 listener and cut off public access to those services. Leaving your existing Funnel setup untouched; move those services to another port or confirm the switch in AI Keys & Settings -> Tailscale private access."
        fi
        return
      fi
      if [[ "${TAILSCALE_FUNNEL_ACTIVE}" == "true" ]]; then
        log "Warning: Port 443 is currently open to the public internet via Tailscale Funnel with conflicting route(s) (${TAILSCALE_SERVE_CONFLICT}) that would be replaced/removed even inside your tailnet. Keeping your existing routes untouched; confirm the switch in AI Keys & Settings -> Tailscale private access."
        return
      fi
      log "Warning: Tailscale Serve port 443 is already forwarding to ${TAILSCALE_SERVE_CONFLICT}. Keeping your existing route; open AI Keys & Settings -> Tailscale private access if you want to replace or remove it."
      return
    fi
    if [[ -n "${TAILSCALE_SERVE_URL}" && "${TAILSCALE_FUNNEL_ACTIVE}" != "true" ]]; then
      log "Tailscale private HTTPS is already active at ${TAILSCALE_SERVE_URL}."
      return
    fi
    if [[ "${TAILSCALE_FUNNEL_ACTIVE}" == "true" ]]; then
      log "Public Tailscale Funnel is active on port 443; switching to private tailnet-only HTTPS (tailscale serve) for ${TAILSCALE_DNS_NAME}..."
    else
      log "Enabling Tailscale private HTTPS (tailscale serve) for ${TAILSCALE_DNS_NAME}..."
    fi
    if ! tailscale serve --bg --https=443 http://127.0.0.1:3001 >/dev/null 2>&1; then
      log "Note: Could not enable Tailscale Serve automatically. Enable MagicDNS and HTTPS Certificates at https://login.tailscale.com/admin/dns, then click Enable private HTTPS in the dashboard."
    fi
    detect_tailscale_info
    if [[ "${TAILSCALE_FUNNEL_ACTIVE}" == "true" ]]; then
      log "Warning: Public Tailscale Funnel is still active on port 443. Run 'tailscale funnel --https=443 off' and then 'tailscale serve --bg --https=443 http://127.0.0.1:3001' to restrict access to your private tailnet."
    fi
  fi
}

# Prints one text or true/false field (dotted path) from JSON on stdin, safe for a terminal.
json_field() {
  python3 -c '
import json, sys

try:
    value = json.load(sys.stdin)
    for key in sys.argv[1].split("."):
        value = value[key]
except (ValueError, KeyError, TypeError, IndexError, RecursionError):
    raise SystemExit(0)
if isinstance(value, bool):
    print(str(value).lower())
elif isinstance(value, str):
    print("".join(ch if ch.isprintable() else " " for ch in value)[:400])
' "$1" 2>/dev/null || true
}

json_escape() {
  local value="${1//\\/\\\\}"
  printf '%s' "${value//\"/\\\"}"
}

# core_request <path> <max seconds> [json body]: talks to the loopback-only setup listener.
# The body goes through stdin because process command lines are visible to other users.
core_request() {
  local response=""
  local -a args=(-sS --noproxy '*' --max-time "$2" -w '\n%{http_code}')
  if [[ $# -ge 3 ]]; then
    args+=(-X POST -H 'Content-Type: application/json' --data-binary @-)
  fi
  response="$(printf '%s' "${3:-}" | curl "${args[@]}" "${SETUP_BASE_URL}$1" 2>/dev/null || true)"
  CORE_HTTP_STATUS="${response##*$'\n'}"
  CORE_HTTP_BODY="${response%$'\n'*}"
  if [[ ! "${CORE_HTTP_STATUS}" =~ ^[1-5][0-9][0-9]$ ]]; then
    CORE_HTTP_STATUS="000"
    CORE_HTTP_BODY=""
  fi
}

# Learns whether this server has a password and which main server manages it.
# Keeps the last known answer when the core is not reachable.
refresh_core_state() {
  if ! command -v curl >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1; then
    return 0
  fi
  core_request /api/auth/session 5
  if [[ "${CORE_HTTP_STATUS}" == "200" ]]; then
    CORE_CLAIMED="$(json_field claimed <<< "${CORE_HTTP_BODY}")"
    CORE_MANAGED_BY="$(json_field managedBy.origin <<< "${CORE_HTTP_BODY}")"
  fi
}

wait_for_core_health() {
  local deadline=$((SECONDS + CORE_HEALTH_WAIT_SECONDS))
  log "Waiting for VPSAgent to finish starting..."
  while true; do
    core_request /api/health 5
    if [[ "${CORE_HTTP_STATUS}" == "200" ]]; then
      return 0
    fi
    if (( SECONDS >= deadline )); then
      return 1
    fi
    sleep 1
  done
}

print_emergency_access() {
  printf '  Emergency access (only if your main server is unavailable):\n'
  printf '    1. On your computer, run:\n'
  printf '         ssh -L 3002:127.0.0.1:3002 root@%s\n' "${PUBLIC_IP:-<YOUR_SERVER_IP>}"
  printf '    2. On this server, show its private setup token:\n'
  printf "         sudo grep '^VPSAGENT_CLAIM_TOKEN=' %s/.env\n" "${VPSAGENT_ROOT}"
  printf '    3. In your browser, open this with the token at the end:\n'
  printf '         http://localhost:3002/#claim=<token>\n'
  printf '    If this server had its own password before joining, use that instead.\n'
}

print_managed_banner() {
  printf '\n=================================================================\n'
  printf '  This server is now managed from %s\n' "$1"
  printf '=================================================================\n'
  printf '  You are done here. Use your main dashboard for everything;\n'
  printf '  this server needs no other login.\n\n'
  print_emergency_access
  printf '=================================================================\n\n'
}

# Asks the core whether the main server answers over the link right now.
# Returns 0 when it does, 1 when this server has no link (any more), 2 when the link did not work
# in time, 3 when the core gave no answer about it.
wait_for_live_link() {
  local started="${SECONDS}" state=""
  while true; do
    core_request /api/setup/link 20
    state=""
    if [[ "${CORE_HTTP_STATUS}" == "200" ]]; then
      state="$(json_field state <<< "${CORE_HTTP_BODY}")"
    fi
    case "${state}" in
      connected) return 0 ;;
      not_linked) return 1 ;;
    esac
    if (( SECONDS - started >= LINK_WAIT_SECONDS )); then
      if [[ "${state}" == "connecting" ]]; then
        return 2
      fi
      return 3
    fi
    sleep "${JOIN_POLL_SECONDS}"
  done
}

# join_failed <reason>: explains the next step. The server stays installed.
join_failed() {
  local reason="${1:-Unknown problem.}"
  reason="${reason//"${ARG_JOIN_CODE}"/[hidden]}"
  if [[ -n "${CLAIM_TOKEN:-}" ]]; then
    reason="${reason//"${CLAIM_TOKEN}"/[hidden]}"
  fi
  {
    printf '\n=================================================================\n'
    printf '  This server has not joined your main dashboard yet\n'
    printf '=================================================================\n'
    printf '  Reason: %s\n\n' "${reason}"
    printf '  VPSAgent is installed here, and nothing needs to be undone.\n'
    printf '  What to do next:\n'
    printf '    1. In your main dashboard, choose Add server and copy the\n'
    printf '       new command.\n'
    printf '    2. Run it on this server. Running it again is safe and quicker.\n'
    printf '=================================================================\n\n'
  } >&2
  exit 1
}

# The installer stops waiting, but the core on this server does not.
join_not_confirmed() {
  {
    printf '\n=================================================================\n'
    printf '  Still waiting for you to click Codes match\n'
    printf '=================================================================\n'
    printf '  Nobody confirmed the check code within %s minutes, so this\n' "$((JOIN_WAIT_SECONDS / 60))"
    printf '  installer stops here. VPSAgent is installed on this server.\n\n'
    printf '  You can still click Codes match in your main dashboard while the\n'
    printf '  code is valid (60 minutes after you created it). This server then\n'
    printf '  connects by itself within a minute.\n\n'
    printf '  To see the check code again, run the same command again. If the\n'
    printf '  code has expired, choose Add server in your main dashboard and\n'
    printf '  use the new command.\n'
    printf '=================================================================\n\n'
  } >&2
  exit 1
}

join_main_server() {
  refresh_core_state
  assert_join_allowed
  local token_json="" check_code="" message="" link=0 replace_json="" old_main=""
  if [[ -n "${CORE_MANAGED_BY}" && "${CORE_LINK_LOST}" != "true" ]]; then
    log "This server was joined before. Checking its connection to ${CORE_MANAGED_BY}..."
    wait_for_live_link || link=$?
    if (( link == 0 )); then
      log "This server is already connected, so the join code was not used."
      print_managed_banner "${CORE_MANAGED_BY}"
      return 0
    fi
    if (( link == 1 )); then
      log "The earlier connection was removed. Joining again..."
      refresh_core_state
      assert_join_allowed
    elif (( link == 3 )) || [[ "${CORE_CLAIMED}" == "true" ]]; then
      join_failed "This server was joined before, but it cannot reach ${CORE_MANAGED_BY} right now. Check that your main server is running, then try again."
    else
      # The main server may have been set up again at the same address.
      log "The earlier connection does not work. Trying to join again..."
      CORE_LINK_LOST="true"
    fi
  fi
  if [[ "${CORE_LINK_LOST}" == "true" && -n "${CORE_MANAGED_BY}" ]]; then
    old_main="${CORE_MANAGED_BY}"
    replace_json=",\"replaceLostLink\":true"
  fi

  token_json="\"claimToken\":\"$(json_escape "${CLAIM_TOKEN}")\""
  log "Contacting your main server at ${JOIN_ORIGIN}..."
  core_request /api/setup/join 90 "{${token_json},\"joinCode\":\"${ARG_JOIN_CODE}\"${replace_json}}"
  if [[ "${CORE_HTTP_STATUS}" != "200" ]]; then
    message="$(json_field error <<< "${CORE_HTTP_BODY}")"
    if [[ -n "${old_main}" && "${old_main}" == "${JOIN_ORIGIN}" ]]; then
      join_failed "This server was joined before, but it cannot reach ${old_main} right now, and joining again did not work: ${message:-There was no answer.} Check that your main server is running, then try again."
    fi
    join_failed "${message:-VPSAgent on this server did not answer the join request (status ${CORE_HTTP_STATUS}).}"
  fi
  check_code="$(json_field checkCode <<< "${CORE_HTTP_BODY}")"
  if [[ -z "${check_code}" ]]; then
    join_failed "VPSAgent on this server did not return a check code."
  fi

  printf '\n=================================================================\n'
  printf '  Check code:   %s\n' "${check_code}"
  printf '=================================================================\n'
  printf '  Open your main dashboard, compare this code, and click\n'
  printf '  Codes match.\n'
  printf '    %s\n\n' "${JOIN_ORIGIN}"
  printf '  If this window closes, you can still click Codes match. This\n'
  printf '  server then connects by itself. Running the same command again\n'
  printf '  shows the same code.\n\n'
  wait_for_join_approval "{${token_json}}"
  link=0
  wait_for_live_link || link=$?
  if (( link == 1 )); then
    join_failed "The connection was removed again on the main server."
  elif (( link != 0 )); then
    join_failed "Your main server accepted this server, but the connection between them does not work yet. It keeps trying by itself: look at the list of servers in your main dashboard in a few minutes. If it is not connected there, remove it and add it again."
  fi
  print_managed_banner "${JOIN_ORIGIN}"
}

# wait_for_join_approval <status request body>: returns once the owner confirmed, otherwise exits.
wait_for_join_approval() {
  local started="${SECONDS}" last_minute=-1 minute=0 state="" message=""
  while true; do
    core_request /api/setup/join/status 15 "$1"
    state="$(json_field state <<< "${CORE_HTTP_BODY}")"
    if [[ "${CORE_HTTP_STATUS}" == "200" && "${state}" == "connected" ]]; then
      return 0
    fi
    if [[ "${CORE_HTTP_STATUS}" == "200" && "${state}" == "failed" ]]; then
      message="$(json_field message <<< "${CORE_HTTP_BODY}")"
      join_failed "${message:-The main server did not accept this server.}"
    fi
    if [[ "${CORE_HTTP_STATUS}" == 4* && "${CORE_HTTP_STATUS}" != "408" && "${CORE_HTTP_STATUS}" != "429" ]]; then
      message="$(json_field error <<< "${CORE_HTTP_BODY}")"
      # The setup token may stop working the moment the link becomes active.
      refresh_core_state
      if [[ "${CORE_MANAGED_BY}" == "${JOIN_ORIGIN}" ]]; then
        return 0
      fi
      join_failed "${message:-VPSAgent on this server refused the status check.}"
    fi
    if (( SECONDS - started >= JOIN_WAIT_SECONDS )); then
      join_not_confirmed
    fi
    minute=$(((SECONDS - started) / 60))
    if (( minute != last_minute && minute % 5 == 0 )); then
      log "Waiting for you to click Codes match (${minute} of $((JOIN_WAIT_SECONDS / 60)) minutes)..."
    fi
    last_minute="${minute}"
    sleep "${JOIN_POLL_SECONDS}"
  done
}

print_ready_banner() {
  local token_display="${CLAIM_TOKEN:-<see /var/lib/vpsagent/.env>}"
  printf '\n=================================================================\n'
  printf '  VPSAgent is installed and running!\n'
  printf '=================================================================\n'
  if [[ -n "${ARG_DOMAIN}" ]]; then
    printf '  Open your private HTTPS first-time setup link:\n'
    printf '    https://%s/#claim=%s\n\n' "${ARG_DOMAIN}" "${token_display}"
  elif [[ -n "${TAILSCALE_SERVE_URL}" ]]; then
    printf '  Open your private Tailscale HTTPS first-time setup link:\n'
    printf '    %s/#claim=%s\n\n' "${TAILSCALE_SERVE_URL}" "${token_display}"
  else
    printf '  No domain was provided yet, so remote plaintext HTTP login is disabled\n'
    printf '  for your safety. Open a private SSH tunnel from your computer:\n'
    printf '    ssh -L 3002:127.0.0.1:3002 root@%s\n\n' "${PUBLIC_IP:-<YOUR_SERVER_IP>}"
    printf '  Then open your private first-time setup link in your browser:\n'
    printf '    http://localhost:3002/#claim=%s\n\n' "${token_display}"
    if [[ -n "${TAILSCALE_DNS_NAME}" || -n "${TAILSCALE_IP}" ]]; then
      printf '  Tailscale detected (%s). You can enable private Tailscale HTTPS\n' "${TAILSCALE_DNS_NAME:-${TAILSCALE_IP}}"
      printf '  with no domain or DNS required during Step 2 of setup.\n\n'
    elif [[ "${ARG_TAILSCALE}" == "true" ]]; then
      printf '  Tailscale is installed on this server. You can finish signing in and\n'
      printf '  turn on private Tailscale HTTPS during Step 2 of setup.\n\n'
    fi
  fi
  printf '  Step 1: Choose your dashboard password\n'
  printf '  Step 2: Connect your domain or enable Tailscale private HTTPS\n'
  printf '=================================================================\n\n'
}

main() {
  parse_args "$@"
  validate_join_options
  require_root
  require_supported_os
  check_join_possible
  ensure_packages
  if [[ -n "${ARG_JOIN_CODE}" && -z "${JOIN_ORIGIN}" ]]; then
    # python3 was missing on the first pass.
    validate_join_options
    check_join_possible
  fi
  ensure_docker
  ensure_tailscale
  ensure_join_tailscale
  cleanup_apt_cache
  ensure_repo_checkout
  ensure_swap
  configure_firewall
  prepare_state_and_secrets
  configure_runtime_bridge_service
  start_core_stack
  finish_install
}

finish_install() {
  if ! wait_for_core_health; then
    if [[ -n "${ARG_JOIN_CODE}" ]]; then
      join_failed "VPSAgent did not start in time on this server. To see why, run: sudo docker logs --tail 50 vpsagent-core"
    fi
    log "Warning: VPSAgent is taking longer than usual to start. To see why, run: sudo docker logs --tail 50 vpsagent-core"
  fi
  if [[ -n "${ARG_JOIN_CODE}" ]]; then
    join_main_server
    return 0
  fi
  refresh_core_state
  if [[ -n "${CORE_MANAGED_BY}" ]]; then
    # Managed servers have no first-time setup and do not publish their own dashboard.
    print_managed_banner "${CORE_MANAGED_BY}"
    return 0
  fi
  configure_tailscale
  print_ready_banner
}

if [[ "${VPSAGENT_INSTALL_LIBRARY_ONLY:-false}" != "true" ]]; then
  main "$@"
fi
