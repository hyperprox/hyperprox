// =============================================================================
//  Media players whose clients come and go.
//
//  Plex, Cast, DLNA and similar integrations make one media_player per client app or speaker. They read
//  "unavailable" whenever the app is closed or the TV is off, which is normal, so they are never counted as
//  offline, never "need attention" and are not drawn in the device list while unavailable. One list, used by
//  the plug-in tile, the Health view, the metrics and the devices view.
//
//  Identified by the entity's integration (platform, from Home Assistant's entity registry) plus the
//  media_player domain, never by its name.
// =============================================================================

/** Integrations whose media players are expected to be unavailable when nobody is using them. */
export const TRANSIENT_MEDIA_PLATFORMS: ReadonlySet<string> = new Set([
  'plex', 'cast', 'dlna_dmr', 'androidtv_remote', 'webostv', 'samsungtv',
])

/** Entity ids of media players that belong to a transient-client integration. */
export function transientMediaIds(entities: ReadonlyArray<{ entity_id: string; platform?: string | null }>): Set<string> {
  const out = new Set<string>()
  for (const e of entities) {
    if (e.entity_id.startsWith('media_player.') && e.platform && TRANSIENT_MEDIA_PLATFORMS.has(e.platform.toLowerCase())) out.add(e.entity_id)
  }
  return out
}
