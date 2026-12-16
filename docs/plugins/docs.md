# Docs

The Docs plug-in looks after the documentation websites you made from the Catalogue's **Docs site (Starlight)** recipe
(see [Docs sites](../docs-site.md)). Open **Plug-ins, Docs**. Operators and admins can read the page; the card on the
Plug-ins page shows totals only. It has no address or login of its own: HyperProx asks each site's own container, through
the node login it already has.

**What it shows.** One card per site, with:
- **A build ring** with the page count, and whether the last build worked, when it ran and how long it took.
- **A link ring** with how many of the site's internal links point at a page that does not exist, and the first few of them
  (the page they are on, and where they go).
- **The search index**: when it was built and how many pages it holds. A build that made no index is flagged.
- **A strip of screenshot freshness**: pictures that are up to date, older than the current release, or missing, and the
  pages that need re-taking, named.
- **The release** the site documents, from `src/data/release.json`.
- When the last build failed, the reason, and a note that the earlier site is still being served.

**What you can do.** Each one is confirmed first, in words, and written to the audit log before it runs. API tokens
cannot use any of them.
- **Rebuild** (admin). A site kept in GitLab pulls the branch and builds in its container; one that is not builds its own
  project. Either way, a build that fails changes nothing.
- **Re-take screenshots** (admin), for every page that lists some or for one page. A headless browser in the site's
  container visits each address the pages list and saves a new picture. The first time, the browser (Chromium from the
  container's own package sources) and its driver are installed in the container, a few hundred MB. A site kept in GitLab
  then gets the pictures as a commit on its own branch, made with a write token that is created for the push and removed
  straight after, whatever happens; the site rebuilds from it. A site not in GitLab folds the pictures into its project
  and builds. A picture that could not be taken keeps its old one, and is said.
- **Open site** and **Open in GitLab** (operator) open the address HyperProx has on record in a new tab.

The screenshot lists, the release file and the rules for "older than the release" are in [Docs sites](../docs-site.md).
