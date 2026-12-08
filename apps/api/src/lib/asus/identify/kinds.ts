// What a device is, as the page's icons and filters know it. A closed list, so a bad value is refused.
export const KINDS = ['phone', 'tablet', 'laptop', 'computer', 'tv', 'streamer', 'speaker', 'console', 'camera', 'plug', 'light',
  'switch', 'printer', 'ap', 'router', 'netswitch', 'server', 'nas', 'watch', 'sensor', 'appliance', 'iot'] as const
export type Kind = typeof KINDS[number]
export const isKind = (v: unknown): v is Kind => typeof v === 'string' && (KINDS as readonly string[]).includes(v)

export const KIND_WORD: Record<Kind, string> = {
  phone: 'phone', tablet: 'tablet', laptop: 'laptop', computer: 'computer', tv: 'TV', streamer: 'streaming box', speaker: 'speaker',
  console: 'game console', camera: 'camera', plug: 'smart plug', light: 'smart light', switch: 'smart switch', netswitch: 'network switch', server: 'server', printer: 'printer', ap: 'access point',
  router: 'router', nas: 'storage box', watch: 'watch', sensor: 'sensor', appliance: 'appliance', iot: 'smart device',
}
