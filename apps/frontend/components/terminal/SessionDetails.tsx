'use client'

// The details pane: what a session is, before you connect to it. Folder and tags save as you leave the field; there
// is no separate Save step to forget.

import { useEffect, useState, type ReactNode } from 'react'
import { parseTags, type SessionMeta } from '@/lib/deck/meta'
import type { DeckAction, DeckEntry } from '@/lib/deck/sources'
import { StatusDot } from './SessionTree'

// The same list as the server's (apps/api/src/lib/terminal-charset-tables.ts), in PuTTY's order.
const CHARSETS = ['UTF-8', 'ISO-8859-1', 'ISO-8859-2', 'ISO-8859-3', 'ISO-8859-4', 'ISO-8859-5', 'ISO-8859-6', 'ISO-8859-7', 'ISO-8859-8', 'ISO-8859-9', 'ISO-8859-10', 'ISO-8859-11', 'ISO-8859-13', 'ISO-8859-14', 'ISO-8859-15', 'ISO-8859-16', 'KOI8-U', 'KOI8-R', 'HP-ROMAN8', 'DEC-MCS', 'Win1250', 'Win1251', 'Win1252', 'Win1253', 'Win1254', 'Win1255', 'Win1256', 'Win1257', 'Win1258', 'CP437', 'CP850', 'CP866']
import { styles } from '@/components/visual/kit'

const ACCENT = 'var(--accent)'
const ACTION_LABEL: Record<DeckAction, string> = { terminal: 'Open terminal', files: 'Browse files', desktop: 'Open desktop' }
const TYPE_LABEL: Record<DeckEntry['kind'], string> = { node: 'Proxmox node', lxc: 'Container', qemu: 'Virtual machine', manual: 'Added by hand', device: 'Device' }

export interface HostSettings {
  username?: string; port?: number; keyFrom?: string; jump?: string; startup?: string
  /** Files sent with hpx-open: 'always' opens what the Deck can show without asking. */
  fileOffers?: 'ask' | 'always'
  /** Sent files the Deck cannot show: 'download' saves them without asking (executables still warn). */
  unknownFiles?: 'ask' | 'download'
  /** Biggest file, in MB, parsed in the browser. */
  viewMaxMB?: number
  /** PuTTY's remote character set. */
  charset?: string
  [k: string]: unknown
}

export function SessionDetails({
  entry, sourceLabel, meta, isOpen, folders, settings, canEditSettings, others, onSaveSettings, onAction, phoneCard, onFolder, onTags, onToggleFavourite, onRemove, onClose,
}: {
  entry: DeckEntry
  sourceLabel: string
  meta: SessionMeta
  isOpen: boolean
  folders: string[]
  /** This host's connection settings, once read. */
  settings: HostSettings | null
  canEditSettings: boolean
  /** Other hosts that can be a jump host or lend a key. */
  others: DeckEntry[]
  /** Resolves to an error message, or null when saved. */
  onSaveSettings: (id: string, s: HostSettings) => Promise<string | null>
  onAction: (e: DeckEntry, a: DeckAction) => void
  /** On a phone: the SSH-app hand-off and Files, in place of the actions (there is no terminal on a phone). */
  phoneCard?: ReactNode
  onFolder: (id: string, folder: string) => void
  onTags: (id: string, tags: string[]) => void
  onToggleFavourite: (e: DeckEntry) => void
  onRemove?: (e: DeckEntry) => void
  onClose: () => void
}) {
  const [folder, setFolderText] = useState(meta.folders[entry.id] ?? '')
  const [tags, setTagsText] = useState((meta.tags[entry.id] ?? []).join(', '))
  useEffect(() => { setFolderText(meta.folders[entry.id] ?? ''); setTagsText((meta.tags[entry.id] ?? []).join(', ')) }, [entry.id, meta.folders, meta.tags])
  const fav = meta.favourites.includes(entry.id)
  const inputCls = 'w-full rounded border bg-transparent px-2.5 py-1.5 font-mono text-[12.5px] outline-none transition-colors focus:border-[var(--accent)]'
  const rows: Array<[string, string]> = [
    ['Type', TYPE_LABEL[entry.kind]],
    ['Source', sourceLabel],
    ['Where', entry.group],
    ['Address', entry.address ? `${entry.address}:${entry.port}` : 'not known yet'],
    ['Login', entry.needsSetup ? 'not saved: you will be asked' : 'saved in the vault'],
  ]

  return (
    <div className="absolute inset-0 z-10 overflow-y-auto" style={{ background: 'var(--ground)' }}>
      <div className="mx-auto max-w-2xl px-4 py-6 sm:px-8 sm:py-10">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2"><StatusDot status={entry.status} open={isOpen} />
              <span className="font-mono text-[11px] uppercase" style={{ color: 'var(--text-dim)', letterSpacing: '.08em' }}>{entry.status}{isOpen ? ' · open in a tab' : ''}</span>
            </div>
            <h1 className="mt-1 break-words font-display text-[30px] font-bold leading-tight" style={{ color: 'var(--text-bright)' }}>{entry.name}</h1>
            {entry.subtitle && <p className="font-mono text-[12px]" style={{ color: 'var(--text-dimmer)' }}>{entry.subtitle}</p>}
          </div>
          <button onClick={() => onToggleFavourite(entry)} aria-pressed={fav} title={fav ? 'Remove from favourites' : 'Add to favourites'}
            className={`${styles.btn}`} style={fav ? { color: 'var(--warn)' } : undefined}>{fav ? '★ Favourite' : '☆ Favourite'}</button>
          <button onClick={onClose} aria-label="Close details" title="Close (Esc)" className={styles.btn}>×</button>
        </div>

        {phoneCard ?? (
        <div className="mt-5 flex flex-wrap gap-2">
            {entry.actions.map((a, i) => (
              <button key={a} autoFocus={i === 0} onClick={() => onAction(entry, a)} className={`${styles.btn} ${i === 0 ? styles.btnPri : ''}`}>
                {ACTION_LABEL[a]}
              </button>
            ))}
          </div>
        )}

        <dl className="mt-7 grid grid-cols-[110px_minmax(0,1fr)] gap-y-2 text-[13.5px]">
          {rows.map(([k, v]) => (
            <div key={k} className="contents"><dt style={{ color: 'var(--text-dim)' }}>{k}</dt><dd className="break-words font-mono text-[12.5px]" style={{ color: 'var(--text)' }}>{v}</dd></div>
          ))}
        </dl>

        <div className="mt-7 grid gap-4 sm:grid-cols-2">
          <label className="block">
            <span className="mb-1 block font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-muted)' }}>Folder</span>
            <input list="deck-folders" value={folder} onChange={e => setFolderText(e.target.value)} placeholder="No folder"
              onBlur={() => folder.trim() !== (meta.folders[entry.id] ?? '') && onFolder(entry.id, folder)}
              onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()}
              className={inputCls} style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} maxLength={40} />
            <datalist id="deck-folders">{folders.map(f => <option key={f} value={f} />)}</datalist>
          </label>
          <label className="block">
            <span className="mb-1 block font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-muted)' }}>Tags</span>
            <input value={tags} onChange={e => setTagsText(e.target.value)} placeholder="prod, database"
              onBlur={() => { const t = parseTags(tags); if (t.join(',') !== (meta.tags[entry.id] ?? []).join(',')) onTags(entry.id, t) }}
              onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()}
              className={inputCls} style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }} />
          </label>
        </div>
        <p className="mt-2 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>Folder and tags save when you leave the field. They only organise the list; nothing changes on the host.</p>

        <h2 className="mt-9 font-display text-[12px] font-semibold uppercase" style={{ letterSpacing: '.14em', color: 'var(--text-muted)' }}>Connection settings</h2>
        <ConnectionSettings key={entry.id} entry={entry} settings={settings} canEdit={canEditSettings} others={others} onSave={onSaveSettings} />

        {onRemove && (
          <div className="mt-8 border-t pt-4" style={{ borderColor: 'var(--border)' }}>
            <button onClick={() => onRemove(entry)} className={styles.btn} style={{ color: 'var(--crit)' }}>Remove from the list…</button>
          </div>
        )}
      </div>
    </div>
  )
}

function ConnectionSettings({ entry, settings, canEdit, others, onSave }: {
  entry: DeckEntry; settings: HostSettings | null; canEdit: boolean; others: DeckEntry[]; onSave: (id: string, s: HostSettings) => Promise<string | null>
}) {
  const [draft, setDraft] = useState<{ username: string; port: string; keyFrom: string; jump: string; startup: string }>({ username: '', port: '', keyFrom: '', jump: '', startup: '' })
  const [state, setState] = useState<{ kind: 'idle' | 'saving' | 'saved' | 'error'; text?: string }>({ kind: 'idle' })
  useEffect(() => {
    setDraft({ username: settings?.username ?? '', port: settings?.port ? String(settings.port) : '', keyFrom: settings?.keyFrom ?? '', jump: settings?.jump ?? '', startup: settings?.startup ?? '' })
  }, [settings])
  if (!settings) return <p className="mt-2 text-[12.5px]" style={{ color: 'var(--text-dimmer)' }}>Reading settings…</p>

  const commit = async (next = draft, extra: Partial<HostSettings> = {}) => {
    // Settings this form does not edit field by field (files sent to the screen, terminal options) are kept as they are.
    const { username: _u, port: _p, keyFrom: _k, jump: _j, startup: _s, ...rest } = settings
    const body: HostSettings = {
      ...rest, ...extra,
      ...(next.username.trim() ? { username: next.username.trim() } : {}), ...(next.port.trim() ? { port: Number(next.port) } : {}),
      ...(next.keyFrom ? { keyFrom: next.keyFrom } : {}), ...(next.jump ? { jump: next.jump } : {}), ...(next.startup.trim() ? { startup: next.startup.trim() } : {}),
    }
    if (JSON.stringify(body) === JSON.stringify(settings)) return
    setState({ kind: 'saving' })
    const err = await onSave(entry.id, body)
    setState(err ? { kind: 'error', text: err } : { kind: 'saved' })
  }
  const input = 'w-full rounded border bg-transparent px-2.5 py-1.5 font-mono text-[12.5px] outline-none transition-colors focus:border-[var(--accent)] disabled:opacity-60'
  const st = { borderColor: 'var(--border-strong)', color: 'var(--text)' } as const
  const lab = 'mb-1 block text-[12.5px]'
  return (
    <div className="mt-3">
      {!canEdit && <p className="mb-3 text-[12.5px]" style={{ color: 'var(--text-dimmer)' }}>An admin sets these, because they decide where and how the saved login is used.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>User</span>
          <input disabled={!canEdit} value={draft.username} onChange={e => setDraft({ ...draft, username: e.target.value })} onBlur={() => commit()} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} placeholder="As saved with the login" className={input} style={st} /></label>
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Port</span>
          <input disabled={!canEdit} inputMode="numeric" value={draft.port} onChange={e => setDraft({ ...draft, port: e.target.value.replace(/\D/g, '').slice(0, 5) })} onBlur={() => commit()} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} placeholder="22" className={input} style={st} /></label>
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Use the key saved for</span>
          <select disabled={!canEdit} value={draft.keyFrom} onChange={e => { const n = { ...draft, keyFrom: e.target.value }; setDraft(n); void commit(n) }} className={input} style={st}>
            <option value="" style={{ background: 'var(--surface)' }}>This host's own login</option>
            {others.map(o => <option key={o.id} value={o.id} style={{ background: 'var(--surface)' }}>{o.name}</option>)}
          </select></label>
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Go through jump host</span>
          <select disabled={!canEdit} value={draft.jump} onChange={e => { const n = { ...draft, jump: e.target.value }; setDraft(n); void commit(n) }} className={input} style={st}>
            <option value="" style={{ background: 'var(--surface)' }}>Connect directly</option>
            {others.map(o => <option key={o.id} value={o.id} style={{ background: 'var(--surface)' }}>{o.name}</option>)}
          </select></label>
      </div>
      <label className="mt-4 block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Run when a new shell opens</span>
        <input disabled={!canEdit} value={draft.startup} onChange={e => setDraft({ ...draft, startup: e.target.value })} onBlur={() => commit()} onKeyDown={e => e.key === 'Enter' && e.currentTarget.blur()} placeholder="cd /srv/app && ls" spellCheck={false} maxLength={500} className={input} style={st} /></label>
      <label className="mt-4 block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Remote character set</span>
        <select aria-label="Remote character set" disabled={!canEdit} value={settings.charset ?? 'UTF-8'} onChange={e => void commit(draft, { charset: e.target.value === 'UTF-8' ? undefined : e.target.value })} className={input} style={st}>
          {CHARSETS.map(c => <option key={c} value={c} style={{ background: 'var(--surface)' }}>{c === 'UTF-8' ? 'UTF-8 (default)' : c}</option>)}
        </select>
        <span className="mt-1 block text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>For older hosts and devices that do not speak UTF-8. Applies to new connections.</span></label>
      <h4 className="mt-5 text-[12.5px] font-semibold" style={{ color: 'var(--text-soft)' }}>Files this host sends to your screen</h4>
      <div className="mt-2 grid gap-4 sm:grid-cols-3">
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Files the Deck can show</span>
          <select aria-label="Files the Deck can show" disabled={!canEdit} value={settings.fileOffers ?? 'ask'} onChange={e => void commit(draft, { fileOffers: e.target.value === 'always' ? 'always' : undefined })} className={input} style={st}>
            <option value="ask" style={{ background: 'var(--surface)' }}>Ask each time</option>
            <option value="always" style={{ background: 'var(--surface)' }}>Always open</option>
          </select></label>
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Other types</span>
          <select aria-label="Other types" disabled={!canEdit} value={settings.unknownFiles ?? 'ask'} onChange={e => void commit(draft, { unknownFiles: e.target.value === 'download' ? 'download' : undefined })} className={input} style={st}>
            <option value="ask" style={{ background: 'var(--surface)' }}>Ask each time</option>
            <option value="download" style={{ background: 'var(--surface)' }}>Always download</option>
          </select></label>
        <label className="block"><span className={lab} style={{ color: 'var(--text-dim)' }}>Open in the browser up to (MB)</span>
          <input aria-label="Open in the browser up to (MB)" disabled={!canEdit} inputMode="numeric" defaultValue={settings.viewMaxMB ?? 50} key={settings.viewMaxMB ?? 50}
            onBlur={e => { const n = Number(e.target.value); if (Number.isInteger(n) && n >= 1 && n <= 1024) void commit(draft, { viewMaxMB: n === 50 ? undefined : n }) }} className={input} style={st} /></label>
      </div>
      <p className="mt-1 text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>Programs and scripts (.exe, .msi, .bat, .ps1, .js, macro Office files, disk images) are never opened or downloaded without a warning.</p>
      <p className="mt-2 min-h-[1.25rem] text-[12px]" role="status" style={{ color: state.kind === 'error' ? 'var(--crit)' : 'var(--text-dimmer)' }}>
        {state.kind === 'saving' ? 'Saving…' : state.kind === 'saved' ? 'Saved. It applies the next time this host connects.' : state.kind === 'error' ? state.text : 'Saved when you leave a field. The login itself stays in the vault.'}
      </p>
    </div>
  )
}
