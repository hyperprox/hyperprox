// Preloaded into every test process (node --require): each temp directory a test makes with fs.mkdtemp* is
// removed when that process exits, so a green run leaves nothing behind. Tests that clean up for themselves
// are unaffected; the ones that forgot no longer leak.
const fs = require('node:fs')
const made = new Set()
const note = (p) => { if (typeof p === 'string') made.add(p); return p }

const sync = fs.mkdtempSync
fs.mkdtempSync = (...a) => note(sync(...a))
const cb = fs.mkdtemp
fs.mkdtemp = (...a) => {
  const done = a[a.length - 1]
  if (typeof done === 'function') a[a.length - 1] = (err, p) => done(err, err ? p : note(p))
  return cb(...a)
}
const prom = fs.promises.mkdtemp
fs.promises.mkdtemp = async (...a) => note(await prom(...a))

process.on('exit', () => {
  // The per-process file the TLS pin store writes under `node --test` (apps/api/src/lib/home-tls.ts).
  made.add(require('node:path').join(require('node:os').tmpdir(), `hpx-home-tls-pins-${process.pid}.json`))
  for (const p of made) { try { fs.rmSync(p, { recursive: true, force: true }) } catch {} }
})
