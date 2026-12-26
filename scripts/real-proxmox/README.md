# Tests on a real Proxmox

These scripts run HyperProx's own "restore over a guest" code against a real Proxmox and look at what is there afterwards.
They overwrite and delete guests, fill storages, cut the network, cut the power and change the clock. **Use a Proxmox that is
made to be thrown away**, for example one in a VM. They are not part of the normal tests and nothing starts them by itself.

## Before you start
1. Install a throwaway Proxmox and a throwaway Proxmox Backup Server. Add the backup server as the storage `pbs`.
2. On the Proxmox node: `echo "$(hostname) may be destroyed" > /etc/hyperprox-throwaway`. Without this file nothing runs.
3. Let the machine you test from sign in to the node as root with an SSH key.
4. Make an API token that is **not** root's, with the rights HyperProx asks for. Root may do more than HyperProx.
5. Install the repository's packages (`pnpm install`).

## Settings
| Name | What |
|---|---|
| `RP_HOST`, `RP_NODE` | address and name of the throwaway node |
| `RP_TOKEN_ID`, `RP_TOKEN_SECRET` | the API token |
| `RP_TEMPLATE` | a container template, such as `local:vztmpl/debian-13-standard_13.1-2_amd64.tar.zst` |
| `RP_DISKS`, `RP_PBS` | storages for disks (`local-lvm`) and backups (`pbs`) |
| `RP_VMID` | the guest number used, 9100 to 9199 (9101) |
| `RP_DEBIAN12`, `RP_DEBIAN13` | templates for test 01 |
| `RP_SMALL`, `RP_THIN` | test 03: a thick LVM storage with room for one 4 GB disk, and a thin pool of 6 GB |
| `RP_PBS_IP` | test 04 |
| `RP_HA=1` | test 09: also try HA. Its watchdog can restart the node |
| `RP_STEP` | test 06: try every Nth request |

Run one at a time: `bash scripts/real-proxmox/01-debian-without-nesting.sh`. Each line starts with `ok`, or the script stops
with `FAIL` and leaves the guest as it is, so you can look.

| Test | Proves |
|---|---|
| 01 | Debian 12 and 13 without nesting restore, start, and warnings are not a failure |
| 02 | `/tmp` and `/var/tmp` are in the safety backup (checksums); a node that leaves paths out is refused |
| 03 | too little room is refused before the stop, or the guest runs again |
| 04 | a cut connection, then 8 days and a keep rule later: both backups are there and bring the state back |
| 05 | power loss during the backup, the restore and before the start |
| 06 | HyperProx killed at every request |
| 07 | a keep rule of one |
| 08 | a VM disk that is left out of backups |
| 09 | folders of the node, idmap, protection, a new name, HA disabled |
| 10 | root disk options |
| 11 | another backup running |
