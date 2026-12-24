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
  repoPath: string; branch: string; dir: string; webRoot: string; mode: 'webhook' | 'polling'; modeReason: string; modeHint?: string
  lastCommit?: string; lastDeployedAt?: number; lastError?: string | null; lastGoodAt?: number; waiting?: boolean; failCount?: number; releases: Array<{ id: string; commit: string }>
  /** A secret travels over plain http: the clone (deploy token) or GitLab's push to HyperProx (webhook secret). */
  plainHttp?: { clone: boolean; webhook: boolean; httpsUrl: string | null }
  /** What HyperProx could not revoke in GitLab on the last disconnect. */
  revokeFailed?: string | null
}

/** Plain http on the clone or the webhook: what travels unencrypted, and the way out. */
export function PlainHttpWarning({ p, busy, onHttps }: { p: NonNullable<GitInfo['plainHttp']>; busy: boolean; onHttps: () => void }) {
  return (
    <div role="alert" aria-label="Plain http warning" style={{ fontSize: 13, border: '1px solid var(--warn)', borderRadius: 6, padding: '8px 10px', display: 'flex', flexDirection: 'column', gap: 6 }}>
      <b style={{ color: 'var(--warn)' }}>Not encrypted: plain http</b>
      {p.clone && <span>This site pulls from GitLab over plain http, so its deploy token crosses the network unencrypted. Anyone who can see the traffic can copy it and read the repository.</span>}
      {p.webhook && <span>GitLab sends pushes to HyperProx over plain http, so the webhook secret is unencrypted on the way. Set an https public address in Settings, then re-check.</span>}
      {p.clone && (p.httpsUrl
        ? <span className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
            <span>GitLab also answers on <span className="font-mono">{p.httpsUrl}</span>.</span>
            <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={busy} onClick={onHttps}>{busy ? 'Switching…' : 'Use https'}</button>
          </span>
        : <span>GitLab did not answer on https with a valid certificate, so there is nothing to switch to yet. Put GitLab behind https, change its address in the GitLab plug-in, then re-check.</span>)}
    </div>
  )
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
      <input className={styles.input} value={q} onChange={e => setQ(e.target.value)} placeholder="Search your GitLab projects" aria-label="Search GitLab projects" autoCapitalize="none" spellCheck={false} />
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
          <label className={styles.field}><span>Branch</span>
            {branches.length > 0
              ? <select className={styles.input} value={value.branch} onChange={e => onChange({ ...value, branch: e.target.value })}>{branches.map(b => <option key={b}>{b}</option>)}</select>
              : <input className={styles.input} value={value.branch} onChange={e => onChange({ ...value, branch: e.target.value.trim() })} />}
          </label>
          <label className={styles.field}><span>Folder to serve (optional)</span>
            <input className={styles.input} value={value.dir} onChange={e => onChange({ ...value, dir: e.target.value.trim() })} placeholder="public, or / for everything" />
          </label>
        </div>
      )}
    </div>
  )
}

/** The answer to the last button: success in the good colour, a refusal in the alert colour. */
export function GitMessage({ msg }: { msg: { text: string; ok: boolean } }) {
  return <span role={msg.ok ? 'status' : 'alert'} style={{ fontSize: 13, whiteSpace: 'pre-wrap', color: msg.ok ? 'var(--good)' : 'var(--crit-soft)' }}>{msg.text}</span>
}

const ago = (ms?: number) => ms ? new Date(ms).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : 'never'

export function GitCard({ siteId, siteName, git, adoptable, onChange }: { siteId: string; siteName: string; git: GitInfo | null; adoptable: boolean; onChange: () => void }) {
  const [info, setInfo] = useState<GitInfo | null>(git)
  const [busy, setBusy] = useState('')
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  const [failedPath, setFailedPath] = useState('')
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
    setBusy(key); setMsg(null)
    const r = await apiJson<any>(`${base}/${path}`, 'POST', body)
    setBusy('')
    if (!r.ok) { setFailedPath(path); setMsg({ text: r.error ?? 'That did not work.', ok: false }); onChange(); return false }
    setFailedPath(''); setMsg({ text: ok ?? 'Done.', ok: true }); setOpen('')
    // The answer is the site as it is now (unlink: no longer linked); show it without waiting for the list to reload.
    if (path === 'unlink') setInfo(null)
    else if (r.body?.data?.git !== undefined) setInfo(r.body.data.git)
    onChange(); return true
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
          <label className={styles.field}><span>Folder the site is served from</span><input className={styles.input} value={webRoot} onChange={e => setWebRoot(e.target.value.trim())} /></label>
          <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!sel.project || busy === 'c'} style={{ alignSelf: 'flex-start' }}
            onClick={() => void act('c', 'connect', { projectId: sel.project!.id, branch: sel.branch, dir: sel.dir, webRoot }, 'Connected. The first pull worked.')}>{busy === 'c' ? 'Connecting…' : 'Connect'}</button>
        </>}
        {open === 'adopt' && <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <p style={{ ...muted, margin: 0 }}>Creates a private GitLab project, pushes this site&apos;s current files as the first commit, then serves the site from it. The served files are compared before and after; if they differ, the old folder is put back.</p>
          <div className="grid gap-3 sm:grid-cols-2">
            <label className={styles.field}><span>Project name</span><input className={styles.input} value={name} onChange={e => setName(e.target.value)} maxLength={60} /></label>
            <label className={styles.field}><span>Folder the site is served from</span><input className={styles.input} value={webRoot} onChange={e => setWebRoot(e.target.value.trim())} /></label>
          </div>
          <button type="button" className={`${styles.btn} ${styles.btnPri}`} disabled={!name.trim() || busy === 'a'} style={{ alignSelf: 'flex-start' }}
            onClick={() => void act('a', 'adopt', { name, webRoot }, 'Moved. The served files match the old folder exactly.')}>{busy === 'a' ? 'Moving…' : 'Create project and move'}</button>
        </div>}
        {msg && <GitMessage msg={msg} />}
      </div>
    )
  }
  return (
    <div className={styles.callout} style={{ display: 'flex', flexDirection: 'column', gap: 8 }} aria-label={`${siteName} git source`}>
      <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
        <b className="font-mono" style={{ fontSize: 13, overflowWrap: 'anywhere' }}>{info.repoPath}</b>
        <span className={styles.tag}>{info.branch}{info.dir ? ` / ${info.dir}` : ''}</span>
        <span style={{ marginLeft: 'auto' }}><Pill tone={info.mode === 'webhook' ? 'good' : info.modeHint ? 'accent' : 'warn'}>{info.mode === 'webhook' ? 'updates on push' : 'checks every 5 min'}</Pill></span>
      </div>
      <span style={muted}>{info.modeReason}</span>
      {info.modeHint && <details style={muted}><summary style={{ cursor: 'pointer' }}>Want instant updates?</summary><span>{info.modeHint}</span></details>}
      <span style={{ fontSize: 13 }}>Deployed <span className="font-mono">{info.lastCommit?.slice(0, 8) ?? '—'}</span> · {ago(info.lastDeployedAt)} · {info.releases.length} release{info.releases.length === 1 ? '' : 's'} kept</span>
      {info.plainHttp && (info.plainHttp.clone || info.plainHttp.webhook) && <PlainHttpWarning p={info.plainHttp} busy={busy === 'h'} onHttps={() => void act('h', 'https', undefined, 'Switched: the site now pulls from GitLab over https.')} />}
      {info.revokeFailed && <div role="alert" aria-label="Not removed from GitLab" style={{ fontSize: 13, color: 'var(--crit-soft)', border: '1px solid var(--crit)', borderRadius: 6, padding: '6px 8px', display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
        <span style={{ flex: '1 1 240px' }}>Still in GitLab: {info.revokeFailed}</span>
        <button type="button" className={styles.btn} disabled={!!busy} onClick={() => void act('u', 'unlink', undefined, 'Disconnected. The deploy token and webhook were removed from GitLab.')}>{busy === 'u' ? 'Retrying…' : 'Retry'}</button>
      </div>}
      {info.lastGoodAt && <span style={muted}>Last good check: {ago(info.lastGoodAt)}</span>}
      {info.lastError && info.waiting && <span role="status" style={muted}>GitLab did not answer the last check. It is probably restarting; the site is still served and the next check is within 5 minutes.</span>}
      {info.lastError && !info.waiting && <div role="alert" style={{ fontSize: 13, color: 'var(--crit-soft)', border: '1px solid var(--crit)', borderRadius: 6, padding: '6px 8px' }}>Last pull failed{(info.failCount ?? 0) > 1 ? ` (${info.failCount} times in a row)` : ''}: {info.lastError}</div>}
      <div className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
        <button type="button" className={styles.btn} disabled={!!busy} onClick={() => void act('d', 'deploy', undefined, 'Deployed.')}>{busy === 'd' ? 'Deploying…' : 'Deploy now'}</button>
        <button type="button" className={styles.btn} disabled={!!busy || info.releases.length < 2} onClick={() => void act('r', 'rollback', undefined, 'Rolled back to the previous release.')}>{busy === 'r' ? 'Rolling back…' : 'Roll back to previous'}</button>
        <button type="button" className={styles.btn} disabled={!!busy} onClick={() => void act('k', 'recheck', undefined, info.mode === 'webhook' ? 'Checked: the project, the branch, the site\'s token and the webhook all work.' : 'Checked: the project, the branch and the site\'s token work. The webhook was tested again.')}>{busy === 'k' ? 'Checking…' : info.mode === 'polling' ? 'Re-check (and webhook)' : 'Re-check'}</button>
        {!info.revokeFailed && <button type="button" className={styles.btn} disabled={!!busy} onClick={() => void act('u', 'unlink', undefined, 'Disconnected. The deploy token and webhook were removed from GitLab.')}>{busy === 'u' ? 'Disconnecting…' : 'Disconnect from GitLab'}</button>}
      </div>
      {msg && <GitMessage msg={msg} />}
      {msg && !msg.ok && failedPath === 'unlink' && !info.revokeFailed && <button type="button" className={styles.btn} style={{ alignSelf: 'flex-start' }} disabled={!!busy} onClick={() => void act('u', 'unlink', undefined, 'Disconnected. The deploy token and webhook were removed from GitLab.')}>Retry</button>}
    </div>
  )
}
