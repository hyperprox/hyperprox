#!/usr/bin/env bash
# While another backup of the guest runs it is refused, and that backup finishes.
. "$(dirname "$0")/lib.sh"
new_ct; backup; source=$(first); now
n "vzdump $RP_VMID --storage $RP_PBS --mode snapshot --bwlimit 5000" >/dev/null & job=$!
until n "pvesh get /cluster/tasks --output-format json" | grep -q '"type":"vzdump"'; do sleep 0.5; done; sleep 2
want "refused" "$(over restore --volid "$source")" "running"; same "the guest runs" "$(status)" running
wait $job; ok "the other backup finished"; want "and then it works" "$(over restore --volid "$source")" DONE
clean
