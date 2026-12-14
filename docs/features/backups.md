# Backups and restores

The **Backups** page (Cluster, in the menu) is the Proxmox backup pages in one place, and it works at phone width. It has three tabs.

## Overview

- **Needs attention.** Every problem comes with a button that fixes it, or says plainly that an admin can.
  - Stale guest numbers in jobs: a number that no longer exists but is still listed makes Proxmox fail the whole job on every node, while every live guest is still backed up. **Remove the stale numbers** takes them out of every job (a job left with no guest is deleted, and says so first when it is the only guest).
  - A job that writes to a storage that no longer takes backups, a container with a bind mount in a snapshot-mode job, or a guest whose last backup did not finish cleanly (**Back up now**).
  - A guest that hosts a backup server in a job that writes to that same server: **Take it out of the job**.
- **Not backed up.** The guests Proxmox lists as in no enabled job (`/cluster/backup-info/not-backed-up`; if Proxmox does not answer, HyperProx works the same list out from the jobs and says so). For each one, the jobs it may join are buttons, and the jobs it may not join show why. **New job for it** and **Back up now** are there too.
- **Recent runs.** Restores, backups and removals started from the page, with their steps.

## Jobs

One card per job: the name, whether it is on, the schedule in words, mode, compression, storage, who it covers, what it keeps and the next run. For an admin: **Edit**, **Turn on / Turn off**, **Run now**, **Delete**, and **New backup job**.

The form covers the schedule, the storage, the mode (snapshot, suspend, stop), the compression, the guests (chosen ones, all but some, or a pool), the retention (keep last, hourly, daily, weekly, monthly, yearly), notifications (automatic, the notification system or mail), an optional node and the note put on each backup. Only those settings are written: anything else a job already has, such as fleecing or a bandwidth limit, is left exactly as it was. The form asks the server what each guest would do before you save, so a refusal or a warning (to tick) shows while you choose. A stale number in a job you are editing is left out when you save, so a job that Proxmox is failing can be fixed from its own form.

**Run now** starts the job's own settings on every node that has guests the job covers, for exactly those guests, as one tracked run. It refuses while another backup is running.

## Backups

Pick a storage (a backup server's datastore or a file storage). Backups are grouped by guest, newest first, with a search and filters (the guest is gone, protected, failed verify). Each backup shows its date, size, format, whether the backup server verified it, its note and whether it is protected. For an admin:

- **Restore.** *As a new guest*: you choose the node, the storage for the disks and the number (the next free one, or the next by your naming rule); the network starts disconnected unless you untick that and acknowledge the risk of a clash; start it afterwards if you like. *Over the guest*: the guest is stopped (through HA when it is HA-managed), the current state is kept first (a backup, a snapshot, or nothing if you acknowledge it), the disks are replaced, and the guest is started again if it was running. **You type the guest's number**, and the confirmation message names it. A guest that hosts a backup server is never restored over.
- **Files** (backup server snapshots only, beta): browse a snapshot and download a file or a folder. For a file storage, restore the whole guest.
- **Note**, **Protect / Unprotect** (a protected backup is skipped by pruning and removal), and **Remove**: you type the guest's number, a protected backup is refused, and the backup is read back as gone.

## Safety

- Reading needs the operator role (single files and the run history need admin). Every change is admin, is confirmed on the page with a sentence that names the guest number, job or storage, is never accepted from an API token, is rate limited, is read back after it is made, and is written to the audit log whether it worked or was refused.
- **A backup server is never backed up into itself.** HyperProx finds the guest that hosts a backup server from the address the cluster's backup-server storage points at (never from a name or number), and refuses to put that guest in a job that writes to that same server: when you make a job, change one, turn one on, run one now or back a guest up. It is never offered such a job as a button. Back it up to a file storage instead.
- Proxmox needs its token to have the backup privileges for these changes; when it does not, the message says which one and the command an admin can run. HyperProx does not grant them itself.
- Stopped guests on a backup server read their whole disk again every run, so HyperProx warns before adding one to a daily job.

The same jobs and restores are available inside the Proxmox Backup Server plug-in for one server; the Backups page is the cluster-wide version and does not need the plug-in. The plan for what comes next is in [Replacing the Proxmox web interface](../roadmap/replace-proxmox-ui.md).
