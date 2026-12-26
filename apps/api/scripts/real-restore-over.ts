// Runs the product's own "restore over a guest" (lib/pbs/guest-backups/over.ts) against a throwaway Proxmox, for the scripts in
// scripts/real-proxmox. Never point it at a Proxmox you want to keep: lib.sh checks that before it starts this.
//
//   real-restore-over.ts restore --volid <backup> [--type vm] [--storage pbs] [--safety none] [--safety-storage <s>]
//   real-restore-over.ts resume                go on from the job file, as HyperProx does after a restart
//   --kill-at N                                end this process at its Nth request, as a crash would
// Env: RP_HOST, RP_NODE, RP_VMID, RP_TOKEN_ID, RP_TOKEN_SECRET, RP_JOB (the job file). Prints one line: DONE, FAILED, KILLED or NEVER-REACHED.
import fs from 'node:fs'
import https from 'node:https'
import { ProxmoxClient } from '../src/lib/proxmox-client'
import { loadCluster, type Pve } from '../src/lib/pbs/guest-backups/context'
import { JobCtx, type JobRec, type JobStore } from '../src/lib/pbs/guest-backups/jobstore'
import { OVER_STEPS, restoreOver, resumeOverJob } from '../src/lib/pbs/guest-backups/over'
import type { Env } from '../src/lib/pbs/guest-backups/restore'

const need = (k: string) => process.env[k] || (() => { throw new Error(`${k} is not set`) })()
const args = process.argv.slice(2), opt = (k: string) => { const i = args.indexOf(`--${k}`); return i < 0 ? undefined : args[i + 1] }
const file = need('RP_JOB'), killAt = Number(opt('kill-at')) || 0

// The throwaway has its own self-signed certificate, and nothing secret on it.
const client = new ProxmoxClient(need('RP_HOST'), 8006, need('RP_TOKEN_ID'), need('RP_TOKEN_SECRET'), { agent: new https.Agent({ rejectUnauthorized: false }) })
let requests = 0
const pve: Pve = {
  async fetchStrict<T>(path: string, method?: string, body?: string, timeoutMs?: number): Promise<T> {
    const answer = client.fetchStrict<T>(path, method, body, timeoutMs)
    if (++requests === killAt) { await answer.catch(() => undefined); console.log(`KILLED at ${method ?? 'GET'} ${path.split('?')[0]}`); process.exit(9) }
    return answer
  },
}
const store: JobStore = {
  async save(j) { fs.writeFileSync(`${file}.tmp`, JSON.stringify(j)); fs.renameSync(`${file}.tmp`, file) },
  async get() { return JSON.parse(fs.readFileSync(file, 'utf8')) as JobRec }, async recent() { return [] }, async running() { return [] },
}
const env: Env = { pve, cluster: 'throwaway', own: 'elsewhere', alert: async (_v, title, lines) => console.log(`NOTICE ${title}: ${lines.join(' ')}`) }

async function main(): Promise<Record<string, unknown>> {
  if (args[0] === 'resume') {
    const rec = (await store.get('real'))!
    if (!rec.over) return { note: 'nothing was changed before it was killed' }
    return resumeOverJob(env, new JobCtx(rec, store), rec)
  }
  const vmid = Number(need('RP_VMID')), type = opt('type') === 'vm' ? 'vm' : 'ct'
  if (vmid < 9100 || vmid > 9199) throw new Error('Only guests 9100 to 9199.')
  const rec: JobRec = { id: 'real', instanceId: 'real', action: 'restore.over', title: 'real', state: 'running', startedAt: new Date().toISOString(), endedAt: null, by: 'real', steps: OVER_STEPS.map(name => ({ name, state: 'pending' })), log: [] }
  await store.save(rec)
  const l = await loadCluster(pve, null), storage = opt('storage') ?? 'pbs'
  const l2 = { ...l, mine: l.backupStorages.map(s => ({ storage: s.storage, type: s.type })) }
  return restoreOver(env, new JobCtx(rec, store), l2, {
    source: { storage, type, id: vmid, time: Number(opt('time')) || 0, volid: opt('volid') }, node: need('RP_NODE'), vmid, confirmName: '', confirmId: String(vmid),
    safety: opt('safety') === 'none' ? 'none' : 'backup', safetyStorage: opt('safety-storage') ?? storage, startAfter: true,
  })
}
main().then(r => { console.log(`DONE ${JSON.stringify(r)}${killAt ? ' NEVER-REACHED' : ''}`); process.exit(0) }, (e: Error) => { console.log(`FAILED ${e.message}${killAt ? ' NEVER-REACHED' : ''}`); process.exit(1) })
