'use client'

// =============================================================================
//  HyperProx — CrowdSec "Protect your network"
//
//  NetworkLead     the one big action a not-connected CrowdSec page (and its Set up dialog) leads with.
//  NetworkFlow     what will happen, before anything does: the allow-list with why each address is let through, extra
//                  addresses the person ticks, where the new container goes when none is there, problems; then an
//                  in-page confirm, and the job's steps as it runs (polled), ending in done, failed or "put back".
//  NetworkPanel    one status panel once it is installed: where CrowdSec runs, what it protects (websites, the proxy and
//                  its self-test, the router), what is blocked, "Block at the router too" (own confirm, kept only when
//                  "Keep it" is pressed within 2 minutes) and "Turn off network protection".
//  Every change is admin-only, confirmed here first and sent with IN_PAGE (the API still checks and audits it).
// =============================================================================

import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { followJob } from '@/lib/follow-job'
import { IN_PAGE } from '@/lib/confirm-bus'
import { BusyNote, Notice } from '@/components/vault/ui'
import s from './crowdsec.module.css'
import { ago, countdown } from './logic'
import {
  STEP_WORD, WHY_WORD, blocker, isAllowable, isIpv4, jobProgress, keepLeft, mmss, planBody, routerPending, routerRefusal,
  type NetJob, type NetPlan, type NetStatus,
} from './network-logic'

const NET = '/api/plugins/crowdsec/network'
const JOB_POLL_MS = 2_000

type Msg = { text: string; ok: boolean } | null
function Said({ msg }: { msg: Msg }) {
  if (!msg) return null
  return <p role="status" className={s.said} style={{ color: msg.ok ? 'var(--good)' : 'var(--warn-2)' }}>{msg.text}</p>
}

/** An in-page "are you sure": the words say what will happen; Confirm runs it. */
function Ask({ text, yes, danger, busy, onYes, onNo }: { text: string; yes: string; danger?: boolean; busy: boolean; onYes: () => void; onNo: () => void }) {
  return (
    <div className={s.ask} role="group" aria-label="Confirm">
      <p>{text}</p>
      <div className={s.fr}>
        <button type="button" className={`${s.btn} ${danger ? s.crit : s.fill}`} disabled={busy} onClick={onYes}>{busy ? 'Working…' : yes}</button>
        <button type="button" className={s.btn} disabled={busy} onClick={onNo}>Cancel</button>
      </div>
    </div>
  )
}

/** The lead of a not-connected CrowdSec: one big action and one line. `onInstall` opens the flow below it. */
export function NetworkLead({ onInstall, manualHref }: { onInstall: () => void; manualHref?: string }) {
  return (
    <section className={`${s.panel} ${s.hero}`} aria-label="Install CrowdSec for your network">
      <p className={s.lbl}>not set up yet</p>
      <button type="button" className={s.heroBtn} onClick={onInstall}>Install CrowdSec for your network</button>
      <p className={s.heroLine}>A small CrowdSec container guards your reverse proxy and drops known attackers; you see the plan before anything changes.</p>
      {manualHref && <a className={s.quiet} href={manualHref}>I already run CrowdSec</a>}
    </section>
  )
}

/** The install flow: plan, ticks, placement, confirm, then the job. */
export function NetworkFlow({ onDone, onClose, resume }: { onDone: () => void; onClose?: () => void; /** An install already running (after a reload): follow it. */ resume?: string | null }) {
  const [plan, setPlan] = useState<NetPlan | null>(null)
  const [extra, setExtra] = useState<Array<{ address: string; on: boolean }>>([])
  const [typed, setTyped] = useState('')
  const [place, setPlace] = useState({ ip: '', gateway: '' })
  /** Behind a proxy: the person's own address, confirmed by them (prefilled from the forwarding header, never trusted). */
  const [you, setYou] = useState('')
  const [dirty, setDirty] = useState(false)
  const [busy, setBusy] = useState(false)
  const [asking, setAsking] = useState(false)
  const [msg, setMsg] = useState<Msg>(null)
  const [job, setJob] = useState<NetJob | null>(null)

  useEffect(() => {
    void apiJson<{ data: NetPlan }>(`${NET}/options`).then(r => {
      if (r.ok) { setPlan(r.body!.data); setYou(r.body!.data.confirm?.suggested ?? '') }
      else setMsg({ text: r.error ?? 'Could not look at your cluster.', ok: false })
    })
  }, [])
  // An install that was already running when the page loaded: show its steps and keep following it.
  useEffect(() => {
    if (!resume) return
    void apiJson<{ data: NetJob }>(`${NET}/jobs/${encodeURIComponent(resume)}`).then(r => { if (r.ok) setJob(j => j ?? r.body!.data) })
  }, [resume])

  const ticked = extra.filter(e => e.on).map(e => e.address)
  const body = planBody(ticked, plan?.needsPlacement ? place : null, plan?.confirm ? you : null)
  /** "This is my address": it is confirmed and ticked in one go, then the plan is checked again. */
  const confirmYou = () => {
    const a = you.trim()
    if (!isIpv4(a)) { setMsg({ text: 'Give your address as four numbers, such as 203.0.113.7.', ok: false }); return }
    setMsg(null); setDirty(true)
    setExtra(x => x.some(e => e.address === a) ? x.map(e => e.address === a ? { ...e, on: true } : e) : [...x, { address: a, on: true }])
  }
  const check = async () => {
    setBusy(true); setMsg(null)
    const r = await apiJson<{ data: NetPlan }>(`${NET}/preview`, 'POST', body)
    setBusy(false)
    if (r.ok) { setPlan(p => ({ ...r.body!.data, router: p?.router })); setDirty(false) } else setMsg({ text: r.error ?? 'Could not check the plan.', ok: false })
  }
  const add = () => {
    const a = typed.trim()
    if (!isAllowable(a)) { setMsg({ text: 'That is not an address or range, such as 203.0.113.7 or 203.0.113.0/24.', ok: false }); return }
    setMsg(null); setTyped(''); setDirty(true)
    setExtra(x => x.some(e => e.address === a) ? x : [...x, { address: a, on: true }])
  }

  // The job: polled until it ends. A failed one may have been put back; it says so.
  useEffect(() => {
    if (!job || job.status !== 'running') return
    return followJob<NetJob>({
      read: async () => {
        const r = await apiJson<{ data: NetJob }>(`${NET}/jobs/${encodeURIComponent(job.id)}`)
        return r.ok ? { ok: true, value: r.body!.data } : { ok: false, error: r.error ?? 'Lost track of the install; trying again.' }
      },
      onJob: j => { setJob(j); if (j.status === 'done') onDone() },
      onError: m => setMsg(m ? { text: m, ok: false } : null),
      isDone: j => j.status !== 'running',
      delayMs: JOB_POLL_MS, retryMs: JOB_POLL_MS * 2,
    })
  }, [job, onDone])

  const install = async () => {
    setBusy(true); setMsg(null)
    const r = await apiJson<{ data: { jobId: string; job: NetJob } }>(`${NET}/install`, 'POST', body, IN_PAGE)
    setBusy(false); setAsking(false)
    if (r.ok) setJob(r.body!.data.job)
    else setMsg({ text: r.code === 'needs_placement' ? 'There is no CrowdSec container yet: give the new one an address and a gateway.' : r.error ?? 'Nothing was installed.', ok: false })
    if (r.code === 'needs_placement') setPlan(p => p ? { ...p, needsPlacement: true } : p)
  }

  if (job) {
    const { done, total } = jobProgress(job)
    return (
      <section className={s.panel} aria-label="Installing CrowdSec for your network">
        <div className={s.hd}><h2 className={s.h2}>Protect your network</h2><span className={s.lbl}>{job.status === 'running' ? `step ${Math.min(done + 1, total)} of ${total}` : job.status}</span></div>
        <ol className={s.job}>{job.steps.map(st => (
          <li key={st.key} className={s[`st_${st.state}`]}>
            <span className={s.stDot} aria-hidden />
            <span className={s.stBody}><b>{st.label}</b>{st.detail && <span>{st.detail}</span>}</span>
            <span className={s.lbl}>{STEP_WORD[st.state]}</span>
          </li>))}
        </ol>
        {job.status === 'running' && <BusyNote>Working… this takes a few minutes. You can leave the page; it carries on.</BusyNote>}
        {job.status === 'done' && <Notice kind="info">{job.message ?? 'Your network is protected.'}</Notice>}
        {job.status === 'failed' && <Notice kind="error">{job.message ?? 'The install stopped.'}{job.rolledBack ? ' Everything it changed on the proxy was put back, so your sites work as before.' : ''}</Notice>}
        {job.status !== 'running' && <div className={s.fr} style={{ marginTop: 12 }}>
          {job.status === 'failed' && <button type="button" className={s.btn} onClick={() => setJob(null)}>Back to the plan</button>}
          {onClose && <button type="button" className={s.btn} onClick={onClose}>Close</button>}
        </div>}
        <Said msg={msg} />
      </section>
    )
  }

  const stop = blocker(plan, place, dirty)
  return (
    <section className={s.panel} aria-label="Protect your network: the plan">
      <div className={s.hd}><h2 className={s.h2}>Protect your network</h2>{onClose && <button type="button" className={`${s.btn} ${s.sm}`} onClick={onClose}>Close</button>}</div>
      {!plan && !msg && <BusyNote>Looking at your cluster and your proxy…</BusyNote>}
      {plan && <div className={s.form}>
        {plan.problems.map((p, i) => <Notice key={i} kind="warn">{p}</Notice>)}
        <div className={s.where}>
          <div><span className={s.lbl}>CrowdSec will run in</span><b>{plan.central ? `container ${plan.central.vmid} on ${plan.central.node} · ${plan.central.ip}` : 'a new small container'}</b>{plan.central?.reuse && <span className={s.note}>Already there: it is used as it is.</span>}</div>
          <div><span className={s.lbl}>Guarding</span><b>{plan.proxy ? `${plan.proxy.name} · ${plan.proxy.ip}` : 'no reverse proxy found'}</b>{plan.proxy && plan.proxy.hosts.length > 0 && <span className={s.note}>{plan.proxy.hosts.length} site{plan.proxy.hosts.length === 1 ? '' : 's'}: {plan.proxy.hosts.slice(0, 4).join(', ')}{plan.proxy.hosts.length > 4 ? ` +${plan.proxy.hosts.length - 4}` : ''}</span>}</div>
        </div>

        {plan.confirm && <fieldset className={s.place}>
          <legend className={s.lbl}>Your own address</legend>
          <p className={s.note}>You reach HyperProx through a proxy{plan.confirm.seen ? ` (${plan.confirm.seen})` : ''}, so it cannot see your own address. Give the address the internet sees you at, so it is never blocked.</p>
          <label className={s.lbl} htmlFor="csn-you">Your address</label>
          <div className={s.fr}>
            <input id="csn-you" className={s.input} style={{ flex: '1 1 180px', width: 'auto' }} value={you} placeholder="203.0.113.7" maxLength={15} autoComplete="off" onChange={e => { setYou(e.target.value.trim()); setDirty(true) }} />
            <button type="button" className={s.btn} disabled={!you.trim()} onClick={confirmYou}>This is me: let it through</button>
          </div>
        </fieldset>}

        {plan.needsPlacement && <fieldset className={s.place}>
          <legend className={s.lbl}>The new container</legend>
          <p className={s.note}>There is no CrowdSec container yet. Give it a fixed address on your network that nothing else uses.</p>
          <label className={s.lbl} htmlFor="csn-ip">Address with its size</label>
          <input id="csn-ip" className={s.input} value={place.ip} placeholder="10.20.0.45/24" maxLength={18} autoComplete="off" onChange={e => { setPlace(p => ({ ...p, ip: e.target.value.trim() })); setDirty(true) }} />
          <label className={s.lbl} htmlFor="csn-gw">Gateway</label>
          <input id="csn-gw" className={s.input} value={place.gateway} placeholder="10.20.0.1" maxLength={15} autoComplete="off" onChange={e => { setPlace(p => ({ ...p, gateway: e.target.value.trim() })); setDirty(true) }} />
        </fieldset>}

        <div>
          <div className={s.hd} style={{ marginBottom: 8 }}><h3 className={s.h3}>Never blocked</h3><span className={s.lbl}>let through first</span></div>
          <ul className={s.allow}>
            {plan.allow.filter(a => !(a.why === 'ticked' && extra.some(e => e.address === a.address))).map(a => <li key={`${a.why}-${a.address}`}><b>{a.address}</b><span className={a.why === 'you' ? `${s.chip} ${s.cc}` : s.chip}>{WHY_WORD[a.why] ?? a.why}</span></li>)}
            {extra.map(e => (
              <li key={`x-${e.address}`}>
                <label className={s.tick}><input type="checkbox" checked={e.on} onChange={ev => { const on = ev.target.checked; setExtra(x => x.map(y => y.address === e.address ? { ...y, on } : y)); setDirty(true) }} /><b>{e.address}</b></label>
                <span className={s.chip}>{WHY_WORD.ticked}</span>
              </li>))}
          </ul>
          <div className={s.fr} style={{ marginTop: 8 }}>
            <input aria-label="Another address to let through" className={s.input} style={{ flex: '1 1 180px', width: 'auto' }} value={typed} placeholder="another address, e.g. 203.0.113.7" maxLength={18} autoComplete="off"
              onChange={e => setTyped(e.target.value)} onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); add() } }} />
            <button type="button" className={s.btn} disabled={!typed.trim()} onClick={add}>Let it through too</button>
          </div>
        </div>

        <div>
          <h3 className={s.h3} style={{ marginBottom: 8 }}>What happens</h3>
          <ol className={s.steps}>{plan.steps.map((t, i) => <li key={i}>{t}</li>)}</ol>
          <p className={s.note} style={{ marginTop: 8 }}>If the check at the end fails, the firewall part comes off again by itself. Running it again later is safe.</p>
        </div>

        {stop && <p className={s.note} role="status">{stop}</p>}
        {asking
          ? <Ask busy={busy} yes="Install now" text={`Install CrowdSec for your network${plan.proxy ? ` and guard ${plan.proxy.name}` : ''}? The addresses above are never blocked.`} onYes={() => void install()} onNo={() => setAsking(false)} />
          : <div className={s.fr}>
              {dirty && <button type="button" className={s.btn} disabled={busy} onClick={() => void check()}>{busy ? 'Checking…' : 'Check the plan again'}</button>}
              <button type="button" className={`${s.btn} ${s.fill}`} disabled={!!stop || busy} onClick={() => setAsking(true)}>Install…</button>
            </div>}
      </div>}
      <Said msg={msg} />
    </section>
  )
}

export interface OffResult { message: string; removed: string[]; problems: string[] }

/** What "Turn off network protection" did: shown by the page, since the panel goes away with it. */
export function OffReport({ r, onDismiss }: { r: OffResult; onDismiss: () => void }) {
  return (
    <section className={s.panel} aria-label="Network protection turned off">
      <div className={s.hd}><h2 className={s.h2}>Turned off</h2><button type="button" className={`${s.btn} ${s.sm}`} onClick={onDismiss}>Done</button></div>
      <div className={s.form}>
        <p className={s.note} style={{ color: r.problems.length ? 'var(--warn-2)' : 'var(--good)' }}>{r.message}</p>
        {r.removed.length > 0 && <><span className={s.lbl}>Removed</span><ul className={s.plain}>{r.removed.map((t, i) => <li key={i}>{t}</li>)}</ul></>}
        {r.problems.map((p, i) => <Notice key={i} kind="warn">{p}</Notice>)}
      </div>
    </section>
  )
}

/** The one status panel once the network install exists. */
export function NetworkPanel({ st, admin, now, recvAt, onChanged, onOff }: { st: NetStatus; admin: boolean; now: number; recvAt: number; onChanged: () => void; onOff: (r: OffResult) => void }) {
  const [asking, setAsking] = useState<'router' | 'off' | null>(null)
  const [busy, setBusy] = useState(false)
  const [msg, setMsg] = useState<Msg>(null)
  const [keepBy, setKeepBy] = useState<string | null>(null)

  const r = st.router
  const pendingBy = keepBy ?? (routerPending(r, now) ? r.confirmBy : null)
  const left = keepLeft(pendingBy, now)
  // The countdown ran out: the router undid itself. Read the state again once.
  const expired = !!pendingBy && left === 0
  useEffect(() => { if (expired) { setKeepBy(null); setMsg({ text: routerRefusal('too_late', undefined), ok: false }); onChanged() } }, [expired, onChanged])

  const post = useCallback(async (path: string) => {
    setBusy(true); setMsg(null)
    const res = await apiJson<{ data: any }>(`${NET}/${path}`, 'POST', {}, IN_PAGE)
    setBusy(false); setAsking(null)
    return res
  }, [])
  const router = async () => {
    const res = await post('router')
    if (res.ok) { setKeepBy(res.body!.data.confirmBy); setMsg({ text: res.body!.data.message, ok: true }) } else setMsg({ text: routerRefusal(res.code, res.error), ok: false })
    onChanged()
  }
  const keep = async () => {
    const res = await post('router/keep')
    setKeepBy(null)
    setMsg(res.ok ? { text: res.body!.data.message, ok: true } : { text: routerRefusal(res.code, res.error), ok: false })
    onChanged()
  }
  const turnOff = async () => {
    const res = await post('off')
    if (res.ok) onOff({ message: res.body!.data.message, removed: res.body!.data.removed ?? [], problems: res.body!.data.problems ?? [] })
    else setMsg({ text: res.error ?? 'Nothing was turned off.', ok: false })
    onChanged()
  }

  const proxy = st.proxy
  const test = proxy?.selfTest ?? null
  const failed = test ? test.checks.filter(c => !c.ok) : []
  return (
    <section className={`${s.panel} ${s.net}`} aria-label="Network protection">
      <div className={s.hd}>
        <h2 className={s.h2}>Network protection</h2>
        <span className={`${s.badge} ${proxy?.protected ? s.good : s.warn}`}>{proxy?.protected ? 'on' : 'partly on'}</span>
      </div>
      <div className={s.netGrid}>
        <div className={s.netCell}>
          <span className={s.lbl}>CrowdSec runs in</span>
          {st.central ? <><b>Container {st.central.vmid}</b><span>on {st.central.node} · {st.central.address ?? st.central.ip}</span></> : <b>unknown</b>}
        </div>
        <div className={s.netCell}>
          <span className={s.lbl}>Protected</span>
          <ul className={s.prot}>
            <li className={proxy?.protected ? s.yes : s.no}><b>Proxy</b><span>{proxy ? `${proxy.name} · ports 80 and 443` : 'none found'}</span></li>
            <li className={st.websites.length ? s.yes : s.no}><b>Websites</b><span>{st.websites.length ? st.websites.map(w => w.name).join(', ') : 'none joined yet'}</span></li>
            <li className={r.enabled ? s.yes : s.no}><b>Router</b><span>{r.enabled ? `${r.entries} address${r.entries === 1 ? '' : 'es'} on the block list${r.lastSync ? ` · synced ${ago(r.lastSync, now)}` : ''}` : r.available ? 'not blocking there' : 'no MikroTik connected'}</span></li>
          </ul>
          {test && <p className={s.note} style={{ color: test.ok ? 'var(--good)' : 'var(--warn-2)' }}>Self-test {ago(test.at, now)}: {test.ok ? 'sites answer through the proxy and you are not blocked.' : `${failed.length} check${failed.length === 1 ? '' : 's'} failed.`}</p>}
          {test && <details className={s.det}><summary>Self-test details</summary><ul>{test.checks.map(c => <li key={c.name} className={c.ok ? s.yes : s.no}>{c.detail}</li>)}</ul></details>}
          {r.lastError && <p className={s.note} style={{ color: 'var(--warn-2)' }}>Router: {r.lastError}</p>}
        </div>
        <div className={s.netCell}>
          <span className={s.lbl}>Blocked now</span>
          <b className={s.big}>{st.blocked ? st.blocked.total.toLocaleString('en-US') : '--'}</b>
          {st.blocked && st.blocked.top.length > 0 && <ul className={s.topList}>{st.blocked.top.slice(0, 5).map(b => <li key={b.ip}><span>{b.ip}</span><em>{countdown(b.remainingSec, recvAt, now)}</em></li>)}</ul>}
          {st.blocked && st.blocked.total === 0 && <span className={s.note}>No one right now.</span>}
        </div>
      </div>
      <details className={s.det}><summary>Never blocked ({st.allow.length})</summary>
        <ul className={s.allow}>{st.allow.map(a => <li key={`${a.why}-${a.address}`}><b>{a.address}</b><span className={a.why === 'you' ? `${s.chip} ${s.cc}` : s.chip}>{WHY_WORD[a.why] ?? a.why}</span></li>)}</ul>
      </details>

      {admin && <div className={s.netActs}>
        {pendingBy && left > 0 && <div className={s.keep} role="group" aria-label="Keep the router change">
          <span className={s.keepT} aria-live="polite">{mmss(left)}</span>
          <p>The router now drops blocked addresses. Check you can still reach your sites, then keep it. If you do nothing, the router undoes it by itself.</p>
          <button type="button" className={`${s.btn} ${s.fill}`} disabled={busy} onClick={() => void keep()}>{busy ? 'Keeping…' : 'Keep it'}</button>
        </div>}
        {asking === 'router' && <Ask busy={busy} yes="Block at the router" text="Add a block list and one drop rule on your MikroTik's internet side. Your own network and your address are never on it. It undoes itself in 2 minutes unless you press Keep it." onYes={() => void router()} onNo={() => setAsking(null)} />}
        {asking === 'off' && <Ask busy={busy} danger yes="Turn it off" text="Remove the guard from your proxy, its firewall rules, the router list and rule, and the sync. The CrowdSec container stays, so you can turn it on again." onYes={() => void turnOff()} onNo={() => setAsking(null)} />}
        {!asking && !pendingBy && <div className={s.fr}>
          {r.available && !r.enabled && <button type="button" className={s.btn} onClick={() => setAsking('router')}>Block at the router too…</button>}
          <button type="button" className={`${s.btn} ${s.crit}`} onClick={() => setAsking('off')}>Turn off network protection…</button>
        </div>}
      </div>}
      <Said msg={msg} />
    </section>
  )
}
