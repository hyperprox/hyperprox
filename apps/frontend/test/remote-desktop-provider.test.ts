// The MeshCentral plug-in is optional: without it (not installed, not set up, or not connected) the Deck calls none of
// its routes and shows none of its UI; with it, the provider reads machines and opens them.
import test from 'node:test'
import assert from 'node:assert/strict'
import { meshcentralProvider, pluginAvailable, resetPluginList } from '../lib/deck/remote-desktop'

test('pluginAvailable: only a plug-in that is set up and connected counts', () => {
  assert.equal(pluginAvailable(null, 'meshcentral'), false)
  assert.equal(pluginAvailable([], 'meshcentral'), false, 'not installed')
  assert.equal(pluginAvailable([{ id: 'meshcentral', configured: false }], 'meshcentral'), false, 'not set up')
  assert.equal(pluginAvailable([{ id: 'meshcentral', configured: true, connected: false }], 'meshcentral'), false, 'no login: not connected')
  assert.equal(pluginAvailable([{ id: 'meshcentral', configured: true, connected: true, enabled: false }], 'meshcentral'), false)
  assert.equal(pluginAvailable([{ id: 'meshcentral', configured: true, connected: true }], 'meshcentral'), true)
})

async function withFetch(plugins: unknown[], fn: (calls: string[]) => Promise<void>) {
  const calls: string[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string) => {
    calls.push(String(url))
    const body = url === '/api/plugins' ? { success: true, data: plugins } : { success: true, data: { ok: true, devices: [{ id: 'node//AbCdEfGh1234' }] } }
    return { ok: true, json: async () => body } as any
  }) as any
  resetPluginList()
  try { await fn(calls) } finally { globalThis.fetch = real; resetPluginList() }
}

test('provider without the plug-in: available() is false and no MeshCentral route is called', async () => {
  for (const list of [[], [{ id: 'meshcentral', configured: true, connected: false }], [{ id: 'plex', configured: true }]]) {
    await withFetch(list, async calls => {
      assert.equal(await meshcentralProvider.available(), false)
      assert.deepEqual(calls, ['/api/plugins'])
      assert.ok(!calls.some(c => c.includes('meshcentral')))
    })
  }
})

test('provider with the plug-in connected: reads its machines; one shared plug-in list per page', async () => {
  await withFetch([{ id: 'meshcentral', configured: true, connected: true }], async calls => {
    assert.equal(await meshcentralProvider.available(), true)
    assert.equal(await meshcentralProvider.available(), true)
    assert.equal((await meshcentralProvider.devices())?.length, 1)
    assert.deepEqual(calls, ['/api/plugins', '/api/plugins/meshcentral/devices'])
    assert.equal(meshcentralProvider.hasDesktop({ id: 'x' } as any), 'unknown')
  })
})

test('device links carry the server: Deck address and the link request name it; a link without one still works', async () => {
  const { deckDesktopHref, openMeshLink } = await import('../lib/deck/mesh-links')
  assert.equal(deckDesktopHref('m1a2b3c4d', 'node//x'), '/terminal?desktop=node%2F%2Fx&server=m1a2b3c4d')
  assert.equal(deckDesktopHref(undefined, 'node//x'), '/terminal?desktop=node%2F%2Fx')
  const bodies: any[] = []
  const real = globalThis.fetch
  const tab = { opener: 1 as any, location: { href: '' }, close() {} }
  ;(globalThis as any).window = { open: () => tab, location: { href: '' } }
  globalThis.fetch = (async (_u: string, init: any) => { bodies.push(JSON.parse(init.body)); return new Response(JSON.stringify({ success: true, data: { url: 'https://mesh-a.example.com/x' } }), { status: 200 }) }) as any
  try {
    await meshcentralProvider.openTerminal({ id: 'node//x', server: 'm1a2b3c4d', serverName: 'mesh-a', name: 'pc', os: null, osFamily: 'other', online: true, group: 'g', lastSeen: null })
    await openMeshLink(undefined, 'node//y', 'files')
  } finally { globalThis.fetch = real; delete (globalThis as any).window }
  assert.equal(tab.location.href, 'https://mesh-a.example.com/x')
  assert.deepEqual(bodies[0], { deviceId: 'node//x', view: 'terminal', serverId: 'm1a2b3c4d' })
  assert.deepEqual(bodies[1], { deviceId: 'node//y', view: 'files' })
})
