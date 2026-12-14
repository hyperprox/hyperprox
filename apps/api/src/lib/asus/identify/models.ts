// =============================================================================
//  HyperProx — device identity: models and product lines, from a host name and the maker
//
//  A smart plug, bulb or camera usually names itself by its model ("HS105", "KL110", "Tapo_C200", "Nest-Mini") and the
//  maker is in its MAC address block. This is a data table, one line per product family: add a line to teach it a new
//  device. Pure matching, no network.
//
//  How sure we are:
//    - the model name AND the maker agree: identified (strong);
//    - the model name alone, maker unknown: a guess;
//    - the maker is known and is a different one: no match (a name that looks like a model is only a coincidence);
//    - `byName`: the name is distinctive enough to be trusted without the maker ("homeassistant").
// =============================================================================

import type { Kind } from './kinds'
import type { Guess } from './fingerprint'

interface ModelRule {
  /** Brand and product line as a person says it: "TP-Link Kasa". */
  make: string
  /** The maker as written in the MAC address block. */
  vendor: RegExp
  /** What the host name looks like. Use a named group `m` to capture the model shown in brackets. */
  name: string
  kind: Kind
  /** "smart plug": shown after the make. */
  product: string
  /** Show the captured model after the product: "(HS105)". */
  showModel?: boolean
  /** Distinctive enough to be trusted on the name alone. */
  byName?: boolean
  /** The name alone is too common to mean anything: only match when the maker agrees. */
  needsMaker?: boolean
}

const TPLINK = /tp-?link/i
const KASA = 'TP-Link Kasa'
const TAPO = 'TP-Link Tapo'

const RULES: ModelRule[] = [
  // --- TP-Link Kasa: plugs, strips, switches, bulbs, cameras ---------------------------------------------------------
  { make: KASA, vendor: TPLINK, name: '(?<m>HS300|KP303|KP400)', kind: 'plug', product: 'smart power strip', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>HS1[0-9]{2}|KP1[0-9]{2}|EP[0-9]{2}|KP2[0-9]{2})', kind: 'plug', product: 'smart plug', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>HS210)', kind: 'switch', product: '3-way smart switch', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>HS220|KS230)', kind: 'switch', product: 'smart dimmer switch', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>HS2[0-9]{2}|KS2[0-9]{2})', kind: 'switch', product: 'smart light switch', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>KL4[0-9]{2}|KL9[0-9]{2})', kind: 'light', product: 'smart light strip', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>KL[0-9]{2,3}|LB[0-9]{3}|KB[0-9]{3})', kind: 'light', product: 'smart bulb', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>KC[0-9]{3}|EC[0-9]{2,3})', kind: 'camera', product: 'camera', showModel: true },
  { make: KASA, vendor: TPLINK, name: '(?<m>KH[0-9]{3})', kind: 'iot', product: 'smart hub', showModel: true },
  { make: KASA, vendor: TPLINK, name: 'kasa(?:[-_ ]?smart)?(?:[-_ ]?(?:plug|outlet))', kind: 'plug', product: 'smart plug' },
  { make: KASA, vendor: TPLINK, name: 'kasa(?:[-_ ]?smart)?[-_ ]?(?:switch|dimmer)', kind: 'switch', product: 'smart switch' },
  { make: KASA, vendor: TPLINK, name: 'kasa(?:[-_ ]?smart)?[-_ ]?(?:bulb|light)', kind: 'light', product: 'smart bulb' },
  // --- TP-Link Tapo (the model follows "tapo") -----------------------------------------------------------------------
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>C[0-9]{3}[A-Z]?)', kind: 'camera', product: 'camera', showModel: true },
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>P[0-9]{3}[A-Z]?)', kind: 'plug', product: 'smart plug', showModel: true },
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>L9[0-9]{2}|L[0-9]{3}S)', kind: 'light', product: 'smart light strip', showModel: true },
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>L[0-9]{3}[A-Z]?)', kind: 'light', product: 'smart bulb', showModel: true },
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>S[0-9]{3}[A-Z]?)', kind: 'switch', product: 'smart switch', showModel: true },
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>H[0-9]{3}[A-Z]?)', kind: 'iot', product: 'smart hub', showModel: true },
  { make: TAPO, vendor: TPLINK, name: 'tapo[-_ ]?(?<m>T[0-9]{3}[A-Z]?)', kind: 'sensor', product: 'sensor', showModel: true },
  // --- TP-Link / MikroTik / Ubiquiti network gear ---------------------------------------------------------------------
  { make: 'TP-Link Omada', vendor: TPLINK, name: '(?<m>EAP[0-9]{3}[A-Z-]*)', kind: 'ap', product: 'access point', showModel: true, needsMaker: true },
  { make: 'TP-Link Omada', vendor: TPLINK, name: '(?<m>ER[0-9]{3,4}|TL-R[0-9]{3,4})', kind: 'router', product: 'router', showModel: true, needsMaker: true },
  { make: 'TP-Link', vendor: TPLINK, name: '(?<m>TL-S[GF][0-9]{3,4}[A-Z]*|SG[0-9]{3,4}[A-Z]*)', kind: 'netswitch', product: 'network switch', showModel: true, needsMaker: true },
  { make: 'MikroTik', vendor: /mikrotik|routerboard/i, name: 'mikrotik|routerboard', kind: 'router', product: 'network device', byName: true },
  { make: 'MikroTik', vendor: /mikrotik|routerboard/i, name: '(?<m>cAP[a-z0-9 -]*|wAP[a-z0-9 -]*)', kind: 'ap', product: 'access point', needsMaker: true },
  { make: 'MikroTik', vendor: /mikrotik|routerboard/i, name: '(?<m>CRS[0-9]{3}|CSS[0-9]{3})', kind: 'netswitch', product: 'network switch', showModel: true, needsMaker: true },
  { make: 'MikroTik', vendor: /mikrotik|routerboard/i, name: '(?<m>hAP[a-z0-9 -]*|hEX[a-z0-9 -]*|RB[0-9]{3,4}[A-Za-z+]*)', kind: 'router', product: 'router', needsMaker: true },
  { make: 'Ubiquiti UniFi', vendor: /ubiquiti/i, name: '(?<m>U[67]-[a-z0-9-]+|UAP-?[a-z0-9-]+|nanoHD|FlexHD|BeaconHD)', kind: 'ap', product: 'access point', showModel: true, needsMaker: true },
  { make: 'Ubiquiti UniFi', vendor: /ubiquiti/i, name: '(?<m>USW-?[a-z0-9-]+|US-[0-9A-Z-]+)', kind: 'netswitch', product: 'network switch', showModel: true, needsMaker: true },
  { make: 'Ubiquiti UniFi', vendor: /ubiquiti/i, name: '(?<m>UDM[a-z0-9-]*|USG[a-z0-9-]*)', kind: 'router', product: 'gateway', showModel: true, needsMaker: true },
  { make: 'Ubiquiti UniFi', vendor: /ubiquiti/i, name: '(?<m>UVC-?[a-z0-9-]+|G[345]-?[a-z0-9-]*)', kind: 'camera', product: 'camera', needsMaker: true },
  // --- Google and Nest ------------------------------------------------------------------------------------------------
  { make: 'Google Nest', vendor: /google|nest/i, name: '(?:google[-_ ]?)?nest[-_ ]?(?:wired[-_ ]?)?(?:indoor|outdoor)?[-_ ]?(?:cam|camera)[a-z0-9 _-]*', kind: 'camera', product: 'camera', byName: true },
  { make: 'Google Nest', vendor: /google|nest/i, name: '(?:google[-_ ]?)?nest[-_ ]?doorbell', kind: 'camera', product: 'doorbell', byName: true },
  { make: 'Google Nest', vendor: /google|nest/i, name: '(?:google[-_ ]?)?nest[-_ ]?(?:hub|display)(?:[-_ ]?max)?', kind: 'speaker', product: 'smart display', byName: true },
  { make: 'Google Nest', vendor: /google|nest/i, name: '(?:google[-_ ]?)?(?:nest|home)[-_ ]?(?:mini|audio)|google[-_ ]?home(?![-_ ]?(?:hub|max))', kind: 'speaker', product: 'smart speaker', byName: true },
  { make: 'Google Nest', vendor: /google|nest/i, name: '(?:google[-_ ]?)?nest[-_ ]?(?:thermostat|learning)', kind: 'appliance', product: 'thermostat', byName: true },
  { make: 'Google Chromecast', vendor: /google/i, name: 'chromecast(?:[-_ ]?(?:ultra|audio|with[-_ ]?google[-_ ]?tv))?', kind: 'streamer', product: 'streaming device', byName: true },
  // --- Amazon, Roku, Sonos, Apple ----------------------------------------------------------------------------------------
  { make: 'Amazon Echo', vendor: /amazon/i, name: 'echo[-_ ]?(?<m>dot|show|studio|pop|flex|spot|hub)?', kind: 'speaker', product: 'smart speaker', showModel: true, byName: true },
  { make: 'Amazon Fire TV', vendor: /amazon/i, name: 'fire[-_ ]?tv|firetv|aftt|afts', kind: 'streamer', product: 'streaming box', byName: true },
  { make: 'Roku', vendor: /roku/i, name: 'roku[-_ ]?(?<m>ultra|express|streaming[-_ ]?stick|premiere|tv|stick)?', kind: 'streamer', product: 'streaming device', showModel: true, byName: true },
  { make: 'Sonos', vendor: /sonos/i, name: 'sonos[-_ ]?(?<m>one|play[-_ ]?[135]|beam|arc|roam|move|sub|era[-_ ]?[0-9]+|ray|port|amp)?', kind: 'speaker', product: 'speaker', showModel: true, byName: true },
  // --- Smart-home brands with their own names ------------------------------------------------------------------------------
  { make: 'Philips Hue', vendor: /signify|philips/i, name: 'hue[-_ ]?bridge|philips[-_ ]?hue', kind: 'iot', product: 'bridge', byName: true },
  { make: 'Philips Hue', vendor: /signify|philips/i, name: 'hue[-_ ]?(?:go|lamp|bulb|play|strip|lightstrip)', kind: 'light', product: 'smart light', byName: true },
  { make: 'Wyze', vendor: /wyze|hualai/i, name: 'wyze[-_ ]?(?:cam|camera)[a-z0-9 _-]*|wyzecam[a-z0-9_-]*', kind: 'camera', product: 'camera', byName: true },
  { make: 'Wyze', vendor: /wyze|hualai/i, name: 'wyze[-_ ]?plug[a-z0-9 _-]*', kind: 'plug', product: 'smart plug', byName: true },
  { make: 'Wyze', vendor: /wyze|hualai/i, name: 'wyze[-_ ]?(?:bulb|light)[a-z0-9 _-]*', kind: 'light', product: 'smart bulb', byName: true },
  { make: 'Sonoff', vendor: /itead|sonoff|espressif/i, name: 'sonoff[-_ ]?(?<m>basic|mini|s31|s26|pow|th|4ch|dual)?[a-z0-9_-]*', kind: 'plug', product: 'smart switch', byName: true },
  { make: 'Shelly', vendor: /allterco|shelly|espressif/i, name: 'shelly[-_ ]?plug[a-z0-9_-]*', kind: 'plug', product: 'smart plug', byName: true },
  { make: 'Shelly', vendor: /allterco|shelly|espressif/i, name: 'shelly[-_ ]?(?:bulb|duo|vintage)[a-z0-9_-]*', kind: 'light', product: 'smart bulb', byName: true },
  { make: 'Shelly', vendor: /allterco|shelly|espressif/i, name: 'shelly[a-z0-9_-]*', kind: 'switch', product: 'relay', byName: true },
  { make: 'Tuya', vendor: /tuya|espressif|hangzhou/i, name: 'tuya[-_ ]?(?:plug|socket)[a-z0-9_-]*', kind: 'plug', product: 'smart plug', needsMaker: true },
  { make: 'Tuya', vendor: /tuya|espressif|hangzhou/i, name: 'tuya[-_ ]?(?:bulb|light)[a-z0-9_-]*', kind: 'light', product: 'smart bulb', needsMaker: true },
  { make: 'Ring', vendor: /ring|amazon/i, name: 'ring[-_ ]?(?:doorbell|cam|camera|stickup)[a-z0-9_-]*', kind: 'camera', product: 'doorbell or camera' },
  // --- Servers and small computers ---------------------------------------------------------------------------------------------
  { make: 'Home Assistant', vendor: /.*/, name: 'home[-_ ]?assistant|hassio|hassos', kind: 'server', product: 'server', byName: true },
  { make: 'Raspberry Pi', vendor: /raspberry/i, name: 'raspberry[-_ ]?pi[a-z0-9_-]*|raspberrypi', kind: 'computer', product: 'computer', byName: true },
  // --- Printers, by brand ----------------------------------------------------------------------------------------------------------
  { make: 'HP', vendor: /hewlett|^hp\b/i, name: 'npi[0-9a-f]{6}|hp[-_ ]?(?:laserjet|officejet|deskjet|envy|printer)[a-z0-9 _-]*', kind: 'printer', product: 'printer', byName: true },
  { make: 'Epson', vendor: /epson/i, name: 'epson[-_ ]?[a-z0-9]*|et-[0-9]{4}[a-z0-9 -]*|xp-[0-9]{3,4}[a-z0-9 -]*', kind: 'printer', product: 'printer', needsMaker: true },
  { make: 'Brother', vendor: /brother/i, name: 'br[nw][0-9a-f]{6,}|brother[-_ ]?[a-z0-9]*', kind: 'printer', product: 'printer', byName: true },
  { make: 'Canon', vendor: /canon/i, name: 'canon[-_ ]?[a-z0-9]*|pixma[-_ ]?[a-z0-9]*', kind: 'printer', product: 'printer', byName: true, needsMaker: true },
  { make: 'Samsung', vendor: /samsung/i, name: 'samsung[-_ ]?(?:printer|mfp)[a-z0-9 _-]*|sec[0-9a-f]{12}', kind: 'printer', product: 'printer', byName: true },
]

const COMPILED = RULES.map(r => ({ r, re: new RegExp(`(?<![a-z0-9])(?:${r.name})(?![0-9])`, 'i') }))

/** Shorten a make for the display line ("TP-Link Kasa" stays; vendor text is not used in it). */
export function describeModel(make: string, product: string, model?: string | null): string {
  return `${make} ${product}${model ? ` (${model})` : ''}`
}

/**
 * Find a product family from one host name and the maker in the MAC address block. A model that agrees with the maker
 * is identified; a model with no maker to check it is a guess; a model that disagrees with a known maker is ignored.
 */
export function fromModel(hostName: string | null | undefined, vendor: string | null | undefined): (Guess & { line: string }) | null {
  const text = hostName?.trim()
  if (!text) return null
  const v = vendor?.trim() || ''
  for (const { r, re } of COMPILED) {
    const m = re.exec(text)
    if (!m) continue
    const vendorOk = v ? r.vendor.test(v) : null
    if (vendorOk === false || (r.needsMaker && vendorOk !== true)) continue
    const model = r.showModel ? m.groups?.m?.toUpperCase().replace(/\s+/g, '') ?? null : null
    const line = describeModel(r.make, r.product, model)
    const strong = vendorOk === true || (r.byName === true && vendorOk === null)
    return {
      kind: r.kind, make: r.make, label: line, line,
      via: vendorOk ? 'the model name in its host name and its maker' : strong ? 'its host name' : 'the model name in its host name (its maker could not confirm it)',
      strong,
    }
  }
  return null
}
