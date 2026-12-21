'use client'

// MeshCentral plug-in: a server's certificate, shown with its fingerprint, and the panel that pins it.
// Its own file so MeshConnections and MeshAutoConnect can both use it without importing each other.

import { styles as s } from '@/components/visual/kit'

export interface Certificate { url: string; fingerprint: string; subject: string; issuer: string; validFrom: string; validTo: string; altNames: string[] }

export function CertificateBox({ cert }: { cert: Certificate }) {
  return (
    <dl data-testid="mesh-certificate" style={{ margin: '8px 0 0', display: 'grid', gridTemplateColumns: 'max-content 1fr', gap: '2px 10px', fontSize: 12.5 }}>
      <dt style={{ color: 'var(--text-dim)' }}>Fingerprint</dt><dd style={{ margin: 0, fontFamily: 'var(--font-mono, monospace)', overflowWrap: 'anywhere' }}>{cert.fingerprint}</dd>
      <dt style={{ color: 'var(--text-dim)' }}>Issued to</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{cert.subject}</dd>
      <dt style={{ color: 'var(--text-dim)' }}>Issued by</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{cert.issuer}</dd>
      <dt style={{ color: 'var(--text-dim)' }}>Valid</dt><dd style={{ margin: 0 }}>{cert.validFrom} to {cert.validTo}</dd>
      {cert.altNames.length > 0 && <><dt style={{ color: 'var(--text-dim)' }}>Names</dt><dd style={{ margin: 0, overflowWrap: 'anywhere' }}>{cert.altNames.join(', ')}</dd></>}
    </dl>
  )
}

/** Shows the certificate a server presents and pins it on a confirmed click; used from a card and from the add form. */
export function TrustPanel({ url, busy, cert, error, onRead, onTrust, trustLabel }: {
  url: string; busy: boolean; cert: Certificate | null; error: string | null
  onRead: () => void; onTrust: () => void; trustLabel: string
}) {
  return (
    <div data-testid="mesh-trust" style={{ marginTop: 10 }}>
      <button type="button" className={s.btn} disabled={busy || !url} onClick={onRead}>{busy ? 'Reading the certificate...' : cert ? 'Read it again' : 'Show its certificate'}</button>
      {error && <p role="alert" style={{ margin: '6px 0 0', color: 'var(--crit-soft)', fontSize: 13 }}>{error}</p>}
      {cert && (
        <>
          <CertificateBox cert={cert} />
          <p style={{ margin: '8px 0 6px', fontSize: 12.5, color: 'var(--text-muted)' }}>Compare this fingerprint with the one MeshCentral shows for its own certificate. HyperProx will accept only this certificate and refuse any other.</p>
          {trustLabel && <button type="button" className={`${s.btn} ${s.btnPri ?? ''}`} disabled={busy} onClick={onTrust}>{trustLabel}</button>}
        </>
      )}
    </div>
  )
}
