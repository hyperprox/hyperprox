// A fake Proxmox cluster for the firewall tests: it keeps the datacenter, node and guest firewall files and answers the API the way
// Proxmox does (a rule posted with a position goes in at that position; a set cannot be deleted while it has entries). Made-up names
// (alpha, bravo, charlie) and 10.20.0.x addresses. Used by firewall-service.test.ts and to produce the API samples.
import { FirewallArea, type FwStore, type PendingRec } from '../src/lib/firewall/service'
import { type OutcomeView } from '../src/lib/firewall/model'
import type { Pve } from '../src/lib/pbs/guest-backups/context'

/** Proxmox's digest is of the whole file (the datacenter's includes its security groups). */
const digestOf = (f: any): string => { const j = JSON.stringify([f.options, f.rules, f.aliases, f.ipset, f.groups ?? null]); let h = 7; for (let i = 0; i < j.length; i++) h = (Math.imul(h, 31) + j.charCodeAt(i)) >>> 0; return h.toString(16) }
export const SELF = '10.20.0.50', ADMIN = '10.20.0.60'
export const actor = (o: Partial<{ role: any; token: string | null; sid: string; email: string }> = {}) => ({ sid: 's1', email: 'admin@example.test', role: 'admin' as const, token: null as string | null, ...o })
export const C = { kind: 'cluster' }
export const G101 = { kind: 'guest', node: 'alpha', vmid: 101, type: 'lxc' }

export interface FFile { options: Record<string, any>; rules: any[]; aliases: any[]; ipset: Record<string, { comment?: string; entries: any[] }> }
export const ffile = (o: Partial<FFile> = {}): FFile => ({ options: {}, rules: [], aliases: [], ipset: {}, ...o })

export function fakeCluster(o: { ceph?: boolean } = {}) {
  const cluster = { ...ffile({ options: { enable: 1 } }), groups: {} as Record<string, { comment?: string; rules: any[] }> }
  const hosts: Record<string, FFile> = { alpha: ffile(), bravo: ffile(), charlie: ffile() }
  const guests: Record<number, FFile> = { 101: ffile({ options: { enable: 1 } }), 102: ffile(), 150: ffile({ options: { enable: 1, policy_in: 'DROP' }, rules: [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '443', enable: 1 }] }) }
  const meta: Array<{ vmid: number; node: string; type: string; name: string; config: Record<string, any>; status?: string }> = [
    { vmid: 101, node: 'alpha', type: 'lxc', name: 'web', config: { net0: 'name=eth0,bridge=vmbr0,ip=10.20.0.101/24,firewall=1' } },
    { vmid: 102, node: 'bravo', type: 'qemu', name: 'db', config: { net0: 'virtio=AA:BB:CC:00:00:02,bridge=vmbr0' } },
    { vmid: 150, node: 'alpha', type: 'lxc', name: 'hyperprox', config: { net0: `name=eth0,bridge=vmbr0,ip=${SELF}/24,firewall=1` } },
  ]
  const calls: string[] = []
  const writes: string[] = []
  const st = { failStatus: false, emptyStatus: false, noIp: null as string | null, failNet: null as string | null, hideNet: false, versionGate: null as null | Promise<void>, hook: null as null | ((method: string, path: string) => void), undigested: [] as string[], failWrite: null as null | ((n: number, m: string, p: string, b?: string) => boolean), failAll: false, failVersion: false, nWrites: 0, failGuests: false,
    /** The addresses a running guest really has (LXC interfaces, a VM's guest agent); a guest not listed has none to tell. */
    live: {} as Record<number, string[]> }
  const fileAt = (base: string): FFile | null => {
    if (base === '/cluster/firewall') return cluster
    let m: RegExpExecArray | null
    if ((m = /^\/nodes\/([^/]+)\/firewall$/.exec(base))) return hosts[m[1]] ?? null
    if ((m = /^\/nodes\/[^/]+\/(?:lxc|qemu)\/(\d+)\/firewall$/.exec(base))) return guests[Number(m[1])] ?? null
    return null
  }
  const withPos = (rs: any[]) => rs.map((r, i) => ({ ...r, pos: i }))
  const num = (v: string) => (/^\d+$/.test(v) ? Number(v) : v)
  const rule = (q: URLSearchParams) => { const r: any = {}; for (const [k, v] of q) if (!['pos', 'delete', 'moveto', 'digest'].includes(k)) r[k] = k === 'enable' ? Number(v) : v; return r }
  const apply = (arr: any[], m: string, pos: number | null, q: URLSearchParams) => {
    if (m === 'POST') arr.unshift(rule(q))   // like Proxmox: `pos` is ignored, a new rule goes to the top
    else if (m === 'DELETE') { if (pos! >= arr.length) throw new Error('HTTP 500 no such rule'); arr.splice(pos!, 1) }
    else if (m === 'PUT') {
      if (q.has('moveto')) {   // Proxmox's own loop: the rule goes in front of the rule standing at `moveto` (numbered before the move), or at the end
        if (pos! >= arr.length) throw new Error('HTTP 500 no such rule')
        const mv = Number(q.get('moveto')), rule0 = arr[pos!], out: any[] = []
        if (mv !== pos) { for (let i = 0; i < arr.length; i++) { if (i === pos) continue; if (i === mv) out.push(rule0); out.push(arr[i]) } if (mv >= arr.length) out.push(rule0); arr.splice(0, arr.length, ...out) }
      }
      else { const next = rule(q); for (const k of (q.get('delete') ?? '').split(',').filter(Boolean)) delete next[k]; arr[pos!] = next }
    }
  }
  const pve: Pve = {
    async fetchStrict<T>(rawPath: string, method = 'GET', rawBody?: string): Promise<T> {
      // Like Proxmox: a DELETE's parameters are in the query string, a POST's and PUT's in the body. The digest is split off here, so the
      // recorded writes stay readable; `st.undigested` lists every write that did not carry one, and a stale digest is refused as Proxmox does.
      let path = rawPath, body = rawBody
      const qi = rawPath.indexOf('?')
      let digest: string | null = null
      if (qi >= 0 && !rawPath.startsWith('/cluster/resources')) { path = rawPath.slice(0, qi); digest = new URLSearchParams(rawPath.slice(qi + 1)).get('digest') }
      if (body !== undefined) { const bq = new URLSearchParams(body); if (bq.has('digest')) { digest = bq.get('digest'); bq.delete('digest'); body = bq.toString() } }
      st.hook?.(method, path)
      calls.push(`${method} ${path}${body ? ` ${body}` : ''}`)
      const q = new URLSearchParams(body ?? '')
      let m: RegExpExecArray | null
      if (method !== 'GET') {
        writes.push(`${method} ${path} ${body ?? ''}`.trim())
        const fileOf = /^\/cluster\/firewall\//.test(path) ? cluster : fileAt(path.replace(/\/(options|rules|aliases|ipset)(\/.*)?$/, ''))
        if (fileOf) {
          if (digest === null) st.undigested.push(`${method} ${path}`)
          else if (digest !== digestOf(fileOf)) throw new Error('HTTP 500 detected modified configuration - file changed by other user! Try again.')
        }
        if (st.failAll || (st.failWrite && st.failWrite(++st.nWrites, method, path, body))) throw new Error('HTTP 500 refused by the fake')
      }
      if (path === '/version') { if (st.versionGate) await st.versionGate; if (st.failVersion) throw new Error('connect timeout'); return { version: '9.0' } as any }
      if (path === '/cluster/status') {
        if (st.failStatus) throw new Error('connect timeout')
        if (st.emptyStatus) return [] as any
        return [{ type: 'cluster', name: 'demo' }, ...['alpha', 'bravo', 'charlie'].map((n, i) => ({ type: 'node', name: n, ...(st.noIp === n ? {} : { ip: `10.20.0.1${i + 1}` }), online: 1 }))] as any
      }
      if ((m = /^\/nodes\/([^/]+)\/network$/.exec(path))) { if (st.failNet === m[1]) throw new Error('no answer within 8s'); const i = ['alpha', 'bravo', 'charlie'].indexOf(m[1]); const a = st.hideNet ? '192.0.2.1' : `10.20.0.1${i + 1}`; return [{ iface: 'vmbr0', address: a, netmask: '255.255.255.0', cidr: `${a}/24` }] as any }
      if (path === '/cluster/ceph/status') { if (!o.ceph) throw new Error('HTTP 500 no ceph'); return {} as any }
      if (path === '/cluster/firewall/macros') return [{ macro: 'SSH', descr: 'Secure shell' }, { macro: 'HTTPS', descr: 'Secure web' }] as any
      if (path === '/cluster/resources?type=vm') { if (st.failGuests) throw new Error('no answer within 30s'); return meta.map(g => ({ type: g.type, vmid: g.vmid, node: g.node, name: g.name, template: 0, ...(g.status ? { status: g.status } : {}) })) as any }
      if ((m = /^\/nodes\/[^/]+\/lxc\/(\d+)\/interfaces$/.exec(path))) { const a = st.live[Number(m[1])]; if (!a) throw new Error('HTTP 500 container not running'); return [{ name: 'lo', inet: '127.0.0.1/8' }, ...a.map((x, i) => ({ name: `eth${i}`, inet: `${x}/24` }))] as any }
      if ((m = /^\/nodes\/[^/]+\/qemu\/(\d+)\/agent\/network-get-interfaces$/.exec(path))) { const a = st.live[Number(m[1])]; if (!a) throw new Error('HTTP 500 QEMU guest agent is not running'); return { result: a.map((x, i) => ({ name: `ens${i}`, 'ip-addresses': [{ 'ip-address-type': 'ipv4', 'ip-address': x, prefix: 24 }] })) } as any }
      if ((m = /^\/nodes\/[^/]+\/(?:lxc|qemu)\/(\d+)\/config$/.exec(path))) return { ...meta.find(g => g.vmid === Number(m![1]))!.config } as any
      // security groups: GET/POST /cluster/firewall/groups, GET/POST /groups/G (its rules), PUT/DELETE /groups/G/<pos>, DELETE /groups/G
      if (path === '/cluster/firewall/groups') {
        if (method === 'GET') return Object.entries(cluster.groups).map(([group, g]) => ({ group, comment: g.comment })) as any
        cluster.groups[q.get('group')!] = { comment: q.get('comment') ?? undefined, rules: [] }; return null as any
      }
      if ((m = /^\/cluster\/firewall\/groups\/([^/]+)(?:\/(\d+))?$/.exec(path))) {
        const g = cluster.groups[m[1]]; if (!g) throw new Error('HTTP 500 no such group')
        if (method === 'GET') return withPos(g.rules) as any
        if (method === 'DELETE' && m[2] === undefined) { if (g.rules.length) throw new Error('HTTP 500 group not empty'); delete cluster.groups[m[1]]; return null as any }
        apply(g.rules, method, m[2] === undefined ? null : Number(m[2]), q); return null as any
      }
      if ((m = /^(.*\/firewall)\/(options|rules|aliases|ipset)(?:\/(.+))?$/.exec(path))) {
        const f = fileAt(m[1]); if (!f) throw new Error(`HTTP 500 no such file ${m[1]}`)
        const sub = m[3] === undefined ? undefined : decodeURIComponent(m[3])
        if (m[2] === 'options') { if (method === 'GET') return { ...f.options, digest: digestOf(f) } as any; for (const [k, v] of q) if (k !== 'delete') f.options[k] = num(v); for (const k of (q.get('delete') ?? '').split(',').filter(Boolean)) delete f.options[k]; return null as any }
        if (m[2] === 'rules') { if (method === 'GET') return withPos(f.rules) as any; apply(f.rules, method, sub === undefined ? null : Number(sub), q); return null as any }
        if (m[2] === 'aliases') {
          if (method === 'GET') return f.aliases.map(a => ({ ...a })) as any
          if (method === 'POST') { f.aliases.push({ name: q.get('name'), cidr: q.get('cidr'), ...(q.get('comment') ? { comment: q.get('comment') } : {}) }); return null as any }
          const a = f.aliases.find(x => x.name === sub); if (!a) throw new Error('HTTP 500 no alias')
          if (method === 'DELETE') f.aliases.splice(f.aliases.indexOf(a), 1)
          else { a.cidr = q.get('cidr'); if (q.has('comment')) { if (q.get('comment')) a.comment = q.get('comment'); else delete a.comment } }
          return null as any
        }
        if (!sub) {
          if (method === 'GET') return Object.entries(f.ipset).map(([name, s]) => ({ name, comment: s.comment })) as any
          f.ipset[q.get('name')!] = { comment: q.get('comment') ?? undefined, entries: [] }; return null as any
        }
        const [set, cidr] = [sub.split('/')[0], undefined]; void cidr
        // the set name is one path segment; an entry is `<set>/<cidr>` with the cidr's slash encoded (%2F), so decoded it has two slashes at most
        const parts = m[3]!.split('/'); const setName = decodeURIComponent(parts[0]); const entry = parts[1] === undefined ? undefined : decodeURIComponent(parts[1]); void set
        const s = f.ipset[setName]; if (!s) throw new Error('HTTP 500 no ipset')
        if (entry === undefined) {
          if (method === 'GET') return s.entries.map(e => ({ ...e })) as any
          if (method === 'POST') { s.entries.push({ cidr: q.get('cidr'), ...(q.get('nomatch') === '1' ? { nomatch: 1 } : {}), ...(q.get('comment') ? { comment: q.get('comment') } : {}) }); return null as any }
          if (method === 'DELETE') { if (s.entries.length) throw new Error('HTTP 500 ipset not empty'); delete f.ipset[setName]; return null as any }
        } else {
          const e = s.entries.find(x => x.cidr === entry); if (!e) throw new Error('HTTP 500 no entry')
          if (method === 'DELETE') s.entries.splice(s.entries.indexOf(e), 1)
          else { if (q.get('nomatch') === '1') e.nomatch = 1; else delete e.nomatch; if (q.get('comment')) e.comment = q.get('comment'); else delete e.comment }
          return null as any
        }
      }
      throw new Error(`fake: unhandled ${method} ${path}`)
    },
  }
  const norm = (f: any) => { for (const s of Object.values<any>(f.ipset ?? {})) s.entries.sort((a: any, b: any) => (a.cidr < b.cidr ? -1 : 1)); f.aliases?.sort((a: any, b: any) => (a.name < b.name ? -1 : 1)); return f }
  const snapshot = () => { const x = JSON.parse(JSON.stringify({ cluster, hosts, guests })); norm(x.cluster); Object.values(x.hosts).forEach(norm); Object.values(x.guests).forEach(norm); return x }
  return { pve, cluster, hosts, guests, meta, calls, writes, st, snapshot, writesSince: (n: number) => writes.slice(n) }
}

export function memoryStore(): FwStore & { raw: () => { pending: PendingRec | null; last: OutcomeView | null } } {
  let v = JSON.stringify({ pending: null, last: null })
  return { load: () => JSON.parse(v), save: x => { v = JSON.stringify(x) }, raw: () => JSON.parse(v) }
}

export function harness(c = fakeCluster(), o: { store?: ReturnType<typeof memoryStore>; clock?: { t: number }; exec?: 'ok' | 'none' | 'fail-disarm' | 'fail-arm' | 'fail-applied'; revertSeconds?: number; ceph?: boolean; identity?: { macs: string[]; hostname: string | null } } = {}) {
  const clock = o.clock ?? { t: 1_800_000_000_000 }
  const timers: Array<{ id: number; at: number; fn: () => void; live: boolean }> = []
  let tid = 0, idn = 0
  const audits: Array<{ action: string; resource: string; d: any }> = []
  const execs: Array<{ node: string; script: string }> = []
  const alerts: any[] = []
  const store = o.store ?? memoryStore()
  const mode = { exec: o.exec ?? 'ok', onExec: null as null | ((script: string) => void) }
  const area = new FirewallArea({
    pve: c.pve, store, clusterId: 'home', revertSeconds: o.revertSeconds ?? 180, retryMs: 30_000,
    audit: async (action, resource, d) => { audits.push({ action, resource, d }) },
    nodeExec: async (node, script) => {
      execs.push({ node, script })
      mode.onExec?.(script)
      if (mode.exec === 'none') return null
      if (mode.exec === 'fail-arm' && /systemd-run/.test(script)) return { code: 1, output: 'no systemd' }
      if (mode.exec === 'fail-applied' && /> "\$D\/applied\.sha"/.test(script)) return { code: 1, output: 'read-only file system' }
      if (mode.exec === 'fail-disarm' && /systemctl stop/.test(script)) return { code: 1, output: 'still armed' }
      return { code: 0, output: 'ok' }
    },
    alert: async e => { alerts.push(e) },
    selfAddress: async () => ({ address: SELF, how: 'test' }),
    selfIdentity: () => o.identity ?? { macs: [], hostname: null },
    now: () => clock.t,
    setTimer: (fn, ms) => { const t = { id: ++tid, at: clock.t + ms, fn, live: true }; timers.push(t); return t.id },
    clearTimer: h => { const t = timers.find(x => x.id === h); if (t) t.live = false },
    newId: () => (++idn).toString(16).padStart(16, 'a'),
  })
  const flush = async () => { for (let i = 0; i < 30; i++) await new Promise(r => setImmediate(r)) }
  const advance = async (ms: number) => {
    clock.t += ms
    for (const t of [...timers].filter(x => x.live && x.at <= clock.t)) { t.live = false; t.fn(); await flush() }
  }
  const live = () => timers.filter(t => t.live)
  return { area, c, clock, timers, live, audits, execs, alerts, store, advance, flush, mode }
}
export type H = ReturnType<typeof harness>
