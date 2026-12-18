// The Deck host picker: running and stopped hosts in two columns, the keyboard moving within and between them,
// and each saved login's flag read from the API's NDJSON stream.
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import {
  columnOf, idsToCheck, ndjsonReader, statusFromLine, moveCursor, settleCursor, tabSwitch, loginTitle, LOGIN_LEGEND,
} from '../lib/deck/login-status'
import { HostPalette, type PaletteHost } from '../components/terminal/HostPalette'

const h = (id: string, status: string, extra: Partial<PaletteHost> = {}): PaletteHost =>
  ({ id, name: id, vmid: 100, node: 'node-a', type: 'lxc', status, ip: '10.20.0.5', hasCredential: true, source: 'cluster', ...extra })

test('a host is in the Stopped column only when stopped; only running hosts with a login are checked', () => {
  assert.equal(columnOf('stopped'), 'stopped')
  for (const s of ['running', 'unknown', 'paused', '']) assert.equal(columnOf(s), 'running', s)
  const ids = idsToCheck([
    h('lxc-1', 'running'), h('lxc-2', 'stopped'), h('lxc-3', 'running', { hasCredential: false }),
    h('ssh-a', 'running', { source: 'manual' }), h('r-1', 'running', { source: 'remote' }),
  ])
  assert.deepEqual(ids, ['lxc-1', 'ssh-a'])
})

test('the NDJSON reader waits for whole lines and skips junk', () => {
  const read = ndjsonReader()
  assert.deepEqual(read('{"t":"start","total":2}\n{"t":"res'), [{ t: 'start', total: 2 }])
  assert.deepEqual(read('ult","id":"lxc-1","state":"works","reason":"ok"}\nnot json\n'), [{ t: 'result', id: 'lxc-1', state: 'works', reason: 'ok' }])
  assert.deepEqual(read('{"t":"done"}', true), [{ t: 'done' }])
})

test('a result line becomes a status; a fix is kept only on a refusal; unknown states are "not checked"', () => {
  assert.deepEqual(statusFromLine({ t: 'result', id: 'a', state: 'refused', reason: 'r', fix: 'add-key' }), { id: 'a', status: { state: 'refused', reason: 'r', fix: 'add-key' } })
  assert.deepEqual(statusFromLine({ t: 'result', id: 'a', state: 'works', reason: 'r', fix: 'add-key' }), { id: 'a', status: { state: 'works', reason: 'r' } })
  assert.equal(statusFromLine({ t: 'result', id: 'a', state: 'weird', reason: '' })!.status.state, 'not-checked')
  assert.equal(statusFromLine({ t: 'start' }), null)
  assert.match(loginTitle(undefined, true), /checking/)
  assert.match(loginTitle({ state: 'refused', reason: 'Wrong key.' }, false), /^Saved login: refused\. Wrong key\.$/)
  assert.deepEqual(LOGIN_LEGEND.map(l => l.label), ['Works', 'Refused', 'No answer', 'Not checked'])
})

test('the keyboard: up/down stay in a column, left/right and Tab change column, empty columns are skipped', () => {
  const L: [number, number] = [5, 2]
  assert.deepEqual(moveCursor({ col: 0, row: 4 }, 'ArrowDown', L), { col: 0, row: 4 })
  assert.deepEqual(moveCursor({ col: 0, row: 0 }, 'ArrowUp', L), { col: 0, row: 0 })
  assert.deepEqual(moveCursor({ col: 0, row: 4 }, 'ArrowRight', L), { col: 1, row: 1 }, 'the row is kept as near as the other column allows')
  assert.deepEqual(moveCursor({ col: 1, row: 1 }, 'ArrowLeft', L), { col: 0, row: 1 })
  assert.deepEqual(moveCursor({ col: 0, row: 2 }, 'ArrowRight', [5, 0]), { col: 0, row: 2 }, 'an empty column is not entered')
  assert.deepEqual(tabSwitch({ col: 0, row: 3 }, false, L), { col: 1, row: 1 })
  assert.equal(tabSwitch({ col: 1, row: 0 }, false, L), null, 'Tab from the last column leaves the list')
  assert.deepEqual(tabSwitch({ col: 1, row: 0 }, true, L), { col: 0, row: 0 })
  assert.equal(tabSwitch({ col: 0, row: 0 }, true, L), null)
  assert.deepEqual(settleCursor({ col: 1, row: 4 }, [3, 0]), { col: 0, row: 2 }, 'a filter that empties the column moves the cursor')
})

test('the picker renders two columns with counts, the legend at the top, and no key fix without its action', () => {
  const hosts = [h('lxc-1', 'running', { node: 'node-b' }), h('lxc-2', 'stopped', { ip: null }), h('lxc-3', 'running')]
  const html = renderToStaticMarkup(
    <HostPalette hosts={hosts} openIds={new Set()} loading={false} onOpen={() => {}} onRemove={() => {}} onAddManual={() => {}} onClose={() => {}} />,
  )
  assert.match(html, /aria-label="Running: 2"/)
  assert.match(html, /aria-label="Stopped: 1"/)
  const [running, stopped] = html.split('aria-label="Stopped: 1"')
  assert.ok(running.includes('lxc-1') && running.includes('lxc-3') && !running.includes('>lxc-2<'))
  assert.ok(stopped.includes('>lxc-2<'))
  assert.ok(html.indexOf('Not checked') < html.indexOf('aria-label="Running'), 'the legend sits above the lists')
  assert.match(html, /title="Saved login: not checked yet"/)
  assert.doesNotMatch(html, /Add HyperProx&#x27;s key/)
})
