'use client'

// =============================================================================
//  HyperProx — a site's Search Console numbers (Metrics tab, under the visitor numbers)
//
//  Connect (admin): the five steps are right here, each linked to the Google page it needs; the key is pasted or
//  uploaded and goes to the vault, never back to this page. Then: clicks, impressions, CTR and position over time,
//  top queries (proxmox ones marked), top pages, countries and devices. Every number says which day Google's data
//  runs to, a read in progress shows its progress, and every failure is one plain sentence with what to do.
//  A viewer sees totals and the chart; the lists need operator, like referrers.
// =============================================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import { StackBar } from './charts'
import { fmtCount } from './types'
import s from './search.module.css'

type Range = '28d' | '3m' | '16m'
interface Totals { clicks: number; impressions: number; ctr: number; position: number | null }
interface Item extends Totals { key: string }
interface Point extends Totals { day: string }
interface View {
  connected: boolean; account: { email: string } | null; site: { domain: string | null }; property: string | null
  state: { status: 'idle' | 'syncing'; progress: { done: number; total: number; what: string } | null; lastTryAt: number | null; lastOkAt: number | null; dataThrough: string | null; backfilled: boolean; problem: { code: string; message: string } | null }
  range: Range; from: string | null; to: string | null; empty: string | null
  totals: Totals | null; previous: Totals | null; series: Point[]; step: 'day' | 'week'
  queries?: Item[]; pages?: Item[]; countries?: Item[]; devices?: Item[]
  canSeeLists: boolean; canAdmin: boolean
}

const RANGES: Array<[Range, string]> = [['28d', '28 days'], ['3m', '3 months'], ['16m', '16 months']]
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

const pct = (n: number) => `${(n * 100).toFixed(n < 0.1 ? 1 : 0)}%`
const pos = (n: number | null) => (n === null ? '—' : n.toFixed(1))
const dayLabel = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })
const longDay = (d: string) => new Date(`${d}T00:00:00Z`).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric', timeZone: 'UTC' })
function ago(ms: number | null): string {
  if (!ms) return 'not yet'
  const m = Math.round((Date.now() - ms) / 60_000)
  return m < 2 ? 'just now' : m < 90 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`
}
const isProxmox = (q: string) => /proxmox/i.test(q)

function Delta({ cur, prev, better = 'up' }: { cur: number | null; prev: number | null; better?: 'up' | 'down' }) {
  if (cur === null || prev === null || prev === 0) return null
  const d = ((cur - prev) / prev) * 100
  if (Math.abs(d) < 0.5) return null
  const good = (d > 0) === (better === 'up')
  return <em className={good ? s.good : s.bad} title="Against the 28 days before">{d > 0 ? '+' : ''}{d.toFixed(0)}%</em>
}

type Metric = 'clicks' | 'impressions' | 'ctr' | 'position'
const METRICS: Array<[Metric, string]> = [['clicks', 'Clicks'], ['impressions', 'Impressions'], ['ctr', 'CTR'], ['position', 'Position']]

function SearchChart({ points, step }: { points: Point[]; step: 'day' | 'week' }) {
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

function Rows({ items, label, empty, mark, name }: { items: Item[]; label: string; empty: string; mark?: boolean; name?: (k: string) => string }) {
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

export function SearchConsole({ siteId, hasDomain }: { siteId: string; hasDomain: boolean }) {
  const [range, setRange] = useState<Range>('28d')
  const [v, setV] = useState<View | null>(null)
  const [err, setErr] = useState('')
  const [busy, setBusy] = useState('')
  const load = useCallback(async () => {
    const r = await apiJson<{ data: View }>(`/api/site-metrics/sites/${encodeURIComponent(siteId)}/search?range=${range}`)
    if (r.ok && r.body) { setV(r.body.data); setErr('') } else setErr(r.error ?? 'Could not load the search numbers.')
  }, [siteId, range])
  const syncing = v?.state.status === 'syncing'
  useEffect(() => { void load(); const t = setInterval(() => void load(), syncing ? 3000 : 60_000); return () => clearInterval(t) }, [load, syncing])

  if (!hasDomain) return null
  const act = async (what: string, path: string, method = 'POST', body?: unknown) => {
    setBusy(what)
    const r = await apiJson(`/api/site-metrics/sites/${encodeURIComponent(siteId)}/search${path}`, method, body)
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

  const head = (
    <div className={s.head}>
      <h2><small>GOOGLE SEARCH CONSOLE{v?.property ? ` · ${v.property}` : ''}</small>Search</h2>
    </div>
  )
  if (err && !v) return <div className={s.wrap}>{head}<p className={s.note}>{err}</p></div>
  if (!v) return <div className={s.wrap}>{head}<p className={s.note}>loading search numbers…</p></div>

  // Not connected.
  if (!v.connected) {
    return (
      <div className={s.wrap}>
        {head}
        {v.canAdmin ? (
          <>
            <p className={s.note}>See what people search for before they find this site: queries, clicks, impressions and where you rank. Read-only, from Google Search Console.</p>
            <Guide email={null} open />
            <ConnectForm email={null} onDone={() => void load()} />
          </>
        ) : <p className={s.note}>Search numbers are not connected. An admin can connect Google Search Console here.</p>}
      </div>
    )
  }

  const st = v.state, problem = st.problem
  const haveData = Boolean(v.totals)
  const pct0 = st.progress && st.progress.total ? Math.round((st.progress.done / st.progress.total) * 100) : 0
  const needsAttention = Boolean(problem) && !haveData
  return (
    <div className={s.wrap}>
      <div className={s.head}>
        <h2><small>GOOGLE SEARCH CONSOLE{v.property ? ` · ${v.property}` : ''}</small>Search</h2>
        <div className={s.tools}>
          {haveData && (
            <div className={s.seg} role="group" aria-label="Search range" style={{ marginLeft: 0 }}>
              {RANGES.map(([r, t]) => <button key={r} type="button" aria-pressed={range === r} onClick={() => setRange(r)}>{t}</button>)}
            </div>
          )}
          {v.canAdmin && <button type="button" className={styles.btn} disabled={busy !== '' || syncing} onClick={() => void act('refresh', '/refresh')}>{syncing ? 'Reading…' : busy === 'refresh' ? 'Starting…' : 'Refresh now'}</button>}
        </div>
      </div>

      {err && <p className={s.problem} role="alert">{err}</p>}
      {syncing && (
        <div className={s.panel} role="status">
          <p className={s.note}>{st.progress?.what ?? 'Reading from Google'}… {pct0}%{!st.backfilled ? ' The first read takes the last 16 months, so it can take a few minutes.' : ''}</p>
          <div className={s.prog} aria-hidden><u style={{ width: `${pct0}%` }} /></div>
        </div>
      )}
      {problem && !syncing && (
        <div className={s.problem} role="alert"><b>{problem.code === 'locked' ? 'Waiting for sign-in. ' : 'Not working yet. '}</b>{problem.message}
          {v.canAdmin && v.account && !['locked'].includes(problem.code) && (
            <div className={s.mail}><code>{v.account.email}</code><CopyButton text={v.account.email} label="Copy the service account email" />
              <button type="button" className={styles.btn} disabled={busy !== ''} onClick={() => void act('test', '/test')}>{busy === 'test' ? 'Checking…' : 'Check again'}</button></div>
          )}
        </div>
      )}

      {haveData && v.totals && (
        <>
          <dl className={s.chips} aria-label="Search summary">
            <div className={s.chip}><dt>clicks</dt><dd>{fmtCount(v.totals.clicks)}<Delta cur={v.totals.clicks} prev={v.previous?.clicks ?? null} /></dd></div>
            <div className={s.chip}><dt>impressions</dt><dd>{fmtCount(v.totals.impressions)}<Delta cur={v.totals.impressions} prev={v.previous?.impressions ?? null} /></dd></div>
            <div className={s.chip}><dt>click-through rate</dt><dd>{pct(v.totals.ctr)}<Delta cur={v.totals.ctr} prev={v.previous?.ctr ?? null} /></dd></div>
            <div className={s.chip}><dt>average position</dt><dd>{pos(v.totals.position)}<Delta cur={v.totals.position} prev={v.previous?.position ?? null} better="down" /></dd></div>
          </dl>
          <p className={s.stamp}>Data from {v.from ? longDay(v.from) : ''} to {v.to ? longDay(v.to) : ''}. Google runs two to three days behind. Checked {ago(st.lastOkAt)}.</p>
          <section className={s.panel} aria-label="Search over time">
            <h3>Over time <small>{v.step === 'week' ? 'PER WEEK' : 'PER DAY'} · GOOGLE SEARCH</small></h3>
            <SearchChart points={v.series} step={v.step} />
          </section>
          {v.canSeeLists && (
            <>
              <div className={s.cols}>
                <section className={s.panel}><h3>Top queries <small>WHAT PEOPLE SEARCHED</small></h3>
                  <Rows items={v.queries ?? []} label="Top queries" empty="Google has not shared any queries for this range (it hides rare ones)." mark /></section>
                <section className={s.panel}><h3>Top pages <small>FROM SEARCH</small></h3>
                  <Rows items={(v.pages ?? []).map(p => ({ ...p, key: p.key }))} label="Top pages" empty="No pages in this range." name={k => k.replace(/^https?:\/\/[^/]+/, '') || '/'} /></section>
              </div>
              <div className={s.cols}>
                <section className={s.panel}><h3>Countries</h3><Rows items={v.countries ?? []} label="Countries" empty="No countries in this range." name={countryName} /></section>
                <section className={s.panel}><h3>Devices <small>SHARE OF IMPRESSIONS</small></h3>
                  {(() => {
                    const tot = (v.devices ?? []).reduce((a, d) => a + d.impressions, 0)
                    return <StackBar label="Device share" items={(v.devices ?? []).map(d => ({ key: d.key[0] + d.key.slice(1).toLowerCase(), pct: tot ? Math.round((d.impressions / tot) * 1000) / 10 : 0 }))} />
                  })()}
                </section>
              </div>
            </>
          )}
        </>
      )}

      {!haveData && !syncing && !needsAttention && v.empty && (
        <section className={s.panel}>
          <p className={s.note}>{v.empty}</p>
          {st.dataThrough === null && <p className={s.stamp} style={{ marginTop: 6 }}>Last checked {ago(st.lastOkAt)}.</p>}
        </section>
      )}

      {v.canAdmin && (
        <>
          <Guide email={v.account?.email ?? null} open={needsAttention || (!haveData && !syncing)} />
          <details className={s.panel}>
            <summary className={s.stamp}>Settings: key, property and disconnect</summary>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12, marginTop: 10 }}>
              {v.account && <p className={s.note}>Service account: <code>{v.account.email}</code></p>}
              {v.property && <p className={s.note}>Property in use: <code>{v.property}</code>. HyperProx picks the Domain property when you have both. To use another, add its service account email there and press Check again.</p>}
              <ConnectForm email={v.account?.email ?? null} onDone={() => void load()} />
              <div><button type="button" className={styles.btn} style={{ color: 'var(--crit)' }} disabled={busy !== ''} onClick={() => void disconnect()}>Disconnect</button></div>
            </div>
          </details>
        </>
      )}
    </div>
  )
}
