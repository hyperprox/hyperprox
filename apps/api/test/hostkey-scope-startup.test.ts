// Unattended commands in a remote cluster's context look up the pin at that cluster's own id, and the
// "already trusted before the upgrade" snapshot is taken at startup, not at the first command.
import { test, before, after } from 'node:test'
import assert from 'node:assert/strict'
import { FakeBroker } from './fakes/fake-broker'
import { buildTestApp, signIn } from './fakes/app'
import { requestContext } from '../src/lib/auth'
import { setClusterStore, loadClusters, createRemote } from '../src/lib/clusters/registry'
import { MemoryClusterStore } from '../src/lib/clusters/store'
import { runInCluster } from '../src/lib/clusters/context'
import { recordPin, unattendedPinTrusted, snapshotGrandfatheredPins } from '../src/lib/hostkey-pins'
import { runCommand, fingerprintOf } from '../src/lib/ssh-broker'
import { readableKeyPair } from './ssh-test-keys'

const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
let server: any, port = 0, fp = '', app: any
const PW = 'box-password'

before(async () => {
  const mod: any = await import('ssh2')
  const { Server, utils } = mod.default ?? mod
  const kp = readableKeyPair(utils)
  fp = fingerprintOf(utils.parseKey(kp.public).getPublicSSH())
  server = new Server({ hostKeys: [kp.private] }, (client: any) => {
    client.on('authentication', (ctx: any) => { ctx.method === 'password' && ctx.password === PW ? ctx.accept() : ctx.reject() })
    client.on('ready', () => client.on('session', (accept: any) => { const sess = accept(); sess.on('pty', (a: any) => a?.()); sess.on('exec', (acc: any) => { const s = acc(); s.write('ok\n'); s.exit(0); s.end() }) }))
    client.on('error', () => undefined)
  })
  await new Promise<void>(r => server.listen(0, '127.0.0.1', r))
  port = server.address().port
  app = await buildTestApp(broker)
  await signIn(app, 'owner@example.com', 'owner master password')
})
after(() => { server?.close() })
const asOwner = <T>(fn: () => Promise<T>) => requestContext.run({ sid: [...broker.sessions.values()].at(-1)!.sid, email: 'owner@example.com', role: 'owner' }, fn)

test('a one-off command in a remote cluster finds that cluster\'s confirmed pin', async () => {
  setClusterStore(new MemoryClusterStore()); await loadClusters()
  await asOwner(async () => {
    const remote = await createRemote({ name: 'Other', address: '192.0.2.50', port: 8006, tokenId: 'ops@pve!t', tokenSecret: '11111111-2222-3333-4444-555555555555', fingerprint: 'AA:'.repeat(31) + 'AA', by: 'owner@example.com' } as any)
    await runInCluster(remote.id, async () => {
      await recordPin('127.0.0.1', port, fp, 'confirmed')
      const r = await runCommand({ host: '127.0.0.1', port, cred: { username: 'admin', password: PW, port: 22 }, command: 'true' })
      assert.equal(r.code, 0)
    })
  })
})

test('a pin learned after the startup snapshot is not grandfathered', async () => {
  await asOwner(async () => {
    const FP = 'SHA256:' + 'B'.repeat(43)
    await recordPin('before.example', 22, FP, 'terminal-auto')
    await snapshotGrandfatheredPins()
    await recordPin('after.example', 22, FP, 'terminal-auto')
    assert.equal(await unattendedPinTrusted('before.example', 22), true)
    assert.equal(await unattendedPinTrusted('after.example', 22), false, 'learned after startup: needs confirmation')
  })
})
