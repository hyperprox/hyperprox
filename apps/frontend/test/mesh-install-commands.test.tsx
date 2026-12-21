// MeshCentral "Add a machine" copy-paste commands: the group pick, the Linux / Windows / macOS / invite cards with a mono
// block, a Copy button and the plain sentence; the download-link fallback; the address fix for an admin and the next
// step for an operator; and where the panel sits. Invented names only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/mesh-install-commands.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { InstallCommandsView, type CommandsListing, type CommandsResult, type CommandsState } from '../components/plugins/visual/MeshInstallCommands'

const noop = () => {}
const view = (state: CommandsState, o: { onSetAddress?: () => void; fixedGroup?: boolean } = {}) => renderToStaticMarkup(
  <InstallCommandsView state={state} onPick={noop} onHours={noop} onCopy={noop} onRetry={noop} {...o} />)
const listing: CommandsListing = {
  server: { id: 'm0123abcd', name: 'Office mesh' }, address: 'https://mesh-a.example.com', reachable: true, warning: null,
  groups: [{ id: 'mesh//AbCdEfGh12345678', name: 'Laptops' }, { id: 'mesh//Other1234567890', name: 'Servers' }],
}
const result: CommandsResult = {
  ...listing, group: listing.groups[0], sentence: 'Running this on a computer adds it to the Laptops group on Office mesh.',
  commands: { linux: "(curl -fsSL 'https://mesh-a.example.com/meshagents?script=1' -o ./meshinstall.sh", windows: '$f = Join-Path $env:TEMP; & $f -fullinstall', mac: "cd ~/Downloads && curl -fLOJ 'https://mesh-a.example.com/meshosxagent?id=10005'" },
  invite: { url: 'https://mesh-a.example.com/agentinvite?c=COOKIE0123456789', hours: 24, expires: 0 }, fallback: null,
}
const ready = (o: Partial<Extract<CommandsState, { step: 'ready' }>> = {}): CommandsState => ({ step: 'ready', listing, pick: listing.groups[0].id, hours: 24, result, busy: false, ...o })

test('four cards, each with its command in a mono block, a Copy button and the plain sentence', () => {
  const html = view(ready())
  for (const k of ['linux', 'windows', 'mac', 'invite']) assert.match(html, new RegExp(`data-testid="mesh-cmd-${k}"`), k)
  assert.equal((html.match(/>Copy</g) ?? []).length, 4)
  assert.equal((html.match(/Running this on a computer adds it to the Laptops group on Office mesh\./g) ?? []).length, 3)
  assert.match(html, /Opening this link on a computer offers MeshCentral&#x27;s installers; running one adds it to the Laptops group on Office mesh\./)
  assert.match(html, /font-mono/)
  assert.match(html, /meshagents\?script=1/)
  assert.match(html, /PowerShell as Administrator/)
  assert.match(html, /Screen Recording and Accessibility/)
  assert.match(html, /Expires in 1 day/)
  assert.doesNotMatch(html, /<table/, 'no bare tables')
})

test('the group pick and the invite hours (1 hour, 1 day, 1 week); a fixed group hides the pick', () => {
  const html = view(ready())
  assert.match(html, /<option value="mesh\/\/AbCdEfGh12345678" selected="">Laptops<\/option>/)
  assert.match(html, /<option value="1">1 hour<\/option><option value="24" selected="">1 day<\/option><option value="168">1 week<\/option>/)
  assert.doesNotMatch(view(ready(), { fixedGroup: true }), />Laptops<\/option>/)
  assert.match(view(ready(), { fixedGroup: true }), /Invite link lasts/)
  assert.match(view(ready({ copied: 'windows' })), />Copied</)
})

test('no invite: the download links instead, saying why and that they do not expire, with a retry', () => {
  const html = view(ready({ result: { ...result, invite: null, fallback: { reason: 'MeshCentral refused to make an invite link (Not allowed).', windows: 'https://mesh-a.example.com/meshagents?id=4', mac: 'https://mesh-a.example.com/meshosxagent?id=10005', note: 'These download addresses do not expire: anyone who has one can add a machine to this group.' } } }))
  assert.match(html, /Download links/)
  assert.match(html, /Do not expire/)
  assert.match(html, /refused to make an invite link \(Not allowed\)/)
  assert.match(html, /meshagents\?id=4/)
  assert.match(html, /Try the invite link again/)
})

test('no address: an admin gets "Set the address", an operator the next step; every error offers Try again', () => {
  const st: CommandsState = { step: 'error', error: 'Office mesh has no public address saved, so a machine has nowhere to install from. Set its address.', fix: 'address' }
  const admin = view(st, { onSetAddress: noop })
  assert.match(admin, />Set the address</); assert.match(admin, />Try again</)
  const op = view(st)
  assert.doesNotMatch(op, />Set the address</)
  assert.match(op, /Ask an admin to set the server&#x27;s public address/)
  assert.match(view({ step: 'error', error: 'x' }), />Try again</)
})

test('a private address or an untrusted certificate is flagged with the fix; no groups offers the next step', () => {
  const lan = view(ready({ listing: { ...listing, reachable: false, warning: 'Only HyperProx trusts Office mesh&apos;s certificate.' } }), { onSetAddress: noop })
  assert.match(lan, /works only on your own network/)
  assert.match(lan, /Only HyperProx trusts/)
  assert.match(lan, />Set the address</)
  const none = view(ready({ listing: { ...listing, groups: [] }, pick: '', result: null }))
  assert.match(none, /sees no device group on Office mesh/)
  assert.match(none, />Read again</)
})

test('the panel sits in each connected server\'s card and in Add a machine; Copy is audited by the API', () => {
  const conns = readFileSync(new URL('../components/plugins/visual/MeshConnections.tsx', import.meta.url), 'utf8')
  assert.match(conns, /<MeshInstallCommands serverId=\{c\.id\} onSetAddress=/)
  const add = readFileSync(new URL('../components/plugins/visual/MeshAddMachine.tsx', import.meta.url), 'utf8')
  assert.match(add, /\['commands', 'Copy a command'\]/)
  const panel = readFileSync(new URL('../components/plugins/visual/MeshInstallCommands.tsx', import.meta.url), 'utf8')
  assert.match(panel, /\/api\/plugins\/meshcentral\/install-commands\/copied', 'POST'/)
  // The circular import is gone: MeshAutoConnect takes the certificate panel from its own file.
  const auto = readFileSync(new URL('../components/plugins/visual/MeshAutoConnect.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(auto, /from '\.\/MeshConnections'/)
})
