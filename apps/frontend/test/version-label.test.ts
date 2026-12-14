// The version label shown in the app is the root package.json's version (plus the commit), baked in by next.config.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

test('the built label carries the package.json version, not a stale one', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')).version as string
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cfg = require('../next.config.js')
  const conf = typeof cfg === 'function' ? cfg() : cfg
  assert.equal(conf.env.NEXT_PUBLIC_APP_VERSION, pkg)
  process.env.NEXT_PUBLIC_APP_VERSION = conf.env.NEXT_PUBLIC_APP_VERSION
  process.env.NEXT_PUBLIC_GIT_SHA = 'abc1234'
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { versionLabel } = require('../components/layout/version')
  assert.equal(versionLabel(), `v${pkg} (abc1234)`)
})
