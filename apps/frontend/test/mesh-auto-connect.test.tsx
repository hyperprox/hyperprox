// MeshCentral "Connect automatically": the button, the device-group pick, the result message, and that the page shows
// it to admins on the connect panel. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/mesh-auto-connect.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { AUTO_LABEL, MeshAutoConnectView, autoConnectResultText, type AutoConnectState } from '../components/plugins/visual/MeshAutoConnect'

const noop = () => {}
const view = (state: AutoConnectState) => renderToStaticMarkup(
  <MeshAutoConnectView state={state} onStart={noop} onServer={noop} onPick={noop} onCreate={noop} onClose={noop} />)
const server = { vmid: 150, name: 'mesh-test', node: 'node-a' }

test('the button says what it does, with nothing to type', () => {
  const html = view({ step: 'idle' })
  assert.equal(AUTO_LABEL, 'Connect automatically')
  assert.match(html, />Connect automatically</)
  assert.match(html, /allowed only remote control of one device group, and keeps the login in the vault\. Nothing to type\./)
  assert.doesNotMatch(html, /<input/)
  assert.match(view({ step: 'looking' }), /disabled="">Looking for MeshCentral\.\.\.</)
})

test('several servers are offered; the device group is picked before anything is made', () => {
  const two = view({ step: 'servers', servers: [server, { ...server, vmid: 151, name: 'mesh-two' }] })
  assert.match(two, /more than one guest/)
  assert.match(two, />mesh-test \(150\)</); assert.match(two, />mesh-two \(151\)</)
  const groups = view({ step: 'groups', server, groups: [{ id: 'mesh//AbCdEfGh12345678', name: 'Office' }, { id: 'mesh//Other1234567890', name: 'Lab' }], pick: 'mesh//AbCdEfGh12345678' })
  assert.match(groups, /Which device group may HyperProx control\?/)
  assert.match(groups, /<option value="mesh\/\/AbCdEfGh12345678" selected="">Office<\/option>/)
  assert.match(groups, />Create the hyperprox account</)
  assert.match(view({ step: 'groups', server, groups: [], pick: '' }), /has no device groups yet/)
  assert.match(view({ step: 'working', server, groups: [{ id: 'mesh//AbCdEfGh12345678', name: 'Office' }], pick: 'mesh//AbCdEfGh12345678' }), /Connecting\.\.\./)
})

test('the result message, and a failure shown as said', () => {
  const done = { user: 'hyperprox', group: 'Office', server, reset: true, publicUrl: true }
  assert.equal(autoConnectResultText(done), 'Connected. HyperProx reset its own MeshCentral account "hyperprox" on mesh-test, allowed remote control of "Office" only, and keeps its login in the vault.')
  assert.match(autoConnectResultText({ ...done, reset: false, publicUrl: false }), /created .* Add MeshCentral's public URL in the plug-in's settings/)
  assert.match(view({ step: 'done', done }), /role="status"[^>]*>Connected\. HyperProx reset/)
  const failed = view({ step: 'failed', error: 'MeshCentral runs as root here.' })
  assert.match(failed, /role="alert"[^>]*>MeshCentral runs as root here\.</)
  assert.match(failed, />Connect automatically</, 'it can be tried again')
})

test('the MeshCentral page offers it to admins on the connect panel, and the component posts to the confirmed route', () => {
  const page = readFileSync(new URL('../components/plugins/visual/views.tsx', import.meta.url), 'utf8')
  assert.match(page, /\{admin && \(p\?\.id === 'not-connected' \|\| p\?\.id === 'auth'\) && <MeshAutoConnect /)
  const comp = readFileSync(new URL('../components/plugins/visual/MeshAutoConnect.tsx', import.meta.url), 'utf8')
  assert.match(comp, /'\/api\/plugins\/meshcentral\/account\/groups', 'POST'/)
  assert.match(comp, /'\/api\/plugins\/meshcentral\/account\/auto', 'POST', \{ vmid: server\.vmid, groupId: pick, groupName \}/)
  assert.doesNotMatch(comp, /login_pass|password\s*[:=]/i, 'the browser never handles the login')
})
