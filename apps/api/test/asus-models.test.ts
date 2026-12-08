// ASUS device models: product families recognised from a host name and the maker. Every device here is made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fromModel } from '../src/lib/asus/identify/models'
import { identify, type AsusFields } from '../src/lib/asus/identify/resolve'

const raw = (o: Partial<AsusFields> = {}): AsusFields => ({ name: null, nick: null, vendor: null, type: '0', dpiType: null, dpiDevice: null, isPrinter: false, ...o })
const TPL = 'TP-LINK TECHNOLOGIES CO.,LTD.'

test('Kasa models with the TP-Link maker are identified, each with its kind and line', () => {
  const cases: Array<[string, string, string]> = [
    ['HS105', 'plug', 'TP-Link Kasa smart plug (HS105)'],
    ['HS200', 'switch', 'TP-Link Kasa smart light switch (HS200)'],
    ['HS210', 'switch', 'TP-Link Kasa 3-way smart switch (HS210)'],
    ['HS220', 'switch', 'TP-Link Kasa smart dimmer switch (HS220)'],
    ['KL110', 'light', 'TP-Link Kasa smart bulb (KL110)'],
    ['LB100', 'light', 'TP-Link Kasa smart bulb (LB100)'],
    ['KL430', 'light', 'TP-Link Kasa smart light strip (KL430)'],
    ['HS300', 'plug', 'TP-Link Kasa smart power strip (HS300)'],
    ['Tapo_C200', 'camera', 'TP-Link Tapo camera (C200)'],
    ['Tapo-P110', 'plug', 'TP-Link Tapo smart plug (P110)'],
  ]
  for (const [host, kind, line] of cases) {
    const g = fromModel(host, TPL)
    assert.equal(g?.kind, kind, host); assert.equal(g?.line, line, host); assert.equal(g?.strong, true, host)
  }
})

test('a model name with no maker to check it is a guess; a different maker means no match', () => {
  assert.equal(fromModel('KL110', null)?.strong, false)
  assert.match(fromModel('KL110', null)?.via ?? '', /could not confirm/)
  assert.equal(fromModel('KL110', 'Apple, Inc.'), null)
  assert.equal(fromModel('HS105(US)', TPL)?.line, 'TP-Link Kasa smart plug (HS105)')
  assert.equal(fromModel('HS1050', TPL), null, 'a longer number is not the same model')
  assert.equal(fromModel('captain-pc', null), null, 'a common word is not a MikroTik model without the maker')
})

test('other families: Nest, Home Assistant, MikroTik, printers, Sonos, Echo', () => {
  assert.equal(fromModel('Google-Nest-Mini', 'Google LLC')?.line, 'Google Nest smart speaker')
  assert.equal(fromModel('Nest-Wired-Indoor-Camera-third-gen', 'Google LLC')?.kind, 'camera')
  assert.equal(fromModel('homeassistant', 'Intel Corporate')?.kind, 'server')
  assert.equal(fromModel('homeassistant', null)?.strong, true)
  assert.equal(fromModel('Sonos-Beam', 'Sonos, Inc.')?.line, 'Sonos speaker (BEAM)')
  assert.equal(fromModel('Echo-Dot', 'Amazon Technologies Inc.')?.kind, 'speaker')
  assert.equal(fromModel('SAMSUNG PRINTER', 'Samsung Electronics')?.kind, 'printer')
  assert.equal(fromModel('CRS328', 'Routerboard.com')?.kind, 'netswitch')
  assert.equal(fromModel('U6-Lite', 'Ubiquiti Inc')?.kind, 'ap')
  assert.equal(fromModel('Shelly1-3A91C2', 'Allterco Robotics')?.kind, 'switch')
  assert.equal(fromModel(null, TPL), null)
})

test('a smart plug named by its lease is shown as one, with an honest how-we-know', () => {
  const i = identify({ mac: 'B0:95:75:00:00:01', connection: 'wifi', band: '2.4 GHz', asus: raw({ vendor: TPL }), lease: { hostName: 'HS105' } })
  assert.equal(i.name, 'HS105'); assert.equal(i.nameFrom, 'lease')
  assert.equal(i.kind, 'plug'); assert.equal(i.kindGuess, false)
  assert.equal(i.line, 'TP-Link Kasa smart plug (HS105)')
  assert.match(i.how, /DHCP lease; type identified from the model name in its host name and its maker/)
})

test('a model name the maker cannot confirm is marked as a guess', () => {
  const i = identify({ mac: null, connection: 'wifi', band: '2.4 GHz', asus: raw({ nick: 'KL110' }) })
  assert.equal(i.line, 'TP-Link Kasa smart bulb (KL110)')
  assert.equal(i.kind, 'light'); assert.equal(i.kindGuess, true)
  assert.match(i.how, /a guess/)
})

test('with no real name, the line becomes the suggested name; a rename always wins', () => {
  const i = identify({ mac: 'B0:95:75:00:00:03', connection: 'wifi', band: '2.4 GHz', asus: raw({ vendor: TPL }), lease: { hostName: 'Tapo_C200' }, user: { name: 'Porch camera' } })
  assert.equal(i.name, 'Porch camera'); assert.equal(i.nameFrom, 'you')
  assert.equal(i.line, 'TP-Link Tapo camera (C200)')
  const j = identify({ mac: null, connection: 'wired', band: null, asus: raw({ vendor: 'Routerboard.com' }) })
  assert.equal(j.kind, 'router'); assert.match(j.name, /MikroTik/)
})

test('a PC maker and a Linux host name give a computer', () => {
  const i = identify({ mac: null, connection: 'wired', band: null, asus: raw({ vendor: 'GIGA-BYTE TECHNOLOGY CO.,LTD.', nick: 'Pat-Linux' }) })
  assert.equal(i.kind, 'computer'); assert.equal(i.os, 'Linux')
})
