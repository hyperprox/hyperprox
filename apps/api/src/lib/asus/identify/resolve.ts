// =============================================================================
//  HyperProx — device identity: put every source together
//
//  One function, pure: everything known about one device in, the best name and a plain "how we know" out. The order
//  of names is the order of trust:
//    1. a name a person gave it in HyperProx;
//    1b. a machine of the cluster HyperProx manages (a Proxmox node or guest), by address, named from the inventory;
//    2. a real host name: the router's DHCP lease, the ASUS client list's nickname or name;
//    3. what another HyperProx connection calls it (Home Assistant, Plex or Tautulli);
//    4. a probe's answer (only when probing is on for the network);
//    5. what its software and maker say it is ("Samsung Galaxy phone", "Windows PC"), marked as a guess;
//    6. the maker alone, then a private Wi-Fi address, then nothing.
//  Anything below 2 is a suggestion, never a name: the card still asks to be named.
//  Nothing here contains a MAC or an IP in its text, so the answer is safe to show every role.
// =============================================================================

import { KIND_WORD, isKind, type Kind } from './kinds'
import { fromModel } from './models'
import { fromAsusType, fromClassId, fromDpi, fromHostname, fromVendor, isPlaceholderName, type Guess } from './fingerprint'
import { isPrivateMac, lookupVendor, shortVendor } from './oui'

export interface Lease { hostName?: string | null; clientId?: string | null; classId?: string | null; comment?: string | null }
export interface OtherHit { name?: string | null; kind?: Kind | null; make?: string | null; model?: string | null; os?: string | null; text?: string | null }
/** A machine HyperProx already knows from its cluster inventory: a Proxmox node or a guest. */
export interface HostHit { name: string; role: 'node' | 'guest' }
export interface UserNamed { name: string; kind?: Kind | null; owner?: string | null; room?: string | null }
export interface AsusFields {
  name: string | null; nick: string | null; vendor: string | null
  type: string | null; dpiType: string | null; dpiDevice: string | null; isPrinter: boolean
}

export interface IdentifyInput {
  mac: string | null
  connection: 'wired' | 'wifi' | 'unknown'
  band: string | null
  asus: AsusFields | null
  lease?: Lease | null
  ha?: OtherHit | null
  plex?: OtherHit | null
  /** The cluster inventory's answer for this address: a node or guest HyperProx runs or manages. */
  host?: HostHit | null
  probe?: OtherHit | null
  user?: UserNamed | null
  /** This device is a unit of the router's own AiMesh (matched by MAC): the main unit's list gives its name and model. */
  meshUnit?: { name: string; model: string | null; main: boolean } | null
}

export type NameFrom = 'you' | 'lease' | 'asus' | 'home-assistant' | 'plex' | 'cluster' | 'probe' | 'fingerprint' | 'maker' | 'private' | 'aimesh' | 'none'

export interface Identity {
  name: string
  nameFrom: NameFrom
  /** One plain line: how the name (and type) is known, "guess" when it is one. */
  how: string
  kind: Kind | null
  kindGuess: boolean
  os: string | null
  make: string | null
  /** The address is a made-up one (the "private Wi-Fi address" setting). */
  privateMac: boolean
  /** A person has not named it and no real host name was found: it belongs in "Unnamed devices". */
  needsName: boolean
  /** What "accept suggested names" would save, null when there is nothing better than "unidentified". */
  suggestion: { name: string; kind: Kind | null } | null
  owner: string | null
  room: string | null
  /** Each source's answer, in order, for the "how we know" detail. */
  sources: Array<{ source: string; said: string }>
  /** What the model name says it is, when one was recognised: "TP-Link Kasa smart plug (HS105)". Null otherwise. */
  line: string | null
}

const clean = (v: unknown, max = 60): string | null => {
  if (typeof v !== 'string') return null
  const s = v.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, max)
  return s || null
}

/** A name that is really an address, a vendor or a placeholder is not a name a person would recognise. */
function realName(n: string | null, vendors: Array<string | null>): string | null {
  if (!n) return null
  if (/^[0-9a-f]{2}([:\-. ]?[0-9a-f]{2}){5}$/i.test(n) || /\b\d{1,3}(\.\d{1,3}){3}\b/.test(n)) return null
  if (/^(unknown|unknown device|\*|localhost)$/i.test(n)) return null
  const flat = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, '')
  const f = flat(n)
  for (const v of vendors) {
    if (!v) continue
    for (const x of [v, shortVendor(v)]) { const g = x ? flat(x) : ''; if (g && (f === g || (f.length >= 4 && g.startsWith(f)))) return null }
  }
  return n
}

export function identify(i: IdentifyInput): Identity {
  // An AiMesh unit is known by its MAC from the main unit's list: its location name and model, never a prompt to name it.
  if (i.meshUnit) {
    const u = i.meshUnit
    return {
      name: u.name, nameFrom: 'aimesh', how: `AiMesh ${u.main ? 'main unit' : 'node'}; the router gives its name and model`,
      kind: u.main ? 'router' : 'ap', kindGuess: false, os: null, make: 'ASUS', privateMac: false, needsName: false, suggestion: null,
      owner: null, room: null, line: u.model, sources: [{ source: 'AiMesh list', said: `${u.main ? 'main unit' : 'node'} “${u.name}”${u.model ? ` (${u.model})` : ''}` }],
    }
  }
  const privateMac = isPrivateMac(i.mac)
  const ouiVendor = lookupVendor(i.mac)
  const asusVendor = clean(i.asus?.vendor)
  const vendorLong = ouiVendor ?? asusVendor
  const maker = shortVendor(vendorLong)
  const sources: Identity['sources'] = []
  // No line of evidence may carry an address (a certificate name or page title can be one): they are shown to every role.
  const noAddr = (t: string) => t.replace(/\b\d{1,3}(\.\d{1,3}){3}\b/g, '(address)').replace(/([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/gi, '(address)')
  const say = (source: string, said: string | null | undefined) => { if (said) sources.push({ source, said: noAddr(said) }) }
  const hostName = realName(clean(i.host?.name, 80), [])
  // A machine the cluster inventory knows is not a Plex player: a transcoder or tuner on a server shows its address in sessions.
  const plexHit = hostName ? null : i.plex
  const haName = realName(clean(i.ha?.name), [ouiVendor, asusVendor]), plexName = realName(clean(plexHit?.name), [ouiVendor, asusVendor]), probeName = realName(clean(i.probe?.name), [ouiVendor, asusVendor])

  const leaseHost = realName(clean(i.lease?.hostName), [ouiVendor, asusVendor])
  const asusNick = realName(clean(i.asus?.nick), [ouiVendor, asusVendor])
  const asusName = realName(clean(i.asus?.name), [ouiVendor, asusVendor])
  say('Router (DHCP lease)', leaseHost ? `host name “${leaseHost}”` : i.lease ? 'a lease, but no host name' : null)
  say('Router (DHCP vendor class)', clean(i.lease?.classId, 40) ? `“${clean(i.lease?.classId, 40)}”` : null)
  say('ASUS client list', [asusNick && `nickname “${asusNick}”`, asusName && `name “${asusName}”`, clean(i.asus?.dpiType, 40) && `identifies it as “${clean(i.asus?.dpiType, 40)}”`, clean(i.asus?.dpiDevice, 40) && `device “${clean(i.asus?.dpiDevice, 40)}”`].filter(Boolean).join(', ') || null)
  say('Cluster inventory', hostName ? `${i.host?.role === 'node' ? 'Proxmox node' : 'guest'} “${hostName}”` : null)
  say('Home Assistant', haName ? `calls it “${haName}”${i.ha?.model ? ` (${clean(i.ha.model)})` : ''}` : null)
  say('Plex', plexName ? `player named “${plexName}”${plexHit?.os ? ` on ${clean(plexHit.os)}` : ''}` : null)
  say('Probe', clean(i.probe?.text, 80) ?? clean(i.probe?.name))
  say('Maker (address block)', maker ? `registered to ${maker}` : privateMac ? 'a private (made-up) Wi-Fi address has no maker' : null)

  // What the software and the maker say it is, strongest evidence first.
  const guesses: Guess[] = []
  const push = (g: Guess | null) => { if (g) guesses.push(g) }
  push(fromClassId(i.lease?.classId))
  push(fromAsusType(i.asus?.type))
  push(i.asus?.isPrinter ? { kind: 'printer', label: 'Printer', via: 'the ASUS router lists it as a printer', strong: true } : null)
  const hostNames = [leaseHost, asusNick, asusName, clean(i.lease?.hostName), clean(i.asus?.name), clean(i.ha?.name), clean(plexHit?.name)]
  const models = hostNames.map(h => fromModel(h, vendorLong)).filter((g): g is NonNullable<typeof g> => !!g)
  const modelGuess = models.find(g => g.strong) ?? models[0] ?? null
  push(modelGuess)
  push(fromDpi([i.asus?.dpiDevice, i.asus?.dpiType].filter(Boolean).join(' ')))
  for (const h of hostNames) push(fromHostname(h))
  push(fromVendor(vendorLong))
  const other = i.ha ?? plexHit ?? i.probe
  const otherKind = i.probe?.kind ?? i.ha?.kind ?? plexHit?.kind ?? null
  if (otherKind) guesses.unshift({ kind: otherKind, os: other?.os ?? undefined, make: other?.make ?? undefined, via: i.ha?.kind ? 'Home Assistant' : plexHit?.kind ? 'Plex' : 'a probe', strong: true })
  if (hostName) guesses.unshift({ kind: 'server', via: 'the cluster inventory', strong: true })

  const best = guesses.find(g => g.strong) ?? guesses[0] ?? null
  const withKind = guesses.find(g => g.kind && g.strong) ?? guesses.find(g => g.kind) ?? null
  const withOs = guesses.find(g => g.os) ?? null
  const kindFromUser = i.user?.kind && isKind(i.user.kind) ? i.user.kind : null
  let kind: Kind | null = kindFromUser ?? withKind?.kind ?? null
  let kindGuess = kindFromUser ? false : !(withKind?.strong ?? false)
  let kindHow = kindFromUser ? 'you set the type' : withKind ? `from ${withKind.via}` : ''
  const os = withOs?.os ?? null
  const make = best?.make ?? maker ?? null

  // A private address says nothing about the make: a phone, tablet or laptop is the honest last-resort type.
  let privateLast = false
  if (!kind && privateMac && i.connection === 'wifi') { kind = 'phone'; kindGuess = true; kindHow = 'a private Wi-Fi address is almost always a phone, tablet or laptop'; privateLast = true }

  // The label a guess would give the device: the strongest rule that has one.
  const labelFrom = guesses.find(g => g.label && g.strong) ?? guesses.find(g => g.label) ?? null
  let guessLabel = labelFrom?.label ?? null
  if (guessLabel && os && /^(Android device|Linux device)$/.test(guessLabel) && !guessLabel.includes(os)) guessLabel = `${guessLabel} (${os})`
  if (guessLabel && make && /^(Phone|TV|Printer|Camera|Smart light|Audio device|Storage box|Network equipment|Appliance|Thermostat)$/i.test(guessLabel) && !guessLabel.startsWith(make)) guessLabel = `${make} ${guessLabel.toLowerCase()}`

  const fallback = privateMac ? 'Private Wi-Fi address (phone, tablet or laptop)'
    : maker ? `${maker} device` : 'Unidentified device'

  let name: string, nameFrom: NameFrom, how: string
  let needsName = true
  const placeholderHost = [leaseHost, asusNick, asusName].find(n => n && isPlaceholderName(n)) ?? null
  const realHost = [leaseHost, asusNick, asusName].find(n => n && !isPlaceholderName(n)) ?? null

  if (i.user?.name) {
    name = i.user.name; nameFrom = 'you'; how = 'you named it'; needsName = false
  } else if (hostName) {
    name = i.host?.role === 'node' ? `Proxmox node ${hostName}` : hostName; nameFrom = 'cluster'
    how = i.host?.role === 'node' ? 'a Proxmox node of your cluster' : 'a guest in your cluster'; needsName = false
  } else if (leaseHost && !isPlaceholderName(leaseHost)) {
    name = leaseHost; nameFrom = 'lease'; how = 'name from the router’s DHCP lease'; needsName = false
  } else if (realHost) {
    name = realHost; nameFrom = 'asus'; how = asusNick === realHost ? 'nickname set on the ASUS router' : 'name the ASUS router learned'; needsName = false
  } else if (haName) {
    name = haName; nameFrom = 'home-assistant'; how = 'name in Home Assistant'; needsName = false
  } else if (plexName && !isPlaceholderName(plexName)) {
    name = plexName; nameFrom = 'plex'; how = 'player name reported by Plex'; needsName = false
  } else if (probeName) {
    name = probeName; nameFrom = 'probe'; how = 'asked the device itself (probe)'
  } else if (guessLabel) {
    name = guessLabel; nameFrom = 'fingerprint'
    how = `${labelFrom?.strong ? 'identified from' : 'guess from'} ${labelFrom?.via}${placeholderHost ? ` (“${placeholderHost}”)` : ''}`
    if (!labelFrom?.strong && /tuya|espressif|smart ?life|beken/i.test(vendorLong ?? '')) how = `from its maker; ${/espressif/i.test(vendorLong ?? '') ? 'Espressif' : /beken/i.test(vendorLong ?? '') ? 'Beken' : 'Tuya'} makes the Wi-Fi chip in many smart plugs, lights and fans — rename it to say which`
  } else if (maker && !privateMac) {
    const w = kind ? KIND_WORD[kind] : null
    name = w ? `${maker} ${w}` : `${maker} device`; nameFrom = 'maker'; how = kind ? 'guess from the maker' : 'only the maker is known'
  } else if (placeholderHost) {
    name = placeholderHost; nameFrom = 'lease'; how = 'a placeholder host name; the device did not give a real one'
  } else {
    name = fallback; nameFrom = privateMac ? 'private' : 'none'
    how = privateMac ? 'private Wi-Fi address: the phone made it up for this network, so it can change; name it to keep track' : 'nothing it tells the router identifies it'
  }

  if (modelGuess && nameFrom !== 'fingerprint') how += `; type ${modelGuess.strong ? 'identified' : 'a guess'} from ${modelGuess.via}`

  // A made-up address plus a host name: tie them, since the host name is what stays the same.
  if (privateMac && nameFrom !== 'you' && (leaseHost || asusNick || asusName)) how += '; the address is private and can change, the name is what to trust'

  const suggest = !i.user?.name && needsName && nameFrom !== 'private' && nameFrom !== 'none' && !privateLast && name !== fallback
  return {
    name, nameFrom, kind, kindGuess: kind ? kindGuess : false, os: os ?? null, make,
    privateMac, needsName, owner: i.user?.owner ?? null, room: i.user?.room ?? null,
    suggestion: suggest ? { name, kind } : null, line: modelGuess?.line ?? null,
    how: noAddr(how),
    sources: [...(kindHow ? [{ source: 'Type', said: `${kind ? KIND_WORD[kind] : ''}${kindGuess ? ' (guess)' : ''}: ${kindHow}` }] : []), ...sources],
  }
}
