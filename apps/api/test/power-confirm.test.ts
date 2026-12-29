// Stop, shut down and restart never act on one request: the page's own confirmation is enforced by the API on every
// route that can do it, with no password. Start stays one click, and an API token keeps working under its role.
import { test, before, after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import Fastify, { type FastifyInstance } from 'fastify'
import { infrastructureRoutes } from '../src/routes/infrastructure'
import { proxmoxRoutes } from '../src/routes/proxmox'
import { clusterRoutes } from '../src/routes/clusters'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { localIdentity } from '../src/lib/remote/self'
import { setAuditSink } from '../src/lib/audit'
import { setClusterStore, loadClusters, HOME_ID } from '../src/lib/clusters/registry'
import { MemoryClusterStore } from '../src/lib/clusters/store'

const proto = ProxmoxClient.prototype as any
const saved = { fetchStrict: proto.fetchStrict, getVMConfig: proto.getVMConfig, host: process.env.PROXMOX_HOST, secret: process.env.PROXMOX_TOKEN_SECRET }
const did: string[] = []
const states: Record<string, string> = {}
let token = false
let app: FastifyInstance
const OWN = 150   // the container with this machine's address: the one HyperProx runs in

before(async () => {
  process.env.PROXMOX_HOST = '192.0.2.1'; process.env.PROXMOX_TOKEN_SECRET = 'x'
  proto.fetchStrict = async (path: string, method = 'GET', body?: string) => {
    if (method !== 'GET') { did.push(`${method} ${path}${body ? ` ${body}` : ''}`); const m = /\/(\d+)\/status\/(\w+)$/.exec(path); if (m) states[m[1]] = m[2] === 'start' || m[2] === 'reboot' ? 'running' : 'stopped'; return null }
    if (path.startsWith('/cluster/resources')) return [{ type: 'lxc', vmid: 101, node: 'n1', name: 'web', status: 'running' }, { type: 'qemu', vmid: 102, node: 'n1', name: 'db', status: 'running' }, { type: 'lxc', vmid: OWN, node: 'n1', name: 'hyperprox', status: 'running' }, { type: 'lxc', vmid: 160, node: 'n1', name: os.hostname(), status: 'running' }]
    if (path.endsWith(`/${OWN}/config`)) return { net0: `name=eth0,hwaddr=${localIdentity().macs[0]?.toUpperCase()},ip=${localIdentity().ips[0]}/24` }
    const m = /\/(\d+)\/status\/current$/.exec(path)
    return m ? { status: states[m[1]] ?? 'running', name: 'web' } : []
  }
  proto.getVMConfig = async (node: string, vmid: number, type: string) => proto.fetchStrict(`/nodes/${node}/${type}/${vmid}/config`)
  setAuditSink({ async write() {} })
  setClusterStore(new MemoryClusterStore()); await loadClusters()
  app = Fastify()
  app.addHook('onRequest', async (req: any) => { if (token) req.apiToken = { id: 't1' }; req.session = { sid: token ? 'token:t1' : 's1', email: 'a@example.com', role: 'admin' } })
  await app.register(infrastructureRoutes, { prefix: '/api/infra' })
  await app.register(proxmoxRoutes, { prefix: '/api/proxmox' })
  await app.register(clusterRoutes, { prefix: '/api/clusters' })
  await app.ready()
})
after(async () => {
  await app.close(); proto.fetchStrict = saved.fetchStrict; proto.getVMConfig = saved.getVMConfig; setAuditSink(null)
  for (const [k, v] of [['PROXMOX_HOST', saved.host], ['PROXMOX_TOKEN_SECRET', saved.secret]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v
})
beforeEach(() => { did.length = 0; token = false; for (const k of Object.keys(states)) delete states[k] })

type Req = { method: 'POST' | 'PUT'; url: string; payload?: any }
const send = (r: Req, confirm?: string) => app.inject({ ...r, headers: confirm ? { 'x-hyperprox-confirm': confirm } : {} })
const routes = (vmid: number, type: string, action: string): Req[] => [
  { method: 'POST', url: `/api/infra/vms/n1/${vmid}/${type}/${action}` },
  { method: 'POST', url: `/api/proxmox/vms/n1/${vmid}/${type}/${action}` },
  { method: 'POST', url: `/api/clusters/${HOME_ID}/guests/n1/${type}/${vmid}/power`, payload: { action } },
]
const ha = (vmid: number, state: string): Req => ({ method: 'PUT', url: `/api/infra/ha/ct:${vmid}`, payload: { state } })

// First, while nothing is known yet: a certain answer is kept for ten minutes.
test('HyperProx could not check whether it runs in this guest: the message says so and the page must show it; a guest that was ruled out has none', async () => {
  const good = proto.getVMConfig; proto.getVMConfig = async (n: string, vmid: number, t: string) => { if (vmid === OWN) throw new Error('HTTP 595'); return good(n, vmid, t) }
  try {
    const c = (await send(routes(OWN, 'lxc', 'stop')[0])).json().confirm
    assert.match(c.summary, /HyperProx could not check whether it runs in this one/); assert.equal(c.alwaysShow, true); assert.ok(c.summary.length <= 400)
    const d = (await send(routes(101, 'lxc', 'stop')[0])).json().confirm; assert.doesNotMatch(d.summary, /HyperProx/); assert.ok(!d.alwaysShow)
  } finally { proto.getVMConfig = good }
})

test('stop, shut down and restart: nothing happens until the person confirms, on every route, and never a password', async () => {
  for (const action of ['stop', 'shutdown', 'reboot']) for (const r of routes(101, 'lxc', action)) {
    did.length = 0
    const first = await send(r)
    assert.equal(first.statusCode, 403, `${r.url}: ${first.body}`); assert.equal(first.json().code, 'confirm_required'); assert.deepEqual(did, [], 'one click must not act')
    assert.match(first.json().confirm.summary, /web \(container 101\)/); assert.equal(first.json().confirm.alwaysShow, undefined)
    const second = await send(r, first.json().confirm.token)
    assert.equal(second.statusCode, 200, second.body); assert.equal(did.length, 1); assert.match(did[0], new RegExp(`/lxc/101/status/${action}`))
    assert.equal((await send(r, first.json().confirm.token)).statusCode, 403, 'a confirmation works once')
  }
  assert.match((await send(routes(102, 'qemu', 'stop')[0])).json().confirm.summary, /db \(VM 102\).*pulling the plug/)
})

test('a confirmation for one action or guest does not work for another', async () => {
  const [stop] = routes(101, 'lxc', 'stop'), [reboot] = routes(101, 'lxc', 'reboot'), [other] = routes(102, 'qemu', 'reboot')
  const t = (await send(reboot)).json().confirm.token
  assert.equal((await send(stop, t)).statusCode, 403)
  assert.equal((await send(other, (await send(reboot)).json().confirm.token)).statusCode, 403)
  assert.deepEqual(did, [])
})

test('starting a guest is still one click', async () => {
  for (const r of routes(101, 'lxc', 'start')) assert.equal((await send(r)).statusCode, 200)
  assert.equal((await send(ha(101, 'started'))).statusCode, 200); assert.equal(did.length, 4)
})

test('HA: stopping a guest through its HA state is confirmed too', async () => {
  for (const state of ['stopped', 'disabled']) {
    did.length = 0; const r = await send(ha(101, state))
    assert.equal(r.statusCode, 403); assert.match(r.json().confirm.summary, /web \(container 101\)/); assert.deepEqual(did, [])
    assert.equal((await send(ha(101, state), r.json().confirm.token)).statusCode, 200); assert.equal(did.length, 1)
  }
})

test('the guest HyperProx runs in: the message says it goes offline and how it comes back, and the page must show it', async () => {
  for (const r of [...routes(OWN, 'lxc', 'stop'), ...routes(OWN, 'lxc', 'shutdown'), ha(OWN, 'stopped')]) {
    const c = (await send(r)).json().confirm
    assert.match(c.summary, /HyperProx itself runs in this guest: it goes offline, and it can only be started again from Proxmox/); assert.equal(c.alwaysShow, true); assert.ok(c.summary.length <= 400)
  }
  const c = (await send(routes(OWN, 'lxc', 'reboot')[0])).json().confirm
  assert.match(c.summary, /goes offline until the guest is back/); assert.doesNotMatch(c.summary, /only be started again/)
})

test('an API token is not asked: nobody is there to answer, and its role decides as before', async () => {
  token = true
  for (const r of routes(101, 'lxc', 'shutdown')) assert.equal((await send(r)).statusCode, 200)
  assert.equal(did.length, 3)
})

test('moving a running container asks first, as it is stopped for that; a stopped one, a VM and an API token are not asked', async () => {
  const move = (vmid: number, type: string): Req => ({ method: 'POST', url: `/api/infra/vms/n1/${vmid}/${type}/migrate`, payload: { target: 'n2' } })
  const first = await send(move(101, 'lxc'))
  assert.equal(first.statusCode, 403, first.body); assert.match(first.json().confirm.summary, /Move web \(container 101\).*stopped, moved and started again/); assert.deepEqual(did, [])
  assert.equal((await send(move(101, 'lxc'), first.json().confirm.token)).statusCode, 200); assert.equal(did.length, 1)
  assert.match((await send(move(OWN, 'lxc'))).json().confirm.summary, /HyperProx itself runs in this guest/)
  states[101] = 'stopped'
  assert.equal((await send(move(101, 'lxc'))).statusCode, 200)
  assert.equal((await send(move(102, 'qemu'))).statusCode, 200)
  states[101] = 'running'; token = true
  assert.equal((await send(move(101, 'lxc'))).statusCode, 200)
})
