// MeshCentral "Connect automatically": the button, the rights choice (full by default) or the kept account, the
// device-group pick, the result message, and that the page shows
// it to admins on the connect panel. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/mesh-auto-connect.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { AUTO_LABEL, DEFAULT_MODE, MODE_LABELS, MeshAutoConnectView, NO_ADDRESS_TEXT, autoConnectResultText, type AutoConnectState } from '../components/plugins/visual/MeshAutoConnect'

const noop = () => {}
const view = (state: AutoConnectState) => renderToStaticMarkup(
  <MeshAutoConnectView state={state} onStart={noop} onServer={noop} onMode={noop} onPick={noop} onCreate={noop} onClose={noop} />)
const server = { vmid: 150, name: 'mesh-test', node: 'node-a' }
const groups = [{ id: 'mesh//AbCdEfGh12345678', name: 'Office' }, { id: 'mesh//Other1234567890', name: 'Lab' }]
const fresh = { server, groups, exists: false, mode: DEFAULT_MODE, pick: groups[0].id }

test('the button says what it does, with nothing to type', () => {
  const html = view({ step: 'idle' })
  assert.equal(AUTO_LABEL, 'Connect automatically')
  assert.match(html, />Connect automatically</)
  assert.match(html, /HyperProx makes its own MeshCentral account \(or renews the password of the one it has, keeping its rights\) and keeps the login in the vault\. Nothing to type\./)
  assert.doesNotMatch(html, /<input/)
  assert.match(view({ step: 'looking' }), /disabled="">Looking for MeshCentral\.\.\.</)
})

test('servers already added are marked and offered a renewal instead', () => {
  const html = view({ step: 'servers', servers: [{ ...server, known: true }, { ...server, vmid: 151, name: 'mesh-two' }] })
  assert.match(html, /data-known="yes"/); assert.match(html, /data-known="no"/)
  assert.match(html, /Already added/)
  assert.match(html, /Renew its login/); assert.match(html, /Add this server/)
})

test('several servers are offered; a new account offers full control (the default) or limited, which picks one group', () => {
  const two = view({ step: 'servers', servers: [server, { ...server, vmid: 151, name: 'mesh-two' }] })
  assert.match(two, /found MeshCentral in 2 guests/)
  assert.match(two, /mesh-test/); assert.match(two, /mesh-two/)
  assert.match(two, /Add this server/)
  assert.equal(DEFAULT_MODE, 'full')
  assert.deepEqual(MODE_LABELS, { full: 'Full control of the device groups the admin account created (recommended)', limited: 'Limited: remote control only' })
  const full = view({ step: 'groups', ...fresh })
  assert.match(full, /<input type="radio" name="mesh-account-mode" checked="" value="full"\/> Full control of the device groups the admin account created \(recommended\)/)
  assert.match(full, /<input type="radio" name="mesh-account-mode" value="limited"\/> Limited: remote control only/)
  assert.doesNotMatch(full, /<select/, 'full control needs no group pick')
  assert.match(full, />Create the hyperprox account</)
  const limited = view({ step: 'groups', ...fresh, mode: 'limited' })
  assert.match(limited, /checked="" value="limited"/)
  assert.match(limited, /Which device group may HyperProx control\?/)
  assert.match(limited, /<option value="mesh\/\/AbCdEfGh12345678" selected="">Office<\/option>/)
  assert.match(view({ step: 'groups', ...fresh, groups: [], pick: '' }), /has no device groups yet/)
  assert.match(view({ step: 'working', ...fresh }), /Connecting\.\.\./)
})

test('an existing account is kept: no rights choice, only its password is renewed', () => {
  const kept = view({ step: 'groups', ...fresh, exists: true })
  assert.match(kept, /already exists on mesh-test\. It keeps its rights and device groups; HyperProx renews its password/)
  assert.doesNotMatch(kept, /type="radio"|<select/)
  assert.match(kept, />Renew the hyperprox password</)
})

test('the result message, and a failure shown as said', () => {
  const base = { user: 'hyperprox', server, publicUrl: true }
  assert.equal(autoConnectResultText({ ...base, mode: 'kept' }), 'Connected. HyperProx\'s MeshCentral account "hyperprox" on mesh-test kept its rights, has a new password, and its login is in the vault.')
  assert.equal(autoConnectResultText({ ...base, mode: 'full', groups: 24 }), 'Connected. HyperProx created its own MeshCentral account "hyperprox" on mesh-test with full control of the 24 device groups the admin account created, and keeps its login in the vault.')
  assert.equal(autoConnectResultText({ ...base, mode: 'limited', group: 'Office' }), 'Connected. HyperProx created its own MeshCentral account "hyperprox" on mesh-test, allowed remote control of "Office" only, and keeps its login in the vault.')
  assert.match(autoConnectResultText({ ...base, mode: 'full', groups: 1, publicUrl: false }), /the 1 device group the admin account created, .* Add MeshCentral's public URL in the plug-in's settings/)
  assert.match(view({ step: 'done', done: { ...base, mode: 'kept' } }), /role="status"[^>]*>Connected\. HyperProx&#x27;s MeshCentral account/)
  const failed = view({ step: 'failed', error: 'MeshCentral runs as root here.' })
  assert.match(failed, /role="alert"[^>]*>MeshCentral runs as root here\.</)
  assert.match(failed, />Connect automatically</, 'it can be tried again')
})

test('the MeshCentral page offers it to admins on the connect panel, and the component posts to the confirmed route', () => {
  const page = readFileSync(new URL('../components/plugins/visual/views.tsx', import.meta.url), 'utf8')
  assert.match(page, /\{admin && \(p\?\.id === 'not-connected' \|\| p\?\.id === 'auth'\) && <MeshAutoConnect /)
  const comp = readFileSync(new URL('../components/plugins/visual/MeshAutoConnect.tsx', import.meta.url), 'utf8')
  assert.match(comp, /'\/api\/plugins\/meshcentral\/account\/groups', 'POST'/)
  assert.match(comp, /'\/api\/plugins\/meshcentral\/account\/auto', 'POST', body\)/)
  assert.match(comp, /exists \? \{ vmid: server\.vmid, existing: true \}/, 'an existing account sends no rights choice')
  assert.match(comp, /mode === 'limited' \? \{ vmid: server\.vmid, existing: false, mode, groupId: pick, groupName \}/)
  assert.doesNotMatch(comp, /login_pass|password\s*[:=]/i, 'the browser never handles the login')
})

const addressStep = (o: Partial<Extract<AutoConnectState, { step: 'address' }>> = {}): AutoConnectState =>
  ({ step: 'address', server, message: NO_ADDRESS_TEXT(server.name), url: '', busy: false, error: null, cert: null, certBusy: false, certError: null, ...o })

test('no address: says the account was made, asks for the address, Connect waits for one; never a dead end', () => {
  const html = view(addressStep())
  assert.match(html, /HyperProx made the account on mesh-test but couldn&#x27;t find an address to reach this server/)
  assert.match(html, /<label for="mesh-auto-url"[^>]*>Enter address<\/label>/)
  assert.match(html, /<input id="mesh-auto-url"/)
  assert.match(html, /disabled="">Connect<\/button>/, 'nothing to connect to until an address is typed')
  assert.match(html, />Cancel</)
  assert.doesNotMatch(html, /data-testid="mesh-trust"/, 'no certificate step before an https address')
  const typed = view(addressStep({ url: 'https://10.20.0.40' }))
  assert.match(typed, /<button type="button" class="[^"]*">Connect<\/button>/)
  assert.match(typed, /data-testid="mesh-trust"/, 'an https address offers the certificate trust step')
  assert.match(typed, /Show its certificate/)
  const cert = { url: 'https://10.20.0.40', fingerprint: 'AA:BB', subject: 'CN=mesh', issuer: 'CN=mesh', validFrom: '2026-01-01', validTo: '2027-01-01', altNames: [] }
  assert.match(view(addressStep({ url: 'https://10.20.0.40', cert })), /This certificate will be pinned when you connect\./)
  assert.match(view(addressStep({ url: 'https://10.20.0.40', error: 'That address did not answer.' })), /role="alert"[^>]*>That address did not answer\.</)
  assert.match(view(addressStep({ url: 'https://10.20.0.40', busy: true })), /disabled="">Connecting\.\.\.</)
  assert.match(view({ step: 'connected', server, name: 'mesh-test' }), /role="status"[^>]*>Connected\. HyperProx added mesh-test with the login it made on mesh-test\./)
})

test('no address: the component asks for the address on no_address and posts it, with any pinned certificate, to the confirmed route', () => {
  const comp = readFileSync(new URL('../components/plugins/visual/MeshAutoConnect.tsx', import.meta.url), 'utf8')
  assert.match(comp, /if \(r\.code === 'no_address'\) \{\s*return setState\(\{ step: 'address'/)
  assert.match(comp, /'\/api\/plugins\/meshcentral\/account\/address', 'POST',\s*\{ vmid: server\.vmid, url: url\.trim\(\), \.\.\.\(cert \? \{ fingerprint: cert\.fingerprint \} : \{\}\) \}/)
  assert.match(comp, /'\/api\/plugins\/meshcentral\/connections\/certificate', 'POST', \{ url \}/)
  assert.doesNotMatch(comp, /Add a server in this plug-in/, 'no longer sent off to add it by hand')
})
