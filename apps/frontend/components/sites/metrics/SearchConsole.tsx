'use client'

// =============================================================================
//  HyperProx — a site's Search Console numbers, merged into the Metrics page
//
//  useSearch() reads them once for the page. GoogleTiles sit under the visitor numbers, GoogleChart inside the
//  Traffic card, GoogleList as tabs on the page and referrer lists, and GoogleSettings (the "Google Search"
//  button in the page header) holds connect, refresh, property and disconnect. Nothing is a section of its own.
//
//  Connect (admin): the five steps are right here, each linked to the Google page it needs; the key is pasted or
//  uploaded and goes to the vault, never back to this page. Then: clicks, impressions, CTR and position over time,
//  top queries (proxmox ones marked), top pages, countries and devices. Every number says which day Google's data
//  runs to, a read in progress shows its progress, and every failure is one plain sentence with what to do.
//  A viewer sees totals and the chart; the lists need operator, like referrers.
// =============================================================================

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { apiJson } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import { fmtCount } from './types'
import s from './search.module.css'
import m from './metrics.module.css'

export type SearchRange = '28d' | '3m' | '16m'
type Range = SearchRange
interface Totals { clicks: number; impressions: number; ctr: number; position: number | null }
interface Item extends Totals { key: string }
interface Point extends Totals { day: string }
export interface SearchView {
  connected: boolean; account: { email: string } | null; site: { domain: string | null }; property: string | null
  state: { status: 'idle' | 'syncing'; progress: { done: number; total: number; what: string } | null; lastTryAt: number | null; lastOkAt: number | null; dataThrough: string | null; backfilled: boolean; problem: { code: string; message: string } | null }
  range: Range; from: string | null; to: string | null; empty: string | null
  totals: Totals | null; previous: Totals | null; series: Point[]; step: 'day' | 'week'
  queries?: Item[]; pages?: Item[]; countries?: Item[]; devices?: Item[]
  canSeeLists: boolean; canAdmin: boolean
}

export const RANGES: Array<[Range, string]> = [['28d', '28 days'], ['3m', '3 months'], ['16m', '16 months']]
export const GUIDE_LINKS = {
  project: 'https://console.cloud.google.com/projectcreate',
  api: 'https://console.cloud.google.com/apis/library/searchconsole.googleapis.com',
  account: 'https://console.cloud.google.com/apis/credentials',
  users: 'https://search.google.com/search-console/users',
}

const A3: Record<string, string> = { usa: 'US', gbr: 'GB', can: 'CA', deu: 'DE', fra: 'FR', ind: 'IN', aus: 'AU', nld: 'NL', esp: 'ES', ita: 'IT', bra: 'BR', rus: 'RU', chn: 'CN', jpn: 'JP', kor: 'KR',
  mex: 'MX', swe: 'SE', nor: 'NO', dnk: 'DK', fin: 'FI', pol: 'PL', cze: 'CZ', aut: 'AT', che: 'CH', bel: 'BE', irl: 'IE', prt: 'PT', grc: 'GR', tur: 'TR', ukr: 'UA', isr: 'IL',
  sgp: 'SG', hkg: 'HK', twn: 'TW', idn: 'ID', phl: 'PH', vnm: 'VN', tha: 'TH', mys: 'MY', pak: 'PK', bgd: 'BD', zaf: 'ZA', nga: 'NG', egy: 'EG', ken: 'KE', arg: 'AR', chl: 'CL',
  col: 'CO', per: 'PE', nzl: 'NZ', rou: 'RO', hun: 'HU', bgr: 'BG', hrv: 'HR', svk: 'SK', svn: 'SI', ltu: 'LT', lva: 'LV', est: 'EE', srb: 'RS', are: 'AE', sau: 'SA' }
function countryName(code: string): string {
  const a2 = A3[code.toLowerCase()]
  try { return a2 ? new Intl.DisplayNames(['en'], { type: 'region' }).of(a2) ?? code.toUpperCase() : code.toUpperCase() } catch { return code.toUpperCase() }
}

export const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`
export const pos = (n: number | null) => (n === null ? '—' : n.toFixed(1))
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const longDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
function ago(ms: number | null): string {
  if (!ms) return 'not yet'
  const m = Math.round((Date.now() - ms) / 60_000)
  return m < 2 ? 'just now' : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`
}
const isProxmox = (q: string) => /proxmox/i.test(q)

export function Delta({ cur, prev, better = 'up' }: { cur: number | null; prev: number | null; better?: 'up' | 'down' }) {
  if (cur === null || prev === null || prev === 0) return null
  const d = ((cur - prev) / prev) * 100
  if (Math.abs(d) < 0.5) return null
  const good = (d > 0) === (better === 'up')
  return <em className={good ? s.good : s.bad} title="Against the 28 days before">{d > 0 ? '+' : ''}{d.toFixed(0)}%</em>
}

type Metric = 'clicks' | 'impressions' | 'ctr' | 'position'
const METRICS: Array<[Metric, string]> = [['clicks', 'Clicks'], ['impressions', 'Impressions'], ['ctr', 'CTR'], ['position', 'Position']]

export function SearchChart({ points, step }: { points: Point[]; step: 'day' | 'week' }) {
  const wrap = useRef<HTMLDivElement>(null)
  const [W, setW] = useState(800)
  const [metric, setMetric] = useState<Metric>('clicks')
  const [hover, setHover] = useState<number | null>(null)
  useEffect(() => {
    const el = wrap.current
    if (!el) return
    const on = () => setW(Math.max(280, el.clientWidth))
    on()
    const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(on) : null
    ro?.observe(el)
    return () => ro?.disconnect()
  }, [])
  const H = 220, L = 44, R = 12, T = 14, B = 26
  const n = points.length
  const val = (p: Point) => (metric === 'position' ? p.position ?? 0 : p[metric] as number)
  const vals = points.map(val)
  const fmt = (v: number) => (metric === 'ctr' ? pct(v) : metric === 'position' ? v.toFixed(1) : fmtCount(Math.round(v)))
  const max = Math.max(...vals, metric === 'ctr' ? 0.01 : 1) * 1.1
  const min = metric === 'position' ? Math.max(0, Math.min(...vals) - 1) : 0
  const top = metric === 'position' ? Math.max(...vals) + 1 : max
  // Position is better when lower: the axis is flipped so a rising line is always good news.
  const x = (i: number) => L + (n <= 1 ? (W - L - R) / 2 : (i / (n - 1)) * (W - L - R))
  const frac = (v: number) => (v - min) / Math.max(1e-9, top - min)
  const y = (v: number) => T + (metric === 'position' ? frac(v) : 1 - frac(v)) * (H - T - B)
  const step7 = Math.max(1, Math.ceil(n / 7))
  const pick = (cx: number) => {
    const el = wrap.current
    if (!el || !n) return
    const b = el.getBoundingClientRect()
    const px = ((cx - b.left) * W) / b.width
    setHover(Math.max(0, Math.min(n - 1, Math.round(((px - L) / (W - L - R)) * (n - 1)))))
  }
  const line = vals.map((v, i) => `${x(i)},${y(v)}`).join(' ')
  const label = `${METRICS.find(m => m[0] === metric)![1]} per ${step}${metric === 'position' ? ', lower is better' : ''}`
  return (
    <>
      <div className={s.seg} role="group" aria-label="Chart measure" style={{ marginBottom: 8 }}>
        {METRICS.map(([m, t]) => <button key={m} type="button" aria-pressed={metric === m} onClick={() => setMetric(m)}>{t}</button>)}
      </div>
      <div className={s.chart} ref={wrap}>
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={label} onPointerMove={e => pick(e.clientX)} onPointerDown={e => pick(e.clientX)} onPointerLeave={() => setHover(null)}>
          {[0, 0.5, 1].map(f => {
            const v = min + (top - min) * (metric === 'position' ? 1 - f : f)
            return (
              <g key={f}>
                <line x1={L} x2={W - R} y1={T + (1 - f) * (H - T - B)} y2={T + (1 - f) * (H - T - B)} stroke="var(--border)" strokeOpacity=".6" />
                <text x={L - 6} y={T + (1 - f) * (H - T - B) + 4} textAnchor="end" fontFamily="var(--font-mono)" fontSize="10" fill="var(--text-muted)">{fmt(v)}</text>
              </g>
            )
          })}
          {points.map((p, i) => (i % step7 === 0 || i === n - 1) && (
            <text key={p.day} x={x(i)} y={H - 8} textAnchor="middle" fontFamily="var(--font-mono)" fontSize="10" fill="var(--text-muted)">{dayLabel(p.day)}</text>
          ))}
          {metric !== 'position' && n > 1 && <path d={`M${x(0)},${y(0)} ${vals.map((v, i) => `L${x(i)},${y(v)}`).join(' ')} L${x(n - 1)},${y(0)} Z`} fill="var(--chart-1)" opacity=".12" />}
          {n > 1 ? <polyline points={line} fill="none" stroke="var(--chart-1)" strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" /> : <circle cx={x(0)} cy={y(vals[0])} r="4" fill="var(--chart-1)" />}
          {hover !== null && (
            <g aria-hidden>
              <line x1={x(hover)} x2={x(hover)} y1={T} y2={H - B} stroke="var(--border-strong)" strokeDasharray="3 3" />
              <circle cx={x(hover)} cy={y(vals[hover])} r="5" fill="var(--chart-1)" stroke="var(--surface)" strokeWidth="2" />
            </g>
          )}
        </svg>
        {hover !== null && (
          <div className={s.tip} style={{ left: `${(x(hover) / W) * 100}%`, top: `${(y(vals[hover]) / H) * 100}%` }} aria-hidden>
            <div>{step === 'week' ? 'Week of ' : ''}{dayLabel(points[hover].day)}</div>
            <div>{fmtCount(points[hover].clicks)} clicks · {fmtCount(points[hover].impressions)} impressions</div>
            <div>CTR {pct(points[hover].ctr)} · position {pos(points[hover].position)}</div>
          </div>
        )}
      </div>
      <details style={{ marginTop: 8 }}>
        <summary className={s.stamp}>Show as a table</summary>
        <div style={{ overflowX: 'auto', maxHeight: 260 }}>
          <table style={{ width: '100%', fontSize: '.78rem' }}>
            <thead><tr><th align="left">{step === 'week' ? 'Week of' : 'Day'}</th><th align="right">Clicks</th><th align="right">Impressions</th><th align="right">CTR</th><th align="right">Position</th></tr></thead>
            <tbody>{points.map(p => <tr key={p.day}><td>{longDay(p.day)}</td><td align="right">{p.clicks}</td><td align="right">{p.impressions}</td><td align="right">{pct(p.ctr)}</td><td align="right">{pos(p.position)}</td></tr>)}</tbody>
          </table>
        </div>
      </details>
    </>
  )
}

export function Rows({ items, label, empty, mark, name }: { items: Item[]; label: string; empty: string; mark?: boolean; name?: (k: string) => string }) {
  if (!items.length) return <p className={s.note}>{empty}</p>
  const m = Math.max(1, ...items.map(i => i.clicks || i.impressions / 100))
  return (
    <ul className={s.rows} aria-label={label}>
      {items.map(i => (
        <li key={i.key} className={s.row}>
          <span title={i.key}>{mark && isProxmox(i.key) && <b className={s.tag}>proxmox</b>}{name ? name(i.key) : i.key}</span>
          <em>{i.clicks} clicks · {fmtCount(i.impressions)} imp · #{pos(i.position)}</em>
          <div className={s.track} aria-hidden><u style={{ width: `${((i.clicks || i.impressions / 100) / m) * 100}%` }} /></div>
        </li>
      ))}
    </ul>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [done, setDone] = useState(false)
  const copy = async () => {
    try { await navigator.clipboard.writeText(text) } catch {
      const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select()
      try { document.execCommand('copy') } catch { /* nothing more to try */ }
      t.remove()
    }
    setDone(true); setTimeout(() => setDone(false), 1800)
  }
  return <button type="button" className={styles.btn} onClick={() => void copy()} aria-label={label}>{done ? 'Copied' : 'Copy'}</button>
}

/** The five steps, the same as the README and the website. */
function Guide({ email, open }: { email: string | null; open: boolean }) {
  return (
    <details className={`${s.panel} ${s.guide}`} open={open}>
      <summary>How to connect Google Search Console</summary>
      <ol className={s.steps}>
        <li><div><a href={GUIDE_LINKS.project} target="_blank" rel="noopener noreferrer">Create a Google Cloud project</a> (or use one you already have).<small>Free. It only holds the service account.</small></div></li>
        <li><div><a href={GUIDE_LINKS.api} target="_blank" rel="noopener noreferrer">Enable the Google Search Console API</a> in that project: press Enable.</div></li>
        <li><div>In Google Cloud, open <a href={GUIDE_LINKS.account} target="_blank" rel="noopener noreferrer">Credentials</a> and press Create credentials. When it asks &quot;What data will you be accessing?&quot;, choose <b>Application data</b> (not User data), then Next. Name the service account and skip the optional role and access screens. Open the service account, go to Keys, then Add key, then Create new key, JSON. Google downloads the key file.</div></li>
        <li>
          <div>
            In <a href={GUIDE_LINKS.users} target="_blank" rel="noopener noreferrer">Search Console</a>, pick your property, then Settings, Users and permissions, Add user. Add this email as <b>Restricted</b>:
            <div className={s.mail}>
              {email ? <><code>{email}</code><CopyButton text={email} label="Copy the service account email" /></> : <small>The email appears here as soon as you paste the key in step 5. It is also the <code>client_email</code> in the key file.</small>}
            </div>
          </div>
        </li>
        <li><div>Paste or upload the key file below and press Connect. HyperProx tests it with Google, keeps it in the vault, finds the property and reads your last 16 months.</div></li>
      </ol>
      <ul className={s.fails} aria-label="If something does not work">
        <li><b>The API is not turned on:</b> step 2 was skipped, or done in a different project from the service account. Enable it, then press Check again.</li>
        <li><b>The email is not added:</b> Search Console shows no property for the service account. Add the email in step 4 as Restricted, then press Check again.</li>
        <li><b>Wrong property type:</b> a Domain property (<code>sc-domain:example.com</code>) covers every address on the domain. A URL-prefix property only covers the exact address it names, such as <code>https://www.example.com/</code>, so it must be the one for this site&apos;s own address.</li>
        <li><b>No numbers yet:</b> Search Console runs two to three days behind, and a new property starts with little or no data. HyperProx checks every day and shows the date the data runs to.</li>
      </ul>
    </details>
  )
}

function ConnectForm({ onDone, email }: { onDone: () => void; email: string | null }) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState('')
  const file = async (f: File | undefined) => { if (f) setText(await f.text()) }
  const connect = async () => {
    setBusy(true); setMsg('Testing the key with Google…')
    const r = await apiJson<{ data: { email: string; test: { ok: boolean; message: string }; sites: Array<{ domain: string | null; property: string | null }> } }>('/api/site-metrics/search/key', 'POST', { key: text })
    setBusy(false)
    if (!r.ok) { setMsg(r.error ?? 'That did not work.'); return }
    setText(''); setMsg(r.body?.data.test.ok === false ? r.body.data.test.message : '')
    onDone()
  }
  return (
    <section className={s.panel} aria-label="Connect Google Search Console">
      <h3>Google key <small>{email ? 'REPLACE THE KEY' : 'STEP 5'}</small></h3>
      <textarea className={`${styles.input} ${s.paste}`} value={text} onChange={e => setText(e.target.value)} spellCheck={false} autoComplete="off"
        // nosemgrep: generic.secrets.security.detected-google-gcm-service-account.detected-google-gcm-service-account -- placeholder help text naming the JSON shape; no key in it
        placeholder='Paste the whole key file here: {"type": "service_account", …}' aria-label="Service account key (JSON)" />
      <div className={styles.row} style={{ gap: 8, flexWrap: 'wrap', marginTop: 8 }}>
        <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={busy || !text.trim()} onClick={() => void connect()}>{busy ? 'Connecting…' : 'Connect'}</button>
        <label className={styles.btn} style={{ cursor: 'pointer' }}>Upload the file<input type="file" accept="application/json,.json" hidden onChange={e => void file(e.target.files?.[0])} /></label>
      </div>
      {msg && <p className={s.note} role="status" style={{ marginTop: 8 }}>{msg}</p>}
      <p className={s.note} style={{ marginTop: 8 }}>The key goes straight into the HyperProx vault and is never shown again. It can only read Search Console.</p>
    </section>
  )
}

export interface SearchApi {
  v: SearchView | null; err: string; busy: string; range: Range; setRange: (r: Range) => void
  /** False for a site without a public address: Google has nothing to say about it, so nothing is shown. */
  enabled: boolean
  reload: () => Promise<void>
  act: (what: string, path: string, method?: string, body?: unknown) => Promise<void>
  disconnect: () => Promise<void>
}

/** Reads the search numbers once for the whole page. The page range maps to the nearest Google range: 28 days. */
export function useSearch(siteId: string | null, hasDomain: boolean, pageRange: string): SearchApi {
  const [range, setRange] = useState<Range>('28d')
  const [v, setV] = useState<SearchView | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const enabled = Boolean(siteId) && hasDomain
  useEffect(() => { setRange('28d') }, [pageRange])
  const load = useCallback(async () => {
    if (!siteId) return
    const r = await apiJson<{ data: SearchView }>(`/api/site-metrics/sites/${encodeURIComponent(siteId)}/search?range=${range}`)
    if (r.ok && r.body) { setV(r.body.data); setErr('') } else setErr(r.error ?? 'Could not load the search numbers.')
  }, [siteId, range])
  const syncing = v?.state.status === 'syncing'
  useEffect(() => {
    if (!enabled) return
    void load()
    const t = setInterval(() => void load(), syncing ? 3000 : 60_000)
    return () => clearInterval(t)
  }, [enabled, load, syncing])
  const act = async (what: string, path: string, method = 'POST', body?: unknown) => {
    setBusy(what)
    const r = await apiJson(`/api/site-metrics/sites/${encodeURIComponent(siteId ?? '')}/search${path}`, method, body)
    setBusy('')
    if (!r.ok) setErr(r.error ?? 'That did not work.'); else setErr('')
    await load()
  }
  const disconnect = async () => {
    if (!window.confirm('Disconnect Google Search Console? The key is removed from the vault and the stored search numbers are deleted for every site.')) return
    setBusy('disconnect')
    const r = await apiJson('/api/site-metrics/search/key', 'DELETE')
    setBusy('')
    if (!r.ok) setErr(r.error ?? 'Could not disconnect.')
    await load()
  }
  return { v, err, busy, range, setRange, enabled, reload: load, act, disconnect }
}

const RANGE_SHORT: Record<Range, string> = { '28d': '28 d', '3m': '3 mo', '16m': '16 mo' }

/** Why a Google number is empty, in one short sentence. */
export function whyEmpty(g: SearchApi): string {
  const v = g.v
  if (!v) return g.err || 'Loading the Google numbers…'
  if (!v.connected) return v.canAdmin ? 'Google Search is not connected. Use the Google Search button above to connect it.' : 'Google Search is not connected. An admin can connect it.'
  if (v.state.status === 'syncing') return 'Reading from Google…'
  if (v.state.problem) return v.state.problem.message
  return v.empty ?? 'Google has no search data for this site yet.'
}

/** Four Google tiles, in the same style as the visitor tiles, each marked as Google's. "—" with a reason when there is nothing. */
export function GoogleTiles({ g }: { g: SearchApi }) {
  if (!g.enabled) return null
  const t = g.v?.totals ?? null
  const prev = g.v?.previous ?? null
  const why = t ? undefined : whyEmpty(g)
  const rng = RANGE_SHORT[g.range]
  const tile = (name: string, value: string, delta: ReactNode) => (
    <div className={m.chip} title={why ?? `From Google Search Console, ${rng}. Google runs two to three days behind.`} data-empty={t ? undefined : 'true'}>
      <dt><b className={m.gtag}>Google</b> {name} · {rng}</dt>
      <dd>{t ? value : '—'}{t && delta}{!t && <span className="sr-only"> {why}</span>}</dd>
    </div>
  )
  return (
    <dl className={`${m.chips} ${m.g4}`} aria-label="Google search summary">
      {tile('clicks', t ? fmtCount(t.clicks) : '', t && <Delta cur={t.clicks} prev={prev?.clicks ?? null} />)}
      {tile('impressions', t ? fmtCount(t.impressions) : '', t && <Delta cur={t.impressions} prev={prev?.impressions ?? null} />)}
      {tile('CTR', t ? pct(t.ctr) : '', t && <Delta cur={t.ctr} prev={prev?.ctr ?? null} />)}
      {tile('avg position', t ? pos(t.position) : '', t && <Delta cur={t.position} prev={prev?.position ?? null} better="down" />)}
    </dl>
  )
}

/** Google clicks and impressions over time, in the Traffic card right under the visitor chart. */
export function GoogleChart({ g }: { g: SearchApi }) {
  if (!g.enabled) return null
  const v = g.v
  const have = Boolean(v?.totals) && (v?.series.length ?? 0) > 0
  return (
    <div className={m.gblock} aria-label="Google search over time">
      <div className={m.ghead}>
        <b className={m.gtag}>Google</b> <span>CLICKS AND IMPRESSIONS · {v?.step === 'week' ? 'PER WEEK' : 'PER DAY'}</span>
        {have && (
          <div className={m.seg} role="group" aria-label="Google range" style={{ marginLeft: 'auto' }}>
            {RANGES.map(([r]) => <button key={r} type="button" aria-pressed={g.range === r} onClick={() => g.setRange(r)}>{RANGE_SHORT[r]}</button>)}
          </div>
        )}
      </div>
      {have && v ? (
        <>
          <SearchChart points={v.series} step={v.step} />
          <p className={s.stamp} style={{ marginTop: 6 }}>Data from {v.from ? longDay(v.from) : ''} to {v.to ? longDay(v.to) : ''}. Google runs two to three days behind. Checked {ago(v.state.lastOkAt)}.</p>
        </>
      ) : <p className={m.note}>— {whyEmpty(g)}</p>}
    </div>
  )
}

/** One Google list (queries, pages or countries) for a tab beside the page's own lists. */
export function GoogleList({ g, kind }: { g: SearchApi; kind: 'queries' | 'pages' | 'countries' }) {
  const v = g.v
  if (!v?.totals) return <p className={m.note}>— {whyEmpty(g)}</p>
  if (!v.canSeeLists) return <p className={m.note}>— Google&apos;s lists are shown to operators and admins.</p>
  if (kind === 'queries') return <Rows items={v.queries ?? []} label="Top Google queries" empty="Google has not shared any queries for this range (it hides rare ones)." mark />
  if (kind === 'countries') return <Rows items={v.countries ?? []} label="Google countries" empty="No countries in this range." name={countryName} />
  return <Rows items={v.pages ?? []} label="Top pages in Google" empty="No pages in this range." name={k => k.replace(/^https?:\/\/[^/]+/, '') || '/'} />
}

/** A small tab strip. */
export function Tabs<T extends string>({ tabs, value, onChange, label }: { tabs: Array<[T, string]>; value: T; onChange: (t: T) => void; label: string }) {
  if (tabs.length < 2) return null
  return (
    <div className={m.seg} role="group" aria-label={label} style={{ marginBottom: 10, alignSelf: 'flex-start', width: 'fit-content', maxWidth: '100%', overflowX: 'auto' }}>
      {tabs.map(([k, t]) => <button key={k} type="button" aria-pressed={value === k} onClick={() => onChange(k)}>{t}</button>)}
    </div>
  )
}

/** The "Google Search" control in the page header: status, progress, problems and, for admins, connect, refresh, property and disconnect. */
export function GoogleSettings({ g }: { g: SearchApi }) {
  const { v, busy } = g
  if (!g.enabled) return null
  if (g.err && !v) return <section className={m.panel} aria-label="Google Search"><p className={m.note}>{g.err}</p></section>
  if (!v) return <section className={m.panel} aria-label="Google Search"><p className={m.note}>loading Google Search…</p></section>
  const st = v.state, problem = st.problem
  const syncing = st.status === 'syncing'
  const haveData = Boolean(v.totals)
  const pct0 = st.progress && st.progress.total ? Math.round((st.progress.done / st.progress.total) * 100) : 0
  const needsAttention = Boolean(problem) && !haveData
  return (
    <section className={m.panel} aria-label="Google Search">
      <h3>Google Search <small>{v.connected ? `SEARCH CONSOLE${v.property ? ` · ${v.property}` : ''}` : 'NOT CONNECTED'}</small></h3>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        {!v.connected && (v.canAdmin
          ? <p className={m.note}>See what people search for before they find this site: queries, clicks, impressions and where you rank, shown beside the visitor numbers. Read-only, from Google Search Console.</p>
          : <p className={m.note}>Google Search is not connected. An admin can connect it here.</p>)}
        {g.err && <p className={s.problem} role="alert">{g.err}</p>}
        {syncing && (
          <div role="status">
            <p className={m.note}>{st.progress?.what ?? 'Reading from Google'}… {pct0}%{!st.backfilled ? ' The first read takes the last 16 months, so it can take a few minutes.' : ''}</p>
            <div className={s.prog} aria-hidden><u style={{ width: `${pct0}%` }} /></div>
          </div>
        )}
        {problem && !syncing && (
          <div className={s.problem} role="alert"><b>{problem.code === 'locked' ? 'Waiting for sign-in. ' : 'Not working yet. '}</b>{problem.message}
            {v.canAdmin && v.account && problem.code !== 'locked' && (
              <div className={s.mail}><code>{v.account.email}</code><CopyButton text={v.account.email} label="Copy the service account email" />
                <button type="button" className={styles.btn} disabled={busy !== ''} onClick={() => void g.act('test', '/test')}>{busy === 'test' ? 'Checking…' : 'Check again'}</button></div>
            )}
          </div>
        )}
        {v.connected && !problem && !syncing && <p className={m.note}>{haveData ? `Data runs to ${st.dataThrough ? longDay(st.dataThrough) : 'the latest day Google has'}. Checked ${ago(st.lastOkAt)}.` : (v.empty ?? 'Google has no search data for this site yet.')}</p>}
        {v.connected && v.canAdmin && (
          <div className={styles.row} style={{ gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className={styles.btn} disabled={busy !== '' || syncing} onClick={() => void g.act('refresh', '/refresh')}>{syncing ? 'Reading…' : busy === 'refresh' ? 'Starting…' : 'Refresh now'}</button>
            <button type="button" className={styles.btn} style={{ color: 'var(--crit)' }} disabled={busy !== ''} onClick={() => void g.disconnect()}>Disconnect</button>
          </div>
        )}
        {v.canAdmin && (
          <>
            {v.account && <p className={m.note}>Service account: <code>{v.account.email}</code></p>}
            {v.property && <p className={m.note}>Property in use: <code>{v.property}</code>. HyperProx picks the Domain property when you have both. To use another, add its service account email there and press Check again.</p>}
            <Guide email={v.account?.email ?? null} open={!v.connected || needsAttention} />
            <ConnectForm email={v.account?.email ?? null} onDone={() => void g.reload()} />
          </>
        )}
      </div>
    </section>
  )
}
