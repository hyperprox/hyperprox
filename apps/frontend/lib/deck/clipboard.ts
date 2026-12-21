// The Deck terminal's clipboard: copy to the computer's clipboard, read it back for a paste, and decide which keys mean
// copy or paste. Everything takes the window the terminal is drawn in, so a terminal shown in a pop-out or full-screen
// window uses that window's clipboard and document, not the opener's.
//
// navigator.clipboard exists only on https (and localhost). On plain http the copy falls back to a hidden textarea and
// document.execCommand('copy'), which browsers still allow from a click or a key press.

/**
 * Text made safe to paste into a terminal. Bracketed paste wraps a paste in ESC[200~ ... ESC[201~ so the shell
 * takes it as text, not commands; a payload carrying its own ESC[201~ would end that early and run the rest as typed
 * keys. So the markers are removed, and with them every other C0 control character (except tab, newline and
 * carriage return), DEL and the C1 controls (U+0080 to U+009F, which include the 8-bit CSI). What is left cannot end
 * the paste or reach the terminal as a key.
 */
export function sanitizePaste(text: string): string {
  return text
    .replace(/\x1b\[20[01]~/g, '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g, '')
}

/** The longest text a program on the host may put on the clipboard with OSC 52 (1 MiB). */
export const OSC52_MAX = 1024 * 1024

/** Put text on the clipboard of `win`. True when it landed. Call it from the person's click or key press. */
export async function copyText(text: string, win: Window): Promise<boolean> {
  if (!text) return false
  let clip: Clipboard | undefined
  try { clip = win.navigator?.clipboard } catch { clip = undefined }
  if (clip && typeof clip.writeText === 'function') {
    try { await clip.writeText(text); return true } catch { /* refused (no focus, no permission): try the old way */ }
  }
  return legacyCopy(text, win.document)
}

/** Copy through a hidden textarea and execCommand('copy'). Gives the keyboard back to whatever had it. */
export function legacyCopy(text: string, doc: Document): boolean {
  if (!doc?.body || typeof doc.execCommand !== 'function') return false
  const had = doc.activeElement as HTMLElement | null
  const ta = doc.createElement('textarea')
  ta.value = text
  ta.setAttribute('readonly', '')
  ta.setAttribute('aria-hidden', 'true')
  ta.style.position = 'fixed'
  ta.style.top = '0'
  ta.style.left = '-9999px'
  ta.style.opacity = '0'
  doc.body.appendChild(ta)
  let ok = false
  try {
    ta.select()
    ok = doc.execCommand('copy')
  } catch { ok = false }
  ta.remove()
  try { had?.focus?.({ preventScroll: true }) } catch { /* the element went away */ }
  return ok
}

/** The clipboard's text, or null when the browser will not let the page read it (plain http, permission refused). */
export async function readClipboard(win: Window): Promise<string | null> {
  try {
    const clip = win.navigator?.clipboard
    if (!clip || typeof clip.readText !== 'function') return null
    return sanitizePaste(await clip.readText())
  } catch { return null }
}

export interface KeyLike { type: string; key: string; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }

/**
 * What a key press means for the clipboard. 'copy' and 'paste' are taken by the Deck; null goes to the terminal.
 *  - Ctrl-Shift-C and Cmd-C copy. Plain Ctrl-C copies only while text is selected; with nothing selected it is the
 *    interrupt (SIGINT) it always was.
 *  - Ctrl-Shift-V and Cmd-V paste.
 */
export function clipboardKey(ev: KeyLike, hasSelection: boolean): 'copy' | 'paste' | null {
  if (ev.type !== 'keydown' || ev.altKey) return null
  const k = ev.key.toLowerCase()
  if (k !== 'c' && k !== 'v') return null
  const cmd = ev.metaKey && !ev.ctrlKey
  const ctrlShift = ev.ctrlKey && ev.shiftKey && !ev.metaKey
  if (k === 'v') return cmd || ctrlShift ? 'paste' : null
  if (cmd || ctrlShift) return 'copy'
  if (ev.ctrlKey && !ev.shiftKey && !ev.metaKey && hasSelection) return 'copy'
  return null
}

/**
 * The clipboard addon's provider for OSC 52 (a program on the host, such as vim or tmux, setting the clipboard).
 * It only ever writes, and only while `allowed()` says so. It never reads: a host asking for the clipboard gets
 * nothing, so nothing on the computer's clipboard can leak to a remote machine.
 */
export function osc52Provider(allowed: () => boolean, write: (text: string) => void) {
  return {
    readText: (_selection: string): string => '',
    writeText: (_selection: string, text: string): void => {
      if (!allowed() || !text || text.length > OSC52_MAX) return
      const clean = sanitizePaste(text)
      if (clean) write(clean)
    },
  }
}

/** The window an element is drawn in, falling back to the page's own. */
export function windowOf(el: Element | null | undefined): Window | undefined {
  return el?.ownerDocument?.defaultView ?? (typeof window === 'undefined' ? undefined : window)
}
