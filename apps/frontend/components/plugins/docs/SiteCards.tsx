'use client'

// =============================================================================
//  HyperProx — the Docs page: one card per docs site
//
//  A build ring (pages, and whether the last build worked), a link-health ring, a strip of screenshot freshness, then what
//  needs a look: the failed build's error, broken links, pages whose screenshots are older than the current release.
//  Rebuild and Re-take screenshots are admin acts (the server asks first and audits them); Open site and Open in GitLab
//  ask too, then open the address the server hands back.
// =============================================================================

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import s from './docs.module.css'
import { TONE_WORD, ago, capped, linkHealth, pageWord, seconds, shotCounts, sourceWord, stripWidths, type DocsSite } from './logic'

const API = '/api/plugins/docs'
const RING = 2 * Math.PI * 48

function Ring({ value, caption, label, tone }: { value: string; caption: string; label: string; tone: 'good' | 'warn' | 'bad'; }) {
  return (
    <svg className={s.ring} data-tone={tone} viewBox="0 0 120 120" role="img" aria-label={label}>
      <circle className={s.pulse} cx="60" cy="60" r="48" />
      <circle className={s.track} cx="60" cy="60" r="48" />
      <circle className={s.arc} cx="60" cy="60" r="48" strokeDasharray={`${tone === 'bad' ? RING * 0.25 : RING} ${RING}`} />
      <text className={s.num} x="60" y="66">{value}</text>
      <text className={s.cap} x="60" y="84">{caption}</text>
    </svg>
  )
}

function LinkRing({ site }: { site: DocsSite }) {
  const pct = linkHealth(site.links)
  const arc = (RING * pct) / 100
  const tone = site.links.brokenCount ? 'warn' : 'good'
  return (
    <svg className={s.ring} data-tone={tone} viewBox="0 0 120 120" role="img" aria-label={`${site.links.brokenCount} broken of ${site.links.checked} internal links`}>
      <circle className={s.track} cx="60" cy="60" r="48" />
      <circle className={s.arc} cx="60" cy="60" r="48" strokeDasharray={`${arc} ${RING}`} />
      <text className={s.num} x="60" y="66">{site.links.brokenCount}</text>
      <text className={s.cap} x="60" y="84">broken links</text>
    </svg>
  )
}

export function SiteCards({ sites, now, admin, onChanged }: { sites: DocsSite[]; now: number; admin: boolean; onChanged: () => void }) {
  const [busy, setBusy] = useState<string | null>(null)
  const [msgs, setMsgs] = useState<Record<string, { text: string; ok: boolean }>>({})
  const say = (id: string, text: string, ok: boolean) => setMsgs(m => ({ ...m, [id]: { text, ok } }))

  const open = async (site: DocsSite, target: 'site' | 'gitlab') => {
    setBusy(`${site.id}:${target}`)
    const r = await apiJson<{ data: { url: string } }>(`${API}/open`, 'POST', { site: site.id, target })
    setBusy(null)
    if (!r.ok) { if (r.error) say(site.id, r.error, false); return }
    const w = window.open(r.body!.data.url, '_blank', 'noopener,noreferrer')
    say(site.id, w ? `Opened ${r.body!.data.url}` : `Your browser blocked the new tab. Open ${r.body!.data.url} yourself.`, !!w)
  }
  const act = async (site: DocsSite, kind: 'rebuild' | 'shots', page?: string) => {
    setBusy(`${site.id}:${kind}${page ?? ''}`)
    const r = await apiJson<{ data: { message: string } }>(`${API}/${kind}`, 'POST', { site: site.id, ...(page ? { page } : {}) })
    setBusy(null)
    if (r.ok) say(site.id, r.body!.data.message, true); else say(site.id, r.error ?? 'Nothing was changed.', false)
    onChanged()
  }

  return (
    <ul className={s.sites} aria-label="Docs sites">
      {sites.map(site => {
        const c = shotCounts(site.shots), w = stripWidths(c)
        const links = capped(site.links.broken, 6)
        const stale = capped(site.shots.stalePages, 6)
        const msg = msgs[site.id]
        const canShots = site.reachable && admin
        return (
          <li key={site.id} className={`${s.panel} ${s.site}`} data-tone={site.tone}>
            <div className={s.siteTop}>
              <div style={{ minWidth: 0 }}>
                <h3 className={s.siteName}>{site.name}</h3>
                <p className={s.siteSub}>{sourceWord(site)} · {site.guest}</p>
              </div>
              <span className={`${s.badge} ${s[site.tone]}`}>{TONE_WORD[site.tone]}</span>
            </div>

            {!site.reachable ? <p className={s.note}>{site.error}</p> : <>
              <div className={s.rings}>
                <div className={s.ringBox}>
                  <Ring value={pageWord(site)} caption="pages" tone={site.build.state === 'failed' ? 'bad' : 'good'} label={`${pageWord(site)} pages, last build ${site.build.state === 'ok' ? 'worked' : site.build.state === 'failed' ? 'failed' : 'not recorded'}`} />
                  <span className={s.lbl}>{site.build.state === 'ok' ? 'last build worked' : site.build.state === 'failed' ? 'last build failed' : 'no build yet'}</span>
                </div>
                <div className={s.ringBox}>
                  <LinkRing site={site} />
                  <span className={s.lbl}>of {site.links.checked} internal links</span>
                </div>
              </div>

              <div className={s.facts}>
                <div className={s.fact}><span>Last build</span><b>{ago(site.build.at, now)}</b></div>
                <div className={s.fact}><span>Build took</span><b>{seconds(site.build.seconds)}</b></div>
                <div className={s.fact}><span>Search index</span><b>{site.search ? `${ago(site.search.builtAt, now)} · ${site.search.pages} pages` : 'none'}</b></div>
                <div className={s.fact}><span>Release</span><b>{site.release ? site.release.version : 'not set'}</b></div>
              </div>

              <div className={s.group}>
                <span className={s.lbl}>Screenshots against the current release</span>
                <div className={s.strip} role="img" aria-label={`${c.fresh} up to date, ${c.stale} old, ${c.missing} missing`}>
                  <i className={s.f} style={{ width: `${w.fresh}%` }} /><i className={s.s} style={{ width: `${w.stale}%` }} /><i className={s.m} style={{ width: `${w.missing}%` }} />
                </div>
                <div className={s.legend}>
                  <span><i className={`${s.dot} ${s.f}`} />{c.fresh} up to date</span><span><i className={`${s.dot} ${s.s}`} />{c.stale} old</span><span><i className={`${s.dot} ${s.m}`} />{c.missing} missing</span>
                </div>
              </div>
            </>}

            {site.reachable && site.build.state === 'failed' && (
              <div className={s.group}>
                <span className={s.lbl}>The last build</span>
                <ul className={s.problems}><li className={`${s.problem} ${s.bad}`}><span><b>Failed.</b> {(site.build.error ?? 'No reason was recorded').trim().replace(/[.\s]+$/, '')}. The earlier site is still being served.</span></li></ul>
              </div>
            )}

            {links.shown.length > 0 && (
              <div className={s.group}>
                <span className={s.lbl}>Broken internal links</span>
                <ul className={s.problems}>{links.shown.map((l, i) => <li key={i} className={s.problem}><span><b>{l.page}</b> links to {l.href}</span></li>)}</ul>
                {links.more > 0 && <span className={s.more}>and {links.more} more</span>}
              </div>
            )}

            {stale.shown.length > 0 && (
              <div className={s.group}>
                <span className={s.lbl}>Pages with old screenshots</span>
                <ul className={s.problems}>{stale.shown.map(p => (
                  <li key={p.slug} className={s.problem}>
                    <span><b>{p.title || p.slug}</b> {p.shots.filter(r => r.state !== 'fresh').map(r => `${r.id} ${r.state === 'missing' ? 'is missing' : 'is old'}`).join(', ')}</span>
                    {canShots && <button type="button" className={`${s.btn} ${s.sm}`} disabled={busy !== null} onClick={() => void act(site, 'shots', p.slug)}>{busy === `${site.id}:shots${p.slug}` ? 'Taking…' : 'Re-take'}</button>}
                  </li>))}
                </ul>
                {stale.more > 0 && <span className={s.more}>and {stale.more} more pages</span>}
              </div>
            )}

            {site.shots.problems.length > 0 && (
              <div className={s.group}>
                <span className={s.lbl}>Screenshot lists that cannot be used</span>
                <ul className={s.problems}>{capped(site.shots.problems, 4).shown.map((p, i) => <li key={i} className={`${s.problem} ${s.bad}`}><span><b>{p.page}</b> {p.problem}</span></li>)}</ul>
              </div>
            )}

            <div className={s.fr}>
              {admin && <button type="button" className={`${s.btn} ${s.fill}`} disabled={busy !== null || !site.reachable} onClick={() => void act(site, 'rebuild')}>{busy === `${site.id}:rebuild` ? 'Building…' : 'Rebuild'}</button>}
              {canShots && <button type="button" className={s.btn} disabled={busy !== null} onClick={() => void act(site, 'shots')}>{busy === `${site.id}:shots` ? 'Taking pictures…' : 'Re-take screenshots'}</button>}
              <button type="button" className={s.btn} disabled={busy !== null || !site.url} onClick={() => void open(site, 'site')}>Open site</button>
              {site.git && <button type="button" className={s.btn} disabled={busy !== null || !site.git.webUrl} onClick={() => void open(site, 'gitlab')}>Open in GitLab</button>}
            </div>
            {msg && <p role="status" className={s.msg} style={{ color: msg.ok ? 'var(--good)' : 'var(--warn-2)' }}>{msg.text}</p>}
          </li>
        )
      })}
    </ul>
  )
}
