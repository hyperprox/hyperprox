#!/usr/bin/env bash
# The part of bootstrap.sh that writes HyperProx's key into root's authorized_keys and takes it out again, run here on a
# made-up file. Whole installs with it, failed ones included, are in packages/hardware/test/bootstrap.test.js.
set -uo pipefail
cd "$(dirname "$0")/.."
tmp="$(mktemp -d)"; trap 'rm -rf "$tmp"' EXIT
fail=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fail=1; fi; }
for f in ak_keep ak_check ak_add ak_remove; do
  eval "$(sed -n "/^$f() {/,/^}/p" bootstrap.sh)"
  declare -F "$f" >/dev/null || { echo "FAIL  $f not found in bootstrap.sh"; exit 1; }
done
warn() { echo "WARN $*"; }
CTID=100; NL_DIR="$tmp"; NL_LINE='ssh-ed25519 AAAAours hyperprox-ct100'
# On a node the file is a link into the cluster's filesystem: it is written into, never replaced.
mkdir "$tmp/ssh" "$tmp/pve"; AK_FILE="$tmp/ssh/authorized_keys"; REAL="$tmp/pve/authorized_keys"; ln -s "$REAL" "$AK_FILE"
own=$'# mine\nssh-rsa AAAAold old@pc\n\nssh-ed25519 AAAAown owner@pc'
clean() { [ "$(ls -A "$tmp/ssh")" = authorized_keys ] && [ -L "$AK_FILE" ]; }

printf '%s' "$own" > "$REAL"; ak_add; rc=$?
check "added on a line of its own behind a key without a line end" '[ $rc -eq 0 ] && cmp -s "$REAL" <(printf "%s\n%s\n" "$own" "$NL_LINE") && clean'
ak_remove; rc=$?
check "taken out again: every other line as it was" '[ $rc -eq 0 ] && cmp -s "$REAL" <(printf "%s\n" "$own") && clean'
: > "$REAL"; ak_add; ak_remove; rc=$?
check "the only key in the file: gone, the file is empty and still there" '[ $rc -eq 0 ] && [ -e "$REAL" ] && [ ! -s "$REAL" ] && clean'
printf '%s\nssh-ed25519 AAAAours hyperprox-ct1001\nx%s\n' "$own" "$NL_LINE" > "$REAL"; cp "$REAL" "$tmp/before"; ak_add; ak_remove
check "lines that only look like it stay" 'cmp -s "$REAL" "$tmp/before"'

printf '%s\n' "$own" > "$REAL"
tee() { command tee /dev/null > /dev/null; return 1; }   # nothing arrives
ak_add; rc=$?; unset -f tee
check "nothing written: says so and leaves the file as it was" '[ $rc -ne 0 ] && cmp -s "$REAL" <(printf "%s\n" "$own") && clean'
tee() { command cat > /dev/null; : > "$REAL"; }   # the file comes out empty
ak_add; rc=$?; unset -f tee
check "the file came out empty: put back" '[ $rc -ne 0 ] && cmp -s "$REAL" <(printf "%s\n" "$own") && clean'
ak_add
cat() { if [ "${2:-}" = "$tmp/wanted" ]; then echo gone; else command cat "$@"; fi; }   # the write that takes the key out goes wrong
ak_remove; rc=$?; unset -f cat
check "taking it out went wrong: put back, with every key" '[ $rc -ne 0 ] && cmp -s "$REAL" <(printf "%s\n%s\n" "$own" "$NL_LINE") && clean'

# The Proxmox exporter starts only once it has a token (it logged 401 errors without one).
check "pve-exporter has a profile of its own" 'awk "/^  pve-exporter:/,/^  ollama:/" docker-compose.yml | grep -q "profiles: \[pve-metrics\]"'
exit "$fail"
