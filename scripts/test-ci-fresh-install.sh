#!/usr/bin/env bash
# Proves the fresh-install job never leaves its container behind and never touches one it did not create: destroyed
# after a failure, destroyed by the after_script `cleanup` mode (timeout/cancel), a foreign container on the chosen ID
# is refused and kept, and the start-of-job sweep removes only marked, pool-owned containers older than 2 h.
# The Proxmox API is faked with a `curl` on PATH backed by a directory of container files.
set -uo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
. "$here/ci-tools.sh" jq   # the script under test needs it too
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
mkdir -p "$t/bin" "$t/ct"
printf '#!/bin/sh\nexit 0\n' >"$t/bin/sleep"; chmod +x "$t/bin/sleep"
cat >"$t/bin/curl" <<'FAKE'
#!/usr/bin/env bash
m=GET; url=""; desc=""; vmid=""
while [ $# -gt 0 ]; do case "$1" in
  -X) m="$2"; shift 2;;
  --data-urlencode) case "$2" in description=*) desc="${2#description=}";; vmid=*) vmid="${2#vmid=}";; esac; shift 2;;
  http*) url="$1"; shift;; *) shift;; esac; done
d="$FAKE_DIR"; echo "$m $url" >>"$d/calls"
case "$m $url" in
  "GET "*/pools/*) printf '{"data":{"members":[%s]}}' "$(for f in "$d"/ct/*; do case "$f" in *.meta|*.host) continue;; esac; [ -e "$f" ] && ! grep -q '^nopool' "$f.meta" 2>/dev/null && printf '{"type":"lxc","vmid":%s},' "$(basename "$f")"; done | sed 's/,$//')";;
  "GET "*/lxc/*/config) f="$d/ct/$(sed 's|.*/lxc/\([0-9]*\)/config|\1|' <<<"$url")"; [ -e "$f" ] || exit 22; h=hpx-ci-install; [ -e "$f.host" ] && h="$(cat "$f.host")"; jq -n --arg x "$(cat "$f")" --arg h "$h" '{data:{description:$x,hostname:$h}}';;
  "GET "*/tasks/*) echo '{"data":{"status":"stopped","exitstatus":"OK"}}';;
  "POST "*/status/stop) echo '{"data":"UPID:stop"}';;
  "DELETE "*/lxc/*) id="$(sed 's|.*/lxc/\([0-9]*\).*|\1|' <<<"$url")"; rm -f "$d/ct/$id"; echo "deleted $id" >>"$d/calls"; echo '{"data":"UPID:del"}';;
  "POST "*/lxc) printf '%s' "$desc" >"$d/ct/$vmid"; echo '{"data":"UPID:create"}';;
  # What a browser gets from the new machine: nginx on https answers; the API and the web app are on loopback only.
  "GET "*/interfaces) [ -n "${FAKE_IP:-}" ] || exit 22; echo "{\"data\":[{\"name\":\"eth0\",\"inet\":\"$FAKE_IP/24\"}]}";;
  "GET https://192.0.2.77/"*) [ -n "${FAKE_SETUP_DOWN:-}" ] && [ "$url" = https://192.0.2.77/setup ] && { printf 502; exit 0; }; printf 200;;
  "GET http://192.0.2.77:"*) printf 000; exit 7;;
  *) exit 22;;
esac
FAKE
printf '#!/bin/sh\nexit 0\n' >"$t/bin/ssh"; chmod +x "$t/bin/ssh"
chmod +x "$t/bin/curl"
export FAKE_DIR="$t" PATH="$t/bin:$PATH" FRESH_INSTALL_STATE="$t/state"
export PVE_API_URL=https://pve.invalid:8006 PVE_TOKEN_ID=ci@pve!t PVE_TOKEN_SECRET=FAKE.NOT_REAL PVE_NODE=n1 PVE_STORAGE=s PVE_TEMPLATE=s:vztmpl/x PVE_POOL=ci PVE_VMID_BASE=250
fails=0
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (wanted $2, got $3)"; fails=$((fails+1)); fi; }
has() { [ -e "$t/ct/$1" ] && echo yes || echo no; }
run() { bash "$here/ci-fresh-install.sh" "$@" >"$t/out" 2>&1; echo $?; }
old=$(( $(date +%s) - 10000 )); new=$(( $(date +%s) - 60 ))

# 1. A run that fails after creating (no address) destroys its own container.
check "failing run exits non-zero" 1 "$(CI_JOB_ID=11 run)"
check "its container is gone after a failure" no "$(has 250)"
rm -f "$t/state"

# 2. A foreign container on the chosen ID is refused and kept.
echo "someone elses guest" >"$t/ct/250"
check "foreign ID refused" 1 "$(CI_JOB_ID=12 run)"
check "foreign container kept" yes "$(has 250)"
grep -q 'already exists' "$t/out"; check "says why" 0 $?
rm -f "$t/ct/250" "$t/state"

# 3. after_script cleanup mode: removes the recorded container only if it names this job.
echo "HyperProx CI fresh-install test hpx-ci-fresh-install uniq=7-77 created=$new ; destroyed" >"$t/ct/250"
echo "250 7-77" >"$t/state"
check "cleanup mode ok" 0 "$(run cleanup)"; check "recorded container destroyed by cleanup" no "$(has 250)"
echo "HyperProx CI fresh-install test hpx-ci-fresh-install uniq=9-99 created=$new ; destroyed" >"$t/ct/250"
echo "250 7-77" >"$t/state"
run cleanup >/dev/null; check "cleanup keeps a container of another job" yes "$(has 250)"
rm -f "$t/ct/250" "$t/state"

# 4. Sweep: only marked, in-pool, older than 2 h.
echo "x hpx-ci-fresh-install uniq=1-1 created=$old ; d" >"$t/ct/260"
echo "x hpx-ci-fresh-install uniq=2-2 created=$new ; d" >"$t/ct/261"
echo "a plain guest in the pool" >"$t/ct/262"
echo "x hpx-ci-fresh-install uniq=3-3 created=$old ; d" >"$t/ct/263"; echo nopool >"$t/ct/263.meta"
CI_JOB_ID=13 run >/dev/null
check "stale marked container swept" no "$(has 260)"
check "recent marked container kept" yes "$(has 261)"
check "unmarked pool guest kept" yes "$(has 262)"
check "marked but outside the pool kept" yes "$(has 263)"
echo "x hpx-ci-fresh-install uniq=4-4 created=$old ; d" >"$t/ct/264"; echo other-host >"$t/ct/264.host"
CI_JOB_ID=14 run >/dev/null
check "marked, old, but another hostname kept" yes "$(has 264)"
rm -f "$t/ct/264" "$t/ct/264.host"

# 5. A non-numeric PVE_VMID_BASE fails closed: nothing swept, nothing created.
echo "x hpx-ci-fresh-install uniq=5-5 created=$old ; d" >"$t/ct/265"
check "non-numeric VMID base refused" 1 "$(PVE_VMID_BASE='250/../x' CI_JOB_ID=15 run)"
check "nothing swept when refused" yes "$(has 265)"
grep -q 'must be a number' "$t/out"; check "says why" 0 $?


# 6. A good install passes, by what nginx answers; one whose setup page is down fails. Both remove their container.
rm -f "$t"/ct/* "$t/state"
check "a good install passes" 0 "$(FAKE_IP=192.0.2.77 CI_JOB_ID=16 run)"; [ "$fails" = 0 ] || tail -3 "$t/out"
check "its container is gone" no "$(has 250)"
check "a dead setup page fails it" 1 "$(FAKE_IP=192.0.2.77 FAKE_SETUP_DOWN=1 CI_JOB_ID=17 run)"
check "that container is gone too" no "$(has 250)"

[ "$fails" = 0 ] && echo "all passed"; exit "$fails"
