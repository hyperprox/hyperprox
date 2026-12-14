// Demo fixtures: the Redirects panel on the Proxy page (Nginx Proxy Manager redirection hosts), invented addresses only.
import type { FixtureRoute } from './types'
import { DOMAIN, DOMAIN2, DAY, MIN, iso } from './data'

const ok = (data: unknown) => ({ success: true, data })
const exp = (days: number) => new Date(Date.now() + days * DAY).toISOString().slice(0, 19).replace('T', ' ')

function redirects() {
  const row = (id: string, domain: string, target: string, code: number, preservePath: boolean, days: number) => {
    const u = new URL(target)
    return {
      id, instanceId: 'npm', instanceName: 'Nginx Proxy Manager', domains: [domain], forwardScheme: u.protocol.replace(':', ''), forwardHost: u.host, path: u.pathname === '/' ? '' : u.pathname,
      target, httpCode: code, preservePath, enabled: true, sslForced: true, hsts: false,
      tls: { kind: 'certificate' as const, certificateName: domain, expiresAt: exp(days) }, online: true, error: null,
    }
  }
  return [
    row('31', `go.${DOMAIN}`, `https://www.${DOMAIN}/install/`, 302, false, 61),
    row('32', `old-blog.${DOMAIN}`, `https://blog.${DOMAIN}`, 301, true, 44),
    row('33', `photos.${DOMAIN2}`, `https://photos.${DOMAIN}/albums/2026`, 302, false, 27),
  ]
}

const job = () => ({
  id: 'demo-redirect-job', domain: `go.${DOMAIN}`, target: `https://www.${DOMAIN}/install/`, state: 'done' as const, message: 'The redirect is live.', hostId: '31',
  steps: [
    { id: 'dns', label: 'Make the DNS record', state: 'done', detail: 'Added.' }, { id: 'host', label: 'Make the redirect', state: 'done', detail: 'Created.' },
    { id: 'cert', label: 'Get the HTTPS certificate', state: 'done', detail: 'Issued.' }, { id: 'https', label: 'Turn on forced HTTPS', state: 'done', detail: 'On.' },
  ],
})

export const REDIRECT_ROUTES: FixtureRoute[] = [
  { path: '/api/proxy/redirects', get: () => ok({ redirects: redirects() }) },
  { path: '/api/proxy/redirects/preview', post: () => ok({
    id: 'demo-redirect-plan', action: 'create', instanceName: 'Nginx Proxy Manager', resume: false, expiresAt: iso(-10 * MIN),
    changes: [`Make the DNS record for the new name, pointing at your proxy.`, 'Make the redirect on Nginx Proxy Manager.', 'Ask for an HTTPS certificate once the name resolves, then force HTTPS.'],
    consequences: ['Visitors to the old address are sent to the new one with a 302 (temporary).', 'It can take a few minutes for DNS to spread before the certificate is issued.'],
    warnings: [],
  }) },
  { path: '/api/proxy/redirects/jobs/:id', get: () => ok(job()) },
]
