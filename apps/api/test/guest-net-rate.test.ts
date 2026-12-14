import { test } from 'node:test'
import assert from 'node:assert/strict'
import { intervalRate, NetSampler, rrdPoints, NET_BUCKETS } from '../src/lib/guest-config/net-rate'

const T0 = 1_800_000_000_000
const c = (s: number, netin: number, netout: number, uptime = 1000 + s) => ({ t: T0 + s * 1000, netin, netout, uptime })

test('rate between two samples is bytes per second', () => {
  const r = intervalRate(c(0, 1000, 500), c(10, 11_000, 1500))!
  assert.equal(r.in, 1000); assert.equal(r.out, 100)
})

test('a counter that went backwards (reset or wrap) gives no rate', () => {
  assert.equal(intervalRate(c(0, 9e12, 500), c(10, 100, 600)), null)
  assert.equal(intervalRate(c(0, 100, 9e12), c(10, 200, 5)), null)
})

test('a restarted guest (uptime went down) gives no rate even if counters are higher', () => {
  assert.equal(intervalRate(c(0, 100, 100, 5000), c(10, 900, 900, 3)), null)
})

test('no time passing, or a long gap, gives no rate', () => {
  assert.equal(intervalRate(c(0, 1, 1), c(0, 2, 2)), null)
  assert.equal(intervalRate(c(0, 1, 1), c(600, 2, 2)), null)
})

test('the sampler averages the last 30 s and keeps a per-minute history', () => {
  const s = new NetSampler()
  assert.equal(s.observe('a', true, c(0, 0, 0)).in, null, 'first sample has nothing to compare')
  let r = s.observe('a', true, c(8, 8000, 800))
  assert.equal(r.in, 1000); assert.equal(r.out, 100)
  r = s.observe('a', true, c(16, 24_000, 1600))   // the second interval is twice as fast; average 1500
  assert.equal(Math.round(r.in!), 1500)
  assert.equal(r.histIn.length, NET_BUCKETS)
  assert.ok(r.histIn[NET_BUCKETS - 1] > 0)
  assert.equal(r.histIn[0], 0)
})

test('a stopped guest has no rate and its next start does not make a spike', () => {
  const s = new NetSampler()
  s.observe('a', true, c(0, 0, 0)); s.observe('a', true, c(8, 8000, 8000))
  const stopped = s.observe('a', false, c(16, 8000, 8000))
  assert.equal(stopped.in, null); assert.equal(stopped.out, null)
  // started again: counters start from zero, uptime small
  assert.equal(s.observe('a', true, c(24, 10, 10, 2)).in, null)
  assert.equal(s.observe('a', true, c(32, 810, 10, 10)).in, 100)
})

test('a restart between two polls skips that interval but keeps going after', () => {
  const s = new NetSampler()
  s.observe('a', true, c(0, 1e9, 1e9, 9000)); s.observe('a', true, c(8, 1e9 + 8000, 1e9, 9008))
  const r = s.observe('a', true, c(16, 400, 400, 4))
  assert.ok(r.in === null || r.in <= 1000, 'no negative or huge figure')
  assert.equal(s.observe('a', true, c(24, 1200, 400, 12)).in! > 0, true)
})

test('seed fills quiet minutes but never overwrites a live one', () => {
  const s = new NetSampler()
  s.observe('a', true, c(0, 0, 0)); s.observe('a', true, c(8, 8000, 0))
  const nowMin = Math.floor((T0 + 8000) / 60000)
  s.seed('a', [{ t: (nowMin - 3) * 60000, in: 50, out: 5 }, { t: nowMin * 60000, in: 99999, out: 99999 }])
  const r = s.observe('a', true, c(9, 9000, 0))
  assert.equal(r.histIn[NET_BUCKETS - 4], 50)
  assert.ok(r.histIn[NET_BUCKETS - 1] < 2000)
})

test('rrd rows with no figure are skipped', () => {
  assert.deepEqual(rrdPoints([{ time: 10, netin: 5, netout: 6 }, { time: 20 }, { time: 30, netin: null, netout: 1 }]), [{ t: 10000, in: 5, out: 6 }])
  assert.deepEqual(rrdPoints(null), [])
})
