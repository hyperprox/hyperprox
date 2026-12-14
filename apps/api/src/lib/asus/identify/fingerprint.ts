// =============================================================================
//  HyperProx — device identity: what a device says about itself
//
//  Pure matching, no network. Four kinds of evidence, strongest first:
//    - the DHCP vendor class (option 60), which an operating system sends as it asks for an address
//      ("android-dhcp-14", "MSFT 5.0", "udhcp 1.31"), and the DHCP host name (option 12);
//    - the ASUS router's own identification of the device (its device-type code and its DPI labels);
//    - host-name patterns ("Galaxy-S23", "iPhone", "DESKTOP-4F2K9QD", "ESP_3A91C2");
//    - the maker, from the MAC address block (weakest: a maker sells many kinds of device).
//  Every result says whether it is a guess. A fingerprint of an operating system is a fact about the software; a
//  vendor pattern is only a likelihood.
//
//  The DHCP parameter request list (option 55) is the strongest fingerprint of all, but RouterOS does not show it on
//  a lease; see docs/asus-device-identity.md for the one-line lease script that would log it.
// =============================================================================

import type { Kind } from './kinds'

export interface Guess {
  kind?: Kind
  /** "Android 14", "Windows", "iOS" */
  os?: string
  make?: string
  /** What to call it when nothing better is known: "Samsung Galaxy phone". */
  label?: string
  /** Where the guess came from, in plain words, for the card's "how we know" line. */
  via: string
  /** False when the guess is a likelihood, not a fact. */
  strong: boolean
  /** The product line a model rule found: "TP-Link Kasa smart plug (HS105)". */
  line?: string
}

type Rule = { re: RegExp; kind?: Kind; os?: string; make?: string; label: string; strong?: boolean }

/** DHCP option 60 (vendor class). */
const CLASS_RULES: Rule[] = [
  { re: /^android-dhcp-(\d+)/i, kind: 'phone', os: 'Android', label: 'Android device', strong: true },
  { re: /^dhcpcd[- ]?\d/i, os: 'Linux', label: 'Linux device', strong: true },
  { re: /^MSFT 5\.0/i, kind: 'computer', os: 'Windows', label: 'Windows PC', strong: true },
  { re: /^MSFT 98/i, kind: 'computer', os: 'Windows', label: 'Windows PC', strong: true },
  { re: /^udhcp ?\d/i, kind: 'iot', os: 'embedded Linux', label: 'Smart device (embedded Linux)', strong: false },
  { re: /^(xbox|Xbox)/, kind: 'console', make: 'Microsoft', label: 'Xbox', strong: true },
  { re: /^(PS4|PS5|PlayStation)/i, kind: 'console', make: 'Sony', label: 'PlayStation', strong: true },
  { re: /nintendo/i, kind: 'console', make: 'Nintendo', label: 'Nintendo console', strong: true },
  { re: /roku/i, kind: 'streamer', make: 'Roku', label: 'Roku', strong: true },
  { re: /chromecast|^dhcpcd.*google/i, kind: 'streamer', make: 'Google', label: 'Chromecast', strong: true },
  { re: /^(ubnt|Ubiquiti)/i, kind: 'ap', make: 'Ubiquiti', label: 'Ubiquiti device', strong: true },
  { re: /^(Cisco|CISCO)/, kind: 'ap', make: 'Cisco', label: 'Cisco device', strong: false },
  { re: /^(HP|Hewlett)/i, kind: 'printer', make: 'HP', label: 'HP device', strong: false },
  { re: /^(sagemcom|Sagemcom)/, label: 'Sagemcom box', strong: false },
  { re: /^Linux ?\d|^linux/i, os: 'Linux', label: 'Linux device', strong: false },
  { re: /^(iPhone|iPad|iOS)/i, os: 'iOS', make: 'Apple', label: 'Apple device', strong: true },
]

/** Host names (option 12, or the name the router's own client list learned). */
const HOST_RULES: Rule[] = [
  { re: /^iphone\b|^iphone-|^[a-z]+s?-iphone/i, kind: 'phone', os: 'iOS', make: 'Apple', label: 'iPhone', strong: true },
  { re: /ipad/i, kind: 'tablet', os: 'iPadOS', make: 'Apple', label: 'iPad', strong: true },
  { re: /apple-?watch/i, kind: 'watch', os: 'watchOS', make: 'Apple', label: 'Apple Watch', strong: true },
  { re: /macbook|mbp\b|mba\b/i, kind: 'laptop', os: 'macOS', make: 'Apple', label: 'MacBook', strong: true },
  { re: /imac|mac-?mini|macmini|mac-?studio|mac-?pro/i, kind: 'computer', os: 'macOS', make: 'Apple', label: 'Mac', strong: true },
  { re: /apple-?tv|appletv/i, kind: 'streamer', make: 'Apple', label: 'Apple TV', strong: true },
  { re: /homepod/i, kind: 'speaker', make: 'Apple', label: 'HomePod', strong: true },
  { re: /^galaxy[-_ ]?(tab|s\d+ ?tab)/i, kind: 'tablet', os: 'Android', make: 'Samsung', label: 'Samsung Galaxy tablet', strong: true },
  { re: /^galaxy[-_ ]?watch/i, kind: 'watch', make: 'Samsung', label: 'Samsung Galaxy Watch', strong: true },
  { re: /^galaxy[-_ ]?(s|a|z|note|m|f|j)\d*/i, kind: 'phone', os: 'Android', make: 'Samsung', label: 'Samsung Galaxy phone', strong: true },
  { re: /^sm-[a-z]\d{2,4}/i, kind: 'phone', os: 'Android', make: 'Samsung', label: 'Samsung Galaxy device', strong: true },
  { re: /^pixel[-_ ]?\d|^google-?pixel/i, kind: 'phone', os: 'Android', make: 'Google', label: 'Google Pixel phone', strong: true },
  { re: /^(oneplus|one-?plus)/i, kind: 'phone', os: 'Android', make: 'OnePlus', label: 'OnePlus phone', strong: true },
  { re: /^(redmi|xiaomi|poco|mi[-_]\d)/i, kind: 'phone', os: 'Android', make: 'Xiaomi', label: 'Xiaomi phone', strong: true },
  { re: /^(huawei|honor)/i, kind: 'phone', os: 'Android', make: 'Huawei', label: 'Huawei phone', strong: true },
  { re: /^(moto|motorola)/i, kind: 'phone', os: 'Android', make: 'Motorola', label: 'Motorola phone', strong: true },
  { re: /^android-[0-9a-f]{8,16}$/i, kind: 'phone', os: 'Android', label: 'Android device', strong: true },
  { re: /^laptop-[a-z0-9]{5,9}$/i, kind: 'laptop', os: 'Windows', label: 'Windows laptop', strong: true },
  { re: /^(desktop|win|pc)-[a-z0-9]{5,9}$/i, kind: 'computer', os: 'Windows', label: 'Windows PC', strong: true },
  { re: /^surface/i, kind: 'laptop', os: 'Windows', make: 'Microsoft', label: 'Surface', strong: true },
  { re: /^xbox/i, kind: 'console', make: 'Microsoft', label: 'Xbox', strong: true },
  { re: /^(playstation|ps[345])\b|^ps[345]-/i, kind: 'console', make: 'Sony', label: 'PlayStation', strong: true },
  { re: /nintendo|^switch\b/i, kind: 'console', make: 'Nintendo', label: 'Nintendo Switch', strong: true },
  { re: /chromecast/i, kind: 'streamer', make: 'Google', label: 'Chromecast', strong: true },
  { re: /^(google-?home|nest-?(mini|hub|audio)|home-?mini)/i, kind: 'speaker', make: 'Google', label: 'Google Nest speaker', strong: true },
  { re: /^roku/i, kind: 'streamer', make: 'Roku', label: 'Roku', strong: true },
  { re: /^(fire-?tv|firetv|aftt|afts|amazon-fire)/i, kind: 'streamer', make: 'Amazon', label: 'Fire TV', strong: true },
  { re: /^(echo|alexa)[-_ ]?/i, kind: 'speaker', make: 'Amazon', label: 'Amazon Echo', strong: true },
  { re: /^kindle/i, kind: 'tablet', make: 'Amazon', label: 'Kindle', strong: true },
  { re: /^amazon-[0-9a-f]{6,}/i, kind: 'speaker', make: 'Amazon', label: 'Amazon device (Echo, Fire TV or Kindle)', strong: false },
  { re: /^sonos|^sonos/i, kind: 'speaker', make: 'Sonos', label: 'Sonos speaker', strong: true },
  { re: /^(esp[-_]?[0-9a-f]{6}|esp32|esp8266|espressif)/i, kind: 'iot', make: 'Espressif', label: 'ESP smart device', strong: false },
  { re: /^(tuya|smartlife|smart[-_]?life)/i, kind: 'iot', make: 'Tuya', label: 'Tuya smart device', strong: false },
  { re: /^wiz[-_ ]?[0-9a-f]{4,}|^wiz_/i, kind: 'light', make: 'WiZ', label: 'WiZ smart light', strong: true },
  { re: /^shelly/i, kind: 'plug', make: 'Shelly', label: 'Shelly relay', strong: true },
  { re: /^(tasmota|sonoff)/i, kind: 'plug', label: 'Tasmota or Sonoff plug', strong: false },
  { re: /^(kasa|hs1\d\d|ks\d\d\d|ep\d\d)/i, kind: 'plug', make: 'TP-Link', label: 'TP-Link Kasa plug', strong: false },
  { re: /^(hue|philips-?hue)/i, kind: 'light', make: 'Philips Hue', label: 'Philips Hue bridge', strong: true },
  { re: /^(roomba|irobot|roborock|ecovacs)/i, kind: 'appliance', label: 'Robot vacuum', strong: true },
  { re: /^(ring|doorbell)[-_ ]/i, kind: 'camera', make: 'Ring', label: 'Ring doorbell or camera', strong: false },
  { re: /camera|webcam|\bcam\b|doorbell/i, kind: 'camera', label: 'Camera', strong: false },
  { re: /^watch$|[-_ ]watch\b|^watch[-_ ]/i, kind: 'watch', label: 'Watch', strong: false },
  { re: /^(cam|ipcam|camera|reolink|wyze|arlo|eufy|hikvision|dahua|amcrest|tapo[-_ ]?c)/i, kind: 'camera', label: 'Camera', strong: false },
  { re: /(^|[-_ ])(printer|laserjet|officejet|deskjet|pixma|envy|npi[0-9a-f]{6}|brn[0-9a-f]{6,}|epson[-_ ]?[a-z]{1,2}\d)/i, kind: 'printer', label: 'Printer', strong: true },
  { re: /(bravia|^lg-?(web)?os|webos|lgwebostv|^\[?tv\]?[-_ ]|^samsung[-_ ]?(tv|qled)|tizen|^[a-z]*tv-[0-9a-f]{4,}|androidtv|smarttv|vizio|hisense|tcl)/i, kind: 'tv', label: 'Smart TV', strong: false },
  { re: /^(raspberrypi|raspberry-?pi|pi-?(hole|zero)|orangepi|odroid)/i, kind: 'computer', os: 'Linux', make: 'Raspberry Pi', label: 'Raspberry Pi', strong: false },
  { re: /(^|[-_ ])linux($|[-_ ])/i, kind: 'computer', os: 'Linux', label: 'Linux computer', strong: false },
  { re: /^(ubuntu|debian|fedora|arch|nixos|proxmox|pve|truenas|synology|diskstation|qnap|nas[-_]?\d)/i, kind: 'computer', os: 'Linux', label: 'Linux computer', strong: false },
  { re: /(diskstation|^qnap|^synology|truenas|^nas\b)/i, kind: 'nas', label: 'Storage box', strong: false },
  { re: /^(cc[-_]?)?(mikrotik|routerboard|zenwifi|rt-|rp-ax|ax\d{4}|ap-|unifi|u6|uap)/i, kind: 'ap', label: 'Network equipment', strong: false },
]

/** ASUS dpiType / dpiDevice text: the router's own deep-packet identification. */
const DPI_RULES: Rule[] = [
  { re: /iphone/i, kind: 'phone', os: 'iOS', make: 'Apple', label: 'iPhone', strong: true },
  { re: /ipad/i, kind: 'tablet', os: 'iPadOS', make: 'Apple', label: 'iPad', strong: true },
  { re: /macbook|mac os|macos|\bmac\b/i, kind: 'computer', os: 'macOS', make: 'Apple', label: 'Mac', strong: true },
  { re: /android.*(tv)|(tv).*android/i, kind: 'tv', os: 'Android TV', label: 'Android TV', strong: true },
  { re: /android|samsung.*(phone|mobile|galaxy)/i, kind: 'phone', os: 'Android', label: 'Android device', strong: true },
  { re: /windows|\bpc\b|computer/i, kind: 'computer', os: 'Windows', label: 'Windows PC', strong: false },
  { re: /xbox/i, kind: 'console', make: 'Microsoft', label: 'Xbox', strong: true },
  { re: /playstation|ps[345]/i, kind: 'console', make: 'Sony', label: 'PlayStation', strong: true },
  { re: /nintendo|switch/i, kind: 'console', make: 'Nintendo', label: 'Nintendo console', strong: true },
  { re: /game|console/i, kind: 'console', label: 'Game console', strong: false },
  { re: /printer/i, kind: 'printer', label: 'Printer', strong: true },
  { re: /camera|ipcam|surveillance/i, kind: 'camera', label: 'Camera', strong: true },
  { re: /\btv\b|television|roku|chromecast|apple ?tv|fire ?tv|streaming|media ?player/i, kind: 'tv', label: 'TV or streaming box', strong: false },
  { re: /speaker|echo|sonos|homepod|audio/i, kind: 'speaker', label: 'Speaker', strong: false },
  { re: /phone|mobile|smartphone/i, kind: 'phone', label: 'Phone', strong: false },
  { re: /tablet/i, kind: 'tablet', label: 'Tablet', strong: false },
  { re: /nas|storage/i, kind: 'nas', label: 'Storage box', strong: false },
  { re: /router|access point|\bap\b|repeater|mesh/i, kind: 'ap', label: 'Network equipment', strong: false },
  { re: /iot|smart ?(plug|home|device|bulb|light)|bulb/i, kind: 'iot', label: 'Smart device', strong: false },
]

/** The maker, from the MAC address block. Weakest: a maker sells many kinds of device. */
const VENDOR_RULES: Rule[] = [
  { re: /espressif/i, kind: 'iot', label: 'Espressif smart device', strong: false },
  { re: /tuya|smart ?life/i, kind: 'iot', label: 'Tuya smart device', strong: false },
  { re: /beken/i, kind: 'iot', label: 'Beken smart device', strong: false },
  { re: /^shelly|allterco/i, kind: 'plug', label: 'Shelly smart device', strong: false },
  { re: /roku/i, kind: 'streamer', label: 'Roku', strong: true },
  { re: /sonos/i, kind: 'speaker', label: 'Sonos speaker', strong: true },
  { re: /signify|philips lighting|lifx|wiz|yeelight|nanoleaf/i, kind: 'light', label: 'Smart light', strong: false },
  { re: /ring |wyze|arlo|hikvision|dahua|reolink|amcrest|eufy|axis comm|hangzhou ezviz|ezviz/i, kind: 'camera', label: 'Camera', strong: false },
  { re: /ecobee|nest labs|honeywell|resideo|sensi/i, kind: 'appliance', label: 'Thermostat', strong: false },
  { re: /irobot|roborock|ecovacs|dyson|dreame/i, kind: 'appliance', label: 'Appliance', strong: false },
  { re: /nintendo/i, kind: 'console', label: 'Nintendo console', strong: true },
  { re: /sony interactive/i, kind: 'console', label: 'PlayStation', strong: true },
  { re: /microsoft/i, label: 'Microsoft device (Xbox or Surface)', strong: false },
  { re: /^(hp|hewlett|epson|canon|brother|lexmark|xerox|ricoh|kyocera|konica)/i, kind: 'printer', label: 'Printer', strong: false },
  { re: /raspberry/i, kind: 'computer', label: 'Raspberry Pi', strong: true },
  { re: /^(intel|liteon|lite-on|azurewave|realtek|killer|rivet|mediatek|qualcomm|hon hai|foxconn|cloud network|wistron|compal|quanta|pegatron|askey|murata)/i, kind: 'laptop', label: 'Wi-Fi card (laptop or PC)', strong: false },
  { re: /apple/i, label: 'Apple device (iPhone, iPad, Mac or TV)', strong: false },
  { re: /samsung/i, label: 'Samsung device (phone, tablet or TV)', strong: false },
  { re: /google/i, label: 'Google device (Pixel, Nest or Chromecast)', strong: false },
  { re: /amazon/i, label: 'Amazon device (Echo, Fire TV or Kindle)', strong: false },
  { re: /^(lg |lg$)|hisense|tcl|vizio|panasonic|sharp|toshiba|skyworth|funai|philips consumer/i, kind: 'tv', label: 'TV', strong: false },
  { re: /xiaomi|huawei|oneplus|oppo|vivo|realme|motorola|zte|nothing tech|fairphone|honor|tecno|infinix|transsion/i, kind: 'phone', label: 'Phone', strong: false },
  { re: /yamaha|denon|marantz|bose|harman|marshall|onkyo|pioneer|jbl|bang|teufel|klipsch/i, kind: 'speaker', label: 'Audio device', strong: false },
  { re: /synology|qnap|western digital|asustor|terramaster/i, kind: 'nas', label: 'Storage box', strong: false },
  { re: /routerboard|mikrotik/i, kind: 'router', make: 'MikroTik', label: 'MikroTik network device', strong: false },
  { re: /giga-?byte|asrock|micro-star|msi\b|biostar|asustek/i, kind: 'computer', label: 'PC', strong: false },
  { re: /ubiquiti|netgear|tp-link|d-link|asus|linksys|cisco|aruba|ruckus|zyxel|eero|tenda|mercusys/i, kind: 'ap', label: 'Network equipment', strong: false },
]

function run(rules: Rule[], text: string | null | undefined, via: string): Guess | null {
  if (!text) return null
  for (const r of rules) {
    const m = r.re.exec(text)
    if (!m) continue
    let os = r.os
    if (os === 'Android' && m[1] && /^\d+$/.test(m[1])) os = `Android ${m[1]}`
    return { kind: r.kind, os, make: r.make, label: r.label, via, strong: r.strong ?? false }
  }
  return null
}

export const fromClassId = (c: string | null | undefined) => run(CLASS_RULES, c?.trim(), 'the DHCP vendor class it sends to the router')
export const fromHostname = (h: string | null | undefined) => run(HOST_RULES, h?.trim(), 'its host name')
export const fromDpi = (t: string | null | undefined) => run(DPI_RULES, t?.trim(), 'how the ASUS router identifies it')
export const fromVendor = (v: string | null | undefined) => {
  const g = run(VENDOR_RULES, v?.trim(), 'its maker')
  return g ? { ...g, make: g.make ?? undefined } : null
}

/** ASUS's device-type codes that are reliable enough to use: 1 router, 2 access point or AiMesh node. */
export function fromAsusType(code: string | null | undefined): Guess | null {
  if (code === '1') return { kind: 'router', label: 'Router', via: 'the ASUS router\'s device type', strong: true }
  if (code === '2') return { kind: 'ap', label: 'Access point', via: 'the ASUS router\'s device type', strong: true }
  return null
}

/**
 * A host name that is only a placeholder the operating system made up ("android-8f3a21c9d4e0", "DESKTOP-4F2K9QD",
 * "ESP_3A91C2"): it identifies the kind of device but not which one, so it never counts as a name a person gave.
 */
export function isPlaceholderName(n: string): boolean {
  const s = n.trim()
  return /^(android-[0-9a-f]{8,16}|(desktop|laptop|win|pc)-[a-z0-9]{5,9}|esp[-_]?[0-9a-f]{4,}|wlan\d*|eth\d*|br\d+|\(none\)|\(null\)|-|wiz[-_][0-9a-f]{4,8}|[0-9a-f]{12}|unknown|localhost|\*|null|none|amazon-[0-9a-f]{6,}|(tuya|smartlife)[-_]?[0-9a-z]*|(lwip|netgear|tplink)\d*|espressif|ubuntu|debian|raspberrypi|reolink|ipcam|cam)$/i.test(s) || s.length < 2
}
