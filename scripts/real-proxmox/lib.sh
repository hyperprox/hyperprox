#!/usr/bin/env bash
# Shared by the tests in this folder. They delete and overwrite guests, cut the power and change the clock: only for a
# Proxmox made to be thrown away. Read README.md first. Nothing runs unless the node itself says it is a throwaway.
set -euo pipefail
: "${RP_HOST:?address of the throwaway Proxmox}" "${RP_NODE:?its node name}" "${RP_TOKEN_ID:?API token id}" "${RP_TOKEN_SECRET:?API token secret}"
RP_DISKS=${RP_DISKS:-local-lvm}; RP_PBS=${RP_PBS:-pbs}; RP_VMID=${RP_VMID:-9101}; RP_JOB=${RP_JOB:-$(mktemp -d)/job.json}
export RP_HOST RP_NODE RP_TOKEN_ID RP_TOKEN_SECRET RP_VMID RP_JOB
API=$(cd "$(dirname "${BASH_SOURCE[0]}")/../../apps/api" && pwd)

n() { ssh -o BatchMode=yes -o ConnectTimeout=10 "root@$RP_HOST" "$@"; }        # on the node
die() { echo "FAIL $*" >&2; exit 1; }
ok() { echo "ok   $*"; }
want() { [[ $2 == *"$3"* ]] || die "$1: expected \"$3\" in: $2"; ok "$1"; }     # want <what> <text> <part>
same() { [[ $2 == "$3" ]] || die "$1: \"$2\" is not \"$3\""; ok "$1"; }

[[ $(n hostname) == "$RP_NODE" ]] || die "that host is not $RP_NODE"
[[ $(n 'cat /etc/hyperprox-throwaway 2>/dev/null') == "$RP_NODE may be destroyed" ]] || die "the node does not say it is a throwaway (README.md)"
(( $(n 'pvesh get /nodes --output-format json' | grep -o '"node"' | wc -l) <= ${RP_MAX_NODES:-1} )) || die "it has more nodes than expected"
[[ $RP_VMID =~ ^91[0-9][0-9]$ ]] || die "only guests 9100 to 9199"

over() { (cd "$API" && node --import tsx scripts/real-restore-over.ts "$@") || true; }
ct() { n "pct exec $RP_VMID -- sh -c '$1'"; }
status() { n "(pct status $RP_VMID || qm status $RP_VMID) 2>/dev/null" | sed 's/status: //'; }
latest() { n "pvesm list ${1:-$RP_PBS} --content backup --vmid $RP_VMID" | awk 'NR>1{print $1}' | sort | tail -1; }
first() { n "pvesm list ${1:-$RP_PBS} --content backup --vmid $RP_VMID" | awk 'NR>1{print $1}' | sort | head -1; }
is_protected() { n "pvesh get /nodes/$RP_NODE/storage/${1%%:*}/content/$(printf %s "$1" | sed 's/:/%3A/g; s#/#%2F#g') --output-format json" | grep -q '"protected":1'; }

# Only guests of these tests are ever removed: the number is 91xx and the name is the one new_ct and new_vm give.
clean() {
  local name; name=$(n "(pct config $RP_VMID || qm config $RP_VMID) 2>/dev/null" | awk '/^(hostname|name):/{print $2}')
  [[ -z $name || $name == rt-* ]] || die "$RP_VMID is called $name: not a guest of these tests"
  n "pct unlock $RP_VMID; qm unlock $RP_VMID; pct set $RP_VMID --protection 0; pct stop $RP_VMID; pct destroy $RP_VMID --purge; qm stop $RP_VMID; qm destroy $RP_VMID --purge; true" >/dev/null 2>&1
  local v; for v in $(n "pvesm list $RP_PBS --content backup --vmid $RP_VMID" | awk 'NR>1{print $1}'); do
    n "pvesh set /nodes/$RP_NODE/storage/$RP_PBS/content/$(printf %s "$v" | sed 's/:/%3A/g; s#/#%2F#g') --protected 0; pvesm free $v" >/dev/null 2>&1 || true
  done
}
# new_ct [template] [more pct create options]: a running container with known data
new_ct() {
  local tpl=${1:-${RP_TEMPLATE:?a container template volume}}; shift || true
  clean; n "pct create $RP_VMID $tpl --hostname rt-$RP_VMID --rootfs ${RP_ROOTFS:-$RP_DISKS:4} --memory 512 --unprivileged 1 --net0 name=eth0,bridge=vmbr0,ip=dhcp $* && pct start $RP_VMID" >/dev/null
  sleep 5; ct 'echo old > /root/state; head -c 300000000 /dev/urandom > /root/big; sync'
}
backup() { n "vzdump $RP_VMID --storage ${1:-$RP_PBS} --mode ${2:-snapshot}" >/dev/null; }
now() { ct 'echo now > /root/state; sync'; }
state() { ct 'cat /root/state'; }
