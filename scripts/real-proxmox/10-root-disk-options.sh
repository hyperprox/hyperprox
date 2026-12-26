#!/usr/bin/env bash
# The root disk's options come back with the restore, as they were in the backup.
. "$(dirname "$0")/lib.sh"
new_ct; v=$(n "pct config $RP_VMID" | sed -n 's/^rootfs: \([^,]*\).*/\1/p')
n "pct stop $RP_VMID; pct set $RP_VMID --rootfs '$v,size=4G,acl=1,mountoptions=noatime;lazytime,replicate=0'; pct start $RP_VMID"; sleep 5
opts() { n "pct config $RP_VMID" | sed -n 's/^rootfs: //p' | tr ',' '\n' | grep -E '^(acl|mountoptions|quota|replicate|size)=' | sort | tr '\n' ' '; }
o=$(opts); backup; now
want "done" "$(over restore --volid "$(first)")" DONE; same "the same options" "$(opts)" "$o"
clean
