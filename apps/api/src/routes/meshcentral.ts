// =============================================================================
//  HyperProx — MeshCentral plug-in routes (/api/plugins/meshcentral)
//
//    GET  /devices   viewer:   the device groups and devices, read now (shared for 5 s). A problem is an answer,
//                              not an error: { ok: false, problem } with the fix buttons that apply.
//    POST /test      operator: the same read, to prove the saved address and login work; audited. Never returns
//                              the login.
//
//    POST /desktop/open       operator: start a desktop session for one online device; audited; returns a one-time
//                              session id the Deck attaches to at /ws/desktop/connect (same sign-in, within 30 s).
//    POST /desktop/:id/mode   operator: { mode: 'control' | 'view' } — Take control / Stop control; audited.
//    POST /desktop/:id/close  ends the session.
//                              /desktop/open and /devices/link only open machines in the allowed device groups; 403
//                              otherwise. Until it is stored every visible group counts, so an upgrade breaks nothing;
//                              it is stored (seeded, audited with who) with every visible group on a first connect or
//                              when an admin opens the list. Groups HyperProx's service account creates always count.
//    GET  /groups             admin, never an API token: the device groups, each ticked or not.
//    POST /groups/allowed     admin, never an API token, confirmed in the page: { groupIds } — the ticked groups; audited.
//    Remote-desktop routes (desktop, links, groups) answer 404 plugin_not_installed while the plug-in is not set up and
//    connected (an address and a login, for any MeshCentral server: the Catalogue's or one run elsewhere).
//    POST /devices/link       operator: { deviceId, view: 'terminal' | 'files' } — the address of that machine's terminal
//                              or files in MeshCentral's own page (the person signs in to MeshCentral there); refused
//                              when the agent cannot do it; audited. HyperProx's login is never part of the address.
//
//    POST /devices/privacy    admin:    { deviceId, ask, notice } — whether the person at the screen is asked first
//                              and/or shown a notice. Off (invisible) unless set; MeshCentral's own consent flags on
//                              the device; audited.
//    GET  /install/targets    operator: the containers, VMs (home and remote clusters) and hand-added hosts.
//    POST /install            operator: { groupId, target } — install the group's agent on a Linux machine; audited;
//                              returns a job the page follows at GET /install/jobs/:id until the device is online.
//    POST /install/link       operator: { groupId, hours } — MeshCentral's install page for the group, for Windows
//                              and Mac (and any machine HyperProx cannot reach); audited.
//    GET  /install-commands   operator, never an API token: ?serverId&groupId&hours — the device groups of that server and,
//                              with a group, ready-to-copy Linux / Windows / macOS commands built from MeshCentral's own
//                              installers plus an expiring invite link (createInviteLink, 1 to 168 hours, never 0). When
//                              MeshCentral will not make one, the group's download addresses instead, and `fallback` says
//                              why. Audited (who, server, group, invite hours). 409 no_address without a saved address.
//    POST /install-commands/copied  operator, never an API token: { serverId, groupId, kind } — a command was copied; audited.
//
//    Group and user management (lib/meshcentral/manage.ts), admin only and never an API token, reads included:
//    GET  /manage             ?serverId&fresh=1 — `manage: { available, reason, via: 'siteadmin' | 'catalogue-admin', next }`:
//                              HyperProx's login is a full site administrator there (MeshCentral's userinfo, cached 30 s),
//                              or the server came from the Catalogue and its administrator login is in the vault.
//    GET  /manage/overview    ?serverId — device groups (members, rights presets) and users (2FA, protected accounts).
//                              Confirmed only when it signs in with the Catalogue's administrator login.
//    POST /manage/groups, /manage/groups/rename, /manage/groups/delete      createmesh / editmesh / deletemesh
//    POST /manage/users, /manage/users/remove                              adduser (generated password) / deleteuser
//    POST /manage/users/password, /manage/users/2fa/remove                 changeuserpass (no reply on success: read again)
//    POST /manage/members, /manage/members/remove                          addmeshuser (preset or raw rights) / removemeshuser
//                              Every write is confirmed and audited. Each use of the Catalogue's administrator login is
//                              confirmed and audited (meshcentral.manage.elevated) and the login is never returned. A
//                              password HyperProx makes goes to the vault before MeshCentral gets it and is returned once.
//                              HyperProx's own sign-in accounts are not changed from here (409 protected_account).
//
//    POST /account/groups     admin, never an API token: where MeshCentral runs, its device groups and whether the
//                              `hyperprox` account exists, read inside its guest as MeshCentral's own user
//                              (lib/meshcentral/account.ts). { vmid? }.
//    POST /account/auto       admin, never an API token, confirmed in the page: "Connect automatically". An existing
//                              `hyperprox` account keeps its rights and only gets a new password; a new one gets full
//                              control of the device groups MeshCentral's admin account created (the default) or remote
//                              control of one. The login goes
//                              into the vault; audited (who, account, mode, group). Never a site administrator.
//                              { vmid, existing, mode?: 'full' | 'limited', groupId?, groupName? }.
//                              The password is never in the answer, a log line or the audit log.
//                              With no address HyperProx can reach (another proxy, or unreadable): 409 no_address with
//                              `pending: { vmid, server }`; the login it made waits in the vault for that guest.
//    POST /account/address    admin, never an API token, confirmed, audited: { vmid, url, fingerprint? } — the address
//                              the admin entered finishes that connection with the waiting login.
//
//  The login lives in the vault (settings login_user / login_pass of this plug-in) and is read here, in core: the
//  plug-in and the browser never hold it, and neither does the desktop session (lib/meshcentral/desktop.ts asks
//  MeshCentral for a fresh relay cookie per session, server side).
// =============================================================================

import type { FastifyPluginAsync } from 'fastify'
import { auditCredentialUse } from '../lib/audit'
import { hasRole } from '../lib/roles'
import { PLUGIN_CATEGORY, getSettings, httpOnLanOnly, pluginConfigured, saveSettings } from '../lib/plugin-host'
import { FleetError, readFleet, type Fleet, type FleetConn, type FleetProblemId } from '../lib/meshcentral/fleet'
import { auditBy } from '../lib/http/request-actor'
import { openDesktop, hasInput, sameOrigin, DesktopError, type DesktopRelay, type DesktopHandlers } from '../lib/meshcentral/desktop'
import { desktopSessions, CONTROL_IDLE_MS, type DesktopSessions } from '../lib/meshcentral/desktop-sessions'
import { trackSocket } from '../lib/session-sockets'
import { meshRequest, openMeshControl, refusal, MeshCommandError, type MeshControl } from '../lib/meshcentral/control'
import {
  FORCE_2FA_LIMIT, RIGHTS_PRESETS, USER_ID, USER_NAME, cleanGroupName, manageInfo, newPassword, rightsFrom, shapeGroups, shapeUsers, twoFactorOf, userIdOf,
  type ManageInfo,
} from '../lib/meshcentral/manage'
import { devicePrivacy, privacyRefusalText, withPrivacy } from '../lib/meshcentral/privacy'
import { InstallJobs, InstallRefusal, type InstallDeps } from '../lib/meshcentral/install-jobs'
import { listInstallTargets, resolveInstallMachine, type InstallTarget } from '../lib/meshcentral/install-machines'
import { MESH_GROUP_ID, installBase } from '../lib/meshcentral/install'
import { COMMAND_KINDS, installCommands, reachableFromAnywhere, type CommandKind } from '../lib/meshcentral/install-commands'
import {
  ACCOUNT_USER, MeshAccountError, accountScript, addressScript, errorOf, parseAddress, groupsScript, parseAccount, parseExists, parseGroups, rightsProblem,
  type AccountPlan,
} from '../lib/meshcentral/account'
import type { MeshServer } from '../lib/meshcentral/account-servers'
import type { MeshVisual } from '../lib/plugin-visual-types'
import { requireConfirm } from '../lib/confirm'
import { findPlugin } from '../plugins'
import { ConnectionInputError, cleanUrl, connectionStore, type ConnectionMeta, type ConnectionStore } from '../lib/meshcentral/connections'
import { normaliseFingerprint, probeCertificate, type PresentedCertificate } from '../lib/clusters/tls-pin'

export interface MeshProblem {
  id:      FleetProblemId
  message: string
  /** Buttons the page may show; each names an action it can press or a page it can open. */
  fixes:   Array<{ id: 'retest' | 'settings'; label: string }>
}

/** One MeshCentral server: its list entry and the settings it was saved with (lib/meshcentral/connections.ts). */
export interface ServerEntry { meta: ConnectionMeta; settings: Record<string, string> }

export interface MeshRouteDeps {
  /** The default connection's settings (the plug-in's own). Used alone when a test hands in `settings` but no `store`/`servers`. */
  settings: () => Promise<Record<string, string>>
  /** Every connection with its settings. */
  servers?: () => Promise<ServerEntry[]>
  /** The saved connections (admin routes, allowlist, "Connect automatically"). */
  store:    ConnectionStore
  read:     (c: FleetConn) => Promise<Fleet>
  audit:    (action: string, details: Record<string, unknown>) => Promise<unknown> | void
  now:      () => number
  sessions: DesktopSessions
  open:     (c: FleetConn, nodeId: string, h: DesktopHandlers) => Promise<DesktopRelay>
  /** One control-channel request (lib/meshcentral/control.ts). */
  request:  (c: FleetConn, command: Record<string, unknown>) => Promise<Record<string, any>>
  targets:  () => Promise<{ targets: InstallTarget[]; problems: string[] }>
  /** Built from the other deps unless a test hands one in. */
  installs?: InstallJobs
  resolve:  InstallDeps['resolve']
  /** "Connect automatically" (POST /account/*). */
  account:  MeshAccountDeps
  /** Keeps one server's allowlist of device groups (stored with its settings, not shown in the generic form). */
  saveAllowlist?: (ids: string[], server: string) => Promise<void>
  /** Reads the certificate a server presents (nothing is sent). */
  probe:    (host: string, port: number) => Promise<PresentedCertificate>
  /** Whether the MeshCentral plug-in is set up; the remote-desktop routes are absent (404) until it is. */
  installed: () => Promise<boolean>
  /** One control channel for several commands (group and user management). */
  control:  (c: FleetConn) => Promise<MeshControl>
  /** The site administrator login a Catalogue install kept in the vault for that guest, or null. Never returned by a route. */
  adminLogin: (vmid: number) => Promise<{ user: string; pass: string } | null>
}

export interface MeshAccountDeps {
  /** The guests MeshCentral runs in (only `vmid` when given). */
  servers: (vmid?: number) => Promise<MeshServer[]>
  /** Runs a script as root in that guest (it hands itself to MeshCentral's user). Output is never shown or logged. */
  run:     (server: MeshServer, script: string) => Promise<{ code: number; output: string; timedOut?: boolean }>
  confirm: (req: any, reply: any, summary: string) => Promise<boolean>
}

const realAccount = (): MeshAccountDeps => ({
  servers: async vmid => (await import('../lib/meshcentral/account-servers')).findMeshServers(vmid),
  run: async (server, script) => {
    const { productionExecutor } = await import('../lib/updates/executor')
    return productionExecutor().guestExec(server.guest, script, undefined, 300_000) // full rights: one meshctrl run per group
  },
  confirm: (req, reply, summary) => requireConfirm(req, reply, summary),
})

const realDeps = (): MeshRouteDeps => ({
  settings: () => getSettings('meshcentral'),
  store: connectionStore(),
  read: readFleet,
  audit: (action, details) => auditCredentialUse(action, 'plugin:meshcentral', details),
  now: () => Date.now(),
  sessions: desktopSessions,
  open: (c, nodeId, h) => openDesktop(c, nodeId, h),
  request: (c, command) => meshRequest(c, command),
  targets: listInstallTargets,
  resolve: resolveInstallMachine,
  account: realAccount(),
  probe: (host, port) => probeCertificate(host, port),
  control: c => openMeshControl(c),
  adminLogin: async vmid => {
    const v = await (await import('../lib/credentials')).getProviderCredentials('apps', `meshcentral-${vmid}`)
    return v.admin_user && v.admin_password ? { user: v.admin_user, pass: v.admin_password } : null
  },
  // Set up and at least one complete connection (an address and a login), the Catalogue's or one run elsewhere.
  installed: async () => {
    const p = findPlugin('meshcentral')
    if (!p) return false
    const st = await getSettings('meshcentral')
    if (!(await pluginConfigured(p, st))) return false
    return (await connectionStore().all()).some(e => !('fixes' in connection(e.settings)))
  },
})

/** What the Deck and the plug-in page say when a machine has no screen. */
export const NO_DESKTOP = 'No desktop on this machine — open its terminal.'

/** MeshCentral's page for one device, opened on its terminal (viewmode 12) or files (13). */
export function meshDeviceUrl(base: string, nodeId: string, view: 'terminal' | 'files'): string {
  const u = new URL(base) // throws on an address that is not one
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new TypeError('MeshCentral\'s address must start with https:// or http://.')
  if (!u.pathname.endsWith('/')) u.pathname += '/'
  // The id's last part is MeshCentral's own gotonode value; it is only letters, digits and @ $ _ - (fleet.ts checks).
  return `${u.origin}${u.pathname}?gotonode=${nodeId.split('/')[2]}&viewmode=${view === 'terminal' ? 12 : 13}`
}

/** The servers a route set works on: the store's, or (a test that hands in only `settings`) the one default connection. */
function serverList(d: MeshRouteDeps, over: Partial<MeshRouteDeps>): () => Promise<ServerEntry[]> {
  if (over.servers) return over.servers
  if (over.settings && !over.store) {
    return async () => {
      const s = await d.settings()
      return (s.public_url ?? '').trim() || (s.login_user ?? '').trim()
        ? [{ meta: { id: 'default', name: (() => { try { return new URL((s.public_url ?? '').split(/[\s,]+/)[0]).hostname } catch { return '' } })() || 'MeshCentral', origin: 'external' as const }, settings: s }]
        : []
    }
  }
  return () => d.store.all()
}

/** The stored allowlist: group ids, comma or space separated. Undefined: never seeded. */
export const ALLOWLIST_KEY = 'desktop_groups'
const parseIds = (v: string | undefined) => (v ?? '').split(/[\s,]+/).map(x => x.trim()).filter(x => MESH_GROUP.test(x))
const MESH_GROUP = /^mesh\/[A-Za-z0-9._-]{0,64}\/[A-Za-z0-9@$_-]{8,128}$/

/**
 * Whether HyperProx's own service account created the group: MeshCentral's creatorid is exactly
 * `user/<the group's domain>/hyperprox`. Not whichever login is configured: an external install may sign HyperProx in
 * as a person (an administrator), and that person's groups are not HyperProx's to open by themselves.
 */
export function createdByHyperProx(g: { id: string; creator: string | null }): boolean {
  const domain = g.id.split('/')[1] ?? ''
  return (g.creator ?? '').toLowerCase() === `user/${domain.toLowerCase()}/${ACCOUNT_USER}`
}

/**
 * The device groups whose machines HyperProx may open (desktop, terminal, files): the stored list an admin ticks, plus
 * every group HyperProx's own service account created (added automatically). While nothing is stored (never seeded),
 * every group the login can see counts, so an existing setup keeps working; the list is written (seeded) only by an
 * admin's request or a first connect.
 */
export function allowedGroups(s: Record<string, string>, groups: Array<{ id: string; creator: string | null }>): Set<string> {
  if (s[ALLOWLIST_KEY] === undefined) return new Set(groups.map(g => g.id))
  const out = new Set(parseIds(s[ALLOWLIST_KEY]))
  for (const g of groups) if (createdByHyperProx(g)) out.add(g.id)
  return out
}

export const GROUP_REFUSAL = 'HyperProx may not open machines in this device group. An admin can tick it under "Device groups HyperProx may open" in the plug-in\'s settings.'

/** Install links last from one hour to one week; a day unless asked. */
export const LINK_HOURS = { min: 1, max: 168, default: 24 }
/** createInviteLink's cookie: MeshCentral's base64 with + and / swapped for @ and $, ending in = padding (seen on 1.3.2). */
const INVITE_COOKIE = /^[A-Za-z0-9@$_.~-]{16,2048}={0,2}$/

/** The fleet as the page gets it: each device with its own and its group's "ask first / notice" setting. */
function withPrivacyView(f: Fleet, allowed?: Set<string>) {
  const groupFlags = new Map(f.groups.map(g => [g.id, g.consent]))
  return {
    groups: f.groups.map(({ consent: _c, creator: _cr, ...g }) => g),
    devices: f.devices.map(({ consent, ...dev }) => ({ ...dev, privacy: devicePrivacy(consent, groupFlags.get(dev.groupId) ?? 0), ...(allowed ? { openable: allowed.has(dev.groupId) } : {}) })),
  }
}

const isBool = (v: unknown): v is boolean => typeof v === 'boolean'

const FIXES: Record<MeshProblem['id'], MeshProblem['fixes']> = {
  'not-connected': [{ id: 'settings', label: 'Connect MeshCentral' }],
  unreachable:     [{ id: 'retest', label: 'Test again' }, { id: 'settings', label: 'Check the address' }],
  auth:            [{ id: 'settings', label: 'Replace the login token' }, { id: 'retest', label: 'Test again' }],
  origin:          [{ id: 'retest', label: 'Test again' }],
  protocol:        [{ id: 'retest', label: 'Test again' }, { id: 'settings', label: 'Check the address' }],
}

export const problemFor = (id: MeshProblem['id'], message: string): MeshProblem => ({ id, message, fixes: FIXES[id] })

/** The saved connection, or the problem that stops it. The first listed public URL is the one signed in to. */
export function connection(s: Record<string, string>): FleetConn | MeshProblem {
  const url = (s.public_url ?? '').split(/[\s,]+/).filter(Boolean)[0]
  if (!url || !(s.login_user ?? '').trim() || !(s.login_pass ?? '').trim()) {
    return problemFor('not-connected', 'Save the MeshCentral address and a login token to see your machines here.')
  }
  if (!httpOnLanOnly(url)) return problemFor('unreachable', 'MeshCentral\'s address is plain http:// to a public host, so HyperProx will not send its login there. Use https://.')
  const fingerprint = s.tls_fingerprint ? normaliseFingerprint(s.tls_fingerprint) : null
  return { url, user: s.login_user.trim(), pass: s.login_pass, insecureTLS: /^(1|yes|true)$/i.test(s.insecure_tls ?? ''), ...(fingerprint ? { fingerprint } : {}) }
}

/** Opening or controlling a desktop: a signed-in operator, never an API token. Null when allowed. */
function operatorOnly(r: any): { success: false; code: string; error: string } | null {
  if (r.apiToken) return { success: false, code: 'token_forbidden', error: 'An API token cannot open a desktop.' }
  if (!r.session || !hasRole(r.session.role ?? 'viewer', 'operator')) return { success: false, code: 'forbidden', error: 'Remote desktop needs the operator role.' }
  return null
}

/**
 * Whether the person at a machine's screen is asked first or shown a notice: a signed-in admin only. Turning it off
 * makes desktop sessions on that machine invisible to its user, so it is not an operator's call. Off unless set.
 */
function adminOnly(r: any): { success: false; code: string; error: string } | null {
  if (r.apiToken) return { success: false, code: 'token_forbidden', error: 'An API token cannot change this.' }
  if (!r.session || !hasRole(r.session.role ?? 'viewer', 'admin')) return { success: false, code: 'forbidden', error: 'Changing whether the person at the screen is asked needs the admin role.' }
  return null
}

/** HyperProx's own MeshCentral account: a signed-in admin, never an API token. Null when allowed. */
function accountAdminOnly(r: any): { success: false; code: string; error: string } | null {
  if (r.apiToken) return { success: false, code: 'token_forbidden', error: 'An API token cannot do this.' }
  if (!r.session || !hasRole(r.session.role ?? 'viewer', 'admin')) return { success: false, code: 'forbidden', error: 'This needs the admin role.' }
  return null
}

/** Copy-paste install commands: a signed-in operator (the role matrix's MeshCentral rights), never an API token. */
function installerOnly(r: any): { success: false; code: string; error: string } | null {
  if (r.apiToken) return { success: false, code: 'token_forbidden', error: 'An API token cannot make install commands.' }
  if (!r.session || !hasRole(r.session.role ?? 'viewer', 'operator')) return { success: false, code: 'forbidden', error: 'Adding a machine needs the operator role.' }
  return null
}

const serverView = (s: MeshServer) => ({ vmid: s.guest.vmid, name: s.guest.name, node: s.guest.node })
const NOT_FOUND = 'HyperProx did not find MeshCentral running in any guest it can look into.'
const vmidOf = (v: unknown): number | undefined | null =>
  v === undefined || v === null ? undefined : Number.isInteger(v) && (v as number) > 0 && (v as number) < 1e9 ? v as number : null

let catalogueSeed: ((server?: string) => Promise<void>) | null = null
/** The Catalogue's MeshCentral install added a connection: seed its group allowlist now, with the routes' own seedOnConnect. */
export async function seedMeshcentralOnConnect(server?: string): Promise<void> {
  if (catalogueSeed) await catalogueSeed(server)
}

let fleetReading: (() => Promise<MeshFleetReading>) | null = null
/** Every connected server's devices, each naming its server, as GET /devices reads them. Null until the routes are mounted. */
export async function readMeshFleet(): Promise<MeshFleetReading | null> {
  return fleetReading ? fleetReading() : null
}
export interface MeshFleetReading {
  ok: boolean
  servers: Array<{ id: string; name: string; ok: boolean }>
  devices: Array<NonNullable<MeshVisual['devices']>[number]>
}

const NO_SERVER = { success: false, code: 'no_server', error: 'HyperProx has no MeshCentral server with that id.' }
const LOCKED = 'HyperProx is locked: sign in to unlock the vault, then MeshCentral can be used.'
const unique = (name: string, taken: string[]): string => {
  const have = new Set(taken.map(t => t.toLowerCase()))
  let n = name.slice(0, 40), i = 2
  while (have.has(n.toLowerCase())) n = `${name.slice(0, 36)} ${i++}`
  return n
}

export function buildMeshcentralRoutes(over: Partial<MeshRouteDeps> = {}): FastifyPluginAsync {
  const d: MeshRouteDeps = { ...realDeps(), ...over }
  const entriesFn = serverList(d, over)
  const saveAllowlist = d.saveAllowlist ?? ((ids: string[], server: string) => d.store.saveAllowlist(server, ids))
  type Attempt = { ok: true; fleet: Fleet } | { ok: false; problem: MeshProblem }
  /** The 5 s memo of each server's read. */
  const memos = new Map<string, { at: number; p: Promise<Attempt> }>()
  const attempt = async (e: ServerEntry): Promise<Attempt> => {
    const c = connection(e.settings)
    if ('fixes' in c) return { ok: false, problem: c }
    try { return { ok: true, fleet: await d.read(c) } }
    catch (err) {
      if (err instanceof FleetError) return { ok: false, problem: problemFor(err.id, err.message) }
      return { ok: false, problem: problemFor('protocol', 'MeshCentral did not answer as expected.') }
    }
  }
  const cached = (e: ServerEntry): Promise<Attempt> => {
    const id = e.meta.id, now = d.now()
    const m = memos.get(id)
    if (m && now - m.at <= 5000) return m.p
    const p = attempt(e)
    memos.set(id, { at: now, p })
    void p.then(r => { if (!r.ok && memos.get(id)?.p === p) memos.delete(id) })
    return p
  }
  const fresh = (e: ServerEntry): Promise<Attempt> => { memos.delete(e.meta.id); return cached(e) }
  /**
   * The allowlist for this read of one server. `seedBy` (an admin route or a first connect, with who did it) stores it once
   * if it never was: every group the login can see today, recorded in the audit log as "seeded". Other routes only read it
   * (allowedGroups counts every visible group until it is stored). One seed at a time per server.
   */
  const seeding = new Map<string, Promise<Record<string, string>>>()
  const withAllowlist = async (e: ServerEntry, fleet: Fleet, seedBy?: Record<string, unknown>): Promise<{ s: Record<string, string>; allowed: Set<string> }> => {
    let s = e.settings
    if (seedBy && s[ALLOWLIST_KEY] === undefined) {
      const id = e.meta.id
      if (!seeding.has(id)) {
        seeding.set(id, (async () => {
          const ids = fleet.groups.map(g => g.id)
          await saveAllowlist(ids, id)
          await d.audit('meshcentral.groups.seeded', { ...seedBy, groups: ids.length, server: e.meta.name })
          return { ...s, [ALLOWLIST_KEY]: ids.join(',') }
        })().finally(() => { seeding.delete(id) }))
      }
      s = await seeding.get(id)!
    }
    return { s, allowed: allowedGroups(s, fleet.groups) }
  }
  /** On a first connect (Catalogue install, Connect automatically, or a saved login tested): seed now, as that person. */
  const seedOnConnect = async (e: ServerEntry, by: Record<string, unknown>, fleet?: Fleet) => {
    try {
      const f = fleet ?? await fresh(e).then(r => (r.ok ? r.fleet : null))
      if (f) await withAllowlist(e, f, { ...by, via: 'connect' })
    } catch { /* seeded by the admin's settings instead */ }
  }
  // The routes the server mounts (no test overrides) lend this seed to the Catalogue's install, which adds a connection.
  if (!Object.keys(over).length) {
    catalogueSeed = async server => {
      const list = await entriesFn()
      const e = server ? list.find(x => x.meta.id === server) : list.length === 1 ? list[0] : undefined
      if (e) await seedOnConnect(e, {})
    }
  }
  const absent = { success: false, code: 'plugin_not_installed', error: 'The MeshCentral plug-in is not set up.' }
  /** The remote-desktop routes exist only while the plug-in is set up and at least one server is connected. */
  const gate = async (reply: any): Promise<boolean> => {
    let ok = false
    try { ok = await d.installed() } catch { ok = false }
    if (!ok) reply.status(404).send(absent)
    return ok
  }
  /**
   * The server a request is about: `serverId` (body or query). Absent means the only connection when there is exactly one,
   * else 400 server_required; unknown is 404 no_server. Answers the request itself and returns null when there is none to use;
   * with `soft`, no connections at all returns 'none' instead.
   */
  const pick = async (req: any, reply: any, soft = false): Promise<ServerEntry | null | 'none'> => {
    let list: ServerEntry[]
    try { list = await entriesFn() } catch { reply.status(409).send({ success: false, code: 'mesh_not-connected', error: LOCKED }); return null }
    const asked = req.body?.serverId ?? req.query?.serverId
    if (asked === undefined || asked === null || asked === '') {
      if (list.length === 1) return list[0]
      if (list.length === 0) {
        if (soft) return 'none'
        reply.status(409).send({ success: false, code: 'mesh_not-connected', error: 'Save the MeshCentral address and a login token to see your machines here.' })
        return null
      }
      reply.status(400).send({ success: false, code: 'server_required', error: 'Say which MeshCentral server (serverId).' })
      return null
    }
    const e = typeof asked === 'string' ? list.find(x => x.meta.id === asked) : undefined
    if (!e) { reply.status(404).send(NO_SERVER); return null }
    return e
  }
  /** A pick whose fleet is read (memoised): the connection, its fleet and settings, or the answer already sent. */
  const picked = async (req: any, reply: any, fresher = false): Promise<{ e: ServerEntry; fleet: Fleet } | null> => {
    const e = await pick(req, reply)
    if (!e || e === 'none') return null
    const res = await (fresher ? fresh(e) : cached(e))
    if (!res.ok) { reply.status(409).send({ success: false, code: `mesh_${res.problem.id}`, error: res.problem.message }); return null }
    return { e, fleet: res.fleet }
  }
  /** The connection of an entry, or null when it cannot be used (answers 409). */
  const connOf = (e: ServerEntry, reply: any): FleetConn | null => {
    const c = connection(e.settings)
    if ('fixes' in c) { reply.status(409).send({ success: false, code: `mesh_${c.id}`, error: c.message }); return null }
    return c
  }
  const last = new Map<string, { ok: boolean; problem?: { id: string; message: string } }>()

  /** Every server's devices and groups, each tagged with its server: GET /devices, and the plug-in's page reading for the assistant. */
  const readAll = async () => {
    const now = d.now()
    let list: ServerEntry[]
    try { list = await entriesFn() } catch { return { ok: false, at: now, problem: problemFor('not-connected', 'HyperProx is locked: sign in to unlock the vault, then MeshCentral can be read.'), servers: [], groups: [], devices: [] } }
    if (!list.length) return { ok: false, at: now, problem: problemFor('not-connected', 'Save the MeshCentral address and a login token to see your machines here.'), servers: [], groups: [], devices: [] }
    const rows = await Promise.all(list.map(async e => {
      const base = { id: e.meta.id, name: e.meta.name, origin: e.meta.origin, ...(e.meta.vmid ? { vmid: e.meta.vmid } : {}) }
      const r = await cached(e)
      if (!r.ok) {
        last.set(e.meta.id, { ok: false, problem: { id: r.problem.id, message: r.problem.message } })
        return { row: { ...base, ok: false, problem: r.problem, devices: 0, online: 0, groups: 0 }, groups: [] as any[], devices: [] as any[], at: now }
      }
      last.set(e.meta.id, { ok: true })
      let allowed: Set<string> | undefined
      try { allowed = (await withAllowlist(e, r.fleet)).allowed } catch { allowed = undefined }
      const v = withPrivacyView(r.fleet, allowed)
      const tag = { server: e.meta.id, serverName: e.meta.name }
      return {
        row: { ...base, ok: true, devices: v.devices.length, online: v.devices.filter(x => x.online).length, groups: v.groups.length },
        groups: v.groups.map(g => ({ ...g, ...tag })), devices: v.devices.map(x => ({ ...x, ...tag })), at: r.fleet.at,
      }
    }))
    const anyOk = rows.some(x => x.row.ok)
    const firstProblem = rows.find(x => !x.row.ok)?.row as { problem?: MeshProblem } | undefined
    return {
      ok: anyOk,
      at: anyOk ? Math.max(...rows.filter(x => x.row.ok).map(x => x.at)) : now,
      ...(anyOk ? {} : { problem: firstProblem?.problem }),
      servers: rows.map(x => x.row),
      groups: rows.flatMap(x => x.groups),
      devices: rows.flatMap(x => x.devices),
    }
  }
  if (!Object.keys(over).length) fleetReading = readAll

  return async fastify => {
    fastify.get('/devices', async () => ({ success: true, data: await readAll() }))

    fastify.get('/groups', async (req, reply) => {
      const r = req as any
      if (!(await gate(reply))) return reply
      const refused = accountAdminOnly(r)
      if (refused) return reply.status(403).send(refused)
      const p = await picked(req, reply, true)
      if (!p) return reply
      const { allowed } = await withAllowlist(p.e, p.fleet, { ...auditBy(r.session.email), via: 'settings' })
      return { success: true, data: { server: p.e.meta.id, groups: p.fleet.groups.map(g => ({ id: g.id, name: g.name, total: g.total, allowed: allowed.has(g.id), auto: createdByHyperProx(g) })) } }
    })

    fastify.post<{ Body: { groupIds?: unknown; serverId?: unknown } }>('/groups/allowed', async (req, reply) => {
      const r = req as any
      if (!(await gate(reply))) return reply
      const refused = accountAdminOnly(r)
      if (refused) return reply.status(403).send(refused)
      const raw = req.body?.groupIds
      if (!Array.isArray(raw) || raw.length > 1000 || !raw.every(x => typeof x === 'string')) return reply.status(400).send({ success: false, code: 'bad_groups', error: 'Send the ticked group ids as a list.' })
      const p = await picked(req, reply, true)
      if (!p) return reply
      const res = { fleet: p.fleet }
      const known = new Map(res.fleet.groups.map(g => [g.id, g.name]))
      const ids = [...new Set(raw as string[])].filter(id => known.has(id))
      const { allowed: before } = await withAllowlist(p.e, res.fleet, { ...auditBy(r.session.email), via: 'settings' })
      const added = ids.filter(id => !before.has(id)), removed = [...before].filter(id => known.has(id) && !ids.includes(id) && !createdByHyperProx({ id, creator: res.fleet.groups.find(g => g.id === id)?.creator ?? null }))
      if (!(await d.account.confirm(req, reply, `Let HyperProx open machines in ${ids.length} device group${ids.length === 1 ? '' : 's'} of ${p.e.meta.name} (${added.length} added, ${removed.length} removed)`))) return reply
      await saveAllowlist(ids, p.e.meta.id)
      memos.delete(p.e.meta.id)
      await d.audit('meshcentral.groups.allowed', { ...auditBy(r.session.email), server: p.e.meta.name, added: added.map(id => known.get(id)), removed: removed.map(id => known.get(id)), total: ids.length })
      return { success: true, data: { allowed: ids.length } }
    })

    fastify.post<{ Body: { deviceId?: unknown; view?: unknown; serverId?: unknown } }>('/devices/link', async (req, reply) => {
      const r = req as any
      if (!(await gate(reply))) return reply
      if (r.apiToken) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot open a machine.' })
      if (!r.session || !hasRole(r.session.role ?? 'viewer', 'operator')) return reply.status(403).send({ success: false, code: 'forbidden', error: 'Opening a machine\'s terminal or files needs the operator role.' })
      const view = req.body?.view === 'terminal' || req.body?.view === 'files' ? req.body.view : null
      if (!view) return reply.status(400).send({ success: false, code: 'bad_view', error: 'Say terminal or files.' })
      const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : ''
      const p = await picked(req, reply)
      if (!p) return reply
      const dev = p.fleet.devices.find(x => x.id === deviceId)
      if (!dev) return reply.status(404).send({ success: false, code: 'no_device', error: 'MeshCentral does not list that machine for HyperProx’s login.' })
      const { allowed: ok } = await withAllowlist(p.e, p.fleet)
      if (!ok.has(dev.groupId)) return reply.status(403).send({ success: false, code: 'group_not_allowed', error: GROUP_REFUSAL })
      if (view === 'terminal' ? !dev.terminal : !dev.files) {
        return reply.status(409).send({ success: false, code: 'unsupported', error: `${dev.name}’s MeshCentral agent cannot open ${view === 'terminal' ? 'a terminal' : 'its files'}.` })
      }
      const c = connOf(p.e, reply)
      if (!c) return reply
      let url: string
      try { url = meshDeviceUrl(c.url, dev.id, view) }
      catch { return reply.status(409).send({ success: false, code: 'bad_address', error: 'The saved MeshCentral address is not a valid https:// or http:// address.' }) }
      await d.audit(`meshcentral.${view}.link`, { ...auditBy(r.session.email), device: dev.name, deviceId: dev.id, server: p.e.meta.name })
      return { success: true, data: { url, server: p.e.meta.id } }
    })

    fastify.post<{ Body: { deviceId?: unknown; serverId?: unknown } }>('/desktop/open', async (req, reply) => {
      const r = req as any
      if (!(await gate(reply))) return reply
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const deviceId = typeof req.body?.deviceId === 'string' ? req.body.deviceId : ''
      const p = await picked(req, reply)
      if (!p) return reply
      const dev = p.fleet.devices.find(x => x.id === deviceId)
      if (!dev) return reply.status(404).send({ success: false, code: 'no_device', error: 'MeshCentral does not list that machine for HyperProx’s login.' })
      if (!dev.online) return reply.status(409).send({ success: false, code: 'offline', error: `${dev.name} is offline: its MeshCentral agent is not connected.` })
      const { allowed } = await withAllowlist(p.e, p.fleet)
      if (!allowed.has(dev.groupId)) return reply.status(403).send({ success: false, code: 'group_not_allowed', error: GROUP_REFUSAL })
      if (dev.desktop === 'no') return reply.status(409).send({ success: false, code: 'no_desktop', error: NO_DESKTOP })
      const s = d.sessions.create({ sid: r.session.sid, email: r.session.email }, dev.id, dev.name, p.e.meta.id)
      if (!s) return reply.status(429).send({ success: false, code: 'too_many', error: 'You have the most desktops open that HyperProx allows. Close one first.' })
      await d.audit('meshcentral.desktop.open', { ...auditBy(r.session.email), device: dev.name, deviceId: dev.id, server: p.e.meta.name, mode: 'view' })
      return { success: true, data: { id: s.id, server: p.e.meta.id, device: { id: dev.id, name: dev.name, os: dev.os }, mode: s.mode } }
    })

    fastify.post<{ Params: { id: string }; Body: { mode?: unknown } }>('/desktop/:id/mode', async (req, reply) => {
      const r = req as any
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const mode = req.body?.mode === 'control' ? 'control' : req.body?.mode === 'view' ? 'view' : null
      if (!mode) return reply.status(400).send({ success: false, error: 'mode must be control or view.' })
      const s = d.sessions.setMode(req.params.id, r.session.sid, mode)
      if (!s) return reply.status(404).send({ success: false, code: 'no_session', error: 'That desktop session has ended.' })
      await d.audit(mode === 'control' ? 'meshcentral.desktop.control' : 'meshcentral.desktop.view', { ...auditBy(r.session.email), device: s.device, deviceId: s.deviceId })
      return { success: true, data: { mode: s.mode } }
    })

    fastify.post<{ Params: { id: string } }>('/desktop/:id/close', async (req, reply) => {
      const r = req as any
      if (!r.session || r.apiToken) return reply.status(403).send({ success: false, error: 'Not allowed.' })
      const s = d.sessions.get(req.params.id, r.session.sid)
      if (s) d.sessions.end(s.id, 'closed in the Deck')
      return { success: true }
    })

    const installs = d.installs ?? new InstallJobs({
      readFleet: async server => {
        const e = (await entriesFn().catch(() => [] as ServerEntry[])).find(x => x.meta.id === server)
        if (!e) throw new InstallRefusal('no_server', NO_SERVER.error, 404)
        const c = connection(e.settings)
        if ('fixes' in c) throw new InstallRefusal(`mesh_${c.id}`, c.message)
        try { return await d.read(c) } catch (err) { throw new InstallRefusal('mesh_unreachable', err instanceof FleetError ? err.message : 'MeshCentral did not answer as expected.', 502) }
      },
      resolve: d.resolve,
      conn: async server => {
        const e = (await entriesFn().catch(() => [] as ServerEntry[])).find(x => x.meta.id === server)
        if (!e) throw new InstallRefusal('no_server', NO_SERVER.error, 404)
        const c = connection(e.settings)
        if ('fixes' in c) throw new InstallRefusal(`mesh_${c.id}`, c.message)
        return { url: c.url, insecureTLS: c.insecureTLS, pinned: !!c.fingerprint }
      },
      audit: d.audit,
      now: d.now,
      sleep: ms => new Promise(r => setTimeout(r, ms)),
    })

    fastify.post<{ Body: { deviceId?: unknown; ask?: unknown; notice?: unknown; serverId?: unknown } }>('/devices/privacy', async (req, reply) => {
      const r = req as any
      const refused = adminOnly(r)
      if (refused) return reply.status(403).send(refused)
      const { deviceId, ask, notice } = req.body ?? {}
      if (typeof deviceId !== 'string' || !isBool(ask) || !isBool(notice)) return reply.status(400).send({ success: false, error: 'deviceId, ask and notice are required.' })
      const e = await pick(req, reply)
      if (!e || e === 'none') return reply
      const c = connOf(e, reply)
      if (!c) return reply
      const res = await fresh(e)
      if (!res.ok) return reply.status(409).send({ success: false, code: `mesh_${res.problem.id}`, error: res.problem.message })
      const dev = res.fleet.devices.find(x => x.id === deviceId)
      if (!dev) return reply.status(404).send({ success: false, code: 'no_device', error: 'MeshCentral does not list that machine for HyperProx’s login.' })
      const flags = withPrivacy(dev.consent, { ask, notice })
      let answer: Record<string, any>
      try { answer = await d.request(c, { action: 'changedevice', nodeid: dev.id, consent: flags }) }
      catch (err) { return reply.status(502).send({ success: false, code: 'mesh_unreachable', error: err instanceof MeshCommandError ? err.message : 'MeshCentral did not answer as expected.' }) }
      const no = refusal(answer)
      if (no) return reply.status(403).send({ success: false, code: 'mesh_denied', error: privacyRefusalText(no) })
      memos.delete(e.meta.id)
      await d.audit('meshcentral.privacy', { ...auditBy(r.session.email), device: dev.name, deviceId: dev.id, server: e.meta.name, ask, notice })
      const group = res.fleet.groups.find(g => g.id === dev.groupId)
      return { success: true, data: { privacy: devicePrivacy(flags, group?.consent ?? 0) } }
    })

    fastify.get('/install/targets', async (req, reply) => {
      const refused = operatorOnly(req as any)
      if (refused) return reply.status(403).send(refused)
      return { success: true, data: await d.targets() }
    })

    fastify.post<{ Body: { groupId?: unknown; target?: unknown; serverId?: unknown } }>('/install', async (req, reply) => {
      const r = req as any
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const { groupId, target } = req.body ?? {}
      if (typeof groupId !== 'string' || !MESH_GROUP_ID.test(groupId) || typeof target !== 'string' || target.length > 120) {
        return reply.status(400).send({ success: false, error: 'Pick a device group and a machine.' })
      }
      const e = await pick(req, reply)
      if (!e || e === 'none') return reply
      try {
        const { owner: _o, ...job } = await installs.start({ owner: r.session.sid, by: auditBy(r.session.email), groupId, target, server: e.meta.id })
        return { success: true, data: job }
      } catch (err) {
        if (err instanceof InstallRefusal) return reply.status(err.status).send({ success: false, code: err.code, error: err.message })
        return reply.status(502).send({ success: false, code: 'failed', error: 'HyperProx could not start the install.' })
      }
    })

    fastify.get<{ Params: { id: string } }>('/install/jobs/:id', async (req, reply) => {
      const r = req as any
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const job = installs.get(req.params.id, r.session.sid)
      if (!job) return reply.status(404).send({ success: false, code: 'no_job', error: 'That install is not known (it may have finished over an hour ago).' })
      const { owner: _o, ...view } = job
      return { success: true, data: view }
    })

    fastify.post<{ Body: { groupId?: unknown; hours?: unknown; serverId?: unknown } }>('/install/link', async (req, reply) => {
      const r = req as any
      const refused = operatorOnly(r)
      if (refused) return reply.status(403).send(refused)
      const groupId = req.body?.groupId
      const h = req.body?.hours === undefined ? LINK_HOURS.default : Number(req.body.hours)
      if (typeof groupId !== 'string' || !MESH_GROUP_ID.test(groupId)) return reply.status(400).send({ success: false, error: 'Pick a device group.' })
      if (!Number.isInteger(h) || h < LINK_HOURS.min || h > LINK_HOURS.max) return reply.status(400).send({ success: false, error: `A link lasts ${LINK_HOURS.min} to ${LINK_HOURS.max} hours.` })
      const e = await pick(req, reply)
      if (!e || e === 'none') return reply
      const c = connOf(e, reply)
      if (!c) return reply
      const res = await fresh(e)
      if (!res.ok) return reply.status(409).send({ success: false, code: `mesh_${res.problem.id}`, error: res.problem.message })
      const group = res.fleet.groups.find(g => g.id === groupId)
      if (!group) return reply.status(404).send({ success: false, code: 'no_group', error: 'MeshCentral does not show that device group to HyperProx’s login.' })
      let answer: Record<string, any>
      // flags 2: the background agent (a service), which is what a remote desktop needs; not the on-demand Assistant.
      try { answer = await d.request(c, { action: 'createInviteLink', meshid: groupId, expire: h, flags: 2 }) }
      catch (err) { return reply.status(502).send({ success: false, code: 'mesh_unreachable', error: err instanceof MeshCommandError ? err.message : 'MeshCentral did not answer as expected.' }) }
      const no = refusal(answer)
      const cookie = typeof answer.cookie === 'string' && INVITE_COOKIE.test(answer.cookie) ? answer.cookie : null
      if (no || !cookie) return reply.status(502).send({ success: false, code: 'mesh_refused', error: `MeshCentral did not make an install link${no ? ` (${no})` : ''}.` })
      // Built on the address the owner saved, not the one MeshCentral would name (it may name its internal port).
      const url = `${installBase(c.url)}/agentinvite?c=${encodeURIComponent(cookie)}`
      await d.audit('meshcentral.install.link', { ...auditBy(r.session.email), group: group.name, hours: h, server: e.meta.name })
      return { success: true, data: { url, group: group.name, expires: d.now() + h * 3600_000 } }
    })

    fastify.get<{ Querystring: { serverId?: unknown; groupId?: unknown; hours?: unknown } }>('/install-commands', async (req, reply) => {
      const r = req as any
      const refused = installerOnly(r)
      if (refused) return reply.status(403).send(refused)
      const { groupId, hours } = req.query ?? {}
      if (groupId !== undefined && (typeof groupId !== 'string' || !MESH_GROUP_ID.test(groupId))) return reply.status(400).send({ success: false, code: 'bad_group', error: 'Pick a device group.' })
      const h = hours === undefined || hours === '' ? LINK_HOURS.default : Number(hours)
      if (!Number.isInteger(h) || h < LINK_HOURS.min || h > LINK_HOURS.max) return reply.status(400).send({ success: false, code: 'bad_hours', error: `An invite link lasts ${LINK_HOURS.min} to ${LINK_HOURS.max} hours.` })
      const e = await pick(req, reply)
      if (!e || e === 'none') return reply
      const server = { id: e.meta.id, name: e.meta.name }
      const address = (e.settings.public_url ?? '').split(/[\s,]+/).filter(Boolean)[0]
      const fix = { id: 'address', label: 'Set the address' }
      if (!address) return reply.status(409).send({ success: false, code: 'no_address', error: `${server.name} has no public address saved, so a machine has nowhere to install from. Set its address.`, fix, server })
      let base: string
      try { base = installBase(address) } catch (err) { return reply.status(409).send({ success: false, code: 'bad_address', error: `${(err as Error).message} Set the address again.`, fix, server }) }
      const c = connOf(e, reply)
      if (!c) return reply
      const res = await cached(e)
      if (!res.ok) return reply.status(409).send({ success: false, code: `mesh_${res.problem.id}`, error: res.problem.message })
      const groups = res.fleet.groups.map(g => ({ id: g.id, name: g.name }))
      const reachable = reachableFromAnywhere(base)
      const warning = !/^https:/i.test(base)
        ? 'This address is plain http://, so the installer would travel unencrypted. Set an https:// address.'
        : c.fingerprint || c.insecureTLS
          ? `Only HyperProx trusts ${server.name}'s certificate, so a machine's curl, wget or PowerShell will refuse it. Give MeshCentral a trusted certificate (or a public address that has one).`
          : null
      const view = { server, address: base, reachable, warning, groups }
      if (groupId === undefined) return { success: true, data: view }
      const group = res.fleet.groups.find(g => g.id === groupId)
      if (!group) return reply.status(404).send({ success: false, code: 'no_group', error: 'MeshCentral does not show that device group to HyperProx’s login. Pick another group, or give the login access to it in MeshCentral.' })
      const commands = installCommands(base, group.id)
      // The invite: MeshCentral's own expiring link (flags 2, the background agent a remote desktop needs). Without it, the
      // group's download addresses are offered instead, and they do not expire.
      let invite: { url: string; hours: number; expires: number } | null = null
      let reason: string | null = null
      try {
        const answer = await d.request(c, { action: 'createInviteLink', meshid: group.id, expire: h, flags: 2 })
        const no = refusal(answer)
        const cookie = typeof answer.cookie === 'string' && INVITE_COOKIE.test(answer.cookie) ? answer.cookie : null
        if (no) reason = `MeshCentral refused to make an invite link (${no}). HyperProx's login needs "Edit device group" or "Manage devices" on this group.`
        else if (!cookie) reason = 'This MeshCentral did not make an invite link.'
        else invite = { url: `${base}/agentinvite?c=${encodeURIComponent(cookie)}`, hours: h, expires: d.now() + h * 3600_000 }
      } catch (err) {
        reason = `This MeshCentral did not make an invite link${err instanceof MeshCommandError ? ` (${err.message})` : ''}.`
      }
      await d.audit('meshcentral.install.commands', { ...auditBy(r.session.email), server: server.name, group: group.name, invite: invite ? h : 'unavailable' })
      return {
        success: true,
        data: {
          ...view,
          group: { id: group.id, name: group.name },
          sentence: `Running this on a computer adds it to the ${group.name} group on ${server.name}.`,
          commands: { linux: commands.linux, windows: commands.windows, mac: commands.mac },
          invite,
          fallback: invite ? null : { reason, windows: commands.windowsDownload, mac: commands.macDownload, note: 'These download addresses do not expire: anyone who has one can add a machine to this group.' },
        },
      }
    })

    fastify.post<{ Body: { serverId?: unknown; groupId?: unknown; kind?: unknown } }>('/install-commands/copied', async (req, reply) => {
      const r = req as any
      const refused = installerOnly(r)
      if (refused) return reply.status(403).send(refused)
      const { groupId, kind } = req.body ?? {}
      if (typeof groupId !== 'string' || !MESH_GROUP_ID.test(groupId) || !COMMAND_KINDS.includes(kind as CommandKind)) {
        return reply.status(400).send({ success: false, code: 'bad_request', error: 'Say which group and which command (linux, windows, mac or invite).' })
      }
      const p = await picked(req, reply)
      if (!p) return reply
      const group = p.fleet.groups.find(g => g.id === groupId)
      if (!group) return reply.status(404).send({ success: false, code: 'no_group', error: 'MeshCentral does not show that device group to HyperProx’s login.' })
      await d.audit('meshcentral.install.copied', { ...auditBy(r.session.email), server: p.e.meta.name, group: group.name, kind })
      return { success: true }
    })

    fastify.post<{ Body: { serverId?: unknown } }>('/test', async (req, reply) => {
      const r = req as any
      if (r.apiToken) return reply.status(403).send({ success: false, code: 'token_forbidden', error: 'An API token cannot do this.' })
      if (!hasRole(r.session?.role ?? 'viewer', 'operator')) return reply.status(403).send({ success: false, code: 'forbidden', error: 'This needs the operator role.' })
      const e = await pick(req, reply, true)
      if (e === null) return reply
      if (e === 'none') return { success: true, data: { ok: false, at: d.now(), problem: problemFor('not-connected', 'Save the MeshCentral address and a login token to see your machines here.') } }
      const res = await fresh(e)
      await d.audit('meshcentral.test', { ...auditBy(r.session.email), server: e.meta.name, result: res.ok ? 'ok' : res.problem.id })
      if (res.ok) await seedOnConnect(e, auditBy(r.session.email), res.fleet)
      return { success: true, data: res.ok ? { ok: true, at: res.fleet.at, devices: res.fleet.devices.length, online: res.fleet.devices.filter(x => x.online).length, groups: res.fleet.groups.length } : { ok: false, at: d.now(), problem: res.problem } }
    })

    // ---- Group and user management (lib/meshcentral/manage.ts): admin only, never an API token, reads included. Writes are
    // confirmed in the page and audited. A Catalogue server's administrator login (from the vault) is used only after a
    // confirm, every use is audited as meshcentral.manage.elevated, and it is never returned. ----
    const MANAGE_TTL_MS = 30_000
    const manageCache = new Map<string, { at: number; key: string; info: ManageInfo }>()
    const limits = { force2fa: FORCE_2FA_LIMIT }
    /** Whether HyperProx may manage this server, from MeshCentral's own userinfo (cached 30 s; `refresh` reads again). */
    const rightsOf = async (e: ServerEntry, refresh = false): Promise<ManageInfo> => {
      const key = `${e.settings.login_user ?? ''}|${e.settings.public_url ?? ''}|${e.meta.origin}|${e.meta.vmid ?? ''}`
      const hit = manageCache.get(e.meta.id)
      if (!refresh && hit && hit.key === key && d.now() - hit.at <= MANAGE_TTL_MS) return hit.info
      const c = connection(e.settings)
      if ('fixes' in c) return { available: false, via: null, reason: c.message, next: { text: `Save ${e.meta.name}'s address and login first (Edit).`, fix: 'login' }, limits }
      let siteadmin = 0
      try {
        const ctl = await d.control(c)
        try { siteadmin = Number(ctl.user?.siteadmin) || 0 } finally { ctl.close() }
      } catch (err) {
        return { available: false, via: null, reason: err instanceof MeshCommandError ? err.message : 'MeshCentral did not answer as expected.', next: { text: 'Check that the server answers, then check again.', fix: 'retest' }, limits }
      }
      const vmid = e.meta.origin === 'catalogue' ? e.meta.vmid : undefined
      const catalogueLogin = vmid && (siteadmin >>> 0) !== 0xFFFFFFFF ? (await d.adminLogin(vmid).catch(() => null))?.user ?? null : null
      const info = manageInfo({ server: e.meta.name, user: c.user, siteadmin, origin: e.meta.origin, catalogueLogin })
      manageCache.set(e.meta.id, { at: d.now(), key, info })
      return info
    }
    class ManageFail extends Error { constructor(readonly status: number, readonly code: string, message: string) { super(message) } }
    type Managed = { e: ServerEntry; info: ManageInfo; conn: FleetConn; elevated: boolean; guarded: Set<string> }
    /** The server to manage and the login to manage it with, or the answer already sent (409 manage_unavailable with the next step). */
    const manageFor = async (req: any, reply: any): Promise<Managed | null> => {
      const e = await pick(req, reply)
      if (!e || e === 'none') return null
      const info = await rightsOf(e)
      if (!info.available) { reply.status(409).send({ success: false, code: 'manage_unavailable', error: info.reason, manage: info }); return null }
      const c = connOf(e, reply)
      if (!c) return null
      const guarded = new Set([userIdOf(c.user)])
      if (info.via === 'siteadmin') return { e, info, conn: c, elevated: false, guarded }
      const login = e.meta.vmid ? await d.adminLogin(e.meta.vmid).catch(() => null) : null
      if (!login) {
        manageCache.delete(e.meta.id)
        const again = await rightsOf(e, true)
        reply.status(409).send({ success: false, code: 'manage_unavailable', error: again.reason, manage: again })
        return null
      }
      guarded.add(userIdOf(login.user))
      return { e, info, conn: { ...c, user: login.user, pass: login.pass }, elevated: true, guarded }
    }
    /**
     * Confirm (every write; a read only when it uses the administrator login), record the administrator login's use, then
     * run on one control channel. Null when the answer was already sent.
     */
    const runManaged = async <T>(req: any, reply: any, m: Managed, a: { action: string; summary: string | null }, fn: (ctl: MeshControl) => Promise<T>): Promise<T | null> => {
      const elevatedText = `HyperProx signs in to ${m.e.meta.name} as its administrator "${m.conn.user}" (the login the Catalogue kept in the vault) to do this.`
      const summary = a.summary === null ? (m.elevated ? `Read the users and device groups of ${m.e.meta.name}. ${elevatedText}` : null) : m.elevated ? `${a.summary}. ${elevatedText}` : a.summary
      if (summary && !(await d.account.confirm(req, reply, summary))) return null
      if (m.elevated) await d.audit('meshcentral.manage.elevated', { ...auditBy(req.session.email), server: m.e.meta.name, account: m.conn.user, action: a.action })
      let ctl: MeshControl
      try { ctl = await d.control(m.conn) } catch (err) {
        reply.status(502).send({ success: false, code: 'mesh_unreachable', error: err instanceof MeshCommandError ? err.message : 'MeshCentral did not answer as expected.' })
        return null
      }
      try { return await fn(ctl) } catch (err) {
        if (err instanceof ManageFail) reply.status(err.status).send({ success: false, code: err.code, error: err.message })
        else reply.status(502).send({ success: false, code: 'mesh_unreachable', error: err instanceof MeshCommandError ? err.message : 'MeshCentral did not answer as expected.' })
        return null
      } finally { ctl.close() }
    }
    const readList = async (ctl: MeshControl, action: 'users' | 'meshes'): Promise<any[]> => {
      const m = await ctl.send({ action }, { match: x => x?.action === action && (Array.isArray(x[action]) || x.result !== undefined) })
      if (!m || !Array.isArray(m[action])) throw new ManageFail(502, 'mesh_refused', `MeshCentral would not list its ${action === 'users' ? 'users' : 'device groups'}${m?.result ? ` (${String(m.result).slice(0, 120)})` : ''}.`)
      return m[action]
    }
    const findUser = async (ctl: MeshControl, id: string) => (await readList(ctl, 'users')).find(u => typeof u?._id === 'string' && u._id.toLowerCase() === id.toLowerCase()) ?? null
    const findGroup = async (ctl: MeshControl, id: string) => (await readList(ctl, 'meshes')).find(g => g?._id === id && !g.deleted) ?? null
    /**
     * A write MeshCentral may answer, or not (some refusals and some successes send nothing). A refusal is 409; no answer
     * is checked by reading again (`landed`), and only a change that does not show is a failure.
     */
    const write = async (ctl: MeshControl, command: Record<string, unknown>, what: string, landed: () => Promise<boolean>, match?: (m: Record<string, any>) => boolean): Promise<{ reply: Record<string, any> | null }> => {
      const answer = await ctl.send(command, { quiet: true, timeoutMs: 10_000, ...(match ? { match } : {}) })
      if (answer && answer.action === command.action) {
        // addmeshuser words its result per user ("Added user x"): its success / failed counts decide, in the route.
        if (answer.success !== undefined || answer.failed !== undefined) return { reply: answer }
        const no = refusal(answer)
        if (no) throw new ManageFail(409, 'mesh_refused', `MeshCentral refused to ${what} (${no}).`)
        return { reply: answer }
      }
      if (!(await landed())) throw new ManageFail(502, 'mesh_unconfirmed', `MeshCentral did not say it would ${what}, and the change does not show. Read again, then try again.`)
      return { reply: answer }
    }
    const done = (m: Managed) => { memos.delete(m.e.meta.id) }
    const str = (v: unknown) => typeof v === 'string' ? v : ''
    const badRequest = (reply: any, error: string) => reply.status(400).send({ success: false, code: 'bad_request', error })
    const refuseGuarded = (reply: any, m: Managed, id: string) => {
      if (!m.guarded.has(id.toLowerCase())) return false
      reply.status(409).send({ success: false, code: 'protected_account', error: `HyperProx signs in to ${m.e.meta.name} with that account, so it is not changed from here. Change it in MeshCentral itself.` })
      return true
    }

    fastify.get<{ Querystring: { serverId?: unknown; fresh?: unknown } }>('/manage', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const e = await pick(req, reply)
      if (!e || e === 'none') return reply
      const manage = await rightsOf(e, req.query?.fresh === '1')
      return { success: true, data: { server: { id: e.meta.id, name: e.meta.name, origin: e.meta.origin }, manage, presets: RIGHTS_PRESETS } }
    })

    fastify.get<{ Querystring: { serverId?: unknown } }>('/manage/overview', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const m = await manageFor(req, reply)
      if (!m) return reply
      const out = await runManaged(req, reply, m, { action: 'read', summary: null }, async ctl => {
        const meshes = await readList(ctl, 'meshes'), users = await readList(ctl, 'users')
        return { groups: shapeGroups(meshes, m.guarded), users: shapeUsers(users, m.guarded) }
      })
      if (!out) return reply
      return { success: true, data: { server: { id: m.e.meta.id, name: m.e.meta.name, origin: m.e.meta.origin }, manage: m.info, presets: RIGHTS_PRESETS, ...out } }
    })

    fastify.post<{ Body: { serverId?: unknown; name?: unknown; desc?: unknown } }>('/manage/groups', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const name = cleanGroupName(req.body?.name)
      if (!name) return badRequest(reply, 'Give the device group a name (up to 64 characters).')
      const desc = str(req.body?.desc).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 1024)
      const m = await manageFor(req, reply)
      if (!m) return reply
      const out = await runManaged(req, reply, m, { action: 'group.create', summary: `Create the device group "${name}" on ${m.e.meta.name}` }, async ctl => {
        const { reply: a } = await write(ctl, { action: 'createmesh', meshname: name, meshtype: 2, ...(desc ? { desc } : {}) }, `create the group "${name}"`,
          async () => (await readList(ctl, 'meshes')).some(g => g?.name === name && !g.deleted))
        return { id: typeof a?.meshid === 'string' ? a.meshid : null }
      })
      if (!out) return reply
      done(m)
      await d.audit('meshcentral.manage.group.create', { ...auditBy(r.session.email), server: m.e.meta.name, group: name, elevated: m.elevated })
      return { success: true, data: { id: out.id, name } }
    })

    fastify.post<{ Body: { serverId?: unknown; groupId?: unknown; name?: unknown } }>('/manage/groups/rename', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const groupId = str(req.body?.groupId), name = cleanGroupName(req.body?.name)
      if (!MESH_GROUP.test(groupId)) return badRequest(reply, 'Pick a device group.')
      if (!name) return badRequest(reply, 'Give the device group a name (up to 64 characters).')
      const m = await manageFor(req, reply)
      if (!m) return reply
      let old = ''
      const out = await runManaged(req, reply, m, { action: 'group.rename', summary: `Rename a device group on ${m.e.meta.name} to "${name}"` }, async ctl => {
        const g = await findGroup(ctl, groupId)
        if (!g) throw new ManageFail(404, 'no_group', 'MeshCentral does not show that device group. Read again.')
        old = String(g.name ?? '')
        await write(ctl, { action: 'editmesh', meshid: groupId, meshname: name }, `rename "${old}"`, async () => (await findGroup(ctl, groupId))?.name === name)
        return true
      })
      if (!out) return reply
      done(m)
      await d.audit('meshcentral.manage.group.rename', { ...auditBy(r.session.email), server: m.e.meta.name, group: old, to: name, elevated: m.elevated })
      return { success: true, data: { id: groupId, name } }
    })

    fastify.post<{ Body: { serverId?: unknown; groupId?: unknown } }>('/manage/groups/delete', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const groupId = str(req.body?.groupId)
      if (!MESH_GROUP.test(groupId)) return badRequest(reply, 'Pick a device group.')
      const m = await manageFor(req, reply)
      if (!m) return reply
      let old = ''
      const out = await runManaged(req, reply, m, { action: 'group.delete', summary: `Delete a device group on ${m.e.meta.name}, and remove every machine in it from MeshCentral (their agents stop connecting)` }, async ctl => {
        const g = await findGroup(ctl, groupId)
        if (!g) throw new ManageFail(404, 'no_group', 'MeshCentral does not show that device group. Read again.')
        old = String(g.name ?? '')
        await write(ctl, { action: 'deletemesh', meshid: groupId }, `delete "${old}"`, async () => !(await findGroup(ctl, groupId)))
        return true
      })
      if (!out) return reply
      done(m)
      await d.audit('meshcentral.manage.group.delete', { ...auditBy(r.session.email), server: m.e.meta.name, group: old, elevated: m.elevated })
      return { success: true }
    })

    fastify.post<{ Body: { serverId?: unknown; username?: unknown; email?: unknown } }>('/manage/users', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const username = str(req.body?.username).trim()
      if (!USER_NAME.test(username)) return badRequest(reply, 'A user name is letters, digits and . _ @ - (up to 64), starting with a letter or digit.')
      const email = str(req.body?.email).trim()
      if (email && (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))) return badRequest(reply, 'That email address does not look right. Leave it blank or fix it.')
      const m = await manageFor(req, reply)
      if (!m) return reply
      const id = userIdOf(username)
      const password = newPassword()
      const out = await runManaged(req, reply, m, { action: 'user.add', summary: `Add the MeshCentral user "${username}" on ${m.e.meta.name} with a password HyperProx makes (kept in the vault, shown to you once)` }, async ctl => {
        if (await findUser(ctl, id)) throw new ManageFail(409, 'user_exists', `${m.e.meta.name} already has a user "${username}". Reset that user's password instead.`)
        // Kept before MeshCentral has it: a password that exists only on the server is a lockout.
        try { await d.store.saveUserPassword(m.e.meta.id, username, password) } catch { throw new ManageFail(503, 'vault', 'HyperProx could not keep the new password in the vault, so it did not add the user. Sign in to unlock the vault and try again.') }
        await write(ctl, { action: 'adduser', username, pass: password, ...(email ? { email } : {}) }, `add "${username}"`, async () => !!(await findUser(ctl, id)))
        return true
      })
      if (!out) return reply
      await d.audit('meshcentral.manage.user.add', { ...auditBy(r.session.email), server: m.e.meta.name, user: username, elevated: m.elevated })
      return { success: true, data: { user: { id, name: username }, password, shownOnce: true } }
    })

    fastify.post<{ Body: { serverId?: unknown; userId?: unknown } }>('/manage/users/remove', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const userId = str(req.body?.userId)
      if (!USER_ID.test(userId)) return badRequest(reply, 'Pick a user.')
      const m = await manageFor(req, reply)
      if (!m) return reply
      if (refuseGuarded(reply, m, userId)) return reply
      let name = ''
      const out = await runManaged(req, reply, m, { action: 'user.remove', summary: `Remove the MeshCentral user ${userId.split('/')[2]} from ${m.e.meta.name}: they can no longer sign in there` }, async ctl => {
        const u = await findUser(ctl, userId)
        if (!u) throw new ManageFail(404, 'no_user', 'MeshCentral does not list that user. Read again.')
        name = String(u.name ?? userId.split('/')[2])
        await write(ctl, { action: 'deleteuser', userid: u._id }, `remove "${name}"`, async () => !(await findUser(ctl, userId)))
        return true
      })
      if (!out) return reply
      done(m)
      await d.audit('meshcentral.manage.user.remove', { ...auditBy(r.session.email), server: m.e.meta.name, user: name, elevated: m.elevated })
      return { success: true }
    })

    /**
     * changeuserpass: MeshCentral sends no reply on success (and nothing on most refusals). The accountchange event for the
     * user ends the wait early; otherwise the user is read again: a newer passchange (password) or no 2FA left (2FA) is
     * success. A server that keeps no passchange cannot be checked, so a send without an error counts, and says so.
     */
    const changePass = async (ctl: MeshControl, u: Record<string, any>, pass: string, removeMultiFactor: boolean, mustChange: boolean): Promise<{ verified: boolean }> => {
      const since = Math.floor(d.now() / 1000) - 5
      const before = Number(u.passchange) || 0
      const event = await ctl.send(
        { action: 'changeuserpass', userid: u._id, pass, removeMultiFactor, ...(mustChange ? { resetNextLogin: true } : {}) },
        // event.userid is whoever made the change (HyperProx's login); the changed user is event.account._id (MeshCentral 1.3.2).
        { quiet: true, timeoutMs: 6_000, match: x => x?.action === 'event' && x.event?.action === 'accountchange' && String(x.event?.account?._id ?? '').toLowerCase() === String(u._id).toLowerCase() },
      )
      if (event?.action === 'changeuserpass') { const no = refusal(event); if (no) throw new ManageFail(409, 'mesh_refused', `MeshCentral refused (${no}).`) }
      const after = await findUser(ctl, u._id)
      if (!after) throw new ManageFail(404, 'no_user', 'MeshCentral no longer lists that user. Read again.')
      if (removeMultiFactor && !pass) {
        if (twoFactorOf(after)) throw new ManageFail(502, 'mesh_unconfirmed', 'MeshCentral did not remove the two-factor sign-in: it still shows. HyperProx\'s login may lack the right to change this user (MeshCentral refuses without a reply). Read again, then try again.')
        return { verified: true }
      }
      const changed = Number(after.passchange) || 0
      if (changed && changed > before && changed >= since) return { verified: true }
      if (event?.action === 'event') return { verified: true }
      if (!changed && !before) return { verified: false }
      throw new ManageFail(502, 'mesh_unconfirmed', 'MeshCentral did not take the new password (it sends no reply, and the user\'s password date did not change). The server\'s password rules may refuse it, or the login may lack the right. The password kept in the vault is not in use.')
    }

    fastify.post<{ Body: { serverId?: unknown; userId?: unknown; mustChange?: unknown } }>('/manage/users/password', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const userId = str(req.body?.userId)
      if (!USER_ID.test(userId)) return badRequest(reply, 'Pick a user.')
      const mustChange = req.body?.mustChange === true
      const m = await manageFor(req, reply)
      if (!m) return reply
      if (refuseGuarded(reply, m, userId)) return reply
      const short = userId.split('/')[2]
      const password = newPassword()
      const out = await runManaged(req, reply, m, { action: 'user.password', summary: `Give the MeshCentral user ${short} on ${m.e.meta.name} a new password HyperProx makes (kept in the vault, shown to you once)${mustChange ? '; they must change it at their next sign-in' : ''}` }, async ctl => {
        const u = await findUser(ctl, userId)
        if (!u) throw new ManageFail(404, 'no_user', 'MeshCentral does not list that user. Read again.')
        if (!USER_NAME.test(short)) throw new ManageFail(409, 'bad_user', 'HyperProx cannot keep a password for that user name. Reset it in MeshCentral itself.')
        try { await d.store.saveUserPassword(m.e.meta.id, short, password) } catch { throw new ManageFail(503, 'vault', 'HyperProx could not keep the new password in the vault, so it did not change it. Sign in to unlock the vault and try again.') }
        return changePass(ctl, u, password, false, mustChange)
      })
      if (!out) return reply
      await d.audit('meshcentral.manage.user.password', { ...auditBy(r.session.email), server: m.e.meta.name, user: short, mustChange, verified: out.verified, elevated: m.elevated })
      return {
        success: true,
        data: {
          user: { id: userId, name: short }, password, shownOnce: true, verified: out.verified,
          ...(out.verified ? {} : { note: 'MeshCentral does not confirm a password change and this server keeps no date to check, so HyperProx can only say it reported no error. Try signing in as the user to be sure.' }),
        },
      }
    })

    fastify.post<{ Body: { serverId?: unknown; userId?: unknown } }>('/manage/users/2fa/remove', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const userId = str(req.body?.userId)
      if (!USER_ID.test(userId)) return badRequest(reply, 'Pick a user.')
      const m = await manageFor(req, reply)
      if (!m) return reply
      if (refuseGuarded(reply, m, userId)) return reply
      const short = userId.split('/')[2]
      const out = await runManaged(req, reply, m, { action: 'user.2fa.remove', summary: `Turn off every two-factor sign-in (authenticator app, security keys, email and SMS codes) for the MeshCentral user ${short} on ${m.e.meta.name}; their password stays` }, async ctl => {
        const u = await findUser(ctl, userId)
        if (!u) throw new ManageFail(404, 'no_user', 'MeshCentral does not list that user. Read again.')
        if (!twoFactorOf(u)) throw new ManageFail(409, 'no_2fa', `${short} has no two-factor sign-in to remove.`)
        return changePass(ctl, u, '', true, false)
      })
      if (!out) return reply
      await d.audit('meshcentral.manage.user.2fa.remove', { ...auditBy(r.session.email), server: m.e.meta.name, user: short, elevated: m.elevated })
      return { success: true }
    })

    fastify.post<{ Body: { serverId?: unknown; groupId?: unknown; userId?: unknown; preset?: unknown; rights?: unknown } }>('/manage/members', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const groupId = str(req.body?.groupId), userId = str(req.body?.userId)
      if (!MESH_GROUP.test(groupId)) return badRequest(reply, 'Pick a device group.')
      if (!USER_ID.test(userId)) return badRequest(reply, 'Pick a user.')
      const rights = rightsFrom(req.body?.preset, req.body?.rights)
      if (rights === null) return badRequest(reply, `Pick ${RIGHTS_PRESETS.map(p => `"${p.label}"`).join(', ')}, or a rights number from 1 to 4294967295.`)
      const m = await manageFor(req, reply)
      if (!m) return reply
      if (refuseGuarded(reply, m, userId)) return reply
      const preset = RIGHTS_PRESETS.find(p => p.rights === rights)
      const short = userId.split('/')[2]
      let group = ''
      const out = await runManaged(req, reply, m, { action: 'member.set', summary: `Give the MeshCentral user ${short} "${preset?.label ?? `rights ${rights}`}" in a device group on ${m.e.meta.name}` }, async ctl => {
        const g = await findGroup(ctl, groupId)
        if (!g) throw new ManageFail(404, 'no_group', 'MeshCentral does not show that device group. Read again.')
        group = String(g.name ?? '')
        if (!(await findUser(ctl, userId))) throw new ManageFail(404, 'no_user', 'MeshCentral does not list that user. Read again.')
        const landed = async () => (Number((await findGroup(ctl, groupId))?.links?.[userId]?.rights) >>> 0) === (rights >>> 0)
        const { reply: a } = await write(ctl, { action: 'addmeshuser', meshid: groupId, userid: userId, meshadmin: rights }, `give ${short} those rights in "${group}"`, landed)
        if (a && (a.success !== undefined || a.failed !== undefined)) {
          const count = (v: unknown) => Array.isArray(v) ? v.length : Number(v) || 0
          if (count(a.failed) > 0 || count(a.success) === 0) throw new ManageFail(409, 'mesh_refused', `MeshCentral did not give ${short} those rights${typeof a.result === 'string' && a.result ? ` (${a.result.slice(0, 160)})` : ''}.`)
        }
        return true
      })
      if (!out) return reply
      done(m)
      await d.audit('meshcentral.manage.member.set', { ...auditBy(r.session.email), server: m.e.meta.name, group, user: short, rights, preset: preset?.id ?? 'custom', elevated: m.elevated })
      return { success: true, data: { rights, preset: preset?.id ?? 'custom' } }
    })

    fastify.post<{ Body: { serverId?: unknown; groupId?: unknown; userId?: unknown } }>('/manage/members/remove', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const groupId = str(req.body?.groupId), userId = str(req.body?.userId)
      if (!MESH_GROUP.test(groupId)) return badRequest(reply, 'Pick a device group.')
      if (!USER_ID.test(userId)) return badRequest(reply, 'Pick a user.')
      const m = await manageFor(req, reply)
      if (!m) return reply
      if (refuseGuarded(reply, m, userId)) return reply
      const short = userId.split('/')[2]
      let group = ''
      const out = await runManaged(req, reply, m, { action: 'member.remove', summary: `Take the MeshCentral user ${short} out of a device group on ${m.e.meta.name}: they lose access to its machines` }, async ctl => {
        const g = await findGroup(ctl, groupId)
        if (!g) throw new ManageFail(404, 'no_group', 'MeshCentral does not show that device group. Read again.')
        group = String(g.name ?? '')
        await write(ctl, { action: 'removemeshuser', meshid: groupId, userid: userId }, `take ${short} out of "${group}"`, async () => !(await findGroup(ctl, groupId))?.links?.[userId])
        return true
      })
      if (!out) return reply
      done(m)
      await d.audit('meshcentral.manage.member.remove', { ...auditBy(r.session.email), server: m.e.meta.name, group, user: short, elevated: m.elevated })
      return { success: true }
    })

    // ---- The servers themselves: admin only, never an API token, confirmed in the page and audited (never the password). ----
    const connectionFailure = (reply: any, e: unknown) => {
      if (e instanceof ConnectionInputError) return reply.status(e.status).send({ success: false, code: 'bad_connection', error: e.message })
      return reply.status(503).send({ success: false, error: 'HyperProx could not save that: sign in to unlock the vault and try again.' })
    }

    fastify.get('/connections', async (req, reply) => {
      const no = accountAdminOnly(req as any)
      if (no) return reply.status(403).send(no)
      let views
      try { views = await d.store.views() } catch { return reply.status(503).send({ success: false, error: LOCKED }) }
      return { success: true, data: { connections: views.map(v => ({ ...v, status: last.get(v.id) ?? null })) } }
    })

    fastify.post<{ Body: { name?: unknown; url?: unknown; user?: unknown; pass?: unknown; fingerprint?: unknown } }>('/connections', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const b = req.body ?? {}
      if (!(await d.account.confirm(req, reply, `Connect HyperProx to the MeshCentral server "${String(b.name ?? '').slice(0, 40)}" at ${String(b.url ?? '').slice(0, 100)} and keep its login in the vault`))) return reply
      try {
        const meta = await d.store.create({ name: b.name, url: b.url, user: b.user, pass: b.pass, fingerprint: b.fingerprint, origin: 'external' })
        await d.audit('meshcentral.connection.add', { ...auditBy(r.session.email), server: meta.name, id: meta.id, pinned: !!b.fingerprint })
        return { success: true, data: { id: meta.id, name: meta.name, origin: meta.origin } }
      } catch (e) { return connectionFailure(reply, e) }
    })

    fastify.put<{ Params: { id: string }; Body: { name?: unknown; url?: unknown; user?: unknown; pass?: unknown; fingerprint?: unknown } }>('/connections/:id', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const meta = await d.store.get(req.params.id).catch(() => null)
      if (!meta) return reply.status(404).send(NO_SERVER)
      const b = req.body ?? {}
      if (!(await d.account.confirm(req, reply, `Change the MeshCentral server "${meta.name}"${b.url !== undefined ? ' (its address)' : ''}${b.pass ? ' (a new login)' : ''}`))) return reply
      try {
        const next = await d.store.update(meta.id, { name: b.name, url: b.url, user: b.user, pass: b.pass, fingerprint: b.fingerprint })
        memos.delete(meta.id); last.delete(meta.id); manageCache.delete(meta.id)
        await d.audit('meshcentral.connection.edit', { ...auditBy(r.session.email), server: next.name, id: next.id, renamed: next.name !== meta.name, address: b.url !== undefined, login: !!b.pass })
        return { success: true, data: { id: next.id, name: next.name, origin: next.origin } }
      } catch (e) { return connectionFailure(reply, e) }
    })

    fastify.delete<{ Params: { id: string } }>('/connections/:id', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const meta = await d.store.get(req.params.id).catch(() => null)
      if (!meta) return reply.status(404).send(NO_SERVER)
      if (!(await d.account.confirm(req, reply, `Disconnect HyperProx from the MeshCentral server "${meta.name}" and forget its login`))) return reply
      try {
        await d.store.remove(meta.id)
        memos.delete(meta.id); last.delete(meta.id); manageCache.delete(meta.id)
        await d.audit('meshcentral.connection.remove', { ...auditBy(r.session.email), server: meta.name, id: meta.id })
        return { success: true }
      } catch (e) { return connectionFailure(reply, e) }
    })

    fastify.post<{ Body: { url?: unknown } }>('/connections/certificate', async (req, reply) => {
      const no = accountAdminOnly(req as any)
      if (no) return reply.status(403).send(no)
      let u: URL
      try { u = new URL(String(req.body?.url ?? '').trim()) } catch { return reply.status(400).send({ success: false, code: 'bad_connection', error: 'Enter the server\'s address, such as https://mesh.example.com.' }) }
      if (u.protocol !== 'https:') return reply.status(400).send({ success: false, code: 'bad_connection', error: 'A certificate can only be read from an https:// address.' })
      try {
        const c = await d.probe(u.hostname.replace(/^\[|\]$/g, ''), u.port ? Number(u.port) : 443)
        return { success: true, data: { url: u.origin, ...c } }
      } catch (e: any) { return reply.status(502).send({ success: false, code: 'unreachable', error: e?.message ?? 'Could not read a certificate from that address.' }) }
    })

    fastify.post<{ Params: { id: string }; Body: { fingerprint?: unknown } }>('/connections/:id/trust', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const meta = await d.store.get(req.params.id).catch(() => null)
      if (!meta) return reply.status(404).send(NO_SERVER)
      const fp = typeof req.body?.fingerprint === 'string' ? normaliseFingerprint(req.body.fingerprint) : null
      if (!fp) return reply.status(400).send({ success: false, code: 'bad_connection', error: 'Send the certificate\'s SHA-256 fingerprint (64 hex characters).' })
      if (!(await d.account.confirm(req, reply, `Trust only the certificate ${fp} for the MeshCentral server "${meta.name}" (HyperProx will refuse any other)`))) return reply
      try {
        await d.store.trust(meta.id, fp)
        memos.delete(meta.id); last.delete(meta.id); manageCache.delete(meta.id)
        await d.audit('meshcentral.connection.trust', { ...auditBy(r.session.email), server: meta.name, id: meta.id, fingerprint: fp })
        return { success: true, data: { fingerprint: fp } }
      } catch (e) { return connectionFailure(reply, e) }
    })

    fastify.post('/account/groups', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const vmid = vmidOf(r.body?.vmid)
      if (vmid === null) return reply.status(400).send({ success: false, error: 'That is not a guest id.' })
      let servers: MeshServer[]
      try { servers = await d.account.servers(vmid) }
      catch (e) { return reply.status(409).send({ success: false, code: e instanceof MeshAccountError ? e.code : 'not_found', error: e instanceof MeshAccountError ? e.message : NOT_FOUND }) }
      if (!servers.length) return reply.status(404).send({ success: false, code: 'not_found', error: NOT_FOUND })
      // A guest is "known" when a connection already follows it.
      const have = await d.store.list().catch(() => [] as ConnectionMeta[])
      const view = (s: MeshServer) => ({ ...serverView(s), known: have.some(c => c.vmid === s.guest.vmid) })
      if (servers.length > 1) return { success: true, data: { servers: servers.map(view), groups: [] } }
      const server = servers[0]
      let out: { code: number; output: string; timedOut?: boolean }
      try { out = await d.account.run(server, groupsScript(server.target)) }
      catch (e) { return reply.status(502).send({ success: false, error: e instanceof MeshAccountError ? e.message : `HyperProx could not run MeshCentral's tool in ${server.guest.name}.` }) }
      const err = errorOf(out.output)
      if (err) return reply.status(409).send({ success: false, code: err.code, error: err.message })
      const groups = parseGroups(out.output)
      const exists = parseExists(out.output)
      if (out.code !== 0 || out.timedOut || exists === null) return reply.status(502).send({ success: false, error: out.timedOut ? 'MeshCentral\'s tool did not finish in time.' : 'MeshCentral did not list its device groups and users.' })
      return { success: true, data: { server: view(server), servers: [view(server)], groups, exists } }
    })

    fastify.post('/account/auto', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const vmid = vmidOf(r.body?.vmid)
      if (!vmid) return reply.status(400).send({ success: false, error: 'Say which guest runs MeshCentral.' })
      // `existing` is what the page was shown; the script refuses, changing nothing, when MeshCentral says otherwise.
      const existing = r.body?.existing
      if (typeof existing !== 'boolean') return reply.status(400).send({ success: false, error: 'Look for MeshCentral again first.' })
      const asked = r.body?.mode ?? 'full'
      if (!existing && asked !== 'full' && asked !== 'limited') return reply.status(400).send({ success: false, error: 'Choose full control of all device groups or remote control of one.' })
      const groupId = r.body?.groupId
      if (!existing && asked === 'limited' && (typeof groupId !== 'string' || !MESH_GROUP_ID.test(groupId))) return reply.status(400).send({ success: false, error: 'That is not a MeshCentral device group.' })
      const plan: AccountPlan = existing ? { mode: 'kept' } : asked === 'limited' ? { mode: 'limited', groupId } : { mode: 'full' }
      const shown = typeof r.body?.groupName === 'string' && r.body.groupName.trim() ? r.body.groupName.trim().slice(0, 80) : 'the chosen device group'
      let servers: MeshServer[]
      try { servers = await d.account.servers(vmid) }
      catch (e) { return reply.status(409).send({ success: false, code: e instanceof MeshAccountError ? e.code : 'not_found', error: e instanceof MeshAccountError ? e.message : NOT_FOUND }) }
      if (servers.length !== 1) return reply.status(404).send({ success: false, code: 'not_found', error: servers.length ? 'More than one MeshCentral runs in that guest.' : NOT_FOUND })
      const server = servers[0]
      const summary = plan.mode === 'kept'
        ? `HyperProx's MeshCentral account "${ACCOUNT_USER}" already exists on ${server.guest.name}: it keeps its rights and device groups, `
          + 'HyperProx renews its password and keeps the new login in the vault. Nothing else changes.'
        : plan.mode === 'full'
          ? `HyperProx will create its own MeshCentral account "${ACCOUNT_USER}" on ${server.guest.name} with full control of the device groups `
            + 'the admin account created (not groups other MeshCentral users made, and not a site administrator), and keep its login in the vault.'
          : `HyperProx will create its own MeshCentral account "${ACCOUNT_USER}" on ${server.guest.name}, allowed only remote control of the machines `
            + `in "${shown}" (no terminal, files or admin rights), and keep its login in the vault.`
      if (!(await d.account.confirm(req, reply, summary))) return
      let out: { code: number; output: string; timedOut?: boolean }
      let script: string
      try { script = accountScript(server.target, plan) }
      catch (e) { return reply.status(409).send({ success: false, error: e instanceof MeshAccountError ? e.message : 'The account could not be set up.' }) }
      try { out = await d.account.run(server, script) }
      catch { return reply.status(502).send({ success: false, error: `HyperProx could not run MeshCentral's tool in ${server.guest.name}.` }) }
      const err = errorOf(out.output)
      const got = err ? null : parseAccount(out.output)
      const listed = got?.groups ?? parseGroups(out.output)
      const where = plan.mode === 'limited' ? { group: listed.find(g => g.id === plan.groupId)?.name ?? shown, groupId: plan.groupId }
        : plan.mode === 'full' ? { groups: listed.length } : {}
      const by = auditBy(r.session.email)
      const base = { ...by, user: ACCOUNT_USER, mode: plan.mode, ...where, server: server.guest.name, vmid }
      if (!got || out.code !== 0) {
        const why = err?.message ?? (out.timedOut ? 'MeshCentral\'s tool did not finish in time.' : 'MeshCentral\'s tool failed.')
        await d.audit('meshcentral.account.failed', { ...base, error: err?.code ?? 'failed' })
        return reply.status(502).send({ success: false, error: why })
      }
      const wrong = plan.mode === 'kept' && !got.kept ? 'MeshCentral did not report the account as kept.' : rightsProblem(got.check, plan, listed.map(g => g.id))
      if (wrong) {
        await d.audit('meshcentral.account.failed', { ...base, error: 'rights' })
        return reply.status(502).send({ success: false, error: `${wrong} Its login was not kept${plan.mode === 'kept' ? '' : '; remove the hyperprox account in MeshCentral'}.` })
      }
      // Where to reach it: the guest's own address, with the certificate it serves pinned (read inside the guest, not over the network).
      let ip: string | null = null, fingerprint: string | null = null
      try {
        const where2 = await d.account.run(server, addressScript(server.target))
        ;({ ip, fingerprint } = parseAddress(where2.output))
      } catch { /* the address is asked for below */ }
      const port = server.target.port
      const url = ip && server.target.tls ? `https://${ip}${port === 443 ? '' : `:${port}`}` : null
      try {
        const all = await d.store.all()
        // A connection that already follows this guest (its vmid, or an address on the same host) gets the new login; otherwise a new one is added.
        const same = all.find(c => c.meta.vmid === vmid)
          ?? (ip ? all.find(c => { try { return new URL((c.settings.public_url ?? '').split(/[\s,]+/)[0]).hostname === ip } catch { return false } }) : undefined)
        let meta: ConnectionMeta
        if (same) {
          meta = await d.store.update(same.meta.id, { user: ACCOUNT_USER, pass: got.pass, vmid, ...(!same.settings.tls_fingerprint && fingerprint && url && same.settings.public_url?.startsWith('https://' + ip) ? { fingerprint } : {}) })
        } else {
          if (!url) {
            // The account exists now: its login is kept in the vault for this guest, and the admin's address finishes it (POST /account/address).
            await d.store.pendingLogins().save(vmid, { name: server.guest.name || 'MeshCentral', user: ACCOUNT_USER, pass: got.pass })
            await d.audit('meshcentral.account.pending', { ...base, reason: 'no_address' })
            return reply.status(409).send({
              success: false, code: 'no_address', pending: { vmid, server: serverView(server) },
              error: `HyperProx made the account on ${server.guest.name}, but couldn't find an address to reach this server (it may be served through another proxy, or its address could not be read). `
                + 'HyperProx kept the login in the vault: enter the address you open MeshCentral on and press Connect.',
            })
          }
          const name = unique(server.guest.name || 'MeshCentral', all.map(c => c.meta.name))
          meta = await d.store.create({ name, url, user: ACCOUNT_USER, pass: got.pass, ...(fingerprint ? { fingerprint } : {}), origin: 'external', vmid })
        }
        memos.delete(meta.id)
        await d.store.pendingLogins().drop(vmid).catch(() => {})
        await d.audit('meshcentral.account.connect', { ...base, connection: meta.name, id: meta.id, pinned: !!fingerprint })
        const entry = (await d.store.all().catch(() => [] as ServerEntry[])).find(x => x.meta.id === meta.id)
        if (entry) await seedOnConnect(entry, by)
        const said = plan.mode === 'limited' ? { group: (where as { group: string }).group } : plan.mode === 'full' ? { groups: listed.length } : {}
        return { success: true, data: { user: ACCOUNT_USER, mode: plan.mode, ...said, server: serverView(server), publicUrl: true, connection: { id: meta.id, name: meta.name } } }
      } catch (e) {
        if (e instanceof ConnectionInputError) return reply.status(e.status).send({ success: false, code: 'bad_connection', error: `The account is ready, but the server could not be added: ${e.message}` })
        return reply.status(503).send({ success: false, error: 'The account is ready, but HyperProx could not keep its login: sign in to unlock the vault and press Connect automatically again.' })
      }
    })

    fastify.post('/account/address', async (req, reply) => {
      const r = req as any
      const no = accountAdminOnly(r)
      if (no) return reply.status(403).send(no)
      const vmid = vmidOf(r.body?.vmid)
      if (!vmid) return reply.status(400).send({ success: false, error: 'Say which guest runs MeshCentral.' })
      let url: string
      try { url = cleanUrl(r.body?.url) } catch (e) { return reply.status(400).send({ success: false, code: 'bad_connection', error: e instanceof ConnectionInputError ? e.message : 'Enter the address, such as https://mesh.example.com.' }) }
      const rawFp = r.body?.fingerprint
      const fp = rawFp === undefined || rawFp === null || rawFp === '' ? null : typeof rawFp === 'string' ? normaliseFingerprint(rawFp) : null
      if (rawFp && !fp) return reply.status(400).send({ success: false, code: 'bad_connection', error: 'Send the certificate\'s SHA-256 fingerprint (64 hex characters).' })
      let pending
      try { pending = await d.store.pendingLogins().get(vmid) } catch { return reply.status(503).send({ success: false, error: LOCKED }) }
      if (!pending) return reply.status(404).send({ success: false, code: 'no_pending', error: 'HyperProx holds no login waiting for an address for that guest. Press Connect automatically again.' })
      if (!(await d.account.confirm(req, reply, `Connect HyperProx to MeshCentral on ${pending.name} at ${url} with the "${pending.user}" login it made`
        + (fp ? `, trusting only the certificate ${fp} (HyperProx will refuse any other)` : '')))) return reply
      try {
        const all = await d.store.all()
        const name = unique(pending.name, all.map(c => c.meta.name))
        const meta = await d.store.create({ name, url, user: pending.user, pass: pending.pass, ...(fp ? { fingerprint: fp } : {}), origin: 'external', vmid })
        await d.store.pendingLogins().drop(vmid)
        memos.delete(meta.id)
        const by = auditBy(r.session.email)
        await d.audit('meshcentral.account.connect', { ...by, user: pending.user, server: pending.name, vmid, connection: meta.name, id: meta.id, pinned: !!fp, via: 'address' })
        const entry = (await d.store.all().catch(() => [] as ServerEntry[])).find(x => x.meta.id === meta.id)
        if (entry) await seedOnConnect(entry, by)
        return { success: true, data: { connection: { id: meta.id, name: meta.name } } }
      } catch (e) {
        if (e instanceof ConnectionInputError) return reply.status(e.status).send({ success: false, code: 'bad_connection', error: e.message })
        return reply.status(503).send({ success: false, error: LOCKED })
      }
    })
  }
}

export const meshcentralRoutes = buildMeshcentralRoutes()

/** Server -> Deck text frames on the desktop socket. Desktop data itself goes as binary, unchanged. */
export type DesktopStatus =
  | { t: 'status'; state: 'connecting' | 'ready' | 'closed'; mode?: 'view' | 'control'; detail?: string }
  | { t: 'mode'; mode: 'view' | 'control'; detail?: string }
  | { t: 'notice'; detail: string }

/**
 * /ws/desktop/connect?id=<session id>: the desktop of a session made by POST /desktop/open. Registered under /ws so
 * nginx carries the upgrade; the ordinary session cookie authenticates it, and the session id must belong to the same
 * sign-in and not have been used. What the Deck sends is filtered for the session's mode before it reaches the machine.
 */
export function buildMeshcentralDesktopWs(over: Partial<MeshRouteDeps> = {}): FastifyPluginAsync {
  const d: MeshRouteDeps = { ...realDeps(), ...over }
  const entriesFn = serverList(d, over)
  return async fastify => {
    fastify.get<{ Querystring: { id?: string } }>('/connect', { websocket: true }, async (socket, req) => {
      const r = req as any
      const say = (f: DesktopStatus) => { if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(f)) }
      const bail = (detail: string) => { say({ t: 'status', state: 'closed', detail }); socket.close() }
      // A page on another site cannot ride the session cookie into someone's desktop.
      if (!sameOrigin(req.headers)) return bail('This desktop can only be opened from HyperProx itself.')
      if (operatorOnly(r)) return bail('Remote desktop needs the operator role.')
      const s = d.sessions.claim(String(req.query.id ?? ''), r.session.sid)
      if (!s) return bail('This desktop session has expired or was already used. Open it again.')
      trackSocket(r.session, socket as any, 'desktop')
      const started = d.now()
      let relay: DesktopRelay | null = null
      let lastInput = d.now()
      let ended = false
      const finish = (why: string) => {
        if (ended) return
        ended = true
        clearInterval(idle)
        clearTimeout(cap)
        try { relay?.close() } catch { /* gone */ }
        d.sessions.end(s.id, why)
        void d.audit('meshcentral.desktop.close', { ...auditBy(s.owner.email), device: s.device, deviceId: s.deviceId, seconds: Math.round((d.now() - started) / 1000), why })
        bail(why === 'closed in the Deck' ? 'Closed.' : `The desktop session ended: ${why}.`)
      }
      s.close = why => finish(why)
      // The 4-hour limit ends the session on time, not only when something next looks at the list.
      const cap = setTimeout(() => finish('it reached the 4-hour limit'), d.sessions.timeLeft(s))
      s.onMode = mode => { lastInput = d.now(); say({ t: 'mode', mode }) }
      // Control that sits unused falls back to view, so an open pane is not a live keyboard left on someone's machine.
      const idle = setInterval(() => {
        if (s.mode === 'control' && d.now() - lastInput > CONTROL_IDLE_MS) {
          s.mode = 'view'
          void d.audit('meshcentral.desktop.view', { ...auditBy(s.owner.email), device: s.device, deviceId: s.deviceId, why: 'idle' })
          say({ t: 'mode', mode: 'view', detail: 'Control was released after 15 minutes without input.' })
        }
      }, 30_000)
      socket.on('close', () => finish('closed in the Deck'))
      socket.on('message', (data: Buffer, isBinary: boolean) => {
        if (!isBinary || !relay) return
        const buf = Buffer.isBuffer(data) ? data : Buffer.from(data as any)
        if (s.mode === 'control' && hasInput(buf)) lastInput = d.now()
        relay.send(buf, s.mode)
      })
      say({ t: 'status', state: 'connecting', mode: s.mode, detail: s.device })
      let entry: ServerEntry | undefined
      try { entry = (await entriesFn()).find(x => x.meta.id === s.server) } catch { return finish('HyperProx is locked') }
      const c = entry ? connection(entry.settings) : null
      if (!c || 'fixes' in c) return finish('MeshCentral is not connected')
      try {
        relay = await d.open(c, s.deviceId, {
          onData: data => { if (socket.readyState === socket.OPEN) socket.send(data, { binary: true } as any) },
          onClose: why => finish(`MeshCentral ${why}`),
          onNotice: text => say({ t: 'notice', detail: text }),
        })
      } catch (e) {
        return finish(e instanceof DesktopError ? e.message.replace(/\.$/, '') : 'MeshCentral did not answer as expected')
      }
      if (ended) { relay.close(); return }
      say({ t: 'status', state: 'ready', mode: s.mode, detail: s.device })
    })
  }
}

export const meshcentralDesktopWs = buildMeshcentralDesktopWs()
