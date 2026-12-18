# Threat note: a host sends a file to your screen

`hpx open` lets a program on a host ask the Deck to show a file. Terminal output is untrusted, as it can come
from a log, a `cat` of someone else's file, or a compromised program. So this note lists what that output
can and cannot make the Deck do.

## What crosses the terminal

Only a nonce: `ESC ] 5113 ; hpx ; v=1 ; n=<32 hex> BEL`. The path, the name and the bytes never go through
the terminal.

## Why printed text cannot fetch files

`hpx open` first writes a one-time offer file, `~/.cache/hpx-offers/<nonce>` (mode 600), holding the action
and the absolute path. When the Deck sees the sequence, it asks the HyperProx API to take the offer. The API
reads that file over the Deck's own SFTP connection, as the same login, and only accepts it if all of these
hold:

- it is a regular file, not a link;
- it is under 4 KB;
- it is less than 10 minutes old;
- it is well formed;
- it names a regular file.

The offer file is deleted as soon as it is read, so a sequence replayed from a log or scrollback finds
nothing. Something that only prints text cannot create the offer file. A process that can create it is
already running as that login and could read the file anyway.

## Why nothing happens without the person

A type the Deck can show opens in the file panel beside the terminal with no prompt, but only when the
person pressed Enter in that pane within the last 5 seconds, as typing `hpx open file` does. An offer that
arrives at any other time (a long-running script, output replayed later) gets a card that asks first. Audio
and video in the panel never autoplay.

Everything else gets a card that waits for a click: **Save / Ignore**. That covers types the Deck cannot
show, files over the host's size limit, `hpx get`, and programs, scripts, macro documents and disk images,
which also get a warning. No setting makes a download automatic.

## Limits on prompts

The Deck ignores offers in these cases:

- while broadcast typing is on, since the sequence could come from any pane;
- from a pane other than the one in use.

Remote-cluster panes follow the same rules. A node's files are read as root with its Deck key and verified
host key; a container's come from an `sftp-server` started inside the container (`pct exec`), so every path
resolves in the container and never on the node. A remote VM has no file channel and is refused.

Each pane gets at most 3 prompts in 10 seconds, and the rest are dropped. The iTerm2 inline-file sequence
(`OSC 1337 File=`) carries the bytes itself, so it is capped at 8 MB (or the host's smaller limit), and the
Deck strips path parts from the name it gives.

## Why nothing runs in the browser

The viewer endpoints (`/view`, `/preview`) serve only types from a fixed list. Text of any kind is served as
`text/plain`, and HTML never is. Every response carries these headers:

- `Content-Security-Policy: default-src 'none'; …; sandbox`
- `X-Content-Type-Options: nosniff`
- `Cross-Origin-Resource-Policy: same-origin`

So even opening the URL directly cannot run script. How each kind of file is shown:

- **SVG** is shown only through `<img>`, where scripts do not run.
- **PDFs** are rendered by pdf.js to a canvas, with `isEvalSupported: false` and XFA off.
- **Word and Markdown** are converted to HTML, which DOMPurify sanitises. Forms, frames, styles and
  meta/base tags are removed. Images are kept only as embedded `data:` images, and anything remote is
  replaced by a note. The result goes in an `<iframe sandbox="">`, with no scripts and no same origin, behind
  a CSP that allows only `data:` images. The document cannot run code, reach the page, or load a tracking
  pixel.
- **Spreadsheets** are read by SheetJS with macros and formulas off and shown as a read-only table of
  plain text.
- **Code** is highlighted by highlight.js, which escapes the text it is given.

All parsing libraries are pinned in the lockfile and bundled with HyperProx. None loads from a CDN. SheetJS
is vendored as `vendor/xlsx-0.20.3.tgz`.

## Server-side photo conversion

A HEIC file is decoded by libheif (WebAssembly) in a worker thread. The worker has a 768 MB heap cap, an
80-megapixel image cap and a 20-second time limit, and is terminated when it ends. A camera RAW file is
never decoded: HyperProx scans it for the camera's embedded JPEG, walking the JPEG segment structure only.
Files over 160 MB are refused.

## Audit

The audit log records each of these with who did it, the host and the path:

- each offer taken (`deck.sftp.offer`);
- each file opened in a viewer (`deck.sftp.view`, once per opening);
- each helper install (`deck.sftp.helper_install`), each PATH line it adds (`deck.sftp.helper_path`, written
  before the change) and each "Never for this host" (`deck.sftp.helper_choice`);
- each files connection to a remote server's host (`deck.remote.sftp.start`);
- each change to the per-host settings.

## The helper itself

The helper, `hpx`, is a POSIX `sh` script of about 100 lines. It is installed only when the person clicks Install:
into `/usr/local/bin` for root, into `~/.local/bin` (plus one guarded PATH line in `~/.profile` and
`~/.bashrc`, links left alone) for any other login. An existing program of the same name that is not
HyperProx's (no HyperProx mark in its first lines), a link, or one that cannot be read is never replaced. If
the folder, or a login shell's PATH, already has someone else's `hpx`, it is neither replaced nor shadowed: the
helper goes in under other names and the install message says so. Deciding whether to offer the install reads
files only: nothing runs on a host when a pane connects. After an install, one fixed command
(`sh -lc 'command -v hpx'`) checks that a login shell finds it. The helper reads no other files, and
makes no network connections.

Inside tmux, it turns on `allow-passthrough` for its own pane only (`tmux set -p`) so the sequence reaches
the Deck.

## hpx edit

`hpx edit FILE` writes the same kind of one-time offer with the action `edit`. It opens the editor and nothing
else: **an offer never writes a file**. Only the person's Save click sends a save, to a different endpoint
(`POST /api/terminal/sftp/<host>/edit`), which needs the operator role, is written to the audit log (host and
path) before the file is replaced, and checks everything again on the server: the target is a regular file
(a link is followed, and the link kept), at most 5 MB, text (no NUL), line endings and character set that
round-trip, and unchanged since it was opened unless the person chose Overwrite. The file is replaced with a
temporary file in the same folder and one rename (never a truncate), with its mode and owner restored; if the
login cannot keep the owner, nothing is saved.

At open, the server records where the path really led: the fully resolved real path, the link target (if any) of
every component, and the file's device and inode when the connection can run `stat` (plain SFTP has no inode). This
record stays on the server under a random token; the page only sends the token back. A save is refused, even with
Overwrite, if any of it differs, so a link swapped in after the open cannot redirect the write. Open and save are
rate-limited per client.

Not preserved by a save: extended attributes, POSIX ACLs, SELinux labels and hard links (the new file is a new
inode; other names for the old one keep the old content). Mode, owner and group are kept.

## Out of scope

Someone who controls the host as that login can offer any file that login can read. Nothing opens unless the
person just typed the command in that pane or clicks, and that login could already read those files.

A file you download and then open on your computer is as safe as your own apps make it.
