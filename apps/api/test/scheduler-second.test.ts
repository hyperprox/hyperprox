// Two HyperProx on one cluster: the second must not replace the first one's maintenance gate, rules or token.
// Names, addresses and keys are invented.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { authorizedKeyLine } from '../src/lib/scheduler-credential/gate'
import { gateKeysScript, otherScheduler, otherSchedulerText } from '../src/lib/scheduler-credential/setup'
import { newSshKey } from '../src/lib/scheduler-credential'

const mine = newSshKey().publicKey, theirs = newSshKey().publicKey
const body = (k: string) => k.split(' ')[1]
function read(lines: string[], from: string): string {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-keys-')), 'authorized_keys')
  fs.writeFileSync(f, lines.join('\n') + '\n')
  const r = spawnSync('bash', ['-c', gateKeysScript(f)], { encoding: 'utf8', env: { PATH: process.env.PATH, SSH_CONNECTION: `${from} 5000 192.0.2.1 22` } })
  fs.rmSync(path.dirname(f), { recursive: true })
  assert.equal(r.status, 0, r.stderr)
  return r.stdout
}
const plain = `${newSshKey().publicKey} root@node`

test('a key line for the gate from another address is another HyperProx', () => {
  assert.equal(otherScheduler(read([plain, authorizedKeyLine(theirs, '192.0.2.50')], '192.0.2.51'), null), '192.0.2.50')
})
test('our own key, an earlier install at our own address, and ordinary keys are not', () => {
  assert.equal(otherScheduler(read([plain, authorizedKeyLine(mine, '192.0.2.40')], '192.0.2.51'), body(mine)), null)
  assert.equal(otherScheduler(read([plain, authorizedKeyLine(theirs, '192.0.2.51')], '192.0.2.51'), null), null)
  assert.equal(otherScheduler(read([plain], '192.0.2.51'), null), null)
})
test('the reason names the other one and what to do', () => {
  assert.match(otherSchedulerText('192.0.2.50'), /at 192\.0\.2\.50.*leaves it alone.*delete its line/s)
})
test('set-up looks for another HyperProx before it makes anything, and a revoke leaves the shared files to it', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/lib/scheduler-credential/setup.ts'), 'utf8')
  const setUp = src.slice(src.indexOf('export async function setUpSchedulerCredential'))
  assert.ok(setUp.indexOf('findOtherScheduler') > 0 && setUp.indexOf('findOtherScheduler') < setUp.indexOf('provisionSchedulerCredential('))
  const revoke = src.slice(src.indexOf('export async function revokeSchedulerCredential'))
  assert.ok(revoke.indexOf('if (shared) continue') < revoke.indexOf('rm -rf'))
})
