// =============================================================================
//  HyperProx — editing a node's authorized_keys safely
//
//  On Proxmox /root/.ssh/authorized_keys is a link into the cluster filesystem: one bad write is cluster-wide and has no undo.
//  So the script that changes it (remove the scheduler's key line, or make sure one exact line is there) never replaces the
//  file, copies it aside first, and writes only after proving the new content has exactly the line count it should:
//  old − matching lines (+1 for the line being ensured). It refuses an empty key body, an unreadable file, a failed grep (only exit 0/1 count),
//  and any change that would leave a non-empty file empty. The line count is re-checked just before the write, and a failed write, or one that reads back wrong, is restored from the backup. Installing never rewrites the file: an absent key is appended.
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
    '[ -n "$B" ] || { echo hp-empty-body; exit 9; }',   // an empty body matches every line
    // The line being ensured must be non-blank and must itself hold the key body: an empty or wrong line would "install" nothing.
    o.line === null ? ':' : '[ -n "$L" ] && case "$L" in *"$B"*) true ;; *) false ;; esac || { echo hp-empty-key-line; exit 12; }',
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
    'bkf="$BK/authorized_keys.$(date +%s)"; mkdir -p "$BK" && cp -p "$F" "$bkf" || { echo hp-backup-failed; exit 5; }',
    't=$(mktemp) || exit 6',
    'grep -vF -- "$B" "$F" > "$t"; [ $? -le 1 ] || { rm -f "$t"; echo hp-grep-failed; exit 4; }',
    o.line === null ? ':' : 'printf "%s\\n" "$L" >> "$t"',
    'new=$(grep -c "" "$t"); [ $? -le 1 ] || { rm -f "$t"; echo hp-grep-failed; exit 4; }',
    `want=$((old - n${o.line === null ? '' : ' + 1'}))`,
    '[ "$new" -eq "$want" ] || { rm -f "$t"; echo hp-count-mismatch; exit 7; }',
    '[ "$old" -eq 0 ] || [ "$new" -gt 0 ] || { rm -f "$t"; echo hp-would-empty; exit 8; }',
    // Last check, right before the write: the file must still have the line count the new content was built from.
    'cur=$(grep -c "" "$F"); [ $? -le 1 ] && [ "$cur" -eq "$old" ] || { rm -f "$t"; echo hp-changed-underneath; exit 10; }',
    // A failed or short write is put back from the backup copy made above.
    'if cat "$t" > "$F"; then',
    // Read it back: the file must hold exactly the line count that was built, and (installing) the new line. Anything else is put back from the backup.
    '  chk=$(grep -c "" "$F"); g=$?; ok=0; [ "$g" -le 1 ] && [ "$chk" -eq "$new" ] && ok=1',
    o.line === null ? '' : '  [ "$ok" -eq 1 ] && { grep -qxF -- "$L" "$F" || ok=0; }',
    '  if [ "$ok" -eq 1 ]; then rm -f "$t"; echo hp-rewritten; else cat "$bkf" > "$F"; rm -f "$t"; echo hp-verify-failed-restored; exit 13; fi',
    'else cat "$bkf" > "$F"; rm -f "$t"; echo hp-write-failed-restored; exit 11; fi',
  ].join('\n')
}
