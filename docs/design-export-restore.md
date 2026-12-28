# Design: one encrypted export, one restore

Status: proposal, not built.

**Goal.** The machine HyperProx runs on is gone. On an empty one, the owner installs HyperProx, gives it one file and one passphrase, signs in with the same master password and 2FA, and everything is back.

**What must be in the file** (a fresh install with a few settings came to under 1 MB)

| Piece | Why |
|---|---|
| The database, as a `pg_dump` | settings, jobs, history, audit log, API tokens |
| `vault_data`, copied while the vault is stopped | every account and stored secret; without it nobody can sign in |
| `.env`, `config/vault-tls/`, `certs/` | keys and passwords that match the two above |
| Files in `config/` that git does not track | update policy, monitoring targets and their secrets, exporter settings |
| `data/`, except `prometheus/`, `self-update/` and anything sealed to the old machine | favourites, pinned certificates, reboot settings, unfinished job records |
| `manifest.json` | version and commit, date, a checksum for every file |

Left out, and said so on the page: monitoring history, hand-made Grafana dashboards, local AI models, and the scheduler's sealed login (tied to the old machine; the page asks for it to be set up again).

**Export.** `hyperprox export <file>`, and one button in Settings for the owner, who re-enters the master password.
1. Take the update lock, so no update or deploy runs at the same time.
2. Dump the database. Stop the vault for the few seconds its copy takes, then start it, also on failure.
3. Pack and encrypt with `age` and a passphrase the owner types twice. Nothing unencrypted is left on disk.
4. Read the file back, decrypt it and check every checksum. Only then report success.

The passphrase is not stored and cannot be recovered. The file holds the keys to every server, so the page says to keep it off the machine. Scheduled exports come later: they need a stored key, which is a separate decision.

**Restore.** `hyperprox restore <file>`, on a new install that has no owner yet. Refused on one that has.
1. Decrypt and check everything before touching anything. Refuse a file from a newer version than the one installed.
2. Stop the services and keep the empty install's own state in a folder until the end.
3. Put back the files, the vault volume and the database, run migrations, start, and check health.
4. If a step fails, put the empty install back and say which step failed.
5. Afterwards list what needs a person: the new address, DNS or proxy entries, and the certificate if the address changed. If the old machine still exists, turn it off: two copies would both run the same schedules.

HyperProx's logins on the nodes travel in the file, so nothing on the nodes changes. If the old machine was stolen, revoke its Proxmox token and SSH key and connect again.

**Self-update uses the same code.** Its backup covers only the database today. It should take this export, minus the passphrase step, into its private backup folder, so a rollback can also put the vault back.

**Proof required.** One nightly test: install, create an owner, a secret, a setting and an API token, export, wipe, install on an empty machine, restore, sign in, and compare all four. Also: a wrong passphrase, a cut-off file, a newer version's file, and a failure halfway through a restore.

**Size.** About one week: two commands, one page, the nightly test. Risk is medium: it handles every secret, so it needs its own security review.
