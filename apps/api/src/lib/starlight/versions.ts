// =============================================================================
//  HyperProx — what the Docs site (Starlight) recipe pins
//
//  Checked against the npm registry and nodejs.org on 2026-12-16. Every one is an exact version, never a range or
//  `latest`, and Node's tarballs are checked against the SHA-256 that nodejs.org publishes for the release. Changing any
//  of them is an upgrade, made on purpose, and the recipe's notes name them so a site's owner can see what it runs.
// =============================================================================

/** Node.js 26 "Lithium", the current LTS line. Astro 7 needs 22.23.4 or newer. */
export const NODE_VERSION = '26.15.0'
/** The SHA-256 of each tarball, from https://nodejs.org/dist/v26.15.0/SHASUMS256.txt. */
export const NODE_SHA256 = {
  x64: '8cca2e7a67e8e7d21ba7929638b18c5ad1c77a3229c1105b687dd1522b7c3fc6',
  arm64: '9e5b85bcf94d014fa1790a3215f9d72974ad5832fa9f9b9459fa01d415fd30af',
} as const

export const ASTRO_VERSION = '7.5.2'
export const STARLIGHT_VERSION = '0.43.3'
/** Starlight's built-in search is Pagefind; this is the release the site's index is built with. */
export const PAGEFIND_VERSION = '1.6.0'
export const SHARP_VERSION = '0.35.6'
/** The self-hosted fonts of the HyperProx theme. */
export const FONTSOURCE_VERSIONS = { barlow: '5.3.1', barlowCondensed: '5.3.1', ibmPlexMono: '5.3.2' } as const
/** The package the in-container tools read page headers with: the same release the API itself uses, so both read a header alike. */
export const YAML_VERSION = '2.8.1'
/** Drives the headless browser that re-takes screenshots; installed in the container the first time one is asked for. */
export const PUPPETEER_VERSION = '26.2.0'
