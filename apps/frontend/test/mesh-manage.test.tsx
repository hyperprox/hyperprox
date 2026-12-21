// MeshCentral "Manage": the reason and next step when HyperProx may not manage a server; the Catalogue's ask-first read;
// groups as cards with rename / delete and member chips with rights presets; users with reset password / remove 2FA /
// remove; HyperProx's own account left alone; the password shown once; the force-2FA limit with its setting; and the
// request each action sends. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/mesh-manage.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { ManageView, requestFor, rightsLabel, FORCE_2FA_SNIPPET, type ManageInfo, type ManageState, type Overview } from '../components/plugins/visual/MeshManage'

const noop = () => {}
const limits = { force2fa: 'MeshCentral cannot require two-factor sign-in for one user. It is a server-wide setting.' }
const presets = [
  { id: 'full', label: 'Full control', rights: 4294967295, says: '' },
  { id: 'desktop', label: 'Remote desktop only', rights: 1544, says: '' },
  { id: 'view', label: 'View only', rights: 1800, says: '' },
]
const site: ManageInfo = { available: true, via: 'siteadmin', reason: 'HyperProx\'s login "hyperprox" is a full site administrator on Office.', account: 'hyperprox', limits }
const data: Overview = {
  server: { id: 'm0123abcd', name: 'Office', origin: 'external' }, manage: site, presets,
  groups: [
    { id: 'mesh//GroupAaaaaaaaaa1234', name: 'Laptops', desc: 'front desk', members: [
      { userId: 'user//dana', name: 'dana', rights: 1800, preset: 'view', protected: false },
      { userId: 'user//hyperprox', name: 'hyperprox', rights: 4294967295, preset: 'full', protected: true },
    ] },
    { id: 'mesh//GroupBbbbbbbbbb1234', name: 'Servers', desc: '', members: [] },
  ],
  users: [
    { id: 'user//dana', name: 'dana', email: 'dana@example.test', admin: false, twoFactor: true, protected: false },
    { id: 'user//erin', name: 'erin', email: null, admin: false, twoFactor: false, protected: false },
    { id: 'user//hyperprox', name: 'hyperprox', email: null, admin: true, twoFactor: false, protected: true },
  ],
}
const view = (state: ManageState, o: Partial<Parameters<typeof ManageView>[0]> = {}) => renderToStaticMarkup(
  <ManageView state={state} busy={false} onAction={noop} onRetry={noop} onElevate={noop} onDismissSecret={noop} onCopy={noop} {...o} />)

test('no rights: one-line reason, the next step, Check again, and the login fix when it applies', () => {
  const manage: ManageInfo = { available: false, via: null, reason: 'HyperProx\'s login "hyperprox" has no server-wide rights on Office.', next: { text: 'Set its server permissions to Full Administrator, then check again.', fix: 'login' }, limits }
  const html = view({ step: 'unavailable', server: 'Office', manage }, { onEditLogin: noop })
  assert.match(html, /no server-wide rights on Office/)
  assert.match(html, /Full Administrator, then check again/)
  assert.match(html, />Check again</)
  assert.match(html, />Use an administrator&#x27;s login</)
  assert.doesNotMatch(html, /Create group|Reset password/, 'no controls without rights')
  const retest = view({ step: 'unavailable', server: 'Office', manage: { ...manage, next: { text: 'Check that it answers.', fix: 'retest' } } }, { onEditLogin: noop })
  assert.doesNotMatch(retest, /administrator&#x27;s login/)
})

test('a Catalogue server asks before reading with its administrator login', () => {
  const manage: ManageInfo = { available: true, via: 'catalogue-admin', account: 'admin', reason: 'Office came from the Catalogue: management signs in as "admin". Each use asks you first and is recorded.', limits }
  const html = view({ step: 'elevate', server: 'Office', manage, presets })
  assert.match(html, /Each use asks you first and is recorded/)
  assert.match(html, />Sign in as admin and read</)
  assert.match(view({ step: 'ready', data: { ...data, manage } }), /Signs in as admin/)
})

test('groups are cards with rename, delete, member chips and the rights presets; no bare tables', () => {
  const html = view({ step: 'ready', data })
  assert.equal((html.match(/data-testid="mesh-manage-group"/g) ?? []).length, 2)
  assert.match(html, />Rename</); assert.match(html, />Delete</)
  assert.match(html, /aria-label="Rights for dana in Laptops"/)
  assert.match(html, /<option value="view"[^>]* selected="">View only<\/option>/)
  assert.match(html, /Remote desktop only/); assert.match(html, /Full control/); assert.match(html, /Custom number/)
  assert.match(html, /aria-label="Take dana out of Laptops"/)
  assert.match(html, /HyperProx · Full control/, 'HyperProx\'s own membership is shown, not editable')
  assert.doesNotMatch(html, /Take hyperprox out/)
  assert.match(html, /Nobody can open this group&#x27;s machines yet/)
  assert.match(html, /Add a person\.\.\./)
  assert.match(html, />Create group</)
  assert.doesNotMatch(html, /<table/)
  assert.match(html, /Site administrator/)
})

test('users: reset password, remove 2FA only when on, remove; HyperProx\'s account left alone', () => {
  const html = view({ step: 'ready', data })
  assert.equal((html.match(/data-testid="mesh-manage-user"/g) ?? []).length, 3)
  assert.equal((html.match(/>Reset password</g) ?? []).length, 2)
  assert.equal((html.match(/>Remove 2FA</g) ?? []).length, 1)
  assert.equal((html.match(/>Remove user</g) ?? []).length, 2)
  assert.match(html, />2FA on</); assert.match(html, />No 2FA</)
  assert.match(html, /HyperProx uses this account, so it is changed only in MeshCentral itself/)
  assert.match(html, /must change it at next sign-in/)
  assert.match(html, />Add user</)
})

test('forcing 2FA: said plainly, with the server-wide setting to copy', () => {
  const html = view({ step: 'ready', data })
  assert.match(html, /cannot require two-factor sign-in for one user/)
  assert.match(html, /Server-wide only/)
  assert.ok(html.includes(FORCE_2FA_SNIPPET.replace(/"/g, '&quot;')))
  assert.match(html, />Copy the setting</)
})

test('a new password is shown once with Copy and hide; errors and stale views offer Read again', () => {
  const html = view({ step: 'ready', data }, { secret: { user: 'erin', password: 'Gen3rated-Pass-Q7k' } })
  assert.match(html, /New password for erin/)
  assert.match(html, /Gen3rated-Pass-Q7k/)
  assert.match(html, /only time HyperProx shows it/)
  assert.match(html, />I have it, hide it</)
  assert.doesNotMatch(view({ step: 'ready', data }), /Gen3rated/)
  assert.match(view({ step: 'ready', data }, { error: 'MeshCentral refused (Access denied).' }), /Access denied\)\. <button[^>]*>Read again</)
  assert.match(view({ step: 'ready', data, stale: true }), /from before your last change/)
  assert.match(view({ step: 'error', error: 'It could not be read.' }), />Try again</)
})

test('each action sends the request the API expects, with plain words for the result', () => {
  assert.deepEqual(requestFor({ kind: 'group.create', name: 'Kiosks' }), { path: 'groups', body: { name: 'Kiosks' }, done: 'The group "Kiosks" was created.' })
  assert.deepEqual(requestFor({ kind: 'member.set', groupId: 'g', userId: 'u', preset: 'view' }).body, { groupId: 'g', userId: 'u', preset: 'view' })
  assert.deepEqual(requestFor({ kind: 'member.set', groupId: 'g', userId: 'u', rights: 12 }).body, { groupId: 'g', userId: 'u', rights: 12 })
  assert.equal(requestFor({ kind: 'user.2fa', userId: 'user//dana', name: 'dana' }).path, 'users/2fa/remove')
  assert.deepEqual(requestFor({ kind: 'user.password', userId: 'user//dana', name: 'dana', mustChange: true }).body, { userId: 'user//dana', mustChange: true })
  assert.equal(rightsLabel({ preset: 'custom', rights: 12 }, presets), 'Custom (12)')
})

test('the Manage button sits in each connected server card', () => {
  const src = readFileSync(new URL('../components/plugins/visual/MeshConnections.tsx', import.meta.url), 'utf8')
  assert.match(src, /Manage groups and users/)
  assert.match(src, /<MeshManage serverId=\{c\.id\}/)
})
