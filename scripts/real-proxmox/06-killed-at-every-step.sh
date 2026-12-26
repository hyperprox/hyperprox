#!/usr/bin/env bash
# HyperProx is killed at each of its requests in turn, then goes on from its job file, as it does after a restart.
# Slow (one whole restore for each request): RP_STEP=5 tries every fifth.
. "$(dirname "$0")/lib.sh"
for (( k = 1; ; k += ${RP_STEP:-1} )); do
  new_ct; backup; now
  r=$(over restore --volid "$(first)" --kill-at "$k"); [[ $r == *NEVER-REACHED* ]] && break
  before=$(grep -o 'KILLED.*' <<<"$r"); r=$(over resume)
  same "$k ($before): it runs" "$(status)" running
  if [[ $r == DONE*vmid* ]]; then same "$k: restored" "$(state)" old; else same "$k: untouched" "$(state)" now; fi
done
ok "$k requests in all"; clean
