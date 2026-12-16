// =============================================================================
//  HyperProx — GitLab: "Set up CI for this project"
//
//  For a project with no .gitlab-ci.yml: read the repository's top-level files, name the stack, and propose a minimal
//  pipeline (install, test, build) whose jobs all ask for a runner labelled `cpu`. The YAML is built here from fixed
//  templates, never from anything the repository or the browser sends. On confirm it is committed on a NEW branch and
//  opened as a merge request; the default branch is never written to, and a failure at any step removes the branch it
//  made, so nothing is left half-done.
// =============================================================================

import { GitlabRefusal, logTail, type GitlabClient } from './service'

export type Stack = 'node' | 'python' | 'go' | 'rust' | 'docker' | 'static'
export interface Proposal { stack: Stack; stackName: string; defaultBranch: string; plain: string[]; yaml: string }

const NAMES: Record<Stack, string> = { node: 'Node.js', python: 'Python', go: 'Go', rust: 'Rust', docker: 'a Dockerfile', static: 'a plain static website' }

/** The stack the top-level file names point to, first match wins in this order; null when none is recognised. */
export function detectStack(files: string[]): Stack | null {
  const has = (n: string) => files.includes(n)
  if (has('package.json')) return 'node'
  if (has('pyproject.toml') || has('requirements.txt')) return 'python'
  if (has('go.mod')) return 'go'
  if (has('Cargo.toml')) return 'rust'
  if (has('Dockerfile')) return 'docker'
  if (has('index.html')) return 'static'
  return null
}

const NO_TEST = /no test specified/i

interface Job { name: string; stage: string; image?: string; script: string[]; extra?: string[] }
const render = (image: string, jobs: Job[], stages: string[]): string => [
  `stages: [${stages.join(', ')}]`, '', 'default:', `  image: ${image}`, '  tags: [cpu]', '',
  ...jobs.flatMap(j => [`${j.name}:`, `  stage: ${j.stage}`, ...(j.image ? [`  image: ${j.image}`] : []), ...(j.extra ?? []), '  script:', ...j.script.map(c => `    - ${c}`), '']),
].join('\n').replace(/\n+$/, '\n')

/** A pipeline for the stack. `files` are the top-level names, `pkg` the parsed package.json (node), `req` the text of requirements.txt/pyproject (python). */
export function proposePipeline(stack: Stack, files: string[], defaultBranch: string, pkg?: any, req?: string): Proposal {
  const has = (n: string) => files.includes(n)
  const plain: string[] = [`This looks like ${NAMES[stack]} project.`]
  let yaml = ''
  if (stack === 'node') {
    const sc = pkg && typeof pkg.scripts === 'object' && pkg.scripts ? pkg.scripts : {}
    const hasTest = typeof sc.test === 'string' && !NO_TEST.test(sc.test)
    const hasBuild = typeof sc.build === 'string'
    const pm = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm'
    const install = pm === 'pnpm' ? ['corepack enable', 'pnpm install --frozen-lockfile'] : pm === 'yarn' ? ['corepack enable', 'yarn install --frozen-lockfile'] : [has('package-lock.json') ? 'npm ci' : 'npm install']
    const run = (s: string) => (pm === 'npm' ? `npm run ${s}` : `${pm} run ${s}`)
    const keep = ['  artifacts:', '    paths: [node_modules/]', '    expire_in: 1 hour']
    const use = ['  needs: [install]']
    const jobs: Job[] = [{ name: 'install', stage: 'install', image: 'node:22', script: install, extra: keep }]
    if (hasTest) jobs.push({ name: 'test', stage: 'test', image: 'node:22', script: [...(pm === 'npm' ? [] : ['corepack enable']), run('test')], extra: use })
    if (hasBuild) jobs.push({ name: 'build', stage: 'build', image: 'node:22', script: [...(pm === 'npm' ? [] : ['corepack enable']), run('build')], extra: [...use, '  artifacts:', '    paths: [dist/, build/, .next/, out/]', '    when: on_success', '    expire_in: 1 week'] })
    yaml = render('node:22', jobs, ['install', ...(hasTest ? ['test'] : []), ...(hasBuild ? ['build'] : [])])
    plain.push(`install: installs the dependencies with ${pm}.`)
    plain.push(hasTest ? `test: runs "${run('test')}".` : 'test: left out, because package.json has no test script.')
    plain.push(hasBuild ? `build: runs "${run('build')}" and keeps its output for a week.` : 'build: left out, because package.json has no build script.')
  } else if (stack === 'python') {
    const hasPytest = /pytest/i.test(req ?? '') || has('tests') || has('pytest.ini')
    const venv = ['python -m venv .venv', '. .venv/bin/activate']
    const inst = has('requirements.txt') ? 'pip install -r requirements.txt' : 'pip install .'
    const jobs: Job[] = [
      { name: 'install', stage: 'install', script: [...venv, inst, ...(hasPytest ? ['pip install pytest'] : [])], extra: ['  artifacts:', '    paths: [.venv/]', '    expire_in: 1 hour'] },
      { name: 'test', stage: 'test', script: ['. .venv/bin/activate', hasPytest ? 'python -m pytest' : 'python -m compileall -q .'], extra: ['  needs: [install]'] },
    ]
    if (has('pyproject.toml')) jobs.push({ name: 'build', stage: 'build', script: ['. .venv/bin/activate', 'pip install build', 'python -m build'], extra: ['  needs: [install]', '  artifacts:', '    paths: [dist/]', '    expire_in: 1 week'] })
    yaml = render('python:3.12', jobs, ['install', 'test', ...(has('pyproject.toml') ? ['build'] : [])])
    plain.push(`install: makes a virtual environment and installs the dependencies (${has('requirements.txt') ? 'requirements.txt' : 'pyproject.toml'}).`)
    plain.push(hasPytest ? 'test: runs pytest.' : 'test: no tests were found, so it only checks that every file compiles.')
    plain.push(has('pyproject.toml') ? 'build: builds the package and keeps it for a week.' : 'build: left out, because there is no pyproject.toml.')
  } else if (stack === 'go') {
    yaml = render('golang:1.23', [
      { name: 'install', stage: 'install', script: ['go mod download'] },
      { name: 'test', stage: 'test', script: ['go test ./...'] },
      { name: 'build', stage: 'build', script: ['go build ./...'] },
    ], ['install', 'test', 'build'])
    plain.push('install: downloads the modules.', 'test: runs "go test ./...".', 'build: runs "go build ./...".')
  } else if (stack === 'rust') {
    yaml = render('rust:1', [
      { name: 'install', stage: 'install', script: ['cargo fetch'] },
      { name: 'test', stage: 'test', script: ['cargo test'] },
      { name: 'build', stage: 'build', script: ['cargo build --release'] },
    ], ['install', 'test', 'build'])
    plain.push('install: fetches the crates.', 'test: runs "cargo test".', 'build: runs "cargo build --release".')
  } else if (stack === 'docker') {
    yaml = render('hadolint/hadolint:latest-debian', [{ name: 'test', stage: 'test', script: ['hadolint Dockerfile'] }], ['test'])
    plain.push('test: checks the Dockerfile with hadolint.', 'install and build: left out. Building an image needs a runner that allows privileged containers, which runners made by HyperProx do not, so add that step yourself when you have one.')
  } else {
    yaml = render('alpine:3.20', [
      { name: 'test', stage: 'test', script: ['test -s index.html'] },
      { name: 'build', stage: 'build', script: ['mkdir -p dist', 'tar --exclude=./.git --exclude=./dist -czf /tmp/site.tgz .', 'cp /tmp/site.tgz dist/'], extra: ['  artifacts:', '    paths: [dist/]', '    expire_in: 1 week'] },
    ], ['test', 'build'])
    plain.push('test: checks that index.html exists and is not empty.', 'build: packs the site into one archive and keeps it for a week.', 'install: not needed.')
  }
  plain.push('Every job asks for a runner labelled cpu.', `It is committed on a new branch and opened as a merge request into ${defaultBranch}. Nothing is pushed to ${defaultBranch}.`)
  return { stack, stackName: NAMES[stack], defaultBranch, plain, yaml }
}

const enc = encodeURIComponent

/** Read the project's top-level files and build the proposal. Refuses when CI exists, the repository is empty, or no stack is recognised. */
export async function readProposal(c: GitlabClient, project: number): Promise<Proposal> {
  const p = await c.get(`/api/v4/projects/${project}`, 15_000).catch(() => null)
  const branch = typeof p?.default_branch === 'string' ? p.default_branch : ''
  if (!branch) throw new GitlabRefusal('bad_request', 'The project has no default branch yet, so there is nothing to build a pipeline from.')
  const tree = await c.get(`/api/v4/projects/${project}/repository/tree?ref=${enc(branch)}&per_page=100`, 15_000).catch(() => [])
  const files: string[] = (Array.isArray(tree) ? tree : []).map((t: any) => String(t?.name ?? '')).filter(Boolean)
  if (files.includes('.gitlab-ci.yml')) throw new GitlabRefusal('already_set_up', 'This project already has a .gitlab-ci.yml.', 409)
  const stack = detectStack(files)
  if (!stack) throw new GitlabRefusal('no_stack', 'No package.json, pyproject.toml, requirements.txt, go.mod, Cargo.toml, Dockerfile or index.html was found at the top of the repository, so no pipeline is proposed.', 422)
  const raw = (f: string) => c.text(`/api/v4/projects/${project}/repository/files/${enc(f)}/raw?ref=${enc(branch)}`, 15_000, 256 * 1024).catch(() => '')
  let pkg: any
  if (stack === 'node') { try { pkg = JSON.parse(await raw('package.json')) } catch { pkg = undefined } }
  const req = stack === 'python' ? (await raw('requirements.txt')) + (await raw('pyproject.toml')) : undefined
  return proposePipeline(stack, files, branch, pkg, req)
}

/** Commit the proposal on a new branch and open a merge request. Returns the merge request's number and address. Removes the branch if any later step fails. */
export async function createSetupMr(c: GitlabClient, project: number, now = Date.now()): Promise<{ iid: number; url: string; branch: string }> {
  const prop = await readProposal(c, project)
  const stamp = new Date(now).toISOString().replace(/[-:T]/g, '').slice(0, 12)
  const branch = `hyperprox/setup-ci-${stamp}`
  if (branch === prop.defaultBranch) throw new GitlabRefusal('bad_request', 'Refusing to write to the default branch.')
  let made = false
  try {
    const b = await c.post(`/api/v4/projects/${project}/repository/branches`, { branch, ref: prop.defaultBranch }, 20_000)
    if (b?.name !== branch) throw new GitlabRefusal('not_applied', 'GitLab did not create the branch.', 502)
    made = true
    const cm = await c.post(`/api/v4/projects/${project}/repository/commits`, {
      branch, commit_message: 'Add a minimal GitLab CI pipeline', actions: [{ action: 'create', file_path: '.gitlab-ci.yml', content: prop.yaml }],
    }, 30_000)
    if (typeof cm?.id !== 'string') throw new GitlabRefusal('not_applied', 'GitLab did not make the commit.', 502)
    const mr = await c.post(`/api/v4/projects/${project}/merge_requests`, {
      source_branch: branch, target_branch: prop.defaultBranch, remove_source_branch: true, title: 'Add a minimal GitLab CI pipeline',
      description: `Proposed by HyperProx. ${prop.plain.join(' ')}\n\nReview the pipeline in the Changes tab and merge it when it looks right.`,
    }, 30_000)
    if (!Number.isInteger(mr?.iid) || typeof mr?.web_url !== 'string' || !/^https?:\/\//.test(mr.web_url)) throw new GitlabRefusal('not_applied', 'GitLab did not open the merge request.', 502)
    return { iid: mr.iid, url: mr.web_url, branch }
  } catch (e) {
    let removed = !made
    if (made) { try { await c.del(`/api/v4/projects/${project}/repository/branches/${enc(branch)}`, 15_000); removed = true } catch { /* said below */ } }
    if (e instanceof GitlabRefusal) throw new GitlabRefusal(e.code, `${e.message} ${removed ? 'Nothing was left behind.' : `The branch ${branch} could not be removed; delete it in GitLab.`}`, e.status)
    throw new GitlabRefusal('not_applied', `GitLab refused: ${logTail(String((e as any)?.message ?? e), 3, 200)}. ${removed ? 'Nothing was left behind.' : `The branch ${branch} could not be removed; delete it in GitLab.`}`, 502)
  }
}
