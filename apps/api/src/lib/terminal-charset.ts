// =============================================================================
//  HyperProx — the Deck's "remote character set" (PuTTY: Window > Translation)
//
//  The browser terminal works in Unicode. A host that speaks another character set has its output decoded from that
//  set and the keys typed encoded into it, here on the server, where the raw bytes are. UTF-8 is decoded with a
//  streaming decoder, so a character split across two network packets is not broken.
// =============================================================================

import { StringDecoder } from 'node:string_decoder'
import { CHARSETS, SINGLE_BYTE, type Charset } from './terminal-charset-tables'

export { CHARSETS, type Charset }

export const isCharset = (v: unknown): v is Charset => typeof v === 'string' && (CHARSETS as readonly string[]).includes(v)

export interface Codec { decode(b: Buffer): string; encode(s: string): Buffer }

const encoders = new Map<string, Map<string, number>>()

/** Output decoder and keystroke encoder for one connection. Unknown names fall back to UTF-8. */
export function codecFor(name: string | undefined): Codec {
  const upper = name && name !== 'UTF-8' ? SINGLE_BYTE[name] : undefined
  if (!upper) {
    const d = new StringDecoder('utf8')
    return { decode: b => d.write(b), encode: s => Buffer.from(s, 'utf8') }
  }
  let rev = encoders.get(name!)
  if (!rev) {
    rev = new Map()
    for (let i = 0; i < 128; i++) if (upper[i] !== '�' && !rev.has(upper[i])) rev.set(upper[i], 0x80 + i)
    encoders.set(name!, rev)
  }
  const r = rev
  return {
    decode: b => { let s = ''; for (const x of b) s += x < 0x80 ? String.fromCharCode(x) : upper[x - 0x80]; return s },
    // A character the set cannot hold is sent as '?', as PuTTY does.
    encode: s => { const out: number[] = []; for (const ch of s) { const c = ch.codePointAt(0)!; out.push(c < 0x80 ? c : r.get(ch) ?? 0x3f) } return Buffer.from(out) },
  }
}
