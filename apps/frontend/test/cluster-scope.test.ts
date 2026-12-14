// Which cluster a page is for, and where each Cluster page lives for it (lib/cluster-scope.ts).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { scopeOf, scopedHref, homeEquivalent, navActive, remoteCapable, toolsHref } from '../lib/cluster-scope'
import { pageClusterId } from '../lib/api'

const ID = 'c0123456789'.slice(0, 11) // c + 10 hex digits
const R = `/clusters/${ID}`

test('the path names the cluster; home pages and the cluster list name none', () => {
  assert.equal(scopeOf(R), ID)
  assert.equal(scopeOf(`${R}/storage`), ID)
  assert.equal(scopeOf('/dashboard'), null)
  assert.equal(scopeOf('/clusters'), null)
  assert.equal(scopeOf('/clusters/add'), null)
  assert.equal(scopeOf('/clusters/not-an-id/storage'), null)
  // The API client and the menu must agree, or a page could show one cluster and send its calls to another.
  for (const p of [R, `${R}/updates`, '/clusters', '/clusters/add', '/infrastructure']) assert.equal(scopeOf(p), pageClusterId(p), p)
})

test('Cluster pages follow the chosen cluster: remote pages where they exist, the plain "not yet" page where they do not', () => {
  assert.equal(scopedHref('/dashboard', ID), R)
  assert.equal(scopedHref('/infrastructure', ID), `${R}/infrastructure`)
  assert.equal(scopedHref('/storage', ID), `${R}/storage`)
  assert.equal(scopedHref('/updates', ID), `${R}/updates`)
  assert.equal(scopedHref('/backups', ID), `${R}/backups`)
  assert.equal(scopedHref('/ha', ID), `${R}/ha`)
  assert.equal(remoteCapable('/storage'), true)
  assert.equal(remoteCapable('/ha'), false)
})

test('HyperProx-wide pages and the home cluster are never rewritten', () => {
  for (const h of ['/clusters', '/settings', '/dns', '/proxy', '/plugins', '/terminal', '/ai']) assert.equal(scopedHref(h, ID), h)
  assert.equal(scopedHref('/storage', null), '/storage')
  assert.equal(scopedHref('/storage', 'home'), '/storage')
  assert.equal(scopedHref('/storage', 'c-bad'), '/storage')
})

test('a remote path maps back to the home page it stands for, for the switcher and the menu highlight', () => {
  assert.equal(homeEquivalent(R), '/dashboard')
  assert.equal(homeEquivalent(`${R}/`), '/dashboard')
  assert.equal(homeEquivalent(`${R}/infrastructure`), '/infrastructure')
  assert.equal(homeEquivalent('/storage'), '/storage')
  assert.equal(navActive(`${R}/storage`, '/storage', ID), true)
  assert.equal(navActive(`${R}/storage`, '/infrastructure', ID), false)
  assert.equal(navActive(R, '/dashboard', ID), true)
  assert.equal(navActive('/storage', '/storage', null), true)
  // switching cluster on Storage lands on Storage
  assert.equal(scopedHref(homeEquivalent(`${R}/storage`), 'c9999999999'), '/clusters/c9999999999/storage')
})

test('the server tools keep ?tab=', () => {
  assert.equal(toolsHref(ID), `${R}?tab=guests`)
  assert.equal(toolsHref(ID, 'settings'), `${R}?tab=settings`)
})
