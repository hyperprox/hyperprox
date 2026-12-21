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

The palette lists running hosts in one column and stopped hosts in the other (one above the other on a
phone). Up and Down move within a column; Left, Right and Tab change column. Each saved login has a
coloured key: green works, red refused (wrong key or username), amber no answer, grey not checked.
When the palette opens, HyperProx signs in with each running host's saved login and straight back
out: no shell, no command, four hosts at a time, answers kept ten minutes. **Check again** asks
afresh. A host whose key is not pinned yet, or has changed, is not checked, so no login is sent to it.
Operators can run the check; one audit entry records each run's counts.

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
- **Copy and paste.** Selecting text copies it (turn that off under **Aa**), and a small "Copied" note
  confirms it. Ctrl+Shift+C and Ctrl+Shift+V copy and paste (Cmd+C and Cmd+V on a Mac). Ctrl+C copies
  while text is selected and is the usual interrupt when nothing is. A right click opens a Copy and Paste
  menu, or pastes straight away if you choose that under **Aa**; Shift+right-click gives the browser's own
  menu. A paste of several lines arrives as one paste when the program supports it (bracketed paste), so
  it is not run line by line, and control characters are removed from every paste so pasted text can never
  act as keys. Copying works on plain `http://` too. Under **Aa** you can let programs on the host, such as
  vim and tmux, put text on your clipboard (OSC 52); it is off until you turn it on, and they can never read it.
- **Scrolling.** The mouse wheel, the trackpad, a finger on a phone and Shift+PageUp / Shift+PageDown all
  scroll back, through at least 10,000 lines. In a persistent (tmux) session the Deck turns tmux's mouse on for
  that session only, and gives a session it starts a 10,000-line history (your other tmux sessions keep their
  own settings), so scrolling goes through tmux's own history and tmux shows where you are at the top right;
  scrolling back to the bottom leaves it. In tmux, hold Shift (Option on a Mac) while dragging to select and
  copy; a plain drag selects inside tmux, which reaches your clipboard only when programs on the host may copy.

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

## Remote desktop (MeshCentral)

With the MeshCentral plug-in connected and a MeshCentral login token saved in its settings, the **Desktop** button
in the terminal bar shows that host's screen in the panel on the right, beside the terminal. The Deck finds the
machine by a link you saved, then by a shared network card, then by name; if two machines match equally, you pick
one. A host with no MeshCentral agent shows how to install one, and you can link a machine by hand.

- It opens **view only**: the server drops every key and mouse event.
- **Take control**: you confirm it in HyperProx first, which names the machine. The person at the screen is asked
  only if **Ask first** is set for that device. Your mouse and keyboard then act on it as whoever is signed in
  there. **Stop control** goes back to view only.
- Control goes back to view only after 15 minutes without a key press or mouse click (moving the mouse does not
  count). A session ends after 4 hours.
- Ctrl-Alt-Del, touch input and locking out the person at the machine are never sent.
- Operators and above. API tokens cannot open a desktop. At most 3 desktops per sign-in, and signing out closes
  them. Opening, taking control, going back to view and closing are all in the audit log, never what was on screen.

## Phones

On a phone (under 640 px wide, or a touch screen under 768 px) the Deck has no terminal: apps such as JuiceSSH
and Termius do that better. The Terminal page shows the session tree, and tapping a host shows a card with
**Open in SSH app** (an `ssh://user@host:port` link; on Android also **Open in JuiceSSH**), **Copy address**
and **Files**, which keeps the file browser and every viewer below. Pick your preferred app on the card; the
choice is remembered on that phone. The link never carries a password or key: the app uses its own saved login
or asks. A private address only works on your home network or over a VPN, and a host the Deck reaches through
a jump host needs that jump set up in the app, since a link cannot carry it. Tablets and desktops keep the
terminal.

## Importing from PuTTY and Solar-PuTTY

Admins can bring saved sessions and keys across with the import button (the arrow next to **+** above the
session tree).

- **Sessions.** Choose, or paste, a PuTTY registry export (`reg export HKCU\Software\SimonTatham\PuTTY\Sessions`)
  or a Solar-PuTTY export (`.dat`, or the decrypted `.json`). HyperProx reads the file on the server and shows a
  preview: name, address, port, user name and folder for each SSH session. New sessions start ticked; ones that
  already exist (same name, or same address and port) start unticked, and importing them updates the existing
  host. Each import becomes a hand-added host with its user name and character set, filed in its PuTTY folder in
  the session tree. Sessions that are not SSH (telnet, serial, RDP and so on) are listed as not imported.
- **What is not imported.** Passwords, never, from either program. A Solar-PuTTY export made *without* a password
  is encrypted with Windows DPAPI and can only be read on the Windows account that made it: export again from
  Solar-PuTTY with a password and choose that file. The export password is used once to read the file and is
  not kept.
- **Keys.** Choose one or more `.ppk` files (versions 2 and 3; RSA, Ed25519, ECDSA and DSA). The preview shows each
  key's type, comment and fingerprint; an encrypted key asks for its passphrase. Pick the hosts each key is for:
  hosts imported from sessions that named the same key file are picked for you. The key is converted to OpenSSH
  and kept in the vault as the first host's saved login; the other hosts borrow it (`keyFrom`), so the key is
  stored once. The browser only reads the file to upload it, and passphrases are cleared after each try.

Imports are admin-only, refused to API tokens, and audited with counts, host ids, key types and fingerprints:
never the file, a password, a passphrase or a key.

## Send a file to your screen

In a Deck terminal, type `hpx open report.pdf`. A photo, PDF, document, text file or video opens at once in
the **file panel on the right** of the terminal: drag its left edge to resize it, close it with ×, use
**Download** in its bar, and go back to an earlier file with its back arrow or history list. A new file
replaces what the panel shows. A type the panel cannot show, a file over the host's size limit, a program or
script, and `hpx get FILE` get a card instead that asks **Save** or **Ignore**: nothing is saved to your
computer without that click. On a phone there is no panel; the host card works as before.
The command prints nothing when it works, only errors. When the Deck will ask **Save** or **Ignore** (always for
`hpx get`; for `hpx open`, a type the panel cannot show or a program or script) it prints one line:
`Choose Save or Ignore in HyperProx.` Add `-v` to have it say what it sent. `hpx` on its own (or `hpx help`)
lists its commands on the host, and `hpx version` says which version it is.

### Edit a file

`hpx edit /etc/nginx/nginx.conf` (or right-click a file in **Files** and choose **Edit**, or press **Edit** in
the viewer for a text file) opens it in an **editor** in the same panel: syntax highlighting by file name,
line numbers and search (Ctrl/Cmd+F). **Ctrl/Cmd+S** or **Save** writes it back over the Deck's own file
connection: the new text goes in a temporary file beside the original, which then replaces it in one
rename, so the file is never left half-written. The file's permissions, owner and group, line endings
(CRLF or LF) and character set are kept; a host character set set in its details is used for files that are
not UTF-8, and a file that would not survive being written back exactly (mixed line endings, a character the set
cannot hold) is not opened for editing. A dot beside the name means unsaved changes, and closing the editor, or
the tab, asks first.

If the file changed on the server after you opened it (same size and time are compared, then a checksum), the
Deck says **Changed on the server since you opened it** and offers **Reload** (drops your edits), **Show diff**
(what differs) and **Overwrite** (your text replaces theirs). Text only, up to 5 MB; a binary file is refused
with a message. The server checks all of this again on every save, whatever the page sends.

The server also remembers where the file really was when you opened it (every link on the way, and the file
itself). If the file was replaced, moved, or a folder in its path now points somewhere else, the save is refused,
even with **Overwrite**: open the file again.

Saving writes a new copy of the file and swaps it in, keeping its permissions, owner and group. It does **not**
keep extended attributes, ACLs or SELinux labels, and if the file has other hard-linked names they keep the old
text. For files that rely on those, edit them in the terminal instead.

`hpx edit` itself never saves anything: it only opens the editor, under the same rules as `hpx open` (the
pane you are working in, within 5 seconds of pressing Enter, otherwise a card that asks). Only your Save click
writes. Every open and save is in the audit log with the host and path. Operators and above, as for Files.

The commands come from the **file helper**, `hpx` (one small POSIX `sh` script). The first
time a pane on a host connects, the Deck asks **Enable hpx on this host?** with **Install**, **Not now**
(asked again the next day) and **Never for this host** (kept for you and written to the audit log). Later,
use **More (⋯) → Install hpx on this host**. When a newer version is out, the Deck offers to install it again. Nothing is installed without that click.

- As **root** it goes in `/usr/local/bin`, which root's shells always search.
- For any **other login** it goes in `~/.local/bin`, and if a login shell does not already search that folder
  the Deck adds one guarded line to `~/.profile` and `~/.bashrc` (never twice; a linked file is left alone).
- The Deck then asks a login shell where `hpx` is (`command -v hpx`), and says it worked only if the shell finds it.
  If it had to change PATH, it shows the one command to run in a shell that is already open; if the shell
  still does not find it, it says so and shows that command instead.
- An older copy in `~/.local/bin` that root's shells never found is replaced. Someone else's program called
  `hpx` is never overwritten or shadowed: if the host already has one, the Deck leaves it alone, installs the
  helper under other names instead and tells you once, in the install message, which commands to use there.

**More → How do I send a file to my screen?** shows all of this in the Deck.

### Remote servers

Files, upload and download, drag and drop, `hpx open` and the viewers work on the hosts of a connected remote
server too. A node's files are reached as root with the node's own Deck key and its verified host key. A
container's files come from an SFTP server started inside the container through its node (`pct exec`), so
every path is the container's own and a link inside it can never lead to the node. Opening files on a remote
host is audited like opening a terminal there (`deck.remote.sftp.start`). A **VM** on a remote server opens
its serial console, which carries no files, so Files is not offered for it: add the VM by its own address as
a host to use Files there. The container needs an SFTP server (`openssh-sftp-server` or `openssh-server`).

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
