# Docs sites

The Catalogue's **Docs site (Starlight)** recipe makes a documentation website in its own container, from
**New website** on the Websites page. It is [Starlight](https://starlight.astro.build) (built on Astro): Markdown pages, a
sidebar, a home page of feature tiles, and a search box. It is public-facing like any other website, so it can have a
public address, a proxy host and a certificate from the same steps as a static site or WordPress.

**What the install does.** In an unprivileged Debian 13 container it installs nginx, git and Node.js (the current long-term
release, checked against the checksum nodejs.org publishes), writes a starter project to `/opt/docs/site`, installs its
packages from a lock file, builds it, checks the search index, and reads back the finished pages through nginx. Each of
those is a step on the progress page, and a step is done only when what it made has been read back. The exact versions of
Node.js, Astro, Starlight and Pagefind are pinned in the recipe's notes and in the project's `package.json`; an upgrade is a
changed version and a rebuild. Nothing is fetched when a visitor opens the site: the fonts are copied into the build, search
is a set of files of the site's own, and the install fails if a finished page asks for anything from another address.

**Options.** The site's title, a one-line description, the look (the HyperProx look, with Barlow Condensed headings, Barlow
text, IBM Plex Mono code, a navy page and a teal accent, or Starlight's plain look), and whether to keep the source in
GitLab.

**The starter.** A home page of feature tiles, and one example guide, `src/content/docs/guides/first-guide.mdx`, that uses
the **Steps** component with a screenshot in a step. Screenshots live in `src/assets/shots`.

## Keeping the source in GitLab

Choose it at install (GitLab must be connected in the GitLab plug-in), or later from the site's card on the Sites page. The
source becomes a private GitLab project, and the site is served from it like a [static site from GitLab](catalogue-wizard.md):
a read-only deploy key and a push webhook, with a poll every few minutes as the fallback.

Because the repository holds source, not finished pages, the container **builds** after each pull: it checks out the branch,
runs `npm ci` and `astro build` in the project folder, and serves the `dist` folder. The npm cache is kept under
`/var/lib/site`. Three things follow:
- A build that fails (a bad page header, a missing import) keeps the **old site serving**, records the last lines of the
  output as the reason, and shows it on the Docs page.
- Every attempt is recorded: when, how long, which commit, how many pages.
- A site that is not in GitLab builds `/opt/docs/site` the same way (`docs-build local`) and publishes only a good build.

## Screenshots, and what "stale" means

A page lists the screenshots HyperProx can take again, in its header (front matter), under `shots:`. A page with no
`shots:` is left alone. Example:

```yaml
---
title: Add a site
shots:
  - id: wizard
    url: https://docs.example.com/app/sites/new
    viewport: { width: 1280, height: 800 }
    wait: ".wizard-ready"
    selector: ".wizard"
---
```

This is the same `shots:` format the HyperProx guides use, so a guide site written for one works with the other. The
format is strict, and the Docs page shows a page whose list does not pass instead of taking any of it:

| Key | Rule |
|---|---|
| `id` | Required. Lower-case letters, digits and dashes, starting with a letter or digit, up to 40 characters. Unique on the page. |
| `url` | Required. An `http://` or `https://` address, or a path that starts with one slash (`/backups`). Up to 500 characters, no spaces, no user name or password. A path is put on the `base` address in `src/data/release.json`. |
| `file` | Optional. Where the picture is saved, inside `src/assets/shots`: a relative name such as `backups-jobs.webp`, with no `..`, no leading slash and no backslash, ending in `.png`, `.jpg`, `.jpeg` or `.webp`. Default `<page>-<id>.png`. A picture two pages list is taken once. |
| `selector` | Optional. One CSS selector, up to 200 characters: the picture is cropped to that element. Default: the page's `main` element. |
| `crop` | Optional. `[x, y, width, height]` in pixels of the window (x, y 0 to 10000; width, height 1 to 4000) in place of `selector`. `clip` is the older name, and also takes `{ x, y, width, height }`. Not together with `selector`, and not both `crop` and `clip`. |
| `click` | Optional. One CSS selector, or a list of up to five, clicked in order (a tab or a button) before the picture is taken. |
| `mark` | Optional. One CSS selector: that control is outlined in teal in the picture. |
| `viewport` | Optional. `{ width, height }` as whole numbers (width 320 to 3840, height 240 to 2160). Default 1440 by 900. |
| `wait` | Optional. One CSS selector, up to 200 characters, to wait for before the picture is taken. |

At most 20 shots per page. Any other key is an error. The browser only loads `http` and `https` addresses.

**How a picture is taken.** The window is `viewport` with reduced motion. HyperProx opens the address, waits for the page to go
quiet and a further 2.5 seconds, waits for `wait`, does each `click` (1.2 seconds apart), outlines `mark`, then captures `crop`
if there is one, otherwise `selector`, otherwise the `main` element. The file type follows the name: PNG, or JPEG and WebP at
quality 80. In a site that lists a path, put the address of the app to photograph in `src/data/release.json` as `"base":
"https://demo.example.com"`; a shot with a path and no `base` fails with a plain message and changes nothing.

**Where the picture goes.** With no `file`, it is `src/assets/shots/<page>-<id>.png`, where `<page>` is the page's path under
`src/content/docs` without its extension, in lower case, with every run of other characters turned into one dash; the home
page is `index`, and `guides/first-guide.mdx` is `guides-first-guide`. So the picture above is
`guides-first-guide-home.png`. With `file: backups-jobs.webp` it is `src/assets/shots/backups-jobs.webp`. Put it in the page
with a normal Markdown image.

**When a picture is stale.** `src/data/release.json` holds the release the site documents, `{ "version": "2.4.0",
"date": "2026-12-01" }`. When HyperProx takes a picture it writes `{ takenAt, release }` for it in `src/data/shots.json`. A
picture is **stale** when it was taken for another version, or before that release's date (UTC midnight); it is **missing**
when its file or its record is absent; otherwise it is **up to date**. A page is stale when any of its pictures is not up to
date. With no `release.json`, nothing is older than anything. Change the file when you ship a release and the Docs page
lists the pages to re-take.

The in-container tools are the same rules in JavaScript (`docs-status`, `docs-shots`), checked against HyperProx's own copy
by a test, so the page, the card and a re-take always agree.
