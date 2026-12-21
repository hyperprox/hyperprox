// An in-memory stand-in for the vault, for the MeshCentral connection store. Invented values only.
import { ConnectionStore, type CredentialIO } from '../../src/lib/meshcentral/connections'

export function memIO(seed: Record<string, Record<string, string>> = {}): CredentialIO & { data: Map<string, Map<string, string>> } {
  const data = new Map<string, Map<string, string>>(Object.entries(seed).map(([p, v]) => [p, new Map(Object.entries(v))]))
  const bag = (p: string) => { let m = data.get(p); if (!m) { m = new Map(); data.set(p, m) } return m }
  return {
    data,
    get: async (_c, p, k) => data.get(p)?.get(k) ?? null,
    set: async (_c, p, k, v) => { bag(p).set(k, v) },
    del: async (_c, p, k) => { data.get(p)?.delete(k) },
    remove: async (_c, p) => { data.delete(p) },
  }
}

export const memStore = (seed: Record<string, Record<string, string>> = {}) => { const io = memIO(seed); return { io, store: new ConnectionStore(io) } }
