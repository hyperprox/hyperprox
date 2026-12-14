// The account menu (top bar): who is signed in, Settings, Sign out, and the product version taken from the root
// package.json (next.config.js bakes it in as NEXT_PUBLIC_APP_VERSION).
import './css-stub'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { renderToStaticMarkup } from 'react-dom/server'

const pkg = JSON.parse(fs.readFileSync(path.join(__dirname, '../../../package.json'), 'utf8')).version as string

test('the menu shows the package.json version, the email, the role, Settings and Sign out', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const cfg = require('../next.config.js')
  const conf = typeof cfg === 'function' ? cfg() : cfg
  assert.equal(conf.env.NEXT_PUBLIC_APP_VERSION, pkg, 'the build reads the root package.json')
  process.env.NEXT_PUBLIC_APP_VERSION = conf.env.NEXT_PUBLIC_APP_VERSION
  process.env.NEXT_PUBLIC_GIT_SHA = ''
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { AccountDetails } = require('../components/layout/AccountMenu')
  const html = renderToStaticMarkup(<AccountDetails email="jane@example.test" role="admin" busy={false} onSignOut={() => {}} onNavigate={() => {}} />)
  assert.ok(html.includes(`HyperProx v${pkg}`), `the About line carries v${pkg}`)
  assert.ok(html.includes('href="/updates#hyperprox"'), 'the version links to the Updates page')
  assert.ok(html.includes('jane@example.test'))
  assert.match(html, /admin/i)
  assert.ok(html.includes('href="/settings"'))
  assert.ok(html.includes('>Sign out<'))
  const busy = renderToStaticMarkup(<AccountDetails email="jane@example.test" role="admin" busy onSignOut={() => {}} onNavigate={() => {}} />)
  assert.ok(busy.includes('Signing out…'), 'a sign-out in progress says so')
})

test('a version with a commit shows both; no version shows "dev"', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { versionLabel } = require('../components/layout/version')
  process.env.NEXT_PUBLIC_APP_VERSION = pkg
  process.env.NEXT_PUBLIC_GIT_SHA = 'abc1234'
  assert.equal(versionLabel(), `v${pkg} (abc1234)`)
  process.env.NEXT_PUBLIC_APP_VERSION = ''
  process.env.NEXT_PUBLIC_GIT_SHA = ''
  assert.equal(versionLabel(), 'dev')
})
