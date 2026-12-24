// =============================================================================
//  HyperProx — a static site served from a GitLab repository
//
//  HyperProx makes a read-only deploy token for the project (read_repository only), registers a push webhook through
//  the GitLab API, and puts the token in the vault and in the site's container (0600). The container clones over HTTPS
//  from the address HyperProx itself uses for GitLab (the plug-in's saved address), never from the project's own
//  ssh address, which can be a public name whose port 22 is a router. Sites connected earlier with an SSH deploy key
//  keep working: site-deploy still uses /etc/hyperprox/deploy_key when it exists. The GitLab token itself never enters the
//  container. In the container, `site-deploy` pulls the branch into a new folder under /var/lib/site/releases and
//  switches a symlink onto it (an atomic rename), so a failed pull leaves the old site serving; the last three
//  releases are kept. The webhook secret is in the vault and compared in constant time. When GitLab cannot reach
//  HyperProx, a timer in the container polls every five minutes. "Move this site into GitLab" pushes the site's
//  current folder as the first commit (with a short-lived write key), switches to git mode, and compares a hash of the
//  served tree before and after; a mismatch puts the old folder back.
//
//  A site that needs a build (the Docs site, Starlight: BUILD_KINDS) has a build command in site-git.env. After the
//  checkout, site-deploy runs it in the source folder inside the container (the npm cache lives under /var/lib/site),
//  serves the build's output folder, and records the attempt in build.json: when, how long, the commit, the page count
//  and, on a failure, the last lines of the output. A failed build leaves the old release serving, like a failed pull.
// =============================================================================

import { createHash, generateKeyPairSync, randomBytes, timingSafeEqual } from 'node:crypto'
import type { GitlabClient } from './gitlab/service'
import type { SiteRecord, GitSite } from './sites'

export class GitSiteRefusal extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

export interface StaticGitDeps {
  gitlab(): Promise<{ client: GitlabClient; url?: string } | null>
  /** The address the container clones from. Default: the plug-in's saved address plus the project path. */
  cloneUrl?(base: string, path: string): string
  run(site: SiteRecord, script: string, timeoutMs?: number): Promise<{ code: number | null; output: string }>
  vaultGet(siteId: string): Promise<{ deploy_key?: string; webhook_secret?: string }>
  vaultSet(siteId: string, v: Record<string, string>): Promise<void>
  vaultClear(siteId: string): Promise<void>
  save(site: SiteRecord): Promise<void>
  load(siteId: string): Promise<SiteRecord | undefined>
  publicUrl(): string | undefined
  now(): number
  audit(action: string, resource: string, details: Record<string, unknown>): Promise<void>
  /** Wait for GitLab's test delivery to arrive; true when the hook was received. */
  hookArrived(siteId: string, since: number): Promise<boolean>
  /** Run the deploy a webhook asked for after the answer has gone. */
  spawn(p: Promise<unknown>): void
  /** Whether this origin (https://host[:port]) answers over TLS with a certificate that checks out. Missing: never offered. */
  httpsAnswers?(origin: string): Promise<boolean>
  /** Whether this address is (or its name leads to) a private or loopback one, which GitLab refuses for webhooks. */
  isPrivate(url: string): Promise<boolean>
}

// ── input checks ─────────────────────────────────────────────────────────────
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/
const WEB_ROOT = /^\/[A-Za-z0-9._/-]{1,150}$/
export function cleanBranch(v: unknown): string {
  const b = typeof v === 'string' ? v.trim() : ''
  if (!BRANCH.test(b) || b.includes('..') || b.endsWith('/') || b.endsWith('.lock')) throw new GitSiteRefusal(400, 'bad_branch', 'Name a branch, such as main.')
  return b
}
/** The folder in the repository to serve: '' (the whole repository) or a relative path. */
export function cleanDir(v: unknown): string {
  const d = (typeof v === 'string' ? v : '').trim().replace(/^\/+|\/+$/g, '')
  if (!d) return ''
  if (!/^[A-Za-z0-9._/-]{1,150}$/.test(d) || d.split('/').some(p => p === '..' || p === '.' || p === '' || p === '.git')) throw new GitSiteRefusal(400, 'bad_dir', 'The folder to serve is a path inside the repository, such as public.')
  return d
}
/** The folder a site is served from: only under /var/www/, normalised, never /var/www itself. */
export function cleanWebRoot(v: unknown, fallback = '/var/www/site'): string {
  const r = typeof v === 'string' && v.trim() ? v.trim() : fallback
  if (!/^\/var\/www\/[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/.test(r) || r.split('/').some(p => p === '.' || p === '..')) throw new GitSiteRefusal(400, 'bad_web_root', 'The web folder must be a folder under /var/www/, such as /var/www/site.')
  return r
}
/** The clone address for a project: the saved GitLab address (what HyperProx itself reaches) plus the project path. No credentials in it. */
export function repoCloneUrl(base: string, path: string): string {
  const raw = base.trim()
  let u: URL
  try { u = new URL(/^https?:\/\//i.test(raw) ? raw : `https://${raw}`) } catch { throw new GitSiteRefusal(502, 'bad_gitlab_address', 'The GitLab address saved in the plug-in\'s settings is not a web address.') }
  if (!/^[A-Za-z0-9._][A-Za-z0-9._/-]*$/.test(path) || path.includes('..')) throw new GitSiteRefusal(502, 'bad_project_path', 'GitLab gave a project path this feature will not clone from.')
  return `${u.origin}${u.pathname.replace(/\/+$/, '')}/${path}.git`
}
export const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`

// ── keys ─────────────────────────────────────────────────────────────────────
const sshString = (b: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(b.length); return Buffer.concat([l, b]) }
const u32 = (n: number) => { const l = Buffer.alloc(4); l.writeUInt32BE(n); return l }

/** An ed25519 key pair in the OpenSSH formats `git` reads: the private key armoured, the public key one line. */
export function generateDeployKey(comment: string): { privateKey: string; publicKey: string } {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pub = Buffer.from(publicKey.export({ format: 'jwk' }).x as string, 'base64url')
  const seed = Buffer.from(privateKey.export({ format: 'jwk' }).d as string, 'base64url')
  const type = Buffer.from('ssh-ed25519')
  const pubBlob = Buffer.concat([sshString(type), sshString(pub)])
  const check = randomBytes(4)
  let priv = Buffer.concat([check, check, sshString(type), sshString(pub), sshString(Buffer.concat([seed, pub])), sshString(Buffer.from(comment))])
  const pad = (8 - (priv.length % 8)) % 8
  priv = Buffer.concat([priv, Buffer.from(Array.from({ length: pad }, (_, i) => i + 1))])
  const body = Buffer.concat([Buffer.from('openssh-key-v1\0'), sshString(Buffer.from('none')), sshString(Buffer.from('none')), sshString(Buffer.alloc(0)), u32(1), sshString(pubBlob), sshString(priv)])
  const b64 = body.toString('base64').replace(/(.{70})/g, '$1\n').trimEnd()
  return { privateKey: `-----BEGIN OPENSSH PRIVATE KEY-----\n${b64}\n-----END OPENSSH PRIVATE KEY-----\n`, publicKey: `ssh-ed25519 ${pubBlob.toString('base64')} ${comment}` }
}

/** The webhook's secret check: both sides hashed, then compared in constant time. */
export function secretMatches(given: unknown, expected: string | undefined): boolean {
  if (typeof given !== 'string' || !expected) return false
  return timingSafeEqual(createHash('sha256').update(given).digest(), createHash('sha256').update(expected).digest())
}

// ── what runs in the container ───────────────────────────────────────────────
/** /usr/local/bin/site-deploy. No ${...} here: this is a template literal. */
export const SITE_DEPLOY_SCRIPT = String.raw`#!/bin/bash
# site-deploy deploy|poll|rollback|hash DIR|revert|check|url URL|timer on|off
umask 022
STATE=/var/lib/site; REL=$STATE/releases; SRC=$STATE/src; META=$STATE/meta
cmd="$1"
if [ "$cmd" = hash ]; then
  cd -P "$2" || exit 1
  find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum | sha256sum | cut -d' ' -f1
  exit 0
fi
. /etc/hyperprox/site-git.env
case "$WEB_ROOT" in /var/www/?*) ;; *) echo "HPX_ERROR The web folder $WEB_ROOT is not under /var/www/, so nothing was changed."; exit 1 ;; esac
case "$WEB_ROOT" in *..*|*//*|*/) echo "HPX_ERROR The web folder $WEB_ROOT is not a plain path, so nothing was changed."; exit 1 ;; esac
mkdir -p "$REL" "$SRC" "$META"; chmod 755 "$STATE" "$REL"
exec 9>"$STATE/deploy.lock"
flock -n 9 || { echo "HPX_BUSY"; exit 0; }
# last-error: the failure that is still current. fails: how many in a row. last-good: when the repository was last read and nothing was wrong.
num() { n=$(cat "$1" 2>/dev/null); case "$n" in ''|*[!0-9]*) echo 0 ;; *) echo "$n" ;; esac; }
fail() { n=$(( $(num "$STATE/fails") + 1 )); echo "$n" > "$STATE/fails"; printf '%s\n' "$1" > "$STATE/last-error"; echo "HPX_FAILS $n"; echo "HPX_ERROR $1"; exit 1; }
good() { rm -f "$STATE/last-error" "$STATE/fails"; date +%s > "$STATE/last-good"; }
# record_build STATUS SECONDS COMMIT ERROR PAGES: the latest build attempt (build.json) and the latest good one (build-ok.json).
record_build() {
  err=$(printf '%s' "$4" | tr -d '\000-\037"\\' | cut -c1-300)
  pg="$5"; [ -n "$pg" ] || pg=0
  printf '{"status":"%s","at":%s,"seconds":%s,"commit":"%s","pages":%s,"error":"%s"}\n' "$1" "$(date +%s)" "$2" "$3" "$pg" "$err" > "$STATE/build.json.tmp" && mv -f "$STATE/build.json.tmp" "$STATE/build.json"
  [ "$1" = ok ] && cp -f "$STATE/build.json" "$STATE/build-ok.json"
  return 0
}
switch() { ln -sfn "$1" "$WEB_ROOT.new" && mv -T "$WEB_ROOT.new" "$WEB_ROOT" || fail "Could not switch the site to the new release."; }
firstswitch() { if [ -e "$WEB_ROOT" ] && [ ! -L "$WEB_ROOT" ]; then rm -rf "$WEB_ROOT.pre-git"; mv "$WEB_ROOT" "$WEB_ROOT.pre-git"; fi; }
report() {
  echo "HPX_OK $(cat "$STATE/commit") $(basename "$(readlink "$WEB_ROOT")") $(cat "$STATE/deployed-at")"
  ls -1 "$REL" | sort -r | while read -r r; do echo "HPX_REL $r $(cat "$META/$r" 2>/dev/null)"; done
}
case "$cmd" in
  deploy|poll)
    export GIT_TERMINAL_PROMPT=0
    export GIT_ASKPASS=/etc/hyperprox/git-askpass GIT_DEPLOY_USER
    # Sites connected before deploy tokens keep their SSH key.
    [ -f /etc/hyperprox/deploy_key ] && export GIT_SSH_COMMAND="ssh -i /etc/hyperprox/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/etc/hyperprox/known_hosts -o BatchMode=yes -o ConnectTimeout=15"
    [ -d "$SRC/.git" ] || git -C "$SRC" init -q
    git -C "$SRC" remote remove origin 2>/dev/null
    git -C "$SRC" remote add origin "$GIT_URL"
    out=$(git -C "$SRC" fetch -q --depth 1 origin "$GIT_BRANCH" 2>&1) || fail "The pull failed, so the old site is still being served: $(printf '%s' "$out" | tail -4 | tr '\n' ' ') [from $GIT_URL]"
    sha=$(git -C "$SRC" rev-parse FETCH_HEAD)
    if [ "$cmd" = poll ] && [ "$sha" = "$(cat "$STATE/commit" 2>/dev/null)" ] && [ -L "$WEB_ROOT" ]; then good; echo HPX_UNCHANGED; exit 0; fi
    git -C "$SRC" checkout -q -f -B site FETCH_HEAD || fail "Could not check out $sha."
    git -C "$SRC" clean -q -fdx
    FROM="$SRC"; [ -n "$GIT_DIR_SERVED" ] && FROM="$SRC/$GIT_DIR_SERVED"
    [ -d "$FROM" ] || fail "The repository has no folder called $GIT_DIR_SERVED on $GIT_BRANCH, so the old site is still being served."
    # A folder that is a symlink out of the checkout is refused: it could publish files from the container itself.
    realsrc=$(realpath "$SRC"); realfrom=$(realpath "$FROM")
    case "$realfrom" in "$realsrc"|"$realsrc"/*) ;; *) fail "The folder $GIT_DIR_SERVED points outside the repository, so the old site is still being served." ;; esac
    BUILT=""
    if [ -n "$GIT_BUILD" ]; then
      bstart=$(date +%s)
      BOUT="$GIT_BUILD_OUT"; [ -n "$BOUT" ] || BOUT=dist
      if [ -n "$GIT_BUILD_USER" ]; then
        # The build runs the repository's own code. It runs as its own account, in a copy of the checkout that account owns, with
        # a clean environment: it cannot read the deploy token or anything else of root's, and it cannot change the checkout.
        id "$GIT_BUILD_USER" >/dev/null 2>&1 || useradd --system --create-home --home-dir "/var/lib/$GIT_BUILD_USER" --shell /usr/sbin/nologin "$GIT_BUILD_USER" || fail "The build account could not be made, so the old site is still being served."
        BH="/var/lib/$GIT_BUILD_USER"; BT="$STATE/build-tree"
        install -d -o "$GIT_BUILD_USER" -g "$GIT_BUILD_USER" -m 700 "$BH"
        rm -rf "$BT"; mkdir -p "$BT"
        rsync -a --exclude .git --chown="$GIT_BUILD_USER:$GIT_BUILD_USER" "$SRC/" "$BT/" || fail "The build folder could not be prepared, so the old site is still being served."
        BFROM="$BT"; [ -n "$GIT_DIR_SERVED" ] && BFROM="$BT/$GIT_DIR_SERVED"
        realbt=$(realpath "$BT")
        bout=$(cd "$BFROM" && timeout 1200 runuser -u "$GIT_BUILD_USER" -- env -i PATH=/usr/local/bin:/usr/bin:/bin HOME="$BH" npm_config_cache="$BH/npm-cache" ASTRO_TELEMETRY_DISABLED=1 CI=1 bash -c "$GIT_BUILD" 2>&1); brc=$?
        pkill -u "$GIT_BUILD_USER" 2>/dev/null
        OUTDIR="$BFROM/$BOUT"; CHECKROOT="$realbt"
      else
        export npm_config_cache="$STATE/npm-cache" ASTRO_TELEMETRY_DISABLED=1 CI=1
        bout=$(cd "$FROM" && timeout 1200 bash -c "$GIT_BUILD" 2>&1); brc=$?
        OUTDIR="$FROM/$BOUT"; CHECKROOT="$realsrc"
      fi
      bsecs=$(( $(date +%s) - bstart ))
      if [ "$brc" -ne 0 ]; then
        clean=$(printf '%s' "$bout" | sed 's/\x1b\[[0-9;]*[A-Za-z]//g' | grep -v '^[[:space:]]*\(at \|$\)' | grep -Ev '^(npm (warn|notice)|added [0-9]+ |up to date|[0-9]+ packages )' | grep -v '^[0-9][0-9]:[0-9][0-9]:[0-9][0-9] \[' | grep -v 'Stack trace')
        msg=$(printf '%s\n' "$clean" | head -5 | tr '\n' ' ')
        [ -n "$msg" ] || msg=$(printf '%s' "$bout" | tail -3 | tr '\n' ' ')
        [ "$brc" -eq 124 ] && msg="The build ran for twenty minutes without finishing."
        record_build failed "$bsecs" "$sha" "$msg" 0
        fail "The build failed, so the old site is still being served: $msg"
      fi
      realout=$(realpath "$OUTDIR" 2>/dev/null)
      case "$realout" in "$CHECKROOT"/*) ;; *) record_build failed "$bsecs" "$sha" "The build made no output folder." 0; fail "The build made no $BOUT folder inside the repository, so the old site is still being served." ;; esac
      [ -d "$OUTDIR" ] || fail "The build made no $BOUT folder, so the old site is still being served."
      BUILT="$bsecs"; FROM="$OUTDIR"
    fi
    id="$(date -u +%Y%m%d%H%M%S)-$(printf '%s' "$sha" | cut -c1-7)"
    rm -rf "$REL/$id"; mkdir -p "$REL/$id"
    rsync -a --no-links --exclude .git --chmod=D755,F644 "$FROM/" "$REL/$id/" || { rm -rf "$REL/$id"; fail "Copying the new release failed, so the old site is still being served."; }
    firstswitch; switch "$REL/$id"
    printf '%s\n' "$sha" > "$META/$id"; printf '%s\n' "$sha" > "$STATE/commit"; date +%s > "$STATE/deployed-at"; good
    if [ -n "$BUILT" ]; then record_build ok "$BUILT" "$sha" "" "$(find "$REL/$id" -name '*.html' ! -name 404.html ! -path '*/pagefind/*' | wc -l)"; fi
    ls -1 "$REL" | sort -r | tail -n +4 | while read -r r; do rm -rf "$REL/$r" "$META/$r"; done
    report ;;
  rollback)
    cur=$(basename "$(readlink "$WEB_ROOT")")
    prev=$(ls -1 "$REL" | sort -r | awk -v c="$cur" 'f{print; exit} $0==c{f=1}')
    [ -n "$prev" ] || fail "There is no earlier release to go back to."
    switch "$REL/$prev"
    cat "$META/$prev" > "$STATE/commit" 2>/dev/null; date +%s > "$STATE/deployed-at"; rm -f "$STATE/last-error" "$STATE/fails"
    report ;;
  check)
    # Can the site's own credentials still read the branch? Used by re-check. An earlier failed pull is over only
    # when the branch is at the commit being served: with a webhook nothing else fetches a commit that pull missed.
    export GIT_TERMINAL_PROMPT=0
    export GIT_ASKPASS=/etc/hyperprox/git-askpass GIT_DEPLOY_USER
    [ -f /etc/hyperprox/deploy_key ] && export GIT_SSH_COMMAND="ssh -i /etc/hyperprox/deploy_key -o IdentitiesOnly=yes -o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/etc/hyperprox/known_hosts -o BatchMode=yes -o ConnectTimeout=15"
    out=$(timeout 40 git ls-remote --heads "$GIT_URL" "refs/heads/$GIT_BRANCH" 2>&1); rc=$?
    if [ "$rc" -ne 0 ]; then echo "HPX_CHECK_FAIL $(printf '%s' "$out" | tail -4 | tr '\n' ' ' | cut -c1-300)"; exit 0; fi
    if [ -n "$out" ]; then
      if [ "$(printf '%s' "$out" | grep -oE '^[0-9a-f]{40,64}' | head -1)" = "$(cat "$STATE/commit" 2>/dev/null)" ]; then case "$(cat "$STATE/last-error" 2>/dev/null)" in ''|"The pull failed"*) good ;; esac; fi
      echo HPX_CHECK_OK
    else echo HPX_CHECK_NOBRANCH; fi
    exit 0 ;;
  url)
    # Point the site at another clone address (http to https), keeping every other setting.
    grep -v '^GIT_URL=' /etc/hyperprox/site-git.env > /etc/hyperprox/site-git.env.new
    printf 'GIT_URL=%q\n' "$2" >> /etc/hyperprox/site-git.env.new
    chmod 600 /etc/hyperprox/site-git.env.new; mv -f /etc/hyperprox/site-git.env.new /etc/hyperprox/site-git.env
    echo HPX_URL ;;
  status)
    [ -L "$WEB_ROOT" ] && report
    [ -s "$STATE/last-error" ] && echo "HPX_LASTERR $(head -c 300 "$STATE/last-error" | tr '\n' ' ')" && echo "HPX_FAILS $(num "$STATE/fails")"
    [ -s "$STATE/last-good" ] && echo "HPX_LASTGOOD $(num "$STATE/last-good")"
    exit 0 ;;
  revert)
    systemctl disable --now site-deploy-poll.timer 2>/dev/null; rm -f /etc/systemd/system/site-deploy-poll.timer /etc/systemd/system/site-deploy-poll.service
    if [ -d "$WEB_ROOT.pre-git" ]; then rm -f "$WEB_ROOT.new"; rm -f "$WEB_ROOT"; mv "$WEB_ROOT.pre-git" "$WEB_ROOT" || fail "Could not put the old folder back."; fi
    echo HPX_REVERTED ;;
  timer)
    if [ "$2" = on ]; then
      # A timer starts a unit of the same name; without the .service next to it, systemd says "unit to trigger not loaded".
      cat > /etc/systemd/system/site-deploy-poll.service <<'UNIT'
[Unit]
Description=Pull the site's git repository and publish it if it changed
[Service]
Type=oneshot
ExecStart=/usr/local/bin/site-deploy poll
UNIT
      cat > /etc/systemd/system/site-deploy-poll.timer <<'UNIT'
[Unit]
Description=Poll the site's git repository every 5 minutes
[Timer]
OnBootSec=2min
OnUnitActiveSec=5min
RandomizedDelaySec=20
Unit=site-deploy-poll.service
[Install]
WantedBy=timers.target
UNIT
      systemctl daemon-reload; systemctl enable --now site-deploy-poll.timer >/dev/null 2>&1
      systemctl cat site-deploy-poll.service >/dev/null 2>&1 || fail "The poll service unit is not loaded, so pushes will not publish."
      systemctl is-active --quiet site-deploy-poll.timer || fail "The poll timer is not active, so pushes will not publish."
    else
      systemctl disable --now site-deploy-poll.timer >/dev/null 2>&1; rm -f /etc/systemd/system/site-deploy-poll.timer /etc/systemd/system/site-deploy-poll.service; systemctl daemon-reload
    fi
    echo HPX_TIMER "$2" ;;
  *) echo "usage: site-deploy deploy|poll|rollback|revert|check|url URL|timer on|off|hash DIR"; exit 2 ;;
esac
`

/** git calls this for the user name and the password; the token is read from a 0600 file, never put in a command line or the remote's address. */
const ASKPASS = `#!/bin/sh
case "$1" in Username*) printf '%s' "$GIT_DEPLOY_USER" ;; *) cat /etc/hyperprox/deploy_token ;; esac
`
/** Installs site-deploy and its settings and key. The key is written 0600 before anything uses it. */
export function installScript(o: { url: string; branch: string; dir: string; webRoot: string; user: string; token: string; build?: BuildSpec }): string {
  return `set -e
umask 077
export DEBIAN_FRONTEND=noninteractive
command -v git >/dev/null && command -v rsync >/dev/null && command -v ssh >/dev/null || { apt-get update -qq; apt-get install -y -qq git rsync openssh-client ca-certificates; }
mkdir -p /etc/hyperprox /var/lib/site
chmod 700 /etc/hyperprox
rm -f /etc/hyperprox/deploy_key
cat > /etc/hyperprox/deploy_token <<'HPXKEY'
${o.token.trim()}
HPXKEY
chmod 600 /etc/hyperprox/deploy_token
cat > /etc/hyperprox/git-askpass <<'HPXASK'
${ASKPASS}HPXASK
chmod 700 /etc/hyperprox/git-askpass
{
  printf 'GIT_DEPLOY_USER=%q\\n' ${shq(o.user)}
  printf 'GIT_URL=%q\\n' ${shq(o.url)}
  printf 'GIT_BRANCH=%q\\n' ${shq(o.branch)}
  printf 'GIT_DIR_SERVED=%q\\n' ${shq(o.dir)}
  printf 'WEB_ROOT=%q\\n' ${shq(o.webRoot)}${o.build ? `
  printf 'GIT_BUILD=%q\\n' ${shq(o.build.command)}
  printf 'GIT_BUILD_OUT=%q\\n' ${shq(o.build.out)}${o.build.user ? `
  printf 'GIT_BUILD_USER=%q\\n' ${shq(o.build.user)}` : ''}` : ''}
} > /etc/hyperprox/site-git.env
${siteDeployInstall()}
# The older pull command now runs the same deploy, so nothing can overwrite the symlink.
printf '#!/bin/sh\\nexec /usr/local/bin/site-deploy deploy\\n' > /usr/local/bin/site-pull
chmod 755 /usr/local/bin/site-pull
systemctl disable --now site-pull.timer >/dev/null 2>&1 || true
rm -f /etc/systemd/system/site-pull.timer
/usr/local/bin/site-deploy timer on
`
}
/** Written next to the old one and renamed over it: a poll that is running keeps reading the copy it started with. */
export function siteDeployInstall(): string {
  return `cat > /usr/local/bin/site-deploy.$$ <<'HPXDEPLOY'\n${SITE_DEPLOY_SCRIPT}HPXDEPLOY\nchmod 755 /usr/local/bin/site-deploy.$$\nmv -f /usr/local/bin/site-deploy.$$ /usr/local/bin/site-deploy`
}

interface Reading { ok: boolean; commit?: string; release?: string; at?: number; error?: string; unchanged?: boolean; busy?: boolean; /** Failures in a row, this one included. */ fails?: number; releases: Array<{ id: string; commit: string }> }
export function readOutput(code: number | null, output: string): Reading {
  const lines = output.split('\n')
  const ok = lines.find(l => l.startsWith('HPX_OK '))?.split(' ')
  const err = lines.find(l => l.startsWith('HPX_ERROR '))
  const releases = lines.filter(l => l.startsWith('HPX_REL ')).map(l => { const [, id, commit] = l.split(' '); return { id, commit: commit ?? '' } }).slice(0, 3)
  if (ok && code === 0) return { ok: true, commit: ok[1], release: ok[2], at: Number(ok[3]) * 1000, releases }
  if (lines.includes('HPX_UNCHANGED')) return { ok: true, unchanged: true, releases }
  if (lines.includes('HPX_BUSY')) return { ok: false, busy: true, error: 'A deploy is already running. Try again in a minute.', releases }
  const text = err ? err.slice('HPX_ERROR '.length) : output.trim().split('\n').slice(-3).join(' ').slice(0, 300) || `The site's container answered with exit code ${code}.`
  return { ok: false, error: text.slice(0, 400), fails: numberAfter('HPX_FAILS ', lines), releases }
}
const numberAfter = (key: string, lines: string[]) => Number(lines.find(l => l.startsWith(key))?.slice(key.length)) || undefined

/** What `site-deploy status` says, onto the record. While a deploy runs the script only says it is busy: the record stands. */
function applyStatus(g: GitSite, output: string): void {
  const lines = output.split('\n')
  if (lines.includes('HPX_BUSY')) return
  const rd = readOutput(0, output)
  if (rd.commit) { g.lastCommit = rd.commit; g.lastDeployedAt = rd.at; g.releases = rd.releases }
  const good = numberAfter('HPX_LASTGOOD ', lines)
  if (good) g.lastGoodAt = good * 1000
  g.lastError = lines.find(l => l.startsWith('HPX_LASTERR '))?.slice('HPX_LASTERR '.length) ?? null
  g.failCount = g.lastError ? numberAfter('HPX_FAILS ', lines) : undefined
}

/** This many failed checks in a row, and "GitLab is restarting" stops being the likely story. */
const CALM_FAILURES = 3
/**
 * A failed pull that is probably GitLab restarting (its front answers 502, 503 or 504) and that the next five-minute check
 * will try again: shown quietly. Everything else is an error at once, and so is a site with no timer to try again.
 */
function pullIsWaiting(g: Pick<GitSite, 'mode' | 'lastError' | 'failCount'>): boolean {
  return g.mode === 'polling' && /returned error: 50[234]\b/.test(g.lastError ?? '') && !!g.failCount && g.failCount < CALM_FAILURES
}

// ── the service ──────────────────────────────────────────────────────────────
export const STATIC_KINDS = new Set(['static-site', 'adopted-static', 'starlight-docs'])
export interface BuildSpec { command: string; out: string; /** The account the build runs as (made if missing); without one it runs as the deploy tool's own. */ user?: string }
/** Kinds whose repository holds source, not the finished site: site-deploy builds it in the container and serves the output. */
export const BUILD_KINDS: Record<string, BuildSpec> = {
  'starlight-docs': { command: '/usr/local/bin/docs-build build', out: 'dist', user: 'hpxbuild' },
}
/** Where such a site's source lives in its container until it is in GitLab (the first commit is made from here). */
export const SOURCE_DIRS: Record<string, string> = { 'starlight-docs': '/opt/docs/site' }
/** A build is slow (npm, then the site generator): its commands get this long, not the usual five minutes. */
export const BUILD_TIMEOUT_MS = 22 * 60_000
const buildOf = (s: Pick<SiteRecord, 'recipeId'>): BuildSpec | undefined => BUILD_KINDS[s.recipeId]
const hex = (n = 24) => randomBytes(n).toString('hex')

/** GitLab restarting (its front answers 502/503/504) or not answering at all: say so, and that it passes. */
export const GITLAB_UNAVAILABLE = 'GitLab is restarting or unavailable. Try again in a minute.'
const unavailable = (e: any, m: string) => [502, 503, 504].includes(Number(e?.status)) || /HTTP 50[234]\b|ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ETIMEDOUT|fetch failed|aborted|timed? ?out/i.test(m)

function glError(e: unknown, creatingProject = false): Error {
  const m = String((e as any)?.message ?? e)
  const reason = String((e as any)?.reason ?? '')
  if (/HTTP 40[13]/.test(m)) return new GitSiteRefusal(502, 'gitlab_refused', 'GitLab refused this. The saved token needs the api scope and Maintainer access to the project.')
  if (/HTTP 404/.test(m)) return new GitSiteRefusal(404, 'gitlab_not_found', 'GitLab has no such project, or the token cannot see it.')
  if (/HTTP 409|HTTP 400|HTTP 422/.test(m)) {
    const code = m.replace(/^.*(HTTP \d+).*$/, '$1')
    const why = reason ? `: ${reason}` : ` (${code})`
    const hint = creatingProject && (!reason || /taken|exist/i.test(reason)) ? ' A project with that name may already exist.' : ''
    return new GitSiteRefusal(409, 'gitlab_conflict', `GitLab did not accept the request${why}.${hint}`.replace(/\.\./g, '.'))
  }
  if (unavailable(e, m)) return new GitSiteRefusal(503, 'gitlab_unavailable', GITLAB_UNAVAILABLE)
  return e as Error
}

/** Why the push webhook could not be added, in words a person can act on. */
export const LOCAL_HOOK_NOTE = 'Checks GitLab for changes every 5 minutes.'
export const LOCAL_HOOK_HINT = 'HyperProx\'s public address is on your own network, and GitLab blocks webhooks to local addresses. An admin can allow them in GitLab Admin > Settings > Network > Outbound requests, then use Re-check.'
const gitlabReasonOf = (e: unknown) => String((e as { reason?: unknown } | null)?.reason ?? '')
/** GitLab answers a hook address it will not use with 422 {"error":"Invalid url given"}: why (blocked, local) is not in it. */
const urlRefused = (e: unknown) => /HTTP 422/.test(e instanceof Error ? e.message : '') && /^invalid url given/i.test(gitlabReasonOf(e))
/** GitLab refuses webhooks to local addresses: polling is then the normal state, not a fault. `localUrl`: ours is one. */
const hookBlockedLocally = (e: unknown, localUrl = false) => /blocked|local network|localhost|loopback/i.test(gitlabReasonOf(e)) || (localUrl && urlRefused(e))
export function hookFailure(e: unknown, localUrl = false): string {
  const m = String((e as any)?.message ?? e), reason = String((e as any)?.reason ?? '')
  if (hookBlockedLocally(e, localUrl)) return LOCAL_HOOK_NOTE
  if (unavailable(e, m)) return 'GitLab is restarting or unavailable, so the webhook could not be added. Use Re-check in a minute.'
  if (/HTTP 40[13]/.test(m)) return 'The saved GitLab token cannot add webhooks to this project. It needs Maintainer access.'
  if (urlRefused(e)) return 'GitLab would not use HyperProx\'s public address for the webhook. Check the address in Settings.'
  if (reason) return `GitLab would not add the webhook: ${reason.replace(/\.$/, '')}.`
  return `The webhook could not be set up (${glError(e).message.slice(0, 120)}).`
}
/** What releases before 2026-12-24 stored when GitLab answered 422 to the hook: it blamed the project's name. */
const OLD_HOOK_WORDS = /^The webhook could not be set up \(GitLab did not accept the request|^GitLab would not add the webhook: Invalid url given/

/** The git block as a page shows it: a reason stored in an older release's wrong words put right (nobody has to press anything),
 *  no warning about pushes that are never sent, and whether a failed pull is only waiting for the next check. */
export async function gitView(g: GitSite, localUrl: () => Promise<boolean>) {
  const words = g.mode !== 'polling' || !OLD_HOOK_WORDS.test(g.modeReason) ? {}
    : await localUrl().catch(() => false) ? { modeReason: LOCAL_HOOK_NOTE, modeHint: LOCAL_HOOK_HINT }
      : { modeReason: 'GitLab did not accept the webhook. Use Re-check to try again. Checking every 5 minutes instead.' }
  const p = g.plainHttp && !g.hookId ? { ...g.plainHttp, webhook: false } : g.plainHttp
  return { ...g, ...words, plainHttp: p && (p.clone || p.webhook) ? p : undefined, waiting: pullIsWaiting(g), sshUrl: undefined, keyId: undefined, tokenId: undefined, hookId: undefined }
}

/** Plain http on either path a secret takes: the clone (the deploy token) or GitLab's push to HyperProx (the webhook secret). */
export function plainHttpOf(cloneUrl: string, publicUrl: string | undefined): { clone: boolean; webhook: boolean } {
  return { clone: /^http:\/\//i.test(cloneUrl), webhook: !!publicUrl && /^http:\/\//i.test(publicUrl) }
}
/** The same address over https. */
export const httpsOf = (url: string) => url.replace(/^http:\/\//i, 'https://')

/** What `site-deploy check` found, as the reason a person reads. null: the site's credentials read the branch. */
export function checkFailure(output: string, g: Pick<GitSite, 'branch' | 'repoPath' | 'sshUrl'>): GitSiteRefusal | null {
  if (/^HPX_CHECK_OK$/m.test(output)) return null
  const host = (() => { try { return new URL(g.sshUrl).host } catch { return 'GitLab' } })()
  if (/^HPX_CHECK_NOBRANCH$/m.test(output)) return new GitSiteRefusal(409, 'branch_missing', `The branch ${g.branch} is not in ${g.repoPath} any more, so there is nothing to publish. Push the branch again, or connect the site to another branch.`)
  const why = output.match(/^HPX_CHECK_FAIL (.*)$/m)?.[1] ?? output.trim().split('\n').slice(-1)[0] ?? ''
  if (/Authentication failed|Access denied|HTTP Basic|could not read (Username|Password)|terminal prompts disabled|Permission denied \(publickey|returned error: 40[13]|\b40[13]\b/i.test(why))
    return new GitSiteRefusal(409, 'key_refused', `GitLab refused the site's deploy token for ${g.repoPath}. It was probably revoked or has expired in GitLab. Disconnect the site from GitLab and connect it again to make a new one.`)
  if (/not found|does not appear to be a git repository|returned error: 404|\b404\b/i.test(why))
    return new GitSiteRefusal(409, 'repo_unreachable', `The site's container reached ${host}, but there is no repository ${g.repoPath} there any more.`)
  if (/resolve host|Failed to connect|Connection refused|timed out|No route to host|Network is unreachable|SSL|certificate|TLS/i.test(why) || !why)
    return new GitSiteRefusal(503, 'repo_unreachable', `The site's container could not reach the repository at ${host}${why ? ` (${why.trim().slice(0, 160)})` : ''}. The site is still served; pushes will not publish until it can.`)
  return new GitSiteRefusal(502, 'repo_unreachable', `The site's container could not read ${g.repoPath}: ${why.trim().slice(0, 200)}`)
}

const isNotFound = (e: unknown) => /HTTP 404/.test(String((e as any)?.message ?? e))

export class StaticGit {
  constructor(private d: StaticGitDeps) {}

  private async site(id: string, needGit: boolean | null): Promise<SiteRecord> {
    const s = await this.d.load(id)
    if (!s) throw new GitSiteRefusal(404, 'no_site', 'No such site')
    if (!STATIC_KINDS.has(s.recipeId)) throw new GitSiteRefusal(400, 'not_static', 'Only a static site can be served from GitLab.')
    if (needGit === true && !s.git) throw new GitSiteRefusal(409, 'not_git', 'This site is not served from GitLab yet.')
    if (needGit === false && s.git) throw new GitSiteRefusal(409, 'already_git', 'This site is already served from GitLab.')
    return s
  }
  private async connection() {
    const c = await this.d.gitlab()
    if (!c) throw new GitSiteRefusal(409, 'not_connected', 'GitLab is not connected yet. Add its address and a token in the GitLab plug-in\'s settings.')
    return c
  }
  private async conn() { return (await this.connection()).client }
  private cloneAddress(conn: { url?: string }, path: string): string {
    if (this.d.cloneUrl) return this.d.cloneUrl(conn.url ?? '', path)
    if (!conn.url) throw new GitSiteRefusal(502, 'no_gitlab_address', 'The GitLab plug-in has no saved address to clone from.')
    return repoCloneUrl(conn.url, path)
  }
  /** A deploy token on the project: read_repository only, unless the first push needs write. */
  private async makeToken(c: GitlabClient, projectId: number, username: string, name: string, write: boolean): Promise<{ id: number; username: string; token: string }> {
    const scopes = write ? ['read_repository', 'write_repository'] : ['read_repository']
    const t = await c.post(`/api/v4/projects/${projectId}/deploy_tokens`, { name: name.slice(0, 100), username, scopes }).catch(e => { throw glError(e) })
    const id = Number(t?.id), token = String(t?.token ?? '')
    if (!id || !token) throw new GitSiteRefusal(502, 'no_token', 'GitLab did not return a read-only access token for the project.')
    const user = String(t?.username ?? username)
    if (!/^[A-Za-z0-9._-]{1,100}$/.test(user) || /[\s'"]/.test(token)) throw new GitSiteRefusal(502, 'no_token', 'GitLab returned an access token this feature cannot use.')
    return { id, username: user, token }
  }
  /** Run a site-deploy command in the container and read what it reported; a container that cannot be reached is a failed deploy, not an exception. */
  private async reading(site: SiteRecord, script: string): Promise<Reading> {
    try { const r = await this.d.run(site, script, buildOf(site) ? BUILD_TIMEOUT_MS : undefined); return readOutput(r.code, r.output) }
    catch (e: any) { return { ok: false, error: `The site's container could not be reached: ${String(e?.message ?? e).slice(0, 150)}`, releases: [] } }
  }
  private async mutate(id: string, f: (g: GitSite) => void): Promise<SiteRecord> {
    const s = (await this.d.load(id))!
    if (s.git) { f(s.git); await this.d.save(s) }
    return s
  }

  /** The projects the saved token can see, matching a search; the list the wizard offers. */
  async projects(q: string): Promise<Array<{ id: number; path: string; defaultBranch: string | null }>> {
    const c = await this.conn()
    const term = q.trim().slice(0, 80)
    const raw = await c.get(`/api/v4/projects?membership=true&simple=true&per_page=30&order_by=last_activity_at${term ? `&search=${encodeURIComponent(term)}` : ''}`).catch(e => { throw glError(e) })
    return (Array.isArray(raw) ? raw : []).filter((p: any) => Number.isInteger(p?.id)).map((p: any) => ({ id: p.id, path: String(p.path_with_namespace ?? p.name ?? p.id), defaultBranch: p.default_branch ?? null }))
  }

  /** Serve the site from a project: key, container, first deploy, then the webhook (or polling). Old content serves until the first deploy succeeds. */
  async connect(siteId: string, o: { projectId?: unknown; branch?: unknown; dir?: unknown; webRoot?: unknown }, who: string): Promise<SiteRecord> {
    const site = await this.site(siteId, false)
    const projectId = Number(o.projectId)
    if (!Number.isInteger(projectId) || projectId < 1) throw new GitSiteRefusal(400, 'bad_project', 'Choose a GitLab project.')
    const branch = cleanBranch(o.branch), dir = cleanDir(o.dir), webRoot = cleanWebRoot(o.webRoot)
    const conn = await this.connection()
    const c = conn.client
    const project = await c.get(`/api/v4/projects/${projectId}`).catch(e => { throw glError(e) })
    const path = String(project?.path_with_namespace ?? '')
    const sshUrl = this.cloneAddress(conn, path)
    const tok = await this.makeToken(c, projectId, `hyperprox-site-${site.id}`, `HyperProx site ${site.name}`, false)
    const tokenId = tok.id
    const secret = hex()
    const undo = async () => { await c.del(`/api/v4/projects/${projectId}/deploy_tokens/${tokenId}`).catch(() => {}); await this.d.vaultClear(site.id).catch(() => {}) }
    try { await this.d.vaultSet(site.id, { deploy_token: tok.token, webhook_secret: secret }) } catch (e) { await undo(); throw e }
    let first: Reading
    try {
      const inst = await this.d.run(site, installScript({ url: sshUrl, branch, dir, webRoot, user: tok.username, token: tok.token, build: buildOf(site) }))
      if (inst.code !== 0) throw new GitSiteRefusal(502, 'install_failed', `The container could not be set up: ${inst.output.trim().split('\n').slice(-2).join(' ').slice(0, 200)}`)
      first = await this.reading(site, 'set -e\n/usr/local/bin/site-deploy deploy')
    } catch (e) { await undo(); throw e }
    if (!first.ok) { await undo(); throw new GitSiteRefusal(502, 'first_pull_failed', first.error ?? 'The first pull failed.') }
    site.git = { repoPath: path, projectId, sshUrl, branch, dir, webRoot, keyId: null, tokenId, hookId: null, mode: 'polling', modeReason: 'Not checked yet.',
      lastCommit: first.commit, lastDeployedAt: first.at, lastError: null, lastGoodAt: first.at, releases: first.releases }
    site.git.plainHttp = await this.plainHttp(site.git.sshUrl, false)
    await this.d.save(site)
    await this.d.audit('site.git.connect', `site:${site.id}`, { by: who, project: path, branch, dir: dir || '/', ...(site.git.plainHttp ? { plainHttp: true } : {}) })
    await this.checkMode(site.id)
    return (await this.d.load(site.id))!
  }

  private async localAddress(base: string | undefined): Promise<boolean> { return !!base && await this.d.isPrivate(base).catch(() => false) }

  /** Whether a secret travels over plain http, and the https address to offer when GitLab answers on it. Undefined: all https.
   *  Without a webhook nothing is sent to HyperProx, so its own address does not count. */
  private async plainHttp(cloneUrl: string, hook: boolean): Promise<GitSite['plainHttp']> {
    const p = plainHttpOf(cloneUrl, hook ? this.d.publicUrl() : undefined)
    if (!p.clone && !p.webhook) return undefined
    let httpsUrl: string | null = null
    if (p.clone && this.d.httpsAnswers) {
      const origin = (() => { try { return new URL(httpsOf(cloneUrl)).origin } catch { return '' } })()
      if (origin && await this.d.httpsAnswers(origin).catch(() => false)) httpsUrl = origin
    }
    return { ...p, httpsUrl }
  }

  /**
   * Re-check (verify): the project, the branch, the site's own deploy token (from the container, the way a pull reads it)
   * and the webhook, each refused with its real reason. Then, as always, the webhook is re-tested and the timer set to match.
   */
  async checkMode(siteId: string, verify = false): Promise<SiteRecord> {
    const site = await this.site(siteId, true)
    const g = site.git!
    const c = await this.conn()
    if (verify) await this.verifyLink(site, c)
    const base = this.d.publicUrl()
    const local = await this.localAddress(base)
    let mode: GitSite['mode'] = 'polling', reason = '', hint: string | undefined
    if (!base) { reason = `${LOCAL_HOOK_NOTE} HyperProx has no public address saved, so GitLab has nowhere to send a push.`; hint = 'Save a public address for HyperProx in Settings, then use Re-check.' }
    // Known before asking: GitLab refuses a local address unless its admin allowed them. Re-check asks anyway, in case they did.
    else if (local && !verify && !g.hookId) { reason = LOCAL_HOOK_NOTE; hint = LOCAL_HOOK_HINT }
    else {
      try {
        const v = await this.d.vaultGet(site.id)
        const url = `${base}/api/sites/${encodeURIComponent(site.id)}/git/hook`
        if (!g.hookId) {
          const h = await c.post(`/api/v4/projects/${g.projectId}/hooks`, { url, token: v.webhook_secret, push_events: true, push_events_branch_filter: g.branch, enable_ssl_verification: true })
          g.hookId = Number(h?.id) || null
        }
        const since = this.d.now()
        if (g.hookId) await c.post(`/api/v4/projects/${g.projectId}/hooks/${g.hookId}/test/push_events`, null).catch(() => {})
        if (g.hookId && await this.d.hookArrived(site.id, since)) mode = 'webhook'
        else reason = 'GitLab could not deliver a push to HyperProx\'s public address.'
      } catch (e) { reason = hookFailure(e, local); if (hookBlockedLocally(e, local)) hint = LOCAL_HOOK_HINT }
    }
    g.mode = mode; g.modeReason = mode === 'webhook' ? 'GitLab tells HyperProx on every push.' : hint ? reason : `${reason} Checking every 5 minutes instead.`
    g.modeHint = hint
    g.plainHttp = await this.plainHttp(g.sshUrl, !!g.hookId)
    // Reinstall the container's deploy script first, so a site connected by an older release gets the current timer and service units.
    const t = await this.d.run(site, `set -e\n${siteDeployInstall()}\n/usr/local/bin/site-deploy timer ${mode === 'webhook' ? 'off' : 'on'}\n/usr/local/bin/site-deploy status`).catch(e => ({ code: 1, output: String(e?.message ?? e) }))
    const timerFailed = t.code !== 0
    if (!timerFailed) applyStatus(g, t.output)
    if (timerFailed) g.modeReason += ' (The container timer could not be changed.)'
    await this.d.save(site)
    // Polling is the only thing that publishes a push, so a timer that is not running is an error, not a footnote.
    if (timerFailed && mode === 'polling') {
      const why = (t.output.split('\n').find(l => l.startsWith('HPX_ERROR '))?.slice(10) ?? t.output.trim().split('\n').slice(-1)[0] ?? '').slice(0, 200)
      throw new GitSiteRefusal(502, 'timer_failed', `Pushes will not publish yet: the container's automatic check is not running${why ? ` (${why})` : ''}. The site is still served. Use re-check to repair it.`)
    }
    return site
  }

  /** The checks behind re-check, in the order a fault would show: GitLab, the project, the branch, the site's token, the webhook. */
  private async verifyLink(site: SiteRecord, c: GitlabClient): Promise<void> {
    const g = site.git!
    const host = (() => { try { return new URL(g.sshUrl).host } catch { return 'GitLab' } })()
    await c.get(`/api/v4/projects/${g.projectId}`).catch(e => {
      const m = String(e?.message ?? e)
      if (isNotFound(e)) throw new GitSiteRefusal(404, 'repo_unreachable', `GitLab has no project ${g.repoPath} any more, or the saved GitLab token can no longer see it.`)
      if (unavailable(e, m)) throw new GitSiteRefusal(503, 'repo_unreachable', `GitLab at ${host} could not be reached, so nothing was checked. The site is still served. Try again when GitLab is up.`)
      throw glError(e)
    })
    await c.get(`/api/v4/projects/${g.projectId}/repository/branches/${encodeURIComponent(g.branch)}`).catch(e => {
      if (isNotFound(e)) throw new GitSiteRefusal(409, 'branch_missing', `The branch ${g.branch} is not in ${g.repoPath} any more, so there is nothing to publish. Push the branch again, or connect the site to another branch.`)
      throw glError(e)
    })
    // The site's own token, read the way a pull reads it. The script is reinstalled first, so an older container has `check`.
    const r = await this.d.run(site, `set -e\n${siteDeployInstall()}\n/usr/local/bin/site-deploy check`).catch(e => ({ code: null, output: `HPX_UNREACHABLE ${String(e?.message ?? e)}` }))
    if (r.output.startsWith('HPX_UNREACHABLE') || (r.code !== 0 && !/^HPX_CHECK_/m.test(r.output)))
      throw new GitSiteRefusal(502, 'container_unreachable', `The site's container could not be reached to test its access to GitLab: ${r.output.replace(/^HPX_UNREACHABLE /, '').trim().split('\n').slice(-1)[0].slice(0, 160)}`)
    const bad = checkFailure(r.output, g)
    if (bad) throw bad
    // A webhook HyperProx added and someone removed in GitLab: add it again (below); say so plainly when that fails.
    if (g.hookId) {
      const gone = await c.get(`/api/v4/projects/${g.projectId}/hooks/${g.hookId}`).then(() => false, e => { if (isNotFound(e)) return true; throw glError(e) })
      if (gone) {
        const was = g.hookId
        g.hookId = null; await this.d.save(site)
        const base = this.d.publicUrl()
        if (base) {
          const v = await this.d.vaultGet(site.id)
          try {
            const h = await c.post(`/api/v4/projects/${g.projectId}/hooks`, { url: `${base}/api/sites/${encodeURIComponent(site.id)}/git/hook`, token: v.webhook_secret, push_events: true, push_events_branch_filter: g.branch, enable_ssl_verification: true })
            g.hookId = Number(h?.id) || null; await this.d.save(site)
            await this.d.audit('site.git.hook.readded', `site:${site.id}`, { project: g.repoPath, was, now: g.hookId })
          } catch (e) {
            throw new GitSiteRefusal(409, 'webhook_missing', `The webhook HyperProx added to ${g.repoPath} was removed in GitLab, and adding it again failed: ${hookBlockedLocally(e, await this.localAddress(base)) ? 'GitLab blocks webhooks to local addresses.' : hookFailure(e)} Pushes are picked up every 5 minutes until it is back.`)
          }
        }
      }
    }
  }

  /**
   * Revoke what HyperProx made in GitLab for this site: the deploy token (or older SSH key) and the webhook. Each is read
   * back by its delete: 404 is already gone. Whatever is gone is forgotten at once, so a retry only does what is left.
   */
  async revoke(site: SiteRecord, who: string, why: 'unlink' | 'delete'): Promise<{ ok: boolean; removed: string[]; failed: string[]; words: string }> {
    const g = site.git
    if (!g) return { ok: true, removed: [], failed: [], words: 'Nothing was linked to GitLab.' }
    const items: Array<{ label: string; field: 'keyId' | 'tokenId' | 'hookId'; path: string }> = []
    if (g.keyId) items.push({ label: 'the deploy key', field: 'keyId', path: `deploy_keys/${g.keyId}` })
    if (g.tokenId) items.push({ label: 'the deploy token', field: 'tokenId', path: `deploy_tokens/${g.tokenId}` })
    if (g.hookId) items.push({ label: 'the webhook', field: 'hookId', path: `hooks/${g.hookId}` })
    const removed: string[] = [], failed: string[] = [], reasons: string[] = []
    const conn = items.length ? await this.d.gitlab().catch(() => null) : null
    // Only ever revoke on the GitLab the site was linked to: a plug-in since pointed at another server could hold a project
    // with the same number, and deleting its token or hook there would break someone else's work.
    if (conn) {
      const hostOf = (u: string | undefined) => { try { return u ? new URL(/^https?:\/\//i.test(u) ? u : `https://${u}`).host.toLowerCase() : '' } catch { return '' } }
      const now = hostOf((() => { try { return this.cloneAddress(conn, g.repoPath) } catch { return conn.url } })()), linked = hostOf(g.sshUrl)
      if (!now || !linked || now !== linked) {
        const words = `HyperProx did not revoke anything: this site was linked to GitLab at ${linked || 'an unknown address'}, but the GitLab plug-in now points at ${now || 'no saved address'}. Point the plug-in back at ${linked || 'the GitLab the site came from'}, then use Retry.`
        g.revokeFailed = words
        if (await this.d.load(site.id)) await this.d.save(site)
        await this.d.audit('site.git.revoke', `site:${site.id}`, { by: who, why, project: g.repoPath, ok: false, removed: [], failed: items.map(i => i.label), error: 'host_mismatch', linked, now })
        return { ok: false, removed: [], failed: items.map(i => i.label), words }
      }
    }
    for (const it of items) {
      if (!conn) { failed.push(it.label); continue }
      try { await conn.client.del(`/api/v4/projects/${g.projectId}/${it.path}`); removed.push(it.label); g[it.field] = null }
      catch (e) {
        if (isNotFound(e)) { removed.push(`${it.label} (already gone)`); g[it.field] = null; continue }
        failed.push(it.label); reasons.push(glError(e).message)
      }
    }
    if (!conn && items.length) reasons.push('GitLab is not connected in the GitLab plug-in\'s settings, so HyperProx cannot reach it.')
    g.revokeFailed = failed.length ? `HyperProx could not remove ${failed.join(' and ')} from ${g.repoPath} in GitLab. ${[...new Set(reasons)].join(' ')}`.trim() : null
    if (await this.d.load(site.id)) await this.d.save(site)
    // Deleting the site: its GitLab secrets in the vault go once nothing in GitLab can use them.
    if (why === 'delete' && !failed.length) await this.d.vaultClear(site.id).catch(() => {})
    await this.d.audit('site.git.revoke', `site:${site.id}`, { by: who, why, project: g.repoPath, ok: !failed.length, removed, failed, ...(reasons.length ? { error: reasons.join(' ').slice(0, 300) } : {}) })
    return { ok: !failed.length, removed, failed, words: failed.length ? g.revokeFailed! : removed.length ? `Removed ${removed.join(' and ')} from ${g.repoPath} in GitLab.` : 'Nothing was left in GitLab to remove.' }
  }

  /** Stop serving from GitLab. Refused, with the site left linked, while anything HyperProx made there cannot be revoked. */
  async disconnect(siteId: string, who: string): Promise<SiteRecord> {
    const site = await this.site(siteId, true)
    const r = await this.unlink(site, true, who)
    if (!r.ok) {
      await this.d.audit('site.git.unlink', `site:${site.id}`, { by: who, ok: false, failed: r.failed })
      throw new GitSiteRefusal(502, 'revoke_failed', `${r.words} The site is still linked, so nothing is left behind unnoticed. Use Retry when GitLab is reachable.`)
    }
    await this.d.audit('site.git.unlink', `site:${site.id}`, { by: who, ok: true, removed: r.removed })
    return (await this.d.load(site.id)) ?? site
  }

  /** Clone over https instead of plain http, when GitLab answers on it. The site's token is tested on the new address first. */
  async useHttps(siteId: string, who: string): Promise<SiteRecord> {
    const site = await this.site(siteId, true)
    const g = site.git!
    if (!/^http:\/\//i.test(g.sshUrl)) throw new GitSiteRefusal(409, 'already_https', 'This site already pulls from GitLab over https.')
    const to = httpsOf(g.sshUrl)
    const origin = new URL(to).origin
    if (!this.d.httpsAnswers || !(await this.d.httpsAnswers(origin).catch(() => false))) throw new GitSiteRefusal(409, 'no_https', `GitLab does not answer on ${origin} with a valid certificate, so the site stays on http.`)
    const r = await this.d.run(site, `set -e\n${siteDeployInstall()}\n/usr/local/bin/site-deploy url ${shq(to)}\n/usr/local/bin/site-deploy check`).catch(e => ({ code: 1, output: String(e?.message ?? e) }))
    const bad = r.code === 0 ? checkFailure(r.output, { ...g, sshUrl: to }) : new GitSiteRefusal(502, 'container_unreachable', `The site's container could not be changed: ${r.output.trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? ''}`)
    if (bad) {
      await this.d.run(site, `/usr/local/bin/site-deploy url ${shq(g.sshUrl)}`).catch(() => {})
      await this.d.audit('site.git.https', `site:${site.id}`, { by: who, ok: false, error: bad.message.slice(0, 200) })
      throw new GitSiteRefusal(bad.status, bad.code, `${bad.message} The site stays on http.`)
    }
    g.sshUrl = to
    g.plainHttp = await this.plainHttp(to, !!g.hookId)
    await this.d.save(site)
    await this.d.audit('site.git.https', `site:${site.id}`, { by: who, ok: true, to: origin })
    return site
  }

  /** Pull the branch and switch the site. A failed pull keeps the old site and records why. */
  async deploy(siteId: string, why: 'manual' | 'webhook' | 'poll', who: string): Promise<Reading> {
    const site = await this.site(siteId, true)
    const r = await this.reading(site, `set -e\n/usr/local/bin/site-deploy ${why === 'poll' ? 'poll' : 'deploy'}`)
    await this.mutate(siteId, g => {
      if (r.ok && !r.unchanged) { g.lastCommit = r.commit; g.lastDeployedAt = r.at; g.releases = r.releases }
      if (r.ok) { g.lastError = null; g.failCount = undefined; g.lastGoodAt = this.d.now() }
      else if (!r.busy) { g.lastError = r.error ?? 'The pull failed.'; g.failCount = r.fails }
    })
    await this.d.audit('site.git.deploy', `site:${site.id}`, { by: who, trigger: why, ok: r.ok, commit: r.commit, ...(r.ok ? {} : { error: r.error }) })
    return r
  }

  async rollback(siteId: string, who: string): Promise<Reading> {
    const site = await this.site(siteId, true)
    const r = await this.reading(site, 'set -e\n/usr/local/bin/site-deploy rollback')
    if (r.ok) await this.mutate(siteId, g => { g.lastCommit = r.commit; g.lastDeployedAt = r.at; g.lastError = null; g.failCount = undefined; g.releases = r.releases })
    await this.d.audit('site.git.rollback', `site:${site.id}`, { by: who, ok: r.ok, commit: r.commit, ...(r.ok ? {} : { error: r.error }) })
    return r
  }

  /** What the container is serving now (timer-driven polls change it without HyperProx being asked). */
  async refresh(siteId: string): Promise<SiteRecord> {
    const site = await this.site(siteId, true)
    // The script goes in first: a container set up by an older release then keeps its last error only while it is current.
    const r = await this.d.run(site, `set -e\n${siteDeployInstall()}\n/usr/local/bin/site-deploy status`).catch(() => null)
    if (!r || r.code !== 0) return site
    return this.mutate(siteId, g => applyStatus(g, r.output))
  }

  /** GitLab's push webhook. Returns what to answer; the deploy runs after the answer. */
  async hook(siteId: string, token: unknown, event: unknown, body: any): Promise<{ status: number; body: Record<string, unknown> }> {
    const site = await this.d.load(siteId)
    // A locked or unreadable vault answers like a wrong secret, so the reply says nothing about the site or the vault.
    const v = site?.git ? await this.d.vaultGet(siteId).catch(() => ({} as { webhook_secret?: string })) : {}
    // One answer for an unknown site and a wrong secret, so the route does not say which sites exist.
    if (!site?.git || !secretMatches(token, v.webhook_secret)) return { status: 401, body: { success: false, error: 'Not accepted.' } }
    await this.mutate(siteId, g => { g.lastHookAt = this.d.now() })
    if (event !== 'Push Hook' && event !== 'System Hook') return { status: 200, body: { success: true, ignored: 'not a push' } }
    if (body?.ref !== `refs/heads/${site.git.branch}`) return { status: 200, body: { success: true, ignored: 'another branch' } }
    this.d.spawn(this.deploy(siteId, 'webhook', 'GitLab webhook').catch(() => {}))
    return { status: 202, body: { success: true, accepted: true } }
  }

  /**
   * Stop serving from git: the key or token and the hook are revoked in GitLab first. Only when that worked are the
   * secrets cleared from the vault, the old folder put back and the link forgotten; otherwise the site stays linked and
   * says what is left (revokeFailed), so nothing is orphaned without a word.
   */
  private async unlink(site: SiteRecord, restore: boolean, who: string): Promise<{ ok: boolean; removed: string[]; failed: string[]; words: string }> {
    const r = await this.revoke(site, who, 'unlink')
    if (!r.ok) return r
    if (restore) await this.d.run(site, `/usr/local/bin/site-deploy revert`).catch(() => null)
    await this.d.vaultClear(site.id).catch(() => {})
    delete site.git
    await this.d.save(site)
    return r
  }

  /** Move a site's current folder into a new private GitLab project and serve it from there, proving the served files are identical. */
  async adopt(siteId: string, o: { name?: unknown; visibility?: unknown; webRoot?: unknown }, who: string): Promise<{ site: SiteRecord; hash: string; projectPath: string }> {
    const site = await this.site(siteId, false)
    const name = typeof o.name === 'string' ? o.name.trim() : ''
    if (!/^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/.test(name)) throw new GitSiteRefusal(400, 'bad_name', 'Give the project a name of letters, numbers, spaces, dots, dashes or underscores.')
    const visibility = o.visibility === 'internal' || o.visibility === 'public' ? o.visibility : 'private'
    const webRoot = cleanWebRoot(o.webRoot)
    const conn = await this.connection()
    const c = conn.client
    const source = SOURCE_DIRS[site.recipeId]
    // Hash the folder as it is now, and install site-deploy to do it (the same tool hashes it afterwards). A site with a build
    // has source to move, not a folder to compare: it is judged by its pages (the same count before and after).
    const pre = await this.d.run(site, source
      ? `set -e\n${siteDeployInstall()}\n[ -f ${shq(source)}/package.json ] || { echo "HPX_ERROR The site's source is not at ${source}, so nothing was changed."; exit 1; }\n[ -d ${shq(webRoot)} ] && [ ! -L ${shq(webRoot)} ] || { echo "HPX_ERROR ${webRoot} is not a plain folder on this site."; exit 1; }\necho "HPX_HASH $(/usr/local/bin/site-deploy hash ${shq(webRoot)})"\necho "HPX_PAGES $(find ${shq(webRoot)} -name '*.html' ! -name 404.html ! -path '*/pagefind/*' | wc -l)"`
      : `set -e\n${siteDeployInstall()}\n[ -d ${shq(webRoot)} ] && [ ! -L ${shq(webRoot)} ] || { echo "HPX_ERROR ${webRoot} is not a plain folder on this site."; exit 1; }\n[ -z "$(find ${shq(webRoot)} -type l | head -1)" ] || { echo "HPX_ERROR This folder contains symlinks, which a Git-served site does not keep, so nothing was changed."; exit 1; }\necho "HPX_HASH $(/usr/local/bin/site-deploy hash ${shq(webRoot)})"`)
    const before = pre.output.match(/HPX_HASH ([0-9a-f]{64})/)?.[1]
    const pagesBefore = Number(pre.output.match(/HPX_PAGES (\d+)/)?.[1] ?? 0)
    if (pre.code !== 0 || !before) throw new GitSiteRefusal(409, 'cannot_read', readOutput(pre.code, pre.output).error ?? 'The site\'s files could not be read.')
    const slug = name.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'site'
    const project = await c.post('/api/v4/projects', { name, path: slug, visibility, initialize_with_readme: false }).catch(e => { throw glError(e, true) })
    const projectId = Number(project?.id)
    if (!projectId || !project?.path_with_namespace) throw new GitSiteRefusal(502, 'no_project', 'GitLab did not return the new project.')
    const sshUrl = this.cloneAddress(conn, String(project.path_with_namespace))
    // The project above was made by this call and is empty until the push lands: if the push cannot happen, it is removed
    // again, so a retry with the same name is not blocked by a leftover.
    const dropNewProject = () => c.del(`/api/v4/projects/${projectId}`).catch(() => {})
    // A write token, for the first push only: made now, gone before this returns.
    const tmp = await this.makeToken(c, projectId, `hyperprox-first-push-${site.id}`, 'HyperProx first push (temporary)', true).catch(async e => { await dropNewProject(); throw e })
    // What goes into the first commit: a static site's served folder, or a built site's source without what the build makes.
    const copy = source
      ? `mkdir "$W/repo"; tar -C ${shq(source)} --exclude=./node_modules --exclude=./dist --exclude=./.astro --exclude=./.git -cf - . | tar -C "$W/repo" -xf -`
      : `mkdir "$W/repo"; cp -a ${shq(webRoot)}/. "$W/repo/"`
    let pushed: { code: number | null; output: string }
    try {
      pushed = await this.d.run(site, `set -e
umask 077
W=$(mktemp -d); trap 'rm -rf "$W"' EXIT
cat > "$W/tok" <<'HPXKEY'
${tmp.token}
HPXKEY
cat > "$W/ask" <<'HPXASK'
#!/bin/sh
case "$1" in Username*) printf '%s' '${tmp.username}' ;; *) cat "$(dirname "$0")/tok" ;; esac
HPXASK
chmod 600 "$W/tok"; chmod 700 "$W/ask"
${copy}
cd "$W/repo"; git init -q -b main
git -c user.name=HyperProx -c user.email=hyperprox@localhost add -Af
git -c user.name=HyperProx -c user.email=hyperprox@localhost commit -q -m "${source ? 'Initial site source' : 'Initial site files'}, moved in by HyperProx"
GIT_TERMINAL_PROMPT=0 GIT_ASKPASS="$W/ask" git push -q ${shq(sshUrl)} HEAD:refs/heads/main
echo HPX_PUSHED`)
    } catch (e) {
      await c.del(`/api/v4/projects/${projectId}/deploy_tokens/${tmp.id}`).catch(() => {})
      await dropNewProject()
      throw e
    }
    await c.del(`/api/v4/projects/${projectId}/deploy_tokens/${tmp.id}`).catch(() => {})
    if (pushed.code !== 0 || !pushed.output.includes('HPX_PUSHED')) await dropNewProject()
    if (pushed.code !== 0 || !pushed.output.includes('HPX_PUSHED')) throw new GitSiteRefusal(502, 'push_failed', `The first push to GitLab failed, and the site was not changed: ${pushed.output.trim().split('\n').slice(-2).join(' ').slice(0, 200)}`)
    const connected = await this.connect(siteId, { projectId, branch: 'main', dir: '', webRoot }, who)
    const post = await this.d.run(connected, source
      ? `/usr/local/bin/site-deploy hash ${shq(webRoot)} >/dev/null && echo "HPX_PAGES $(find -L ${shq(webRoot)} -name '*.html' ! -name 404.html ! -path '*/pagefind/*' | wc -l)"`
      : `/usr/local/bin/site-deploy hash ${shq(webRoot)}`)
    const after = source ? String(Number(post.output.match(/HPX_PAGES (\d+)/)?.[1] ?? -1)) : post.output.trim().match(/[0-9a-f]{64}$/)?.[0]
    const same = source ? post.code === 0 && Number(after) === pagesBefore && pagesBefore > 0 : post.code === 0 && after === before
    if (!same) {
      const un = await this.unlink(connected, true, who)
      await this.d.audit('site.git.adopt', `site:${site.id}`, { by: who, ok: false, reverted: un.ok, before: source ? pagesBefore : before, after: after ?? null })
      if (!un.ok) throw new GitSiteRefusal(409, 'hash_mismatch', `The files served from GitLab did not match the old site, and undoing the link failed: ${un.words} The site is still linked to GitLab; use Retry on its card.`)
      throw new GitSiteRefusal(409, 'hash_mismatch', source
        ? 'The site built from GitLab did not have the same pages as the old one, so the old site is back and unchanged. The new GitLab project was left in place.'
        : 'The files served from GitLab were not identical to the old folder, so the old folder is back and the site is unchanged. The new GitLab project was left in place.')
    }
    await this.d.audit('site.git.adopt', `site:${site.id}`, { by: who, ok: true, project: connected.git!.repoPath, hash: before, ...(source ? { pages: pagesBefore } : {}) })
    return { site: connected, hash: before, projectPath: connected.git!.repoPath }
  }
}
