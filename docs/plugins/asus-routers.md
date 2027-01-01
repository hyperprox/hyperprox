# ASUS routers

For an ASUS router on stock Asuswrt or Asuswrt-Merlin (388.x, 3004.x and the 3.0.0.6 base), without
Home Assistant. Open **Plug-ins, ASUS** and press **Add a router** (admins; it asks you to confirm
again, because a login is being stored). Enter the router's address, its admin user and its password.
**Find my router** fills in the address when the router is HyperProx's own network gateway. HyperProx signs in
once to check the login, reads the model and firmware itself, and names the router after its model if
you leave the name blank. If the router refuses the login, nothing is saved.

**What it can do**
- Reboot a router or an AiMesh node.
- Take over an AiMesh node with the main unit's login, so its own readings and reboot work.
- Find your router and fill in its address.

**Names.** A router is named after the unit itself: its AiMesh location from the ASUS app (such as
"Living Room"), else its host name, else its model. The name follows the unit, checked every 5 minutes,
so renaming it in the ASUS app renames it here. A name you type in Settings is kept and never changed;
clear it to go back to the unit's own name. When two routers report the same name, the model is added,
as in "Living Room (ET-X)". A unit with no name of its own gets the name its AiMesh main unit uses for it,
when HyperProx reads that main unit too. The reboot confirmation uses the current name. A name learned
while nobody is signed in (a reading for an API token, say) shows straight away, and is saved to the vault
the next time a person is signed in.

ASUS routers allow a single admin session at a time. While HyperProx is reading a router, signing in
to the router's own web page can sign HyperProx out, and the other way round.

Each router gets its own tab. Its page opens with a header ring for CPU and five readings: health,
firmware (stock or Merlin), uptime, CPU and RAM. Under it:

- **Internet**: connected or down, the connection type, and live download and upload rates with a
  short trail. The rates come from the router's own traffic counters, read twice a few seconds apart.
  Operators and admins also see the WAN address and gateway.
- **Wi-Fi**: one tile per band (2.4, 5 and 6 GHz, and both 5 GHz radios on a tri-band model), each with
  its network name, channel, width and how many clients are on it. A radio that is off says so.
- **Health**, or **Needs attention** when something is wrong: the internet is down, CPU is at 90% or
  more, memory is at 92% or more (Asuswrt keeps a lot of memory busy as cache, so the bar is high), or
  the router says a firmware update is available. On a unit that leads an AiMesh network it also names
  any node that is offline, any node whose wireless link to the mesh is at -75 dBm or weaker, and any
  node with a firmware update waiting. HyperProx does not install firmware; do that on the router.
- **Connected devices**: every device online now with its best name, an icon for what it is, one line
  saying how HyperProx knows (and **guess** when it is one), how it connects (wired or the Wi-Fi band),
  its signal as bars and dBm, and how long it has been on Wi-Fi. You can filter by wired, by band, or
  by **Unnamed devices**. Operators and admins also see each device's address and MAC; viewers never see
  MACs or addresses. See **Who is each device** below.
- **On an AiMesh node's page** the devices are the ones the main unit places on that node, when the main unit is
  added too. Without it only the node's own Wi-Fi clients are listed, because a node cannot tell how the rest of
  the home is connected, and a node's 6 GHz tile says **not known** (it does not report those clients). While the
  main unit does not answer, the page says so and shows the last list it gave, with its time, for 10 minutes; after
  that the counts say **not known**. A main unit on a different network from its node is found only once its own
  page or the ASUS card has read it.
- **Reboot** (admins): needs a confirmation and the router's name typed. API tokens can
  never use it, and each router (and each person) gets at most three reboots an hour. Every attempt is in the audit log, and a
  notification goes to your channels. Afterwards HyperProx reads the router again and records whether it
  came back with a fresh uptime, and sends a notification if it has not.
- **Details**: the same readings as plain tables.

The page reads the router every 10 seconds while you have it open.

**Who is each device.** Phones, tablets and laptops use a made-up "private Wi-Fi address" on each
network, so the router often knows them only by a MAC address with no maker. HyperProx puts every clue
together, best first, and shows the best name it can with a plain "how we know" line (press **How we
know** on a card for what each source said):

1. a name you gave it (saved in HyperProx only, by the device's address);
2. a real host name: the DHCP lease on a connected MikroTik router (host name, client id, and the
   vendor class the device's software sends), then the ASUS client list's nickname and name;
3. what other connections call it: a Home Assistant device tracker, or a Plex or Tautulli player;
4. what its software and maker say it is, marked **guess** unless the evidence is solid: the DHCP vendor
   class (for example Android or Windows), the ASUS router's own device labels, host-name patterns
   (Galaxy, iPhone, DESKTOP, ESP, Chromecast...), and the maker from a bundled copy of the whole IEEE
   registry (MA-L, MA-M and MA-S, about 54,000 blocks; nothing is downloaded);
5. only then a plain label: the maker alone, or "Private Wi-Fi address (phone, tablet or laptop)" for a
   made-up address.

Every card has **Name this device** (operators and admins): a name, a type, and optionally whose it is
and which room. It is confirmed in the page, recorded in the audit log, kept in HyperProx's own store
(`data/asus-device-names.json`) and never written to the router or the device. A name you give always wins, and
**Use the automatic name** goes back. The **Unnamed devices** filter lists what still needs a name, and
**Accept suggested names** saves the guesses for the ones that have one (it never overwrites a name you
gave). A private address can change per network, so tie the name to the device's host name when it has one.

HyperProx only reads for this: the router's lease list, the ASUS client list, Home Assistant's device
trackers and Plex's players. Each is optional; the panel under the list says which answered.

**Probing** (off by default, per network, admins): when switched on for a network, about once a day and
one device at a time HyperProx asks each new device for its name: one mDNS query, one SSDP search and
its description file, one NetBIOS name query, and the title and server banner of the web page on ports
80, 8080, 443 and 8443 (and the certificate's name). It never logs in, scans ports or changes anything,
never probes a Home Assistant host, and caches answers by MAC. When it is off, the panel says what it
would add. See [asus-device-identity.md](../asus-device-identity.md) for the DHCP option-55 fingerprint, which
needs one line on the router and is not done by HyperProx.

**Access points and AiMesh.** HyperProx reads how each unit is used (router, access point, repeater,
media bridge, AiMesh node, and whether it leads an AiMesh network) and shows it in the header. Only a
router has an internet connection of its own. On any other unit the Internet panel says the internet is
handled by your main router (with the upstream address, for operators and admins), and HyperProx never
raises "internet down" for it: such a unit reports its unused WAN as disconnected, which is normal.

When a unit leads an AiMesh network and lists its nodes, an **AiMesh** panel draws the mesh as one
picture: the main unit on top and each node under it, with its model, firmware (and whether an update is
waiting), how it reaches the mesh (wired, or the band of its wireless backhaul, with the signal), and
how many clients it carries. Each connected device also says which unit it is on. A node with a problem
(offline, a weak wireless link, an update waiting) is outlined in amber on the picture and says what to do.

**Managing a node.** The main unit's list shows each node's model, firmware, address, link and clients,
but a node's own uptime, CPU load, radios and reboot need a reading of the node itself. A node that is
not managed yet has a **Manage this node** button (admins; it asks you to confirm first). AiMesh nodes
take the main unit's admin login, so HyperProx tries the main unit's saved login on the address the main
unit lists for that node, once, on the server: nothing is typed and the password never reaches your
browser. If the node accepts it, it is saved as a device of its own, with the same checks as any other
router, and nothing is changed on the node. If it refuses, nothing is saved and the login is not tried
again; use **Add a router** and enter that unit's own login instead. Once a node is managed, its card has
an **Open** button that takes you to its page, with its load, uptime, Wi-Fi bands and the reboot.
The add is in the audit log. API tokens cannot do it.

**Diagnostics** (admins, API tokens allowed): `GET /api/plugins/asus/instances/<id>/diagnostics` returns
the router's raw answer to every call the plug-in makes, plus a set of other read-only calls, to work out
how a firmware answers. Passwords, Wi-Fi keys, tokens, WPS PINs and anything else with a secret-looking
name are removed, and every MAC address is replaced with a placeholder. The answer has a size cap. It is
audited, allowed twice a minute per router, and refused while HyperProx is holding back after a refused
login.

**The login.** HyperProx uses the same web API as the ASUS phone app (`login.cgi`, then `appGet.cgi`
reads with the session token). ASUS routers allow one admin session at a time, so HyperProx keeps one
session while it is reading and signs out after two minutes without reads. If you are signed in to the
router's own page at the same moment, one of the two may be asked to sign in again. If the router
refuses the login, HyperProx stops asking (the page, the card and the AI page) until you save the login
again or HyperProx restarts. If the router has locked logins after too many failures, HyperProx waits
until the router's own lockout ends. If the address answers but not as an ASUS router (a router still
starting up, say), HyperProx waits 15 minutes before asking again, and twice as long each time it
happens again, up to 4 hours; saving the login again asks at once. It never retries a password in a
loop. The login is kept in the vault.

**Addresses** follow the same rules as Home Assistant's and QNAP's: `http://` only to a private address
(your LAN, Tailscale, WireGuard), checked when saved and again on every request against what the name
resolves to at that moment. HyperProx's own addresses are refused on every port. For an `https://`
router, HyperProx pins the certificate the router presents when you add it (or when you change its
address), and after that sends nothing (not even the login) to a router that shows a different one. If
the router's certificate changes on purpose, open Settings, press **Read certificate**, compare the
fingerprint with the one your browser shows, and pin it. Removing the pin, or ticking **Accept any
certificate**, needs the router's password again in the same save.

**What it does not do.** Version 1 has one action, reboot. Blocking a device's internet access is not
included: Asuswrt has no single call for it. It would mean rewriting the router's whole parental-control
list, whose format differs between firmware versions, and that could wipe schedules you set up on the
router. **Tested** against anonymised answers from a real stock Asuswrt 388 build, in router mode leading a
three-unit AiMesh network and in access-point mode. That build answers only the first of several reads
sent together, so HyperProx checks that every read was answered and, on such a firmware, asks them one
at a time. Settings that rarely change (firmware, mode, radio names) are read every 5 minutes, not on
every refresh. Merlin and other builds are covered by the test suite's pretend router. When a router leaves
a call out, the page names the missing part, and the rest of the page still works.

## Updates

The **Updates** card shows each router's firmware, and whether an update is waiting, with a link to the changelog (Asuswrt-Merlin's own, or ASUS's download page). Router firmware is not updated from HyperProx: the update restarts the router the network depends on.
