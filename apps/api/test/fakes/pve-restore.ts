// A stand-in for Proxmox for restores over a guest. It keeps what matters: which volume holds which data, configs, locks,
// HA, tasks and backups, and it follows Proxmox's source for what a restore, a vzdump and a cut-off task leave behind:
//   container  new disks first (old and new together), then every old disk goes, then the config is written; a refusal
//              or a failure before that leaves the old one whole and takes the "create" lock off;
//   VM         an old disk goes when the backup has its slot, else it is kept as unused; the old ones go first;
//   vzdump     mode=stop is refused for a guest HA has started; keep rules delete old unprotected backups, and remove=0
//              alone on a full keep rule is refused. Only five protected backups without Datastore.Allocate. One at a time
//              per node: the next one waits. A VM that is off runs ("prelaunch") while it is backed up;
//   the rest   /cluster/resources is a picture up to ten seconds old; every config write puts a uid and an rtime into "meta";
//              a node that is down answers nothing (HTTP 595).
import type { Pve } from '../../src/lib/pbs/guest-backups/context'

export type Conf = Record<string, string | number>
export interface Backup { volid: string; storage: string; vmid: number; type: 'lxc' | 'qemu'; ctime: number; protected: number; size: number; raw: string; data: Record<string, string>; notes: string }
interface Task { upid: string; type: string; id: string; node: string; starttime: number; endtime?: number; status?: string; polls: number; log: string; begin?: () => void; end: () => string }
export type RestoreEnds = 'ok' | 'warnings' | 'refused' | 'fails-before' | 'fails-after' | 'cut-before' | 'cut-after' | 'disk-gone'

const DISK = { lxc: /^(rootfs|mp\d+|unused\d+)$/, qemu: /^(scsi|virtio|sata|ide)\d+$|^efidisk0$/ }
const vol = (v: unknown) => String(v).split(',')[0]
const owned = (v: unknown) => !vol(v).startsWith('/') && !/media=cdrom/.test(String(v))

export class FakeProxmox implements Pve {
  guests = new Map<number, { type: 'lxc' | 'qemu'; node: string; conf: Conf; status: string; qmpstatus?: string; pending?: any[] }>()
  volumes = new Map<string, string>()
  backups: Backup[] = []
  ha = new Map<string, string>()
  tasks: Task[] = []
  calls: string[] = []
  keepLast = 0; restoreEnds: RestoreEnds = 'ok'; vzdumpEnds = 'OK'; avail = 1e12; nodeExcludes: string[] = []
  storageType = 'rbd'; polls = 1; allocate = false; identity = true; ms = 0
  /** A restore that is asked for gets no answer, and starts only this many ms later. */
  late = 0; private waiting: Array<{ at: number; start: () => void }> = []
  down = new Set<string>(); private picture: { at: number; rows: any[] } | null = null
  /** Called before each request: throw here to lose an answer (before the request does anything). */
  before: (call: string, n: number) => void = () => {}
  /** Called after each request did its work: throw here to lose only the answer. */
  after: (call: string, n: number) => void = () => {}
  private n = 1; private clock = 1_800_100_000

  add(vmid: number, type: 'lxc' | 'qemu', conf: Conf, status = 'running', node = 'n1') {
    this.guests.set(vmid, { type, node, conf, status })
    for (const [k, v] of Object.entries(conf)) if (DISK[type].test(k) && owned(v)) this.volumes.set(vol(v), `${k} now`)
    return this
  }
  addBackup(vmid: number, type: 'lxc' | 'qemu', conf: Conf, extra = '', time = 1_800_000_000) {
    const kind = type === 'lxc' ? 'ct' : 'vm', volid = `pbs-a:backup/${kind}/${vmid}/${new Date(time * 1000).toISOString().replace('.000Z', 'Z')}`
    this.backups.push(this.pack(volid, 'pbs-a', vmid, type, conf, extra, time, (k) => `${k} old`))
    return volid
  }
  private pack(volid: string, storage: string, vmid: number, type: 'lxc' | 'qemu', conf: Conf, extra: string, ctime: number, data: (k: string, v: string) => string): Backup {
    const inIt = (k: string, v: unknown) => owned(v) && (type === 'lxc' ? k === 'rootfs' || (/^mp/.test(k) && /backup=1/.test(String(v))) : !/backup=0/.test(String(v)))
    const slots = Object.entries(conf).filter(([k, v]) => DISK[type].test(k) && inIt(k, v))
    const raw = [...Object.entries(conf).map(([k, v]) => `${k}: ${v}`), ...(type === 'qemu' ? slots.map(([k]) => `#qmdump#map:${k}:drive-${k}:fast:raw:`) : []), extra, '[old-snap]', 'mp9: /in/a/snapshot,mp=/x'].join('\n')
    return { volid, storage, vmid, type, ctime, protected: 0, notes: '', size: 5e9, raw, data: Object.fromEntries(slots.map(([k, v]) => [k, data(k, vol(v))])) }
  }
  /** The data a guest holds, by slot; null when it is gone. */
  dataOf(vmid: number): Record<string, string | undefined> | null {
    const g = this.guests.get(vmid); if (!g) return null
    return Object.fromEntries(Object.entries(g.conf).filter(([k, v]) => DISK[g.type].test(k) && owned(v)).map(([k, v]) => [k, this.volumes.get(vol(v))]))
  }
  private sid = (vmid: number) => `${this.guests.get(vmid)?.type === 'qemu' ? 'vm' : 'ct'}:${vmid}`
  /** What every config write of Proxmox does since pve-manager 9.2.33. */
  private stamp(conf: Conf) { if (this.identity && !/uid=/.test(String(conf.meta ?? ''))) conf.meta = `${conf.meta ? `${conf.meta},` : ''}uid=abcdefghijklmnopqrst,rtime=${++this.clock}` }
  task(node: string, type: string, id: number | string, end: () => string, o: { user?: string; log?: string; begin?: () => void } = {}): string {
    const upid = `UPID:${node}:${String(this.n++).padStart(8, '0')}:0001:0001:${type}:${id}:${o.user ?? 'hpx@pve!t'}:`
    this.tasks.push({ upid, type, id: String(id), node, starttime: ++this.clock, polls: this.polls, log: o.log ?? '', begin: o.begin, end })
    return upid
  }
  /** Another backup on this node came first: this one waits. */
  private waits(t: Task) { return t.type === 'vzdump' && this.tasks.some(o => o !== t && o.type === 'vzdump' && o.node === t.node && !o.endtime && o.starttime < t.starttime) }
  private finish(t: Task) { if (t.endtime || this.waits(t)) return; t.begin?.(); t.begin = undefined; t.status = t.end(); t.endtime = ++this.clock }
  /** Every task runs to its end, as Proxmox does with nobody watching. */
  settle() { for (const t of this.tasks) this.finish(t) }
  touched() { return this.calls.filter(c => !c.startsWith('GET')) }

  private restore(vmid: number, b: Backup): string {
    const g = this.guests.get(vmid)!, how = this.restoreEnds
    if (how === 'refused') return "unable to restore CT 101 - restoring 'mp0' to bind mount is only possible for root"
    if (how === 'fails-before') return 'command \'rsync\' failed: exit code 11'
    if (how === 'disk-gone') { this.volumes.delete(vol(g.conf.rootfs ?? g.conf.scsi0)); return 'error during restore' }
    this.stamp(g.conf)
    if (how === 'cut-before') { g.conf.lock = 'create'; return 'unexpected status' }
    const kept: Conf = {}
    for (const [k, v] of Object.entries(g.conf)) if (DISK[g.type].test(k) && owned(v)) {
      if (b.type === 'lxc' || k in b.data) this.volumes.delete(vol(v)); else kept[`unused${Object.keys(kept).length}`] = vol(v)
    }
    if (how === 'fails-after') { if (b.type === 'lxc') this.guests.delete(vmid); else g.conf = { memory: 128, lock: 'create' }; return 'error during restore' }
    if (how === 'cut-after') { g.conf = { lock: 'create' }; return 'unexpected status' }
    const conf: Conf = {}
    for (const line of b.raw.split('[')[0].split('\n')) { const m = /^(\w+): (.*)$/.exec(line); if (m && !DISK[b.type].test(m[1])) conf[m[1]] = m[2] }
    for (const [k, d] of Object.entries(b.data)) { const id = `fast:vm-${vmid}-disk-${100 + this.n++}`; this.volumes.set(id, d); conf[k] = `${id},size=8G` }
    g.conf = { ...conf, ...kept }; g.status = 'stopped'; this.stamp(g.conf)
    return how === 'warnings' ? 'WARNINGS: 1' : 'OK'
  }

  private vzdump(q: URLSearchParams, node: string): string {
    const vmid = Number(q.get('vmid')), g = this.guests.get(vmid)!, storage = q.get('storage')!, mine = () => this.backups.filter(b => b.storage === storage && b.vmid === vmid && !b.protected)
    if (q.get('mode') === 'stop' && this.ha.get(this.sid(vmid)) === 'started') throw new Error('Proxmox POST /vzdump: HTTP 500 — cannot execute a backup with stop mode on a HA managed and enabled Service')
    const off = g.status === 'stopped' && g.type === 'qemu'
    return this.task(node, 'vzdump', vmid, () => {
      delete g.conf.lock; if (off) { g.status = 'stopped'; delete g.qmpstatus }
      if (this.vzdumpEnds !== 'OK' && !/^WARN/.test(this.vzdumpEnds)) return this.vzdumpEnds
      if (q.get('protected') === '1' && this.tooMany(storage, vmid)) return 'job errors'   // "number of protected backups ... limit"
      const prot = q.get('protected') === '1'
      if (this.keepLast && q.get('remove') === '0' && !prot && mine().length >= this.keepLast) return 'job errors'   // "There is a max backup limit"
      const time = ++this.clock, b = this.pack(`${storage}:backup/${g.type === 'lxc' ? 'ct' : 'vm'}/${vmid}/${time}`, storage, vmid, g.type, g.conf, '', time, (_k, v) => this.volumes.get(v) ?? 'nothing')
      b.protected = prot ? 1 : 0; b.notes = (q.get('notes-template') ?? '').replace('{{guestname}}', String(g.conf.hostname ?? g.conf.name))
      this.backups.push(b)
      if (this.keepLast && q.get('remove') !== '0') for (const x of mine().sort((a, c) => a.ctime - c.ctime).slice(0, -this.keepLast)) this.backups.splice(this.backups.indexOf(x), 1)
      return this.vzdumpEnds
    }, { log: /^WARN/.test(this.vzdumpEnds) ? "INFO: Starting Backup\nWARN: unable to add notes - denied\nINFO: done" : '', begin: () => { this.stamp(g.conf); g.conf.lock = 'backup'; if (off) { g.status = 'running'; g.qmpstatus = 'prelaunch' } } })
  }
  private tooMany = (storage: string, vmid: number) => !this.allocate && this.backups.filter(b => b.storage === storage && b.vmid === vmid && b.protected).length >= 5

  async fetchStrict<T>(path: string, method = 'GET', body?: string): Promise<T> {
    const call = `${method} ${path}${body ? ` ${body}` : ''}`
    for (const w of this.waiting.filter(x => x.at <= this.ms)) { this.waiting.splice(this.waiting.indexOf(w), 1); w.start() }
    this.calls.push(call)
    this.before(call, this.calls.length)
    const r = this.answer(path, method, new URLSearchParams(body ?? ''))
    this.after(call, this.calls.length)
    return r === undefined || r === null ? r : JSON.parse(JSON.stringify(r))
  }

  private answer(full: string, method: string, q: URLSearchParams): any {
    const [path, search] = full.split('?'), s = new URLSearchParams(search ?? ''), p = path.split('/').slice(1).map(decodeURIComponent)
    const gone = () => { throw new Error(`Proxmox ${method} ${path}: HTTP 500 — Configuration file 'nodes/${p[1]}/x.conf' does not exist`) }
    if (path === '/cluster/resources' && s.get('type') === 'storage') return ['pbs-a', 'fast', 'slow'].map(storage => ({ storage, node: 'n1', status: 'available' }))
    if (path === '/cluster/resources') {
      if (!this.picture || this.ms - this.picture.at >= 10_000) this.picture = { at: this.ms, rows: [...this.guests].map(([vmid, g]) => ({ type: g.type, vmid, node: g.node, name: String(g.conf.hostname ?? g.conf.name ?? ''), status: g.status, template: 0 })) }
      return this.picture.rows
    }
    if (path === '/access/permissions') return { [s.get('path')!]: { 'Datastore.AllocateSpace': 1, ...(this.allocate ? { 'Datastore.Allocate': 1 } : {}) } }
    if (path === '/cluster/backup') return []
    if (path === '/storage') return [{ storage: 'pbs-a', type: 'pbs', server: '192.0.2.50', port: 8007, datastore: 'ds', content: 'backup' }, { storage: 'fast', type: this.storageType, content: 'rootdir,images' }, { storage: 'slow', type: 'dir', content: 'rootdir,images' }]
    if (path === '/cluster/ha/resources') return [...this.ha].map(([sid, state]) => ({ sid, state }))
    if (p[0] !== 'nodes') throw new Error(`fake: unhandled ${method} ${full}`)
    const node = p[1]
    if (this.down.has(node)) throw new Error(`Proxmox ${method} ${path}: HTTP 595 — No route to host`)
    const open = ({ polls: _p, end: _e, begin: _b, log: _l, ...t }: Task) => t
    if (p[2] === 'tasks' && !p[3]) return this.tasks.filter(t => t.node === node && (!s.get('vmid') || t.id === s.get('vmid')) && (!s.get('typefilter') || t.type === s.get('typefilter')) && (s.get('source') !== 'active' || !t.endtime)).map(open).reverse()
    if (p[2] === 'tasks') {
      const t = this.tasks.find(x => x.upid === p[3]); if (!t) throw new Error('HTTP 500 — no such task')
      if (p[4] === 'log') return t.log.split('\n').map((x, i) => ({ n: i + 1, t: x }))
      if (!t.endtime && !this.waits(t)) { t.begin?.(); t.begin = undefined }
      if (t.polls-- <= 0) this.finish(t)
      return t.endtime ? { status: 'stopped', exitstatus: t.status } : { status: 'running' }
    }
    if (p[2] === 'vzdump' && p[3] === 'extractconfig') return this.backups.find(b => b.volid === s.get('volume'))!.raw
    if (p[2] === 'vzdump' && p[3] === 'defaults') return this.nodeExcludes.length ? { 'exclude-path': this.nodeExcludes.join(',') } : {}
    if (p[2] === 'vzdump') return this.vzdump(q, node)
    if (p[2] === 'storage' && p[4] === 'status') return { active: 1, avail: this.avail, total: 1e13 }
    if (p[2] === 'storage' && p[4] === 'content') {
      if (s.get('content') === 'backup') return this.backups.filter(b => b.storage === p[3] && String(b.vmid) === s.get('vmid')).map(b => ({ volid: b.volid, vmid: b.vmid, ctime: b.ctime, size: b.size, content: 'backup', notes: b.notes, ...(b.protected ? { protected: 1 } : {}) }))
      return [...this.volumes.keys()].filter(v => v.startsWith(`${p[3]}:vm-${s.get('vmid')}-`)).map(volid => ({ volid }))
    }
    const type = p[2] as 'lxc' | 'qemu'
    if (!p[3] && method === 'POST') {
      const vmid = Number(q.get('vmid')), b = this.backups.find(x => x.volid === (q.get('ostemplate') ?? q.get('archive')))!, g = this.guests.get(vmid)
      if (g?.conf.lock) throw new Error(`Proxmox POST ${path}: HTTP 500 — CT is locked (${g.conf.lock})`)
      if (g?.status === 'running') throw new Error(`Proxmox POST ${path}: HTTP 500 — unable to restore: running`)
      const start = () => this.task(node, type === 'lxc' ? 'vzrestore' : 'qmrestore', vmid, () => this.restore(vmid, b), { log: `recovering backed-up configuration from '${b.volid}'` })
      if (!this.late) return start()
      this.waiting.push({ at: this.ms + this.late, start })
      throw new Error('Proxmox gave no answer within 15s')
    }
    const vmid = Number(p[3]), g = this.guests.get(vmid)
    if (!g || g.node !== node) return gone()
    if (p[4] === 'config') return g.conf
    if (p[4] === 'pending') return g.pending ?? Object.entries(g.conf).map(([key, value]) => ({ key, value }))
    if (p[4] === 'status' && p[5] === 'current') return { status: g.status, ...(g.qmpstatus ? { qmpstatus: g.qmpstatus } : {}) }
    throw new Error(`fake: unhandled ${method} ${full}`)
  }
}
