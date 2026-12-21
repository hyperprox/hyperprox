'use client'

// Terminal appearance: font, size, colours, cursor and the PuTTY mouse habits. Every change applies to the open
// terminals at once and is remembered in this browser; there is no Save button.

import { useRef, useState } from 'react'
import { PopPanel } from '@/components/Popover'
import { styles } from '@/components/visual/kit'
import { FONTS, THEMES, SIZE_MIN, SIZE_MAX, clampSize, DEFAULT_APPEARANCE, type Appearance, type FontId, type ThemeId } from '@/lib/deck/appearance'

const ACCENT = 'var(--accent)'
const label = 'mb-1.5 block font-display text-[12px] font-semibold uppercase'

function Seg<T extends string>({ value, options, onChange, name }: { value: T; options: Array<[T, string]>; onChange: (v: T) => void; name: string }) {
  return (
    <div role="radiogroup" aria-label={name} className="flex overflow-hidden rounded border" style={{ borderColor: 'var(--border-strong)' }}>
      {options.map(([v, text]) => (
        <button key={v} role="radio" aria-checked={value === v} onClick={() => onChange(v)}
          className="flex-1 px-2 py-1.5 text-[12.5px] transition-colors hover:bg-hover"
          style={value === v ? { background: 'color-mix(in srgb, var(--accent) 12%, transparent)', color: ACCENT } : { color: 'var(--text-soft)' }}>{text}</button>
      ))}
    </div>
  )
}

export function AppearanceMenu({ value, onChange }: { value: Appearance; onChange: (patch: Partial<Appearance>) => void }) {
  const [open, setOpen] = useState(false)
  const btn = useRef<HTMLButtonElement>(null)
  const same = JSON.stringify(value) === JSON.stringify(DEFAULT_APPEARANCE)
  return (
    <div className="relative">
      <button ref={btn} onClick={() => setOpen(v => !v)} aria-haspopup="dialog" aria-expanded={open} title="Font, size, colours and mouse" className={styles.btn}>
        <span className="font-mono">Aa</span><span className="sr-only"> Appearance</span>
      </button>
      {open && (
        <PopPanel anchor={btn} onClose={() => setOpen(false)} role="dialog" label="Terminal appearance" className="w-[320px] max-w-[92vw] rounded border p-3 shadow-2xl"
          style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)' }}>
          <span className={label} style={{ color: 'var(--text-muted)', letterSpacing: '.14em' }}>Colours</span>
          <div className="mb-3 grid grid-cols-5 gap-1.5" role="radiogroup" aria-label="Colour theme">
            {(Object.entries(THEMES) as Array<[ThemeId, typeof THEMES[ThemeId]]>).map(([id, t]) => (
              <button key={id} role="radio" aria-checked={value.theme === id} onClick={() => onChange({ theme: id })} title={t.label}
                className="rounded border p-1 text-left transition-colors"
                style={{ borderColor: value.theme === id ? ACCENT : 'var(--border-strong)', background: t.background }}>
                <span className="block font-mono text-[10px] leading-tight" style={{ color: t.foreground }}>ls</span>
                <span className="mt-0.5 flex gap-px">{[1, 2, 3, 4].map(i => <i key={i} className="h-1 flex-1" style={{ background: t.ansi[i] }} />)}</span>
                <span className="sr-only">{t.label}</span>
              </button>
            ))}
          </div>
          <p className="-mt-2 mb-3 font-mono text-[11px]" style={{ color: 'var(--text-dimmer)' }}>{THEMES[value.theme].label}</p>

          <span className={label} style={{ color: 'var(--text-muted)', letterSpacing: '.14em' }}>Font</span>
          <select value={value.font} onChange={e => onChange({ font: e.target.value as FontId })} aria-label="Font"
            className="mb-3 w-full rounded border bg-transparent px-2 py-1.5 text-[13px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>
            {(Object.entries(FONTS) as Array<[FontId, { label: string }]>).map(([id, f]) => <option key={id} value={id} style={{ background: 'var(--surface)' }}>{f.label}</option>)}
          </select>

          <span className={label} style={{ color: 'var(--text-muted)', letterSpacing: '.14em' }}>Size · {value.size} px</span>
          <div className="mb-3 flex items-center gap-2">
            <button onClick={() => onChange({ size: clampSize(value.size - 1) })} disabled={value.size <= SIZE_MIN} aria-label="Smaller" className={styles.btn}>−</button>
            <input type="range" min={SIZE_MIN} max={SIZE_MAX} value={value.size} onChange={e => onChange({ size: clampSize(Number(e.target.value)) })} aria-label="Font size" className="min-w-0 flex-1 accent-[var(--accent)]" />
            <button onClick={() => onChange({ size: clampSize(value.size + 1) })} disabled={value.size >= SIZE_MAX} aria-label="Larger" className={styles.btn}>+</button>
          </div>
          <p className="-mt-2 mb-3 text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>Ctrl and the mouse wheel, or Ctrl + and −, change it too.</p>

          <span className={label} style={{ color: 'var(--text-muted)', letterSpacing: '.14em' }}>Cursor</span>
          <div className="mb-3"><Seg name="Cursor" value={value.cursor} onChange={cursor => onChange({ cursor })} options={[['bar', 'Bar'], ['block', 'Block'], ['underline', 'Underline']]} /></div>

          <span className={label} style={{ color: 'var(--text-muted)', letterSpacing: '.14em' }}>Copy and paste</span>
          <label className="mb-2 flex cursor-pointer items-start gap-2 text-[13px]" style={{ color: 'var(--text)' }}>
            <input type="checkbox" checked={value.copyOnSelect} onChange={e => onChange({ copyOnSelect: e.target.checked })} className="mt-0.5 accent-[var(--accent)]" />
            <span>Copy text as soon as it is selected<span className="block text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>As PuTTY does.</span></span>
          </label>
          <label className="mb-2 flex cursor-pointer items-start gap-2 text-[13px]" style={{ color: 'var(--text)' }}>
            <input type="checkbox" checked={value.osc52} onChange={e => onChange({ osc52: e.target.checked })} className="mt-0.5 accent-[var(--accent)]" />
            <span>Let programs on the host copy to my clipboard<span className="block text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>vim, tmux and others, with OSC 52. Off until you turn it on. They can only copy to it, never read it, and what they copy is cleaned of control characters.</span></span>
          </label>
          <div className="mb-1"><Seg name="Right click" value={value.rightClick} onChange={rightClick => onChange({ rightClick })} options={[['menu', 'Right click: menu'], ['paste', 'Right click: paste']]} /></div>
          <p className="mb-1 text-[11.5px]" style={{ color: 'var(--text-dimmer)' }}>Ctrl-Shift-C and Ctrl-Shift-V (Cmd-C and Cmd-V on a Mac) always copy and paste; Ctrl-C copies while text is selected. In tmux, hold Shift (Option on a Mac) while dragging to select and copy. Shift-PageUp and Shift-PageDown scroll back.</p>

          <div className="mt-3 flex justify-end border-t pt-2" style={{ borderColor: 'var(--border)' }}>
            <button onClick={() => onChange({ ...DEFAULT_APPEARANCE })} disabled={same} className={styles.btn}>Reset to defaults</button>
          </div>
        </PopPanel>
      )}
    </div>
  )
}
