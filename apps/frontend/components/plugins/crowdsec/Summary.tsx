'use client'

// The strip across the top: one row, one number that matters most (attacks in 24 h, with its hour-by-hour shape), then four quiet facts.

import s from './crowdsec.module.css'
import { ago, compact, realSites, type Overview } from './logic'

export function Summary({ o, now }: { o: Overview; now: number }) {
  const max = Math.max(1, ...o.hourly)
  // Sites protected counts real websites only: "unknown host" and "Unnamed site" hold alerts that named no website.
  const real = realSites(o.domains)
  const blocking = real.filter(d => d.layers.some(l => l.kind === 'proxy') || o.sites.some(x => x.status === 'protected' && d.layers.some(l => l.machine === x.machine))).length
  const watching = real.length - blocking
  const top = o.scenarios[0]
  const last = o.feed[0]
  return (
    <section className={`${s.panel} ${s.strip}`} aria-label="Summary">
      <div className={`${s.cell} ${s.lead}`}>
        <span className={s.lbl}>Attacks · 24 h</span>
        <div className={s.leadRow}>
          <b>{compact(o.totals.attacks24h)}</b>
          <div className={s.spark} role="img" aria-label={`Attacks per hour, ${o.hourly.reduce((a, b) => a + b, 0)} in all`}>{o.hourly.map((v, i) => <i key={i} style={{ height: `${Math.max(v ? 10 : 3, (v / max) * 100)}%`, opacity: v ? 0.9 : 0.25 }} />)}</div>
        </div>
        <i>from {compact(o.totals.attackers24h)} address{o.totals.attackers24h === 1 ? '' : 'es'}</i>
      </div>
      <div className={s.cell}><span className={s.lbl}>Banned now</span><b>{compact(o.totals.blocksNow)}</b><i>addresses</i></div>
      <div className={s.cell}><span className={s.lbl}>Sites protected</span><b>{compact(real.length)}</b><i>{watching > 0 ? `${blocking} blocking · ${watching} watching` : 'all blocking'}</i></div>
      <div className={`${s.cell} ${s.wide}`}><span className={s.lbl}>Top attack</span><b className={s.word} title={top?.label}>{top ? top.label : 'None'}</b><i>{top ? `${compact(top.count)} of ${compact(o.scenarios.reduce((a, c) => a + c.count, 0))} recent` : 'nothing caught'}</i></div>
      <div className={s.cell}><span className={s.lbl}>Last attack</span><b className={s.when2}>{last ? ago(last.at, now) : '--'}</b><i>{last?.host || (last ? 'unknown host' : 'all quiet')}</i></div>
    </section>
  )
}
