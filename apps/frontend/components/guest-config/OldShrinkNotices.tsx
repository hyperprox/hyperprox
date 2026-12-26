'use client'

// What an older HyperProx left when it made this container's disk smaller (the API's lib/shrink-leftovers.ts). It only
// informs, so a person who has dealt with it can put it away, on this browser. Other words are a new notice.

import { useState } from 'react'
import { Notice } from '@/components/vault/ui'

const KEY = 'hpx-old-shrink-seen'
const seen = (): string[] => { try { const v = JSON.parse(localStorage.getItem(KEY) ?? '[]'); return Array.isArray(v) ? v.map(String) : [] } catch { return [] } }

export function OldShrinkNotices({ texts }: { texts: string[] }) {
  const [gone, setGone] = useState(seen)
  const away = (t: string) => { const next = [...gone, t]; setGone(next); try { localStorage.setItem(KEY, JSON.stringify(next)) } catch { /* private mode: until the page closes */ } }
  return <>{texts.filter(t => !gone.includes(t)).map(t => <Notice key={t} kind="warn">{t} <button type="button" className="underline" onClick={() => away(t)}>Do not show this again</button></Notice>)}</>
}
