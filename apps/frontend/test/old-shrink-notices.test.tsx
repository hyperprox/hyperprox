// What an older HyperProx left of a disk it made smaller: told on the guest's page until the person puts it away.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/old-shrink-notices.test.tsx
import { test } from 'node:test'
import assert from 'node:assert/strict'
import './css-stub'
import { renderToStaticMarkup } from 'react-dom/server'
import { OldShrinkNotices } from '../components/guest-config/OldShrinkNotices'

test('told, with a button to put it away; one that was put away stays away, and other words are told again', () => {
  const g = globalThis as any, had = g.localStorage
  try {
    g.localStorage = { getItem: () => null, setItem: () => {} }
    assert.match(renderToStaticMarkup(<OldShrinkNotices texts={['kept: a']} />), /kept: a.*Do not show this again/)
    g.localStorage = { getItem: () => JSON.stringify(['kept: a']), setItem: () => {} }
    const h = renderToStaticMarkup(<OldShrinkNotices texts={['kept: a', 'kept: b']} />)
    assert.ok(!h.includes('kept: a')); assert.ok(h.includes('kept: b'))
    g.localStorage = { getItem: () => 'not json', setItem: () => {} }
    assert.match(renderToStaticMarkup(<OldShrinkNotices texts={['kept: a']} />), /kept: a/)
  } finally { g.localStorage = had }
})
