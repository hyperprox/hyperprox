// Starts the setup server for a test on port 0 and resolves once it has said which port it got and answers /health.
// No port is picked up front, so nothing else on the machine can take it between "free" and "bound".
const { spawn } = require('node:child_process')
const path = require('node:path')

const SETUP_JS = path.join(__dirname, '..', 'setup.js')

function startSetup(env, { timeoutMs = 60000 } = {}) {
  const proc = spawn(process.execPath, [SETUP_JS], {
    env: { ...process.env, SETUP_BIND: '127.0.0.1', SETUP_COMPLETE: 'false', ...env, SETUP_PORT: '0' },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  let out = ''
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('setup server did not report a port:\n' + out)), timeoutMs)
    const fail = (why) => { clearTimeout(timer); reject(new Error(why + ':\n' + out)) }
    proc.once('exit', (code) => fail('setup server exited (' + code + ') before it was listening'))
    const onData = async (d) => {
      out += d
      const m = /listening on 127\.0\.0\.1:(\d+)/.exec(out)
      if (!m) return
      proc.stdout.off('data', onData)
      const port = Number(m[1])
      for (let i = 0; i < 100; i++) {
        try { if ((await fetch(`http://127.0.0.1:${port}/health`)).ok) { clearTimeout(timer); proc.removeAllListeners('exit'); return resolve(port) } } catch {}
        await new Promise((r) => setTimeout(r, 50))
      }
      fail('setup server never answered /health')
    }
    proc.stdout.on('data', onData)
  })
  proc.stderr.on('data', (d) => { out += d })
  return ready.then((port) => { proc.stdout.on('data', (d) => { out += d }); return { proc, port, output: () => out } })
}

module.exports = { startSetup }
