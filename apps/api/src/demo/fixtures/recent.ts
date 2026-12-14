// Demo fixtures: the smaller pages and cards added after the first demo (Audit log, accepted warnings, the vault idle lock,
// the sign-in settings, Plex's plex.tv check, the Arr indexer card, the removed-guests notice). Invented, read-only.
import type { FixtureRoute } from './types'
import { DEMO_OWNER, iso, HOUR, MIN, DAY, PEOPLE } from './data'

const ok = (data: unknown) => ({ success: true, data })

function audit() {
  const e = (ago: number, by: string | null, action: string, resource: string, details: Record<string, unknown> = {}, result: 'ok' | 'failed' | '' = 'ok', tokenName: string | null = null) =>
    ({ at: iso(ago), by, tokenName, action, resource, result, details })
  const rows = [
    e(6 * MIN, 'alex@example.com', 'backups.run', 'backup-nightly', { guests: 17 }),
    e(48 * MIN, 'sam@example.com', 'updates.job.start', 'homelab', { items: 6, mode: 'run' }),
    e(2 * HOUR, 'alex@example.com', 'proxy.redirect.create', 'go.example.com', { code: 302 }),
    e(3 * HOUR, null, 'updates.check', 'homelab', { machines: 12, pending: 23 }, 'ok', 'home-dashboard'),
    e(5 * HOUR, 'alex@example.com', 'site-search.connect', 'google-search-console', { email: 'search-reader@example-project.iam.gserviceaccount.com' }),
    e(9 * HOUR, 'jordan@example.com', 'ha.rule.create', 'plex-home', { nodes: 'pve-c, pve-b' }),
    e(14 * HOUR, 'alex@example.com', 'backups.job.update', 'backup-weekly-idle', { storage: 'pbs' }),
    e(22 * HOUR, 'sam@example.com', 'guest.reboot', 'ct:204', { node: 'pve-b' }),
    e(1 * DAY + 2 * HOUR, 'alex@example.com', 'secrets.send', 'vaultwarden / family', { to: 'riley' }),
    e(1 * DAY + 6 * HOUR, 'casey@example.com', 'auth.sign-in.failed', 'casey@example.com', { why: 'wrong password' }, 'failed'),
    e(2 * DAY, 'alex@example.com', 'catalogue.install', 'immich', { vmid: 203 }),
    e(3 * DAY, 'alex@example.com', 'updates.policy.edit', 'homelab', { op: 'guest 306' }),
    e(5 * DAY, 'morgan@example.com', 'certs.renew', '*.example.net', {}),
  ]
  return ok({ entries: rows.map((r, i) => ({ id: `a${i}`, ...r })), people: ['alex@example.com', 'sam@example.com', 'jordan@example.com', 'casey@example.com', 'morgan@example.com'], readAt: iso(0), scanned: rows.length })
}

function plexIdentity() {
  return ok({
    configured: true,
    check: { state: 'ok', headline: 'plex.tv lists your server correctly: other apps and the Plex website can find it.', problems: [], homeAssistantClash: false,
      record: { name: 'plex', platform: 'Linux', product: 'Plex Media Server', provides: 'server', productVersion: '1.42.2', presence: true } },
    watching: { count: 2, people: [{ user: 'sam', title: 'Movie night' }, { user: 'riley', title: 'Bluey S2E4' }] },
    job: null,
    ha: { entries: [{ entryId: 'demo1', title: 'Plex (homelab)', state: 'loaded', flagged: false }], clash: false, canRepair: false, message: 'Home Assistant reads Plex without touching its plex.tv record.', nextStep: '' },
  })
}

function indexers() {
  return ok({
    configured: true, flaresolverr: true, checkedAt: iso(4 * MIN),
    failing: [
      { id: 7, name: 'Example Public Tracker', state: 'failing', since: iso(2 * DAY), retryAt: iso(-3 * HOUR), cause: { kind: 'cloudflare', plain: 'It is behind a Cloudflare check that Prowlarr cannot pass by itself.' }, detail: 'Cloudflare protection detected', canFlare: true, usesFlare: false, resumeAt: null },
      { id: 9, name: 'Example Archive', state: 'paused', since: iso(1 * DAY), retryAt: null, cause: { kind: 'rate-limit', plain: 'It said too many requests. It is paused for a few days so it can recover.' }, detail: null, canFlare: false, usesFlare: false, resumeAt: iso(-3 * DAY) },
    ],
  })
}
const replacements = () => ok({ replacements: [
  { definition: 'example-tracker-a', name: 'Example Tracker A', description: 'A general public tracker for films and shows.', language: 'en-US' },
  { definition: 'example-tracker-b', name: 'Example Tracker B', description: 'Public tracker, strong on older TV.', language: 'en-US' },
] })

export const RECENT_ROUTES: FixtureRoute[] = [
  { path: '/api/audit', get: () => audit() },
  { path: '/api/accepted-warnings', get: () => ok({ 'ceph.pool-no-redundancy': { by: DEMO_OWNER.email, at: iso(30 * DAY) }, STORAGE_FULL_NAS_ISO: { by: DEMO_OWNER.email, at: iso(9 * DAY) }, ALERT_DISK_FILLING_UP: { by: DEMO_OWNER.email, at: iso(2 * HOUR) } }) },
  { path: '/api/settings/vault/idle-lock', get: () => ok({ minutes: 30, source: 'default', min: 5, max: 1440 }) },
  { path: '/api/sso/settings', get: () => ({ ok: true, settings: { publicUrl: '', oidc: { enabled: false, issuer: '', clientId: '', label: 'Single sign-on', scopes: 'openid profile email', groupsClaim: 'groups', authMethod: 'basic', insecureHttp: false, requireVerifiedEmail: true }, ldap: { enabled: false, url: '', startTls: true, insecure: false, verifyCert: true, caCert: '', label: 'Directory', bindDn: '', userBase: '', userFilter: '(uid={username})', emailAttr: 'mail', nameAttr: 'cn', groupAttr: 'memberOf', groupBase: '', groupFilter: '' }, mapping: { viewer: [], operator: [], admin: [] }, defaultRole: null, oidcClientSecretSet: false, ldapBindPasswordSet: false }, redirectUri: 'https://hyperprox.example.com/api/auth/sso/oidc/callback', guessedAddress: 'https://hyperprox.example.com', signedIn: PEOPLE.slice(0, 2).map((n, i) => ({ email: `${n}@example.com`, role: i ? 'operator' : 'admin', since: Date.now() - (i + 1) * 20 * MIN })) }) },
  { path: '/api/plugins/plex/identity', get: () => plexIdentity() },
  { path: '/api/plugins/arrstack/indexers', get: () => indexers() },
  { path: '/api/plugins/arrstack/indexers/replacements', get: () => replacements() },
  { path: '/api/removed-guests', get: () => ok({ guests: [] }) },
]
