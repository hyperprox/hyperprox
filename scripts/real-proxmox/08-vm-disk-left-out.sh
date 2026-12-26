#!/usr/bin/env bash
# A VM disk that is backup=0 today but in the old backup: Proxmox would delete it, so it is refused. Without that slot in the
# backup it is kept, unused, with its data.
. "$(dirname "$0")/lib.sh"
# The path of a disk, once it can be read: an LVM disk of a stopped VM is not active, and writing to its path would make a plain file.
at() { n "p=\$(pvesm path $1); [ -b \$p ] || lvchange -ay -K \$p >/dev/null 2>&1; [ -b \$p ] || [ -s \$p ] && echo \$p" || die "$1 cannot be read"; }
sum() { local p; p=$(at "$1"); n "dd if=$p bs=1M count=50 iflag=direct 2>/dev/null | sha256sum"; }
mark() { local p; p=$(at "$1"); n "dd if=/dev/urandom of=$p bs=1M count=50 conv=fsync,notrunc 2>/dev/null"; sum "$1"; }
new_vm() { clean; n "qm create $RP_VMID --name rt-$RP_VMID --memory 256 --scsi0 $RP_DISKS:1 $*" >/dev/null; }
disk() { n "qm config $RP_VMID" | sed -n "s/^$1: \([^,]*\).*/\1/p"; }
new_vm --scsi1 "$RP_DISKS:1"; backup "" stop; d=$(disk scsi1); n "qm set $RP_VMID --scsi1 $d,backup=0" >/dev/null; s=$(mark "$d")
want "refused, by name" "$(over restore --type vm --volid "$(first)")" "scsi1 ($d)"; same "its data is there" "$(sum "$d")" "$s"
new_vm; backup "" stop; n "qm set $RP_VMID --scsi1 $RP_DISKS:1,backup=0" >/dev/null; d=$(disk scsi1); s=$(mark "$d")
want "not in the backup: restored" "$(over restore --type vm --volid "$(first)")" DONE
want "the disk is unused now" "$(n "qm config $RP_VMID")" "$d"; same "with its data" "$(sum "$d")" "$s"
clean
