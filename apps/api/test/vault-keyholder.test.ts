// The keyholder process itself (bin/hyperprox-keyholder): what it holds, when it locks, who it talks to.
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { KeyholderClient, KeyholderError } from '../src/lib/vault/keyholder'
import { KEYHOLDER_BIN, keyholderDir, startKeyholder, waitFor, type RunningKeyholder } from './fakes/keyholder'

const running: RunningKeyholder[] = []
after(async () => { for (const k of running) await k.stop('SIGKILL') })

/** Every test has a time limit, so that one that hangs fails by its name. */
const LIMIT = { timeout: 30_000 }

async function kh(args: string[] = [], program?: string[]) {
  const k = await startKeyholder({ args, program })
  running.push(k)
  return k
}

function client(k: RunningKeyholder) {
  const events: string[] = []
  let gone = false
  const c = new KeyholderClient(k.socket, { locked: r => events.push(r), gone: () => { gone = true } })
  return { c, events, gone: () => gone }
}

const MARKER = 'kh-test-secret-7f3a9c'
const SNAP = Buffer.from(JSON.stringify({ secret: MARKER })).toString('base64')

test('refuses to start when its socket directory is not 0700', LIMIT, async () => {
  const dir = keyholderDir()
  fs.chmodSync(dir, 0o755)
  const k = await startKeyholder({ dir, expectFail: true })
  assert.notEqual(await k.exited, 0)
  assert.match(k.output(), /must be owned by uid \d+ with mode 0700/)
})

test('the socket is 0600; holds a snapshot only while unlocked; update needs the current epoch', LIMIT, async () => {
  const k = await kh()
  assert.equal(fs.statSync(k.socket).mode & 0o777, 0o600)
  const { c } = client(k)
  await c.connect()
  const h = await c.hello()
  assert.equal(h.v, 1)
  assert.equal(h.unlocked, false)
  assert.deepEqual(await c.get(), { id: 2, ok: true, unlocked: false, lastLock: null })

  const epoch = await c.unlock(SNAP, 60_000)
  await assert.rejects(c.unlock(SNAP, 60_000), (e: any) => e instanceof KeyholderError && e.code === 'already_unlocked')
  const got = await c.get()
  assert.equal(got.unlocked, true)
  assert.equal(got.snapshot, SNAP)
  assert.equal(got.epoch, epoch)

  await assert.rejects(c.update('not-the-epoch', SNAP), (e: any) => e.code === 'locked')
  const next = Buffer.from('{"secret":"v2"}').toString('base64')
  await c.update(epoch, next)
  assert.equal((await c.get()).snapshot, next)
  await assert.rejects(c.unlock('not base64!', 60_000), (e: any) => e.code === 'already_unlocked')
  c.close()
})

test('bad requests are refused without unlocking', LIMIT, async () => {
  const k = await kh()
  const { c } = client(k)
  await c.connect()
  await assert.rejects(c.unlock('not base64 "}', 60_000), (e: any) => e.code === 'bad_request')
  await assert.rejects(c.unlock(SNAP, 1), (e: any) => e.code === 'bad_request')            // idle below the minimum
  await assert.rejects(c.unlock(SNAP, 10 * 24 * 3600_000), (e: any) => e.code === 'bad_request')
  assert.equal((await c.hello()).unlocked, false)
  c.close()
})

test('the idle timeout locks, wipes, and tells every connection; touch keeps it unlocked', LIMIT, async () => {
  const k = await kh()
  const a = client(k), b = client(k)
  await a.c.connect(); await b.c.connect()
  await a.c.unlock(SNAP, 400)
  for (let i = 0; i < 4; i++) { await new Promise(r => setTimeout(r, 200)); assert.equal(await a.c.touch(), true) }
  assert.equal((await b.c.get()).unlocked, true, 'touched for 800 ms against a 400 ms timeout: still unlocked')
  await waitFor(() => a.events.length > 0 && b.events.length > 0, 3000, 'locked events')
  assert.deepEqual(a.events, ['idle'])
  assert.deepEqual(b.events, ['idle'])
  const got = await b.c.get()
  assert.equal(got.unlocked, false)
  assert.equal(got.snapshot, undefined)
  assert.equal(got.lastLock?.reason, 'idle')
  a.c.close(); b.c.close()
})

test('lock wipes at once and reports whether it was unlocked', LIMIT, async () => {
  const k = await kh()
  const { c, events } = client(k)
  await c.connect()
  await c.unlock(SNAP, 60_000)
  assert.equal(await c.lock('manual'), true)
  assert.equal(await c.lock('manual'), false)
  assert.equal((await c.get()).unlocked, false)
  await waitFor(() => events.length === 1, 1000, 'event')
  assert.deepEqual(events, ['manual'])
  c.close()
})

test('a peer with another uid is refused (SO_PEERCRED)', LIMIT, async () => {
  const other = (process.getuid?.() ?? 0) + 4242
  const k = await kh(['--allow-uid', String(other)])
  const { c } = client(k)
  await c.connect()
  await assert.rejects(c.hello(), (e: any) => e instanceof KeyholderError && (e.code === 'peer_refused' || e.code === 'gone'))
  await waitFor(() => /refused a connection from pid \d+: uid \d+ not allowed/.test(k.output()), 2000, 'refusal in the log')
})

test('a peer outside the allowed systemd unit is refused', LIMIT, async () => {
  const k = await kh(['--allow-unit', 'hyperprox-api.service'])
  const { c } = client(k)
  await c.connect()
  await assert.rejects(c.hello(), (e: any) => e instanceof KeyholderError)
  await waitFor(() => /refused a connection .*: cgroup .* not allowed/.test(k.output()), 2000, 'refusal in the log')
})

test('the unit check matches the whole cgroup path, not a suffix', LIMIT, () => {
  const code = `
import importlib.machinery, importlib.util, json, sys
loader = importlib.machinery.SourceFileLoader('kh', sys.argv[1])
spec = importlib.util.spec_from_loader('kh', loader); kh = importlib.util.module_from_spec(spec); loader.exec_module(kh)
allowed = ['hyperprox-api.service']
cases = {
  'real':      '0::/system.slice/hyperprox-api.service\\n',
  'nested':    '0::/system.slice/evil.slice/hyperprox-api.service\\n',
  'user':      '0::/user.slice/user-0.slice/hyperprox-api.service\\n',
  'prefixed':  '0::/system.slice/x-hyperprox-api.service\\n',
  'v1 only':   '12:pids:/system.slice/hyperprox-api.service\\n',
  'none':      '',
}
print(json.dumps({k: kh.unit_allowed(kh.cgroup_path(v), allowed) for k, v in cases.items()}))
`
  const r = spawnSync('python3', ['-B', '-c', code, KEYHOLDER_BIN], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout), { real: true, nested: false, user: false, prefixed: false, 'v1 only': false, none: false })
})

test('says which peer check it uses: pidfd where the kernel has it, else SO_PEERCRED pid', LIMIT, async () => {
  const k = await kh(['--allow-unit', 'hyperprox-api.service'])
  const { c } = client(k)
  await c.connect()
  await assert.rejects(c.hello())
  await waitFor(() => /peer check: (pidfd|peercred pid)/.test(k.output()), 2000, 'peer check method in the log')
})

test('a keyholder restart is a lock: the new process holds nothing, the old connection is gone', LIMIT, async () => {
  const k1 = await kh()
  const { c, gone } = client(k1)
  await c.connect()
  await c.unlock(SNAP, 60_000)
  await k1.stop('SIGKILL')            // a crash: no chance to say anything
  await waitFor(gone, 2000, 'gone')
  const k2 = await startKeyholder({ dir: k1.dir })
  running.push(k2)
  const n = client(k2)
  await n.c.connect()
  const h = await n.c.hello()
  assert.equal(h.unlocked, false)
  assert.equal(h.lastLock, null)
  n.c.close()
})

test('SIGTERM wipes, tells the API, and exits 0', LIMIT, async () => {
  const k = await kh()
  const { c, events, gone } = client(k)
  await c.connect()
  await c.unlock(SNAP, 60_000)
  assert.equal(await k.stop('SIGTERM'), 0)
  await waitFor(gone, 2000, 'gone')
  assert.deepEqual(events, ['stop'])
  assert.equal(fs.existsSync(k.socket), false)
})

// The signal lands after Python's last look for signals and before the wait for the next request (fakes/keyholder-late-signal.py).
for (const signal of ['TERM', 'INT', 'TERM+INT', 'INT+TERM']) for (const when of ['a client is connected', 'a request is half read', 'the last client has just gone'] as const) {
  test(`SIG${signal} just before it goes to sleep, while ${when}: it wakes, wipes and exits 0`, LIMIT, async () => {
    const armed = path.join(keyholderDir(), 'now')
    const k = await kh([], [path.join(__dirname, 'fakes', 'keyholder-late-signal.py'), KEYHOLDER_BIN, signal, armed])
    const { c, events } = client(k)
    await c.connect()
    await c.unlock(SNAP, 60_000)
    if (when === 'the last client has just gone') { fs.writeFileSync(armed, ''); c.close() }
    else if (when === 'a client is connected') { fs.writeFileSync(armed, ''); await c.touch().catch(() => {}) }   // no answer when it was not asleep again yet
    else {
      const s = net.createConnection(k.socket)
      s.on('error', () => {})
      await new Promise<void>(r => s.once('connect', r))
      await c.hello()                  // it has let the second one in, and sleeps again
      fs.writeFileSync(armed, '')
      s.write('{"id":1,"op":"upd')
    }
    await waitFor(() => k.proc.exitCode !== null, 3000, 'the keyholder to stop')
    assert.equal(k.proc.exitCode, 0)
    assert.match(k.output(), /locked \(stop\)[^]*stopped; nothing held[^]*held [1-9]\d* bytes, 0 left/)
    assert.equal(fs.existsSync(k.socket), false)
    assert.equal(fs.existsSync(armed), false, 'the signal was given')
    if (when !== 'the last client has just gone') { await waitFor(() => events.length > 0, 1000, 'the word that it locked'); assert.deepEqual(events, ['stop']) }
  })
}

test('a stop signal before it takes its first request is a clean stop too', LIMIT, async () => {
  const k = await startKeyholder({ expectFail: true, program: [path.join(__dirname, 'fakes', 'keyholder-late-signal.py'), KEYHOLDER_BIN, 'TERM', path.join(keyholderDir(), 'start')] })
  running.push(k)
  assert.equal(await k.exited, 0, k.output())
  assert.doesNotMatch(k.output(), /crashed/)
  assert.equal(fs.existsSync(k.socket), false)
})

test('every way to lock overwrites the snapshot in memory, and a client that goes takes its buffers along', LIMIT, () => {
  const code = `
import argparse, importlib.machinery, importlib.util, json, socket, sys
loader = importlib.machinery.SourceFileLoader('kh', sys.argv[1])
spec = importlib.util.spec_from_loader('kh', loader); kh = importlib.util.module_from_spec(spec); loader.exec_module(kh)
k = kh.Keyholder(argparse.Namespace(socket='', allow_uid=[0], allow_unit=None)); left = {}
for reason in ['idle', 'manual', 'restart', 'stop']:
    held = k.snapshot = bytearray(b'c2VjcmV0'); k.lock(reason); left[reason] = [k.snapshot, held.hex()]
a, b = socket.socketpair(); c = kh.Client(a, 1); k.clients[a.fileno()] = c
c.inbuf += b'half'; c.outbuf += b'full'; k.drop(c); left['client'] = [c.inbuf.hex(), c.outbuf.hex()]
print(json.dumps(left))
`
  const r = spawnSync('python3', ['-B', '-c', code, KEYHOLDER_BIN], { encoding: 'utf8', timeout: 20_000 })
  assert.equal(r.status, 0, r.stderr)
  const zero = [null, '00'.repeat(8)]
  assert.deepEqual(JSON.parse(r.stdout), { idle: zero, manual: zero, restart: zero, stop: zero, client: ['00000000', '00000000'] })
})

test('nothing sensitive in its logs', LIMIT, async () => {
  const k = await kh()
  const { c } = client(k)
  await c.connect()
  const epoch = await c.unlock(SNAP, 300)
  await c.update(epoch, SNAP)
  await c.get()
  await waitFor(() => /locked \(idle\)/.test(k.output()), 3000, 'idle lock')
  await c.unlock(SNAP, 60_000)
  await c.lock('manual')
  c.close()
  await k.stop('SIGTERM')
  const out = k.output()
  assert.ok(out.length > 0)
  for (const needle of [MARKER, SNAP, SNAP.slice(0, 16), epoch]) assert.equal(out.includes(needle), false, `log contains ${needle}`)
  assert.match(out, /unlocked \(idle lock after/)
  assert.match(out, /locked \(manual\)/)
})
