// What an older version's disk shrink left behind is told, never touched; and one change per guest at a time.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { shrinkLeftovers } from '../src/lib/shrink-leftovers'
import { lockGuest, withGuestLock } from '../src/lib/guest-lock'

const job = (o: object) => ({ id: 'x', guest: { node: 'n1', type: 'lxc', vmid: 101 }, state: 'done', backup: { storage: 's', volid: 's:backup/ct/101/a' }, safety: [], ...o })

test('kept backups and a shrink that was cut off are told; one that was closed is not; the file is never changed', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hpx-left-')), file = join(dir, 'guest-shrink-jobs.json')
  assert.deepEqual(shrinkLeftovers(dir), [], 'no file: this HyperProx never made a disk smaller')
  const text = JSON.stringify([job({}), job({ state: 'accepted' }), job({ state: 'running', backup: null }), job({ state: 'failed', safety: [{ storage: 's', volid: 's:backup/ct/101/b' }] }), job({ state: 'undone', backup: null }), job({ state: 'failed', down: true, safety: undefined, safetyBackup: { storage: 's', volid: 's:backup/ct/101/c' } }), job({ state: 'failed', down: true, resolved: true })])
  writeFileSync(file, text)
  const l = shrinkLeftovers(dir)
  assert.equal(l.length, 5)
  assert.match(l[0].words, /made this container’s disk smaller.*This backup is kept.*s:backup\/ct\/101\/a/)
  assert.ok(l[1].interrupted); assert.match(l[1].words, /was restarted.*does nothing more to it.*Check in Proxmox/)
  assert.match(l[2].words, /did not work.*101\/a, s:backup\/ct\/101\/b/)
  assert.ok(l[3].interrupted); assert.match(l[3].words, /could not start container 101 again.*101\/a, s:backup\/ct\/101\/c/); assert.equal(l[4].interrupted, false)
  assert.equal(readFileSync(file, 'utf8'), text)
})

test('a damaged file is an error, never "nothing left behind"', () => {
  const dir = mkdtempSync(join(tmpdir(), 'hpx-left-')); writeFileSync(join(dir, 'guest-shrink-jobs.json'), '[{"id"')
  assert.throws(() => shrinkLeftovers(dir), /damaged/)
})

test('one change per guest, on each cluster by itself', async () => {
  const free = lockGuest(101, 'a restore', 'home')
  assert.throws(() => lockGuest(101, 'a disk change', 'home'), /A restore is running for this guest/)
  lockGuest(101, 'a disk change', 'c1')()
  await assert.rejects(withGuestLock(101, 'a disk change', async () => 1), /A restore is running/)
  free()
  assert.equal(await withGuestLock(101, 'a disk change', async () => 1), 1)
  await assert.rejects(withGuestLock(101, 'x', async () => { throw new Error('no') }), /no/)
  assert.equal(await withGuestLock(101, 'x', async () => 2), 2, 'a failure frees it')
})
