#!/usr/bin/env bash
# Starts a fresh virtual server with the official image of a system, installs this copy of
# VPSAgent on it, uses it (see check.sh), restarts the server and checks it again.
#
#   scripts/fresh-servers/run.sh ubuntu-22.04 | ubuntu-24.04 | ubuntu-26.04 | debian-12 | debian-13
#
# Needs: qemu-system-x86_64, qemu-img, genisoimage, ssh, curl. No root. Without /dev/kvm it works
# too, but is many times slower. Nothing is installed on this computer.
# Settings: IMAGE_DIR (keeps downloaded images), QEMU_EXTRA (more words for the qemu command).
set -euo pipefail

SYSTEM="${1:-}"
case "${SYSTEM}" in
  ubuntu-22.04) CODENAME=jammy ;;
  ubuntu-24.04) CODENAME=noble ;;
  ubuntu-26.04) CODENAME=resolute ;;
  debian-12) CODENAME=bookworm ;;
  debian-13) CODENAME=trixie ;;
  *) sed -n '5p' "${BASH_SOURCE[0]}" >&2; exit 2 ;;
esac
if [[ "${SYSTEM}" == ubuntu-* ]]; then
  BASE_URL="https://cloud-images.ubuntu.com/releases/${CODENAME}/release"
  IMAGE="${SYSTEM}-server-cloudimg-amd64.img"
  SUMS=SHA256SUMS SUM_TOOL=sha256sum
else
  BASE_URL="https://cloud.debian.org/images/cloud/${CODENAME}/latest"
  IMAGE="${SYSTEM}-generic-amd64.qcow2"
  SUMS=SHA512SUMS SUM_TOOL=sha512sum
fi

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/vpsagent-fresh-${SYSTEM}.XXXXXX")"
IMAGE_DIR="${IMAGE_DIR:-${WORK}}"
QEMU_PID=""
finish() {
  local code=$?
  if (( code != 0 )) && [[ -f "${WORK}/console.log" ]]; then
    printf '\n[run] Last lines of the server console:\n' >&2
    tail -n 40 "${WORK}/console.log" >&2
  fi
  if [[ -n "${QEMU_PID}" ]]; then
    kill "${QEMU_PID}" 2>/dev/null || true
    wait "${QEMU_PID}" 2>/dev/null || true
  fi
  rm -rf "${WORK}"
}
trap finish EXIT

say() { printf '\n[run] %s: %s\n' "${SYSTEM}" "$1"; }

say "Get the official image"
mkdir -p "${IMAGE_DIR}"
curl -fsSL --retry 3 "${BASE_URL}/${SUMS}" | tr -d '*' | awk -v name="${IMAGE}" '$2 == name' > "${WORK}/sums"
[[ -s "${WORK}/sums" ]] || { echo "No checksum is published for ${IMAGE}." >&2; exit 1; }
if [[ -f "${IMAGE_DIR}/${IMAGE}" ]] && ! (cd "${IMAGE_DIR}" && "${SUM_TOOL}" --check --strict "${WORK}/sums" >/dev/null 2>&1); then
  say "Cached image is outdated; downloading the latest one"
  rm -f "${IMAGE_DIR}/${IMAGE}"
fi
if [[ ! -f "${IMAGE_DIR}/${IMAGE}" ]]; then
  curl -fsSL --retry 3 -o "${IMAGE_DIR}/${IMAGE}.part" "${BASE_URL}/${IMAGE}"
  mv "${IMAGE_DIR}/${IMAGE}.part" "${IMAGE_DIR}/${IMAGE}"
fi
(cd "${IMAGE_DIR}" && "${SUM_TOOL}" --check --strict "${WORK}/sums")

say "Start the server"
ssh-keygen -q -t ed25519 -N "" -f "${WORK}/key"
printf 'instance-id: fresh\nlocal-hostname: fresh\n' > "${WORK}/meta-data"
cat > "${WORK}/user-data" <<CONFIG
#cloud-config
users:
  - name: tester
    shell: /bin/bash
    sudo: "ALL=(ALL) NOPASSWD:ALL"
    ssh_authorized_keys: ["$(cat "${WORK}/key.pub")"]
CONFIG
genisoimage -quiet -output "${WORK}/seed.iso" -volid cidata -joliet -rock "${WORK}/user-data" "${WORK}/meta-data"
qemu-img create -q -f qcow2 -F qcow2 -b "$(realpath "${IMAGE_DIR}/${IMAGE}")" "${WORK}/disk.qcow2" 25G
PORT="$(python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
# 2 GB of memory: a small server, on which the installer also adds swap.
# shellcheck disable=SC2086 # QEMU_EXTRA is a list of words.
qemu-system-x86_64 ${QEMU_EXTRA:-} -accel kvm -accel tcg,thread=multi -cpu max -smp 4 -m 2048 \
  -display none -monitor none -serial "file:${WORK}/console.log" \
  -drive "file=${WORK}/disk.qcow2,if=virtio" \
  -drive "file=${WORK}/seed.iso,if=virtio,format=raw,readonly=on" \
  -netdev "user,id=net,hostfwd=tcp:127.0.0.1:${PORT}-:22" -device virtio-net-pci,netdev=net,romfile= &
QEMU_PID=$!

in_server() {
  ssh -q -i "${WORK}/key" -p "${PORT}" -o BatchMode=yes -o ConnectTimeout=5 -o ServerAliveInterval=15 \
    -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null tester@127.0.0.1 "$@"
}
wait_for_server() {
  local until=$((SECONDS + 600))
  until in_server "$@" 2>/dev/null; do
    kill -0 "${QEMU_PID}" 2>/dev/null || { echo "The virtual server stopped." >&2; exit 1; }
    (( SECONDS < until )) || { echo "The server did not come up in time." >&2; exit 1; }
    sleep 3
  done
}

# cloud-init ends with 2 when it only has warnings.
wait_for_server 'cloud-init status --wait >/dev/null; [ $? -ne 1 ]'
(cd "${REPO_ROOT}" && git ls-files -z --cached --others --exclude-standard | tar --null -T - -czf -) \
  | in_server 'mkdir -p vpsagent && tar -xzf - -C vpsagent'

in_server 'sudo bash vpsagent/scripts/fresh-servers/check.sh install'

say "Restart the server"
OLD_BOOT="$(in_server 'cat /proc/sys/kernel/random/boot_id')"
in_server 'sudo systemctl reboot' || true
wait_for_server "[ \"\$(cat /proc/sys/kernel/random/boot_id)\" != '${OLD_BOOT}' ]"
in_server 'sudo bash vpsagent/scripts/fresh-servers/check.sh after-restart'

say "Everything passed"
