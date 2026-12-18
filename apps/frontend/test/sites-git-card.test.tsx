// The Websites card's GitLab block: a good answer reads in the success colour, a refusal in the alert colour, and the
// picker's inputs use the app's input style (the .field class is the label wrapper, not an input).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/sites-git-card.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { GitMessage, GitPicker } from '../components/sites/GitSource'

const src = readFileSync(new URL('../components/sites/GitSource.tsx', import.meta.url), 'utf8')
const card = readFileSync(new URL('../components/sites/SiteUpdatesCard.tsx', import.meta.url), 'utf8')

test('"Connected. The first pull worked." is a success, not an error', () => {
  const ok = renderToStaticMarkup(<GitMessage msg={{ text: 'Connected. The first pull worked.', ok: true }} />)
  assert.match(ok, /var\(--good\)/); assert.match(ok, /role="status"/); assert.doesNotMatch(ok, /crit/)
  const bad = renderToStaticMarkup(<GitMessage msg={{ text: 'GitLab is restarting or unavailable. Try again in a minute.', ok: false }} />)
  assert.match(bad, /var\(--crit-soft\)/); assert.match(bad, /role="alert"/)
  // Every message on the card goes through GitMessage; none picks its colour from the wording.
  assert.doesNotMatch(src, /\{msg\}<\/span>/); assert.doesNotMatch(src, /\.test\(msg\)/)
  assert.match(src, /'Connected\. The first pull worked\.'/)
})

test('the project search, branch and folder inputs use the app input style', () => {
  const html = renderToStaticMarkup(<GitPicker value={{ project: { id: 1, path: 'team/docs', defaultBranch: 'main' }, branch: 'main', dir: '' }} onChange={() => {}} />)
  const inputs = html.match(/<input[^>]*>/g) ?? []
  assert.equal(inputs.length, 3)
  for (const i of inputs) { assert.match(i, /class="input"/); assert.doesNotMatch(i, /class="field"/) }
  assert.doesNotMatch(src, /<(input|select) className=\{styles\.field\}/)
})

test('the updates card says "Operating-system packages are on the Updates page" itself, once', () => {
  assert.equal(card.match(/Operating-system packages are on the/g)?.length, 1)
  assert.match(card, /c\.source === 'gitlab' \? 'Updates from GitLab'/)
})

test('polling because GitLab blocks local webhooks is neutral: no warn tone, the admin hint folded behind "Want instant updates?"', () => {
  assert.match(src, /info\.mode === 'webhook' \? 'good' : info\.modeHint \? 'accent' : 'warn'/)
  assert.match(src, /\{info\.modeHint && <details[^>]*><summary[^>]*>Want instant updates\?<\/summary>/)
})
