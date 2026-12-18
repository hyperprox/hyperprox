// What the Deck can show in the browser, and the escape sequences a host uses to send a file to the screen.
// Pure functions: tested in test/deck-viewer.test.ts.

export type ViewKind =
  | 'image' | 'photo' /* HEIC or camera RAW: converted to a JPEG preview on the server */
  | 'pdf' | 'docx' | 'sheet' | 'markdown' | 'json' | 'yaml' | 'code' | 'text'
  | 'video' | 'audio'
  | 'download'

const EXT: Record<string, ViewKind> = {}
const put = (k: ViewKind, list: string) => list.split(' ').forEach(e => { EXT[e] = k })
put('image', 'jpg jpeg png gif webp avif bmp svg ico')
put('photo', 'heic heif cr2 cr3 nef arw dng orf rw2 raf pef srw')
put('pdf', 'pdf')
put('docx', 'docx')
put('sheet', 'xlsx xls ods csv tsv')
put('markdown', 'md markdown')
put('json', 'json geojson ipynb')
put('yaml', 'yaml yml')
put('code', 'sh bash zsh py js mjs cjs ts tsx jsx go rs c h cpp hpp java kt rb php pl lua sql css scss html htm xml toml ini conf cfg service dockerfile tf hcl nginx ps1 bat cmd vbs')
put('text', 'txt log out err gitignore editorconfig')
put('video', 'mp4 m4v webm ogv mov')
put('audio', 'mp3 m4a aac oga ogg opus wav flac')

/** Every extension the panel knows. The host helper keeps its own copy (PANEL_EXTENSIONS in the API); a test checks they agree. */
export const viewExtensions = (): string[] => Object.keys(EXT)

export const extOf = (name: string): string => {
  const base = name.split('/').pop() ?? name
  if (/^(dockerfile|makefile|readme|license|changelog)$/i.test(base)) return base.toLowerCase() === 'dockerfile' ? 'dockerfile' : 'txt'
  const i = base.lastIndexOf('.')
  return i > 0 ? base.slice(i + 1).toLowerCase() : ''
}

/** How a file opens in the Deck. Anything not listed (PowerPoint, archives, MKV, ...) is downloaded. */
export function viewKind(name: string): ViewKind {
  return EXT[extOf(name)] ?? 'download'
}

// Programs, scripts, macro documents and disk images: never opened or downloaded without a clear warning.
const RISKY = new Set('exe msi msix appx bat cmd ps1 psm1 vbs vbe js jse wsf wsh scr lnk hta cpl reg com pif jar docm xlsm pptm dotm xltm iso img vhd vhdx dmg app deb rpm apk sh run bin'.split(' '))
export const isRisky = (name: string): boolean => RISKY.has(extOf(name))

/** The browser decides at run time whether it can play a video or audio file; this is the type it is asked about. */
export const MEDIA_TYPE: Record<string, string> = {
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/mp4',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
}

/** highlight.js language for a code file. */
export function languageOf(name: string): string {
  const e = extOf(name)
  const map: Record<string, string> = {
    sh: 'bash', bash: 'bash', zsh: 'bash', py: 'python', js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
    ts: 'typescript', tsx: 'typescript', go: 'go', rs: 'rust', c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', java: 'java', kt: 'kotlin',
    rb: 'ruby', php: 'php', pl: 'perl', lua: 'lua', sql: 'sql', css: 'css', scss: 'scss', html: 'xml', htm: 'xml', xml: 'xml',
    toml: 'ini', ini: 'ini', conf: 'nginx', cfg: 'ini', service: 'ini', dockerfile: 'dockerfile', tf: 'plaintext', hcl: 'plaintext',
    nginx: 'nginx', ps1: 'powershell', bat: 'dos', cmd: 'dos', vbs: 'vbscript', json: 'json', yaml: 'yaml', yml: 'yaml', md: 'markdown',
  }
  return map[e] ?? 'plaintext'
}

/** The HyperProx offer sequence (OSC 5113) written by hpx open: `hpx;v=1;n=<32 hex>`. Returns the nonce or null. */
export function parseHpxOsc(data: string): string | null {
  const m = /^hpx;v=1;n=([0-9a-f]{32})$/.exec(data)
  return m ? m[1] : null
}

/**
 * iTerm2's inline file (OSC 1337 `File=name=<b64>;size=N;inline=0|1:<base64 bytes>`), for hosts without the helper.
 * Returns the name and bytes, 'too-big' past `maxBytes`, or null when it is something else.
 */
export function parseItermFile(data: string, maxBytes: number): { name: string; bytes: Uint8Array } | 'too-big' | null {
  if (!data.startsWith('File=')) return null
  const colon = data.indexOf(':')
  if (colon < 0) return null
  const args: Record<string, string> = {}
  for (const kv of data.slice(5, colon).split(';')) { const i = kv.indexOf('='); if (i > 0) args[kv.slice(0, i)] = kv.slice(i + 1) }
  const b64 = data.slice(colon + 1)
  if (b64.length * 0.75 > maxBytes + 4 || Number(args.size) > maxBytes) return 'too-big'
  let name = 'file'
  try { if (args.name) name = new TextDecoder().decode(b64ToBytes(args.name)) } catch { /* keep default */ }
  name = (name.split(/[\\/]/).pop() || 'file').replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'file'
  try { return { name, bytes: b64ToBytes(b64) } } catch { return null }
}

function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64.replace(/\s+/g, ''))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/** At most `max` events in `windowMs`: the extra ones are dropped (a host cannot flood the screen with prompts). */
export function rateLimiter(max: number, windowMs: number, now: () => number = Date.now) {
  const times: number[] = []
  return (): boolean => {
    const t = now()
    while (times.length && t - times[0] > windowMs) times.shift()
    if (times.length >= max) return false
    times.push(t)
    return true
  }
}

/** Kinds parsed whole in the browser: capped by the per-host "open in the browser up to" size. Media streams instead. */
export const parsedInBrowser = (k: ViewKind) => k !== 'video' && k !== 'audio' && k !== 'download'

/** What happens to a sent file, given the per-host settings. */
export function offerDecision(name: string, size: number, s: { fileOffers?: string; unknownFiles?: string; viewMaxMB?: number }, action: 'open' | 'save' | 'edit'):
  { kind: ViewKind; auto: 'open' | 'download' | null; canOpen: boolean; risky: boolean } {
  // hpx edit: the editor is for any text file (a script too: it is only edited, never run). The server decides what is text.
  if (action === 'edit') return { kind: 'text', auto: null, canOpen: true, risky: false }
  const kind = viewKind(name)
  const risky = isRisky(name)
  const cap = (s.viewMaxMB ?? 50) * 1024 * 1024
  const canOpen = kind !== 'download' && !(parsedInBrowser(kind) && size > cap)
  if (risky) return { kind, auto: null, canOpen: canOpen && action === 'open', risky }
  if (action === 'open' && canOpen && s.fileOffers === 'always') return { kind, auto: 'open', canOpen, risky }
  // Nothing is ever saved to the computer without a click: no setting makes a download automatic.
  return { kind, auto: null, canOpen, risky }
}

/** True for an address the SSH-app link can only reach from home or over a VPN (RFC 1918, CGNAT, ULA, link-local). */
export function isPrivateAddress(a: string): boolean {
  const v4 = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(a)
  if (v4) {
    const [x, y] = [Number(v4[1]), Number(v4[2])]
    return x === 10 || (x === 172 && y >= 16 && y <= 31) || (x === 192 && y === 168) || (x === 100 && y >= 64 && y <= 127) || (x === 169 && y === 254) || x === 127
  }
  return /^(fc|fd|fe80:)/i.test(a) || a === '::1'
}

/** Links for a phone SSH app. No password or key ever goes in them: the app uses its own saved identity or asks. */
export function sshLinks(user: string | undefined, host: string, port: number) {
  const who = user ? `${encodeURIComponent(user)}@` : ''
  // Encoded so a host cannot add intent fields (`#Intent;package=...`) or a path; a plain IPv6 address keeps its brackets.
  const hostPart = /^[0-9a-f:.]+$/i.test(host) && host.includes(':') ? `[${host}]` : encodeURIComponent(host)
  const plain = `ssh://${who}${hostPart}${port === 22 ? '' : `:${port}`}`
  const juice = `intent://${who}${hostPart}:${port}#Intent;scheme=ssh;package=com.sonelli.juicessh;S.browser_fallback_url=${encodeURIComponent(plain)};end`
  return { plain, juice }
}

/** fetch, trying again with growing waits while the server answers 429 (busy converting other photos). */
export async function fetchWhileBusy(url: string, o: { tries?: number; baseMs?: number; signal?: AbortSignal; fetchFn?: typeof fetch; sleep?: (ms: number) => Promise<void> } = {}): Promise<Response> {
  const { tries = 6, baseMs = 500, fetchFn = fetch, sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms)) } = o
  for (let n = 0; ; n++) {
    const r = await fetchFn(url, { signal: o.signal })
    if (r.status !== 429 || n >= tries - 1) return r
    await sleep(Math.max(Number(r.headers.get('Retry-After')) * 1000 || 0, baseMs * 2 ** n))
  }
}

/** Kinds of file the viewer can offer an Edit button for: text and code. The server still decides whether a file is text. */
export const isEditableKind = (k: ViewKind): boolean => k === 'markdown' || k === 'json' || k === 'yaml' || k === 'code' || k === 'text'
