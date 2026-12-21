// The AI assistant's own routes answer { ok, ... } and put their reason in `error`. A dropped connection or a proxy error
// page has no such body, so the reply is made up here from the failure words: callers always get something with `ok`.

import type { ApiResult } from '@/lib/api'

export function replyOf(r: Pick<ApiResult, 'body' | 'error'>): any {
  return r.body && typeof r.body === 'object' ? r.body : { ok: false, error: r.error ?? 'That did not work.' }
}
