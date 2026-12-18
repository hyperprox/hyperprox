// =============================================================================
//  MeshCentral — what the person at the screen sees when HyperProx opens a desktop.
//
//  The owner's default: nothing. Taking a screen is invisible, with no prompt and no "someone is connected" notice.
//  A device can turn on either or both, using MeshCentral's own user-consent flags on that device (changedevice
//  with `consent`), so the agent itself asks or shows the notice and HyperProx never has to be trusted to:
//    ask      0x08  desktop prompt: the agent asks the person to allow the session first
//    notice   0x01  desktop notify, and 0x40 the privacy bar (a "being viewed" bar on Windows)
//  Only the desktop bits are changed; terminal and files flags on the device are kept as they are. The device
//  group's and the server's own flags add to the device's, and HyperProx cannot turn those off: they are shown.
// =============================================================================

export const CONSENT = { DESKTOP_NOTIFY: 0x01, DESKTOP_PROMPT: 0x08, DESKTOP_PRIVACYBAR: 0x40 } as const
const NOTICE = CONSENT.DESKTOP_NOTIFY | CONSENT.DESKTOP_PRIVACYBAR
const DESKTOP = NOTICE | CONSENT.DESKTOP_PROMPT

export interface DesktopPrivacy { ask: boolean; notice: boolean }

export function privacyOf(flags: number): DesktopPrivacy {
  const f = Number.isInteger(flags) ? flags : 0
  return { ask: (f & CONSENT.DESKTOP_PROMPT) !== 0, notice: (f & NOTICE) !== 0 }
}

/** `flags` with the desktop bits set for `p`, every other bit unchanged. */
export function withPrivacy(flags: number, p: DesktopPrivacy): number {
  let f = (Number.isInteger(flags) && flags > 0 ? flags : 0) & ~DESKTOP
  if (p.ask) f |= CONSENT.DESKTOP_PROMPT
  if (p.notice) f |= NOTICE
  return f
}

/** A device's setting and what its group adds on top, in the page's words. */
export function devicePrivacy(deviceFlags: number, groupFlags: number): DesktopPrivacy & { group: DesktopPrivacy } {
  return { ...privacyOf(deviceFlags), group: privacyOf(groupFlags) }
}

/** MeshCentral's refusal of changedevice, in words a person can act on. */
export function privacyRefusalText(result: string): string {
  return /denied/i.test(result)
    ? 'MeshCentral refused: the login HyperProx uses needs the "Manage devices" right on this machine\'s device group to change this. Grant it in MeshCentral (the device group, then Permissions), then try again.'
    : `MeshCentral refused the change (${result}).`
}
