// =============================================================================
//  HyperProx — MeshCentral "Connect automatically": HyperProx's own limited account
//
//  An admin presses one button and HyperProx creates (or resets) its own MeshCentral account, `hyperprox`, and keeps
//  its login in the vault where the plug-in reads it (settings login_user / login_pass). Nothing is typed.
//
//  How: through the node's login and `pct exec` (or the guest agent), the same access the Updates page uses, HyperProx
//  runs MeshCentral's own tool, node_modules/meshcentral/meshctrl.js, inside the guest that runs MeshCentral, AS THE
//  USER MESHCENTRAL RUNS AS (`runuser -u <user> --`), never as root. meshctrl signs in as a full site administrator
//  with MeshCentral's login key (LoginCookieEncryptionKey in meshcentral.db), which never leaves the guest.
//
//  The account gets exactly this, and nothing else:
//    - a plain user: not a site administrator, no "Manage devices";
//    - one device group (the one the admin picked): remote control only, with --noterminal --nofiles --noamt
//      --noregistry --nosoftware --limitedevents;
//    - "Device details" (0x100000: read-only network info, which the Deck matches MAC addresses with). meshctrl has no
//      flag for it, so a preload adds that one bit to the one addmeshuser request, for user//hyperprox only.
//
//  Secrets: the password is made inside the guest and comes back once, on the script's output, to go straight into
//  the vault. It is never on a command line: meshctrl gets placeholders on argv, and a preload swaps them for values
//  from its environment before meshctrl reads its arguments (and removes them from the environment). The preloads are
//  written to a private temporary directory (mktemp -d, mode 0700) that is removed on exit. The password is never in
//  an HTTP answer, a log line or the audit log.
// =============================================================================

import { isSafeAbsPath, isUserName } from '../app-updates/versions'
import { shq } from '../shell'
import { MESH_GROUP_ID } from './install'

/** The account HyperProx signs in as. */
export const ACCOUNT_USER = 'hyperprox'
export const ACCOUNT_ID = `user//${ACCOUNT_USER}`

/** What the account may do in its one device group: remote control, nothing more. */
export const GROUP_RIGHTS_FLAGS = ['--remotecontrol', '--noterminal', '--nofiles', '--noamt', '--noregistry', '--nosoftware', '--limitedevents'] as const

/** MeshCentral's "Device details" right (MESHRIGHT_DEVICEDETAILS). */
export const DEVICE_DETAILS_BIT = 0x100000

/** Adds "Device details" to the one addmeshuser request for user//hyperprox, as meshctrl has no flag for it. */
export const DEVICE_DETAILS_PRELOAD =
  'const s=JSON.stringify;JSON.stringify=function(v,...r){if(v&&v.action==="addmeshuser"&&Array.isArray(v.userids)&&v.userids[0]==="user//hyperprox")v.meshadmin|=0x100000;return s.call(this,v,...r)}'

/** Swaps argv placeholders for the login key and the password from the environment, then forgets them. */
export const SECRETS_PRELOAD =
  'for(let i=0;i<process.argv.length;i++){if(process.argv[i]==="@HPX_KEY@")process.argv[i]=process.env.HPX_MC_KEY||"";else if(process.argv[i]==="@HPX_PASS@")process.argv[i]=process.env.HPX_MC_PASS||""}delete process.env.HPX_MC_KEY;delete process.env.HPX_MC_PASS'

/**
 * Reads meshcentral.db (NeDB: one JSON record per line, the last one for an _id wins) and prints a full site
 * administrator's name, then the login key. Run with the key's output captured into a shell variable, never on argv.
 */
const DB_READ = [
  'const fs=require("fs");const recs=new Map();',
  'for(const l of fs.readFileSync(process.argv[2],"utf8").split("\\n")){if(!l.trim())continue;let r;try{r=JSON.parse(l)}catch{continue}if(!r||typeof r._id!=="string")continue;if(r.$$deleted)recs.delete(r._id);else recs.set(r._id,r)}',
  'const k=recs.get("LoginCookieEncryptionKey");',
  'const admins=[...recs.values()].filter(r=>r.type==="user"&&r._id!=="user//hyperprox"&&r.siteadmin===0xFFFFFFFF&&typeof r.name==="string"&&/^[A-Za-z0-9._@-]{1,64}$/.test(r.name)&&r.domain==="");',
  'const a=admins.find(r=>r.name==="admin")||admins[0];',
  'if(!k||!k.key||!a){process.exit(4)}',
  'process.stdout.write(a.name+"\\n"+String(k.key)+"\\n")',
].join('')

/** Prints the account's rights as HPX_CHECK <base64 JSON>: site admin bits and each group's rights. No secret. */
const CHECK = [
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let u=null;try{u=JSON.parse(s).find(x=>x._id==="user//hyperprox")}catch{}',
  'const o=u?{found:true,siteadmin:u.siteadmin||0,links:Object.fromEntries(Object.entries(u.links||{}).map(([k,v])=>[k,v.rights]))}:{found:false};',
  'process.stdout.write("HPX_CHECK "+Buffer.from(JSON.stringify(o)).toString("base64")+"\\n")})',
].join('')

/** Prints the device groups as HPX_GROUPS <base64 JSON [{id,name}]>, and fails (exit 5) when `want` is not one of them. */
const GROUPS = [
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let g=[];try{g=JSON.parse(s).map(x=>({id:String(x._id),name:String(x.name)}))}catch{process.exit(6)}',
  'process.stdout.write("HPX_GROUPS "+Buffer.from(JSON.stringify(g)).toString("base64")+"\\n");',
  'const want=process.env.HPX_WANT||"";if(want&&!g.some(x=>x.id===want))process.exitCode=5})',
].join('')

/** Where and how MeshCentral runs inside its guest: what the scripts need. */
export interface MeshServerTarget {
  /** The directory holding node_modules/meshcentral. */
  dir:      string
  /** Where meshcentral.db lives. */
  dataDir:  string
  /** The user MeshCentral runs as; never root. */
  user:     string
  /** MeshCentral's own port, and whether TLS is offloaded to a proxy (then it speaks plain ws on that port). */
  port:     number
  tls:      boolean
  /** The node binary the unit runs, or `node`. */
  nodeBin:  string
}

export class MeshAccountError extends Error {
  constructor(readonly code: string, message: string) { super(message); this.name = 'MeshAccountError' }
}

/** The service user from the install's facts: the unit's User=, else the owner of the directory. Root is refused. */
export function serviceUser(npm: { unitUser: string | null; owner: string }): string {
  const u = npm.unitUser && isUserName(npm.unitUser) && !npm.unitUser.endsWith('$') ? npm.unitUser : npm.owner
  if (!u || !isUserName(u) || u.endsWith('$')) throw new MeshAccountError('no_user', 'HyperProx could not tell which user MeshCentral runs as.')
  if (u === 'root') throw new MeshAccountError('root', 'MeshCentral runs as root here. HyperProx only runs MeshCentral\'s tool as the service user, so it will not do this; run MeshCentral as its own user first.')
  return u
}

function checkTarget(t: MeshServerTarget): void {
  if (!isSafeAbsPath(t.dir) || !isSafeAbsPath(t.dataDir)) throw new MeshAccountError('unsafe', 'MeshCentral\'s directory cannot be used in a command.')
  if (!isUserName(t.user) || t.user.endsWith('$') || t.user === 'root') throw new MeshAccountError('no_user', 'HyperProx could not tell which user MeshCentral runs as.')
  if (!Number.isInteger(t.port) || t.port < 1 || t.port > 65535) throw new MeshAccountError('unsafe', 'MeshCentral\'s port is not a port.')
  if (!(t.nodeBin === 'node' || isSafeAbsPath(t.nodeBin))) throw new MeshAccountError('unsafe', 'MeshCentral\'s node binary cannot be used in a command.')
}

/**
 * The script HyperProx runs as root in the guest. It does one thing as root: hands the rest, on stdin, to the service
 * user (`runuser -u <user> -- bash -s`). Everything MeshCentral is touched by runs as that user.
 */
function asServiceUser(t: MeshServerTarget, body: string[]): string {
  checkTarget(t)
  const url = `${t.tls ? 'wss' : 'ws'}://127.0.0.1:${t.port}`
  const inner = [
    'set -euo pipefail',
    'umask 077',
    `cd ${shq(t.dir)}`,
    `NODE=${shq(t.nodeBin)}`,
    `DB=${shq(`${t.dataDir}/meshcentral.db`)}`,
    '[ -f node_modules/meshcentral/meshctrl.js ] || { echo "HPX_ERR no_meshctrl"; exit 3; }',
    '[ -r "$DB" ] || { echo "HPX_ERR no_db"; exit 3; }',
    // A private directory for the preloads, removed however the script ends.
    'T=$(mktemp -d)',
    'trap \'rm -rf "$T"\' EXIT',
    'cat > "$T/secrets.js" <<\'HPX_JS\'',
    SECRETS_PRELOAD,
    'HPX_JS',
    'cat > "$T/dbread.js" <<\'HPX_JS\'',
    DB_READ,
    'HPX_JS',
    // The admin's name and the login key, into shell variables: never on a command line.
    '{ read -r ADMIN && read -r KEY; } < <("$NODE" "$T/dbread.js" "$DB") || { echo "HPX_ERR no_key"; exit 3; }',
    '[ -n "${ADMIN:-}" ] && [ -n "${KEY:-}" ] || { echo "HPX_ERR no_key"; exit 3; }',
    'EXTRA=""',
    `MC() { HPX_MC_KEY="$KEY" NODE_OPTIONS="--require $T/secrets.js\${EXTRA:+ --require $EXTRA}" "$NODE" node_modules/meshcentral/meshctrl.js --url ${url} --loginuser "$ADMIN" --loginkey @HPX_KEY@ "$@"; }`,
    ...body,
  ].join('\n')
  if (inner.includes('\nHPX_INNER\n')) throw new MeshAccountError('unsafe', 'The script cannot be built.')
  return [
    'set -u',
    `U=${shq(t.user)}`,
    'id -u "$U" >/dev/null 2>&1 || { echo "HPX_ERR no_user"; exit 3; }',
    '[ "$(id -u "$U")" != 0 ] || { echo "HPX_ERR root"; exit 3; }',
    'command -v runuser >/dev/null 2>&1 || { echo "HPX_ERR no_runuser"; exit 3; }',
    `runuser -u "$U" -- bash -s <<'HPX_INNER'`,
    inner,
    'HPX_INNER',
  ].join('\n')
}

/** Lists the device groups (HPX_GROUPS). Read only. */
export function groupsScript(t: MeshServerTarget): string {
  return asServiceUser(t, [
    'cat > "$T/groups.js" <<\'HPX_JS\'',
    GROUPS,
    'HPX_JS',
    'MC ListDeviceGroups --json | "$NODE" "$T/groups.js" || { echo "HPX_ERR list_groups"; exit 3; }',
  ])
}

/**
 * Creates `hyperprox`, removing it first when it exists (a reset), with a fresh random password, and adds it to one
 * device group with remote control only plus Device details. Prints HPX_RESET when it reset, HPX_CHECK with the rights
 * as MeshCentral now holds them, and finally HPX_PASS <password>, the one line HyperProx keeps and never shows.
 */
export function accountScript(t: MeshServerTarget, groupId: string): string {
  if (!MESH_GROUP_ID.test(groupId)) throw new MeshAccountError('bad_group', 'That is not a MeshCentral device group.')
  return asServiceUser(t, [
    'cat > "$T/groups.js" <<\'HPX_JS\'',
    GROUPS,
    'HPX_JS',
    'cat > "$T/check.js" <<\'HPX_JS\'',
    CHECK,
    'HPX_JS',
    'cat > "$T/devdetails.js" <<\'HPX_JS\'',
    DEVICE_DETAILS_PRELOAD,
    'HPX_JS',
    `GROUP=${shq(groupId)}`,
    // The group must exist before anything changes.
    'MC ListDeviceGroups --json | HPX_WANT="$GROUP" "$NODE" "$T/groups.js" || { echo "HPX_ERR no_group"; exit 3; }',
    // Read whole first: `grep -q` on a pipe can stop meshctrl early, and pipefail would then read a match as none.
    'USERS=$(MC ListUsers --json) || { echo "HPX_ERR list_users"; exit 3; }',
    `if grep -q '"_id": *"${ACCOUNT_ID}"' <<<"$USERS"; then MC RemoveUser --userid ${ACCOUNT_ID} >&2; echo HPX_RESET; fi`,
    'PASS=$("$NODE" -e \'process.stdout.write(require("crypto").randomBytes(24).toString("base64url"))\')',
    '[ -n "$PASS" ] || { echo "HPX_ERR no_pass"; exit 3; }',
    `HPX_MC_PASS="$PASS" MC AddUser --user ${ACCOUNT_USER} --pass @HPX_PASS@ --realname 'HyperProx service' >&2 || { echo "HPX_ERR add_user"; exit 3; }`,
    `EXTRA="$T/devdetails.js" MC AddUserToDeviceGroup --id "$GROUP" --userid ${ACCOUNT_ID} ${GROUP_RIGHTS_FLAGS.join(' ')} >&2 || { echo "HPX_ERR add_group"; exit 3; }`,
    'MC ListUsers --json | "$NODE" "$T/check.js"',
    'printf \'HPX_PASS %s\\n\' "$PASS"',
  ])
}

export interface MeshCheck { found: boolean; siteadmin?: number; links?: Record<string, number> }

export interface AccountOutcome {
  pass:   string
  reset:  boolean
  groups: Array<{ id: string; name: string }>
  check:  MeshCheck | null
}

const ERROR_TEXT: Record<string, string> = {
  no_meshctrl: 'MeshCentral\'s tool (meshctrl.js) was not found next to it.',
  no_db: 'HyperProx could not read meshcentral.db as MeshCentral\'s user. Only MeshCentral\'s built-in database is supported.',
  no_key: 'MeshCentral\'s login key or a full administrator was not found in meshcentral.db. Only the built-in database is supported.',
  no_user: 'The user MeshCentral runs as does not exist in its guest.',
  root: 'MeshCentral runs as root here. HyperProx only runs MeshCentral\'s tool as the service user, so it will not do this.',
  no_runuser: 'runuser is not installed in MeshCentral\'s guest.',
  list_groups: 'MeshCentral did not list its device groups.',
  list_users: 'MeshCentral did not list its users.',
  no_group: 'That device group is not in MeshCentral any more. Pick it again.',
  no_pass: 'A password could not be made.',
  add_user: 'MeshCentral did not create the account.',
  add_group: 'MeshCentral created the account but did not add it to the device group. Try again.',
}

/** The script's error marker as a sentence. Never the raw output: it is not shown or logged. */
export function errorOf(output: string): MeshAccountError | null {
  const m = /^HPX_ERR ([a-z_]+)$/m.exec(output)
  if (!m) return null
  return new MeshAccountError(m[1], ERROR_TEXT[m[1]] ?? 'MeshCentral\'s tool failed.')
}

const b64json = (output: string, tag: string): any => {
  const m = new RegExp(`^${tag} ([A-Za-z0-9+/=]+)$`, 'm').exec(output)
  if (!m) return null
  try { return JSON.parse(Buffer.from(m[1], 'base64').toString('utf8')) } catch { return null }
}

export function parseGroups(output: string): Array<{ id: string; name: string }> {
  const g = b64json(output, 'HPX_GROUPS')
  return Array.isArray(g) ? g.filter(x => x && typeof x.id === 'string' && MESH_GROUP_ID.test(x.id) && typeof x.name === 'string').map(x => ({ id: x.id, name: x.name })) : []
}

export function parseAccount(output: string): AccountOutcome | null {
  const m = /^HPX_PASS ([A-Za-z0-9_-]{16,128})$/m.exec(output)
  if (!m) return null
  return { pass: m[1], reset: /^HPX_RESET$/m.test(output), groups: parseGroups(output), check: b64json(output, 'HPX_CHECK') }
}

/**
 * Whether MeshCentral holds what was asked: not a site administrator, in exactly the one group, with remote control
 * and Device details. A problem sentence, or null when it is right.
 */
export function rightsProblem(check: MeshCheck | null, groupId: string): string | null {
  if (!check || !check.found) return 'MeshCentral does not list the hyperprox account after creating it.'
  if (check.siteadmin) return 'MeshCentral made hyperprox a site administrator, which HyperProx never asks for.'
  const links = check.links ?? {}
  const keys = Object.keys(links)
  if (keys.length !== 1 || keys[0] !== groupId) return 'MeshCentral did not give hyperprox exactly the one device group.'
  const rights = links[groupId]
  if (typeof rights !== 'number' || !(rights & DEVICE_DETAILS_BIT) || !(rights & 8)) return 'MeshCentral did not give hyperprox remote control and device details on the group.'
  // "Manage devices" (MESHRIGHT_MANAGECOMPUTERS, 4) and "Edit group" (1), "Manage users" (2) must not be there.
  if (rights & (1 | 2 | 4)) return 'MeshCentral gave hyperprox management rights on the group, which HyperProx never asks for.'
  return null
}

/** Removes the password from any text, should it ever have been put there. */
export function scrub(text: string, pass?: string): string {
  let out = text.replace(/^HPX_PASS .*$/gm, 'HPX_PASS [hidden]')
  if (pass) out = out.split(pass).join('[hidden]')
  return out
}
