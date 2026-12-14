// =============================================================================
//  HyperProx — TurnKey first boot, without a console
//
//  A TurnKey appliance asks its questions (root password, the app's admin password and email, the domain, security
//  updates, TKLBAM) on the console the first time it boots. HyperProx answers them in advance with TurnKey's own
//  inithooks preseed, /etc/inithooks.conf, written into the stopped container's disk before it starts, then checks
//  the outcome from inside: the app's port answers and the root password it was given is the one on the account.
//
//  Pure: this builds the file and the scripts and reads their output. wizard.ts runs them on the node, and every
//  script reaches a secret only on stdin (a here-document), never on a command line.
// =============================================================================

import { packageOf } from '../turnkey/model'

export const isTurnkeyTemplate = (file: string): boolean => /(^|[-_/])turnkey-[a-z0-9-]+_\d/i.test(file)

/** Cores, memory and disk by appliance. TurnKey publishes no recommendation, so the small default is HyperProx's
 *  Catalogue standard for a web app and the few that are known to need more are listed. */
const SIZES: Record<string, { cores: number; memoryMb: number; diskGb: number }> = {
  gitlab: { cores: 2, memoryMb: 4096, diskGb: 20 },
  nextcloud: { cores: 2, memoryMb: 2048, diskGb: 16 },
  mattermost: { cores: 2, memoryMb: 2048, diskGb: 12 },
  odoo: { cores: 2, memoryMb: 2048, diskGb: 16 },
  discourse: { cores: 2, memoryMb: 2048, diskGb: 16 },
  jellyfin: { cores: 2, memoryMb: 2048, diskGb: 12 },
  core: { cores: 1, memoryMb: 512, diskGb: 4 },
}
export function turnkeySize(file: string): { cores: number; memoryMb: number; diskGb: number } {
  return SIZES[packageOf(file)] ?? { cores: 1, memoryMb: 1024, diskGb: 8 }
}

export interface FirstBoot {
  rootPass: string; appPass: string; dbPass: string
  appEmail: string; appDomain: string
  /** Install Debian's security updates during the first boot (FORCE), or leave them for the appliance panel (SKIP). */
  securityUpdates: boolean
  /** Keys only one appliance reads. Names are upper-case words; values are plain text. */
  extra?: Record<string, string>
}

const PLAIN = /^[A-Za-z0-9@._:/+=,-]{1,200}$/
const KEY = /^[A-Z][A-Z0-9_]{1,30}$/
const DOMAIN = /^(?=.{1,253}$)([A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)(\.[A-Za-z0-9]([A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/
export const EMAIL = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,190}\.[A-Za-z]{2,}$/

export const validEmail = (s: string) => EMAIL.test(s)
export const validDomain = (s: string) => DOMAIN.test(s)

/**
 * The preseed file. Every key a TurnKey firstboot script may ask for is answered, so none falls back to a prompt:
 * ROOT_PASS, DB_PASS (the database appliances' own), APP_PASS, APP_EMAIL, APP_DOMAIN, SEC_UPDATES, and HUB_APIKEY=SKIP
 * (TKLBAM's Hub link, which is skipped; backups are Proxmox's). A key an appliance does not read is ignored by it.
 */
export function inithooksConf(f: FirstBoot): string {
  for (const [k, v] of Object.entries({ rootPass: f.rootPass, appPass: f.appPass, dbPass: f.dbPass })) {
    if (!/^[A-Za-z0-9_-]{12,80}$/.test(v)) throw new Error(`The generated ${k} is not a plain password.`)
  }
  if (!validEmail(f.appEmail)) throw new Error('The admin email is not an email address.')
  if (!validDomain(f.appDomain) && f.appDomain !== 'DEFAULT') throw new Error('The domain is not a valid name.')
  const lines = [
    `export ROOT_PASS='${f.rootPass}'`,
    `export DB_PASS='${f.dbPass}'`,
    `export APP_PASS='${f.appPass}'`,
    `export APP_EMAIL='${f.appEmail}'`,
    `export APP_DOMAIN='${f.appDomain}'`,
    `export SEC_UPDATES='${f.securityUpdates ? 'FORCE' : 'SKIP'}'`,
    `export HUB_APIKEY='SKIP'`,
  ]
  for (const [k, v] of Object.entries(f.extra ?? {})) {
    if (!KEY.test(k) || ['ROOT_PASS', 'DB_PASS', 'APP_PASS', 'APP_EMAIL', 'APP_DOMAIN', 'SEC_UPDATES', 'HUB_APIKEY'].includes(k)) throw new Error(`${k} is not an extra first-boot key.`)
    if (!PLAIN.test(v)) throw new Error(`The value of ${k} has characters a first-boot file cannot carry safely.`)
    lines.push(`export ${k}='${v}'`)
  }
  return lines.join('\n') + '\n'
}

/** The same file with every value hidden, for the plan and the log. */
export const redactedConf = (conf: string): string => conf.replace(/^(export [A-Z0-9_]+=).*$/gm, '$1…')

/**
 * A node script: mount the stopped container's disk, write /etc/inithooks.conf owned by the container's own root
 * (read from /etc's owner, so it is right for an unprivileged container's shifted ids), mode 0600, unmount.
 * Prints "@@hpx conf written" last. The file arrives on stdin of the node's shell, inside the here-document.
 */
export function writeConfScript(vmid: number, conf: string): string {
  if (!Number.isInteger(vmid) || vmid < 100) throw new Error('Bad container id.')
  if (conf.includes('HPX_CONF_EOF')) throw new Error('The file cannot carry its own terminator.')
  return [
    'set -u',
    `ID=${vmid}`,
    'ROOT=/var/lib/lxc/$ID/rootfs',
    'pct mount $ID >/dev/null || { echo "@@hpx mount failed"; exit 2; }',
    'trap \'pct unmount $ID >/dev/null 2>&1\' EXIT',
    '[ -d "$ROOT/etc" ] || { echo "@@hpx no etc"; exit 3; }',
    'U=$(stat -c %u "$ROOT/etc"); G=$(stat -c %g "$ROOT/etc")',
    'umask 077',
    'cat > "$ROOT/etc/inithooks.conf" <<\'HPX_CONF_EOF\'',
    conf.trimEnd(),
    'HPX_CONF_EOF',
    'chown "$U:$G" "$ROOT/etc/inithooks.conf"; chmod 600 "$ROOT/etc/inithooks.conf"',
    '[ -s "$ROOT/etc/inithooks.conf" ] || { echo "@@hpx empty"; exit 4; }',
    'echo "@@hpx conf written"',
  ].join('\n')
}

export const confWritten = (out: string, code: number): boolean => code === 0 && /@@hpx conf written/.test(out)

/**
 * A node script that looks inside the running container: has first boot finished (the preseed file is consumed), what
 * answers on 443 and 80, and whether the root account's hash matches the password it was given. The password goes
 * in the here-document only. Output lines: "##CONF present|gone", "##HTTP <scheme> <port> <status>", "##ROOT ok|bad|unknown".
 */
export function checkScript(vmid: number, rootPass: string): string {
  if (!Number.isInteger(vmid) || vmid < 100) throw new Error('Bad container id.')
  if (!/^[A-Za-z0-9_-]{12,80}$/.test(rootPass)) throw new Error('Bad password.')
  const inner = [
    'if [ -s /etc/inithooks.conf ]; then echo "##CONF present"; else echo "##CONF gone"; fi',
    'for p in 443 80; do',
    '  if [ $p = 443 ]; then s=https; else s=http; fi',
    '  c=$(curl -sk -o /dev/null -w "%{http_code}" --max-time 8 "$s://127.0.0.1:$p/" 2>/dev/null || true)',
    '  echo "##HTTP $s $p ${c:-000}"',
    'done',
    `PW='${rootPass}'`,
    'h=$(awk -F: \'$1=="root"{print $2}\' /etc/shadow 2>/dev/null)',
    'if [ -z "$h" ] || ! command -v perl >/dev/null 2>&1; then echo "##ROOT unknown"; else',
    '  r=$(PW="$PW" H="$h" perl -e \'my $c=crypt($ENV{PW},$ENV{H}); print((!defined($c) || substr($c,0,1) ne chr(36)) ? "unknown" : ($c eq $ENV{H} ? "ok" : "bad"))\' 2>/dev/null || echo unknown)',
    '  echo "##ROOT ${r:-unknown}"',
    'fi',
  ].join('\n')
  return [`pct exec ${vmid} -- bash -s <<'HPX_GUEST_EOF'`, inner, 'HPX_GUEST_EOF'].join('\n')
}

export interface Check {
  /** The preseed file is gone or emptied (TurnKey empties it once it has run): first boot has run. */
  firstBootDone: boolean
  /** The best answer from the web ports: scheme, port and status; null when nothing answered. */
  web: { scheme: 'http' | 'https'; port: number; status: number } | null
  root: 'ok' | 'bad' | 'unknown'
}

export function parseCheck(out: string): Check {
  const c: Check = { firstBootDone: false, web: null, root: 'unknown' }
  for (const raw of String(out ?? '').split('\n')) {
    const m = /^##([A-Z]+) (.*)$/.exec(raw.trim())
    if (!m) continue
    if (m[1] === 'CONF') c.firstBootDone = m[2].trim() === 'gone'
    else if (m[1] === 'ROOT') c.root = m[2].trim() === 'ok' ? 'ok' : m[2].trim() === 'bad' ? 'bad' : 'unknown'
    else if (m[1] === 'HTTP') {
      const [scheme, port, status] = m[2].trim().split(/\s+/)
      const st = Number(status)
      if ((scheme === 'http' || scheme === 'https') && st >= 200 && st < 500 && !c.web) c.web = { scheme, port: Number(port), status: st }
    }
  }
  return c
}

/** The check passes when the app answers and the root login is not wrong. First boot being finished is reported
 *  separately: a preseed that was never consumed is the usual sign TurnKey did not read it. */
export function checkProblem(c: Check): string | null {
  if (c.root === 'bad') return 'The root password on the appliance is not the one HyperProx generated, so its first-boot setup did not take the preseed.'
  if (!c.web) return 'The appliance has not answered on its web ports (443, 80).'
  return null
}
