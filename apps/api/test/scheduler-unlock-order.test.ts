// The scheduler credential's setup runs on an unlock. Unlock callbacks fire before the vault's Proxmox values reach the
// environment, so it used to fail every time with "Proxmox is not configured, or HyperProx is locked". It must wait for
// the Proxmox client to be usable, and do nothing at all if HyperProx locks first. Addresses are invented (never reachable).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-so-'))
process.env.HYPERPROX_DATA_DIR = path.join(tmp, 'data')
process.env.HYPERPROX_SEAL_DIR = path.join(tmp, 'seal')
fs.mkdirSync(process.env.HYPERPROX_DATA_DIR, { recursive: true })
for (const k of ['PROXMOX_HOST', 'PROXMOX_PORT', 'PROXMOX_USER', 'PROXMOX_TOKEN_ID', 'PROXMOX_TOKEN_SECRET']) delete process.env[k]

import { FakeBroker } from './fakes/fake-broker'
import { buildTestApp, resetLock, signIn } from './fakes/app'
import { migrateOnUnlock } from '../src/lib/scheduler-credential/setup'
import { whenProxmoxEnvReady } from '../src/lib/credentials'
import { clearHeldSecrets, holdSetupSecrets } from '../src/lib/setup-handoff'
import { lock } from '../src/lib/vault/state'

const broker = new FakeBroker()
broker.addUser('owner@example.com', 'owner master password', 'owner')
const appP = buildTestApp(broker)
after(async () => { await resetLock(); await (await appP).close() })

const logs: string[] = []
migrateOnUnlock((m) => { logs.push(m) })
const waitFor = async (f: () => boolean, ms = 5000) => { const t = Date.now(); while (!f() && Date.now() - t < ms) await new Promise(r => setTimeout(r, 25)) }

test('locked or unconfigured: whenProxmoxEnvReady is false while locked, and false if a lock ends the wait', async () => {
  assert.equal(await whenProxmoxEnvReady(), false)
  const app = await appP
  await signIn(app, 'owner@example.com', 'owner master password')
  const pending = whenProxmoxEnvReady()          // unlocked, but the vault holds no Proxmox settings: waits
  const settled = await Promise.race([pending, new Promise(r => setTimeout(() => r('still waiting'), 150))])
  assert.equal(settled, 'still waiting')
  await lock('manual')
  assert.equal(await pending, false)
  await new Promise(r => setTimeout(r, 100))
  assert.deepEqual(logs, [])                      // setup never started: no write, no message
})

test('sign-in with Proxmox in the vault: setup starts only after the client is usable (never "not configured")', async () => {
  broker.items.set('hyperprox:proxmox/proxmox', { id: 'p1', name: 'hyperprox:proxmox/proxmox', fields: { host: '127.0.0.1', port: '1', user: 'root@pam', token_id: 'example', token_secret: 'example-secret' } })
  const app = await appP
  await signIn(app, 'owner@example.com', 'owner master password')
  await waitFor(() => logs.length > 0)
  assert.equal(logs.length, 1, logs.join('\n'))
  assert.doesNotMatch(logs[0], /not configured|is locked/)          // it reached the Proxmox client (and failed to connect: nothing listens there)
  assert.match(logs[0], /could not set up the scheduler credential/)
})

test('the first sign-in after setup: it waits until the node login has left the setup wizard\'s hands', async () => {
  await lock('manual'); logs.length = 0
  // A login the vault refuses to store stays held, which stands for "not stored yet".
  broker.failUpsert = true
  holdSetupSecrets({ nodeLogin: { username: 'root', password: 'example', nodes: ['n1'] } })
  await signIn(await appP, 'owner@example.com', 'owner master password')
  await new Promise(r => setTimeout(r, 1500))
  assert.deepEqual(logs, [])
  clearHeldSecrets(); broker.failUpsert = false
  await waitFor(() => logs.length > 0)
  assert.equal(logs.length, 1)
})
