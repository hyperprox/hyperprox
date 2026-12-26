#!/usr/bin/env bash
# The power goes (sysrq: no sync, no shutdown) during the safety backup, while the restore unpacks, and before the start.
. "$(dirname "$0")/lib.sh"
cut_power() { n 'echo 1 > /proc/sys/kernel/sysrq; (sleep 1; echo b > /proc/sysrq-trigger) >/dev/null 2>&1 &' || true; sleep 20; until n true 2>/dev/null; do sleep 5; done; until n 'pvesh get /version' >/dev/null 2>&1; do sleep 3; done; }
for at in vzdump vzrestore vzstart; do
  new_ct; backup; n "pct set $RP_VMID --onboot 0"; now; seen=$(n "wc -l < /var/log/pve/tasks/index")
  (over restore --volid "$(first)" > "$RP_JOB.out") & job=$!
  if [[ $at == vzstart ]]; then until n "tail -n +$((seen + 1)) /var/log/pve/tasks/index" | grep -q "vzrestore:$RP_VMID"; do sleep 0.3; done
  else until n "pvesh get /nodes/$RP_NODE/tasks --source active --output-format json" | grep -q "$at"; do sleep 0.3; done; sleep 2; fi
  cut_power; wait $job; r=$(cat "$RP_JOB.out"); echo "     $at: $r"
  lock=$(n "pct config $RP_VMID 2>/dev/null" | awk '/^lock:/{print $2}')
  if [[ $(status) == running ]]; then [[ $(state) == now || $(state) == old ]] || die "unknown data"; ok "$at: running, with $(state)"
  else [[ $r == *"pct unlock"* || $r == *"pct restore"* || $r == *"Start it in Proxmox"* || $r == *"start it in Proxmox"* ]] || die "$at: no way out given"; ok "$at: stopped (lock: ${lock:-none}), and the way out is given"; fi
  [[ -n $(first) ]] || die "no backup left"; ok "$at: the source backup is still there"
done
clean
