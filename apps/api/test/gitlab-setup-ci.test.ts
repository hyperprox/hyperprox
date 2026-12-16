// GitLab "Set up CI": stack detection, the proposed pipeline, and the branch + merge request it opens (never the
// default branch; a failure removes the branch it made). A made-up GitLab stands in; names are invented.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectStack, proposePipeline, readProposal, createSetupMr } from '../src/lib/gitlab/ci-setup'
import { parseAction, readOverview, runAction, type GitlabClient } from '../src/lib/gitlab/service'
import { describeAction } from '../src/lib/confirm-text'
import { parse } from 'yaml'
import { requiredRole } from '../src/lib/roles'

interface Repo { files: Record<string, string>; ci?: boolean; failOn?: 'branch' | 'commit' | 'mr'; failDelete?: boolean }
function fake(repo: Repo) {
  const calls: string[] = []
  const branches = new Set(['main'])
  const c: GitlabClient = {
    get: async (p: string) => {
      if (p === '/api/v4/projects/7') return { id: 7, default_branch: 'main' }
      if (p.startsWith('/api/v4/projects/7/repository/tree')) return Object.keys(repo.files).concat(repo.ci ? ['.gitlab-ci.yml'] : []).map(name => ({ name }))
      throw new Error('GitLab returned HTTP 404')
    },
    text: async (p: string) => { const f = decodeURIComponent(p.split('/files/')[1].split('/raw')[0]); if (f in repo.files) return repo.files[f]; throw new Error('GitLab returned HTTP 404') },
    bytes: async () => { throw new Error('no') },
    post: async (p: string, b: any) => {
      calls.push(`POST ${p.replace('/api/v4/projects/7', '')} ${b.branch ?? b.source_branch ?? ''}`)
      if (p.endsWith('/branches')) { if (repo.failOn === 'branch') throw new Error('GitLab returned HTTP 400'); branches.add(b.branch); return { name: b.branch } }
      if (p.endsWith('/commits')) { assert.ok(branches.has(b.branch) && b.branch !== 'main', 'commit goes to the new branch'); if (repo.failOn === 'commit') throw new Error('GitLab returned HTTP 400'); calls.push(`commit ${b.actions[0].file_path}`); calls.push(b.actions[0].content); return { id: 'abc123' } }
      if (p.endsWith('/merge_requests')) { if (repo.failOn === 'mr') throw new Error('GitLab returned HTTP 409'); assert.equal(b.target_branch, 'main'); assert.notEqual(b.source_branch, 'main'); return { iid: 3, web_url: 'https://gl.example/demo/app/-/merge_requests/3' } }
      throw new Error('unexpected ' + p)
    },
    put: async () => null,
    del: async (p: string) => { calls.push(`DELETE ${decodeURIComponent(p.replace('/api/v4/projects/7', ''))}`); if (repo.failDelete) throw new Error('x'); branches.delete(decodeURIComponent(p.split('/branches/')[1])) },
  }
  return { c, calls, branches }
}
const writes = (calls: string[]) => calls.filter(x => /^(POST|DELETE)/.test(x))

test('stack detection from top-level files, in a fixed order', () => {
  assert.equal(detectStack(['package.json', 'Dockerfile']), 'node')
  assert.equal(detectStack(['requirements.txt']), 'python')
  assert.equal(detectStack(['pyproject.toml']), 'python')
  assert.equal(detectStack(['go.mod']), 'go')
  assert.equal(detectStack(['Cargo.toml']), 'rust')
  assert.equal(detectStack(['Dockerfile', 'index.html']), 'docker')
  assert.equal(detectStack(['index.html', 'style.css']), 'static')
  assert.equal(detectStack(['README.md']), null)
})

test('node pipeline: package manager from the lock file, only jobs the scripts support, all tagged cpu', () => {
  const p = proposePipeline('node', ['package.json', 'pnpm-lock.yaml'], 'main', { scripts: { test: 'vitest', build: 'vite build' } })
  assert.match(p.yaml, /tags: \[cpu\]/)
  assert.match(p.yaml, /pnpm install --frozen-lockfile/); assert.match(p.yaml, /pnpm run test/); assert.match(p.yaml, /pnpm run build/)
  assert.match(p.yaml, /^stages: \[install, test, build\]/)
  assert.ok(p.plain.some(l => /install: installs the dependencies with pnpm/.test(l)))
  assert.ok(p.plain.some(l => /Nothing is pushed to main/.test(l)))
  const q = proposePipeline('node', ['package.json'], 'trunk', { scripts: { test: 'echo "Error: no test specified" && exit 1' } })
  assert.doesNotMatch(q.yaml, /^test:/m); assert.doesNotMatch(q.yaml, /^build:/m)
  assert.match(q.yaml, /npm install/)
  assert.ok(q.plain.some(l => /test: left out/.test(l)) && q.plain.some(l => /build: left out/.test(l)))
})

test('each stack yields a cpu-tagged pipeline with the right commands', () => {
  const y = (s: any, f: string[], extra?: string) => proposePipeline(s, f, 'main', undefined, extra).yaml
  assert.match(y('python', ['requirements.txt', 'tests'], 'pytest'), /python -m pytest/)
  assert.match(y('python', ['requirements.txt']), /compileall/)
  assert.match(y('python', ['pyproject.toml']), /python -m build/)
  assert.match(y('go', ['go.mod']), /go test .\/\.\.\./)
  assert.match(y('rust', ['Cargo.toml']), /cargo build --release/)
  assert.match(y('docker', ['Dockerfile']), /hadolint Dockerfile/)
  assert.match(y('static', ['index.html']), /test -s index.html/)
  for (const [s, f] of [['python', ['requirements.txt']], ['go', ['go.mod']], ['rust', ['Cargo.toml']], ['docker', ['Dockerfile']], ['static', ['index.html']]] as const) assert.match(y(s, [...f]), /^ {2}tags: \[cpu\]$/m, s)
})

test('every proposed pipeline is valid YAML whose jobs sit in the stages it names', () => {
  const cases: Array<[any, string[], any?, string?]> = [['node', ['package.json', 'yarn.lock'], { scripts: { test: 'jest', build: 'tsc' } }], ['python', ['pyproject.toml', 'requirements.txt'], undefined, 'pytest'], ['go', ['go.mod']], ['rust', ['Cargo.toml']], ['docker', ['Dockerfile']], ['static', ['index.html']]]
  for (const [stack, files, pkg, req] of cases) {
    const doc = parse(proposePipeline(stack, files, 'main', pkg, req).yaml)
    assert.deepEqual(doc.default.tags, ['cpu'], stack)
    for (const [k, v] of Object.entries<any>(doc)) if (!['stages', 'default'].includes(k)) assert.ok(doc.stages.includes(v.stage) && Array.isArray(v.script) && v.script.length, `${stack}:${k}`)
  }
})

test('a project that already has CI, an empty repo or an unknown stack gets no proposal and nothing is written', async () => {
  for (const [repo, code] of [[{ files: { 'package.json': '{}' }, ci: true }, 'already_set_up'], [{ files: { 'README.md': '' } }, 'no_stack']] as const) {
    const f = fake(repo)
    await assert.rejects(() => createSetupMr(f.c, 7), (e: any) => e.code === code)
    assert.deepEqual(writes(f.calls), [])
  }
})

test('success: a new branch gets the file, a merge request targets the default branch, the default branch is never written', async () => {
  const f = fake({ files: { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'package-lock.json': '' } })
  const r = await createSetupMr(f.c, 7, Date.parse('2026-12-16T10:30:00Z'))
  assert.equal(r.branch, 'hyperprox/setup-ci-202612161030'); assert.equal(r.iid, 3)
  assert.deepEqual(writes(f.calls), ['POST /repository/branches hyperprox/setup-ci-202612161030', 'POST /repository/commits hyperprox/setup-ci-202612161030', 'POST /merge_requests hyperprox/setup-ci-202612161030'])
  assert.ok(f.calls.includes('commit .gitlab-ci.yml'))
  assert.ok(f.branches.has(r.branch) && f.branches.has('main'))
})

test('failure leaves nothing half-made: the branch it created is removed', async () => {
  for (const failOn of ['commit', 'mr'] as const) {
    const f = fake({ files: { 'go.mod': '' }, failOn })
    await assert.rejects(() => createSetupMr(f.c, 7, 0), (e: any) => e.code === 'not_applied' && /Nothing was left behind/.test(e.message))
    assert.deepEqual([...f.branches], ['main'], failOn)
    assert.ok(f.calls.some(x => x.startsWith('DELETE /repository/branches/hyperprox/setup-ci-')))
  }
  const g = fake({ files: { 'go.mod': '' }, failOn: 'branch' })
  await assert.rejects(() => createSetupMr(g.c, 7, 0), (e: any) => /Nothing was left behind/.test(e.message))
  assert.ok(!g.calls.some(x => x.startsWith('DELETE')), 'no branch was made, so none is deleted')
  const h = fake({ files: { 'go.mod': '' }, failOn: 'mr', failDelete: true })
  await assert.rejects(() => createSetupMr(h.c, 7, 0), (e: any) => /could not be removed; delete it in GitLab/.test(e.message))
})

test('the action is audited first and after, and a failure is audited; the proposal is read-only', async () => {
  const f = fake({ files: { 'Cargo.toml': '' } })
  const events: string[] = []
  const audit = async (a: string) => { events.push(a) }
  const r = await runAction({ action: 'setup-ci', project: 7 }, 'a@example.com', { client: f.c, audit, actionsAllowed: true })
  assert.match(r.message, /Merge request !3 is open/)
  assert.deepEqual(events, ['gitlab.setup-ci', 'gitlab.setup-ci.done'])
  const bad = fake({ files: { 'Cargo.toml': '' }, failOn: 'commit' }); events.length = 0
  await assert.rejects(() => runAction({ action: 'setup-ci', project: 7 }, 'a', { client: bad.c, audit, actionsAllowed: true }))
  assert.deepEqual(events, ['gitlab.setup-ci', 'gitlab.setup-ci.failed'])
  await assert.rejects(() => runAction({ action: 'setup-ci', project: 7 }, 'a', { client: f.c, audit, actionsAllowed: false }), (e: any) => e.code === 'actions_off')
  const calls0 = fake({ files: { 'go.mod': '' } })
  const prop = await readProposal(calls0.c, 7)
  assert.equal(prop.stack, 'go'); assert.deepEqual(writes(calls0.calls), [])
  assert.throws(() => parseAction({ action: 'setup-ci' }), (e: any) => e.code === 'bad_request')
  assert.equal(parseAction({ action: 'setup-ci', project: 7, yaml: 'evil: true' }).action, 'setup-ci')
})

test('roles and confirm text', () => {
  assert.equal(requiredRole('GET', '/api/plugins/gitlab/ci-proposal/7'), 'operator')
  assert.equal(requiredRole('POST', '/api/plugins/gitlab/actions'), 'operator')
  assert.match(describeAction('POST', '/api/plugins/gitlab/actions', '/api/plugins/gitlab/actions', {}, { action: 'setup-ci', project: 7 }), /^Set up CI for GitLab project #7\?.*default branch is not changed/)
})

test('overview: hasCi is true, false on a 404, and null when GitLab could not say', async () => {
  const c: any = {
    get: async (p: string) => {
      if (p.startsWith('/api/v4/runners/all')) return []
      if (p.startsWith('/api/v4/projects?')) return [{ id: 1, path: 'a', default_branch: 'main' }, { id: 2, path: 'b', default_branch: 'main' }, { id: 3, path: 'c', default_branch: 'main' }, { id: 4, path: 'd' }]
      if (p.startsWith('/api/v4/projects/1/repository/files/.gitlab-ci.yml')) return { file_name: '.gitlab-ci.yml' }
      if (p.startsWith('/api/v4/projects/2/repository/files/.gitlab-ci.yml')) throw new Error('GitLab returned HTTP 404')
      if (p.startsWith('/api/v4/projects/3/repository/files/.gitlab-ci.yml')) throw new Error('GitLab returned HTTP 502')
      throw new Error('GitLab returned HTTP 404')
    },
  }
  const o = await readOverview(c, [], { actionsAllowed: true })
  assert.deepEqual(o.projects.map(p => [p.id, p.hasCi]), [[1, true], [2, false], [3, null], [4, null]])
})
