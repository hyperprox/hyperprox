# The Deck and PuTTY: settings parity

This table lists PuTTY's settings, grouped by its configuration tree, and what the Deck does for each one.
The Deck runs in a browser: xterm.js draws the terminal, and the HyperProx server holds the SSH
connection. That decides what can be built.

**Status:**

- **have**: works today.
- **building**: planned for phase 5b. Each will be a per-host setting in the host's details or in
  Appearance.
- **n/a**: not possible in a browser, or done another way. The reason is given in the row.

## Session and connection

| PuTTY setting | Status | Notes |
|---|---|---|
| Host, port, user | have | Per-host settings. Addresses come from Proxmox or the hand-added host, never from the browser. |
| Saved sessions | have | Session tree, favourites, folders, tags. Import from a PuTTY `.reg` or Solar-PuTTY `.dat` / `.json` export (admins; no passwords). |
| Keepalives (seconds between) | building | The server sends SSH keepalives. Per-host interval. |
| TCP_NODELAY (Nagle off) | building | Set on the server's socket. Per host, default on. |
| IPv4 / IPv6 preference | building | The server resolves the address. Per-host preference. |
| Proxy (SOCKS/HTTP/telnet) | n/a | The HyperProx server makes the connection. Its network is the path, and a jump host (have) covers the common case. |
| Telnet, rlogin, serial, raw | n/a | SSH only. A browser has no serial port the server could use. |
| Close window on exit | have | The pane shows the session ended and offers Reconnect. |

## SSH

| PuTTY setting | Status | Notes |
|---|---|---|
| Cipher preference order | building | Per-host order passed to the SSH library (ssh2) `algorithms.cipher`. |
| Key exchange preference | building | `algorithms.kex`. |
| Host key algorithm preference | building | `algorithms.serverHostKey`. |
| Compression | building | Per-host on/off (`compress`). |
| Private key file | have | Logins are kept in the HyperProx vault. `.ppk` import (v2 and v3, encrypted or not) converts to OpenSSH and saves it as a host's login. |
| Agent forwarding | n/a | There is no agent in the browser. The vault holds the key, and forwarding it to the host would expose it. |
| X11 / port forwarding | n/a | A browser cannot listen on local ports. Remote access (WireGuard) covers reaching services. |
| Jump host | have | One hop, per host. |
| Rekey limits, GSSAPI, bug workarounds | n/a | ssh2 defaults. No user-facing need found. |

## Terminal

| PuTTY setting | Status | Notes |
|---|---|---|
| Auto wrap mode | building | xterm.js `DECAWM` default per host (`windowOptions`/initial mode). |
| DEC origin mode | building | Initial `DECOM` per host. |
| Implicit CR in every LF | building | xterm.js `convertEol`. |
| Implicit LF in every CR | building | Done on the output stream in the pane. |
| Bell: none / visual / sound | building | xterm.js `onBell`. Visual flashes the pane border, sound plays a short tone. Per host. |
| Bell overload (rate limit) | building | Bells beyond a rate are ignored. |
| Local echo | building | Off / on / auto. Echo is drawn in the pane. Auto follows the remote's line mode as PuTTY guesses it. |
| Local line editing | building | Off / on / auto. A line is buffered in the pane and sent on Enter. |
| Answerback | building | The ENQ response string, per host. |
| Remote printing | n/a | Passthrough printing needs a local printer port. Use Print in the file viewer. |

## Keyboard

| PuTTY setting | Status | Notes |
|---|---|---|
| Backspace sends ^H or ^? | building | Keystroke translation in the pane. Default ^?. |
| Home/End: standard or rxvt | building | Translation. |
| Function keys: ESC[n~, Linux, Xterm R6, VT400, VT100+, SCO | building | A translation table per mode. |
| Initial cursor keys: normal / application | building | The initial DECCKM. The remote can still switch it. |
| Initial keypad: normal / application / NetHack | building | The initial DECKPAM. NetHack maps the keypad to hjklyubn. |
| AltGr acts as Compose, Ctrl-Alt different from AltGr | n/a | The browser owns these keys, and they differ by OS and layout. |

## Window

| PuTTY setting | Status | Notes |
|---|---|---|
| Columns and rows | have | They follow the pane size. |
| Scrollback lines | building | xterm.js `scrollback`, per host (default 5,000). |
| Reset scrollback on keypress / display activity | building | `scrollOnUserInput`, plus scroll on output. |
| Cursor: block / underline / vertical line, blink | building | `cursorStyle`, `cursorBlink`. Appearance per host. |
| Font and size | have | Appearance menu (Aa). |
| Window title from the remote | have | The pane header shows the host; the remote-set title is building. |
| Full screen on Alt-Enter | n/a | The browser's own full screen (F11). |

## Appearance and Translation

| PuTTY setting | Status | Notes |
|---|---|---|
| Remote character set | have | UTF-8, ISO-8859-1 to -16 (no -12), KOI8-U, KOI8-R, HP-ROMAN8, DEC-MCS, Win1250 to Win1258, CP437, CP850, CP866. Decoded and encoded on the server. |
| VSCII | building | Not offered yet: a verified table is needed before it is shipped. |
| Line drawing (Unicode / font / poor man's) | building | Unicode is what xterm.js draws. "Poor man's" maps line drawing to `+-|`. |
| Treat CJK ambiguous width as wide | building | The xterm.js Unicode width provider, per host. |
| Bold as colour / font / both | building | `drawBoldTextInBrightColors`, `fontWeightBold`. |

## Selection

| PuTTY setting | Status | Notes |
|---|---|---|
| Characters that make up a word | building | xterm.js `wordSeparator`, per host. |
| Bracketed paste | have | xterm.js honours the remote's mode. |
| Paste to clipboard in RTF | n/a | The browser clipboard API writes plain text. |
| Right-click pastes | building | Option: right-click pastes, the way PuTTY's default does. |

## Colours

| PuTTY setting | Status | Notes |
|---|---|---|
| The 16 ANSI colours, foreground, background, cursor | have (themes) / building (edit) | Themes today. Editing each colour is building. |
| Allow 256 and true colour | have | xterm.js. |
| Use system colours | n/a | Themes follow light or dark mode instead. |

## Files (beyond PuTTY: the WinSCP side)

| What people reach for | Status | Notes |
|---|---|---|
| Edit a remote text file | have | `hpx edit FILE` on the host, right-click **Edit** in Files, or the **Edit** button in the viewer. The editor (CodeMirror 6, bundled) opens in the right-hand panel: highlighting by file name, line numbers, search. **Ctrl/Cmd+S** saves over SFTP: a temp file beside the original, then a rename, so the file is never half-written; mode, owner, line endings (CRLF or LF) and character set are kept. A dot marks unsaved changes and closing asks first. A file that changed on the server since it was opened gets **Reload / Show diff / Overwrite**. Text only, up to 5 MB. `hpx edit` never saves anything by itself; only the Save click does, and each save is audited with host and path. Works on your own hosts and on hosts of a connected remote cluster. |
| Edit with an external editor | n/a | The file lives on the host, not this computer. The editor is in the panel instead. |

## Phones

The Deck has no terminal on phones: a host card hands off to an SSH app (JuiceSSH, Termius, any `ssh://`
app). PuTTY has no phone version, so nothing here applies.
