// =============================================================================
//  Simple live facts, answered by code from the readings already taken: "who is watching Plex?", "how many streams?".
//  No model is called, so a small local model with a short prompt can never lose or garble them. Anything that asks
//  why, how, or for a fix is left to the model (null). Pure.
// =============================================================================

import type { LiveReading } from './live'

const WHO = /\bwho\b[^?]*\b(watch\w*|stream\w*|play\w*|on)\b|\bwho'?s\s+(on|watching)\b|\bwhat\b[^?]*\b(is|are)\b[^?]*\b(playing|being watched|streaming)\b/i
const HOW_MANY = /\bhow\s+many\b[^?]*\b(streams?|viewers?|people|users?|watching|transcod\w*)\b/i
const NOT_SIMPLE = /\b(why|fix|slow|buffer\w*|stutter\w*|fail\w*|error|broken|stuck|cannot|can'?t|not\s+working|should|restart|change)\b/i

const isPlex = (r: LiveReading) => /plex/i.test(r.id) || /^plex$/i.test(r.title.trim())

/** The answer from live lines, or null when the question is not a simple one about a reading we have. */
export function liveAnswer(question: string, readings: LiveReading[]): string | null {
  const q = question.trim()
  if (!q || q.split(/\s+/).length > 14 || NOT_SIMPLE.test(q)) return null
  if (!/\b(plex|tautulli)\b/i.test(q)) return null
  const r = readings.find(x => isPlex(x) && x.lines.length)
  if (!r) return null
  const head = r.lines.find(l => /^\d+\s+streams?\s+now/i.test(l))
  if (!head) return null
  const n = Number(head.match(/^(\d+)/)![1])
  const watching = r.lines.filter(l => / is watching /.test(l))
  const stale = r.note && /last reading/i.test(r.note) ? ' (This is the last reading taken, not a fresh one.)' : ''
  if (WHO.test(q)) {
    if (n === 0) return `Nobody is watching Plex right now.${stale}`
    if (!watching.length) return null
    return `${watching.join(' ')}${stale}`
  }
  if (HOW_MANY.test(q)) return `${head}${stale}`
  return null
}
