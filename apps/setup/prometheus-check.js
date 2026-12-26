// Does Prometheus really have figures? Asked at the end of the setup, before "Charts" is called done.
'use strict'
const fs = require('fs')
const path = require('path')
const onboard = require('./onboarding')

/** "answers a query (2 of 3 targets up)": the targets whose `up` is 1, not every series the query returned. */
function upTargetsWords(result) {
  const rows = Array.isArray(result) ? result : []
  const up = rows.filter(r => r && Array.isArray(r.value) && String(r.value[1]) === '1').length
  return `answers a query (${up} of ${rows.length} target${rows.length === 1 ? '' : 's'} up)`
}

/**
 * Nodes whose node_exporter was left alone because it answers on another address only (another HyperProx watches them over a
 * private link): bootstrap.sh recorded it. No figures from them will come, so nothing waits for any.
 */
function watchedElsewhere(boot) {
  const rows = Array.isArray(boot && boot.results) ? boot.results : []
  return new Set(rows.filter(r => r && r.label === 'Health monitoring' && r.status === 'skipped' && /answers only on/.test(String(r.reason))).map(r => r.node))
}

/** HyperProx's own figures: refused until the owner account exists (the vault is locked), so during setup they are never up. */
const LOCKED_UNTIL_OWNER = new Set(['hyperprox-plugins'])

/** The scrape jobs that have something to read, from the target lists just written: Prometheus must know them all. */
function expectedJobs(dir, profiles, elsewhere = new Set()) {
  const has = (f, ok = () => true) => { try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')).some(t => (t.targets || []).length && ok(t)) } catch { return false } }
  return [has('nodes.json', t => !elsewhere.has((t.labels || {}).node)) && 'node', profiles.includes('pve-metrics') && has('pve.json') && 'pve',
    has('intel-gpu.json') && 'intel-gpu', has('nvidia.json') && 'nvidia', has('ceph.json') && 'ceph'].filter(Boolean)
}

/**
 * Ask Prometheus a real query until every target it has is up. Done only then: a snapshot taken before the file_sd
 * targets loaded said "1 of 2 targets up" and was shown as done. Once it answers, it gets `settleMs` more for the
 * rest to come up; then the real state is reported, `partial` when it answers with some targets still down.
 */
async function verifyPrometheus(base, { get = onboard.getText, sleep = ms => new Promise(r => setTimeout(r, ms)), timeoutMs = 75_000, every = 3000, settleMs = 40_000, elsewhere = new Set(), expect = [] } = {}) {   // 40 s: HyperProx's own target is read every 30
  let deadline = Date.now() + timeoutMs
  let reason = 'Prometheus is not answering on this machine'
  let answered = null
  do {
    const t = await get(`${base}/api/v1/query?query=up`, 4000)
    if (t) {
      try {
        const d = JSON.parse(t)
        if (d.status === 'success') {
          const rows = (Array.isArray(d.data && d.data.result) ? d.data.result : []).filter(r => !(r && r.metric && (LOCKED_UNTIL_OWNER.has(r.metric.job) || (r.metric.job === 'node' && elsewhere.has(r.metric.node)))))
          const up = rows.filter(r => r && Array.isArray(r.value) && String(r.value[1]) === '1').length
          // A target that has not loaded yet is not in the answer at all, so "all of them are up" is not enough.
          const missing = expect.filter(job => !rows.some(r => r && r.metric && r.metric.job === job))
          if (rows.length && up === rows.length && !missing.length) return { ok: true, reason: upTargetsWords(rows) }
          if (!answered) { answered = Date.now(); deadline = Math.min(deadline, answered + settleMs) }
          reason = upTargetsWords([...rows, ...missing])
        } else reason = `Prometheus answered with an error: ${d.error || d.status}`
      } catch { reason = 'Prometheus gave an answer that is not a query result' }
    }
    if (Date.now() >= deadline) break
    await sleep(every)
  } while (Date.now() < deadline)
  return answered ? { ok: false, partial: true, reason } : { ok: false, reason }
}

module.exports = { upTargetsWords, watchedElsewhere, expectedJobs, verifyPrometheus }
