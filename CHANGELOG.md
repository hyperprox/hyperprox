# Changelog

What's new in HyperProx, newest first. Each entry is dated; HyperProx is in beta. Releases are numbered from
0.9.0-beta on, and an entry can land on `main` (the "Developer: track main" channel) before the next release.

The same entries are on [hyperprox.dev/changelog.html](https://hyperprox.dev/changelog.html), with an RSS feed at
[hyperprox.dev/feed.xml](https://hyperprox.dev/feed.xml), and HyperProx shows the ones that are new to you on
Updates → HyperProx before you install an update.

<!--
How to write an entry (read this before adding one):

  ## YYYY-MM-DD — Short title
  ### New | Improved | Fixed | Before you update
  - One plain-English line: what changed for the person using HyperProx, and why it matters.
    No file names, routes, settings keys or jargon. The website and the app show only these lines.
    - Technical: optional, indented one level under its line. Routes, files, migrations, flags.
      Shown on GitHub only; the website, the RSS feed and the app's update screen leave these out.

Write it by hand. Never paste commit messages. Keep "Before you update" for things a person must
know or do before they install. Newest entry at the top.
-->

## Unreleased — Automatic updates and restarts work while HyperProx is locked
### Fixed
- **Known security holes are closed in the programs that run beside HyperProx.** Grafana, Prometheus, the database, the cache and the Proxmox metrics reader move to fixed versions. Attackers are already using two of the holes: one in Grafana and one in the database's image. Grafana and Prometheus update by themselves. For the other three, run these once after the update, on the HyperProx machine, in its folder: `docker compose up -d postgres redis`, and, if you use the Proxmox metrics reader, `docker compose --profile pve-metrics up -d pve-exporter`. HyperProx pauses for a few seconds while the database restarts.
  - Technical: Grafana 13.0.1 → 13.3.4 (CVE-2026-111497, CVE-2026-142621; SQL expressions are switched off), Prometheus 3.11.2 → 3.16.0, PostgreSQL 16.13 → 16.16 (CVE-2026-125350 in libxslt), Redis 7.4.8 → 7.4.12, prometheus-pve-exporter 3.8.3 → 3.12.0. Overrides for node-forge, cross-spawn, brace-expansion, postcss, postcss-selector-parser, browserslist, baseline-browser-mapping, nanoid, source-map-js.
- **Making a disk smaller is taken out.** Proxmox can only do it by deleting the container and restoring a backup, and HyperProx cannot prove first that the backup has everything: files a node or a container leaves out of backups would be lost. Making a disk bigger stays. To get a smaller disk, restore a backup as a new guest, check it, and remove the old one yourself.
  - If an earlier version kept a backup from this, HyperProx now leaves it alone and shows its name on the container's page. It no longer removes one after 7 days. You can put that notice away.
  - Technical: `guest-shrink.ts` and its routes are gone; `shrink-leftovers.ts` only reads the old job file. `guest-lock.ts` allows one change per guest at a time.
- **Stopping, shutting down or restarting a guest now asks first.** One click used to do it at once. A plain message says what will happen; there is no password. For the guest HyperProx itself runs in, it says HyperProx goes offline and can only be started again from Proxmox; it now knows that guest by its network card, not its name, and also in a cluster you added. Starting a guest is still one click.
  - Technical: `confirmPower` in the infra, proxmox and clusters power routes and `PUT /api/infra/ha/:sid`; API tokens are not asked. `confirm.alwaysShow` shows the shared dialog even after a page's own.
- **A Proxmox task that ends with warnings counts as done, everywhere.** It could be shown as failed: a restore, a move, a restore test, or the last backup of a guest. A moment without an answer from Proxmox no longer fails a task that is still running.
  - Technical: `lib/pve-task.ts` is the one task waiter and the one reading of a task's exit status.
- **"Restore over this guest" is paused** until it has been proved on real servers: a restore that stops halfway can leave a guest without its disks. Restoring a backup as a new guest works as before.
  - Technical: `HYPERPROX_RESTORE_OVER=1` switches it on for testing. A safety backup with warnings stops it, a container with disks on more than one storage needs a choice, and a request without an answer is looked for during an hour and never reported as "not started". It is rewritten to be much smaller: the guest must be off and stays off, the current state is always backed up first (protected), and nothing is stopped, started or handed to HA. `pbs/guest-backups/over-checks.ts` and `over.ts`; the only thing kept over a restart is `JobRec.over`, the one restore Proxmox was asked for.
  - While such a restore runs, or HyperProx still looks for it, HyperProx's own pages and Updates do not start, change or update that guest, and no server is restarted. *Stop looking* ends the search early; the last message says how to see whether the restore worked, and the command that puts the state from before back when it did not. A script on a server is not checked by HyperProx: while the restore runs, Proxmox's own lock on the guest refuses it.
  - Technical: `refuseDuringRestore` in the Proxmox client refuses every write to that guest (409 `busy`). While the feature is paused, a database that cannot be read, or gives no answer in 2.5 seconds, refuses nothing; Updates counts the job as a running task. Both read the job from the database, so a restart of HyperProx does not lift it.
- **HyperProx no longer guesses when it cannot tell which guest it runs in.** If Proxmox did not answer for a moment, HyperProx took that as "not this one". Now a change to the VPN of a guest it could not rule out is refused, with the reason; try again a minute later. Stopping, shutting down or restarting such a guest says that HyperProx could not check. Updates does not update or restart it and says so in the plan. A server that HyperProx may run on is never restarted by an automatic run, a rolling reboot or *Restart everything*; by hand it is, after a warning. Nothing changes when HyperProx runs on a machine of its own, or when a server is switched off.
  - Updates now finds HyperProx's own guest by its network card, not by its name. `self: vmid` in the update rules still decides when it is set.
  - Technical: `askOwn` in `lib/guest-resolve.ts` is the one look; `OwnGuestUnknown.maybe` holds the guests it could be. A guest Proxmox gives no state for counts as running unless its node is off. A certain answer is kept for 10 minutes, "could not tell" never, and a restart asks again first. In another cluster only the network card counts. `updates/self-guest.ts` asks through the run's own executor, so it also works while HyperProx is locked.
- **HyperProx tells you when a server stops answering during a restore or a backup.** The job says so after about three minutes and goes on watching, instead of waiting without a word.
- **Moving a running container asks first**, also in the API: Proxmox stops it, moves it and starts it again. API tokens are not asked.
- **Restarting a server from Updates no longer cuts off a restore, a move or another task in Proxmox.** HyperProx only looked for backups, and even a running backup was not recognised. Now any task on any node, consoles apart, makes the restart wait, also an automatic one. If the task does not end in time, the restart is put off and the message names the task, its guest and how long it has been running.
  - Technical: `/nodes/<node>/tasks` gives a running task the status `RUNNING`, which was read as finished; `runningTasks` replaces the vzdump-only check in every restart path, and the script that restarts HyperProx's own node asks the same.
- **A guest that is being restored, moved, cloned or backed up is no longer updated at the same time.** Its update is skipped with the reason.
- **A server restart that is called off at the last moment turns HA maintenance and Ceph's noout off again.** Before, one read that failed could leave both on. If one of them cannot be turned off, the reason now says so. Cancel, and the end of the restart window, now also count during the last wait before the restart.
- **A backup that is still running no longer shows as "Backup failed" in a guest's history.**
- **Stopping or restarting the service that keeps HyperProx unlocked no longer hangs now and then.** It could miss the stop and keep the unlocked state in memory until something else happened or the system ended it.
  - Technical: `bin/hyperprox-keyholder` could sleep through a SIGTERM that landed just before its wait; `set_wakeup_fd` now ends that wait. The program changed, so `bin/install-keyholder` restarts it. Its unit now has `TimeoutStopSec=5`; a change to the unit alone never restarts it.
- **After a start the dashboard shows Grafana as "starting" for up to five minutes, not as a problem.** The first start of Grafana takes a few minutes. If it has still not answered then, that is shown as a problem as before.
- **A new install no longer stops halfway in an ordinary terminal.** The install command could end at step 5 with "COLORTERM: unbound variable" and remove what it had made. If that happened to you, run the same command again.
- **The installer for inside a container no longer goes ahead on a Proxmox server itself.** Pasted there, it warned and then put Docker on the server without waiting for an answer. It now stops, changes nothing, and gives the command that makes a container for HyperProx.
  - Technical: `install.sh` refuses where `pveversion` or `/etc/pve` exists; `--on-proxmox-node` overrides, also to run it again for a HyperProx that already lives on a node.
- **The key HyperProx adds to your Proxmox servers always gets a line of its own.** If the last key in the list had no line end, HyperProx's key landed on the same line. It then did not work, and deleting "its line" would have deleted your own key too. An install that fails now also takes its key out again in every case.
  - If you installed an earlier version and want to remove its key, see "Node login" in the install guide first.
  - Technical: `ak_add` and `ak_remove` in `bootstrap.sh`; the file is compared after each write and put back if it differs.
- **An older Proxmox that cannot make a Debian 13 container is told so at the start,** with the command that updates it. Before, the install stopped halfway and cleaned up.
  - Technical: needs pve-container 6.0.10 on Proxmox 9, 5.3.1 on Proxmox 8. Where a Debian 12 template is to be had, that one is used instead.
- **An older Proxmox on which Docker cannot start is told so at the start too.** Before, the install failed after about five minutes with advice that did not help. The steps it now gives also work on a Proxmox without a subscription.
  - Technical: needs lxc-pve 6.0.5-2 on Proxmox 9, 6.0.0-2 on Proxmox 8.
- **Setting up a cluster's node login, or sending files to a cluster, no longer fails by chance.** About one new key in 200 could not be read by anything. A node login was then refused; a sending key was saved, and every copy with it failed. If you have such a key, HyperProx now offers to set up sending again, which makes a new one. Keys that work are left as they are. A new sending key is now tried before HyperProx says it works, and taken out again if it does not.
  - Technical: every new key comes from `lib/ssh-keypair.ts` (Node's own generator) instead of ssh2's; `setupSending` signs in with the key first.
- **A short network hiccup no longer ends the install.** Each download is tried a few times. If it still fails, the installer says what it could not reach, removes what it made, and asks you to run the same command again. You see it when a try is repeated, and when HyperProx itself or a script it needs stops arriving, that try ends after 30 seconds. Packages and container images keep their own, longer limits.
  - Technical: the hpx-net block in `bootstrap.sh` and `install.sh`; curl's `--speed-limit` and git's `http.lowSpeedLimit`, so a slow download that moves goes on. A clone that stopped part-way starts again from nothing.
- **The installer notices when your router gives HyperProx the address of the Proxmox server itself.** Before, the install went on and failed later with an unclear network error. Now it stops, removes what it made, and says how to solve it, with a command to paste that keeps the options you gave (never a password or key).
  - Technical: checked against every address of this node and the other nodes, for DHCP, `--ip` and the WireGuard container.
- **Installing on a rented server is explained.** There a container usually gets no connection on the server's own network, and the install ended with advice that did not help. The installer now says so before it starts, and points to two steps that solve it. At the end it shows how to open HyperProx from your own computer.
  - Technical: "On a rented server" in `docs/install.md`: a second bridge with NAT, and an SSH tunnel.
- **An old setup link, or Grafana opened while signed out, now leads to the sign-in page through an SSH tunnel too.** Opened as `https://localhost:8443`, it lost the port and ended on a page that does not exist.
  - Technical: `absolute_redirect off` in `config/nginx`. Existing installs get it with the update.
- **"Update available" goes away as soon as the update is installed.** It used to stay in the top bar and on the Updates page until the next check, up to six hours later.
- **Clicking quickly through pages no longer ends so soon in "too many requests".** HyperProx now takes 1000 requests a minute from one address instead of 200. The limits on wrong passwords stay as they were.
  - Technical: `API_LIMIT` in `lib/auth-limits.ts`.
- **GitLab pipelines are readable on a phone.** The stages now stack, and each job's name, runner and time fit inside its own box instead of running over the next column.
  - Technical: `gitlab.module.css`; a stage no longer shrinks below its jobs at any width.
- **The live map of GitLab runners is readable on a phone.** Each server has its own row with the full name of every job it runs beside it, and no line, ring or name covers another. A job that just started no longer shows two dots on top of each other.
- **An update run no longer stops because of a pause its own update caused.** Updating a server restarts Proxmox's high-availability service there, and its guests show as "starting" for a few seconds. The run now waits for that, up to 10 minutes, and shows what it waits for. A real problem still stops it.
  - Technical: `haGateRetrying` waits out passing service states, an LRM waiting for its lock or restarting, and a master election (`HaStatus.settling`), in every gate of a run, remote clusters included.
- **The checks before a server is updated or restarted are fresher and stricter.** After any wait, all of them are read together once more. A state of Proxmox's high-availability service that HyperProx does not know no longer counts as fine, and no restart begins once the restart window has closed.
- **A paused automatic run no longer blocks the next ones for good.** When its own time window is over and no step was left half-done, it ends as failed and keeps its reason. A run you started, or one with something half-done, still waits for you.
  - Technical: `expirePausedSchedule`, looked at every 10 minutes.
- **The "Processor hot" alert and the dashboard show the real temperature on older AMD Threadripper and Ryzen processors.** These chips report a second figure, up to 27 °C too high, for fan control. The alert now names the real temperature and warns at a lower limit that fits the chip.
  - Technical: `CPUHot` and the package temperature in `lib/gpu-live.ts` read only Tdie where k10temp has one; the limit is 90 °C less the chip's Tctl offset.
- **Automatic updates failed every time HyperProx was locked, and now they run.** The key they log in with was saved in a format the SSH library cannot read. An existing key is converted by itself; you do not have to set anything up again.
  - Technical: ed25519 keys are written in OpenSSH format; a sealed PKCS8 key is rewritten when read, and `bundleProblem` asks ssh2's `parseKey`.
- **More that stopped the same runs further on is fixed:** the check of each machine's identity, the question whether Ceph is there, putting a node in maintenance, restarting guests that are in HA, and starting guests again after their node's restart.
  - Technical: host key fingerprints are sealed with the credential at an unlock; the node gate gains the Ceph check, an HA restart it does whole, starting the guests it saw running before the node's restart, and the handoff result.
- **Automatic restarts never ran while HyperProx was locked, and nothing said so.** Nodes it could not reach were taken for nodes that need no restart. Now it tries again while the window is open, and tells you if it never could.
- **No machine is restarted while a backup runs,** in any kind of run. It waits for the backup, and looks again right before the restart.
- **A guest is never left switched off by its own restart,** and a guest that was already stopped is never started by an automatic run.
- **Several nodes can restart in one window while HyperProx is locked.** It waits 30 minutes between two, as the safety check on the nodes asks; before, the second one was refused and stopped the run.
- **A restart waits for people watching Plex only when it would interrupt them.** Before, every machine waited, even one Plex has nothing to do with. Now only the machine Plex runs on, the one its live TV comes from, and the ones its files cannot be reached without wait. If HyperProx cannot tell, it waits and says why.
  - Technical: worked out at that moment from guests, mounts, storages, the Ceph layout and Plex's tuner list (`lib/updates/playback.ts`). The node gate gains two read-only commands, `cat /proc/mounts` and `ip -o addr show`; its guest scripts gain the first and a check whether Plex runs there. Asked again right before HA maintenance is set and before a guest restart.
- **After an update of HyperProx itself, the nodes get their new safety rules straight away.** Before, that waited, without a word, until the next sign-in.
  - Technical: `onUnlock` callbacks registered after the keyholder restored the open state now run once for it; the repeat runs of the VPN handover and sweeps at start are gone.
- **A website no longer says "Last pull failed" for hours after GitLab came back.** The message now goes at the next good check, even when there was nothing new to publish, and the card shows when the last good check was. A failure that is still going on stays visible.
  - Technical: `site-deploy poll` clears `last-error` on an unchanged branch and writes `last-good` and `fails`; the script is replaced by a rename, and refreshed when a site's card is read.
- **The website card no longer blames a project's name when GitLab refuses a webhook.** When HyperProx's address is on your own network, GitLab refuses it by default, and the card says so calmly: checking every 5 minutes is then simply how it works. Cards with the old message put themselves right.
  - Technical: GitLab answers 422 `{"error":"Invalid url given"}` without saying why, so HyperProx judges its own address.
- **New containers always get a DNS server they can reach.** On a node that runs Tailscale they were given one only the node can use, so nothing inside could look up a name, and WordPress admin pages hung. HyperProx now sets the one you chose, else the one in Naming & addresses, else the node's when it is usable, else 1.1.1.1.
  - Technical: every create and "restore as new" sets `nameserver` (`lib/guest-dns.ts`); loopback and 100.64.0.0/10 are refused.
- **ASUS routers: devices on 6 GHz are counted on 6 GHz.** They showed as "Radio 4", the 6 GHz tile said 0 and its filter left them out. When the router does not say which band a device is on, it now shows "Wi-Fi" and no made-up band.
  - Technical: `isWL` is read as ASUS's web code numbers it (1 2.4 GHz, 2 5 GHz, 3 second 5 GHz, 4 6 GHz), not as the radio's unit plus one; the AiMesh per-unit lists win over it.
- **ASUS AiMesh: a node's page no longer calls devices wired that are not.** A node only knows which devices are on its own 2.4 and 5 GHz, and HyperProx showed every other one as wired. With the main unit added, the node's page now shows the devices that are on it, the same way the main unit's page does. Without it, the page lists what the node knows, says the rest are not listed, and says its 6 GHz count is not known. While a known main unit does not answer, the page says so and keeps the last list, with its time, for 10 minutes.
  - Technical: on a node (`re_mode` 1) `isWL` 0 no longer means wired; the devices come from the main unit's reading, matched by the node's own MAC and never by address. Only that router is read for it.
- **ASUS AiMesh: when a main unit that had listed its units fails to send that list, its devices no longer show as wired.** Just after HyperProx starts, before it has seen the list once, they still can. Each unit's device count matches the devices listed on it.
  - Technical: a failed `get_cfg_clientlist` is not cached; an empty one from a mesh main is believed the second time.
- **ASUS AiMesh: a node linked over 6 GHz shows that link and its signal.** It showed "unknown". A node on a second, third or fourth network port shows as wired, not as 6 GHz, and one that is also linked over 2.4 GHz shows as 5 GHz, as the router's own page does.
  - Technical: `re_path` is read as a whole value, not bit by bit: 1, 16, 32, 64 wired; 128 6 GHz; 512 MLO.
### New
- **HyperProx can be removed cleanly.** `hyperprox uninstall` shows the command to run on your Proxmox server; with `--dry-run` that command only lists what would go. It removes what HyperProx noted as its own, and names what it leaves. If it cannot read something it needs, it stops before deleting anything.
  - Technical: `uninstall.sh`. If you made the container or virtual machine for HyperProx yourself, `hyperprox uninstall` removes it from there, after asking.
- **A way forward from v0.9.0-beta.** Its Updates page finds nothing newer. Run the installer again once, as the install guide explains; your sign-in and your vault stay.
  - Technical: `leave_old_repository` in `install.sh` points the clone at today's repository; the old commit stays on a branch.
- **Infrastructure warns about containers with a DNS server they cannot use,** with a Fix DNS button that corrects it without a restart. Admins only, confirmed first, and written to the audit log.
  - Technical: `GET /api/infra/guest-dns`, `POST /api/infra/guest-dns/:node/:vmid`; refused to API tokens.
- **Restart now anyway.** When a restart you started waits for viewers, the Updates page says how many and why, and an admin can go ahead without waiting. Every other check still comes first.
- **You are told when an automatic update or restart fails,** the first time, also while HyperProx is locked, and more strongly when it fails again.
- **You are told when a restart keeps being put off,** after three windows in a row, with the machine and the reason.
- **Every restart window leaves a line on the Updates page:** what ran, or why nothing did.
- **HyperProx tries its scheduled access every time you sign in** and says on the Updates page if it would not work.
### Improved
- **Running the installer again first copies the database and the password vault,** and stops if it cannot.
  - Technical: `backup_database` and `backup_vault` in `install.sh`, to `/root/hyperprox-backups`.
- **The installer finds more problems before it makes anything:** too little memory or disk, Proxmox 7 or older, a cluster without a majority of its servers, and a server with IPv6 only or behind a proxy. If a HyperProx is there already, it says so first, and how to update that one instead. It also keeps 1 GB of memory free for what already runs; you can still go ahead yourself with `--memory`.
- **The last page of the setup shows what really happened,** step by step, and names what failed.
- **A second HyperProx on the same cluster leaves the first one's scheduled maintenance alone.** Setting it up there stops before anything is made, and says which HyperProx has it.
- **Monitoring says "No node is being measured" when that is so,** instead of "All clear".
- **One failed check while GitLab restarts is a quiet line on the website's card.** It turns red after three in a row.
- **A website's Health button also tests name lookups from inside its container,** so a site that loads but cannot reach other sites is noticed.
- Machines that do not have to wait for viewers restart first, so one that waits no longer holds up the rest.
- **Every change to HyperProx is now checked for sloppy code before it can go in:** code nothing uses, copied code, ignored errors and files that grow too long. A change that adds any of these is stopped.
  - Technical: `pnpm quality` and the `quality` CI job (knip, jscpd and an own check for exact copies, ESLint, file size) against a recorded baseline that may only shrink. `test-ci-fresh-install.sh` and `test-install-config.sh` no longer skip themselves in CI.
- An automatic run that starts while HyperProx is locked leaves out what it may not do (containers, apps, Ceph, HyperProx's own machine) and says so, instead of stopping there.
### Before you update
- HyperProx locks once when this is installed: everyone is signed out, and the first person to sign in unlocks it.
- Sign in once after installing this. That is when the nodes get the new safety rules and HyperProx copies their identities; until then automatic runs still fail, and say so.

## 2026-12-22 — HyperProx 0.12.1-beta
### Improved
- **HyperProx 0.12.1-beta: update runs finish on their own.** The entries below are in this release.
- **An update run carries on by itself after HyperProx restarts.** Updating HyperProx's own machine restarts it, and the run then sat paused until somebody pressed Resume. Now it picks up where it was, and it pauses only when a step was really cut off half-way.
- **An update run waits for you when HyperProx locks itself,** instead of failing. It says so and goes on after you sign in. A run never keeps HyperProx unlocked, and no machine is taken down for a restart when the lock is due before it would be back.
- **Before a run carries on by itself it checks everything again:** the cluster's health, running backups, people watching, the window of a scheduled run, and that the person who started it is still an admin.
- **Cancel never lets go of an update that is still going.** While HyperProx's own machine is being updated, the run says it is finishing that first. If that hangs for hours, the run ends and says what to check, and nothing else starts until it is over.
- **HyperProx only turns off what it turned on:** Ceph's noout or HA maintenance set by somebody else is left alone, also by Make safe.
- **Every wait says what for and when it gives up,** for example people watching or the cluster settling, and Cancel ends it within seconds.
- **A finished run lists every machine:** updated, restarted, skipped with the reason, or failed. It also names machines that still have updates but were not part of the run.
- **Restarts and package updates are labelled apart** on the Updates page, so a restart is no longer taken for an update.
- **HyperProx's own machine is always the very last step** of a run, after the guests too.
### Fixed
- Resume now also returns to a machine that was skipped because a plug-in was working in it.
- "Reboot now" pressed while the updates check was reading did nothing and said a job was already active. The check now makes way, as it does for updates.
- The Updates page shows the HyperProx version that is running. A newer one that was built but never switched in is shown as that.
- Names with a hyphen no longer arrive with backslashes in notifications.
- Links in notifications prefer the address that also works away from home, and the Notifications page offers to set one when there is none.
- An update run can no longer start in the middle of a HyperProx deploy and stop it at the last moment, and a paused run no longer keeps every deploy out.
    - Technical: deploy.sh writes `hyperprox-deploy.running` beside its lock; `plan.hold` marks a run that carries on by itself; reports carry `targets` and `notInRun`; `GET /api/self-update/status` adds `notRunning`.

## 2026-12-21 — HyperProx 0.12.0-beta
### New
- **HyperProx 0.12.0-beta.** The entries from 18 December (after 0.11.0-beta) to 21 December below are in this release, together with these.
- **A Firewall page for the whole cluster:** rules, options, aliases, IP sets and security groups, every change checked first so it cannot lock you out, and undone on its own unless you keep it.
- **MeshCentral from the Catalogue**, several MeshCentral servers at once, copy-paste agent install commands, and device groups and users managed from the plug-in.
- **CrowdSec for your whole network**, blocking attackers at your reverse proxy with an automatic undo.
- **Google Workspace mail in one step** on the DNS page.
### Fixed
- **A whole-codebase review:** commands that fail are reported as failed, more actions are confirmed and audited, internal error text stays off the page, and updates roll back on their own if the new version will not start.
- **A library used by the vault helper was updated past a published security advisory.**

## 2026-12-21 — Review fixes: commands, updates, audit and errors
### Fixed
- A command that was killed or whose connection dropped is now reported as failed instead of successful, and one-off Terminal setup commands now time out instead of hanging.
- Opening a local Terminal shell, saving or removing a Terminal login, adding or removing a manual host and turning on tmux persistence are now recorded in the audit log. Removing a manual host can no longer delete a node login. A Terminal tab closed while still connecting no longer leaves a session open.
- Fixed a database connection leak in the periodic host-key check.
- Closing a Terminal tab while it was still connecting no longer leaves the connection open, and keys typed in that moment are no longer lost.
- One-off commands on a remote server's machines now find that server's own confirmed host key, so installing tmux there works.
- Which host keys count as trusted from before an upgrade is now fixed when HyperProx starts, so a key learned after an update is not trusted without confirmation.
- A release switch that fails part-way now starts the API again instead of leaving it stopped.
- Deploying now checks that the pinned pnpm can be installed before changing anything, and says so plainly when the npm registry cannot be reached; builds that only prepare a release now record their dependency stamp too.
- Plug-in pages: Refresh and the re-read after a fix are no longer ignored while a background update runs, and an older slow answer can no longer overwrite a newer one.
- DNS: switching domains quickly no longer shows one domain's records under another's name.
- MeshCentral and CrowdSec install progress keeps following the job after a brief network error.
- The plug-ins page no longer piles up overlapping reads.
- AI assistant and AI settings no longer get stuck after a dropped connection or error page; the settings page offers Retry.
- One-off commands such as enabling tmux no longer run against a host whose key was only learned on first connect and never confirmed. Hosts already pinned before this update keep working; confirm the key of any new host in its key check first.
- Updates no longer change the running install's libraries until they are fully downloaded.
- If a new version fails to restart, HyperProx now goes back to the previous version automatically; a rollback that crosses a library change warns you.
- The API is stopped before its files are swapped during an update.
- Updates build with the exact pnpm version the project pins.
- The installer sets up Node 22, and refuses to delete a non-empty folder that is not a HyperProx install unless you pass --force.
- The setup wizard checks its key before reading requests and caps request size.
- Guest settings, install wizard and remote-server errors no longer show internal error text (messages written for the user still show); details stay in the log.
- The catalogue list hides node addresses and saved-login status from non-admins.
- The Arr schedule and queue show viewers a plain "could not be reached" instead of the raw error.
- Changing a remote node's address now tells you if its old saved login or host key could not be removed.
- Make safe no longer clears its "left on" record when HyperProx cannot read the HA or Ceph state.
- A router change that was applied but could not be saved to history now says so.
- An HA change whose read-back fails still gets its audit entry and is reported as unverified.
- An NGINX proxy-host write whose file move fails is now reported as failed.
- A Nextcloud app password HyperProx made but could not revoke is now audited and raises an alert.
- Guest config changes and restarts no longer treat an unreadable pending-changes list as "nothing pending".
- One remote-access provider that fails to load no longer stops key revocation for the others.
- Proxmox tasks that finish with warnings are now treated as successful.
- A plug-in device that sends headers and then stalls its body now times out.
- A failed first push when moving a site into GitLab now removes the empty project it created.
- Saving an AI provider's key or address now asks you to confirm, is recorded in the audit log, and rejects addresses that are not web addresses.
- HAProxy changes and DNS record deletes are confirmed on the page, and DNS changes are recorded before they are made.
- Revealing, sending or generating a stored secret is now recorded in the audit log.
- Connecting an Ollama server refuses addresses that point back at HyperProx itself, except the local AI on its usual port.
- Network, power and Ollama detection now follow the cluster you are viewing.
- Free-form metric queries need the operator role; chart queries are limited to 7 days and use a sensible minimum step.
  - Technical: whole-repo review of 2026-12-21, high and medium rows. Existing installs: host keys pinned before this update stay trusted for one-off commands; saving an AI provider, HAProxy changes and DNS record deletes now ask for confirmation; `GET /api/prometheus/query` is operator only; the installer refuses a non-empty non-clone folder without `--force`.

## 2026-12-21 — MeshCentral server in the Catalogue
### New
- **MeshCentral is in the Catalogue.** It installs the server in its own container (npm, its own user, systemd, HTTPS on its own certificate), makes HyperProx's own limited MeshCentral account with its login in the vault, connects the MeshCentral plug-in and allows its device groups. Removing or rolling back the install disconnects the plug-in.
- **More than one MeshCentral server.** The plug-in can be connected to several servers at once (up to 20, each with its own name, address and login). Machines from every server are listed together, each labelled with its server, and a desktop, terminal or files link opens on the server the machine belongs to. Installing MeshCentral from the Catalogue now adds a server instead of replacing the one you had, and removing that install removes only its own server. "Connect automatically" lists every MeshCentral it finds and adds the ones you pick. Adding, changing and removing a server are admin actions, each confirmed and recorded in the audit log (never the password).
- **MeshCentral settings show one card per server**: its name, address, where it came from (Catalogue or external), whether it answers, and the fix for what is wrong (Test again, Check the address, Replace the login, Trust this certificate, which shows the certificate and its fingerprint first). Add a server, Edit and Remove sit on the same page, and each server has its own list of device groups HyperProx may open. With several servers, device lists, the Deck's desktop picker and device groups carry the server's name.
- **"Connect automatically" no longer stops when it cannot find the server's address** (MeshCentral behind another proxy, or an address it could not read). The account is still made and its login kept in the vault; the page says so in plain words and asks for the address, with the certificate step if the server uses its own certificate, and Connect finishes adding the server. Admin only, confirmed and recorded in the audit log.
- **The assistant knows your MeshCentral machines**, and with several servers says which server each one is on. The public demo shows two invented MeshCentral servers with their machines.
- **Removing a MeshCentral install made before multi-server support** now removes only that install's server and keeps any servers added since.
- **Copy-paste install commands for MeshCentral.** Pick a server and a device group and HyperProx shows ready-to-copy commands from MeshCentral's own installers: a Linux one-liner, a Windows PowerShell line to run as Administrator, macOS steps, and an invite link that expires after 1 hour, 1 day or 1 week. Running a command adds that computer to the group. Admins and operators only, never API tokens; making a link and every copy are recorded in the audit log.
- **Manage MeshCentral groups and users from the plug-in.** Create, rename and delete device groups; add and remove users, set their rights on a group (Full control, Remote desktop only, View only), reset a password (made by HyperProx, kept in the vault, shown once) and remove a user's two-factor sign-in. Available when the server came from the Catalogue or HyperProx's MeshCentral account is a full site admin there, checked with MeshCentral itself; otherwise the page says why in one line. Catalogue servers use the admin login the install kept in the vault, only by an admin after a confirm, and every use is recorded. Admin only, never API tokens, each change confirmed and audited.

### Security
- **No more "accept any certificate" for MeshCentral.** A server the Catalogue installs is checked against its own certificate, read inside its container and pinned; a server you run elsewhere gets a "Trust this certificate" step that shows the fingerprint and pins it. A pinned server whose certificate later changes is refused before any login is sent. Machines are not asked to install an agent from a pinned server (they cannot check its certificate): use the install link instead.
- Connect automatically adds the `hyperprox` account to its device groups again by its full id when an older MeshCentral looked the bare name up wrongly and left it in none.
- The Catalogue's MeshCentral configuration no longer enables login tokens (`allowLoginToken`), which nothing used.

## 2026-12-21 — Google Workspace mail in one step
### New
- **Google Workspace mail in one step.** On the DNS page, paste the verification code (and, if you like, the DKIM key) from Google Admin, see exactly which records will be added, changed or replaced, and apply. An existing SPF record is merged, never doubled; mail going to another host is only replaced after you tick a box; a Check panel shows each record as OK, Missing or Wrong and how far it has reached public resolvers; and Undo puts the old records back.
  - Technical: `POST /api/dns/domains/:domain/google-workspace/{preview,apply,undo}` (admin; apply and undo confirmed in page) and `GET …/google-workspace[/check]`; every path refused to API tokens. Snapshot kept in the catalogue settings table (`dns-gworkspace:<domain>`). Long TXT values (DKIM) are sent whole; GoDaddy and Cloudflare split them into 255-character DNS strings themselves (checked live at GoDaddy: a pre-quoted split is stored with the quotes as text). `apps/api/src/lib/dns-gworkspace.ts`, `apps/frontend/components/dns/GoogleWorkspace.tsx`.
  - Review fixes: the MX record is written last, so a run that stops part way leaves mail routing as it was; a write that fails is no longer recorded as done (a run that wrote nothing leaves nothing to undo, and Undo of a part-written run puts back exactly what landed); at Cloudflare, a kept Google mail server is moved to priority 1 and long TXT values listed as several quoted strings are read joined; the preview's fingerprint no longer depends on the order a provider lists records in; the status answer no longer names the admin who set it up.

## 2026-12-21 — Firewall and Google Workspace review fixes
### Fixed
- **The firewall refuses a change it cannot fully check, and Google Workspace Undo can always be finished.** If HyperProx cannot read the guest list or tell which guest it runs in, it no longer skips its own guest's firewall: it says why and changes nothing. Behind a reverse proxy it also checks that the proxy can still reach it. An Undo that stops part way no longer turns into a permanent "someone changed the records" refusal.
  - Technical: `lib/firewall/service.ts` `world()` adds a failed `/cluster/resources` read and an unidentified HyperProx guest to `unreadable` (strict mode refuses, 503 `cluster_unreadable`); the guest is found by static `ip=`, then the MAC of a local interface, then for DHCP guests the LXC `/interfaces` or QEMU agent `network-get-interfaces` address (checks and applies only), then a unique host-name match; stopped guests are ruled out. `routes/firewall.ts` `ctxOf` passes the connection's peer and local port when the request was forwarded, and `simulate.ts` adds the soft flow `hyperprox-guest-proxy`. `lib/dns-gworkspace.ts` saves the resolved sets with a new `exempt` list (the new values of a partly landed pending write, and every added value of a set whose undo write may have partly landed) instead of copies that had lost `pending`.

## 2026-12-21 — MeshCentral: no desktop where there is none
### Fixed
- **MeshCentral no longer tries to open a desktop on a machine that has none.** Servers without a screen and containers now say "No desktop on this machine — open its terminal." and offer the terminal instead, in the Deck and on the MeshCentral page.
  - Technical: `agent.caps` bit 1 decides (`capabilitiesOf` in `lib/meshcentral/fleet.ts`; the last real answer is kept a day while an agent's core restarts); containers and VMs with `vga: none`/`serial0-3` have no console desktop (`lib/pve-console/display.ts`, `GET /api/console/display`, cached 10 min); `POST /desktop/open` refuses with `no_desktop`.
### New
- **Each machine on the MeshCentral page has Open desktop, Open terminal and Files buttons, and admins choose which MeshCentral device groups HyperProx may open.** Everything that worked before keeps working. Open desktop shows its screen inside HyperProx; Open terminal opens its terminal in the Deck when it is one of your guests or hosts, otherwise MeshCentral's terminal; Files opens MeshCentral's file browser when the machine supports it.
  - Technical: operator only; `POST /api/plugins/meshcentral/devices/link` (`view: terminal|files`, audited as `meshcentral.terminal.link` / `meshcentral.files.link`, address only, never the login); Deck deep link `/terminal?desktop=<node id>`, confirmed in the page before a session opens. Desktop, terminal and files open only machines in allowed device groups: until the list (`desktop_groups`) is stored every visible group counts, so an upgrade breaks nothing; it is seeded once, audited with who, on a first connect or when an admin opens it; groups HyperProx's own `hyperprox` service account creates join it by themselves, and admins tick others under "Device groups HyperProx may open" in the plug-in's settings (`GET /groups`, `POST /groups/allowed`, confirmed, audited). The remote-desktop routes answer 404 until the plug-in is set up and connected (to any MeshCentral server, the Catalogue's or one run elsewhere), and the Deck calls nothing of MeshCentral's until then (`lib/deck/remote-desktop.ts` provider interface; `connected` on `GET /api/plugins`). Turning on the self-signed-certificate setting needs the login token entered again, and a plain `http://` MeshCentral address must be a private or LAN one. `GET /api/console/display` is operator only and checks the guest exclusion list first.

## 2026-12-21 — Deck terminal: copy, paste and scrolling work
### Fixed
- **Deck terminal: copying reaches your computer's clipboard, and scrolling back works,** including in tmux sessions, on plain http and on phones, with a Copy and Paste right-click menu and a "Copied" note.
  - Technical: `lib/deck/clipboard.ts` (navigator.clipboard of the terminal's own window, hidden-textarea `execCommand('copy')` fallback; Ctrl+Shift+C / Cmd+C, Ctrl+C only with a selection; Ctrl+Shift+V / Cmd+V via the native paste event, bracketed by xterm); every paste (keys, menu, snippets, and OSC 52 text) has the bracketed-paste markers, C0 controls other than tab/LF/CR, DEL and C1 controls removed, so it cannot end a bracketed paste early; `@xterm/addon-clipboard` for OSC 52, write only, behind the new `osc52` appearance setting (off by default); copy on select now on by default. Scrolling: tmux attaches with `mouse on` for the Deck's session only, and a session the Deck creates gets `history-limit` 10,000 (when lower) on that session alone, never `-g` (`tmuxAttachCommand`); touch drags and Shift+PageUp/PageDown become wheel reports for programs in the alternate screen (`lib/deck/scroll.ts`); xterm keeps 10,000 lines; the terminal gets a full-size scrollbar instead of the app's 4 px one.

## 2026-12-21 — Firewall
### New
- **A Firewall page for the whole cluster:** rules, options, aliases, IP sets and security groups for the datacenter, each node and each guest, in plain English at phone width. Every change is checked first so it cannot lock HyperProx or the nodes out, and is undone on its own after 3 minutes unless you press Keep.
  - Technical: routes under `/api/firewall` (`overview`, `level`, `pending`, `preview`, `apply`, `pending/:id/keep`, `pending/:id/undo`); the pending change and its countdown are kept on the server, with a systemd-timer undo armed on the node.

## 2026-12-20 — Websites linked to GitLab: safer links, plainer answers
### Fixed
- **Websites linked to GitLab:** a warning and a **Use https** button for unencrypted links; unlinking or deleting a site now removes its GitLab deploy key and webhook; re-check says the real reason it failed.
  - Technical: `POST /api/sites/:id/git/unlink` and `/git/https` (admin, confirmed, audited `site.git.unlink`, `site.git.revoke`, `site.git.https`); `/git/recheck` verifies project, branch, `site-deploy check` and the hook (codes `repo_unreachable`, `key_refused`, `branch_missing`, `webhook_missing`, `container_unreachable`); site delete gets a locked `git` item revoked first; a revoke is refused (audited `host_mismatch`) when the GitLab plug-in now points at another server.

## 2026-12-20 — Catalogue installs show real progress
### Improved
- **Catalogue installs show real progress:** percentage from packages actually installed, what step it's on, and a Show details view; reloading the page brings the install back.
- **Inside long steps.** While a step like "Install WordPress" installs packages, it shows a percentage counted from the packages downloaded, unpacked and set up, and a line saying what it is doing now ("Downloading 12/40 packages", "Setting up php8.4-fpm"). Work that cannot be measured shows a moving bar and the time spent, never a made-up percentage. **Show details** opens the latest output, and reloading the page brings the install back into view.
  - Technical: `lib/install-progress.ts` counts apt/dpkg output (and `APT::Status-Fd` lines) into `InstallStep.progress`; steps gain `startedAt`; `GET /api/catalogue/jobs/:id` adds `serverNow` and leaves the full log out while the job runs; script output is redacted (every value passed to the script, 6+ characters, becomes `***`); the page restores `?job=` or the newest running install.

## 2026-12-18 — CrowdSec for your whole network
### New
- **CrowdSec for your whole network:** one button installs CrowdSec centrally and blocks attackers at your reverse proxy, with your own addresses protected, a self-test and an automatic undo; optional router blocking.
- **One action to start.** When CrowdSec is not connected, its page and its Set up dialog lead with **Install CrowdSec for your network**. You see the plan first: where CrowdSec will run, which proxy it guards, and the allow-list of addresses that are never blocked (yours, your home network ranges, Tailscale, HyperProx itself and any you tick). The address, login and password fields moved under a folded **I already run CrowdSec**, and the raw "Site names (JSON)" and "Container (node:id)" fields are gone.
- **Your own address, checked.** If you reach HyperProx through a proxy, HyperProx cannot see your real address, so it asks you to confirm it (**This is me: let it through**) before it installs anything.
- **Safe on the proxy.** Only web traffic (ports 80 and 443) from banned addresses is dropped. A self-test checks every site still answers and that you are not blocked; if not, the firewall part is taken off again by itself, and a timer on the proxy takes it off even if HyperProx is restarted halfway.
- **Router too, if you want.** With the MikroTik plug-in connected, **Block at the router too** keeps a block list on the router from CrowdSec's decisions. It undoes itself after two minutes unless you press **Keep it**.
- **One status panel** shows where CrowdSec runs, what it guards and what is blocked now, and **Turn off network protection** removes the proxy and router parts cleanly (the CrowdSec container is kept).
  - Technical: routes under `/api/plugins/crowdsec/network` (`status`, `options`, `preview`, `install`, `jobs/:id`, `router`, `router/keep`, `off`), admin only, confirmed, audited, API tokens refused; install, turn-off, router and allow-list changes run one at a time. Central LAPI in a new Debian 13 CT (or the one already there), bound to its reachable address (LAN, then Tailscale); the login lives in the vault. Proxy agent reads NPM or nginx access logs (`crowdsecurity/nginx-proxy-manager`); `crowdsec-firewall-bouncer-nftables` in set mode on TCP 80/443 with an accept for the allow-list first; a `systemd-run` dead-man removes it unless the self-test passes; the saved `nftables.conf` is put back on turn-off and on failure. Router: address list `crowdsec-block` (entry timeout = decision time left, LAN and admin addresses never added) and one `/ip firewall raw` prerouting drop on the WAN interface for TCP 80/443, reverted by an on-router scheduler unless kept; enabling twice is refused. Install steps go through a package-manager layer (apt now). Temporary credential files are shredded.

## 2026-12-18 — Plug-in set-up says why a test failed
### Improved
- **Plug-in set-up now says exactly why a test failed** (can't reach it, wrong http/https, certificate, key refused, or which permission is missing) and offers your Tailscale address when that works instead. Immich connects with less when its key lacks an optional permission, and its key help lists exactly the permissions to tick.
  - Technical: new `POST /api/plugins/:id/test` (admin; a fresh read, never the kept one) answering `{ ok:false, kind, error, fix, permission?, tryAddress? }` from `lib/plugin-test-reason.ts`; the broker throws `PluginHttpError` with the permission name the app or the manifest's new `permissions` list gives (never the body, never the key). Cards use the same wording. Shared `lib/reachable-address.ts` (LAN, then 100.64.0.0/10). Immich: statistics and queues are admin routes; a 403 on one is a "Limited" row, a 401 or a key that may read nothing still fails; minimum v2.4.0. The tailnet address is offered only for a machine matched on its full MagicDNS name or the guest's name, with at most 4 addresses probed; the test route refuses API tokens and is audited before it runs and with its outcome (never a key or an address); Immich with nothing read fails the test.

## 2026-12-18 — No more false "node down" alarms
### Fixed
- **No more false "node down" alarms.** A node is only reported down when it really is; a node whose live stats can't be read gets a notice with fix buttons. The Storage card now lists every storage.
  - Technical: `NodeDown` fires when Proxmox reports the node offline (`pve_up` 0 for 1 minute), or, only when there is no Proxmox status for it, when `up{job="node"}` has been 0 for 2 minutes. A new critical `ProxmoxStatusFeedDown` alert covers every pve target of a cluster failing. Node rules group by (`hpx_cluster`, `node`), and a `NodeDown` is softened only by that cluster's own Proxmox node list. Storages with no size are skipped instead of showing NaN%. The use-address fix runs one at a time and is audited before and after. The Infrastructure page has an error boundary per section.

## 2026-12-18 — Updates work out of the box
### Improved
- **Updates work out of the box.** Safe update rules are created at install, pinned kernels and held packages are found and protected, and the rules are editable on the Updates page.
  - Technical: a new install gets `config/updates.yaml` from `config/updates.defaults.yaml` (`apt-get upgrade` only, no automatic reboots, nodes one at a time, no schedule); an install without the file gets the same on next start, audited. An existing file is never overwritten. HyperProx then reads each node's apt holds and pinned kernel into the rules it wrote (`require_holds`, `require_pin`, `protected`), only ever adding protections. Updates → Advanced → Update rules edits the file in place (comments kept, backup beside it, audited), with View as file and Reset to safe defaults, which keeps every node protection.

## 2026-12-18 — HyperProx 0.11.0-beta
### New
- **HyperProx 0.11.0-beta.** The entries from 16 to 18 December below are in this release, together with these.
- **Files beside the terminal.** Every host in the Deck, including hosts on a remote cluster, has a Files panel: upload and download, drag and drop, and photo and document viewers. On a phone, a file hands off to an SSH app.
- **Bring your PuTTY and Solar-PuTTY sessions**, including .ppk keys, into a session tree with snippets, per-host connection settings and a character set per host.
- **A steadier terminal.** It reconnects when the link drops, searches the scrollback, has copy and paste options and appearance settings, can type into several panes at once, and has a touch key row on phones.
- **MeshCentral machines as a device map**, read with a login token kept in the vault.
- **A per-site Updates panel for websites**, with a snapshot, checks and automatic rollback. Static sites can deploy from GitLab on every push.
- **Cancel a running update** safely, with a confirm and live progress.
- **Deploy a GitLab runner on a remote cluster**, with live progress and a clearer runner map.
- **Limit and purge stored monitoring history** from a Settings card.
### Improved
- **Backups follow each cluster's own backup jobs**, and a guest is only called deleted when HyperProx is certain.
- **One definition of "processor busy"** for the alert, the dashboard and Grafana.
### Fixed
- **After an update, a restarted HA guest is found on the node HA moved it to.**
- **Scheduled reboots refuse to run when the reboot lock cannot be checked.**
- **Dependencies were updated past their published security advisories**, and security checks now block a merge that fails them.

## 2026-12-18 — Remote desktop: full screen and pop out
### New
- **Remote desktop: full screen, pop out, keyboard lock (hold Esc to exit), fit or 1:1.**

## 2026-12-18 — Backups: real schedules, and steadier page titles
### Fixed
- **Backups page reads each guest's real schedule; deleted guests shown grey with Delete old backups.**
- **Fixed page titles flickering while scrolling.**

## 2026-12-18 — Remote desktop: add machines, the Proxmox console, and Connect automatically
### New
- **Connect automatically (admin).** On Plug-ins → MeshCentral, HyperProx signs itself in to MeshCentral with its own "hyperprox" account and keeps the login in the vault, with nothing to type. If the account already exists, its rights are kept and only its password is renewed. For a new account you choose "Full control of the device groups the admin account created (recommended)" or "Limited: remote control only"; groups other MeshCentral users made are left out. It is never a site admin. If no public address is saved yet, it asks you to add MeshCentral's public URL in the plug-in settings first.
    - Technical: `POST /api/plugins/meshcentral/account/groups` and `/account/auto` (admin, confirmed in the page, audited without the secret, refused to API tokens). HyperProx runs `meshctrl.js` inside MeshCentral's guest as its service user (`runuser`, never root) and stores the login as the plug-in's `login_user` / `login_pass`.
- **+ Add a machine.** Pick a device group, then a Proxmox container or VM (home or remote cluster) or another Linux machine, and HyperProx installs the MeshCentral agent on it and waits until it shows up online. Windows and Mac get an install link (and QR code) for the group. MeshCentral must be served over HTTPS with certificate checks on; anything else is refused before the installer runs.
    - Technical: operator, confirmed, audited, group key masked in the log; the installer runs through Remote access's executor (`pct exec`, the QEMU guest agent or the saved Deck login) and is fetched over https only.
- **The Proxmox console in the Deck.** A guest's console opens view only. **Take control** is confirmed in HyperProx and recorded in the audit log; no Proxmox password or ticket reaches your browser.
    - Technical: `POST /api/console/open` (operator, audited, honours `hyperprox-ignore` and Remote access's exclusion list) and `/ws/console/connect` relay the guest's vncproxy console to the bundled noVNC; the socket checks same-origin and caps its pre-handshake buffer.
### Improved
- **Ask first and Show a notice, per device.** Each device can ask the person at the screen before control is taken, or show them a notice. Both are off by default, and changing either needs the admin role.
    - Technical: stored as MeshCentral's own consent flags on the device (only the desktop bits change).

## 2026-12-18 — Deck: a clearer host picker, a login check, and a tidier bell
### New
- **See which logins work before you open a terminal.** The host picker shows running hosts on one side and stopped ones on the other, and each saved login has a coloured flag: Works (green), Refused (red), No answer (amber) or Not checked (grey). **Check again** runs the check once more. A login that was refused is not tried again for a minute, so repeated checks cannot get you locked out.
    - Technical: `POST /api/terminal/login-check` (operator, 6 a minute, refused to API tokens) signs in and straight back out with no shell, 6 s timeout, four at a time, answers kept ten minutes; hosts whose key is not pinned or has changed are never sent a login. NDJSON stream, one audit row per run.
- **Add HyperProx's key with one click.** When a container refuses the Deck's login, its terminal pane (or its Refused row in the host picker) offers **Add HyperProx's key**. For a container HyperProx manages, one confirmed click adds the key and the pane reconnects. Containers tagged public, demo or untrusted are refused. For VMs and other machines you get the one-line command to copy.
    - Technical: operator, confirmed, audited first; only the public key is written, from the container's node with `pct exec`. The Catalogue, New website and the AI wizard now give each container they create the Deck's public key.
- **Clear notifications from the bell.** Clear one item or **Clear all**, with **Undo**. **Show cleared (N)** lists what you cleared, and **Bring back** returns an item. A cleared item comes back by itself if it changes or gets worse.

## 2026-12-18 — CrowdSec: one clear picture of your protected sites
### Improved
- **Protected sites is one calm picture instead of three cards.** A summary strip at the top (sites protected, attacks in the last 24 hours, addresses banned now), then Internet → your proxy → one tile per website. A website seen both by the proxy and by its own CrowdSec is one tile, not two. Each tile shows which layers guard it, its attacks in the last 24 hours, bans, its top attack and when it was last attacked; quiet sites fold into "+N quiet sites".
- **Click a site for the details.** A side drawer shows that site's latest attacks, a Show attacks button that filters the attack feed to it, Edit (or Name this site) for admins to set its name and the website names it answers to, and the technical details (container, machine id) tucked away under Details.
    - Technical: the overview answers `domains` (one entry per website, merged server-side per domain: each machine's rows for it added up first, then the larger layer's count, never the sum; a unique `id` and a `named` flag, false for the per-machine *unknown host* and *Unnamed site* entries, which Sites protected leaves out) and `domainsMore` (website names past the limits, shown as a line) beside the unchanged `sites`. New components Summary, SiteCards, SiteDrawer, NameForm; the shield hero and per-host lists are removed.

## 2026-12-18 — Faster Deck file transfers, file search, and a roomier Files panel
### New
- **Search for files in the Deck.** Find files by name (a word or a pattern such as *.mkv) in the open folder and everything below it, optionally only files that contain some text, of one type, over a size or changed recently. Results appear as they are found, and Stop ends the search. Press Ctrl+Shift+F in the panel, or the magnifier.
    - Technical: GET /api/terminal/sftp/:id/search streams one JSON object per line. It runs find (with grep -I for text) on the host over the panel's SSH connection, every value one single-quoted word. Capped at 1000 results and 60 seconds; skips /proc, /sys and /dev unless asked; operator role; 20 a minute per person; one audit row per search (the text searched for is recorded by length only). A host without a shell is walked through SFTP by name.
### Improved
- **Downloads and uploads are much faster.** Files in the Deck move many times faster over a link with some delay, and a stopped download can be resumed.
    - Technical: 64 SFTP reads or writes of 32 KiB are in flight at once instead of one, with backpressure kept. Downloads answer Range and If-Range (206) and send ETag, Last-Modified and X-Accel-Buffering: no.
- **hpx open and hpx get stay quiet.** They print nothing when the file is sent, so a PDF that opens straight in the panel no longer says to answer a prompt. When the Deck really will ask Save or Ignore, they say so in one line; add -v to see what was sent.
    - Technical: helper version 4 (the Deck offers the update on hosts with an older copy). Errors only, to stderr; `-v` restores the old message. The helper's list of types the panel opens at once is checked against the Deck's by a test.
- **One command for files: hpx.** Type `hpx open FILE`, `hpx edit FILE` or `hpx get FILE`; `hpx` on its own lists what it can do. If a server already has a different program called hpx, HyperProx leaves it alone and tells you which commands to use there.
    - Technical: helper version 5 (the Deck offers the update). Installs `hpx` beside small aliases for the old dashed names; `hpx help`, `hpx version`; the install check is `command -v hpx`. When another `hpx` is in the folder or on a login shell's PATH it is neither replaced nor shadowed: the dashed names are installed as the full helper and the install message says so.
### Fixed
- **The Deck no longer keeps asking to install hpx on servers that already have it.** It now checks what the server really has when you connect: a current hpx is left alone, an older one HyperProx installed is updated quietly ("hpx updated"), and "Not now" lasts until you close the browser tab.
- **A roomier Files panel.** It can be resized by dragging its edge and remembers your width. Long names keep their extension when shortened, size and date move under the name when the panel is narrow, the actions appear over the size and date on hover, and the full name shows in a tooltip.

## 2026-12-18 — CrowdSec: Protect a website installs again
### Fixed
- **Installing CrowdSec into a website no longer stops at "repository".** The signing key was saved so that apt could not read it, and apt then called CrowdSec's package repository unsigned. A key left behind by an earlier failed try is repaired too.
    - Technical: the install script runs with `umask 022` and writes the keyring and the apt source with `install -m 0644`; HyperProx's own umask is 077. The suite probe asks curl for its status code, so the expected 404 for a release CrowdSec has not published no longer lands in the log the page shows. The allow-list script no longer writes to an unset `$LOG`.
### Improved
- **The proxy address fills itself in.** HyperProx finds the proxy in front of the website in its own proxy list, or else in the website's access log, and asks only when it cannot find one, without an error.
    - Technical: `POST /api/plugins/crowdsec/install/proxy` (admin, read-only); preview falls back to the same detection when no address is typed and answers `needsProxy` instead of a plain refusal.

## 2026-12-18 — Edit files in the Deck
### New
- **Edit a file on a host without leaving the terminal.** Type `hpx edit file`, right-click a file in Files and choose Edit, or press Edit when viewing a text file. It opens in an editor in the side panel with colours for the language, line numbers and search, and Ctrl+S saves it back.
- **Saving is careful.** The file is replaced in one step, never left half-written, and keeps its permissions, owner, line endings and character set. If someone changed the file after you opened it, the Deck tells you and lets you reload, see the differences, or overwrite.
    - Technical: `GET/POST /api/terminal/sftp/:id/edit`; temp file + rename in the same folder, mode and owner restored, size, mtime and checksum compared before the swap. The helper script is version 3 and adds `hpx edit`. The editor is CodeMirror 6, bundled.

## 2026-12-16 — Docs sites
### New
- **A Docs site recipe.** The New website wizard can make a documentation site: Starlight with search that runs from the site itself, a home page of feature tiles and a first guide with numbered steps and screenshots. It uses the HyperProx look (navy, teal, Barlow and IBM Plex Mono, all copied into the site) or Starlight's plain one, and the container builds it, so nothing is needed on your own machine.
- **Keep it in GitLab.** Choose a private GitLab project at install, or later from the site's card, and the site rebuilds on every push. A build that fails never replaces the site you have: the old pages keep being served and the reason is recorded.
- **A Docs plug-in.** Each docs site shows whether its last build worked, how many pages it has, when its search was last built, broken links between pages, and pages whose screenshots are older than the current release. **Rebuild** and **Re-take screenshots** sit behind the confirm step. Re-taking opens each address a page lists in a headless browser in the site's container and, for a site in GitLab, commits the new pictures with a write key that exists only for that push.
    - Technical: the recipe is `starlight-docs`; pinned Node, Astro, Starlight and Pagefind versions are in `lib/starlight/versions.ts`. The static-site deploy script gained an optional build command (`GIT_BUILD`, `GIT_BUILD_OUT`). A page lists its shots in its header; the format is in `docs/docs-site.md`.

## 2026-12-15 — HyperProx 0.10.0-beta
### New
- **Resize a disk from the guest.** A wizard grows a disk, and for a container it can also shrink one. It checks what is on the disk first, takes a safety copy, and offers **Restore original** if something goes wrong. Every step is recorded and you are told through each notification route you use.
- **History is a real timeline.** A guest's History tab now shows what happened to it, in order: changes, backups, starts and stops.
- **A GitLab plug-in.** See your GitLab projects, pipelines and runners alongside the rest of your homelab. The runner map shows real progress for each job, measured from its last passing run, and a hint of how much capacity each runner has left.
- **A CrowdSec plug-in.** Watch one website's attackers as they happen: a live attack feed, who is blocked and for how long, the community blocklist, and block, unblock and allow-list buttons. HyperProx can also install CrowdSec on a website container of yours, only when you ask, and it protects that website alone.
- **Create a container on a remote cluster** from the Command center, the same way you do on your own.
- **A NET column in the guest list** shows each guest's network address and bridge at a glance, with a small chart of traffic and the busiest guests first.
- **Favourites in the side menu.** Pin the pages you use most to the top of the menu. Each person has their own.
- **A top bar on every page**, with search (**Ctrl+K**), an alerts bell, the vault lock and your account menu. The side menu is now only for getting around.
- **A dashboard you can read at a glance.** One verdict ring, dials for each server, trends, and storage rings. Anything that needs you moves to the alerts bell.
- **Scheduled updates and reboots run while HyperProx is locked**, using a small key that can only do that maintenance.
- **Install a template or a TurnKey app from start to finish**, and **cancel or roll back** an install that is running or has failed.
- **Command center shows one card per cluster**, and you can open a remote cluster's own pages from it.
### Improved
- **Every column in the guest list sorts.** Click a heading to sort, click again to reverse, click a third time to clear. HyperProx remembers your choice, and on a phone there is a **Sort by** menu.
- **Text on the Infrastructure page is a notch brighter**, so it reads more easily.
- **ASUS plug-in layout.** AiMesh nodes now have a single button and larger type, with no instruction text.
- **AiMesh nodes are tracked by their MAC address**, so a node that gets a new IP address is found again by itself.
- **Plex now playing** matches Plex's own wording, counts streams once, and shows who watches most.
- **The local AI server** can use the key you already stored, and has a **Local only** switch.
- **A machine that needs a restart is never shown as "Up to date"**, and a server that is only waiting on slow disks no longer raises a processor alert. A new **Waiting on disk** alert says so in plain words.
- **Every change is now tested by a clean pipeline that blocks it from merging if a test fails**, so a broken build does not reach a release.
### Fixed
- **A vault command that stopped early no longer crashes HyperProx.** If the helper that talks to the vault quit before it had read everything, the whole service could go down; it now reports an ordinary error instead.

## 2026-12-14 — A top bar, and a menu that only navigates
### New
- **A top bar on every page.** It holds search (**Ctrl+K**, or **/**), an alerts bell, the vault lock and your account menu, so none of them is at the bottom of a long menu any more.
- **Ctrl+K finds and does things.** Type to jump to any page, setting, plug-in, node or guest, or to run an action: lock the vault, sign out, a new container or VM, open the AI panel, or see the current alerts.
- **The alerts bell** shows how many alerts are firing now, coloured by the worst one, and opens a list of the newest with a link to Monitoring.
- **The lock button** shows whether the vault is locked. An admin locks it with one click, and is asked first if an update, plug-in job or file copy is still running.
- **The account menu** shows who you are signed in as, your role, Settings, the theme, Sign out and the HyperProx version.
### Improved
- **The side menu is navigation only.** Its sections fold, the one you are in opens by itself, and HyperProx remembers which you folded, separately for each person on a shared browser. The old account card at its foot, which forced scrolling and could show the wrong version, is gone.
- **On a phone** the menu is a drawer opened from the top bar. Focus stays inside it while it is open, and Escape closes it.
    - Technical: `components/layout/AppBar.tsx`, `Palette.tsx`, `AlertsBell.tsx`, `VaultLock.tsx`, `AccountMenu.tsx`; rules in `lib/shell-nav.ts`; `GET /api/self-update/running-jobs` (admin) for the lock warning; Infrastructure reads `?q=`, `?node=` and `?new=lxc|qemu`.

## 2026-12-14 — Cancel an install, or roll it back
### New
- **Catalogue**: a running install has a **Cancel install** button. It finishes the step it is on, then removes only what that install made: its container, public name, proxy host, certificate (unless another host uses it) and generated login. Anything it reused is left alone.
- A failed install offers the same **Roll back**. You watch each step happen, then get a plain summary such as "Rolled back: removed CT 105 and its generated login." If a step cannot finish, it says exactly what is still there and offers **Retry the roll-back**.
### Improved
- Deleting a website that HyperProx installed now ticks its container by default (you still type its hostname), so the container is not left running behind a deleted site.
    - Technical: `POST /api/catalogue/wizard/jobs/:id/cancel` and `.../rollback`; the job reads "running" until the roll-back ends, so a deploy waits.

## 2026-12-14 — Restarts and disk waits are told straight
### Fixed
- **Updates**: a machine that still needs a restart no longer shows a green "Up to date". It shows **Restart waiting · Mon 09:00** when an automatic restart is scheduled, or **Restart needed** when none is, and its details say the same. Each has a **Restart now** button, with a confirmation.
- The counts and the top line on Updates now say how many machines need a restart, instead of counting them as up to date.
- **Processor very busy** no longer fires for a server that is only waiting on slow disks. The processor figure leaves out time spent waiting on disks, the same as the dashboard.
- A typo in the Plex plug-in's description is gone.
### New
- A **Waiting on disk** alert for a server that spends most of its time waiting on its disks for 10 minutes, in plain words: programs are slow because storage is busy, not the processor. The node cards on Monitoring show a small "disk wait" figure when it matters.
  - Technical: `NodeHighIOWait` in `config/prometheus/rules/cluster.yml`; `NodeHighCPU` and `/api/prometheus/nodes` subtract iowait.
## 2026-12-14 — Scheduled updates and reboots run while HyperProx is locked
### New
- Automatic updates and automatic reboots now run at their time even when nobody is signed in and HyperProx is locked. They use a small key of their own that can only do that maintenance, not open your vault or change anything else.
- A new setting, **Scheduled maintenance runs while HyperProx is locked**, is on by default. The Updates page now says "Runs while locked: on" instead of "only if HyperProx is still unlocked then".
### Improved
- The unlock screen only says an automatic update was skipped when the setting is off.
- Why a reboot locks HyperProx: the keyholder keeps the unlock in memory only, so a reboot or its idle timeout always lands locked. That is deliberate, and scheduled jobs no longer depend on it.
  - Technical: `lib/scheduler-credential` (role `HyperProxScheduler`: Sys.Audit, VM.Audit, Datastore.Audit; token `hyperprox-scheduler@pve!maintenance`; SSH key; AES-256-GCM sealed file, host key in `/var/lib/hyperprox-scheduler`); `UpdatesScheduler` and `AutoReboots` enter `runAsScheduler` when locked; `GET`/`PUT /api/updates/scheduler-credential`; existing installs set it up once on the next unlock.

## 2026-12-14 — Install a template or a TurnKey app from start to finish
### New
- **Install** on a template card now walks you through the whole job: where it goes, the container itself, live progress, and a finished app you can open. No more download box that leaves you stranded.
- **Where**: you pick the node and the storage the template is downloaded to. Only storages set up for container templates are offered, shared ones first, and the one that already holds your other templates is chosen for you. Storage that looks like media or backups is never offered, and Ceph data is marked as a poor home. Your last choice is remembered.
- A template that is already downloaded says where and when, and the install skips the download. **Download only** is still there if you just want the file.
- **Guest**: the next free ID and address from your naming rule, a name, cores, memory and disk (with the default shown beside each), the disk storage, network, unprivileged and start at boot, all editable.
- **TurnKey apps set themselves up**: HyperProx answers the first-boot questions in advance (root and admin passwords, admin email, domain, security updates, no TKLBAM sign-up), so nothing waits on a console. The passwords are made for you and kept in the vault.
- Each step shows its progress: download, create, first-boot answers, start, wait for first boot, then a check that the app answers and the root login is the new one.
- **The end screen**: an Open button for the app, the login shown from the vault on request, and optionally a public address (proxy host, DNS and certificate, undone again if any step fails).
- If an install stops part-way, one button removes exactly what it made (the container only while it still carries that install's mark, its vault login, any public name) and nothing else.
  - Technical: `lib/templates/wizard.ts` (download, inithooks, firstboot and health steps, `cleanup`, `loginOf`, `startPublish`), `storage-pick.ts`, `turnkey-install.ts`; `POST /api/templates/jobs/:id/(cleanup|login|publish)`; `GET /api/templates/create/options` now returns `templateStores`, `size` and `turnkey`.

## 2026-12-14 — Backups and restores, in one page
### New
- A **Backups** page for the whole cluster. It shows every backup job (what it backs up, when, where to, and what it keeps), every backup on every storage, and what needs attention, all readable on a phone.
- Make, change, turn on or off, run now and delete a backup job, with the schedule, the guests (chosen ones, all but some, or a pool), the storage, the mode, the compression, the notifications and how many backups to keep. The form tells you what each guest would do before you save, so a mistake shows up as you choose, not after.
- **Back up now** for one guest, to a storage you choose.
- Every backup on a storage, grouped by guest, with its size, date, whether the backup server verified it, its note and whether it is protected. Add a note, protect or unprotect it, or remove it (you type the guest's number to confirm).
- **Restore** to a new number or over the original, onto the storage you choose. A new guest starts with its network disconnected unless you say otherwise; replacing a guest asks you to type its number, keeps its current state first, and says what it will do. For a backup server's snapshots you can also browse and download single files (beta).
- A **Not backed up** list with a button that adds each guest to a job it may join. A guest that hosts a backup server is never offered a job that writes to itself: backing a server up into itself stalls its own backup and every guest queued behind it, so HyperProx refuses it when you make a job, change one, turn one on, run one now or back up a guest.
- **Stale numbers** (a guest that no longer exists but is still listed in a job make Proxmox fail that whole job on every node) are shown with one button that takes them out, and are left out automatically when you save a job.
- A map of what the Proxmox web interface does that HyperProx does not yet cover, in the order it will be built: Firewall, SDN, then Ceph. It is in the docs under roadmap.
    - Technical: `GET/POST/PUT/DELETE /api/backups/...` (`routes/backups.ts`, `lib/backups/`), the cluster-wide counterpart of the Proxmox Backup Server plug-in's backups routes; reads are operator (files and runs admin), every change is admin and confirmed and refused to API tokens, audited as `backups`. Restore reuses `lib/pbs/guest-backups/restore.ts`, which now takes an exact volume and a typed number. Run now sends one `vzdump` per node for the guests the job covers, with the job's own settings. The backup server's guest is found from the address of the cluster's `pbs` storage, never from a name or number.

## 2026-12-14 — Google numbers sit with the other metrics
### Changed
- A website's Google search numbers are no longer a separate block at the bottom of its page. Clicks, impressions, click-through rate and average position are four tiles right under the visitor tiles, marked Google, and the Google chart sits in the Traffic card under the visitor chart. Google's top pages, queries and countries are tabs on the Top pages and "Where visitors came from" cards.
- Connecting, refreshing and disconnecting Google moved behind a small Google Search button at the top of the page. Until Google has numbers, or when it is not connected, the tiles show a dash and say why instead of showing zeros.
    - Technical: `useSearch` reads `/api/site-metrics/sites/:id/search` once for the page; `GoogleTiles`, `GoogleChart`, `GoogleList` and `GoogleSettings` replace the old `SearchConsole` section. No API change.

## 2026-12-14 — Google search numbers on each website
### New
- A website's page can now show how it does in Google search: clicks, impressions, click-through rate and average position over time, plus the top queries (ones containing "proxmox" are marked), top pages, countries and devices. Connect it once with a read-only Google service account; the page lists the five steps with links, shows the email to add in Search Console with a copy button, and says in plain words what is missing if something is not set up yet. The key is kept in the vault.
- The first read takes your last 16 months and shows its progress; after that HyperProx reads the latest days once a day, and Refresh now reads again at once. Google runs two to three days behind, so every figure says which day its data runs to.
    - Technical: `/api/site-metrics/sites/:id/search`, `/api/site-metrics/search/key`; tables `SiteSearchRow` and `SiteSearchState`; the key is the vault item `hyperprox:search/google-search-console`.

## 2026-12-12 — Redirects
### New
- The Proxy page can now make redirects on Nginx Proxy Manager: give a name and the address it should send visitors to, and HyperProx makes the DNS record, the redirect and its HTTPS certificate, showing each step while DNS spreads. Long addresses with a path and query are kept as written.
    - Technical: `/api/proxy/redirects` (preview, apply, job, list); NPM stores the path inside `forward_domain_name`, so characters nginx would misread are percent-encoded and `;` is refused.

## 2026-12-08 — Plex says why it could not delete, and ASUS names get smarter
### Improved
- When Plex cannot delete something, HyperProx now says why in plain words: which folder Plex cannot write to and how to fix it, or that the Allow media deletion setting is off. Plex, Sonarr and Radarr failures no longer show bare status codes.
- The ASUS page names more devices correctly: smart plugs, switches, bulbs, cameras, speakers and network gear are recognised from their model, generic host names are no longer taken as names, machines HyperProx already knows from your cluster are named from it, and a device is only called wired when the router says so.

## 2026-12-07 — Guests: container memory now includes shared memory
### Fixed
- A container's RAM in the Guests list was too low whenever an app kept data in shared memory (a model loaded into shared memory is the usual case), because Proxmox leaves it out. The list now shows apps plus shared memory, and hovering the figure shows "apps, shared, cache".
- Each node tile now shows the node's used RAM beside what its running guests hold, so the two can be compared.
    - Technical: the figure is read from each running container's cgroup `memory.stat` over the node login, one read-only command per node, cached 15 s; without a node login the list keeps Proxmox's number. `memParts` on the guest list rows.

## 2026-12-07 — ASUS: every device on your Wi-Fi gets a real name
### New
- The ASUS page no longer says "Unknown device". Each device shows the best name HyperProx can find, an icon for what it is, and one line saying how it knows. A guess is marked as a guess.
- Names come from, best first: a name you gave it, the name the router's DHCP lease holds, the ASUS router's own client list, Home Assistant, Plex and Tautulli, and what the device's software and maker say it is. The maker comes from a complete built-in copy of the IEEE registry, so nothing is looked up online.
- A phone or laptop with a private Wi-Fi address now says so, is matched on its software and host name where it gives them, and is offered for naming instead of being left blank.
- Every card has **Name this device**: a name, what it is, whose it is and which room. It is kept in HyperProx only and recorded in the audit log. A new **Unnamed devices** filter lists what still needs a name, and **Accept suggested names** saves the guesses in one go.
- Probing is off by default, and an admin can turn it on per network. About once a day and one device at a time, it asks each new device for its name. It never logs in or changes anything. When it is off, the page says what it would add.
    - Technical: `lib/asus/identify`, `routes/asus-identity.ts`; names in `data/asus-device-names.json`; `POST /api/plugins/asus/instances/:iid/devices/{name,accept,forget}` (operator, confirmed) and `.../identify-settings` (admin, confirmed). The registry is `scripts/build-oui.mjs`.

## 2026-12-03 — Plex: HyperProx notices when plex.tv loses your server
### New
- The Plex page now checks that plex.tv still lists your server as a server. If another app overwrote its record (Home Assistant's Plex integration once did, which hid the server from the Plex website while apps that remembered its address kept working), the page says so in plain words, and you get a warning in your notification channels within minutes instead of days.
- **Re-register with Plex.tv** restarts Plex so it writes its own record again, then checks it. Before anything restarts, it shows who is watching right now and lets you restart now or wait until nobody is watching.
- On the Home Assistant page, **Repair Plex link** removes the Plex integration that caused it, runs the same restart and tells you the one step left: add Plex to Home Assistant again with its sign-in.
    - Technical: `GET /api/plugins/plex/identity`, `POST /identity/reregister|cancel` (operator) and `/identity/ha-repair` (admin), each restart confirmed in the page and audited. Home Assistant entries are deleted only when Home Assistant lists them as domain `plex` at that moment. Alert type `plex.identity` (Media family).

## 2026-12-02 — The Updates page opens on what it already knows
### Fixed
- The Updates page now opens at once on the last read of your machines, stamped "As of …", instead of showing dashes and a disabled button for minutes after HyperProx restarts. A new read runs behind it, and the button is never held back by it.
    - Technical: the last inventory read is kept in `data/updates-inventory-<cluster>.json` and served first after a restart while a fresh read runs; only one forced read runs at a time.
- The red "Could not reach HyperProx" message no longer appears when HyperProx is simply still working or a connection blips for a second. It shows only when the connection really stays down or the server reports an error, and it says what could not be loaded.
- The pick-your-own list and the daily check now count the same thing: packages, with app and image updates named separately, and the time they were read.
- The line about the last update no longer says "nothing needs attention" while updates or security fixes are waiting. History shows "done with issues" (amber) when something in a run failed.
- A guest that lists openssl as "held or kept back" is now explained: Ubuntu rolls some updates out in stages and the guest's turn has not come yet, so it arrives by itself. A real hold is still named as one.
    - Technical: the plan and the run use the same `apt-get upgrade --with-new-pkgs`; packages apt reports as "deferred due to phasing" are now read and told apart from holds and dependency conflicts.
### Improved
- On a phone, the plan preview wraps instead of cutting off its last column, and each History run is a card with the whole summary readable.

## 2026-12-02 — Update now no longer hangs, and the Updates numbers agree
### Fixed
- Pressing Update now no longer sits on "Reading the machines…". It uses the check you just ran, so the plan appears within a few seconds. If HyperProx really does have to read the machines, the button shows how long it has been, and after a minute and a half it stops with a clear message, and nothing is changed.
    - Technical: `updateNow` reads `GET /api/updates/targets` from the cache instead of forcing `?refresh=1`; the read gives up after 90 s and reports it.
- The headline, the Nodes list and the Guests list now come from the same check. Before, a check that finished after the page was opened could leave "12 machines have updates" above "0 of 5 behind". The "last update finished" line also says newer updates have come out when machines are behind.
- The "Updates finished" message now counts items, not steps, and says what failed and why: "0 of 1 item updated, 1 failed", then "Failed: Plex Media Server 1.43.5 → 1.43.6: the check failed…". An app update reads the same as a package update.
- The address that messages link to is now set in Settings (Public address, also listed on the Settings page) and always wins. Before, an address set when HyperProx was installed could not be changed from the page, so a Discord message could link to an address your phone cannot open. Saving is checked and recorded in the audit log, and clearing it goes back to the installed address.
    - Technical: the saved setting now takes precedence over `HYPERPROX_PUBLIC_URL`, which stays as the default.
- An app update's "Check before updating" box no longer calls an addition a breaking change. A note such as "Report database migration progress in the maintenance response" is left alone; only real breaking language (breaking, removed, no longer supported, incompatible, a required migration) is flagged.
- The app-update dialog no longer says "the job says how to undo it by hand" for apps that keep their previous version. It says HyperProx puts the old version back by itself if the check fails, and a Roll back button stays afterwards.
- On a phone the floating AI button no longer covers the buttons of a dialog (it hides while one is open) or the last buttons on a page.
### Improved
- Guest names on a phone are shown in full, with the badges under them, instead of being cut to "ru…" and "se…". A node with many badges (such as the one that runs HyperProx) shows them on their own line.
- The two "Check now" buttons say what they check: "Check machines now" and "Check for a HyperProx update". The HyperProx card now comes after the machines, and the Skipped list says why guests were skipped before you open it. The channel choice in the HyperProx settings no longer runs off the edge of a phone.

## 2026-12-02 — Failing indexers can be fixed from the card, and Plex updates safely
### New
- A failing indexer on the Arr Stack's "Needs you" tab now says why it is failing (a Cloudflare check, too many requests, a timeout, the site down) and has buttons on the card itself: Test again, Use FlareSolverr, Pause for a few days, Turn off, Remove, and Find a replacement. Each one asks first, is written to the audit log, and reads the result back from Prowlarr.
    - Technical: `GET /api/plugins/arrstack/indexers`, `GET /indexers/replacements`, `POST /indexers/actions` (admin, confirmed in the page, refused to API tokens). The reason is read from Prowlarr's own log; a pause is kept in the settings table and ended by a 15-minute timer.
- Find a replacement lists public torrent indexers Prowlarr knows that you do not have yet. Prowlarr tests one before it is added, so a broken one is never added.
### Improved
- Plex updates now refuse while anyone is watching and offer only "Update when idle". The update keeps a copy of the Plex package it replaces, so Go back works even though a container with shared folders cannot be snapshotted.
- After a Plex update HyperProx checks that Plex answers with the new version and that the graphics card is still visible inside the container, and undoes the update if it is not.
    - Technical: the previous `.deb` is kept in `/var/lib/hyperprox-plex-previous` (apt, the apt cache or plex.tv, checked by name and version), the update is refused when no copy can be had, and `restore()` reinstalls it. `AppIssue.idleOnly` hides the "anyway" button.

## 2026-12-02 — The same GPU dials for every graphics chip
### New
- Every GPU on the dashboard (NVIDIA, Intel and AMD) is now the same dial card: Load, Memory, Temp, Power and Video, three across on a phone, with the last hour as a small trend line under each dial.
- NVIDIA cards also show the video encoder and decoder load (what Plex hardware transcoding uses), fan speed, core and memory clocks, the performance state, PCIe link and encoder sessions with their frame rate.
- When a card is being slowed down it says why in plain words, such as "slowed down: too hot" or "slowed down: power limit".
- Every process using a GPU is listed with the container or VM it runs in and the video memory it holds, so a Plex transcode shows up next to the AI jobs. Built-in Intel and AMD graphics list theirs too.
- Built-in graphics have no temperature or power sensor of their own on some chips. The Temp dial then shows the processor package temperature, and AMD chips that only report whole-chip power show it labelled "Package". A figure a chip does not give is an empty "not reported" dial with the reason, never a broken one.
### Fixed
- A GPU can no longer appear twice in the list, and every card now has a "Used by" line.
- The GPU cards stay where they are between refreshes: dedicated cards first, then by server name, each card keeps its dials and lines (a missing figure says "not reported" in place), and one slow answer no longer flips a card to "not monitored".
- The dial's screen-reader label now reads the value shown (such as 41 W) instead of the percentage of the dial.
    - Technical: new `lib/gpu-detail.ts` reads nvidia-smi (`--query-gpu`, `pmon -s um`) and DRM fdinfo through the existing node login, read-only, cached 10 seconds; `lib/gpu-live.ts` adds RAPL package power, coretemp/k10temp package temperature, per-card NVIDIA power and a one-hour `query_range` history; the card is `GpuRow` in `GpuCard.tsx` for every vendor.

## 2026-12-01 — Updates say what they left behind
### Fixed
- Servers with a few packages held on purpose, such as a GPU server whose kernel is pinned, now get the packages that apt used to keep back for lack of a new dependency. It installs new dependencies but never removes anything, never touches a hold and never moves the kernel pin.
- A server is never left out of an Updates plan without a line saying why: up to date, nothing it can install, or what is wrong.
- Packages held on purpose are listed as "held by policy" and no longer count as being behind.
- When a run finishes, the report and the Discord message name every machine still behind and the packages kept back, and say how many machines were updated. One message per run.
- Pressing Update twice joins the run already going instead of failing.
- The Updates page no longer counts packages held on purpose as behind. The Discord history now keeps what each message said, and repeated identical Updates available or paused messages are sent once.
    - Technical: node and guest upgrades use `apt-get upgrade --with-new-pkgs`; `UpdatesNode.heldPending` / `keptBack`, `UpdatesReport.leftBehind`; `POST /api/updates/jobs` returns 200 `{ joined: true }` for the same ask while a job is active.

## 2026-12-01 — Start the local AI model from the AI panel

### New
- The AI panel and the AI operator settings page can now start the local model themselves. The line under the question box says "Local model: not running" with a Start button, shows how far loading has got, and offers Unload once it is ready.
- Before loading on a graphics card, HyperProx checks how much video memory is free. If loading would squeeze something that shares the card (a media server transcoding, for example) it tells you in plain words how much is needed and how much is free, and offers "Load on CPU instead" (slower, the card is left alone), "Load anyway", or leave it. It never stops anything else.
- A local model that HyperProx started is unloaded again after it has sat idle (15 minutes by default, set on the AI operator page, 0 keeps it loaded), so the graphics card goes back to the other things that use it. A model you started yourself is never unloaded for you.
- With no local model set up, the line offers "Set up a local model" and recommends a small one.
- Start and Unload are admin actions, confirmed on the page and written to the audit log.
    - Technical: `GET /api/ai/operator/local`, `POST /api/ai/operator/local/start` (`mode`: auto, cpu, anyway; 409 `gpu_tight` with `options` when free VRAM is short) and `POST /api/ai/operator/local/stop`. A llama-server service is found from the address's port and started or stopped with systemctl through Remote access; "on CPU" uses a drop-in under /run that is gone at the next reboot. New setting `localAutoUnloadMin`.

## 2026-12-01 — Updating one app is quick, and a failed one tells you where things stand
### Fixed
- "Update all" in a plug-in no longer times out after 60 seconds. It reads only that plug-in's own apps, shows "Reading 3 of 5 apps…" while it works, and names any app that was slow with a Retry for just that one.
- Updating one app no longer waits minutes for a check of the whole cluster. It checks only the guest the app lives in, skips the package-list refresh it never needed, and the screen says what it is doing ("Checking the arrstack container…", "Pulling FlareSolverr and restarting it…").
- Updating an app from a compose file no longer fails with "the compose file no longer reads cleanly". The check was given the project name with stray quotes in it. The same slip is fixed in the Nextcloud update.
- HyperProx no longer restarts for an update while an install, copy, restore or certificate order is running. One check covers every kind of job, and says what is running.
- When an update fails and puts your compose file back, it now says so plainly (your file is back as it was and the app is still on its old version), and offers Retry instead of telling you to restore by hand.
    - Technical: lib/busy.ts mirrors every database job table and registered in-memory source into the busy markers once a second; deploy.sh reads them (`HYPERPROX_DEPLOY_WAIT_MIN=N` waits); test/busy-registry.test.ts fails for an unregistered job kind. plugin-apps reads run as background jobs (202 with progress, join=1), per-app 20 s limits, guest reads 5 min cache, plan guards cached 60 s (a run still reads them live), excluded guests are never read by a plan; scoped `onlyGuests` inventory for app-only runs; compose `C` is a shell function.

## 2026-12-01 — The Deck lists your other servers

### New
- The Deck now lists every server you have connected to HyperProx, each under its own heading with its nodes, containers and VMs, and a one-click terminal for each.
- Each server has a "Set up terminal access" button (admins only, with a confirm). It adds HyperProx's own key, one labelled line, to that node's root `authorized_keys`, and says so plainly. "Remove terminal access" takes exactly that line out again.
- Every Deck session on another server is recorded in the audit log: who, which server, which host, and when it started and ended.
- A server that cannot be reached is shown as unreachable with the reason in words, and the list follows servers as you add or remove them.
    - Technical: `GET /api/terminal/remote-clusters`; `POST|DELETE /api/clusters/:id/deck/:node` (admin, re-confirmed). The key lives in the vault under `cluster-ssh/<id>` as `deck-<node>`; panes use ids `rc-<id>-node-<node>`, `rc-<id>-lxc-<vmid>`, `rc-<id>-qemu-<vmid>`, and guests are entered through their node with `pct enter` or `qm terminal`. Audit actions: `cluster.deck_access.setup|remove`, `deck.remote.session.start|end|failed`.

## 2026-12-01 — Installing on a single standalone Proxmox server

### Fixed
- The one-command installer no longer stops at the end, and undoes everything, on a Proxmox server that is not part of a cluster.
- The installer's failure message names the right step, and no longer says a token was both removed and not removed.
- The installer no longer warns that Docker will fail on a container where it works.
- The setup wizard calls a single server a server, with its own name and one node, instead of "no quorum".
- Skipping node health monitoring no longer leaves a critical "Node is down" alert on the dashboard.
- Installs made before the project's history was tidied up are offered updates again on the developer "track main" channel, instead of being told nothing can be offered.
- Update HyperProx works again: since deploys became zero-downtime, the updater refused every new version as "not one it knows how to follow". It now accepts them.
- If the project's history is ever rewritten again, an install on the developer "track main" channel is offered the newest commit when it is newer than the one it runs, and moves to it by hand-started update with its settings and data kept.

- The Catalogue install review now shows picked media folders as part of the install (and the backup note says the guest is paused briefly), and a graphics card you chose is no longer described as something to add later.

### Changed
- `bootstrap.sh -y` no longer installs monitoring software on your Proxmox nodes by default; add `--host-monitoring` to switch it on, or say yes when it asks.

## 2026-12-01 — A standard for every Catalogue app, and media libraries that are ready

### New
- Every Catalogue app is held to seven points: a web address with a proxy host and certificate, its login in the vault, a backup, monitoring with an alert, a place under the update policy, a plug-in panel, and, for media apps, your media library. The install review shows what will be done about each, and the backup, monitoring, update and plug-in steps can each be switched off.
- Open an app in the Catalogue to see which points hold and which are missing. Each missing one that HyperProx can set up has a **Set this up** button, so apps you installed earlier can be brought up to the standard too.
  - Technical: `lib/catalogue-standard`; backups go in a job HyperProx made (snapshot, suspend for a container with a bind mount, stop for a machine with a device), monitoring is `hyperprox_app_up` with the `CatalogueAppDown` rule.
- The media folders you pick now become libraries in the app: Jellyfin, Plex (movies, shows and music), Unmanic, Tdarr (with processing left off until you turn it on), the Arr Stack's root folders, and Immich's photo libraries. Each is read back from the app.
- Hardware transcoding for Jellyfin on Intel or AMD graphics is an option in the install (the default is none). It says that the card is shared, and an existing guest's graphics settings are never touched. The Catalogue can also list each node's graphics and what already uses them.
- For apps where you make the first account yourself (Nextcloud, Gitea, Uptime Kuma, Tautulli, Nginx Proxy Manager), **Set this up** keeps that login in the vault. A new Nextcloud trusts its public name, and giving an installed one a name adds it to Nextcloud's trusted domains.
- Tautulli running as a Home Assistant add-on is found by reading Home Assistant's add-on list (nothing in Home Assistant is changed) and offered to the Plex plug-in.

## 2026-12-01 — Templates move into the Catalogue, Storage and Guests

### Changed
- The separate **Templates** page is gone; its old address redirects. **Base systems** (Proxmox's official container templates and cloud images), **TurnKey** appliances and **Your templates** (your VM templates, ready to clone) are now sections of the **Catalogue**, with a **Catalogue sources** panel that switches each on or off. Installing any of them opens one form (node, ID and address from your naming rule, size, the login kept in the vault) and shows the plan first.
- **Storage** has a new **Templates & ISOs** tab: per storage, the downloaded container templates and ISOs, the space they use, ISO download from a web address with a checksum, and delete (refused for an ISO a guest uses).
- **Convert to template** (one way, with a warning) and **Clone** are now on the guest itself, and a **Templates** filter on the guest list shows your templates.

### New
- Each TurnKey appliance is matched to the HyperProx plug-in that fits it (Nextcloud, WordPress and Ghost, Jellyfin). Every other appliance gets the **TurnKey appliance** panel: version, services with a restart button, web links, TKLBAM backup status, waiting security updates, and where its login is kept in the vault; every problem has a fix button.
- **Request a plug-in** on every Catalogue item without one opens a pre-filled GitHub issue from your own account (only the app name and id are sent). When one exists the button reads **Add your vote**, and the most requested come first with their thumbs-up count.
- A daily **Catalogue sync** notices new, updated and withdrawn TurnKey appliances and base templates by itself, adds a "What's new in the Catalogue" note, notifies on big additions and alerts if it fails. Withdrawn templates are marked, never removed from your guests.
- Community collections are designed (docs/design/community-collections.md), shown switched off, and not built.
    - Technical: `/api/templates/sources`, `/vztmpl`, `/news`, `/turnkey/*`; `/api/catalogue/plugin-requests` (public GitHub issues, cached six hours; the repository is the single constant `PLUGIN_REQUEST_REPO`); `lib/templates/catalogue-sync.ts`; `.github/ISSUE_TEMPLATE/plugin_request.yml`.

## 2026-12-01 — Updating HyperProx itself, and going back
### New
- **A HyperProx card at the top of Updates.** It is about the HyperProx application itself and shows the version you run, the newest version on your channel, and what changed between the two. The container HyperProx runs in is separate: its packages are updated with the other guests, below.
- **Update HyperProx** installs a tagged release without taking HyperProx down for more than a restart: it is built on the side, switched in, checked, and put back automatically if it does not come up. Progress shows live, even through the restart.
- **Roll back to previous version.** One button switches back to the build kept from before the last update. Nothing is rebuilt and your data is not touched; it is refused when the version you run changed the database in a way the older one cannot read.
- **A Beta channel.** It offers releases including pre-releases, such as 0.9.0-beta. Stable offers full releases only, and "Developer: track main" is the old alpha channel for people who build HyperProx.
- **Automatic install for the channel you follow** (stable or beta). It stays off until you turn it on, and installs only in a quiet window (03:00 to 05:00 unless you change it).
    - Technical: `/api/self-update/rollback` and `/rollback/preview`; the updater runs `rollback.js`, which switches releases with `bin/hyperprox-release`. A release tag is read again at the remote and must still point at the commit you confirmed.

### Improved
- In an update run, the HyperProx container is now called "HyperProx's container" (its operating-system packages), so it is not confused with updating HyperProx itself.
- Updating HyperProx now waits for any Updates run, plug-in job or file copy to finish, instead of restarting under it.

### Before you update
- The stable channel no longer offers pre-releases. An install on a pre-release such as 0.9.0-beta follows the Beta channel by default; the choice is in Updates → HyperProx → Settings.

## 2026-12-01 — Backups from the Backup Server page: coverage, restore and tests
### New
- The Proxmox Backup Server page now lists every guest with whether a backup job covers it, when it was last backed up, and why not if it is left out (a job that is off, an excluded guest, no job at all). Admins can add a guest to a job, take it out, or make a new job (schedule, storage, mode, retention, notifications). Every change goes through Proxmox itself and is read back.
    - Technical: changes use the cluster's backup-job API with HyperProx's own Proxmox credentials; the backup server's read-only token is not widened. Admin, confirmed in the page, refused for API tokens, audited.
- Built-in safety rules: the backup server's own guest is refused a job that writes to that same server (self-backup stalls every other backup) and offered a different storage; stopped guests are warned about (they are read in full every run); a container with a bind mount cannot use snapshot mode, and the page says why. Jobs that list a guest that no longer exists show as a problem card with a fix button.
- Restore from a per-guest timeline of backups (date, size, verified, protected): as a new guest (a new number and address from your naming rule, your choice of node and storage, started with its network disconnected so it cannot clash with the original), over the original (you type its name; HA is stopped through HA and put back; the current state is backed up first), with live output. "Test this backup" restores to a throwaway with the network off, checks it boots, and removes it; it can also run on a schedule (off by default).
- Clearing and pruning: unprotect a protected backup (its own confirmation), delete a guest's whole group by typing its number, see what a prune keeps and removes and how much it frees, edit the prune job's retention, and delete orphaned backups of guests that no longer exist. Space returns after the next clean-up.
- Every guest list now shows a Backup chip (backed up and when, or not backed up), an "Add to backups / Remove from backups" action that chooses the job, and a bulk "add these to a job" for selected guests.
### Before you update
- Browsing a backup's files (beta) lists files but downloading one depends on Proxmox's file-restore helper, which can time out; the page then offers to restore the whole guest as new instead. The restore over the original, the restore test and the HA stop and start are covered by automated tests but have not yet been run against a live cluster.

## 2026-12-01 — Jellyfin, and media folders in the Catalogue
### New
- Installing Jellyfin from the Catalogue now ends with a working library: pick your media folders, say what each holds (Movies, TV, Music, Photos or Other), and HyperProx mounts them, finishes Jellyfin's setup, creates one library per folder and starts the first scan.
    - Technical: new Media folders step in the install wizard; folders are bind-mounted (read-only if chosen), shared only when the path exists on every node, and reached by a group map, never by remapping a user.
- A Jellyfin plug-in shows who is watching and whether each stream is direct play or transcoding (and why), your libraries, what nobody watches and duplicate copies. Removal goes through Radarr or Sonarr, never Jellyfin's own delete.
- Jellyfin problem cards come with fix buttons: restart a server that stopped answering, stop and rescan a stuck library scan, and update with the changelog.
- "Your media folders" can be remembered in HyperProx, so later installs start from them.

## 2026-11-30 — Signed releases

### New
- **Release tags are now signed.** The signing key's fingerprint and a short guide to checking a tag are in the docs and on hyperprox.dev, so you can confirm a release really came from HyperProx.
    - Technical: SSH signing key published in `.github/allowed_signers`; see docs/verifying-releases.md. v0.9.0-beta was re-tagged (same commit) with a signature.

## 2026-11-30 — HyperProx 0.9.0-beta

### New
- **HyperProx is now in beta.** This is the first numbered release: installs on the stable channel are offered it on the Updates page, and its version shows in Settings, the sidebar footer and the health check.
- **Easier bug reports.** There is a "Report a bug" guide on hyperprox.dev and in the docs, and the GitHub issue forms ask for the version, your Proxmox version, steps, logs and screenshots, with a reminder to remove host names and IP addresses first.

### Improved
- **Beta versions are compared correctly.** HyperProx knows 0.9.0-beta is newer than any alpha and older than the final 0.9.0, so it never offers you an older version.

### Before you update
- It is beta software. Take a backup first, as for any update.

## 2026-11-30 — Single sign-on

### New
- **Sign in with your own provider.** Settings → Single sign-on lets people sign in with Authentik, Authelia, Pocket ID, Keycloak, Google and other OpenID Connect providers, or with a directory such as LLDAP, Active Directory or OpenLDAP.
- **Groups decide what people can do.** You say which group is a viewer, an operator or an admin. Someone in none of them is refused, and nobody can become the owner this way.
- **It never opens the vault.** Single sign-on cannot unlock HyperProx, reveal a secret, open Users or API tokens, change the sign-in settings or save into the vault. Your vault sign-in always works, even if the provider is down.
- **New plug-ins for LLDAP, Authelia and Authentik** show your users and groups, recent sign-ins and failures (and Authentik's apps and outposts), with a fix button on every problem and **Use as HyperProx's sign-in**.
- **New Catalogue installs for LLDAP, Authelia and Authentik.** Authentik needs more memory (2 GB at least, 4 GB recommended).
    - Technical: `lib/sso` (openid-client with PKCE, state, nonce and a signature check; ldapts with LDAPS or StartTLS), sessions with an `sso:` id that are never vault sessions (`lib/auth.ts`, `lib/gate.ts`), settings in the vault item `auth/sso`, `PUT /api/sso/settings` owner-only with the master password.

## 2026-11-30 — Pick your VPN server, and your VPN provider

### New
- The Arr Stack's VPN panel now lists the servers your VPN offers with port forwarding, nearest first, each with how long it takes to reach, and shows how the tunnel is doing right now. Press **Switch** on one and downloads pause for about a minute while the VPN moves there.
- If the new server does not come up and give you a forwarded port within about two minutes, HyperProx puts the old one back and tells you.
- A tip appears when the server you use is far slower to reach than the best one.
- A **Providers** tab lists the VPN providers Gluetun supports and which of them can forward a port (a provider without one is marked "Slower torrents: no open port"). An admin can save a provider's login in the vault and switch to it; the same automatic put-back applies.
    - Technical: `GET /vpn/servers`, `POST /vpn/servers/measure`, `GET /vpn/providers`, `POST /vpn/provider/login`, `POST /vpn/switch`, `POST /vpn/provider/switch` (both confirmed), `GET /vpn/switch` (progress) in `routes/arr-vpn.ts`; `lib/arr-vpn/servers.ts` reads Gluetun's `servers.json` in the container, pings from the guest and builds one base64 plan of the settings keys to write (only the keys the compose file takes from the settings file; a dated `.env.bak-vpnswitch-*` copy first, restored on a failed verify). Logins are stored under the `arr-vpn` vault category and never audited or logged.

## 2026-11-30 — Every Catalogue app says what it is

### New
- Every app in the Catalogue now has a one-line summary and small **Website** and **Docs** links on its card. Open the details drawer for the full picture: what the app is, what HyperProx sets up when it installs it, what size it needs, how it is kept up to date, its licence, and a link to its plug-in when it has one.
- hyperprox.dev has a page for each app (Catalogue, then **Details**), with the same information, and the Catalogue there is shorter to scan: a short card per app, with search and category filters.
    - Technical: the words and links live in one file, `apps/api/src/lib/catalogue-info.ts`. Sizes and the setup list are worked out from each recipe, `GET /api/catalogue` sends them as `info`, and `docs/catalogue.md` lists every app from the same data. A test fails if a recipe has no entry or a link is malformed.

## 2026-11-30 — Storage explains where the space went

### New
- Storage has a Space tab that explains the numbers. After you delete something big, the used figure drops slowly because Ceph releases the space in the background; HyperProx now says how much is still being released and about how long is left, with a progress bar.
- Recycle bins: HyperProx finds the recycle bin that Sonarr, Radarr and Lidarr keep, shows how big it is, how old its oldest item is and when the apps clean it themselves, and lets an admin empty it with Empty now after seeing what is inside.
- Each pool is shown against Ceph's own limits, in plain words ("the fullest disk, osd.12, is at 83%; Ceph warns at 88%"), with how fast it is filling and when it would run out.
- See what is using the space: the biggest folders on CephFS, the biggest disk images, who is reading and writing the most right now, and any rebalancing in progress.
- A card at the top of Storage lists anything that needs a look (a disk close to the warning level, a pool that fills within 30 days, a recycle bin over 50 GB, a release that has stopped) with a button for the fix. Every figure shows when it was read.
    - Technical: `GET /api/storage/space`, `POST /api/storage/space/bins/empty` (admin, confirmed on the page, refused to API tokens, audited before and after; deletes only the entries shown, inside the bin the app names, and never follows a link).

## 2026-11-30 — Load balancing keeps headroom

### New
- Load balancing no longer suggests a move that would leave the node it goes to short of room. By default no move may take a node above 75% memory or 70% CPU, and a move that lands close to those limits has to gain twice as much to be worth it. Both limits are in Settings.
- **Placement pins.** Under any guest on the Load balancing page you can choose Keep on this node, Never move, Avoid these nodes or Prefer these nodes, and the plan respects it and says "pinned by you".
- Each node can now be marked Infrastructure (keep extra headroom) or Don't fill (never a destination), and can keep some memory for itself, which counts as in use.
- A new **Moves not suggested** list under the plan shows each move that was looked at and the limit that stopped it, for example "would push this node's RAM to 82% (limit 75%)".

### Improved
- A move that would leave its destination busier than the node it came from is now explained in that list instead of silently skipped.
    - Technical: new settings `destMemMax`, `destCpuMax`, `pins`, `nodeRoles`; `PUT/DELETE /api/placement/guests/:type/:vmid/pin` and `/api/placement/nodes/:node/role` (admin, audited); `BalancePlan.notSuggested`.

## 2026-11-30 — Templates

### New
- A new **Templates** page covers what Proxmox offers for installing things, in one place. Browse Proxmox's container templates (Debian, Ubuntu, Alpine, TurnKey appliances and more) as tiles, search them, and download one with a progress bar. Tiles show what is already downloaded and where.
- **ISO images** lists every image with the guests that still use it, downloads from a web address with the publisher's checksum checked by Proxmox, and refuses to delete an image a guest still uses.
- **VM templates**: turn a stopped VM into a template (it says this is one way), see your templates and the clones that depend on them, and clone one, linked or full.
- **Cloud images**: pick an official Debian or Ubuntu cloud image and HyperProx builds a cloud-init template from it, so new VMs are ready in a few clicks.
- **Create from template** works for containers and VMs: it suggests the best node, an ID and an address from your naming rule, makes the root password or SSH key and keeps it in the vault, can add the guest to HA and a backup job, and shows you the plan before it runs. It then runs as a tracked job with live output.
- Every change is confirmed, kept to admins, refused to API tokens and written to the audit log.
    - Technical: `/api/templates/*` (`routes/templates.ts`, `lib/templates`). Uses Proxmox's `aplinfo`, storage `download-url`, qemu `clone`/`template` and the normal create calls; a running job holds a busy marker so deploys wait.
## 2026-11-30 — Update programs from inside their plug-ins

### New
- Every plug-in whose software HyperProx can update now has an **Updates** card: each program with its installed version, the newest version, "Up to date" or "Update available", and when it was checked. Arr Stack (Sonarr, Radarr, Prowlarr, Lidarr, qBittorrent, gluetun, Seerr), Plex, Immich, Nextcloud, Open WebUI, Ollama and MeshCentral update from there with the same snapshot, confirmation, live output and roll back as before.
- Every update shows **what changed**: the release notes of each version between yours and the newest, newest first, with breaking changes, migrations and deprecations highlighted, and a link to the full notes. When the notes cannot be read it says "No changelog available" and still links to them.
- **Update all** in a plug-in runs its waiting updates one at a time and stops at the first failure.
- Plex warns when people are watching ("2 people are watching") and offers **Update anyway** or **Update when idle**. A Plex update never touches the NVIDIA driver.
- A plug-in's "What needs you" section now says "N updates available", with the button beside it.
- Home Assistant, QNAP firmware, MikroTik RouterOS and ASUS firmware show their version and changelog with a link to where you update them. They are not updated from HyperProx, and the card says why.
    - Technical: new providers in lib/app-updates (compose-app, plex-app, nextcloud-app), changelog.ts, show-only.ts; route GET /api/updates/plugin-apps; the version parser accepts a fourth build number.

## 2026-11-30 — Edit the updates policy on the page

### New
- **Policy** on the Updates page edits what is updated without opening a file: exclude or include a guest (with a reason), choose upgrade-only or full for a node, add or remove its package holds, change the accepted Ceph warnings and the schedule. Each change is confirmed, recorded, and kept safe with a backup of the old file; the page shows who last edited it and when.
- Removing a hold or kernel pin from a protected node, or giving it a full upgrade, makes you type the node's name first.
- **Update while stopped** for guests that are normally off: a run starts the guest, updates it, then shuts it down again. **Never start** keeps a guest from ever being started.

### Improved
- The Skipped list now says why each guest is skipped and offers the fix next to it: Edit policy, Update while stopped?, or "Not updated by HyperProx (Windows)".
    - Technical: `GET`/`PUT /api/updates/policy/editor` (admin, in-page confirmation, never an API token, etag-checked, audited as `updates.policy.edit`); writes through the `yaml` Document API so comments survive, with `.bak-` copies and `.edited.json` beside the file. New policy keys `update_while_stopped`, `never_start`, `note` (guests) and `protected` (nodes).

## 2026-11-30 — Change your mind about a download

### New
- Every download on the Arr Stack page now has **Remove…**, in the ⋯ menu and beside Fix on each "Needs you" card. It asks which you mean: **Try a different copy** (remove it, block that release and look again), **Remove and stop looking** (you changed your mind: remove it, block the release and stop monitoring the episode, film or album) or **Just remove the download** (the release is not blocked, so it may come back).
- Each choice shows what it will do before it does it, and afterwards checks that the download is really gone and, for "stop looking", that it shows as not monitored. Files already in your library are never deleted.
- Downloads that sit in qBittorrent but belong to none of your apps are listed in a folded section on the Downloading tab, each with its own Remove…. Their files stay on disk.

### Improved
- The button that clears a result message now says **Hide**, because that is all it does.
    - Technical: new `remove-choice` action on `POST /api/plugins/arrstack/queue/actions` (`another`: blocklist=true, skipRedownload=false; `stop`: blocklist=true, skipRedownload=true, then episode/monitor, movie/editor or album/monitor with monitored=false and a read-back; `just`: blocklist=false, skipRedownload=true) and `remove-torrent` for torrents no queue lists (deleteFiles=false). Same admin-only, no-token, no-master-password gate, preview, confirm, rate limit and audit as the other queue actions.

## 2026-11-30 — Update just one app

### New
- Any app that is behind now has an **Update** button. The Ollama card's "a newer Ollama is available" now has **Update to 0.40.19** instead of telling you to run a script yourself.
- The same button sits beside each app in a guest's row on the Updates page ("Update just this app") and in the Catalogue's details for an app that is installed.
- It shows what will happen first: the versions, the steps in order, whether a snapshot of the guest is taken first (and a plain warning when none is possible), and how to undo it. One confirmation starts it, and you watch it live.
- When it finishes, HyperProx checks the new version and that the app is healthy. If the check fails, nothing is undone on its own: you are offered a roll back to the snapshot, and asked once more before it is done.
- Ollama and MeshCentral update this way today. Models and settings in Ollama are kept.

### Improved
- Rolling a guest back from an update run is now always confirmed, and an API token can no longer do it.
- A run of chosen updates that fails an app after taking its snapshot now waits, paused, so the roll back is offered, instead of ending looking finished.
    - Technical: `GET /api/updates/apps` and `/api/updates/apps/plan` (read-only) build the plan for one app; starting is the existing `POST /api/updates/jobs` with the app's target id and the plan hash. Upgrade methods are declared in `lib/app-updates/upgrade-spec.ts`; the Ollama provider is `lib/app-updates/ollama-app.ts`.

## 2026-11-30 — Plug-in pages say what each plug-in can do

### Improved
- Every plug-in page on the website now has a What it can do list, in plain words: what you can press, change or switch, as well as what you can see.
- The Arr Stack page covers the Gluetun VPN panel properly: the tunnel, where it comes out, the forwarded port beside qBittorrent’s, speeds, the three VPN buttons and the ten-minute alert.
- Plug-in summaries now describe what a plug-in does instead of saying it fixes things.

## 2026-11-30 — A fresh install works from the first minute

### New
- The installer now asks whether HyperProx may log in to your nodes (Enter says yes). It makes a key just for HyperProx, adds it to your nodes and checks that it works, so the Catalogue, Updates, VPN and Terminal work straight away instead of refusing with "no node login stored". Say no and nothing is added.
    - Technical: `bootstrap.sh --node-login | --no-node-login`; the key's public half goes in root's `authorized_keys` (marked `hyperprox-ct<ID>`), the private half goes to the setup wizard over loopback and into the vault at the owner's first sign-in. A failed install removes the line again.

### Fixed
- Your nodes' SSH host keys are now verified by themselves after you create the owner account. On a fresh install they used to stay unverified until you pressed Verify automatically, and anything that needed a node login failed with "has no pinned host key".
- If you say no to reading Proxmox's own metrics, the metrics exporter is no longer started to fail with errors in its log. It starts once it has a token.
- The DNS question now says to skip it if you use a provider other than GoDaddy.
    - Technical: `verifyHomeHostKeys` no longer returns early when no pin exists yet; `pve-exporter` is in compose profile `pve-metrics`, added to `COMPOSE_PROFILES` when `pve.yml` holds a token.

## 2026-11-30 — An Ollama plug-in

### New
- A new Ollama plug-in shows the models on your own model server as a shelf of tiles: size, family and quantisation, a glowing ring on the ones loaded in memory, and how much of each runs on the GPU.
- Press Speed test on a model to see how many tokens per second it manages. The last result is kept.
- Pull a model with a progress bar, delete one, or unload one from memory, each after a confirmation. A short list of popular models shows which ones fit your machine's memory and GPU.
- Problems come with a fix: a restart when Ollama stops answering, a smaller model when one is too big for the memory, and an explanation, with a link to the Guests page, when a model runs on the CPU only.
    - Technical: `lib/ollama/`, plug-in `ollama` (core transport, no settings; the address is the AI page's), routes `/api/plugins/ollama/overview`, `/show` and `/actions` (admin, confirmed, audited before they run, tokens refused).

## 2026-11-30 — Updates and the Catalogue, easier to read

### New
- Every plug-in page now opens with a short note on what the plug-in does. Press Got it to fold it; it stays folded for that plug-in.
- While a run is going, the live output sits right under the progress steps, about half the screen tall. Press a machine's name to see only its output, or wrap long lines.

### Improved
- A run is one table: a row per machine and a column per stage (snapshot, upgrade, reboot and so on), with a tick, a spinner, a cross or a dash in each cell. Failures come first with their reason showing, and finished machines fold into one line.
- Guests are one slim line each, grouped under their node, with a summary on top ("20 behind · 20 security · 112 packages"). Open a row for its packages and Update just this.
- The Catalogue is a list of compact rows grouped by category, with filter chips (including Installed) beside the search. Press a row for the full description, notes and first login; Install works as before.
- Update now says what it is doing while it reads the machines and works out the order, instead of looking dead for a minute, and shows a message if anything goes wrong before it starts.
- A Ceph warning that clears by itself after a reboot, such as a monitor clock catching up, no longer pauses a run. The gate re-checks every 30 seconds for up to five minutes first, and pauses only if the warning stays.

## 2026-11-28 — A calmer Updates page

### Improved
- The Updates page now opens on one card per cluster: how things stand, how many machines are behind and how many have security fixes, when the next automatic install is, and one Update now button. It still shows the order and asks you to confirm before anything changes.
- Nodes and guests are one row each. Open a row to see what is pending; a node's Reboot is quiet and inside its row, and a guest has Update just this.
- One Schedule card says when HyperProx checks, installs, reboots and updates itself, with Edit schedule and one Check now. Everything else is under Advanced, which is closed every time you open the page.
- The security numbers say what they count: machines with security fixes, and security packages, instead of two different numbers both called "security".

### Fixed
- The overview ring that showed dots while it waited is gone. While the machines are being read the page says so, and if reading fails it says why and offers Try again.
    - Technical: the Updates page no longer renders the HUD, the number tiles or the per-guest bar chart; the per-package tree is under Advanced only. No API changes.

## 2026-11-24 — Slow local answers no longer time out

### Fixed
- A question the AI panel sends to a slow local model no longer fails with "HyperProx took too long to answer". The panel now starts the question and checks on it while the seconds count, so a long answer simply arrives. A question that runs past six minutes is stopped with a clear message.
- Repeat questions start faster on a local model: the standing rules and playbooks now come first in the prompt and your question last, so the model can reuse what it already read.
    - Technical: `POST /api/ai/operator/ask` accepts `async: true` and returns `202 {jobId}`; `GET /api/ai/operator/ask/:id` returns running, done or failed. Jobs are held in memory per session for 10 minutes. Without `async` the route behaves as before.

## 2026-11-24 — The AI side panel

### New
- The AI now sits in a panel on the right of every page, so you can ask without leaving what you are doing. Drag its edge to resize it, fold it to a thin rail, and it remembers how you left it. The conversation stays while you move between pages. On a phone it is a round button that opens a full-height sheet.
- The panel knows which page you are on. On Arr Stack's Downloading tab, **Ask about this** sends one download to the panel, so "why is this stuck?" is about that download.
- Each answer shows which tier gave it and the playbooks it used. You can force a tier, approve Opus right in the conversation, and see this month's spend against your cap. A slow local answer shows a working line with the seconds counting while you keep using the page.
- When a model cannot be reached, the panel offers a button such as **Ask Haiku instead**. Nothing is sent to another model until you press it.
- For a download you pointed at, an answer can suggest fixes as cards (look for another copy, retry the import, move it to the top). They do nothing until you press the button, and they use the same admin check, confirmation and audit as the ⋯ menu.

### Improved
- The AI assistant moved into the panel's **Assistant** tab. The AI page keeps the models and providers, and AI → Operator keeps only the operator's settings.
    - Technical: `components/ai/panel/*` (state in `AiPanelProvider`, mounted in `AppShell`), `components/ai/AssistantChat.tsx` (the former wizard tab), `lib/ai-panel.ts`. `POST /api/ai/operator/ask` and `/ask/approve` take an optional `item` (one Arr queue download); an answer then carries `proposals` from `lib/ai/operator/fixes.ts`, limited to find-another, retry-import and prioritise for that download. Cards call `/api/plugins/arrstack/queue/actions`. Open state and width are in localStorage per user; the conversation is in sessionStorage.

## 2026-11-24 — AI operator: a broken tier no longer sends your question elsewhere

### Fixed
- If a model cannot be reached (wrong or missing key, offline, a server error), the operator now tells you so and stops. Before, it passed the question on to the cloud models. It moves up a tier only when the answer is not good enough: low confidence, a fix that did not work, the same problem again, a build request, or a tier you chose yourself.
    - Technical: `askOperator` stops at the first tier that throws and returns `refused` / `tier_error` with `retryWith` (haiku or sonnet) for a one-click retry; a lower answer already in hand is kept.

## 2026-11-24 — AI operator: the handbook and live readings

### New
- **AI → Handbook** holds your **playbooks** (written-down fixes) and **house rules**. The operator now reads the rules and the best-matching playbooks before it answers, and ends its answer with which playbooks it used. Add, edit, approve, export and delete them on the page, paste one in as markdown, or load a whole folder of them.
    - Technical: `/api/ai/handbook/*`; tables `AiPlaybook` and `AiHouseRules`; `lib/ai/operator/` (`playbook.ts`, `retrieve.ts`, `context.ts`, `importer.ts`); `scripts/import-playbooks.ts`. Matching is keyword scoring, no embeddings; at most three playbooks and about 17,000 characters of context.
- The operator can now see what is happening right now. It is given short read-only readings of the areas a question is about: the cluster, the Arr Stack queue (what is waiting and its place in line, what is stuck), Unmanic, Plex and Live TV. It cannot change anything.
    - Technical: reuses the Ask box's sources (`routes/ai.ts` `operatorWiring`) plus a Live TV source; the Arr Stack plug-in's detail gains `readings` (`lib/arr-queue/lines.ts`).
- When Haiku, Sonnet or Opus answers a fault that no playbook covered, it also drafts a playbook. The draft waits in the Handbook for your approval and is not used until you give it.

### Improved
- Playbooks, rules and readings are hidden the same way as your question before anything goes to the cloud.
- A download that shows 0 seeds while it waits for a slot is now explained as waiting, not dead, when the matching playbook is in the Handbook.

## 2026-11-24 — Arr Stack: less scrolling, one clear summary

### New
- The Arr Stack page opens on **Needs you**: everything that is stuck, failed or blocked, each with one **Fix** button, or **All good ✓** when there is nothing. A request that failed and a problem with Seerr's links are listed there too.
    - Technical: `plain.needs` in `GET /api/plugins/arrstack/queue`; fix uses the new `fix-many` queue action (re-checks each download on a fresh read), `retry-import` for a blocked import, and the existing "Map by filename".
- **Downloading** is one line per show, film or artist, in the order the downloads really run, with a status in plain words: "downloading · 3.9 h" or "waiting · 4th in line". Something that has not started no longer shows a made-up time like "80.7d left". Tap a row for its seasons, tap a season for its files; release names and download-client words are only under **Technical details**.
    - Technical: the order is qBittorrent's queue priority, read in the same reading (`plain.items`); a time left is shown only for a download that is moving and only under two days.
- Each row has one **⋯** menu: **Fix**, **Find better copy**, **Move to top** and **Remove** (which asks first). **Find better copy** replaces the two overlapping buttons "Find another" and "Find a faster copy".
    - Technical: `remove` and `prioritise` queue actions now take `downloadIds` (up to 50), so a whole show is one confirmed action.

### Improved
- One summary, in the same words everywhere: the header and the Arr Stack tile on the plug-ins page both say, for example, "56 shows · 3 films · 15 downloading now · 9.2 MB/s · 1 stuck". It counts shows, films and artists, not episodes or torrents, and says so. The raw counts, each with its unit, are on **Advanced**.
    - Technical: the tile now reads the queue through the same code as the route (`lib/arr-queue/read.ts` and `plain.ts`), so its numbers and speed units match the page.
- Six tabs: **Needs you · Downloading · Requests · Coming up · Live TV · Advanced**. The pipeline picture, the VPN panel, folder sorting and the seven detail tables moved to **Advanced**. A tab you used before opens the one that replaced it.
- Laid out for a phone first: a compact header that stays at the top with the summary, Pause, Refresh and the tabs, less padding, and rows that wrap instead of running off the screen.

### Fixed
- Live TV no longer says the same thing twice: the warning about programmes Tunarr marks as missing was shown both under the ring and in the problem list. It is shown once now.

## 2026-11-24 — AI operator: a ladder of models

### New
- **AI → Operator** sends each question to the cheapest model that can answer it: a local model first, then Haiku, Sonnet and Opus, moving up when an answer is not confident, when a fix did not work, or when the same problem keeps coming back. Every answer says which model gave it and which were tried first.
    - Technical: `/api/ai/operator/*` (settings, tiers, spend, ask, ask/approve, key); `lib/ai/operator/`; tables `AiOperatorSetting`, `AiOperatorUsage`, `AiOperatorFingerprint`; `callStructured` takes an optional endpoint override, timeout and usage callback.
- Opus asks for your approval each time by default, showing what would be sent. A monthly spending cap, shown as a meter, keeps the cloud tiers from going past what you set; at the cap only the local model is used.
- Addresses and host names are hidden before a question goes to the cloud and put back in the answer, and a keep-it-local list stops chosen topics from ever leaving. The local model's key goes straight into the vault.
    - Technical: the key is the credential `ai/operator-local/api_key`; API tokens are refused on every write route.

## 2026-11-23 — ASUS: AiMesh nodes you can manage

### New
- On an ASUS access point or router that leads an AiMesh network, every node now has a **Manage this node** button. It adds the node to HyperProx using the main unit's saved login, so you type nothing, and then the node has its own page with load, uptime, Wi-Fi and reboot.
    - Technical: `POST /api/plugins/asus/instances/<id>/mesh/<key>/adopt`, admin, confirmed in the page, never an API token. The reading carries a `managed` map of node key to device id.

### Improved
- The ASUS page now flags AiMesh nodes that are offline, whose wireless link is weak (-75 dBm or worse) or that have a firmware update waiting, in the Needs attention list and on the mesh picture, with what to do about each.

## 2026-11-22 — Live TV: real titles, a compact guide

### Fixed
- **Live TV shows what is on.** With Tunarr 2026.11 every programme read "Untitled". Now each channel shows the show and episode name, for example "Example Heroes: The Animated Series — Frozen Heart", for both now and next. Older Tunarr versions still read as before.
  - Technical: 2026.11 nests details under each guide row's `program` (`title`, `show.title`, `season.index`, `episodeNumber`); the old `title`/`subtitle` on the row is still read as a fallback. A break is no longer offered as "next".
- **FFmpeg is shown as a short version.** "FFmpeg 7.1" instead of the long build string.
- **The Arr Stack tab bar stays in view.** On a phone it sits just under the top bar and scrolls sideways instead of hiding behind it.

### Improved
- **Live TV is a compact guide.** Channels are short rows in groups with a progress bar for what is on now, a search box and filters. The guide length is said once at the top, and a channel mentions it only if it differs.
- **"Present" replaces "can stream".** The tab now counts how many of each channel's next 48 hours Tunarr marks as missing, and warns about those, because they may not play. It no longer claims that every channel can stream. A library Tunarr has stopped rescanning is only a note.
  - Technical: readiness is each guide programme's `state` (`ok` or `missing`) in Tunarr's answer; a library's `enabled` flag only feeds the "not rescanning" note. It is what Tunarr reports, not a play test.

## 2026-11-22 — Arr Stack: sort new shows by kind

### New
- **More ways to sort new shows into folders.** The folder sorter can now send anime, preschool shows, adult cartoons, documentary series and live-action kids and teens shows to their own folders. Each one stays off until you pick a folder for it, so your saved rules work exactly as before. "Sort my library" and the library test take them into account too.
  - Technical: new show conditions `anime`, `preschool`, `adult-animation`, `docuseries` and `kids-teens`, tried in that order ahead of the owner's other rules; they read Sonarr's certification, network, original language, genres and series type, and fall through when those are missing.

## 2026-11-22 — Live TV: Tunarr on the Arr Stack page

### New
- **A Live TV tab for Tunarr.** If you run Tunarr, add its address to the Arr Stack plug-in and a new tab shows every channel with its number and icon, what is on now and next, how many programmes it has, and who is watching. Everyone sees the counts; only admins see who is connected.
  - Technical: optional `tunarr_url` setting and a `tunarr` endpoint with no credential; `GET /api/plugins/arrstack/tunarr` reads Tunarr's channels, guide, sessions, health and media sources.
- **Guide length warnings.** Each channel shows how many hours of guide are published, and anything under 24 hours is flagged, because players that look a day ahead show gaps. The tab also says when a channel cannot stream (no programming, nothing scheduled right now, or a failed stream) and when a media source stops answering.
- **Two fixes for admins.** "Refresh guide" asks Tunarr to rebuild its guide in the background, and "Restart stream" ends a channel's failed stream so players can start a new one. Both ask first and are recorded in the audit log. Nothing else about Tunarr is changed from HyperProx.
  - Technical: `POST /api/plugins/arrstack/tunarr/actions` (`refresh-guide` runs Tunarr's `UpdateXmlTvTask`; `stop-session` is `DELETE /api/channels/:id/sessions`), confirmed on the page, audited before the call, refused to API tokens.
- **Tunarr on the Updates page.** When Tunarr runs in Docker, Updates shows its version and the newest release, and tells you when it is behind. The update itself still goes through the guest's normal Docker update.
  - Technical: an app-update provider that only reads (`docker ps`, Tunarr's version, GitHub's release list) and raises a blocking issue instead of installing.

## 2026-11-21 — MikroTik: manage the router from HyperProx

### New
- **Fixed addresses.** Every device on the MikroTik page that does not have a fixed address has a "Make this address permanent" button, so the router always gives it the same address. You can also edit or remove a fixed address. HyperProx refuses an address that is already taken, that belongs to the router, or that is outside the network the router hands out.
  - Technical: `POST /api/plugins/mikrotik/change/plan` and `/change/apply` with `lease.make-static|add|edit|remove`; the router's `make-static` command, or a static lease added on the DHCP server that serves the device's link.
- **Port forwards you can read and change.** Forwards are listed in plain words, like "Outside port 443 → nas (10.0.0.20) port 443, TCP". You can add one by picking a device, switch one off or on, edit it, and remove it. HyperProx warns about forwards that clash with an existing one, and asks for an extra tick before opening a risky port such as Remote Desktop, SSH, file sharing, a database, Proxmox or Docker. If the router has no rule that lets your own devices reach a forward through the public address, it tells you; it does not add one.
  - Technical: `forward.add|edit|toggle|remove`, `dst-nat` rules on the router's `WAN` interface list (or its one internet link). The risky-port tick travels in the request body (`riskTick`), so the confirmation covers it.
- **Block the internet for one device, optionally on a schedule.** The device keeps its own network and the router; only its way out is cut, for example 22:00 to 06:00 on school nights. Give it back with one button.
  - Technical: `block.block|unblock|schedule`: a forward-chain drop by MAC (or address) towards the internet, at the top of the chain, with the schedule in the rule's `time` field, found again by a `HyperProx block:` comment.
- **A safety net under every change.** Before anything is changed HyperProx saves the router's settings (the last 20 are kept) and puts a safety switch on the router itself: if HyperProx cannot confirm the change within 90 seconds, the router undoes it by itself. After the change HyperProx checks that it can still reach the router, that its own way in is still on, that the change really shows, and that the internet still works if it did before; if not, it puts everything back.
  - Technical: a `/system/script` holding the inverse commands plus a `/system/scheduler` entry commented `HyperProx auto-undo <id>`, removed on success. Backups are `POST /rest/export` text kept in `data/mikrotik/<router>/backups`, never sent to the page.
- **A lock-out guard.** HyperProx refuses a change that would cut it off from the router, such as turning off the router's web or API service, removing the address or link it reaches the router on, changing its own router user, or adding a firewall rule that drops your network's access to the router's management services.
- **Change history with Undo.** The MikroTik page lists every change HyperProx made, newest first, with who made it, the settings backup, and an Undo button that puts back exactly what that change did, with the same safety net.
  - Technical: `GET /api/plugins/mikrotik/control` and `POST /api/plugins/mikrotik/changes/<id>/undo`. Admin only, confirmed in the page with a summary of the exact plan, bound to the request body, audited before the first change, and refused for API tokens.

## 2026-11-21 — MikroTik: where each device is plugged in

### New
- **A Port column for every device on the MikroTik page.** Each device now says where it connects to the router, such as a numbered port, the link to your switch, or the Wi-Fi network with its signal strength. A device that your switch or access point announces also gets a short line saying what it is. Anything your router does not report is left out quietly.
  - Technical: reads `/rest/interface/bridge/host`, `/rest/interface/wifi/registration-table` or `/rest/interface/wireless/registration-table`, and `/rest/ip/neighbor`, matched by MAC, all through the existing `GET /api/plugins/mikrotik/detail`, so a read-only API token sees them too.
- **Addresses that are not yours are flagged.** A device using an address outside every network your router owns is marked "Address outside your networks", and its group is labelled "Not one of your networks" instead of looking like a real subnet. The page shows its hardware address, port, when it was last seen (when the router knows), whether the address was made by software, and whether it has any live connections.
  - Technical: the router's own networks come from `/rest/ip/address` on interfaces that are not internet-facing; link-local addresses are never flagged. A software-made MAC is one with the locally administered bit set.
- **One button to block them.** "Block addresses that are not yours" asks you to confirm, naming exactly what it will add: a list of your networks and one rule at the top of the router's forward rules that drops traffic from any other address on your network link. Networks your router reaches through another router on your network are listed apart and allowed too, so nothing behind them is cut off, and the confirmation names them. If the rule is switched off, is not first, or the router cannot move it to the top, the page warns you and offers to finish it. It is idempotent, an Undo button removes exactly those two things and nothing else, and it says plainly when the router login can only read. Only an admin signed in on the page can use it; API tokens are refused.
  - Technical: `POST /api/plugins/mikrotik/lan-guard/apply` and `/undo`, admin, confirmed in the page, audited before the first change. Adds the address list `hyperprox-lan` and one forward-chain drop rule `in-interface=<LAN> src-address-list=!hyperprox-lan`, both found again by HyperProx's own comment. The plan is sent back and re-checked against the router, entries are added before the rule, and a failure removes what the call added, and never removes the list while the rule might still be there. Networks behind a LAN next hop come from active, enabled, non-default routes in `/rest/ip/route` whose gateway is not on an internet-facing link.

## 2026-11-21 — Updates: simpler, and the daily check no longer gets stuck

### New
- **A simple Updates page.** It opens on one line that says how things stand ("Everything is up to date", "3 machines have updates (1 security)", "Updating 2 of 5…"), one **Update now** button, and a plain list of machines with ticks while it runs. If the last check is more than an hour old or did not read everything, Update now checks first, then shows what it will do in one question (how many machines, which guests cannot be snapshotted, anything left out) and runs it in the safe order. If the plan changes before it starts, it stops and asks you again. Everything the page did before is under **Advanced**.
  - Technical: the question is bound to the plan's hash (`planHash` from `POST /api/updates/preview`, sent with `POST /api/updates/jobs`); a run whose re-read plan has the same hash goes ahead without stopping at `awaiting-confirm`, a different one stops with a plain reason. A reboot asked for with the run is queued only once the run actually starts. `lib/updates-simple.ts` holds the status line, the check-then-update flow and the plain sentences for refusals; the page keeps every earlier panel inside a collapsible Advanced section.
- **Install updates automatically.** A switch on the simple page, off until you turn it on, that installs updates every morning at 08:00 in your cluster's time zone, after the busiest hours of the day, and leaves reboots to Automatic reboots and their window (pick a window that opens after installs have finished). Turning it on or off asks you to confirm and is recorded.
  - Technical: `GET`/`PUT /api/updates/auto-install`, kept in `data/updates-auto.json`; while on it overrides the policy's schedule for the home cluster (daily 08:00, read in the reboot window's time zone).

### Fixed
- **A check missed while HyperProx was locked now runs by itself.** After a restart the vault stays locked until you sign in, and the 06:30 check was skipped three days running with nothing to run it afterwards. It now runs a short while after you sign in.
- **A plan waiting for your OK no longer blocks the check, and expires after a day.** If you do not confirm it within 24 hours it is cancelled, nothing is changed, and it is recorded.
- **A check that was stopped early now runs again once the update that stopped it is over,** and an update finishing or being cancelled never stops a check on its own.
- **Update everything and Dry run no longer show a raw error when nothing is listed.** They say "Nothing to update yet — checking now…" and start a check, or "Everything is up to date" when a full recent check found nothing. Errors on the Updates page are now plain sentences.
- **The Daily check card says why a result is partial** and shows a Check now button you cannot miss.
## 2026-11-21 — Arr Stack: a Requests tab, and Seerr with Jellyfin

### New
- **Requests tab.** The Arr Stack page now shows what people have asked Seerr for, as cards with a poster, grouped as waiting, approved, downloading, available, failed and declined, and where each one is now. When the folder sorter has filed a title, the card says which folder it went to. It works on a phone. Admins see who asked; everyone else sees "a family member".
  - Technical: `GET /api/plugins/arrstack/requests`, `/requests/health`, `/requests/poster/:file` (a checked file name through Seerr's image proxy); service in `lib/arr-requests`.
- **Approve, decline and try again from HyperProx.** Admins can approve a request, decline it, or have Seerr send a failed one to Radarr or Sonarr again. Seerr does the sending in the background, so HyperProx says it was sent, not that it is downloading. Each one asks first, is written to the audit log before anything happens, and is checked afterwards. API tokens cannot do any of it.
  - Technical: `POST /api/plugins/arrstack/requests/actions`, confirmed in the page (`lib/confirm.ts`), refused for API tokens in `tokenForbidden`; the audit actions are `arr.requests.*`.
- **Problems with Seerr come with a fix button.** HyperProx checks that Seerr can reach Radarr, Sonarr and your media server, and a link that is broken has a Reconnect button that tests the key HyperProx has saved and puts it back only if it works. When Seerr still points at a quality profile or library folder that Radarr or Sonarr no longer has, which is the usual reason requests fail, "Fix Seerr's settings" lists each change, old to new, before you confirm. Where nothing has the same name it asks you to choose instead of guessing.
- **Seerr can use Jellyfin.** If you run Jellyfin instead of Plex, or as well, the Arr Stack install connects Seerr to it for you, using what the Jellyfin plug-in has in the vault. With both, Seerr uses the one you pick, and Plex if you pick nothing. A Jellyfin with no administrator sign-in saved leaves Seerr stopped until you add one and press Finish Seerr.
  - Technical: Seerr's `/api/v1/auth/jellyfin` and `/api/v1/settings/jellyfin`; the install option `ARR_MEDIA_SERVER` (blank, `plex` or `jellyfin`); the Jellyfin plug-in's `jellyfin_url`, `jellyfin_key`, `jellyfin_user` and `jellyfin_password`.

### Improved
- **Seerr is named "Seerr (formerly Jellyseerr and Overseerr)"** wherever you read it, and the Catalogue's search finds the Arr Stack when you type jellyseerr, overseerr or requests.

## 2026-11-21 — Catalogue: Home Assistant, Immich and Open WebUI

### New
- **Home Assistant in the Catalogue, set up for you.** It installs Home Assistant OS in its own virtual machine, then makes your account, names your home, sets the time zone and units, and connects your Home Assistant plug-in, so you open a working page. The password it makes is kept in the vault. You can pass a Zigbee or Z-Wave stick in from the node.
  - Technical: first recipe with `install: { kind: 'vm' }` (`lib/homeassistant/`): the pinned HAOS 18.4 `qcow2.xz` for the node's architecture is downloaded on the node, checked against its SHA-256, imported with `qm disk import`, and the machine (q35, OVMF, VirtIO, agent on) is created through the API; USB devices are set with `qm set --usbN` over the node login. Onboarding uses `/api/onboarding/*`, `/auth/token` and, over a small built-in WebSocket client (`lib/homeassistant/ws.ts`, no new dependency), `config/core/update` and `auth/long_lived_access_token`; the plug-in is connected through the existing instance store. A fixed address is applied with the supervisor's `/network/interface/<name>/update`.
- **A public name for Home Assistant works from the start.** HyperProx lets Home Assistant trust your proxy and proves it before it makes the name. If it cannot do that, it tells you the lines to add and leaves the name for you.
  - Technical: `http: use_x_forwarded_for` and `trusted_proxies` (the proxy instance's own address as a /32, never the network around Home Assistant) are appended to `configuration.yaml` through the guest agent only when there is no `http:` section and the read was not `truncated`, checked with `check_config` and applied with a restart; the public check through the proxy is the proof. Any failure puts the file back. Proxmox 9 needs `VM.GuestAgent.FileRead` and `FileWrite` for the token.
- **USB sticks are passed in only when that is safe for the node.** Disks, hubs, network and wireless adapters, and anything with a disk or network interface behind it are shown with the reason and cannot be picked; the check runs again at install time, and two identical devices are told apart by where they are plugged in.
  - Technical: `lib/homeassistant/usb.ts` reads each interface's `bInterfaceClass` and bound driver and looks for block devices and `/sys/class/net` entries behind the device; identical vendor:product pairs use the `host=<bus>-<port>` form.
- **A fixed address for Home Assistant no longer fails on its own address change.** The call that changes the address is cut off by the change; HyperProx now carries on and waits for the new address.
  - Technical: the supervisor network update over the WebSocket is "maybe applied" on a cut or silent socket; the new address is polled for a bounded time.
- **Immich in the Catalogue: your own photo library.** It installs Immich with its search and face recognition, makes the administrator account for you and keeps its password in the vault. You choose where the photos live (a new disk, a NAS folder or a folder on the node) and, only if the node really has it, hardware acceleration.
  - Technical: `lib/immich/` (pinned v3.4.2, PostgreSQL with VectorChord and pgvecto.rs, Valkey, digests pinned). The library and hardware code is the Unmanic and Tdarr recipes' own (`lib/transcode`); the NVIDIA libraries step is now one shared constant, `NVIDIA_USERLAND_SCRIPT`, unchanged in effect. Setup: `/api/auth/admin-sign-up`, an API key with only server, queue and job permissions, and `ffmpeg.accel` read back; the API key has five permissions only (`server.statistics`, `server.versionCheck`, `queue.read`, `queue.update`, `job.create`, the last for the deprecated clear-failed call).
- **An Immich plug-in with fix buttons.** It shows photos, videos, storage by user, the version and whether an update exists, and every job queue. A paused queue or failed jobs get a button to resume, restart or clear them.
  - Technical: plug-in `immich`, routes `/api/plugins/immich/overview` and `/actions` (admin, confirmed in the page, audited before the action, API tokens refused, read back after).
- **Open WebUI in the Catalogue: a chat page for your own models.** It finds the Ollama HyperProx already knows and connects to it, or offers to install one. The administrator is made for you, and open sign-up is off, so you invite people.
  - Technical: `lib/openwebui/` (pinned v0.13.4; `WEBUI_ADMIN_EMAIL` and `WEBUI_ADMIN_PASSWORD` create the administrator, `ENABLE_SIGNUP=false`, `ENABLE_API_KEYS=true`); the Ollama is read from the AI page's `ai/ollama/url` and asked for its models in the preview; no Ollama sets `tcFollowUp` to the Ollama recipe. `ENABLE_OLLAMA_API` is written as `true` or `false`, the key is limited with `API_KEYS_ALLOWED_ENDPOINTS`, and `WEBUI_ADMIN_PASSWORD` is blanked in `.env` after the first sign-in.
- **An Open WebUI plug-in with fix buttons.** It shows the models available and whether the Ollama behind it answers, with a Reconnect button, and whether open sign-up is off, with a button to close it.
  - Technical: plug-in `openwebui`, routes `/api/plugins/openwebui/overview` and `/actions` (same rules as Immich's); reconnect checks the address with `/ollama/verify`, saves with `/ollama/config/update` and reads it back.
- **Search in the Catalogue, and a public name for these apps.** Type "google photos", "chatgpt" or "smart home" and the right app appears. The install can also give Immich, Open WebUI and Home Assistant a name and a certificate; for Immich the proxy accepts any upload size and waits long enough for big videos, and for Open WebUI answers stream as they are written.
  - Technical: each app has a read-only fingerprint for the "already running" check (Immich `/api/server/config`, Open WebUI `/api/config`, Home Assistant `/manifest.json`).
  - Technical: recipes carry `keywords`, `publishable` and `proxyAdvanced` (nginx advanced config for the proxy host); options can be menus (`choices`), depend on another answer (`showWhen`) or be filled by the preview only (`hidden`).

## 2026-11-20 — Updates: automatic reboots

### New
- **Automatic reboots.** Nodes and guests that need a reboot after an update now reboot on their own in a window you choose, so there is no Reboot button to press. It is off until you turn it on, for nodes, guests or both, with a window of 03:00 to 06:00 every day by default in the cluster's time zone. Only nodes and guests your update policy sets to reboot automatically are ever rebooted on their own; the rest are listed with the reason, and HyperProx's own guest is never one.
  - Technical: settings per cluster in `data/updates-reboots.json`; `GET /api/updates/reboots`, `PUT /api/updates/reboots/settings` (confirmed in the page, audited with before and after); runs are ordinary Updates jobs with `plan.reboots`, persisted in the database; new step action `guest-reboot`.
- **Safe, one at a time.** Each node reboots only when every node is online, the cluster stays quorate without it, and Ceph is healthy with every placement group clean. Ceph is told not to move data while the node is away, and HA guests move off first. HyperProx's own node goes last and the run finishes its checks when HyperProx is back.
  - Technical: reuses the runner's node reboot and self handoff; `rebootQuorumGate`; a node with HA guests that cannot move (bind mount without `shared=1`, device or PCI passthrough, a strict one-node affinity rule) gets no HA maintenance; a run cut off by HyperProx's own node reboot carries on once unlocked (`continueRebootRun`), any other interruption stops it.
- **Only when nobody is watching.** With this on, a reboot waits while Plex has streams, asking again every 10 minutes until the window ends.
- **Stops safely at the first problem.** One message says what happened and what was left on, and **Make safe** on the card clears it (Ceph's no-move flag only once every disk is back). A finished run sends one summary with the kernel before and after and how long each node was away.
  - Technical: `POST /api/updates/reboots/make-safe` and `POST /api/updates/reboots/now`, both confirmed in the page and refused for API tokens; events `updates.reboots.started`, `updates.reboots.finished`, `updates.reboots.stopped`.
- **Reboot now (rolling)** on the new Automatic reboots card runs the same thing straight away, and the card shows a running reboot node by node and the last ten runs.
- **Reboot in the next window.** When you start an update run, the confirmation offers this (off unless you tick it); it reboots only that run's own machines.
  - Technical: `POST /api/updates/jobs` takes `autoReboot: true`, audited as `updates.reboots.queued`; it names only that run's nodes and guests. Policy opt-in is `reboot: auto` for nodes and guests.

### Improved
- **A node that waits for its automatic reboot** shows when it will happen instead of a Reboot button.
- **Reboot needed** now also shows when a newer kernel is installed than the one running (or the pinned one is not the one running), not only when the node says so.
  - Technical: `nodes.<name>.auto_reboot: false` in the policy keeps a node out of automatic reboots.

## 2026-11-20 — Arr Stack: download a refused release anyway

### New
- **Download anyway.** In Find a better copy and Find a faster copy, an admin can now download a release Sonarr, Radarr or Lidarr refuses. The confirmation names the release and the app's reasons in plain words, and the choice is written to the audit log before anything is downloaded. A faster copy picked this way swaps out the slow download as usual.
  - Technical: `POST /better/grab` takes `override: true` for a `refused` row; the confirm sentence (lib/confirm-text.ts) lists the reasons; audited as `arrstack.better.override` with the plain and raw reasons before the arr's `POST /release` (guid and indexer only). API tokens are refused.

### Improved
- **A better order when everything is refused.** Releases only refused because something is already downloading now rank with the accepted ones, then the mild refusals (size, seeders, custom formats, burned-in subtitles), then the rest. A line at the top counts each group, and each refusal is said in plain words, with the app's own words under Details.
  - Technical: rank.ts groups rows (`accepted`, `queue`, `mild`, `refused`, `never`) and returns `groups` and `rawReasons`; plainRejection wording for size, low-quality custom formats and hardcoded subs.
- **Raw disc copies are never offered.** Disc images such as BR-DISK and ISO, which most players can't play, are listed last as Not offered, with no button. AV1, 3D, 48 fps, program files and torrents with no seeders stay left out.
  - Technical: one `NEVER_OFFERED` constant in lib/arr-release/releases.ts with `isDiscImage`; the grab refuses these with `never_offered` whatever the body says.

## 2026-11-18 — Arr Stack: sort the films and shows you already have

### New
- **Sort my library.** On the Sorting tab, Preview applies your saved rules to everything you already have and lists what is not where they would put it, in groups with a count and the reason, such as horror films in your main folder. Nothing is proposed out of a hand-picked folder or into one, nor out of a folder none of your rules fills (that one is listed as left alone), nor anything you moved back. Tick whole groups or single titles, confirm, and HyperProx moves exactly those, sharing 20 moves a minute, with the progress on the page and a Stop button that takes effect before the next move. Each item is checked again just before it moves, an item that keeps failing is marked failed while the rest go on, and once the files have finished moving a connected Plex server is asked to rescan once.
  - Technical: `POST /router/library/preview` (admin, read-only, single-use, 15 minutes, bound to the person) runs `libraryPlan` (curated folders skipped both ways; folders no enabled rule fills never a source and returned as `leftAlone`; leave-alone and graduated ids skipped). `POST /router/library/apply` (confirmed; the sentence names the count and groups and only for the asker's live preview; audited before anything is queued) stores the job under `library:<app>` and moves through the usual move, re-checking from and to each time, within a per-app budget of 20 moves a minute shared with new requests and graduations, at most 60 items examined a minute, three errors per item. `POST /router/library/stop` sets a flag the batch checks before each move. The Plex rescan waits for the sort's file moves (`files` pending) up to 30 minutes.
- **Undo this sort.** Moves back everything the last library sort moved that is still where it put it, confirmed and audited, at the same pace.
  - Technical: `POST /router/library/undo` (confirmed) queues the job's `movedItems` in reverse as an `undo` job; each item undone joins the leave-alone list.
- **Recently sorted keeps library sorts apart.** The last 100 library-sort moves are kept separately from the last 100 other moves, so a big sort never pushes them out. Viewers see "an admin" instead of a person's email there.
  - Technical: `recent` and `recent:library` in `ArrRouterSetting`; `GET /router` masks `by` and `stoppedBy` for non-admins.

## 2026-11-18 — Arr Stack: new requests sorted into your folders

### New
- **New requests go into the right folder by themselves.** Request apps send every film to one folder and every show to another. On the Arr Stack's new Sorting tab you set rules (documentaries, Christmas films, horror, Marvel and DC, family cartoons, live-action family films; animated, ended and running shows), each pointing at one of your own folders, in the order you choose. About a minute after a request is added, HyperProx moves it into the folder its rules pick, files and all. Only new requests are moved: nothing already in your library, and nothing you placed yourself.
  - Technical: `lib/arr-router` (rules, service, store, production) and `routes/arr-router.ts` under `/api/plugins/arrstack/router`; a 60 s timer from `lib/services/bootstrap.ts` (step `arr-router`, skipped while locked) probes the ids after the highest seen and reads the full list at most every 15 minutes; moves via `PUT /api/v3/movie/editor` or `/series/editor` with `rootFolderPath`, `moveFiles` and the `hpx-routed` tag (looked up again and retried once when the tag is stale), audited first with `auditOrThrow`, read back, and the arr's move command followed (`files` pending, moved, failed); items in `importPending` or `importing` wait a minute; folders of a `curated` rule are never a target; 20 a minute per app; items added after switching on and within 24 hours only. New table `ArrRouterSetting` (migration `20261118130000_arr_router`, additive). Optional plug-in settings `seerr_url` and `seerr_key` (endpoint `seerr`, filled by the Arr Stack install when Seerr is connected): the suggested request folder is the default non-4K server's `activeDirectory` from `/api/v1/settings/radarr` and `/sonarr`.
- **Test on my library before you switch it on.** The test runs your rules over everything you already have without moving anything, and shows how much already agrees, each folder now and with the rules, and the biggest disagreements with examples. Sorting is off until you switch it on from a test of exactly those rules, and you confirm it.
  - Technical: `POST /router/test` (admin, read-only, six a minute); `POST /router/settings` needs a test id with the same rule fingerprint from the last 15 minutes to switch on; settings, move and graduate are in `ARR_CONFIRM` with sentences in `lib/confirm-text.ts`; every POST is refused to API tokens.
- **See what was sorted, and move it back.** Recently sorted lists each move with why, and Move to puts an item in another folder; the sorter then leaves it alone.
- **Graduate finished shows.** Optional and off by default: a show that has ended, with every aired episode on disk, moves from your running-shows folder to your ended-shows folder. You see the list first and confirm it.
  - Technical: `POST /router/graduate/preview`, then `POST /router/graduate` with its id queues exactly those shows (20 a minute) and stores only `{ on, from, to }` under `graduate:sonarr`; checked every six hours while the enabled running and ended rules name those folders; graduated ids are never graduated again; saving the rules can only keep it on or switch it off.

## 2026-11-18 — Package cache: updates no longer fail on some guests

### Fixed
- **The Updates check no longer shows days-old results after you update.** When the daily check fell while an update was running it skipped itself and nothing ran it again, so the dashboard kept saying "Security updates on 10 machines" after everything was updated, and listed guests deleted days ago. HyperProx now checks again about half a minute after an update ends, and the dashboard says how old the last full check is and when it is checking again.
  - Technical: `UpdatesChecker.jobEnded()` is called by the runner's `finish()` through `onJobFinished`; the check tick runs one debounced check (`afterJobMs`, 30 s), never while locked or while a job or check runs, and not when a check already started after the job ended. A check skipped with "an Updates job is running" is owed and runs once the job is gone even if no end was announced. `recheck` is added to the check status and cluster rows when read; the overview panel's `checkedAt` is the last full check for a skipped result.
- **Updates failed on guests using the package cache with "ProxyAutoDetect returned an error".** The folder HyperProx writes its cache check into was readable by root only, and apt runs that check as its own restricted user. The folder is now readable by everyone, the check is tested the way apt runs it, and if apt still cannot run it the setting takes itself out so the guest updates directly.
  - Technical: `install -d -m 755` for the detect folder whatever the umask; the reachability check runs via `runuser -u _apt`; a failure removes both files and prints `result=unusable`, recorded as failed.

## 2026-11-17 — Arr Stack: a better copy, and the VPN at a glance

### New
- **Find a better copy of anything in your library.** On the Arr Stack's Upcoming tab, look up a film, show or album and pick the film, album, a season or one episode. You get a ranked list: what your quality profile accepts first, then the better quality, then more seeders, with slow torrents marked. One tap downloads your pick and moves it to the top of qBittorrent's queue; what you have stays until the new copy is imported.
  - Technical: `routes/arr-better.ts` (GET `/better/find`, `/better/episodes`; POST `/better/search`, `/better/grab`, admin, token-forbidden, audited first via `auditOrThrow`; `/better/grab` is in `needsConfirm` and its sentence in `lib/confirm-text.ts` names the release from the server's own search); `lib/arr-better/rank.ts` ranks by approved, `qualityWeight`, seeders; `SLOW_SEEDS = 3`.
- **This download is too slow: find a faster copy.** Each download on the Queue tab has Find a faster copy. The new download starts first; once it is in the queue, the slow one is removed from qBittorrent and blocklisted, and nothing else in the queue is touched. If the new one does not show up, the slow one stays.
  - Technical: target `queue:<app>:d:<downloadId>`; rows resolved from a fresh `readAllQueue` with `resolveDownload` and checked against the item's own ids; removal `DELETE /queue/bulk?removeFromClient=true&blocklist=true&skipRedownload=true` with those row ids only.
- **What your profile refuses stays refused, in plain words.** The one exception is a release the profile only turns down because the slow download is still queued: you can grab it anyway when swapping that download out.
  - Technical: `verdict` ok / anyway / refused per row; `anyway: true` is accepted only with a queue swap.
- **A VPN panel for Arr Stacks behind Gluetun.** The Queue tab shows whether the tunnel is up, where it comes out, the forwarded port beside qBittorrent's port, speeds and uptime. The public address is for admins only, and your VPN login is never read.
  - Technical: `routes/arr-vpn.ts` (GET `/vpn`, POST `/vpn/actions`, in `needsConfirm` with one sentence per fix in `lib/confirm-text.ts`); `lib/arr-vpn` runs a read-only script in the stack's container through the remote executor (guest guard applies): `docker inspect`, `/gluetun/forwarded_port`, control server `/v1/vpn/status`, `/v1/publicip/ip`, `/v1/portforward`; env filtered in the guest to six non-secret keys.
- **Every VPN problem has a fix button.** Put the forwarded port into qBittorrent, reconnect the tunnel (downloads pause for about a minute), or restart qBittorrent when it lost the VPN's network. Each is confirmed and written to the audit log first.
  - Technical: reconnect is `PUT /v1/vpn/status` stopped then running from the guest; if refused, `docker restart gluetun` then `qbittorrent`. Region switching is deliberately not offered.
- **An alert when the VPN stays broken.** If the tunnel is down or the port is wrong for more than ten minutes, you get one message, and one more when it is fixed.
  - Technical: notification types `arr.vpn.down`, `arr.vpn.no-port`, `arr.vpn.mismatch` (fingerprinted, resolved on recovery); watch every 2 minutes from `lib/services/bootstrap.ts` step `arr-vpn`.

### Improved
- **Clearer reason when something is already downloading.** When Sonarr, Radarr or Lidarr turns a release down because a release in the queue already meets the cutoff, the reason now reads "Something as good is already downloading" instead of "Not better than what you already have". This shows in Find a better copy and in See what's available.
  - Technical: the release rows, queue read and grab checks moved to `lib/arr-release/` and are shared by the give-up service and the better-copy service.

## 2026-11-17 — Confirmations instead of the master password

### Before you update
- **Actions now ask you to confirm instead of asking for your master password.** Reboots, updates, guest deletes and moves, plug-in actions (locks, alarms, garage doors, network gear, NAS power, backups and the rest), installs, and settings changes show what will happen in a sentence, with Confirm and Cancel. Your master password is now asked for only to reveal a stored secret and to change who can sign in, and to create network access keys, approve devices, open a site's admin login, or trust a node's SSH host keys. Scripts using API tokens are refused on these actions, as before.
  - Technical: `lib/confirm.ts` (single-use, five-minute token bound to the session, method, path and query, `X-HyperProx-Cluster` and the body; `403 confirm_required` carries `confirm.token` and `confirm.summary`; the retry sends `X-HyperProx-Confirm`), `lib/confirm-text.ts` (the sentences), `lib/roles.ts` `needsConfirm` and `needsPassword` (`needsReconfirm` is now either), the gate's `preValidation` hook, `action.confirmed` audit rows with `confirmed: 'in page'` written before the action (fail closed, 503 `audit_unavailable`), API tokens `403 token_forbidden` on every confirmed route. Updates, self-update and the setup checklist use `requireConfirm`; the assistant's card is the confirmation and is never applied by an API token. `needsPassword` also covers `ACCESS_PASSWORD` in `lib/roles.ts` (Tailscale and NetBird `manual-key`, `login-url`, device `approve`, new WireGuard devices and `wg/peers/:id/rotate`, `sites/:id/admin-login`, `setup-checklist/host-keys/anchor` and `confirm`, `ha/nodes/:node/hostkey/pin`, `clusters/:id/verify-keys`); `replaceInstaller` on the anchor also needs `reconfirmedWithin` 60 s.

### Improved
- **One confirmation, everywhere.** Every page uses the same dialog, drawn above anything else and easy to use on a phone. Where a page already shows a preview with an Apply button, or asks you to type a name, that is the confirmation and nothing more is asked.
  - Technical: `lib/confirm-bus.ts` and the fetch wrapper in `lib/api.ts` answer `confirm_required` once for every page; `IN_PAGE` marks a request the page has just confirmed itself; `components/vault/ConfirmDialog.tsx` and `ConfirmHost.tsx`. The per-page master-password prompts for these actions are gone; `ReconfirmModal` stays for revealing secrets, people and API tokens.
- **Every confirmed action is in the audit log.** The row says it was confirmed on the page and is written before anything runs; if it cannot be written, nothing runs.
- **The package cache's fleet actions are confirmed in the page too.** Repairing every guest's cache setting, removing it from all guests, and Updates' use of the cache show what will happen and ask you to confirm.

## 2026-11-16 — Opening the home cluster

### Fixed
- **Open on your home cluster now takes you to its dials.** On the dashboard and the Command center, Open on the home cluster went back to the dashboard and seemed to do nothing. It now opens the dashboard with More detail unfolded and in view: the cluster dials, the GPU dials and the connected services.
  - Technical: `openHref` in `components/clusters/CommandCenter.tsx` links the home cluster to `/dashboard?more=1`; `app/dashboard/page.tsx` opens `details#more` and scrolls to it once the first numbers arrive.
- **Two layout fixes in More detail.** Nginx Proxy Manager's figures in Connected Services now sit on their own line under its name instead of running into it in a narrow column, and the GPU card's heading shows the whole node name instead of cutting it off.
  - Technical: the service row wraps (`flex-wrap`, figures `w-full order-last`, three columns over two rows); the GPU heading no longer truncates at 200 px.

## 2026-11-16 — K3s (Kubernetes) in the Catalogue, with its own plug-in

### New
- **Install K3s from the Catalogue.** A lightweight Kubernetes server in its own container, pinned to a checked release, with its built-in ingress, load balancer, storage and metrics. It finishes connected: there is nothing to copy or paste.
  - Technical: recipes `k3s` and `k3s-agent` (`lib/k3s/recipe.ts`), K3s v1.37.1+k3s1; the release binary (amd64/arm64) and the tagged `install.sh` are checked against pinned SHA-256 values, then `INSTALL_K3S_SKIP_DOWNLOAD=true INSTALL_K3S_VERSION=…`. Setup `k3s` in `lib/catalogue-installer.ts` runs `lib/k3s/catalogue.ts`: keyctl from the node (read back), the admin kubeconfig and node token read in the guest into the vault, then the plug-in connected.
- **It stays an unprivileged container.** HyperProx does not use the privileged, AppArmor-off setup most guides use; it was tested working on Proxmox 9 with Debian 13 without it.
  - Technical: `features: nesting=1,keyctl=1`, kubelet `KubeletInUserNamespace`, kube-proxy `conntrack-max-per-core=0`, flannel `host-gw`. No raw `lxc.*` lines, no `/dev/kmsg` bind.
- **Add agents on other nodes.** The finished install offers another worker; the wizard fills in the server, takes the join token from the vault, and recommends a Proxmox node that does not run this cluster yet.
  - Technical: `spreadWith` on a recipe makes placement count against nodes that already hold a guest of those recipes (`spreadNodes`, `PLACEMENT.spreadPenalty`); the agent preview refuses a server HyperProx does not look after or whose join token is not in the vault; the token reaches the guest only in the root-only script and `config.yaml` (`export -n`).
- **A K3s plug-in.** Each cluster's nodes with CPU and memory, the pods in trouble with the reason and their last log lines, workloads with ready against desired, warning events, ingresses and services with their addresses, and whether a newer K3s is out.
  - Technical: `plugins/k3s.ts` (core transport), `lib/k3s/` (parse, transport pinned to the cluster's own CA, service, instances), `routes/k3s.ts` under `/api/plugins/k3s`, page `components/plugins/k3s/`. Reads use the `hyperprox-reader` service account (no secrets or config maps; checked before the cluster is kept).
- **Every problem it shows has a fix.** Roll back a bad image, restart or delete a crashing pod, scale, cordon, uncordon and drain a node (it shows first what moves, what stays and what would be lost), and read the logs. Admins only, with the master password, confirmed in words and written to the audit log.
  - Technical: actions use a second account, `hyperprox-operator` (its token in its own vault item), with RBAC to patch workloads and their scale, delete and evict pods and patch nodes, narrowed by three ValidatingAdmissionPolicies (`hyperprox-operator-workloads`: the pod template's spec and labels unchanged, its annotations unchanged but `kubectl.kubernetes.io/restartedAt`, owner references and finalizers unchanged; `hyperprox-operator-statefulsets`: volume claim retention unchanged; `hyperprox-operator-nodes`: nothing but `spec.unschedulable`); a roll back is sent with the admin login after the confirmation; each target is read again before the action; roles in `lib/roles.ts` (`K3S_ADMIN_READ`, `K3S_RECONFIRM`). The stored kubeconfig is rebuilt from the checked values; YAML anchors and aliases, merge keys, proxy-url, insecure-skip-tls-verify, exec, auth providers and file paths are refused on every entry, and the walk stops at 10,000 values.
- **K3s it finds connects by itself.** The service scan now recognises a Kubernetes API, and HyperProx connects a K3s server it finds on your guests. It asks for a kubeconfig only when it finds an API but no K3s login it may read.
  - Technical: probe `k3s` (port 6443, a 401 `Status`) in `service-probes.js`; auto-connect adapter `k3s` reads `/etc/rancher/k3s/k3s.yaml` through the guarded executor, never in a guest that must be left alone; the Catalogue page opens a recipe's wizard from `?recipe=`.

## 2026-11-16 — Package cache for Updates

### New
- **A package cache in the Catalogue, so Updates downloads each package once instead of once per guest.** It runs apt-cacher-ng in its own container, keeps the packages on a disk of its own (50 GB unless you pick another size), listens only on your network and lets in only the networks you choose. It caches the Debian and Ubuntu archives; HTTPS repositories are still fetched directly by each guest.
  - Technical: recipe `apt-cacher-ng` (`lib/aptcache/recipe.ts`, `setup: 'aptcache'`) installs Debian 13's `apt-cacher-ng` 3.7.5-1, pinned, into an unprivileged container with `mp0` on the chosen storage (`backup=0`) at `/var/cache/apt-cacher-ng`. The in-guest helper `hpx-aptcache` writes `zzz_hyperprox.conf` (BindAddress on the LAN address and loopback, `UseWrap: 1` with the allowed networks in `hosts.allow`, HTTPS passed through to port 443 only) and the admin password (`AdminAuth`, kept in the vault). Allowed networks must be private, masked and no wider than their private block (`lib/aptcache/net.ts`). The install ends with the helper's self-check in place of the web check.
- **Updates points your guests at the cache by itself.** Before apt runs in a guest, Updates adds one apt setting that uses the cache for the Debian and Ubuntu archives only when it answers within three seconds, and goes direct otherwise. A dead cache never stops an update, and a sick one is skipped once HyperProx notices. The setting is on the cache's plug-in page: automatic, on or off, per cluster. Proxmox nodes are left alone unless you include them.
  - Technical: `lib/updates/apt-cache.ts` runs before `apt` and `apt-packages` guest steps and, when the cluster's setting includes nodes, before `node-upgrade` and `node-packages`, through the Updates executor (so the leave-alone rule applies). It writes `/etc/apt/apt.conf.d/01hyperprox-cache` with `Acquire::http::Proxy-Auto-Detect` and a detect script that prints `DIRECT` when the cache does not answer over HTTP; a guest with its own apt proxy is left alone. Off removes it where HyperProx put it. The step never fails an update. Settings: `GET/PUT /api/plugins/apt-cacher-ng/use?cluster=`.
- **The package cache has its own plug-in page, connected by itself after the install.** It shows how much came from the cache as a flow from the internet to your guests, hour by hour, the disk, the busiest packages and repositories, which guests use it (by name, never by address) and the last clean-up. Every problem has a fix button: start it again, run the clean-up, grow its disk, or repair the cache setting on every guest; there is also a button to take it out of every guest.
  - Technical: plug-in `apt-cacher-ng` (`plugins/apt-cache.ts`), service `lib/aptcache/service.ts`, routes `routes/aptcache.ts` under `/api/plugins/apt-cacher-ng`, auto-connect adapter, page `components/plugins/aptcache`. All routes are admin; who may use it, the Updates setting and the guest-wide repair and removal are re-confirmed (`lib/roles.ts`); API tokens are refused every change (`lib/api-tokens.ts` and the service). Every action is audited first and not done when the audit cannot be written. Growing the disk uses the guest config editor's preview and apply.

## 2026-11-16 — Arr Stack: give up after X tries, and see what is available

### New
- A weekly search for everything missing, for TV, films and music separately: on the day and hour you choose (Monday at 08:00 unless you change it), HyperProx asks Sonarr, Radarr or Lidarr to look for everything that is still missing. It is off until you turn it on, never runs while HyperProx is locked, and the panel shows when it last ran and how many it searched.
  - Technical: Sonarr `MissingEpisodeSearch`, Radarr `MissingMoviesSearch`, Lidarr `MissingAlbumSearch`, claimed for the calendar week (local time) before it starts, then the command is read back; audited as `arrstack.giveup.weekly-search`. A week whose moment was missed (HyperProx down) runs once when it is back.
- You choose how many weeks to keep trying, for each of TV, films and music, from 1 to 104: "give up after so many weeks of weekly searches with nothing found". Something is only given up once it has been missing that many weeks and has been searched at least that many times, so nothing new is dropped early. Searches by any other backfill job count too.
  - Technical: the rule is `weeks` (default 8); rows saved with the earlier tries-and-days settings come back switched off, to be previewed again. Weeks count from the later of the release date and when HyperProx first saw it missing; at most one try is counted per calendar week; the search made before tracking began is not a try. A film's release date follows its minimum availability in Radarr.
- Switching the weekly search on asks you to confirm first, saying how many items it will ask your indexers for at once and when the first search runs. Every schedule time on the panel is the server's time, and says so.
  - Technical: the week and day claims are compare-and-set in the database (`claimSetting`), so two ticks or processes start one search; the lock is re-checked just before the command is sent.
- The Arr Stack can now stop chasing things that never arrive. Sonarr, Radarr and Lidarr do not count how often they have searched, so HyperProx counts for them, and you can set, for TV, films and music separately, when to give up. It is off until you turn it on, and turning it on first shows exactly what it would give up on today, with why each one keeps failing.
  - Technical: `lib/arr-giveup` (logic, releases, service, store, production), routes in `routes/arr-giveup.ts` under `/api/plugins/arrstack/give-up`, new tables `ArrGiveUpItem` and `ArrGiveUpSetting` (migration `20261118120000_arr_give_up`, additive), timer step `arr-give-up` in `lib/services/bootstrap.ts`. A try is the item's `lastSearchTime` moving on while it still has no file; history adds grabs, failed downloads and failed imports.
- Giving up means it is no longer searched for, and everything is kept. For films and albums you can choose to remove them from the library instead; no file is ever deleted, and an exclusion stops your lists adding them back. Items that have a file, or are downloading, are never touched, and quality profiles are never changed.
  - Technical: unmonitor through `episode/monitor`, `movie/editor` and `album/monitor`; removal with `deleteFiles=false` and the import-list exclusion, after re-reading that there is no file. Every change is read back. At most 250 items per app a day.
- Giving up is checked once a day. Each run is in the audit log, and you get one short notification when something is given up.
  - Technical: notification type `arr.gaveup` in the media family; audit actions `arrstack.giveup.*`.
- A Given up list shows each item with its tries, how long it has been missing, the reason and what was done, with Try again: it searches again, or adds a removed film or album back with the same profile and folder. A whole old season that is missing shows as one line.
- See what's available: on any missing or given-up item, an admin can run one search and see every release found, best first, with its quality, source, codec, size, seeders or age, indexer, language, and in plain English why it was turned down. Download this grabs that exact release even when it was turned down, and the confirm says when it is below your quality profile. HyperProx then checks the download reached the queue.
  - Technical: one interactive search per item at most every ten minutes (the last answer is reused in between), six new searches a minute per person, admin only and refused to API tokens. The grab sends only the release's guid and indexer; the queue is filtered by HyperProx, never by the query.
- AV1, 3D and 48 fps releases are never offered, torrents with no seeders are hidden unless you ask, and a release with a program file in its name cannot be downloaded. If a downloaded torrent turns out to contain a program file, HyperProx removes it and blocklists it; when its files could not be checked, it says so.
  - Technical: qBittorrent's file list is read when the download appears, then again after 1, 3 and 10 minutes while it has none; a program file is judged by the final extension of each file's own name.
- The Missing panel now shows missing and given-up counts side by side.

## 2026-11-16 — A locked-down forward proxy: 3proxy

### New
- **3proxy in the Catalogue: a forward proxy for the devices on your network, speaking HTTP and SOCKS5.** It is locked down from the start: every request needs a user and password, only the networks you pick may use it (your own network by default), it listens only on its own address on your network, and it cannot be used to reach your other services unless you allow that. It can never reach itself. HyperProx refuses to install it on a public address.
  - Technical: recipe in `lib/fwdproxy/recipes.ts` (category `forward-proxy`, `setup: 'fwdproxy'`); the install script in `lib/fwdproxy/scripts.ts` pins 3proxy 0.9.9.2 (the project's .deb, checked by SHA-256). The in-guest helper `hpx-fwdproxy` generates the config from `/etc/hyperprox/fwdproxy.env` and the user list. Allowed networks are masked by their prefix and must lie inside 10.0.0.0/8, 172.16.0.0/12 or 192.168.0.0/16, checked in HyperProx and again in the container. HTTPS tunnels only to port 443; SOCKS never to port 25; at most 256 connections at once.
- **The install proves the rules before it hands the proxy over.** It checks, from the proxy itself, that a request without a password is refused, a signed-in one works, a tunnel to another port is refused, and neither localhost nor your own network can be reached. A proxy that fails is not handed over.
  - Technical: `lib/fwdproxy/setup.ts` replaces the generic web check with `hpx-fwdproxy selftest`.
- **3proxy gets its own plug-in page, connected by itself after the install.** It shows how to set the proxy up on Windows, macOS, phones, Firefox and the command line, a shield with the rules in force and a "Prove it now" check, a live traffic trace, connections per protocol, what was refused and why, and who used it (which you can turn off; turning it off also empties the log written so far).
  - Technical: plug-in `3proxy` (`plugins/threeproxy.ts`), service `lib/fwdproxy/service.ts`, routes `routes/fwdproxy.ts` under `/api/plugins/3proxy/proxies`, an auto-connect adapter, page `components/plugins/fwdproxy`. The card and Details carry totals and refusals only.
- **Every problem on that page has a fix button: start it again, block your network again, or give a user a new password.** Users are added and removed there too; each password is made by HyperProx, kept in the vault and shown only through the vault. Adding, removing or resetting a user and changing who may use the proxy ask for your master password.
  - Technical: every `/api/plugins/3proxy/proxies` route and the plug-in's `/detail` are admin; users and settings are re-confirmed (`lib/roles.ts`). Every action is audited first; a password goes to the vault before the guest and is taken back out if the guest refuses it, but kept (and flagged for a new password) if the guest timed out.

## 2026-11-16 — Pi-hole and AdGuard Home

### New
- **Install Pi-hole or AdGuard Home from the Catalogue.** Each blocks ads and trackers for every device on your network, and each is installed finished: the admin password is made for you and kept in the vault, the block lists are loaded, and DNS answers only on the container's own address. Nothing else on your network is changed. The result page tells you how to point your network at it (your router's DHCP DNS setting).
  - Technical: the `pihole` recipe runs the official image `pihole/pihole:2026.10.1` pinned by tag and digest (password as a Compose secret via `WEBPASSWORD_FILE`, ports published on the container's LAN address only, upstreams set through its API so they stay changeable); the `adguard-home` recipe runs the `v0.107.79` release tarball checked against the project's SHA-256 as a systemd service, with its first run on loopback only. New Catalogue category `network` and recipe field `pointNetwork`.
- **Give the blocker's web page a name and a certificate, or leave it on your network only.** The install wizard offers the same DNS record, proxy host and certificate the Websites wizard makes, checked first and shown exactly before anything is created. DNS itself is never published.
  - Technical: the wizard's publish plan is now allowed for the `network` category as well as `web` (`previewInstall` in `lib/catalogue-installer.ts`); the new `PublishBlock` step reuses `/api/sites/address` and `/api/sites/address/options`. Auto-connect always uses the container's own address, never the public name.
- **A Pi-hole plug-in and an AdGuard Home plug-in.** Each shows the queries so far and the share blocked, a 24-hour chart, the domains blocked most, the devices that ask most, whether its upstream DNS servers answer and how fast, how old the block lists are, and whether blocking is on. They connect by themselves to every blocker HyperProx finds, with the password from the vault.
  - Technical: `lib/dns-blocker` (one reading shape for both products, `plugins/dns-blocker.ts`, routes under `/api/plugins/pihole` and `/api/plugins/adguard`), auto-connect adapters `pihole` and `adguard`, and service-scan probes for both. A password-only vault login kind (`password`) was added for Pi-hole.
- **Every problem the blocker pages show has a fix button.** Turn blocking back on, pause it for 5, 30 or 60 minutes, update the block lists now, switch the upstream DNS servers when one stops answering (to the ones that still answer, or to Cloudflare, Quad9 or Google), allow a domain you trust, or restart the blocker. Each one says what it will do first, and HyperProx reads the blocker again afterwards and says it worked only when the blocker agrees.
  - Technical: operator for pause, resume and list updates (`POST .../actions`); admin with the master password for restart, allow, switch upstream and guest DNS (`POST .../secure-actions`; API tokens are refused); allowing a domain needs the typed phrase. Every attempt, refused or not, writes an audit row with no secret in it.
- **Per-device numbers can be hidden.** The blocker page has a setting that stops HyperProx from even asking for which device made which query, and viewers never see them.
- **Use a blocker for the guests HyperProx installs.** One button puts the blocker first in the DNS list HyperProx gives new guests (Settings, Naming), with the old servers behind it. Guests that already exist, and every other machine on your network, are not touched, and one click undoes it.
  - Technical: reads and saves the Catalogue naming settings (`dns`, at most three servers) and keeps the previous list on the instance for the undo.

### Improved
- The plug-in wish list no longer asks for Pi-hole and AdGuard Home: they are real plug-ins now.

## 2026-11-16 — NGINX, Caddy and Envoy

### New
- Install NGINX, Caddy or Envoy from the Catalogue: a pinned version from each project's own source, with its admin page reachable only from inside its container.
  - Technical: recipes in `lib/webproxy/recipes.ts` (NGINX 1.31.8 mainline from nginx.org, Caddy 2.11.7 from its apt repository, Envoy 1.40.2 release binary with its SHA-256); repository keys checked by fingerprint; Caddy and Envoy found by their `Server` header, NGINX by its health answer.
- An NGINX or Caddy you install from the Catalogue appears on the Proxy page by itself, ready to publish apps through.
  - Technical: `registersProxy` on a recipe; the installer generates `HPX_PROXY_SECRET` and calls `registerManagedProxy` (`lib/proxy`).
- Managed Caddy and HAProxy proxies now follow the leave-alone rule like everything else: HyperProx does not reach into a container tagged to be left alone or on Remote access's "never look inside" list, and does nothing at all when it cannot read those lists.
  - Technical: `productionGuestExec` runs through `productionRemoteExecutor().run`, which refuses an excluded guest and fails closed when Proxmox (live tags) or Postgres (the exclusion list) cannot be read.
- The Proxy page can drive NGINX: HyperProx keeps its hosts in a file of its own and checks every change with nginx -t before NGINX reloads.
  - Technical: `lib/proxy/providers/nginx.ts`, managed only; a refused change is put back as it was.
- New NGINX, Caddy and Envoy plug-ins: routes, upstreams and their reach, certificates, traffic and errors, with a fix button on every problem they can fix.
  - Technical: `lib/webproxy` (one service, auto-connect adapters for all three), routes under `/api/plugins/{nginx,caddy,envoy}`; actions are admin, confirmed, offered only by a fresh reading, and audited; API tokens are refused for connecting, actions and disconnecting; a fresh read and the found list are admin-only.

## 2026-11-16 — The assistant answers cluster questions

### Fixed
- **The assistant answers "what's on my cluster" with your actual guests and apps, and no longer gives up on slower plug-ins.** Ask "what's running", "what do I have" or "list my containers" (on any cluster) and you get each node's guests, whether they are running and whether HA looks after them (admins also see what each runs and its address), with stopped guests and templates grouped at the end. "How is everything" now leads with what needs attention, says each area once, gives one cluster health that never contradicts itself (a warning you accepted is called a known warning), and reports every backup job's latest run, not just the newest. A slow NAS or Nextcloud is answered from its last reading with the time it was taken; if its newest read failed, it says since when and why, and that counts as needing attention.
  - Technical: `lib/ai/inventory.ts` (intent + deterministic text) and `lib/ai/inventory-hints.ts` (admins only, via `hintsForRole`: below admin nothing is read; the Homepage inventory from its cache via `peekInventory()` / `homeInventory()`, Websites; no new scans; no address for excluded or `hyperprox-ignore` guests, checked against fresh tags); `lib/ai/rollcall.ts` and `lib/ai/health.ts` (`clusterHealth`, shared by the cluster line, `statusSummary` and the roll-call; a Ceph check is known only when it is a HEALTH_WARN check in the Updates policy's `ceph.accepted_warnings` or muted in Ceph; HEALTH_ERR never is). `loadWithin` in `lib/ai/ask.ts` gives each source a budget (4 s default) and answers a slow one from its last good reading (per role, cluster and source, at most 6 h old; `lib/ai/reading-cache.ts`, cleared on lock and when a cluster, NAS, backup server or Nextcloud is removed) while the read finishes in the background, and joins a read already in flight; failures use `plainReason`; an area with unread parts counts as needing attention. `gatherBackups` groups vzdump tasks into runs, splits runs by job within a start window and matches each to its `/cluster/backup` job by guest selection, storage and mode read from the log header (lock preamble allowed; same-key jobs by time of day), and reads the latest run of every job (8-day window); without the job list it falls back to the newest run. QNAP (`QnapService.peek` / `lastFailure`, held logins respected) and Nextcloud (`/readings/cached`, `NextcloudService.peek` / `lastFailure`, one read in flight per instance) serve kept readings with their time. The internal "Attached:" index is gone from answers; `/api/ai/wizard/plan` returns `sources`, shown behind a "Sources used" disclosure. Sources can opt out of the roll-call (`overview: false`: per-guest placement, hardware scan, site metrics, Plex clear-out, home monitoring).

## 2026-11-16 — HAProxy and proxy load balancing

### New
- **Install HAProxy from the Catalogue.** One exact release from the 3.4 long-term support line, from HAProxy's own repository and checked before it is installed, with a hardened starting configuration. When it finishes it is already on the Proxy page, its plug-in is connected and Prometheus is reading its metrics. Nothing on your network can change it: its controls listen inside its own container only.
  - Technical: recipe `haproxy` (`lib/haproxy/recipe.ts`): `haproxy=3.4.7-1~bpo13+1` from haproxy.debian.net trixie-backports-3.4 (keyring SHA-256 pinned, apt pinned to `3.4.*`), Data Plane API 3.4.6 `.deb` (SHA-256 per arch) on 127.0.0.1:5555 with a SHA-512 crypt password, Runtime API on `/run/haproxy/admin.sock`, stats on 127.0.0.1:8404, Prometheus exporter on :8405 `/metrics` allowed to HyperProx's own addresses only. Setup steps (`lib/haproxy/setup.ts`) register a Managed Proxy instance, connect the plug-in and write `config/prometheus/targets/haproxy.json` (new `haproxy` scrape job).
- **A HAProxy plug-in built around proxy load balancing.** It draws every frontend, backend and server with its live state, weights, sessions, request rate, errors, health check and response time, and every problem it finds has a fix button: a server that is down, a backend with no healthy server left, a configuration that fails its check.
  - Technical: `lib/haproxy` (Runtime API reader and command allow-list, reading model, service, auto-connect adapter), `routes/haproxy.ts` (admin only, every action audited first; API tokens are refused for actions, load-balance and disconnect in `tokenForbidden`), `plugins/haproxy.ts`, page `components/plugins/haproxy`. The gallery card reads each HAProxy at most every 20 s. The metrics allow-list (`hyperprox-scrapers.lst`) follows HyperProx's own addresses: checked on every auto-connect pass and targets sync, rewritten and reloaded only when it differs. A failed publish removes the proxy host and DNS record it made. The service scan and the Catalogue's detection know HAProxy too.
- **Drain, maintenance, weights, health checks, servers and the balance algorithm in a click.** Each change says whether it lasts only until HAProxy restarts or is saved to its configuration, and a saved change is checked before HAProxy reloads, so a bad one is never applied.
  - Technical: runtime changes go to the Runtime API; saved ones are one Data Plane transaction through `HaproxyProvider.configChange`, validated with `haproxy -c` (`only_validate`) before commit and rolled back if the reload fails.
- **Proxy load balancing.** Spread the traffic for one app across several guests: pick two or more guests running the same app and HyperProx puts them behind HAProxy with health checks, by host name if you give one, and can publish that name with a DNS record, a proxy host and a certificate as well. The Load balancing page is a different thing: it moves guests between nodes.
- **Set up proxy load balancing while you install HAProxy.** The install has an optional step with the same form: the guests, the port, a health check page, how to spread visitors (each explained) and, if you like, a web address. The install only counts as finished once HAProxy shows every server and at least one of them healthy, and the web address, if you gave one, is published. Leave it off and the install is exactly as before. Guests HyperProx leaves alone cannot be picked.
  - Technical: the plug-in's checks and its publish are shared functions (`parseLoadBalance` and `pickLoadBalanceServers` in `lib/haproxy/service.ts`, `planLoadBalancePublish` in `lib/haproxy/publish.ts`), so the button and the install cannot disagree. The wizard takes an optional `balance` object in `POST /api/catalogue/wizard/preview`; the preview checks it (guests, leave-alone rule, port, health check path, method, public name, a fixed address when publishing) and holds it in the plan, apply checks it again, and `lib/haproxy/install-balance.ts` runs the `haproxy-balance` step through `HaproxyService.loadBalance`, then reads the backend back (every expected server present, at least one `up`, up to 20 tries 3 s apart) and waits for a publish job to finish.

## 2026-11-16 — Plex Media Server in the Catalogue

### New
- You can now install your own Plex Media Server from the Catalogue. It comes from Plex's official repository, in its own container, on the node you pick.
  - Technical: a fifth entry on the transcode stack (`lib/transcode/recipes.ts`, `lib/transcode/plex.ts`), a package install rather than Docker; build `1.43.5.11079-b3b13e506`, with Plex's signing key and the fallback package pinned by SHA-256.
- Sign in with Plex in the wizard and the new server is claimed to your account for you, so there is nothing to do in Plex afterwards. Your Plex sign-in is only held by HyperProx, in memory, while the install runs. The server's own token, which Plex may make the same as your account's, is kept in the vault.
  - Technical: `POST /api/plugins/plex/signin` takes `claim: true`; `PlexSignin` (`lib/plex-signin.ts`) keeps the account token in memory for 25 minutes at most, asks plex.tv for a claim code at install time, and drops the sign-in on use, expiry, a lock or the end of the install. `lib/plex-signin-shared.ts` is the one shared service.
- The Plex page in HyperProx connects to the new server by itself, with its token kept in the vault, so Now streaming, Clear-out and Library work straight away.
- If the node has Intel or AMD graphics, or an NVIDIA card whose driver HyperProx can match exactly, the container gets it and hardware transcoding is switched on (Plex uses it for accounts with a Plex Pass). Your library folder can be a new disk, a NAS or a folder on the node, and a Movies and a TV Shows library are added for you when those folders exist.
  - Technical: reuses the transcoders' hardware probe, pinned NVIDIA installer checksums and the Arr Stack's storage layout, `shared=1` is never set on the library mount; a read-only library is accepted because Plex only reads.

### Improved
- Finding an existing Plex server on your network now also works through a proxy host.
  - Technical: `DETECT.plex` fingerprints `/identity` (JSON or XML).

## 2026-11-16 — Proxy hosts live on their cards

### Improved
- **The Proxy page no longer has a separate host table; every host card now does the work.** Each card shows its provider, whether it is live or off, its certificate and the days left, and any extra domains, and admins can edit, turn on or off, or delete a host right on the card. Hosts that are off still appear, and the list is no longer cut off after 24 cards.
  - Technical: `components/proxy/HostCard.tsx` replaces the page's `HostTile`, `HostRow` and the collapsible table; the page still sends the same preview request (`hostActionRequest`) and opens the same editor, and the search and filters above the cards are unchanged.

## 2026-11-16 — The dashboard GPU card shows where each GPU is

### Improved
- **The dashboard's GPU card now says which server each graphics card is in, and which guests use it.** The big card names the server next to the card's name, and every other GPU is listed with its server first.
  - Technical: `/api/gpu/all/metrics-status` and `/api/gpu/:node/metrics-status` add `guests` (from each guest's config, via `configGpuKind`, cached 60 s) and `live` to every GPU; `lib/gpu-live.ts`; card in `components/dashboard/GpuCard.tsx`.
- **Built-in graphics now show live figures, not just "monitored".** Intel shows how busy it is, the 3D, video (encode and decode) and enhance engines, the clock speed and the power draw. AMD shows how busy it is, video memory, shared memory, and the temperature. A figure that is not reported shows a dash, and hovering it says why.
  - Technical: Intel from the `igpu_*` series, AMD from `node_drm_*` and the amdgpu hwmon chip, read through `gpuFigures` plus `readGpuLive`; series are tied to a Proxmox node by their `node` label, or by `instance` through the cluster address list. The card re-reads every 15 seconds.

## 2026-11-16 — Removed guests are cleaned up, and plug-ins can be disconnected

### New
- **HyperProx notices when a container or VM is removed from Proxmox, and offers one Clean up.** Before, a plug-in stayed connected to a guest that no longer existed (a Homepage panel waiting to be filled, for example), and nothing said why. Now the dashboard, the Plug-ins page and the affected plug-in's page say which guest went, when, and exactly what HyperProx still keeps for it.
  - Technical: `lib/removed-guests` (detector, holdings, service, production), started from `lib/services/bootstrap.ts`. One `/cluster/resources` read every five minutes while unlocked; the task log is read only when a watched guest is missing. Routes: `GET /api/removed-guests`, `POST /api/removed-guests/look`, `POST /api/removed-guests/:vmid/clean-up` (admin; clean-up re-confirmed, never an API token).
- **A guest only counts as removed when it is really gone.** A failed read of the cluster, a node that is down, a guest being migrated or restored, or a short absence never counts: it must be missing from every node on three good reads over at least ten minutes, and Proxmox must answer that its config does not exist. If several guests vanish at once, HyperProx asks Proxmox about each one: those Proxmox says are gone are counted the usual way, so a real bulk delete is still found. Any it will not answer for are treated as not removed, and one alert names them ("HyperProx can't see N guests it saw before") so you can check its Proxmox token's permissions.
  - Technical: a read where more than 3 seen guests, or two or more and over a fifth of them, are newly missing at once does not count for them, unless a config probe on every node proves a guest gone; proven ones leave the test and are counted normally (event `removed_guests.cannot_see`, naming only the unproven ones, kept while any remain). A guest decided removed is confirmed by reading its config on every node; only "does not exist" everywhere confirms it, a 403 or error does not.
- **Clean up checks the cluster again right before it acts.** If the cluster cannot be read, a node is down or Proxmox does not confirm the guest is gone, nothing is changed. If the guest is back under its own name, there is nothing to clean up. If another guest has taken its ID, only the old guest's own records are removed, never anything that now belongs to the new one.
  - Technical: `lib/removed-guests/detector.ts`. A read counts only when every node is online; migrations, relocations, clones and restores running or ended in the last 15 minutes reset the count, and an unreadable task log holds every count.
- **Clean up removes what HyperProx kept for the guest:** a connected Homepage or Nextcloud, its Catalogue install record and the login it made, its Sites entry, saved addresses and keys pointing at it, its VPN entries, a scheduled balancing move, and auto-connect's memory of it. Its vault items go with them.
  - Technical: `lib/removed-guests/holdings.ts`. Addresses are matched only when the guest itself was seen at them, against a service scan newer than the removal and the newest create or restore task (Clean up takes a fresh one), and never when a current guest is seen at that address or has it in its config; pinned SSH host keys are never forgotten; records made after the removal, and anything keyed by the ID once another guest has it, are left alone. New: `HomepageService.forgetRemoved`, `NextcloudService.forgetRemoved`, `Reconciler.forget`, `forgetInstallRecord`, `WireguardService.forgetMachine`, `ServiceScanCache.peek`.
- **A backup job that still names a removed guest is fixed by taking out only that ID.** Proxmox reports the whole job as failed on every node when one listed guest is gone; Clean up shows each job's guest list before and after, and changes nothing else. A job that would back up nothing is only deleted if you tick it.
  - Technical: written with `PUT /cluster/backup/{id}` (new `vmid` list, read back); HA resources still naming the guest are removed with `purge=1`.
- **A new alert: "A backup job names a guest that no longer exists",** sent once to your notification channels for any guest, including ones HyperProx never knew about, and cleared when the job no longer lists it. Its link opens the dashboard's Clean up.
  - Technical: event `backup.job.dead_guest`, fingerprint per ID, resolved after the clean-up.
- **The proxy host and DNS name an install made are listed separately, unticked.** Leave them to keep the name for a new install, or tick to remove them. HyperProx only offers names its own install recorded making, never ones it guessed from an address.
- **Deleting a guest in HyperProx now cleans up after it too,** with the same choice for its proxy host and DNS name.
  - Technical: `forget` hook on `destroy()` in `lib/clusters/guest-actions.ts`, wired for the cluster page, the assistant and a website's container (home cluster only; a website's own record and names stay with the site delete).
- **Every plug-in set up in its settings now has Disconnect.** It forgets the settings and keys, the plug-in shows as not set up and leaves the dashboard, and auto-connect does not add it straight back. Plug-ins with their own list of devices point to their page, where each one has Remove.
  - Technical: `DELETE /api/plugins/:id/settings` (admin, re-confirmed, never an API token), `lib/plugin-disconnect.ts`. Auto-connect dismissals are recorded before the vault item is deleted. A plug-in that is not set up is no longer listed in the metrics scrape (it used to report as down).

## 2026-11-16 — Internal tidy-up

### Improved
- Internal tidy-up; nothing changes in how HyperProx works.
  - Technical: shared helpers replace per-feature copies: `lib/guest-id.ts` (machine ids, HA service ids, guest paths), `listGuests()` in `lib/pve/guests.ts`, `runningBackups()` in `lib/pve/tasks.ts`, `shq()` / `shqStrict()` in `lib/shell.ts`, `nodeExec()` in `lib/node-exec.ts` and `sightingsOf()` in `lib/catalogue/sightings.ts`. Each feature keeps its own policy for an answer it cannot read; those policies are pinned by new tests.
  - Technical: every route takes who asked from `lib/http/request-actor.ts` (`actorOf`, `contextActor`, `isAdmin`), and every audit row records it through `auditBy`, which adds `tokenName` (never the token itself) whenever an API token acted; the audit writer's secret scrub keeps that one field. Route refusals go through `sendRefusal` / `answerData` (`lib/failure.ts`, `lib/http/answer.ts`), and every JSON failure, 4xx or 5xx, gains `ok: false`, `success: false`, a `code` and the `requestId` (so pages can show a reference on 4xx answers too); `error` is filled from `message` where a body had only that. Existing words, statuses and extra fields are unchanged. Load-balancing audit rows now name the token in `tokenName` (it was `token`, which the audit scrub had been dropping).
  - Technical: background work is built and started in one place, `lib/services/bootstrap.ts`, before the routes are registered: Remote access's exclusion list and the compose owners first, then Nextcloud's resume, Homepage's auto-sync, auto-connect, and on ready the Updates recovery, scheduler and daily check (`lib/updates/runtime.ts`) and the load-balancing scheduler (`lib/placement/production.ts`). Routes only resolve these services, so a route that is skipped or registered twice no longer changes what runs. Homepage and Nextcloud reach auto-connect's dismissal record through a port the composition root sets, which ends an import cycle; a test now fails on any cycle among those three. Nextcloud reads the home cluster by name, as it is home-only.

## 2026-11-16 — Leave-alone rules apply everywhere

### Fixed
- **A guest you told HyperProx to leave alone is now left alone by certificate deployments and plug-in updates too.** Before, those could still reach into it. Now they stop and say why on the item that was refused, and nothing is run inside the guest.
  - Technical: the tag is read live from Proxmox in `guestExec` (`lib/updates/executor.ts`), the one door certificate deploys (`lib/certs/deploy.ts`) and plug-in app steps (`lib/updates/apps.ts`) use, through the shared `liveGuestTags` / `guestLeftAloneReason` in `lib/guest-guard.ts`; a refusal is a `GuestExcludedRefusal` that the deploy records as the target's plain reason. The remote executor uses the same helper.
- **Visitor numbers are no longer collected from a guest you told HyperProx to leave alone.** The site says so, in plain words, instead of silently reading its logs. If HyperProx cannot tell whether to leave the guest alone, it does not collect either.
  - Technical: `lib/site-metrics/collector.ts` asks `leftAlone` (live tag plus the exclusion list, fail closed) before the log pull and WP-CLI, and `realRun` asks again; the reason is stored as the site's last error. The public address check does not enter the guest and still runs.
- **The GPU checks no longer look inside a guest you told HyperProx to leave alone.** The once-a-minute watch skips it quietly; asking for its GPU detail is refused with the reason.
  - Technical: `lib/guest-config/gpu-watch.ts` skips with a note in `seen` and no event; `GuestConfigService.gpuDetail` throws `GuestExcludedRefusal` (409) or `ExclusionsUnknownRefusal` (503) for a running container, and the post-restart device check is skipped for such a guest.
- **If HyperProx cannot read the list of guests to leave alone, the Updates page now says so at the top, and the daily check reports it, instead of looking like there is nothing to update.** The daily check counts as incomplete and sends a warning message of its own.
  - Technical: `UpdatesInventory.notice` and `UpdatesCheckCluster.notice` (both type copies); the per-guest `exclusions-unknown` row reason stays so no guest is read; the check logs at warn, sets the cluster result to partial and notifies even when no update is found.
- **Compose projects that the Nextcloud page manages are now also protected when they are listed by folder in the Updates policy.** An entry that knows its project name but not its folder now covers the whole guest.
  - Technical: `composeOwnerRefusal` in `lib/compose-owners.ts`.
- **A tag that only contains the leave-alone tag in its name (for example one with an extra letter on the end) no longer counts as that tag when one-click setup scans a remote server.**
  - Technical: `IGNORED_TAG` in `lib/clusters/send-simple.ts` now matches a whole entry of the `tags:` line.

### Improved
- **Checking whether a guest should be left alone is faster when many guests are checked at once.** Changes to the list in Remote access take effect immediately.
  - Technical: live tags are reused for 5 s per Proxmox client and the exclusion list for 5 s per process (`GUARD_CACHE_MS`); `setGuestExclusionSource` and `RemoteAccessService.setExclusions` call `invalidateGuardCache()`.

## 2026-11-15 — Security updates to the software HyperProx is built on

### Fixed
- **Security fixes in the software HyperProx is built on.** Several libraries were updated to versions that close known weaknesses, and a feature HyperProx never used was switched off.
  - Technical: axios 1.21.1, js-yaml 4.3.2; overrides for node-forge 1.4.3, ws 8.21.0, multer 2.5.0, uuid 11.1.1, follow-redirects 1.16.2, form-data 4.0.6, fast-uri 2.4.8 / 3.1.9, and fast-jwt pinned exactly at 6.3.6. The Next.js image optimizer is off (`images.unoptimized`), as nothing uses `next/image`, so `/_next/image` no longer exists. pnpm is pinned (`packageManager`, and `install.sh` installs that exact version), and the optional Ollama image is pinned to its digest.
- **When something breaks, HyperProx now tells you what and why in plain words, with a reference number, instead of showing error codes or waiting forever.** Pages that could not load say so, rather than showing an empty list, and a page that fails to draw offers a reload.
  - Technical: one failure path for every route (`lib/failure.ts` `sendFailure` and the global error handler): `{ ok:false, error, code, requestId }`, the error with its stack, route, user and request id logged at error, never `err.message` for a 5xx. Prisma P1001/P1017/P2024 → 503, invalid JSON → 400, too large → 413, wrong media type → 415, zod → 400 with fields. Request ids are random UUIDs (nginx's `$request_id` trusted from loopback only), sent as `X-Request-Id`. About 30 catch-alls that sent `e.message` now use it. Frontend: `ErrorNotice` with "Reference: …", `errorText`/`failureText`, `app/error.tsx` and `app/global-error.tsx`; the sites, API tokens and notifications pages show load failures instead of empty states.
- **Signing in while the vault is down no longer says your 2FA code is wrong.** HyperProx now says the vault is not running, and those attempts no longer count towards the limit that locks an account for a while.
  - Technical: connection errors (refused, timed out, no such host, fetch failed, socket hang up) map to `vault_unreachable` (503) in the broker, the fast path no longer falls back to the CLI on them, and sign-in checks the vault's health first. Only wrong passwords and codes count in `signInLimiter`. Sign-in input caps: email 254, password 1024, code 6–8 digits.
- **A wrong Proxmox access key no longer stops HyperProx.** The dashboard says Proxmox refused the key and where to fix it, and tells that apart from Proxmox not answering and from HyperProx's own server not answering.
  - Technical: `getNodes`/`getAllVMs` reject with `ProxmoxAuthError` (401/403) or `ProxmoxUnreachableError` instead of resolving null; `/api/proxmox/summary` and the Proxmox connection test answer 502 `proxmox_auth`. The live feed sends `feed-problem` (or `problem` on a stale tick). A certificate that is not the pinned one is `proxmox_cert_changed` with its own message (never shown as an outage), and a refused token is no longer reported as "CEPH unavailable". `unhandledRejection` is logged and no longer ends the process; `uncaughtException` is logged, then exits.
- **An unreachable Proxmox now gives up after 20 seconds instead of about two minutes.**
  - Technical: `HomePinAgent` arms a 20 s connect-and-handshake timer ("Proxmox did not answer within 20 seconds"). The live feed's NPM read is one 10 s try; a tick released by the watchdog no longer broadcasts its late numbers as fresh. The update check gives `git ls-remote` 20 s.
- **When HyperProx's server is restarting, pages say so and reconnect by themselves.**
  - Technical: nginx answers 502/503 under `/api` with a JSON `api_down` body and 504 (the API too slow) with `api_timeout`, and passes `$request_id` to `/api`, `/ws` and the session check. `/health` reports `db: ok|down` (SELECT 1, 2 s). Security events (refused sign-ins, wrong master password at re-confirmation, setup-key refusals, bad or out-of-scope API tokens, role denials, failed unlocks) are logged and audited without any secret, at most once a minute per who, address and reason, with a count of the rest. Settings credential values are capped at 4096 characters with no control characters. The unused Redis connection and the ioredis and bullmq dependencies are removed; the `redis` service in `docker-compose.yml` and the installer is no longer used by anything (left in place for now). The setup wizard explains a token that cannot create the monitoring account instead of showing Proxmox's raw answer.
- **A guest you told HyperProx to leave alone is now left alone by every feature.** The ignore tag, the Remote access "never look inside" list and excluded subnets are one rule, checked again at the single place every command into a guest passes, so no page can enter an excluded guest. Before, adding or detecting a Nextcloud could still look inside a guest on that list. If the list cannot be read, HyperProx enters no guest until it can.
  - Technical: `lib/guest-guard.ts` (`IGNORE_TAG`, `parseTags`, `guestExcluded`, `setGuestExclusionSource`, `GuestExcludedRefusal`, `ExclusionsUnknownRefusal`) and `lib/net/ip.ts` (IPv4 and IPv6, IPv4-mapped addresses, host:port and URLs, `inCidrs`, `validCidr`, `hostPort`, `originParts`) replace the copies in auto-connect, Homepage, Remote access, load balancing, Updates, Send files and the infrastructure routes. `productionRemoteExecutor().run` refuses an excluded guest (tags read live from Proxmox) before any login is used. The Nextcloud plug-in's script runner reads the list every time and fails closed.
- **Updates now respects Remote access's "never look inside" list too.** A guest on that list is shown on the Updates page as excluded, is never read or updated, and is left out of "Update everything". If the list cannot be read, Updates leaves every guest alone until it can; nodes are still updated.
  - Technical: `lib/updates/look-inside.ts`; the home executor's `lookInsideExclusions` and `guestExec` refuse a listed guest (`GuestExcludedRefusal`, `ExclusionsUnknownRefusal`); new unmanaged reasons `remote-excluded` and `exclusions-unknown` in the inventory, tree and plan; the runner reads the list again before each guest, and the daily check skips listed guests. Remote clusters are unchanged.
- **The Updates page no longer updates a Nextcloud behind the Nextcloud page's back.** Its compose project shows as managed by the Nextcloud page, with a pointer to update it there, and cannot be chosen; Nextcloud's own update keeps its database dump, maintenance mode and one-major-version rule. Updates also leaves a guest alone while a long Nextcloud job runs in it.
  - Technical: `lib/compose-owners.ts` registry (Nextcloud registers its app and signaling projects; an instance not detected yet covers its guest; an unreadable owner refuses every compose project). Long-job markers carry the guest (`lib/long-jobs.ts`). `lib/updates/guards.ts` feeds the tree, the plan and the runner, which checks again before each guest and each pull.
- **An owner who approved a scheduled move or balancing plan is no longer treated as "no longer an admin".** Promoting someone to owner no longer reads as a demotion either.
  - Technical: `approverChanged` moved to `lib/users/approvals.ts` and uses `hasRole(…, 'admin')`.
- **Looking for compose projects in every guest is now an admin action of its own.** A page read can no longer cause commands to run inside every guest.
  - Technical: `POST /api/updates/targets/discover` replaces `GET /api/updates/targets?discover=1`, which now answers 400. Allowed on remote clusters as before.
- **Actions taken with an API token now say which token in the audit log** on the Load balancing, Nextcloud, Homepage and auto-connect pages, not only the person who made the token.
  - Technical: `lib/http/request-actor.ts` (`actorOf`, `isAdmin`, `auditBy`, `actorWords`); placement audit rows carry `token` for settings, path checks, moves, plan create and stop, cancel, resolve, corosync reads and automatic balancing.

## 2026-11-15 — Plug-ins connect what they find by themselves

### New
- **Plug-ins connect what HyperProx finds, with no Connect button to press.** A Homepage or Nextcloud on your cluster is connected within a few minutes of being found, and again right after you unlock HyperProx. Unmanic workers and qBittorrent get their address filled in, and the Arr apps, Plex and Tautulli too when the vault holds their key for that same server.
  - Technical: `lib/auto-connect` runs every 5 minutes, after an unlock and after "Scan for services"; `/api/auto-connect` (admin; API tokens cannot pick). Never a `hyperprox-ignore` guest, a guest on Remote access's exclusion list, or an address in `HYPERPROX_AUTOCONNECT_EXCLUDE_SUBNETS` (an unreadable entry stops auto-connect altogether). Every connection is audited as the system, with how it was found and the vault item's id and name, never its value.
- **A new Homepage gets filled by itself.** When the dashboard is still Homepage's sample (or empty, or exactly what HyperProx wrote before), HyperProx fills it with your apps straight away, after backing up the old file. A dashboard with your own groups is never changed without your Apply, and auto-sync stays off.
- **Nextcloud's web login sets itself up when it safely can.** HyperProx uses an app password from a vault login saved for that same address. Otherwise it makes its own app password for the admin the Catalogue made, or for the only admin, keeps it in the vault, and revokes it when you remove the Nextcloud.
  - Technical: Nextcloud is added over `occ` through the node login, so health and setup checks need no password. Vault logins are matched only against addresses HyperProx saw itself (the service scan, Catalogue installs), never against the guest's own `overwrite.cli.url`. An ordinary password is never sent anywhere; only its user name is used. A failing web login is retried with a back-off (at most once a day) that survives a restart. An app password HyperProx made but could not revoke is recorded on the instance and sent as a vault alert; one it cannot identify is revoked by name and the retries stop.

### Improved
- **Nothing is guessed, and what you undo stays undone.** When there are two candidates (two containers, two servers, or two vault logins), the page asks you to pick one. Something you disconnect, remove or clear is remembered, and only **Connect again** brings it back.
  - Technical: a vault login matches only the same host, scheme and port; a URI without a port means its scheme's default port. State changes are serialised and merged key by key, so a disconnect, pick or connect-again made during a pass is never lost.
- **The Plug-ins page shows "connecting automatically…" or the pick waiting** instead of "needs a device added on its page" for a plug-in HyperProx is connecting by itself.

### Fixed
- **The web interface runs on a newer, supported version of the framework it is built on.** The old version had known security weaknesses that will not be fixed, so HyperProx moved to a supported one. Pages look and work as before.
  - Technical: Next.js 14.2.35 to 15.5.29 and React 18 to 19.2.9 (exact pins, with eslint-config-next and the React types). Dynamic page params are now read with React `use()`, a few React 19 type changes are fixed, and the image optimizer is switched off (`images.unoptimized`), so `/_next/image` answers 404. Nothing else in `next.config.js` changed: the version baking, local plug-in list, redirects and `/api` rewrite work as before.
- **Security fixes in the web server the HyperProx API runs on.** It moves to a new major version that closes several published weaknesses, which could let a request reach a route by an oddly written address, change its own body, skip input checks or slow the server down. HyperProx's own sign-in and role checks now also refuse a request whose address names the whole server instead of starting with a path, and check every request against both the address as sent and the page it reached. Before this fix, a signed-in user who could reach the API port directly, without going through HyperProx's own web server, could use such an address to get past role and master-password checks. Nothing changes in how HyperProx looks or works.
  - Technical: Fastify 4.29.1 → 5.12.8 (GHSA-p68q-wchp-6fh7, GHSA-667r-xxjv-c9mm and the other 4.x advisories), with @fastify/cors 11.4.2, @fastify/helmet 13.2.0, @fastify/jwt 10.2.7, @fastify/rate-limit 11.2.2, @fastify/websocket 11.3.7 and fastify-plugin 6.0.1, all pinned exactly. @fastify/jwt 10 brings fast-jwt 6.3.6 itself, so the `fast-jwt` override is gone. Router options now sit under `routerOptions`; the `;` delimiter stays off and paths with `;` are still refused by the gate. Helmet 8's defaults apply (HSTS `max-age` one year instead of 180 days). The gate answers 400 `bad_path` to any request target that does not start with `/` (absolute-form), and takes the stricter role and re-confirmation of the normalised raw path and the path the router served (the matched route with its parameter values filled in) (`lib/gate.ts`; tests in `gate-encoded-paths.test.ts` over a raw socket). The unused `proxy-addr` override is removed: Fastify 5 uses `@fastify/proxy-addr`. No route used shorthand schemas, `reply.redirect`, `request.connection` or `getResponseTime`, and the WebSocket handlers already took the socket first.
- **Background jobs now record problems in the log instead of failing silently, and the dashboard shows when its numbers are out of date.** Load balancing, notifications, the installer, Auto-connect and the live status feed used to hide their failures; they now log each new problem once, and a live number that could not be refreshed is marked as stale.
  - Technical: `lib/log-once.ts` (log once per distinct message, per phase); placement, notify, auto-connect, catalogue installer (a failed progress save is logged once and noted on the job), WireGuard rotation sweep and Homepage auto-sync log their caught errors; `ws-broadcast` skips a tick while the last is running and adds `stale` to the `fast` and `slow` payloads; job loggers take an explicit warn/error level; the same problem is logged again after an hour with a count, at most once a minute per phase; the remaining `console.*` calls in `lib/` go through the server logger.
- **The dashboard says so when its live numbers are paused.** If HyperProx cannot reach Proxmox, the numbers stop looking live: a notice appears and the charts stop adding points until the connection is back.
  - Technical: `fast` messages with `stale: true` are not stamped as synced and add no history.
- **Secrets stay out of the log.** Errors are logged as type, message, stack, code and status only, and credentials, tokens and cookies are redacted from logged objects.
  - Technical: pino `err` serializer and `redact` paths in `serverOptions`.
- **A hung connection can no longer stall HyperProx.** Reads from Proxmox for the live feed, GoDaddy, Nginx Proxy Manager, Grafana's admin password and Prometheus reloads now give up after a time limit instead of waiting forever.
  - Technical: 10 s on the Proxmox network read and the Prometheus reload, 15 s on GoDaddy, NPM per try (reads 15 s, writes 60 s, certificate requests 180 s; the retry loop is kept), a stuck feed tick is released after 60 s, 30 s on the Grafana `docker` calls.

## 2026-11-15 — Load balancing, choose exactly what to update, Nextcloud and Homepage plug-ins

### New
- **Load balancing** replaces Placement. It shows how evenly your nodes are loaded as a single score, and builds a plan that evens them out with as few moves as possible. You approve the plan once and it moves one guest at a time, stopping if anything about the cluster changes.
  - Technical: `/balance`; `/placement` and `/settings/placement` redirect. Per-node CPU and RAM at p95 of the window as a share of capacity; score = 100 minus the busiest/least-busy spread. Plans are admin-only with the master password (never an API token), audited at creation and per move, and re-check quorum, online nodes, Ceph against its state at approval and the guest's location before each move. New table `PlacementPlan` (additive migration, one running plan).
- **Automatic balancing**, off unless you turn it on. It can tell you when the cluster has been uneven for a while, or, if you allow it, move one guest at a time within limits you set. An emergency stop turns it off.
  - Technical: moves only non-HA guests with no disks to copy, under a moves-per-day and hours-between-moves limit and the bandwidth limit on a shared network. HA guests held by their own rule get a rule-change suggestion instead.
- **"Why is it here?"** for every guest: the reason each guest sits on its node, and a safe single move on request.
- **Updates: choose exactly what to update.** The Updates page lists everything as a tree (Ceph, each node and its packages, each guest with its packages, Compose projects and apps). Tick any mix, or press Update this on one row. HyperProx shows the order before you confirm, and one failed item no longer stops the rest.
  - Technical: guests run before their node, Ceph before nodes, nodes one at a time, HyperProx itself last. Single packages use `apt-get install --only-upgrade --no-remove` after a simulation; refused for held, Ceph and kernel packages on a node that holds or pins its kernel. Unknown holds or pin are refused. Guests tagged `hyperprox-ignore` are never read or touched. Starting, confirming and resuming a chosen run re-asks for the master password.
- **Nextcloud plug-in.** A page for each Nextcloud showing its version, every warning from its admin page, Talk, background jobs and the log. Every warning comes with a one-tap fix or a guided step, and a Docker Nextcloud can be updated safely: the database is saved first, and the update is refused while people are using it.
  - Technical: `occ` runs in the guest through the node login from a fixed allow-list with quoted arguments. Compose updates: maintenance mode, a database dump read back, the old image tagged, `build --pull` for Dockerfile builds, recreate, upgrade wait. Admin only; secure actions need the master password; API tokens are refused.
- **Homepage plug-in.** Fills a Homepage dashboard with every app on your cluster, grouped and linked, with live up/down checks, and keeps it in sync. Your own groups and edits are never touched, and every change is previewed and backed up first.
  - Technical: builds `services.yaml` from the service scan, Catalogue installs, plug-ins, proxy hosts and Websites. HyperProx owns only the groups it wrote (marked in the file, hashed per entry). Writes are diffed, audited, backed up, refused if the file changed since the preview, parsed back and checked on Homepage's `/api/services`. Auto-sync is off by default. Widget keys go from the vault into a `0600` `.env` as `HOMEPAGE_VAR` values.
- **The installer asks better questions and looks the part.** It asks which container ID and network address to use (and suggests one), and offers to set up remote access with Tailscale or WireGuard as part of the install. It now shows numbered steps, progress spinners, a summary to check before it starts, and a clear success or failure card at the end.
  - Technical: `bootstrap.sh` checks the ID against every guest config and the cluster resource list; DHCP or static with gateway. Tailscale goes into HyperProx's own container (sign-in link and QR, or `TS_AUTHKEY` / `--tailscale-authkey`); WireGuard gets a small unprivileged container of its own. Nothing is installed on a Proxmox node. The VPN page adopts what was set up (`data/setup/vpn-pending.json`) on the owner's first sign-in. Plain output with `NO_COLOR`, on dumb or narrow terminals, or with no terminal.
- **Users and invites.** Invite people with a one-time link (no email server needed), choose their role, change it later, or remove them. A change takes effect straight away.
  - Technical: confirm by key fingerprint; roles are decided by the vault, and a role change or removal ends that person's live sessions. Inviting or managing operators and admins needs the owner.
- **A public health check**, so uptime monitors can tell HyperProx is running without signing in. It says only "ok" and gives nothing else away.
  - Technical: `GET /api/health` → `{"status":"ok"}`, no session needed, answers while the vault is locked; nothing else is exposed.
- **A troubleshooting script** for an install that only half works. It reads, and changes nothing.
  - Technical: `scripts/diagnose.sh`; when started on the Proxmox host it runs inside the HyperProx container.

### Improved
- Long installs now show a **progress checklist** instead of a row of overlapping circles: each step with its state and time, what is happening now, and any error kept in view.
  - Technical: new `RunSteps` component; six steps or fewer keep the row, more become a scrolling checklist. Used by the New website wizard and Catalogue installs.
- Updating HyperProx, or redeploying it, now **waits for long plug-in jobs** (such as a Nextcloud update) to finish instead of interrupting them.
  - Technical: jobs register in `/run/hyperprox-busy`; `deploy.sh` and the in-app updater refuse while one is live. `HYPERPROX_IGNORE_BUSY=1` overrides.
- After the owner signs in for the first time, HyperProx **checks every node's identity by itself**, with no extra login.
- The **setup wizard** fits on a phone, follows your light or dark theme, and can be used fully from the keyboard. Windows that pop up behave as real dialogs.
- **WireGuard** is offered only on nodes that can run it, with the fix shown for those that cannot.
- Guest actions now finish when Proxmox says the task finished, so the page no longer says "started" for something that failed.
- Service detection finds Nextcloud, Vaultwarden and Proxmox Backup Server more reliably, and plug-ins stop polling until they are set up.

### Fixed
- **Typing in a dialog no longer jumps to the close button.**
- **The setup key stays removed** after the owner first signs in. Before, it could come back.
  - Technical: the owner's first sign-in ran a credential migration that wrote an old copy of `.env` back over `markSetupDone`, restoring `SETUP_SECRET`. Every `.env` writer now goes through one helper under one lock.
- **Charts work on a fresh install.** Prometheus no longer fails to start because of a folder permission, and the install now checks that it really answers.
  - Technical: `bin/hyperprox-config` creates `data/prometheus` owned by the Prometheus user (65534) and fixes an existing root-owned one on every install and update. `install.sh` fails if a container is restarting or unhealthy.
- Only one monitoring token is created, and removing a token also removes its permissions.
  - Technical: the exporter token is always `<token>-exporter`; every token delete removes its ACL lines first, since Proxmox keeps them.
- Self-update never offers an older version than the one you run, and follows the place you installed from.
- Updates never upgrade a node whose package holds or kernel pin cannot be read.
- **Updates on a remote server work like on your home cluster.** The list of what can be updated, the order preview, finding Compose projects in every guest and updating a single Compose project now all work for a remote server, with the same protections. HyperProx's own update is no longer shown on a remote server's page, since it updates this HyperProx and nothing on the remote, and "Add node login" there now opens that server's own logins.
  - Technical: `GET /api/updates/targets` (with `discover=1`) and `POST /api/updates/preview` are allowed for a remote cluster. Compose projects are read through the remote's executor (pinned logins, the script guard): where its policy section turns docker on, or in every guest when asked, never in excluded guests, guests with `docker: none` or guests tagged `hyperprox-ignore`. A run re-lists the chosen project with `docker compose ls` and uses its `-p` name and every `-f` file from then, with the master password re-entered, audited, and a failed item leaving the others alone. Plug-in app updates stay home-only: they use plug-in settings and proxy hosts kept for the home cluster.
- Many small fixes from the first round of fresh-install tests: layouts at phone width, clearer "found" versus "connected" in the wizard, the setup link can be copied, and the container form puts block storage first.

### Before you update
- **Placement is now Load balancing.** Old links and bookmarks still work and take you to the new page. Automatic balancing stays off until you turn it on.
- Running a chosen set of updates asks for your master password again before it starts.

## 2026-11-12 — Websites, self-update, new plug-ins and a fresh look

### New
- **HyperProx updates itself.** Updates → HyperProx shows your version and whether a newer one is out, with what changed in plain words. Installing makes a database backup first, checks the new version, and rolls back by itself if anything fails.
  - Technical: stable channel follows GitHub Releases (pre-releases included by default while every release is `-alpha`); alpha follows `main`. Admin only, master password re-entered, never an API token. Backup to `/root/hyperprox-backups/`, verified checkout from a staging copy, `deploy.sh` from the new version, then API/web/nginx checks. Optional GitLab mirror. See README, "Updating HyperProx".
- **Websites**, a section of its own. Start a new static site, WordPress or Ghost site from a wizard, add a site you already run, or delete one with a preview of exactly what goes.
- **Site metrics**: privacy-friendly visitor counts from each site's own log, telling real people apart from bots, with a security card and a Websites card on the dashboard.
  - Technical: read from each site's nginx log (and LiteSpeed sites, read-only); HyperProx's own requests identify themselves as `HyperProx-<what>/1`.
- **A brand new look** for the whole app, with designed dark and light themes.
- **Proxmox Backup Server plug-in** and Catalogue app: datastores, each guest's newest backup, job health, and which guests have no backup. Read-only unless you turn on backup management.
  - Technical: sign in once and HyperProx makes its own read-only token; the server certificate is pinned first. Opt-in delete, prune and clean-up need the master password; protected snapshots are never touched.
- **QNAP plug-in**: drive bays with disk health, volumes, shares, temperatures and alerts for each NAS, including one on another network.
- **ASUS routers plug-in** for stock and Merlin firmware, with AiMesh, no Home Assistant needed.
- **Home Assistant control**: your house as tiles by room, for one home or several. Locks, alarms and sirens sit behind an extra confirm.
- **Plex plug-in**: sign in with Plex, see what is streaming, a Library view, and Clear-out to find and safely remove what nobody watches.
- **Arr Stack**: a live queue grouped by show and season with one-tap fixes (find another, retry import, swap for a season pack, fix all stalled), an Upcoming view, Lidarr for music, and a Catalogue install that wires the apps together for you.
- **Unmanic and Tdarr** in the Catalogue, with extra worker and node entries to use the GPUs on other nodes.
- **Cloudflare DNS** beside GoDaddy, each domain handled by the provider that holds it.
- **Alerts**: hardware warnings (disks, temperatures and more) are sent to your notification channels in plain English.
- **Naming and addresses** setting, so new guests follow your own numbering.
- **Demo mode** with invented data, for screenshots and a public demo.

### Improved
- The dashboard is now a glance: one verdict, a chip per plug-in and a row for your websites, with node detail moved to Infrastructure.
- The AI assistant can read your NAS, storage, alerts, notifications, homes, websites and plug-ins, and plan a new website through the wizard.
- An API token can be allowed to save plug-in settings without your master password, if you choose.
- The terminal checks a changed server key with Proxmox before trusting it.
- Wizards fit the screen, and plug-in pages scroll properly on phones.

### Fixed
- A long list of security hardening: sign-in rate limits, safer cookies and headers, stricter checks on every remote command, and pinned certificates.
  - Technical: cross-site writes and WebSocket upgrades refused, no CORS, rate limits per address and per account, `frame-ancestors`/`X-Frame-Options`/`nosniff`/`Referrer-Policy`, the home Proxmox API certificate pinned, no trust on first use for home node keys, redirects never followed by the plug-in broker or probes.
- Signed-out pages send you to sign-in again, using the address your browser used.
- Proxy certificate requests work on newer Nginx Proxy Manager versions.

## 2026-11-10 — The Command center: more than one cluster

### New
- **Command center**: add other Proxmox servers and clusters (a family member's, say) and see them all on one page, with full control of each.
- **Send files** between clusters: copy a folder from one node to another with a key that can reach only that one folder.
  - Technical: rsync over a forced-command key scoped to one folder; both ends re-checked at launch, resume and just before the copy; system folders refused as roots.
- **Every GPU on every node** in the Command center, including Intel and AMD figures.
- **The AI assistant works across clusters**, answering about and acting on any connected one, with a confirm card per cluster.
- **Updates on remote clusters**, with a daily check that tells you what is waiting.

### Improved
- Adding a server checks its certificate and node keys automatically, in one step.
- Removing a cluster also removes HyperProx's access to it.

### Fixed
- High availability actions stay on your home cluster only, and remote node logins need a confirmed server key.

## 2026-11-06 — Remote access, high availability and a Catalogue install wizard

### New
- **Remote access and VPN**: Tailscale and NetBird with one-click installs per machine, sign-in links, and a list of machines and their state. HyperProx also finds VPN clients you already run.
- **WireGuard** servers and phones from the VPN page.
- **High availability page**: rules in plain words, a preview of what happens if a node fails, maintenance mode, and protection lists.
- **Catalogue install wizard**: five steps, with node, address and ID suggested for you and checked before anything is created.
- **Reverse proxy providers**: Nginx Proxy Manager, Traefik, Caddy, HAProxy and Pangolin in one table, with a preview before every change.
- **Infrastructure** refresh: edit a guest's settings with a preview, a GPU and device editor, built-in graphics for containers, and a devices view per node.
- **Setup checklist** under Settings, so nothing from setup is left for you to remember.

### Improved
- **Ceph-safe updates**: node reboots and restarts wait until Ceph is safe, never upgrade Ceph packages on their own, and show the decision in the plan.
- Monitoring now uses its own read-only Proxmox token, and Grafana is only reachable after you sign in.

### Before you update
- The bundled Nginx Proxy Manager option has been removed (it could never start beside HyperProx's own web server). Install Nginx Proxy Manager from the Catalogue instead, where it gets a container of its own.
  - Technical: `npm` is dropped from `COMPOSE_PROFILES` by the upgrade step. Prometheus and Grafana are bound to loopback; Grafana is at `/grafana/` behind the session.

## 2026-11-01 — Certificates, notifications, API tokens and app updates

### New
- **Certificates**: every certificate HyperProx can find, when each expires, automatic renewal through your DNS provider, and alerts before anything runs out.
  - Technical: ACME over DNS-01 with ARI renewal windows; probes over TLS and STARTTLS; policy in `config/certs.yaml`; admin-only `/api/certs`.
- **Notifications**: one place to send alerts to Discord, Teams, ntfy, Gotify or a webhook, for updates, certificates, locks and more.
- **API tokens** for scripts and automation, which can never do the things that need your master password.
- **App updates**: the Updates page can update apps inside guests too, starting with MeshCentral.
- **Deploy by asking**: tell the AI assistant what you want installed in plain words, and it asks only for what it needs, then creates the container.
- An optional local AI (Ollama) that runs on your own hardware.

### Improved
- **Restarting HyperProx no longer locks it.** A small helper holds the unlocked state, and if HyperProx does lock by itself it sends you a message with a link to sign in.
- The AI assistant answers questions about your cluster and everything attached to it.

## 2026-10-25 — The vault gate, Updates, and HTTPS by default

### New
- **Vault gate**: HyperProx is secured by a built-in password vault. You sign in with your vault account, and every saved password and token lives in the vault instead of a settings file.
  - Technical: Vaultwarden pinned by digest on loopback, sign-ups off; roles from the vault; credentials migrated out of `.env` on first unlock. See `docs/security.md`.
- **Updates**: update nodes and guests from one page, with a preview of the plan, live progress and history.
- **HTTPS by default**, with a self-signed certificate until you add your own.
- **Grafana** inside the app, on the Monitoring page.

### Improved
- Signing in to the vault is much faster (well under a second).
- The dashboard shows sparklines, HA, power, storage, GPUs and service status.
- A version number, 0.2.0-alpha, shown in the app.

### Before you update
- From this version you sign in with your vault account; the owner is created from the sign-in page. Your browser will warn about the self-signed certificate until you add your own.

## 2026-10-14 — A new look and an easier first run

### New
- The HyperProx look across the whole app: new fonts and navy and teal colours.
- The setup wizard connects with your Proxmox login and makes its own token, so you no longer create one by hand.

### Improved
- Installs on Debian 13, with a visible progress spinner and timer.
- Nginx Proxy Manager and Proxmox Backup Server are recognised more reliably during setup.
