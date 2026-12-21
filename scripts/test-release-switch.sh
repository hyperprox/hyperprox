#!/usr/bin/env bash
# bin/hyperprox-release against a pretend install (stub systemctl and curl, no network, nothing real touched):
#  - a failed restart still reaches the health gate and the automatic rollback;
#  - the API is stopped before its dist is replaced, never swapped under a running process;
#  - a rollback across a dependency change says plainly that the dependencies were not rolled back.
#
#   bash scripts/test-release-switch.sh
set -uo pipefail
here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "${tmp}"' EXIT
fail=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fail=1; fi; }

mkdir -p "${tmp}/stubs"
cat > "${tmp}/stubs/systemctl" <<'STUB'
#!/usr/bin/env bash
# logs "<verb> <dist id at that moment>"; the first restart fails when FAIL_FIRST_RESTART is set
echo "$1 dist=$(cat "$HYPERPROX_DIR/apps/api/dist/id" 2>/dev/null)" >> "$HPX_STUB_LOG"
if [ "$1" = restart ] && [ -n "${FAIL_FIRST_RESTART:-}" ] && [ ! -e "$HPX_STUB_LOG.failed" ]; then touch "$HPX_STUB_LOG.failed"; exit 1; fi
exit 0
STUB
cat > "${tmp}/stubs/curl" <<'STUB'
#!/usr/bin/env bash
# healthy only while the live API dist is the one marked good
if [ -e "$HYPERPROX_DIR/apps/api/dist/good" ]; then printf 200; else printf 500; fi
STUB
chmod +x "${tmp}/stubs/"*

# a pretend install: running release "old" (good), and a built release "new" (does not come up)
setup() {
  local d="$1"
  mkdir -p "$d/apps/api/dist" "$d/releases/old/frontend" "$d/releases/old/api-dist" "$d/releases/new/frontend" "$d/releases/new/api-dist" "$d/systemd"
  echo old > "$d/apps/api/dist/id"; touch "$d/apps/api/dist/good"
  echo old > "$d/releases/old/api-dist/id"; touch "$d/releases/old/api-dist/good"
  echo new > "$d/releases/new/api-dist/id"
  ln -s "$d/releases/old" "$d/releases/current"
}
run() {  # run <dir> -> output in $out, exit in $rc
  out="$(HYPERPROX_DIR="$1" SYSTEMD_DIR="$1/systemd" PATH="${tmp}/stubs:$PATH" HPX_STUB_LOG="$1/log" HPX_HEALTH_TIMEOUT=2 HPX_HEALTH_EDGE= \
    bash "${here}/bin/hyperprox-release" activate new 2>&1)"; rc=$?
}

d="${tmp}/a"; setup "$d"; FAIL_FIRST_RESTART=1 run "$d"
check "R-151: a failed restart still rolls back (exit 1, old API dist back)" '[[ $rc -eq 1 && "$(cat "$d/apps/api/dist/id")" == old && "$out" == *"Rolled back to old"* ]]'

d="${tmp}/b"; setup "$d"; run "$d"
check "R-152: the API is stopped while its dist is still the old one" 'grep -qx "stop dist=old" "$d/log"'
check "R-152: and stopped before the first restart" '[[ "$(grep -n "^stop" "$d/log" | head -1 | cut -d: -f1)" -lt "$(grep -n "^restart" "$d/log" | head -1 | cut -d: -f1)" ]]'

d="${tmp}/c"; setup "$d"; echo aaa > "$d/releases/old/deps"; echo bbb > "$d/releases/new/deps"; run "$d"
check "R-150: a rollback across a dependency change says so" '[[ "$out" == *"dependencies"*"not rolled back"* ]]'
d="${tmp}/e"; setup "$d"; echo aaa > "$d/releases/old/deps"; echo aaa > "$d/releases/new/deps"; run "$d"
check "R-150: no such warning when the dependencies did not change" '[[ "$out" != *"not rolled back"* ]]'

# a swap that fails after the API was stopped must not leave it stopped
mkdir -p "${tmp}/failcp"; printf '#!/usr/bin/env bash\nexit 1\n' > "${tmp}/failcp/cp"; chmod +x "${tmp}/failcp/cp"
d="${tmp}/f"; setup "$d"
out="$(HYPERPROX_DIR="$d" SYSTEMD_DIR="$d/systemd" PATH="${tmp}/failcp:${tmp}/stubs:$PATH" HPX_STUB_LOG="$d/log" HPX_HEALTH_TIMEOUT=2 HPX_HEALTH_EDGE= \
  bash "${here}/bin/hyperprox-release" activate new 2>&1)"; rc=$?
check "a failed swap exits non-zero" '[[ $rc -ne 0 ]]'
check "a failed swap starts the API again, after stopping it" '[[ "$(tail -n 1 "$d/log")" == start* ]] && grep -q "^stop" "$d/log"'
check "a failed swap leaves the old API dist in place" '[[ "$(cat "$d/apps/api/dist/id")" == old ]]'

exit $fail
