#!/usr/bin/env bash
# The connection to the backup server is cut while the restore unpacks, then the clock goes 8 days ahead and a keep rule of
# one runs: both backups are still there, and nothing else was changed by HyperProx.
. "$(dirname "$0")/lib.sh"
: "${RP_PBS_IP:?address of the backup server}"
new_ct; backup; now; source=$(first)
undo() { n "iptables -D OUTPUT -d $RP_PBS_IP -j REJECT; systemctl start chrony; chronyc -a makestep" >/dev/null 2>&1 || true; }; trap undo EXIT
(over restore --volid "$source" > "$RP_JOB.out") & job=$!
until n "pvesh get /nodes/$RP_NODE/tasks --source active --output-format json" | grep -q vzrestore; do sleep 0.5; done
sleep 2; n "iptables -I OUTPUT -d $RP_PBS_IP -j REJECT"; wait $job; r=$(cat "$RP_JOB.out"); echo "     $r"
want "it says it failed" "$r" FAILED
n "iptables -D OUTPUT -d $RP_PBS_IP -j REJECT"
if [[ $(status) == running ]]; then want "untouched: running again" "$r" "running again"; same "with its data" "$(state)" now; else want "it gives the command" "$r" "pct restore $RP_VMID"; fi
n "systemctl stop chrony; date -s '+8 days'; pvesm prune-backups $RP_PBS --vmid $RP_VMID --keep-last 1" >/dev/null
n "pvesm list $RP_PBS --vmid $RP_VMID" | grep -q "${source##*/}" || die "the source backup is gone"; ok "the source backup is still there"
is_protected "$(latest)" || die "the safety backup is not protected"; ok "the safety backup is protected"
n "pct unlock $RP_VMID; pct stop $RP_VMID; pct restore $RP_VMID $(latest) --force 1 --storage $RP_DISKS && pct start $RP_VMID" >/dev/null 2>&1; sleep 5
same "the safety backup brings the last state back" "$(state)" now
undo; clean
