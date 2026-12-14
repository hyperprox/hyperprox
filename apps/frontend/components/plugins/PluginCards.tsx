'use client'

// =============================================================================
//  Live plug-in readings, as cards
//
//  One component, used on both the Dashboard and the Monitoring overview — the
//  markup was copied into the second place once and would have been copied into
//  every place after that.
//
//  It fetches its own data on the same thirty-second cadence as the Prometheus
//  scrape, so a card and its graph never disagree about what is happening.
// =============================================================================

import Link from 'next/link'
import { alpha } from '@/lib/theme'
import { Icon, Panel, PluginStrip, PluginTile, styles as vs } from '@/components/visual/kit'
import { PLUGIN_ICON } from './visual/plugin-kit'
import { pluginBadge, pluginKind } from '@/lib/plugin-status'
import { usePluginReadings, type PluginReadingCard } from '@/lib/plugin-readings'

type Card = PluginReadingCard

const TONE = { good: 'var(--good)', warn: 'var(--warn)', bad: 'var(--crit)' } as const

/**
 * `variant="strip"` is the dashboard's compact form: a panel of small tiles, each a name, a health dot and the
 * headline, linking to the plug-in's page. The default is the full cards with their rows.
 */
export function PluginCards({ heading = 'Plug-ins', rowLimit = 4, variant = 'cards' }: { heading?: string; rowLimit?: number; variant?: 'cards' | 'strip' }) {
  const { cards: all, stale } = usePluginReadings()
  // Only plug-ins that are set up: an unconfigured one is a normal state, not something to occupy space.
  const cards = (all ?? []).filter(c => !c.off)

  if (!cards.length) return null

  if (variant === 'strip') {
    return (
      <Panel title={heading || 'Plug-ins'} sub={stale ? 'could not refresh: showing the last reading' : undefined} href="/plugins" linkLabel="All">
        <PluginStrip label="Plug-in health">
          {cards.map(p => (
            <PluginTile key={p.id} name={p.name} icon={PLUGIN_ICON[p.id] ?? 'plugin'} href={p.hasDetail ? `/plugins/${p.id}` : undefined}
              health={pluginKind(p) === 'not-set-up' ? 'unknown' : p.error ? 'bad' : p.tone ?? 'good'} sub={pluginKind(p) === 'not-set-up' ? 'not set up' : p.error ? <span title={p.error}>unreachable</span> : p.headline} />
          ))}
        </PluginStrip>
      </Panel>
    )
  }

  return (
    <section>
      <h2 className="mb-4 font-display text-[20px] font-semibold" style={{ color: 'var(--text-bright)' }}>
        {heading}
        {stale && <small className="ml-3 text-sm font-normal" style={{ color: 'var(--warn-2)' }}>could not refresh: showing the last reading</small>}
      </h2>

      <div className="grid gap-4" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 300px), 1fr))' }}>
        {cards.map(p => {
          const notSetUp = pluginKind(p) === 'not-set-up'
          const tone = notSetUp ? 'var(--text-muted)' : p.error ? TONE.bad : TONE[p.tone ?? 'good']
          const body = (
            <>
              <div className="mb-3 flex items-center justify-between">
                <div className="flex min-w-0 items-center gap-2">
                  <span style={{ color: 'var(--accent)', display: 'flex' }}>
                    {PLUGIN_ICON[p.id] ? <Icon name={PLUGIN_ICON[p.id]} size={18} /> : <span className="text-sm">{p.icon}</span>}
                  </span>
                  <span className="truncate font-display text-[20px] font-semibold uppercase" style={{ color: 'var(--text-bright)', letterSpacing: '0.06em' }}>
                    {p.name}
                  </span>
                </div>
                <span className="flex items-center gap-1.5 rounded px-1.5 py-0.5 font-mono text-[10px] tracking-wider"
                  style={{ color: tone, border: `1px solid ${alpha(tone, 19)}` }}>
                  <i className={vs.hdot} data-tone={notSetUp ? 'unknown' : p.error ? 'bad' : p.tone ?? 'good'} aria-hidden />
                  {pluginBadge(p)}
                </span>
              </div>

              {p.error ? (
                <p className="text-sm leading-relaxed" style={{ color: 'var(--text-soft)' }}>{p.error}</p>
              ) : (
                <>
                  <div className="mb-3 flex items-center gap-2">
                    <span className="h-1.5 w-1.5 rounded-full"
                      style={{ background: tone, boxShadow: `0 0 6px ${tone}` }} />
                    <span className="text-[15px] font-semibold" style={{ color: 'var(--text-bright)' }}>
                      {p.headline}
                    </span>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {(p.rows ?? []).slice(0, rowLimit).map((r, i) => (
                      // A value can be long (a Plex session is title · mode · progress): it truncates with
                      // an ellipsis and shows in full on hover, instead of running out of the card.
                      <div key={i} className="flex min-w-0 justify-between gap-3 font-mono text-xs" title={r.label ? `${r.label}: ${r.value}` : r.value}>
                        {r.label && <span className="shrink-0 truncate" style={{ color: 'var(--text-dim)', maxWidth: '45%' }}>{r.label}</span>}
                        <span className={`min-w-0 truncate tabular-nums ${r.label ? 'text-right' : ''}`}
                          style={{ color: r.tone ? TONE[r.tone] : 'var(--text-soft)' }}>{r.value}</span>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )

          return p.hasDetail
            ? <Link key={p.id} href={`/plugins/${p.id}`} className={`${vs.card} transition-colors`}>{body}</Link>
            : <div key={p.id} className={vs.card}>{body}</div>
        })}
      </div>
    </section>
  )
}
