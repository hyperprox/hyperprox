// =============================================================================
//  HyperProx — MeshCentral server from the Catalogue
//
//  The recipe installs MeshCentral the official way (npm, in /opt/meshcentral) as its own unprivileged service user
//  `meshcentral`, under a systemd unit, on MeshCentral's own TLS certificate (port 443; port 80 only redirects). The
//  install script makes the site administrator with MeshCentral's documented --createaccount / --adminaccount (as the
//  service user, the password swapped in from the environment by a preload, never on a command line) and one device
//  group, "HyperProx", with meshctrl as that administrator.
//
//  After the install, the setup runs the plug-in's own "Connect automatically" script (lib/meshcentral/account.ts,
//  mode full): HyperProx's account `hyperprox` (user//hyperprox), never a site administrator, gets full rights on the
//  groups the administrator made. Its login goes into the plug-in's settings, which the vault keeps; then the group
//  allowlist is seeded (the routes' seedOnConnect). A plug-in already following another server is left as it is.
// =============================================================================

import type { CatalogueRecipe } from '../catalogue'
import type { StepRef } from '../arr/setup'
import { DETECT } from '../catalogue-detect'
import { ACCOUNT_USER, accountScript, addressScript, parseAddress, errorOf, parseAccount, rightsProblem, scrub, SECRETS_PRELOAD, type MeshServerTarget } from './account'

/** Pinned: a new version is a changed constant, then the Updates page keeps it current. */
export const MESHCENTRAL_VERSION = '1.1.56'
export const MC_DIR = '/opt/meshcentral'
export const MC_USER = 'meshcentral'
export const MC_GROUP = 'HyperProx'

/** Where the account script finds the server this recipe installed. */
export const MC_TARGET: MeshServerTarget = { dir: MC_DIR, dataDir: `${MC_DIR}/meshcentral-data`, user: MC_USER, port: 443, tls: true, nodeBin: '/usr/bin/node' }

export const meshcentralUrl = (ip: string) => `https://${ip.split('/')[0]}`

export const MESHCENTRAL_SCRIPT = String.raw`umask 022
apt-get update -qq
apt-get install -y -qq nodejs npm ca-certificates curl
MC_DIR=` + MC_DIR + String.raw`
MC_USER=` + MC_USER + String.raw`
# The container's own address, from the hosts list the installer passes (address:port first).
MC_IP=$(printf '%s' "$MC_HOSTS" | cut -d, -f1 | cut -d: -f1 | cut -d/ -f1)
echo "$MC_IP" | grep -Eq '^[0-9]{1,3}(\.[0-9]{1,3}){3}$' || { echo "No usable address for the certificate."; exit 1; }
id -u "$MC_USER" >/dev/null 2>&1 || useradd --system --user-group --home-dir "$MC_DIR" --shell /usr/sbin/nologin "$MC_USER"
install -d -o "$MC_USER" -g "$MC_USER" -m 0750 "$MC_DIR"
install -d -o "$MC_USER" -g "$MC_USER" -m 0700 "$MC_DIR/meshcentral-data" "$MC_DIR/meshcentral-files" "$MC_DIR/meshcentral-backups"
cd "$MC_DIR"
AS() { runuser -u "$MC_USER" -- env HOME="$MC_DIR" npm_config_cache="$MC_DIR/.npm" "$@"; }

# The official install: npm, in its own folder, as its own user.
AS npm install --no-audit --no-fund --omit=dev meshcentral@` + MESHCENTRAL_VERSION + String.raw`

# Its settings: its own certificate for this address, no self sign-up, no self-update (the Updates page does that).
cat > "$MC_DIR/meshcentral-data/config.json" <<JSON
{
  "settings": { "cert": "$MC_IP", "port": 443, "redirPort": 80, "selfUpdate": false },
  "domains": { "": { "title": "MeshCentral", "newAccounts": false } }
}
JSON
chown "$MC_USER:$MC_USER" "$MC_DIR/meshcentral-data/config.json"; chmod 0600 "$MC_DIR/meshcentral-data/config.json"

# The site administrator, with MeshCentral's own commands, as its user. The password reaches meshcentral through a
# preload that swaps a placeholder on argv for the value in the environment, then forgets it.
T=$(mktemp -d); chown "$MC_USER" "$T"; trap 'rm -rf "$T"' EXIT
cat > "$T/secrets.js" <<'HPX_JS'
` + SECRETS_PRELOAD + String.raw`
HPX_JS
chmod 0644 "$T/secrets.js"
ASP() { HPX_MC_PASS="$MC_ADMIN_PASSWORD" runuser -u "$MC_USER" -- env HOME="$MC_DIR" NODE_OPTIONS="--require $T/secrets.js" "$@"; }
ASP timeout 600 node node_modules/meshcentral --createaccount admin --pass @HPX_PASS@ --name admin
AS timeout 300 node node_modules/meshcentral --adminaccount admin

cat > /etc/systemd/system/meshcentral.service <<UNIT
[Unit]
Description=MeshCentral server
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=$MC_USER
Group=$MC_USER
WorkingDirectory=$MC_DIR
Environment=NODE_ENV=production
Environment=HOME=$MC_DIR
ExecStart=/usr/bin/node $MC_DIR/node_modules/meshcentral
Restart=always
RestartSec=10
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
NoNewPrivileges=true

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now meshcentral

# The first start fetches MeshCentral's own extra modules: give it time.
ok=0
for i in $(seq 1 120); do
  if curl -sk -o /dev/null -w '%{http_code}' https://127.0.0.1/ | grep -q '^200$'; then ok=1; break; fi
  sleep 5
done
[ "$ok" = 1 ] || { echo "MeshCentral did not answer on https://127.0.0.1/ within 10 minutes."; journalctl -u meshcentral -n 30 --no-pager; exit 1; }

# One device group for HyperProx's account to manage, made by the administrator.
ASP timeout 120 node node_modules/meshcentral/meshctrl.js --url wss://127.0.0.1:443 --loginuser admin --loginpass @HPX_PASS@ adddevicegroup --name ` + MC_GROUP + String.raw`
echo "MeshCentral is installed."
`

export const MESHCENTRAL_RECIPE: CatalogueRecipe = {
  id: 'meshcentral',
  detect: DETECT['meshcentral'],
  name: 'MeshCentral',
  summary: 'Remote desktop, terminal and files for your PCs and servers, on a server you own. HyperProx connects its plug-in for you.',
  keywords: ['remote desktop', 'rdp', 'vnc', 'teamviewer', 'anydesk', 'remote support', 'mesh', 'rmm', 'agents'],
  category: 'apps',
  satisfies: { kind: 'plugin', id: 'meshcentral', setting: 'public_url' },
  port: 443,
  forwardScheme: 'https',
  healthPath: '/',
  expectStatus: [200],
  needsDocker: false,
  publishable: true,
  allowedHostsEnv: 'MC_HOSTS',
  defaults: { cores: 1, memoryMb: 1024, diskGb: 8 },
  minimum: { cores: 1, memoryMb: 512, diskGb: 4 },
  firstRun: { kind: 'env-admin', user: 'admin', passwordEnv: 'MC_ADMIN_PASSWORD' },
  wizard: false,
  firstLogin: 'Sign in at https://<its address> as admin with the generated password (in the vault). The certificate is MeshCentral\'s own, so the browser asks once.',
  notes: [
    `Pinned: MeshCentral ${MESHCENTRAL_VERSION}, installed with npm in ${MC_DIR}, run by its own user "${MC_USER}" under systemd (meshcentral.service).`,
    'HTTPS on port 443 with MeshCentral\'s own certificate; port 80 only sends people to HTTPS. Self sign-up is off.',
    `HyperProx makes its own MeshCentral account "${ACCOUNT_USER}" (not a site administrator) with full control of the "${MC_GROUP}" device group, keeps its login in the vault and connects the MeshCentral plug-in.`,
  ],
  setup: 'meshcentral',
  install: { kind: 'script', script: MESHCENTRAL_SCRIPT },
}

export const MESHCENTRAL_SETUP_STEPS = [
  { id: 'mc-ready', label: 'Wait for MeshCentral to answer' },
  { id: 'mc-account', label: 'Make HyperProx\'s own MeshCentral account' },
  { id: 'mc-plugin', label: 'Connect the MeshCentral plug-in' },
] as const

export interface MeshcentralSetupDeps {
  /** A script in the container, as root (the account script hands itself to MeshCentral's user). */
  sh(script: string, timeoutMs: number): Promise<{ code: number; output: string }>
  wait(ms: number): Promise<unknown>
  /** Adds a connection to the MeshCentral plug-in (never replaces one) and returns its id. The login goes to the vault. */
  addConnection(c: { name: string; url: string; user: string; pass: string; fingerprint?: string; vmid?: number }): Promise<string>
  /** The plug-in's first-connect seed of the device-group allowlist for that connection (routes/meshcentral.ts seedOnConnect). */
  seed(connectionId: string): Promise<void>
}

export async function runMeshcentralSetup(i: { ip: string; publicUrl?: string; name?: string; vmid?: number }, step: (id: string) => StepRef, d: MeshcentralSetupDeps): Promise<{ url: string; connected: boolean; connectionId?: string }> {
  const url = i.publicUrl ?? meshcentralUrl(i.ip)

  const s1 = step('mc-ready')
  let up = false
  for (let n = 0; n < 60 && !up; n++) {
    const r = await d.sh('curl -sk -o /dev/null -w "%{http_code}" https://127.0.0.1/', 20_000).catch(() => null)
    if (r && /^200/.test(r.output.trim())) up = true; else await d.wait(5000)
  }
  if (!up) throw new Error('MeshCentral did not answer on its HTTPS port within 5 minutes. Check it in the container: journalctl -u meshcentral.')
  s1.status = 'done'; s1.detail = 'MeshCentral answers over HTTPS.'

  const s2 = step('mc-account')
  const out = await d.sh(accountScript(MC_TARGET, { mode: 'full' }), 300_000)
  const err = errorOf(out.output)
  if (err) throw new Error(err.message)
  const got = parseAccount(out.output)
  if (!got || out.code !== 0) throw new Error(`MeshCentral's tool could not make HyperProx's account (${scrub(out.output).split('\n').filter(Boolean).slice(-1)[0]?.slice(0, 160) ?? 'no output'}).`)
  const wrong = rightsProblem(got.check, { mode: 'full' }, got.groups.map(g => g.id))
  if (wrong) throw new Error(`${wrong} Its login was not kept.`)
  s2.status = 'done'; s2.detail = `"${ACCOUNT_USER}" has full control of ${got.groups.length} device group${got.groups.length === 1 ? '' : 's'} and no server-wide rights.`

  const s3 = step('mc-plugin')
  // MeshCentral's own certificate is pinned, read here inside the container, so the connection is checked rather than trusted blindly.
  // The published public address carries a real certificate and needs no pin.
  let fingerprint: string | undefined
  if (!i.publicUrl) {
    const read = await d.sh(addressScript(MC_TARGET), 30_000).catch(() => null)
    fingerprint = (read && parseAddress(read.output).fingerprint) || undefined
    if (!fingerprint) throw new Error('HyperProx could not read MeshCentral\'s certificate in its container, so it did not connect the plug-in. It will not connect without checking the certificate.')
  }
  const connectionId = await d.addConnection({ name: i.name ?? 'MeshCentral', url, user: ACCOUNT_USER, pass: got.pass, ...(fingerprint ? { fingerprint } : {}), ...(i.vmid ? { vmid: i.vmid } : {}) })
  await d.seed(connectionId).catch(() => { /* seeded on first use instead */ })
  s3.status = 'done'; s3.detail = 'A MeshCentral connection was added to the plug-in and its device groups are allowed.'
  return { url, connected: true, connectionId }
}
