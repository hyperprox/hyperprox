// =============================================================================
//  HyperProx — Deck: "Enable hpx-open on this host?" answers, per person
//
//  The Deck asks once per host whether to install the file helper. "Never for this host" is kept here so it is not
//  asked again from any browser; "Not now" is only remembered by the browser for the day. One small JSON document per
//  person in the credential store (like the saved-session bookkeeping): host ids only, nothing secret.
// =============================================================================

import { getCredential, setCredential } from './credentials'
import { CREDENTIAL_CATEGORY } from './terminal-hosts'

const PROVIDER = 'helperchoice'
export const HELPER_CHOICES_MAX = 2000
const keyFor = (email: string) => email.toLowerCase().slice(0, 200) || 'anonymous'
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= 120

/** The hosts this person said "Never" for. */
export function normaliseHelperNever(raw: unknown): string[] {
  return Array.isArray(raw) ? [...new Set(raw.filter(isId))].slice(-HELPER_CHOICES_MAX) : []
}

export async function loadHelperNever(email: string): Promise<string[]> {
  const raw = await getCredential(CREDENTIAL_CATEGORY, PROVIDER, keyFor(email))
  if (!raw) return []
  try { return normaliseHelperNever(JSON.parse(raw)) } catch { return [] }
}

/** Record "Never" (never=true) or forget it (never=false) for one host. */
export async function setHelperNever(email: string, hostId: string, never: boolean): Promise<void> {
  const list = (await loadHelperNever(email)).filter(x => x !== hostId)
  if (never) list.push(hostId)
  await setCredential(CREDENTIAL_CATEGORY, PROVIDER, keyFor(email), JSON.stringify(normaliseHelperNever(list)), false)
}
