// Production wiring for the operator: Prisma store, the vault for keys, callStructured for transport.
import { getCredential, setCredential, deleteCredential } from '../../credentials'
import { callStructured, setCloudGuard, type CallUsage } from '../providers'
import { isUnlocked } from '../../vault/state'
import { auditOrThrow } from '../../audit'
import { pickLocalKey } from './local-health'
import { PrismaOperatorStore } from './store'
import { liveLocalDeps } from './local-control-live'
import { OperatorService } from './service'
import { setOperatorDeps, type TierCall } from './router'
import { PrismaPlaybookStore, type PlaybookStore } from './playbook-store'
import { buildContext, playbookMatcher } from './context'
import { scoreTierOptions, withCooldown } from './tierscore'
import { readLive, type LiveReading } from './live'
import type { AskSource } from '../ask'

const LOCAL_KEY = ['ai', 'operator-local', 'api_key'] as const
const OPENAI_KEY = ['ai', 'openai', 'api_key'] as const

/** Sends one structured request to a tier. Local: the stored address and key, nothing global. Cloud: the Anthropic key. */
export function makeCall(baseUrl: () => Promise<string>, localKey: () => Promise<string> = async () => (await getCredential(...LOCAL_KEY)) ?? ''): TierCall {
  return async a => {
    let usage: CallUsage | null = null
    const onUsage = (u: CallUsage) => { usage = { inputTokens: (usage?.inputTokens ?? 0) + u.inputTokens, outputTokens: (usage?.outputTokens ?? 0) + u.outputTokens } }
    const req = { name: a.name, system: a.system, user: a.user, schema: a.schema, parse: (x: unknown) => x }
    if (a.tier === 'local') {
      void shared?.localControl()?.touch()
      const apiKey = await localKey()
      const value = await callStructured(req, undefined, undefined, {
        model: a.model, timeoutMs: a.timeoutMs ?? 330_000, onUsage, maxTokens: a.maxTokens,
        endpoint: { baseUrl: await baseUrl(), apiKey: apiKey || undefined, model: a.model },
      })
      return { value, usage }
    }
    const value = await callStructured(req, 'anthropic', undefined, { model: a.model, timeoutMs: a.timeoutMs, onUsage })
    return { value, usage }
  }
}

let shared: OperatorService | null = null
let handbook: PlaybookStore | null = null

export interface OperatorWiring {
  /** The read-only areas a question may be about (the Ask box's sources, plus Live TV). Read per question, in the asker's role. */
  sources?: () => AskSource[]
  /** Host and guest names to hide before anything goes to the cloud, beyond the addresses found in the text. */
  knownHosts?: () => Promise<string[]>
}

export function operatorService(prisma?: unknown, wiring: OperatorWiring = {}): OperatorService {
  if (shared) return shared
  if (!prisma) throw new Error('The AI operator needs the database.')
  const store = new PrismaOperatorStore(prisma as any)
  const book = handbookStore(prisma)
  const live = wiring.sources
    ? async (q: string, role?: string): Promise<LiveReading[]> => readLive(q, wiring.sources!(), { cacheKey: `operator:${role ?? ''}` })
    : undefined
  // When the setting says so, the key stored for the OpenAI-compatible provider (the own key only if none is stored); otherwise the local tier's own key.
  const localKeyValue = async (): Promise<string> => {
    const own = (await getCredential(...LOCAL_KEY)) ?? ''
    const useOpenai = (await store.getSettings()).localUseOpenaiKey
    return pickLocalKey(own, useOpenai ? (await getCredential(...OPENAI_KEY)) ?? '' : '', useOpenai)
  }
  shared = new OperatorService({
    store,
    call: makeCall(async () => (await store.getSettings()).localBaseUrl, localKeyValue),
    vaultUnlocked: () => isUnlocked(),
    localKey: localKeyValue,
    localKeyStored: async () => !!(await getCredential(...LOCAL_KEY)),
    openaiKeyStored: async () => !!(await getCredential(...OPENAI_KEY)),
    openaiHint: async () => ({ baseUrl: (await getCredential('ai', 'openai', 'base_url')) ?? '', model: (await getCredential('ai', 'openai', 'model')) ?? '' }),
    local: liveLocalDeps(localKeyValue),
    anthropicKeyStored: async () => !!(await getCredential('ai', 'anthropic', 'api_key')),
    saveLocalKey: v => setCredential(...LOCAL_KEY, v, true),
    clearLocalKey: () => deleteCredential(...LOCAL_KEY),
    audit: (action, resource, details) => auditOrThrow(action, resource, details),
    knownHosts: wiring.knownHosts,
    playbooks: book,
    matcher: playbookMatcher(book),
    // Log-probability tier scoring on the local model. Offline or unsure: null, and the router's own rules decide.
    scoreTier: withCooldown(async q => {
      const baseUrl = (await store.getSettings()).localBaseUrl
      return scoreTierOptions(q, { baseUrl, apiKey: (await localKeyValue()) || undefined })
    }),
    context: (q, who) => buildContext(q, { store: book, live: live ? x => live(x, who.role) : undefined }),
  })
  // "Local only" also keeps the other AI features (the assistant's plans) off the cloud providers.
  setCloudGuard(async provider => {
    if (!(await store.getSettings()).localOnly) return false
    if (provider === 'anthropic') return true
    // The OpenAI provider may be pointed at a server of your own: only the real cloud address is blocked.
    const base = (await getCredential('ai', 'openai', 'base_url')) ?? ''
    return !base || /^https?:\/\/api\.openai\.com(\/|$)/i.test(base)
  })
  // The chat-connector seam: askOperator() with no deps argument uses these.
  setOperatorDeps(shared.routerDeps())
  // Once a minute: a local model HyperProx started, idle past the setting, is unloaded so the GPU goes back to the others.
  const ctl = shared.localControl()
  if (ctl) setInterval(() => { void ctl.tick().catch(() => undefined) }, 60_000).unref()
  return shared
}

/** The handbook's store, for the playbook routes and the importer. */
export function handbookStore(prisma: unknown): PlaybookStore {
  return (handbook ??= new PrismaPlaybookStore(prisma as any))
}

export function currentOperatorService(): OperatorService | null { return shared }
/** Tests, and a build with no database. */
export function setOperatorService(s: OperatorService | null): void { shared = s }
