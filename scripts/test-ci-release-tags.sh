#!/usr/bin/env bash
# ci-release-tags.sh on a small made-up repository: tags on main pass, a tag on a side branch fails, also from a shallow clone.
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1 GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.com GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.com
fail=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; echo "$out"; fail=1; fi; }
g() { git -C "$tmp/origin" "$@"; }
git init -q -b main "$tmp/origin"
g commit -q --allow-empty -m one; g tag v1.0.0; g commit -q --allow-empty -m two; g tag -a v1.1.0 -m v1.1.0; g commit -q --allow-empty -m three
clone() { rm -rf "$tmp/c"; git clone -q --depth 1 "file://$tmp/origin" "$tmp/c"; }
clone; out="$(cd "$tmp/c" && bash "$here/ci-release-tags.sh" 2>&1)"; rc=$?
check "tags on main pass, from a shallow clone" '[[ $rc -eq 0 ]] && grep -q "2 of 2 release tags" <<< "$out"'
g checkout -q -b side v1.0.0; g commit -q --allow-empty -m side; g tag v1.2.0; g checkout -q main
clone; out="$(cd "$tmp/c" && bash "$here/ci-release-tags.sh" 2>&1)"; rc=$?
check "a tag on a side branch fails, by name"   '[[ $rc -ne 0 ]] && grep -q "FAIL   v1.2.0" <<< "$out"'
exit "$fail"
