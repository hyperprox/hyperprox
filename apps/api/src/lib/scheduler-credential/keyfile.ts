// =============================================================================
//  HyperProx — editing a node's authorized_keys safely
//
//  On Proxmox /root/.ssh/authorized_keys is a link into the cluster filesystem: one bad write is cluster-wide and has no undo.
//  So the script that changes it (remove the scheduler's key line, or make sure one exact line is there) never replaces the
//  file, copies it aside first, and writes only after proving the new content has exactly the line count it should:
//  old − matching lines (+1 for the line being ensured). It refuses an unreadable file, a failed grep (only exit 0/1 count),
//  and any change that would leave a non-empty file empty. Installing never rewrites the file: an absent key is appended.
// =============================================================================

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

export const KEYFILE = '/root/.ssh/authorized_keys'
export const KEYFILE_BACKUPS = '/var/lib/hyperprox-gate-backups'

/** `line` null: remove every line holding `body`. A line: make exactly that one line the only one holding `body`. */
export function keyFileScript(o: { body: string; line: string | null; file?: string; backups?: string }): string {
  const file = o.file ?? KEYFILE, bk = o.backups ?? KEYFILE_BACKUPS
  return [
    'set -u',
    `F=${q(file)}; B=${q(o.body)}; L=${q(o.line ?? '')}; BK=${q(bk)}`,
    '[ -r "$F" ] || { echo hp-keyfile-unreadable; exit 3; }',
    'old=$(grep -c "" "$F"); [ $? -le 1 ] || { echo hp-grep-failed; exit 4; }',
    'n=$(grep -cF -- "$B" "$F"); [ $? -le 1 ] || { echo hp-grep-failed; exit 4; }',
    o.line === null
      ? '[ "$n" -gt 0 ] || { echo hp-nothing-to-do; exit 0; }'
      : [
        'if [ "$n" -eq 0 ]; then',
        '  [ -z "$(tail -c1 "$F")" ] || echo >> "$F"',   // a missing final newline would glue the new line onto the last one
        '  printf "%s\\n" "$L" >> "$F"; echo hp-appended; exit 0',
        'fi',
        'if [ "$n" -eq 1 ] && grep -qxF -- "$L" "$F"; then echo hp-nothing-to-do; exit 0; fi',
      ].join('\n'),
    'mkdir -p "$BK" && cp -p "$F" "$BK/authorized_keys.$(date +%s)" || { echo hp-backup-failed; exit 5; }',
    't=$(mktemp) || exit 6',
    'grep -vF -- "$B" "$F" > "$t"; [ $? -le 1 ] || { rm -f "$t"; echo hp-grep-failed; exit 4; }',
    o.line === null ? ':' : 'printf "%s\\n" "$L" >> "$t"',
    'new=$(grep -c "" "$t"); [ $? -le 1 ] || { rm -f "$t"; echo hp-grep-failed; exit 4; }',
    `want=$((old - n${o.line === null ? '' : ' + 1'}))`,
    '[ "$new" -eq "$want" ] || { rm -f "$t"; echo hp-count-mismatch; exit 7; }',
    '[ "$old" -eq 0 ] || [ "$new" -gt 0 ] || { rm -f "$t"; echo hp-would-empty; exit 8; }',
    'cat "$t" > "$F" && rm -f "$t" && echo hp-rewritten',
  ].join('\n')
}
