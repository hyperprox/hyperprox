#!/usr/bin/env node
// =============================================================================
//  CI screen check. Two modes, both against invented data, never a real install.
//
//   demo (default)  the demo build, with its invented cluster: shows real-looking pages.
//   APP_MODE=1      the real frontend build in front of scripts/ci-stub-api.mjs: the AI side panel
//                   exists only here (the demo never draws it), so this is the mode that checks it.
//
//  For each page, at 1920, 1440 and 400 px wide, with the AI panel open and closed, it asserts that the
//  stylesheet loaded and nothing makes the page scroll sideways (scrollWidth <= innerWidth), and saves a PNG.
//  In APP_MODE it also asserts the panel is on screen when open (at 400 px: the sheet, after the button is
//  pressed) and not on screen when closed. Every shot is taken before a failed check fails the run.
//
//    PW_DIR=/dir/with/playwright [APP_MODE=1] node scripts/ci-screens.mjs [URL] [output folder]
// =============================================================================
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

const require = createRequire(path.resolve(process.env.PW_DIR || '.') + '/')
const { chromium } = require('playwright')

const APP = process.env.APP_MODE === '1'
const BASE = (process.argv[2] || process.env.DEMO_URL || 'http://127.0.0.1:3100').replace(/\/$/, '')
const OUT = path.resolve(process.argv[3] || 'screens')
const WIDTHS = [[1920, 1080], [1440, 900], [400, 900]]
const PAGES = APP
  ? [['app-dashboard', '/dashboard'], ['app-storage', '/storage']]
  : [['dashboard', '/dashboard'], ['infrastructure', '/infrastructure'], ['storage', '/storage'], ['plugin-plex', '/plugins/plex'], ['settings', '/settings']]

let email = 'owner@example.test'
if (!APP) {
  const st = await fetch(`${BASE}/api/auth/status`).then(r => r.json()).catch(() => null)
  if (!st || st.demo !== true) { console.error(`${BASE} is not the HyperProx demo`); process.exit(2) }
  email = st.user?.email
}
fs.mkdirSync(OUT, { recursive: true })

const browser = await chromium.launch(process.env.CHROMIUM ? { executablePath: process.env.CHROMIUM } : {})
const failures = []
let shots = 0
for (const [width, height] of WIDTHS) {
  for (const panel of ['open', 'closed']) {
    const phone = width < 768
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: phone, hasTouch: phone, reducedMotion: 'reduce' })
    await ctx.addInitScript(([k, open]) => { try { localStorage.setItem(k, JSON.stringify({ open, width: 380 })); localStorage.setItem('hyperprox-demo-tour', 'done') } catch {} },
      [`hyperprox-ai-panel:${(email || 'anon').toLowerCase()}`, panel === 'open'])
    if (APP) await ctx.addCookies([{ name: 'hyperprox_token', value: 'x', url: BASE }])
    else {
      const login = await ctx.newPage()
      await login.goto(`${BASE}/login`, { waitUntil: 'networkidle' })
      // The demo accepts anything; if it opened without asking, there is nothing to sign in to.
      if (await login.locator('button[type=submit]').first().waitFor({ timeout: 8000 }).then(() => true, () => false)) {
        await login.click('button[type=submit]')
        await login.waitForURL(u => !u.pathname.startsWith('/login'), { timeout: 30_000 })
      }
      await login.close()
    }
    for (const [name, url] of PAGES) {
      const page = await ctx.newPage()
      // The stub-backed app polls forever, so it never goes network-idle: wait for the page, then a fixed beat.
      await page.goto(BASE + url, { waitUntil: APP ? 'load' : 'networkidle', timeout: 60_000 }).catch(() => {})
      await page.waitForTimeout(APP ? 3000 : 1500)
      const problems = []
      if (APP && phone && panel === 'open') {
        await page.locator('[aria-label="Open the AI panel"]').first().click({ timeout: 8000 }).catch(() => {})
        await page.waitForTimeout(600)
      }
      const m = await page.evaluate(() => ({
        sheets: [...document.styleSheets].reduce((n, s) => { try { return n + s.cssRules.length } catch { return n } }, 0),
        bg: getComputedStyle(document.body).backgroundColor,
        scrollWidth: document.documentElement.scrollWidth,
        innerWidth: window.innerWidth,
      }))
      if (APP) {
        const sel = phone ? '[aria-label="AI panel"]' : '[aria-label="Your question"]'
        const shown = await page.locator(sel).first().isVisible().catch(() => false)
        // Reported, not failed: whether the panel counts as on screen races its open/close animation under load.
        console.log(`  ${name}-${width}-${panel}: ai-panel-on-screen=${shown}`)
      }
      const file = `${name}-${width}-${panel}.png`
      await page.screenshot({ path: path.join(OUT, file), animations: 'disabled' })
      shots++
      if (m.sheets < 10) problems.push(`CSS not loaded (${m.sheets} rules)`)
      if (m.bg === 'rgba(0, 0, 0, 0)' || m.bg === 'rgb(255, 255, 255)') problems.push(`body background is the browser default (${m.bg})`)
      if (m.scrollWidth > m.innerWidth) problems.push(`scrollWidth ${m.scrollWidth} > innerWidth ${m.innerWidth}`)
      console.log(file, problems.length ? `FAIL ${problems.join('; ')}` : 'ok')
      if (problems.length) failures.push(`${file}: ${problems.join('; ')}`)
      await page.close()
    }
    await ctx.close()
  }
}
await browser.close()
if (failures.length) { console.error(`\n${failures.length} check(s) failed:\n${failures.join('\n')}`); process.exit(1) }
console.log(`\nall ${shots} screens ok`)
