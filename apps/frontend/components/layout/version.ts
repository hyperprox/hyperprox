// The product version as the browser shows it: "v0.2.0-alpha (1a2b3c4)".
// Both parts are injected by next.config.js at build time; the commit is empty
// when the build had no git history to read.
export const APP_VERSION = process.env.NEXT_PUBLIC_APP_VERSION || 'unknown'
export const GIT_SHA     = process.env.NEXT_PUBLIC_GIT_SHA || ''
/** `git describe --tags --always` at build time ("v0.2.0-alpha-12-g1a2b3c4"); '' when unknown. */
export const GIT_DESCRIBE = process.env.NEXT_PUBLIC_GIT_DESCRIBE || ''

// Read at call time (Next.js still inlines the literal process.env.NEXT_PUBLIC_* reads at build time), so a
// test that changes the environment sees the change without depending on a fresh module instance.
export function versionLabel(): string {
  const version = process.env.NEXT_PUBLIC_APP_VERSION || 'unknown'
  const sha = process.env.NEXT_PUBLIC_GIT_SHA || ''
  const v = version === 'unknown' ? 'dev' : `v${version}`
  return sha ? `${v} (${sha})` : v
}
