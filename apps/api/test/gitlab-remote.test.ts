// GitLab runner on a remote cluster: what each remote offers (and the plain reason when it cannot), the reachability
// check that runs before anything is made, the create through Command Center's own path with its read-back, the
// rollback of only what the run made, and the token staying out of every step. A pretend remote Proxmox; invented names.
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { remoteOption, realRemoteDeployDeps } from '../src/lib/gitlab/deploy-remote'
import { clearDeployJobs, getDeployJob, installScript, startDeploy, suggestSize, type DeployDeps } from '../src/lib/gitlab/deploy'
import { resetCreateLimits } from '../src/lib/clusters/create-container'
import { setClusterStore, loadClusters } from '../src/lib/clusters/registry'
import { MemoryClusterStore } from '../src/lib/clusters/store'
import { setAuditSink } from '../src/lib/audit'

setAuditSink({ write: async () => {} })
beforeEach(() => { resetCreateLimits(); clearDeployJobs() })

const GB = 1024 ** 3
const ALL = ['VM.Allocate', 'VM.Audit', 'VM.PowerMgmt', 'VM.Config.Disk', 'VM.Config.CPU', 'VM.Config.Memory', 'VM.Config.Network', 'VM.Config.Options', 'Datastore.AllocateSpace', 'Datastore.Audit', 'SDN.Use']
const TPL = 'tpl:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst'
const actor = (role: any = 'admin') => ({ email: 'a@example.com', role, sid: 's', token: null })

function fakeRemote(o: { privs?: string[]; templates?: string[]; offline?: boolean; down?: boolean } = {}) {
  const made = new Map<number, { hostname: string; description: string; status: string }>()
  const calls: string[] = []
  const pve: any = {
    made, calls,
    async fetchStrict(path: string, method = 'GET', body?: string) {
      calls.push(`${method} ${path}`)
      if (o.down) throw new Error('connect ECONNREFUSED')
      const q = new URLSearchParams(body ?? '')
      if (path.startsWith('/access/permissions')) return { [path.split('path=')[1]]: Object.fromEntries((o.privs ?? ALL).map(p => [p, 1])) }
      if (path === '/nodes') return [{ node: 'a', status: o.offline ? 'offline' : 'online', maxmem: 16 * GB, mem: 4 * GB }]
      if (path === '/cluster/resources?type=vm') return [...made].map(([vmid, c]) => ({ vmid, node: 'a', status: c.status, maxmem: 0 }))
      if (path === '/cluster/nextid') return '200'
      if (/\/storage\?content=vztmpl/.test(path)) return [{ storage: 'tpl', active: 1 }]
      if (/\/storage\/tpl\/content/.test(path)) return (o.templates ?? [TPL]).map(volid => ({ volid, size: 100 }))
      if (/\/storage\?content=rootdir/.test(path)) return [{ storage: 'ssd', type: 'rbd', active: 1, avail: 100 * GB, shared: 1 }]
      if (/\/network\?type=any_bridge/.test(path)) return [{ iface: 'vmbr0' }]
      const m = /\/lxc\/(\d+)/.exec(path); const id = m ? Number(m[1]) : 0
      if (path.endsWith('/lxc') && method === 'POST') { made.set(Number(q.get('vmid')), { hostname: q.get('hostname')!, description: q.get('description')!, features: q.get('features'), status: 'stopped' }); return 'UPID:ok' }
      if (m && path.endsWith('/config')) { const c = made.get(id); if (c) return { hostname: c.hostname, description: c.description }; throw new Error('HTTP 500 — no such container') }
      if (m && path.endsWith('/status/current')) return made.has(id) ? { status: made.get(id)!.status } : null
      if (m && path.endsWith('/status/start')) { made.get(id)!.status = 'running'; return 'UPID:start' }
      if (m && path.endsWith('/status/stop')) { made.get(id)!.status = 'stopped'; return 'UPID:stop' }
      if (m && method === 'DELETE') { made.delete(id); return 'UPID:del' }
      throw new Error(`unexpected ${method} ${path}`)
    },
    async waitForTask() {},
  }
  return pve
}

async function seed() {
  const store = new MemoryClusterStore()
  await store.upsert({ id: 'c0123456789', name: 'Site B', kind: 'remote', address: 'pve1.example', port: 8006, note: '', certFingerprint: 'AA', certConfirmedAt: null, certConfirmedBy: null, nodeAddresses: { a: '192.0.2.10' }, allowedRoots: [], monitoring: {}, plexUrl: null, createdBy: 'x' })
  setClusterStore(store); await loadClusters()
}
const ready = { hasLogin: async () => true, address: () => '192.0.2.10' }

test('a remote that can take a runner is offered, with a suggested size', async () => {
  await seed()
  const o = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote(), ...ready })
  assert.equal(o.deployable, true); assert.equal(o.reason, null)
  assert.equal(o.nodes[0].deployable, true); assert.equal(o.nodes[0].suggestion.fits, true)
})

test('each reason a remote cannot be used is said in plain words', async () => {
  await seed()
  const down = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote({ down: true }), ...ready })
  assert.equal(down.deployable, false); assert.match(down.reason!, /did not answer.*offline/)
  const watch = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote({ privs: ['VM.Audit'] }), ...ready })
  assert.equal(watch.deployable, false); assert.match(watch.reason!, /Site B/); assert.ok(watch.help && watch.help.commands.length > 0, 'it says how to allow creating')
  const notAdmin = await remoteOption('c0123456789', 'Site B', actor('operator'), { pve: fakeRemote(), ...ready })
  assert.equal(notAdmin.deployable, false); assert.match(notAdmin.reason!, /admin/i)
  const noTpl = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote({ templates: [] }), ...ready })
  assert.match(noTpl.reason!, /Debian 13 container template/)
  const noLogin = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote(), hasLogin: async () => false, address: () => '192.0.2.10' })
  assert.match(noLogin.reason!, /No node login/)
  const noAddr = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote(), hasLogin: async () => true, address: () => null })
  assert.match(noAddr.reason!, /No address is saved/)
  const off = await remoteOption('c0123456789', 'Site B', actor(), { pve: fakeRemote({ offline: true }), ...ready })
  assert.match(off.reason!, /offline/)
})

const SIZE = suggestSize({ node: 'a', online: true, cores: 4, cpuLoad: 0.5, memTotalMb: 16384, memUsedMb: 4096 })
function parts(over: Partial<DeployDeps> = {}) {
  const events: string[] = []
  const d: DeployDeps = {
    gitlab: { async get() { return { online: true } }, async post(p: string) { events.push('POST ' + p); return { id: 55, token: 'glrt-abcdefgh12345' } }, async del(p: string) { events.push('DEL ' + p) } } as any,
    gitlabUrl: 'http://gitlab.example.lan',
    reach: async () => { events.push('reach'); return null },
    createGuest: async () => { events.push('create'); return { vmid: 300, steps: ['a-1 (300) exists on a (read back).'], remove: async () => { events.push('remove guest') } } },
    runInGuest: async (_n, _v, script) => { events.push('install'); assert.match(script, /cannot be reached from this container/); return { code: 0, output: 'ok' } },
    audit: async a => { events.push('audit ' + a) }, sleep: async () => {}, ...over,
  }
  return { d, events }
}

test('GitLab not reachable from the remote: it says so plainly and nothing is made, no GitLab runner either', async () => {
  const { d, events } = parts({ reach: async () => 'GitLab at http://gitlab.example.lan cannot be reached from a. A GitLab that only answers on your home network is not visible from a remote cluster.' })
  const { job, done } = startDeploy({ node: 'a', name: 'runner-a', size: SIZE, clusterTag: 'remote-site', actor: 'a@example.com' }, d)
  await done
  const j = getDeployJob(job.id)!
  assert.equal(j.status, 'failed'); assert.match(j.error!, /cannot be reached.*home network/)
  assert.equal(j.rolledBack, false, 'nothing was made, so nothing was removed')
  assert.deepEqual(events, ['audit gitlab.deploy-runner', 'audit gitlab.deploy-runner.failed'], 'no runner token asked for, no container made')
  assert.equal(j.steps[0].id, 'reach'); assert.equal(j.steps[0].status, 'failed')
})

test('remote deploy order: reach, token, create, install, seen; read-back lines show on the create step; the token is in no step', async () => {
  const { d, events } = parts()
  const { job, done } = startDeploy({ node: 'a', name: 'runner-a', size: SIZE, clusterTag: 'remote-site', actor: 'a@example.com' }, d)
  await done
  const j = getDeployJob(job.id)!
  assert.equal(j.status, 'done')
  assert.deepEqual(events, ['audit gitlab.deploy-runner', 'reach', 'POST /api/v4/user/runners', 'create', 'install'])
  assert.match(j.steps.find(s => s.id === 'create')!.note!, /read back/)
  assert.doesNotMatch(JSON.stringify(j), /glrt-/)
})

test('a failed install on a remote removes the container and the runner it made', async () => {
  const { d, events } = parts({ runInGuest: async () => ({ code: 7, output: 'GitLab at http://gitlab.example.lan cannot be reached from this container. glrt-abcdefgh12345' }) })
  const { job, done } = startDeploy({ node: 'a', name: 'runner-a', size: SIZE, clusterTag: 'remote-site', actor: 'a@example.com' }, d)
  await done
  const j = getDeployJob(job.id)!
  assert.equal(j.status, 'failed'); assert.equal(j.rolledBack, true)
  assert.ok(events.includes('remove guest') && events.includes('DEL /api/v4/runners/55'))
  assert.doesNotMatch(JSON.stringify(j), /glrt-abcdefgh12345/)
})

test('the install script checks GitLab from inside the container only when asked', () => {
  const base = { url: 'http://gitlab.example.lan', token: 'glrt-abcdefgh12345', concurrency: 2, name: 'runner-a' }
  assert.match(installScript({ ...base, checkReach: true }), /curl -sS -o \/dev\/null --max-time 20 'http:\/\/gitlab\.example\.lan' \|\| \{ echo .*exit 7/)
  assert.doesNotMatch(installScript(base), /exit 7/)
})

test('the real remote create goes through Command Center, reads back, and removes only what it made', async () => {
  await seed()
  const pve = fakeRemote()
  const keyctl: string[] = []
  const d = realRemoteDeployDeps('c0123456789', {} as any, 'http://gitlab.example.lan', actor(), { pve, allowDocker: async (n, v) => { keyctl.push(`${n}:${v}`); pve.made.get(v).status = 'running'; return { code: 0, output: '' } } })
  const g = await d.createGuest('a', 'runner-a', SIZE)
  assert.deepEqual(keyctl, ['a:200'])
  assert.equal(pve.made.get(200).features, 'nesting=1')
  assert.equal(g.vmid, 200); assert.ok(g.steps!.some(s => /read back/.test(s)))
  assert.ok(pve.calls.some((c: string) => c === 'POST /nodes/a/lxc'))
  assert.equal(pve.made.get(200).status, 'running')
  assert.match(pve.made.get(200).description, /GitLab runner/)
  await g.remove()
  assert.equal(pve.made.has(200), false)
})

test('when keyctl cannot be set over the node login, the container is removed and the reason says so', async () => {
  await seed()
  const pve = fakeRemote()
  const d = realRemoteDeployDeps('c0123456789', {} as any, 'http://gitlab.example.lan', actor(), { pve, allowDocker: async () => ({ code: 1, output: 'boom' }) })
  await assert.rejects(d.createGuest('a', 'runner-a', SIZE), /Docker could not be allowed.*removed/)
  assert.equal(pve.made.has(200), false)
})

test('the real remote create is refused for a watch-only connection, with the reason', async () => {
  await seed()
  const d = realRemoteDeployDeps('c0123456789', {} as any, 'http://gitlab.example.lan', actor(), { pve: fakeRemote({ privs: ['VM.Audit'] }) })
  await assert.rejects(d.createGuest('a', 'runner-a', SIZE), /Site B/)
})
