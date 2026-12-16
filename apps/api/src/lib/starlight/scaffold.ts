// =============================================================================
//  HyperProx — the files a new Docs site (Starlight) starts from
//
//  A small Astro + Starlight project, written into the container by the install script. Nothing in it reaches the
//  outside world when a visitor opens the site: fonts come from the @fontsource packages (copied into the build),
//  and search is Starlight's own Pagefind index (built from the finished pages, served from the same site).
//
//  The files hold no ${...}: they sit inside String.raw template literals and shell here-documents.
// =============================================================================

import { deflateSync } from 'node:zlib'
import { ASTRO_VERSION, FONTSOURCE_VERSIONS, PAGEFIND_VERSION, SHARP_VERSION, STARLIGHT_VERSION } from './versions'

export const DOCS_ROOT = '/opt/docs/site'

export const THEMES = ['hyperprox', 'neutral'] as const
export type DocsTheme = typeof THEMES[number]

/** Where a page's screenshots and their capture record live, relative to the project. */
export const SHOTS_DIR = 'src/assets/shots'
export const SHOTS_MANIFEST = 'src/data/shots.json'
export const RELEASE_FILE = 'src/data/release.json'

export function packageJson(): string {
  return JSON.stringify({
    name: 'docs-site', version: '1.0.0', private: true, type: 'module',
    scripts: { dev: 'astro dev', build: 'astro build', preview: 'astro preview' },
    dependencies: {
      '@astrojs/starlight': STARLIGHT_VERSION, astro: ASTRO_VERSION, pagefind: PAGEFIND_VERSION, sharp: SHARP_VERSION,
      '@fontsource/barlow': FONTSOURCE_VERSIONS.barlow, '@fontsource/barlow-condensed': FONTSOURCE_VERSIONS.barlowCondensed,
      '@fontsource/ibm-plex-mono': FONTSOURCE_VERSIONS.ibmPlexMono,
    },
  }, null, 2) + '\n'
}

export const ASTRO_CONFIG = String.raw`import { defineConfig } from 'astro/config'
import starlight from '@astrojs/starlight'
import { readFileSync } from 'node:fs'

// The title, description and theme the site was made with (src/data/site.json); edit them there.
const site = JSON.parse(readFileSync(new URL('./src/data/site.json', import.meta.url), 'utf8'))

export default defineConfig({
  integrations: [
    starlight({
      title: site.title,
      description: site.description,
      // Search is Starlight's built-in Pagefind index: built from the finished pages, served from this site, no outside service.
      pagefind: true,
      customCss: site.theme === 'hyperprox' ? ['./src/styles/hyperprox.css'] : [],
      sidebar: [{ label: 'Guides', items: [{ autogenerate: { directory: 'guides' } }] }],
    }),
  ],
})
`

/** The content collection. `shots` is the list of screenshots HyperProx can take again (docs/docs-site.md). */
export const CONTENT_CONFIG = String.raw`import { defineCollection } from 'astro:content'
import { z } from 'astro/zod'
import { docsLoader } from '@astrojs/starlight/loaders'
import { docsSchema } from '@astrojs/starlight/schema'

const int = (min: number, max: number) => z.number().int().min(min).max(max)
const box = z.union([
  z.tuple([int(0, 10000), int(0, 10000), int(1, 4000), int(1, 4000)]),
  z.object({ x: int(0, 10000), y: int(0, 10000), width: int(1, 4000), height: int(1, 4000) }).strict(),
])
const selector = z.string().min(1).max(200)
const shot = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/),
  url: z.string().max(500).regex(/^(https?:\/\/[^\s@\\]+|\/(?!\/)[^\s\\]*)$/),
  file: z.string().max(100).regex(/^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*\.(png|jpe?g|webp)$/i).optional(),
  selector: selector.optional(),
  crop: box.optional(),
  clip: box.optional(),
  click: z.union([selector, z.array(selector).min(1).max(5)]).optional(),
  mark: selector.optional(),
  viewport: z.object({ width: int(320, 3840), height: int(240, 2160) }).strict().optional(),
  wait: selector.optional(),
}).strict()

export const collections = {
  docs: defineCollection({ loader: docsLoader(), schema: docsSchema({ extend: z.object({ shots: z.array(shot).max(20).optional() }) }) }),
}
`

export const ENV_D_TS = '/// <reference types="astro/client" />\n'
export const TSCONFIG = JSON.stringify({ extends: 'astro/tsconfigs/strict', include: ['.astro/types.d.ts', '**/*'], exclude: ['dist'] }, null, 2) + '\n'
export const GITIGNORE = 'node_modules/\ndist/\n.astro/\n'

/**
 * HyperProx's look: Barlow Condensed for headings, Barlow for text, IBM Plex Mono for code, a navy page and a teal accent.
 * The fonts are the Latin sets from the @fontsource packages, so the build copies them next to the pages.
 */
export const THEME_CSS = String.raw`/* The HyperProx look. Remove the line in astro.config.mjs that loads this file for Starlight's plain theme. */
@import '@fontsource/barlow-condensed/latin-500.css';
@import '@fontsource/barlow-condensed/latin-600.css';
@import '@fontsource/barlow-condensed/latin-700.css';
@import '@fontsource/barlow/latin-400.css';
@import '@fontsource/barlow/latin-500.css';
@import '@fontsource/barlow/latin-600.css';
@import '@fontsource/ibm-plex-mono/latin-400.css';

:root {
  --sl-font: 'Barlow', system-ui, sans-serif;
  --sl-font-mono: 'IBM Plex Mono', ui-monospace, monospace;
  --hpx-heading: 'Barlow Condensed', 'Barlow', system-ui, sans-serif;
  --sl-text-body: 1.0625rem;
}

/* Dark is the house look: navy page, teal accent. */
:root,
:root[data-theme='dark'] {
  --sl-color-white: #f1f6fb;
  --sl-color-gray-1: #dbe5f0;
  --sl-color-gray-2: #b4c3d4;
  --sl-color-gray-3: #8196ab;
  --sl-color-gray-4: #4c6178;
  --sl-color-gray-5: #243449;
  --sl-color-gray-6: #111c2d;
  --sl-color-black: #0a111c;
  --sl-color-accent-low: #0a3a45;
  --sl-color-accent: #1ab5c9;
  --sl-color-accent-high: #2fd6e8;
  --sl-color-bg-nav: #0d1626;
  --sl-color-bg-sidebar: #0c1422;
  --sl-color-bg-inline-code: #14233a;
  --sl-color-hairline-light: #1d2c42;
  --sl-color-hairline: #15233a;
  --hpx-tile: #101a2b;
  --hpx-tile-edge: #1e3350;
  --hpx-glow: rgba(47, 214, 232, 0.16);
}

:root[data-theme='light'] {
  --sl-color-white: #0a111c;
  --sl-color-gray-1: #1b2a3d;
  --sl-color-gray-2: #34475e;
  --sl-color-gray-3: #5a6f86;
  --sl-color-gray-4: #8b9db0;
  --sl-color-gray-5: #c9d5e1;
  --sl-color-gray-6: #e4ebf2;
  --sl-color-gray-7: #f1f5f9;
  --sl-color-black: #ffffff;
  --sl-color-accent-low: #c2eef4;
  --sl-color-accent: #0b8797;
  --sl-color-accent-high: #075a66;
  --sl-color-bg-nav: #ffffff;
  --sl-color-bg-sidebar: #f6f9fc;
  --sl-color-bg-inline-code: #e8eff6;
  --hpx-tile: #ffffff;
  --hpx-tile-edge: #cbd8e5;
  --hpx-glow: rgba(11, 135, 151, 0.12);
}

h1, h2, h3, h4, .site-title, .sl-markdown-content :is(h1, h2, h3, h4) {
  font-family: var(--hpx-heading);
  font-weight: 600;
  letter-spacing: 0.01em;
}
h1 { font-size: clamp(2.2rem, 5vw, 3.2rem); font-weight: 700; }
.site-title { font-size: 1.5rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--sl-color-accent-high); }

/* Feature tiles on the home page. */
.sl-markdown-content .card-grid { gap: 1rem; }
.sl-markdown-content .card {
  background: var(--hpx-tile);
  border: 1px solid var(--hpx-tile-edge);
  border-radius: 0.75rem;
  box-shadow: 0 0 0 0 var(--hpx-glow);
  transition: box-shadow 0.2s ease, border-color 0.2s ease;
}
.sl-markdown-content .card:hover { border-color: var(--sl-color-accent); box-shadow: 0 0 24px 0 var(--hpx-glow); }
.sl-markdown-content .card .title { font-family: var(--hpx-heading); font-size: 1.35rem; letter-spacing: 0.02em; }
.sl-link-card { background: var(--hpx-tile); border-color: var(--hpx-tile-edge); border-radius: 0.75rem; }
.sl-link-card:hover { border-color: var(--sl-color-accent); box-shadow: 0 0 24px 0 var(--hpx-glow); }

/* Step cards: each step in a guide is a card, with its screenshot inside. */
.sl-steps > li {
  background: var(--hpx-tile);
  border: 1px solid var(--hpx-tile-edge);
  border-radius: 0.75rem;
  padding: 1rem 1.25rem 1.25rem;
  margin-block: 1rem;
}
.sl-steps > li img { border: 1px solid var(--hpx-tile-edge); border-radius: 0.5rem; margin-top: 0.75rem; }
.sl-steps > li::before { background: var(--sl-color-accent); color: var(--sl-color-black); }

.hero h1 { font-family: var(--hpx-heading); letter-spacing: 0.01em; }
.hero .tagline { font-size: 1.25rem; }
`

export function homePage(): string {
  return String.raw`---
title: Welcome
description: Everything you need to know, in one searchable place.
template: splash
hero:
  tagline: Short guides with real screenshots, searchable from the first keystroke.
  actions:
    - text: Read the first guide
      link: /guides/first-guide/
      icon: right-arrow
      variant: primary
---

import { Card, CardGrid, LinkCard } from '@astrojs/starlight/components';

## What you get

<CardGrid stagger>
  <Card title="Guides with step cards" icon="open-book">
    Numbered steps, each with a screenshot, written in plain Markdown.
  </Card>
  <Card title="Search that stays home" icon="magnifier">
    The search index is built with the site and served from it. No outside search service, no tracking.
  </Card>
  <Card title="Screenshots that stay fresh" icon="laptop">
    List a page's screenshots in its header and HyperProx can take them again whenever the app changes.
  </Card>
  <Card title="Publish on push" icon="rocket">
    Keep the source in GitLab and the site rebuilds on every push. A failed build leaves the old site up.
  </Card>
</CardGrid>

## Start here

<CardGrid>
  <LinkCard title="Your first guide" description="Open it, change a line, and watch the site rebuild." href="/guides/first-guide/" />
  <LinkCard title="Add a page" description="Drop a Markdown file into src/content/docs and it appears in the sidebar." href="/guides/first-guide/" />
</CardGrid>
`
}

export const FIRST_GUIDE = String.raw`---
title: Your first guide
description: A short guide that shows the step cards, a screenshot in each, and where to change things.
shots:
  - id: home
    url: /
    viewport: { width: 1280, height: 800 }
    wait: ".hero"
---

import { Steps } from '@astrojs/starlight/components';

This page is the example to copy. Each numbered step is a card, and the screenshot inside it is a file in
` + '`src/assets/shots`' + String.raw`.

<Steps>

1. **Look at the home page.**

   The home page is ` + '`src/content/docs/index.mdx`' + String.raw`. Its tiles are Starlight cards.

   ![The home page with its feature tiles](../../../assets/shots/guides-first-guide-home.png)

2. **Search for a word.**

   Press the search box at the top, or the ` + '`/`' + String.raw` key, and type. Results come from the index built with the site.

3. **Add a page.**

   Put a Markdown file in ` + '`src/content/docs/guides`' + String.raw`. Its first lines are the title and description. The sidebar picks it up by itself.

4. **Keep the screenshots current.**

   The header of this page lists the screenshot above (` + '`shots:`' + String.raw`). HyperProx's Docs page can take it again, and flags this page when its
   screenshots are older than the release in ` + '`src/data/release.json`' + String.raw`.

</Steps>
`

/** Today's release record: the version and the day it came out. Pages whose screenshots are older than this are flagged. */
/** The release, and where screenshots are taken from: this site itself, on purpose (it is a loopback address, so it is listed in shotHosts). */
export function releaseJson(version: string, date: string): string { return JSON.stringify({ version, date, base: 'http://127.0.0.1', shotHosts: ['127.0.0.1'] }, null, 2) + '\n' }
export function shotsJson(entries: Record<string, { takenAt: string; release: string }>): string { return JSON.stringify(entries, null, 2) + '\n' }

// ── a placeholder screenshot ─────────────────────────────────────────────────

const crcTable = (() => {
  const t = new Uint32Array(256)
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 }
  return t
})()
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body))
  return Buffer.concat([len, body, crc])
}

/**
 * A small PNG shaped like a browser window (navy page, a lighter bar at the top, a teal frame), standing in for the first
 * screenshot until "Re-take screenshots" takes the real one. Pure bytes, no image library.
 */
export function placeholderPng(width = 640, height = 400): Buffer {
  const rows: Buffer[] = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 3)
    for (let x = 0; x < width; x++) {
      const edge = x < 3 || y < 3 || x >= width - 3 || y >= height - 3
      const bar = y < 36
      const c = edge ? [0x2f, 0xd6, 0xe8] : bar ? [0x14, 0x23, 0x3a] : [0x0a, 0x11, 0x1c]
      row[1 + x * 3] = c[0]; row[2 + x * 3] = c[1]; row[3 + x * 3] = c[2]
    }
    rows.push(row)
  }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(width, 0); ihdr.writeUInt32BE(height, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(rows))), chunk('IEND', Buffer.alloc(0))])
}

/**
 * The files every new project gets, the same for every site, by path under the project folder. The three that differ per
 * site (its title and look, the release, the first screenshot's record) are written by the install script from the
 * options (see scaffoldFiles for them in full). Text only: the placeholder picture goes in separately.
 */
export function constantScaffoldFiles(): Record<string, string> {
  return {
    'package.json': packageJson(),
    'astro.config.mjs': ASTRO_CONFIG,
    'src/content.config.ts': CONTENT_CONFIG,
    'src/env.d.ts': ENV_D_TS,
    'tsconfig.json': TSCONFIG,
    '.gitignore': GITIGNORE,
    'src/styles/hyperprox.css': THEME_CSS,
    'src/content/docs/index.mdx': homePage(),
    'src/content/docs/guides/first-guide.mdx': FIRST_GUIDE,
  }
}

/** The whole starter project, with the per-site files for these values (tests and the preview of what is made). */
export function scaffoldFiles(o: { title: string; description: string; theme: DocsTheme; version?: string; date: string; takenAt: string }): Record<string, string> {
  const release = o.version ?? '1.0.0'
  return {
    ...constantScaffoldFiles(),
    'src/data/site.json': JSON.stringify({ title: o.title, description: o.description, theme: o.theme }, null, 2) + '\n',
    [RELEASE_FILE]: releaseJson(release, o.date),
    [SHOTS_MANIFEST]: shotsJson({ 'guides-first-guide-home': { takenAt: o.takenAt, release } }),
  }
}
