#!/usr/bin/env bash
# Nightly fresh-install test, run by the `fresh-install` CI job.
# Makes a throwaway container through the Proxmox API, runs the public installer in it with no questions, checks
# the front door (nginx on https: the API's health, and the setup wizard a new install starts with), then destroys the container (always: success, failure, timeout; only one it created, and
# stale ones of its own older than 2 h are swept at the start).
#
# Needs CI variables (masked/protected): PVE_API_URL (https://host:8006), PVE_TOKEN_ID ("user@realm!id"), PVE_TOKEN_SECRET (masked),
# PVE_NODE, PVE_STORAGE (rootdir storage), PVE_TEMPLATE (e.g. "local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst"),
# PVE_BRIDGE (default vmbr0), PVE_POOL (resource pool the token is confined to), PVE_VMID_BASE (first free ID of a
# reserved range). Optional: HYPERPROX_INSTALL_URL, HYPERPROX_REPO_URL.
# Optional: CI_CT_NAME (hostname, default hpx-ci-install; the sweep only removes containers with this name),
# CI_VMID_OFFSET (added to PVE_VMID_BASE, so two jobs never share an ID), FRESH_INSTALL_CHECK (a script run instead of
# the installer as `bash <script> <ip> <ssh-key>`; scripts/ci-crowdsec-install.sh uses it).
# The runner needs curl, jq and ssh. The container uses DHCP; the runner must be able to reach it on ssh and https.
set -euo pipefail

: "${PVE_API_URL:?}" "${PVE_TOKEN_ID:?}" "${PVE_TOKEN_SECRET:?}" "${PVE_NODE:?}" "${PVE_STORAGE:?}" "${PVE_TEMPLATE:?}" "${PVE_POOL:?}" "${PVE_VMID_BASE:?}"
# Checked before anything is made: without jq the script cannot read the Proxmox API, so it could not destroy its container either.
for t in curl jq ssh ssh-keygen; do command -v "$t" >/dev/null || { echo "this runner has no $t; install it on the runner. Refusing before anything is made" >&2; exit 1; }; done
BRIDGE="${PVE_BRIDGE:-vmbr0}"
[[ "$PVE_VMID_BASE" =~ ^[0-9]+$ ]] || { echo "PVE_VMID_BASE must be a number; refusing" >&2; exit 1; }
[[ "${CI_VMID_OFFSET:-0}" =~ ^[0-9]+$ ]] || { echo "CI_VMID_OFFSET must be a number; refusing" >&2; exit 1; }
VMID="$(( PVE_VMID_BASE + ${CI_VMID_OFFSET:-0} ))"
CT_NAME="${CI_CT_NAME:-hpx-ci-install}"
[[ "$CT_NAME" =~ ^hpx-ci-[a-z0-9-]{1,40}$ ]] || { echo "CI_CT_NAME must start with hpx-ci-; refusing" >&2; exit 1; }
INSTALL_URL="${HYPERPROX_INSTALL_URL:-https://raw.githubusercontent.com/hyperprox/hyperprox/main/install.sh}"
API="${PVE_API_URL%/}/api2/json/nodes/${PVE_NODE}"
KEY_DIR="$(mktemp -d)"
H=(-H "Authorization: PVEAPIToken=${PVE_TOKEN_ID}=${PVE_TOKEN_SECRET}")
CURL=(curl -sS -k --fail-with-body "${H[@]}")

api() { "${CURL[@]}" "$@"; }

wait_task() { # UPID
  local upid="$1" st
  for _ in $(seq 1 120); do
    st="$(api "${API}/tasks/$(jq -rn --arg u "$upid" '$u|@uri')/status")"
    [[ "$(jq -r .data.status <<<"$st")" == stopped ]] && { [[ "$(jq -r .data.exitstatus <<<"$st")" == OK ]]; return; }
    sleep 3
  done
  return 1
}

# Everything this job creates carries MARK and a unique UNIQ in its description, and the ID it created is recorded in
# STATE. Nothing is ever destroyed unless its description holds this job's UNIQ (cleanup) or MARK plus an age over
# two hours and it sits in the CI pool (sweep), so a container someone else owns is never touched.
MARK="hpx-ci-fresh-install"
UNIQ="${CI_PIPELINE_ID:-local}-${CI_JOB_ID:-$$}"
STATE="${FRESH_INSTALL_STATE:-.fresh-install-state}"
STALE_AFTER="${FRESH_INSTALL_STALE_AFTER:-7200}"
CREATED=0

host_of() { api "${API}/lxc/${1}/config" 2>/dev/null | jq -r '.data.hostname // empty'; }
desc_of() { api "${API}/lxc/${1}/config" 2>/dev/null | jq -r '.data.description // empty'; }

destroy_ct() { # VMID  (caller has already checked ownership)
  local r
  r="$(api -X POST "${API}/lxc/${1}/status/stop" 2>/dev/null)" && [[ -n "$r" ]] && wait_task "$(jq -r .data <<<"$r")" || true
  r="$(api -X DELETE "${API}/lxc/${1}?purge=1&destroy-unreferenced-disks=1" 2>/dev/null)" || { echo "could not destroy ${1}" >&2; return 1; }
  [[ -n "$r" ]] && wait_task "$(jq -r .data <<<"$r")" || true
  echo "container ${1} destroyed"
}

# Destroy the container recorded in STATE, only if its description still names this job.
cleanup_recorded() { # [UNIQ]
  local id u d
  [[ -s "$STATE" ]] || return 0
  read -r id u <"$STATE" || true
  [[ "$id" =~ ^[0-9]+$ ]] || return 0
  d="$(desc_of "$id")"
  if [[ "$d" == *"${MARK}"* && "$d" == *"uniq=${1:-$u} "* ]]; then destroy_ct "$id" && rm -f "$STATE"; fi
}

# Destroy leftovers of earlier runs: in the CI pool, named CT_NAME, marked, and older than STALE_AFTER.
sweep_stale() {
  local now id d c; now="$(date +%s)"
  for id in $(api "${API%/nodes/*}/pools/${PVE_POOL}" 2>/dev/null | jq -r '.data.members[]?|select(.type=="lxc")|.vmid'); do
    [[ "$(host_of "$id")" == "$CT_NAME" ]] || continue
    d="$(desc_of "$id")"
    [[ "$d" == *"${MARK}"* ]] || continue
    c="$(sed -n 's/.*created=\([0-9][0-9]*\).*/\1/p' <<<"$d" | head -1)"
    [[ -n "$c" ]] || continue
    if (( now - c > STALE_AFTER )); then echo "sweeping stale container ${id}"; destroy_ct "$id" || true; fi
  done
}

cleanup() {
  local rc=$?
  set +e
  [[ "$CREATED" == 1 ]] && cleanup_recorded "$UNIQ"
  rm -rf "$KEY_DIR"
  exit $rc
}

# `ci-fresh-install.sh cleanup` is the job's after_script: it runs even after a timeout or a cancel.
if [[ "${1:-}" == cleanup ]]; then cleanup_recorded || true; rm -rf "$KEY_DIR"; exit 0; fi

trap cleanup EXIT
trap 'exit 143' TERM INT

sweep_stale
if api "${API}/lxc/${VMID}/config" >/dev/null 2>&1; then echo "ID ${VMID} already exists; refusing" >&2; exit 1; fi

ssh-keygen -q -t ed25519 -N '' -f "${KEY_DIR}/k"
PUB="$(cat "${KEY_DIR}/k.pub")"

echo "creating container ${VMID}"
echo "${VMID} ${UNIQ}" >"$STATE"; CREATED=1
r="$(api -X POST "${API}/lxc" \
  --data-urlencode "vmid=${VMID}" --data-urlencode "hostname=${CT_NAME}" \
  --data-urlencode "ostemplate=${PVE_TEMPLATE}" --data-urlencode "storage=${PVE_STORAGE}" \
  --data-urlencode "rootfs=${PVE_STORAGE}:16" --data-urlencode "cores=4" --data-urlencode "memory=6144" --data-urlencode "swap=512" \
  --data-urlencode "net0=name=eth0,bridge=${BRIDGE},ip=dhcp" \
  --data-urlencode "features=nesting=1" --data-urlencode "unprivileged=1" \
  --data-urlencode "pool=${PVE_POOL}" --data-urlencode "ssh-public-keys=${PUB}" --data-urlencode "start=1" \
  --data-urlencode "description=HyperProx CI fresh-install test ${MARK} uniq=${UNIQ} created=$(date +%s) ; destroyed by the job")"
wait_task "$(jq -r .data <<<"$r")"

echo "waiting for an address"
IP=""
for _ in $(seq 1 60); do
  IP="$(api "${API}/lxc/${VMID}/interfaces" 2>/dev/null | jq -r '.data[]|select(.name=="eth0")|.inet//empty' | cut -d/ -f1 | head -1 || true)"
  [[ -n "$IP" ]] && break; sleep 3
done
[[ -n "$IP" ]] || { echo "no address" >&2; exit 1; }
SSH=(ssh -i "${KEY_DIR}/k" -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=5 -o LogLevel=ERROR "root@${IP}")
for _ in $(seq 1 30); do "${SSH[@]}" true 2>/dev/null && break; sleep 3; done

if [[ -n "${FRESH_INSTALL_CHECK:-}" ]]; then
  echo "running ${FRESH_INSTALL_CHECK} against ${IP}"
  bash "$FRESH_INSTALL_CHECK" "$IP" "${KEY_DIR}/k" </dev/null
  exit 0
fi

echo "running the installer on ${IP}"
"${SSH[@]}" "apt-get update -qq && apt-get install -y -qq curl ca-certificates >/dev/null && \
  export HYPERPROX_REPO_URL='${HYPERPROX_REPO_URL:-}'; [ -n \"\$HYPERPROX_REPO_URL\" ] || unset HYPERPROX_REPO_URL; \
  curl -fsSL '${INSTALL_URL}' | bash" </dev/null

# The API and the web app listen on loopback only; a browser gets to them through nginx, so that is what is checked.
echo "checking https://${IP}: the API's health, the sign-in page and the setup wizard"
code() { curl -sk -o /dev/null --max-time 10 -w '%{http_code}' "https://${IP}$1" || true; }
ok=0
for _ in $(seq 1 40); do
  h="$(code /api/health)"; l="$(code /login)"; s="$(code /setup)"
  [[ "$h" == 200 && "$l" == 200 && "$s" == 200 ]] && { ok=1; break; }
  sleep 5
done
echo "health=${h:-} login=${l:-} setup=${s:-}"
[[ $ok == 1 ]] || { "${SSH[@]}" 'tail -n 60 /var/log/hyperprox-install.log' || true; echo "fresh install FAILED" >&2; exit 1; }
echo "fresh install OK"
