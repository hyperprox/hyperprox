'use client'

// =============================================================================
//  HyperProx — the CrowdSec plug-in page
//
//  The attackers of every website that reports to this CrowdSec (a card per site on top), drawn as they happen: a shield that pulses and sprouts a dot for each recent attacker, the
//  live feed of what was caught, the blocks that are active with their time running down, the community blocklist, and
//  the top countries and attack types. Block, unblock and allow-list are admin acts, each confirmed first (the server
//  asks and says in words what it will do) and audited. "Protect a website" installs CrowdSec in one chosen website
//  container, only when an admin asks; it is never forced. Polled while the page is open and visible.
// =============================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { apiJson, atLeast } from '@/lib/api'
import { useSession } from '@/lib/session'
import { BusyNote, Notice } from '@/components/vault/ui'
import { NotSetUp, PluginSwitcher, ReadBar, useSetupState } from '@/components/plugins/visual/plugin-kit'
import s from './crowdsec.module.css'
import { SiteCards } from './SiteCards'
import { DURATIONS, STATE_NOTE, forHost, forSite, STATE_WORD, ago, angleOf, compact, countdown, drain, looksLikeAddress, share, UNKNOWN_HOST, autoProxy, proxyNote, type ProxyFound, type Block, type Count, type Overview } from './logic'

const API = '/api/plugins/crowdsec'
const POLL_MS = 8_000

type Doer = (body: Record<string, unknown>) => Promise<boolean>

function Shield({ o }: { o: Overview }) {
  const dots = o.feed.slice(0, 14)
  return (
    <div className={`${s.panel} ${s.shieldBox}`}>
      <svg className={s.shield} data-state={o.state} viewBox="0 0 300 300" role="img" aria-label={`${STATE_WORD[o.state]}: ${o.totals.blocksNow} addresses blocked now`}>
        <circle className={s.ring} cx="150" cy="150" r="120" /><circle className={s.ring} cx="150" cy="150" r="120" /><circle className={s.ring} cx="150" cy="150" r="120" />
        <circle className={s.grid} cx="150" cy="150" r="140" /><circle className={s.grid} cx="150" cy="150" r="105" />
        <g className={s.sweep}><path d="M150 150 L150 12 A138 138 0 0 1 250 55 Z" fill="var(--accent)" opacity=".10" /></g>
        <path className={s.body} d="M150 52 L218 78 V148 C218 192 190 224 150 242 C110 224 82 192 82 148 V78 Z" />
        <text className={s.core} x="150" y="160">{compact(o.totals.blocksNow)}</text>
        <text className={s.coreLbl} x="150" y="182">blocked now</text>
        {dots.map(a => {
          const r = a.blocked ? 128 : 112, rad = (angleOf(a.ip) * Math.PI) / 180
          return <circle key={`${a.id}-${a.ip}`} className={`${s.dot} ${a.blocked ? s.stopped : ''}`} cx={150 + r * Math.cos(rad)} cy={150 + r * Math.sin(rad)} r="4"><title>{a.ip} {a.label}</title></circle>
        })}
      </svg>
      <div className={s.word}>{STATE_WORD[o.state]}</div>
      <p className={s.sub}>{STATE_NOTE[o.state]}</p>
    </div>
  )
}

function Hero({ o }: { o: Overview }) {
  const max = Math.max(1, ...o.hourly)
  return (
    <div className={s.hero}>
      <Shield o={o} />
      <div className={s.stats} aria-label="Headline numbers">
        <div className={`${s.panel} ${s.stat} ${s.a}`}><span className={s.lbl}>Caught in 24 h</span><b>{compact(o.totals.attacks24h)}</b><i>from {o.totals.attackers24h} address{o.totals.attackers24h === 1 ? '' : 'es'}</i></div>
        <div className={`${s.panel} ${s.stat}`}><span className={s.lbl}>Blocked now</span><b>{compact(o.totals.blocksNow)}</b><i>across your sites</i></div>
        <div className={`${s.panel} ${s.stat}`}><span className={s.lbl}>Community blocklist</span><b>{compact(o.totals.blocklist)}</b><i>addresses blocked before they arrive</i></div>
        <div className={`${s.panel} ${s.stat}`}><span className={s.lbl}>Last 24 hours</span>
          <div className={s.spark} role="img" aria-label={`Attacks per hour, ${o.hourly.reduce((a, b) => a + b, 0)} in all`}>{o.hourly.map((v, i) => <i key={i} style={{ height: `${Math.max(v ? 8 : 2, (v / max) * 100)}%`, opacity: v ? 0.9 : 0.25 }} />)}</div></div>
      </div>
    </div>
  )
}

function Feed({ o, now, admin, act, site, host, onClear }: { o: Overview; now: number; admin: boolean; act: Doer; site: string | null; host: string | null; onClear: () => void }) {
  const feed = forHost(forSite(o.feed, site), host)
  const picked = site ? o.sites.find(x => x.machine === site) : null
  return (
    <section className={s.panel} aria-label="Live attack feed">
      <div className={s.hd}><h2 className={s.h2}>Attack feed{host !== null ? ` · ${host || UNKNOWN_HOST}` : picked ? ` · ${picked.name}` : ''}</h2>{host !== null && <button type="button" className={`${s.btn} ${s.sm}`} onClick={onClear}>Show all sites</button>}<span className={s.lbl}>newest first</span></div>
      {feed.length === 0 ? <p className={s.empty}>{host !== null ? `Nothing aimed at ${host || UNKNOWN_HOST} in the latest attacks.` : picked ? `Nothing from ${picked.name} in the latest attacks.` : 'Nothing caught in the last 24 hours. Your sites are being watched.'}</p> : (
        <ul className={s.list}>{feed.map((a, i) => (
          <li key={`${a.id}-${i}`} className={`${s.row} ${i === 0 ? s.fresh : ''}`}>
            <span className={s.when}>{ago(a.at, now)}</span>
            <span className={s.who}><b>{a.ip}</b><span>{a.host && host === null ? `${a.host} · ` : ''}{a.label}{a.events > 1 ? ` · ${a.events} requests` : ''}{a.network ? ` · ${a.network}` : ''}</span></span>
            <span style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              {a.country && <span className={`${s.chip} ${s.cc}`} title={a.countryName}>{a.country}</span>}
              {a.blocked && <span className={`${s.chip} ${s.stop}`}>blocked</span>}
              {admin && !a.blocked && <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => void act({ action: 'block', ip: a.ip, duration: '24h' })}>Block 24 h</button>}
            </span>
          </li>))}
        </ul>)}
    </section>
  )
}

function Blocks({ o, recvAt, now, admin, canAllow, act }: { o: Overview; recvAt: number; now: number; admin: boolean; canAllow: boolean; act: Doer }) {
  const longest = Math.max(1, ...o.blocks.map(b => b.remainingSec))
  return (
    <section className={s.panel} aria-label="Active blocks">
      <div className={s.hd}><h2 className={s.h2}>Blocked now</h2><span className={s.lbl}>{o.blocks.filter(b => !b.simulated).length} address{o.blocks.filter(b => !b.simulated).length === 1 ? '' : 'es'} · time left</span></div>
      {o.blocks.length === 0 ? <p className={s.empty}>No one is blocked right now. The community blocklist ({compact(o.totals.blocklist)}) stops known attackers before they are counted here.</p> : (
        <ul className={s.list}>{o.blocks.map((b: Block) => (
          <li key={b.ip} className={s.blk}>
            <span className={s.who}><b>{b.ip}</b><span>{b.label}{b.country ? ` · ${b.countryName}` : ''}{b.origin === 'manual' ? ' · by hand' : ''}{b.simulated ? ' · watch-only, not enforced' : ''}</span></span>
            <span className={s.time}>{countdown(b.remainingSec, recvAt, now)}</span>
            <span className={s.bar} role="img" aria-label="Time left"><i style={{ width: `${Math.round(drain(b.remainingSec, recvAt, now, longest) * 100)}%` }} /></span>
            {admin && !b.simulated && <span className={s.btns}>
              <button type="button" className={`${s.btn} ${s.sm}`} onClick={() => void act({ action: 'unblock', ip: b.ip })}>Unblock</button>
              <button type="button" className={`${s.btn} ${s.sm}`} disabled={!canAllow} title={canAllow ? undefined : 'Needs the container CrowdSec runs in: set it up from Protect a website, or fill in "Container" in the settings.'} onClick={() => void act({ action: 'allow', ip: b.ip })}>Allow-list</button>
            </span>}
          </li>))}
        </ul>)}
    </section>
  )
}

function Tops({ o }: { o: Overview }) {
  const bars = (rows: Count[], none: string) => rows.length === 0 ? <p className={s.empty}>{none}</p> : (
    <div className={s.bars}>{rows.map(r => <div key={r.key} className={s.br}><span>{r.label}</span><em>{r.count}</em><div><i style={{ width: `${share(r.count, rows[0].count)}%` }} /></div></div>)}</div>)
  return (
    <div className={s.tops}>
      <section className={s.panel}><div className={s.hd}><h2 className={s.h2}>Top countries</h2></div>{bars(o.countries, 'No attackers with a known country yet.')}</section>
      <section className={s.panel}><div className={s.hd}><h2 className={s.h2}>Top attacks</h2></div>{bars(o.scenarios, 'No attacks caught yet.')}</section>
    </div>
  )
}

function Manual({ act, canAllow }: { act: Doer; canAllow: boolean }) {
  const [ip, setIp] = useState('')
  const [dur, setDur] = useState('24h')
  const ok = looksLikeAddress(ip)
  return (
    <section className={s.panel} aria-label="Block or allow an address">
      <div className={s.hd}><h2 className={s.h2}>By hand</h2><span className={s.lbl}>admin · each asks first</span></div>
      <div className={s.form}>
        <label className={s.lbl} htmlFor="cs-ip">Address</label>
        <input id="cs-ip" className={s.input} value={ip} placeholder="203.0.113.7" maxLength={45} inputMode="text" autoComplete="off" onChange={e => setIp(e.target.value.trim())} />
        <div className={s.fr}>
          <select aria-label="How long" className={s.input} style={{ width: 'auto' }} value={dur} onChange={e => setDur(e.target.value)}>{DURATIONS.map(d => <option key={d.value} value={d.value}>{d.label}</option>)}</select>
          <button type="button" className={`${s.btn} ${s.crit}`} disabled={!ok} onClick={() => void act({ action: 'block', ip, duration: dur })}>Block</button>
          <button type="button" className={s.btn} disabled={!ok} onClick={() => void act({ action: 'unblock', ip })}>Unblock</button>
          <button type="button" className={s.btn} disabled={!ok || !canAllow} title={canAllow ? undefined : 'Needs the container CrowdSec runs in.'} onClick={() => void act({ action: 'allow', ip })}>Allow-list</button>
        </div>
        <p className={s.note}>HyperProx never blocks a private, Tailscale or loopback address. A block only affects the websites CrowdSec guards.</p>
      </div>
    </section>
  )
}

interface SiteOption { id: string; name: string; vmid: number; node: string; url: string | null }
interface PreviewResult { planId: string | null; refusal: string | null; needsProxy?: boolean; proxyAddress?: string | null; reconnect?: boolean; hyperproxAddress?: string | null; steps: string[]; site: { name: string; vmid: number; node: string } }

function Protect({ onDone, startOpen }: { onDone: () => void; startOpen: boolean }) {
  const [open, setOpen] = useState(startOpen)
  const [sites, setSites] = useState<SiteOption[] | null>(null)
  const [site, setSite] = useState('')
  const [proxy, setProxy] = useState('')
  const typed = useRef(false)
  const [found, setFound] = useState<ProxyFound | null>(null)
  const [mine, setMine] = useState('')
  const [plan, setPlan] = useState<PreviewResult | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  useEffect(() => {
    if (!open || sites) return
    void apiJson<{ data: { sites: SiteOption[]; hyperproxAddress?: string | null } }>(`${API}/install/options`).then(r => { if (r.ok) { setSites(r.body!.data.sites); setMine(m => m || r.body!.data.hyperproxAddress || ''); setSite(r.body!.data.sites[0]?.id ?? '') } else setMsg({ text: r.error ?? 'Could not list your websites.', ok: false }) })
  }, [open, sites])
  // The proxy field fills itself in for the chosen website: HyperProx's proxy list first, then its nginx access log.
  // Read-only; a failure is only "not found", and nothing red is shown before the person has acted.
  useEffect(() => {
    if (!open || !site) return
    let live = true
    setFound(null)
    void apiJson<{ data: ProxyFound }>(`${API}/install/proxy`, 'POST', { site }).then(r => {
      if (!live) return
      const f = r.ok ? r.body!.data : { address: null, source: null, detail: null, needed: true }
      setFound(f); setProxy(p => autoProxy(p, typed.current, f))
    })
    return () => { live = false }
  }, [open, site])
  const preview = async () => {
    setBusy(true); setMsg(null); setPlan(null)
    const r = await apiJson<{ data: PreviewResult }>(`${API}/install/preview`, 'POST', { site, ...(proxy.trim() ? { proxyAddress: proxy.trim() } : {}), ...(mine.trim() ? { hyperproxAddress: mine.trim() } : {}) })
    setBusy(false)
    if (r.ok) { setPlan(r.body!.data); if (!typed.current && r.body!.data.proxyAddress) setProxy(r.body!.data.proxyAddress) } else setMsg({ text: r.error ?? 'Could not look inside the container.', ok: false })
  }
  const install = async () => {
    if (!plan?.planId) return
    setBusy(true); setMsg(null)
    const r = await apiJson<{ data: { message: string; warning?: string | null } }>(`${API}/install/apply`, 'POST', { planId: plan.planId })
    setBusy(false)
    setMsg(r.ok ? { text: `${r.body!.data.message}${r.body!.data.warning ? ` Warning: ${r.body!.data.warning}` : ''}`, ok: true } : { text: r.error ?? 'The install did not finish.', ok: false })
    if (r.ok) { setPlan(null); onDone() }
  }
  return (
    <section className={s.panel} aria-label="Protect a website">
      <div className={s.hd}><h2 className={s.h2}>Protect a website</h2>
        <button type="button" className={`${s.btn} ${s.sm}`} aria-expanded={open} onClick={() => setOpen(v => !v)}>{open ? 'Close' : 'Install CrowdSec…'}</button></div>
      <p className={s.note}>Optional. Installs CrowdSec inside one website container of yours and blocks bad visitors in that website&apos;s nginx only. Nothing changes on your proxy, router or other guests.</p>
      {open && <div className={s.form} style={{ marginTop: 12 }}>
        {sites === null && !msg && <BusyNote>Listing your websites…</BusyNote>}
        {sites && sites.length === 0 && <Notice kind="info">No websites yet. Add the site under Sites first; then it can be protected from here.</Notice>}
        {sites && sites.length > 0 && <>
          <label className={s.lbl} htmlFor="cs-site">Website</label>
          <select id="cs-site" className={s.input} value={site} onChange={e => { setSite(e.target.value); setPlan(null); setProxy(''); typed.current = false }}>{sites.map(x => <option key={x.id} value={x.id}>{x.name} · container {x.vmid}{x.url ? ` · ${x.url}` : ''}</option>)}</select>
          <label className={s.lbl} htmlFor="cs-proxy">Proxy address in front of it</label>
          <input id="cs-proxy" className={s.input} value={proxy} placeholder={found ? 'none found' : 'finding it…'} maxLength={15} onChange={e => { setProxy(e.target.value.trim()); typed.current = true; setPlan(null) }} />
          {proxyNote(found) && <p className={s.note}>{proxyNote(found)}</p>}
          <label className={s.lbl} htmlFor="cs-mine">HyperProx&apos;s address as that container sees it (only if the default is wrong)</label>
          <input id="cs-mine" className={s.input} value={mine} placeholder="leave empty to auto-detect" maxLength={15} onChange={e => { setMine(e.target.value.trim()); setPlan(null) }} />
          <div className={s.fr}><button type="button" className={s.btn} disabled={busy || !site} onClick={() => void preview()}>{busy && !plan ? 'Looking…' : 'Look inside and show the plan'}</button></div>
        </>}
        {plan?.refusal && <Notice kind={plan.needsProxy ? 'info' : 'error'}>{plan.refusal}</Notice>}
        {plan && !plan.refusal && <>
          <ol className={s.steps}>{plan.steps.map((t, i) => <li key={i}>{t}</li>)}</ol>
          {plan.hyperproxAddress && !plan.reconnect && <p className={s.note}>Its Local API will accept only {plan.hyperproxAddress}.</p>}
          <p className={s.note}>Take a snapshot of container {plan.site.vmid} first: it is the way back. If a step fails, changed files are put back automatically.</p>
          <div className={s.fr}><button type="button" className={`${s.btn} ${s.fill}`} disabled={busy} onClick={() => void install()}>{busy ? 'Working… a few minutes' : plan.reconnect ? 'Reconnect' : 'Install CrowdSec'}</button></div>
        </>}
        {msg && <p role="status" style={{ margin: 0, fontSize: 14, color: msg.ok ? 'var(--good)' : 'var(--warn-2)' }}>{msg.text}</p>}
      </div>}
    </section>
  )
}

export function CrowdsecPage() {
  const { role } = useSession()
  const operator = atLeast(role, 'operator')
  const admin = atLeast(role, 'admin')
  const [o, setO] = useState<Overview | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [readAt, setReadAt] = useState<number | null>(null)
  const [note, setNote] = useState<{ text: string; ok: boolean } | null>(null)
  const setup = useSetupState('crowdsec')
  const load = useCallback(async () => {
    setLoading(true)
    const r = await apiJson<{ data: Overview }>(`${API}/overview`)
    setLoading(false)
    if (r.ok) { setO(r.body!.data); setError(null); setReadAt(Date.now()) } else setError(r.error ?? 'Could not read CrowdSec.')
  }, [])
  useEffect(() => {
    if (!operator) return
    void load()
    const t = setInterval(() => { if (document.visibilityState === 'visible') void load() }, POLL_MS)
    return () => clearInterval(t)
  }, [operator, load])
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t) }, [])
  const recvAt = readAt ?? now

  const act: Doer = useCallback(async body => {
    setNote(null)
    const r = await apiJson<{ data: { message: string } }>(`${API}/actions`, 'POST', body)
    setNote(r.ok ? { text: r.body!.data.message, ok: true } : { text: r.error ?? 'Nothing was changed.', ok: false })
    await load()
    return r.ok
  }, [load])
  const [siteFilter, setSiteFilter] = useState<string | null>(null)
  const [hostFilter, setHostFilter] = useState<string | null>(null)
  useEffect(() => { if (siteFilter && o && !o.sites.some(x => x.machine === siteFilter)) setSiteFilter(null) }, [o, siteFilter])
  const canAllow = useMemo(() => !!o?.actions.allowlist, [o])

  if (!operator) return (
    <div className={s.page}><PluginSwitcher current="crowdsec" />
      <Notice kind="info">The CrowdSec page needs the operator role: it shows the addresses of visitors. The card on the Plug-ins page shows the totals.</Notice></div>
  )
  const notSetUp = setup.configured === false && !o
  return (
    <div className={s.page}>
      <PluginSwitcher current="crowdsec" />
      <div className={s.top}>
        <p className={s.sub}>Watches your websites for attacks and blocks the bad visitors, nothing else on the network.</p>
        <div className={s.actions}>
          {o && <span className={`${s.badge} ${o.state === 'calm' ? s.good : o.state === 'probing' ? s.warn : s.crit}`}>{STATE_WORD[o.state]}</span>}
          <ReadBar readAt={readAt} loading={loading} onRefresh={() => void load()} />
        </div>
      </div>
      {notSetUp
        ? <NotSetUp id="crowdsec" name="CrowdSec" needs={setup.needs} hasSettings={setup.hasSettings} />
        : error && <Notice kind="error">{error}{' '}<button type="button" onClick={() => void load()} disabled={loading} style={{ color: 'var(--accent)', textDecoration: 'underline' }}>Check again</button></Notice>}
      {!o && !error && setup.configured !== false && <BusyNote>Reading CrowdSec…</BusyNote>}
      {note && <p role="status" style={{ margin: 0, fontSize: 14, color: note.ok ? 'var(--good)' : 'var(--warn-2)' }}>{note.text}</p>}
      {o && <>
        <SiteCards sites={o.sites} now={now} admin={admin} filter={siteFilter} onFilter={setSiteFilter} hostFilter={hostFilter} onHostFilter={setHostFilter} onSaved={() => void load()} />
        <Hero o={o} />
        {o.problems.map(p => <Notice key={p.id} kind={p.severity === 'bad' ? 'error' : 'info'}>{p.title}</Notice>)}
        <div className={s.cols}><Feed o={o} now={now} admin={admin} act={act} site={siteFilter} host={hostFilter} onClear={() => { setHostFilter(null); setSiteFilter(null) }} /><Blocks o={o} recvAt={recvAt} now={now} admin={admin} canAllow={canAllow} act={act} /></div>
        <Tops o={o} />
      </>}
      {admin && <div className={s.forms}>{o && <Manual act={act} canAllow={canAllow} />}<Protect startOpen={notSetUp} onDone={() => { void load(); window.dispatchEvent(new Event('focus')) }} /></div>}
    </div>
  )
}
