// Create container on a remote: the form's rules and the watch-only help (never a dead end).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/create-container.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { createElement } from 'react'
import { startingDraft, headroomWords, toRequest, WatchOnlyHelp, CreateForm, CreateResult, PLAN } from '../components/clusters/CreateContainer'

const node = (o: any = {}) => ({ node: 'a', online: true, memTotalMb: 16384, maxNewMb: 8192, templates: [{ volid: 'tpl:vztmpl/debian-13.tar.zst', name: 'debian-13' }], storages: [{ storage: 'ssd', type: 'rbd', availGb: 90 }], bridges: ['vmbr0'], suggestedTemplate: 'tpl:vztmpl/debian-13.tar.zst', suggestedStorage: 'ssd', ...o })
const opts = (o: any = {}) => ({ clusterName: 'Site B', nextId: 200, nodes: [node(), node({ node: 'b', maxNewMb: 12000 })], permission: { canCreate: true, missing: [] }, watchOnly: null, help: null, ...o })

test('the starting choice is the node with the most room, filled from what the server listed', () => {
  const d = startingDraft(opts())
  assert.equal(d.node, 'b'); assert.equal(d.template, 'tpl:vztmpl/debian-13.tar.zst'); assert.equal(d.storage, 'ssd'); assert.ok(d.memoryMb <= 2048)
})

test('memory over the node\'s 25% headroom is explained, not silently sent', () => {
  assert.equal(headroomWords(node(), 8192), null)
  assert.match(headroomWords(node(), 9000)!, /keeps 25% of its memory free, so it can take at most 8192 MB/)
})

test('the request carries no password, only a trimmed public key when given', () => {
  const d = { ...startingDraft(opts()), hostname: ' runner ', sshPublicKey: '  ssh-ed25519 AAAA  ', fixedIp: true, cidr: '10.0.0.5/24', gateway: '10.0.0.1' }
  const r = toRequest(d)
  assert.equal(r.hostname, 'runner'); assert.equal(r.sshPublicKey, 'ssh-ed25519 AAAA'); assert.deepEqual(r.ip, { cidr: '10.0.0.5/24', gateway: '10.0.0.1' })
  assert.ok(!Object.keys(r).some(k => /pass|secret|token/i.test(k)))
  assert.equal(toRequest({ ...d, fixedIp: false }).ip, 'dhcp')
})

test('a watch-only server shows what is wrong, the commands, and a Check again button', () => {
  const html = renderToStaticMarkup(createElement(WatchOnlyHelp, { words: 'Site B is connected as watch-only.', help: { commands: ['pveum aclmod / -user u@pve -role PVEVMAdmin'], note: 'If the token has privilege separation on, use -token.' }, onCheck: () => {}, busy: false }))
  assert.match(html, /This server can only watch for now/); assert.match(html, /pveum aclmod \/ -user u@pve -role PVEVMAdmin/); assert.match(html, /Check again/); assert.match(html, /Copy commands/)
})

test('the form lists the server\'s own nodes, templates and storage and gates Review on a valid name', () => {
  const o = opts(); const d = { ...startingDraft(o), hostname: 'Bad Name' }
  const html = renderToStaticMarkup(createElement(CreateForm, { o, d, set: () => {}, review: false, setReview: () => {}, busy: false, onCreate: () => {}, onCancel: () => {} }))
  assert.match(html, /b: room for 12000 MB/); assert.match(html, /debian-13/); assert.match(html, /ssd \(rbd, 90 GB free\)/)
  assert.match(html, /<button[^>]*disabled=""[^>]*>Review/)
  const ok = renderToStaticMarkup(createElement(CreateForm, { o, d: { ...d, hostname: 'runner-1' }, set: () => {}, review: false, setReview: () => {}, busy: false, onCreate: () => {}, onCancel: () => {} }))
  assert.doesNotMatch(ok, /<button[^>]*disabled=""[^>]*>Review/)
})

test('the review says what will be made, where, and that only this request\'s container is removed on failure', () => {
  const o = opts(); const d = { ...startingDraft(o), hostname: 'runner-1' }
  const html = renderToStaticMarkup(createElement(CreateForm, { o, d, set: () => {}, review: true, setReview: () => {}, busy: false, onCreate: () => {}, onCancel: () => {} }))
  assert.match(html, /runner-1/); assert.match(html, /Site B/); assert.match(html, /only the container this made is removed/); assert.match(html, /Create container/)
})

test('the review lists the plan; the result lists the read-back steps and links to the new guest', () => {
  const o = opts(); const d = { ...startingDraft(o), hostname: 'runner-1' }
  const rv = renderToStaticMarkup(createElement(CreateForm, { o, d, set: () => {}, review: true, setReview: () => {}, busy: false, onCreate: () => {}, onCancel: () => {} }))
  for (const x of PLAN) assert.ok(rv.includes(x.replace(/'/g, '&#x27;')) || rv.includes(x))
  const ok = renderToStaticMarkup(createElement(CreateResult, { clusterId: 'c1', ok: true, text: 'made', steps: ['runner-1 (201) exists on b (read back).'], vmid: 201, onClose: () => {} }))
  assert.match(ok, /exists on b \(read back\)/); assert.match(ok, /href="\/clusters\/c1\?tab=guests&amp;q=201"/)
  const bad = renderToStaticMarkup(createElement(CreateResult, { clusterId: 'c1', ok: false, text: 'failed', steps: [], vmid: null, onClose: () => {}, onAgain: () => {} }))
  assert.doesNotMatch(bad, /See it in the guest list/); assert.match(bad, /Back to the form/)
})
