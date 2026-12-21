'use client'

// "Your changes": the staged changes in plain English, the lock-out check, and Apply. Nothing reaches Proxmox until
// Apply, and Apply is refused while a problem that cannot be overridden stands.
import { DangerButton, GhostButton, Notice, PrimaryButton } from '@/components/vault/ui'
import { canApply, flowText, opWords, scopeOf, scopeWords, opScope, type Check, type FlowView, type Op, type Preview } from '@/lib/firewall-view'
import { Card, ErrorLine, Row, SEL, Small } from './ui'

const toneOf = (a: string) => (a === 'allow' ? 'var(--good, #4ade80)' : 'var(--crit-soft)')

function Flow({ f, tone, box }: { f: FlowView; tone: 'bad' | 'warn' | 'plain'; box?: { on: boolean; set: (v: boolean) => void } }) {
  return (
    <Card tone={tone === 'bad' ? 'bad' : tone === 'warn' ? 'warn' : undefined}>
      <span style={{ overflowWrap: 'anywhere', color: 'var(--text-bright)' }}>{f.words}</span>
      <Small>Now: <b style={{ color: toneOf(f.before) }}>{f.before}</b> · After: <b style={{ color: toneOf(f.after) }}>{f.after}</b>{f.because ? ` · because ${f.because}` : ''}</Small>
      {tone === 'bad' && <Small>This cannot be overridden: it would cut HyperProx off from the cluster, or cut the nodes off from each other. Change the rules until it goes away.</Small>}
      {box && <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--warn-2)' }}><input type="checkbox" className="mt-1" checked={box.on} onChange={e => box.set(e.target.checked)} /><span><b>I understand, apply anyway.</b></span></label>}
    </Card>
  )
}

export function CheckView({ preview, overrides, setOverrides, phrase, setPhrase }: { preview: Preview; overrides: string[]; setOverrides: (o: string[]) => void; phrase: string; setPhrase: (p: string) => void }) {
  const c: Check = preview.check
  const want = preview.phrase ?? 'turn on the firewall'
  return (
    <div className="flex flex-col gap-2">
      {c.hard.length === 0 && c.soft.length === 0 && <Notice kind="info">Check passed: HyperProx can still reach every node, the nodes can still reach each other, and the ways you and HyperProx get in are open after this change.</Notice>}
      {c.hard.length > 0 && <Notice kind="error">{c.hard.length} problem{c.hard.length === 1 ? '' : 's'} that cannot be overridden. Nothing can be applied until {c.hard.length === 1 ? 'it is' : 'they are'} fixed.</Notice>}
      {c.hard.map(f => <Flow key={f.id} f={f} tone="bad" />)}
      {c.soft.length > 0 && <Notice kind="warn">{c.soft.length} warning{c.soft.length === 1 ? '' : 's'}: these would be blocked after the change. Fix the rules, or tick each box to apply anyway.</Notice>}
      {c.soft.map(f => <Flow key={f.id} f={f} tone="warn" box={{ on: overrides.includes(f.id), set: v => setOverrides(v ? [...overrides, f.id] : overrides.filter(x => x !== f.id)) }} />)}
      {c.notes.length > 0 && <Small>{c.notes.map(flowText).join(' · ')}</Small>}
      {c.flows.length > 0 && <details><summary className="text-sm" style={{ color: 'var(--text-soft)' }}>All {c.flows.length} things that were checked</summary><div className="flex flex-col gap-1 mt-2">{c.flows.map(f => <Small key={f.id}>{f.words}: {f.before} then {f.after}</Small>)}</div></details>}
      {preview.needsPhrase && (
        <Card tone="warn">
          <b style={{ color: 'var(--warn-2)' }}>This turns the firewall on for the whole datacenter.</b>
          <Small>Every node starts filtering at once. The check above looked at the ways in that HyperProx knows about, not at anything else that reaches your nodes, such as a service running on one. Block is the default for traffic nothing allows. It is undone on its own after 3 minutes unless you press Keep.</Small>
          <label className="block"><span className="text-sm" style={{ color: 'var(--text-soft)' }}>Type <b style={{ fontFamily: 'var(--font-mono)' }}>{want}</b> to go on</span>
            <input aria-label="Type the phrase to turn the firewall on" value={phrase} onChange={e => setPhrase(e.target.value)} autoComplete="off" style={{ ...SEL, marginTop: 6 }} placeholder={want} />
          </label>
        </Card>
      )}
    </div>
  )
}

export function Tray({ tray, name, canChange, preview, overrides, setOverrides, phrase, setPhrase, busy, error, noUndo, onRemove, onClear, onCheck, onApply }: {
  tray: Op[]; name: (vmid: number) => string | undefined; canChange: boolean; preview: Preview | null; overrides: string[]; setOverrides: (o: string[]) => void
  /** Set after the server refused because the undo on the node could not be set up: the box that lets the change go ahead without it. */
  noUndo?: { needed: boolean; on: boolean; set: (v: boolean) => void }
  phrase: string; setPhrase: (p: string) => void; busy: boolean; error: string; onRemove: (i: number) => void; onClear: () => void; onCheck: () => void; onApply: () => void
}) {
  if (!tray.length) return <Small>Nothing staged. Changes you make here wait in this tray; nothing reaches Proxmox until you check and apply them.</Small>
  const can = canApply(preview, overrides, phrase, noUndo)
  return (
    <div className="flex flex-col gap-2">
      <Small>{tray.length} change{tray.length === 1 ? '' : 's'} for {scopeWords(opScope(tray[0]))}. Not applied yet.</Small>
      <ol className="flex flex-col gap-1" style={{ paddingLeft: 0, listStyle: 'none' }}>
        {tray.map((o, i) => (
          <li key={i} className="flex flex-wrap items-start gap-2 text-sm" style={{ color: 'var(--text-bright)', minWidth: 0 }}>
            <span style={{ flex: '1 1 14rem', overflowWrap: 'anywhere' }}>{i + 1}. {opWords(o, name)}</span>
            {canChange && <GhostButton onClick={() => onRemove(i)} aria-label={`Remove change ${i + 1}`}>Remove</GhostButton>}
          </li>
        ))}
      </ol>
      {tray.length > 1 && <Small>Positions count after the changes above them. If you remove one, check again.</Small>}
      <ErrorLine error={error} />
      {preview && <CheckView preview={preview} overrides={overrides} setOverrides={setOverrides} phrase={phrase} setPhrase={setPhrase} />}
      {preview && noUndo?.needed && (
        <Card tone="warn">
          <b style={{ color: 'var(--warn-2)' }}>The undo on the node itself could not be set up.</b>
          <Small>HyperProx still undoes the change by itself after 3 minutes. But if HyperProx stops while the change is waiting, nothing puts the old rules back, and a wrong rule stays until someone fixes it by hand.</Small>
          <label className="flex items-start gap-2 text-sm" style={{ color: 'var(--warn-2)' }}><input type="checkbox" className="mt-1" checked={noUndo.on} onChange={e => noUndo.set(e.target.checked)} aria-label="Apply without the undo on the node" /><span><b>I understand, apply without the undo on the node.</b></span></label>
        </Card>
      )}
      {canChange ? (
        <>
          <Row>
            <GhostButton disabled={busy} onClick={onCheck}>{preview ? 'Check again' : 'Check for lock-out'}</GhostButton>
            <PrimaryButton disabled={busy || !can.ok} onClick={onApply}>Apply</PrimaryButton>
            <DangerButton disabled={busy} onClick={onClear}>Clear all</DangerButton>
          </Row>
          {!can.ok && <Small>{can.why}</Small>}
          <Small>After Apply you have 3 minutes to press Keep. If you do not, the change is undone by itself.</Small>
        </>
      ) : <Small>Only an admin can check and apply changes.</Small>}
    </div>
  )
}
