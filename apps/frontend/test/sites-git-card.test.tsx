// The Websites card's GitLab block: a good answer reads in the success colour, a refusal in the alert colour, and the
// picker's inputs use the app's input style (the .field class is the label wrapper, not an input).
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/sites-git-card.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { renderToStaticMarkup } from 'react-dom/server'
import { GitMessage, GitPicker, GitCard, PlainHttpWarning } from '../components/sites/GitSource'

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

test('plain http: the warning names what travels unencrypted, and offers https only when GitLab answers there', () => {
  const offered = renderToStaticMarkup(<PlainHttpWarning p={{ clone: true, webhook: false, httpsUrl: 'https://git.example.test' }} busy={false} onHttps={() => {}} />)
  assert.match(offered, /role="alert"/); assert.match(offered, /deploy token crosses the network unencrypted/)
  assert.match(offered, /GitLab also answers on <span class="font-mono">https:\/\/git\.example\.test<\/span>/); assert.match(offered, />Use https<\/button>/)
  assert.doesNotMatch(offered, /webhook secret/)
  const none = renderToStaticMarkup(<PlainHttpWarning p={{ clone: true, webhook: true, httpsUrl: null }} busy={false} onHttps={() => {}} />)
  assert.doesNotMatch(none, /Use https/); assert.match(none, /did not answer on https/); assert.match(none, /webhook secret is unencrypted/)
})

const info = { repoPath: 'team/garden-site', branch: 'main', dir: '', webRoot: '/var/www/site', mode: 'webhook' as const, modeReason: 'GitLab tells HyperProx on every push.', releases: [] }
test('the card: Re-check and Disconnect for a linked site; a failed revoke shows what is still in GitLab with a Retry', () => {
  const linked = renderToStaticMarkup(<GitCard siteId="s1" siteName="Garden" git={info} adoptable onChange={() => {}} />)
  assert.match(linked, />Re-check<\/button>/); assert.match(linked, />Disconnect from GitLab<\/button>/)
  assert.doesNotMatch(linked, /Plain http warning/)
  const stuck = renderToStaticMarkup(<GitCard siteId="s1" siteName="Garden" git={{ ...info, revokeFailed: 'HyperProx could not remove the deploy token from team/garden-site in GitLab.' }} adoptable onChange={() => {}} />)
  assert.match(stuck, /aria-label="Not removed from GitLab"/); assert.match(stuck, /Still in GitLab: HyperProx could not remove the deploy token/)
  assert.match(stuck, />Retry<\/button>/); assert.doesNotMatch(stuck, />Disconnect from GitLab</)
  const http = renderToStaticMarkup(<GitCard siteId="s1" siteName="Garden" git={{ ...info, plainHttp: { clone: true, webhook: false, httpsUrl: null } }} adoptable onChange={() => {}} />)
  assert.match(http, /aria-label="Plain http warning"/)
})
