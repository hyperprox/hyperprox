'use client'

// A restore over a guest that Proxmox never answered: HyperProx looks for it for an hour, and a person may end that.
// Both restore pages show this (components/backups/Runs.tsx, components/plugins/pbs/PbsBackups.tsx).

import { useState } from 'react'
import { apiJson } from '@/lib/api'
import { IN_PAGE } from '@/lib/confirm-bus'
import { GhostButton, Notice } from '@/components/vault/ui'
import { ErrorLine, useBusy } from './ui'

export function StopLooking({ path }: { path: string }) {
  const b = useBusy(), [said, setSaid] = useState('')
  const stop = async () => {
    const r = await b.run(async () => {
      const x = await apiJson<{ data: { words: string } }>(path, 'POST', {}, IN_PAGE), cancelled = x.code === 'cancelled' || x.status === 499
      return { ok: x.ok, data: x.body?.data, error: cancelled ? undefined : x.error, cancelled }
    })
    if (r.ok && r.data) setSaid(r.data.words)
  }
  return (
    <div className="flex flex-col items-start gap-2">
      <Notice kind="warn">Proxmox has not answered the request for this restore, so HyperProx is looking for it, for an hour, or longer while the server does not answer. Until then it does not start, change or update the guest, and it does not restart any server. Stop looking only when you have looked in Proxmox yourself. It stops nothing there: the restore may still begin, and it deletes the guest&apos;s disks.</Notice>
      {said ? <b role="status">{said}</b> : <GhostButton disabled={b.busy} onClick={stop}>Stop looking</GhostButton>}
      <ErrorLine error={b.error} />
    </div>
  )
}
