import { test } from 'node:test'
import assert from 'node:assert/strict'
import { effectivePublicUrl } from '../src/lib/notify/service'
import { toMessage } from '../src/lib/notify/render'

const installed = { HYPERPROX_PUBLIC_URL: 'https://192.0.2.10' }

test('the address saved in Settings wins over the install default, so it can always be changed from the page', () => {
  assert.equal(effectivePublicUrl(installed, 'https://hyperprox.example.com'), 'https://hyperprox.example.com')
})
test('with nothing saved the install default is used; clearing the saved one goes back to it', () => {
  assert.equal(effectivePublicUrl(installed, undefined), 'https://192.0.2.10')
  assert.equal(effectivePublicUrl({}, undefined), undefined)
})
test('a message links to the saved address, not the installed one', () => {
  const e: any = { type: 'updates.job.finished', severity: 'warning', title: 'Updates finished with problems', lines: ['0 of 1 item updated, 1 failed.'], link: '/updates' }
  const url = effectivePublicUrl(installed, 'https://hyperprox.example.com')
  const m: any = toMessage(e, { publicUrl: url, now: new Date('2026-12-02T16:00:00Z') })
  assert.match(JSON.stringify(m), /https:\/\/hyperprox\.example\.com\/updates/)
  assert.doesNotMatch(JSON.stringify(m), /192\.0\.2\.10/)
})

test('an address that opens away from home wins over a home-network one, whichever of the two it is', async () => {
  const { effectivePublicUrl } = await import('../src/lib/notify/service')
  const { isHomeNetworkUrl } = await import('../src/lib/notify/public-url')
  const pub = 'https://hyperprox.example.com', lan = 'https://10.20.0.5'
  assert.equal(effectivePublicUrl({ HYPERPROX_PUBLIC_URL: pub } as any, lan), pub)
  assert.equal(effectivePublicUrl({ HYPERPROX_PUBLIC_URL: lan } as any, pub), pub)
  assert.equal(effectivePublicUrl({ HYPERPROX_PUBLIC_URL: lan } as any, undefined), lan, 'better than no link at all')
  for (const u of [lan, 'http://172.20.1.1:3000', 'http://100.100.1.1', 'http://localhost', 'https://hyperprox', 'https://hyperprox.local', 'https://hp.home.arpa', 'http://[fd00::1]']) assert.equal(isHomeNetworkUrl(u), true, u)
  for (const u of [pub, 'https://8.8.8.8', 'http://172.32.0.1', 'https://homelab.example.org']) assert.equal(isHomeNetworkUrl(u), false, u)
})
