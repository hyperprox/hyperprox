// The app shell's pure rules (lib/shell-nav.ts): folding menu sections and remembering them per person, the command
// palette's search, keys and actions, the Infrastructure page's palette links, the phone drawer's keyboard rules, the
// vault lock button's state and the account menu's contents.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  OPEN_BY_DEFAULT, sectionOf, parseFolds, isOpen, toggleFold, openSection, foldKey, railKey,
  fuzzyScore, searchPalette, moveActive, isPaletteChord, isSlashChord, resourceEntries, actionEntries, infraParams,
  drawerKey, trapTab, reachable, drawerOwnsKey, withoutCreate, lockState, lockConfirmText, initials, accountItems, type PaletteEntry,
} from '../lib/shell-nav'

const SECTIONS = [
  { id: 'overview', label: 'Overview', items: [{ href: '/dashboard' }, { href: '/monitoring' }] },
  { id: 'cluster', label: 'Cluster', items: [{ href: '/infrastructure' }, { href: '/storage' }] },
  { id: 'system', label: 'System', items: [{ href: '/settings' }] },
]

// ── folding sections and their memory ──

test('a page belongs to the section of its longest matching link; the dashboard only matches itself', () => {
  assert.equal(sectionOf(SECTIONS, '/storage'), 'cluster')
  assert.equal(sectionOf(SECTIONS, '/settings/users'), 'system')
  assert.equal(sectionOf(SECTIONS, '/dashboard'), 'overview')
  assert.equal(sectionOf(SECTIONS, '/dashboard/x'), null)
  assert.equal(sectionOf(SECTIONS, '/nowhere'), null)
})

test('someone who never folded anything sees Overview and Cluster open and the rest folded', () => {
  assert.deepEqual(OPEN_BY_DEFAULT, ['overview', 'cluster'])
  assert.equal(isOpen({}, 'overview'), true)
  assert.equal(isOpen({}, 'cluster'), true)
  assert.equal(isOpen({}, 'network'), false)
})

test('folding flips one section and leaves the others; a choice beats the default', () => {
  const a = toggleFold({}, 'overview')
  assert.deepEqual(a, { overview: false })
  assert.equal(isOpen(a, 'overview'), false)
  assert.equal(isOpen(a, 'cluster'), true)
  const b = toggleFold(a, 'network')
  assert.deepEqual(b, { overview: false, network: true })
  assert.deepEqual(toggleFold(b, 'overview'), { overview: true, network: true })
})

test('what is remembered survives a round trip through storage; anything unreadable is nothing', () => {
  const folds = toggleFold(toggleFold({}, 'cluster'), 'apps')
  assert.deepEqual(parseFolds(JSON.stringify(folds)), folds)
  assert.deepEqual(parseFolds(null), {})
  assert.deepEqual(parseFolds(''), {})
  assert.deepEqual(parseFolds('{nope'), {})
  assert.deepEqual(parseFolds('[true]'), {})
  assert.deepEqual(parseFolds('"x"'), {})
  assert.deepEqual(parseFolds('{"a":true,"b":"yes","c":false}'), { a: true, c: false }, 'non-boolean values are dropped')
})

test('going to a page opens its section only, and an open section is left as the same object', () => {
  const folded = { cluster: false, network: false }
  assert.deepEqual(openSection(folded, 'cluster'), { cluster: true, network: false })
  const open = { cluster: true }
  assert.equal(openSection(open, 'cluster'), open)
  assert.equal(openSection(folded, null), folded)
  const none = {}
  assert.equal(openSection(none, 'overview'), none, 'open by default counts as open')
  assert.deepEqual(openSection({}, 'apps'), { apps: true })
})

test('each person keeps their own menu on a shared browser', () => {
  assert.notEqual(foldKey('a@example.test'), foldKey('b@example.test'))
  assert.equal(foldKey(), 'hyperprox-nav-folds:anon')
  assert.equal(railKey('a@example.test'), 'hyperprox-rail:a@example.test')
})

// ── command palette ──

const E = (id: string, label: string, extra: Partial<PaletteEntry> = {}): PaletteEntry => ({ id, label, kind: 'Page', hint: '', href: `/${id}`, ...extra })
const ENTRIES = [
  E('dashboard', 'Dashboard'), E('infrastructure', 'Infrastructure', { keywords: 'nodes guests vms' }),
  E('storage', 'Storage', { keywords: 'ceph disks' }), E('settings', 'Settings', { kind: 'Setting' }),
]

test('fuzzy matching: substrings beat scattered letters, word starts beat the middle, two stray letters match nothing', () => {
  assert.ok(fuzzyScore('infra', 'Infrastructure')! > fuzzyScore('infr', 'In Front Room')!)
  assert.ok(fuzzyScore('stor', 'Storage')! > fuzzyScore('stor', 'Restore old')!)
  assert.ok(fuzzyScore('dash', 'Dashboard')! > fuzzyScore('dash', 'Old dashboard')!)
  assert.equal(fuzzyScore('zq', 'Dashboard'), null)
  assert.equal(fuzzyScore('xyz', 'Dashboard'), null)
  assert.equal(fuzzyScore('', 'Dashboard'), 0)
  assert.ok(fuzzyScore('infst', 'Infrastructure')! > 0, 'letters in order match')
})

test('palette search: every word must match, the label beats a keyword, an empty query lists everything in order', () => {
  assert.deepEqual(searchPalette(ENTRIES, '').map(e => e.id), ['dashboard', 'infrastructure', 'storage', 'settings'])
  assert.equal(searchPalette(ENTRIES, 'stor')[0].id, 'storage')
  assert.equal(searchPalette(ENTRIES, 'ceph')[0].id, 'storage', 'keywords find a page')
  assert.equal(searchPalette(ENTRIES, 'nodes')[0].id, 'infrastructure')
  assert.deepEqual(searchPalette(ENTRIES, 'storage zzzz'), [], 'every word must match')
  assert.equal(searchPalette(ENTRIES, '', 2).length, 2)
})

test('arrows wrap, Home and End jump, an empty list stays at 0', () => {
  assert.equal(moveActive(0, 3, 'ArrowDown'), 1)
  assert.equal(moveActive(2, 3, 'ArrowDown'), 0)
  assert.equal(moveActive(0, 3, 'ArrowUp'), 2)
  assert.equal(moveActive(1, 3, 'Home'), 0)
  assert.equal(moveActive(0, 3, 'End'), 2)
  assert.equal(moveActive(5, 0, 'ArrowDown'), 0)
})

test('Ctrl+K or Cmd+K opens it from anywhere; "/" only when nobody is typing', () => {
  const k = { key: 'k', ctrlKey: true, metaKey: false, altKey: false }
  assert.equal(isPaletteChord(k), true)
  assert.equal(isPaletteChord({ ...k, ctrlKey: false, metaKey: true }), true)
  assert.equal(isPaletteChord({ ...k, key: 'K' }), true)
  assert.equal(isPaletteChord({ ...k, altKey: true }), false)
  assert.equal(isPaletteChord({ ...k, ctrlKey: false }), false)
  const slash = { key: '/', ctrlKey: false, metaKey: false, altKey: false }
  assert.equal(isSlashChord(slash, { tagName: 'BODY' }), true)
  assert.equal(isSlashChord(slash, null), true)
  assert.equal(isSlashChord(slash, { tagName: 'INPUT' }), false)
  assert.equal(isSlashChord(slash, { tagName: 'TEXTAREA' }), false)
  assert.equal(isSlashChord(slash, { tagName: 'DIV', isContentEditable: true }), false)
  assert.equal(isSlashChord({ ...slash, ctrlKey: true }, null), false)
})

test('nodes and guests become palette entries that filter the Infrastructure page; templates are left out', () => {
  const rows = resourceEntries([
    { type: 'node', node: 'n1', status: 'online' },
    { type: 'lxc', vmid: 101, name: 'web', node: 'n1' },
    { type: 'qemu', vmid: 102, node: 'n2' },
    { type: 'qemu', vmid: 9000, name: 'tpl', template: 1 },
    { type: 'storage', node: 'n1' },
  ])
  assert.deepEqual(rows.map(r => [r.kind, r.label, r.href]), [
    ['Node', 'n1', '/infrastructure?node=n1'],
    ['Guest', 'web', '/infrastructure?q=101'],
    ['Guest', '102', '/infrastructure?q=102'],
  ])
  assert.equal(rows[1].hint, 'Container 101 on n1')
  assert.deepEqual(resourceEntries(null), [])
})

test('the palette offers actions, each only to the people who may run it', () => {
  const ids = (role?: Parameters<typeof actionEntries>[0]['role'], locked = false) => actionEntries({ role, locked }).map(a => a.id)
  assert.deepEqual(ids('owner'), ['action:lock-vault', 'action:new-lxc', 'action:new-qemu', 'action:open-ai', 'action:alerts', 'action:sign-out'])
  assert.deepEqual(ids('admin'), ids('owner'))
  assert.deepEqual(ids('operator'), ['action:open-ai', 'action:alerts', 'action:sign-out'])
  assert.deepEqual(ids('viewer'), ['action:open-ai', 'action:alerts', 'action:sign-out'])
  assert.ok(!ids('admin', true).includes('action:lock-vault'), 'a locked vault cannot be locked again')
  for (const a of actionEntries({ role: 'owner' })) {
    assert.equal(a.kind, 'Action')
    assert.ok(!!a.href !== !!a.action, `${a.id} either goes somewhere or does something`)
  }
})

test('actions are found by what people type', () => {
  const all = [...actionEntries({ role: 'admin' }), ...ENTRIES]
  assert.equal(searchPalette(all, 'lock')[0].id, 'action:lock-vault')
  assert.equal(searchPalette(all, 'sign out')[0].id, 'action:sign-out')
  assert.equal(searchPalette(all, 'logout')[0].id, 'action:sign-out')
  assert.equal(searchPalette(all, 'new container')[0].id, 'action:new-lxc')
  assert.equal(searchPalette(all, 'create vm')[0].id, 'action:new-qemu')
  assert.equal(searchPalette(all, 'ai')[0].id, 'action:open-ai')
  assert.equal(searchPalette(all, 'alerts')[0].id, 'action:alerts')
})

test('the Infrastructure page reads the palette links: a search, a node, and which create dialog', () => {
  assert.deepEqual(infraParams('?q=101'), { q: '101', node: null, create: null })
  assert.deepEqual(infraParams('node=n%201'), { q: null, node: 'n 1', create: null })
  assert.deepEqual(infraParams('?new=lxc'), { q: null, node: null, create: 'lxc' })
  assert.deepEqual(infraParams('?new=qemu'), { q: null, node: null, create: 'qemu' })
  assert.equal(infraParams('?new=docker').create, null, 'anything else opens nothing')
  assert.deepEqual(infraParams(''), { q: null, node: null, create: null })
  for (const a of actionEntries({ role: 'admin' })) if (a.href?.startsWith('/infrastructure?')) assert.ok(infraParams(a.href.slice(a.href.indexOf('?'))).create)
})

// ── the phone drawer ──

test('Escape closes an open drawer and nothing else', () => {
  assert.equal(drawerKey('Escape', true), 'close')
  assert.equal(drawerKey('Escape', false), null)
  assert.equal(drawerKey('Enter', true), null)
  assert.equal(drawerKey('Tab', true), null)
})

test('Tab stays inside an open drawer: it wraps at both ends and pulls focus back in from outside', () => {
  assert.equal(trapTab(4, 5, false), 0, 'Tab from the last goes to the first')
  assert.equal(trapTab(0, 5, true), 4, 'Shift+Tab from the first goes to the last')
  assert.equal(trapTab(2, 5, false), null, 'in the middle the browser moves focus')
  assert.equal(trapTab(2, 5, true), null)
  assert.equal(trapTab(-1, 5, false), 0, 'focus outside comes back to the first')
  assert.equal(trapTab(-1, 5, true), 4)
  assert.equal(trapTab(0, 1, false), 0, 'one control keeps focus')
  assert.equal(trapTab(0, 0, false), null, 'nothing to focus')
})

// ── the vault lock button ──

test('the lock button: only an admin or the owner can lock an unlocked vault', () => {
  assert.equal(lockState({ status: null }).kind, 'checking')
  assert.equal(lockState({ status: null, stalled: true }).kind, 'unreachable')
  assert.deepEqual([lockState({ status: { locked: true }, role: 'owner' }).kind, lockState({ status: { locked: true }, role: 'owner' }).canLock], ['locked', false])
  assert.equal(lockState({ status: { locked: false }, role: 'admin' }).canLock, true)
  assert.equal(lockState({ status: { locked: false }, role: 'owner' }).canLock, true)
  const op = lockState({ status: { locked: false }, role: 'operator' })
  assert.deepEqual([op.kind, op.canLock], ['unlocked', false])
})

test('locking asks first only while a job runs', () => {
  assert.equal(lockConfirmText([]), null)
  assert.equal(lockConfirmText(null), null)
  assert.match(lockConfirmText(['HyperProx update'])!, /^A job is still running \(HyperProx update\)\. Locking now can stop it half way\.$/)
  assert.match(lockConfirmText(['a', 'b', 'c', 'd'])!, /^4 jobs are still running \(a, b, c\)/)
})

// ── the account menu ──

test('initials and the menu contents', () => {
  assert.equal(initials('jane.doe@example.test'), 'JD')
  assert.equal(initials('admin@example.test'), 'AD')
  assert.equal(initials(''), '?')
  assert.equal(initials(undefined), '?')
  assert.deepEqual(accountItems().map(i => i.id), ['settings', 'sign-out'])
  assert.equal(accountItems()[0].href, '/settings')
})

test('the drawer focus trap skips controls that are not drawn (the fold button is display:none on a phone)', () => {
  const el = (name: string, drawn: boolean, inHidden = false) => ({ name, closest: (sel: string) => (sel === '[hidden]' && inHidden ? {} : null), getClientRects: () => ({ length: drawn ? 1 : 0 }) })
  const got = reachable([el('fold', false), el('close', true), el('folded-link', true, true), el('dashboard', true)])
  assert.deepEqual(got.map(e => e.name), ['close', 'dashboard'], 'first focus goes to the visible close button')
  // Tab from the last reachable control wraps to a control that can take focus.
  assert.equal(got[trapTab(got.length - 1, got.length, false)!].name, 'close')
  assert.equal(got[trapTab(0, got.length, true)!].name, 'dashboard')
})

test('the drawer leaves keys alone when another dialog has them', () => {
  assert.equal(drawerOwnsKey({ defaultPrevented: false }, false), true)
  assert.equal(drawerOwnsKey({ defaultPrevented: true }, false), false, 'the palette already handled Tab or Escape')
  assert.equal(drawerOwnsKey({ defaultPrevented: false }, true), false, 'focus is in another modal dialog')
})

test('the one-off ?new= is taken out of the Infrastructure address, other filters stay', () => {
  assert.equal(withoutCreate('/infrastructure', '?new=lxc'), '/infrastructure')
  assert.equal(withoutCreate('/infrastructure', '?q=101&new=qemu&node=a'), '/infrastructure?q=101&node=a')
  assert.equal(withoutCreate('/infrastructure', ''), '/infrastructure')
})
