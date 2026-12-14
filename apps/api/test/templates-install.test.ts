// The guided template install: where a template is downloaded to, the skip when it is already there, TurnKey's
// first-boot preseed, the health check, and clean-up of a failed run. Against a fake cluster; nothing is real.
//   cd apps/api && node --import tsx --test test/templates-install.test.ts
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as wiz from '../src/lib/templates/wizard'
import * as svc from '../src/lib/templates/service'
import { pickTemplateStores, existingCopies, NOT_FOR_TEMPLATES } from '../src/lib/templates/storage-pick'
import { inithooksConf, redactedConf, writeConfScript, checkScript, parseCheck, checkProblem, isTurnkeyTemplate, turnkeySize, confWritten } from '../src/lib/templates/turnkey-install'
import { requiredRole, needsConfirm, needsPassword } from '../src/lib/roles'
import { tokenForbidden } from '../src/lib/api-tokens'
import { describeAction } from '../src/lib/confirm-text'

const t = (storage: string, node: string, shared: boolean, over: Record<string, unknown> = {}): svc.Target => ({ node, storage, content: ['vztmpl'], shared, freeGb: 100, totalGb: 200, active: true, type: 'dir', ...over })
const v = (storage: string, node: string, shared: boolean, name: string) => ({ volid: `${storage}:vztmpl/${name}`, storage, node, shared, name, ctime: 1_700_000_000, size: 1 })

// ── which storage ─────────────────────────────────────────────────────────────

test('storages: media, backup and PBS stores are never listed, Ceph data is last and never the default', () => {
  const targets = [t('media-hdd', 'n1', true, { type: 'cephfs' }), t('pbs-backup', 'n1', true), t('cephfs', 'n1', true, { type: 'cephfs' }), t('QNAP', 'n1', true, { type: 'cifs' }), t('local', 'n1', false), t('local', 'n2', false)]
  // media-hdd holds the most templates: it must still not be chosen.
  const vols = [v('media-hdd', 'n1', true, 'a.tar.zst'), v('media-hdd', 'n1', true, 'b.tar.zst'), v('media-hdd', 'n1', true, 'c.tar.zst'), v('local', 'n1', false, 'x.tar.zst'), v('QNAP', 'n1', true, 'y.tar.zst'), v('QNAP', 'n1', true, 'z.tar.zst')]
  const r = pickTemplateStores(targets, vols, 'n1')
  assert.deepEqual(r.hidden.sort(), ['media-hdd', 'pbs-backup'])
  assert.deepEqual(r.stores.map(s => s.storage), ['QNAP', 'local', 'cephfs'])
  assert.equal(r.default, 'QNAP')
  assert.equal(r.stores.find(s => s.storage === 'cephfs')!.discouraged, true)
  assert.equal(r.stores.find(s => s.storage === 'QNAP')!.count, 2)
})

test('storages: only this node\'s local stores, shared first, default is the one with most templates', () => {
  const targets = [t('local', 'n1', false), t('local', 'n2', false), t('nas', 'n1', true)]
  const r = pickTemplateStores(targets, [v('local', 'n1', false, 'a.tar.zst'), v('local', 'n1', false, 'b.tar.gz'), v('nas', 'n1', true, 'c.tar.xz'), v('local', 'n2', false, 'd.tar.zst')], 'n1')
  assert.deepEqual(r.stores.map(s => s.storage), ['nas', 'local'])
  assert.equal(r.default, 'local')
  assert.equal(r.stores.find(s => s.storage === 'local')!.count, 2)
  assert.equal(pickTemplateStores([], [], 'n1').default, null)
  assert.equal(pickTemplateStores([t('nas', 'n1', true, { active: false })], [], 'n1').stores.length, 0)
  for (const n of ['media', 'Media-HDD', 'backup', 'pbs-backup', 'movies', 'archive-1']) assert.ok(NOT_FOR_TEMPLATES.test(n), n)
  for (const n of ['QNAP', 'local', 'titan-nvme', 'templates', 'nas-iso', 'isos']) assert.ok(!NOT_FOR_TEMPLATES.test(n), n)
})

test('already downloaded: found on a shared store from any node, or on this node\'s own', () => {
  const vols = [v('nas', 'n1', true, 'a.tar.zst'), v('local', 'n2', false, 'a.tar.zst'), v('local', 'n1', false, 'b.tar.zst')]
  assert.deepEqual(existingCopies('a.tar.zst', vols, 'n1').map(c => c.volid), ['nas:vztmpl/a.tar.zst'])
  assert.deepEqual(existingCopies('a.tar.zst', vols, 'n2').map(c => c.storage), ['nas', 'local'])
  assert.deepEqual(existingCopies('zzz.tar.zst', vols, 'n1'), [])
})

// ── the preseed ───────────────────────────────────────────────────────────────

const FB = { rootPass: 'RootPass_12345678901', appPass: 'AppPass_123456789012', dbPass: 'DbPass_1234567890123', appEmail: 'admin@example.com', appDomain: 'app.example.com', securityUpdates: true }

test('inithooks: every first-boot question is answered, secrets only in the file, never in the redacted copy', () => {
  const c = inithooksConf(FB)
  for (const k of ['ROOT_PASS', 'DB_PASS', 'APP_PASS', 'APP_EMAIL', 'APP_DOMAIN', 'SEC_UPDATES', 'HUB_APIKEY']) assert.match(c, new RegExp(`^export ${k}='`, 'm'), k)
  assert.match(c, /^export ROOT_PASS='RootPass_12345678901'$/m)
  assert.match(c, /^export SEC_UPDATES='FORCE'$/m)
  assert.match(c, /^export HUB_APIKEY='SKIP'$/m)
  assert.match(inithooksConf({ ...FB, securityUpdates: false }), /SEC_UPDATES='SKIP'/)
  assert.match(inithooksConf({ ...FB, extra: { MAIL_HOST: 'mail.example.com' } }), /^export MAIL_HOST='mail.example.com'$/m)
  const r = redactedConf(c)
  assert.ok(!r.includes('RootPass') && !r.includes('AppPass') && !r.includes('admin@example.com'))
  assert.match(r, /^export ROOT_PASS=…$/m)
  assert.throws(() => inithooksConf({ ...FB, rootPass: "x'; rm -rf /; '" }), /plain password/)
  assert.throws(() => inithooksConf({ ...FB, appEmail: 'not an email' }), /email/)
  assert.throws(() => inithooksConf({ ...FB, appDomain: 'a b;c' }), /domain/)
  assert.throws(() => inithooksConf({ ...FB, extra: { ROOT_PASS: 'x' } }), /extra/)
  assert.throws(() => inithooksConf({ ...FB, extra: { OK_KEY: "a'b" } }), /characters/)
  assert.match(inithooksConf({ ...FB, appDomain: 'DEFAULT' }), /APP_DOMAIN='DEFAULT'/)
})

test('inithooks: the node script mounts the stopped disk, owns the file as the guest root, and carries the secret only in its body', () => {
  const sc = writeConfScript(205, inithooksConf(FB))
  assert.match(sc, /pct mount \$ID/); assert.match(sc, /pct unmount \$ID/)
  assert.match(sc, /stat -c %u "\$ROOT\/etc"/); assert.match(sc, /chmod 600/)
  assert.match(sc, /<<'HPX_CONF_EOF'/)
  assert.equal(confWritten('@@hpx conf written\n', 0), true)
  assert.equal(confWritten('@@hpx conf written\n', 2), false)
  assert.throws(() => writeConfScript(5, 'x'), /Bad container/)
  assert.throws(() => writeConfScript(205, 'x\nHPX_CONF_EOF\nrm -rf /'), /terminator/)
})

test('health check: reads the preseed consumed, the web port and the root login', () => {
  const sc = checkScript(205, FB.rootPass)
  assert.match(sc, /^pct exec 205 -- bash -s <<'HPX_GUEST_EOF'/); assert.match(sc, /127\.0\.0\.1/)
  assert.throws(() => checkScript(205, "x'y"), /Bad password/)
  const ok = parseCheck('##CONF gone\n##HTTP https 443 200\n##HTTP http 80 301\n##ROOT ok\n')
  assert.deepEqual(ok, { firstBootDone: true, web: { scheme: 'https', port: 443, status: 200 }, root: 'ok' })
  assert.equal(checkProblem(ok), null)
  assert.match(checkProblem(parseCheck('##CONF present\n##HTTP https 443 000\n##HTTP http 80 000\n##ROOT unknown'))!, /not answered/)
  assert.match(checkProblem(parseCheck('##CONF gone\n##HTTP http 80 200\n##ROOT bad'))!, /root password/)
  assert.equal(parseCheck('##HTTP http 80 502\n##HTTP https 443 000').web, null)
  assert.equal(isTurnkeyTemplate('debian-12-turnkey-ghost_18.0-1_amd64.tar.gz'), true)
  assert.equal(isTurnkeyTemplate('debian-12-standard_12.7-1_amd64.tar.zst'), false)
  assert.deepEqual(turnkeySize('debian-12-turnkey-gitlab_18.0-1_amd64.tar.gz'), { cores: 2, memoryMb: 4096, diskGb: 20 })
  assert.deepEqual(turnkeySize('debian-12-turnkey-wordpress_18.0-1_amd64.tar.gz'), { cores: 1, memoryMb: 1024, diskGb: 8 })
})

// ── the wizard, against a fake cluster ───────────────────────────────────────

const TK = 'debian-12-turnkey-core_18.0-1_amd64.tar.gz'
const APL = [{ template: TK, package: 'turnkey-core', os: 'debian-12', version: '18.0-1', section: 'turnkeylinux', type: 'lxc', architecture: 'amd64', headline: 'TurnKey Core' },
  { template: 'alpine-3.24-default_20261105_amd64.tar.xz', os: 'alpine', version: '3.24-default', section: 'system', type: 'lxc', architecture: 'amd64' }]

function cluster(over: { have?: string[]; vaultOpen?: boolean; check?: () => string; writeFails?: boolean } = {}) {
  const calls: Array<{ path: string; method: string; body?: string }> = []
  const saved: Record<string, Record<string, string>> = {}
  const audits: string[] = []
  const scripts: string[] = []
  const content = new Set<string>(over.have ?? [])
  const guests = new Map<number, Record<string, any>>()
  const state = { ha: [] as any[], jobs: [{ id: 'bk', vmid: '100,101', schedule: 'daily' }], running: new Set<number>() }
  const view: any = {
    nodes: [{ node: 'n1', online: true, cores: 4, memTotalMb: 8000, memUsedMb: 1000, bridges: [{ iface: 'vmbr0', cidr: '192.0.2.2/24', prefix: 24, gateway: '192.0.2.1' }], haGuests: 0, address: '192.0.2.2' }],
    storages: [], guests: [100, 101].map(id => ({ vmid: id, node: 'n1', type: 'lxc', name: `g${id}`, status: 'running', config: { net0: `name=eth0,ip=192.0.2.${id}/24` } })), partial: [], nextId: 102,
  }
  const pve: svc.Pve = {
    async fetchStrict(p: string, method = 'GET', body?: string): Promise<any> {
      calls.push({ path: p, method, body })
      let m: RegExpExecArray | null
      if (p === '/nodes') return [{ node: 'n1', status: 'online' }]
      if (p === '/nodes/n1/status') return { 'current-kernel': { machine: 'x86_64' } }
      if (p === '/nodes/n1/aplinfo' && method === 'GET') return APL
      if (p === '/nodes/n1/aplinfo' && method === 'POST') { const b = new URLSearchParams(body); content.add(`${b.get('storage')}:vztmpl/${b.get('template')}`); return 'UPID:n1:0001:0002:0003:download:x:root@pam:' }
      if (p === '/cluster/resources?type=vm') return [...view.guests.map((g: any) => g.vmid), ...guests.keys()].map(id => ({ vmid: id, type: 'lxc', node: 'n1', name: `g${id}`, status: 'running' }))
      if (/\/storage\?content=vztmpl$/.test(p)) return [{ storage: 'QNAP', type: 'cifs', content: 'vztmpl,iso', active: 1, shared: 1, avail: 1e11, total: 2e11 }, { storage: 'media-hdd', type: 'cephfs', content: 'vztmpl', active: 1, shared: 1, avail: 1e12, total: 2e12 }]
      if (/\/storage\?content=rootdir$/.test(p)) return [{ storage: 'titan-nvme', content: 'rootdir', active: 1, avail: 1e11, total: 2e11 }]
      if ((m = /\/storage\/([^/]+)\/content\?content=vztmpl$/.exec(p))) return [...content].filter(c => c.startsWith(`${m![1]}:`)).map(volid => ({ volid }))
      if (/\/cluster\/ha\/resources$/.test(p) && method === 'GET') return state.ha
      if (/\/cluster\/ha\/resources$/.test(p) && method === 'POST') { state.ha.push({ sid: new URLSearchParams(body).get('sid') }); return null }
      if ((m = /\/cluster\/ha\/resources\/(.+)$/.exec(p)) && method === 'DELETE') { state.ha = state.ha.filter(r => r.sid !== decodeURIComponent(m![1])); return null }
      if (p === '/cluster/backup' && method === 'GET') return state.jobs
      if (/^\/cluster\/backup\//.test(p) && method === 'PUT') { const b = new URLSearchParams(body); if (b.has('vmid')) state.jobs[0].vmid = b.get('vmid')!; return null }
      if (/\/lxc$/.test(p) && method === 'POST') { const b = new URLSearchParams(body); guests.set(Number(b.get('vmid')), { description: b.get('description'), tags: b.get('tags') }); return 'UPID:n1:1:2:3:vzcreate:x:root@pam:' }
      if ((m = /\/lxc\/(\d+)\/config$/.exec(p))) { const g = guests.get(Number(m[1])); if (!g) throw new Error('no such guest'); return g }
      if ((m = /\/lxc\/(\d+)\/status\/start$/.exec(p))) { state.running.add(Number(m[1])); return 'UPID:n1:1:2:3:vzstart:x:root@pam:' }
      if ((m = /\/lxc\/(\d+)\/status\/stop$/.exec(p))) { state.running.delete(Number(m[1])); return 'UPID:n1:1:2:3:vzstop:x:root@pam:' }
      if ((m = /\/lxc\/(\d+)\/status\/current$/.exec(p))) return { status: state.running.has(Number(m[1])) ? 'running' : 'stopped' }
      if ((m = /\/lxc\/(\d+)\?purge=1/.exec(p)) && method === 'DELETE') { guests.delete(Number(m[1])); return 'UPID:n1:1:2:3:vzdestroy:x:root@pam:' }
      if (/\/tasks\/.*\/status$/.test(p)) return { status: 'stopped', exitstatus: 'OK' }
      if (/\/tasks\/.*\/log/.test(p)) return []
      throw new Error(`unexpected ${method} ${p}`)
    },
  }
  const deps: wiz.TplDeps = {
    pve,
    cluster: async () => ({ view: { ...view, guests: [...view.guests, ...[...guests.keys()].map(id => ({ vmid: id, node: 'n1', type: 'lxc', name: `new${id}`, status: 'running', config: {} }))] }, live: { seen: [], unknown: [] }, rule: { kind: 'next-free' }, naming: null }),
    vaultOpen: async () => over.vaultOpen ?? true,
    saveSecrets: async (c, p, val) => { saved[`${c}/${p}`] = val },
    deleteSecrets: async (c, p) => { delete saved[`${c}/${p}`] },
    audit: async (a, r) => { audits.push(`${a} ${r}`) },
    fetchText: async () => '', sleep: async () => {},
    busy: () => () => undefined, busyGuests: () => [],
    readSecrets: async (c, p) => saved[`${c}/${p}`] ?? {},
    nodeRun: async (_n, script) => {
      scripts.push(script)
      if (script === 'true') return { code: 0, output: '' }
      if (/pct mount/.test(script)) return over.writeFails ? { code: 2, output: '@@hpx mount failed' } : { code: 0, output: '@@hpx conf written\n' }
      return { code: 0, output: over.check ? over.check() : '##CONF gone\n##HTTP https 443 200\n##HTTP http 80 301\n##ROOT ok\n' }
    },
  }
  return { deps, calls, saved, audits, scripts, content, guests, state }
}

const IN = { kind: 'ct', node: 'n1', vmid: 105, name: 'core-1', source: `QNAP:vztmpl/${TK}`, cores: 1, memoryMb: 512, diskGb: 4, storage: 'titan-nvme', bridge: 'vmbr0', ip: '192.0.2.105/24', gateway: '192.0.2.1', access: 'password', start: true,
  turnkey: { appEmail: 'admin@example.com', appDomain: '192.0.2.105', securityUpdates: false } }

test('plan: a template not on the storage is downloaded first, to a template store that is not media or backup', async () => {
  const c = cluster()
  const r = await wiz.plan(c.deps, IN, 'a@b')
  assert.ok(r.plan, r.errors.join())
  assert.deepEqual(r.plan!.steps.map(s => s.id), ['check', 'download', 'vault', 'create', 'inithooks', 'start', 'firstboot', 'health'])
  assert.match(r.plan!.lines.join('\n'), /Download debian-12-turnkey-core.*to QNAP/)
  assert.match(r.plan!.lines.join('\n'), /First boot, answered in advance/)
  const media = await wiz.plan(c.deps, { ...IN, source: `media-hdd:vztmpl/${TK}` }, 'a@b')
  assert.match(media.errors.join(), /media or backup/)
  const none = await wiz.plan(c.deps, { ...IN, source: `nowhere:vztmpl/${TK}` }, 'a@b')
  assert.match(none.errors.join(), /could not be read|does not take container templates/)
  assert.equal(c.calls.filter(x => x.method === 'POST').length, 0)
})

test('plan: a template already there skips the download; a name Proxmox does not list cannot be downloaded', async () => {
  const c = cluster({ have: [`QNAP:vztmpl/${TK}`] })
  const r = await wiz.plan(c.deps, IN, 'a@b')
  assert.ok(r.plan, r.errors.join())
  assert.ok(!r.plan!.steps.some(s => s.id === 'download'))
  assert.match(r.plan!.lines.join('\n'), /already on QNAP/)
  const { done } = await wiz.apply(c.deps, r.plan!.id, 'a@b'); await done
  assert.ok(!c.calls.some(x => /aplinfo$/.test(x.path) && x.method === 'POST'), 'no download call')
  const c2 = cluster()
  assert.match((await wiz.plan(c2.deps, { ...IN, source: 'QNAP:vztmpl/debian-12-turnkey-bogus_1.0-1_amd64.tar.gz' }, 'a@b')).errors.join(), /not on Proxmox's list/)
})

test('plan: TurnKey needs a reachable node and valid answers; a key-only login becomes a password', async () => {
  const c = cluster({ have: [`QNAP:vztmpl/${TK}`] })
  assert.match((await wiz.plan(c.deps, { ...IN, turnkey: { ...IN.turnkey, appEmail: 'nope' } }, 'a@b')).errors.join(), /email/)
  const r = await wiz.plan(c.deps, { ...IN, access: 'ssh-key' }, 'a@b')
  assert.equal(r.plan!.input.access, 'password'); assert.match(r.warnings.join(), /root password at first boot/)
  const noRun = cluster({ have: [`QNAP:vztmpl/${TK}`] }); delete noRun.deps.nodeRun
  assert.match((await wiz.plan(noRun.deps, IN, 'a@b')).errors.join(), /no way to reach the node/)
  const down = cluster({ have: [`QNAP:vztmpl/${TK}`] }); down.deps.nodeRun = async () => ({ code: 255, output: 'No SSH login is saved' })
  assert.match((await wiz.plan(down.deps, IN, 'a@b')).errors.join(), /cannot reach n1/)
})

test('install: download, vault, create, preseed, start, first boot, health, and an end result', async () => {
  const c = cluster()
  const r = await wiz.plan(c.deps, IN, 'a@b')
  const { job, done } = await wiz.apply(c.deps, r.plan!.id, 'a@b'); await done
  assert.equal(job.status, 'done', job.error)
  assert.deepEqual(job.steps.map(s => s.status), ['done', 'done', 'done', 'done', 'done', 'done', 'done', 'done'])
  const order = c.calls.filter(x => x.method !== 'GET').map(x => `${x.method} ${x.path.replace(/\/nodes\/n1\//, '')}`)
  assert.ok(order.indexOf('POST aplinfo') < order.indexOf('POST lxc'), 'download before create')
  assert.ok(order.indexOf('POST lxc') < order.indexOf('POST lxc/105/status/start'))
  const conf = c.scripts.find(s => /pct mount/.test(s))!
  assert.ok(c.scripts.indexOf(conf) < c.scripts.findIndex(s => /Check|HPX_GUEST_EOF/.test(s)), 'preseed written before the checks')
  const v = c.saved['apps/guest-ct-105']
  assert.ok(v.root_password && v.app_password && v.db_password && v.app_email === 'admin@example.com')
  assert.ok(conf.includes(`ROOT_PASS='${v.root_password}'`) && conf.includes(`APP_PASS='${v.app_password}'`) && conf.includes("APP_EMAIL='admin@example.com'") && conf.includes("APP_DOMAIN='192.0.2.105'") && conf.includes("SEC_UPDATES='SKIP'"))
  const log = job.log.join('\n') + JSON.stringify(job.steps)
  for (const sec of [v.root_password, v.app_password, v.db_password]) assert.ok(!log.includes(sec), 'a secret reached the job log')
  assert.equal(new URLSearchParams(c.calls.find(x => /\/lxc$/.test(x.path) && x.method === 'POST')!.body).get('tags'), 'turnkey')
  assert.deepEqual(job.result, { turnkey: true, ip: '192.0.2.105', url: 'https://192.0.2.105', scheme: 'https', port: 443, vaultItem: 'apps/guest-ct-105', root: 'ok', notes: [] })
  // The login is shown from the vault on request, and not to someone else.
  const login = await wiz.loginOf(c.deps, job.jobId, 'a@b')
  assert.ok(login.items.some(i => i.value === v.app_password) && login.items.some(i => i.value === v.root_password))
  await assert.rejects(wiz.loginOf(c.deps, job.jobId, 'other@b'), /No such job/)
  await assert.rejects(wiz.loginOf(c.deps, job.jobId, 'a@b', Date.now() + 31 * 60_000), /no longer shown/)
  assert.ok(c.audits.includes('templates.login.reveal ct:105'))
})

test('install: a wrong root password fails the health check and names it', async () => {
  const c = cluster({ have: [`QNAP:vztmpl/${TK}`], check: () => '##CONF gone\n##HTTP https 443 200\n##ROOT bad\n' })
  const r = await wiz.plan(c.deps, IN, 'a@b')
  const { job, done } = await wiz.apply(c.deps, r.plan!.id, 'a@b'); await done
  assert.equal(job.status, 'failed')
  assert.match(job.error!, /root password on the appliance/)
  assert.equal(job.steps.find(s => s.id === 'firstboot')!.status, 'done')
  assert.equal(job.steps.find(s => s.id === 'health')!.status, 'failed')
})

test('failure and clean-up: a failed preseed leaves the guest, then clean-up removes only what this job made', async () => {
  const c = cluster({ have: [`QNAP:vztmpl/${TK}`], writeFails: true })
  const r = await wiz.plan(c.deps, { ...IN, ha: true, backupJob: 'bk' }, 'a@b')
  const { job, done } = await wiz.apply(c.deps, r.plan!.id, 'a@b'); await done
  assert.equal(job.status, 'failed')
  assert.match(job.error!, /first-boot answers could not be written/)
  assert.equal(job.steps.find(s => s.id === 'start')!.status, 'skipped')
  assert.ok(c.guests.has(105), 'the guest is left in place')
  assert.ok(c.saved['apps/guest-ct-105'], 'its login is still in the vault')
  assert.match(job.log.join('\n'), /Clean-up can remove it/)
  // Nobody else can clean it up, and a guest without the mark is never touched.
  await assert.rejects(wiz.cleanup(c.deps, job.jobId, 'other@b'), /No such job/)
  const g = c.guests.get(105)!; const mark = g.description; g.description = 'somebody else made this'
  await assert.rejects(wiz.cleanup(c.deps, job.jobId, 'a@b'), /does not carry this install's mark/)
  assert.ok(c.guests.has(105))
  g.description = mark
  const out = await wiz.cleanup(c.deps, job.jobId, 'a@b')
  assert.ok(!c.guests.has(105), 'destroyed')
  assert.deepEqual(c.saved, {}, 'vault item removed')
  assert.ok(out.some(l => /destroyed with its disks/.test(l)) && out.some(l => /vault/.test(l)))
  assert.ok(c.calls.some(x => x.method === 'DELETE' && /lxc\/105\?purge=1&destroy-unreferenced-disks=1/.test(x.path)))
  assert.ok(!c.calls.some(x => x.method === 'DELETE' && /lxc\/(100|101)/.test(x.path)), 'no other guest touched')
  await assert.rejects(wiz.cleanup(c.deps, job.jobId, 'a@b'), /already cleaned/)
})

test('clean-up: only a failed job, and a finished one is refused', async () => {
  const c = cluster({ have: [`QNAP:vztmpl/${TK}`] })
  const r = await wiz.plan(c.deps, IN, 'a@b')
  const { job, done } = await wiz.apply(c.deps, r.plan!.id, 'a@b'); await done
  assert.equal(job.status, 'done', job.error)
  await assert.rejects(wiz.cleanup(c.deps, job.jobId, 'a@b'), /stopped with an error/)
})

test('a base system (not TurnKey) installs as before: no preseed, no health check', async () => {
  const c = cluster({ have: ['QNAP:vztmpl/alpine-3.24-default_20261105_amd64.tar.xz'] })
  const { turnkey: _t, ...plain } = IN
  const r = await wiz.plan(c.deps, { ...plain, source: 'QNAP:vztmpl/alpine-3.24-default_20261105_amd64.tar.xz' }, 'a@b')
  assert.ok(r.plan, r.errors.join())
  assert.deepEqual(r.plan!.steps.map(s => s.id), ['check', 'vault', 'create', 'start'])
  const { job, done } = await wiz.apply(c.deps, r.plan!.id, 'a@b'); await done
  assert.equal(job.status, 'done', job.error)
  assert.ok(!c.scripts.some(s => /pct mount/.test(s)))
})

test('routes: the new actions are admin, confirmed and never an API token\'s', () => {
  for (const p of ['/api/templates/jobs/0a1b2c3d-0000-4000-8000-000000000001/cleanup', '/api/templates/jobs/0a1b2c3d-0000-4000-8000-000000000001/login', '/api/templates/jobs/0a1b2c3d-0000-4000-8000-000000000001/publish']) {
    assert.equal(requiredRole('POST', p), 'admin', p); assert.equal(needsConfirm('POST', p), true, p); assert.equal(needsPassword('POST', p), false, p); assert.equal(tokenForbidden('POST', p), true, p)
  }
  const id = '0a1b2c3d-0000-4000-8000-000000000001'
  assert.match(describeAction('POST', `/api/templates/jobs/${id}/cleanup`, `/api/templates/jobs/${id}/cleanup`, {}, {}), /destroyed with its disks/)
  assert.match(describeAction('POST', `/api/templates/jobs/${id}/publish`, `/api/templates/jobs/${id}/publish`, {}, { zone: 'example.com', name: 'blog' }), /blog\.example\.com/)
})

test('download only: the service refuses a media store and a name Proxmox does not offer', async () => {
  const c = cluster()
  await assert.rejects(svc.downloadCt(c.deps.pve, 'n1', 'media-hdd', TK), /media or backup/)
  await assert.rejects(svc.downloadCt(c.deps.pve, 'n1', 'QNAP', 'debian-12-turnkey-bogus_1.0-1_amd64.tar.gz'), /not on Proxmox's list/)
  const upid = await svc.downloadCt(c.deps.pve, 'n1', 'QNAP', TK)
  assert.match(upid, /^UPID:/)
  await assert.rejects(svc.downloadCt(c.deps.pve, 'n1', 'QNAP', TK), /already on QNAP/)
})
