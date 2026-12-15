#!/usr/bin/env bash
# Runs a test command with its own TMPDIR and fails if the run left anything in it.
#   bash scripts/ci-test-tmp.sh <command...>
# Every test makes its temp directories under TMPDIR (os.tmpdir()), so a leftover here is a test that did not
# clean up after itself. The leftovers are named in the failure and removed, so they cannot pile up on the runner.
set -u
base="${TMPDIR:-/tmp}"
dir="$(mktemp -d "$base/hpx-test-run-XXXXXX")"
[ -n "$dir" ] && [ -d "$dir" ] || { echo "could not make a temp directory under $base" >&2; exit 1; }
chmod 755 "$dir"   # some tests run a command as another user (apt's _apt), which has to reach its scratch folders
trap 'rm -rf "$dir"' EXIT
# test-tmp-cleanup.cjs goes in through NODE_OPTIONS so that every node process a test starts removes its own temp folders too.
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TMPDIR="$dir" NODE_OPTIONS="${NODE_OPTIONS:-} --require $here/test-tmp-cleanup.cjs" "$@"
code=$?
# tsx keeps its own IPC folder (tsx-<uid>) in TMPDIR; it is not a test's.
left="$(ls -A "$dir" | grep -v '^tsx-[0-9]*$')"
if [ -n "$left" ]; then
  echo "TEST LEFT FILES BEHIND in its temp directory:" >&2
  echo "$left" | head -40 >&2
  [ "$code" -eq 0 ] && code=1
fi
exit "$code"
