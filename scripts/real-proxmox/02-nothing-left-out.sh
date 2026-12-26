#!/usr/bin/env bash
# The safety backup has /tmp and /var/tmp, with the same checksums. A node that leaves paths out is refused before the stop.
# It also shows what a .pxarexclude file does: HyperProx cannot see it, and the docs say so.
. "$(dirname "$0")/lib.sh"
new_ct; backup
ct 'for d in /tmp /var/tmp /srv; do head -c 5000000 /dev/urandom > $d/keep; done; mkdir -p /srv/x; echo secret > /srv/x/f; echo x > /srv/.pxarexclude; sync'
sums=$(ct 'sha256sum /tmp/keep /var/tmp/keep /srv/keep')
source=$(first)
n "cp -a /etc/vzdump.conf /root/vzdump.conf.rt; echo 'exclude-path: /srv/big' >> /etc/vzdump.conf"
r=$(over restore --volid "$source"); n 'cp -a /root/vzdump.conf.rt /etc/vzdump.conf'
want "a node that leaves paths out is refused" "$r" "leaves paths out"; same "and the guest still runs" "$(status)" running
want "restored" "$(over restore --volid "$source")" DONE
safety=$(latest); n "pct stop $RP_VMID; pct restore $RP_VMID $safety --force 1 --storage $RP_DISKS && pct start $RP_VMID" >/dev/null; sleep 5
same "every checksum is the same in the safety backup" "$(ct 'sha256sum /tmp/keep /var/tmp/keep /srv/keep')" "$sums"
echo "note: a folder in .pxarexclude is $(ct 'test -e /srv/x/f && echo in || echo NOT in') the safety backup"
clean
