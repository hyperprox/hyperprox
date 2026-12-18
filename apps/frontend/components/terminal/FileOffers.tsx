'use client'
// "The server wants to send report.pdf": the prompt, the help that explains hpx open, and the phone host card.

import { useEffect, useState } from 'react'
import { styles } from '@/components/visual/kit'
import { humanSize } from '@/lib/deck/files'
import { isPrivateAddress, sshLinks, type ViewKind } from '@/lib/deck/viewer'

export interface PendingOffer {
  id: number
  hostId: string
  hostName: string
  name: string
  size: number
  path?: string
  blob?: Blob
  action: 'open' | 'save' | 'edit'
  kind: ViewKind
  canOpen: boolean
  risky: boolean
}

export interface HelperAsk { hostId: string; hostName: string; reason: string }

/** "Enable hpx on this host?": asked once per host, never installed without the click. */
export function HelperPrompt({ ask, busy, onAnswer }: { ask: HelperAsk; busy?: boolean; onAnswer: (c: 'install' | 'later' | 'never') => void }) {
  return (
    <div role="alertdialog" aria-label="Enable hpx on this host?" className="absolute bottom-3 right-3 z-30 w-[22rem] max-w-[calc(100%-1.5rem)] rounded-md border p-3 text-[12.5px] shadow-lg"
      style={{ borderColor: 'var(--accent)', background: 'var(--surface-raised, var(--surface))', color: 'var(--text-soft)' }}>
      <p className="font-semibold" style={{ color: 'var(--text-bright)' }}>Enable hpx on {ask.hostName}?</p>
      <p className="mt-1">{ask.reason}</p>
      <div className="mt-2 flex gap-2">
        <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => onAnswer('install')} disabled={busy}>{busy ? 'Installing…' : 'Install'}</button>
        <button className={styles.btn} onClick={() => onAnswer('later')}>Not now</button>
        <button className={`${styles.btn} ml-auto`} onClick={() => onAnswer('never')}>Never for this host</button>
      </div>
    </div>
  )
}

/** Non-blocking prompts, bottom right of the terminal, for a file the panel cannot show: Save or Ignore. */
export function OfferCards({ offers, onOpen, onSave, onIgnore }: { offers: PendingOffer[]; onOpen: (o: PendingOffer) => void; onSave: (o: PendingOffer) => void; onIgnore: (o: PendingOffer) => void }) {
  if (!offers.length) return null
  return (
    <div className="pointer-events-none absolute bottom-3 right-3 z-30 flex w-[22rem] max-w-[calc(100%-1.5rem)] flex-col gap-2" aria-live="polite">
      {offers.map(o => (
        <div key={o.id} role="alertdialog" aria-label={`${o.hostName} wants to send ${o.name}`} className="pointer-events-auto rounded-md border p-3 text-[12.5px] shadow-lg"
          style={{ borderColor: o.risky ? 'var(--warn)' : 'var(--border-strong)', background: 'var(--surface-raised, var(--surface))', color: 'var(--text-soft)' }}>
          <p><span className="font-mono" style={{ color: 'var(--text-dim)' }}>{o.hostName}</span> {o.action === 'edit' ? 'wants you to edit' : 'wants to send'}</p>
          <p className="mt-0.5 truncate font-mono text-[13px]" style={{ color: 'var(--text-bright)' }} title={o.path ?? o.name}>{o.name} <span style={{ color: 'var(--text-dimmer)' }}>({humanSize(o.size)})</span></p>
          {o.risky && <p className="mt-1.5 text-[12px]" style={{ color: 'var(--warn)' }}>This is a program, script, macro document or disk image. Only download it if you trust the host and know what it is; it can change your computer when opened.</p>}
          {!o.risky && !o.canOpen && <p className="mt-1.5 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>The Deck cannot show this type{o.kind !== 'download' ? ' at this size' : ''}: download it and your computer opens it in its own app.</p>}
          <div className="mt-2 flex gap-2">
            {o.canOpen && <button className={`${styles.btn} ${o.risky ? '' : styles.btnPri}`} onClick={() => onOpen(o)}>{o.action === 'edit' ? 'Edit' : 'Open'}</button>}
            <button className={`${styles.btn} ${!o.canOpen && !o.risky ? styles.btnPri : ''}`} onClick={() => onSave(o)} style={o.risky ? { color: 'var(--warn)', borderColor: 'var(--warn)' } : undefined}>{o.risky ? 'Download anyway' : o.action === 'edit' ? 'Download' : o.canOpen ? 'Save' : 'Download'}</button>
            <button className={`${styles.btn} ml-auto`} onClick={() => onIgnore(o)}>Ignore</button>
          </div>
        </div>
      ))}
    </div>
  )
}

/** The help for hpx open: what to type, what it needs, what opens in the Deck, and what to do without the helper. */
export function SendFileHelp({ onClose, onInstall, installing, hostName }: { onClose: () => void; onInstall?: () => void; installing?: boolean; hostName?: string }) {
  const code = 'rounded px-1.5 py-0.5 font-mono text-[12.5px]'
  const cs = { background: 'var(--surface-hi)', color: 'var(--text-bright)' }
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-3" style={{ background: 'color-mix(in srgb, var(--ground) 70%, transparent)' }} onClick={onClose}>
      <div role="dialog" aria-label="How do I send a file to my screen?" onClick={e => e.stopPropagation()} className="max-h-full w-[36rem] max-w-full overflow-y-auto rounded-lg border p-5 text-[13px] shadow-2xl" style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)', color: 'var(--text-soft)' }}>
        <h2 className="font-display text-[20px] font-semibold" style={{ color: 'var(--text-bright)' }}>How do I send a file to my screen?</h2>
        <p className="mt-2">In a Deck terminal, type:</p>
        <p className="mt-1.5"><code className={code} style={cs}>hpx open report.pdf</code></p>
        <p className="mt-2">A photo, PDF, document, text file or video opens at once in the <strong>panel on the right</strong> of the terminal; drag its edge to make it wider, and its back arrow returns to the file before. A type the panel cannot show asks first: <strong>Save</strong> or <strong>Ignore</strong>, and nothing is saved to this computer without that click. <code className={code} style={cs}>hpx get file</code> asks to save, and <code className={code} style={cs}>hpx edit file</code> opens the editor. The file comes over the Deck&apos;s own file connection, not through the terminal, so a big file is fine.</p>
        <h3 className="mt-4 font-semibold" style={{ color: 'var(--text)' }}>Edit a file: hpx edit</h3>
        <p className="mt-1"><code className={code} style={cs}>hpx edit /etc/nginx/nginx.conf</code> opens a text file in an <strong>editor</strong> in the same panel: highlighting for its language, line numbers and search (Ctrl/Cmd+F). <strong>Ctrl/Cmd+S</strong> or the Save button writes it back over the Deck&apos;s file connection: a temporary file beside the original, then a rename, so the file is never half-written, and its permissions, owner, line endings (CRLF or LF) and character set are kept. A dot beside the name means unsaved changes, and closing asks first. If the file changed on the server after you opened it, the Deck says <em>Changed on the server since you opened it</em> and offers <strong>Reload</strong>, <strong>Show diff</strong> and <strong>Overwrite</strong>. Text only, up to 5 MB. <code className={code} style={cs}>hpx edit</code> itself never saves anything: only your Save click does, and every save is written to the audit log. You can also right-click a file in <strong>Files</strong> and choose <strong>Edit</strong>, or press <strong>Edit</strong> in the viewer.</p>
        <h3 className="mt-4 font-semibold" style={{ color: 'var(--text)' }}>Installing it, once per host</h3>
        <p className="mt-1">The first time you connect to a host the Deck asks <em>Enable hpx on this host?</em>: <strong>Install</strong>, <strong>Not now</strong> or <strong>Never for this host</strong>. Later, use More (⋯) → <strong>Install hpx on this host</strong>. As root it goes in <code className={code} style={cs}>/usr/local/bin</code>; for any other login in <code className={code} style={cs}>~/.local/bin</code>, which is added to PATH in <code className={code} style={cs}>~/.profile</code> and <code className={code} style={cs}>~/.bashrc</code> if your shells do not already look there. The Deck checks that a login shell finds it before it says it worked, and otherwise shows the one command to run. It is written to the audit log. <code className={code} style={cs}>hpx open --help</code> explains it on the host.</p>
        {onInstall && <button className={`${styles.btn} ${styles.btnPri} mt-2`} onClick={onInstall} disabled={installing}>{installing ? 'Installing…' : `Install hpx${hostName ? ` on ${hostName}` : ''}`}</button>}
        <h3 className="mt-4 font-semibold" style={{ color: 'var(--text)' }}>What opens in the Deck</h3>
        <ul className="mt-1 list-disc pl-5">
          <li><strong>Photos</strong>: JPEG, PNG, GIF, WebP, AVIF, BMP, SVG (shown as a picture only), and HEIC and camera RAW (CR2, CR3, NEF, ARW, DNG, ORF, RW2) as a converted preview. A gallery through the folder, zoom, rotate, and the photo&apos;s details (location only if the photo has it, with Hide location).</li>
          <li><strong>Documents</strong>: PDF (pages, search, zoom), Word .docx, Excel .xlsx/.xls/.ods and CSV (read-only, one tab per sheet), Markdown, text and code (highlighted, line numbers, wrap), JSON and YAML.</li>
          <li><strong>Video and audio</strong> the browser can play (MP4/H.264, WebM, MP3, AAC, FLAC, WAV…), streamed so they start at once and seek.</li>
        </ul>
        <p className="mt-2"><strong>Everything else downloads</strong> to this computer, which opens it in its usual app: PowerPoint, archives, MKV or HEVC video, and files over the size set for the host (50 MB unless an admin changed it). Programs and scripts (.exe, .msi, .bat, .ps1, .js, macro Office files, disk images) are never opened, and download only after a warning.</p>
        <h3 className="mt-4 font-semibold" style={{ color: 'var(--text)' }}>No helper on the host?</h3>
        <p className="mt-1">Double-click a file in <strong>Files</strong> to open it, or use its ↓ to download. A host can also send a small file (up to 8 MB) with the iTerm2 inline-file sequence, for example with the <code className={code} style={cs}>imgcat</code> or <code className={code} style={cs}>it2dl</code> scripts.</p>
        <p className="mt-3 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>Nothing a host sends runs in your browser or on your computer. Only the pane you are working in can open a file, never while broadcast typing is on, and at most three a pane every ten seconds.</p>
        <div className="mt-4 flex justify-end"><button className={`${styles.btn} ${styles.btnPri}`} onClick={onClose} autoFocus>Got it</button></div>
      </div>
    </div>
  )
}

/** First time in the Deck: one line about hpx open, dismissed for good. */
export function SendFileTip({ onHelp }: { onHelp: () => void }) {
  const [show, setShow] = useState(false)
  useEffect(() => { setShow(localStorage.getItem('hpx.deck.sendTipSeen') !== '1') }, [])
  if (!show) return null
  const done = () => { localStorage.setItem('hpx.deck.sendTipSeen', '1'); setShow(false) }
  return (
    <div role="note" aria-label="Tip: send a file to your screen" className="absolute bottom-3 left-3 z-20 flex max-w-[26rem] items-start gap-2 rounded-md border p-2.5 text-[12.5px] shadow-lg" style={{ borderColor: 'var(--accent)', background: 'var(--surface)', color: 'var(--text-soft)' }}>
      <span>New: type <code className="rounded px-1 font-mono" style={{ background: 'var(--surface-hi)', color: 'var(--text-bright)' }}>hpx open report.pdf</code> on a host to see the file here: photos, PDFs, Word, Excel. It opens in a panel beside the terminal.</span>
      <div className="flex flex-shrink-0 flex-col gap-1">
        <button className={`${styles.btn} ${styles.btnPri}`} onClick={() => { done(); onHelp() }}>How</button>
        <button className={styles.btn} onClick={done} aria-label="Dismiss the tip">×</button>
      </div>
    </div>
  )
}

export type SshApp = 'juicessh' | 'termius' | 'other'

/** On a phone the Deck has no terminal: it hands the host to the person's SSH app, and keeps Files and the viewers. */
export function PhoneHostCard({ address, port, user, jumpName, onFiles, onDesktop }: { address: string | null; port: number; user?: string; jumpName?: string; onFiles?: () => void; onDesktop?: () => void }) {
  const [app, setApp] = useState<SshApp>('other')
  const [android, setAndroid] = useState(false)
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    setApp((localStorage.getItem('hpx.deck.sshApp') as SshApp) || (/Android/i.test(navigator.userAgent) ? 'juicessh' : 'other'))
    setAndroid(/Android/i.test(navigator.userAgent))
  }, [])
  const pick = (a: SshApp) => { setApp(a); localStorage.setItem('hpx.deck.sshApp', a) }
  const links = address ? sshLinks(user, address, port) : null
  const priv = address ? isPrivateAddress(address) : false
  const addr = address ? `${user ? `${user}@` : ''}${address}${port !== 22 ? ` -p ${port}` : ''}` : ''
  const copy = async () => { try { await navigator.clipboard.writeText(addr); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch { /* the address is on screen */ } }
  const linkBtn = `${styles.btn} !inline-flex !h-10 items-center justify-center no-underline`
  return (
    <div className="mt-5 rounded-md border p-3 text-[13px]" style={{ borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }} aria-label="Connect from this phone">
      {!links ? <p>This host has no address the Deck knows, so an SSH app cannot be pointed at it.</p> : (
        <>
          <p className="font-mono text-[12.5px]" style={{ color: 'var(--text-bright)' }}>{addr}</p>
          <div className="mt-2 grid gap-2">
            {android && app === 'juicessh' && <a className={`${linkBtn} ${styles.btnPri}`} href={links.juice}>Open in JuiceSSH</a>}
            <a className={`${linkBtn} ${!(android && app === 'juicessh') ? styles.btnPri : ''}`} href={links.plain}>{app === 'termius' ? 'Open in Termius' : android && app === 'juicessh' ? 'Open in another SSH app' : 'Open in SSH app'}</a>
            <button className={`${styles.btn} !h-10`} onClick={copy}>{copied ? 'Copied' : 'Copy address'}</button>
          </div>
          {priv && <p className="mt-2 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>A private address: works on your home network or VPN.</p>}
          {jumpName && <p className="mt-1 text-[12px]" style={{ color: 'var(--warn)' }}>The Deck reaches this host through {jumpName}. An SSH-app link cannot carry a jump host: set it up in the app.</p>}
          <p className="mt-1 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>No password or key is in the link: the app uses its own saved login or asks.</p>
          <label className="mt-2 flex items-center gap-2 text-[12px]"><span style={{ color: 'var(--text-dim)' }}>Preferred SSH app</span>
            <select value={app} onChange={e => pick(e.target.value as SshApp)} className="rounded border bg-transparent px-1.5 py-1" style={{ borderColor: 'var(--border-strong)', color: 'var(--text)' }}>
              <option value="juicessh" style={{ background: 'var(--surface)' }}>JuiceSSH</option>
              <option value="termius" style={{ background: 'var(--surface)' }}>Termius</option>
              <option value="other" style={{ background: 'var(--surface)' }}>Other (plain ssh://)</option>
            </select></label>
        </>
      )}
      {onFiles && <button className={`${styles.btn} !h-10 mt-3 w-full`} onClick={onFiles}>Files</button>}
      {onDesktop && <button className={`${styles.btn} !h-10 mt-2 w-full`} onClick={onDesktop}>Desktop</button>}
      <p className="mt-3 text-[12px]" style={{ color: 'var(--text-dimmer)' }}>The terminal is on desktop and tablet.</p>
    </div>
  )
}
