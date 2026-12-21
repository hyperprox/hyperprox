// The Google Workspace pieces of the DNS page, rendered to HTML: the dialog's first step, the preview (another mail
// host listed as replaced, with its warning and tick box; an SPF change showing what it was), and the Check rows
// (OK / Missing / Wrong, and how many public resolvers see each record). Invented domains only.
//   cd apps/frontend && node ../api/node_modules/tsx/dist/cli.mjs --tsconfig test/tsconfig.json --test test/dns-gworkspace.test.tsx
import "./css-stub"
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { CheckRows, GoogleWorkspaceDialog, PlanList, WriteReportView, writeReport, type GwsCheck, type GwsPlan } from '../components/dns/GoogleWorkspace'

const noop = () => {}

const plan = (o: Partial<GwsPlan> = {}): GwsPlan => ({
  domain: 'example.com', provider: 'godaddy', legacyMx: false, needsMxConfirm: true, notes: [], planId: 'p1', nothingToDo: false,
  foreignMx: [{ data: 'mx1.mailhost.example.net', priority: 10 }],
  changes: [
    { action: 'remove', type: 'MX', name: '@', value: 'mx1.mailhost.example.net', priority: 10, warn: true, why: 'Mail for example.com goes to mx1.mailhost.example.net today.' },
    { action: 'add', type: 'MX', name: '@', value: 'smtp.google.com', priority: 1, why: "Google Workspace's mail server." },
    { action: 'change', type: 'TXT', name: '@', value: 'v=spf1 a include:_spf.google.com ~all', was: 'v=spf1 a ~all', why: 'Google is added to the SPF record.' },
    { action: 'keep', type: 'TXT', name: '_dmarc', value: 'v=DMARC1; p=none', why: 'Already has DMARC.' },
  ],
  ...o,
})

test('the dialog opens on the form: the verification code is asked for, DKIM and DMARC are optional and off', () => {
  const html = renderToStaticMarkup(<GoogleWorkspaceDialog domain="example.com" providerLabel="GoDaddy" onClose={noop} onDone={noop} />)
  assert.match(html, /Set up Google Workspace/)
  assert.match(html, /google-site-verification=/)
  assert.match(html, /Add the DKIM key too \(optional\)/)
  assert.match(html, /Add a DMARC record \(optional\)/)
  assert.match(html, /only watches \(p=none\)/)
  assert.ok(!/<input type="checkbox" checked/.test(html), 'DKIM and DMARC start off')
  assert.match(html, /Nothing is written until you have seen the changes/)
})

test('the preview: another mail host is listed as replaced, with a warning and an unticked box; SPF shows what it was', () => {
  const html = renderToStaticMarkup(<PlanList plan={plan()} domain="example.com" replaceMx={false} onReplaceMx={noop} />)
  const order = ['Will be replaced', 'Change', 'Add', 'Already right'].map(w => html.indexOf(`aria-label="${w}"`))
  assert.ok(order.every((v, i) => v >= 0 && (i === 0 || v > order[i - 1])), `groups in order: ${order}`)
  assert.match(html, /role="alert"/)
  assert.match(html, /goes to mx1\.mailhost\.example\.net today/)
  assert.match(html, /Replace them: send mail to Google from now on/)
  assert.match(html, /was: v=spf1 a ~all/)
  assert.match(html, /1 smtp\.google\.com/)
  const none = renderToStaticMarkup(<PlanList plan={plan({ needsMxConfirm: false, foreignMx: [], nothingToDo: true, changes: [] })} domain="example.com" replaceMx={false} onReplaceMx={noop} />)
  assert.match(none, /Nothing will be written/)
  assert.ok(!/Replace them/.test(none))
})

test('the Check rows: OK with resolvers still catching up, Wrong, and an optional DMARC', () => {
  const check: GwsCheck = { domain: 'example.com', setUp: true, setUpAt: '2026-01-01T00:00:00Z', rows: [
    { key: 'mx', label: 'Mail server (MX)', name: '@', state: 'ok', words: 'Mail goes to Google.',
      resolvers: [{ id: '1.1.1.1', label: 'Cloudflare', state: 'ok' }, { id: '8.8.8.8', label: 'Google', state: 'wrong' }, { id: '9.9.9.9', label: 'Quad9', state: null }] },
    { key: 'spf', label: 'Sender check (SPF)', name: '@', state: 'wrong', words: 'The SPF record does not include Google yet.', resolvers: [] },
    { key: 'dmarc', label: 'DMARC', name: '_dmarc', state: 'missing', optional: true, words: 'No DMARC record. Optional.', resolvers: [] },
  ] }
  const html = renderToStaticMarkup(<CheckRows check={check} domain="example.com" />)
  assert.match(html, />OK</); assert.match(html, />Wrong</); assert.match(html, />Optional</)
  assert.match(html, /1 of 3<\/b> see it yet/)
  assert.match(html, /Quad9: no answer/)
  assert.match(html, /_dmarc\.example\.com/)
})

test('a run that stopped part way shows which record sets were written, where it stopped and what was not', () => {
  const e = { message: 'Stopped at TXT google._domainkey', body: { code: 'partial_write', written: ['TXT @'], failed: 'TXT google._domainkey', notWritten: ['MX @'] } }
  const r = writeReport(e)!
  assert.deepEqual(r, { written: ['TXT @'], failed: 'TXT google._domainkey', notWritten: ['MX @'] })
  const html = renderToStaticMarkup(<WriteReportView report={r} />)
  assert.match(html, /Written:<\/span> <span class="font-mono">TXT @/)
  assert.match(html, /Stopped at:<\/span> <span class="font-mono">TXT google._domainkey/)
  assert.match(html, /Not written:<\/span> <span class="font-mono">MX @/)
  assert.doesNotMatch(html, /partly written/)
  const p = writeReport({ body: { code: 'partial_write', written: [], failed: 'MX @', notWritten: [], partlyWritten: true } })!
  assert.equal(p.partly, true)
  assert.match(renderToStaticMarkup(<WriteReportView report={p} />), /may be partly written/)
  assert.equal(writeReport({ body: { code: 'bad_verification' } }), null)
  assert.match(renderToStaticMarkup(<WriteReportView report={r} undo />), /Put back/)
})
