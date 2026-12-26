#!/usr/bin/env bash
# No room for the old and the new disks together: refused before the stop. Room that runs out half-way: the guest runs again.
. "$(dirname "$0")/lib.sh"
: "${RP_SMALL:?a thick LVM storage with room for one 4 GB disk, not two}"
RP_ROOTFS=$RP_SMALL:4 new_ct; backup; now
want "refused" "$(over restore --volid "$(first)")" "Proxmox makes the new disks before"
same "it still runs" "$(status)" running; same "with its data" "$(state)" now
: "${RP_THIN:?a small thin pool: 6 GB, not thick}"
RP_ROOTFS=$RP_THIN:4 new_ct; ct 'head -c 2000000000 /dev/urandom > /root/fill; sync'; backup; now
r=$(over restore --volid "$(first)"); echo "     $r"
if [[ $r == FAILED* ]]; then same "it runs" "$(status)" running; same "with its data" "$(state)" now; else want "or it fitted" "$r" DONE; fi
clean
