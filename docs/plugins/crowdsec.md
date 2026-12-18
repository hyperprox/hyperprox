# CrowdSec

The CrowdSec plug-in watches one website for attacks and shows them as they happen. CrowdSec reads the website's
nginx logs, spots WordPress login guessing, known-exploit probes, secret-file hunting and bad bots, and blocks the
visitors responsible, in that website's nginx only. Open **Plug-ins, CrowdSec**. Operators and admins can read the page;
the card on the Plug-ins page shows totals only.

**What it shows**
- **A summary strip**: how many sites are protected (real websites only: attacks that named no website are kept
  under *unknown host* or *Unnamed site* and not counted as a site), attacks in the last 24 hours, and addresses banned now.
- **Protected sites**, drawn as Internet → your proxy → one tile per website. A website seen both by the proxy and by its
  own CrowdSec is one tile, and its count is the larger of the two, never their sum. Each tile shows which layers guard it, its attacks in the last 24 hours (the tile warms with
  more), bans, its top attack and its last attack. Quiet sites fold into *+N quiet sites*. A machine reporting more than 50 websites
  lists its busiest 50; the rest are counted in a *+N more website names not listed here* line. Click a tile to open a side
  drawer with that site's latest attacks, **Show attacks** (filters the attack feed to that site; **Show all sites**
  undoes it), **Edit** (or **Name this site**, admin) to set
  what it is called and the website names it answers to, and its technical details (container and machine id under **Details**).
- **Attack feed.** What was caught, newest first (for one site when a tile's **Show attacks** is on): the time, the visitor's address, the country, and what it tried, in
  plain words ("WordPress login brute force", "Known-exploit (CVE) probe").
- **Blocked now.** Each active block with its time running down, and Unblock and Allow-list buttons.
- **Community blocklist.** How many addresses CrowdSec's free community list already blocks before they arrive.
- **Top countries and top attacks** over the last 24 hours, and attacks per hour.

**What you can do (admin).** Block an address for 1 hour, 4 hours, 24 hours, 7 days or 30 days, lift a block, and
allow-list an address so it is never blocked. Each is confirmed first in words, written to the audit log before it
runs, and read back afterwards. API tokens cannot do any of it. HyperProx never blocks a private, Tailscale or loopback
address.

**Protect a website (optional).** On the plug-in's page, an admin can install CrowdSec in one of the websites HyperProx
knows (Sites). It is never done by itself and never forced. HyperProx first looks inside the container (read-only) and
shows the plan; you confirm it. The plan:
- adds CrowdSec's own package repository (its signing key is downloaded and checked against a fixed fingerprint, never run as a piped script) and installs the engine and the nginx bouncer;
- installs the *nginx*, *wordpress*, *http-cve* and *base-http-scenarios* collections and virtual patching;
- reads only that website's nginx logs;
- never acts on home-network (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), Tailscale (`100.64.0.0/10`) or loopback
  addresses;
- if nginx does not yet read the visitor's real address from the proxy in front of it, adds two lines for that proxy
  (without them CrowdSec would see only the proxy). HyperProx finds the proxy itself: first the Nginx Proxy Manager
  host in its proxy list that serves the website's domain (and that NPM's LAN address), then the address most requests
  come from in the website's nginx access log. It asks you only when both come up empty;
- joins CrowdSec's free community blocklist (no account needed);
- opens CrowdSec's Local API to HyperProx's address only (and HyperProx's Tailscale address, when HyperProx has one)
  and makes a login for HyperProx, which goes straight into the vault and is never shown.

If any step fails, every file it changed is put back and nginx is left as it was; the packages stay installed, so restore the snapshot to remove them. The new login stays in the container until HyperProx has signed in with it and stored it; if that sign-in fails, **Reconnect** (preview the same website again) makes a fresh one. HyperProx's address, as the container sees it, can be given if the default is wrong. The Local API is plain http on the home network, limited by a firewall rule to HyperProx's addresses (its home-network one, and its Tailscale one when it has one); that is accepted for now.

No firewall bouncer is installed, and nothing changes on the proxy, the router or any other guest. Take a snapshot of the
container first; every file the install changes is also copied to `/root/crowdsec-backup-<time>` inside it. It needs a
Debian or Ubuntu container with nginx and about 1 GB of memory. A LiteSpeed or CyberPanel site is left alone.

## Protect your network

When CrowdSec is not connected yet, the plug-in's page and its **Set up** dialog lead with one action: **Install
CrowdSec for your network** (admins). It puts CrowdSec in one place for the whole network and blocks attackers at your
reverse proxy. Nothing changes until you have seen the plan and confirmed it.

**The plan** shows:
- where CrowdSec will run: a small Debian 13 container named `crowdsec` (1 core, 1 GB memory, 8 GB disk) at a fixed
  address you give, or the one already there;
- which reverse proxy it guards (found by itself: Nginx Proxy Manager or nginx) and its sites;
- the **allow-list**, the addresses that are never blocked: yours, your home network ranges, Tailscale
  (`100.64.0.0/10`) when you use it, HyperProx itself, loopback, and any address you add and tick.

**Your own address.** If you reach HyperProx through a proxy, HyperProx cannot see your real address. The plan then
shows **Your own address**: give the address the internet sees you at and press **This is me: let it through**. The
install waits until it is confirmed and ticked, so you cannot block yourself.

**What the install does**, step by step, with each step shown as it runs:
1. makes (or reuses) the CrowdSec container and installs CrowdSec there; its Local API listens on your own network
   only, and HyperProx's login goes straight into the vault;
2. joins the websites you protected before, so they report to it;
3. installs a CrowdSec agent on the proxy that reads its access logs;
4. installs CrowdSec's firewall bouncer on the proxy: banned addresses are dropped on ports 80 and 443 only, after the
   allow-list has been let through;
5. **self-test**: checks that the proxy still answers every site and that you are not blocked. If a check fails, the
   firewall part is taken off again by itself and your sites work as before. A timer on the proxy also takes it off if
   HyperProx is stopped halfway, until the self-test has passed.

**Block at the router too (optional).** With the MikroTik plug-in connected, **Block at the router too** keeps an
address list on the router from CrowdSec's bans and adds one rule that drops web traffic (ports 80 and 443) from it on
the internet side. Home network and your own addresses are never added. The change undoes itself after two minutes
unless you press **Keep it**, so a mistake cannot lock you out.

**The status panel** shows where CrowdSec runs, which parts are protected (websites, proxy, router), the allow-list,
the latest self-test and what is blocked now. **Turn off network protection** removes the firewall bouncer and its
rules from the proxy, the router list and rule, and the sync; the CrowdSec container is kept.

## Connecting one you already run

Open **I already run CrowdSec** in the plug-in's settings and fill in the Local API address (such as
`http://crowdsec.example.lan:8080`), a machine login and its password (`cscli machines add <name> --auto`). The
password is kept in the vault. The Allow-list button works when HyperProx knows which container CrowdSec runs in, as it
does after it installed CrowdSec itself.
