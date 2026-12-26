#!/usr/bin/env bash
# shellcheck disable=SC2034  # the variables are read inside check strings, which eval runs
# install.sh's own checks, lifted out and run against stand-ins: which containers count as not running properly
# (so a crash-looping Prometheus fails the install instead of passing it), the Prometheus retention size for the
# free disk, and the advice for keeping a container's address (it is never written inside the container).
#
#   bash scripts/test-install-checks.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tmp="$(mktemp -d)"; trap 'rm -rf "${tmp}"' EXIT
fail=0
check() { if eval "$2"; then echo "ok    $1"; else echo "FAIL  $1"; fail=1; fi; }
for f in compose_rows container_problems prometheus_size lxc_static_advice refuse_on_node; do
  eval "$(sed -n "/^${f}() {/,/^}/p" "${here}/install.sh")"
  declare -F "$f" >/dev/null || { echo "FAIL  ${f} not found in install.sh"; exit 1; }
done
warn() { echo "WARN $*"; }; info() { echo "INFO $*"; }

# On a Proxmox node the installer stops (it would put Docker on the node), with or without a terminal, unless the
# flag says otherwise. In a guest it says nothing and goes on.
on_node() { (ON_NODE="$1" HPX_PVE_ETC="$2" PATH="$3"; refuse_on_node) < /dev/null; }
mkdir -p "${tmp}/node" "${tmp}/etc-pve"; printf '#!/bin/bash\necho pve-manager/9.1.0/abc\n' > "${tmp}/node/pveversion"; chmod +x "${tmp}/node/pveversion"
none="${tmp}/no-such"
rc=0; out="$(on_node false "$none" "${tmp}/node")" || rc=$?
check "a Proxmox node: refused, naming the command to run instead" '[[ $rc -eq 1 && "$out" == *"Nothing was installed"*"/bootstrap.sh | bash"* ]]'
rc=0; out="$(on_node false "${tmp}/etc-pve" "$none")" || rc=$?
check "a node whose tools are not on the PATH: refused too" '[[ $rc -eq 1 ]]'
rc=0; out="$(on_node true "$none" "${tmp}/node")" || rc=$?
check "--on-proxmox-node goes on, and says so" '[[ $rc -eq 0 && "$out" == WARN*--on-proxmox-node* ]]'
rc=0; out="$(on_node false "$none" "$none")" || rc=$?
check "in a guest: nothing said, and it goes on" '[[ $rc -eq 0 && -z "$out" ]]'
check "the node check comes before anything is installed" '[[ "$(sed -n "/^main() {/,/^}/p" "${here}/install.sh" | grep -nm1 refuse_on_node | cut -d: -f1)" -lt "$(sed -n "/^main() {/,/^}/p" "${here}/install.sh" | grep -nm1 detect_environment | cut -d: -f1)" ]]'
check "--on-proxmox-node is a flag it knows" 'grep -qE "^ *--on-proxmox-node\) +ON_NODE=true" "${here}/install.sh"'

# Downloads: tried again, with the reason when they never work. Nothing here goes on the network.
for f in net_retry net_screen net_say net_why net_step apt_lists clone_whole run_with_spinner; do
  eval "$(sed -n "/^${f}() {/,/^}/p; /^${f}() {.*}$/q" "${here}/install.sh")"
  declare -F "$f" >/dev/null || { echo "FAIL  ${f} not found in install.sh"; exit 1; }
done
block() { sed -n '/^# ── hpx-net begin/,/^# ── hpx-net end/p' "${here}/$1"; }
check "both installers carry the same hpx-net block" '[[ "$(block install.sh | wc -l)" -gt 40 && "$(block install.sh)" == "$(block bootstrap.sh)" ]]'
eval "$(grep "^NET_CURL=" "${here}/install.sh")"
export HPX_RETRY_PAUSE=0
works_at() { echo x >> "${tmp}/tries"; [[ "$(wc -l < "${tmp}/tries")" -ge "$1" ]]; }
tries() { wc -l < "${tmp}/tries"; }
: > "${tmp}/tries"; rc=0; net_retry works_at 3 >/dev/null || rc=$?
check "a download that works the third time is a success" '[[ $rc -eq 0 && "$(tries)" -eq 3 ]]'
: > "${tmp}/tries"; rc=0; net_retry works_at 9 >/dev/null || rc=$?
check "  and three failures are a failure" '[[ $rc -eq 1 && "$(tries)" -eq 3 ]]'
# What a person sees while the command's own output goes to the log: plain, and on a terminal under a spinner.
ui_warn() { echo "! $1"; }
hidden() { "$@" > "${tmp}/hidden" 2>&1; }
UI_FANCY=0; : > "${tmp}/tries"; seen="$(net_screen hidden net_retry works_at 3)"
check "trying again is said on screen" '[[ "$seen" == "! That did not work. Trying again in 5 seconds: try 2 of 3."$'"'\\n'"'"! That did not work. Trying again in 10 seconds: try 3 of 3." ]]'
UI_FANCY=1; : > "${tmp}/tries"; seen="$(net_screen hidden net_retry works_at 2)"
check "  and over a spinner its lines are cleared first" '[[ "$seen" == $'"'\\r\\e[J! That did not work. Trying again in 5 seconds: try 2 of 3.'"' ]]'
UI_FANCY=0

# A real server on this machine that stops half-way, or sends slowly without stopping. The limit is 30 seconds; 2 here.
python3 - "${tmp}/port" <<'PY' &
import http.server, sys, time, socketserver
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        self.send_response(200); self.send_header('Content-Length', '20'); self.end_headers()
        for i in range(20):
            if self.path == '/stalls' and i == 10: time.sleep(30)
            try: self.wfile.write(b'x'); self.wfile.flush()
            except OSError: return
            time.sleep(.25)
    def log_message(self, *a): pass
class S(socketserver.ThreadingMixIn, http.server.HTTPServer): daemon_threads = True
s = S(('127.0.0.1', 0), H); open(sys.argv[1], 'w').write(str(s.server_port)); s.serve_forever()
PY
server=$!; trap 'kill ${server} 2>/dev/null; rm -rf "${tmp}"' EXIT
for _ in $(seq 1 50); do [[ -s "${tmp}/port" ]] && break; sleep .1; done
quick=("${NET_CURL[@]/#30/2}"); url="http://127.0.0.1:$(cat "${tmp}/port")"
rc=0; t0=$SECONDS; said="$("${quick[@]}" "${url}/stalls" -o "${tmp}/got" 2>&1)" || rc=$?
check "a download that stalls half-way ends by itself, and is named as the connection" '[[ $rc -eq 28 && $((SECONDS - t0)) -lt 12 && "$(net_why <<< "$said")" == "the connection failed: "*"too slow"* ]]'
rc=0; "${quick[@]}" "${url}/slow" -o "${tmp}/got" || rc=$?
check "  a slow one that keeps moving is not cut off" '[[ $rc -eq 0 && "$(wc -c < "${tmp}/got")" -eq 20 ]]'
check "every download has those limits" '[[ "${NET_CURL[*]}" == *"--connect-timeout 15 --speed-limit 1 --speed-time 30"* ]] && ! grep -hE "^[^#]*curl -f[^|]* -o " "${here}/install.sh" "${here}/packages/hardware/node/"*.sh | grep -vE "speed-time 30|/dev/null" && [[ "$(grep -c "http.lowSpeedLimit=1 -c http.lowSpeedTime=30 clone" "${here}/install.sh")" == 1 ]]'
while IFS='|' read -r said why; do
  check "why: ${said:0:50}" '[[ "$(net_why <<< "$said")" == "$why" ]]'
done <<'EOF'
curl: (6) Could not resolve host: raw.githubusercontent.com|could not resolve raw.githubusercontent.com
fatal: unable to access 'https://github.com/a/b.git/': Could not resolve host: github.com|could not resolve github.com
W: Failed to fetch http://deb.debian.org/debian/dists/x/InRelease  Temporary failure resolving 'deb.debian.org'|could not resolve deb.debian.org
npm error network request to https://registry.npmjs.org/pnpm failed, reason: getaddrinfo EAI_AGAIN registry.npmjs.org|could not resolve registry.npmjs.org
Error response from daemon: Get "https://registry-1.docker.io/v2/": dial tcp: lookup registry-1.docker.io on 192.0.2.53:53: no such host|could not resolve registry-1.docker.io
curl: (7) Failed to connect to github.com port 443 after 9 ms: Could not connect to server|the connection failed: curl: (7) Failed to connect to github.com port 443 after 9 ms: Could not connect to server
the connection failed: early EOF|the connection failed: early EOF
connect to 192.0.2.7 port 443 failed: Network is unreachable|the connection failed: connect to 192.0.2.7 port 443 failed: Network is unreachable
dial tcp 192.0.2.7:443: connect: no route to host|the connection failed: dial tcp 192.0.2.7:443: connect: no route to host
curl: (28) SSL connection timeout|the connection failed: curl: (28) SSL connection timeout
error TS2304: Cannot find name 'x'|
EOF
(
  REPO_URL=x HYPERPROX_DIR="${tmp}/hyperprox"
  # A clone that stops part-way twice, leaving files behind, then works.
  git() { mkdir "${!#}" || return 1; echo x >> "${tmp}/clones"; [[ "$(wc -l < "${tmp}/clones")" -ge 3 ]] && { touch "${!#}/whole"; return 0; }; touch "${!#}/half"; return 1; }
  net_retry clone_whole >/dev/null
)
(
  REPO_URL=https://git.example.com/x HYPERPROX_DIR="${tmp}/other"; NET_CURL=(false_curl); false_curl() { return 28; }
  git() { echo x >> "${tmp}/other-clones"; }
  clone_whole
) && rc=0 || rc=$?
check "a server that does not answer: the clone is not left waiting for minutes" '[[ $rc -eq 1 && ! -e "${tmp}/other-clones" ]]'
check "a clone that stopped part-way starts clean and leaves nothing beside it" '[[ "$(ls "${tmp}/hyperprox")" == whole && ! -e "${tmp}/hyperprox.cloning" ]]'
(
  apt-get() { echo "$*" >> "${tmp}/apt"; [[ "$*" != *Error-Mode=any* ]]; }
  apt_lists >/dev/null
)
check "a package list that stays broken is not the end" '[[ $? -eq 0 && "$(wc -l < "${tmp}/apt")" -eq 4 ]]'
out="$(UI_LOG="${tmp}/ui.log"; LOG_FILE="$UI_LOG"; NESTED=1; HPX_WHY_FILE="${tmp}/why"; NET_WHY=""; echo "curl: (6) Could not resolve host: older.example.com" > "$UI_LOG"
  ui_try() { UI_RC=0; "$@" || UI_RC=$?; }; ui_run() { shift; "$@" >> "$UI_LOG" 2>&1; }; die() { echo "DIE $*"; exit 1; }
  gone() { echo "curl: (6) Could not resolve host: get.example.com" >&2; return 6; }; broken() { echo "error TS1"; return 2; }
  (run_with_spinner "Getting it" net_retry gone) || true; cat "${tmp}/why"; (run_with_spinner "Building" broken) || true; (run_with_spinner "Fetching" net_retry broken) || true)"
check "the last message names what could not be reached, and says to run it again" 'grep -qx "DIE Getting it failed: could not resolve get.example.com. Run the same command again." <<< "$out" && grep -qx "could not resolve get.example.com" <<< "$out"'
check "  and any other failure is not blamed on the network" 'grep -q "^DIE Building failed. See" <<< "$out" && grep -q "^DIE Fetching failed. See" <<< "$out"'
check "every single fetch in install.sh is tried again" '! grep -nE "^[^#]*(run_with_spinner|ui_run) .*(git clone|docker (compose )?pull|npm install|apt-get install)" "${here}/install.sh" | grep -v net_retry && ! grep -qE "^[^#]*curl [^|]*\| *(bash|gpg)" <(sed "/^#/d; s/echo .*//; s/try=.*//" "${here}/install.sh")'

mkdir -p "${tmp}/bin"
cat > "${tmp}/bin/docker" <<'EOF'
#!/bin/bash
case "$1" in
  compose) tr ' ' '\n' <<< "${FAKE_SERVICES-api prometheus grafana redis old}";;
  ps) printf '%s\n' "${FAKE_PS}" | tr '|' '\n';;
esac
EOF
chmod +x "${tmp}/bin/docker"
cp() { :; }
ps_with() { FAKE_PS="$1" HYPERPROX_DIR="${tmp}" PATH="${tmp}/bin:$PATH" bash -c "$(declare -f compose_rows container_problems); container_problems"; }

out="$(ps_with 'api hyperprox-api running Up 2 minutes|prometheus hyperprox-prometheus restarting Restarting (1) 3 seconds ago|grafana hyperprox-grafana running Up 1 minute (unhealthy)|redis hyperprox-redis running Up 1 minute (healthy)|old hyperprox-old exited Exited (1) 5 minutes ago')"
check "a restarting container is a problem"     'grep -qx "hyperprox-prometheus restarting" <<< "$out"'
check "an unhealthy one too"                    'grep -qx "hyperprox-grafana unhealthy" <<< "$out"'
check "an exited one too"                       'grep -qx "hyperprox-old exited" <<< "$out"'
check "running and healthy ones are not"        '! grep -qE "hyperprox-(api|redis)" <<< "$out"'
check "all well: nothing"                       '[[ -z "$(ps_with "api hyperprox-api running Up 2 minutes (healthy)")" ]]'
check "a profile that is off: its stopped container is not counted" '[[ -z "$(FAKE_SERVICES=api ps_with "api hyperprox-api running Up 2 minutes|ollama hyperprox-ollama exited Exited (0) 1 day ago")" ]]'

check "retention: a quarter of the free disk"   '[[ "$(prometheus_size 100)" == 25 ]]'
check "  at most 40 GB"                         '[[ "$(prometheus_size 900)" == 40 ]]'
check "  at least 2 GB"                         '[[ "$(prometheus_size 3)" == 2 ]]'

mkdir -p "${tmp}/sys"
out="$(lxc_static_advice eth0 192.0.2.50/24 192.0.2.1)"
check "address advice: the exact pct set line"  'grep -q "pct set <ID> --net0 name=eth0,bridge=vmbr0,hwaddr=.*,ip=192.0.2.50/24,gw=192.0.2.1" <<< "$out"'
check "install.sh writes no /etc/network/interfaces any more" '! grep -q "> /etc/network/interfaces" "${here}/install.sh"'
# A re-run after an interrupted install: dpkg is finished before the first apt-get.
check "install.sh runs dpkg --configure -a before its first apt-get" '[[ "$(sed -n "/^install_prerequisites() {/,/^}/p" "${here}/install.sh" | grep -v "^ *#" | grep -n -m1 -E "finish_interrupted_dpkg|apt-get" | cut -d: -f2)" == *finish_interrupted_dpkg* ]] && grep -q "dpkg --configure -a" "${here}/install.sh"'
check "AppArmor's own output goes to the log, not the styled screen" '[[ "$(sed -n "/^disable_apparmor() {/,/^}/p" "${here}/install.sh" | grep -E "^ *(systemctl (stop|disable) apparmor|aa-teardown )" | grep -vc LOG_FILE)" == 0 ]]'
exit "${fail}"
