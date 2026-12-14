// Home Assistant: media players from integrations whose clients come and go (Plex, Cast ...) are never "unavailable"
// or "needs attention". Identified by integration (platform) and domain, not by name. Names here are made up.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TRANSIENT_MEDIA_PLATFORMS, transientMediaIds } from '../src/lib/ha-control/transient-clients'
import { buildHealthDetail } from '../src/plugins/home-assistant'
import { st } from './ha-control-fake'

const reg = [
  { entity_id: 'media_player.plex_a', platform: 'plex' },
  { entity_id: 'media_player.office_speaker', platform: 'cast' },
  { entity_id: 'media_player.den_tv', platform: 'webostv' },
  { entity_id: 'media_player.zone_amp', platform: 'denonavr' },
  { entity_id: 'sensor.plex_watching', platform: 'plex' },
  { entity_id: 'fan.bedroom', platform: 'tplink' },
  { entity_id: 'media_player.no_platform' },
]

test('only media players of a transient integration are picked, by platform and not by name', () => {
  const ids = transientMediaIds(reg)
  assert.deepEqual([...ids].sort(), ['media_player.den_tv', 'media_player.office_speaker', 'media_player.plex_a'])
  for (const p of ['plex', 'cast', 'dlna_dmr', 'androidtv_remote', 'webostv', 'samsungtv']) assert.ok(TRANSIENT_MEDIA_PLATFORMS.has(p), p)
  // a name that says Plex on another integration is not exempt
  assert.equal(transientMediaIds([{ entity_id: 'media_player.plex_named', platform: 'denonavr' }]).size, 0)
})

test('the health view leaves them out of the unavailable count and the needs-you list; real devices stay', () => {
  const states = [
    st('media_player.plex_a', 'unavailable', { friendly_name: 'Plex (Alex - Web)' }),
    st('media_player.office_speaker', 'unavailable'),
    st('media_player.zone_amp', 'unavailable', { friendly_name: 'Amp' }),
    st('fan.bedroom', 'unavailable', { friendly_name: 'Bedroom fan' }),
  ]
  const d = buildHealthDetail(states, {}, '', 20, { transient: transientMediaIds(reg) })
  assert.equal(d.stats!.find(s => s.label === 'Unavailable')!.value, '2')
  const needs = d.tables!.find(t => t.title.startsWith('Needs you'))!
  assert.deepEqual(needs.rows.map((r: any) => r.entityId).sort(), ['fan.bedroom', 'media_player.zone_amp'])
  // without the list nothing changes
  assert.equal(buildHealthDetail(states, {}, '', 20).stats!.find(s => s.label === 'Unavailable')!.value, '4')
})
