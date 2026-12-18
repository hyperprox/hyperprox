'use client'
// The file panel on the right of the Deck's terminals: hpx-open shows a file here, beside the shell, without covering
// it. Resizable from its left edge, closable, with Download in its bar and a back arrow and history for earlier files.

import { useEffect, useRef } from 'react'
import { FileViewer } from '@/components/terminal/FileViewer'
import { clampDock, stepDock, type DockState } from '@/lib/deck/dock'

export function FileDock({ dock, width, onWidth, onChange, onClose }: {
  dock: DockState; width: number; onWidth: (w: number) => void; onChange: (d: DockState) => void; onClose: () => void
}) {
  const item = dock.items[dock.index]
  const drag = useRef<{ x: number; w: number } | null>(null)
  useEffect(() => {
    const move = (e: PointerEvent) => { if (drag.current) onWidth(clampDock(drag.current.w + (drag.current.x - e.clientX), window.innerWidth)) }
    const up = () => { drag.current = null; document.body.style.cursor = '' }
    window.addEventListener('pointermove', move); window.addEventListener('pointerup', up)
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up) }
  }, [onWidth])
  if (!item) return null
  const lead = (
    <div className="flex flex-shrink-0 items-center gap-1">
      <button className="flex h-6 w-6 items-center justify-center rounded border disabled:opacity-30" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }}
        onClick={() => onChange(stepDock(dock, dock.index - 1))} disabled={dock.index === 0} aria-label="The file shown before" title="Back">
        <svg width="10" height="10" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2}><path d="M10 3L5 8l5 5" strokeLinecap="round" strokeLinejoin="round" /></svg>
      </button>
      {dock.items.length > 1 && (
        <select aria-label="Files shown in this panel" value={dock.index} onChange={e => onChange(stepDock(dock, Number(e.target.value)))}
          className="max-w-[7rem] rounded border bg-transparent px-1 py-0.5 font-mono text-[11px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-dim)' }}>
          {dock.items.map((x, i) => <option key={`${x.hostId}:${x.path}`} value={i} style={{ background: 'var(--surface)' }}>{x.name} · {x.hostName}</option>)}
        </select>
      )}
    </div>
  )
  return (
    <aside aria-label="File panel" className="relative hidden flex-shrink-0 border-l md:flex" style={{ width, borderColor: 'var(--border-strong)', background: 'var(--ground)' }}>
      <div role="separator" aria-orientation="vertical" aria-label="Resize the file panel" tabIndex={0}
        className="absolute inset-y-0 -left-1 z-10 w-2 cursor-col-resize"
        onPointerDown={e => { drag.current = { x: e.clientX, w: width }; document.body.style.cursor = 'col-resize'; e.preventDefault() }}
        onKeyDown={e => { if (e.key === 'ArrowLeft') onWidth(clampDock(width + 32, window.innerWidth)); if (e.key === 'ArrowRight') onWidth(clampDock(width - 32, window.innerWidth)) }} />
      <FileViewer docked lead={lead} key={`${item.hostId}:${item.path}`} target={{ hostId: item.hostId, path: item.path, name: item.name, size: item.size }} viewMaxMB={item.maxMB} onClose={onClose} />
    </aside>
  )
}
