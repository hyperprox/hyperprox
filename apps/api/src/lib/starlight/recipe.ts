// =============================================================================
//  HyperProx — the Docs site (Starlight) recipe: its options, nginx and install script
//
//  A documentation site made with Starlight (Astro): Markdown pages, a sidebar, a visual home page of tiles, and search that
//  runs in the visitor's browser from an index built with the site (Pagefind, which is Starlight's own search). The
//  container builds the site itself, so nothing is needed on the machine that runs HyperProx.
//
//  Four rules shape it:
//
//  Every version is pinned (lib/starlight/versions.ts): Node and its checksum, Astro, Starlight, Pagefind and the fonts.
//  The project is made from an exact package.json and its lock file is kept, so a rebuild is the same build.
//
//  Nothing is fetched when a visitor opens the site. The fonts are npm packages copied into the build, search is a file
//  of the site's own, and the install checks the finished pages for any script, style or font from another address.
//
//  A failed build never replaces a working site. A site that is not in GitLab publishes a build only when it worked;
//  one that is in GitLab goes through lib/static-git.ts, whose deploy builds in the container and keeps serving the
//  last release when the build fails.
//
//  The install script makes the project and puts the tools in place (lib/starlight/tools.ts). The slow, checked parts
//  (npm, the first build, the search index, nginx) are the setup steps in lib/starlight/setup.ts, each read back.
// =============================================================================

import type { RecipeOption } from '../catalogue'
import { LOG_FORMAT_LINE } from '../site-metrics/log-format'
import { siteDeployInstall } from '../static-git'
import { NODE_VERSION, NODE_SHA256, ASTRO_VERSION, STARLIGHT_VERSION, PAGEFIND_VERSION } from './versions'
import { DOCS_ROOT, RELEASE_FILE, SHOTS_MANIFEST, constantScaffoldFiles, placeholderPng } from './scaffold'
import { toolsInstallScript, BUILD_USER, BUILD_USER_SH } from './tools'

export const STARLIGHT_RECIPE_ID = 'starlight-docs'

export const STARLIGHT_OPTIONS: RecipeOption[] = [
  { key: 'DOCS_TITLE', label: 'Site title', kind: 'text', required: true, default: 'Docs', maxLength: 80, hint: 'Shown at the top of every page and in the browser tab.' },
  { key: 'DOCS_DESCRIPTION', label: 'Description (optional)', kind: 'text', maxLength: 200, placeholder: 'Guides for our product',
    hint: 'One line that search engines and link previews show.' },
  { key: 'DOCS_THEME', label: 'Look', kind: 'text', default: 'hyperprox', maxLength: 20,
    choices: [{ value: 'hyperprox', label: 'HyperProx: navy and teal, with its own fonts' }, { value: 'neutral', label: 'Neutral: Starlight\'s plain look' }],
    hint: 'Either way the fonts are part of the site; nothing is loaded from another address.' },
  { key: 'DOCS_GIT', label: 'Keep the source in GitLab and publish on every push', kind: 'boolean', default: '0',
    hint: 'HyperProx makes a private GitLab project from the starter files, and the site rebuilds on every push. Needs GitLab connected. You can also do this later from the site\'s card.' },
  { key: 'DOCS_GIT_NAME', label: 'GitLab project name', kind: 'text', default: 'docs', maxLength: 60, showWhen: { key: 'DOCS_GIT', value: '1' } },
]

/** What adopt (lib/static-git.ts) accepts as a project name. */
export const PROJECT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{0,59}$/

/** Checks across the options, after each passed its own kind. */
export function checkStarlightOptions(v: Record<string, string>): string[] {
  const out: string[] = []
  if (v.DOCS_TITLE && /[<>]/.test(v.DOCS_TITLE)) out.push('Site title: no < or >.')
  if (v.DOCS_DESCRIPTION && /[<>]/.test(v.DOCS_DESCRIPTION)) out.push('Description: no < or >.')
  if (v.DOCS_GIT === '1' && !PROJECT_NAME_RE.test(v.DOCS_GIT_NAME ?? '')) out.push('GitLab project name: letters, numbers, spaces, dots, dashes or underscores, starting with a letter or number.')
  return out
}

export const gitWanted = (v: Record<string, string>) => v.DOCS_GIT === '1'

const HEADERS = String.raw`add_header X-Content-Type-Options "nosniff" always;
add_header X-Frame-Options "SAMEORIGIN" always;
add_header Referrer-Policy "strict-origin-when-cross-origin" always;
add_header Permissions-Policy "camera=(), microphone=(), geolocation=(), interest-cohort=()" always;
add_header Cross-Origin-Opener-Policy "same-origin" always;`

/**
 * The site's nginx. Pages are never cached (a new build shows at once); /_astro/ holds files whose names carry a hash of
 * their content, so those keep for a year; the search index is a set of files that change with each build.
 */
export const DOCS_NGINX = String.raw`server {
  listen 80 default_server;
  listen [::]:80 default_server;
  server_name _;
  root /var/www/site;
  index index.html;
  charset utf-8;
  server_tokens off;
  access_log /var/log/nginx/access.log hyperprox_metrics;
  include snippets/site-headers.conf;
  gzip on;
  gzip_vary on;
  gzip_proxied any;
  gzip_comp_level 5;
  gzip_min_length 256;
  gzip_types text/plain text/css text/xml text/javascript application/javascript application/json application/xml image/svg+xml;

  error_page 404 /404.html;
  location = /404.html { internal; add_header Cache-Control "no-cache"; include snippets/site-headers.conf; }
  location / {
    try_files $uri $uri/ =404;
    add_header Cache-Control "no-cache";
    include snippets/site-headers.conf;
  }
  # Files named by their own hash never change under that name.
  location /_astro/ {
    try_files $uri =404;
    add_header Cache-Control "public, max-age=31536000, immutable";
    include snippets/site-headers.conf;
    access_log off;
  }
  # Dot files are never served; .well-known is.
  location ~ /\.(?!well-known/) { return 404; }
}`

const HOLDING_PAGE = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Building</title></head><body style="font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem"><h1>This site is being built</h1><p>It will be here in a minute.</p></body></html>'

function scaffoldScript(): string {
  const tag = 'HPX_SCAFFOLD_EOF'
  const parts: string[] = [`D=${DOCS_ROOT}`, 'mkdir -p "$D"']
  for (const [path, body] of Object.entries(constantScaffoldFiles())) {
    if (body.includes(tag)) throw new Error(`The scaffold file ${path} holds the here-document marker.`)
    const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : ''
    parts.push(...(dir ? [`mkdir -p "$D/${dir}"`] : []), `cat > "$D/${path}" <<'${tag}'\n${body.endsWith('\n') ? body : body + '\n'}${tag}`)
  }
  parts.push('mkdir -p "$D/src/assets/shots"', `printf '%s' '${placeholderPng().toString('base64')}' | base64 -d > "$D/src/assets/shots/guides-first-guide-home.png"`)
  return parts.join('\n')
}

export const STARLIGHT_SCRIPT = String.raw`# The installer runs scripts under umask 077; nginx must be able to read what is written here.
umask 022
apt-get update -qq
apt-get install -y -qq nginx git rsync ca-certificates curl xz-utils openssh-client libatomic1

# Node.js ` + NODE_VERSION + String.raw` (an LTS line), checked against the SHA-256 nodejs.org publishes for it.
NV=` + NODE_VERSION + String.raw`
case "$(dpkg --print-architecture)" in
  amd64) NA=x64; NSUM=` + NODE_SHA256.x64 + String.raw` ;;
  arm64) NA=arm64; NSUM=` + NODE_SHA256.arm64 + String.raw` ;;
  *) echo "Node.js is installed here on amd64 and arm64 only." >&2; exit 1 ;;
esac
if ! [ -x /opt/node-v$NV/bin/node ]; then
  curl -fsSLo /tmp/node.tar.xz https://nodejs.org/dist/v$NV/node-v$NV-linux-$NA.tar.xz
  echo "$NSUM  /tmp/node.tar.xz" | sha256sum -c --quiet
  mkdir -p /opt/node-v$NV
  tar -xJf /tmp/node.tar.xz -C /opt/node-v$NV --strip-components=1 --no-same-owner
  rm -f /tmp/node.tar.xz
fi
for b in node npm npx; do ln -sfn /opt/node-v$NV/bin/$b /usr/local/bin/$b; done
export PATH=/usr/local/bin:$PATH
node --version

mkdir -p /etc/hyperprox /var/lib/site /var/www/site
chmod 755 /var/lib/site
# Nothing the build or the screenshot browser runs can read the deploy token: they run as their own account, and this folder is root's.
chmod 700 /etc/hyperprox

# The starter project: Starlight ` + STARLIGHT_VERSION + String.raw` on Astro ` + ASTRO_VERSION + String.raw`, search by Pagefind ` + PAGEFIND_VERSION + String.raw`.
if [ -f ` + DOCS_ROOT + String.raw`/package.json ]; then
  echo "This container already has a docs project at ` + DOCS_ROOT + String.raw`; it is kept as it is."
else
` + scaffoldScript() + String.raw`
fi
# What differs per site: the title, the look, and the release the starter screenshots were taken for.
DOCS_TITLE="$DOCS_TITLE" DOCS_DESCRIPTION="$DOCS_DESCRIPTION" DOCS_THEME="$DOCS_THEME" node -e '
const fs = require("fs"), e = process.env, d = "` + DOCS_ROOT + String.raw`/", now = new Date()
if (!fs.existsSync(d + "src/data/site.json")) {
  fs.mkdirSync(d + "src/data", { recursive: true })
  fs.writeFileSync(d + "src/data/site.json", JSON.stringify({ title: e.DOCS_TITLE || "Docs", description: e.DOCS_DESCRIPTION || "", theme: e.DOCS_THEME === "neutral" ? "neutral" : "hyperprox" }, null, 2) + "\n")
  fs.writeFileSync(d + "` + RELEASE_FILE + String.raw`", JSON.stringify({ version: "1.0.0", date: now.toISOString().slice(0, 10), base: "http://127.0.0.1", shotHosts: ["127.0.0.1"] }, null, 2) + "\n")
  fs.writeFileSync(d + "` + SHOTS_MANIFEST + String.raw`", JSON.stringify({ "guides-first-guide-home": { takenAt: now.toISOString(), release: "1.0.0" } }, null, 2) + "\n")
}'

# The tools: build, status, screenshots, and the deploy tool a GitLab-served site uses.
` + toolsInstallScript() + String.raw`
` + siteDeployInstall() + String.raw`

# The build and the browser run as this account, which owns the project and nothing else.
` + BUILD_USER_SH + String.raw`
install -d -o ` + BUILD_USER + String.raw` -g ` + BUILD_USER + String.raw` -m 700 /var/lib/` + BUILD_USER + String.raw`
chown -R -h ` + BUILD_USER + String.raw`: ` + DOCS_ROOT + String.raw`

# Until the first build there is a holding page, never nginx's own.
[ -n "$(ls -A /var/www/site)" ] || printf '%s\n' '` + HOLDING_PAGE + String.raw`' > /var/www/site/index.html

cat > /etc/nginx/conf.d/hyperprox-metrics-log.conf <<'NGINX'
# HyperProx site metrics: combined + $request_time + X-Forwarded-For.
` + LOG_FORMAT_LINE + String.raw`
NGINX
cat > /etc/nginx/snippets/site-headers.conf <<'NGINX'
` + HEADERS + String.raw`
NGINX
cat > /etc/nginx/sites-available/site <<'NGINX'
` + DOCS_NGINX + String.raw`
NGINX
ln -sf /etc/nginx/sites-available/site /etc/nginx/sites-enabled/site
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl enable nginx
systemctl reload-or-restart nginx
echo "The project is in ` + DOCS_ROOT + String.raw`; nginx serves /var/www/site on port 80 (a holding page until the first build)."`
