// Pretend nodes for the scheduler tests, reached the way a locked run reaches real ones: a real ssh2 server per node on the
// loopback network that accepts only the scheduler's key, then the real gate script deciding on every command. What the
// gate lets through is answered by the pretend cluster (updates-fake.ts); what it refuses is refused, exit 126.
// Names, addresses and ids are invented.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { Server, utils } from 'ssh2'
import { gateDocument, gateSource } from '../src/lib/scheduler-credential/gate'
import { productionExecutor, type UpdatesExecutor } from '../src/lib/updates/executor'
import { newSshKey } from '../src/lib/scheduler-credential'
import { fingerprintOf } from '../src/lib/ssh-broker'
import type { FakeCluster } from './updates-fake'

export interface SshNodes {
  port: number
  /** Every command that arrived, with the gate's answer. */
  log: { node: string; cmd: string; ok: boolean; said: string }[]
  refused(): string[]
  /** address:port to host key fingerprint, as an unlock copies them. */
  hostKeys: Record<string, string>
  exec: UpdatesExecutor
  /** The login attempts the servers turned down. */
  badLogins: number
  close(): void
}

/** What each node's policy file says; per node when given as a function. */
export type FakeMaintPolicy = { upgrade?: string; rebootAuto?: boolean; denyGuests?: number[]; noReboot?: number[]; rebootGuests?: number[]; neverStart?: number[]; denySubnets?: string[] }

export async function sshNodes(fake: FakeCluster, publicKey: string, policy: FakeMaintPolicy = {}): Promise<SshNodes> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-nodes-'))
  const allowed = utils.parseKey(publicKey)
  if (allowed instanceof Error) throw allowed
  const stubs = path.join(dir, 'bin'); fs.mkdirSync(stubs)
  const stub = (n: string, body: string) => fs.writeFileSync(path.join(stubs, n), `#!/bin/sh\n${body}\n`, { mode: 0o755 })
  for (const n of ['pct', 'qm']) stub(n, `if [ "$1" = list ]; then cat ${dir}/list-${n}; else [ "$1" = config ] && cat ${dir}/conf-$2; fi`)
  stub('pvecm', `cat ${dir}/pvecm`); stub('pvesh', `cat ${dir}/nodes.json`); stub('ha-manager', `cat ${dir}/ha`)
  fs.writeFileSync(path.join(dir, 'doc.json'), JSON.stringify(gateDocument()))
  fs.writeFileSync(path.join(dir, 'pol.json'), JSON.stringify({ upgrade: 'upgrade', rebootAuto: true, denyGuests: [], noReboot: [], rebootGuests: [], neverStart: [], denySubnets: [], ...policy }))
  fs.writeFileSync(path.join(dir, 'corosync.conf'), '')
  const lock = path.join(dir, 'reboot.lock')
  const upSince = new Map(fake.nodes.map(n => [n.name, fake.t - 30 * 86_400_000]))
  let lockAt = 0
  const uptimes = async () => {
    const st = await fake.clusterStatus()
    return st.nodes.map(n => ({ node: n.name, status: n.online ? 'online' : 'offline', uptime: Math.floor((fake.t - upSince.get(n.name)!) / 1000) }))
  }
  // The gate as shipped, except that "run it" only says so: the pretend cluster gives the answer.
  const source = (name: string) => {
    const s = gateSource({ doc: `${dir}/doc.json`, pol: `${dir}/pol.json`, state: `${dir}/state-${name}`, reboot: `${dir}/rr-${name}`, host: name, corosync: `${dir}/corosync.conf`, checkOwner: false, lock })
    let out = s
    for (const at of ['def go(argv=None):\n    log_ok()\n', 'def guest_start(kind, gid):\n    log_ok()\n']) {
      if (!out.includes(at)) throw new Error('the gate changed shape')
      out = out.replace(at, `${at}    print('HP_GATE_OK'); sys.exit(0)\n`)
    }
    const restart = /(def ha_restart\(sid\):\n    """.*"""\n    log_ok\(\)\n)/
    if (!restart.test(out)) throw new Error('the gate changed shape')
    return out.replace(restart, `$1    print('HP_GATE_OK'); sys.exit(0)\n`)
  }
  for (const n of fake.nodes) fs.writeFileSync(path.join(dir, `gate-${n.name}.py`), source(n.name))

  const log: SshNodes['log'] = []
  async function answer(name: string, cmd: string, input: string): Promise<{ code: number; output: string }> {
    const up = await uptimes()
    const n = fake.nodes.find(x => x.name === name)!
    fs.writeFileSync(`${dir}/nodes.json`, JSON.stringify(up))
    const total = up.filter(x => x.status === 'online').length
    fs.writeFileSync(`${dir}/pvecm`, `Expected votes:   ${up.length}\nTotal votes:      ${total}\nQuorate:         Yes\n`)
    fs.writeFileSync(`${dir}/ha`, up.map(x => `lrm ${x.node} (${fake.maintenance.has(x.node) ? 'maintenance mode' : 'idle'}, ts)`).join('\n') + '\n' + fake.haServices.map(s => `service ${s.sid} (${s.node}, ${s.state})`).join('\n') + '\n')
    const here = (t: string) => fake.guests.filter(g => g.node === name && g.type === t)
    fs.writeFileSync(`${dir}/list-pct`, 'VMID       Status     Lock         Name\n' + here('lxc').map(g => `${g.vmid} ${g.running ? 'running' : 'stopped'} ${g.name}`).join('\n') + '\n')
    fs.writeFileSync(`${dir}/list-qm`, 'VMID NAME STATUS\n' + here('qemu').map(g => `${g.vmid} ${g.name} ${g.running ? 'running' : 'stopped'} 2048`).join('\n') + '\n')
    for (const g of fake.guests) fs.writeFileSync(`${dir}/conf-${g.vmid}`, `hostname: ${g.name}\n${g.tags?.length ? `tags: ${g.tags.join(';')}\n` : ''}`)
    const newest = [...n.kernelPkgs].sort().at(-1)?.replace(/^proxmox-kernel-/, '').replace(/-signed$/, '')
    if (n.rebootRequired || newest !== n.kernel) fs.writeFileSync(`${dir}/rr-${name}`, ''); else fs.rmSync(`${dir}/rr-${name}`, { force: true })
    // The gate reads the lock's age from the real clock; the pretend cluster's runs ahead of it.
    if (fs.existsSync(lock)) { const at = (Date.now() - (fake.t - lockAt)) / 1000; fs.utimesSync(lock, at, at) }
    const g = spawnSync('python3', ['-I', `${dir}/gate-${name}.py`], { env: { PATH: `${stubs}:/usr/bin:/bin`, SSH_ORIGINAL_COMMAND: cmd }, encoding: 'utf8', input })
    const ok = g.status === 0 && /HP_GATE_OK/.test(g.stdout)
    log.push({ node: name, cmd, ok, said: g.stderr.trim() })
    if (!ok) return { code: g.status ?? 1, output: g.stderr }
    if (/HP_CEPH_YES/.test(cmd)) { fake.calls.push({ where: name, cmd, t: fake.t }); return { code: 0, output: fake.ceph ? 'HP_CEPH_YES' : 'HP_CEPH_NO' } }
    const restart = /^hp-ha-restart (\S+)$/.exec(cmd)
    if (restart) { for (const st of ['stopped', 'started']) await fake.nodeExec(name, `ha-manager set '${restart[1]}' --state ${st}`); return { code: 0, output: 'HP_HA_STOPPED HP_HA_STARTED' } }
    const guest = /^(?:pct exec|qm guest exec) (\d+) /.exec(cmd)
    if (guest) return fake.guestExec(fake.guests.find(x => x.vmid === Number(guest[1]))!, input)
    if (cmd === 'apt-get update' || /apt-get (-\S+ )*update\b/.test(cmd)) { await fake.nodeAptRefresh(name); return { code: 0, output: 'ok' } }
    const r = await fake.nodeExec(name, cmd)
    if (cmd === 'systemctl reboot') { upSince.set(name, fake.t + fake.rebootTakesMs); lockAt = fake.t; for (const x of fake.guests) if (x.node === name) x.running = x.config.onboot === 1 }
    return r
  }

  const servers: Server[] = []
  const hostKeys: Record<string, string> = {}
  const address = (i: number) => `127.0.0.${i + 11}`
  let port = 0
  const out: SshNodes = { port: 0, log, hostKeys, badLogins: 0, refused: () => log.filter(l => !l.ok).map(l => `${l.node}: ${l.cmd.slice(0, 160)} [${l.said}]`), exec: null as any, close: () => { for (const s of servers) s.close(); fs.rmSync(dir, { recursive: true, force: true }) } }
  for (const [i, n] of fake.nodes.entries()) {
    const host = newSshKey()   // not ssh2's generator: about one of its ed25519 keys in a few hundred is one ssh2 itself cannot read
    const server = new Server({ hostKeys: [host.privateKey] }, client => {
      client.on('error', () => undefined)
      client.on('authentication', ctx => {
        const bad = () => { if (ctx.method !== 'none') out.badLogins++; ctx.reject(['publickey']) }
        if (ctx.method !== 'publickey' || ctx.username !== 'root' || ctx.key.algo !== allowed.type || !ctx.key.data.equals(allowed.getPublicSSH())) return bad()
        if (ctx.signature && allowed.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) !== true) return bad()
        ctx.accept()
      })
      client.on('session', accept => {
        accept().on('exec', (acceptExec, _reject, info) => {
          const stream = acceptExec()
          const go = (input: string) => {
            answer(n.name, info.command, input).then(r => { stream.write(r.output); stream.exit(r.code); stream.end() }, e => { stream.stderr.write(String(e?.message ?? e)); stream.exit(255); stream.end() })
          }
          if (!/ -- bash( -s)?$/.test(info.command)) return go('')
          let input = ''
          stream.on('data', (d: Buffer) => { input += d }).on('end', () => go(input))
        })
      })
    })
    await new Promise<void>((res, rej) => { server.on('error', rej); server.listen(port, address(i), () => res()) })
    port = (server.address() as { port: number }).port
    servers.push(server)
    const key = utils.parseKey(host.publicKey)
    if (key instanceof Error) throw key
    hostKeys[`${address(i)}:${port}`] = fingerprintOf(key.getPublicSSH())
  }
  out.port = port

  // Proxmox's API, read-only like the scheduler's token: a POST, PUT or DELETE is a test failure.
  const pve = { async fetchStrict(p: string, method = 'GET'): Promise<any> {
    if (method !== 'GET') throw new Error(`the scheduler's token may not ${method} ${p}`)
    const u = p.split('?')[0]
    if (u === '/cluster/status') { const s = await fake.clusterStatus(); return [{ type: 'cluster', name: 'c', quorate: s.quorate ? 1 : 0 }, ...s.nodes.map((n, i) => ({ type: 'node', name: n.name, online: n.online ? 1 : 0, ip: address(i) }))] }
    if (u === '/cluster/ha/status/current') { const h = await fake.haStatus(); return [...h.services.map(s => ({ type: 'service', ...s })), ...fake.nodes.map(n => ({ type: 'lrm', node: n.name, status: h.maintenanceNodes.includes(n.name) ? 'maintenance mode' : 'idle' }))] }
    if (u === '/cluster/ha/resources') return fake.haSids.map(sid => ({ sid }))
    if (u === '/cluster/ha/rules' || u === '/storage') return []
    if (u === '/cluster/options') return {}
    if (u === '/cluster/ceph/status') { const h = await fake.cephHealth(); return { health: { status: h.status, checks: Object.fromEntries(h.checks.map(c => [c, {}])) }, osdmap: { num_osds: h.numOsds, num_up_osds: h.numUpOsds, num_in_osds: h.numInOsds }, pgmap: { pgs_by_state: Object.entries(h.pgStates).map(([state_name, count]) => ({ state_name, count })) } } }
    if (u === '/cluster/resources') return fake.guests.map(g => ({ type: g.type, vmid: g.vmid, node: g.node, name: g.name, status: g.running ? 'running' : 'stopped', tags: (g.tags ?? []).join(';') }))
    if (u === '/nodes') return uptimes()
    let m = /^\/nodes\/([^/]+)\/apt\/update$/.exec(u)
    if (m) return (await fake.nodeAptPending(m[1])).map(x => ({ Package: x.name, Version: x.to, OldVersion: x.from }))
    // As Proxmox answers: what still runs only for source=active (status RUNNING) or source=all; without either, the archive of finished ones.
    if (/\/tasks$/.test(u)) return ((await fake.backupTasks?.()) ?? []).filter(t => u === `/nodes/${t.node}/tasks` && (p.includes('source=all') || p.includes('source=active') === (t.ok === null))).map(t => ({ type: 'vzdump', starttime: t.at / 1000, id: t.vmid === null ? '' : String(t.vmid), ...(t.ok === null ? { status: 'RUNNING' } : { endtime: 1, status: t.ok ? 'OK' : 'x' }) }))
    if (/\/snapshot$/.test(u)) return []
    m = /^\/nodes\/[^/]+\/(?:lxc|qemu)\/(\d+)\/config$/.exec(u)
    if (m) return fake.guests.find(g => g.vmid === Number(m![1]))!.config
    throw new Error(`Proxmox GET ${p}: HTTP 501`)
  } }
  // The real executor over real SSH, on the pretend cluster's clock.
  out.exec = { ...productionExecutor(pve as any, { exclusions: async () => [] }), now: () => fake.t, sleep: (ms: number) => fake.sleep(ms), plexStreams: () => fake.plexStreams() }
  return out
}
