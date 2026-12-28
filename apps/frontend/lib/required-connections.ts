/** What HyperProx cannot work without. The proxy manager is an extra: HyperProx has not come with one since it got its own nginx. */
export const REQUIRED_CONNECTIONS = new Set(['proxmox'])
