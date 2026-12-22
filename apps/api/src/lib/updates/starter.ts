// Whether the person (or API token) who started an Updates run may still have it done, asked before the run carries on
// by itself. A person: lib/users/approvals.ts, the rule work approved earlier follows. A token: still there, still admin.

import { approverChanged } from '../users/approvals'
import { apiTokenStore, tokenState, type ApiTokenStore } from '../api-tokens'
import { tokenNameOf } from '../http/request-actor'

export function starterCheck(prisma: unknown, tokens: () => ApiTokenStore = apiTokenStore, person: typeof approverChanged = approverChanged) {
  return async (email: string, sinceMs: number): Promise<string | null> => {
    const name = tokenNameOf(email)
    if (!name) return person(prisma, email, sinceMs)
    const t = await tokens().findByName(name)
    if (!t) return 'is no longer an API token'
    if (tokenState(t) !== 'active') return `is ${tokenState(t)}`
    return t.role === 'admin' ? null : `has the role ${t.role}, not admin`
  }
}
