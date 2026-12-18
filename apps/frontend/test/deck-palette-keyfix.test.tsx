// The host picker's "Refused" row: its "Add HyperProx's key" opens the same add-key panel a refused pane shows,
// for that host. Invented names and documentation addresses.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/deck-palette-keyfix.test.tsx
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { offersKeyFix } from '../components/terminal/HostPalette'
import { KeyFixDialog, pickerRefusalText } from '../components/terminal/KeyFixPanel'

test('a red row offers the key fix only for an add-key refusal, and only when the page gives the action', () => {
  assert.equal(offersKeyFix({ state: 'refused', reason: 'Wrong key.', fix: 'add-key' }, true), true)
  assert.equal(offersKeyFix({ state: 'refused', reason: 'Wrong key.', fix: 'add-key' }, false), false)
  assert.equal(offersKeyFix({ state: 'refused', reason: 'Wrong key.' }, true), false, 'no fix the API can make')
  assert.equal(offersKeyFix({ state: 'works', reason: 'ok', fix: 'add-key' }, true), false)
  assert.equal(offersKeyFix(undefined, true), false)
})

test('the dialog is the same add-key panel, for that host, with the check\'s reason', () => {
  const html = renderToStaticMarkup(
    <KeyFixDialog host={{ id: 'lxc-node-a-105', name: 'web-test' }} reason="Every saved key was refused." onFixed={() => {}} onClose={() => {}} />,
  )
  assert.match(html, /data-testid="key-fix-dialog"/)
  assert.match(html, /data-host="lxc-node-a-105"/)
  assert.match(html, /aria-label="Add HyperProx&#x27;s key to web-test"/)
  assert.match(html, /data-testid="key-fix-panel"/, 'the existing panel, not a copy')
  assert.match(html, /This machine refused HyperProx&#x27;s key\./)
  assert.match(html, /could not sign in to web-test with its saved login\. Every saved key was refused\./)
  assert.equal(pickerRefusalText('web-test'), 'The login check could not sign in to web-test with its saved login.')
})

test('the terminal page wires the picker\'s action to the dialog, and the dialog to the key-fix route via the panel', () => {
  const page = readFileSync(new URL('../app/terminal/page.tsx', import.meta.url), 'utf8')
  assert.match(page, /onAddHyperProxKey=\{\(host, reason\) => setKeyFixFor\(/)
  assert.match(page, /<KeyFixDialog[\s\S]*?host=\{keyFixFor\.host\}/)
  const palette = readFileSync(new URL('../components/terminal/HostPalette.tsx', import.meta.url), 'utf8')
  assert.match(palette, /onAddHyperProxKey!\(host, status\?\.reason\)/)
  const panel = readFileSync(new URL('../components/terminal/KeyFixPanel.tsx', import.meta.url), 'utf8')
  assert.match(panel, /\/api\/terminal\/hosts\/\$\{encodeURIComponent\(hostId\)\}\/key-fix/)
})
