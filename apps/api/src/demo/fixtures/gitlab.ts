// Demo fixtures: the GitLab & Runners plug-in. Everything here is invented: runners, nodes, projects, pipelines and the job log.
// The overview, the job drawer and the Deploy runner wizard answer; every action (and Confirm in the wizard) is refused by the
// demo with its usual message, so nothing changes.
import type { FixtureRoute } from './types'

const ok = (data: unknown) => ({ success: true, data })

export const GITLAB_PLUGIN = {
  id: 'gitlab', name: 'GitLab & Runners', icon: '🦊', kind: 'tile', baseUrlSetting: 'url', refreshSeconds: 15,
  description: 'Your CI at a glance: which runners are busy on which node, what is queued, and what is failing, with the job log one click away.',
  auth: { kind: 'header', header: 'PRIVATE-TOKEN', fromSetting: 'token' },
  settings: [
    { key: 'url', label: 'GitLab address', type: 'url', required: true, isSet: true, value: 'https://gitlab.example.com' },
    { key: 'token', label: 'Access token', type: 'secret', required: true, isSet: true },
    { key: 'actions', label: 'Allow retry, cancel and pause', type: 'toggle', required: false, isSet: true, value: 'yes' },
  ],
}

const OVERVIEW_BASE: any = { "hero": { "running": 7, "slots": 14, "runners": 5, "queue": 4, "waitingForTag": 2, "medianWaitSec": 38, "failures24h": 6, "jobs24h": 91, "stuck": 1, "busiest": { "node": "node-b", "cpu": 0.86, "running": 3, "slots": 4 } }, "clusters": [ { "id": "home", "name": "Home", "remote": false, "readable": true, "nodes": [ { "cluster": "home", "node": "node-a", "online": true, "cpu": 0.41, "ram": 0.58, "runners": [ { "id": 67, "name": "runner-a1", "state": "online", "tags": [ "home", "slots-4" ], "running": 2, "slots": 4, "offlineMin": null, "pausedNote": null, "where": null } ] }, { "cluster": "home", "node": "node-b", "online": true, "cpu": 0.86, "ram": 0.79, "runners": [ { "id": 67, "name": "runner-b1", "state": "online", "tags": [ "home", "slots-4" ], "running": 3, "slots": 4, "offlineMin": null, "pausedNote": null, "where": null } ] }, { "cluster": "home", "node": "node-c", "online": true, "cpu": 0.12, "ram": 0.33, "runners": [ { "id": 65, "name": "runner-c1", "state": "paused", "tags": [ "home", "slots-2" ], "running": 0, "slots": 2, "offlineMin": null, "pausedNote": null, "where": null } ] }, { "cluster": "home", "node": "node-d", "online": true, "cpu": 0.64, "ram": 0.52, "runners": [ { "id": 66, "name": "runner-d1", "state": "online", "tags": [ "home", "slots-3" ], "running": 2, "slots": 3, "offlineMin": null, "pausedNote": null, "where": null } ] }, { "cluster": "home", "node": "node-e", "online": false, "cpu": null, "ram": null, "runners": [ { "id": 65, "name": "runner-e1", "state": "offline", "tags": [ "home", "slots-2" ], "running": 0, "slots": 2, "offlineMin": 14, "pausedNote": null, "where": null } ] } ] }, { "id": "cabin", "name": "Cabin Lab", "remote": true, "readable": true, "nodes": [ { "cluster": "cabin", "node": "cabin-1", "online": true, "cpu": 0.22, "ram": 0.47, "runners": [ { "id": 100, "name": "runner-cabin-1", "state": "online", "tags": [ "remote-cabin", "slots-2" ], "running": 1, "slots": 2, "offlineMin": null, "pausedNote": null, "where": null } ] } ] } ], "unplaced": [], "actionsAllowed": true, "readAt": 1797286608121, "projects": [ { "id": 1, "name": "web-app", "priv": true, "pipelines": [ { "id": 4812, "ref": "main", "state": "running", "ageSec": 130, "durationSec": 130, "stuck": false, "stages": [ { "name": "install", "jobs": [ { "id": 1, "name": "install", "stage": "install", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "typecheck", "jobs": [ { "id": 2, "name": "tsc", "stage": "typecheck", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "tests", "jobs": [ { "id": 3, "name": "1/3", "stage": "tests", "state": "running", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] }, { "id": 4, "name": "2/3", "stage": "tests", "state": "running", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] }, { "id": 5, "name": "3/3", "stage": "tests", "state": "running", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "build", "jobs": [ { "id": 6, "name": "build", "stage": "build", "state": "pending", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "screens", "jobs": [ { "id": 7, "name": "shots", "stage": "screens", "state": "skipped", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "release", "jobs": [ { "id": 8, "name": "ship", "stage": "release", "state": "skipped", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] } ] }, { "id": 4811, "ref": "feat/menu", "state": "failed", "ageSec": 130, "durationSec": 362, "stuck": false, "stages": [ { "name": "install", "jobs": [ { "id": 11, "name": "install", "stage": "install", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "typecheck", "jobs": [ { "id": 12, "name": "tsc", "stage": "typecheck", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "tests", "jobs": [ { "id": 13, "name": "1/3", "stage": "tests", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] }, { "id": 14, "name": "2/3", "stage": "tests", "state": "failed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] }, { "id": 15, "name": "3/3", "stage": "tests", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "build", "jobs": [ { "id": 16, "name": "build", "stage": "build", "state": "skipped", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] } ] }, { "id": 4809, "ref": "main", "state": "passed", "ageSec": 130, "durationSec": 580, "stuck": false, "stages": [ { "name": "install", "jobs": [ { "id": 21, "name": "install", "stage": "install", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "tests", "jobs": [ { "id": 23, "name": "1/3", "stage": "tests", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] }, { "id": 24, "name": "2/3", "stage": "tests", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "build", "jobs": [ { "id": 26, "name": "build", "stage": "build", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "screens", "jobs": [ { "id": 27, "name": "shots", "stage": "screens", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "release", "jobs": [ { "id": 28, "name": "ship", "stage": "release", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] } ] } ] }, { "id": 2, "name": "api", "priv": true, "pipelines": [ { "id": 1290, "ref": "main", "state": "pending", "ageSec": 1320, "durationSec": null, "stuck": true, "stages": [ { "name": "install", "jobs": [ { "id": 31, "name": "install", "stage": "install", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "tests", "jobs": [ { "id": 33, "name": "1/2 stuck", "stage": "tests", "state": "pending", "stuck": true, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] }, { "id": 34, "name": "2/2", "stage": "tests", "state": "pending", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "build", "jobs": [ { "id": 36, "name": "build", "stage": "build", "state": "skipped", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] } ] } ] }, { "id": 3, "name": "docs", "priv": false, "pipelines": [ { "id": 655, "ref": "main", "state": "passed", "ageSec": 130, "durationSec": 72, "stuck": false, "stages": [ { "name": "install", "jobs": [ { "id": 41, "name": "install", "stage": "install", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "build", "jobs": [ { "id": 42, "name": "build", "stage": "build", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] }, { "name": "release", "jobs": [ { "id": 43, "name": "pages", "stage": "release", "state": "passed", "stuck": false, "durationSec": 60, "runner": "runner-d1", "runnerId": 4, "tags": [ "docker", "home" ] } ] } ] } ] } ] }

// The live network map reads a little more than the first overview did: each runner's own CPU and remote cluster, each node's
// cores and memory, and the jobs waiting in the queue with the labels they need. Two waiting jobs ask for a label no runner has,
// so the map shows its label-mismatch warning.
const CORES: Record<string, [number, number]> = { "node-a": [8, 32768], "node-b": [8, 32768], "node-c": [4, 16384], "node-d": [8, 32768], "node-e": [4, 16384], "cabin-1": [4, 16384] }
const RUNNER_CPU: Record<string, number> = { "runner-a1": 0.35, "runner-b1": 0.82, "runner-c1": 0.02, "runner-d1": 0.58, "runner-e1": 0, "runner-cabin-1": 0.4 }
const JOB_NAMES = ["1/3", "2/3", "3/3"]
// Runners set up by the wizard carry its labels (cpu, big from 8 GB, slots-N). runner-b1 predates it, so the map warns about it and offers the fix.
const RUNNER_TAGS: Record<string, string[]> = { "runner-a1": ["hyperprox", "home", "cpu", "big", "slots-4"], "runner-d1": ["hyperprox", "home", "cpu", "slots-3"] }
const OVERVIEW = {
  ...OVERVIEW_BASE,
  hero: { ...OVERVIEW_BASE.hero, queueByProject: [{ project: "api", count: 3 }, { project: "docs", count: 1 }] },
  clusters: OVERVIEW_BASE.clusters.map((c: any) => ({
    ...c,
    nodes: c.nodes.map((n: any) => ({
      ...n, cores: CORES[n.node][0], memMb: CORES[n.node][1], remote: c.remote, clusterName: c.name, nodeKnown: true,
      runners: n.runners.map((r: any) => ({
        ...r, tags: RUNNER_TAGS[r.name] ?? r.tags, runUntagged: false, cpu: RUNNER_CPU[r.name] ?? null, remote: c.remote ? { id: c.id, name: c.name } : null, machines: 1,
        where: { cluster: c.id, node: n.node, vmid: null },
        jobs: Array.from({ length: r.running }, (_, i) => ({ id: 3 + i, name: JOB_NAMES[i % JOB_NAMES.length], project: { id: 1, name: "web-app" }, pipeline: 4812, ref: "main", elapsedSec: 40 + i * 25, typicalSec: 120 })),
      })),
    })),
  })),
  // web-app and api have a pipeline file; status-page (a small invented project) has none, so it offers "Set up CI for this project".
  projects: [
    ...OVERVIEW_BASE.projects.map((p: any) => ({ ...p, hasCi: true })),
    { id: 4, name: "status-page", priv: true, hasCi: false, pipelines: [] },
  ],
  queued: [
    { id: 905, name: "lint", project: "web-app", tags: ["cpu"], ageSec: 22 },
    { id: 901, name: "tests 1/2 stuck", project: "api", tags: ["home"], ageSec: 1320 },
    { id: 902, name: "render docs", project: "docs", tags: ["gpu"], ageSec: 540 },
    { id: 903, name: "train model", project: "api", tags: ["gpu", "home"], ageSec: 310 },
    { id: 904, name: "tests 2/2", project: "api", tags: ["home"], ageSec: 95 },
  ],
}
const JOB = { "id": 14, "project": 1, "name": "2/3", "stage": "tests", "state": "failed", "ref": "feat/menu", "pipeline": 4811, "durationSec": 108, "runner": "runner-d1", "tags": [ "docker", "home" ], "log": "$ npm test -- --shard=2/3\n PASS  src/menu/Menu.test.tsx\n PASS  src/cart/Cart.test.tsx\n FAIL  src/menu/Search.test.tsx\n  expected 3 results, received 2\nTests: 1 failed, 41 passed\nERROR: Job failed: exit code 1", "artifacts": [], "artifactsExpired": false }
const DEPLOY_OPTIONS = { "actionsAllowed": true, "home": [ { "node": "node-a", "online": true, "deployable": true, "reason": null, "suggestion": { "labels": ["hyperprox", "home", "cpu", "big", "slots-4"], "fits": true, "reason": null, "cores": 4, "memoryMb": 8192, "diskGb": 40, "concurrency": 4, "freeCores": 5, "freeMemMb": 13312, "usableMemMb": 9000 } }, { "node": "node-b", "online": true, "deployable": false, "reason": "Only 1.1 GB is free after keeping 25% of the node's RAM free for HA failover; a runner needs at least 2 GB.", "suggestion": { "fits": false, "reason": "x", "cores": 0, "memoryMb": 0, "diskGb": 0, "concurrency": 0, "freeCores": 1, "freeMemMb": 3072, "usableMemMb": 1100 } }, { "node": "node-d", "online": true, "deployable": true, "reason": null, "suggestion": { "labels": ["hyperprox", "home", "cpu", "big", "slots-4"], "fits": true, "reason": null, "cores": 4, "memoryMb": 8192, "diskGb": 40, "concurrency": 4, "freeCores": 6, "freeMemMb": 14336, "usableMemMb": 11000 } } ], "remote": [ { "id": "cabin", "name": "Cabin Lab", "deployable": false, "reason": "HyperProx cannot create containers on a remote cluster yet. Create one there and register the runner by hand; the map will pick it up." } ] }
const CI_PROPOSAL = {
  stack: 'node', stackName: 'Node.js', defaultBranch: 'main',
  plain: ['This looks like a Node.js project.', 'install: installs the dependencies with pnpm.', 'test: runs "pnpm run test".', 'build: runs "pnpm run build" and keeps its output for a week.'],
  yaml: `stages: [install, test, build]

default:
  image: node:22
  tags: [cpu]

install:
  stage: install
  script:
    - corepack enable
    - pnpm install --frozen-lockfile
  artifacts:
    paths: [node_modules/]
    expire_in: 1 hour

test:
  stage: test
  needs: [install]
  script:
    - corepack enable
    - pnpm run test

build:
  stage: build
  needs: [install]
  script:
    - corepack enable
    - pnpm run build
  artifacts:
    paths: [dist/]
    expire_in: 1 week
`,
}
const BRANCHES = { "branches": [ "main", "feat/menu", "release" ], "default": "main" }

export const GITLAB_DATA = { ok: true, headline: '7 jobs running, 4 queued', tone: 'good', rows: [{ label: 'Runners', value: '5 online' }, { label: 'Failures (24 h)', value: '6', tone: 'warn' }] }

export const GITLAB_ROUTES: FixtureRoute[] = [
  { path: '/api/plugins/gitlab/overview', get: () => ok(OVERVIEW) },
  { path: '/api/plugins/gitlab/data', get: () => ok(GITLAB_DATA) },
  { path: '/api/plugins/gitlab/detail', get: () => ok({ ok: true, stats: GITLAB_DATA.rows, tables: [] }) },
  { path: '/api/plugins/gitlab/jobs/:project/:job', get: () => ok(JOB) },
  { path: '/api/plugins/gitlab/ci-proposal/:project', get: () => ok(CI_PROPOSAL) },
  { path: '/api/plugins/gitlab/branches/:project', get: () => ok(BRANCHES) },
  { path: '/api/plugins/gitlab/deploy/options', get: () => ok(DEPLOY_OPTIONS) },
]
