# Website plug-ins: design for review (not built)

Status: proposal. Nothing here is built. The owner reviews it first.

## What these are

Four HyperProx plug-ins, one each for WordPress, Ghost, Static and Docs sites. They manage sites that were already installed from the Websites page; they are never installers (the Catalogue does not list website recipes). Each shows as a Catalogue card reading Request a plug-in until it exists. The Docs plug-in already exists (docs plug-in, /plugins/docs) and is the pattern for the other three.

## What already exists and the plug-ins reuse

- Per-site Updates: plans and runs updates with WP-CLI for WordPress and ghost-cli for Ghost (lib/site-updates), with a snapshot first, a weekly window and a saved last run.
- Site metrics: traffic, response times, WordPress versions, updates waiting, PHP-FPM state and recent PHP errors, read-only through WP-CLI with plug-ins and themes skipped (lib/site-metrics); Ghost stats (lib/ghost/stats).
- CrowdSec protection per site (lib/crowdsec): blocks bad visitors for that site, live attack view.
- Admin sign-in: the saved site admin login, kept in the vault, used to open the site admin without showing the password.
- Git deploys for Static and Docs sites (releases, webhook, rollback) and the Docs plug-in (builds, links, screenshots).

## Shared rules

Every plug-in has a visual page (rings, bars, a timeline; no plain tables), a fix button on every problem it shows, each behind the confirm step, audited, refused for API tokens. Secrets (admin logins, API keys, SMTP passwords) are read from the vault at the moment of use and never shown. Secure first: read-only by default, writes only through fixed scripts run as the site user, a snapshot before any change. Then simple: one card per site, one headline, problems first.

## WordPress

A page per site with a health ring (up, PHP-FPM, errors), a version strip (WordPress, PHP, database), bars for plug-ins and themes with updates waiting, a users list flagging admin accounts with no recent login or weak roles, a backup timeline from the guest backup job, a security panel (CrowdSec blocks, file-change check, debug mode left on) and a traffic sparkline from site metrics. Fix buttons: update core, update one plug-in or theme, deactivate a broken plug-in, remove an unused admin, turn debug off, run a backup now, install CrowdSec, clear the cache.

## Ghost

Per site: health ring (up, memory, errors), a version strip (Ghost, Node, ghost-cli), content counts (posts, members, newsletters) as bars, a themes and integrations list, staff users with two-step sign-in status, backups (content export plus database dump) as a timeline, mail status (SMTP test result), CrowdSec and traffic. Fix buttons: update Ghost, restart, send a test e-mail, export and back up now, remove a stale staff user or API key, install CrowdSec.

## Static site

The smallest one. Per site: up or down, last deploy (commit, time, result) as a release timeline, disk used, certificate expiry as a ring, broken-link count, CrowdSec and traffic. Fix buttons: deploy again, roll back to the last good release, renew the certificate, repair the web server config, install CrowdSec.

## Docs site

Already built as the Docs plug-in: last build and result, pages, search index, broken links, stale screenshots, with rebuild and re-take-screenshots buttons. Proposed additions only: release timeline with rollback and the same certificate, traffic and CrowdSec panels as Static.
