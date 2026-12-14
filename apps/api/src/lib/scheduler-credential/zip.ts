import { gzipSync } from 'node:zlib'
/** gzip then base64 (no newlines): small enough for one command line. */
export const zlibSafe = (s: string): string => gzipSync(Buffer.from(s, 'utf8')).toString('base64')
