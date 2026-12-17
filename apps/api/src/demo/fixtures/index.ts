// Every GET the demo answers. Order matters only where two paths could match the same URL: the first wins.
import type { FixtureRoute, FixtureContext } from './types'
import { CORE, guestOverview, haBadges, summary } from './core'
import { CLUSTERS, isRemote, remoteSummary, remoteNodes, remoteGuestOverview, remoteStorage } from './clusters'
import { PLUGIN_ROUTES } from './plugins'
import { NETWORK } from './network'
import { APPS } from './apps'
import { QNAP_ROUTES } from './qnap'
import { SITE_ROUTES } from './sites'
import { PLACEMENT_ROUTES } from './placement'
import { PLUGIN_EXTRA_ROUTES } from './plugins-extra'
import { CROWDSEC_ROUTES } from './crowdsec'
import { INSTALLABLE_ROUTES } from './plugins-installable'
import { DOCS_ROUTES } from './docs'
import { MEDIA_ROUTES } from './media'
import { UPDATE_ROUTES } from './updates'
import { MISC_ROUTES } from './misc'
import { TEMPLATE_ROUTES } from './templates'
import { pveNodes, pveStorage } from './data'

import { GITLAB_ROUTES } from './gitlab'
import { GUEST_EXTRA_ROUTES } from './guest-extra'
import { PREVIEW_ROUTES } from './previews'
import { ASSISTANT_ROUTES } from './assistant'
import { BACKUP_ROUTES } from './backups'
import { REDIRECT_ROUTES } from './redirects'
import { RECENT_ROUTES } from './recent'

export type { FixtureRoute, FixtureContext }

const ok = (data: unknown) => ({ success: true, data })

/** A remote cluster's page asks the same paths as the home pages, naming the cluster in a header. */
const PER_CLUSTER: FixtureRoute[] = [
  { path: '/api/proxmox/summary', get: (_p, _q, ctx) => ok(isRemote(ctx) ? remoteSummary(ctx.cluster) : summary()) },
  { path: '/api/proxmox/nodes', get: (_p, _q, ctx) => ok(isRemote(ctx) ? remoteNodes(ctx.cluster) : pveNodes()) },
  { path: '/api/proxmox/storage', get: (_p, _q, ctx) => ok(isRemote(ctx) ? remoteStorage(ctx.cluster) : pveStorage()) },
  { path: '/api/infra/guest-config/overview', get: (_p, _q, ctx) => ok(isRemote(ctx) ? remoteGuestOverview(ctx.cluster) : guestOverview()) },
  { path: '/api/ha/badges', get: (_p, _q, ctx) => ok(isRemote(ctx) ? {} : haBadges()) },
]

export const FIXTURES: FixtureRoute[] = [...PREVIEW_ROUTES, ...ASSISTANT_ROUTES, ...PER_CLUSTER, ...GUEST_EXTRA_ROUTES, ...CORE, ...CLUSTERS, ...QNAP_ROUTES, ...MEDIA_ROUTES, ...PLUGIN_EXTRA_ROUTES, ...GITLAB_ROUTES, ...CROWDSEC_ROUTES, ...INSTALLABLE_ROUTES, ...DOCS_ROUTES, ...PLUGIN_ROUTES, ...PLACEMENT_ROUTES, ...UPDATE_ROUTES, ...MISC_ROUTES, ...TEMPLATE_ROUTES, ...NETWORK, ...APPS, ...SITE_ROUTES, ...BACKUP_ROUTES, ...REDIRECT_ROUTES, ...RECENT_ROUTES]
