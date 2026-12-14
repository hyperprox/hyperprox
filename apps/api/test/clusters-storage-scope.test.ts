// Storage on a remote cluster (lib/clusters/context.ts): the reads that go through the cluster's own client are allowed
// for a remote; the home-only parts (the space report, templates and ISOs) still answer 409.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { remoteRouteAllowed } from '../src/lib/clusters/context'

test('storage reads are allowed on a remote cluster', () => {
  for (const p of ['/api/storage/overview', '/api/storage/vms-breakdown', '/api/storage/ceph/status', '/api/storage/ceph/osds', '/api/storage/ceph/pools', '/api/storage/nodes/pve1']) {
    assert.equal(remoteRouteAllowed('GET', p), true, p)
  }
})

test('the home-only parts of storage and every write stay refused on a remote cluster', () => {
  for (const [m, p] of [['GET', '/api/storage/space'], ['POST', '/api/storage/space/bins/empty'], ['POST', '/api/storage/overview'], ['GET', '/api/storage/nodes/..'], ['GET', '/api/storage/nodes/a/b'], ['DELETE', '/api/storage/overview']] as const) {
    assert.equal(remoteRouteAllowed(m, p), false, `${m} ${p}`)
  }
})
