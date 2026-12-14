// The Redirects panel: what the form understands of a typed address, the job's steps in words, and what each
// kind of visitor sees. Rendered statically; no request is made.
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { renderToStaticMarkup } from 'react-dom/server'
import { readTarget, shortAddress, jobHeadline, jobIsOpen, certWords, CODE_CHOICES, type RedirectJob } from '../lib/redirects-view'
import { JobSteps, RedirectsPanel } from '../components/proxy/RedirectsPanel'

test('the form reads a long address and keeps the path whole', () => {
  const url = `https://Other.Example.net:8443/${'long/'.repeat(60)}x.html?a=1&b=2`
  const r = readTarget(url)
  assert.ok(r.ok)
  if (r.ok) { assert.equal(r.scheme, 'https'); assert.equal(r.host, 'other.example.net:8443'); assert.equal(r.path, url.slice(url.indexOf('/long'))) }
})

test('the form says what is wrong, in words, and nothing for an empty box', () => {
  const empty = readTarget('  ')
  assert.ok(!empty.ok && empty.empty)
  for (const [raw, word] of [['example.net/x', /http:\/\//], ['https://', /host name/], ['https://u:p@example.net', /user name/], ['https://example.net/a;b', /%3B/]] as const) {
    const r = readTarget(raw)
    assert.ok(!r.ok && !r.empty && word.test(r.message), raw)
  }
})

test('codes: 302 first as the default, 301/307/308 offered, nothing else', () => {
  assert.deepEqual(CODE_CHOICES.map(c => c.code), [302, 307, 301, 308])
})

test('a long address is shortened in the middle for a card, never the ends', () => {
  const long = `https://example.net/${'a'.repeat(300)}?token=END`
  const s = shortAddress(long, 80)
  assert.ok(s.length <= 80 && s.startsWith('https://example.net/') && s.endsWith('token=END') && s.includes('…'))
  assert.equal(shortAddress('https://example.net/x'), 'https://example.net/x')
})

const job = (over: Partial<RedirectJob> = {}): RedirectJob => ({
  id: 'j', domain: 'go.example.com', target: 'https://other.example.net/x', state: 'running', message: 'Setting up go.example.com…', hostId: null,
  steps: [
    { id: 'dns', label: 'DNS record', state: 'done', detail: 'A go.example.com → 203.0.113.9' },
    { id: 'host', label: 'Redirect in NPM', state: 'done', detail: '' },
    { id: 'propagation', label: 'DNS spreading', state: 'running', detail: 'waiting for go.example.com to resolve (20s so far)' },
    { id: 'certificate', label: "Let's Encrypt certificate", state: 'pending', detail: '' },
    { id: 'secure', label: 'Force HTTPS and HSTS', state: 'pending', detail: '' },
    { id: 'verify', label: 'Read back from NPM', state: 'pending', detail: '' },
  ], ...over,
})

test('while DNS is pending the steps show it, with the detail and the current step marked', () => {
  const html = renderToStaticMarkup(<JobSteps job={job()} />)
  assert.match(html, /DNS spreading/); assert.match(html, /waiting for go\.example\.com to resolve \(20s so far\)/)
  assert.match(html, /aria-current="step"/)
  assert.equal(jobHeadline(job()), 'DNS spreading (step 3 of 6)')
  assert.equal(jobIsOpen(job()), true)
})

test('a finished or stopped job is not open, and says so', () => {
  assert.equal(jobHeadline(job({ state: 'done' })), 'go.example.com is live')
  assert.equal(jobHeadline(job({ state: 'failed' })), 'Stopped: go.example.com')
  assert.equal(jobIsOpen(job({ state: 'failed' })), false); assert.equal(jobIsOpen(null), false)
})

test('certificate words: none, expiring, expired, forced HTTPS with HSTS', () => {
  const now = Date.parse('2030-01-01T00:00:00Z')
  const base = { sslForced: true, hsts: true }
  assert.deepEqual(certWords({ ...base, tls: { kind: 'none', certificateName: null, expiresAt: null } }, now), { text: 'no certificate', tone: 'warn' })
  assert.equal(certWords({ ...base, tls: { kind: 'certificate', certificateName: 'x', expiresAt: '2029-12-01 00:00:00' } }, now).tone, 'bad')
  assert.match(certWords({ ...base, tls: { kind: 'certificate', certificateName: 'x', expiresAt: '2030-01-11 00:00:00' } }, now).text, /10d left/)
  assert.deepEqual(certWords({ ...base, tls: { kind: 'certificate', certificateName: 'x', expiresAt: '2031-01-01 00:00:00' } }, now), { text: 'HTTPS + HSTS', tone: 'good' })
})

test('the panel: nothing for a non-admin; a way forward when no NPM is connected', () => {
  assert.equal(renderToStaticMarkup(<RedirectsPanel admin={false} instances={[{ id: 'npm', name: 'NPM', kind: 'npm' }]} />), '')
  const none = renderToStaticMarkup(<RedirectsPanel admin instances={[]} />)
  assert.match(none, /none is connected/); assert.match(none, /href="\/settings\?tab=proxy"/)
  const some = renderToStaticMarkup(<RedirectsPanel admin instances={[{ id: 'npm', name: 'NPM', kind: 'npm' }]} />)
  assert.match(some, /\+ New Redirect/); assert.match(some, /loading redirects/)
})
