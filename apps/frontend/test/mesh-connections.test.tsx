// MeshCentral servers in the plug-in's settings: one card per server with its origin, status and the fixes that apply;
// the add form; the certificate box. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/mesh-connections.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { CertificateBox, ConnectionCard, ConnectionForm, fixesFor, type ConnectionRow } from '../components/plugins/visual/MeshConnections'
import { FleetTile, MeshServerProblem } from '../components/plugins/visual/views'

const noop = () => {}
const row = (o: Partial<ConnectionRow> = {}): ConnectionRow => ({
  id: 'default', name: 'mesh-a.example.com', origin: 'external', url: 'https://mesh-a.example.com', user: 'hyperprox', hasLogin: true,
  fingerprint: null, insecureTLS: false, status: { ok: true }, ...o,
})
const card = (c: ConnectionRow, busy = false) => renderToStaticMarkup(<ConnectionCard c={c} busy={busy} onFix={noop} onEdit={noop} onRemove={noop} />)

test('a healthy server shows its name, address, origin and Connected, with Test, Edit and Remove', () => {
  const html = card(row())
  assert.match(html, /mesh-a\.example\.com/); assert.match(html, />External</); assert.match(html, />Connected\.</)
  assert.match(html, />Test</); assert.match(html, />Edit</); assert.match(html, />Remove</)
  assert.doesNotMatch(html, /<table/)
  assert.match(card(row({ origin: 'catalogue' })), />Catalogue</)
})

test('fixes follow the problem: address, login, and trust only for a certificate problem or legacy insecure TLS', () => {
  const ids = (c: ConnectionRow) => fixesFor(c).map(f => f.id)
  assert.deepEqual(ids(row()), [])
  assert.deepEqual(ids(row({ status: { ok: false, problem: { id: 'unreachable', message: 'It did not answer.' } } })), ['retest', 'address'])
  assert.deepEqual(ids(row({ status: { ok: false, problem: { id: 'auth', message: 'The login was refused.' } } })), ['retest', 'login'])
  assert.deepEqual(ids(row({ status: { ok: false, problem: { id: 'unreachable', message: 'The certificate changed.' } } })), ['retest', 'address', 'trust'])
  assert.ok(ids(row({ insecureTLS: true })).includes('trust'))
  const html = card(row({ insecureTLS: true, status: { ok: false, problem: { id: 'unreachable', message: 'The certificate is not trusted.' } } }))
  assert.match(html, /The certificate is not trusted\./); assert.match(html, />Trust this certificate</); assert.match(html, /Certificate not checked/)
})

test('a pinned server says so, and a busy card says Testing', () => {
  assert.match(card(row({ fingerprint: 'AA'.repeat(32) })), /Certificate pinned/)
  assert.match(card(row(), true), />Testing\.\.\.</)
})

test('the add form asks for name, address, login and password; an edit keeps the saved password unless the address changes', () => {
  const add = renderToStaticMarkup(<ConnectionForm onDone={noop} onCancel={noop} />)
  for (const l of ['Name', 'Public address', 'Login name', 'Login password or token']) assert.match(add, new RegExp(l))
  assert.match(add, />Add and test</); assert.match(add, />Show its certificate</)
  const edit = renderToStaticMarkup(<ConnectionForm existing={row()} onDone={noop} onCancel={noop} />)
  assert.match(edit, /leave blank to keep/); assert.match(edit, />Save and test</)
  assert.doesNotMatch(edit, /Show its certificate/)
})

test('the certificate box shows the fingerprint and who issued it', () => {
  const html = renderToStaticMarkup(<CertificateBox cert={{ url: 'https://mesh-a.example.com', fingerprint: 'AB:CD', subject: 'CN=mesh-a.example.com', issuer: 'CN=Example CA', validFrom: '2026-01-01', validTo: '2027-01-01', altNames: ['mesh-a.example.com'] }} />)
  assert.match(html, /AB:CD/); assert.match(html, /Example CA/); assert.match(html, /mesh-a\.example\.com/)
})

test('device tiles carry their server label when asked, and a server problem has its own fix buttons', () => {
  const d = { id: 'node//1', name: 'desk-1', online: true, osFamily: 'linux' as const, os: 'Linux', group: 'Office', lastSeen: null, server: 'm1', serverName: 'mesh-a' } as any
  assert.match(renderToStaticMarkup(<FleetTile d={d} showServer />), /mesh-a/)
  assert.doesNotMatch(renderToStaticMarkup(<FleetTile d={d} showServer={false} />), /mesh-server-label/)
  const html = renderToStaticMarkup(<MeshServerProblem many busy={false} onRetest={noop}
    server={{ id: 'm2', name: 'mesh-b', origin: 'external', ok: false, problem: { id: 'unreachable', message: 'It did not answer.', fixes: [{ id: 'retest', label: 'Test again' }] } }} />)
  assert.match(html, /mesh-b needs attention/); assert.match(html, />Test again</)
})
