// Plex removal: each kind of item uses the right Plex delete call, and every Plex failure is said in plain words.
import test from 'node:test'
import assert from 'node:assert/strict'
import { executePlan, plainFailure, PLEX_DELETION_OFF, type Plan, type PlanItem, type EngineDeps } from '../src/lib/plex-remove/engine'

type Meta = { type: string; title: string; ratingKey: string; Media?: any[]; Location?: any[] }
function plexFake(metas: Record<string, Meta>, opts: { deleteError?: string; allow?: boolean } = {}) {
  const deletes: string[] = []
  const client: any = {
    async get(p: string) {
      if (p === '/status/sessions') return { MediaContainer: {} }
      if (p === '/:/prefs') return { MediaContainer: { Setting: [{ id: 'allowMediaDeletion', value: opts.allow ?? true }] } }
      const m = /^\/library\/metadata\/(\d+)(\/media\/(\d+))?$/.exec(p)
      if (m && metas[m[1]]) return { MediaContainer: { Metadata: [metas[m[1]]] } }
      if (m) return { MediaContainer: { Metadata: [] } }
      if (/\/children$/.test(p)) return { MediaContainer: { Metadata: [{ ratingKey: '31' }, { ratingKey: '32' }] } }
      throw new Error('HTTP 404')
    },
    async delete(p: string) {
      deletes.push(p)
      if (opts.deleteError) throw new Error(opts.deleteError)
      const m = /^\/library\/metadata\/(\d+)$/.exec(p)
      if (m) delete metas[m[1]]
      const v = /^\/library\/metadata\/(\d+)\/media\/(\d+)$/.exec(p)
      if (v) metas[v[1]].Media = (metas[v[1]].Media ?? []).filter(x => String(x.id) !== v[2])
      return null
    },
    async trigger() { return null },
  }
  return { client, deletes }
}
const item = (id: string, step: any, title: string): PlanItem => ({
  id, title, via: 'plex', step, files: [], sizeBytes: 0, note: '', warnings: [], keptBy: null, blocked: null, plex: { keys: [], section: null, folder: null },
})
const plan = (items: PlanItem[]): Plan => ({ id: 'p', owner: 'o', scope: 'library', createdAt: 0, items, totalBytes: 0, skipped: [] })
const deps = (client: any): EngineDeps => ({ plex: async () => client, sonarr: async () => null, radarr: async () => null })

for (const [type, key] of [['movie', '10'], ['show', '20'], ['season', '30'], ['episode', '40']] as const) {
  test(`a ${type} is deleted with one DELETE on its own key, and read back`, async () => {
    const f = plexFake({ [key]: { type, title: 'T', ratingKey: key } })
    const step: any = { kind: 'plex-item', ratingKey: key, expect: { type, title: 'T', ...(type === 'season' ? { children: ['31', '32'] } : {}) } }
    const r = await executePlan(plan([item('i', step, 'T')]), deps(f.client), 'me')
    assert.deepEqual(f.deletes, [`/library/metadata/${key}`])
    assert.equal(r.results[0].removed, true)
  })
}

test('one version of a film is deleted through its media id only', async () => {
  const f = plexFake({ '10': { type: 'movie', title: 'T', ratingKey: '10', Media: [{ id: 1 }, { id: 2 }] } })
  const r = await executePlan(plan([item('i', { kind: 'plex-media', ratingKey: '10', mediaId: '2', expect: { type: 'movie', title: 'T' } }, 'T')]), deps(f.client), 'me')
  assert.deepEqual(f.deletes, ['/library/metadata/10/media/2'])
  assert.equal(r.results[0].removed, true)
})

test('Plex 400 on a show says Plex cannot delete in that folder, in words, with no HTTP code', async () => {
  const f = plexFake({ '20': { type: 'show', title: 'Dark', ratingKey: '20', Location: [{ path: '/media/TV/Dark' }] } }, { deleteError: 'Plex returned HTTP 400' })
  const r = await executePlan(plan([item('i', { kind: 'plex-item', ratingKey: '20', expect: { type: 'show', title: 'Dark' } }, 'Dark')]), deps(f.client), 'me')
  assert.equal(r.results[0].removed, false)
  assert.match(r.results[0].message, /Plex could not delete the files/)
  assert.match(r.results[0].message, /\/media\/TV\/Dark/)
  assert.doesNotMatch(r.results[0].message, /HTTP|refused/)
})

test('Plex 400 with "Allow media deletion" off names that setting instead', async () => {
  const f = plexFake({ '10': { type: 'movie', title: 'T', ratingKey: '10' } }, { deleteError: 'Plex returned HTTP 400', allow: false })
  const r = await executePlan(plan([item('i', { kind: 'plex-item', ratingKey: '10', expect: { type: 'movie', title: 'T' } }, 'T')]), deps(f.client), 'me')
  assert.equal(r.results[0].message, PLEX_DELETION_OFF)
})

test('other failures are plain words', () => {
  assert.match(plainFailure('Plex', new Error('Plex returned HTTP 401')), /did not accept HyperProx's sign-in/)
  assert.match(plainFailure('Plex', new Error('Plex returned HTTP 503')), /error of its own/)
  assert.match(plainFailure('Plex', new Error('The operation was aborted due to timeout')), /did not answer in time/)
  assert.match(plainFailure('Sonarr', new Error('fetch failed')), /could not reach Sonarr/)
  assert.doesNotMatch(plainFailure('Radarr', new Error('Radarr returned HTTP 422')), /HTTP/)
})
