// The WireGuard link lookup opens its own database client on every verify pass, so it must close it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

test('wireguardLinks disconnects the Prisma client it creates', () => {
  const src = readFileSync(new URL('../src/lib/hostkey-verify.ts', import.meta.url), 'utf8')
  const body = src.slice(src.indexOf('async function wireguardLinks'), src.indexOf('export function productionVerifyDeps'))
  assert.match(body, /new PrismaClient\(\)/)
  assert.match(body, /finally \{[^}]*\$disconnect\(\)/)
})
