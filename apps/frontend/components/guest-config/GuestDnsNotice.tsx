'use client'
// Running containers with a DNS server they cannot reach (GET /api/infra/guest-dns), each with its fix. Nothing to say: nothing shown.
import { useCallback, useEffect, useState } from 'react'
import { apiJson } from '@/lib/api'
import { styles } from '@/components/visual/kit'

interface Guest { vmid: number; name: string; node: string }
interface Report { findings: Array<Guest & { why: string }>; unchecked: Guest[] }

export function GuestDnsNotice() {
  const [report, setReport] = useState<Report | null>(null)
  const [busy, setBusy] = useState(0)
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null)
  const load = useCallback(async () => {
    const r = await apiJson<{ data: Report }>('/api/infra/guest-dns')
    if (r.ok && r.body?.data) setReport(r.body.data)
  }, [])
  useEffect(() => { void load() }, [load])
  const fix = async (g: Guest) => {
    setBusy(g.vmid); setMsg(null)
    const r = await apiJson<{ data: { message: string; works: boolean } }>(`/api/infra/guest-dns/${encodeURIComponent(g.node)}/${g.vmid}`, 'POST', {})
    setBusy(0)
    setMsg(r.ok ? { text: r.body!.data.message, ok: r.body!.data.works } : { text: r.error ?? 'The DNS server could not be changed.', ok: false })
    if (r.ok) await load()
  }
  return <DnsFindings report={report} busy={busy} msg={msg} onFix={g => void fix(g)} />
}

export function DnsFindings({ report, busy, msg, onFix }: { report: Report | null; busy: number; msg: { text: string; ok: boolean } | null; onFix: (g: Guest) => void }) {
  const findings = report?.findings ?? [], unchecked = report?.unchecked ?? []
  if (!findings.length && !unchecked.length && !msg) return null
  return (
    <section aria-label="Containers that cannot look names up" className={styles.callout} style={{ display: 'flex', flexDirection: 'column', gap: 8, borderColor: findings.length ? 'var(--warn)' : undefined }}>
      {findings.length > 0 && <>
        <b style={{ fontSize: 14, color: 'var(--warn)' }}>{findings.length === 1 ? '1 container has a DNS server it cannot use' : `${findings.length} containers have a DNS server they cannot use`}</b>
        <span style={{ fontSize: 13 }}>Name lookups inside fail, so updates, plug-ins and pages that call other sites hang.</span>
        {findings.map(g => (
          <div key={g.vmid} className={styles.row} style={{ flexWrap: 'wrap', gap: 8 }}>
            <span style={{ flex: '1 1 260px', fontSize: 13, overflowWrap: 'anywhere' }}><b>{g.name}</b> <span className="font-mono">{g.vmid}</span> on {g.node}. {g.why}</span>
            <button type="button" className={styles.btn} disabled={!!busy} onClick={() => onFix(g)}>{busy === g.vmid ? 'Fixing…' : 'Fix DNS'}</button>
          </div>
        ))}
      </>}
      {unchecked.length > 0 && <span style={{ fontSize: 12, color: 'var(--text-muted)' }}>DNS not checked, because HyperProx could not look inside: {unchecked.slice(0, 5).map(g => g.name).join(', ')}{unchecked.length > 5 ? ` and ${unchecked.length - 5} more` : ''}.</span>}
      {msg && <span role={msg.ok ? 'status' : 'alert'} style={{ fontSize: 13, color: msg.ok ? 'var(--good)' : 'var(--crit-soft)' }}>{msg.text}</span>}
    </section>
  )
}
