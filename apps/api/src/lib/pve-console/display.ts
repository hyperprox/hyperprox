// =============================================================================
//  Whether a Proxmox guest has a screen to show in the Deck's Desktop panel.
//
//  A container has none: its Proxmox "console" is a text terminal, which the Deck already opens as the terminal. A VM
//  whose display is turned off (vga: none) or sent to a serial port (vga: serial0..3) has none either. Any other VM
//  has a graphical console (noVNC), even a headless one showing a login prompt.
// =============================================================================

export interface GuestDisplay {
  desktop: boolean
  /** Why there is no desktop, in one line; absent when there is one. */
  reason?: 'container' | 'no-display' | 'serial'
}

/** `vga` is the VM's config value as Proxmox stores it (e.g. "std", "qxl,memory=32", "serial0", "none"); null when unset. */
export function guestDisplay(kind: 'lxc' | 'qemu', vga: string | null | undefined): GuestDisplay {
  if (kind === 'lxc') return { desktop: false, reason: 'container' }
  const type = String(vga ?? '').split(',')[0].trim().toLowerCase()
  if (type === 'none') return { desktop: false, reason: 'no-display' }
  if (/^serial[0-3]$/.test(type)) return { desktop: false, reason: 'serial' }
  return { desktop: true }
}

export const DISPLAY_TEXT: Record<NonNullable<GuestDisplay['reason']>, string> = {
  container:    'A container has no desktop — open its terminal.',
  'no-display': 'This VM has no display (vga: none) — open its terminal.',
  serial:       'This VM shows its screen on a serial port, not a desktop — open its terminal.',
}
