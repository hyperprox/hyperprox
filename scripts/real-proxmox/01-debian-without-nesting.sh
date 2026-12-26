#!/usr/bin/env bash
# Debian 12 and 13 containers without the nesting feature: restored over, they start, and warnings do not count as a failure.
. "$(dirname "$0")/lib.sh"
for t in "${RP_DEBIAN12:?template}" "${RP_DEBIAN13:?template}"; do
  new_ct "$t"; backup; now
  r=$(over restore --volid "$(first)"); want "$t: done" "$r" DONE
  same "$t: running" "$(status)" running; same "$t: the backup's data" "$(state)" old
  is_protected "$(latest)" || die "the safety backup is not protected"; ok "the safety backup is protected"
done
clean
