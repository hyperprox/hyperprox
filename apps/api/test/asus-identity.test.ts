// ASUS device identity: the bundled vendor registry, private-address detection, fingerprints, the order of names,
// the sources (leases, Home Assistant, Plex), what a person saved, the probes' parsers, and that no role is shown an
// address. Every device here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { isPrivateMac, lookupVendor, macDigits, shortVendor, ouiInfo } from '../src/lib/asus/identify/oui'
import { fromClassId, fromHostname, fromDpi, fromVendor, isPlaceholderName } from '../src/lib/asus/identify/fingerprint'
import { identify, type AsusFields } from '../src/lib/asus/identify/resolve'
import { meshPaths, parseClients } from '../src/lib/asus/parse'
import { settleConnection } from '../src/lib/asus/identify/enrich'
import { indexLeases, indexHa, indexPlex, indexInventory, SourceReader } from '../src/lib/asus/identify/sources'
import { IdentityStore, cleanNaming, InputError } from '../src/lib/asus/identify/store'
import { enrichReading, pendingSuggestions } from '../src/lib/asus/identify/enrich'
import { dnsQuery, mdnsResult, ssdpLocation, upnpResult, nbstatName, pageResult, probeTargets, runProbes } from '../src/lib/asus/identify/probe'
import { parseClients, viewerReading, type AsusReading } from '../src/lib/asus/parse'
import { requiredRole, needsReconfirm } from '../src/lib/roles'

const raw = (o: Partial<AsusFields> = {}): AsusFields => ({ name: null, nick: null, vendor: null, type: '0', dpiType: null, dpiDevice: null, isPrinter: false, ...o })
const PRIVATE = 'AA:00:00:00:00:01'      // locally administered bit set
const PRIVATE2 = '0A:00:00:00:00:02'

test('the registry is bundled whole and reads MA-L, MA-M and MA-S blocks', () => {
  assert.ok(ouiInfo().entries > 50_000)
  assert.equal(macDigits('aa-bb-cc-dd-ee-ff'), 'AABBCCDDEEFF')
  assert.equal(macDigits('nonsense'), null)
  assert.match(lookupVendor('B8:27:EB:00:00:01') ?? '', /Raspberry/i)
  assert.match(lookupVendor('24:0A:C4:00:00:01') ?? '', /Espressif/i)
})

test('a private (locally administered) address has no vendor and is called what it is', () => {
  assert.equal(isPrivateMac(PRIVATE), true)
  assert.equal(isPrivateMac(PRIVATE2), true)
  assert.equal(isPrivateMac('B8:27:EB:00:00:01'), false)
  assert.equal(lookupVendor(PRIVATE), null)
  const i = identify({ mac: PRIVATE, connection: 'wifi', band: '5 GHz', asus: raw() })
  assert.equal(i.privateMac, true)
  assert.equal(i.nameFrom, 'private')
  assert.match(i.name, /private Wi-Fi address/i)
  assert.equal(i.kind, 'phone'); assert.equal(i.kindGuess, true)
  assert.equal(i.needsName, true)
  assert.equal(i.suggestion, null, 'a bare private address is never offered as a name to accept')
})

test('shortVendor says what a person would say', () => {
  assert.equal(shortVendor('Samsung Electronics Co.,Ltd'), 'Samsung')
  assert.equal(shortVendor('Apple, Inc.'), 'Apple')
  assert.equal(shortVendor(null), null)
})

test('DHCP vendor class (option 60) identifies the operating system', () => {
  assert.deepEqual([fromClassId('android-dhcp-14')?.os, fromClassId('android-dhcp-14')?.kind], ['Android 14', 'phone'])
  assert.equal(fromClassId('MSFT 5.0')?.os, 'Windows')
  assert.equal(fromClassId('udhcp 1.31.1')?.kind, 'iot')
  assert.equal(fromClassId('something odd'), null)
})

test('host names: phones, PCs, speakers, plugs; placeholders are recognised', () => {
  assert.equal(fromHostname('Galaxy-S23')?.label, 'Samsung Galaxy phone')
  assert.equal(fromHostname('Galaxy-Tab-A8')?.kind, 'tablet')
  assert.equal(fromHostname('Alex-iPhone')?.os, 'iOS')
  assert.equal(fromHostname('DESKTOP-4F2K9QD')?.os, 'Windows')
  assert.equal(fromHostname('LAPTOP-4F2K9QD')?.kind, 'laptop')
  assert.equal(fromHostname('ESP_3A91C2')?.kind, 'iot')
  assert.equal(fromHostname('wiz_4a5b6c')?.kind, 'light')
  assert.equal(fromHostname('Chromecast')?.kind, 'streamer')
  assert.equal(fromHostname('Nest-Wired-Indoor-Camera-third-gen')?.kind, 'camera')
  assert.equal(fromHostname('Watch')?.kind, 'watch')
  assert.equal(fromHostname('Pat-Watch')?.kind, 'watch')
  assert.equal(fromHostname('kitchen-thing'), null)
  assert.equal(isPlaceholderName('android-8f3a21c9d4e0'), true)
  assert.equal(isPlaceholderName('DESKTOP-4F2K9QD'), true)
  assert.equal(isPlaceholderName("Alex's laptop"), false)
})

test('the ASUS router\'s own labels are used', () => {
  assert.equal(fromDpi('Apple iPhone')?.kind, 'phone')
  assert.equal(fromDpi('Windows 11')?.os, 'Windows')
  assert.equal(fromDpi('Smart TV')?.kind, 'tv')
  assert.equal(fromDpi(''), null)
  assert.equal(fromVendor('Roku, Inc')?.kind, 'streamer')
})

test('the order of names: you, a real host name, another connection, a fingerprint, the maker, a private address', () => {
  const base = { mac: 'B8:27:EB:00:00:01', connection: 'wifi' as const, band: '2.4 GHz' }
  const user = identify({ ...base, asus: raw({ name: 'rpi' }), lease: { hostName: 'media-box' }, user: { name: 'Hall camera', kind: 'camera', room: 'Hall' } })
  assert.deepEqual([user.name, user.nameFrom, user.needsName, user.kind, user.kindGuess, user.room], ['Hall camera', 'you', false, 'camera', false, 'Hall'])
  const lease = identify({ ...base, asus: raw({ name: 'rpi' }), lease: { hostName: 'media-box' } })
  assert.deepEqual([lease.name, lease.nameFrom, lease.needsName], ['media-box', 'lease', false])
  const nick = identify({ ...base, asus: raw({ nick: 'Garage sensor', name: 'x1' }) })
  assert.deepEqual([nick.name, nick.nameFrom], ['Garage sensor', 'asus'])
  const ha = identify({ ...base, asus: raw(), ha: { name: 'Living room plug' } })
  assert.deepEqual([ha.name, ha.nameFrom, ha.needsName], ['Living room plug', 'home-assistant', false])
  const fp = identify({ mac: PRIVATE, connection: 'wifi', band: '5 GHz', asus: raw(), lease: { hostName: 'Galaxy-S23', classId: 'android-dhcp-14' } })
  assert.equal(fp.name, 'Galaxy-S23', 'a real host name is the name')
  assert.equal(fp.os, 'Android 14', 'the OS and its version come from the vendor class')
  const ph = identify({ mac: PRIVATE, connection: 'wifi', band: '5 GHz', asus: raw(), lease: { hostName: 'android-8f3a21c9d4e0', classId: 'android-dhcp-14' } })
  assert.equal(ph.nameFrom, 'fingerprint'); assert.match(ph.name, /Android device/); assert.equal(ph.needsName, true)
  assert.deepEqual(ph.suggestion?.kind, 'phone')
  assert.match(ph.how, /vendor class/)
  const maker = identify({ ...base, asus: raw() })
  assert.equal(maker.nameFrom, 'fingerprint'); assert.match(maker.name, /Raspberry/i)
  const none = identify({ mac: null, connection: 'wired', band: null, asus: raw() })
  assert.deepEqual([none.name, none.nameFrom, none.kind], ['Unidentified device', 'none', null])
})

test('a vendor is not a name, and an address is not a name', () => {
  const i = identify({ mac: 'B8:27:EB:00:00:01', connection: 'wifi', band: null, asus: raw({ name: 'Raspberry Pi Trading', vendor: 'Raspberry Pi Trading Ltd' }) })
  assert.notEqual(i.nameFrom, 'asus')
  const j = identify({ mac: 'B8:27:EB:00:00:01', connection: 'wifi', band: null, asus: raw({ name: '192.0.2.44' }) })
  assert.notEqual(j.name, '192.0.2.44')
  assert.ok(!/\d+\.\d+\.\d+\.\d+/.test(JSON.stringify(j)), 'no address in any identity text')
})

test('another connection\'s text that is an address never reaches a card', () => {
  const i = identify({ mac: 'B8:27:EB:00:00:01', connection: 'wifi', band: null, asus: raw(), ha: { name: '192.0.2.77' }, probe: { text: 'certificate for “AA:BB:CC:00:11:22 at 192.0.2.78”' } })
  assert.ok(!/\d+\.\d+\.\d+\.\d+|([0-9a-f]{2}:){5}/i.test(JSON.stringify(i)))
})

test('no identity text carries a MAC or an IP', () => {
  const i = identify({ mac: PRIVATE, connection: 'wifi', band: '5 GHz', asus: raw({ name: 'Pat-iPhone', dpiType: 'Apple iPhone' }), lease: { hostName: 'Pat-iPhone', classId: null, clientId: '01:aa:00:00:00:00:01' } })
  assert.ok(!/([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i.test(JSON.stringify(i)))
})

test('leases, Home Assistant and Plex are indexed and tolerate junk', () => {
  const l = indexLeases([{ 'mac-address': 'B8:27:EB:00:00:01', address: '192.0.2.10', 'host-name': 'media-box', 'class-id': 'udhcp 1.31', 'client-id': '1:b8:27:eb:0:0:1' }, { address: '192.0.2.11' }, 'junk' as any])
  assert.equal(l.byMac.get('B827EB000001')?.hostName, 'media-box')
  assert.equal(l.byIp.get('192.0.2.10')?.classId, 'udhcp 1.31')
  const h = indexHa([{ entity_id: 'device_tracker.pat_phone', state: 'home', attributes: { friendly_name: 'Pat phone', mac: 'AA:00:00:00:00:01', ip: '192.0.2.20' } }, { entity_id: 'light.x', attributes: {} }])
  assert.equal(h.byMac.get('AA0000000001')?.name, 'Pat phone'); assert.equal(h.byIp.get('192.0.2.20')?.name, 'Pat phone')
  const p = indexPlex([{ Player: { address: '192.0.2.30', title: 'Den TV', platform: 'Android', product: 'Plex for Android (TV)' } }, { ip_address: '192.0.2.31', player: 'Pad', platform: 'iOS', product: 'Plex for iOS' }])
  assert.equal(p.get('192.0.2.30')?.name, 'Den TV'); assert.equal(p.get('192.0.2.31')?.os, 'iOS')
})

test('a source that fails is reported and the rest are used; answers are cached a minute', async () => {
  let calls = 0; let t = 1_000_000
  const r = new SourceReader({
    leases: async () => { calls++; return [{ 'mac-address': 'B8:27:EB:00:00:01', 'host-name': 'media-box' }] },
    haStates: async () => { throw new Error('down') },
    plexPlayers: async () => null,
  }, () => t)
  const a = await r.read(); await r.read()
  assert.equal(calls, 1)
  assert.deepEqual(a.status.map(s => [s.id, s.ok]), [['lease', true], ['home-assistant', false], ['plex', false]])
  t += 61_000; await r.read(); assert.equal(calls, 2)
})

test('what a person saves is checked, stored by MAC, 0600, and survives', () => {
  assert.throws(() => cleanNaming({ name: '' }), InputError)
  assert.throws(() => cleanNaming({ name: 'AA:00:00:00:00:01' }), InputError)
  assert.throws(() => cleanNaming({ name: 'ok', kind: 'toaster' }), InputError)
  const v = cleanNaming({ name: '  Pat <b>phone</b> ', kind: 'phone', owner: 'Pat', room: 'Den' })
  assert.equal(v.name, 'Pat bphone/b'); assert.equal(v.kind, 'phone')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-id-')); const f = path.join(dir, 'n.json')
  const s = new IdentityStore(f)
  s.set(PRIVATE, v, 'tester')
  assert.equal(new IdentityStore(f).named().get('AA0000000001')?.name, 'Pat bphone/b')
  assert.equal(fs.statSync(f).mode & 0o777, 0o600)
  assert.equal(s.probing('r1').enabled, false, 'probing is off until someone turns it on')
  s.setProbing('r1', true, 'tester'); assert.equal(s.probing('r1').enabled, true); assert.equal(s.probing('r2').enabled, false)
  assert.equal(s.setMany([{ mac: PRIVATE, name: 'again', kind: null }, { mac: PRIVATE2, name: 'Second', kind: 'tablet' }], 'tester'), 1, 'a named device is never overwritten by a suggestion')
  assert.equal(s.forget(PRIVATE2), true)
  fs.rmSync(dir, { recursive: true })
})

const clientList = {
  [PRIVATE]: { mac: PRIVATE, isOnline: '1', isWL: '2', rssi: '-50', name: '', nickName: '', vendor: '', type: '0', dpiType: 'Apple iPhone', ip: '192.0.2.40', isPrinter: '0' },
  'B8:27:EB:00:00:09': { mac: 'B8:27:EB:00:00:09', isOnline: '1', isWL: '0', name: 'media-box', ip: '192.0.2.41', vendor: 'Raspberry Pi Trading Ltd', type: '0' },
  maclist: '', ClientAPILevel: '2',
}

function reading(devices = parseClients(clientList, 'a00000001', [{ unit: 0, label: '2.4 GHz' }, { unit: 1, label: '5 GHz' }]).online): AsusReading {
  return { devices, offlineKnown: 0, wan: { ip: null, gateway: null }, uplink: null, mesh: [] } as unknown as AsusReading
}

test('the router\'s raw fields are kept for the identity step and removed before anything is sent', () => {
  const rd = reading()
  assert.ok(rd.devices.every(d => d.raw))
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-id-')); const st = new IdentityStore(path.join(dir, 'n.json'))
  const e = enrichReading(rd, null, st, 'r1')
  assert.ok(e.devices.every(d => !('raw' in d) && d.identity))
  const phone = e.devices.find(d => d.identity?.privateMac)!
  assert.equal(phone.identity!.kind, 'phone'); assert.equal(phone.identity!.kindGuess, false, 'the router said iPhone')
  assert.equal(phone.name, 'iPhone')
  assert.equal(e.identify!.total, 2); assert.equal(e.identify!.unnamed, 1)
  const v = viewerReading(e)
  assert.ok(!/([0-9a-f]{2}[:-]){5}[0-9a-f]{2}/i.test(JSON.stringify(v)) && !JSON.stringify(v).includes('192.0.2.'), 'a viewer gets no MAC or address anywhere')
  fs.rmSync(dir, { recursive: true })
})

test('accepting suggestions names only the unnamed devices that have one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-id-')); const st = new IdentityStore(path.join(dir, 'n.json'))
  const e = enrichReading(reading(), null, st, 'r1')
  const phone = e.devices.find(d => d.identity?.privateMac)!
  const list = pendingSuggestions(reading(), null, st)
  assert.deepEqual(list.map(x => x.name), ['iPhone'])
  st.setMany(list, 'tester')
  assert.equal(enrichReading(reading(), null, st, 'r1').identify!.unnamed, 0)
  assert.equal(phone.name, 'iPhone')
  fs.rmSync(dir, { recursive: true })
})

test('probe parsers: mDNS, SSDP and UPnP, NetBIOS, web page', () => {
  assert.ok(dnsQuery('_services._dns-sd._udp.local', 12).length > 20)
  // an mDNS answer: PTR _services._dns-sd._udp.local -> _googlecast._tcp.local
  const name = (s: string) => Buffer.concat([...s.split('.').map(l => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])])
  const owner = name('_services._dns-sd._udp.local'), target = name('_googlecast._tcp.local')
  const msg = Buffer.concat([Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]), owner, Buffer.from([0, 12, 0, 1, 0, 0, 0, 120, 0, target.length]), target])
  assert.equal(mdnsResult(msg)?.kind, 'streamer')
  assert.equal(mdnsResult(Buffer.from([1, 2, 3])), null)
  assert.equal(ssdpLocation('HTTP/1.1 200 OK\r\nLOCATION: http://192.0.2.50:49152/desc.xml\r\n\r\n'), 'http://192.0.2.50:49152/desc.xml')
  assert.equal(ssdpLocation('LOCATION: file:///etc/passwd'), null)
  const u = upnpResult('<root><device><deviceType>urn:schemas-upnp-org:device:MediaRenderer:1</deviceType><friendlyName>Den speaker</friendlyName><manufacturer>Acme</manufacturer><modelName>S1</modelName></device></root>')
  assert.deepEqual([u?.name, u?.kind, u?.make], ['Den speaker', 'streamer', 'Acme'])
  assert.equal(nbstatName(Buffer.from([0])), null)
  const nbName = Buffer.from('DEN-PC'.padEnd(15, ' ') + '\0', 'ascii')
  const nbResp = Buffer.concat([Buffer.alloc(12), Buffer.from([0]), Buffer.from([0, 0x21, 0, 1, 0, 0, 0, 0, 0, 20, 1]), nbName, Buffer.from([0x04, 0x00])])
  assert.equal(nbstatName(nbResp), 'DEN-PC')
  const p = pageResult({ server: 'lighttpd/1.4' }, '<html><title>Laser Printer X</title>')
  assert.equal(p?.kind, 'printer')
})

test('probing: only new or stale devices, never an excluded address, one at a time', async () => {
  const now = Date.parse('2026-12-07T12:00:00Z')
  const cache = new Map([['B827EB000009', { at: '2026-12-07T01:00:00Z' }], ['AA0000000001', { at: '2026-12-05T01:00:00Z' }]])
  const devs = [{ mac: 'B8:27:EB:00:00:09', ip: '192.0.2.41' }, { mac: PRIVATE, ip: '192.0.2.40' }, { mac: 'B8:27:EB:00:00:77', ip: '192.0.2.99' }, { mac: PRIVATE2, ip: null }]
  const excluded = (ip: string) => ip === '192.0.2.99'
  const t = probeTargets(devs, cache as any, macDigits, excluded, now)
  assert.deepEqual(t.map(x => x.ip), ['192.0.2.40'], 'fresh cache, excluded and addressless devices are skipped')
  let running = 0, max = 0
  const out = await runProbes([{ mac: 'a', ip: '192.0.2.1' }, { mac: 'b', ip: '192.0.2.2' }], { excluded, now: () => now, probe: async () => { running++; max = Math.max(max, running); await new Promise(r => setTimeout(r, 5)); running--; return { name: 'x' } } })
  assert.equal(max, 1); assert.equal(out.length, 2)
})

test('roles: naming is operator and confirmed in the page; probing is admin and confirmed', () => {
  const name = '/api/plugins/asus/instances/a00000001/devices/name'
  assert.equal(requiredRole('POST', name), 'operator')
  assert.equal(needsReconfirm('POST', name), true)
  assert.equal(requiredRole('POST', '/api/plugins/asus/instances/a00000001/identify-settings'), 'admin')
  assert.equal(needsReconfirm('POST', '/api/plugins/asus/instances/a00000001/identify-settings'), true)
})

test('a Plex player is named by its player, never by the media being played', () => {
  const p = indexPlex([
    { title: 'Example Film', grandparentTitle: 'Example Show', Player: { address: '192.0.2.40', title: 'Example Film', platform: 'Android', product: 'Plex for Android' } },
    { title: 'Example Film', Player: { address: '192.0.2.41', title: 'Den Tablet', device: 'Tab', platform: 'Android' } },
    { title: 'Example Film', ip_address: '192.0.2.42', player: 'Example Film', platform: 'Android' },
    { title: 'Example Film', ip_address: '192.0.2.43', player: 'Kitchen TV', platform: 'webOS' },
    { title: 'Example Film', ip_address: '192.0.2.44', platform: 'Android' },
  ])
  assert.equal(p.get('192.0.2.40')?.name, null)
  assert.equal(p.get('192.0.2.41')?.name, 'Den Tablet')
  assert.equal(p.get('192.0.2.42')?.name, null)
  assert.equal(p.get('192.0.2.43')?.name, 'Kitchen TV')
  assert.equal(p.get('192.0.2.44')?.name, null)
})

test('a machine in the cluster inventory is named from it, as a server, and never as a Plex player', () => {
  const inv = indexInventory([{ name: 'node-a', role: 'node', ips: ['192.0.2.50'], macs: ['AA:BB:CC:00:00:01'] }, { name: 'ct-media', role: 'guest', ips: ['192.0.2.51'], macs: [] }, { name: '', role: 'guest', ips: ['192.0.2.52'], macs: [] }])
  assert.equal(inv.byIp.get('192.0.2.50')?.role, 'node'); assert.equal(inv.byIp.has('192.0.2.52'), false)
  const plex = { name: 'Example Film', kind: 'phone' as const, os: 'Android', text: 'Android' }
  const n = identify({ mac: 'AA:BB:CC:00:00:01', connection: 'wired', band: null, asus: null, plex, host: inv.byMac.get('AABBCC000001') })
  assert.equal(n.name, 'Proxmox node node-a'); assert.equal(n.nameFrom, 'cluster'); assert.equal(n.kind, 'server'); assert.equal(n.os, null)
  assert.match(n.how, /Proxmox node/); assert.ok(!n.sources.some(x => x.source === 'Plex'))
  const g = identify({ mac: 'AA:BB:CC:00:00:02', connection: 'wired', band: null, asus: null, plex, host: inv.byIp.get('192.0.2.51') })
  assert.equal(g.name, 'ct-media'); assert.equal(g.kind, 'server')
  // a user's own name still wins
  assert.equal(identify({ mac: 'AA:BB:CC:00:00:01', connection: 'wired', band: null, asus: null, host: { name: 'node-a', role: 'node' }, user: { name: 'Rack box' } }).name, 'Rack box')
  // a real Plex player name still says where it came from
  const pl = identify({ mac: 'AA:BB:CC:00:00:03', connection: 'wifi', band: '5 GHz', asus: null, plex: { name: 'Den Tablet', kind: 'tablet', os: 'Android' } })
  assert.equal(pl.nameFrom, 'plex'); assert.equal(pl.how, 'player name reported by Plex')
})

test('a generic DHCP host name is no name: a Tuya device called wlan0 is a smart device, from its maker', () => {
  for (const n of ['wlan0', 'eth0', 'ESP-3A91C2', 'esp_3a91c2', 'espressif', 'android-0123456789abcdef', 'localhost', 'unknown', '(none)', '*']) assert.ok(isPlaceholderName(n), n)
  const i = identify({ mac: 'AA:BB:CC:00:00:09', connection: 'unknown', band: null, asus: { name: null, nick: null, vendor: 'Tuya Smart Inc.', type: null, dpiType: null, dpiDevice: null, isPrinter: false }, lease: { hostName: 'wlan0' } })
  assert.notEqual(i.name, 'wlan0'); assert.equal(i.name, 'Tuya smart device'); assert.equal(i.kind, 'iot'); assert.equal(i.nameFrom, 'fingerprint')
  assert.match(i.how, /from its maker; Tuya makes the Wi-Fi chip in many smart plugs, lights and fans — rename it to say which/)
  assert.equal(i.needsName, true)
  // a person's chosen type wins, so the icon follows the rename
  const u = identify({ mac: 'AA:BB:CC:00:00:09', connection: 'unknown', band: null, asus: null, lease: { hostName: 'wlan0' }, user: { name: 'Bedroom fan', kind: 'appliance' } })
  assert.equal(u.name, 'Bedroom fan'); assert.equal(u.kind, 'appliance')
})

test('wired only when the router positively says so: an IoT client behind a mesh node is not wired', () => {
  const mesh = { 'AA:00:00:00:00:01': { '2G': ['AA:BB:CC:00:00:0A'], '5G': [], wired_mac: ['AA:BB:CC:00:00:0B'] }, 'AA:00:00:00:00:02': { '2G': [{ mac: 'AA:BB:CC:00:00:0C' }], wired_mac: [] } }
  const paths = meshPaths(mesh)
  const row = (mac: string, extra: Record<string, string> = {}) => ({ mac, ip: '192.0.2.77', name: 'x', isOnline: '1', isWL: '0', vendor: 'Example', ...extra })
  const list = { 'AA:BB:CC:00:00:0A': row('AA:BB:CC:00:00:0A'), 'AA:BB:CC:00:00:0B': row('AA:BB:CC:00:00:0B'), 'AA:BB:CC:00:00:0C': row('AA:BB:CC:00:00:0C'), 'AA:BB:CC:00:00:0D': row('AA:BB:CC:00:00:0D', { vendor: 'Tuya Smart Inc.', name: 'wlan0' }) }
  const bands = [{ unit: 0, label: '2.4 GHz' }, { unit: 1, label: '5 GHz' }]
  const meshLed = parseClients(list, 'r1', bands, new Map(), null, paths, true).online
  const by = (m: string) => meshLed.find(d => d.mac === m)!
  assert.equal(by('AA:BB:CC:00:00:0A').connection, 'wifi'); assert.equal(by('AA:BB:CC:00:00:0A').band, '2.4 GHz')
  assert.equal(by('AA:BB:CC:00:00:0B').connection, 'wired')
  assert.equal(by('AA:BB:CC:00:00:0C').connection, 'wifi')
  assert.equal(by('AA:BB:CC:00:00:0D').connection, 'unknown')   // isWL 0 on the main unit proves nothing in a mesh
  const fan = by('AA:BB:CC:00:00:0D')
  assert.equal(settleConnection(fan, { make: 'Tuya', kind: 'iot' }), 'wifi')
  assert.equal(settleConnection({ ...fan, vendor: 'Example' }, { make: null, kind: null }), 'unknown')
  // no mesh: the router's own explicit 0 is wired, a missing isWL is not
  const alone = parseClients({ 'AA:BB:CC:00:00:0E': row('AA:BB:CC:00:00:0E'), 'AA:BB:CC:00:00:0F': { mac: 'AA:BB:CC:00:00:0F', isOnline: '1' } }, 'r1', bands).online
  assert.deepEqual(alone.map(d => d.connection).sort(), ['unknown', 'wired'])
})
