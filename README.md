<p align="center">
  <img alt="HyperProx" src="docs/hyperprox-banner.png" width="700" />
</p>

<p align="center">
  <strong>Open-source, self-hosted dashboard for managing Proxmox VE. Your Proxmox homelab, hypercharged.</strong>
</p>

<p align="center">
  <a href="https://www.gnu.org/licenses/agpl-3.0"><img src="https://img.shields.io/badge/License-AGPL_v3-blue.svg" alt="License: AGPL v3"></a>
  <a href="https://github.com/hyperprox/hyperprox/stargazers"><img src="https://img.shields.io/github/stars/hyperprox/hyperprox?style=flat" alt="GitHub Stars"></a>
  <a href="https://hyperprox.dev"><img src="https://img.shields.io/badge/website-hyperprox.dev-2fd6e8?style=flat" alt="Website: hyperprox.dev"></a>
</p>

<p align="center">
  <a href="docs/screenshots/command-center-desktop-dark.png"><img src="docs/screenshots/command-center-desktop-dark.png" alt="The HyperProx command center, showing a home cluster and a remote server" width="800" /></a>
</p>

## What it is

HyperProx is a free, open-source, self-hosted management dashboard for Proxmox VE, built to replace the Proxmox web interface. It already runs guests, storage,
high availability, backups and restores, the firewall, updates and consoles, and it adds what the Proxmox web interface never covered: reverse proxy hosts, DNS records,
TLS certificates, monitoring, app installs and the services on your network, in one web interface behind a built-in, zero-knowledge vault.
SDN and Ceph management are not here yet and are next, in that order; see [the gap map](docs/roadmap/replace-proxmox-ui.md).

It runs in a single container on your cluster, installs with one command, and talks to Proxmox through its API.

**[Try the live demo](https://demo.hyperprox.dev)**: the real interface on invented data. Nothing you do there changes anything.
More: [hyperprox.dev](https://hyperprox.dev) (tour, comparison, roadmap) · [Documentation](https://docs.hyperprox.dev) ([in this repository](docs/README.md)) · [Screenshots](docs/screenshots.md)

**Guides**, useful with or without HyperProx:
[update all Proxmox containers and VMs](https://hyperprox.dev/guide-update-containers-vms.html) ·
[back up a whole cluster and test it](https://hyperprox.dev/guide-backup-proxmox-cluster.html) ·
[a domain and HTTPS for a container](https://hyperprox.dev/guide-reverse-proxy-https.html) ·
[manage Proxmox from your phone](https://hyperprox.dev/guide-proxmox-phone.html) ·
[one dashboard for several clusters](https://hyperprox.dev/guide-multiple-proxmox-clusters.html)

## Highlights

- **Proxmox**: every VM and container with power actions, snapshots, migration, HA state and an SSH console.
- **Firewall**: one page for the rules, options, aliases and IP sets of the cluster, its nodes and guests, with a lock-out check before every change and an undo after three minutes unless you keep it. See [docs/features/firewall.md](docs/features/firewall.md).
- **Reverse proxy, DNS and certificates**: Nginx Proxy Manager, Traefik, Caddy, HAProxy and more in one table; GoDaddy and Cloudflare records; ACME issuance and renewal. Every change is previewed, then read back.

  **Redirects.** For Nginx Proxy Manager, the Proxy page also lists and makes redirects, which send one name to another address. You give the name, the full address to send visitors to, an HTTP code (302 unless you pick 301, 307 or 308) and whether to keep the visitor's path (off unless you turn it on). After you confirm a preview, HyperProx adds the DNS record if the name has none, makes the redirect, waits for the name to resolve, requests a Let's Encrypt certificate, then forces HTTPS and turns on HSTS, showing each step as it happens. The address is kept as you wrote it, path and query included; the few characters that would break NPM's configuration are written as percent codes, and a semicolon is refused. Removing a redirect leaves its DNS record and certificate where they are. Redirects are for admins.
- **Updates**: one list of every node and guest that says what is out of date, runs a gated update that respects HA and quorum and refuses a restart that would take data offline, and shows the result in each row. Scheduled updates and automatic reboots run at their time even while HyperProx is locked, using a narrowly scoped credential of their own that cannot open the vault.
- **Catalogue**: guided installs of Nextcloud, Jellyfin, Pi-hole, Proxmox Backup Server, a wired-up Arr stack and many more. A running install has a **Cancel** button: it finishes the step it is on, then removes only what that install made (its container, public name, proxy host, certificate and generated login). A failed install offers the same **Roll back**, and says exactly what was left if a step could not finish.
- **Templates in the Catalogue**: Proxmox base systems, cloud images, TurnKey appliances and your own VM templates are installed from the Catalogue with one guided flow: pick the node and a template storage (media and backup storage is never offered), set the guest (next free ID and address from your naming rule, size, disk, network), and watch it go. A TurnKey app's first-boot questions are answered for you, with the passwords kept in the vault, and the finished app opens from one button, with its login on request and an optional public address. Templates and ISOs on each storage are managed under Storage; convert and clone are on the guest. A daily sync picks up new TurnKey appliances by itself.
- **Websites**: from a domain to a live HTTPS site (WordPress, Ghost, a docs site or static), with privacy-friendly metrics and, once you connect Google Search Console, your search clicks, impressions, queries and position beside the visitor numbers.
- **Monitoring and alerts**: bundled Prometheus and Grafana, with alerts to Discord, Slack, Teams, ntfy, Gotify, Telegram or a webhook.
- **Storage**: every storage on every node, Ceph health, and Proxmox Backup Server health.
- **Backups and restores**: every backup job and every backup on every storage in one page, with Back up now, restore as a new guest onto a storage you choose, single files from a backup server, and a fix button for each problem (the guests no job covers, stale numbers in jobs). See [docs/features/backups.md](docs/features/backups.md).
- **Terminal (the Deck)**: browser SSH with persistent tmux sessions, for your cluster and for every other server you connect. Saved sessions sit in a session tree with favourites, folders and tags. Split panes into columns, rows or a grid, save layouts, and type into every pane on screen at once. Keep snippets of commands you use often. Each host can have its own login, port, jump host, startup command and character set. A Files panel browses the host, with drag and drop upload and download, on your own servers and on the hosts of a connected remote cluster. Type `hpx open FILE` on a server and it opens at once in a panel beside the terminal, with built-in photo, PDF, document and video viewers; `hpx get FILE` downloads it. `hpx edit FILE` opens a text file in an editor in that panel, and Save writes it back safely, keeping its permissions and owner and warning you if it changed in the meantime. The Deck offers to install the `hpx` command the first time you connect to a host. Admins can import saved sessions from PuTTY and Solar-PuTTY, and `.ppk` keys, which go into the vault. With the MeshCentral plug-in, the Desktop button shows a machine's screen beside its terminal: view only until you choose Take control, which you confirm in HyperProx first; the person at the screen is asked only if "Ask first" is set for that device. See [docs/features/terminal.md](docs/features/terminal.md).
- **Single sign-on**: sign in with Authentik, Authelia, Pocket ID, Keycloak or Google (OIDC), or a directory such as LLDAP or Active Directory (LDAP), with groups mapped to roles. It never unlocks the vault, and your vault account always works.
- **Plug-ins**: Arr Stack, Plex, Home Assistant, MikroTik, QNAP, Nextcloud, Pi-hole, LLDAP, Authelia, Authentik and more, none of them with access to your credentials. The Plex plug-in warns you when plex.tv stops listing your server as a server, and has a button that fixes it.
- **AI assistant**: ask about your cluster, or describe a deploy in plain language and confirm it.
- **More than one cluster**: a command center for all of them.

The full list is in [docs/features.md](docs/features.md).

## Connect Google Search Console

A site's page can show its Google search numbers: clicks, impressions, click-through rate, average position, top queries, pages, countries and devices. HyperProx reads them with a read-only Google service account. The key goes in the vault. Admins do this once:

1. [Create a Google Cloud project](https://console.cloud.google.com/projectcreate), or use one you already have. It is free and only holds the service account.
2. [Enable the Google Search Console API](https://console.cloud.google.com/apis/library/searchconsole.googleapis.com) in that project: press Enable.
3. In Google Cloud, open [Credentials](https://console.cloud.google.com/apis/credentials) and press Create credentials. When it asks "What data will you be accessing?", choose **Application data** (not User data), then Next. Give the service account a name and skip the optional role and access screens. Open the service account, go to Keys, then Add key, then Create new key, JSON. Google downloads the key file.
4. In [Search Console](https://search.google.com/search-console/users), pick your property, then Settings, Users and permissions, Add user. Add the service account's email (it ends in `.iam.gserviceaccount.com`; HyperProx shows it with a copy button once the key is pasted, and it is the `client_email` in the key file) as **Restricted**.
5. Open the site in HyperProx, press **Google Search** at the top of its page, paste or upload the key file and press **Connect**. HyperProx tests it with Google, keeps it in the vault, finds the property and reads your last 16 months.

Search Console runs two to three days behind and a new property starts with little data, so the first numbers can take several days; every figure shows the date the data runs to. More in [docs/features/websites.md](docs/features/websites.md).

## Quick install

| Requirement | Details |
|---|---|
| Proxmox VE | Shell access as `root` on one node |
| Container (bootstrap defaults) | 4 cores, 8 GB RAM, 100 GB disk; on a smaller node what fits, down to 4 GB RAM and 20 GB disk. Privileged, with nesting and keyctl |
| Network | Outbound internet during install (Debian, Docker, NodeSource and GitHub) |
| Browser | Any current browser on Windows, macOS, Linux, iOS or Android |

Open a shell on a Proxmox node (**Node → Shell** in the Proxmox web interface, or `ssh root@<your-node>` from Windows PowerShell, macOS Terminal or Linux), then run:

```bash
curl -fsSL https://raw.githubusercontent.com/hyperprox/hyperprox/main/bootstrap.sh | bash
```

When it finishes, open the setup link it prints (`https://<container-ip>/setup#k=<setup key>`), finish the
wizard, then create the owner account at `https://<container-ip>/login` (the wizard's last button carries the setup key there; the owner account cannot be created without it). Other ways to install, HTTPS,
first-run setup and updating are in [docs/install.md](docs/install.md); if something goes wrong, see
[docs/troubleshooting.md](docs/troubleshooting.md).

## Security in brief

- **Vault.** Every install runs stock Vaultwarden. You sign in with your vault account and two-factor code; credentials are held in memory only, and HyperProx locks itself after a reboot or idle time.
- **Confirmations.** Actions that change something important say what will happen in plain words and ask you to confirm. The server enforces it, not just the page.
- **Audit.** Every confirmed action is written to the audit log before it runs, and API tokens are role-limited and can never read secrets.

Details, and what is not protected: [docs/security-model.md](docs/security-model.md) and [docs/security.md](docs/security.md).

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## More

- [Documentation index](docs/README.md): features, plug-ins, the Catalogue, architecture, troubleshooting and how HyperProx compares
- [Verifying a release](docs/verifying-releases.md): the release signing key and how to check a tag
- [CHANGELOG.md](CHANGELOG.md): every change in plain English, newest first (also at [hyperprox.dev/changelog.html](https://hyperprox.dev/changelog.html), with an [RSS feed](https://hyperprox.dev/feed.xml))
- [ROADMAP.md](ROADMAP.md): what is built, partly built and next

## Contributing and licence

Bug reports, ideas and pull requests are welcome through [GitHub Issues](https://github.com/hyperprox/hyperprox/issues). See [Reporting a bug](docs/reporting-bugs.md) for what to include and how to redact it.

Keep [CHANGELOG.md](CHANGELOG.md) updated: a change people will notice gets a plain-English line under today's
entry (New, Improved, Fixed, or Before you update), written by hand, with any technical detail indented under it.
The website, the RSS feed and the in-app update page show only the plain lines.

HyperProx is free software under the [GNU AGPL v3](https://www.gnu.org/licenses/agpl-3.0).

<p align="center">
  <a href="https://hyperprox.dev">hyperprox.dev</a>
</p>

---

Proxmox and Proxmox VE are trademarks of Proxmox Server Solutions GmbH. HyperProx is an independent open-source project and is not affiliated with, endorsed by or sponsored by Proxmox Server Solutions GmbH.
