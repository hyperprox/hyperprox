// =============================================================================
//  HyperProx — MeshCentral "Connect automatically": HyperProx's own MeshCentral account
//
//  An admin presses one button and HyperProx creates its own MeshCentral account, `hyperprox`, or, when it already
//  exists, renews only its password, and keeps the login in the vault where the plug-in reads it (settings login_user /
//  login_pass). Nothing is typed.
//
//  How: through the node's login and `pct exec` (or the guest agent), the same access the Updates page uses, HyperProx
//  runs MeshCentral's own tool, node_modules/meshcentral/meshctrl.js, inside the guest that runs MeshCentral, AS THE
//  USER MESHCENTRAL RUNS AS (`runuser -u <user> --`), never as root. meshctrl signs in as a full site administrator
//  with MeshCentral's login key (LoginCookieEncryptionKey in meshcentral.db), which never leaves the guest.
//
//  Three ways, each one checked against what MeshCentral then holds:
//    - kept (the account exists): nothing about it changes but its password. No RemoveUser, no device-group change,
//      no rights change. meshctrl has no password command, so a preload turns the one EditUser request for
//      user//hyperprox into MeshCentral's own "changeuserpass" request (what its web page sends).
//    - full (new, the default): a plain user, with full rights (meshctrl --fullrights) on the device groups that the
//      administrator account meshctrl signs in as created (each group's creatorid). Groups other MeshCentral users
//      created are left alone.
//    - limited (new): a plain user in one device group, remote control only (--noterminal --nofiles --noamt
//      --noregistry --nosoftware --limitedevents) plus "Device details" (0x100000: read-only network info, which the
//      Deck matches MAC addresses with); meshctrl has no flag for that bit, so a preload adds it.
//  Never a site administrator: nothing asks for it, and an existing account that has server-wide rights is refused
//  before anything changes. Each way ends by signing in as hyperprox with the new password, so the vault only ever
//  gets a login MeshCentral accepts.
//
//  Secrets: the password is made inside the guest and comes back once, on the script's output, to go straight into
//  the vault. It is never on a command line: meshctrl gets placeholders on argv, and a preload swaps them for values
//  from its environment before meshctrl reads its arguments (and removes them from the environment). The preloads are
//  written to a private temporary directory (mktemp -d, mode 0700) that is removed on exit. The password is never in
//  an HTTP answer, a log line or the audit log.
// =============================================================================

import { isSafeAbsPath, isUserName } from '../app-updates/versions'
import { shq } from '../shell'
import { normaliseFingerprint } from '../clusters/tls-pin'
import { MESH_GROUP_ID } from './install'

/** The account HyperProx signs in as. */
export const ACCOUNT_USER = 'hyperprox'
export const ACCOUNT_ID = `user//${ACCOUNT_USER}`

/** How the account is set up: its rights kept (it exists), or new with full or limited rights. */
export type AccountMode = 'kept' | 'full' | 'limited'
/** The two choices for a new account; full is the default. */
export const NEW_MODES = ['full', 'limited'] as const

/** MeshCentral's full device-group rights (meshctrl --fullrights): full mode gives them only on the groups the admin created. */
export const FULL_RIGHTS = 0xFFFFFFFF

/** Limited: what the account may do in its one device group, remote control, nothing more. */
export const GROUP_RIGHTS_FLAGS = ['--remotecontrol', '--noterminal', '--nofiles', '--noamt', '--noregistry', '--nosoftware', '--limitedevents'] as const

/** MeshCentral's "Device details" right (MESHRIGHT_DEVICEDETAILS). */
export const DEVICE_DETAILS_BIT = 0x100000

/**
 * Adds "Device details" to the one addmeshuser request for hyperprox, as meshctrl has no flag for it. meshctrl's
 * AddUserToDeviceGroup sends the --userid as a user NAME (`usernames`, MeshCentral 1.1.x; older ones sent `userids`), so
 * the scripts pass the bare name: `user//hyperprox` there is looked up as a name and nothing is added (found on a real install).
 */
export const DEVICE_DETAILS_PRELOAD =
  'const s=JSON.stringify;JSON.stringify=function(v,...r){if(v&&v.action==="addmeshuser"&&((Array.isArray(v.userids)&&/^(user\\/\\/)?hyperprox$/.test(v.userids[0]))||(Array.isArray(v.usernames)&&v.usernames[0]==="hyperprox")))v.meshadmin|=0x100000;return s.call(this,v,...r)}'

/**
 * Kept: turns the one EditUser request for user//hyperprox into MeshCentral's "changeuserpass" (only the password; no
 * rights, no site rights). The password is read from argv after SECRETS_PRELOAD swapped it in. MeshCentral does not
 * answer that request, so meshctrl is ended when the account-change event for hyperprox arrives, or after 5 seconds;
 * the script then proves the password by signing in with it.
 */
export const PASSWORD_PRELOAD =
  'const s=JSON.stringify,p=JSON.parse;let sent=false;JSON.stringify=function(v,...r){if(!sent&&v&&v.action==="edituser"&&v.userid==="user//hyperprox"){const i=process.argv.indexOf("--pass");const pw=i>0?process.argv[i+1]:"";if(typeof pw!=="string"||!pw)process.exit(9);sent=true;v={action:"changeuserpass",userid:"user//hyperprox",pass:pw,removeMultiFactor:false,responseid:"meshctrl"};setTimeout(()=>process.exit(0),5000)}return s.call(this,v,...r)};JSON.parse=function(t,...r){const o=p.call(this,t,...r);if(sent&&o&&o.action==="event"&&o.event&&o.event.action==="accountchange"&&o.event.account&&o.event.account._id==="user//hyperprox")setImmediate(()=>process.exit(0));return o}'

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
  'process.stdout.write(a.name+"\\n"+String(k.key)+"\\n"+a._id+"\\n")',
].join('')

/**
 * Prints the account's rights as HPX_CHECK <base64 JSON>: site admin bits and each group's rights. No secret.
 * With HPX_STATE=1 it also exits 8 when there is no such account, 7 when it has any site rights, 6 when the list
 * cannot be read.
 */
const CHECK = [
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let u=null,bad=false;try{u=JSON.parse(s).find(x=>x._id==="user//hyperprox")}catch{bad=true}',
  'const o=u?{found:true,siteadmin:u.siteadmin||0,links:Object.fromEntries(Object.entries(u.links||{}).map(([k,v])=>[k,v.rights]))}:{found:false};',
  'process.stdout.write("HPX_CHECK "+Buffer.from(JSON.stringify(o)).toString("base64")+"\\n");',
  'if(process.env.HPX_STATE==="1")process.exitCode=bad?6:!u?8:o.siteadmin?7:0})',
].join('')

/**
 * Prints the device groups as HPX_GROUPS <base64 JSON [{id,name}]>, and fails (exit 5) when `want` is not one of them.
 * With HPX_CREATOR, only the groups that user created (creatorid, compared without case: MeshCentral ids are lower case).
 */
const CREATED_BY = 'const by=(process.env.HPX_CREATOR||"").toLowerCase();const mine=x=>!by||String(x&&x.creatorid||"").toLowerCase()===by;'
const GROUPS = [
  CREATED_BY,
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let g=[];try{g=JSON.parse(s).filter(mine).map(x=>({id:String(x._id),name:String(x.name)}))}catch{process.exit(6)}',
  'process.stdout.write("HPX_GROUPS "+Buffer.from(JSON.stringify(g)).toString("base64")+"\\n");',
  'const want=process.env.HPX_WANT||"";if(want&&!g.some(x=>x.id===want))process.exitCode=5})',
].join('')

/** Exits 0 when user//hyperprox is in at least one device group (has a link), 1 when it is in none, 6 when unreadable. */
const MEMBER = [
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let u;try{u=JSON.parse(s).find(x=>x._id==="user//hyperprox")}catch{process.exit(6)}',
  'process.exitCode=u&&Object.keys(u.links||{}).length?0:1})',
].join('')

/** Prints the id of every device group (HPX_CREATOR's only), one a line, safe to put in a command; fails (6) when unreadable. */
const GROUP_IDS = [
  CREATED_BY,
  'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{let g=[];try{g=JSON.parse(s).filter(mine)}catch{process.exit(6)}',
  `const ok=new RegExp(${JSON.stringify(MESH_GROUP_ID.source)});`,
  'for(const x of g){const id=String(x&&x._id);if(ok.test(id))process.stdout.write(id+"\\n")}})',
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
    '{ read -r ADMIN && read -r KEY && read -r ADMINID; } < <("$NODE" "$T/dbread.js" "$DB") || { echo "HPX_ERR no_key"; exit 3; }',
    '[ -n "${ADMIN:-}" ] && [ -n "${KEY:-}" ] && [ -n "${ADMINID:-}" ] || { echo "HPX_ERR no_key"; exit 3; }',
    'EXTRA=""',
    `MC() { HPX_MC_KEY="$KEY" NODE_OPTIONS="--require $T/secrets.js\${EXTRA:+ --require $EXTRA}" "$NODE" node_modules/meshcentral/meshctrl.js --url ${url} --loginuser "$ADMIN" --loginkey @HPX_KEY@ "$@"; }`,
    // Signs in as hyperprox itself, with the password from HPX_MC_PASS (a placeholder on argv, as above).
    `MCU() { NODE_OPTIONS="--require $T/secrets.js" "$NODE" node_modules/meshcentral/meshctrl.js --url ${url} --loginuser ${ACCOUNT_USER} --loginpass @HPX_PASS@ "$@"; }`,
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

/** Lists the device groups (HPX_GROUPS) and whether hyperprox exists, with its rights (HPX_CHECK). Read only. */
export function groupsScript(t: MeshServerTarget): string {
  return asServiceUser(t, [
    'cat > "$T/groups.js" <<\'HPX_JS\'',
    GROUPS,
    'HPX_JS',
    'cat > "$T/check.js" <<\'HPX_JS\'',
    CHECK,
    'HPX_JS',
    'MC ListDeviceGroups --json | "$NODE" "$T/groups.js" || { echo "HPX_ERR list_groups"; exit 3; }',
    'USERS=$(MC ListUsers --json) || { echo "HPX_ERR list_users"; exit 3; }',
    '"$NODE" "$T/check.js" <<<"$USERS"',
  ])
}

/** What accountScript is asked to do: keep an existing account, or make a new one with full or limited rights. */
export type AccountPlan = { mode: 'kept' } | { mode: 'full' } | { mode: 'limited'; groupId: string }

/**
 * The account script. `kept` expects hyperprox to exist and changes only its password; `full` and `limited` expect it
 * not to exist and create it. When MeshCentral says otherwise (it appeared or went in between), or the existing account
 * has site rights, it stops before changing anything. Prints HPX_KEPT for kept, HPX_GROUPS for new, HPX_CHECK with the rights
 * as MeshCentral now holds them, and finally HPX_PASS <password>, the one line HyperProx keeps and never shows.
 */
export function accountScript(t: MeshServerTarget, plan: AccountPlan): string {
  if (plan.mode === 'limited' && !MESH_GROUP_ID.test(plan.groupId)) throw new MeshAccountError('bad_group', 'That is not a MeshCentral device group.')
  if (plan.mode !== 'kept' && plan.mode !== 'full' && plan.mode !== 'limited') throw new MeshAccountError('bad_mode', 'That is not a way to set up the account.')
  const files = (name: string, js: string) => [`cat > "$T/${name}" <<'HPX_JS'`, js, 'HPX_JS']
  // Starts with a letter, so meshctrl never reads it as a flag.
  const makePass = [
    'PASS=Hx$("$NODE" -e \'process.stdout.write(require("crypto").randomBytes(24).toString("base64url"))\')',
    '[ "${#PASS}" -gt 20 ] || { echo "HPX_ERR no_pass"; exit 3; }',
  ]
  const steps: string[] = []
  if (plan.mode === 'kept') {
    steps.push(
      '[ "$S" != 8 ] || { echo "HPX_ERR gone"; exit 3; }',
      '[ "$S" != 7 ] || { echo "HPX_ERR siteadmin"; exit 3; }',
      '[ "$S" = 0 ] || { echo "HPX_ERR list_users"; exit 3; }',
      'echo HPX_KEPT',
      ...makePass,
      // Only the password: the preload sends changeuserpass for hyperprox; no rights, links or site rights are sent.
      `HPX_MC_PASS="$PASS" EXTRA="$T/passwd.js" MC EditUser --userid ${ACCOUNT_ID} --pass @HPX_PASS@ >&2 </dev/null || { echo "HPX_ERR set_pass"; exit 3; }`,
    )
  } else {
    steps.push('[ "$S" != 0 ] && [ "$S" != 7 ] || { echo "HPX_ERR exists"; exit 3; }', '[ "$S" = 8 ] || { echo "HPX_ERR list_users"; exit 3; }')
    if (plan.mode === 'full') {
      steps.push(
        // Only the groups the administrator account (the one meshctrl signs in as) created.
        'GL=$(MC ListDeviceGroups --json) || { echo "HPX_ERR list_groups"; exit 3; }',
        'HPX_CREATOR="$ADMINID" "$NODE" "$T/groups.js" <<<"$GL" || { echo "HPX_ERR list_groups"; exit 3; }',
        'IDS=$(HPX_CREATOR="$ADMINID" "$NODE" "$T/ids.js" <<<"$GL") || { echo "HPX_ERR list_groups"; exit 3; }',
        '[ -n "$IDS" ] || { echo "HPX_ERR no_groups"; exit 3; }',
      )
    } else {
      steps.push(
        `GROUP=${shq(plan.groupId)}`,
        // The group must exist before anything changes.
        'MC ListDeviceGroups --json | HPX_WANT="$GROUP" "$NODE" "$T/groups.js" || { echo "HPX_ERR no_group"; exit 3; }',
      )
    }
    steps.push(
      ...makePass,
      `HPX_MC_PASS="$PASS" MC AddUser --user ${ACCOUNT_USER} --pass @HPX_PASS@ --realname 'HyperProx service' >&2 </dev/null || { echo "HPX_ERR add_user"; exit 3; }`,
    )
    if (plan.mode === 'full') {
      steps.push(`while IFS= read -r G; do MC AddUserToDeviceGroup --id "$G" --userid ${ACCOUNT_USER} --fullrights >&2 </dev/null || { echo "HPX_ERR add_group"; exit 3; }; done <<<"$IDS"`)
      // Older MeshCentral looks --userid up as an id (user//name), not a name: when the bare name left the account in no group, retry with the id.
      steps.push(`USERS=$(MC ListUsers --json) || { echo "HPX_ERR list_users"; exit 3; }`,
        `if ! "$NODE" "$T/member.js" <<<"$USERS"; then while IFS= read -r G; do MC AddUserToDeviceGroup --id "$G" --userid user//${ACCOUNT_USER} --fullrights >&2 </dev/null || { echo "HPX_ERR add_group"; exit 3; }; done <<<"$IDS"; fi`)
    } else {
      steps.push(`EXTRA="$T/devdetails.js" MC AddUserToDeviceGroup --id "$GROUP" --userid ${ACCOUNT_USER} ${GROUP_RIGHTS_FLAGS.join(' ')} >&2 </dev/null || { echo "HPX_ERR add_group"; exit 3; }`)
      steps.push(`USERS=$(MC ListUsers --json) || { echo "HPX_ERR list_users"; exit 3; }`,
        `if ! "$NODE" "$T/member.js" <<<"$USERS"; then EXTRA="$T/devdetails.js" MC AddUserToDeviceGroup --id "$GROUP" --userid user//${ACCOUNT_USER} ${GROUP_RIGHTS_FLAGS.join(' ')} >&2 </dev/null || { echo "HPX_ERR add_group"; exit 3; }; fi`)
    }
  }
  return asServiceUser(t, [
    ...files('groups.js', GROUPS),
    ...files('check.js', CHECK),
    ...(plan.mode === 'kept' ? [] : files('member.js', MEMBER)),
    ...(plan.mode === 'kept' ? files('passwd.js', PASSWORD_PRELOAD) : []),
    ...(plan.mode === 'full' ? files('ids.js', GROUP_IDS) : []),
    ...(plan.mode === 'limited' ? files('devdetails.js', DEVICE_DETAILS_PRELOAD) : []),
    // Read whole first: a pipe that stops early would, with pipefail, read as a failure.
    'USERS=$(MC ListUsers --json) || { echo "HPX_ERR list_users"; exit 3; }',
    'S=0; HPX_STATE=1 "$NODE" "$T/check.js" <<<"$USERS" >/dev/null || S=$?',
    ...steps,
    // Prove the login before it is kept: sign in as hyperprox with it (MeshCentral may take a moment to save it).
    'OK=0; for i in 1 2 3 4 5; do',
    `  if OUT=$(HPX_MC_PASS="$PASS" MCU UserInfo --json </dev/null 2>/dev/null) && grep -q '"_id": *"${ACCOUNT_ID}"' <<<"$OUT"; then OK=1; break; fi`,
    '  sleep 1',
    'done',
    '[ "$OK" = 1 ] || { echo "HPX_ERR login"; exit 3; }',
    'MC ListUsers --json | "$NODE" "$T/check.js"',
    'printf \'HPX_PASS %s\\n\' "$PASS"',
  ])
}

export interface MeshCheck { found: boolean; siteadmin?: number; links?: Record<string, number> }

export interface AccountOutcome {
  pass:   string
  /** The account existed and was kept, only its password renewed. */
  kept:   boolean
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
  add_group: 'MeshCentral created the account but did not add it to the device group. Remove the hyperprox account in MeshCentral and try again.',
  no_groups: 'MeshCentral has no device groups made by its administrator account yet. Make one in MeshCentral, or choose limited, then try again.',
  exists: 'A hyperprox account appeared in MeshCentral in the meantime. Nothing was changed; press Connect automatically again.',
  gone: 'The hyperprox account is no longer in MeshCentral. Nothing was changed; press Connect automatically again.',
  siteadmin: 'The hyperprox account in MeshCentral has server-wide (site administrator) rights. HyperProx will not use it; remove those rights in MeshCentral first. Nothing was changed.',
  set_pass: 'MeshCentral did not take the new password for hyperprox.',
  login: 'MeshCentral did not accept the new hyperprox password when HyperProx signed in with it.',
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

/** Whether hyperprox exists, from groupsScript's HPX_CHECK; null when it was not reported. */
export function parseExists(output: string): boolean | null {
  const c = b64json(output, 'HPX_CHECK')
  return c && typeof c.found === 'boolean' ? c.found : null
}

export function parseAccount(output: string): AccountOutcome | null {
  const m = /^HPX_PASS ([A-Za-z0-9_-]{16,128})$/m.exec(output)
  if (!m) return null
  return { pass: m[1], kept: /^HPX_KEPT$/m.test(output), groups: parseGroups(output), check: b64json(output, 'HPX_CHECK') }
}

/**
 * Whether MeshCentral holds what was asked. Never a site administrator, in every way. Kept: nothing more is demanded,
 * its rights are whatever the owner gave it. Full: full rights on every device group the admin created (`groupIds`) and
 * no other group. Limited:
 * exactly the one group, remote control and Device details, nothing that manages. A problem sentence, or null.
 */
export function rightsProblem(check: MeshCheck | null, plan: AccountPlan, groupIds: string[] = []): string | null {
  if (!check || !check.found) return 'MeshCentral does not list the hyperprox account.'
  if (check.siteadmin) return 'MeshCentral shows hyperprox as a site administrator, which HyperProx never asks for.'
  if (plan.mode === 'kept') return null
  const links = check.links ?? {}
  if (plan.mode === 'full') {
    if (!groupIds.length) return 'MeshCentral listed no device groups made by its administrator account to give hyperprox.'
    const missing = groupIds.filter(id => typeof links[id] !== 'number' || (links[id] >>> 0) !== FULL_RIGHTS)
    if (missing.length) return `MeshCentral did not give hyperprox full control of ${missing.length} of the ${groupIds.length} device groups.`
    return Object.keys(links).some(id => !groupIds.includes(id)) ? 'MeshCentral gave hyperprox device groups the administrator account did not create.' : null
  }
  const groupId = plan.groupId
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

/**
 * Run as root in MeshCentral's guest: prints HPX_IP (its first address) and HPX_FP (the SHA-256 fingerprint of the
 * certificate MeshCentral serves on its own, read from its data folder). Reads only; no secret is touched.
 */
export function addressScript(t: Pick<MeshServerTarget, 'dataDir'>): string {
  return [
    `printf 'HPX_IP %s\\n' "$(hostname -I 2>/dev/null | awk '{print $1}')"`,
    `F=$(openssl x509 -noout -fingerprint -sha256 -in ${shq(`${t.dataDir}/webserver-cert-public.crt`)} 2>/dev/null) && printf 'HPX_FP %s\\n' "\${F#*=}"`,
    'exit 0',
  ].join('\n')
}

/** What addressScript printed: an IPv4 address and a normalised fingerprint, each null when absent or malformed. */
export function parseAddress(output: string): { ip: string | null; fingerprint: string | null } {
  const ip = /^HPX_IP (\d{1,3}(?:\.\d{1,3}){3})\s*$/m.exec(output)?.[1] ?? null
  const fp = /^HPX_FP (\S+)\s*$/m.exec(output)?.[1]
  return { ip, fingerprint: fp ? normaliseFingerprint(fp) : null }
}
