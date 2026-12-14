// =============================================================================
//  HyperProx — Redirects: what the page works out for itself (no requests here)
//  The API checks everything again; this only lets the form say what it understood
//  while the person types, and turns a job's steps into words.
// =============================================================================

export interface RedirectView {
  id: string; instanceId: string; instanceName: string; domains: string[]
  forwardScheme: string; forwardHost: string; path: string; target: string
  httpCode: number; preservePath: boolean; enabled: boolean; sslForced: boolean; hsts: boolean
  tls: { kind: 'none' | 'certificate'; certificateName: string | null; expiresAt: string | null }
  online: boolean | null; error: string | null
}

export type StepState = 'pending' | 'running' | 'done' | 'skipped' | 'failed'
export interface JobStep { id: string; label: string; state: StepState; detail: string }
export interface RedirectJob {
  id: string; domain: string; target: string; state: 'running' | 'done' | 'failed'
  steps: JobStep[]; message: string; hostId: string | null
}

export const CODE_CHOICES: Array<{ code: 301 | 302 | 307 | 308; label: string; help: string }> = [
  { code: 302, label: '302 Found', help: 'Temporary. Browsers do not remember it. The safe default.' },
  { code: 307, label: '307 Temporary', help: 'Temporary, and a POST stays a POST.' },
  { code: 301, label: '301 Moved permanently', help: 'Browsers and search engines remember it. Use it once the target is final.' },
  { code: 308, label: '308 Permanent', help: 'Permanent, and a POST stays a POST.' },
]

export type TargetRead =
  | { ok: true; scheme: 'http' | 'https'; host: string; path: string }
  | { ok: false; empty: boolean; message: string }

/** What the form understood of the target address, as it is typed. The API's own check is the one that counts. */
export function readTarget(raw: string): TargetRead {
  const text = raw.trim()
  if (!text) return { ok: false, empty: true, message: 'Paste the full address to send visitors to.' }
  const m = /^(https?):\/\/([^/?#\s]*)([\s\S]*)$/i.exec(text)
  if (!m) return { ok: false, empty: false, message: 'Start with http:// or https://.' }
  if (!m[2]) return { ok: false, empty: false, message: 'There is no host name after the ://.' }
  if (m[2].includes('@')) return { ok: false, empty: false, message: 'Leave out any user name or password.' }
  if (m[3].includes(';')) return { ok: false, empty: false, message: 'A ";" cannot be kept. Write it as %3B.' }
  const path = m[3] && /^[?#]/.test(m[3]) ? `/${m[3]}` : m[3]
  return { ok: true, scheme: m[1].toLowerCase() as 'http' | 'https', host: m[2].toLowerCase(), path: path === '/' ? '' : path }
}

/** A long address for a card or a line: the start and the end, never the middle. */
export function shortAddress(s: string, max = 90): string {
  if (s.length <= max) return s
  const keep = max - 1, head = Math.ceil(keep * 0.65), tail = keep - head
  return `${s.slice(0, head)}…${s.slice(s.length - tail)}`
}

export function jobHeadline(job: RedirectJob): string {
  const total = job.steps.length
  const done = job.steps.filter(s => s.state === 'done' || s.state === 'skipped').length
  if (job.state === 'done') return `${job.domain} is live`
  if (job.state === 'failed') return `Stopped: ${job.domain}`
  const now = job.steps.find(s => s.state === 'running')
  return `${now ? now.label : 'Working'} (step ${Math.min(done + 1, total)} of ${total})`
}

/** True while a name's DNS or certificate is still pending, so the page keeps asking. */
export const jobIsOpen = (job: Pick<RedirectJob, 'state'> | null | undefined) => job?.state === 'running'

export function certWords(r: Pick<RedirectView, 'tls' | 'sslForced' | 'hsts'>, now = Date.now()): { text: string; tone: 'good' | 'warn' | 'bad' | undefined } {
  if (r.tls.kind === 'none') return { text: 'no certificate', tone: 'warn' }
  const t = r.tls.expiresAt ? Date.parse(r.tls.expiresAt.replace(' ', 'T')) : NaN
  const days = Number.isFinite(t) ? Math.floor((t - now) / 86_400_000) : null
  if (days !== null && days < 0) return { text: 'certificate expired', tone: 'bad' }
  if (days !== null && days < 30) return { text: `certificate ${days}d left`, tone: 'warn' }
  return { text: r.sslForced ? (r.hsts ? 'HTTPS + HSTS' : 'HTTPS forced') : 'HTTPS not forced', tone: r.sslForced ? 'good' : 'warn' }
}
