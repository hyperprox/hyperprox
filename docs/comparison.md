# How HyperProx compares

As of **25 December 2026**. HyperProx's column was checked that day against the code on `main` (commit `8525a82b`).

The Proxmox web interface, Proxmox Datacenter Manager, ProxCenter, PegaProx, Pulse, Portainer and Unraid were read on
their own sites, documentation and repositories the same day. The small numbers link to the page a cell comes from.
The tools in the last table were last read in November 2026 and were **not** re-read, so those cells can be out of date.

We read their pages. We did not install and test the other tools. If a cell is wrong, open an issue with a link and it
will be corrected.

**Key**

- ✅ yes
- ◐ partly; the note says which part
- — we found no mention of it on the pages we read. That is not proof that the tool cannot do it.
- ? we could not confirm it either way

In HyperProx's column, — means HyperProx does not have it.

## The short version

- **HyperProx** looks after your Proxmox clusters and the layer around them: guests, backups, firewall, updates, apps,
  websites, proxy, DNS, certificates and the services you run. It sits behind a built-in vault.
- The **Proxmox web interface** is the complete one. HyperProx has nothing yet for SDN or replication, shows Ceph but
  does not manage it, and does not manage Proxmox's own users. Keep both.
- **Proxmox Datacenter Manager (PDM)**, **ProxCenter** and **PegaProx** manage many clusters. All three can move guests
  between clusters (in ProxCenter's paid edition). HyperProx cannot.
- **Pulse** watches. **Portainer** manages containers. **Unraid** is an operating system for one server.

Many people will run HyperProx beside one of these, not instead of it.

## Proxmox managers

| | HyperProx | Proxmox web interface | PDM 1.2 | ProxCenter 1.6 | PegaProx 1.6 |
|---|---|---|---|---|---|
| Licence and price | AGPL-3.0, free, no paid edition | AGPL-3.0, free; paid support [¹][w-guide] | AGPL-3.0, free; paid support [¹][d-intro] | Community: AGPL-3.0, free [¹][c-licence]. Enterprise: yearly licence, price on request [²][c-price] | AGPL-3.0, free, no paid tier; paid support [¹][g-site] |
| Create guests | ✅ [containers and VMs](features/infrastructure.md) on your own cluster; containers only on a remote one | ✅ [¹][w-vm] | — detailed set-up stays in each cluster's own interface [¹][d-intro] | ✅ [¹][c-inv] | ✅ [¹][g-api] |
| Edit, snapshot, migrate in a cluster | ✅ [with a preview and a history](features/infrastructure.md); no migrate on a remote | ✅ [¹][w-vm] | ◐ common settings, snapshots, migrate [¹][d-road] | ✅ [¹][c-inv] | ✅ [¹][g-readme] |
| Act on many guests at once | ◐ add several to a backup job | ✅ start, shut down, migrate [¹][w-gui] | ✅ start, shut down, hibernate, migrate [¹][d-road] | ✅ power actions [¹][c-inv] | ✅ migrate, restore [¹][g-api] |
| Move a guest to another cluster | — | ◐ with a command [¹][w-guide] | ✅ [¹][d-intro] | ◐ Enterprise [¹][c-cmp] | ✅ [¹][g-readme] |
| Import from VMware and others | — | ✅ ESXi [¹][w-vm] | — | ◐ Enterprise: ESXi, XCP-ng, Nutanix, Hyper-V [¹][c-cmp] | ✅ ESXi, XCP-ng [¹][g-readme] |
| Several clusters | ✅ [Command center](features/command-center.md); a remote gets fewer features than your own | — one cluster | ✅ with folders and rights per folder [¹][d-road] | ✅ [¹][c-cmp] | ✅ [¹][g-readme] |
| Consoles in the browser | ✅ a VM's screen (noVNC), and [SSH with lasting tmux sessions](features/terminal.md), split panes and files; none for a container that SSH cannot reach | ✅ noVNC, SPICE, xterm.js [¹][w-gui] | ✅ noVNC, xterm.js; needs Proxmox VE 9.1 [¹][d-road] | ✅ noVNC, SPICE [¹][c-readme] | ✅ noVNC, xterm.js [¹][g-readme] |
| High availability | ✅ [rules, homes, maintenance](features/infrastructure.md), on your own cluster only | ✅ [¹][w-ha] | ◐ shows its state [¹][d-road] | ? | ✅ its own, with fencing [¹][g-readme] |
| Load balancing between nodes | ✅ [a plan on request; automatic is off by default](features/load-balancing.md) | ✅ for HA guests [¹][w-ha] | — | ◐ Enterprise [¹][c-cmp] | ✅ also across clusters [¹][g-readme] |
| Firewall | ✅ [cluster, node and guest](features/firewall.md), with a lock-out check and an automatic undo | ✅ [¹][w-fw] | ◐ shows its state; managing it is planned [¹][d-road] | ✅ [¹][c-readme]; micro-segmentation is Enterprise [²][c-cmp] | ✅ cluster and guest [¹][g-api] |
| SDN | — | ✅ [¹][w-sdn] | ◐ EVPN zones and VNets across clusters [¹][d-sdn] | ✅ [¹][c-cmp] | ✅ also across clusters [¹][g-api] |
| Ceph | ◐ [shows status, OSDs and pools](features/storage-and-monitoring.md); restarts are kept safe during updates | ✅ [¹][w-ceph] | ◐ status, OSD flags, OSDs in and out [¹][d-road] | ◐ detailed monitoring [¹][c-ceph] | ✅ monitors, OSDs, pools, mirroring [¹][g-api] |
| Backups | ✅ [jobs, every backup, restore; single files (beta)](features/backups.md); on a remote, through the [Proxmox Backup Server plug-in](plugins/proxmox-backup-server.md) | ✅ [¹][w-backup] | ◐ Proxmox Backup Server health and contents; an overview of jobs is planned [¹][d-road] | ✅ jobs, restore, single files [¹][c-backup] | ✅ schedule and manage [¹][g-readme]; restore, single files [²][g-api] |
| Restore tests | ✅ [by hand or on a schedule](plugins/proxmox-backup-server.md), with Proxmox Backup Server | — | — | ◐ Enterprise [¹][c-cmp] | ◐ experimental [¹][g-readme] |
| Replication and site recovery | — | ◐ replication inside a cluster [¹][w-guide] | — planned [¹][d-road] | ◐ Enterprise [¹][c-cmp] | ✅ [¹][g-readme] |
| Updates | ✅ [nodes, guests, Compose projects and apps](features/updates.md), with HA and Ceph checks, by hand or on a schedule | ◐ one node at a time [¹][w-guide] | ◐ packages on nodes [¹][d-road] | ◐ Enterprise: rolling node updates [¹][c-cmp] | ✅ rolling node updates [¹][g-readme] |
| Alerts | ✅ [Discord, Slack, Teams, ntfy, Gotify, Telegram, webhook](notifications.md); no email | ✅ email, Gotify, webhook [¹][w-notify] | — planned [¹][d-road] | ◐ Community colours the gauges; rules and messages are Enterprise [¹][c-alerts] | ✅ Slack, Discord, Teams, ntfy, webhook, browser push [¹][g-readme] |
| Sign-in | ✅ vault account with two-factor; [OIDC and LDAP](features/sso.md) | ✅ LDAP, AD, OIDC, two-factor [¹][w-users] | ✅ LDAP, AD, OIDC, two-factor [¹][d-access] | ◐ local with two-factor [¹][c-2fa]; OIDC and LDAP are Enterprise [²][c-cmp] | ✅ LDAP, OIDC, TOTP, hardware keys [¹][g-readme] |
| Rights | ◐ four roles for all of HyperProx; none per guest or cluster | ✅ per object [¹][w-users] | ✅ per folder, remote and guest [¹][d-road] | ◐ Enterprise: roles and tenants [¹][c-cmp] | ✅ custom roles, per VM, tenants [¹][g-readme] |
| Secrets vault | ✅ [built-in Vaultwarden](security-model.md); HyperProx locks itself | — | — | — | ◐ encrypted database, not a vault [¹][g-readme] |
| CVE scan, config drift, compliance | — | — | — | ◐ Enterprise [¹][c-cmp] | ✅ [¹][g-readme] |
| Reverse proxy, DNS and certificates for your apps | ✅ [proxies and DNS](features/proxy-and-dns.md), [certificates](certificates.md) | ◐ certificates for its nodes [¹][w-guide] | ◐ its own certificate [¹][d-intro] | ◐ its own certificate [¹][c-https] | ◐ certificates [¹][g-readme] |
| Installs apps and websites | ✅ [34 guided installs](catalogue.md), [four kinds of website](features/websites.md), TurnKey appliances | ◐ container templates [¹][w-ct] | — | ◐ cloud images [¹][c-tpl]; Kubernetes is a paid add-on [²][c-cmp] | ◐ cloud images [¹][g-readme] |
| Plug-ins for services you run | ✅ [30](plugins/overview.md) | — | — | — | ◐ a few, such as TrueNAS and Docker Swarm [¹][g-readme] |
| AI assistant | ✅ [local or cloud model](features/ai-assistant.md); nothing runs until you confirm | — | — | ◐ Enterprise [¹][c-cmp]; local or cloud model [²][c-ai] | — |
| Survives the loss of its own machine | — it is one container | ✅ every node serves it [¹][w-gui] | — planned [¹][d-road] | ◐ paid add-on [¹][c-cmp] | ✅ up to four copies [¹][g-readme] |
| Live demo | ✅ [demo.hyperprox.dev](https://demo.hyperprox.dev) | ? | ? | ✅ [¹][c-demo] | ✅ [¹][g-site] |

## Monitoring, containers and home servers

These solve a different problem, so the rows are different too.

| | HyperProx | Pulse 6.11 | Portainer 2.45 | Unraid 7.4 |
|---|---|---|---|---|
| What it is | Manages Proxmox and what runs on it | Monitors Proxmox, Docker, Kubernetes, TrueNAS and hosts [¹][p-readme] | Manages Docker, Swarm, Podman and Kubernetes [¹][t-readme] | An operating system for a home server: storage, containers, VMs [¹][n-product] |
| Licence and price | AGPL-3.0, free | MIT, free [¹][p-readme]. Pro $79 a year, Business $399 a year [²][p-pro] | Community: zlib, free, not intended for production [¹][t-readme]. Business from $1,045 a year [²][t-price], or free for three nodes [³][t-three] | Paid once: $49, $109 or $249; 30-day trial [¹][n-buy] |
| Manages Proxmox | ✅ | — it watches it [¹][p-readme] | — | — it is used in place of Proxmox |
| Monitoring and alerts | ✅ [Prometheus and Grafana](features/monitoring.md); no email | ✅ 90 days of history [¹][p-pro]; email, Discord, Slack, Telegram, ntfy, Gotify, Pushover, PagerDuty, webhook [²][p-readme] | ◐ Business: Slack, Teams, email, webhook [¹][t-alerts] | ✅ browser, email, other services [¹][n-settings] |
| Installs apps | ✅ [34 guided installs](catalogue.md) | — | ✅ app templates [¹][t-templates] | ✅ "10,000+ apps and plugins" [¹][n-buy] |
| Docker containers | ◐ installs apps with Compose and updates them; not a container manager | ◐ watches [¹][p-readme] | ✅ [¹][t-readme] | ✅ [¹][n-product] |
| Virtual machines | ✅ on Proxmox | ◐ watches [¹][p-readme] | — | ✅ on the server itself, with snapshots and clones [¹][n-vm] |
| Backups | ✅ [guests](features/backups.md) | ◐ finds missing, old and failed ones [¹][p-readme] | ◐ its own settings [¹][t-backup] | ◐ its boot drive, to Unraid's cloud [¹][n-connect] |
| Updates | ✅ [nodes, guests, apps](features/updates.md) | ◐ tells you [¹][p-pro] | ◐ shows new images; automatic updates from Git are listed for Business [¹][t-features] | ✅ itself [¹][n-update] |
| Sign-in and rights | ✅ OIDC, LDAP, four roles | ◐ OIDC and SAML are free; custom roles and the audit log are Pro [¹][p-pro] | ◐ LDAP [¹][t-ldap], OAuth [²][t-oauth]; roles are Business [³][t-roles] | ◐ one administrator [¹][n-users]; OIDC sign-in [²][n-oidc] |
| Remote access | ✅ [WireGuard, Tailscale, NetBird](features/vpn.md) | — bring your own VPN [¹][p-pro] | ? | ✅ Tailscale [¹][n-product], WireGuard [²][n-wg] |
| AI | ✅ [answers, and prepares actions](features/ai-assistant.md) | ✅ Patrol checks; investigating and fixing are Pro [¹][p-pro] | ◐ an MCP server for your own AI tool [¹][t-mcp] | ? |
| Live demo | ✅ [demo.hyperprox.dev](https://demo.hyperprox.dev) | ✅ [¹][p-demo] | ? | — a 30-day trial [¹][n-buy] |

## What others do better

- **Proxmox web interface:** it covers every feature of the cluster, on every node, with nothing extra to install. It has
  SDN, Ceph set-up, replication, rights per object, ESXi import and email alerts. HyperProx has none of these.
- **PDM:** it comes from Proxmox, with paid support. It moves running guests between clusters, runs bulk actions, sets
  Ceph flags, manages subscription keys and serves automated installs.
- **ProxCenter:** it is built for companies. The free edition has SDN and a cloud image catalogue. The paid one adds site
  recovery, micro-segmentation, imports from four other platforms, CVE scans, compliance checks and customer portals.
- **PegaProx:** it goes deep on the hypervisor for no money: SDN, Ceph, imports from ESXi and XCP-ng, replication
  between clusters, CVE scans, rights per VM and hardware-key sign-in. It speaks ten languages and can run as four copies.
- **Pulse:** it is lighter. It asks for 1 GB of memory and a read-only token; HyperProx's container gets 8 GB. It watches
  more kinds of machine and sends email.
- **Portainer:** it is a real container manager, with registries, stacks, Swarm and Kubernetes. HyperProx is not.
- **Unraid:** it suits one box with a mix of drive sizes, and has a far larger app library.
- **ProxMenux:** tuned for one host, with a GPU passthrough and NVIDIA installer, and six languages.
- **Helper-Scripts:** the largest set of Proxmox installers here.
- **Coolify and Dokploy:** deploy straight from a git push, with preview environments and hundreds of templates.
- **Homepage and Homarr:** light dashboards with many more widgets.
- **Cockpit:** comes with many Linux distributions and looks after storage, network and packages on one machine.

## Where HyperProx is behind

- No SDN, no replication, and no Ceph management beyond safe restarts during updates.
- Guests cannot move to another cluster, and nothing imports from VMware.
- Four roles cover the whole of HyperProx. There are no rights per guest or per cluster, no SAML and no SCIM.
- No email notifications.
- No starting, stopping or moving many guests at once.
- DNS works with GoDaddy and Cloudflare only.
- A remote cluster gets less than your own: no high availability, no VM creation and no Backups page.
- A container that SSH cannot reach has no console here. A VM does.
- A disk cannot be moved to another storage, and an existing VM's cloud-init settings cannot be edited.
- HyperProx is one container. While it is down you cannot use it; your guests keep running.
- It is still in beta, and there is no paid support.

The full list against the Proxmox web interface is in [Replacing the Proxmox web interface](roadmap/replace-proxmox-ui.md).

## Other tools, read in November 2026

Not re-read for this update. Each tool's sources are listed under the table.

| | ProxMenux | Helper-Scripts | Coolify | Dokploy | Runtipi | Homepage | Homarr | Cockpit |
|---|---|---|---|---|---|---|---|---|
| Licence | GPL-3.0 | MIT | Apache-2.0 | Apache-2.0 + proprietary dir | GPL-3.0 | GPL-3.0 | Apache-2.0 | LGPL-2.1+ |
| Proxmox guests | ◐ creates VMs | ◐ creates guests | — | — | — | — | — | — |
| Installs apps | ✅ | ✅ 700+ scripts | ✅ 360+ | ✅ 600+ | ✅ 266 | — | — | — |
| Reverse proxy and certificates | — | — | ✅ | ✅ | ✅ | — | — | — |
| Monitoring and alerts | ✅ | — | ✅ | ✅ | ? | ◐ status only | ◐ status only | ◐ metrics only |
| Updates | ✅ | ◐ per script | ◐ OS checks | ? | ◐ per app | — | — | ◐ own host |
| Sign-in and roles | ◐ one login + 2FA | — | ✅ | ✅ | ? | — | ✅ + OIDC/LDAP | ◐ system accounts |
| Browser terminal | ✅ | — | ✅ | ✅ | ? | — | ? | ✅ |
| Widgets or plug-ins | — | — | — | — | — | ✅ 100+ | ✅ 91+ | ◐ add-on apps |
| VPN | ? | ◐ Tailscale add-on | — | — | ◐ Tailscale app | — | — | — |
| AI | ◐ rewrites alerts | — | ◐ MCP | ✅ | — | — | ? | — |

- **ProxMenux** 1.2.8: [repository](https://github.com/MacRimi/ProxMenux), [changelog](https://raw.githubusercontent.com/MacRimi/ProxMenux/main/CHANGELOG.md)
- **Helper-Scripts**: [repository](https://github.com/community-scripts/ProxmoxVE), [Tailscale add-on](https://community-scripts.org/scripts?id=add-tailscale-lxc)
- **Coolify** 4.7.5: [repository](https://github.com/coollabsio/coolify), [notifications](https://coolify.io/docs/knowledge-base/notifications), [roles](https://coolify.io/docs/core/team/roles-and-permissions), [terminal](https://coolify.io/docs/core/infrastructure/servers/web-terminal), [MCP](https://coolify.io/docs/mcp/clients/claude-code)
- **Dokploy** 0.31.0: [repository](https://github.com/Dokploy/dokploy), [domains](https://docs.dokploy.com/docs/core/domains), [AI](https://docs.dokploy.com/docs/core/ai), [licence](https://raw.githubusercontent.com/Dokploy/dokploy/canary/LICENSE.MD)
- **Runtipi** 4.12.0: [repository](https://github.com/runtipi/runtipi), [reverse proxy](https://runtipi.io/docs/learn/reverse-proxy), [apps](https://runtipi.io/docs/apps-available)
- **Homepage** 2.7.0: [site](https://gethomepage.dev/), [Proxmox widget](https://gethomepage.dev/widgets/services/proxmox/), [Proxmox Backup Server widget](https://gethomepage.dev/widgets/services/proxmoxbackupserver/)
- **Homarr** 2.12.0: [site](https://homarr.dev/), [Proxmox integration](https://homarr.dev/docs/integrations/proxmox)
- **Cockpit** 372: [site](https://cockpit-project.org/), [machines](https://github.com/cockpit-project/cockpit-machines), [file sharing](https://github.com/45Drives/cockpit-file-sharing)

## Sources

Read on 25 December 2026. Versions were the newest stable release that day.

- **Proxmox VE** 9.3.1 documentation: [administration guide][w-guide], [interface][w-gui], [virtual machines][w-vm],
  [containers][w-ct], [high availability][w-ha], [firewall][w-fw], [SDN][w-sdn], [Ceph][w-ceph], [backups][w-backup],
  [notifications][w-notify], [users][w-users]
- **Proxmox Datacenter Manager** 1.2.2 documentation: [introduction][d-intro], [roadmap and release notes][d-road] (1.2
  came out on 2 December 2026), [SDN][d-sdn], [access control][d-access]
- **ProxCenter** 1.6.0 (12 December 2026): [comparison][c-cmp], [pricing][c-price], [README][c-readme],
  [Community licence][c-licence], and the documentation pages linked in the table. Its comparison page has a PDM column
  too; we used PDM's own documentation instead.
- **PegaProx** 1.6.0 (15 December 2026): [README][g-readme], [site][g-site], [API description][g-api]
- **Pulse** 6.11.0 (22 December 2026): [README][p-readme], [plans][p-pro]
- **Portainer** 2.45.6 (17 December 2026): [README][t-readme], [pricing][t-price], [features][t-features], and the
  documentation pages linked in the table
- **Unraid** 7.4.1 (20 November 2026): [product page][n-product], [prices][n-buy], and the documentation pages linked in
  the table

[w-guide]: https://pve.proxmox.com/pve-docs/pve-admin-guide.html
[w-gui]: https://pve.proxmox.com/pve-docs/chapter-pve-gui.html
[w-vm]: https://pve.proxmox.com/pve-docs/chapter-qm.html
[w-ct]: https://pve.proxmox.com/pve-docs/chapter-pct.html
[w-ha]: https://pve.proxmox.com/pve-docs/chapter-ha-manager.html
[w-fw]: https://pve.proxmox.com/pve-docs/chapter-pve-firewall.html
[w-sdn]: https://pve.proxmox.com/pve-docs/chapter-pvesdn.html
[w-ceph]: https://pve.proxmox.com/pve-docs/chapter-pveceph.html
[w-backup]: https://pve.proxmox.com/pve-docs/chapter-vzdump.html
[w-notify]: https://pve.proxmox.com/pve-docs/chapter-notifications.html
[w-users]: https://pve.proxmox.com/pve-docs/chapter-pveum.html
[d-intro]: https://pdm.proxmox.com/docs/introduction.html
[d-road]: https://pdm.proxmox.com/docs/roadmap.html
[d-sdn]: https://pdm.proxmox.com/docs/sdn-integration.html
[d-access]: https://pdm.proxmox.com/docs/access-control.html
[c-cmp]: https://proxcenter.io/comparison
[c-price]: https://proxcenter.io/pricing
[c-readme]: https://github.com/adminsyspro/proxcenter-ui
[c-licence]: https://github.com/adminsyspro/proxcenter-ui/blob/main/LICENSE
[c-inv]: https://docs.proxcenter.io/infrastructure/inventory
[c-ceph]: https://docs.proxcenter.io/infrastructure/ceph
[c-backup]: https://docs.proxcenter.io/operations/backups
[c-alerts]: https://docs.proxcenter.io/operations/alerts
[c-2fa]: https://docs.proxcenter.io/security/two-factor-authentication
[c-https]: https://docs.proxcenter.io/settings/https
[c-tpl]: https://docs.proxcenter.io/automation/templates
[c-ai]: https://docs.proxcenter.io/settings/ai
[c-demo]: https://demo.proxcenter.io/
[g-readme]: https://github.com/PegaProx/project-pegaprox
[g-site]: https://pegaprox.com/
[g-api]: https://github.com/PegaProx/project-pegaprox/blob/main/docs/openapi.json
[p-readme]: https://github.com/rcourtman/Pulse
[p-pro]: https://github.com/rcourtman/Pulse/blob/main/docs/PULSE_PRO.md
[p-demo]: https://demo.pulserelay.pro
[t-readme]: https://github.com/portainer/portainer
[t-price]: https://www.portainer.io/pricing
[t-three]: https://www.portainer.io/take-3
[t-features]: https://www.portainer.io/features
[t-alerts]: https://docs.portainer.io/user/alerting
[t-templates]: https://docs.portainer.io/user/docker/templates/application
[t-backup]: https://docs.portainer.io/admin/settings/general
[t-ldap]: https://docs.portainer.io/admin/settings/authentication/ldap
[t-oauth]: https://docs.portainer.io/admin/settings/authentication/oauth
[t-roles]: https://docs.portainer.io/admin/user/roles
[t-mcp]: https://docs.portainer.io/advanced/portainer-mcp-server
[n-product]: https://unraid.net/product
[n-buy]: https://account.unraid.net/buy
[n-settings]: https://docs.unraid.net/unraid-os/getting-started/set-up-unraid/customize-unraid-settings/
[n-vm]: https://docs.unraid.net/unraid-os/using-unraid-to/create-virtual-machines/vm-setup/
[n-connect]: https://docs.unraid.net/unraid-connect/overview-and-setup/
[n-update]: https://docs.unraid.net/unraid-os/updating-unraid/
[n-users]: https://docs.unraid.net/unraid-os/system-administration/secure-your-server/user-management/
[n-oidc]: https://docs.unraid.net/API/oidc-provider-setup/
[n-wg]: https://docs.unraid.net/unraid-os/system-administration/secure-your-server/wireguard/
