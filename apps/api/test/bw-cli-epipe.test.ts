// A `bw` that exits before reading its stdin must not crash the API: the write to its closed stdin fails with
// EPIPE, and runBw reports the child's own exit instead of letting that error go uncaught.
import { describe, it, after } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

describe('runBw: a child that exits before reading stdin', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'abtest-bw-epipe-'))
  const stub = path.join(tmp, 'bw')
  fs.writeFileSync(stub, '#!/bin/sh\nexit 3\n', { mode: 0o755 })
  const saved = process.env.BW_CLI_PATH
  process.env.BW_CLI_PATH = stub
  after(() => {
    if (saved === undefined) delete process.env.BW_CLI_PATH; else process.env.BW_CLI_PATH = saved
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('returns the exit code and raises nothing, even with a payload far larger than the pipe buffer', async () => {
    const { runBw } = await import('../src/lib/vault/bw-cli')
    const uncaught: Error[] = []
    const onUncaught = (e: Error) => { uncaught.push(e) }
    process.on('uncaughtException', onUncaught)
    try {
      for (let i = 0; i < 20; i++) {
        const r = await runBw(['create', 'item'], { dir: tmp, stdin: 'x'.repeat(4 * 1024 * 1024) })
        assert.equal(r.code, 3)
      }
      await new Promise(res => setTimeout(res, 100))
    } finally { process.off('uncaughtException', onUncaught) }
    assert.deepEqual(uncaught.map(e => e.message), [])
  })
})
