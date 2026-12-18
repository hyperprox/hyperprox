// Deck import: pure helpers for the PuTTY / Solar-PuTTY import dialog. The server parses every file again on import,
// so nothing here is trusted by it; these only shape the preview. No key material is ever kept here.

export interface ImportSession {
  key: string
  name: string
  host: string
  port: number
  user?: string
  folder?: string
  charset?: string
  keyFile?: string
  existing?: { id: string; name: string }
}

export interface ImportedSession { key: string; id: string; name: string; folder?: string }

export interface KeyPreview { index: number; name: string; version: number; type: string; comment: string; encrypted: boolean; fingerprint: string }

/** Base64 of raw bytes, chunked so a 1 MB file does not blow the argument limit of String.fromCharCode. */
export function toBase64(bytes: Uint8Array): string {
  let bin = ''
  for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
  return btoa(bin)
}

/** Base64 of pasted text, as UTF-8. */
export const textToBase64 = (text: string) => toBase64(new TextEncoder().encode(text))

/** New sessions start ticked; ones that already exist start unticked. */
export const defaultTicks = (sessions: ImportSession[]) => new Set(sessions.filter(s => !s.existing).map(s => s.key))

/** The file name with any Windows or POSIX folders taken off, lower case. */
export const baseName = (name: string) => (name.split(/[\\/]/).pop() ?? '').trim().toLowerCase()

/** Host ids a key file is used by: the imported sessions whose keyFile names the same file. */
export function hostsForKeyFile(fileName: string, sessions: ImportSession[], imported: ImportedSession[]): string[] {
  const want = baseName(fileName)
  if (!want) return []
  const keys = new Set(sessions.filter(s => s.keyFile && baseName(s.keyFile) === want).map(s => s.key))
  return imported.filter(i => keys.has(i.key)).map(i => i.id)
}

/** "10.20.0.11:2222" for a non-standard port, just the host for 22. */
export const hostLabel = (s: Pick<ImportSession, 'host' | 'port'>) => (s.port && s.port !== 22 ? `${s.host}:${s.port}` : s.host)

/** Plain words for the errors the import routes answer with. */
export function importErrorText(code: string | undefined, fallback: string): string {
  switch (code) {
    case 'dpapi': return 'This Solar-PuTTY file was exported without a password, so it is locked to the Windows account that made it. Export again from Solar-PuTTY with a password, then choose that file.'
    case 'password-required': return 'This Solar-PuTTY file is protected. Enter the password it was exported with.'
    case 'wrong-password': return 'That password does not open this file.'
    case 'unknown-format': return 'This is not a PuTTY .reg export or a Solar-PuTTY .dat or .json export.'
    case 'wrong-passphrase': return 'That passphrase is wrong.'
    case 'passphrase-required': return 'This key is encrypted. Enter its passphrase.'
    case 'username-required': return 'Enter the user name to sign in with.'
    default: return fallback
  }
}

export const isSessionFile = (name: string) => /\.(reg|dat|json)$/i.test(name)
export const isKeyFile = (name: string) => /\.ppk$/i.test(name)
