// What a plug-in's Save and test answers (POST /api/plugins/:id/test, apps/api/src/lib/plugin-test-reason.ts), and
// what the settings dialog shows from it. Pure, so it is tested without a browser.

export type TestKind =
  | 'unreachable' | 'scheme' | 'tls' | 'key-refused' | 'permission' | 'not-the-app' | 'version' | 'redirect'
  | 'not-configured' | 'other'

export interface TestProblem {
  kind: TestKind
  error: string
  fix: string
  permission?: string
  tryAddress?: { url: string; setting: string }
}

export interface TestAnswer {
  ok: boolean
  kind?: TestKind
  error?: string
  fix?: string
  code?: string
  permission?: string
  tryAddress?: { url: string; setting: string }
  rows?: Array<{ label: string; value: string; tone?: string }>
}

/** The heading over a problem, by kind: what a person would call it. */
export const KIND_TITLE: Record<TestKind, string> = {
  'unreachable': 'Could not reach it',
  'scheme': 'http or https?',
  'tls': 'Certificate problem',
  'key-refused': 'Key refused',
  'permission': 'Missing permission',
  'not-the-app': 'Not the expected app',
  'version': 'Version not supported',
  'redirect': 'Address redirects',
  'not-configured': 'Not set up yet',
  'other': 'The test failed',
}

/** The problem to show after a save, or null when the test passed (or the plug-in simply is not set up yet). */
export function testProblem(a: TestAnswer | null | undefined, fallback = 'The test did not answer.'): TestProblem | null {
  if (!a) return { kind: 'other', error: fallback, fix: 'Try again in a minute.' }
  if (a.ok) return null
  if (a.code === 'not_configured' || a.code === 'credential_required') return null
  const kind = (a.kind && a.kind in KIND_TITLE ? a.kind : 'other') as TestKind
  return {
    kind,
    error: a.error || fallback,
    fix: a.fix || 'Check the address and key.',
    ...(a.permission ? { permission: a.permission } : {}),
    ...(a.tryAddress?.url && a.tryAddress.setting ? { tryAddress: a.tryAddress } : {}),
  }
}

/** The host part of an offered address, for the button ("Use 100.101.102.103:2283 instead"). */
export function addressLabel(url: string): string {
  try { return new URL(url).host } catch { return url }
}

/** Rows a passing test marked "Limited": the plug-in connected, with less. */
export function limitedRows(a: TestAnswer | null | undefined): string[] {
  return (a?.rows ?? []).filter(r => r.label === 'Limited').map(r => r.value)
}
