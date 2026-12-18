// =============================================================================
//  HyperProx — Proxmox Backup Server: the backup group tiles, per datastore and namespace
//
//  Each tile is judged by the cluster's own backup jobs when a managed cluster writes here (the API's `status`):
//    scheduled       green, "Daily"/"Weekly"…; red ("stale") only once older than that job's interval;
//    unscheduled     amber "Not scheduled" (with "Add to a backup job" when one fits);
//    deleted         grey "Deleted guest — N old backups kept" (with "Delete old backups" for an admin);
//    deleted-listed  red: the guest is gone but job X still lists it, which fails that job;
//    unknown-owner   grey "Unknown owner": no such guest, but the group was not written by this cluster's storage;
//    unknown         no cluster says: red once older than the server's stale threshold, as before.
// =============================================================================

import type { ReactNode } from 'react'
import p from './pbs.module.css'

export type GroupStatus = 'unknown' | 'scheduled' | 'unscheduled' | 'deleted' | 'deleted-listed' | 'unknown-owner'
export interface Group {
  store: string; ns: string; type: string; id: string; count: number; newest: number | null; size: number | null
  verify: 'ok' | 'failed' | 'none'; failedVerifies: number; stale: boolean; ageHours: number | null
  status?: GroupStatus; cadence?: string | null; staleAfterHours?: number; jobs?: string[]; name?: string | null
}

const size = (b: number | null) => (b === null ? '—' : b >= 1024 ** 4 ? `${(b / 1024 ** 4).toFixed(2)} TiB` : b >= 1024 ** 3 ? `${(b / 1024 ** 3).toFixed(1)} GiB` : `${Math.round(b / 1024 ** 2)} MiB`)
export const age = (h: number | null) => (h === null ? 'never' : h < 1 ? 'under 1 h' : h < 48 ? `${Math.round(h)} h ago` : `${Math.round(h / 24)} d ago`)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export interface TileView {
  /** The tile's colour: ok (green), stale (red), verify (amber), unscheduled (amber), deleted (grey). */
  state: 'ok' | 'stale' | 'verify' | 'unscheduled' | 'deleted'
  /** The line under the id. */
  line: string
  /** A short word beside the id: "Daily", "Weekly", "Not scheduled", "Deleted". */
  tag: string | null
  /** 0..1, how much of its allowed age is left. */
  fresh: number
}

/** What one tile says. Pure, so the page and the tests agree. */
export function tileView(g: Group, staleHours: number): TileView {
  const limit = Math.max(1, g.staleAfterHours ?? staleHours)
  const fresh = g.ageHours === null ? 0 : Math.max(0.04, 1 - g.ageHours / limit)
  switch (g.status) {
    case 'deleted':
      return { state: 'deleted', line: `Deleted guest — ${plural(g.count, 'old backup')} kept`, tag: 'Deleted', fresh: 0 }
    case 'deleted-listed': {
      const jobs = g.jobs?.length ? g.jobs.join(', ') : 'a backup job'
      return { state: 'stale', line: `Deleted guest, still listed in job ${jobs}: that job fails`, tag: 'Deleted', fresh: 0 }
    }
    case 'unknown-owner':
      return { state: 'deleted', line: `Unknown owner — not this cluster's guest · last ${age(g.ageHours)}`, tag: 'Unknown owner', fresh: 0 }
    case 'unscheduled':
      return { state: 'unscheduled', line: `Not scheduled · last ${age(g.ageHours)}`, tag: 'Not scheduled', fresh }
    case 'scheduled':
      return { state: g.stale ? 'stale' : g.verify === 'failed' ? 'verify' : 'ok', line: `${age(g.ageHours)}${g.stale ? ' · stale' : ''}`, tag: g.cadence ?? null, fresh }
    default:
      return { state: g.stale ? 'stale' : g.verify === 'failed' ? 'verify' : 'ok', line: `${age(g.ageHours)}${g.stale ? ' · stale' : ''}`, tag: null, fresh }
  }
}

export function GroupTiles({ groups, staleHours, onOpen, actions }: { groups: Group[]; staleHours: number; onOpen?: (g: Group) => void; actions?: (g: Group) => ReactNode }) {
  const places = [...new Set(groups.map(g => `${g.store}\u0000${g.ns}`))]
  return (
    <>
      {places.map(k => {
        const [store, ns] = k.split('\u0000')
        const list = groups.filter(g => g.store === store && g.ns === ns)
        return (
          <section key={k} aria-label={`${store}${ns ? ` / ${ns}` : ''}`}>
            <h3 className={p.nsHead}>{store}{ns ? ` / ${ns}` : ' / root'} · {list.length}</h3>
            <ul className={p.groups}>
              {list.map(g => {
                const v = tileView(g, staleHours)
                const act = actions?.(g)
                return (
                  <li key={`${g.type}/${g.id}`} className={p.group} data-state={v.state}
                    title={`${g.type}/${g.id}${g.name ? ` (${g.name})` : ''}: newest ${g.newest ? new Date(g.newest * 1000).toLocaleString() : 'none'}, verify ${g.verify}${g.jobs?.length ? `, jobs ${g.jobs.join(', ')}` : ''}`}
                    {...(onOpen ? { role: 'button', tabIndex: 0, style: { cursor: 'pointer' }, onClick: () => onOpen(g), onKeyDown: (e: React.KeyboardEvent) => { if (e.target === e.currentTarget && (e.key === 'Enter' || e.key === ' ')) onOpen(g) } } : {})}>
                    <b><small>{g.type}</small>{g.id}{v.tag && <em className={p.tag}>{v.tag}</em>}</b>
                    <span className={p.age}>{v.line}</span>
                    <div className={p.fresh} aria-hidden><i style={{ width: `${Math.round(v.fresh * 100)}%` }} /></div>
                    <span className={p.meta}><span>{plural(g.count, 'snap')}</span><span>{size(g.size)}</span></span>
                    <span className={p.meta}><span>verify</span><span style={{ color: g.verify === 'failed' ? 'var(--crit)' : g.verify === 'ok' ? 'var(--good)' : undefined }}>{g.verify === 'none' ? 'not yet' : g.verify}</span></span>
                    {act && <div className={p.tileActs} onClick={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>{act}</div>}
                  </li>
                )
              })}
            </ul>
          </section>
        )
      })}
    </>
  )
}
