'use client'
// =============================================================================
//  HyperProx — a static site served from GitLab: the project picker (wizard and "Serve from GitLab"), and the site
//  card's repo block (repo, branch, last deploy, mode, Deploy now, Roll back, and "Move this site into GitLab").
//  Nothing secret is on this page: the keys live in the vault and the site's container.
// =============================================================================

import { useCallback, useEffect, useRef, useState } from 'react'
import { apiJson } from '@/lib/api'
import { Pill, styles } from '@/components/visual/kit'

export interface GitProject { id: number; path: string; defaultBranch: string | null }
export interface GitSel { project: GitProject | null; branch: string; dir: string }
export interface GitInfo {
  repoPath: string; branch: string; dir: string; webRoot: string; mode: 'webhook' | 'polling'; modeReason: string
  lastCommit?: string; lastDeployedAt?: number; lastError?: string | null; releases: Array<{ id: string; commit: string }>
}
export const emptyGitSel: GitSel = { project: null, branch: 'main', dir: '' }

const muted = { fontSize: 12, color: 'var(--text-muted)' } as const

export function GitPicker({ value, onChange }: { value: GitSel; onChange: (v: GitSel) => void }) {
  const [q, setQ] = useState('')
  const [list, setList] = useState<GitProject[] | null>(null)
  const [branches, setBranches] = useState<string[]>([])
  const [error, setError] = useState('')
  const seq = useRef(0)
  useEffect(() => {
    const n = ++seq.current
    const t = setTimeout(async () => {
      const r = await apiJson<{ data: { projects: GitProject[] } }>(`/api/sites/git/projects?q=${encodeURIComponent(q)}`)
      if (n !== seq.current) return
      if (r.ok) { setList(r.body!.data.projects); setError('') } else { setList([]); setError(r.error ?? 'GitLab could not be read.') }
    }, q ? 300 : 0)
    return () => clearTimeout(t)
  }, [q])
  const choose = async (p: GitProject) => {
    onChange({ project: p, branch: p.defaultBranch ?? 'main', dir: value.dir })
    const r = await apiJson<{ data: { branches: string[]; default: string | null } }>(`/api/plugins/gitlab/branches/${p.id}`)
    if (r.ok) { setBranches(r.body!.data.branches); onChange({ project: p, branch: r.body!.data.default ?? p.defaultBranch ?? 'main', dir: value.dir }) }
  }
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      <input className={styles.field} value={q} onChange={e => setQ(e.target.value)} placeholder="Search your GitLab projects" aria-label="Search GitLab projects" autoCapitalize="none" spellCheck={false} />
      {error && <span style={{ fontSize: 13, color: 'var(--crit-soft)' }}>{error}</span>}
      {list && !error && !list.length && <span style={muted}>No project matches. The saved token only sees projects it is a member of.</span>}
      <div role="listbox" aria-label="GitLab projects" style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 180, overflowY: 'auto' }}>
        {(list ?? []).map(p => (
          <button key={p.id} type="button" role="option" aria-selected={value.project?.id === p.id} className={styles.btn} onClick={() => void choose(p)}
            style={{ textAlign: 'left', justifyContent: 'flex-start', borderColor: value.project?.id === p.id ? 'var(--accent)' : undefined, overflowWrap: 'anywhere' }}>
            <span className="font-mono" style={{ fontSize: 13 }}>{p.path}</span>
          </button>
        ))}
      </div>
      {value.project && (
        <div className="grid gap-3 sm:grid-cols-2">
          <label style={{ fontSize: 13 }}>Branch
            {branches.length > 0
              ? <select className={styles.field} value={value.branch} onChange={e => onChange({ ...value, branch: e.target.value })}>{branches.map(b => <option key={b}>{b}</option>)}</select>
              : <input className={styles.field} value={value.branch} onChange={e => onChange({ ...value, branch: e.target.value.trim() })} />}
          </label>
          <label style={{ fontSize: 13 }}>Folder to serve (optional)
            <input className={styles.field} value={value.dir} onChange={e => onChange({ ...value, dir: e.target.value.trim() })} placeholder="public, or / for everything" />
          </label>
        </div>
      )}
    </div>
  )
}

const ago = (ms?: number) => ms ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never'

export function GitCard({ siteId, siteName, git, adoptable, onChange }: { siteId: string; siteName: string; git: GitInfo | null; adoptable: boolean; onChange: () => void }) {
  const [info, setInfo] = useState<GitInfo | null>(git)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState('')
  const [open, setOpen] = useState<'' | 'connect' | 'adopt'>('')
  const [sel, setSel] = useState<GitSel>(emptyGitSel)
  const [name, setName] = useState(siteName), [webRoot, setWebRoot] = useState('/var/www/site')
  const base = `/api/sites/${encodeURIComponent(siteId)}/git`
  useEffect(() => { setInfo(git) }, [git])
  // What the container is serving now: a timer-driven poll changes it without anyone clicking.
  useEffect(() => {
    if (!git) return
    void apiJson<{ data: { git: GitInfo | null } }>(base).then(r => { if (r.ok && r.body!.data.git) setInfo(r.body!.data.git) })
  }, [git, base])
  const act = useCallback(async (key: string, path: string, body?: unknown, ok?: string) => {
    setBusy(key); setMsg('')
    const r = await apiJson<any>(`${base}/${path}`, 'POST', body)
    setBusy('')
    if (!r.ok) { setMsg(r.error ?? 'That did not work.'); onChange(); return false }
    setMsg(ok ?? 'Done.'); setOpen(''); onChange(); return true
  }, [base, onChange])

  if (!info) {
    if (!adoptable) return null
    return (
      <div className={styles.callout} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
          <b style={{ fontSize: 13 }}>Not served from Git</b>
          <button type="button" className={styles.btn} onClick={() => setOpen(open === 'connect' ? '' : 'connect')}>Serve from GitLab</button>
          <button type="button" className={styles.btn} onClick={() => setOpen(open === 'adopt' ? '' : 'adopt')}>Move this site into GitLab</button>
        </div>
        {open === 'connect' && <>
          <GitPicker value={sel} onChange={setSel} />
          <label style={{ fontSize: 13 }}>Folder the site is served from<input className={styles.field} value={webRoot} onChange={e => setWebRoot(e.target.value.trim())} /></label>
          <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!sel.project || busy === 'c'} style={{ alignSelf: 'flex-start' }}
            onClick={() => void act('c', 'connect', { projectId: sel.project!.id, branch: sel.branch, dir: sel.dir, webRoot }, 'Connected. The first pull worked.')}>{busy === 'c' ? 'Connecting…' : 'Connect'}</button>
        </>}
        {open === 'adopt' && <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <p style={{ ...muted, margin: 0 }}>Creates a private GitLab project, pushes this site&apos;s current files as the first commit, then serves the site from it. The served files are compared before and after; if they differ, the old folder is put back.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label style={{ fontSize: 13 }}>Project name<input className={styles.field} value={name} onChange={e => setName(e.target.value)} maxLength={60} /></label>
            <label style={{ fontSize: 13 }}>Folder the site is served from<input className={styles.field} value={webRoot} onChange={e => setWebRoot(e.target.value.trim())} /></label>
          </div>
          <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!name.trim() || busy === 'a'} style={{ alignSelf: 'flex-start' }}
            onClick={() => void act('a', 'adopt', { name, webRoot }, 'Moved. The served files match the old folder exactly.')}>{busy === 'a' ? 'Moving…' : 'Create project and move'}</button>
        </div>}
        {msg && <span style={{ fontSize: 13, whiteSpace: 'pre-wrap', color: 'var(--crit-soft)' }}>{msg}</span>}
      </div>
    )
  }
  return (
    <div className={styles.callout} style={{ display: 'flex', flexDirection: 'column', gap: 8 }} aria-label={`${siteName} git source`}>
      <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
        <b className="font-mono" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{info.repoPath}</b>
        <span className={styles.tag}>{info.branch}{info.dir ? ` / ${info.dir}` : ''}</span>
        <span style={{ marginLeft: 'auto' }}><Pill tone={info.mode === 'webhook' ? 'good' : 'warn'}>{info.mode === 'webhook' ? 'updates on push' : 'checks every 5 min'}</Pill></span>
      </div>
      <span style={muted}>{info.modeReason}</span>
      <span style={{ fontSize: 13 }}>Deployed <span className="font-mono">{info.lastCommit?.slice(0, 8) ?? '—'}</span> · {ago(info.lastDeployedAt)} · {info.releases.length} release{info.releases.length === 1 ? '' : 's'} kept</span>
      {info.lastError && <div role="alert" style={{ fontSize: 13, color: 'var(--crit-soft)', border: '1px solid var(--crit)', borderRadius: 6, padding: '6px 8px' }}>Last pull failed: {info.lastError}</div>}
      <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
        <button type="button" className={styles.btn} disabled={!!busy} onClick={() => void act('d', 'deploy', undefined, 'Deployed.')}>{busy === 'd' ? 'Deploying…' : 'Deploy now'}</button>
        <button type="button" className={styles.btn} disabled={!!busy || info.releases.length < 2} onClick={() => void act('r', 'rollback', undefined, 'Rolled back to the previous release.')}>{busy === 'r' ? 'Rolling back…' : 'Roll back to previous'}</button>
        {info.mode === 'polling' && <button type="button" className={styles.btn} disabled={!!busy} onClick={() => void act('k', 'recheck', undefined, 'Checked the webhook again.')}>{busy === 'k' ? 'Checking…' : 'Check webhook'}</button>}
      </div>
      {msg && <span style={{ fontSize: 13, whiteSpace: 'pre-wrap', color: /^(Deployed|Rolled|Checked|Done)/.test(msg) ? 'var(--good)' : 'var(--crit-soft)' }}>{msg}</span>}
    </div>
  )
}
