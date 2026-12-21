// =============================================================================
//  MeshCentral — managing device groups and users from the plug-in
//
//  Who may: only a server where HyperProx can act as a full site administrator. Either HyperProx's own login there is
//  one (MeshCentral's userinfo `siteadmin` is 0xFFFFFFFF), or the server came from the Catalogue and the site
//  administrator login the install made is in the vault (apps/meshcentral-<vmid>, admin_user / admin_password). The
//  Catalogue's `hyperprox` account is deliberately not a site administrator, so there the routes use that login, only
//  for an admin, after a confirm, and every use is audited (routes/meshcentral.ts).
//
//  Everything goes over MeshCentral's control websocket (control.ts openMeshControl). The rights presets map to
//  MeshCentral's MESHRIGHT bits; forcing 2FA on one user is not something MeshCentral can do (it is the domain setting
//  passwordrequirements.force2factor), so the page says so instead of offering it.
// =============================================================================

import { randomBytes } from 'node:crypto'

/** userinfo.siteadmin for a full site administrator. */
export const SITE_FULL = 0xFFFFFFFF

/** MeshCentral's SITERIGHT bits a person would recognise (meshuser.js). Restrictions (32, 64, 128, 1024, 4096) are not rights. */
const SITE_RIGHTS: Array<[number, string]> = [
  [1, 'server backup'], [2, 'manage users'], [4, 'server restore'], [8, 'file access'], [16, 'server updates'],
  [256, 'user groups'], [512, 'recordings'], [2048, 'all events'],
]

/** MESHRIGHT bits used by the presets. */
const R = { remotecontrol: 8, viewonly: 256, noterminal: 512, nofiles: 1024 } as const

export const RIGHTS_PRESETS = [
  { id: 'full', label: 'Full control', rights: 0xFFFFFFFF, says: 'Everything in the group, including its settings and who is in it.' },
  { id: 'desktop', label: 'Remote desktop only', rights: R.remotecontrol | R.noterminal | R.nofiles, says: 'See and control the screen; no terminal, no files.' },
  { id: 'view', label: 'View only', rights: R.remotecontrol | R.viewonly | R.noterminal | R.nofiles, says: 'Watch the screen; no control, terminal or files.' },
] as const
export type PresetId = typeof RIGHTS_PRESETS[number]['id']

/** The preset a rights value is, or 'custom'. */
export function presetOf(rights: number): PresetId | 'custom' {
  const v = rights >>> 0
  return RIGHTS_PRESETS.find(p => (p.rights >>> 0) === v)?.id ?? 'custom'
}

/** A preset id or a raw value (0 to 0xFFFFFFFF) to MeshCentral's meshadmin number; null when it is neither. */
export function rightsFrom(preset: unknown, raw: unknown): number | null {
  if (preset !== undefined && preset !== null && preset !== '') {
    const p = RIGHTS_PRESETS.find(x => x.id === preset)
    return p ? p.rights : null
  }
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw) : raw
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 0xFFFFFFFF ? n : null
}

export type ManageVia = 'siteadmin' | 'catalogue-admin'
export interface ManageNext { text: string; fix?: 'retest' | 'login' }
export interface ManageInfo {
  available: boolean
  reason:    string
  via:       ManageVia | null
  /** The next step when management is not available (no dead ends). */
  next?:     ManageNext
  /** The account management signs in as (never its password). */
  account?:  string
  /** What MeshCentral cannot do from here, said plainly. */
  limits:    { force2fa: string }
}

export const FORCE_2FA_LIMIT = 'MeshCentral cannot require two-factor sign-in for one user. It is a server-wide setting: set "force2factor": true under domains, passwordrequirements, in MeshCentral\'s config.json, then restart MeshCentral.'

const GRANT = (server: string, user: string) =>
  `To manage ${server} here, sign in to MeshCentral as a full administrator, open My Users, select "${user}" and set its server permissions to Full Administrator, then check again. Or connect ${server} with an administrator's login (Edit).`

/** Management availability from what MeshCentral said about HyperProx's login and what the vault holds. */
export function manageInfo(i: {
  server: string; user: string; siteadmin: number | null; origin: 'catalogue' | 'external'; catalogueLogin: string | null
}): ManageInfo {
  const limits = { force2fa: FORCE_2FA_LIMIT }
  const sa = i.siteadmin === null ? 0 : i.siteadmin >>> 0
  if (sa === SITE_FULL) return { available: true, via: 'siteadmin', account: i.user, reason: `HyperProx's login "${i.user}" is a full site administrator on ${i.server}.`, limits }
  if (i.origin === 'catalogue') {
    if (i.catalogueLogin) {
      return {
        available: true, via: 'catalogue-admin', account: i.catalogueLogin, limits,
        reason: `${i.server} came from the Catalogue: HyperProx's own login is not an administrator there, so management signs in as "${i.catalogueLogin}" (the administrator login the install kept in the vault). Each use asks you first and is recorded.`,
      }
    }
    return {
      available: false, via: null, limits,
      reason: `${i.server} came from the Catalogue, but its administrator login is no longer in the vault, and HyperProx's own login is not an administrator.`,
      next: { text: GRANT(i.server, i.user), fix: 'login' },
    }
  }
  const held = SITE_RIGHTS.filter(([bit]) => (sa & bit) !== 0).map(([, name]) => name)
  return {
    available: false, via: null, limits,
    reason: held.length
      ? `HyperProx's login "${i.user}" has only some server rights on ${i.server} (${held.join(', ')}), not full site administrator.`
      : `HyperProx's login "${i.user}" has no server-wide rights on ${i.server}.`,
    next: { text: GRANT(i.server, i.user), fix: 'login' },
  }
}

/** Ids as MeshCentral writes them. */
export const USER_ID = /^user\/[A-Za-z0-9._-]{0,64}\/[^\s/]{1,64}$/
export const USER_NAME = /^[A-Za-z0-9][A-Za-z0-9._@-]{0,63}$/
const groupNameOk = (s: string) => s.length >= 1 && s.length <= 64 && !/[\u0000-\u001f\u007f]/.test(s)

/** A device group name, trimmed; null when it is unusable. */
export function cleanGroupName(v: unknown): string | null {
  const s = typeof v === 'string' ? v.trim() : ''
  return groupNameOk(s) ? s : null
}

export interface ManagedUser {
  id: string; name: string; email: string | null
  /** A full site administrator. */
  admin: boolean
  /** Some 2FA is set up (authenticator app, security keys, email, Duo, push or SMS). */
  twoFactor: boolean
  /** The account HyperProx signs in with here: not removed, reset or stripped of 2FA from this page. */
  protected: boolean
}
export interface ManagedMember { userId: string; name: string; rights: number; preset: PresetId | 'custom'; protected: boolean }
export interface ManagedGroup { id: string; name: string; desc: string; members: ManagedMember[] }

export function twoFactorOf(u: Record<string, any>): boolean {
  return !!(u.otpsecret || Number(u.otphkeys) > 0 || u.otpekey || u.otpduo || u.otpdev || (u.phone && u.otpsms))
}

const shortName = (id: string) => id.split('/')[2] ?? id

export function shapeUsers(list: unknown, guarded: Set<string>): ManagedUser[] {
  if (!Array.isArray(list)) return []
  return list.filter(u => u && typeof u._id === 'string' && USER_ID.test(u._id)).map(u => ({
    id: u._id as string, name: typeof u.name === 'string' ? u.name : shortName(u._id), email: typeof u.email === 'string' ? u.email : null,
    admin: (Number(u.siteadmin) >>> 0) === SITE_FULL, twoFactor: twoFactorOf(u), protected: guarded.has(String(u._id).toLowerCase()),
  })).sort((a, b) => a.name.localeCompare(b.name))
}

export function shapeGroups(list: unknown, guarded: Set<string>): ManagedGroup[] {
  if (!Array.isArray(list)) return []
  return list.filter(g => g && typeof g._id === 'string' && !g.deleted).map(g => ({
    id: g._id as string, name: typeof g.name === 'string' ? g.name : shortName(g._id), desc: typeof g.desc === 'string' ? g.desc : '',
    members: Object.entries((g.links ?? {}) as Record<string, any>).filter(([id]) => USER_ID.test(id)).map(([id, l]) => {
      const rights = Number(l?.rights) >>> 0
      return { userId: id, name: typeof l?.name === 'string' ? l.name : shortName(id), rights, preset: presetOf(rights), protected: guarded.has(id.toLowerCase()) }
    }).sort((a, b) => a.name.localeCompare(b.name)),
  })).sort((a, b) => a.name.localeCompare(b.name))
}

/** The full id of a login name on the default domain (user//name), as changeuserpass needs it. */
export const userIdOf = (name: string) => `user//${name.toLowerCase()}`

/**
 * A password HyperProx makes: 24 random characters plus one of each class, so it passes any of MeshCentral's
 * passwordrequirements (upper, lower, numeric, nonalpha) short of a length over 28.
 */
export function newPassword(): string {
  return `${randomBytes(18).toString('base64url')}-Q7k`
}
