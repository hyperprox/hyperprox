#!/usr/bin/env bash
# The backup storage keeps one backup: the safety backup is neither refused nor does it push the source backup out.
. "$(dirname "$0")/lib.sh"
old=$(n "pvesh get /storage/$RP_PBS --output-format json" | sed -n 's/.*"prune-backups":"\([^"]*\)".*/\1/p')
undo() { if [[ -n $old ]]; then n "pvesm set $RP_PBS --prune-backups '$old'"; else n "pvesm set $RP_PBS --delete prune-backups"; fi; }; trap undo EXIT
new_ct; backup; source=$(first); now; n "pvesm set $RP_PBS --prune-backups keep-last=1"
want "done" "$(over restore --volid "$source")" DONE
same "both backups are there" "$(n "pvesm list $RP_PBS --content backup --vmid $RP_VMID" | awk 'NR>1' | wc -l)" 2
is_protected "$source" && die "the source backup is still protected"; ok "the source backup is as it was"
clean
