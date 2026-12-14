// =============================================================================
//  HyperProx — reading Plex itself (no Tautulli needed)
//
//  Pure parsers for Plex's own answers, so each is tested without a Plex:
//    /status/sessions                 now streaming: who, on what, direct play,
//                                     direct stream or transcode, local or
//                                     remote, bandwidth and progress
//    /status/sessions/history/all     plays, for "who watches most", "most
//    + /accounts                      watched" and recent history (Plex keeps
//                                     no watch time, so these count plays)
//    /library/sections (+ totalSize)  each library and its size
//
//  Every title and name here came from Plex and is treated as text only.
// =============================================================================

import type { PlexSessionVisual, PlexVisual } from './plugin-visual-types'
import { artRef } from './plex-art'

const n0 = (v: unknown): number => { const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN; return Number.isFinite(n) ? n : 0 }
const str = (v: unknown, fallback = '—', max = 160): string =>
  (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' ? String(v) : fallback).slice(0, max)
const mc = (b: any): any => b?.MediaContainer ?? {}
const truthy = (v: unknown) => v === true || v === 1 || v === '1' || v === 'true'

export type PlayMode = 'direct play' | 'direct stream' | 'transcode'

/**
 * How a stream is played, as Plex words it. No transcode session, or both decisions directplay, is direct play.
 * Video copied (audio copied or converted) is direct stream, with `audioConverted` when the audio was converted.
 * Only a video transcode is a transcode, and `hw` says whether it runs on hardware.
 */
export function playMode(video: unknown, audio: unknown, hw = false): { mode: PlayMode; audioConverted: boolean; hw: boolean } {
  const v = typeof video === 'string' ? video.toLowerCase() : ''
  const a = typeof audio === 'string' ? audio.toLowerCase() : ''
  if (v === 'transcode') return { mode: 'transcode', audioConverted: a === 'transcode', hw }
  const audioConverted = a === 'transcode'
  if (v === 'copy' || audioConverted || a === 'copy') return { mode: 'direct stream', audioConverted, hw: false }
  return { mode: 'direct play', audioConverted: false, hw: false }
}

/** playMode for one /status/sessions item: no TranscodeSession means direct play. */
export function streamDecision(m: any): { mode: PlayMode; audioConverted: boolean; hw: boolean } {
  const t = m?.TranscodeSession
  if (!t || typeof t !== 'object') return { mode: 'direct play', audioConverted: false, hw: false }
  return playMode(t.videoDecision, t.audioDecision, truthy(t.transcodeHwRequested) || truthy(t.transcodeHwFullPipeline) || truthy(t.transcodeHwEncoding) || truthy(t.transcodeHwDecoding))
}

export function streamMode(m: any): PlayMode { return streamDecision(m).mode }

/** The player's own state: playing, paused or buffering. Anything else reads as playing. */
export function playerState(v: unknown): 'playing' | 'paused' | 'buffering' {
  const s = typeof v === 'string' ? v.toLowerCase() : ''
  return s === 'paused' ? 'paused' : s === 'buffering' ? 'buffering' : 'playing'
}

const MODE_RANK: Record<string, number> = { 'direct play': 0, 'direct stream': 1, transcode: 2 }
const STATE_RANK: Record<string, number> = { playing: 2, buffering: 1, paused: 0 }

/**
 * One card per user + title + player app. The same person on two browser tabs of the same episode is one card
 * marked with its stream count, showing the furthest progress; the most demanding mode and the liveliest state win.
 */
export function mergeSessions(items: Array<{ key: string; s: PlexSessionVisual }>): PlexSessionVisual[] {
  const out = new Map<string, PlexSessionVisual>()
  for (const { key, s } of items) {
    const cur = out.get(key)
    if (!cur) { out.set(key, { ...s, streams: 1 }); continue }
    cur.streams = (cur.streams ?? 1) + 1
    cur.progress = Math.max(cur.progress, s.progress)
    if ((MODE_RANK[s.mode] ?? 0) > (MODE_RANK[cur.mode] ?? 0)) { cur.mode = s.mode; cur.hw = s.hw }
    cur.audioConverted = !!(cur.audioConverted || s.audioConverted)
    if ((STATE_RANK[s.state] ?? 0) > (STATE_RANK[cur.state] ?? 0)) cur.state = s.state
  }
  return [...out.values()]
}

/** Local when Plex says the session is on the LAN, or the player says it is local. */
export function isLocal(m: any): boolean {
  const loc = m?.Session?.location
  if (loc === 'lan') return true
  if (loc === 'wan') return false
  return truthy(m?.Player?.local)
}

/** /status/sessions as the page's live part. Bandwidth is kbps from Plex, shown in Mbps. */
export function plexSessions(body: any): Pick<PlexVisual, 'sessions' | 'counts' | 'bandwidth'> {
  const rows: any[] = Array.isArray(mc(body).Metadata) ? mc(body).Metadata : []
  let lan = 0, wan = 0, transcodes = 0, direct = 0
  const items = rows.slice(0, 50).map(m => {
    const episode = m?.type === 'episode'
    const { mode, audioConverted, hw } = streamDecision(m)
    if (mode === 'transcode') transcodes++
    if (mode === 'direct play') direct++
    const kbps = n0(m?.Session?.bandwidth)
    if (isLocal(m)) lan += kbps; else wan += kbps
    const duration = n0(m?.duration)
    const res = str(m?.Media?.[0]?.videoResolution, '', 10)
    const session: PlexSessionVisual = {
      title:     str(episode ? m.grandparentTitle : m.title, 'Something'),
      episode:   episode && m.title ? str(m.title) : null,
      number:    episode && n0(m.index) ? `S${n0(m.parentIndex)} · E${n0(m.index)}` : null,
      year:      n0(m?.year) || null,
      mediaType: str(m?.type, 'unknown', 20),
      user:      str(m?.User?.title, 'someone', 60),
      player:    str(m?.Player?.title || m?.Player?.product, '—', 60),
      quality:   res ? (/^\d+$/.test(res) ? `${res}p` : res.toUpperCase()) : '—',
      mode,
      state:     playerState(m?.Player?.state),
      ...(audioConverted ? { audioConverted: true } : {}),
      ...(hw ? { hw: true } : {}),
      progress:  duration ? Math.max(0, Math.min(100, Math.round((n0(m?.viewOffset) / duration) * 1000) / 10)) : 0,
      art:       artRef(episode ? (m.grandparentThumb || m.thumb) : m.thumb),
      sessionKey: m?.sessionKey != null ? String(m.sessionKey).slice(0, 40) : null,
    }
    const key = [session.user, m?.ratingKey ?? m?.guid ?? `${session.title}|${session.episode ?? ''}`, m?.Player?.product ?? session.player].join('\u0001')
    return { key, s: session }
  })
  const sessions = mergeSessions(items)
  const mbps = (k: number) => Math.round(k / 100) / 10
  return {
    sessions: sessions.slice(0, 12),
    counts: { streams: rows.length, transcodes, direct },
    bandwidth: { totalMbps: mbps(lan + wan), lanMbps: mbps(lan), wanMbps: mbps(wan) },
  }
}

/** Tautulli's quality wording ("4 Mbps 720p", "Original") is richer than Plex's; used where the stream matches. */
export function withTautulliQuality(sessions: PlexSessionVisual[], activity: any): PlexSessionVisual[] {
  const t: any[] = activity?.response?.data?.sessions ?? []
  const byKey = new Map(t.filter(x => x?.session_key != null).map(x => [String(x.session_key), x]))
  return sessions.map(s => {
    const hit = s.sessionKey ? byKey.get(s.sessionKey) : undefined
    return hit && typeof hit.quality_profile === 'string' && hit.quality_profile.trim() ? { ...s, quality: hit.quality_profile.trim().slice(0, 40) } : s
  })
}

/** /accounts: Plex's account id to the name it shows. */
export function accountNames(body: any): Map<number, string> {
  const out = new Map<number, string>()
  for (const a of Array.isArray(mc(body).Account) ? mc(body).Account : []) {
    if (a && Number.isFinite(Number(a.id))) out.set(Number(a.id), str(a.name, `account ${a.id}`, 60))
  }
  return out
}

/** Plays from Plex's history: who watches most, what is watched most, and the newest plays. */
export function historyStats(rows: any[], names: Map<number, string>): Pick<PlexVisual, 'topWatchers' | 'topTitles' | 'recent'> {
  const who = new Map<string, number>()
  const what = new Map<string, number>()
  for (const r of rows) {
    const user = names.get(n0(r?.accountID)) ?? `account ${n0(r?.accountID)}`
    who.set(user, (who.get(user) ?? 0) + 1)
    const title = str(r?.type === 'episode' ? (r.grandparentTitle ?? r.title) : r?.title)
    what.set(title, (what.get(title) ?? 0) + 1)
  }
  const top = (m: Map<string, number>) => [...m.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 10)
  const sorted = [...rows].sort((a, b) => n0(b?.viewedAt) - n0(a?.viewedAt))
  return {
    topWatchers: top(who).map(([user, plays]) => ({ user, plays, minutes: 0 })),
    topTitles:   top(what).map(([title, plays]) => ({ title, plays, minutes: 0 })),
    recent: sorted.slice(0, 12).map(r => ({
      at:      n0(r?.viewedAt) ? n0(r.viewedAt) * 1000 : null,
      user:    names.get(n0(r?.accountID)) ?? `account ${n0(r?.accountID)}`,
      title:   r?.type === 'episode' && r.grandparentTitle ? `${str(r.grandparentTitle)} - ${str(r.title)}` : str(r?.title),
      player:  '—',
      minutes: 0,
    })),
  }
}

/** /library/sections plus each one's totalSize. */
export function librarySections(body: any): Array<{ key: string; title: string; kind: string }> {
  return (Array.isArray(mc(body).Directory) ? mc(body).Directory : [])
    .filter((d: any) => /^\d+$/.test(String(d?.key ?? '')))
    .map((d: any) => ({ key: String(d.key), title: str(d.title, 'Library', 60), kind: str(d.type, 'other', 20) }))
}
export const sectionCount = (body: any): number => n0(mc(body).totalSize ?? mc(body).size)
