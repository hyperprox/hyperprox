// The guided template install, page side: the card's wording, the remembered choice and the finished screen.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/template-install.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { downloadedText, mediaLike, recall, remember, skipsDownload, sourceVolid, startStorage, type StoreOption } from '../lib/template-install'
import { InstallDone } from '../components/templates/InstallDone'
import { DownloadedBadges } from '../components/templates/shared'

const st = (storage: string, o: Partial<StoreOption> = {}): StoreOption => ({ storage, node: 'n1', shared: true, freeGb: 10, type: 'dir', count: 0, discouraged: false, why: '', ...o })

test('source: a copy already on a storage is used as it is, otherwise the chosen storage', () => {
  const have = [{ volid: 'nas:vztmpl/a.tar.gz', storage: 'nas', ctime: 5 }]
  assert.equal(sourceVolid('a.tar.gz', have, 'nas'), 'nas:vztmpl/a.tar.gz')
  assert.equal(sourceVolid('a.tar.gz', have, 'other'), 'nas:vztmpl/a.tar.gz')
  assert.equal(sourceVolid('a.tar.gz', [], 'QNAP'), 'QNAP:vztmpl/a.tar.gz')
  assert.equal(skipsDownload(have), true); assert.equal(skipsDownload([]), false)
})

test('card: says where and when it was downloaded, or that it was not', () => {
  assert.equal(downloadedText([]), 'Not downloaded')
  assert.match(downloadedText([{ storage: 'QNAP', node: 'n1', size: 1, ctime: 1_700_000_000 }]), /^Downloaded on QNAP · /)
  assert.match(downloadedText([{ storage: 'a', node: 'n1', size: 1 }, { storage: 'b', node: 'n1', size: 1 }]), /\(\+1 more\)/)
  assert.match(renderToStaticMarkup(<DownloadedBadges on={[]} />), /Not downloaded/)
  assert.match(renderToStaticMarkup(<DownloadedBadges on={[{ storage: 'QNAP', node: 'n1', size: 1, ctime: 1_700_000_000 }]} />), /Downloaded on QNAP/)
})

test('storage choice: the last one if still offered, then the server default; never a discouraged one', () => {
  const stores = [st('QNAP'), st('local'), st('cephfs', { discouraged: true })]
  assert.equal(startStorage(stores, 'QNAP', { storage: 'local' }), 'local')
  assert.equal(startStorage(stores, 'QNAP', { storage: 'gone' }), 'QNAP')
  assert.equal(startStorage(stores, 'QNAP', { storage: 'cephfs' }), 'QNAP')
  assert.equal(startStorage(stores, null, {}), 'QNAP')
  assert.equal(startStorage([], null, {}), '')
  assert.equal(mediaLike('media-hdd'), true); assert.equal(mediaLike('pbs-backup'), true); assert.equal(mediaLike('titan-nvme'), false)
})

test('remembered choice: saved, read back, and never trusted blindly', () => {
  const m = new Map<string, string>()
  const store = { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v) }
  assert.deepEqual(recall(store), {})
  remember(store, { node: 'n1', storage: 'QNAP' })
  assert.deepEqual(recall(store), { node: 'n1', storage: 'QNAP' })
  m.set([...m.keys()][0], '{"node":5,"storage":["x"]}')
  assert.deepEqual(recall(store), {})
  m.set([...m.keys()][0], 'not json')
  assert.deepEqual(recall(store), {})
  assert.deepEqual(recall(null), {})
})

test('finished screen: Open, the login on request, and an address; no secret is in the page', () => {
  const job: any = { jobId: 'j1', status: 'done', title: 't', steps: [], log: [], vmid: 205, node: 'n1', kind: 'ct', made: { created: true, vault: true, ha: false },
    result: { turnkey: true, ip: '192.0.2.5', url: 'https://192.0.2.5', scheme: 'https', port: 443, vaultItem: 'apps/guest-ct-205', root: 'ok', notes: [] } }
  const html = renderToStaticMarkup(<InstallDone job={job} appName="Ghost" />)
  assert.match(html, /Open Ghost/); assert.match(html, /href="https:\/\/192\.0\.2\.5"/)
  assert.match(html, /Show the login/); assert.match(html, /Give it an address/); assert.match(html, /certificate/)
  assert.doesNotMatch(html, /password/i)
  const noAddr = renderToStaticMarkup(<InstallDone job={{ ...job, result: { ...job.result, url: undefined, notes: ['Its address could not be read yet.'] } }} appName="Ghost" />)
  assert.doesNotMatch(noAddr, /Open Ghost/); assert.match(noAddr, /could not be read/)
  const live = renderToStaticMarkup(<InstallDone job={{ ...job, publish: { status: 'done', url: 'https://ghost.example.com', steps: [{ id: 'proxy', label: 'Create the proxy host', status: 'done' }] } }} appName="Ghost" />)
  assert.match(live, /href="https:\/\/ghost\.example\.com"/)
})
