// Shapes shared by the Deck's session importers (PuTTY .reg and Solar-PuTTY .dat).

export interface ImportSession {
  /** Stable within one file, so the browser can pick sessions and the server can find them again on import. */
  key:      string
  name:     string
  host:     string
  port:     number
  user?:    string
  folder?:  string
  charset?: string
  /** The key file's base name only (the Windows path is dropped). */
  keyFile?: string
  existing?: { id: string; name: string }
}

export interface ParsedSessions {
  format:  'putty-reg' | 'solar-putty'
  sessions: ImportSession[]
  skipped: Array<{ name: string; reason: string }>
  notes:   string[]
}

export type ImportErrorCode = 'unknown-format' | 'password-required' | 'wrong-password' | 'dpapi' | 'corrupt'

export class ImportError extends Error {
  constructor(public code: ImportErrorCode, message: string) { super(message); this.name = 'ImportError' }
}
