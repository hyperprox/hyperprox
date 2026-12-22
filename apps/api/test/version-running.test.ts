// The version HyperProx says it is: the release that runs, not the checkout on disk.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { resolveVersion } from '../src/lib/version'
import { SelfUpdateService } from '../src/lib/self-update/service'
import { RealShell } from '../src/lib/self-update/shell'

const G = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' }

test('a checkout that moved on is not what runs: the running release is reported, and the other as built or only downloaded', async () => {
  const dir = fs.mkdtempSync(path.join(process.env.HPX_TEST_TMP_BASE ?? os.tmpdir(), 'ver-'))
  const git = (...a: string[]) => execFileSync('git', a, { cwd: dir, encoding: 'utf8', env: { ...process.env, ...G } }).trim()
  const commit = (v: string) => { fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: v })); git('add', 'package.json'); git('commit', '-qm', v); return git('rev-parse', 'HEAD') }
  try {
    git('init', '-q', '-b', 'main')
    const old = commit('0.11.0-beta'), next = commit('0.12.0-beta')
    const base = path.join(dir, 'apps/api/dist/lib'); fs.mkdirSync(base, { recursive: true })
    assert.equal(resolveVersion(base).version, '0.12.0-beta', 'without releases, the checkout as before')
    const release = (id: string, sha: string) => { for (const d of ['frontend', 'api-dist']) fs.mkdirSync(path.join(dir, 'releases', id, d), { recursive: true }); fs.writeFileSync(path.join(dir, 'releases', id, 'sha'), `${sha.slice(0, 7)}\n`) }
    const live = `20261221-152121-${old.slice(0, 7)}`, built = `20261221-222735-${next.slice(0, 7)}`
    release(live, old); fs.symlinkSync(path.join(dir, 'releases', live), path.join(dir, 'releases', 'current'))
    const v = resolveVersion(base)
    assert.equal(v.version, '0.11.0-beta'); assert.equal(v.sha, old.slice(0, 7))
    const svc = new SelfUpdateService({ dir, dataDir: path.join(dir, 'data'), sh: new RealShell(), config: {} as any, runningSha: v.sha } as any)
    assert.deepEqual(await svc.notRunning(), { version: '0.12.0-beta', commit: next.slice(0, 7), built: false, builtAt: null })
    release(built, next)
    const w = await svc.notRunning()
    assert.equal(w!.built, true); assert.equal(w!.builtAt, '2026-12-21T22:27:35')
    fs.writeFileSync(path.join(dir, 'releases', live, 'version'), '0.11.1-beta\n'); fs.writeFileSync(path.join(dir, 'releases', live, 'describe'), 'v0.11.1-beta\n')
    assert.deepEqual(resolveVersion(base), { version: '0.11.1-beta', sha: old.slice(0, 7), describe: 'v0.11.1-beta' }, 'what the deploy wrote wins')
    git('checkout', '-q', old)
    assert.equal(await svc.notRunning(), null)
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
})
