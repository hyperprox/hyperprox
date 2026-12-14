import test from 'node:test'
import assert from 'node:assert/strict'
import { namePoolText } from '../src/routes/prometheus'

const pools = [{ pool: 2, pool_name: 'vm-pool' }, { pool: 13, pool_name: 'media-hdd' }]

test('a pool number becomes the pool name', () => {
  assert.equal(namePoolText('CEPH pool 13 is 82.1% full', { pool_id: '13' }, pools), 'media-hdd is 82% full')
  assert.equal(namePoolText('Ceph pool 2 is 91.4% full.', undefined, pools), 'vm-pool is 91% full.')
})
test('an unknown pool, other text and an empty list are left as they were', () => {
  assert.equal(namePoolText('CEPH pool 99 is 82.1% full', { pool_id: '99' }, pools), 'CEPH pool 99 is 82.1% full')
  assert.equal(namePoolText('Node n1 is hot', {}, pools), 'Node n1 is hot')
  assert.equal(namePoolText('CEPH pool 13 is 82.1% full', {}, []), 'CEPH pool 13 is 82.1% full')
})
