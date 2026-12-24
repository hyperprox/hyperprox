// The runner is a chain of classes, one file each. A circular import leaves the class a layer extends undefined, and only
// for whoever loads that layer first, so each file is loaded first here, in a process of its own.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

const API = path.join(__dirname, '..')
const LAYERS = path.join(API, 'src/lib/updates/runner')
const files = [...fs.readdirSync(LAYERS).map(f => path.join(LAYERS, f)), path.join(API, 'src/lib/updates/runner.ts'), path.join(API, 'src/lib/scheduler-credential/gate.ts')]

test('every file of the runner loads on its own, whichever comes first', { concurrency: 4 }, async t => {
  assert.ok(files.length > 10, 'the layers are where this test looks')
  await Promise.all(files.map(f => t.test(path.relative(API, f), async () => {
    await promisify(execFile)(process.execPath, ['--import', 'tsx', '-e', `require(${JSON.stringify(f)})`], { cwd: API, timeout: 60_000 })
  })))
})
