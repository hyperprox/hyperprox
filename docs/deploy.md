# Deploying HyperProx

`bash deploy.sh` (from the install directory) builds the checked-out commit and switches the running app to it without
taking it down for more than about a second.

## How it works

1. The commit is built in a scratch copy under `/var/tmp/hyperprox-build`. The running version keeps serving. If the
   build fails, nothing live changes.
2. The finished build becomes a release in `releases/<time>-<commit>/` (the web app in `frontend/`, the compiled API in
   `api-dist/`). The newest 3 are kept.
3. `bin/hyperprox-release` switches to it: `releases/current` (a symlink the web app runs from) moves atomically,
   `apps/api/dist` is swapped by rename, and both services restart once.
4. A health gate waits up to 60 seconds for the API `/health`, the web app's `/login` and the sign-in page through
   nginx, all 200. If they do not answer, the previous release is put back and the services restart again. A database
   migration, if there was one, is not undone.
5. While the web app restarts, nginx shows a small "HyperProx is updating" page that reloads itself.

Only `deploy.sh` and `bin/hyperprox-release` may touch `releases/` and `apps/api/dist`. Never symlink into, build in, or
run `pnpm` in the install directory by hand.

## Rules for everyone who deploys

- **One at a time.** A deploy takes the deploy lock (`/run/lock/hyperprox-deploy.lock`) and exits at once with a clear
  message if another deploy or an in-app update holds it. It also takes the machine-wide build lock
  (`/run/hyperprox-build.lock`) and waits its turn if another build is running.
- **Every other heavy command** (pnpm install, next build, tsc, test runs) must take the same build lock and run
  gently: `flock /run/hyperprox-build.lock nice -n 10 env NODE_OPTIONS=--max-old-space-size=2048 <command>`.
- **No deploy while a job runs.** It refuses while an update, plug-in or file-copy job is running (database tables and
  `/run/hyperprox-busy`). `HYPERPROX_IGNORE_BUSY=1` overrides, for a job that can no longer be reached.
- **No deploy when memory is tight.** It refuses when memory use is above 70% (`HYPERPROX_MEM_LIMIT_PCT`).
- Deploy from a clean, merged `main`. The build copies the checked-out tree.
- After a deploy: check `/health`, then a signed-out page through nginx (it must redirect to `/login`).

## Settings

| Variable | Meaning |
|---|---|
| `HYPERPROX_DIR` | the install (default `/opt/hyperprox`) |
| `HYPERPROX_DEPLOY_BUILD_ONLY=1` | build a release and stop; nothing live changes |
| `HYPERPROX_KEEP_FAILED_BUILD=1` | keep the scratch copy of a failed build for inspection |
| `HYPERPROX_BUILD_DIR` | where builds happen (default `/var/tmp/hyperprox-build`, not inside the install) |
| `HPX_HEALTH_TIMEOUT` | seconds the health gate waits (default 60) |
| `HPX_KEEP_RELEASES` | releases kept (default 3) |

To go back by hand: `bash bin/hyperprox-release activate <older release id>` (the ids are the folders in `releases/`).

## Release tags are signed

Releases are tagged with an SSH signature, never unsigned. One-time setup in the repository's local config (not global):

```
git config gpg.format ssh
git config user.signingkey <path to release_ed25519.pub>
git config tag.gpgSign true
```

Tags are made as the GitHub account email so GitHub can match them: `git -c user.name=HyperProx -c user.email=info.hyperprox@gmail.com tag -s -a vX.Y.Z -m "..."` (commits stay `dev@hyperprox.dev`); check it with `git tag -v vX.Y.Z` (needs `gpg.ssh.allowedSignersFile .github/allowed_signers`). The private key stays on the release machine and is never copied or committed. See [verifying-releases.md](verifying-releases.md).

## Building and testing

Do not build or test inside the install directory, and do not run feature work on the production machine.

- **Push the feature branch to GitLab.** Every push runs `.gitlab-ci.yml` on the CI runner: install, type checks (API and
  web app), the API, web app and setup tests, and `next build`. Read the result there; fix and push again.
- A **local build** is only for a quick check you cannot get from CI. Do it in a git worktree outside the install
  (for example under `/tmp`), never in the install directory, and only under the lock:
  `flock /run/hyperprox-build.lock nice -n 10 env NODE_OPTIONS=--max-old-space-size=2048 <command>`. One at a time.
- A **nightly fresh-install test** (a scheduled pipeline with `FRESH_INSTALL=1`) installs the public installer in a
  throwaway container and checks `/health` and the login page. It is skipped unless the `PVE_TOKEN_SECRET` CI variable
  is set; see `scripts/ci-fresh-install.sh` for the variables it reads.

## Security checks

The code-quality gate next to these is described in [CONTRIBUTING.md](../CONTRIBUTING.md#quality-gate).

Four checks run on every pipeline, next to the type checks. Each one blocks the pipeline when it fails.

- **secrets** scans the files, and the commits a branch adds to `main`, for passwords, keys and tokens (gitleaks).
  Rules and the few allowed test fixtures are in `.gitleaks.toml`; each allowance names a rule and a path.
- **deps** audits the production dependencies and fails on any high or critical advisory. An advisory that cannot apply
  goes in `.audit-allowlist.json` with a reason and an expiry date; after that date it counts again.
- **sast** runs semgrep (TypeScript, Node.js and secrets rule packs) over `apps/` and `scripts/` and fails on
  error-level findings. Fix the finding, or, if it is a false positive, add a `nosemgrep: rule-id` comment on that line
  with the reason. Never turn a rule off for the whole project.
- **private-names** fails if a file, a file name or a commit message on the branch contains a name that must stay out of
  this public repository. The list is not in the repo: it is the masked, protected CI/CD variable `PRIVATE_NAME_PATTERNS`
  (see `scripts/ci-private-names.sh` for its format). On a protected branch the job fails if the variable is missing.
  On a fork, or a merge request from an unprotected branch, it is skipped with a message. Hits that are generic are listed
  with a reason in `.private-names-allow`.

The scripts live in `scripts/ci-*.sh` and run the same way on a laptop: `bash scripts/ci-secrets.sh`, and so on.
Tool downloads (gitleaks, semgrep) are pinned, checksummed where the source publishes one, and cached in `.ci-tools/`.

A merge request from an unprotected branch does not receive the protected variable, so private-names is skipped there and
runs when the change lands on a protected branch.
