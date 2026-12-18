// The Deck's text editor (hpx edit, Files > Edit): the pure parts — which language a file name gets, a line diff for
// "Show diff", and the words for a refused open. The page that uses them is components/terminal/FileEditor.tsx.

export type EditLang =
  | 'javascript' | 'typescript' | 'jsx' | 'tsx' | 'json' | 'python' | 'markdown' | 'yaml' | 'html' | 'css' | 'xml' | 'sql'
  | 'shell' | 'nginx' | 'toml' | 'dockerfile' | 'properties' | 'powershell' | null

const BY_EXT: Record<string, EditLang> = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', ts: 'typescript', mts: 'typescript', cts: 'typescript', jsx: 'jsx', tsx: 'tsx',
  json: 'json', jsonc: 'json', py: 'python', md: 'markdown', markdown: 'markdown', yaml: 'yaml', yml: 'yaml',
  html: 'html', htm: 'html', css: 'css', xml: 'xml', svg: 'xml', sql: 'sql',
  sh: 'shell', bash: 'shell', zsh: 'shell', env: 'properties', toml: 'toml', ini: 'properties', conf: 'properties', nginx: 'nginx', cfg: 'properties', properties: 'properties',
  ps1: 'powershell', service: 'properties', timer: 'properties', socket: 'properties',
}
const BY_NAME: Record<string, EditLang> = {
  dockerfile: 'dockerfile', '.bashrc': 'shell', '.profile': 'shell', '.bash_profile': 'shell', '.zshrc': 'shell', 'nginx.conf': 'nginx',
  '.env': 'properties', crontab: 'shell', fstab: 'properties', 'sshd_config': 'properties', 'ssh_config': 'properties',
}

/** The highlighting for a file, from its name (extension, or well-known names like Dockerfile). null: plain text. */
export function editLanguage(name: string): EditLang {
  const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase()
  if (BY_NAME[base] !== undefined) return BY_NAME[base]
  const dot = base.lastIndexOf('.')
  return dot >= 0 ? BY_EXT[base.slice(dot + 1)] ?? null : null
}

export interface DiffLine { t: ' ' | '+' | '-'; s: string }

/**
 * A line diff of two texts (theirs = what is on the server now, mine = what is in the editor): `-` only in theirs,
 * `+` only in mine. Longest common subsequence on lines; past a size where that would be slow it falls back to
 * trimming the common head and tail and showing the middle as replaced.
 */
export function lineDiff(theirs: string, mine: string, cap = 4_000_000): DiffLine[] {
  const a = theirs.split('\n'), b = mine.split('\n')
  let head = 0
  while (head < a.length && head < b.length && a[head] === b[head]) head++
  let tail = 0
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++
  const am = a.slice(head, a.length - tail), bm = b.slice(head, b.length - tail)
  const out: DiffLine[] = a.slice(0, head).map(s => ({ t: ' ' as const, s }))
  if (am.length * bm.length > cap) {
    for (const s of am) out.push({ t: '-', s })
    for (const s of bm) out.push({ t: '+', s })
  } else {
    const w = bm.length + 1
    const L = new Uint32Array((am.length + 1) * w)
    for (let i = am.length - 1; i >= 0; i--) for (let j = bm.length - 1; j >= 0; j--)
      L[i * w + j] = am[i] === bm[j] ? L[(i + 1) * w + j + 1] + 1 : Math.max(L[(i + 1) * w + j], L[i * w + j + 1])
    let i = 0, j = 0
    while (i < am.length && j < bm.length) {
      if (am[i] === bm[j]) { out.push({ t: ' ', s: am[i] }); i++; j++ }
      else if (L[(i + 1) * w + j] >= L[i * w + j + 1]) out.push({ t: '-', s: am[i++] })
      else out.push({ t: '+', s: bm[j++] })
    }
    while (i < am.length) out.push({ t: '-', s: am[i++] })
    while (j < bm.length) out.push({ t: '+', s: bm[j++] })
  }
  for (const s of a.slice(a.length - tail)) out.push({ t: ' ', s })
  return out
}

/** How many lines differ: for "N lines differ" in the conflict dialog. */
export const changedLines = (d: DiffLine[]): number => d.filter(x => x.t !== ' ').length

/** Only the changed lines and 2 lines of context around each, with `…` between far-apart groups. */
export function diffWithContext(d: DiffLine[], context = 2): Array<DiffLine | { t: '…' }> {
  const keep = new Set<number>()
  d.forEach((x, i) => { if (x.t !== ' ') for (let k = Math.max(0, i - context); k <= Math.min(d.length - 1, i + context); k++) keep.add(k) })
  const out: Array<DiffLine | { t: '…' }> = []
  let gap = false
  d.forEach((x, i) => { if (keep.has(i)) { out.push(x); gap = false } else if (!gap) { out.push({ t: '…' }); gap = true } })
  return out
}

/** What the open call returns (see apps/api/src/lib/deck-file-edit.ts). */
export interface EditLoaded {
  path: string; text: string; encoding: string; eol: 'lf' | 'crlf'; bom: boolean; mode: number; uid: number; gid: number
  base: { size: number; mtime: number; hash: string }
  /** Names the server's record of where this open led; sent back with every save. */
  editToken: string
}

/** The words for the badge in the editor's bar: the file's encoding and line endings, as they will be saved. */
export const formatBadge = (l: Pick<EditLoaded, 'encoding' | 'eol' | 'bom'>): string =>
  `${l.encoding === 'utf-8' ? 'UTF-8' : l.encoding}${l.bom ? ' BOM' : ''} · ${l.eol === 'crlf' ? 'CRLF' : 'LF'}`
