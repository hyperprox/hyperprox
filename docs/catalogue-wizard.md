# Catalogue install wizard

Every Catalogue app now installs through a five-step wizard: the app, its size, where it goes, its ID and
network, and a review of the exact plan. This page records why, and how the pieces fit.

## Why: the old install chose for you

Before the wizard, `POST /api/catalogue/install` with no container ID ran `createContainer` in
`apps/api/src/lib/catalogue-installer.ts`, which:

- took the ID from `GET /cluster/nextid`. Proxmox answers the lowest free ID at or above 100, so on a cluster
  that does not use 100 every install became **CT 100**;
- took the node from `preflight`: of the online nodes with a stored login, the one with the most free memory
  (`maxmem - mem`). That is nearly always the biggest node, whatever else it is doing (a GPU node included);
- put the rootfs on the first storage by a fixed type ranking, on `vmbr0` with DHCP.

The page sent only `{ recipeId }` and showed a confirm box with the size, so none of those choices were
shown or could be changed.

## Virtual machines and the apps with their own setup

A recipe's `install` is a compose file, a script, or (since Home Assistant OS) `{ kind: 'vm' }`: a virtual machine made from a
vendor disk image. The wizard's checks are the container's own (node, sizes, ID, hostname, bridge, address, naming settings);
only the storage rule changes, from "holds containers" to "holds disk images", and the template step becomes the image for the
node's processor. The job is its own list of steps (`lib/homeassistant/job.ts`): the machine through the API, the disk imported
over the node login (an API token cannot import a disk or pass a USB device in), the start, the address from the guest agent,
the first-run chores, and the plug-in connection. A failed install is cleaned up through the machine's own API, after its mark is
checked, together with its vault item and plug-in connection.

Immich and Open WebUI are Docker installs like the others with a `setup` of their own (`lib/immich/`, `lib/openwebui/`): after the
install answers they make the administrator, make HyperProx's API key, keep it in the vault, connect the plug-in (never replacing one
that already follows another instance) and read each result back. Immich reuses the Unmanic and Tdarr code for the node's hardware
and the library; Open WebUI asks Ollama for its models in the preview. A plug-in connection an install made is undone only while the plug-in still points at that install's address, and only that install's Home Assistant instance leaves the instance list. A recipe with `publishable` gets the optional public name
block in the wizard, and its `proxyAdvanced` is put in the proxy host (no upload limit and long timeouts for Immich).

## How it works now

| Step | What the person sees | Where it is decided |
|---|---|---|
| 1. App | what it is, what it needs, its first login | `catalogue.ts` (recipes now carry `minimum` and recommended `swapMb`) |
| 2. Size | cores, RAM, swap, disk, pre-filled; warns below the minimum | the recipe |
| 3. Where | every node: online, CPU and load, RAM, container storage (shared or local), guests, GPU and HA; the recommendation with a one-line reason; ineligible nodes greyed with the reason | `wizard-placement.ts` `scoreNodes` / `recommend`, fed by `readCluster` |
| 4. Name and network | ID (next free, or the ID rule), hostname, bridge, DHCP or static IP with gateway and DNS, checked as typed | `checkIdentity` |
| 5. Review | the server-held plan, every value, and what was checked | `previewInstall` |

`POST /wizard/apply` takes only `{ previewId }`. It reads the cluster again and refuses with 409, before
anything is created, if the ID, the address or the room has gone since the preview. A preview is single-use,
owner-only and expires after ten minutes. `/install` now only installs into an existing container.

### Scoring

Per eligible node: RAM left after the install, judged on the worse of what is in use and what is promised
to running guests (the sum of their maxmem), as a share and in absolute terms, with a heavy penalty below 20%
free; CPU headroom from a single reading taken now; room on the chosen storage; a bonus for shared storage
(HA can start the guest elsewhere); a penalty for a node with a discrete GPU unless the app needs or wants
one; a bonus for any GPU, integrated included, when the recipe wants one for transcoding; and a small
capped penalty per running guest. Ineligible: offline, no node login, not enough RAM in use right now, too
few cores, no container storage with room (disk x 1.2). The AI deploy template uses the same scorer and the
same next-free ID.

Rootfs storage: shared block storage first, then NFS, then local. CIFS/SMB is never offered, even when
Proxmox lists it for containers: SMB does not keep Linux ownership, special files or locks reliably.

GPUs: a discrete GPU is an NVIDIA or AMD card on the PCI bus, or a passthrough to a guest (`hostpciN`,
NVIDIA device nodes, cgroup major 195). Integrated graphics are Intel or AMD APU graphics on the PCI bus
(told apart from AMD cards by the APU code name), or `/dev/dri` given to a guest. Integrated graphics carry
no penalty for ordinary apps.

### Container ID rule

Settings → Container ID rule. **Next free** (default) or **Pattern**, built from `{node_digit}` (the trailing
number in the node name), `{ip_last2}` or `{ip_last3}` (the final octet's last two or three digits) and
literal digits. With a pattern, choosing the node and IP fills in the ID, typing an ID fills in the node and
the address digits, and a derived ID that is taken is reported, not used.

### Address checks

A static address is refused when it is in any guest config (`netN`/`ipconfigN`), reported live by a running
guest (LXC interfaces, or the QEMU guest agent where enabled), is a node's own address, or answers a ping
sent from the chosen node. A source that cannot be read is **unknown, never free**: a running guest whose
interfaces could not be read, a running VM with no guest agent, and the node list when `/cluster/status`
fails are named in `partial` and in the review. With any unknown, a static address needs an explicit
"I checked this address" tick, kept in the preview. Typing reuses one cluster read for about ten seconds
and never pings; the ping is sent on "Check address" and at preview and apply. No answer to a ping is not
proof (firewalls drop it).

### Safety

- Previews, jobs and the "ID being created" marks are kept in Postgres (`CatalogueRecord`). A job's writes
  are chained so they land in order, the job row is written before the create mark, and a failed final
  write is shown on the job. After a restart, a running job whose create mark survived is marked
  interrupted and listed under "Unfinished installs" with the same checked clean-up; a running job without
  its mark is "outcome unknown" and gets no clean-up, since it may be a finished service. A job whose
  container may still exist is never pruned. Expired previews are pruned; at most 200 are open at once.
- The "I checked this address" tick is stored with the exact unknowns it was given for; if more is unknown
  at apply, the apply is refused and the person is asked again.
- The ID is held from the create until the job settles, not just until the create returns.
- There is no one-call `/install` route: every install is preview, then apply.
- Creates go through the Proxmox API (`POST /nodes/{node}/lxc`), unprivileged with `nesting=1` only, never
  by writing a config file.
- Every wizard route is admin-only, reads included. Apply and clean-up are also confirmed on the page first
  (`roles.ts`, `lib/confirm.ts`).
- A failed or interrupted install can remove its own container: only when the job created it, the container
  still carries the job's mark in its description, and HA can be read and does not manage it. The delete
  is `purge=1` only, never `destroy-unreferenced-disks`, which would also delete older volumes named for the
  same ID. The vault item holding its generated admin login (`apps/<recipe>-<vmid>`) is deleted with it,
  only when this install created that item.

## Templates and TurnKey appliances: the same flow, from the template card

A template card (a base system, or a TurnKey appliance) is installed by the same kind of guided flow, built on the Templates wizard
(`lib/templates/wizard.ts`), which already shares this wizard's identity checks (`checkIdentity`), naming rule and vault path:

1. **Where.** The node, and the storage the template is downloaded to. The list holds only storages that are active on the node with
   container templates ticked (`storage-pick.ts`), shared first. A storage whose name suggests media, backups or a backup server is
   never listed, and Ceph data is listed last with a warning and never chosen for you. The default is the storage that already holds the
   most templates; the last choice is remembered in the browser. A template already on a storage the node can use is shown as
   downloaded (where, when) and the download is skipped. **Download only** stops after this step.
2. **Guest.** ID and address from the naming rule, name, cores, memory and disk (a TurnKey appliance's size comes from a small table,
   otherwise the standard 1 core / 1 GB / 8 GB), disk storage, bridge, unprivileged, start at boot. For a TurnKey appliance also the
   admin email, the domain and whether security updates run at first boot.
3. **Review**, then **Install**. The plan lists every step and is held server-side; the page sends only its id.
4. **Progress.** Check, download (from Proxmox's own list, checksum checked by Proxmox), vault, create, first-boot answers, start, wait
   for first boot, health check. The download step is skipped when the file is already there.
5. **The end screen.** Open the app, show the login (read from the vault on request, for 30 minutes after the install), and "Give it an
   address", which runs the same proxy host, DNS record and certificate steps as the Websites page (`runPublish`) and undoes them if
   any step fails.

**TurnKey first boot.** TurnKey asks its questions on the console the first time it boots. HyperProx writes TurnKey's own preseed
file, `/etc/inithooks.conf`, into the stopped container's disk (`pct mount` on the node, owned by the container's root, mode 0600) with
`ROOT_PASS`, `DB_PASS`, `APP_PASS`, `APP_EMAIL`, `APP_DOMAIN`, `SEC_UPDATES` and `HUB_APIKEY=SKIP`, then starts it. The passwords are
generated, saved in the vault before the container exists, and travel only on the stdin of the node's shell, never on a command line or
in the job log. After the start HyperProx looks inside: first boot is done when the preseed file has been consumed (or the app already
answers and the root password is the new one), and the check passes when the app answers on 443 or 80 and the root account's hash
matches the generated password. A key only one appliance reads can be passed as an extra preseed key.

**A failed install.** The container, if it was made, is left in place and named. "Remove what it made" stops and destroys it with its
disks, but only while its description still carries this job's mark; it also takes out the HA and backup-job entries the job added, the
vault login it made and any public name it made. A job that made nothing says so.

**Cancel and roll back.** A running install has Cancel (`POST /api/catalogue/wizard/jobs/:id/cancel`). It sets a flag that is read only
where a step is about to start, so a step is never cut short; the job reads "running" (so a deploy keeps waiting) until the
roll-back has finished. The roll-back (`rollBackJob`, also `POST .../rollback` for a failed, interrupted or half-rolled-back job)
works from the job's journal and shows its own steps: check the container is this job's own (mark, node, type, not under HA), remove
the public names in the ledger, stop and destroy the container, undo the NAS mount, disconnect the plug-in it connected, delete the
vault login it created. Anything the install reused (a DNS record that existed, a vault item from before) is not in the journal and is
never touched; the certificate this install requested is removed after its proxy host, only when no other host uses it (otherwise it is kept and the step says so). A step that fails does not stop the others (except that nothing
is removed when the container cannot be proven to be the job's); the summary says exactly what is still there, and running the roll-back
again continues from what the journal still lists. Both routes are admin-only and confirmed on the page, which writes the audit entry.
An install past its last safe point (it is finishing or setting up extras) can no longer be cancelled. When a site this install made is
deleted from Websites, its container and its backup-job entries are ticked by default (the hostname is still typed).
