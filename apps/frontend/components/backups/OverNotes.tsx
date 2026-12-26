/** What a restore over a guest loses for good: said on both restore pages before the confirmation. */
export function OverNotes({ container }: { container: boolean }) {
  return (
    <p className="text-sm" style={{ color: 'var(--warn-2)' }}>
      <b>Not kept:</b> its snapshots are deleted, and they are not in the backup made first.
      {container && ' On a backup server, files that a .pxarexclude file in the container lists are in neither backup, so they are lost.'}
    </p>
  )
}
