// The real connections for lib/static-git.ts: the vault, the stored site records, the saved GitLab connection.
import { getProviderCredentials, setCredentials, deleteProviderCredentials } from './credentials'
import { auditCredentialUse } from './audit'
import { getSite, recordSite } from './sites'
import { savedPublicUrl } from './notify/public-url'
import { effectivePublicUrl, resolvesPrivate } from './notify/service'
import { realConnection } from './gitlab/client'
import { realRun } from '../routes/sites'
import type { StaticGitDeps } from './static-git'

const vaultItem = (siteId: string) => ['site-git', siteId] as const

export function realStaticGitDeps(): StaticGitDeps {
  return {
    gitlab: realConnection,
    run: realRun,
    vaultGet: async id => (await getProviderCredentials(...vaultItem(id))) as any,
    vaultSet: async (id, v) => { await setCredentials(...vaultItem(id), v) },
    vaultClear: async id => { await deleteProviderCredentials(...vaultItem(id)) },
    save: recordSite,
    load: getSite,
    // The saved Settings address, else the install's HYPERPROX_PUBLIC_URL (the same rule notifications use).
    publicUrl: () => effectivePublicUrl(process.env, savedPublicUrl()),
    isPrivate: resolvesPrivate,
    now: Date.now,
    audit: auditCredentialUse,
    // GitLab's test delivery is quick; a hook that has not arrived in a few seconds is treated as unreachable.
    hookArrived: async (id, since) => {
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 1000))
        if (((await getSite(id))?.git?.lastHookAt ?? 0) >= since) return true
      }
      return false
    },
    spawn: p => { void p.catch(() => {}) },
    // Any answer over TLS with a certificate Node accepts counts: a refused port, a timeout or a bad certificate does not.
    httpsAnswers: async origin => {
      try { await fetch(`${origin}/users/sign_in`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(5000) }); return true } catch { return false }
    },
  }
}
