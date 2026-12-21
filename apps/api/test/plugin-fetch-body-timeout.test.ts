// A device that sends its headers and then stalls the body must not hang the plug-in call: the deadline covers the body too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { fetchWithTimeout } from '../src/lib/plugin-host'

test('fetchWithTimeout: a body that stalls after the headers times out instead of hanging', async () => {
  const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.write('start') })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as any).port
  try {
    const res = await fetchWithTimeout(`http://127.0.0.1:${port}/`, {}, false, 'GET', undefined, 300)
    const t0 = Date.now()
    const outcome = await Promise.race([
      res.text().then(() => 'read', () => 'aborted'),
      new Promise<string>(r => setTimeout(() => r('hung'), 3000)),
    ])
    assert.equal(outcome, 'aborted')
    assert.ok(Date.now() - t0 < 2500)
  } finally { srv.closeAllConnections?.(); srv.close() }
})

test('fetchWithTimeout: a normal answer is still read in full', async () => {
  const srv = http.createServer((_req, res) => { res.end('hello') })
  await new Promise<void>(r => srv.listen(0, '127.0.0.1', r))
  const port = (srv.address() as any).port
  try {
    const res = await fetchWithTimeout(`http://127.0.0.1:${port}/`, {}, false, 'GET', undefined, 300)
    assert.equal(await res.text(), 'hello')
  } finally { srv.close() }
})
