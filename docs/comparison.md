# How HyperProx compares

As of **December 2026**. HyperProx's own column was checked on **2026-12-15** against the code on `main`
(commit `f2ad33b9`). The other projects were last read against their own documentation, sites, repositories or
changelogs in November 2026 (most on 2026-11-11; the Proxmox web interface and Portainer, from their documentation,
on 2026-11-30) and were **not** re-read for this update, so a cell about another tool can be a month old. Sources are listed under every product. Tools change quickly: if a cell is out of date, open an issue with a link and it
will be corrected.

The table covers the core platform. Features that belong to one plug-in (routers, NAS, Kubernetes, Proxmox Backup Server and so on) are on the [Plug-ins page](plugins/overview.md), and a list of what HyperProx does that the table has no row for is under [Also in HyperProx](#also-in-hyperprox).

**Key:** ✅ yes · ◐ partly (the note says which part) · — no · ? not confirmed either way

## The short version

- **HyperProx** looks after your Proxmox clusters and the layer around them: guests, backups and restores, apps,
  websites, proxy, DNS, certificates, alerts, updates, your router and the services you run. All of it sits behind
  a vault, and every change is a preview, a confirmation and a read-back. It aims to replace the Proxmox web
  interface and already covers guests, storage, high availability, backups and restores, updates and consoles.
- The **Proxmox web interface** is still the tool for what HyperProx has not built yet: the Proxmox firewall,
  SDN, Ceph management, replication, realms and a VM's noVNC console. The two can run side by side.
- **Proxmox Datacenter Manager** and **PegaProx** are cluster managers. They go deeper on the hypervisor
  (cross-cluster migration, VMware import) and do not install or wire up apps.
- **Pulse** watches; **ProxMenux** and the **Helper-Scripts** set up one host; **Coolify**, **Dokploy**,
  **Runtipi** and **Portainer** deploy and manage containers; **Homepage** and **Homarr** show dashboards;
  **Cockpit** administers one Linux machine.

Many people run HyperProx next to one of these, not instead of it.

## Feature table

| | HyperProx | Proxmox web UI | PDM | PegaProx | ProxMenux | Pulse | Helper-Scripts | Coolify | Dokploy | Runtipi | Portainer | Homepage | Homarr | Cockpit |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Licence | AGPL-3.0 | AGPL-3.0 | AGPL-3.0 | AGPL-3.0 | GPL-3.0 | MIT (paid Pro tiers) | MIT | Apache-2.0 | Apache-2.0 + proprietary dir | GPL-3.0 | zlib (CE) + paid Business | GPL-3.0 | Apache-2.0 | LGPL-2.1+ |
| Proxmox guests: create, power, migrate | ✅ create, power, snapshot, migrate within a cluster, edit settings, resize or shrink a disk with a safety copy, templates, clones and cloud-init images | ✅ everything, incl. templates, clones, cloud-init | ◐ power, migrate; create planned | ✅ incl. cross-cluster | ◐ creates VMs | — read-only | ◐ creates guests | — | — | — | — | — | — | — |
| Several clusters in one place | ✅ view and control, one card per cluster; create a container, back up, snapshot and edit settings on a remote (Command center) | — one cluster | ✅ | ✅ | — | ◐ view only | — | — | — | — | — | ◐ widgets | ? | — |
| Installs apps | ✅ over 30 guided installs, including the Arr stack wired together, website kinds, TurnKey appliances and your own templates, a Home Assistant VM, and an AI wizard; an install can be cancelled while it runs, and a cancelled or failed one is rolled back to what it made | — (container templates only) | — | ◐ cloud-init templates | ✅ | — | ✅ 700+ scripts | ✅ 360+ | ✅ 600+ | ✅ 266 | ✅ Docker app templates | — | — | — |
| Reverse proxy | ✅ NPM, Traefik, Caddy, HAProxy, Pangolin, NGINX in one table; installs NGINX, Caddy, Envoy, HAProxy | — | — | — | — | — | — | ✅ | ✅ | ✅ | — | — | — | — |
| Load balancing | ✅ evens out nodes on request, and HAProxy plug-in spreads traffic across guests | ◐ HA scheduler can rebalance | — | ✅ | — | — | — | — | — | — | — | — | — | — |
| DNS records | ✅ GoDaddy, Cloudflare | ◐ ACME DNS challenge for its own cert only | — | — | — | — | — | — | — | — | — | — | — | — |
| Certificates | ✅ issue, deploy, watch | ◐ ACME for its own nodes | ◐ own cert | ◐ own UI cert | — | ◐ expiry warnings | — | ✅ | ✅ | ✅ | — | — | — | — |
| Monitoring and alerts | ✅ Prometheus + Grafana, per-site traffic, hardware alerts (GPU not responding, hot CPU or GPU, stuck fan); Discord, Slack, Teams, ntfy, Gotify, Telegram, webhook | ◐ graphs and notification targets (incl. email, Gotify, webhook) | ◐ metrics; alerts planned | ✅ | ✅ | ✅ | — | ✅ | ✅ | ? | ◐ | ◐ status only | ◐ status only | ◐ metrics only |
| Updates for hosts and guests | ✅ one Updates page: policy file, holds and kernel pin respected, Ceph-safe, automatic install and reboots (opt-in) that also run while HyperProx is locked, choose single guests, packages or apps; updates itself and websites one by one | ◐ apt per node | ✅ hosts | ◐ rolling host updates | ✅ | ◐ alerts | ◐ per script | ◐ OS checks | ? | ◐ per app | ◐ image updates | — | — | ◐ own host |
| Backups and restores | ✅ one Backups page: jobs (make, change, run now), every backup on every storage, back up now, restore as a new guest or over the old one, single files from a backup server, the guests no job covers; restore tests for Proxmox Backup Server | ✅ jobs, backups, restores, file restore | ◐ adds Proxmox Backup Server as a remote | ? | ? | ? | ? | ? | ? | ? | ? | ? | ? | ? |
| Secrets vault | ✅ zero-knowledge Vaultwarden | — | — | — | — | — | — | — | — | — | — | — | — | — |
| Sign-in and roles | ✅ owner, admin, operator, viewer; 2FA; API tokens; OIDC and LDAP sign-in with groups mapped to roles (never unlocks the vault) | ✅ realms: LDAP, AD, OIDC, 2FA, fine-grained ACLs | ✅ + LDAP/AD/OIDC | ✅ + LDAP/OIDC, 2FA | ◐ one login + 2FA | ◐ Pro only | — | ✅ | ✅ | ? | ◐ RBAC in Business | — | ✅ + OIDC/LDAP | ◐ system accounts |
| Browser terminal | ✅ persistent tmux sessions, splits, saved layouts (SSH only: no noVNC console yet) | ✅ noVNC, xterm.js | ? | ◐ consoles | ✅ | — | — | ✅ | ✅ | ? | ✅ container console | — | ? | ✅ |
| Plug-ins for the apps you run | ✅ 29, each with its own page (see [Plug-ins](plugins/overview.md)); not compared here | — | — | ◐ plug-in system | — | — | — | — | — | — | — | ✅ 100+ read-only widgets | ✅ 91+ integrations | ◐ add-on apps |
| Websites | ✅ wizard (static, WordPress, Ghost): DNS, proxy, certificate; traffic with bots apart; Google Search figures; WordPress and Ghost updates with a snapshot and automatic rollback | — | — | — | — | — | — | ✅ | ✅ | ✅ | — | — | — | — |
| VPN / remote access | ✅ WireGuard, Tailscale, NetBird | — | — | — | ? | — | ◐ Tailscale add-on | — | — | ◐ Tailscale app | — | — | — | — |
| AI assistant | ✅ local model first, then Haiku, Sonnet, Opus with a spend cap; answers and prepares actions, nothing runs unconfirmed | — | — | — | ◐ rewrites alerts | ✅ Patrol + MCP | — | ◐ MCP | ✅ | — | — | — | ? | — |
| Try it first | ✅ live demo on invented data | — | — | ? | — | ? | — | ? | ? | ? | ? | ? | ? | ? |
| Install | one-line script | ISO | ISO | script, APT, Docker | one-line script | Docker, script, Helm | one line per app | script | script | script | Docker | Docker | Docker | distro package |

## What others do better

Being fair matters more than winning a table.

- **Proxmox web interface:** it is the hypervisor's own interface. It manages everything on a cluster,
  including templates, clones, cloud-init, SDN, firewall, Ceph, backup jobs and restores, and signs in through
  LDAP, AD and OIDC. HyperProx edits guest settings, handles templates, clones and cloud-init images, and has its own Backups page with restores, but it does not yet do the Proxmox firewall, SDN, Ceph management or a noVNC console.
- **PDM:** it is Proxmox's own product with enterprise support, and it does live migration between clusters. It also adds Proxmox Backup Server as a remote.
  It also manages SDN/EVPN across clusters and sign-in through LDAP, AD and OIDC.
- **PegaProx:** load balancing and affinity rules across clusters, import from ESXi, vCenter and XCP-ng,
  rolling updates that move guests out of the way first, SIEM forwarding and multi-tenancy.
- **ProxMenux:** tuned for a single host: a GPU passthrough and NVIDIA installer, Log2RAM, NAS VMs, and six
  languages.
- **Pulse:** the widest monitoring coverage (Proxmox VE, PBS, PMG, Docker, Kubernetes, TrueNAS) and an AI
  patrol.
- **Helper-Scripts:** the largest catalogue of Proxmox installers, and the community standard.
- **Coolify / Dokploy:** deploys straight from a git push, PR preview environments, and hundreds of templates.
- **Runtipi:** the simplest single-host app store.
- **Portainer:** the most mature manager for Docker, Swarm, Podman and Kubernetes, with registries, stacks
  from git and edge agents. It does not manage Proxmox.
- **Homepage / Homarr:** lightweight dashboards with large widget libraries and SSO.
- **Cockpit:** ships with most Linux distributions and covers storage, network and packages on one host.

## Where HyperProx is still behind

- Sign-in through LDAP or OIDC is new: there is no SAML, no SCIM and no per-guest permissions yet.
- Notifications cannot go out by email yet.
- DNS works with GoDaddy and Cloudflare only.
- Guests can move between nodes of one cluster, but not to another cluster.
- Guest settings (cores, memory, disks, network cards, mount points) are edited in HyperProx, and templates, clones and cloud-init images are handled in the Catalogue, on Storage and on the guest; bulk clones and a cloud-init editor for existing VMs are not built yet.
- The Proxmox firewall, SDN and Ceph management are not in HyperProx yet (Ceph is shown and kept safe during updates, not managed). The plan and order are in [Replacing the Proxmox web interface](roadmap/replace-proxmox-ui.md).
- Backups and restores are built, but browsing single files from a backup is marked beta and depends on Proxmox's own file-restore helper.
- The browser terminal reaches guests over SSH only: no noVNC console for a VM with no network.
- A remote cluster gets less than your own: no high availability or GPU sharing there, and no moving files between clusters beyond the first version of Send files.
- HyperProx is in beta. Numbered releases exist (`v0.10.0-beta` is the latest); you can install a release or follow `main`.

## Also in HyperProx

Things HyperProx does that the table has no row for, because the other tools are not built around them. Nothing here is a claim about what those tools can or cannot do.

- **Backups screen.** A cluster-wide page that replaces the Proxmox backup pages, with a button beside each problem (see the row above and [Backups](features/backups.md)).
- **GitLab and runners.** A GitLab plug-in shows projects, pipelines and a map of runners on the nodes they run on, with retry, cancel and pause once you allow actions. A runner can be deployed into a container on one of your nodes or on a remote cluster from the same page.
- **CrowdSec.** A plug-in that shows one website's attackers live (feed, blocks with their time running down, the community blocklist), with block, unblock and allow-list buttons. On request it installs CrowdSec in one website container, for that site only.
- **Websites.** A wizard takes a domain to a live HTTPS site (WordPress, Ghost or static) with its DNS record, proxy host and certificate. Each site has its own privacy-friendly traffic (people counted apart from bots), Google Search figures once connected, and an Updates panel for WordPress and Ghost that takes a snapshot, updates, checks the site and rolls back by itself if the check fails.
- **Catalogue installs you can stop.** A running install has Cancel; a cancelled or failed one has Roll back, which removes only what that install made (container, public name, proxy host, certificate, generated login).
- **Scheduled updates while locked.** Scheduled updates and automatic reboots run at their time while the vault is locked, with a small credential of their own that cannot open the vault.
- **Updates page.** Every node, guest, package and app in one list, one row per machine, with Ceph and high-availability safety checks before any restart.
- **Command center.** One card per cluster, with a remote cluster's own pages one click away and container creation on a remote.
- **Vault.** A built-in, stock Vaultwarden is the sign-in and holds every credential; plug-ins never see one. Actions are confirmed on the page and written to an audit log before they run.
- **Plug-ins for ASUS and MikroTik routers, QNAP, Proxmox Backup Server, the Arr stack, Plex, Home Assistant and MeshCentral** (plus Jellyfin, Immich, Nextcloud, Pi-hole and others on the [Plug-ins page](plugins/overview.md)). MikroTik changes carry a safety net that undoes them after 90 seconds unless HyperProx confirms them. MeshCentral is partial: it finds installs and updates them, but lists no devices.
- **HyperProx AI.** Answers questions about your clusters, and prepares actions that nothing runs until you confirm. It tries a local model first, then Haiku, Sonnet and Opus within a monthly spend cap.
- **Favourites and search.** Pin pages to the top of the side menu (each person has their own), and press Ctrl+K to jump to any page, plug-in, node or guest, or to run an action.
- **Security checks on every change.** HyperProx's own pipeline runs a secrets scan, a dependency audit, a static code scan and a check that private names stay out of the public repository, and blocks a change that fails any of them, besides type checks, tests and a nightly fresh-install test.

**Coming** (being built, not in `main` as finished features): static sites deployed from GitLab, progress shown during a deploy, and a per-site CrowdSec view.

## Sources

**HyperProx:** this repository (`apps/api/src/lib/notify`, `lib/clusters/guest-actions.ts`,
`lib/catalogue.ts`, `lib/roles.ts`, `lib/remote`, `lib/placement`, `lib/updates`, `lib/mikrotik-change`,
`lib/ai/operator`, `plugins/`, `config/prometheus/rules/cluster.yml`, `lib/pbs`, `lib/arr`, `lib/site-metrics`, `lib/backups`, `lib/gitlab`, `lib/crowdsec`, `lib/site-updates`, `lib/scheduler-credential`, `.gitlab-ci.yml`) and `CHANGELOG.md`.

**Proxmox VE web interface** and **Portainer** (as of writing, from their documentation):
- https://pve.proxmox.com/pve-docs/
- https://docs.portainer.io/

**Proxmox Datacenter Manager** (1.1, 2026-05-28):
- https://pdm.proxmox.com/docs/roadmap.html
- https://www.proxmox.com/en/products/proxmox-datacenter-manager/overview
- https://pdm.proxmox.com/docs/remotes.html

**PegaProx** (1.4.1, 2026-10-24):
- https://github.com/PegaProx/project-pegaprox
- https://pegaprox.com/
- https://github.com/PegaProx/project-pegaprox/releases/tag/v1.4.1

**ProxMenux** (1.2.8, 2026-11-02):
- https://github.com/MacRimi/ProxMenux
- https://raw.githubusercontent.com/MacRimi/ProxMenux/main/CHANGELOG.md

**Pulse** (6.7.0, 2026-11-02):
- https://github.com/rcourtman/Pulse

**Proxmox VE Helper-Scripts** (rolling):
- https://github.com/community-scripts/ProxmoxVE
- https://community-scripts.org/scripts?id=add-tailscale-lxc

**Coolify** (4.7.5, 2026-11-10):
- https://github.com/coollabsio/coolify
- https://coolify.io/docs/knowledge-base/notifications
- https://coolify.io/docs/core/team/roles-and-permissions
- https://coolify.io/docs/core/infrastructure/servers/web-terminal
- https://coolify.io/docs/mcp/clients/claude-code

**Dokploy** (0.31.0, 2026-11-05):
- https://github.com/Dokploy/dokploy
- https://docs.dokploy.com/docs/core/domains
- https://docs.dokploy.com/docs/core/ai
- https://raw.githubusercontent.com/Dokploy/dokploy/canary/LICENSE.MD

**Runtipi** (4.12.0, 2026-10-31):
- https://github.com/runtipi/runtipi
- https://runtipi.io/docs/learn/reverse-proxy
- https://runtipi.io/docs/apps-available

**Homepage** (2.7.0, 2026-10-23):
- https://gethomepage.dev/
- https://gethomepage.dev/widgets/services/proxmox/
- https://gethomepage.dev/widgets/services/proxmoxbackupserver/

**Homarr** (2.12.0, 2026-11-06):
- https://homarr.dev/
- https://homarr.dev/docs/integrations/proxmox

**Cockpit** (372, 2026-11-10):
- https://cockpit-project.org/
- https://github.com/cockpit-project/cockpit-machines
- https://github.com/45Drives/cockpit-file-sharing

Umbrel (PolyForm Noncommercial licence, a whole OS) and CasaOS (no release since 2024-12-19) are left out of
the table for those reasons.
