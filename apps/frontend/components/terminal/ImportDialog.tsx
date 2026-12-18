'use client'

// =============================================================================
//  HyperProx — Deck import from PuTTY and Solar-PuTTY
//
//  Sessions: a PuTTY .reg export or a Solar-PuTTY .dat / .json export is sent to the server, which parses it and
//  answers with a preview; the ticked sessions are imported as saved hosts, in their folders. Passwords are never
//  imported. Keys: .ppk files are converted on the server and kept in the vault as a host's saved login. The browser
//  only reads each file to base64 for the upload; passphrases are cleared from state as soon as they are sent.
// =============================================================================

import { useMemo, useRef, useState } from 'react'
import { apiJson } from '@/lib/api'
import { styles } from '@/components/visual/kit'
import {
  defaultTicks, hostLabel, hostsForKeyFile, importErrorText, textToBase64, toBase64,
  type ImportSession, type ImportedSession, type KeyPreview,
} from '@/lib/deck/import'

const PANEL = { background: 'linear-gradient(135deg, var(--surface), var(--surface-hi))', borderColor: 'var(--border-strong)', boxShadow: 'var(--shadow), 0 0 40px -18px var(--accent)' }
const FIELD = { background: 'var(--ground-deep)', borderColor: 'var(--border-strong)', color: 'var(--text-bright)' }
const MUTED = { color: 'var(--text-muted)' }
const ERR = { color: 'var(--crit-soft, var(--crit))', overflowWrap: 'anywhere' as const }
const BASE = '/api/terminal/import'

export interface ImportHost { id: string; name: string }

const readFile = async (f: File) => toBase64(new Uint8Array(await f.arrayBuffer()))

function Tab({ on, onClick, children }: { on: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button role="tab" aria-selected={on} onClick={onClick}
      className="border-b-2 px-3 py-1.5 font-display text-[12px] font-semibold uppercase transition-colors"
      style={{ letterSpacing: '.12em', borderColor: on ? 'var(--accent)' : 'transparent', color: on ? 'var(--accent)' : 'var(--text-muted)' }}>
      {children}
    </button>
  )
}

export function ImportDialog({ hosts, onImported, onClose }: {
  hosts: ImportHost[]
  /** Called after an import changed something, so the page reloads its hosts and folders. */
  onImported: (message: string) => void | Promise<void>
  onClose: () => void
}) {
  const [tab, setTab] = useState<'sessions' | 'keys'>('sessions')
  const [busy, setBusy] = useState(false)

  // -- Sessions --------------------------------------------------------------
  const [file, setFile] = useState<{ name: string; content: string } | null>(null)
  const [pasting, setPasting] = useState(false)
  const [pasted, setPasted] = useState('')
  const [password, setPassword] = useState('')
  const [askPassword, setAskPassword] = useState(false)
  const [sErr, setSErr] = useState<string | null>(null)
  const [preview, setPreview] = useState<{ format: string; sessions: ImportSession[]; skipped: { name: string; reason: string }[]; notes: string[] } | null>(null)
  const [ticked, setTicked] = useState<Set<string>>(new Set())
  const [result, setResult] = useState<{ imported: ImportedSession[]; skipped: { key: string; reason: string }[] } | null>(null)

  const body = (f = file) => ({ fileName: f?.name, content: f?.content, ...(password ? { password } : {}) })

  const runPreview = async (f = file) => {
    if (!f) return
    setBusy(true); setSErr(null); setPreview(null); setResult(null)
    const r = await apiJson(`${BASE}/sessions/preview`, 'POST', body(f))
    setBusy(false)
    if (r.ok) {
      const d = r.body.data
      setPreview(d); setTicked(defaultTicks(d.sessions))
      return
    }
    if (r.code === 'password-required' || r.code === 'wrong-password') setAskPassword(true)
    setSErr(importErrorText(r.code, r.error ?? 'That file could not be read.'))
  }

  const pickFile = async (f: File | undefined) => {
    if (!f) return
    const next = { name: f.name, content: await readFile(f) }
    setFile(next); setPassword(''); setAskPassword(/\.dat$/i.test(f.name))
    if (!/\.dat$/i.test(f.name)) await runPreview(next)
    else { setPreview(null); setSErr(null); setResult(null) }
  }

  const readPasted = async () => {
    const text = pasted.trim()
    if (!text) return
    const name = text.startsWith('Windows Registry Editor') || text.startsWith('REGEDIT') ? 'pasted.reg' : text.startsWith('{') ? 'pasted.json' : 'pasted.dat'
    const next = { name, content: textToBase64(text) }
    setFile(next); setAskPassword(name === 'pasted.dat')
    if (name !== 'pasted.dat') await runPreview(next)
  }

  const toggle = (key: string) => setTicked(prev => { const n = new Set(prev); if (n.has(key)) n.delete(key); else n.add(key); return n })

  const importSessions = async () => {
    if (!file || !preview || !ticked.size) return
    setBusy(true); setSErr(null)
    const r = await apiJson(`${BASE}/sessions`, 'POST', { ...body(), keys: [...ticked] })
    setBusy(false)
    if (!r.ok) { setSErr(importErrorText(r.code, r.error ?? 'The import did not work.')); return }
    setResult(r.body.data); setPassword('')
    const n = r.body.data.imported.length
    await onImported(`Imported ${n} session${n === 1 ? '' : 's'} from ${preview.format === 'solar-putty' ? 'Solar-PuTTY' : 'PuTTY'}.`)
  }

  // -- Keys ------------------------------------------------------------------
  type KeyRow = KeyPreview & { content: string; passphrase: string; hostIds: string[]; suggested: string[]; username: string; error?: string }
  const [keys, setKeys] = useState<KeyRow[]>([])
  const [keyErrors, setKeyErrors] = useState<{ name: string; error: string }[]>([])
  const [kErr, setKErr] = useState<string | null>(null)
  const [saved, setSaved] = useState<string | null>(null)
  const keyInput = useRef<HTMLInputElement>(null)

  const pickKeys = async (list: FileList | null) => {
    const files = Array.from(list ?? []).slice(0, 20)
    if (!files.length) return
    setBusy(true); setKErr(null); setSaved(null); setKeys([]); setKeyErrors([])
    const read = await Promise.all(files.map(async f => ({ name: f.name, content: await readFile(f) })))
    const r = await apiJson(`${BASE}/keys/preview`, 'POST', { files: read })
    setBusy(false)
    if (keyInput.current) keyInput.current.value = ''
    if (!r.ok) { setKErr(importErrorText(r.code, r.error ?? 'Those key files could not be read.')); return }
    const sess = preview?.sessions ?? []
    const imp = result?.imported ?? []
    setKeys(r.body.data.keys.map((k: KeyPreview) => ({ ...k, content: read[k.index].content, passphrase: '', username: '', ...(ids => ({ hostIds: ids, suggested: ids }))(hostsForKeyFile(k.name, sess, imp)) })))
    setKeyErrors(r.body.data.errors.map((e: any) => ({ name: e.name, error: importErrorText(e.code, e.error) })))
  }

  const patchKey = (i: number, patch: Partial<KeyRow>) => setKeys(prev => prev.map((k, j) => (j === i ? { ...k, ...patch } : k)))

  const importKeys = async () => {
    if (!keys.length) return
    if (keys.some(k => !k.hostIds.length)) { setKErr('Pick at least one host for each key.'); return }
    setBusy(true); setKErr(null)
    const items = keys.map(k => ({ name: k.name, content: k.content, ...(k.passphrase ? { passphrase: k.passphrase } : {}), hostIds: k.hostIds, ...(k.username.trim() ? { username: k.username.trim() } : {}) }))
    const r = await apiJson(`${BASE}/keys`, 'POST', { items })
    setBusy(false)
    const index = typeof r.body?.index === 'number' ? r.body.index : -1
    // Passphrases never outlive a submit, right or wrong.
    setKeys(prev => prev.map((k, j) => ({ ...k, passphrase: '', error: r.ok ? undefined : j === index ? importErrorText(r.code, r.error ?? '') : undefined })))
    if (!r.ok) { if (index < 0) setKErr(importErrorText(r.code, r.error ?? 'The keys could not be imported.')); return }
    const n = r.body.data.saved.length
    setKeys([])
    setSaved(`${n} key${n === 1 ? '' : 's'} saved to the vault.`)
    await onImported(`Imported ${n} key${n === 1 ? '' : 's'} into the vault.`)
  }

  const hostOrder = useMemo(() => [...hosts].sort((a, b) => a.name.localeCompare(b.name)), [hosts])
  const sessions = preview?.sessions ?? []
  const allTicked = sessions.length > 0 && ticked.size === sessions.length

  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center overflow-y-auto px-2 py-4 sm:px-4 sm:pt-[8vh]" style={{ background: 'color-mix(in srgb, var(--ground-deep) 75%, transparent)' }}
      onMouseDown={e => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div role="dialog" aria-label="Import from PuTTY" className="w-full max-w-2xl rounded-xl border p-4 sm:p-5" style={PANEL}>
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-[16px]" style={{ color: 'var(--text-bright)' }}>Import from PuTTY or Solar-PuTTY</h2>
          <button className="font-mono text-[12px]" style={MUTED} onClick={onClose} disabled={busy} aria-label="Close">Close</button>
        </div>
        <div role="tablist" className="mt-3 flex gap-1 border-b" style={{ borderColor: 'var(--border)' }}>
          <Tab on={tab === 'sessions'} onClick={() => setTab('sessions')}>Sessions</Tab>
          <Tab on={tab === 'keys'} onClick={() => setTab('keys')}>Keys (.ppk)</Tab>
        </div>

        {tab === 'sessions' ? (
          <div className="mt-3">
            <p className="text-[13px]" style={{ color: 'var(--text)' }}>
              Choose a PuTTY <code>.reg</code> export or a Solar-PuTTY <code>.dat</code> / <code>.json</code> export. Host, port, user name, folder and character set come across; saved passwords never do.
            </p>
            <div className="mt-3 flex flex-wrap items-center gap-2">
              <label className={`${styles.btn} inline-flex cursor-pointer items-center`}>
                Choose file
                <input type="file" accept=".reg,.dat,.json" className="sr-only" aria-label="Session file" onChange={e => void pickFile(e.target.files?.[0])} />
              </label>
              <button className={`${styles.btn} inline-flex items-center`} onClick={() => setPasting(v => !v)}>{pasting ? 'Hide paste' : 'Paste instead'}</button>
              {file && <span className="min-w-0 truncate font-mono text-[12px]" style={MUTED}>{file.name}</span>}
            </div>
            {pasting && (
              <div className="mt-2">
                <textarea value={pasted} onChange={e => setPasted(e.target.value)} rows={4} spellCheck={false} aria-label="Pasted export"
                  placeholder="Paste the export here" className="w-full rounded-md border px-3 py-2 font-mono text-[12px] outline-none" style={FIELD} />
                <button className={`${styles.btn} mt-1`} onClick={() => void readPasted()} disabled={busy || !pasted.trim()}>Read pasted text</button>
              </div>
            )}
            {askPassword && file && (
              <form className="mt-3 flex flex-wrap items-end gap-2" onSubmit={e => { e.preventDefault(); void runPreview() }}>
                <label className="block min-w-0 flex-1 text-[12px]" style={MUTED}>
                  Solar-PuTTY export password (used once, never saved)
                  <input type="password" value={password} onChange={e => setPassword(e.target.value)} autoComplete="off"
                    className="mt-1 h-10 w-full rounded-md border px-3 font-mono text-[13px] outline-none" style={FIELD} />
                </label>
                <button type="submit" className={styles.btn} disabled={busy}>Open</button>
              </form>
            )}
            {sErr && <p role="alert" className="mt-3 text-[13px]" style={ERR}>{sErr}</p>}
            {busy && !preview && <p role="status" className="mt-3 text-[13px]" style={MUTED}>Reading…</p>}

            {preview && !result && (
              <div className="mt-3">
                <div className="flex flex-wrap items-center gap-2 text-[12px]" style={MUTED}>
                  <span className="font-mono">{sessions.length} session{sessions.length === 1 ? '' : 's'} · {ticked.size} ticked</span>
                  <button className="underline" style={{ color: 'var(--accent)' }} onClick={() => setTicked(allTicked ? new Set() : new Set(sessions.map(s => s.key)))}>
                    {allTicked ? 'Select none' : 'Select all'}
                  </button>
                </div>
                <ul className="mt-2 max-h-[45vh] overflow-y-auto rounded-md border" style={{ borderColor: 'var(--border)' }} aria-label="Sessions in the file">
                  {sessions.map(s => (
                    <li key={s.key} className="border-b last:border-b-0" style={{ borderColor: 'var(--border)' }}>
                      <label className="flex cursor-pointer items-start gap-2.5 px-3 py-2 hover:bg-hover">
                        <input type="checkbox" checked={ticked.has(s.key)} onChange={() => toggle(s.key)} className="mt-1 accent-[var(--accent)]" />
                        <span className="min-w-0 flex-1">
                          <span className="flex flex-wrap items-center gap-2">
                            <span className="truncate font-mono text-[12.5px]" style={{ color: 'var(--text-bright)' }}>{s.name}</span>
                            {s.existing && <span className="rounded border px-1.5 font-mono text-[10px] uppercase" style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }} title={`Already saved as ${s.existing.name}; importing updates it`}>exists</span>}
                          </span>
                          <span className="block truncate font-mono text-[11px]" style={{ color: 'var(--text-dim)' }}>
                            {s.user ? `${s.user}@` : ''}{hostLabel(s)}{s.folder ? `  ·  ${s.folder}` : ''}
                          </span>
                        </span>
                      </label>
                    </li>
                  ))}
                </ul>
                {(preview.skipped.length > 0 || preview.notes.length > 0) && (
                  <ul className="mt-2 space-y-0.5 text-[12px]" style={MUTED}>
                    {preview.skipped.map((x, i) => <li key={`s${i}`}>Not imported: <span className="font-mono">{x.name}</span>: {x.reason}</li>)}
                    {preview.notes.map((n, i) => <li key={`n${i}`}>{n}</li>)}
                  </ul>
                )}
                <div className="mt-4 flex flex-wrap justify-end gap-2">
                  <button className={styles.btn} onClick={onClose} disabled={busy}>Cancel</button>
                  <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => void importSessions()} disabled={busy || !ticked.size}>
                    {busy ? 'Importing…' : `Import ${ticked.size} session${ticked.size === 1 ? '' : 's'}`}
                  </button>
                </div>
              </div>
            )}

            {result && (
              <div className="mt-3 text-[13px]" role="status">
                <p style={{ color: 'var(--good)' }}>Imported {result.imported.length} session{result.imported.length === 1 ? '' : 's'}. They are in the session list now.</p>
                {result.skipped.map((x, i) => <p key={i} style={MUTED}>Skipped {sessions.find(s => s.key === x.key)?.name ?? x.key}: {x.reason}</p>)}
                {sessions.some(s => s.keyFile) && (
                  <p className="mt-2" style={{ color: 'var(--text)' }}>Some of these sessions use a key file. <button className="underline" style={{ color: 'var(--accent)' }} onClick={() => setTab('keys')}>Import the .ppk files</button> to sign in with them.</p>
                )}
                <div className="mt-4 flex justify-end"><button className={`${styles.btn} ${styles.btnPri}`} onClick={onClose}>Done</button></div>
              </div>
            )}
          </div>
        ) : (
          <div className="mt-3">
            <p className="text-[13px]" style={{ color: 'var(--text)' }}>
              Choose PuTTY <code>.ppk</code> key files. Each is converted to an OpenSSH key and kept in the vault as the saved login of the first host you pick; the other hosts borrow it.
            </p>
            <label className={`${styles.btn} mt-3 inline-block cursor-pointer`}>
              Choose .ppk files
              <input ref={keyInput} type="file" accept=".ppk" multiple className="sr-only" aria-label="Key files" onChange={e => void pickKeys(e.target.files)} />
            </label>
            {kErr && <p role="alert" className="mt-3 text-[13px]" style={ERR}>{kErr}</p>}
            {saved && <p role="status" className="mt-3 text-[13px]" style={{ color: 'var(--good)' }}>{saved}</p>}
            {keyErrors.map((e, i) => <p key={i} className="mt-2 text-[12.5px]" style={ERR}><span className="font-mono">{e.name}</span>: {e.error}</p>)}

            {keys.length > 0 && (
              <div className="mt-3 space-y-3">
                {keys.map((k, i) => (
                  <div key={k.index} className="rounded-md border p-3" style={{ borderColor: k.error ? 'var(--crit)' : 'var(--border)' }} aria-label={`Key ${k.name}`}>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="min-w-0 truncate font-mono text-[12.5px]" style={{ color: 'var(--text-bright)' }}>{k.name}</span>
                      <span className="rounded border px-1.5 font-mono text-[10px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-muted)' }}>{k.type}</span>
                      {k.encrypted && <span className="rounded border px-1.5 font-mono text-[10px] uppercase" style={{ borderColor: 'var(--warn)', color: 'var(--warn)' }}>encrypted</span>}
                    </div>
                    <p className="mt-1 truncate font-mono text-[11px]" style={{ color: 'var(--text-dim)' }} title={k.comment}>{k.comment || 'no comment'}</p>
                    <p className="truncate font-mono text-[11px]" style={{ color: 'var(--text-dim)' }} title={k.fingerprint}>{k.fingerprint}</p>
                    <div className="mt-2 grid gap-2 sm:grid-cols-2">
                      {k.encrypted && (
                        <label className="block text-[12px]" style={MUTED}>
                          Passphrase
                          <input type="password" value={k.passphrase} onChange={e => patchKey(i, { passphrase: e.target.value, error: undefined })} autoComplete="off" aria-label={`Passphrase for ${k.name}`}
                            className="mt-1 h-9 w-full rounded-md border px-3 font-mono text-[13px] outline-none" style={FIELD} />
                        </label>
                      )}
                      <label className="block text-[12px]" style={MUTED}>
                        User name (optional if the host has one)
                        <input value={k.username} onChange={e => patchKey(i, { username: e.target.value })} autoComplete="off" spellCheck={false} aria-label={`User name for ${k.name}`}
                          className="mt-1 h-9 w-full rounded-md border px-3 font-mono text-[13px] outline-none" style={FIELD} />
                      </label>
                    </div>
                    {k.error && <p role="alert" className="mt-2 text-[12.5px]" style={ERR}>{k.error}</p>}
                    <fieldset className="mt-2 min-w-0">
                      <legend className="text-[12px]" style={MUTED}>Use for ({k.hostIds.length} picked)</legend>
                      <div className="mt-1 max-h-32 overflow-y-auto rounded-md border" style={{ borderColor: 'var(--border)' }}>
                        {[...hostOrder.filter(h => k.suggested.includes(h.id)), ...hostOrder.filter(h => !k.suggested.includes(h.id))].map(h => (
                          <label key={h.id} className="flex min-w-0 cursor-pointer items-center gap-2 px-2.5 py-1 hover:bg-hover">
                            <input type="checkbox" className="accent-[var(--accent)]" checked={k.hostIds.includes(h.id)}
                              onChange={() => patchKey(i, { hostIds: k.hostIds.includes(h.id) ? k.hostIds.filter(x => x !== h.id) : [...k.hostIds, h.id] })} />
                            <span className="min-w-0 truncate font-mono text-[12px]" style={{ color: 'var(--text)' }} title={h.name}>{h.name}</span>
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  </div>
                ))}
                <div className="flex flex-wrap justify-end gap-2">
                  <button className={styles.btn} onClick={() => { setKeys([]); setKeyErrors([]) }} disabled={busy}>Clear</button>
                  <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => void importKeys()} disabled={busy}>
                    {busy ? 'Importing…' : `Import ${keys.length} key${keys.length === 1 ? '' : 's'}`}
                  </button>
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  )
}
