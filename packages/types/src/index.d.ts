// =============================================================================
//  HyperProx — Shared Types
//
//  The one home of the types the API and the pages share. They are .d.ts files because the API compiles with
//  rootDir ./src: TypeScript refuses a .ts file outside it (TS6059), but not a declaration file. So only types
//  can live here, never a value: nothing of this package exists at run time.
// =============================================================================

// --- Proxy -------------------------------------------------------------------

// Every kind is implemented (apps/api/src/lib/proxy/providers); the API's own types are in lib/proxy/types.ts.
export type ProxyProvider  = 'npm' | 'traefik' | 'caddy' | 'haproxy' | 'pangolin' | 'nginx'
export type SSLStatus      = 'valid' | 'expiring' | 'expired' | 'none' | 'pending'

export interface ProxyHost {
  id:           string
  domain:       string
  target:       string
  port:         number
  ssl:          SSLStatus
  sslExpiry?:   string
  enabled:      boolean
  provider:     ProxyProvider
  /** The proxy instance that owns the host (several instances may share a kind). */
  instanceId?:  string
  /** Made outside HyperProx: shown, never rewritten. */
  readOnly?:    boolean
  containerId?: number
}

// --- DNS ---------------------------------------------------------------------

export type DNSProvider  = 'godaddy' | 'cloudflare' | 'namecheap' | 'route53' | 'porkbun'
export type DNSRecordType = 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'MX' | 'SRV' | 'NS'

export interface DNSRecord {
  id:       string
  type:     DNSRecordType
  name:     string
  value:    string
  ttl:      number
  domain:   string
  provider: DNSProvider
}

// Updates feature
export * from './updates'

// Certificates feature
export * from './certs'

// Remote access feature
export * from './remote'

// Plug-in pages: the numbers behind the visuals
export * from './plugin-visual'
