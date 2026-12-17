# Terminal (the Deck)

SSH in the browser to every guest (addresses come from Proxmox) and to hosts you add by hand, such as
a router or a NAS. One shared login can cover every cluster guest that has none of its own (not hand-added
hosts or plug-in devices). Sessions run in tmux on the target, so they survive closing the tab; a host
without tmux gets a plain shell and an offer to install it. The **Sessions** menu opens a host's existing
tmux sessions in their own panes. Installing tmux and listing sessions run only on a host whose key is
already pinned (open it in a pane first).

HyperProx decides where a saved login is sent: the address comes from Proxmox, the address saved with the
login, the hand-added host or the plug-in's settings, never from the browser. Node logins (the root logins
HyperProx keeps for its own node work) are not Terminal logins: no pane can open one, and the Terminal
cannot list, replace or remove them (Settings → Setup checklist manages them).

Open hosts from the palette (**+** or **Ctrl+K** on Windows and Linux, **Cmd+K** on macOS). Panes can
be tabs, columns, rows or a grid, and layouts can be saved by name. Host keys are pinned on first
connect, and a changed key is refused: no login is sent.

## The workspace

- **Session tree.** Saved sessions run down the left edge: search, Favourites, Recent, your own folders, then
  one section per source. Hosts can have tags. It is kept per person on the server. Keyboard: `/` or
  Ctrl+F searches, Up and Down move, Enter connects, Left and Right fold a section, F stars a host.
- **Split panes.** Show panes as tabs, columns, rows or a grid, and save a layout by name.
- **Broadcast.** With panes side by side, in rows or in a grid, the broadcast button sends what you type in
  the active pane to every pane on screen. It is off by default and shows amber while on.
- **Snippets.** Named commands, in folders, kept per person on the server. **Insert** puts the text at the
  prompt; **Run** also presses Enter. Do not keep passwords in them: that is what the vault is for.
- **Per-host settings** (host details): the login name, the port, a jump host to go through, another host
  whose saved key is tried first, a command typed into each new shell, and the host's character set.
  UTF-8 is the default; ISO-8859-1 to -16, KOI8-R, KOI8-U, the Windows code pages 1250 to 1258, CP437,
  CP850, CP866, HP-ROMAN8 and DEC-MCS are also there, for older systems.
- **Files.** A panel that browses the host over SFTP: upload with the button or by dragging files and
  folders onto it, download with ↓ (or drag a file out to your desktop in Chrome or Edge), rename, make a
  folder and delete. Files dropped on the terminal open the panel first, so you see where they will go;
  if the shell reports its folder, that is where they go.

When a guest's key has changed, you do not have to compare fingerprints. HyperProx works out which guest
uses that address (a container from its network settings, a VM from what its guest agent reports) and
asks Proxmox for that guest's own SSH keys, read on its node, never over the network from the address
itself. Then it tells you what it found:

- **The key belongs to the guest.** It was most likely rebuilt, restored or renumbered. **Trust the new key
  and connect** pins exactly that key and reconnects.
- **The key does not belong to the guest.** Something else is answering at its address. Don't connect.
  An admin can still trust the key, but only by typing a confirmation.
- **HyperProx could not check.** No running guest has that address, more than one might, it belongs to a
  different guest from the one the pane is for, or the VM's guest agent is not running. The panel says why
  and shows the fingerprints, and an admin can still trust the key by typing a confirmation.

"Belongs to the guest" means the guest itself reports this key through Proxmox; it does not prove the
guest has not been compromised.

The panel also mentions a stopped guest that is set up with the same address. Every new pin is recorded
in the audit log with what HyperProx found, and API tokens cannot check or trust keys.

## Phones

On a phone (under 640 px wide, or a touch screen under 768 px) the Deck has no terminal: apps such as JuiceSSH
and Termius do that better. The Terminal page shows the session tree, and tapping a host shows a card with
**Open in SSH app** (an `ssh://user@host:port` link; on Android also **Open in JuiceSSH**), **Copy address**
and **Files**, which keeps the file browser and every viewer below. Pick your preferred app on the card; the
choice is remembered on that phone. The link never carries a password or key: the app uses its own saved login
or asks. A private address only works on your home network or over a VPN, and a host the Deck reaches through
a jump host needs that jump set up in the app, since a link cannot carry it. Tablets and desktops keep the
terminal.

## Send a file to your screen

In a Deck terminal, type `hpx-open report.pdf`. The Deck asks **Open / Save / Ignore**; Open shows it in the
Deck, Save downloads it to your computer. `hpx-get FILE` goes straight to Save. `hpx-open --help` explains it
on the host.

The commands come from the **file helper**, installed once per host and login: **More (⋯) → Install file
helper**. It writes `hpx-open` and `hpx-get` (one small POSIX `sh` script) into `~/.local/bin` of the login
the Deck uses. No root, nothing else changes, and the install is in the audit log. A toast shows the
command to try. If the shell says *command not found*, open a new shell or put `~/.local/bin` on your PATH.
**More → How do I send a file to my screen?** shows all of this in the Deck.

What opens in the Deck:

- **Photos:** JPEG, PNG, GIF, WebP, AVIF, BMP and SVG (an SVG is shown as a picture only, so nothing in it
  runs). HEIC/HEIF and camera RAW (CR2, CR3, NEF, ARW, DNG, ORF, RW2) are shown as a JPEG preview made on
  the HyperProx server: HEIC is decoded by libheif in a worker that is stopped after 20 seconds, and a RAW
  file shows the JPEG its camera embedded. Files over 160 MB are not converted. There is a gallery through
  the folder with thumbnails, zoom, pan, rotate and fit/100%, and the photo's details: camera, date, size,
  and its location only if the photo has one, with **Hide location**.
- **Documents:** PDF (pdf.js, with page thumbnails, search and zoom), Word `.docx`, Excel `.xlsx`/`.xls`/
  `.ods` and CSV (read-only, one tab per sheet), Markdown, text and code (highlighted, with line numbers
  and a wrap toggle), JSON (pretty view) and YAML.
- **Video and audio** the browser can play, streamed with byte ranges so they start at once and seek. A
  codec or container the browser cannot play (HEVC, MKV) is offered as a download instead.

Everything else downloads, and your computer opens it in its usual app: PowerPoint, archives, MKV, and
any file over the host's size limit for opening in the browser (50 MB unless an admin changes it).
Programs, scripts, macro Office files and disk images (`.exe .msi .bat .cmd .ps1 .vbs .js .jse .wsf .scr
.lnk .hta .cpl .reg .com .pif .docm .xlsm .pptm .iso .img`, and others) are never opened in a viewer as
anything but text, and only download after a warning, never automatically.

In **Files**, double-click a file the Deck can show (or tap its ◉) to open it in the same viewer; ↓
downloads it.

Per host, an admin can set (host details → *Files this host sends to your screen*; changes are audited):
**Files the Deck can show:** ask each time / always open; **Other types:** ask each time / always download;
and the largest file opened in the browser.

Without the helper, a host can send a small file (up to 8 MB) with iTerm2's inline-file sequence
(`OSC 1337 File=`), for example with the `imgcat` or `it2dl` scripts. The same prompt appears.

How it is kept safe is in [the file-to-screen threat note](../security/deck-file-to-screen.md).
