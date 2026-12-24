// Finds exact copies: the same 15 lines of code in two places. jscpd also finds near copies, but version 5.4.3 misses some
// exact ones inside longer files, so this runs next to it. Comments, blank lines and imports are not counted, and spacing
// does not matter. A copy longer than 15 lines gives one problem for every run of 15 in it, so a longer one is always more.
import { createHash } from 'node:crypto'

export const COPY_LINES = 15
const COPY_CHARS = 200   // fifteen lines of brackets are not a copy
const NOT_CODE = /^(\/\/|\/\*|\*|#(?!\[|!\[)|import\b|use\b|\} from )/
const sha = (s, n) => createHash('sha256').update(s).digest('hex').slice(0, n)

/** @param {{ file: string, text: string }[]} sources */
export function findCopies(sources) {
  const seen = new Map()
  for (const { file, text } of sources) {
    const code = []
    text.split('\n').forEach((raw, i) => {
      const t = raw.replace(/\s+/g, ' ').trim()
      if (t && !NOT_CODE.test(t)) code.push({ t, line: i + 1 })
    })
    for (let i = 0; i + COPY_LINES <= code.length; i++) {
      const part = code.slice(i, i + COPY_LINES), run = part.map(c => c.t).join('\n')
      if (run.length < COPY_CHARS) continue
      const fp = sha(run, 12)
      if (!seen.has(fp)) seen.set(fp, [])
      seen.get(fp).push({ rule: 'copied-block', file, line: part[0].line, end: part.at(-1).line, fp, text: part.map(c => sha(c.t, 4)).join(' ') })
    }
  }
  const found = []
  for (const at of seen.values()) if (at.length > 1) for (const x of at) {
    const other = at.find(y => y !== x)
    found.push({ ...x, other: `${other.file}:${other.line}` })
  }
  return found.sort((a, b) => (a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1))
}

/** For showing them: runs that overlap in one file become one block. Expects the order findCopies gives. */
export function joinCopies(found) {
  const out = []
  for (const f of found) {
    const last = out.at(-1)
    if (last?.file === f.file && f.line <= last.end) last.end = Math.max(last.end, f.end)
    else out.push({ ...f })
  }
  return out.map(f => ({ ...f, message: `lines ${f.line} to ${f.end} are the same as at ${f.other}` }))
}
