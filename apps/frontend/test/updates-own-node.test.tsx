// A node that may be the one HyperProx runs on: the page says so before the Reboot button, not after it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const src = readFileSync(join(__dirname, '../app/updates/page.tsx'), 'utf8')
const between = (a: string, b: string) => { const i = src.indexOf(a); assert.ok(i >= 0, a); return src.slice(i, src.indexOf(b, i)) }

test('the reboot dialog warns before its button that HyperProx could not check, and what may have to be cleared by hand', () => {
  const said = between('{reboot.maybeSelf && (', 'onClick={() => void doReboot()}').replace(/\s+/g, ' ')
  assert.match(said, /could not check whether it runs on this node/); assert.match(said, /ceph osd unset noout/); assert.match(said, /node-maintenance disable \{reboot\.node\}/)
})
test('the short "Update now?" question shows that warning of the plan too', () => {
  assert.match(between('{simpleConfirm && (', 'answerSimple(true)'), /could not check whether it runs in'\)\)\.map/)
})
