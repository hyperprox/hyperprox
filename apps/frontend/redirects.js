// Pages that moved. Old links and bookmarks keep working: Placement became Load balancing, Remote access became VPN, and the separate Templates
// page was folded into the Catalogue (what to install) and Storage (the files and ISOs it keeps).
// Kept apart from next.config.js so a test can read the list without running the build config.
const tab = (value, destination) => ({ source: '/templates', has: [{ type: 'query', key: 'tab', value }], destination, permanent: true })
module.exports = [
  { source: '/placement', destination: '/balance', permanent: true },
  { source: '/settings/placement', destination: '/settings/balance', permanent: true },
  // Remote access became VPN. Temporary (307), as the page it replaced answered.
  { source: '/remote-access', destination: '/vpn', permanent: false },
  tab('iso', '/storage?tab=templates'),
  tab('vm', '/catalogue?section=yours'),
  tab('cloud', '/catalogue?section=base'),
  tab('ct', '/catalogue?section=base'),
  { source: '/templates', destination: '/catalogue?section=base', permanent: true },
]
