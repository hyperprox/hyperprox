// Which NPM hosts use which certificate: every proxy, redirection and 404 host and every stream. Shared by site removal
// and redirect removal so there is one answer to "does anything else use this certificate?".

import type { NPMClient } from './npm-client'

export interface CertificateUser { hostKind: string; id: string; certificateId: string | null }

const certNum = (v: unknown): string | null => (typeof v === 'number' && v > 0 ? String(v) : null)

/** All four lists or nothing: a list that cannot be read must not look like "unused". */
export async function npmCertificateUsers(npm: Pick<NPMClient, 'getProxyHosts' | 'getRedirectionHosts' | 'getDeadHosts' | 'getStreams'>): Promise<CertificateUser[]> {
  const [proxy, redirect, dead, streams] = await Promise.all([npm.getProxyHosts(), npm.getRedirectionHosts(), npm.getDeadHosts(), npm.getStreams()])
  return [
    ...proxy.map(h => ({ hostKind: 'proxy', id: String(h.id), certificateId: certNum((h as any).certificate_id) })),
    ...redirect.map(h => ({ hostKind: 'redirection', id: String(h.id), certificateId: certNum(h.certificate_id) })),
    ...dead.map(h => ({ hostKind: '404', id: String(h.id), certificateId: certNum(h.certificate_id) })),
    ...streams.map(h => ({ hostKind: 'stream', id: String(h.id), certificateId: certNum(h.certificate_id) })),
  ]
}
