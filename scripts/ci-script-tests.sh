#!/usr/bin/env bash
# Runs the script tests, scripts/test-*.sh, for CI:
#   ci-script-tests.sh plain    the ones that need no Docker
#   ci-script-tests.sh docker   the ones that start containers; exit 77 when this machine has no Docker
#   ci-script-tests.sh list plain|docker    only name them
# The ones that start containers are named in DOCKER below. All of them run
# even when one fails; the names of the failed ones are at the end.
set -uo pipefail
cd "$(dirname "$0")/.."
DOCKER=(grafana-admin-absent grafana-gpu-rows monitoring-front nginx-front)
list=0; [[ "${1:-}" == list ]] && { list=1; shift; }
kind="${1:-}"; [[ "$kind" == plain || "$kind" == docker ]] || { echo "usage: $0 [list] plain|docker" >&2; exit 2; }
tests=()
for f in scripts/test-*.sh; do
  n="${f#scripts/test-}"; n="${n%.sh}"; k=plain
  for d in "${DOCKER[@]}"; do [[ "$n" == "$d" ]] && k=docker; done
  [[ "$k" == "$kind" ]] && tests+=("$n")
done
[[ "$list" == 0 ]] || { printf '%s\n' "${tests[@]}"; exit 0; }
if [[ "$kind" == docker ]] && ! docker info >/dev/null 2>&1; then
  echo "NOT RUN: this runner has no working Docker, so these were not tested: ${tests[*]}"; exit 77
fi
failed=()
for n in "${tests[@]}"; do
  echo "== scripts/test-$n.sh"
  bash "scripts/test-$n.sh" || failed+=("$n")
done
[[ "${#failed[@]}" == 0 ]] || { echo "FAILED: ${failed[*]}"; exit 1; }
echo "all ${#tests[@]} passed"
