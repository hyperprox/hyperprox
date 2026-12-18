// The Deck's importers: one entry point that picks the format from the bytes.
import { decodeText, looksLikePuttyReg, parsePuttyReg } from './putty-reg'
import { looksLikeSolarPutty, parseSolarPutty } from './solar-putty'
import { ImportError, type ParsedSessions } from './types'

export * from './types'
export { convertPpk, previewPpk, PpkError } from './ppk'

export function parseSessionFile(buf: Buffer, fileName?: string, password?: string): ParsedSessions {
  if (!buf.length) throw new ImportError('unknown-format', 'The file is empty.')
  if (looksLikePuttyReg(decodeText(buf))) return parsePuttyReg(buf)
  if (looksLikeSolarPutty(buf, fileName)) return parseSolarPutty(buf, password)
  throw new ImportError('unknown-format', 'This is neither a PuTTY registry export (.reg) nor a Solar-PuTTY export (.dat).')
}
