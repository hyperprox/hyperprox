#!/usr/bin/env bash
# What Proxmox would refuse is refused while the guest still runs; a renamed guest and HA "disabled" are handled.
. "$(dirname "$0")/lib.sh"
refused() { want "$1: refused" "$(over restore --volid "$(first)")" "$2"; same "$1: it still runs" "$(status)" running; }
new_ct; n "mkdir -p /srv/rt; pct set $RP_VMID --mp0 /srv/rt,mp=/mnt/rt; pct reboot $RP_VMID"; sleep 5; backup; refused "a folder of the node" "mounted into the container"
new_ct; n "pct stop $RP_VMID; printf 'lxc.idmap: u 0 100000 65536\nlxc.idmap: g 0 100000 65536\n' >> /etc/pve/lxc/$RP_VMID.conf; pct start $RP_VMID"; sleep 5; backup; refused "idmap lines" "hand-written LXC settings"
new_ct; backup; n "pct set $RP_VMID --protection 1"; refused protection Protection; n "pct set $RP_VMID --protection 0"
n "pct set $RP_VMID --memory 768 --hostname rt-new-$RP_VMID"; n "pct reboot $RP_VMID"; sleep 5
want "a renamed guest is restored" "$(over restore --volid "$(first)")" DONE; same "and runs" "$(status)" running
if [[ -n ${RP_HA:-} ]]; then   # needs a node where HA may run (its watchdog can reboot the node)
  n "pct stop $RP_VMID; ha-manager add ct:$RP_VMID --state disabled"; sleep 15; source=$(first)
  want "HA disabled: restored" "$(over restore --volid "$source")" DONE
  want "and still disabled" "$(n "ha-manager config")" "state disabled"; same "and off" "$(status)" stopped; n "ha-manager remove ct:$RP_VMID"
fi
clean
