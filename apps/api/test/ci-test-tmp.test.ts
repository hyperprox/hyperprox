// scripts/ci-test-tmp.sh, the wrapper every test run goes through: a run keeps its hands off the machine's own HyperProx.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SCRIPT = path.resolve(__dirname, '..', '..', '..', 'scripts', 'ci-test-tmp.sh')
const run = (command: string, env: Record<string, string> = {}) => spawnSync('bash', [SCRIPT, 'bash', '-c', command], { encoding: 'utf8', timeout: 30_000, env: { ...process.env, ...env } })
/** Every setting that says where HyperProx keeps something it changes by itself, and whose default is a fixed place. */
const PLACES = ['HYPERPROX_BUSY_DIR', 'HYPERPROX_DATA_DIR', 'HYPERPROX_SEAL_DIR', 'HYPERPROX_DEPLOY_LOCK', 'HYPERPROX_DEPLOY_FLAG', 'UPDATES_CHECK_STATE_PATH', 'UPDATES_AUTO_PATH',
  'UPDATES_AUTO_LAST_PATH', 'UPDATES_REBOOTS_PATH', 'UPDATES_INVENTORY_DIR', 'ALERTS_FORWARD_STATE_PATH', 'QNAP_ALERTS_STATE_PATH', 'PLEX_NEW_STATE_PATH', 'PLEX_IDENTITY_STATE_PATH',
  'HYPERPROX_APP_RECORD_DIR', 'HYPERPROX_UPDATE_BACKUP_DIR', 'HYPERPROX_DIR', 'ENV_FILE_PATH', 'UPDATES_POLICY_PATH', 'CERTS_POLICY_PATH']

test('every run has its own places for what HyperProx keeps, inside its temporary folder, and they go with it', () => {
  const live = Object.fromEntries(PLACES.map(k => [k, '/opt/hyperprox/live']))      // also when the shell had the live ones set
  const r = run(`echo "$TMPDIR"; for k in ${PLACES.join(' ')}; do echo "\${!k}"; done; echo '{}' > "$HYPERPROX_BUSY_DIR/x.json"; echo '{}' > "$UPDATES_CHECK_STATE_PATH"`, live)
  assert.equal(r.status, 0, r.stderr)
  const [tmp, ...places] = r.stdout.trim().split('\n')
  assert.equal(places.length, PLACES.length)
  places.forEach((p, i) => assert.ok(p.startsWith(`${tmp}/`), `${PLACES[i]} is ${p}`))
  assert.equal(fs.existsSync(tmp), false)
})

test('a run that marks this machine as busy fails and names what it wrote; a marker from before does not count', () => {
  const busy = fs.mkdtempSync(path.join(os.tmpdir(), 'hpx-busy-'))
  fs.writeFileSync(path.join(busy, 'before.json'), '{}')
  assert.equal(run('true', { HPX_LIVE_BUSY_DIR: busy }).status, 0)
  const r = run(`echo '{}' > "${busy}/leaked.json"`, { HPX_LIVE_BUSY_DIR: busy })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /leaked\.json/); assert.doesNotMatch(r.stderr, /before\.json/)
  assert.equal(run('true', { HPX_LIVE_BUSY_DIR: path.join(busy, 'none') }).status, 0, 'no such folder is fine')
  assert.equal(run('exit 7').status, 7)
})
