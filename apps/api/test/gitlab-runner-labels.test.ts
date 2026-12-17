import { test } from 'node:test'
import assert from 'node:assert/strict'
import { runnerLabels, startDeploy, type DeployDeps } from '../src/lib/gitlab/deploy'
import { parseAction, runAction } from '../src/lib/gitlab/service'
import { describeAction } from '../src/lib/confirm-text'

const mk = (memoryMb: number, concurrency: number) => ({ fits: true, reason: null, cores: concurrency, memoryMb, diskGb: 30, concurrency, freeCores: 4, freeMemMb: 20000, usableMemMb: 15000 })

test('labels: cpu always, big from 8 GB, slots-N from concurrency, then the cluster tag', () => {
  assert.deepEqual(runnerLabels(mk(2048, 1), 'home'), ['hyperprox', 'home', 'cpu', 'slots-1'])
  assert.deepEqual(runnerLabels(mk(6144, 3), 'home'), ['hyperprox', 'home', 'cpu', 'slots-3'])
  assert.deepEqual(runnerLabels(mk(8192, 4), 'remote-cabin'), ['hyperprox', 'remote-cabin', 'cpu', 'big', 'slots-4'])
})

test('a deploy registers the runner with exactly those labels', async () => {
  const sent: any[] = []
  const d: DeployDeps = {
    gitlab: { post: async (_p: string, b: any) => { sent.push(b); return { id: 7, token: ['glrt', 'FAKENOTREAL1234'].join('-') } }, get: async () => ({ online: true }), del: async () => undefined } as any,
    gitlabUrl: 'https://gl.example', sleep: async () => {}, audit: async () => {},
    createGuest: async () => ({ vmid: 9, remove: async () => {} }), runInGuest: async () => ({ code: 0, output: '' }),
  }
  const { done } = startDeploy({ node: 'n', name: 'r', size: mk(8192, 4), clusterTag: 'remote-cabin', actor: 'a' }, d)
  await done
  assert.deepEqual(sent[0].tag_list, ['hyperprox', 'remote-cabin', 'cpu', 'big', 'slots-4'])
})

test('set-labels: audited first, PUT tag_list, read back; a mismatch is refused', async () => {
  const events: string[] = []
  let stored: string[] = []
  const client: any = {
    put: async (p: string, b: any) => { events.push(`PUT ${p} ${JSON.stringify(b)}`); stored = b.tag_list },
    get: async () => ({ tag_list: stored }),
  }
  const audit = async (a: string, d: any) => { events.push(`audit ${a} ${d.tags.join(',')}`) }
  const r = await runAction({ action: 'set-labels', runner: 3, tags: ['home', 'cpu', 'cpu'] }, 'a@example.com', { client, audit, actionsAllowed: true })
  assert.deepEqual(events, ['audit gitlab.set-labels home,cpu', 'PUT /api/v4/runners/3 {"tag_list":["home","cpu"]}'])
  assert.match(r.message, /home, cpu/)
  client.put = async () => { stored = ['home'] }
  await assert.rejects(() => runAction({ action: 'set-labels', runner: 3, tags: ['home', 'cpu'] }, 'a', { client, audit, actionsAllowed: true }), (e: any) => e.code === 'not_applied')
  await assert.rejects(() => runAction({ action: 'set-labels', runner: 3, tags: ['cpu'] }, 'a', { client, audit, actionsAllowed: false }), (e: any) => e.code === 'actions_off')
})

test('set-labels: bad bodies are refused before anything happens', () => {
  for (const bad of [{ action: 'set-labels', runner: 3 }, { action: 'set-labels', runner: 3, tags: [] }, { action: 'set-labels', runner: 3, tags: ['x; rm'] }, { action: 'set-labels', runner: 3, tags: [1] }, { action: 'set-labels', tags: ['cpu'] }, { action: 'set-labels', runner: 3, tags: Array.from({ length: 21 }, (_, i) => `t${i}`) }]) {
    assert.throws(() => parseAction(bad), (e: any) => e.code === 'bad_request', JSON.stringify(bad))
  }
})

test('the confirm sentence names the labels, only plain ones', () => {
  const say = (b: any) => describeAction('POST', '/api/plugins/gitlab/actions', '/api/plugins/gitlab/actions', {}, b)
  assert.match(say({ action: 'set-labels', runner: 3, tags: ['home', 'cpu'] }), /^Set the labels of GitLab runner #3 to home, cpu\?/)
  assert.match(say({ action: 'set-labels', runner: 3, tags: ['x; rm -rf /'] }), /to the list you chose\?/)
})
