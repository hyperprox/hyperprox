# Replacing the Proxmox VE web interface: what is covered and what is next

The goal is that HyperProx is the only interface anyone needs for a Proxmox VE 9 cluster. This page compares the Proxmox VE web interface, area by area, with what HyperProx does today. Every area HyperProx adds follows the same rules: it goes through the vault and the role checks, every change asks for a confirmation that names what it will change and is written to the audit log, every problem it shows has a button that fixes it, nothing is a dead end, and it works at phone width.

**Where it stands (36 areas):** 14 covered, 15 partial, 7 missing. Backups and restores and the Firewall were the first missing areas and are now covered.

- **Covered:** you can do what the Proxmox page does without leaving HyperProx.
- **Partial:** part of it is here, or HyperProx has its own version of the same job; the gap is named.
- **Missing:** nothing yet.

## Build order

1. **Backups and restores.** Done: jobs, every backup on every storage, back up now, restore, the guests no job covers, stale numbers.
2. **Firewall.** Done: cluster, node and guest levels with options, rules, aliases, IP sets and security groups, a lock-out check before every change and an automatic undo after it.
3. **SDN.** Zones, VNets, subnets, IPAM and applying a pending change, with a preview of what the apply touches.
4. **Ceph.** Monitors, managers, OSDs, pools, CephFS and configuration, with the cluster's health checked before and after every step.
5. After those four, in this order: storage definitions, then replication, node system, network and disks, then permissions, then ACME and notifications, then cluster create and join, then the small leftovers (options, metric servers, resource mappings, cloud-init editor).

The number in the last column of the table is that order.

## The table

| Level | Proxmox VE area | HyperProx today | Status | Order |
|---|---|---|---|---|
| Datacenter | Summary, health, resource tree, search, tags | Dashboard, Infrastructure list with filters, Ctrl+K search | covered |  |
| Datacenter | Task log | Tasks on Infrastructure and each cluster; a tracked run for every long job HyperProx starts | covered |  |
| Datacenter | Backup jobs | Backups: list, make, change, turn on or off, run now, delete; stale numbers and the guests no job covers, each with a fix | covered | 1 (done) |
| Datacenter | High availability (resources, rules, status, maintenance) | High availability page with previews and plain-words consequences | covered |  |
| Datacenter | Firewall (cluster options, rules, aliases, IP sets, security groups) | Firewall page: options, rules, aliases, IP sets, security groups, a lock-out check and a 3-minute automatic undo | covered | 2 (done) |
| Datacenter | SDN (zones, VNets, subnets, IPAM, DNS, applying changes) | Nothing | missing | 3 |
| Datacenter | Ceph (status, monitors, OSDs, pools, CephFS, config, logs) | Read-only status, OSDs with latency, pools on Storage | partial | 4 |
| Datacenter | Storage definitions (add, edit, remove) | Every storage and its usage is listed; templates and ISOs can be managed; no add, edit or remove | partial | 5 |
| Datacenter | Permissions: users, groups, tokens, roles, realms, ACLs, pools, two-factor | HyperProx's own users, roles, API tokens, invitations and single sign-on; Proxmox's own users, groups, ACLs, realms and pools are not managed | partial | 7 |
| Datacenter | Replication | Nothing | missing | 6 |
| Datacenter | Cluster (create, join, links, node list) | Command center connects and watches clusters; creating or joining one is not done here | partial | 9 |
| Datacenter | Options (console, keyboard, MAC prefix, migration, tags) | Nothing | missing | 10 |
| Datacenter | ACME accounts and domains | Certificates page for the proxy and node certificates | partial | 8 |
| Datacenter | Metric servers | Bundled Prometheus and Grafana, with a one-click read-only token; no editor for Proxmox's own metric-server list | partial | 10 |
| Datacenter | Notifications (targets, matchers) | HyperProx's own channels and families (Discord, Slack, Teams, ntfy, Gotify, Telegram, webhook); Proxmox's notification targets and matchers are not edited | partial | 8 |
| Datacenter | Resource mappings (PCI, USB) | Each node's devices listed in plain words, with who uses each; no mapping management | partial | 10 |
| Node | Node summary, status, reboot and shutdown | Node tiles, drawer, reboot with a maintenance plan; no shutdown | partial |  |
| Node | Shell and console | The Deck terminal (SSH, tmux) and guest consoles | covered |  |
| Node | Updates | Updates page with pinned kernels, holds and automatic reboots | covered |  |
| Node | System: services, time, hosts, DNS, syslog | Nothing | missing | 6 |
| Node | Network (bridges, bonds, VLANs, apply) | Nothing | missing | 6 |
| Node | Disks (LVM, LVM-thin, directory, ZFS, SMART, wipe) | Nothing; the Storage page shows pools and how full they are | missing | 6 |
| Node | Certificates | Certificates page | partial | 8 |
| Guest | Create (VM, container, from template, from ISO, cloud-init base systems) | Create and Catalogue wizards | covered |  |
| Guest | Power, console, migrate, clone, convert to template, destroy | Guest drawer and Infrastructure actions, each confirmed. A VM has a noVNC screen; a container is reached over SSH only, so one that SSH cannot reach has no console here | partial |  |
| Guest | Hardware and options (CPU, memory, disks, network, devices, start-up) | Config editor with preview, read-back and undo | covered |  |
| Guest | Disk move and resize | Part of the config editor for mount points and disks; no move between storages | partial | 6 |
| Guest | Snapshots | List, make, roll back, delete | covered |  |
| Guest | Backup tab and restore | Per-guest Back up now, and restore to the same or a new number onto a chosen storage | covered | 1 (done) |
| Guest | Cloud-init editor on an existing VM | Cloud-init is set when a guest is made from the Catalogue | partial | 10 |
| Guest | Guest firewall | Firewall page, guest level: options, rules, aliases, IP sets | covered | 2 (done) |
| Guest | Guest permissions | Nothing (see Permissions) | missing | 7 |
| Storage | Backups on a storage (size, date, verify state, notes, protected, remove) | Backups: every backup-capable storage including backup server datastores | covered | 1 (done) |
| Storage | Single-file restore from a backup server snapshot | Browse and download files (beta) | covered | 1 (done) |
| Storage | ISO images and container templates | Storage page: download from Proxmox's list or a link, and remove; no upload from your computer | partial |  |
| Storage | Disk images and container volumes of a storage | Shown per guest; not listed per storage | partial | 5 |

## Rules for every new area

- Read with viewer or operator rights; change with admin rights and an in-page confirmation. An API token never confirms a change.
- Each confirmation names the guest number, job, rule or storage it acts on, and says what cannot be undone.
- A change that could lock people out or lose data previews first, is read back afterwards, and says how to undo it.
- Every problem on a page has a fix button, or says plainly who can fix it.
- Anything that would make Proxmox fail on every node (a stale number in a job, a malformed rule) is caught before it is sent.
- No area is done until it is checked on a phone-width screen.
