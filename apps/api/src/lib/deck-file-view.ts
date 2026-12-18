// =============================================================================
//  HyperProx — Deck: a file the server sends to your screen, and the in-browser viewers' server side
//
//  `hpx open FILE` (installed by the Deck on a click: /usr/local/bin for root, ~/.local/bin otherwise) writes a one-time offer file that holds
//  the absolute path, then prints a HyperProx OSC that carries only the offer's nonce. The Deck asks this API to take
//  the offer: the offer file must exist, be fresh and be the user's own, so text that merely contains the escape
//  sequence (a log, `cat` of a hostile file) cannot make the Deck fetch anything. The file itself then travels over the
//  Deck's existing SFTP connection, never through the terminal.
//
//  The viewer endpoints send bytes with a fixed content type from an allow-list and a sandbox CSP, never text/html, so
//  nothing the host serves can run as a page of HyperProx.
// =============================================================================

import { posix } from 'node:path'
import { Worker } from 'node:worker_threads'

export const OFFER_DIR = '.cache/hpx-offers'
export const NONCE = /^[0-9a-f]{32}$/
export const OFFER_MAX_AGE_MS = 10 * 60_000
export const HELPER_VERSION = 5

/**
 * The extensions the Deck's panel opens straight away from `hpx open` (apps/frontend/lib/deck/viewer.ts: every type it
 * can show, less the risky ones, which always get a Save / Ignore card). The helper says "Choose Save or Ignore" only
 * for a name outside this list, or for `hpx get`. A frontend test keeps the two lists the same.
 */
export const PANEL_EXTENSIONS = [
  'jpg jpeg png gif webp avif bmp svg ico', 'heic heif cr2 cr3 nef arw dng orf rw2 raf pef srw', 'pdf docx xlsx xls ods csv tsv',
  'md markdown json geojson ipynb yaml yml',
  'bash zsh py mjs cjs ts tsx jsx go rs c h cpp hpp java kt rb php pl lua sql css scss html htm xml toml ini conf cfg service dockerfile tf hcl nginx',
  'txt log out err gitignore editorconfig', 'mp4 m4v webm ogv mov', 'mp3 m4a aac oga ogg opus wav flac',
].join(' ')

/** The one command. `hpx open|edit|get FILE`, `hpx help`, `hpx version`. */
export const HELPER_COMMAND = 'hpx'

/**
 * The older names, kept so nothing that used them breaks: each is a tiny script that runs `hpx <verb>`. When the host
 * already has another program called hpx, these are installed as the full helper instead (it reads its own name).
 */
export const HELPER_ALIASES = { 'hpx-open': 'open', 'hpx-get': 'get', 'hpx-edit': 'edit' } as const
export type HelperAlias = keyof typeof HELPER_ALIASES

/** Every name the Deck installs: the command, then the older names. */
export const HELPER_NAMES = [HELPER_COMMAND, ...Object.keys(HELPER_ALIASES)] as readonly string[]

/** The older name as a tiny script that runs `hpx <verb>` from the same folder (or from PATH). */
export function aliasScript(name: HelperAlias): string {
  const verb = HELPER_ALIASES[name]
  return `#!/bin/sh
# HyperProx Deck file helper v${HELPER_VERSION}: ${name} runs hpx ${verb}.
d=$(dirname -- "$0"); [ -x "$d/hpx" ] && exec "$d/hpx" ${verb} "$@"; exec hpx ${verb} "$@"
`
}

/**
 * The helper, `hpx`. Installed as hpx (with the older names as aliases), or, when the host already has another hpx,
 * as the older names themselves: run as hpx-open, hpx-get or hpx-edit it takes the verb from its own name.
 */
export const HELPER_SCRIPT = `#!/bin/sh
# HyperProx Deck file helper v${HELPER_VERSION}. Installed by the Deck when you say Install (it asks once per host), or
# from More (...) > Install hpx on this host. It sends no file data through the terminal: it tells the Deck which
# file you mean, and the Deck fetches it over its own SFTP connection.
set -u
me=$(basename -- "$0")
case "$me" in
  hpx-open|hpx-get|hpx-edit) o=hpx-open e=hpx-edit g=hpx-get u='hpx-open|hpx-edit|hpx-get' ;;
  *) me=hpx o='hpx open' e='hpx edit' g='hpx get' u='hpx open|edit|get' ;;
esac
usage() {
  cat <<EOF
Usage: $u [-v] FILE

Sends FILE from this server to the HyperProx Deck in your browser.
It prints nothing when it works.

  $o FILE   show it in the panel beside the terminal: photos, PDFs, Word, Excel,
                  Markdown, text and code, video and audio. Other types ask: Save or Ignore.
  $e FILE   edit a text file (up to 5 MB) in the panel. It never saves by itself:
                  only the editor's Save (Ctrl/Cmd+S) writes it back.
  $g FILE    download it to your computer (the Deck asks first: Save or Ignore).
  -v              also say what was sent.
EOF
  [ "$me" = hpx ] && echo "  hpx help        this list.      hpx version   which version this is."
  cat <<EOF

Nothing runs on your computer, and nothing is saved to it without your click. Works only in a
HyperProx Deck terminal. Install or update: More (...) > Install hpx on this host.
EOF
}
version() { echo "hpx ${HELPER_VERSION} (HyperProx Deck file helper)"; }
v=0
case "\${1:-}" in -v|--verbose) v=1; shift ;; esac
case "$me" in
  hpx-open) act=open ;; hpx-get) act=save ;; hpx-edit) act=edit ;;
  *)
    c=\${1:-help}; [ $# -gt 0 ] && shift
    case "$c" in
      open) act=open ;; get) act=save ;; edit) act=edit ;;
      help|-h|--help) usage; exit 0 ;;
      version|--version) version; exit 0 ;;
      *) echo "hpx: no command called $c. Try: hpx help" >&2; exit 2 ;;
    esac ;;
esac
case "\${1:-}" in -v|--verbose) v=1; shift ;; esac
case "\${1:-}" in
  -h|--help) usage; exit 0 ;;
  --version) version; exit 0 ;;
  '') usage >&2; exit 2 ;;
esac
f=$1
[ -f "$f" ] || { echo "$me: $f is not a file" >&2; exit 1; }
[ -r "$f" ] || { echo "$me: cannot read $f" >&2; exit 1; }
case "$f" in
  /*) p=$f ;;
  *) d=$(cd "$(dirname -- "$f")" && pwd -P) || exit 1; p=$d/$(basename -- "$f") ;;
esac
if [ "$act" = edit ]; then
  sz=$(wc -c < "$f" | tr -d ' ')
  [ "$sz" -le 5242880 ] || { echo "$me: $f is over 5 MB, the most the editor opens" >&2; exit 1; }
  [ "$(head -c 8192 "$f" | tr -d '\\000' | wc -c | tr -d ' ')" = "$(head -c 8192 "$f" | wc -c | tr -d ' ')" ] || { echo "$me: $f is not a text file" >&2; exit 1; }
fi
case "$p" in *'
'*) echo "$me: file names with a line break are not supported" >&2; exit 1 ;; esac
dir=$HOME/${OFFER_DIR}
umask 077
mkdir -p "$dir" || exit 1
find "$dir" -type f -mmin +10 -exec rm -f {} + 2>/dev/null
nonce=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \\n')
printf '%s\\n%s\\n' "$act" "$p" > "$dir/$nonce" || exit 1
# To the terminal itself, so it works with output redirected; without one (a script, a test) to stdout.
emit() { { printf "$@" > /dev/tty; } 2>/dev/null || printf "$@"; }
if [ -n "\${TMUX:-}" ]; then
  tmux set -p allow-passthrough on >/dev/null 2>&1
  emit '\\033Ptmux;\\033\\033]5113;hpx;v=1;n=%s\\007\\033\\\\' "$nonce"
else
  emit '\\033]5113;hpx;v=1;n=%s\\007' "$nonce"
fi
# Does the panel open this name at once? The same rule as the Deck's (its extension list, less risky types).
viewable() {
  b=$(basename -- "$p" | tr '[:upper:]' '[:lower:]')
  case "$b" in dockerfile|makefile|readme|license|changelog) return 0 ;; esac
  case "\${b#?}" in *.*) e=\${b##*.} ;; *) return 1 ;; esac
  case " ${PANEL_EXTENSIONS} " in *" $e "*) return 0 ;; esac
  return 1
}
if [ "$act" = edit ]; then echo "Opened $(basename -- "$p") for editing in the HyperProx Deck." >&2
elif [ "$v" = 1 ]; then echo "Sent $(basename -- "$p") to the HyperProx Deck: answer the prompt in your browser." >&2
elif [ "$act" = save ] || ! viewable; then echo "Choose Save or Ignore in HyperProx." >&2; fi
`

/** The first line of every version of the helper, so an old copy can be recognised (and only ours is ever replaced). */
export const HELPER_MARK = '# HyperProx Deck file helper v'

/** Where the helper goes for a login: root's shells always have /usr/local/bin; anyone else gets ~/.local/bin. */
export function helperDir(user: string, home: string): string {
  return user === 'root' ? '/usr/local/bin' : posix.join(home, '.local/bin')
}

/** The line put in ~/.profile and ~/.bashrc when the helper's folder is not on PATH: guarded, so it never adds it twice. */
// Lines written by earlier versions end '# hpx-deck: hpx-open', which still contains this tag, so none is added twice.
export const PATH_TAG = '# hpx-deck: hpx'
export function pathLine(dir: string): string {
  if (!/^\/[A-Za-z0-9._/-]+$/.test(dir)) throw new Error('Not a folder HyperProx puts the helper in.')
  return `case ":$PATH:" in *":${dir}:"*) ;; *) PATH="${dir}:$PATH"; export PATH ;; esac ${PATH_TAG}`
}

/** A shell start-up file with the PATH line added at the end, or null when it is already there. */
export function withPathLine(text: string, dir: string): string | null {
  if (text.split('\n').some(l => l.includes(PATH_TAG))) return null
  return `${text}${text && !text.endsWith('\n') ? '\n' : ''}${pathLine(dir)}\n`
}

/** Asks a login shell where a command is (hpx, or hpx-open when hpx is someone else's): the lookup the person's next shell makes. */
export function helperCheck(name: string = HELPER_COMMAND): string {
  if (!HELPER_NAMES.includes(name)) throw new Error('Not a name HyperProx installs.')
  return `sh -lc 'command -v ${name} || echo hpx-missing' 2>/dev/null`
}

/** The folder a helperCheck(name) output found the command in, or null (not found, or an alias or function). */
export function helperFound(output: string, name: string = HELPER_COMMAND): string | null {
  const m = new RegExp(`^(\\/\\S*)\\/${name.replace('-', '\\-')}\\s*$`, 'm').exec(output)
  return m ? m[1] : null
}

/**
 * One login-shell lookup of every name the Deck installs, run when a pane connects: where the person's next shell
 * really finds each one (so a PATH set anywhere, not only by our line in ~/.profile, counts). Fixed text, nothing from
 * the browser. Each found name prints `name /path`; the last line says the lookup ran.
 */
export function helperProbe(): string {
  return `sh -lc 'for n in ${HELPER_NAMES.join(' ')}; do p=$(command -v "$n" 2>/dev/null) && echo "$n $p"; done; echo hpx-probed' 2>/dev/null`
}

/**
 * The folder a login shell finds each name in, from helperProbe()'s output; null for a name it does not find (or finds
 * as an alias or function). Null for the whole answer when the lookup did not run to the end.
 */
export function parseHelperProbe(output: string): Record<string, string | null> | null {
  const lines = output.split('\n').map(l => l.trim())
  if (!lines.includes('hpx-probed')) return null
  const found: Record<string, string | null> = Object.fromEntries(HELPER_NAMES.map(n => [n, null]))
  for (const line of lines) {
    const m = /^(\S+) (\/\S*)$/.exec(line)
    if (!m || !HELPER_NAMES.includes(m[1]) || found[m[1]] != null) continue
    const name = m[1], path = m[2]
    if (posix.basename(path) !== name || path.includes('/../')) continue
    found[name] = posix.dirname(path)
  }
  return found
}

/** The helper's version from its text, or 0 when it is not ours. */
export function helperVersionOf(text: string): number {
  const m = /^# HyperProx Deck file helper v(\d+)/m.exec(text.slice(0, 400))
  return m ? Number(m[1]) : 0
}

export interface Offer { action: 'open' | 'save' | 'edit'; path: string }

/** Reads an offer file's text: two lines, the action and an absolute path. Anything else is refused. */
export function parseOffer(text: string): Offer | null {
  if (text.length > 4200) return null
  const [action, path, ...rest] = text.split('\n')
  if (action !== 'open' && action !== 'save' && action !== 'edit') return null
  if (!path || !path.startsWith('/') || path.includes('\0') || rest.some(l => l !== '')) return null
  return { action, path: posix.normalize(path) }
}

// What a viewer gets. Everything not listed is application/octet-stream, which no viewer opens.
const TYPES: Record<string, string> = {
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp',
  svg: 'image/svg+xml', ico: 'image/x-icon',
  pdf: 'application/pdf',
  mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mov: 'video/quicktime',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', oga: 'audio/ogg', ogg: 'audio/ogg', opus: 'audio/ogg', wav: 'audio/wav', flac: 'audio/flac',
}

/** The content type a viewer request is answered with. Text of any kind is text/plain: never rendered by the browser. */
export function viewContentType(name: string, textLike: boolean): string {
  const ext = posix.extname(name).slice(1).toLowerCase()
  if (TYPES[ext]) return TYPES[ext]
  return textLike ? 'text/plain; charset=utf-8' : 'application/octet-stream'
}

/** Headers on every viewer response: nothing in it may run, frame or be sniffed into something else. */
export const VIEW_HEADERS: Record<string, string> = {
  'Content-Security-Policy': "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; sandbox",
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cache-Control': 'private, no-store',
}

/** One byte range from a Range header (`bytes=a-b`, `bytes=a-`, `bytes=-n`); null for none or a multi-range. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | 'bad' | null {
  if (!header) return null
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim())
  if (!m || (!m[1] && !m[2])) return 'bad'
  let start: number, end: number
  if (!m[1]) { const n = Number(m[2]); if (!n) return 'bad'; start = Math.max(0, size - n); end = size - 1 }
  else { start = Number(m[1]); end = m[2] ? Math.min(Number(m[2]), size - 1) : size - 1 }
  if (start > end || start >= size) return 'bad'
  return { start, end }
}

export const RAW_EXT = new Set(['cr2', 'cr3', 'nef', 'arw', 'dng', 'orf', 'rw2', 'raf', 'pef', 'srw'])
export const HEIC_EXT = new Set(['heic', 'heif'])

/**
 * The largest JPEG a camera RAW file carries inside it (every common RAW format embeds a full-size or near full-size
 * preview). Found by scanning for JPEG start-of-image markers and walking each one's segments to its end, so no RAW
 * decoder runs on untrusted data.
 */
export function largestEmbeddedJpeg(buf: Buffer, budgetMs = 100): Buffer | null {
  // A crafted file can put a start-of-image marker every few bytes: the scan resumes after each JPEG found, tries at
  // most MAX_SOI starts, and gives up at a deadline, so it never runs long on the API's main thread.
  const deadline = Date.now() + budgetMs
  let best: { s: number; e: number } | null = null
  let tries = 0
  for (let i = buf.indexOf(SOI); i !== -1 && tries < MAX_SOI && Date.now() < deadline; tries++) {
    const e = jpegEnd(buf, i, deadline)
    if (e > 0 && (!best || e - i > best.e - best.s)) best = { s: i, e }
    i = buf.indexOf(SOI, e > 0 ? e : i + 3)
  }
  return best && best.e - best.s > 1024 ? buf.subarray(best.s, best.e) : null
}
const SOI = Buffer.from([0xff, 0xd8, 0xff])
const MAX_SOI = 64

function jpegEnd(b: Buffer, s: number, deadline: number): number {
  let i = s + 2
  for (let n = 0; i + 4 <= b.length; n++) {
    if ((n & 1023) === 1023 && Date.now() > deadline) return -1
    if (b[i] !== 0xff) return -1
    const marker = b[i + 1]
    if (marker === 0xd9) return i + 2
    if (marker >= 0xd0 && marker <= 0xd7) { i += 2; continue }
    const len = b.readUInt16BE(i + 2)
    if (len < 2) return -1
    if (marker === 0xda) {
      // Entropy-coded data: runs to the next marker that is not a stuffed 0xFF00 or a restart marker.
      let j = b.indexOf(0xff, i + 2 + len)
      for (let k = 0; j !== -1 && j + 1 < b.length && (b[j + 1] === 0 || (b[j + 1] >= 0xd0 && b[j + 1] <= 0xd7)); k++) {
        if ((k & 1023) === 1023 && Date.now() > deadline) return -1
        j = b.indexOf(0xff, j + 1)
      }
      if (j === -1 || j + 1 >= b.length) return -1
      i = j; continue
    }
    i += 2 + len
  }
  return -1
}

// Runs in a worker thread: libheif (WebAssembly) decodes the first image, jpeg-js encodes it. Biggest side 2560 px.
const HEIC_WORKER = `
const { parentPort, workerData } = require('node:worker_threads')
const libheif = require(workerData.heif)
const jpeg = require(workerData.jpeg)
try {
  const img = new libheif.HeifDecoder().decode(new Uint8Array(workerData.buf))[0]
  if (!img) throw new Error('No picture in that file.')
  const w = img.get_width(), h = img.get_height()
  if (w * h > workerData.maxPixels) throw new Error('That photo is too large to preview (over ' + workerData.maxPixels / 1e6 + ' megapixels).')
  const out = { data: new Uint8ClampedArray(w * h * 4), width: w, height: h }
  img.display(out, d => {
    if (!d) return parentPort.postMessage({ error: 'The photo could not be decoded.' })
    const s = Math.min(1, 2560 / Math.max(w, h)), W = Math.round(w * s), H = Math.round(h * s)
    let px = d.data
    if (s < 1) {
      px = new Uint8ClampedArray(W * H * 4)
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
        const si = (Math.floor(y / s) * w + Math.floor(x / s)) * 4, di = (y * W + x) * 4
        px[di] = d.data[si]; px[di + 1] = d.data[si + 1]; px[di + 2] = d.data[si + 2]; px[di + 3] = 255
      }
    }
    const enc = jpeg.encode({ data: px, width: W, height: H }, 85)
    parentPort.postMessage({ jpeg: enc.data })
  })
} catch (e) { parentPort.postMessage({ error: String(e && e.message || e) }) }
`

/** HEIC/HEIF to a JPEG, in a worker that is stopped if it takes longer than `ms`. */
export const MAX_PREVIEW_PIXELS = 50e6
export function heicToJpeg(buf: Buffer, ms = 20_000, maxPixels = MAX_PREVIEW_PIXELS): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const w = new Worker(HEIC_WORKER, {
      eval: true, resourceLimits: { maxOldGenerationSizeMb: 768 },
      workerData: { buf, maxPixels, heif: require.resolve('libheif-js/wasm-bundle'), jpeg: require.resolve('jpeg-js') },
    })
    const t = setTimeout(() => { void w.terminate(); reject(new Error('The photo took too long to convert.')) }, ms)
    w.once('message', (m: { jpeg?: Uint8Array; error?: string }) => { clearTimeout(t); void w.terminate(); m.jpeg ? resolve(Buffer.from(m.jpeg)) : reject(new Error(m.error ?? 'The photo could not be converted.')) })
    w.once('error', e => { clearTimeout(t); reject(e) })
  })
}

/** The EXIF fields the viewer shows, from exifr's output. GPS only when the file has it. */
export function exifSummary(x: Record<string, any> | null | undefined, size: number) {
  if (!x) return { size }
  const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
  const str = (v: unknown) => (typeof v === 'string' ? v.trim().slice(0, 120) : undefined)
  const when = x.DateTimeOriginal ?? x.CreateDate
  const out: Record<string, unknown> = {
    size,
    camera: [str(x.Make), str(x.Model)].filter(Boolean).join(' ') || undefined,
    lens: str(x.LensModel),
    taken: when instanceof Date && !isNaN(+when) ? when.toISOString() : undefined,
    width: num(x.ExifImageWidth) ?? num(x.ImageWidth), height: num(x.ExifImageHeight) ?? num(x.ImageHeight),
    exposure: num(x.ExposureTime), aperture: num(x.FNumber), iso: num(x.ISO), focal: num(x.FocalLength),
  }
  const lat = num(x.latitude), lon = num(x.longitude)
  if (lat !== undefined && lon !== undefined) out.gps = { lat: Math.round(lat * 1e5) / 1e5, lon: Math.round(lon * 1e5) / 1e5 }
  for (const k of Object.keys(out)) if (out[k] === undefined) delete out[k]
  return out
}
