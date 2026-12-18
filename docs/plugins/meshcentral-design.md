# MeshCentral remote access: design

Status: Phase 2 (connection and device list) and approach A (the relayed desktop, view and control, in the Deck) are built on `feat/meshcentral-desktop`; they need a security review before merging. Terminal and files are still design only.

As built: the Deck's Desktop button opens a host's screen in a panel beside its terminal. A host is matched to a MeshCentral machine by a saved link, then a shared MAC address, then its name or reported hostname; two equally good candidates match nothing and the person picks. Hosts with no agent show "Not set up" with how to install one and a manual link. The browser talks only to HyperProx (`POST /api/plugins/meshcentral/desktop/open`, then `/ws/desktop/connect?id=`); the API asks MeshCentral for a fresh relay cookie per session and never stores or forwards it. Sessions start view-only and the server drops every key and mouse command until **Take control**, which you confirm in HyperProx first (audited); the person at the screen is asked only if "Ask first" is set for that device; control falls back to view after 15 minutes without a key press or click (mouse moves do not count); a session ends at 4 hours; the desktop socket is refused from any Origin but HyperProx's own; Ctrl-Alt-Del, touch and input lock are never relayed. Open, control, view and close are audited; at most 3 desktops per sign-in; sign-out closes them. The login needs MeshCentral rights: remote control, device details (for MAC matching), and no terminal, files, AMT, registry or software.

## What exists today

The MeshCentral plug-in only keeps MeshCentral updated. It finds an npm install in any guest, reads release notes and advisories, checks the Origin rule that blocks sign-in behind a proxy, offers the `allowedOrigin` fix, and proves sign-in works afterwards. It holds no MeshCentral login, so its page could only say "it does not list your devices". The device tile (`FleetTile`) and a disabled "Remote desktop" button were already waiting for data.

## What MeshCentral offers

Facts below come from MeshCentral's own server code and docs. Anything marked (verify) must be confirmed against a live server before it is relied on; the parser is written to skip what it does not understand rather than guess.

- **Control channel.** One WebSocket, `/control.ashx`. After login the server sends `serverinfo`. The client sends JSON such as `{action:"meshes"}` (device groups) and `{action:"nodes"}` (devices, keyed by group id). A node carries a name, an OS description, and `conn`, a bit mask where bit 1 means the agent is connected. A last-connect time is present on some servers (verify).
- **Login.** `x-meshauth` header with base64 user and base64 password; a **login token** (My Account, Security, Login Tokens) is a user name beginning `~t:` plus a password and can be given an expiry or revoked on its own. A token avoids storing a real account password and is not affected by two-factor sign-in. `meshctrl` uses the same channel.
- **Sessions.** Desktop, terminal and files are not on the control channel. The control channel hands out a short-lived relay cookie (`{action:"authcookie"}`) and the client then opens `/meshrelay.ashx?...&nodeid=<id>&p=<2 desktop | 1 terminal | 5 files>`. The bytes are MeshCentral's own binary protocol, drawn by MeshCentral's browser scripts.
- **Embedding.** MeshCentral can be framed only when `allowFraming` is set, and its own page can take a login token in the URL. Both put a credential or a weakened header policy in the browser's reach.
- **Origin rule.** From 1.2.1 browsers must come from an allowed origin. A server-side client sends no Origin and is not affected. A browser reaching a relay through HyperProx would be, which the existing plug-in already knows how to fix.

## Reachability check

The configured public address answers from HyperProx's own guest: the login page loads, `health.ashx` says ok, and `control.ashx` accepts the WebSocket upgrade with a browser Origin. No login has been tried; none is saved yet.

## Connecting

Settings on the plug-in: the public address (already there), **Login token name** (text), **Login token password** (secret, stored in the vault with the other plug-in credentials), and the existing self-signed-certificate toggle.

- The credential is read only in HyperProx's API, never by the plug-in code and never sent to the browser. The host's existing rule applies: it is bound to the address it was saved for, and moving the address asks for it again.
- It is sent as the `x-meshauth` header, never in a URL, so it cannot land in a proxy log.
- **Test connection** (operator role, audited, no secret in the audit entry) logs in, counts groups and machines, and reports the first problem in plain words.
- Recommendation shown in the form: create a dedicated MeshCentral user with only the rights HyperProx needs, and a login token for it with an expiry you choose.

## Visual device map

The plug-in page groups machines by MeshCentral device group. Each machine is a glowing tile: online dot, name, OS tag, OS text, "seen N min ago" when offline. Counts per group ("2 of 5 online") and the time the list was read are always shown; the page refreshes itself every 30 seconds and the server shares one read for 5 seconds. While the first read runs the page says so. Nothing is shown from a stale cache after a failure: a failure replaces the list with the problem.

## Fix buttons

| Problem | What the page says | Buttons |
|---|---|---|
| Not connected | Save the address and a login token | Connect MeshCentral (opens the plug-in's settings) |
| Server unreachable | The specific cause: not found, refused, timed out, untrusted certificate | Test again, Check the address |
| Token expired or revoked | MeshCentral refused the login | Replace the login token, Test again |
| Origin refused | MeshCentral rejected the origin | Test again (the Updates page already offers the `allowedOrigin` fix) |
| Not MeshCentral | The address answered something else | Test again, Check the address |
| Agent offline (later) | Machine is off or its agent is stopped | **Wake** (MeshCentral wake-on-LAN through another online machine in the same group), with a confirm naming the machine, operator role, audited |

## Desktop for Windows machines: three approaches

**A. HyperProx-authenticated relay of MeshCentral's own viewer.** The browser loads a HyperProx page in the Deck. The API opens the control channel with the vault login, asks for a relay cookie for exactly this machine, opens the relay WebSocket itself and pipes frames both ways to the browser over a HyperProx WebSocket guarded by the normal session. MeshCentral's own scripts (served by HyperProx, pinned to a reviewed version) draw the desktop in a HyperProx-styled frame.
- For: the login token and relay cookie never reach the browser; the HyperProx session, role and audit are the only gate; full MeshCentral feature set (clipboard, keys, multi-monitor).
- Against: HyperProx must carry MeshCentral's viewer scripts and track their protocol; a relay adds one hop of latency; the API process carries session traffic.

**B. Login-token URL in an iframe or tab.** Mint a short-lived token and open `https://mesh/?login=<token>&gotonode=<id>&viewmode=11`.
- For: very little code.
- Against: a working credential sits in a URL and browser history for its lifetime; needs `allowFraming` (weakens MeshCentral for everyone); the look is MeshCentral's, not HyperProx's; HyperProx sees nothing of the session to audit.

**C. A native HyperProx viewer.** Decode the relay protocol in a HyperProx canvas component.
- For: full control of the look, no third-party scripts.
- Against: the largest build, tracks protocol changes with no upstream help, and input handling (keyboard layouts, clipboard) is where such viewers go wrong.

**Recommendation: A.** It is the only one where the owner's rules ("secure first, then simple", the token never in the browser, every session audited) hold without exception, and it reuses the viewer people already trust. C can replace the viewer later without changing the relay. B is rejected on security. Because A touches a session relay it is not low risk, so it is not part of Phase 2: it begins with a spike against a test MeshCentral, then a security review.

Session rules for A: operator role and an in-page confirm naming the machine; audit entry at open and close (who, which machine, how long, never contents); API tokens refused; the relay cookie is requested per session and never stored; the HyperProx session ending closes the relay (the Deck already tracks sockets per session); one idle timeout; a per-user cap on open sessions.

## Terminal and files (later phases)

Same relay with `p=1` and `p=5`. Terminal is the same plumbing with a text stream, so it can reuse the Deck's terminal pane. Files needs the most care: uploads and deletes on a remote machine get their own confirm, a size cap, and an audit line per transfer.

## Deck integration

The Deck is where connections already live, so MeshCentral machines should appear there rather than on a page of their own. The plug-in therefore exposes a plain data source, independent of how the Deck's picker looks:

`GET /api/plugins/meshcentral/devices` returns `{ groups: [{ id, name, total, online }], devices: [{ id, name, os, osFamily, online, group, lastSeen }] }`.

Each device will advertise the sessions it can open: `desktop` (Windows first), `terminal`, `files`, each with the role it needs. The picker, whatever it becomes, asks this source for a group per MeshCentral device group and renders sessions as tabs in the Deck's existing workspace. The session id is `mesh:<nodeId>:<kind>`, resolved on the server the way terminal ids are today, so a browser never supplies an address. The picker redesign is a separate piece of work and does not block this one.

## Adding machines

"Add a machine" on the plug-in page puts a device group's own Mesh Agent on a machine. HyperProx signs in to MeshCentral with its service login and runs MeshCentral's own Linux installer (`/meshagents?script=1` with the group's key) on the machine through Remote access's executor: `pct exec` for a container, the QEMU guest agent for a VM (or the saved Deck login when it has none), and the saved Deck login for a hand-added host. Remote clusters work the same way through their own connection. It then waits until the new device is online in that group and shows it. Windows and Mac get MeshCentral's invite link for the group (an expiring link and a QR code); HyperProx does not push the agent to Windows over WinRM, because that needs WinRM opened on every PC and an administrator password sent to each one. Every step needs the operator role, is confirmed in the page and is audited; API tokens are refused.

## Ask first and show a notice

Taking control is invisible by default. Each device can turn on "Ask first" (the person at the screen must allow each session) and "Show a notice" (they are told when one starts). These are MeshCentral's own consent flags, set on the device with `changedevice`; HyperProx changes only the desktop bits and shows any flags the device group sets as fixed. Changing them needs MeshCentral's "Manage devices" right on the group for HyperProx's service login; without it MeshCentral refuses and the page says which right is missing. While MeshCentral waits for the person to answer, the Deck shows the agent's message.

## Proxmox console

Proxmox containers and VMs also have their Proxmox console in the Deck, drawn by noVNC (bundled, never loaded from a CDN). The API asks the guest's node for a `vncproxy` console, opens `vncwebsocket` with its own credentials, signs in with the console's one-time password, and offers the browser an RFB connection with no authentication, so no Proxmox ticket or password reaches the browser. The session is view-only until Take control; until then the API drops keys, mouse, clipboard and resize, and it always drops power commands (xvp). A guest that also has an online MeshCentral agent offers both, MeshCentral first.

## Security model

- Credentials: vault only, bound to the address, read in core, never in responses, logs, audit entries or error text (a test plants a marker and checks).
- Read paths need the viewer role; anything that connects to a machine needs operator, a confirm, and an audit entry; API tokens are refused for sessions.
- The WebSocket to MeshCentral validates certificates unless the owner turned on the self-signed toggle.
- HyperProx never exposes MeshCentral's relay or cookie URLs to the browser.
- A MeshCentral compromise already means control of every enrolled machine; HyperProx adds no new trust, but the login token's rights should be limited to the device groups HyperProx should reach.
