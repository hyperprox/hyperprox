'use client'

// =============================================================================
//  HyperProx — Deck
//  A terminal for every host on the cluster, plus anything else you add.
//
//  Panes stay mounted when you switch tabs. Hiding a pane rather than
//  unmounting it is what keeps the socket — and the scrollback — alive; the
//  work itself is in tmux on the host either way.
// =============================================================================

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { TerminalPane, type PaneState } from '@/components/terminal/TerminalPane'
import { AddHostDialog, ConnectDialog, SaveLayoutDialog, type CredentialDraft } from '@/components/terminal/TerminalDialogs'
import { HostPalette, type PaletteRemote } from '@/components/terminal/HostPalette'
import { RemoteAccessDialog, type RemoteAccessTarget } from '@/components/terminal/RemoteAccessDialog'
import { HostKeyPanel, type HostKeyChange } from '@/components/terminal/HostKeyPanel'
import { KeyFixDialog, KeyFixPanel } from '@/components/terminal/KeyFixPanel'
import { useSession } from '@/lib/session'
import { atLeast, failureText } from '@/lib/api'
import { askConfirm } from '@/lib/confirm-bus'
import { alpha } from '@/lib/theme'
import { styles } from '@/components/visual/kit'
import { collectDropped, downloadUrl, broadcastable, forgetsCwd, type Picked } from '@/lib/deck/files'
import { FileViewer, type ViewTarget } from '@/components/terminal/FileViewer'
import { HelperPrompt, OfferCards, PhoneHostCard, SendFileHelp, SendFileTip, type HelperAsk, type PendingOffer } from '@/components/terminal/FileOffers'
import { FileDock } from '@/components/terminal/FileDock'
import { DiscardDialog } from '@/components/terminal/FileEditor'
import { DOCK_DEFAULT, DOCK_MIN, clampDock, offerRoute, pushDock, type DockState } from '@/lib/deck/dock'
import { filesFor, checkHelperOnce, rememberHelperInstalled, rememberHelperLater } from '@/lib/deck/helper'
import { offerDecision, parseHpxOsc, parseItermFile, rateLimiter } from '@/lib/deck/viewer'
import { PopPanel } from '@/components/Popover'
import { NodeLoginAction } from '@/components/vault/NodeLoginAction'
import { SessionTree } from '@/components/terminal/SessionTree'
import { ImportDialog } from '@/components/terminal/ImportDialog'
import { SessionDetails } from '@/components/terminal/SessionDetails'
import { AppearanceMenu } from '@/components/terminal/AppearanceMenu'
import { FilesPanel } from '@/components/terminal/FilesPanel'
import { SnippetsPanel } from '@/components/terminal/SnippetsPanel'
import type { HostSettings } from '@/components/terminal/SessionDetails'
import { DEFAULT_APPEARANCE, loadAppearance, saveAppearance, reconnectDelay, RECONNECT_MAX, type Appearance } from '@/lib/deck/appearance'
import { emptyMeta, normaliseMeta, setFolder, setTags, toggleFavourite, touchRecent, type SessionMeta } from '@/lib/deck/meta'
import { findEntry, type DeckAction, type DeckEntry, type SessionSource } from '@/lib/deck/sources'
import { matchDesktop, type MeshDevice } from '@/lib/deck/desktop'
import { DesktopDock, type DesktopTarget } from '@/components/terminal/DesktopDock'
import { NO_DESKTOP, hostDesktop, isProxmoxGuestId } from '@/lib/deck/console'
import { meshcentralProvider as meshProvider } from '@/lib/deck/remote-desktop'

/** The narrowest the terminal column gets when the file panel opens beside it. */
const TERMINAL_MIN = 520

interface TerminalHost {
  id: string; name: string; vmid: number; node: string
  type: 'lxc' | 'qemu' | 'manual' | 'node'; status: string
  ip: string | null; port?: number; hasCredential: boolean
  source: 'cluster' | 'manual' | 'plugin' | 'remote'
  tmux?: boolean
  hint?: string
  remote?: { clusterId: string; clusterName: string; access: boolean }
  /** Network-card MAC addresses, for finding the guest's MeshCentral desktop. */
  macs?: string[]
}

interface RemoteCluster extends PaletteRemote {
  hosts: Array<{ id: string; name: string; vmid: number; node: string; type: 'node' | 'lxc' | 'qemu'; status: string; access: boolean; hint?: string }>
}

interface AttachInfo {
  persistent: boolean; session?: string
  hostKeyLearned?: boolean; fingerprint?: string
}

interface TmuxSession {
  name: string; windows: number; attached: number; created: number; activity: number
}

function ago(epoch: number): string {
  if (!epoch) return ''
  const s = Math.max(0, Math.floor(Date.now() / 1000) - epoch)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

interface Session {
  key:     string          // unique per tab, so one host can be opened twice
  tmux:    string          // tmux session on the host — distinct per pane
  host:    TerminalHost
  address: string
  port:    number
  attempt: number
  state:   PaneState
  detail?: string
  attach:  AttachInfo | null
  /** The host offered a different key from the pinned one; the panel checks it with Proxmox. */
  hostKey?: HostKeyChange | null
  /** Every saved key was refused: the refusal, shown with what HyperProx can do about it (add its key, or the command). */
  keyRefused?: string | null
}

const BORDER = 'var(--border)'
const ACCENT = 'var(--accent)'

const STATE_STYLE: Record<PaneState, { label: string; color: string; dot: string }> = {
  idle:       { label: 'No session',   color: 'var(--text-dim)', dot: 'var(--text-dimmer)' },
  connecting: { label: 'Connecting',   color: 'var(--warn)', dot: 'var(--warn)' },
  ready:      { label: 'Connected',    color: 'var(--good)', dot: 'var(--good)' },
  closed:     { label: 'Disconnected', color: 'var(--text-muted)', dot: 'var(--text-dim)' },
  dropped:    { label: 'Connection lost', color: 'var(--warn)', dot: 'var(--warn)' },
  error:      { label: 'Failed',       color: 'var(--crit)', dot: 'var(--crit)' },
}

type ViewMode = 'tabs' | 'cols' | 'rows' | 'grid'

interface SavedLayout {
  id: string; name: string; view: ViewMode
  panes: Array<{ hostId: string; name: string; address: string; port: number }>
}

// How each mode arranges the open panes. Every pane is live in all of them —
// only `tabs` hides the inactive ones.
const GRID: Record<ViewMode, React.CSSProperties> = {
  tabs: { display: 'block' },
  cols: { display: 'grid', gridAutoFlow: 'column', gridAutoColumns: 'minmax(0, 1fr)' },
  rows: { display: 'grid', gridAutoFlow: 'row',    gridAutoRows:    'minmax(0, 1fr)' },
  grid: { display: 'grid', gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', gridAutoRows: 'minmax(0, 1fr)' },
}

const VIEW_LABEL: Record<ViewMode, string> = {
  tabs: 'One at a time',
  cols: 'Side by side',
  rows: 'Stacked',
  grid: 'Grid',
}

function ViewIcon({ mode }: { mode: ViewMode }) {
  const common = { viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, width: 13, height: 13 }
  if (mode === 'tabs') return <svg {...common}><rect x="1.5" y="3.5" width="13" height="9" rx="1" /><path d="M1.5 6.5h13" /></svg>
  if (mode === 'cols') return <svg {...common}><rect x="1.5" y="2.5" width="13" height="11" rx="1" /><path d="M8 2.5v11" /></svg>
  if (mode === 'rows') return <svg {...common}><rect x="1.5" y="2.5" width="13" height="11" rx="1" /><path d="M1.5 8h13" /></svg>
  return <svg {...common}><rect x="1.5" y="2.5" width="13" height="11" rx="1" /><path d="M8 2.5v11M1.5 8h13" /></svg>
}

function TreeToggle({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button onClick={onClick} aria-pressed={open} aria-label={open ? 'Hide the session list' : 'Show the session list'}
      title={open ? 'Hide sessions ( / to search )' : 'Show sessions ( / to search )'}
      className="flex flex-shrink-0 items-center gap-1.5 self-stretch px-3 transition-colors hover:bg-hover focus-visible:outline focus-visible:outline-1 focus-visible:outline-[var(--accent)]"
      style={{ color: open ? ACCENT : 'var(--text-dim)' }}>
      <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} aria-hidden>
        <rect x="1.5" y="2.5" width="13" height="11" rx="1" /><path d="M6 2.5v11" />
      </svg>
      <span className="hidden font-display text-[12px] font-semibold uppercase sm:inline" style={{ letterSpacing: '.12em' }}>Sessions</span>
    </button>
  )
}

let tabSeq = 0

export default function TerminalPage() {
  const { role } = useSession()
  const admin = atLeast(role, 'admin')
  const [hosts,     setHosts]     = useState<TerminalHost[]>([])
  const [loading,   setLoading]   = useState(true)
  const [notice,    setNotice]    = useState<string | null>(null)
  const [palette,   setPalette]   = useState(false)
  // Two 80-column shells side by side on a phone is two unreadable shells. The
  // panes stay connected either way; this only decides what is shown.
  const [narrow,    setNarrow]    = useState(false)
  const [hasShared, setHasShared] = useState(false)

  // Connected remote servers, each under its own heading. Read again whenever the palette opens, the window regains
  // focus and once a minute, so a server added or removed elsewhere appears or goes without a reload.
  const [remotes,    setRemotes]    = useState<RemoteCluster[]>([])
  const [accessFor,  setAccessFor]  = useState<RemoteAccessTarget | null>(null)
  /** A "Refused" row's "Add HyperProx's key" in the host picker: the host, and the check's reason. */
  const [keyFixFor,  setKeyFixFor]  = useState<{ host: TerminalHost; reason?: string } | null>(null)
  const loadRemotes = useCallback(async (fresh = false) => {
    try {
      const res = await fetch(`/api/terminal/remote-clusters${fresh ? '?fresh=1' : ''}`).then(r => r.json())
      if (res.success) setRemotes(res.data)
    } catch { /* the remote list is read again shortly; the home hosts never wait for it */ }
  }, [])
  useEffect(() => {
    void loadRemotes()
    const t = setInterval(() => void loadRemotes(), 60_000)
    const f = () => void loadRemotes()
    window.addEventListener('focus', f)
    return () => { clearInterval(t); window.removeEventListener('focus', f) }
  }, [loadRemotes])
  const remoteHosts: TerminalHost[] = useMemo(() => remotes.flatMap(r => r.hosts.map(h => ({
    id: h.id, name: h.name, vmid: h.vmid, node: h.node, type: h.type, status: h.status, ip: null, hasCredential: h.access,
    source: 'remote' as const, hint: h.hint, tmux: h.type === 'node', remote: { clusterId: r.id, clusterName: r.name, access: h.access },
  }))), [remotes])
  const allHosts = useMemo(() => [...hosts, ...remoteHosts], [hosts, remoteHosts])
  useEffect(() => { if (palette) void loadRemotes() }, [palette, loadRemotes])

  // -- Session tree -----------------------------------------------------------
  const [meta,       setMeta]       = useState<SessionMeta>(emptyMeta)
  const metaRef = useRef<SessionMeta>(meta)
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const [query,      setQuery]      = useState('')
  const [detailsId,  setDetailsId]  = useState<string | null>(null)
  const [treeOpen,   setTreeOpen]   = useState(true)
  const searchRef = useRef<HTMLInputElement>(null)
  // The file panel: open or closed, and the folder last shown for each host (so switching tabs keeps your place).
  const [sidePanel, setSidePanel] = useState<'files' | 'snippets' | null>(null)
  const filesOpen = sidePanel === 'files'
  const setFilesOpen = (f: boolean | ((v: boolean) => boolean)) => setSidePanel(cur => ((typeof f === 'function' ? f(cur === 'files') : f) ? 'files' : cur === 'files' ? null : cur))
  const sends = useRef<Record<string, (text: string, enter: boolean, raw?: boolean) => void>>({})
  // Broadcast: what is typed in the active pane also goes to the other panes on screen. Off by default, and amber while on.
  const [broadcast, setBroadcast] = useState(false)
  const [coarse, setCoarse] = useState(false)
  useEffect(() => { const m = window.matchMedia('(pointer: coarse)'); const f = () => setCoarse(m.matches); f(); m.addEventListener('change', f); return () => m.removeEventListener('change', f) }, [])
  // Phones get no terminal (an SSH app does that better): the session tree, a host card that hands off to the SSH app,
  // and Files with the viewers. A phone is under 640 px, or a touch screen under 768 px. Tablets and desktops are unchanged.
  const [small, setSmall] = useState(false)
  useEffect(() => { const m = window.matchMedia('(max-width: 639px)'); const f = () => setSmall(m.matches); f(); m.addEventListener('change', f); return () => m.removeEventListener('change', f) }, [])
  const phone = small || (coarse && narrow)
  const [phoneFiles, setPhoneFiles] = useState<{ id: string; name: string } | null>(null)

  // Files a host sends to the screen (hpx open, or iTerm2's inline file), the viewer, and the help for it.
  const [offers, setOffers] = useState<PendingOffer[]>([])
  const [viewer, setViewer] = useState<{ target: ViewTarget; maxMB: number } | null>(null)
  const [sendHelp, setSendHelp] = useState(false)
  const [installing, setInstalling] = useState(false)
  const [toast, setToast] = useState<string | null>(null)
  // How long the next toast stays: 9 s, or 3 s for a quiet one ("hpx updated").
  const toastMs = useRef(9000)
  const quietToast = (text: string) => { toastMs.current = 3000; setToast(text) }
  useEffect(() => { if (!toast) return; const ms = toastMs.current; toastMs.current = 9000; const t = setTimeout(() => setToast(null), ms); return () => clearTimeout(t) }, [toast])
  const offerLimits = useRef<Record<string, () => boolean>>({})
  const fileSettings = useRef<Record<string, Promise<HostSettings>>>({})
  const settingsFor = (hostId: string): Promise<HostSettings> =>
    (fileSettings.current[hostId] ??= fetch(`/api/terminal/host-settings/${encodeURIComponent(hostId)}`).then(r => r.json()).then(r => (r.success ? r.data : {})).catch(() => ({})))
  // Files dropped on a pane, and the folder each shell last reported (OSC 7).
  const [incoming, setIncoming] = useState<{ id: number; picked: Promise<Picked[]>; dir?: string } | null>(null)
  const [paneDrag, setPaneDrag] = useState<string | null>(null)
  const cwds = useRef<Record<string, string>>({})

  // The file panel on the right: what hpx open opened, with its history, and how wide the person left it.
  const [dock, setDock] = useState<DockState | null>(null)
  // Unsaved edits in the editor: anything that would replace or close the panel asks first. Nothing is saved by asking.
  const dockDirty = useRef(false)
  const [discard, setDiscard] = useState<{ name: string; go: () => void } | null>(null)
  const guardDock = useCallback((go: () => void) => {
    if (!dockDirty.current) return go()
    setDiscard({ name: (dock?.items[dock.index]?.name) ?? 'this file', go })
  }, [dock])
  const onDockDirty = useCallback((d: boolean) => { dockDirty.current = d }, [])
  const [dockWidth, setDockWidth] = useState(DOCK_DEFAULT)
  useEffect(() => { setDockWidth(clampDock(Number(localStorage.getItem('hpx.deck.dockWidth')) || DOCK_DEFAULT, window.innerWidth)) }, [])
  // The terminal keeps at least TERMINAL_MIN beside the panel, the session tree and the Files or Snippets panel.
  const [winWidth, setWinWidth] = useState(1920)
  useEffect(() => { const f = () => setWinWidth(window.innerWidth); f(); window.addEventListener('resize', f); return () => window.removeEventListener('resize', f) }, [])
  const changeDockWidth = useCallback((w: number) => { setDockWidth(w); localStorage.setItem('hpx.deck.dockWidth', String(w)) }, [])
  // MeshCentral desktops: the machines HyperProx's MeshCentral login can reach (null until read, or when MeshCentral
  // is not connected), and the desktop open in the right-hand panel.
  const [meshDevices, setMeshDevices] = useState<MeshDevice[] | null>(null)
  const [desktop, setDesktop] = useState<DesktopTarget | null>(null)
  // Whether the MeshCentral plug-in is set up: until it is (or when it never is), nothing of MeshCentral's is called.
  const [meshAvailable, setMeshAvailable] = useState<boolean | null>(null)
  useEffect(() => {
    let stop = false, t: ReturnType<typeof setInterval> | undefined
    void meshProvider.available().then(ok => {
      if (stop) return
      setMeshAvailable(ok)
      if (!ok) return
      const read = () => meshProvider.devices().then(d => { if (!stop) setMeshDevices(d) }).catch(() => {})
      void read()
      t = setInterval(read, 60_000)
    })
    return () => { stop = true; if (t) clearInterval(t) }
  }, [])
  const openDesktop = useCallback(async (host: { id: string; name: string; macs?: string[] }, linkOverride?: string) => {
    const devices = meshDevices ?? []
    const link = linkOverride ?? (await settingsFor(host.id))?.desktop
    // The desktop takes the right-hand panel: an editor with unsaved changes asks first.
    guardDock(() => setDesktop({ hostId: host.id, hostName: host.name, match: matchDesktop(host, devices, link) }))
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meshDevices, guardDock])
  // A machine with no desktop offers its terminal: the Deck host's own session.
  const terminalFor = useCallback((hostId: string) => {
    const host = allHosts.find(h => h.id === hostId)
    if (host) openRef.current(host)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allHosts])
  const linkDesktop = useCallback(async (hostId: string, deviceId: string) => {
    const cur = await fetch(`/api/terminal/host-settings/${encodeURIComponent(hostId)}`).then(r => r.json())
    const res = await fetch(`/api/terminal/host-settings/${encodeURIComponent(hostId)}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...(cur?.success ? cur.data : {}), desktop: deviceId }),
    }).then(r => r.json())
    if (!res?.success) throw new Error(res?.error ?? 'The link could not be saved.')
    delete fileSettings.current[hostId]
    const host = allHosts.find(h => h.id === hostId)
    if (host) void openDesktop(host, deviceId)
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allHosts, openDesktop])

  // When the person last pressed Enter in each pane: an hpx open they just typed opens with no prompt; anything else asks.
  const lastEnter = useRef<Record<string, number>>({})

  // A host asked to send a file. Ignored while broadcast is on (the sequence could come from any pane) and from a pane
  // that is not the one being worked in; at most 3 per pane per 10 s. hpx open's nonce is checked against the one-time
  // offer file on the host before anything is shown, so text that merely contains the sequence does nothing. A type the
  // panel shows opens in it at once; anything else is a Save / Ignore card, and nothing downloads without that click.
  const handleOffer = async (sess: Session, kind: 'hpx' | 'iterm', data: string) => {
    if (broadcast || sess.key !== activeKey || !filesFor(sess.host)) return
    const allow = (offerLimits.current[sess.key] ??= rateLimiter(3, 10_000))
    if (!allow()) return
    const hostId = sess.host.id
    const st = await settingsFor(hostId)
    let o: Omit<PendingOffer, 'kind' | 'canOpen' | 'risky'>
    if (kind === 'hpx') {
      const nonce = parseHpxOsc(data)
      if (!nonce) return
      const r = await fetch(`/api/terminal/sftp/${encodeURIComponent(hostId)}/offer`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ nonce }) }).then(x => x.json()).catch(() => null)
      if (!r?.success) { if (r?.error) setNotice(r.error); return }
      o = { id: Date.now() + Math.random(), hostId, hostName: sess.host.name, name: r.data.name, size: r.data.size, path: r.data.path, action: r.data.action }
    } else {
      const f = parseItermFile(data, Math.min(st.viewMaxMB ?? 50, 8) * 1024 * 1024)
      if (f === 'too-big') { setNotice(`${sess.host.name} tried to send a file through the terminal that is over the 8 MB limit for that. Use hpx open, or Files.`); return }
      if (!f) return
      o = { id: Date.now() + Math.random(), hostId, hostName: sess.host.name, name: f.name, size: f.bytes.length, blob: new Blob([f.bytes as BlobPart]), action: 'open' }
    }
    const d = offerDecision(o.name, o.size, st, o.action)
    const full: PendingOffer = { ...o, kind: d.kind, canOpen: d.canOpen, risky: d.risky }
    if (o.path && offerRoute(d, o.action, phone, Date.now() - (lastEnter.current[sess.key] ?? -Infinity)) === 'dock') {
      // An hpx edit offer only opens the editor; it never saves. A file already being edited with changes is not replaced unasked.
      guardDock(() => setDock(prev => pushDock(prev, { hostId, hostName: sess.host.name, path: o.path!, name: o.name, size: o.size, maxMB: st.viewMaxMB ?? 50, ...(o.action === 'edit' ? { mode: 'edit' as const } : {}) })))
      return
    }
    setOffers(prev => [...prev.slice(-3), full])
  }
  const dropOffer = (o: PendingOffer) => setOffers(prev => prev.filter(x => x.id !== o.id))
  const openOffer = (o: PendingOffer, st?: HostSettings) => {
    dropOffer(o)
    if (o.action === 'edit' && o.path) { editFile(o.hostId, o.path, o.name, o.size); return }
    void (st ? Promise.resolve(st) : settingsFor(o.hostId)).then(s => setViewer({ target: { hostId: o.hostId, path: o.path, name: o.name, size: o.size, blob: o.blob }, maxMB: s.viewMaxMB ?? 50 }))
  }
  const saveOffer = (o: PendingOffer) => {
    dropOffer(o)
    const a = document.createElement('a')
    if (o.blob) { a.href = URL.createObjectURL(o.blob); a.download = o.name; setTimeout(() => URL.revokeObjectURL(a.href), 10_000) }
    else if (o.path) a.href = downloadUrl(o.hostId, o.path)
    a.click()
  }
  // Edit in the panel on the right: from Files (right-click), the viewer's Edit button, or an hpx edit card.
  const editFile = (hostId: string, path: string, name: string, size: number) => {
    if (phone) return
    guardDock(() => { setViewer(null); setDock(prev => pushDock(prev, { hostId, hostName: allHosts.find(h => h.id === hostId)?.name ?? sessions.find(x => x.host.id === hostId)?.host.name ?? hostId, path, name, size, maxMB: 50, mode: 'edit' })) })
  }
  const viewFile = (hostId: string, path: string, name: string, size: number) =>
    void settingsFor(hostId).then(s => setViewer({ target: { hostId, path, name, size }, maxMB: s.viewMaxMB ?? 50 }))
  // Install only on a click. Reported as working only when a login shell on the host finds it; otherwise the exact
  // command to run is shown.
  const installHelper = async (host: TerminalHost) => {
    setInstalling(true)
    try {
      const r = await fetch(`/api/terminal/sftp/${encodeURIComponent(host.id)}/helper`, { method: 'POST' }).then(x => x.json())
      if (!r.success) return setNotice(`hpx could not be installed on ${host.name}: ${r.error}`)
      setSendHelp(false); setHelperAsk(null)
      rememberHelperInstalled(host.id)
      if (r.data.verified === false || r.data.command) setNotice(`${host.name}: ${r.data.words}`)
      else setToast(`${host.name}: ${r.data.words}`)
    } catch (e) { setNotice(`hpx could not be installed: ${failureText(e)}`) } finally { setInstalling(false) }
  }

  // The first time a pane on a host connects in this page session, the host is probed once (lib/deck/helper.ts): an
  // older hpx of ours is updated quietly, a missing one gets "Enable hpx on this host?" (Install / Not now, for this
  // browser session / Never for this host). People who may not install are never asked and nothing is updated for them.
  const [helperAsk, setHelperAsk] = useState<HelperAsk | null>(null)
  const checkHelper = async (host: TerminalHost) => {
    if (phone || !filesFor(host)) return
    const url = `/api/terminal/sftp/${encodeURIComponent(host.id)}/helper`
    await checkHelperOnce(host.id, {
      canInstall: atLeast(role, 'operator'),
      status: () => fetch(url).then(x => x.json()).then(r => (r?.success ? r.data : null)),
      update: () => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ update: true }) })
        .then(x => x.json()).then(r => r?.success === true),
      ask: reason => setHelperAsk(cur => cur ?? { hostId: host.id, hostName: host.name, reason }),
      toast: quietToast,
    })
  }
  const answerHelper = async (ask: HelperAsk, choice: 'install' | 'later' | 'never') => {
    setHelperAsk(null)
    const host = allHosts.find(h => h.id === ask.hostId) ?? sessions.find(x => x.host.id === ask.hostId)?.host
    if (choice === 'install') { if (host) await installHelper(host); return }
    if (choice === 'later') rememberHelperLater(ask.hostId)
    const r = await fetch(`/api/terminal/sftp/${encodeURIComponent(ask.hostId)}/helper-choice`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ choice }) }).then(x => x.json()).catch(() => null)
    if (choice === 'never' && !r?.success) setNotice(`Your answer for ${ask.hostName} could not be saved${r?.error ? `: ${r.error}` : ''}. The Deck may ask again.`)
  }
  const [hostSettings, setHostSettings] = useState<{ id: string; data: HostSettings } | null>(null)
  const filePaths = useRef<Record<string, string>>({})

  // Terminal look and mouse habits: remembered in this browser, applied to every open pane at once.
  const [appearance, setAppearance] = useState<Appearance>(DEFAULT_APPEARANCE)
  useEffect(() => { setAppearance(loadAppearance()) }, [])
  const changeAppearance = useCallback((patch: Partial<Appearance>) => {
    setAppearance(prev => { const next = { ...prev, ...patch }; saveAppearance(next); return next })
  }, [])

  useEffect(() => {
    fetch('/api/terminal/session-meta').then(r => r.json()).then(res => {
      if (res.success) { metaRef.current = normaliseMeta(res.data); setMeta(metaRef.current) }
    }).catch(() => { /* favourites and folders are a convenience; the hosts still list */ })
  }, [])

  // Imports write folders on the server: take the server's copy, dropping any pending local write of the old one.
  const reloadMeta = useCallback(async () => {
    if (saveTimer.current) { clearTimeout(saveTimer.current); saveTimer.current = null }
    const res = await fetch('/api/terminal/session-meta').then(r => r.json()).catch(() => null)
    if (res?.success) { metaRef.current = normaliseMeta(res.data); setMeta(metaRef.current) }
  }, [])

  // Change the saved-session bookkeeping now, write it to the server a moment later (one write for a burst).
  const updateMeta = useCallback((fn: (m: SessionMeta) => SessionMeta) => {
    const next = fn(metaRef.current)
    metaRef.current = next
    setMeta(next)
    if (saveTimer.current) clearTimeout(saveTimer.current)
    saveTimer.current = setTimeout(() => {
      fetch('/api/terminal/session-meta', { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(metaRef.current) })
        .then(r => r.json()).then(res => { if (!res.success) setNotice(`Your favourites and folders could not be saved: ${res.error}`) })
        .catch(e => setNotice(`Your favourites and folders could not be saved: ${failureText(e)}`))
    }, 400)
  }, [])

  /** False when the host surely has no screen (a container, or a MeshCentral agent that says so): no Desktop offered. */
  const hasDesktop = (h: { id: string; name: string; macs?: string[] }) => hostDesktop(h.id, matchDesktop(h, meshDevices ?? [])) !== 'no'

  const entryOf = (h: TerminalHost): DeckEntry => ({
    id: h.id, sourceId: h.source === 'remote' ? 'remote' : h.source === 'manual' ? 'manual' : 'cluster', name: h.name,
    group: h.source === 'manual' ? 'Hosts' : h.source === 'remote' ? (h.remote?.clusterName ?? 'Remote server') : h.source === 'plugin' ? 'From plug-ins' : h.node,
    kind: h.type, status: h.status || 'unknown', address: h.ip, port: h.port ?? 22,
    subtitle: h.type === 'lxc' ? `CT ${h.vmid}${h.ip ? ` · ${h.ip}` : ''}` : h.type === 'qemu' ? `VM ${h.vmid}${h.ip ? ` · ${h.ip}` : ''}`
      : h.type === 'node' ? (h.remote ? 'node' : h.ip ?? 'node') : h.ip ? `${h.ip}:${h.port ?? 22}` : h.hint,
    needsSetup: !h.hasCredential || (h.source !== 'remote' && !h.ip),
    // A VM has a screen (its console, unless its display is off); other hosts only through a MeshCentral agent with a
    // screen. A container, or a machine whose agent says it has no screen, is offered its terminal only.
    actions: (meshDevices || isProxmoxGuestId(h.id)) && hasDesktop(h) ? ['terminal', 'desktop'] : ['terminal'],
  })

  // Each kind of host is one source. A device source (remote desktop, files) is one more entry here with the same
  // shape; the tree and the details pane do not change.
  const sources: SessionSource[] = useMemo(() => {
    const pick = (f: (h: TerminalHost) => boolean) => allHosts.filter(f).map(entryOf)
    const openHost = (entry: DeckEntry, action: DeckAction) => {
      if (action === 'desktop') {
        const host = allHosts.find(h => h.id === entry.id)
        if (host) void openDesktop(host)
        return !!host
      }
      if (action !== 'terminal') return false
      const host = allHosts.find(h => h.id === entry.id)
      if (host) openRef.current(host)
      return !!host
    }
    return [
      { id: 'cluster', label: 'Proxmox cluster',  order: 0, loading, entries: pick(h => h.source === 'cluster' || h.source === 'plugin'), open: openHost },
      { id: 'manual',  label: 'Added by hand',    order: 1, loading, emptyHint: 'A router, a NAS, a VPS: add one with the plus above.', entries: pick(h => h.source === 'manual'), open: openHost },
      { id: 'remote',  label: 'Remote servers',   order: 2, entries: pick(h => h.source === 'remote'), open: openHost },
      // Every machine MeshCentral lists, for screens that are not a Deck host (a laptop, a front-desk PC).
      { id: 'meshcentral', label: 'MeshCentral desktops', order: 3, entries: (meshDevices ?? []).map(d => ({
          id: `mesh:${d.id}`, sourceId: 'meshcentral', name: d.name, group: d.group, kind: 'device' as const,
          status: d.online ? 'running' : 'stopped', address: null, port: 0,
          subtitle: d.desktop === 'no' ? `${d.os ?? 'No desktop'} · terminal only` : d.os ?? undefined,
          // A machine with no screen offers MeshCentral's terminal instead of a desktop.
          actions: d.desktop === 'no' ? (d.terminal !== false ? ['terminal' as const] : []) : ['desktop' as const, ...(d.terminal ? ['terminal' as const] : [])],
        })),
        open: (entry: DeckEntry, action: DeckAction) => {
          const d = (meshDevices ?? []).find(x => `mesh:${x.id}` === entry.id)
          if (!d) return false
          if (action === 'terminal') { meshProvider.openTerminal(d).catch((e: any) => setNotice(`MeshCentral's terminal could not be opened: ${e?.message ?? e}`)); return true }
          guardDock(() => setDesktop({ hostId: null, hostName: d.name, match: { device: d, by: 'link' } }))
          return true
        } },
    ]
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allHosts, loading, meshDevices, openDesktop])
  const openRef = useRef<(h: TerminalHost) => void>(() => {})

  const [sessions,  setSessions]  = useState<Session[]>([])
  const [activeKey, setActiveKey] = useState<string | null>(null)

  const [credentialFor, setCredentialFor] = useState<TerminalHost | null>(null)
  const [addingHost,    setAddingHost]    = useState(false)
  const [importing,     setImporting]     = useState(false)

  const [view,          setView]          = useState<ViewMode>('tabs')
  const [layouts,       setLayouts]       = useState<SavedLayout[]>([])
  const [savingLayout,  setSavingLayout]  = useState(false)
  const [layoutMenu,    setLayoutMenu]    = useState(false)
  const layoutBtn = useRef<HTMLButtonElement>(null)
  const loginBtn = useRef<HTMLButtonElement>(null)
  const [loginMenu, setLoginMenu] = useState(false)

  const active = sessions.find(s => s.key === activeKey) ?? null

  // -- Load -------------------------------------------------------------------
  const load = useCallback(async () => {
    try {
      const [hostRes, credRes] = await Promise.all([
        fetch('/api/terminal/hosts').then(r => r.json()),
        fetch('/api/terminal/credentials').then(r => r.json()),
      ])
      if (!hostRes.success) throw new Error(hostRes.error ?? 'The host list could not be loaded')
      setHosts(hostRes.data)
      setHasShared(!!credRes?.data?.shared)
      setNotice(null)
    } catch (e: any) {
      setNotice(failureText(e))
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { load() }, [load])

  const loadLayouts = useCallback(async () => {
    try {
      const res = await fetch('/api/terminal/layouts').then(r => r.json())
      if (res.success) setLayouts(res.data)
    } catch { /* the layout list is a convenience, never a blocker */ }
  }, [])
  useEffect(() => { loadLayouts() }, [loadLayouts])

  // ?open=<host id> — how Infrastructure's Console button lands here.
  // Read from location rather than useSearchParams: the latter forces this
  // statically-rendered page into a Suspense boundary and fails the build.
  const [pendingOpen, setPendingOpen] = useState<string | null>(null)
  useEffect(() => {
    const id = new URLSearchParams(window.location.search).get('open')
    if (id) {
      setPendingOpen(id)
      window.history.replaceState({}, '', '/terminal')
    }
  }, [])

  // ?desktop=<MeshCentral node id> — how the MeshCentral page's Open desktop lands here.
  const [pendingDesktop, setPendingDesktop] = useState<{ id: string; server?: string } | null>(null)
  const [confirmDesktop, setConfirmDesktop] = useState<MeshDevice | null>(null)
  useEffect(() => {
    const q = new URLSearchParams(window.location.search)
    const id = q.get('desktop')
    if (id) { setPendingDesktop({ id, server: q.get('server') ?? undefined }); window.history.replaceState({}, '', '/terminal') }
  }, [])
  useEffect(() => {
    if (!pendingDesktop) return
    if (meshAvailable === false) { setPendingDesktop(null); return setNotice('No remote-desktop plug-in is set up, so that machine cannot be opened here.') }
    if (!meshDevices) return
    const d = meshDevices.find(x => x.id === pendingDesktop.id && (!pendingDesktop.server || x.server === pendingDesktop.server))
    setPendingDesktop(null)
    if (!d) return setNotice('MeshCentral does not list that machine for HyperProx’s login.')
    // A link can come from anywhere: the person confirms here before any session opens.
    setConfirmDesktop(d)
  }, [pendingDesktop, meshDevices, meshAvailable])

  useEffect(() => {
    if (!pendingOpen || !hosts.length) return
    const host = hosts.find(h => h.id === pendingOpen)
    setPendingOpen(null)
    if (!host) return setNotice(`No host on this cluster matches "${pendingOpen}".`)
    open(host)
  // `open` is recreated each render; depending on it would re-fire this.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pendingOpen, hosts])

  // -- Sessions ---------------------------------------------------------------
  const patch = useCallback((key: string, fields: Partial<Session>) => {
    setSessions(prev => prev.map(s => (s.key === key ? { ...s, ...fields } : s)))
  }, [])

  // A connection that drops under a live session (network blip, API restart) is retried by itself, with a growing wait.
  // The work is in tmux on the host, so reconnecting lands back in it. A shell that ended or a refusal is not retried.
  const retries = useRef<Record<string, number>>({})
  const timers = useRef<Record<string, ReturnType<typeof setTimeout>>>({})
  const stopRetry = (key: string) => { clearTimeout(timers.current[key]); delete timers.current[key]; delete retries.current[key] }
  const onPaneState = (key: string, state: PaneState, detail?: string) => {
    // A new connection may land in a different shell: the folder the old one reported no longer holds.
    if (forgetsCwd(state)) delete cwds.current[key]
    if (state === 'ready') {
      stopRetry(key)
      const sess = sessions.find(x => x.key === key)
      if (sess) void checkHelper(sess.host)
      return patch(key, { state, detail })
    }
    if (state !== 'dropped') return patch(key, { state, detail })
    const n = (retries.current[key] ?? 0) + 1
    if (n > RECONNECT_MAX) { stopRetry(key); return patch(key, { state: 'closed', detail: 'The connection could not be restored. Press Reconnect to try again.' }) }
    retries.current[key] = n
    const wait = reconnectDelay(n)
    patch(key, { state: 'dropped', detail: `Reconnecting in ${Math.round(wait / 1000)} s (try ${n} of ${RECONNECT_MAX})` })
    clearTimeout(timers.current[key])
    timers.current[key] = setTimeout(() => {
      setSessions(prev => prev.map(x => (x.key === key ? { ...x, attempt: x.attempt + 1, attach: null } : x)))
    }, wait)
  }
  const reconnectNow = (sess: Session) => { stopRetry(sess.key); patch(sess.key, { attempt: sess.attempt + 1, attach: null, hostKey: null, keyRefused: null }) }
  useEffect(() => () => { Object.values(timers.current).forEach(clearTimeout) }, [])

  // Two panes on one host must not share a tmux session — tmux mirrors every
  // attached client and sizes to the smallest, so they would show the same
  // shell and fight over the window.
  const nextTmuxName = (hostId: string, current: Session[]) => {
    const used = new Set(current.filter(x => x.host.id === hostId).map(x => x.tmux))
    for (let i = 1; i < 50; i++) {
      const name = i === 1 ? 'terminal' : `terminal-${i}`
      if (!used.has(name)) return name
    }
    return `terminal-${Date.now() % 10000}`
  }

  const openSession = (host: TerminalHost, address: string, port: number, tmuxName?: string) => {
    const key = `${host.id}#${++tabSeq}`
    updateMeta(m => touchRecent(m, host.id))
    setDetailsId(null)
    if (window.matchMedia('(max-width: 767px)').matches) setTreeOpen(false)
    setSessions(prev => [...prev, {
      key, tmux: tmuxName ?? nextTmuxName(host.id, prev), host, address, port,
      attempt: 1, state: 'connecting', attach: null,
    }])
    setActiveKey(key)
  }

  const open = (host: TerminalHost) => {
    if (host.source === 'remote') {
      // No login to type: a remote's access is its own key. Without it the row offers the setup, right here.
      if (!host.hasCredential) {
        if (!admin) return setNotice(`Terminal access for ${host.remote?.clusterName} is not set up yet. An admin can set it up from the host list.`)
        return setAccessFor({ clusterId: host.remote!.clusterId, clusterName: host.remote!.clusterName, node: host.node, mode: 'setup' })
      }
      const again = sessions.find(s => s.host.id === host.id)
      if (again) return setActiveKey(again.key)
      return openSession(host, host.remote?.clusterName ?? '', 22)
    }
    if (!host.hasCredential || !host.ip) return setCredentialFor(host)

    // Clicking a host you already have open focuses that tab rather than
    // stacking duplicates; a second one is still available from the tab bar.
    const existing = sessions.find(s => s.host.id === host.id)
    if (existing) return setActiveKey(existing.key)

    openSession(host, host.ip, host.port ?? 22)
  }

  const closeSession = (key: string) => {
    stopRetry(key)
    setSessions(prev => {
      const next = prev.filter(s => s.key !== key)
      if (key === activeKey) setActiveKey(next.length ? next[next.length - 1].key : null)
      return next
    })
  }

  // On a phone, opening a host shows its card (SSH app, Files) instead of a terminal.
  const openOrCard = (h: TerminalHost) => { if (phone) { setDetailsId(h.id); setTreeOpen(false) } else open(h) }
  openRef.current = openOrCard

  // -- Credentials & hosts ----------------------------------------------------
  const saveCredential = async (draft: CredentialDraft) => {
    const address = draft.address
    const host = credentialFor!
    const res = await fetch(`/api/terminal/credentials/${encodeURIComponent(host.id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(draft),
    }).then(r => r.json())

    if (!res.success) return setNotice(res.error)
    setCredentialFor(null)
    await load()
    openSession({ ...host, ip: address, hasCredential: true }, address, draft.port)
  }

  const forgetCredential = async (host: TerminalHost) => {
    if (!(await askConfirm({ summary: `Forget the saved login for ${host.name}? You will be asked for it again next time.` }))) return
    const res = await fetch(`/api/terminal/credentials/${encodeURIComponent(host.id)}`, { method: 'DELETE' })
      .then(r => r.json())
    if (!res.success) return setNotice(res.error)
    setNotice(`Saved login for ${host.name} removed.`)
    await load()
  }

  // The old manual path: clear the pin, so the next connect learns whatever answers. Admins only, behind a
  // confirm, and audited. A changed key is normally handled by the host key panel instead.
  const forgetHostKey = async (session: Session) => {
    const pin = `${session.address}:${session.port}`
    if (!(await askConfirm({ summary: `Clear the pinned key for ${pin}? The next connection will accept whatever key answers there, unchecked.` }))) return
    const res = await fetch(`/api/terminal/hostkeys/${encodeURIComponent(pin)}`, { method: 'DELETE' })
      .then(r => r.json())
    if (!res.success) return setNotice(res.error)
    setNotice(`Pinned host key for ${pin} cleared — it will be learned again on the next connect.`)
  }

  const addHost = async (h: { name: string; address: string; port: number }) => {
    const res = await fetch('/api/terminal/manual-hosts', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(h),
    }).then(r => r.json())
    setAddingHost(false)
    if (!res.success) return setNotice(res.error)
    await load()
  }

  const removeHost = async (host: TerminalHost) => {
    if (!(await askConfirm({ summary: `Remove ${host.name} from the list of hosts? Its saved login goes with it.` }))) return
    const res = await fetch(`/api/terminal/manual-hosts/${encodeURIComponent(host.id)}`, { method: 'DELETE' })
      .then(r => r.json())
    if (!res.success) return setNotice(res.error)
    sessions.filter(s => s.host.id === host.id).forEach(s => closeSession(s.key))
    await load()
  }

  // -- Persistence ------------------------------------------------------------
  const [enabling, setEnabling] = useState(false)

  const enablePersistence = async (sess: Session) => {
    setEnabling(true)
    setNotice(`Installing tmux on ${sess.host.name}…`)
    try {
      const res = await fetch(`/api/terminal/hosts/${encodeURIComponent(sess.host.id)}/enable-persistence`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: sess.address, port: sess.port }),
      }).then(r => r.json())

      if (!res.success) return setNotice(res.error)
      setNotice(res.data.message)
      // Reconnecting is what actually picks tmux up — the running shell was
      // started without it.
      patch(sess.key, { attempt: sess.attempt + 1, attach: null })
    } catch (e: any) {
      setNotice(failureText(e))
    } finally {
      setEnabling(false)
    }
  }

  // -- Existing tmux sessions on the host --------------------------------------
  // Opening one of these in its own pane is how you reach a build or a console
  // left running elsewhere, without nesting tmux inside this pane's tmux.
  const [tmuxMenu, setTmuxMenu] = useState<{ key: string; loading: boolean; items: TmuxSession[]; error?: string } | null>(null)

  const listTmux = async (sess: Session) => {
    if (tmuxMenu?.key === sess.key) return setTmuxMenu(null)
    setTmuxMenu({ key: sess.key, loading: true, items: [] })
    try {
      const res = await fetch(`/api/terminal/hosts/${encodeURIComponent(sess.host.id)}/tmux-sessions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ host: sess.address, port: sess.port }),
      }).then(r => r.json())
      if (!res.success) return setTmuxMenu({ key: sess.key, loading: false, items: [], error: res.error })
      setTmuxMenu({ key: sess.key, loading: false, items: res.data })
    } catch (e: any) {
      setTmuxMenu({ key: sess.key, loading: false, items: [], error: failureText(e) })
    }
  }

  // A session opened from here is an ordinary pane, so it takes part in the same
  // split views as panes on different servers. From one-at-a-time view it opens
  // side by side with the pane you came from, which is what reaching for a
  // second session nearly always means.
  const attachTmux = (sess: Session, name: string) => {
    setTmuxMenu(null)
    const shown = sessions.find(x => x.host.id === sess.host.id && x.tmux === name)
    if (shown) return setActiveKey(shown.key)
    openSession(sess.host, sess.address, sess.port, name)
    if (view === 'tabs') setView('cols')
  }

  // Every session on the host at once: a build, a world server and an auth
  // server watched together. Two panes sit side by side; three or more go to a grid.
  const attachAllTmux = (sess: Session, items: TmuxSession[]) => {
    setTmuxMenu(null)
    const shown = new Set(sessions.filter(x => x.host.id === sess.host.id).map(x => x.tmux))
    const missing = items.filter(t => !shown.has(t.name))
    missing.forEach(t => openSession(sess.host, sess.address, sess.port, t.name))
    const total = shown.size + missing.length
    setView(total > 2 ? 'grid' : 'cols')
  }

  // Split: a second shell on the same host beside this one (its own tmux session, so the two do not mirror).
  const splitActive = (sess: Session) => {
    openSession(sess.host, sess.address, sess.port)
    const total = sessions.length + 1
    setView(total > 2 ? 'grid' : 'cols')
  }

  // -- Layouts ----------------------------------------------------------------
  const saveLayout = async (name: string) => {
    setSavingLayout(false)
    if (!name) return
    const res = await fetch('/api/terminal/layouts', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name, view,
        panes: sessions.map(x => ({
          hostId: x.host.id, name: x.host.name, address: x.address, port: x.port,
        })),
      }),
    }).then(r => r.json())
    if (!res.success) return setNotice(res.error)
    setNotice(`Layout "${name}" saved.`)
    loadLayouts()
  }

  const applyLayout = (layout: SavedLayout) => {
    setLayoutMenu(false)
    const opened: Session[] = layout.panes.map(pane => {
      // Prefer the live host record — its status and name may have moved on —
      // but keep the pane if the guest is gone, rather than silently dropping it.
      const live = allHosts.find(h => h.id === pane.hostId)
      const host: TerminalHost = live ?? {
        id: pane.hostId, name: pane.name, vmid: 0, node: 'unknown',
        type: 'manual', status: 'unknown', ip: pane.address,
        hasCredential: true, source: 'manual',
      }
      return {
        key: `${host.id}#${++tabSeq}`, host,
        address: pane.address, port: pane.port,
        attempt: 1, state: 'connecting' as PaneState, attach: null,
        tmux: 'terminal',
      }
    })
    // Restored panes on the same host still need distinct sessions.
    const seen = new Map<string, number>()
    for (const o of opened) {
      const n = (seen.get(o.host.id) ?? 0) + 1
      seen.set(o.host.id, n)
      o.tmux = n === 1 ? 'terminal' : `terminal-${n}`
    }
    setSessions(opened)
    setActiveKey(opened.length ? opened[0].key : null)
    setView(layout.view)
    setNotice(`Opened "${layout.name}" — ${opened.length} pane${opened.length === 1 ? '' : 's'}.`)
  }

  const deleteLayout = async (name: string) => {
    if (!(await askConfirm({ summary: `Delete the saved layout "${name}"?` }))) return
    const res = await fetch(`/api/terminal/layouts/${encodeURIComponent(name)}`, { method: 'DELETE' })
      .then(r => r.json())
    if (!res.success) return setNotice(res.error)
    loadLayouts()
  }

  useEffect(() => {
    const mq = window.matchMedia('(max-width: 767px)')
    const sync = () => setNarrow(mq.matches)
    sync()
    mq.addEventListener('change', sync)
    return () => mq.removeEventListener('change', sync)
  }, [])

  // Ctrl/Cmd-K is the shortcut people already try in a terminal app. Bound on
  // the window rather than a pane, because a focused xterm swallows keys.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setPalette(v => !v)
        return
      }
      const t = e.target as HTMLElement
      const typing = t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable
      if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        setTreeOpen(true)
        setTimeout(() => searchRef.current?.focus(), 0)
      }
      if (e.key === 'Escape' && !typing) setDetailsId(null)
      if (e.altKey && !e.ctrlKey && !e.metaKey && /^[1-9]$/.test(e.key)) {
        const target = sessionsRef.current[Number(e.key) - 1]
        if (target) { e.preventDefault(); setActiveKey(target.key); setDetailsId(null) }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const sessionsRef = useRef<Session[]>([]); sessionsRef.current = sessions
  const openIds = new Set(sessions.map(s => s.host.id))
  const detailsEntry = findEntry(sources, detailsId)
  const detailsId2 = detailsEntry && detailsEntry.sourceId !== 'remote' ? detailsEntry.id : null
  useEffect(() => {
    if (!detailsId2) return
    let live = true
    fetch(`/api/terminal/host-settings/${encodeURIComponent(detailsId2)}`).then(r => r.json())
      .then(r => { if (live && r.success) setHostSettings({ id: detailsId2, data: r.data }) }).catch(() => {})
    return () => { live = false }
  }, [detailsId2])
  const saveHostSettings = async (id: string, data: HostSettings): Promise<string | null> => {
    const res = await fetch(`/api/terminal/host-settings/${encodeURIComponent(id)}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(data) }).then(r => r.json())
    if (!res.success) return res.error ?? 'The settings could not be saved.'
    setHostSettings({ id, data: res.data })
    delete fileSettings.current[id]
    return null
  }
  const s = active ? STATE_STYLE[active.state] : null

  return (
    <div className="relative flex h-full">
      {/* ---- Session tree --------------------------------------------------- */}
      {treeOpen && (
        <aside aria-label="Sessions"
          className="absolute inset-y-0 left-0 z-20 flex w-full flex-shrink-0 flex-col border-r md:static md:z-auto md:w-[280px]"
          style={{ borderColor: 'var(--border-strong)', background: 'var(--surface)' }}>
          <SessionTree
            sources={sources} meta={meta} query={query} onQuery={setQuery} searchRef={searchRef}
            selectedId={detailsId ?? active?.host.id ?? null}
            openIds={openIds} loading={loading} error={sources.every(x => !x.entries.length) ? notice : null} onRetry={load}
            onSelect={e => { setDetailsId(e.id); if (narrow) setTreeOpen(false) }}
            onConnect={e => { const h = allHosts.find(x => x.id === e.id); if (h) openOrCard(h) }}
            onToggleFavourite={e => updateMeta(m => toggleFavourite(m, e.id))}
            onAddManual={() => setAddingHost(true)}
            onImport={admin ? () => setImporting(true) : undefined}
          />
        </aside>
      )}

      {/* ---- Panes ---------------------------------------------------------- */}
      <section className="flex min-w-0 flex-1 flex-col">
        {/* Tab bar, once a pane is open: it is also where hosts are opened
            from — the left-hand host column it replaces was a second menu
            stacked against the app's own. */}
        {sessions.length > 0 && (
        <div className="flex flex-shrink-0 items-stretch overflow-x-auto border-b"
          style={{ borderColor: 'var(--border-strong)', background: 'linear-gradient(180deg, var(--surface-hi), var(--ground-deep))', height: 40 }}>
          <TreeToggle open={treeOpen} onClick={() => setTreeOpen(v => !v)} />
          {sessions.map(sess => {
              const isActive = sess.key === activeKey
              const st = STATE_STYLE[sess.state]
              return (
                <div key={sess.key}
                  className="group flex flex-shrink-0 items-center gap-2 border-r pl-3 pr-1.5 transition-colors"
                  style={{
                    borderColor: BORDER,
                    background:  isActive ? 'var(--surface)' : 'transparent',
                    boxShadow:   isActive ? `inset 0 -2px 0 ${ACCENT}, 0 0 14px -6px ${ACCENT}` : 'none',
                  }}>
                  <button onClick={() => { setActiveKey(sess.key); setDetailsId(null) }} onAuxClick={e => { if (e.button === 1) { e.preventDefault(); closeSession(sess.key) } }}
                    title={`${sess.host.name}  (Alt+${sessions.indexOf(sess) + 1}, middle-click to close)`} className="flex items-center gap-2 py-2">
                    <span className="h-1.5 w-1.5 rounded-full" style={{ background: st.dot }} />
                    <span className="sr-only">{st.label}</span>
                    <span className="font-mono text-[12px]" style={{ color: isActive ? ACCENT : 'var(--text-muted)' }}>
                      {sess.host.name}
                    </span>
                  </button>
                  <button onClick={() => closeSession(sess.key)} title="Close this pane"
                    className="flex h-5 w-5 items-center justify-center rounded opacity-0 transition-opacity hover:bg-hover group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                    style={{ color: 'var(--text-dim)' }}>
                    <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2}>
                      <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
                    </svg>
                  </button>
              </div>
            )
          })}

          <button
            onClick={() => setPalette(true)}
            title="Open a terminal   (Ctrl/⌘ K)"
            className="flex flex-shrink-0 items-center gap-1.5 px-3 transition-colors hover:bg-hover"
            style={{ color: 'var(--text-dim)' }}>
            <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8}>
              <path d="M8 3v10M3 8h10" strokeLinecap="round" />
            </svg>
                      </button>

          {sessions.length > 1 && (
            <button onClick={() => setBroadcast(v => !v)} aria-pressed={broadcast} disabled={narrow || view === 'tabs'}
              title={narrow || view === 'tabs' ? 'Broadcast types into several panes at once: switch to side-by-side, rows or grid first' : 'Type into every pane on screen at once'}
              className="ml-auto mr-2 flex flex-shrink-0 items-center gap-1.5 self-center rounded border px-2 py-0.5 font-mono text-[10.5px] disabled:opacity-40"
              style={broadcast ? { borderColor: 'var(--warn)', color: 'var(--warn)', background: 'color-mix(in srgb, var(--warn) 10%, transparent)' } : { borderColor: 'var(--border-strong)', color: 'var(--text-dim)' }}>
              <span className="h-1.5 w-1.5 rounded-full" style={{ background: broadcast ? 'var(--warn)' : 'var(--text-faint)' }} />Broadcast {broadcast ? 'on' : 'off'}
            </button>
          )}
          <div className={`${sessions.length > 1 ? '' : 'ml-auto '}flex flex-shrink-0 items-center px-3 font-mono text-[10px]`} style={{ color: 'var(--text-faint)' }}>
            {loading ? 'loading…' : `${hosts.length} hosts · ${sessions.length} open`}
          </div>
        </div>
        )}

        {/* Header for the active pane */}
        <header className="flex flex-shrink-0 flex-wrap items-center gap-2 border-b px-3 py-1.5 sm:gap-3 sm:px-4 2xl:flex-nowrap"
          style={{ minHeight: 52, borderColor: 'var(--border-strong)', background: 'linear-gradient(135deg, var(--surface), var(--surface-hi))' }}>
          {active && s ? (
            <>
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <span className="h-2 w-2 flex-shrink-0 rounded-full" style={{ background: s.dot }} title={s.label} />
                <span className="max-w-[11rem] flex-shrink-0 truncate font-display text-[17px] font-semibold" style={{ color: 'var(--text-bright)' }}>{active.host.name}</span>
                <span className="hidden truncate font-mono text-[11px] min-[1700px]:inline" style={{ color: 'var(--text-dimmer)' }}>{active.address}:{active.port}</span>
                <span className="hidden flex-shrink-0 font-mono text-[11px] sm:inline" style={{ color: s.color }}>{s.label}</span>
                {active.detail && <span className="hidden truncate text-[12px] min-[1700px]:inline" style={{ color: 'var(--text-dimmer)' }}>· {active.detail}</span>}
                {active.attach?.persistent && (
                  <span className="hidden flex-shrink-0 font-mono text-[11px] min-[1700px]:inline" style={{ color: ACCENT }} title="The shell runs in tmux on the host. Close this tab and it keeps running.">· tmux {active.attach.session}</span>
                )}
              </div>

              <div className="flex flex-shrink-0 items-center gap-1">
                {(meshDevices || isProxmoxGuestId(active.host.id)) && (
                  <button onClick={() => (desktop?.hostId === active.host.id ? setDesktop(null) : void openDesktop(active.host))} aria-pressed={desktop?.hostId === active.host.id} aria-label="Desktop"
                    disabled={!hasDesktop(active.host)}
                    title={!hasDesktop(active.host) ? `${NO_DESKTOP.replace('open its terminal', 'its terminal is open here')}` : isProxmoxGuestId(active.host.id) ? 'Desktop: this guest\'s screen (MeshCentral when it has an agent, otherwise its Proxmox console), beside the terminal' : 'Desktop: this host\'s screen through MeshCentral, beside the terminal'} className={`${styles.btn} !flex !h-7 !w-7 !items-center !justify-center !p-0`}
                    style={desktop?.hostId === active.host.id ? { color: ACCENT, borderColor: ACCENT } : undefined}>
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}><rect x="1.5" y="2.5" width="13" height="9" rx="1" /><path d="M5.5 14h5M8 11.5V14" strokeLinecap="round" /></svg>
                  </button>
                )}
                {filesFor(active.host) && (
                  <button onClick={() => setFilesOpen(v => !v)} aria-pressed={filesOpen} aria-label="Files" title="Files: browse, upload and download on this host" className={`${styles.btn} !flex !h-7 !w-7 !items-center !justify-center !p-0`}
                    style={filesOpen ? { color: ACCENT, borderColor: ACCENT } : undefined}>
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}><path d="M1.5 4.5v8a1 1 0 001 1h11a1 1 0 001-1v-6a1 1 0 00-1-1H8l-1.5-2h-4a1 1 0 00-1 1z" strokeLinejoin="round" /></svg>
                  </button>
                )}
                <button onClick={() => setSidePanel(v => (v === 'snippets' ? null : 'snippets'))} aria-pressed={sidePanel === 'snippets'} aria-label="Snippets" title="Snippets: saved commands to send to this terminal" className={`${styles.btn} !flex !h-7 !w-7 !items-center !justify-center !p-0`}
                  style={sidePanel === 'snippets' ? { color: ACCENT, borderColor: ACCENT } : undefined}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}><path d="M5 4L1.5 8 5 12M11 4l3.5 4L11 12M9.5 3l-3 10" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </button>
                <button onClick={() => splitActive(active)} aria-label="Split" title="Split: open a second shell on this host next to this one" className={`${styles.btn} !flex !h-7 !w-7 !items-center !justify-center !p-0`}>
                  <ViewIcon mode="cols" />
                </button>
                <div className="relative">
                  <button ref={loginBtn} onClick={() => setLoginMenu(v => !v)} aria-haspopup="menu" aria-expanded={loginMenu} aria-label="More" title="More: tmux sessions, login, host key" className={`${styles.btn} !flex !h-7 !w-7 !items-center !justify-center !p-0`}>
                    <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor"><circle cx="3" cy="8" r="1.4" /><circle cx="8" cy="8" r="1.4" /><circle cx="13" cy="8" r="1.4" /></svg>
                  </button>
                  {loginMenu && (
                    <PopPanel anchor={loginBtn} onClose={() => setLoginMenu(false)} role="menu" label="More" className="w-64 rounded border p-1 shadow-lg"
                      style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)' }}>
                      {active.attach?.persistent && active.host.source !== 'remote' && (
                        <button role="menuitem" onClick={() => { setLoginMenu(false); listTmux(active) }}
                          title="Sessions already running on this host. Opening one attaches it in its own pane, so tmux is never nested."
                          className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover" style={{ color: 'var(--text)' }}>tmux sessions on this host…</button>
                      )}
                      {active.attach && !active.attach.persistent && active.host.source !== 'remote' && (
                        <button role="menuitem" onClick={() => { setLoginMenu(false); enablePersistence(active) }} disabled={enabling}
                          title="This host has no tmux, so closing the pane ends the session. This installs it."
                          className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover disabled:opacity-50" style={{ color: 'var(--warn)' }}>{enabling ? 'Installing tmux…' : 'Not persistent: install tmux…'}</button>
                      )}
                      {filesFor(active.host) && (
                        <button role="menuitem" onClick={() => { setLoginMenu(false); void installHelper(active.host) }} disabled={installing}
                          title="Puts hpx where this login's shells find it: /usr/local/bin for root, ~/.local/bin (added to PATH) for anyone else. Audited."
                          className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover disabled:opacity-50" style={{ color: 'var(--text)' }}>{installing ? 'Installing hpx…' : 'Install hpx on this host'}</button>
                      )}
                      <button role="menuitem" onClick={() => { setLoginMenu(false); setSendHelp(true) }}
                        className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover" style={{ color: 'var(--text)' }}>How do I send a file to my screen?</button>
                      <button role="menuitem" onClick={() => { setLoginMenu(false); setCredentialFor(active.host) }}
                        className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover" style={{ color: 'var(--text)' }}>Change login…</button>
                      <button role="menuitem" onClick={() => { setLoginMenu(false); void forgetCredential(active.host) }}
                        className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover" style={{ color: 'var(--text)' }}>Forget the saved login…</button>
                      {admin && (
                        <button role="menuitem" onClick={() => { setLoginMenu(false); void forgetHostKey(active) }}
                          title="The next connect accepts whatever key answers, unchecked"
                          className="w-full rounded px-2.5 py-2 text-left text-[13px] hover:bg-hover" style={{ color: 'var(--warn)' }}>Clear the pinned host key…</button>
                      )}
                    </PopPanel>
                  )}
                  {tmuxMenu?.key === active.key && (
                      <PopPanel anchor={loginBtn} onClose={() => setTmuxMenu(null)} role="group" label="tmux sessions" className="w-72 rounded border p-1 shadow-lg"
                        style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)' }}>
                        {tmuxMenu.loading && <div className="px-2 py-1.5 text-[13px]" style={{ color: 'var(--text-dim)' }}>reading sessions…</div>}
                        {tmuxMenu.error && <div className="px-2 py-1.5 text-[13px]" style={{ color: 'var(--warn-2)' }}>{tmuxMenu.error}</div>}
                        {!tmuxMenu.loading && !tmuxMenu.error && !tmuxMenu.items.length && (
                          <div className="px-2 py-1.5 text-[13px]" style={{ color: 'var(--text-dim)' }}>No tmux sessions on this host.</div>
                        )}
                        {tmuxMenu.items.length > 1 && (
                          <button onClick={() => attachAllTmux(active, tmuxMenu.items)}
                            className="mb-1 w-full rounded-md border px-2 py-1.5 text-left text-[13px] transition-colors hover:bg-hover"
                            style={{ borderColor: 'var(--border-strong)', color: ACCENT }}>
                            Open all {tmuxMenu.items.length} {tmuxMenu.items.length > 2 ? 'in a grid' : 'side by side'}
                          </button>
                        )}
                        {tmuxMenu.items.map(t => {
                          const here = t.name === active.tmux
                          const open = sessions.some(x => x.host.id === active.host.id && x.tmux === t.name)
                          return (
                            <button key={t.name} onClick={() => attachTmux(active, t.name)} disabled={here}
                              className="flex w-full items-center justify-between gap-2 rounded px-2 py-1.5 text-left transition-colors hover:bg-hover disabled:cursor-default disabled:hover:bg-transparent">
                              <span className="font-mono text-[12px]" style={{ color: here ? 'var(--text-dim)' : 'var(--text)' }}>
                                {t.name}{here ? ' · this pane' : open ? ' · open' : ''}
                              </span>
                              <span className="font-mono text-[10.5px]" style={{ color: 'var(--text-dimmer)' }}>
                                {t.windows} win · {t.attached ? `${t.attached} attached` : 'detached'} · {ago(t.activity)}
                              </span>
                            </button>
                          )
                        })}
                      </PopPanel>
                  )}
                </div>
                <button onClick={() => reconnectNow(active)} aria-label="Reconnect" title="Reconnect" className={`${styles.btn} ${styles.btnPri} !flex !h-7 !w-7 !items-center !justify-center !p-0`}>
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.7}><path d="M13.5 8a5.5 5.5 0 11-1.6-3.9M13.5 2v3h-3" strokeLinecap="round" strokeLinejoin="round" /></svg>
                </button>
              </div>
            </>
          ) : (
            // With nothing open there is no tab strip (below), so this bar carries the one "open" control.
            <><TreeToggle open={treeOpen} onClick={() => setTreeOpen(v => !v)} /><button onClick={() => setPalette(true)} title="Open a terminal   (Ctrl/⌘ K)"
              className="flex min-w-0 items-center gap-2 text-[14px] transition-colors hover:text-[var(--text)]"
              style={{ color: 'var(--text-dimmer)' }}>
              <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.8} className="flex-shrink-0">
                <path d="M8 3v10M3 8h10" strokeLinecap="round" />
              </svg>
              <span className="truncate">Open a terminal</span>
              <span className="hidden sm:inline" style={{ color: 'var(--text-faint)' }}>Ctrl / ⌘ K</span>
            </button></>
          )}

          <div className={`flex flex-shrink-0 items-center gap-1 ${active ? '' : 'ml-auto'}`}>
                        <AppearanceMenu value={appearance} onChange={changeAppearance} />
            <div className="hidden rounded border md:flex" style={{ borderColor: 'var(--border-strong)' }}>
              {(['tabs', 'cols', 'rows', 'grid'] as ViewMode[]).map(m => (
                <button key={m} onClick={() => setView(m)} title={`View: ${VIEW_LABEL[m]}`} aria-label={`View: ${VIEW_LABEL[m]}`}
                  className="flex h-7 w-7 items-center justify-center transition-colors first:rounded-l last:rounded-r hover:bg-hover"
                  style={view === m ? { background: 'color-mix(in srgb, var(--accent) 8%, transparent)', color: ACCENT } : { color: 'var(--text-dim)' }}>
                  <ViewIcon mode={m} />
                </button>
              ))}
            </div>
            <div className="relative">
              <button ref={layoutBtn} onClick={() => setLayoutMenu(v => !v)} aria-haspopup="true" aria-expanded={layoutMenu} aria-label="Layouts" title="Layouts: save and restore an arrangement of panes" className={`${styles.btn} !flex !h-7 !w-7 !items-center !justify-center !p-0`}>
                <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5}><rect x="1.5" y="2.5" width="13" height="11" rx="1" /><path d="M6 2.5v11M6 8h8.5" /></svg>
              </button>
              {layoutMenu && (
              <PopPanel anchor={layoutBtn} onClose={() => setLayoutMenu(false)} role="group" label="Layouts" className="w-60 rounded border shadow-2xl"
                style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)' }}>
                {layouts.length === 0 && (
                  <p className="px-3 py-3 text-[13px]" style={{ color: 'var(--text-dim)' }}>
                    No saved layouts yet.
                  </p>
                )}
                {layouts.map(l => (
                  <div key={l.id} className="group flex items-center border-b last:border-b-0"
                    style={{ borderColor: 'var(--border)' }}>
                    <button onClick={() => applyLayout(l)} className="flex min-w-0 flex-1 flex-col px-3 py-2 text-left">
                      <span className="truncate font-mono text-[12px]" style={{ color: 'var(--text)' }}>{l.name}</span>
                      <span className="font-mono text-[10px]" style={{ color: 'var(--text-dimmer)' }}>
                        {l.panes.length} pane{l.panes.length === 1 ? '' : 's'} · {VIEW_LABEL[l.view] ?? l.view}
                      </span>
                    </button>
                    <button onClick={() => deleteLayout(l.name)} title={`Delete "${l.name}"`}
                      className="mr-2 flex h-5 w-5 flex-shrink-0 items-center justify-center rounded opacity-0 transition-opacity hover:bg-hover group-hover:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100"
                      style={{ color: 'var(--text-dim)' }}>
                      <svg width="9" height="9" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2}>
                        <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
                      </svg>
                    </button>
                  </div>
                ))}
                <button
                  onClick={() => { setLayoutMenu(false); setSavingLayout(true) }}
                  disabled={!sessions.length}
                  className="w-full border-t px-3 py-2 text-left text-[13px] transition-colors hover:bg-hover disabled:opacity-40"
                  style={{ borderColor: 'var(--border)', color: ACCENT }}>
                  Save current arrangement…
                </button>
              </PopPanel>
              )}
            </div>
          </div>
        </header>

        {active?.state === 'dropped' && (
          <div role="status" className="flex flex-shrink-0 flex-wrap items-center gap-3 border-b px-4 py-2 text-[13px]"
            style={{ borderColor: BORDER, background: 'color-mix(in srgb, var(--warn) 8%, var(--surface))', color: 'var(--text-soft)' }}>
            <span className="flex-1" style={{ minWidth: 200 }}>Connection lost. {active.detail}. Your work keeps running on the host.</span>
            <button onClick={() => reconnectNow(active)} className={styles.btn}>Reconnect now</button>
          </div>
        )}

        {active?.attach?.hostKeyLearned && (
          <div className="flex-shrink-0 border-b px-4 py-2 text-[13px]"
            style={{ borderColor: BORDER, background: 'var(--surface-notice)', color: 'var(--text-soft)' }}>
            First connection to this host — its key is now pinned as{' '}
            <span style={{ color: 'var(--text-soft)' }}>{active.attach.fingerprint}</span>. A change will be refused.
          </div>
        )}

        {sessions.length === 0 && (
          <div className="flex flex-shrink-0 flex-wrap items-center gap-3 border-b px-4 py-2 text-[13px]"
            style={{ borderColor: BORDER, background: 'var(--surface-notice)', color: 'var(--text-soft)' }}>
            <span className="flex-1" style={{ minWidth: 220 }}>Updates, VPN and Devices sign in to your nodes with a saved node login. A guest login saved here is not used for them.</span>
            <NodeLoginAction small />
          </div>
        )}

        {notice && (
          <div className="flex flex-shrink-0 items-center gap-3 border-b px-4 py-2 text-[13px]"
            style={{ borderColor: BORDER, background: 'var(--surface-notice)', color: 'var(--text-soft)' }}>
            <span className="flex-1">{notice}</span>
            <button onClick={() => setNotice(null)} style={{ color: 'var(--text-dim)' }}>dismiss</button>
          </div>
        )}

        {/* Every open pane stays mounted; only the active one is shown. */}
        <div
          className="relative flex-1"
          style={{ ...GRID[narrow ? 'tabs' : view], minHeight: 0, background: 'var(--ground)',
                   gap: (narrow || view === 'tabs') ? 0 : 1 }}
        >
          {/* Inline display beats the utility class here: Tailwind's .flex would
              otherwise override [hidden]{display:none} and stack every pane on
              top of the active one. */}
          {sessions.map(sess => (
            <div
              key={sess.key}
              onClick={() => setActiveKey(sess.key)}
              onDragOver={e => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); if (paneDrag !== sess.key) setPaneDrag(sess.key) } }}
              onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setPaneDrag(null) }}
              onDrop={e => {
                if (!e.dataTransfer.types.includes('Files') || !filesFor(sess.host)) return
                e.preventDefault(); setPaneDrag(null); setActiveKey(sess.key)
                setIncoming({ id: Date.now(), picked: collectDropped(e.dataTransfer), dir: cwds.current[sess.key] })
                setSidePanel('files')
              }}
              className={(narrow || view === 'tabs') ? 'absolute inset-0 flex-col' : 'flex min-h-0 min-w-0 flex-col overflow-hidden'}
              style={{
                display: (!narrow && view !== 'tabs') || sess.key === activeKey ? 'flex' : 'none',
                outline: broadcast && !narrow && view !== 'tabs' ? '2px solid var(--warn)' : paneDrag === sess.key ? `2px dashed ${ACCENT}` : !narrow && view !== 'tabs' && sess.key === activeKey ? `1px solid ${alpha(ACCENT, 25)}` : 'none',
                outlineOffset: -1,
              }}
            >
              {!narrow && view !== 'tabs' && (
                <div className="flex flex-shrink-0 items-center gap-2 border-b px-2.5 py-1"
                  style={{ borderColor: BORDER, background: 'var(--surface-raised)' }}>
                  <span className="h-1.5 w-1.5 rounded-full" style={{ background: STATE_STYLE[sess.state].dot }} />
                  <span className="truncate font-mono text-[11px]"
                    style={{ color: sess.key === activeKey ? ACCENT : 'var(--text-muted)' }}>
                    {sess.host.name}
                  </span>
                  <button onClick={e => { e.stopPropagation(); closeSession(sess.key) }} title="Close this pane"
                    className="ml-auto flex h-4 w-4 items-center justify-center rounded hover:bg-hover"
                    style={{ color: 'var(--text-dimmer)' }}>
                    <svg width="8" height="8" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={2}>
                      <path d="M4 4l8 8M12 4l-8 8" strokeLinecap="round" />
                    </svg>
                  </button>
                </div>
              )}
              <TerminalPane
                host={sess.address}
                hostId={sess.host.id}
                port={sess.port}
                session={sess.tmux}
                tmux={sess.host.tmux !== false}
                attempt={sess.attempt}
                onState={(state, detail) => onPaneState(sess.key, state, detail)}
                appearance={appearance}
                onAppearance={changeAppearance}
                focused={sess.key === activeKey && !detailsEntry}
                onCwd={p => { cwds.current[sess.key] = p }}
                onInput={d => {
                  if (/[\r\n]/.test(d)) lastEnter.current[sess.key] = Date.now()
                  if (broadcast && !narrow && view !== 'tabs' && sess.key === activeKey && broadcastable(d)) for (const o of sessions) if (o.key !== sess.key) sends.current[o.key]?.(d, false, true)
                  return d
                }}
                onFileOffer={(k, data) => { void handleOffer(sess, k, data) }}
                registerSend={fn => { if (fn) sends.current[sess.key] = fn; else delete sends.current[sess.key] }}
                onAttach={attach => patch(sess.key, { attach })}
                onHostKey={hostKey => patch(sess.key, { hostKey })}
                onKeyRefused={message => patch(sess.key, { keyRefused: message })}
                overlay={sess.keyRefused && !sess.hostKey ? (
                  <KeyFixPanel
                    hostId={sess.host.id}
                    message={sess.keyRefused}
                    onFixed={message => { setNotice(message); stopRetry(sess.key); patch(sess.key, { keyRefused: null, attempt: sess.attempt + 1, attach: null }) }}
                    onClose={() => patch(sess.key, { keyRefused: null })}
                  />
                ) : sess.hostKey ? (
                  <HostKeyPanel
                    hostId={sess.host.id}
                    change={sess.hostKey}
                    onTrusted={message => { setNotice(message); patch(sess.key, { hostKey: null, attempt: sess.attempt + 1, attach: null }) }}
                    onClose={() => patch(sess.key, { hostKey: null })}
                  />
                ) : undefined}
              />
            </div>
          ))}

          {detailsEntry && (
            <SessionDetails
              entry={detailsEntry} meta={meta} isOpen={openIds.has(detailsEntry.id)}
              sourceLabel={sources.find(x => x.id === detailsEntry.sourceId)?.label ?? ''}
              settings={hostSettings?.id === detailsEntry.id ? hostSettings.data : null}
              canEditSettings={admin}
              others={sources.filter(x => x.id !== 'remote').flatMap(x => x.entries).filter(x => x.id !== detailsEntry.id && x.kind !== 'node')}
              onSaveSettings={saveHostSettings}
              folders={[...new Set(Object.values(meta.folders))].sort()}
              onAction={(e, a) => { sources.find(x => x.id === e.sourceId)?.open(e, a) }}
              phoneCard={phone ? (() => {
                const hs = hostSettings?.id === detailsEntry.id ? hostSettings.data : null
                const jump = hs?.jump ? findEntry(sources, hs.jump)?.name ?? hs.jump : undefined
                const dHost = (meshDevices || isProxmoxGuestId(detailsEntry.id)) ? allHosts.find(h => h.id === detailsEntry.id && hasDesktop(h)) : undefined
                return <PhoneHostCard address={detailsEntry.address} port={hs?.port ?? detailsEntry.port} user={hs?.username} jumpName={jump}
                  onFiles={filesFor({ source: detailsEntry.sourceId === 'remote' ? 'remote' : 'cluster', type: detailsEntry.kind }) ? () => setPhoneFiles({ id: detailsEntry.id, name: detailsEntry.name }) : undefined}
                  onDesktop={dHost ? () => void openDesktop(dHost) : undefined} />
              })() : undefined}
              onFolder={(id, f) => updateMeta(m => setFolder(m, id, f))}
              onTags={(id, t) => updateMeta(m => setTags(m, id, t))}
              onToggleFavourite={e => updateMeta(m => toggleFavourite(m, e.id))}
              onRemove={detailsEntry.sourceId === 'manual' && admin ? e => { const h = allHosts.find(x => x.id === e.id); if (h) { setDetailsId(null); void removeHost(h) } } : undefined}
              onClose={() => setDetailsId(null)}
            />
          )}

          {!sessions.length && !detailsEntry && (
            <div className="absolute inset-0 flex items-center justify-center">
              <div className="max-w-sm px-6 text-center">
                <div className="mx-auto mb-5 flex h-14 w-14 items-center justify-center rounded-xl border"
                  style={{ borderColor: alpha(ACCENT, 45), color: ACCENT, background: alpha(ACCENT, 8), boxShadow: `0 0 24px -8px ${ACCENT}` }}>
                  <svg width="20" height="20" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.4}>
                    <rect x="1" y="2.5" width="14" height="11" rx="1.5" />
                    <path d="M4 6.5l2 1.75-2 1.75M8 10.5h4" strokeLinecap="round" strokeLinejoin="round" />
                  </svg>
                </div>
                <p className="font-display text-[22px] font-bold uppercase" style={{ color: 'var(--text-bright)', letterSpacing: '.06em' }}>
                  Every guest on the cluster is one keystroke away.
                </p>
                <p className="mt-2 text-[15px] leading-relaxed" style={{ color: 'var(--text-soft)' }}>
                  Open as many as you like — panes stay connected in the background,
                  and the work runs in tmux on the host.
                </p>
                <button
                  onClick={() => setPalette(true)}
                  className={`${styles.btn} ${styles.btnPri} mt-5`}>
                  Open a terminal
                </button>
                <p className="mt-3 font-mono text-[11px]" style={{ color: 'var(--text-dimmest)' }}>or press Ctrl / ⌘ K</p>
              </div>
            </div>
          )}
          {!phone && <OfferCards offers={offers} onOpen={o => openOffer(o)} onSave={saveOffer} onIgnore={dropOffer} />}
          {!phone && helperAsk && <HelperPrompt ask={helperAsk} busy={installing} onAnswer={c => void answerHelper(helperAsk, c)} />}
          {!phone && active && !detailsEntry && !offers.length && !helperAsk && <SendFileTip onHelp={() => setSendHelp(true)} />}
          {toast && <div role="status" className="absolute left-1/2 top-3 z-30 -translate-x-1/2 rounded-md border px-3 py-2 font-mono text-[12.5px] shadow-lg" style={{ borderColor: 'var(--accent)', background: 'var(--surface)', color: 'var(--text-bright)' }}>{toast}</div>}
        </div>
      </section>

      {/* ---- File panel: what hpx open shows, beside the terminal ------------- */}
      {confirmDesktop && (
        <div role="dialog" aria-modal="true" aria-label="Open this desktop?" className="fixed inset-0 z-50 flex items-center justify-center p-4" style={{ background: 'rgba(0,0,0,0.45)' }}>
          <div className="w-full max-w-md rounded border p-4 text-[13px]" style={{ background: 'var(--surface)', borderColor: 'var(--border-strong)', color: 'var(--text-soft)' }}>
            <p className="mb-3">Open the desktop of <b style={{ color: 'var(--text)' }}>{confirmDesktop.name}</b>? It opens view-only; taking control is a separate step. This is recorded in the audit log.</p>
            <div className="flex justify-end gap-2">
              <button className="rounded border px-3 py-1" style={{ borderColor: 'var(--border-strong)' }} onClick={() => setConfirmDesktop(null)}>Cancel</button>
              <button className="rounded border px-3 py-1" style={{ borderColor: 'var(--accent)', color: 'var(--accent)' }} onClick={() => {
                const d = confirmDesktop
                setConfirmDesktop(null)
                guardDock(() => setDesktop({ hostId: null, hostName: d.name, match: { device: d, by: 'link' } }))
              }}>Open desktop</button>
            </div>
          </div>
        </div>
      )}
      {/* ---- Desktop panel: a host's screen through MeshCentral, beside the terminal ---- */}
      {!phone && desktop && (
        <DesktopDock key={desktop.hostId ?? desktop.hostName} target={desktop} onTerminal={terminalFor} devices={meshDevices ?? []} canControl={atLeast(role, 'operator')} onLink={linkDesktop} onClose={() => setDesktop(null)}
          width={Math.max(DOCK_MIN, Math.min(dockWidth, winWidth - (treeOpen ? 280 : 0) - (sidePanel ? 360 : 0) - 100 - TERMINAL_MIN))} onWidth={changeDockWidth} />
      )}
      {phone && desktop && (
        <DesktopDock overlay key={desktop.hostId ?? desktop.hostName} target={desktop} onTerminal={terminalFor} devices={meshDevices ?? []} canControl={atLeast(role, 'operator')} onLink={linkDesktop} onClose={() => setDesktop(null)}
          width={DOCK_MIN} onWidth={changeDockWidth} />
      )}
      {!phone && dock && !detailsEntry && !desktop && (
        <FileDock dock={dock} width={Math.max(DOCK_MIN, Math.min(dockWidth, winWidth - (treeOpen ? 280 : 0) - (sidePanel ? 360 : 0) - 100 - TERMINAL_MIN))} onWidth={changeDockWidth} onChange={setDock} onClose={() => guardDock(() => setDock(null))} onDirty={onDockDirty} guard={guardDock}
          onEdit={it => editFile(it.hostId, it.path, it.name, it.size)} />
      )}

      {/* ---- Files (SFTP) ---------------------------------------------------- */}
      {filesOpen && active && filesFor(active.host) && !detailsEntry && (
        <div className="absolute inset-y-0 right-0 z-20 flex w-full md:static md:z-auto md:w-auto">
          <FilesPanel key={active.host.id} hostId={active.host.id} hostName={active.host.name}
            onView={(path, name, size) => viewFile(active.host.id, path, name, size)} onEdit={(path, name, size) => editFile(active.host.id, path, name, size)} incoming={incoming} onIncomingTaken={() => setIncoming(null)} initialPath={filePaths.current[active.host.id]} onPath={p => { filePaths.current[active.host.id] = p }}
            onClose={() => setFilesOpen(false)} />
        </div>
      )}

      {/* Phones: Files without a terminal, over the whole page. */}
      {phone && phoneFiles && (
        <div className="fixed inset-0 z-40 flex" style={{ background: 'var(--ground)' }}>
          <FilesPanel key={phoneFiles.id} hostId={phoneFiles.id} hostName={phoneFiles.name} onView={(path, name, size) => viewFile(phoneFiles.id, path, name, size)}
            initialPath={filePaths.current[phoneFiles.id]} onPath={p => { filePaths.current[phoneFiles.id] = p }} onClose={() => setPhoneFiles(null)} />
        </div>
      )}
      {viewer && <FileViewer target={viewer.target} viewMaxMB={viewer.maxMB} onClose={() => setViewer(null)} onEdit={t => t.path && editFile(t.hostId, t.path, t.name, t.size)} />}
      {discard && <DiscardDialog name={discard.name} onKeep={() => setDiscard(null)} onDiscard={() => { const go = discard.go; dockDirty.current = false; setDiscard(null); go() }} />}
      {sendHelp && <SendFileHelp onClose={() => setSendHelp(false)} hostName={active?.host.name} installing={installing}
        onInstall={active && filesFor(active.host) ? () => void installHelper(active.host) : undefined} />}

      {sidePanel === 'snippets' && !detailsEntry && (
        <div className="absolute inset-y-0 right-0 z-20 flex w-full md:static md:z-auto md:w-auto">
          <SnippetsPanel target={active ? { name: active.host.name, send: (t, e) => sends.current[active.key]?.(t, e) } : null} onClose={() => setSidePanel(null)} />
        </div>
      )}

      {credentialFor && (
        <ConnectDialog
          hostName={credentialFor.name}
          hostAddress={credentialFor.ip ?? ''}
          hasShared={hasShared}
          onSave={saveCredential}
          onClose={() => setCredentialFor(null)}
        />
      )}
      {palette && (
        <HostPalette
          hosts={allHosts}
          remotes={remotes}
          admin={admin}
          onRemoteAccess={(clusterId, node, mode) => {
            const r = remotes.find(x => x.id === clusterId)
            if (r) setAccessFor({ clusterId, clusterName: r.name, node, mode })
          }}
          openIds={openIds}
          activeHostId={active?.host.id ?? null}
          loading={loading}
          onOpen={openOrCard}
          onRemove={removeHost}
          onAddManual={() => setAddingHost(true)}
          onClose={() => setPalette(false)}
          onAddHyperProxKey={(host, reason) => setKeyFixFor({ host: allHosts.find(x => x.id === host.id) ?? host, reason })}
        />
      )}
      {keyFixFor && (
        <KeyFixDialog
          host={keyFixFor.host}
          reason={keyFixFor.reason}
          onFixed={message => {
            const host = keyFixFor.host
            setKeyFixFor(null); setNotice(message)
            // Fixed: an open pane on that host connects again; otherwise the host opens, as the panel promised.
            const open = sessions.find(s => s.host.id === host.id)
            if (open) { reconnectNow(open); setActiveKey(open.key) } else openOrCard(host)
          }}
          onClose={() => setKeyFixFor(null)}
        />
      )}
      {accessFor && (
        <RemoteAccessDialog
          target={accessFor}
          onClose={() => setAccessFor(null)}
          onDone={async (message) => { setAccessFor(null); setNotice(message); await loadRemotes(true) }}
        />
      )}
      {addingHost && <AddHostDialog onSave={addHost} onClose={() => setAddingHost(false)} />}
      {importing && (
        <ImportDialog
          hosts={hosts.filter(h => h.type !== 'node').map(h => ({ id: h.id, name: h.name }))}
          onClose={() => setImporting(false)}
          onImported={async (message) => { setToast(message); await Promise.all([load(), reloadMeta()]) }}
        />
      )}
      {savingLayout && (
        <SaveLayoutDialog
          paneCount={sessions.length}
          existing={layouts.map(l => l.name)}
          onSave={saveLayout}
          onClose={() => setSavingLayout(false)}
        />
      )}
    </div>
  )
}
