'use client'

// Shared pieces of the Firewall page: the backups cards and fields, and a write helper for /api/firewall.
import { apiJson } from '@/lib/api'
import { IN_PAGE } from '@/lib/confirm-bus'
import { errorWords } from '@/lib/firewall-view'
export { Card, Row, Field, Small, SEL, ErrorLine, useBusy, type WriteResult } from '@/components/backups/ui'
import type { WriteResult } from '@/components/backups/ui'

export const API = '/api/firewall'

/** A change with the in-page confirmation. A person who pressed Cancel is not an error. */
export async function write<T = any>(path: string, method: 'POST', body?: unknown): Promise<WriteResult<T>> {
  const r = await apiJson<{ data: T }>(`${API}${path}`, method, body ?? {}, IN_PAGE)
  const cancelled = r.code === 'cancelled' || r.code === 'confirm_cancelled' || r.status === 499
  return { ok: r.ok, data: r.body?.data, error: cancelled ? undefined : r.ok ? undefined : errorWords(r.status, r.code, r.error), code: r.code, extra: r.body, cancelled }
}
