// A check that looked at nothing finds nothing, and that must not pass for clean code.

const FEW = 20   // a list this short may well be cleaned up in one go

/** Why a check's answer cannot be believed, or null. `files` and `expected`: how many files it read, and how many there are. */
export function tooFew({ kind, found, recorded, files, expected, manyFixed = false }) {
  if (expected !== undefined && (!files || files < expected / 2)) return `${kind} read ${files ?? 0} files and there are ${expected}, so its answer proves nothing.`
  if (!manyFixed && recorded >= FEW && found < recorded / 2) return `${kind} found ${found} problems and the baseline has ${recorded}. Either the check did not work, or a great many were fixed: then run \`pnpm quality:shrink --many-fixed\` and commit the result.`
  return null
}
