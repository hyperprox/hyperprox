// The ratchet: compares the problems found now with the recorded ones, and says which are new.
//
// A problem is { rule, file, line, fp, text, size? }. `fp` identifies it by its content, never by its line number or
// path, so moving code does not make it new. A recorded problem can excuse one problem found now, tried in this order:
//   1. the same content in the same file (or the file it was renamed to);
//   2. the same content in any other file (the code was moved);
//   3. an edited version of it: same file, same rule, and text that still looks like the old one.
// A problem with a `size` (a long file) also has to be no bigger than recorded.
// Each recorded problem excuses at most one, so a second copy of an old problem is a new problem.

const words = s => new Set(s.match(/\w+|[^\w\s]/g) ?? [])
export function similar(a, b) {
  if (a === b) return true
  const x = words(a), y = words(b)
  if (!x.size || !y.size) return false
  let same = 0
  for (const w of x) if (y.has(w)) same++
  return (2 * same) / (x.size + y.size) >= 0.6
}

const path = (file, renames) => file.split(' + ').map(f => renames.get(f) ?? f).sort().join(' + ')

/** @returns {{ fresh: object[], matched: Map<object, object>, gone: object[] }} */
export function compare(found, recorded, renames = new Map(), edited = true) {
  const old = recorded.map(e => ({ e, file: path(e.file, renames), used: false }))
  const matched = new Map()
  let left = [...found]
  const fits = (p, e) => p.size === undefined || p.size <= e.size
  const pass = (key, test) => {
    const byKey = new Map()
    for (const o of old) if (!o.used) { const k = key(o.e, o.file); byKey.has(k) ? byKey.get(k).push(o) : byKey.set(k, [o]) }
    left = left.filter(p => {
      const o = byKey.get(key(p, p.file))?.find(o => !o.used && fits(p, o.e) && test(p, o.e))
      if (!o) return true
      o.used = true
      matched.set(p, o.e)
      return false
    })
  }
  pass((p, file) => `${p.rule}\n${file}\n${p.fp}`, () => true)
  pass(p => `${p.rule}\n${p.fp}`, () => true)
  if (edited) pass((p, file) => `${p.rule}\n${file}`, (p, e) => similar(p.text, e.text))
  return { fresh: left, matched, gone: old.filter(o => !o.used).map(o => o.e) }
}

/**
 * The same for duplicated blocks. Editing one copy moves the block's edges or cuts it in two, so what is left of a
 * recorded block (same two files, at least 80% of its lines in the recorded one) is excused, up to the recorded length.
 * `text` holds a short hash per line, `size` the number of lines.
 */
export function compareClones(found, recorded, renames = new Map()) {
  const first = compare(found, recorded, renames, false)
  const budget = first.gone.map(e => ({ e, file: path(e.file, renames), lines: new Set(e.text.split(' ')), room: e.size, used: false }))
  const fresh = first.fresh.filter(p => {
    const mine = p.text.split(' ')
    const b = budget.find(b => b.file === p.file && b.room >= p.size && mine.filter(l => b.lines.has(l)).length >= 0.8 * mine.length)
    if (!b) return true
    b.room -= p.size
    b.used = true
    first.matched.set(p, b.e)
    return false
  })
  return { fresh, matched: first.matched, gone: budget.filter(b => !b.used).map(b => b.e) }
}
