#!/usr/bin/env node
// =============================================================================
//  CI screen check. Runs against the HyperProx demo (invented data), never a real install.
//
//  For each page, at 1920, 1440 and 400 px wide, with the AI panel open and closed, it asserts
//  that the stylesheet loaded and that nothing makes the page scroll sideways
//  (scrollWidth <= innerWidth), and saves a PNG. Any failed check fails the run,
//  after every shot has been taken so the artifacts show all of the damage.
//
//    PW_DIR=/path/to/dir-with-playwright node scripts/ci-screens.mjs [demo URL] [output folder]
// =============================================================================
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(path.resolve(process.env.PW_DIR || '.') + '/')
const { chromium } = require('playwright')

const BASE = (process.argv[2] || process.env.DEMO_URL || 'http://127.0.0.1:3100').replace(/\/$/, '')
const OUT = path.resolve(process.argv[3] || 'screens')
const WIDTHS = [[1920, 1080], [1440, 900], [400, 900]]
const PAGES = [['dashboard', '/dashboard'], ['infrastructure', '/infrastructure'], ['storage', '/storage'], ['plugin-plex', '/plugins/plex'], ['settings', '/settings']]

const st = await fetch(`${BASE}/api/auth/status`).then(r => r.json()).catch(() => null)
if (!st || st.demo !== true) { console.error(`${BASE} is not the HyperProx demo`); process.exit(2) }
const email = st.user?.email
fs.mkdirSync(OUT, { recursive: true })

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {})
const failures = []
for (const [width, height] of WIDTHS) {
  for (const panel of ['open', 'closed']) {
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: width < 768, hasTouch: width < 768, reducedMotion: 'reduce' })
    await ctx.addInitScript(([k, open]) => { try { localStorage.setItem(k, JSON.stringify({ open, width: 380 })); localStorage.setItem('hyperprox-demo-tour', 'done') } catch {} },
      [`hyperprox-ai-panel:${(email || 'anon').toLowerCase()}`, panel === 'open'])
    const login = await ctx.newPage()
    await login.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
    // The demo accepts anything; if it opened without asking, there is nothing to sign in to.
    if (await login.locator('button[type=submit]').first().waitFor({ timeout: 8000 }).then(() => true, () => false)) {
      await login.click('button[type=submit]')
      await login.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 30_000 })
    } else await login.screenshot({ path: path.join(OUT, 'login-state-' + width + '-' + panel + '.png') })
    await login.close()
    for (const [name, url] of PAGES) {
      const page = await ctx.newPage()
      await page.goto(BASE + url, { waitUntil: 'networkidle', timeout: 60_000 }).catch(() => {})
      await page.waitForTimeout(1500)
      const m = await page.evaluate(() => ({
        sheets: [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length } catch { return n } }, 0),
        bg: getComputedStyle(document.body).backgroundColor,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      const askBox = await page.locator('[aria-label="Your question"]').first().isVisible().catch(() => false)
      const file = `${name}-${width}-${panel}.png`
      await page.screenshot({ path: path.join(OUT, file), animations: 'disabled' })
      const problems = []
      if (m.sheets < 10) problems.push(`CSS not loaded (${m.sheets} rules)`)
      if (m.bg === 'rgba(0, 0, 0, 0)' || m.bg === 'rgb(255, 255, 255)') problems.push(`body background is the browser default (${m.bg})`)
      if (m.scrollWidth > m.innerWidth) problems.push(`scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}`)
      console.log(file, `ai-panel-visible=${askBox}`, problems.length ? `FAIL ${problems.join('; ')}` : 'ok')
      if (problems.length) failures.push(`${file}: ${problems.join('; ')}`)
      await page.close()
    }
    await ctx.close()
  }
}
await browser.close()
if (failures.length) { console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`); process.exit(1) }
console.log(`\nall ${WIDTHS.length * 2 * PAGES.length} screens ok`)
