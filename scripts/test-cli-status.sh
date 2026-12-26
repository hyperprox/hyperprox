#!/usr/bin/env bash
# shellcheck disable=SC2034  # the variables are read inside check strings, which eval runs
# `hyperprox status` against stand-in docker, curl and systemctl: a container stuck restarting, unhealthy, or
# restarted again and again in the last minutes is named as crash-looping (and the exit status is 1); a stopped
# one is named; all running is one line.
#
#   bash scripts/test-cli-status.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "${tmp}"' EXIT
fail=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fail=1; fi; }

mkdir -p "${tmp}/bin"
cat > "${tmp}/bin/curl" <<'EOF'
#!/bin/bash
for a in "$@"; do case "$a" in */api/auth/status) echo '{"locked":false,"bootstrapped":true}'; exit 0;; esac; done; exit 0
EOF
cat > "${tmp}/bin/systemctl" <<'EOF'
#!/bin/bash
exit 0
EOF
# docker ps lists the names in $FAKE_PS; docker inspect prints "status count health startedAt" from $FAKE_<name>.
cat > "${tmp}/bin/docker" <<'EOF'
#!/bin/bash
case "$1" in
  info) [ -z "${FAKE_DOCKER_DOWN:-}" ];;
  compose) tr ' ' '\n' <<< "${FAKE_SERVICES-api prometheus grafana redis}";;
  ps) for n in $FAKE_PS; do echo "${n#hyperprox-} $n"; done;;
  inspect) v="FAKE_${!#//-/_}"; echo "${!v}";;
esac
EOF
chmod +x "${tmp}/bin/"*
now="$(date -u +%Y-%m-%dT%H:%M:%SZ)"; old="$(date -u -d '-2 hours' +%Y-%m-%dT%H:%M:%SZ)"
st() { env PATH="${tmp}/bin:$PATH" HYPERPROX_DIR="${tmp}" "$@" bash "${here}/bin/hyperprox" status 2>&1; }

out="$(st FAKE_PS="hyperprox-api hyperprox-prometheus" FAKE_hyperprox_api="running 0 healthy ${old}" FAKE_hyperprox_prometheus="restarting 37 - ${now}")" && rc=0 || rc=$?
check "a restarting container is named as crash-looping"    '[[ "$out" == *"hyperprox-prometheus CRASH-LOOPING (restarting, restarted 37 times"* ]]'
check "  with the command that shows why"                   '[[ "$out" == *"docker logs --tail 30 hyperprox-prometheus"* ]]'
check "  and the status fails"                              '[[ "$rc" -ne 0 ]]'
out="$(st FAKE_PS="hyperprox-prometheus" FAKE_hyperprox_prometheus="running 5 - ${now}")" || true
check "running again, but restarted 5 times just now: crash-looping" '[[ "$out" == *"CRASH-LOOPING"* ]]'
out="$(st FAKE_PS="hyperprox-prometheus" FAKE_hyperprox_prometheus="running 5 - ${old}")" || true
check "restarts long ago, up for hours: fine"               '[[ "$out" == *"containers: all 1 running"* ]]'
out="$(st FAKE_PS="hyperprox-grafana" FAKE_hyperprox_grafana="running 0 unhealthy ${old}")" || true
check "an unhealthy container is named"                     '[[ "$out" == *"hyperprox-grafana CRASH-LOOPING"* ]]'
out="$(st FAKE_PS="hyperprox-redis" FAKE_hyperprox_redis="exited 0 - ${old}")" || true
check "a stopped container is named as stopped"             '[[ "$out" == *"hyperprox-redis STOPPED (exited;"* ]]'
out="$(st FAKE_PS="hyperprox-prometheus" FAKE_hyperprox_prometheus="exited 0 unhealthy ${old}")" || true
check "stopped with an old unhealthy health: stopped, not crash-looping" '[[ "$out" == *"hyperprox-prometheus STOPPED"* && "$out" != *CRASH-LOOPING* ]]'
out="$(st FAKE_PS="hyperprox-api hyperprox-ollama" FAKE_hyperprox_api="running 0 - ${old}" FAKE_hyperprox_ollama="exited 0 - ${old}" FAKE_SERVICES="api")" || true
check "a container of a profile that is off is not this install's concern" '[[ "$out" == *"containers: all 1 running"* && "$out" != *ollama* ]]'
out="$(st FAKE_PS="hyperprox-prometheus" FAKE_hyperprox_prometheus="restarting 9 - ${now}")" || true
check "no healthcheck: no \"health -\" in the line"            '[[ "$out" == *"CRASH-LOOPING (restarting, restarted 9 times;"* ]]'
out="$(st FAKE_DOCKER_DOWN=1 FAKE_PS="")" && rc=0 || rc=$?
check "docker down: said, and the status fails"            '[[ "$out" == *"docker: DOWN"* && "$rc" -ne 0 ]]'

# `hyperprox setup-link`: the wizard while it is not finished (it connects Proxmox), then the owner's sign-up page.
link() { printf '%s\n' "$@" > "${tmp}/.env"; env PATH="${tmp}/bin:$PATH" HYPERPROX_DIR="${tmp}" bash "${here}/bin/hyperprox" setup-link 2>&1 || true; }
check "setup-link: the wizard while setup is not finished"  '[[ "$(link SETUP_COMPLETE=false SETUP_SECRET=abc HYPERPROX_PUBLIC_URL=https://192.0.2.10)" == "https://192.0.2.10/setup#k=abc" ]]'
check "  the owner's page once the wizard is done"          '[[ "$(link SETUP_COMPLETE=true SETUP_SECRET=abc HYPERPROX_PUBLIC_URL=https://192.0.2.10)" == "https://192.0.2.10/login#k=abc" ]]'
check "  no link once there is an owner"                    '[[ "$(link SETUP_COMPLETE=true)" == *"already exists"* ]]'
check "  and the help names it"                             'grep -q "setup-link" <<< "$(bash "${here}/bin/hyperprox" help)"'
exit "${fail}"
