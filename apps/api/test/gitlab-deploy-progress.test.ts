import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeOutputReader, recomputePercent, redact, startDeploy, viewJob, DEPLOY_STEPS, type DeployDeps } from '../src/lib/gitlab/deploy'

const size = { fits: true, reason: null, cores: 2, memoryMb: 2048, diskGb: 30, concurrency: 2, freeCores: 2, freeMemMb: 4096, usableMemMb: 3072 }
const gitlab = { post: async () => ({ id: 7, token: 'glrt-abcdefgh12345' }), get: async () => ({ online: true }), del: async () => ({}) } as any

test('reads apt package counts and keeps a 20-line log without the token', () => {
    const job: any = { status: 'running', steps: DEPLOY_STEPS.map(s => ({ ...s, status: 'pending' })), log: [], percent: 0, stage: null, startedAt: Date.now() }
    job.steps.forEach((s: any) => { if (s.id !== 'install') s.status = 'done' })
    job.steps.find((s: any) => s.id === 'install').status = 'running'
    const read = makeOutputReader(job, 'install', () => 'glrt-abcdefgh12345')
    const lines = ['::total:: 4', ...Array.from({ length: 30 }, (_, i) => `noise ${i} glrt-abcdefgh12345`), 'Setting up docker.io (1.0) ...', 'Setting up gitlab-runner (2.0) ...']
    read(lines.join('\n') + '\n')
    const s = job.steps.find((x: any) => x.id === 'install')
    assert.deepEqual(s.sub, { done: 2, total: 4 })
    assert.equal(s.stage, 'apt: installing gitlab-runner (2 of 4 packages)')
    assert.equal(job.log.length, 20)
    assert.ok(!job.log.join('\n').includes('glrt-'))
    assert.equal(recomputePercent(job), 68)
  })
test('the stage only moves forward: late apt lines after "Registering with GitLab" do not bring the apt stage back', () => {
    const job: any = { status: 'running', steps: DEPLOY_STEPS.map(s => ({ ...s, status: 'pending' })), log: [], percent: 0, stage: null, startedAt: Date.now() }
    job.steps.find((s: any) => s.id === 'install').status = 'running'
    const read = makeOutputReader(job, 'install', () => 'glrt-abcdefgh12345')
    const s = () => job.steps.find((x: any) => x.id === 'install')
    read('::total:: 3\nSetting up a (1) ...\nSetting up b (1) ...\n::stage:: Registering with GitLab\n')
    assert.equal(s().stage, 'Registering with GitLab')
    read('Setting up c (1) ...\n')
    assert.equal(s().stage, 'Registering with GitLab')
    assert.equal(job.stage, 'Registering with GitLab')
    assert.deepEqual(s().sub, { done: 3, total: 3 })
    read('::stage:: Checking the runner\nSetting up d (1) ...\n')
    assert.equal(s().stage, 'Checking the runner')
    assert.equal(job.log.filter((l: string) => l.startsWith('Setting up')).length, 4)
  })
test('redacts token-shaped text', () => { assert.equal(redact('x glrt-abcdefghij y'), 'x [token] y') })
test('a create refused on feature flags fails the step by name, shows it, and nothing stays pending', async () => {
    const d: DeployDeps = {
      gitlab, gitlabUrl: 'https://gl.example', sleep: async () => {}, audit: async () => {},
      createGuest: async () => { throw new Error('Proxmox POST /nodes/n/lxc: HTTP 403 Permission check failed (changing feature flags (except nesting) is only allowed for root@pam)') },
      runInGuest: async () => ({ code: 0, output: '' }),
    }
    const { job, done } = startDeploy({ node: 'n', name: 'r', size, clusterTag: 'home', actor: 'a' }, d)
    await done
    const v = viewJob(job)
    assert.equal(v.status, 'failed')
    assert.ok(v.error.includes('Step "Create the container" failed'))
    assert.ok(v.error.includes('root@pam'))
    assert.deepEqual(v.steps.map(s => s.status), ['done', 'failed', 'pending', 'pending'])
    assert.notEqual(v.steps[1].elapsedSec, undefined)
  })
test('a step that never returns is stopped with a plain message', async () => {
    const d: DeployDeps = { gitlab: { ...gitlab, post: () => new Promise(() => {}) }, gitlabUrl: 'https://gl.example', sleep: async () => {}, audit: async () => {}, timeouts: { token: 50 }, createGuest: async () => { throw new Error('x') }, runInGuest: async () => ({ code: 0, output: '' }) }
    const { job, done } = startDeploy({ node: 'n', name: 'r', size, clusterTag: 'home', actor: 'a' }, d)
    await done
    assert.ok(job.error.includes('did not finish within'))
  })
