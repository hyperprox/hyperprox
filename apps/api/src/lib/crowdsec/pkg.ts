// =============================================================================
//  HyperProx — CrowdSec: the package manager, as one small interface
//
//  Every network install step that adds, installs or removes a package goes through here, so a RHEL-family (dnf)
//  path can be added beside apt without touching the install scripts. apt is the one implemented today; dnf is
//  detected and refused in plain words. Each function returns shell lines for a script that defines fail() and $LOG.
// =============================================================================

import { repositoryLines } from './install'

export type PackageManagerId = 'apt' | 'dnf'

export interface PackageManager {
  id: PackageManagerId
  /** True when HyperProx can install with it today. */
  supported: boolean
  /** Adds CrowdSec's own package repository (signing key checked) and refreshes the package lists. */
  repository(): string[]
  install(pkgs: string[], why: string): string[]
  /** Removes packages and their config; never fails the script (already gone is fine). */
  purge(pkgs: string[]): string[]
}

const PKG = /^[a-z0-9][a-z0-9.+-]{0,80}$/
const names = (pkgs: string[]) => {
  for (const p of pkgs) if (!PKG.test(p)) throw new Error(`Refused: "${p}" is not a package name.`)
  return pkgs.join(' ')
}

export const apt: PackageManager = {
  id: 'apt',
  supported: true,
  repository: () => repositoryLines(),
  install: (pkgs, why) => [`apt-get install -y -qq ${names(pkgs)} >>"$LOG" 2>&1 || fail ${JSON.stringify(why)}`],
  purge: pkgs => [`apt-get purge -y -qq ${names(pkgs)} >>"$LOG" 2>&1 || true`],
}

export const dnf: PackageManager = {
  id: 'dnf',
  supported: false,
  repository: () => ['fail "RHEL-family containers are not supported yet"'],
  install: (_p, why) => [`fail ${JSON.stringify(why)}`],
  purge: pkgs => [`dnf remove -y -q ${names(pkgs)} >>"$LOG" 2>&1 || true`],
}

export const PACKAGE_MANAGERS: Record<PackageManagerId, PackageManager> = { apt, dnf }

/** A shell line that prints "CSX1 pm apt" or "CSX1 pm dnf" (or nothing) for the inspect step. */
export const detectLine = 'if command -v apt-get >/dev/null 2>&1; then echo "CSX1 pm apt"; elif command -v dnf >/dev/null 2>&1; then echo "CSX1 pm dnf"; fi'

export function parsePackageManager(out: string): PackageManagerId | null {
  const m = /^CSX1 pm (apt|dnf)$/m.exec(out)
  return m ? m[1] as PackageManagerId : null
}
