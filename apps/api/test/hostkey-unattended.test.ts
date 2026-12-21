// Unattended one-off commands trust a pin only if it is confirmed/verified or was already pinned at upgrade time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FakeBroker } from './fakes/fake-broker'
import { buildTestApp, signIn } from './fakes/app'
import { requestContext } from '../src/lib/auth'
import { recordPin, unattendedPinTrusted } from '../src/lib/hostkey-pins'

const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')

test('pins that existed before the first check stay trusted; a new unconfirmed pin is not; a confirmed one is', async () => {
  const app = await buildTestApp(broker)
  await signIn(app, 'owner@example.com', 'owner master password')
  const sid = [...broker.sessions.values()].at(-1)!.sid
  await requestContext.run({ sid, email: 'owner@example.com', role: 'owner' }, async () => {
    const FP = 'SHA256:' + 'A'.repeat(43)
    await recordPin('old.example', 22, FP, 'terminal-auto')
    assert.equal(await unattendedPinTrusted('old.example', 22), true, 'already pinned at upgrade: grandfathered')
    await recordPin('new.example', 22, FP, 'terminal-auto')
    assert.equal(await unattendedPinTrusted('new.example', 22), false, 'learned after: needs confirmation')
    await recordPin('ok.example', 22, FP, 'confirmed')
    assert.equal(await unattendedPinTrusted('ok.example', 22), true)
  })
})
