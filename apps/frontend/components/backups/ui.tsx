'use client'

// Small shared pieces of the Backups page: a card that stacks on a phone, a labelled field, a write helper that
// sends the in-page confirmation header, and the warnings a refusal carries.

import { useState, type ReactNode } from 'react'
import { apiJson } from '@/lib/api'
import { IN_PAGE } from '@/lib/confirm-bus'
import { Notice, INPUT, LABEL } from '@/components/vault/ui'
import { warningsOf } from '@/lib/backups-view'

export const API = '/api/backups'
export const SEL = { ...INPUT, height: 40 } as const

export const Card = ({ children, tone }: { children: ReactNode; tone?: 'warn' | 'bad' }) => (
  <div className="flex flex-col gap-2 p-3" style={{ border: `1px solid ${tone === 'bad' ? 'var(--crit)' : tone === 'warn' ? 'var(--warn)' : 'var(--border-strong)'}`, borderRadius: 10, background: 'var(--ground-deep)', minWidth: 0 }}>{children}</div>
)
export const Row = ({ children }: { children: ReactNode }) => <div className="flex flex-wrap items-center gap-2" style={{ minWidth: 0 }}>{children}</div>
export const Field = ({ label, children, hint }: { label: string; children: ReactNode; hint?: string }) => (
  <label className="block" style={{ minWidth: 0 }}><span style={LABEL}>{label}</span>{children}{hint && <small style={{ color: 'var(--text-muted)' }}>{hint}</small>}</label>
)
export const Small = ({ children }: { children: ReactNode }) => <span className="text-sm" style={{ color: 'var(--text-muted)', overflowWrap: 'anywhere' }}>{children}</span>

export type WriteResult<T> = { ok: boolean; data?: T; error?: string; code?: string; extra?: any; cancelled: boolean }

/** Send a change with the in-page confirmation. A person who pressed Cancel is not an error. */
export async function write<T = any>(path: string, method: 'POST' | 'PUT' | 'DELETE', body?: unknown): Promise<WriteResult<T>> {
  const r = await apiJson<{ data: T }>(`${API}${path}`, method, body ?? {}, IN_PAGE)
  const cancelled = r.code === 'cancelled' || r.status === 499
  return { ok: r.ok, data: r.body?.data, error: cancelled ? undefined : r.error, code: r.code, extra: r.body, cancelled }
}

/** Warnings a refusal carries, each with its box to tick; the caller sends the ticked codes as `acks`. */
export function Warnings({ extra, acks, setAcks }: { extra: any; acks: string[]; setAcks: (a: string[]) => void }) {
  const w = warningsOf(extra)
  if (!w.length) return null
  return (
    <div className="flex flex-col gap-1">
      {w.map(x => (
        <label key={x.code} className="flex items-start gap-2 text-sm" style={{ color: 'var(--warn-2)' }}>
          <input type="checkbox" className="mt-1" checked={acks.includes(x.code)} onChange={e => setAcks(e.target.checked ? [...acks, x.code] : acks.filter(c => c !== x.code))} />
          <span>{x.words} <b>I understand.</b></span>
        </label>
      ))}
    </div>
  )
}

export function useBusy() {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  return { busy, error, setError, async run<T>(fn: () => Promise<WriteResult<T>>): Promise<WriteResult<T>> {
    setBusy(true); setError('')
    const r = await fn()
    setBusy(false)
    if (!r.ok && r.error) setError(r.error)
    return r
  } }
}

export const ErrorLine = ({ error }: { error: string }) => (error ? <Notice kind="error">{error}</Notice> : null)
