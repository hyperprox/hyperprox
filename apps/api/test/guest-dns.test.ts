// The DNS server a container gets when HyperProx creates it (every path, on a node whose own DNS is Tailscale's), the check
// that finds running containers with one they cannot use, its fix, and the website health check's name lookup.
// Proxmox and the node shell are fakes; the scripts for inside a container run for real. Names and addresses are invented.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import Fastify from 'fastify'
import { LOOKUP_SCRIPT, chosenDnsProblem, cloneNameserver, containerNameserver, dnsProblem, siteLookup } from '../src/lib/guest-dns'
import { checkGuestDns, fixGuestDns, parseLook, resolverProblem, type GuestDnsDeps } from '../src/lib/guest-dns-check'
import { buildGuestDnsRoutes } from '../src/routes/guest-dns'
import { MemoryWizardStore, setWizardStore } from '../src/lib/catalogue-store'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { proxmoxRoutes } from '../src/routes/proxmox'
import { createFromPlan } from '../src/lib/catalogue-installer'
import { findRecipe, CATALOGUE } from '../src/lib/catalogue'
import { stepCreateLXC } from '../src/lib/wizard-executor'
import { createContainer } from '../src/lib/clusters/create-container'
import { restoreNew } from '../src/lib/pbs/guest-backups/restore'
import { guestCreateProblem } from '../src/lib/guest-create-guard'
import { siteHealth } from '../src/lib/sites'
import { requiredRole, needsConfirm } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { describeAction } from '../src/lib/confirm-text'

const TAILSCALE = '100.100.100.100'
beforeEach(() => setWizardStore(new MemoryWizardStore()))
const none = async () => null
/** Proxmox's own answer for a node's DNS. */
const nodeWith = (...dns: string[]) => async (path: string) => {
  assert.match(path, /^\/nodes\/node-a\/dns$/)
  return { search: 'example.lan', ...Object.fromEntries(dns.map((d, i) => [`dns${i + 1}`, d])) }
}

test('which addresses a container cannot use: loopback, Tailscale\'s own, and Tailscale\'s range up to its exact ends', () => {
  for (const a of ['127.0.0.1', '127.0.0.53', '::1', TAILSCALE, 'fd7a:115c:a1e0::53', '100.64.0.0', '100.127.255.255', '0.0.0.0', 'dns.example']) assert.ok(dnsProblem(a), a)
  for (const a of ['192.0.2.53', '1.1.1.1', '100.63.255.255', '100.128.0.0', '2001:db8::53', '10.0.0.1']) assert.equal(dnsProblem(a), null, a)
  assert.match(chosenDnsProblem(`1.1.1.1, ${TAILSCALE}`)!, /The DNS server 100\.100\.100\.100 is Tailscale's own/)
  assert.equal(chosenDnsProblem(''), null); assert.equal(chosenDnsProblem(undefined), null)
})

test('the order: chosen, then the naming settings, then the node\'s, then 1.1.1.1; never one that cannot be reached', async () => {
  const saved = async () => ({ dns: [TAILSCALE, '192.0.2.7'] })
  assert.equal(await containerNameserver(nodeWith('192.0.2.53'), 'node-a', '198.51.100.1, 198.51.100.2', { saved }), '198.51.100.1 198.51.100.2')
  assert.equal(await containerNameserver(nodeWith('192.0.2.53'), 'node-a', undefined, { saved }), '192.0.2.7')
  assert.equal(await containerNameserver(nodeWith('127.0.0.53', '192.0.2.53'), 'node-a', '', { saved: none }), '192.0.2.53')
  assert.equal(await containerNameserver(nodeWith(TAILSCALE), 'node-a', undefined, { saved: none }), '1.1.1.1')
  assert.equal(await containerNameserver(async () => { throw new Error('offline') }, 'node-a', undefined, { saved: async () => { throw new Error('unreadable') } }), '1.1.1.1')
  await assert.rejects(containerNameserver(nodeWith('192.0.2.53'), 'node-a', TAILSCALE, { saved: none }), /Tailscale.*Nothing was created/)
})

// ── every path that creates a container, on a Tailscale node ─────────────────

const GB = 1024 ** 3, TPL = 'local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst'
/** One Proxmox for every path: a node on Tailscale's DNS, and what each create sent. */
function pveOnTailscale(restoredConfig: Record<string, unknown> = {}) {
  const creates: URLSearchParams[] = [], puts: URLSearchParams[] = []
  const conf: Record<string, unknown> = { hostname: 'x', net0: 'name=eth0,bridge=vmbr0,ip=dhcp', ...restoredConfig }
  const pve: any = {
    async fetchStrict(path: string, method = 'GET', body?: string) {
      const q = new URLSearchParams(body ?? '')
      if (path.endsWith('/dns')) return { dns1: TAILSCALE, search: 'tail.example' }
      if (/\/lxc$/.test(path) && method === 'POST') { creates.push(q); for (const k of ['hostname', 'description']) if (q.get(k)) conf[k] = q.get(k)!; return 'UPID:x' }
      if (path.endsWith('/config') && method === 'PUT') { puts.push(q); for (const [k, v] of q) conf[k] = v; return null }
      if (path.endsWith('/config')) return conf
      if (path.startsWith('/access/permissions')) return { [path.split('path=')[1]]: Object.fromEntries(['VM.Allocate', 'VM.Audit', 'VM.PowerMgmt', 'VM.Config.Disk', 'VM.Config.CPU', 'VM.Config.Memory', 'VM.Config.Network', 'VM.Config.Options', 'Datastore.AllocateSpace', 'Datastore.Audit', 'SDN.Use', 'Sys.Audit'].map(p => [p, 1])) }
      if (path === '/nodes') return [{ node: 'node-a', status: 'online', maxmem: 64 * GB, mem: 4 * GB }]
      if (path.startsWith('/cluster/resources')) return []
      if (path === '/cluster/nextid') return '200'
      if (path.includes('content=vztmpl')) return path.includes('/content?') ? [{ volid: TPL }] : [{ storage: 'local', active: 1 }]
      if (path.includes('/storage/local/content')) return [{ volid: TPL }]
      if (path.includes('content=rootdir')) return [{ storage: 'pool', type: 'rbd', active: 1, avail: 100 * GB, shared: 1 }]
      if (path.includes('/network')) return [{ iface: 'vmbr0', type: 'bridge', cidr: '10.0.0.2/24', gateway: '10.0.0.1' }]
      if (/\/tasks\/.*\/status$/.test(path)) return { status: 'stopped', exitstatus: 'OK' }
      if (/\/nodes\/[^/]+\/status$/.test(path)) return { 'current-kernel': { machine: 'x86_64' } }
      return null
    },
    async fetchNode() { return null }, async waitForTask() {},
    createLXC: ProxmoxClient.prototype.createLXC,
  }
  return { pve, creates, puts }
}
const sent = (w: { creates: URLSearchParams[] }) => w.creates.map(c => c.get('nameserver'))

test('catalogue installer: an app, a website, and a CI runner', async () => {
  for (const id of ['gitea', 'wordpress', 'static-site', ...CATALOGUE.filter(r => /runner/i.test(r.id)).map(r => r.id)]) {
    const w = pveOnTailscale()
    await createFromPlan({ recipeId: id, vmid: 102, hostname: 'x', node: 'node-a', storage: 'pool', template: TPL, bridge: 'vmbr0', ip: 'dhcp', memoryMb: 512, swapMb: 0, cores: 1, diskGb: 8, unprivileged: true } as any,
      findRecipe(id)!, 'job-1', w.pve)
    assert.deepEqual(sent(w), ['1.1.1.1'], id)
  }
})

test('the AI wizard\'s deploy', async () => {
  const { fields, runOf } = await import('./fakes/deploy-run')
  const w = pveOnTailscale()
  const f = fields({ node: 'node-a', template: TPL } as any)
  await stepCreateLXC({ jobId: 'j', status: 'running', run: runOf(f), steps: [], currentStep: 0, startedAt: 0 } as any, w.pve, async () => {})
  assert.deepEqual(sent(w), ['1.1.1.1'])
})

test('a container on another cluster goes by that cluster\'s node', async () => {
  const w = pveOnTailscale()
  await createContainer({ pve: w.pve, sleep: async () => {}, nonce: () => 'abc123' } as any, { hostname: 'runner-1', template: TPL, storage: 'pool', diskGb: 20, memoryMb: 2048, cores: 2 } as any, 'Site B').catch(() => {})
  assert.deepEqual(sent(w), ['1.1.1.1'])
})

test('the Create container form: the default, the person\'s own choice, and a refusal', async () => {
  const w = pveOnTailscale(), real = ProxmoxClient.prototype.fetchStrict
  Object.assign(process.env, { PROXMOX_HOST: 'pve.example', PROXMOX_USER: 'u@pve', PROXMOX_TOKEN_ID: 't', PROXMOX_TOKEN_SECRET: 'not-real' })
  ProxmoxClient.prototype.fetchStrict = w.pve.fetchStrict
  const app = Fastify(); await app.register(proxmoxRoutes, { prefix: '/api/proxmox' })
  try {
    const create = (o: object) => app.inject({ method: 'POST', url: '/api/proxmox/lxc', payload: { node: 'node-a', params: { vmid: 200, hostname: 'x', ostemplate: TPL, storage: 'pool', rootfs_size: 8, memory: 512, cores: 1, net0: 'name=eth0,bridge=vmbr0,ip=10.0.0.9/24,gw=10.0.0.1', ...o } } })
    const made = await create({}); assert.equal(made.statusCode, 200, made.body)
    await create({ nameserver: '192.0.2.53' }); await create({ net0: 'name=eth0,bridge=vmbr0,ip6=auto' })
    const no = await create({ nameserver: '127.0.0.53' })
    assert.equal(no.statusCode, 400); assert.match(no.json().error, /loopback/)
    assert.deepEqual(sent(w), ['1.1.1.1', '192.0.2.53', '2606:4700:4700::1111'])
  } finally { ProxmoxClient.prototype.fetchStrict = real; await app.close() }
  assert.match(guestCreateProblem('lxc', 'node-a', { nameserver: 5 })!, /./)
})

test('a restore as a new container: kept when the backup names a server it can use, set when it names none or one it cannot', async () => {
  const src = { storage: 'pbs-a', type: 'ct' as const, id: 101, time: 1_800_000_000 }
  const { volidOf } = await import('../src/lib/pbs/guest-backups/restore')
  for (const [had, want] of [[undefined, '1.1.1.1'], [TAILSCALE, '1.1.1.1'], ['192.0.2.53', null], ['127.0.0.1', null]] as const) {
    const w = pveOnTailscale({ ...(had ? { nameserver: had } : {}) })
    const strict = w.pve.fetchStrict
    w.pve.fetchStrict = async (p: string, m = 'GET', b?: string) => m === 'GET' && p.includes('/content') ? [{ volid: volidOf('pbs-a', 'ct', 101, src.time), content: 'backup' }] : strict(p, m, b)
    const l: any = { guests: [], mine: [{ storage: 'pbs-a' }] }
    const c: any = { step: async () => {}, done: async () => {}, log: async () => {}, flush: async () => {}, cancelled: () => false }
    await restoreNew({ pve: w.pve, sleep: async () => {}, now: Date.now } as any, c, l, { source: src, node: 'node-a', storage: 'pool', vmid: 301, ip: null, disconnected: false, start: false } as any)
    assert.equal(w.puts[0].get('nameserver'), want, String(had))
  }
})

// ── running containers ───────────────────────────────────────────────────────

/** Run a script meant for inside a container on this machine, its /etc, /proc/net and /sys pointed at a scratch folder. */
function inBox(script: string, o: { resolv?: string; link?: boolean; tailscale?: boolean; resolver?: boolean; getent?: 'works' | 'fails' | 'absent' } = {}) {
  const S = mkdtempSync(join(tmpdir(), 'hpx-dns-'))
  for (const d of ['etc', 'net', 'sys', 'bin']) mkdirSync(join(S, d))
  if (o.resolv !== undefined) o.link ? (writeFileSync(join(S, 'stub'), o.resolv), symlinkSync(join(S, 'stub'), join(S, 'etc/resolv.conf'))) : writeFileSync(join(S, 'etc/resolv.conf'), o.resolv)
  if (o.tailscale) mkdirSync(join(S, 'sys/tailscale0'))
  writeFileSync(join(S, 'net/udp'), `  sl  local_address rem_address\n${o.resolver ? '  10: 3500007F:0035 00000000:0000 07\n' : '  11: 00000000:0044 00000000:0000 07\n'}`); writeFileSync(join(S, 'net/udp6'), '')
  writeFileSync(join(S, 'bin/getent'), `#!/bin/sh\n${o.getent === 'fails' ? 'exit 2' : 'exit 0'}\n`, { mode: 0o755 })
  const text = script.replaceAll('/etc/resolv.conf', `${S}/etc/resolv.conf`).replaceAll('/proc/net/', `${S}/net/`).replaceAll('/sys/class/net/', `${S}/sys/`)
    .replaceAll('command -v getent', o.getent === 'absent' ? 'false' : 'true')
  const r = spawnSync('sh', ['-c', text], { encoding: 'utf8', env: { ...process.env, PATH: `${S}/bin:${process.env.PATH}` } })
  return { out: r.stdout + r.stderr, resolv: () => readFileSync(join(S, 'etc/resolv.conf'), 'utf8') }
}
type Box = Parameters<typeof inBox>[1]

/** A cluster of running containers; the node shell runs each `pct exec` script for real, in that container's scratch folder. */
function cluster(cts: Record<number, { box?: Box; nameserver?: string; status?: string }>) {
  const puts: any[] = [], audits: any[] = [], looked: number[] = []; let last: ReturnType<typeof inBox> | null = null
  const d: GuestDnsDeps = {
    saved: none,
    pve: {
      get: async (p: string) => p.startsWith('/cluster/resources') ? [...Object.entries(cts).map(([id, c]) => ({ type: 'lxc', vmid: Number(id), name: `ct-${id}`, node: 'node-a', status: c.status ?? 'running' })), { type: 'qemu', vmid: 900, node: 'node-a', status: 'running' }] as any
        : p.endsWith('/dns') ? { dns1: TAILSCALE } as any : { nameserver: cts[Number(p.split('/')[4])]?.nameserver } as any,
      put: async (p: string, v: any) => { puts.push([p, v]); return null as any }, post: async () => null as any,
    },
    shell: { run: async (_n, command) => {
      const runs = command.replace(/timeout \d+ pct exec (\d+) -- sh -s <<'HPXDNS' 2>&1\n([\s\S]*?)HPXDNS\n/g, (_m, id, script) => {
        looked.push(Number(id)); const c = cts[Number(id)]
        if (!c.box) return 'echo "no route to the container"\n'
        last = inBox(script, c.box); return `cat <<'OUT'\n${last.out}OUT\n`
      })
      const r = spawnSync('bash', ['-s'], { input: runs, encoding: 'utf8' }); return { code: r.status ?? 1, output: r.stdout + r.stderr }
    } },
    audit: async (...a) => { audits.push(a) },
  }
  return { d, puts, audits, looked, box: () => last! }
}
const NS = (...a: string[]) => a.map(x => `nameserver ${x}\n`).join('')

test('the check: only containers that cannot use their server are named; Tailscale and a resolver of its own make theirs right', async () => {
  const c = cluster({
    101: { box: { resolv: `search tail.ts.net\n${NS(TAILSCALE)}` } },
    102: { box: { resolv: NS(TAILSCALE), tailscale: true } },
    103: { box: { resolv: NS('127.0.0.53'), resolver: true } },
    104: { box: { resolv: NS('127.0.0.53') } },
    105: { nameserver: '192.0.2.53', box: { resolv: NS('127.0.0.53'), link: true } },
    106: { box: { resolv: NS('192.0.2.53') } },
    107: {},
    108: { status: 'stopped' },
    109: { box: { resolv: '' } },
  })
  const r = await checkGuestDns(c.d)
  assert.deepEqual(r.findings.map(f => f.vmid), [101, 104, 105, 109])
  assert.match(r.findings[0].why, /100\.100\.100\.100 is Tailscale's own DNS/); assert.match(r.findings[1].why, /loopback/); assert.match(r.findings[3].why, /no DNS server/)
  assert.match(r.findings[2].why, /already set to 192\.0\.2\.53, which the container uses once it restarts/, 'a good server in Proxmox is not yet one in the container')
  assert.deepEqual(r.unchecked.map(g => g.vmid), [107], 'not looked at is said, never taken as fine')
  assert.ok(!c.looked.includes(108), 'a stopped container is not entered')
  assert.equal(resolverProblem(parseLook('HPX_CT 1\nHPX_READ\nHPX_NS 100.64.3.4\n').get(1)!)?.includes('100.64.0.0/10'), true)
})

test('the fix: set in Proxmox and in the running container, tested, audited; a container that is fine by now is left alone', async () => {
  const c = cluster({ 101: { box: { resolv: `search example.lan tail.ts.net\noptions edns0\n${NS(TAILSCALE)}` } }, 102: { box: { resolv: NS(TAILSCALE), tailscale: true } }, 107: {} })
  const r = await fixGuestDns(c.d, { node: 'node-a', vmid: 101 }, undefined, { by: 'admin@example.test' })
  assert.deepEqual([r.nameserver, r.works], ['1.1.1.1', true]); assert.match(r.message, /name lookups inside it work/)
  assert.deepEqual(c.puts, [['/nodes/node-a/lxc/101/config', { nameserver: '1.1.1.1' }]])
  assert.equal(c.box().resolv(), 'search example.lan\noptions edns0\nnameserver 1.1.1.1\n')
  assert.deepEqual(c.audits, [['guest.dns.fix', 'ct/101', { by: 'admin@example.test', node: 'node-a', was: TAILSCALE, nameserver: '1.1.1.1', works: true }]])
  await assert.rejects(fixGuestDns(c.d, { node: 'node-a', vmid: 102 }, undefined, {}), /can use now, so nothing was changed/)
  await assert.rejects(fixGuestDns(c.d, { node: 'node-a', vmid: 107 }, undefined, {}), /could not look inside/)
  await assert.rejects(fixGuestDns(c.d, { node: 'node-a', vmid: 101 }, '127.0.0.1', {}), /loopback/)
  assert.equal(c.puts.length, 1)
})

test('the fix: a link is left for the next start, and a lookup that still fails is said', async () => {
  const link = cluster({ 101: { box: { resolv: NS('127.0.0.53'), link: true } } })
  assert.match((await fixGuestDns(link.d, { node: 'node-a', vmid: 101 }, '192.0.2.53 192.0.2.54', {})).message, /takes effect when the container restarts/)
  assert.equal(link.box().resolv(), NS('127.0.0.53'))
  const dead = cluster({ 101: { box: { resolv: NS(TAILSCALE), getent: 'fails' } } })
  const r = await fixGuestDns(dead.d, { node: 'node-a', vmid: 101 }, '192.0.2.53 192.0.2.54', {})
  assert.equal(r.works, false); assert.match(r.message, /a test lookup inside it did not work/); assert.equal(dead.box().resolv(), NS('192.0.2.53', '192.0.2.54'))
})

test('the routes: admin session only, no API token, confirmed on the page, kept for ten minutes', async () => {
  const c = cluster({ 101: { box: { resolv: NS(TAILSCALE) } } }); let who: any = { session: { email: 'a@example.test', role: 'admin' } }, at = 0
  const app = Fastify(); app.addHook('onRequest', async (q: any) => { Object.assign(q, who) })
  await app.register(buildGuestDnsRoutes(() => c.d, () => at), { prefix: '/api/infra/guest-dns' })
  const get = (q = '') => app.inject({ url: `/api/infra/guest-dns${q}` }), fix = () => app.inject({ method: 'POST', url: '/api/infra/guest-dns/node-a/101', payload: {} })
  try {
    assert.equal((await get()).json().data.findings.length, 1); await get(); assert.equal(c.looked.length, 1)
    await get('?refresh=1'); assert.equal(c.looked.length, 2); at = 11 * 60_000; await get(); assert.equal(c.looked.length, 3)
    who = { session: { email: 'o@example.test', role: 'operator' } }; assert.equal((await fix()).statusCode, 403); assert.equal((await get()).statusCode, 403)
    who = { session: { email: 'a@example.test', role: 'admin' }, apiToken: { id: 't' } }; assert.equal((await fix()).statusCode, 403)
    assert.equal(c.puts.length, 0)
    who = { apiToken: undefined, session: { email: 'a@example.test', role: 'admin' } }; assert.equal((await fix()).statusCode, 200); assert.equal(c.puts.length, 1)
  } finally { await app.close() }
  const p = '/api/infra/guest-dns/node-a/101'
  assert.equal(requiredRole('POST', p), 'admin'); assert.ok(needsConfirm('POST', p)); assert.ok(!needsConfirm('GET', '/api/infra/guest-dns'))
  assert.ok(tokenForbidden('POST', p)); assert.ok(tokenForbidden('GET', '/api/infra/guest-dns'))
  assert.match(describeAction('POST', '/api/infra/guest-dns/:node/:vmid', p, {}, {}), /Change the DNS server of container 101 on node-a to one it can reach\?/)
})

// ── a website's health ───────────────────────────────────────────────────────

test('website health: the name lookup inside the container counts, says why it fails, and is never a pass when it could not run', async () => {
  const site: any = { recipeId: 'static-site', localUrl: 'http://10.0.0.9' }
  const run = (box: Box) => async (_s: any, script: string) => ({ code: 0, output: inBox(script, box).out })
  const bad = await siteLookup(site, run({ resolv: NS(TAILSCALE), getent: 'fails' }))
  assert.equal(bad.ok, false); assert.match(bad.detail, /pages that call other sites hang\. Its DNS server is 100\.100\.100\.100\..*Tailscale/)
  assert.deepEqual(await siteLookup(site, run({ resolv: NS('192.0.2.53') })), { url: 'Name lookups from inside the container', ok: true, detail: 'work' })
  assert.equal((await siteLookup(site, run({ resolv: '', getent: 'absent' }))).skipped, true)
  assert.match((await siteLookup(site, async () => { throw new Error('No node login is stored for node-a.') })).detail, /were not checked: No node login/)
  const all = await siteHealth(site, async () => ({ status: 200, body: '<h1>hi</h1>' }), async () => bad)
  assert.deepEqual(all.map(c => c.ok), [true, false])
  assert.match(LOOKUP_SCRIPT, /wordpress\.org/)
})

test('a fix whose lookup fails stays listed, over reloads, until a lookup inside works; the fix may be tried again', async () => {
  const cts: Parameters<typeof cluster>[0] = { 101: { box: { resolv: NS(TAILSCALE), getent: 'fails' } } }
  const c = cluster(cts)
  await fixGuestDns(c.d, { node: 'node-a', vmid: 101 }, '192.0.2.53', {})
  cts[101] = { nameserver: '192.0.2.53', box: { resolv: NS('192.0.2.53'), getent: 'fails' } }
  for (let i = 0; i < 2; i++) assert.match((await checkGuestDns(c.d)).findings[0].why, /changed its DNS server to 192\.0\.2\.53, but lookups inside still fail/)
  assert.equal((await fixGuestDns(c.d, { node: 'node-a', vmid: 101 }, undefined, {})).nameserver, '1.1.1.1', 'not the one that just failed')
  cts[101].box!.getent = 'works'
  assert.deepEqual((await checkGuestDns(c.d)).findings, [])
  cts[101].box!.getent = 'fails'
  assert.deepEqual((await checkGuestDns(c.d)).findings, [], 'forgotten once it worked')
})

test('the fix puts the server already set in Proxmox to work, and gives an IPv6-only container a server it can reach', async () => {
  const c = cluster({ 101: { nameserver: '192.0.2.53', box: { resolv: NS(TAILSCALE) } }, 102: { box: { resolv: NS(TAILSCALE) } } }), get = c.d.pve.get
  assert.equal((await fixGuestDns(c.d, { node: 'node-a', vmid: 101 }, undefined, {})).nameserver, '192.0.2.53')
  c.d.pve.get = async (p: string) => p.endsWith('/config') ? { net0: 'name=eth0,bridge=vmbr0,ip6=2001:db8::9/64' } as any : get(p)
  assert.equal((await fixGuestDns(c.d, { node: 'node-a', vmid: 102 }, undefined, {})).nameserver, '2606:4700:4700::1111')
  assert.equal(await containerNameserver(nodeWith('192.0.2.53', '2001:db8::53'), 'node-a', undefined, { saved: async () => ({ dns: ['192.0.2.7'] }), v6: true }), '2001:db8::53')
})

test('a cloned VM keeps its template\'s server; Proxmox gives a DHCP clone the node\'s, so that is replaced only when it cannot be used', async () => {
  const good = nodeWith('192.0.2.53'), bad = nodeWith(TAILSCALE)
  assert.equal(await cloneNameserver(bad, 'node-a', { template: '198.51.100.9', dhcp: false }), undefined)
  assert.equal(await cloneNameserver(bad, 'node-a', { template: '198.51.100.9', dhcp: false, chosen: '192.0.2.1' }), '192.0.2.1')
  assert.equal(await cloneNameserver(good, 'node-a', { dhcp: true }), undefined)
  assert.equal(await cloneNameserver(bad, 'node-a', { dhcp: true }), '1.1.1.1')
  assert.equal(await cloneNameserver(good, 'node-a', { dhcp: false }), '192.0.2.53')
})
