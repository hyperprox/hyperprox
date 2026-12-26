'use strict'
// The fake cluster that the tests of bootstrap.sh run it against: stand-ins for Proxmox's commands, and nodes from the
// detection fixtures.
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { fakeNode, loadFixtures } = require('./harness')

const BOOTSTRAP = path.join(__dirname, '..', '..', '..', 'bootstrap.sh')
const NODE_SCRIPTS = path.join(__dirname, '..', 'node')
const fx = Object.fromEntries(loadFixtures().map(f => [f.file.replace(/\.json$/, ''), f]))

const T13_AMD = 'debian-13-standard_13.6-1_amd64.tar.zst'
const T13_ARM = 'debian-13-standard_13.6-1_arm64.tar.zst'
const T13_OLD_AMD = 'debian-13-standard_13.1-2_amd64.tar.zst'
const T12_AMD = 'debian-12-standard_12.12-1_amd64.tar.zst'

// opts: { have: [templates already on 'local'], available: [templates offered], guests: { 'node/lxc/ID': conf },
//         resources: [guest IDs only the cluster's resource list knows],
//         pingable: [addresses], tokens: [existing token names], rootdir: 'pvesm status lines' }
function cluster(nodes, opts = {}) {
  const made = Object.entries(nodes).map(([name, f]) => [name, fakeNode(fx[f])])
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-boot-'))
  const bin = path.join(root, 'bin')
  const tpl = path.join(root, 'tpl')
  const tmp = path.join(root, 'tmp')
  for (const d of [bin, tpl, tmp, path.join(root, 'pve/lxc')]) fs.mkdirSync(d, { recursive: true })
  for (const t of opts.have ?? [T13_OLD_AMD]) fs.writeFileSync(path.join(tpl, t), 'template')
  fs.writeFileSync(path.join(root, 'available'),
    (opts.available ?? [T12_AMD, T13_AMD, T13_ARM]).map(t => `system          ${t}   ${/_(\w+)\.tar/.exec(t)[1]}`).join('\n') + '\n')
  for (const [where, conf] of Object.entries(opts.guests ?? {})) {
    const [node, kind, id] = where.split('/')
    const dir = path.join(root, 'pve/nodes', node, kind)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, `${id}.conf`), conf)
  }
  fs.writeFileSync(path.join(root, 'pingable'), (opts.pingable ?? []).join('\n') + '\n')
  // The node's resolver: a plain LAN one unless the test says otherwise (opts.resolv).
  fs.writeFileSync(path.join(root, 'resolv.conf'), opts.resolv ?? 'search lan\nnameserver 192.0.2.53\n')
  fs.writeFileSync(path.join(root, 'tokens'), (opts.tokens ?? []).join('\n') + (opts.tokens?.length ? '\n' : ''))
  fs.writeFileSync(path.join(root, 'rootdir'), opts.rootdir ??
    'Name Type Status Total Used Available %\nnas cifs active 9000000000 0 9000000000 0.00%\nlocal-lvm lvmthin active 300000000 0 300000000 0.00%\nsmall zfspool active 50000000 0 50000000 0.00%\n')
  // Memory free on the node, in MB (opts.memFree): plenty unless the test says otherwise.
  fs.writeFileSync(path.join(root, 'meminfo'), `MemTotal: 33554432 kB\nMemAvailable: ${(opts.memFree ?? 24576) * 1024} kB\n`)
  if (opts.arc) fs.writeFileSync(path.join(root, 'arcstats'), `size 4 ${opts.arc.size}\nc_min 4 ${opts.arc.min}\n`)
  const log = path.join(root, 'calls.log')
  // FAKE_FLAKY="STEP once" or "STEP always": that download finds no name server the first time, or every time.
  const flaky = `flaky() { case "\${FAKE_FLAKY:-}" in "$1 once") [ -e ${root}/flaky ] && return 1; : > ${root}/flaky;; "$1 always") ;; *) return 1;; esac
  echo "\${2:-curl: (6) Could not resolve host: files.example.com}" >&2; }`
  const w = (n, body) => fs.writeFileSync(path.join(bin, n), `#!/bin/bash\necho "${n} $*" >> ${log}\n${flaky}\n${body}\n`, { mode: 0o755 })
  const nodeJson = JSON.stringify(Object.keys(nodes).map(n => ({ node: n, status: 'online' })))
  const statusJson = JSON.stringify(Object.keys(nodes).map((n, i) => ({ type: 'node', name: n, ip: `127.0.0.${i + 2}` })))
  w('pveversion', 'echo "pve-manager/${FAKE_PVE:-9.1.0}/abc (running kernel: 7.0.0-1-pve)"')
  w('hostname', 'case "$1" in -I) echo 10.9.9.9;; *) echo installer;; esac')
  w('dpkg', '[ "$1" = --print-architecture ] && [ -n "${FAKE_ARCH-amd64}" ] && echo "${FAKE_ARCH-amd64}" && exit 0; exit 1')
  w('dpkg-query', 'case "$*" in *lxc-pve*) echo "${FAKE_LXC-7.0.0-2}";; *) echo "${FAKE_PVE_CONTAINER-6.1.30}";; esac')
  w('uname', 'case "$1" in -m) echo "${FAKE_UNAME_M:-x86_64}";; *) /bin/uname "$@";; esac')
  // bootstrap.sh insists on root; CI runs as an ordinary user, so the stand-in answers for uid 0 (the same on a real node).
  w('id', 'case "$1" in -u) echo 0;; *) /usr/bin/id "$@";; esac')
  // install -o root -g root would fail for the unprivileged CI user, so the stand-in drops the owner and group.
  w('install', 'a=(); while [ $# -gt 0 ]; do case "$1" in -o|-g) shift 2;; *) a+=("$1"); shift;; esac; done; /usr/bin/install "${a[@]}"')
  w('ping', `for a in "$@"; do t="$a"; done; grep -qxF "$t" \${FAKE_PINGABLE:-${root}/pingable}`)
  // iputils arping -D: exits non-zero when something replies. Some hosts drop pings but answer ARP.
  w('arping', `[ "$1" = -V ] && { echo "arping from iputils 20240905"; exit 0; }
for a in "$@"; do t="$a"; done; ! grep -qxF "$t" ${root}/arpable 2>/dev/null`)
  fs.writeFileSync(path.join(root, 'routes'), (opts.routes ?? []).join('\n') + '\n')
  // FAKE_OWN: this node's addresses besides the bridge's. opts.netOf: what Proxmox says another node has.
  w('ip', `[ "$*" = "-o addr show" ] && { for a in 127.0.0.1 \${FAKE_OWN:-}; do echo "4: vmbr0    inet $a/24 scope global vmbr0"; done; echo "4: vmbr0    inet6 fe80::1/64 scope link"; exit 0; }
[ "$*" = "-4 route show" ] && { cat ${root}/routes; exit 0; }
[ "$*" = "route show default" ] && { grep ^default ${root}/routes; exit 0; }
[ "$1 $2 $3" = "-4 -o addr" ] && for a in \${FAKE_BRIDGE_IPS:-}; do echo "2: vmbr0    inet $a/24 scope global vmbr0"; done; [ "$1 $2" = "link show" ] && [ "$3" = "\${FAKE_NO_LINK:-}" ] && exit 1; exit 0`)
  fs.writeFileSync(path.join(root, 'vztmpl'), 'Name Type Status Total Used Available %\n' + (opts.vztmpl ?? ['local dir active 900000000 1000 899999000 1%']).join('\n') + '\n')
  for (const [store, list] of Object.entries(opts.storeHas ?? {})) fs.writeFileSync(path.join(root, `has-${store}`), list.join('\n') + '\n')
  fs.writeFileSync(path.join(root, 'resources'), JSON.stringify((opts.resources ?? []).map(id => ({ id: `lxc/${id}`, type: 'lxc', vmid: id }))))
  w('pvesh', `case "$2" in
  /cluster/nextid) if [ "$3" = --vmid ]; then echo "$4"; else echo 900; fi;;
  /cluster/resources) cat ${root}/resources;;
  /nodes/node-b/network) echo '[{"iface":"vmbr9","address":"${opts.netOf ?? '192.0.2.99'}","cidr":"x"}]';;
  /nodes) echo '${nodeJson}';; /cluster/status) echo '${statusJson}';; esac`)
  w('pvesm', `case "$1 $2 $3" in
  "status -content rootdir") cat ${root}/rootdir;;
  "status -content vztmpl") cat ${root}/vztmpl;;
  path*) echo "${tpl}/\${2#*vztmpl/}";;
  list*) echo "Volid Format Type Size VMID";;
esac`)
  w('pveam', `case "$1" in
  available) cat ${root}/available;;
  list) [ -n "\${FAKE_LIST_FAIL:-}" ] && exit 1; echo "NAME SIZE"
        # A store with its own listing (opts.storeHas) lists that; any other lists what is downloaded.
        if [ -f ${root}/has-$2 ]; then sed "s|^|$2:vztmpl/|" ${root}/has-$2; else for f in ${tpl}/*; do [ -e "$f" ] && echo "$2:vztmpl/$(basename "$f")   100MB"; done; fi;;
  download) flaky download && exit 1; echo template > "${tpl}/$3";;
  remove) rm -f "${tpl}/\${2#*vztmpl/}";;
esac; exit 0`)
  w('pct', `case "$1" in
  status) exit 1;;
  create) ctrl_c() { kill -INT $PPID; p=$PPID; while [ "$p" -gt 1 ]; do
            if tr '\\0' ' ' < /proc/$p/cmdline | grep -q 'bootstrap.sh'; then kill -INT $p; fi
            p=$(awk '{print $4}' /proc/$p/stat); done; }
          [ "$2" = "\${FAKE_CREATE_FAIL_ID:-}" ] && { echo "unable to create CT $2 - no space left" >&2; exit 1; }
          h=""; d=""; prev=""; for a in "$@"; do [ "$prev" = --hostname ] && h="$a"; [ "$prev" = --description ] && d="$a"; prev="$a"; done
          c="$HPX_PVE_ETC/lxc/$2.conf"
          # Another run got there first: its container, with the same hostname but its own mark.
          if [ -n "\${FAKE_RACE:-}" ]; then printf '#hyperprox-install-someoneelse\nhostname: %s\n' "$h" > "$c"; echo "CT $2 already exists on node 'other'" >&2; exit 255; fi
          # Cut off right after Proxmox wrote its lock, before anything else.
          if [ -n "\${FAKE_STUB:-}" ]; then echo 'lock: create' > "$c"; ctrl_c; exit 1; fi
          printf '#%s\nhostname: %s\n' "$d" "$h" > "$c"
          [ -n "\${FAKE_PENDING:-}" ] && printf '[pve:pending]\nmemory: 4096\n' >> "$c"
          [ -n "\${FAKE_INT_ON_CREATE:-}" ] && ctrl_c; exit 0;;
  start) [ -n "\${FAKE_START_FAIL:-}" ] && exit 1; exit 0;;
  destroy) rm -f "$HPX_PVE_ETC/lxc/$2.conf"; exit 0;;
  exec) [ -t 0 ] || cat > /dev/null   # a command that reads stdin, as pct exec does
        # Tailscale in the container: joined at once, at a fixed address. WireGuard: the recipe prints the key.
        [[ "$*" == *"hpx-tailscale-install"* ]] && [ -n "\${FAKE_TS_INSTALL_FAIL:-}" ] && { echo 'curl: (6) Could not resolve host' >&2; exit 6; }
        [[ "$*" == *"tailscale up"* ]] && [ -n "\${FAKE_TS_NOLOGIN:-}" ] && { echo 'backend error: no route to the control server' >&2; exit 1; }
        [[ "$*" == *"tailscale ip -4"* ]] && [ -n "\${FAKE_TS_NOLOGIN:-}" ] && exit 1
        [[ "$*" == *"tailscale ip -4"* ]] && { echo 100.101.102.103; exit 0; }
        [[ "$*" == *"s/^SETUP_SECRET=//p"* ]] && { echo 0123456789abcdef0123456789abcdef; exit 0; }
        [[ "$*" == *"tailscale status --json"* ]] && { echo '{"Self":{"DNSName":"hyperprox.example-tailnet.ts.net.","TailscaleIPs":["100.101.102.103"]}}'; exit 0; }
        [[ "$*" == *"WIREGUARD_SERVER_RECIPE"* ]] && { echo 'echo recipe'; exit 0; }
        [[ "$*" == *"WG_ADDRESS="*"bash -s"* ]] && { echo "HP_WG_PUB=\${FAKE_WG_PUB:-QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVowMTIzNDU=}"; exit 0; }
        [[ "$*" == *"install -y -qq curl"* ]] && flaky prepare "E: Failed to fetch http://files.example.com/curl.deb  Temporary failure resolving 'files.example.com'" && exit 100
        [[ "$*" == *"cat /run/hpx-install-why"* ]] && { cat ${root}/run-hpx-install-why 2>/dev/null; exit 0; }
        # The commands that fetch and run install.sh are run for real, with the stand-in curl and a /run of its own.
        [[ "$*" == *"/run/hpx-install.sh"* ]] && [[ "\${FAKE_FLAKY:-}" == in* ]] && { c="\${@: -1}"; /bin/bash -c "\${c//\\/run\\/hpx-/${root}\\/run-hpx-}"; exit $?; }
        [[ "$*" == *"bash /run/hpx-install.sh"* ]] && [ -n "\${FAKE_INSTALL_FAIL:-}" ] && exit "$FAKE_INSTALL_FAIL"
        [[ "$*" == *"getent hosts"* ]] && [ -n "\${FAKE_NO_DNS:-}" ] && exit 2
        [[ "$*" == *"awk "*nameserver* ]] && { echo 192.0.2.53; exit 0; }
        [[ "$*" == *"/dev/tcp/"* ]] && [ "\${FAKE_NO_DNS:-}" = all ] && exit 1
        [[ "$*" == *"hostname -I"* ]] && [ "\${FAKE_NO_DNS:-}" = noip ] && exit 0
        # After the node login: what was found is handed to the setup page.
        [[ "$*" == *"mkdir -p /opt/hyperprox/data/setup"* ]] && [ -n "\${FAKE_HANDOVER_FAIL:-}" ] && exit 1
        [[ "$*" == *"hostname -I"* ]] && { [ "$2" = "\${FAKE_CT_IP%%=*}" ] && echo "\${FAKE_CT_IP#*=}" || echo 10.9.9.50; exit 0; }
        [[ "$*" == *"ip -4 -o addr show" ]] && echo "2: eth0    inet \${FAKE_CT_IP#*=}/24 brd x"
        [[ "$*" == *"ip -4 route show default" ]] && echo "default via 192.0.2.1 dev eth0"; exit 0;;
  push) cp "$3" "${root}/pushed-\${4##*/}"; exit 0;;
  set) [ -n "\${FAKE_SET_FAIL:-}" ] && { echo "\${FAKE_SET_FAIL}" >&2; exit 255; }; exit 0;;
  *) exit 0;;
esac`)
  w('pveum', `t=${root}/tokens
case "$*" in
  *"token list"*) printf '['; sep=''; while read -r n; do [ -n "$n" ] && printf '%s{"tokenid":"%s"}' "$sep" "$n" && sep=,; done < $t; echo ']';;
  *"token add"*) echo "$5" >> $t
                 # Someone else made the same token meanwhile.
                 [ -n "\${FAKE_TOKEN_RACE:-}" ] && [ "$5" = hyperprox ] && { echo "Token already exists." >&2; exit 255; }
                 echo '{"value":"tok-secret"}';;
  *"token remove"*) grep -vxF "$5" $t > $t.new; mv $t.new $t;;
  # ACL lines, kept as Proxmox keeps them: a removed token's lines stay until deleted.
  "acl modify "*) printf '{"path":"%s","roleid":"%s","type":"token","ugid":"%s"}\n' "$3" "$7" "$5" >> ${root}/acls;;
  "acl delete "*) [ -f ${root}/acls ] && grep -vF "\"ugid\":\"$5\"" ${root}/acls > ${root}/acls.new; mv ${root}/acls.new ${root}/acls 2>/dev/null;;
  "acl list"*) printf '['; paste -sd, ${root}/acls 2>/dev/null | tr -d '\n'; echo ']';;
esac; exit 0`)
  // Exporters "answer" from here when the fixture says they would after the step: the stand-in curl
  // serves metrics for any node address on 9100, a rising RAPL counter, and the GPU ports. The node
  // scripts download (when bootstrap.sh arrives through a pipe) is served from this repository.
  w('curl', `for a in "$@"; do case "$a" in http://*|https://*) u="$a";; esac; done
o=""; prev=""; for a in "$@"; do [ "$prev" = -o ] && o="$a"; prev="$a"; done
case "$u" in
  */install.sh) flaky installer && exit 6
    # inside: install.sh starts, and one of its own downloads gives up, saying why.
    [ "\${FAKE_FLAKY:-}" = "inside always" ] && { echo "echo 'could not resolve files.example.com' > ${root}/run-hpx-install-why; exit 1" > "$o"; exit 0; }
    echo 'exit 0' > "$o";;
  */packages/hardware/node/*.sh) flaky scripts && exit 6; cp "${NODE_SCRIPTS}/\${u##*/}" "$o";;
  *:9100/metrics) echo 'node_exporter_build_info{version="1.9.1"} 1'; echo "node_rapl_package_joules_total{index=\\"0\\"} $(date +%s).5"; echo 'node_drm_gpu_busy_percent{card="card1"} 3';;
  *:8081/metrics) echo 'igpu_power_package 2.1';;
  *:9835/metrics) echo 'nvidia_smi_memory_total_bytes 8.5e9';;
  https://api.godaddy.com/*) h="$(cat)"; echo "$h" > ${root}/godaddy-header; [ "$h" = 'Authorization: sso-key good-key:good-secret' ] || exit 22; exit 0;;
  *) exit 7;;
esac`)
  // ssh ... NODE 'bash -s': the probe runs against that node's fake sysroot; a step is recorded, not run.
  const envs = path.join(root, 'nodes')
  fs.mkdirSync(envs)
  for (const [name, n] of made) {
    fs.writeFileSync(path.join(envs, name), Object.entries(n.env).map(([k, v]) => `export ${k}='${v}'`).join('\n') + '\n')
  }
  w('ssh', `node="\${@: -2:1}"; s="$(cat)"
if ! grep -q '^# HyperProx node-side helpers' <<< "$s" && grep -q '^# HyperProx hardware probe' <<< "$s"; then ( . ${envs}/$node; printf '%s' "$s" | /bin/bash -s ); exit $?; fi
step="$(grep -m1 -oE '^# (Undo|node_exporter|Power|Intel GPU|NVIDIA GPU|AMD GPU|Let containers)' <<< "$s" | cut -c3-)"
echo "$node $step" >> ${root}/steps.log
printf 'HPX-RESULT\\tdone\\tset up (%s)\\n' "$step"`)
  fs.mkdirSync(path.join(root, 'sys/module/wireguard'), { recursive: true })
  // Proxmox's own config code, as bootstrap.sh's perl calls it: under the lock, the lxc lines go in before any section.
  w('perl', `grep -q lock_config <<< "$*" || exit 2
id="\${@: -1}"; c="$HPX_PVE_ETC/lxc/$id.conf"
awk 'BEGIN { l = "lxc.cgroup2.devices.allow: c 10:200 rwm\\nlxc.mount.entry: /dev/net/tun dev/net/tun none bind,create=file" } /^\\[/ && !d { print l; d = 1 } { print } END { if (!d) print l }' "$c" > "$c.new" && mv "$c.new" "$c"`)
  fs.mkdirSync(path.join(root, '.ssh'), { recursive: true })
  const env = extra => ({ PATH: `${bin}:/usr/bin:/bin`, HPX_PW_DIR: root, HPX_MEMINFO: path.join(root, 'meminfo'), HPX_ARCSTATS: path.join(root, 'arcstats'), HPX_CPUS: '8', HPX_SYSFS: path.join(root, 'sys'), HPX_PVE_ETC: path.join(root, 'pve'), HPX_RESOLV_CONF: path.join(root, 'resolv.conf'), HPX_SSH_DIR: path.join(root, '.ssh'), HOME: root, TMPDIR: tmp, LANG: 'C', TERM: 'dumb', HPX_RETRY_PAUSE: '0', ...extra })
  // A file of answers standing in for the keyboard (HPX_TTY).
  const tty = answers => { const f = path.join(root, `tty-${Math.random().toString(36).slice(2)}`); fs.writeFileSync(f, answers); return f }
  const run = (args, input, extra = {}) => spawnSync('/bin/bash', [BOOTSTRAP, ...args], {
    input: input ?? '', encoding: 'utf8', timeout: 60_000, env: env(extra),
  })
  // As `curl ... | bash` runs it: the script itself is bash's stdin.
  const piped = (args, extra = {}) => spawnSync('/bin/bash', ['-s', '--', ...args], {
    input: fs.readFileSync(BOOTSTRAP, 'utf8'), encoding: 'utf8', timeout: 60_000, env: env(extra),
  })
  const calls = () => fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : ''
  const steps = () => fs.existsSync(path.join(root, 'steps.log')) ? fs.readFileSync(path.join(root, 'steps.log'), 'utf8').trim().split('\n') : []
  const templates = () => fs.readdirSync(tpl).sort()
  const tokens = () => fs.readFileSync(path.join(root, 'tokens'), 'utf8').split('\n').filter(Boolean)
  const leftovers = () => fs.readdirSync(tmp)
  const pushed = name => { const f = path.join(root, `pushed-${name}`); return fs.existsSync(f) ? fs.readFileSync(f, 'utf8') : null }
  return {
    root, env, tty, run, piped, calls, steps, templates, tokens, leftovers, pushed,
    cleanup: () => { made.forEach(([, n]) => n.cleanup()); fs.rmSync(root, { recursive: true, force: true }) },
  }
}

module.exports = { cluster, fx, BOOTSTRAP, NODE_SCRIPTS, T13_AMD, T13_ARM, T13_OLD_AMD, T12_AMD }
