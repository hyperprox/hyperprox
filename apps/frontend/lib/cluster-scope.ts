// Which cluster the page is for, and where each Cluster page lives for it. Pure, so it can be tested on its own.
//
// The path is the one source of truth: /dashboard, /infrastructure ... are the home cluster's, and the same pages
// for a remote cluster sit under /clusters/<id>. The side menu, the palette and the cards all build their links here,
// so a link can never take someone to the home cluster by accident while they are looking at a remote one.

const ID = /^c[0-9a-f]{10}$/

/** The remote cluster a path is for (/clusters/<id>, /clusters/<id>/...), or null. */
export function scopeOf(pathname: string): string | null {
  const m = /^\/clusters\/(c[0-9a-f]{10})(\/|$)/.exec(pathname)
  return m ? m[1] : null
}

/** Home pages that work on a remote cluster, and where. Everything else under the menu's Overview and Cluster sections says so on its page. */
const REMOTE_PAGES: Record<string, string> = {
  '/dashboard': '',
  '/infrastructure': '/infrastructure',
  '/storage': '/storage',
  '/updates': '/updates',
}

/** Menu items that are about one cluster (so they follow the chosen one). The rest are HyperProx-wide. */
const CLUSTER_PAGES = ['/dashboard', '/monitoring', '/infrastructure', '/storage', '/backups', '/updates', '/ha', '/balance']

/** True when the page works on a remote cluster in this release. */
export function remoteCapable(homeHref: string): boolean { return homeHref in REMOTE_PAGES }

/** The link for a menu item while looking at cluster `id` (null = home): a remote's own page, or its "not yet" page. */
export function scopedHref(href: string, id: string | null): string {
  if (!id || !ID.test(id) || !CLUSTER_PAGES.includes(href)) return href
  const base = `/clusters/${id}`
  return href in REMOTE_PAGES ? base + REMOTE_PAGES[href] : `${base}/${href.slice(1)}`
}

/** The home page a remote's path stands for ("/clusters/<id>/storage" -> "/storage"; the dashboard -> "/dashboard"). */
export function homeEquivalent(pathname: string): string {
  const id = scopeOf(pathname)
  if (!id) return pathname
  const rest = pathname.slice(`/clusters/${id}`.length).replace(/\/+$/, '')
  return rest === '' ? '/dashboard' : rest
}

/** Whether a menu item is the page being looked at, for home and remote paths alike. */
export function navActive(pathname: string, href: string, id: string | null): boolean {
  const here = id ? homeEquivalent(pathname) : pathname
  return here === href || (href !== '/dashboard' && here.startsWith(href + '/'))
}

/** The remote's own tools page (guests, tasks, hardware, files, settings): kept at /clusters/<id>?tab=. */
export const toolsHref = (id: string, tab?: string) => `/clusters/${id}${tab ? `?tab=${tab}` : '?tab=guests'}`
