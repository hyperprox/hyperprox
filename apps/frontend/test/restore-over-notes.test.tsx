// What a restore over a guest loses for good is said on both restore pages, above the field that confirms it.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/restore-over-notes.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { OverNotes } from '../components/backups/OverNotes'

test('snapshots are not in the backup made first; for a container, nor in either backup are the files .pxarexclude lists', () => {
  const ct = renderToStaticMarkup(<OverNotes container />), vm = renderToStaticMarkup(<OverNotes container={false} />)
  for (const h of [ct, vm]) assert.match(h, /snapshots are deleted, and they are not in the backup made first/)
  assert.match(ct, /\.pxarexclude file in the container lists are in neither backup/); assert.doesNotMatch(vm, /pxarexclude/)
})

test('both pages say it before the confirmation', () => {
  for (const [file, confirm] of [['backups/ContentsTab.tsx', ') to replace it'], ['plugins/pbs/PbsBackups.tsx', '>Type its name (']]) {
    const s = readFileSync(path.join(__dirname, '..', 'components', file), 'utf8'), at = s.indexOf('<OverNotes container={')
    assert.ok(at > 0 && at < s.indexOf(confirm), file)
  }
})
