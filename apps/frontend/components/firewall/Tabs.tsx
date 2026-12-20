'use client'

// The tabs of one level: rules, options, aliases, IP sets, security groups. Every edit is staged into the tray, never sent.
import { useState } from 'react'
import { DangerButton, GhostButton, Notice, PrimaryButton } from '@/components/vault/ui'
import { Pill } from '@/components/visual/kit'
import {
  formFromRule, LOG_CHOICES, newRuleForm, optionFields, optionValueWords, POLICY_CHOICES, projectOptions, projectRules, ruleFromForm, ruleProblems, ruleWords,
  type Group, type Level, type Op, type Overview, type RuleForm, type ShownRule, type State,
} from '@/lib/firewall-view'
import { Card, Field, Row, SEL, Small } from './ui'

export interface TabProps { level: Level; state: State; tray: Op[]; ov: Overview; canChange: boolean; stage: (o: Op) => boolean }

const CIDR = /^[0-9a-fA-F:.]+(\/\d{1,3})?$/
const NAME = /^[A-Za-z][A-Za-z0-9_-]{1,31}$/

function RuleEditor({ ov, level, form, onSave, onCancel, title }: { ov: Overview; level: Level; form: RuleForm; onSave: (f: RuleForm) => void; onCancel: () => void; title: string }) {
  const [f, setF] = useState(form)
  const set = (p: Partial<RuleForm>) => setF(x => ({ ...x, ...p }))
  const probs = ruleProblems(f)
  const groups = ov.cluster.groups.map(g => g.group)
  const macros = (ov.macros ?? []).map(m => m.macro)
  return (
    <Card>
      <b style={{ color: 'var(--text-bright)' }}>{title}</b>
      <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))' }}>
        <Field label="Direction"><select style={SEL} value={f.type} onChange={e => set({ type: e.target.value as RuleForm['type'] })}><option value="in">Incoming</option><option value="out">Outgoing</option>{level.kind !== 'group' && groups.length > 0 && <option value="group">A security group</option>}</select></Field>
        {f.type === 'group'
          ? <Field label="Security group"><select style={SEL} value={f.group} onChange={e => set({ group: e.target.value })}><option value="">Choose…</option>{groups.map(g => <option key={g}>{g}</option>)}</select></Field>
          : <Field label="What to do"><select style={SEL} value={f.action} onChange={e => set({ action: e.target.value })}>{POLICY_CHOICES.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select></Field>}
        {f.type !== 'group' && <>
          <Field label="Service"><select style={SEL} value={f.macro} onChange={e => set({ macro: e.target.value })}><option value="">Choose a port instead</option>{macros.map(m => <option key={m}>{m}</option>)}</select></Field>
          {!f.macro && <Field label="Protocol"><select style={SEL} value={f.proto} onChange={e => set({ proto: e.target.value })}><option value="">Any</option><option value="tcp">TCP</option><option value="udp">UDP</option><option value="icmp">ICMP (ping)</option></select></Field>}
          {!f.macro && <Field label="Port" hint="80, 8000:8100 or 80,443"><input style={SEL} value={f.dport} onChange={e => set({ dport: e.target.value })} inputMode="text" /></Field>}
          <Field label="From" hint="Empty is anywhere. An address, a network, an alias or +ipset."><input style={SEL} value={f.source} onChange={e => set({ source: e.target.value })} /></Field>
          <Field label="To" hint="Empty is this guest or node."><input style={SEL} value={f.dest} onChange={e => set({ dest: e.target.value })} /></Field>
        </>}
        <Field label="Network interface" hint="Optional, such as vmbr0"><input style={SEL} value={f.iface} onChange={e => set({ iface: e.target.value })} /></Field>
        <Field label="Note"><input style={SEL} value={f.comment} onChange={e => set({ comment: e.target.value })} /></Field>
        <Field label="Put it"><select style={SEL} value={f.where} onChange={e => set({ where: e.target.value as 'top' | 'end' })}><option value="top">At the top (checked first)</option><option value="end">At the end</option></select></Field>
      </div>
      <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={f.enable} onChange={e => set({ enable: e.target.checked })} /> Rule is on</label>
      <Small>Reads as: {ruleWords(ruleFromForm(f) as any, level.kind)}</Small>
      {probs.map(p => <Notice key={p} kind="warn">{p}</Notice>)}
      <Row><PrimaryButton disabled={probs.length > 0} onClick={() => onSave(f)}>Stage this</PrimaryButton><GhostButton onClick={onCancel}>Cancel</GhostButton></Row>
    </Card>
  )
}

export function RulesTab({ level, state, tray, ov, canChange, stage }: TabProps) {
  const rules = projectRules(state.rules, tray, level)
  const [edit, setEdit] = useState<{ pos: number | null; form: RuleForm } | null>(null)
  const lw = level.kind
  const save = (f: RuleForm) => {
    const rule = ruleFromForm(f)
    const ok = edit?.pos == null ? stage({ op: 'rule.add', level, rule, pos: f.where === 'end' ? rules.length : 0 }) : stage({ op: 'rule.update', level, pos: edit.pos, rule })
    if (ok) setEdit(null)
  }
  return (
    <div className="flex flex-col gap-2">
      {canChange && !edit && <Row><PrimaryButton onClick={() => setEdit({ pos: null, form: newRuleForm() })}>Add a rule</PrimaryButton><Small>{rules.length} rule{rules.length === 1 ? '' : 's'}. Rules are checked from the top; the first match wins.</Small></Row>}
      {edit && <RuleEditor ov={ov} level={level} form={edit.form} title={edit.pos == null ? 'New rule' : `Change rule ${edit.pos + 1}`} onSave={save} onCancel={() => setEdit(null)} />}
      {!rules.length && <Notice kind="info">No rules here. {lw === 'cluster' ? 'Traffic follows the built-in rules and the datacenter policy.' : 'Traffic follows the policy in Options.'} {canChange ? 'Add one with "Add a rule".' : 'An admin can add one.'}</Notice>}
      {rules.map((r: ShownRule) => (
        <Card key={`${r.pos}-${r.staged ?? ''}`} tone={r.staged ? 'warn' : undefined}>
          <Row>
            <span style={{ fontFamily: 'var(--font-mono)', color: 'var(--text-muted)' }}>{r.pos + 1}</span>
            <b style={{ color: 'var(--text-bright)', overflowWrap: 'anywhere', flex: '1 1 12rem' }}>{r.staged || !r.words ? ruleWords(r, lw) : r.words}</b>
            {r.staged && <Pill tone="warn" title="Not applied yet">{r.staged === 'new' ? 'new' : 'changed'}</Pill>}
            <Pill tone={r.enable === 0 ? 'warn' : 'good'}>{r.enable === 0 ? 'Off' : 'On'}</Pill>
          </Row>
          <Small>{[r.type === 'group' ? 'security group' : r.type === 'out' ? 'outgoing' : 'incoming', r.macro && `service ${r.macro}`, r.proto && `${r.proto}${r.dport ? ' ' + r.dport : ''}`, r.iface && `on ${r.iface}`, r.comment && `"${r.comment}"`].filter(Boolean).join(' · ')}</Small>
          {canChange && !r.staged && (
            <Row>
              <GhostButton onClick={() => setEdit({ pos: r.pos, form: formFromRule(r) })}>Edit</GhostButton>
              <GhostButton onClick={() => stage({ op: 'rule.update', level, pos: r.pos, rule: { ...ruleFromForm(formFromRule(r)), enable: r.enable === 0 ? 1 : 0 } })}>{r.enable === 0 ? 'Turn on' : 'Turn off'}</GhostButton>
              <GhostButton disabled={r.pos === 0} onClick={() => stage({ op: 'rule.move', level, pos: r.pos, to: r.pos - 1 })}>Up</GhostButton>
              <GhostButton disabled={r.pos === rules.length - 1} onClick={() => stage({ op: 'rule.move', level, pos: r.pos, to: r.pos + 1 })}>Down</GhostButton>
              <DangerButton onClick={() => stage({ op: 'rule.delete', level, pos: r.pos })}>Delete</DangerButton>
            </Row>
          )}
        </Card>
      ))}
    </div>
  )
}

export function OptionsTab({ level, state, tray, canChange, stage }: TabProps) {
  const fields = optionFields(level.kind)
  const shown = projectOptions(state.options, tray, level)
  const [draft, setDraft] = useState<Record<string, string | number>>({})
  const value = (k: string, d: string | number) => (k in draft ? draft[k] : shown[k] ?? d)
  const keys = Object.keys(draft)
  return (
    <div className="flex flex-col gap-2">
      {!fields.length && <Notice kind="info">There are no options for this level.</Notice>}
      {fields.map(f => {
        const v = value(f.key, f.dflt)
        const changed = f.key in draft || (f.key in shown && shown[f.key] !== state.options[f.key])
        return (
          <Card key={f.key} tone={changed ? 'warn' : undefined}>
            <Row><b style={{ color: 'var(--text-bright)', flex: '1 1 12rem' }}>{f.label}</b><Pill tone={f.kind === 'bool' ? (Number(v) ? 'good' : 'warn') : 'accent'}>{optionValueWords(f, v)}</Pill>{changed && <Pill tone="warn">not applied yet</Pill>}</Row>
            <Small>{f.help} Default: {optionValueWords(f, f.dflt)}.</Small>
            {canChange && (
              <select aria-label={f.label} style={SEL} value={String(v)} onChange={e => setDraft(d => ({ ...d, [f.key]: f.kind === 'bool' ? Number(e.target.value) : e.target.value }))}>
                {f.kind === 'bool' && <><option value="1">On</option><option value="0">Off</option></>}
                {f.kind === 'policy' && POLICY_CHOICES.map(([x, l]) => <option key={x} value={x}>{l}</option>)}
                {f.kind === 'log' && LOG_CHOICES.map(x => <option key={x}>{x}</option>)}
              </select>
            )}
          </Card>
        )
      })}
      {canChange && keys.length > 0 && <Row><PrimaryButton onClick={() => { if (stage({ op: 'options.set', level, set: draft })) setDraft({}) }}>Stage {keys.length} option change{keys.length === 1 ? '' : 's'}</PrimaryButton><GhostButton onClick={() => setDraft({})}>Discard</GhostButton></Row>}
    </div>
  )
}

export function AliasesTab({ level, state, tray, canChange, stage }: TabProps) {
  const [f, setF] = useState({ name: '', cidr: '', comment: '' })
  const gone = (n: string) => tray.some(o => o.op === 'alias.delete' && o.name === n && 'level' in o)
  const bad = !NAME.test(f.name) ? 'A name starts with a letter and has 2 to 32 letters, digits, - or _.' : !CIDR.test(f.cidr) ? 'The address is an IP such as 10.20.0.5 or a network such as 10.20.0.0/24.' : ''
  return (
    <div className="flex flex-col gap-2">
      <Small>An alias is a name for an address or network, so rules read "from office" and not "from 10.20.0.0/24".</Small>
      {!state.aliases.length && <Notice kind="info">No aliases here.</Notice>}
      {state.aliases.map(a => (
        <Card key={a.name} tone={gone(a.name) ? 'warn' : undefined}>
          <Row><b style={{ color: 'var(--text-bright)' }}>{a.name}</b><span style={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}>{a.cidr}</span>{gone(a.name) && <Pill tone="warn">deleting</Pill>}</Row>
          {a.comment && <Small>{a.comment}</Small>}
          {canChange && !gone(a.name) && <Row><DangerButton onClick={() => stage({ op: 'alias.delete', level, name: a.name })}>Delete</DangerButton></Row>}
        </Card>
      ))}
      {canChange && (
        <Card>
          <b style={{ color: 'var(--text-bright)' }}>New alias</b>
          <div className="grid gap-2" style={{ gridTemplateColumns: 'repeat(auto-fit, minmax(10rem, 1fr))' }}>
            <Field label="Name"><input style={SEL} value={f.name} onChange={e => setF({ ...f, name: e.target.value })} /></Field>
            <Field label="Address or network"><input style={SEL} value={f.cidr} onChange={e => setF({ ...f, cidr: e.target.value })} /></Field>
            <Field label="Note"><input style={SEL} value={f.comment} onChange={e => setF({ ...f, comment: e.target.value })} /></Field>
          </div>
          {f.name && bad && <Small>{bad}</Small>}
          <Row><PrimaryButton disabled={!!bad} onClick={() => { if (stage({ op: 'alias.add', level, name: f.name, cidr: f.cidr, ...(f.comment ? { comment: f.comment } : {}) })) setF({ name: '', cidr: '', comment: '' }) }}>Stage alias</PrimaryButton></Row>
        </Card>
      )}
    </div>
  )
}

export function IpSetsTab({ level, state, canChange, stage }: TabProps) {
  const [name, setName] = useState('')
  const [entry, setEntry] = useState<{ set: string; cidr: string; nomatch: boolean } | null>(null)
  return (
    <div className="flex flex-col gap-2">
      <Small>An IP set is a list of addresses a rule can use as one name, written "+name". The set called management is also allowed to reach the nodes' web page and SSH by Proxmox's built-in rules.</Small>
      {!state.ipsets.length && <Notice kind="info">No IP sets here.</Notice>}
      {state.ipsets.map(s => (
        <Card key={s.name}>
          <Row><b style={{ color: 'var(--text-bright)' }}>{s.name}</b><Small>{s.entries.length} address{s.entries.length === 1 ? '' : 'es'}{s.comment ? ` · ${s.comment}` : ''}</Small></Row>
          {s.entries.map(e => (
            <Row key={e.cidr}><span style={{ fontFamily: 'var(--font-mono)', overflowWrap: 'anywhere' }}>{e.nomatch ? '! ' : ''}{e.cidr}</span>{e.nomatch && <Pill tone="warn">except</Pill>}{e.comment && <Small>{e.comment}</Small>}
              {canChange && <GhostButton onClick={() => stage({ op: 'ipset.entry.delete', level, name: s.name, cidr: e.cidr })}>Take out</GhostButton>}</Row>
          ))}
          {canChange && <Row><GhostButton onClick={() => setEntry({ set: s.name, cidr: '', nomatch: false })}>Add an address</GhostButton><DangerButton onClick={() => stage({ op: 'ipset.delete', level, name: s.name })}>Delete set</DangerButton></Row>}
          {entry?.set === s.name && (
            <Row>
              <input aria-label="Address or network" placeholder="10.20.0.0/24" style={{ ...SEL, maxWidth: 220 }} value={entry.cidr} onChange={e => setEntry({ ...entry, cidr: e.target.value })} />
              <label className="flex items-center gap-1 text-sm"><input type="checkbox" checked={entry.nomatch} onChange={e => setEntry({ ...entry, nomatch: e.target.checked })} /> Except this one</label>
              <PrimaryButton disabled={!CIDR.test(entry.cidr)} onClick={() => { if (stage({ op: 'ipset.entry.add', level, name: s.name, cidr: entry.cidr, ...(entry.nomatch ? { nomatch: true } : {}) })) setEntry(null) }}>Stage</PrimaryButton>
            </Row>
          )}
        </Card>
      ))}
      {canChange && <Row><input aria-label="New IP set name" placeholder="New IP set name" style={{ ...SEL, maxWidth: 220 }} value={name} onChange={e => setName(e.target.value)} /><PrimaryButton disabled={!NAME.test(name)} onClick={() => { if (stage({ op: 'ipset.add', level, name })) setName('') }}>Stage new IP set</PrimaryButton></Row>}
    </div>
  )
}

export function GroupsTab({ ov, canChange, stage, open }: { ov: Overview; canChange: boolean; stage: (o: Op) => boolean; open: (g: string) => void }) {
  const [name, setName] = useState('')
  const groups: Group[] = ov.cluster.groups
  return (
    <div className="flex flex-col gap-2">
      <Small>A security group is a named set of rules you can apply on the datacenter, a node or a guest, such as "web" for ports 80 and 443.</Small>
      {!groups.length && <Notice kind="info">No security groups yet.</Notice>}
      {groups.map(g => (
        <Card key={g.group}>
          <Row><b style={{ color: 'var(--text-bright)' }}>{g.group}</b><Small>{g.rules.length} rule{g.rules.length === 1 ? '' : 's'}{g.comment ? ` · ${g.comment}` : ''}</Small></Row>
          <Row><GhostButton onClick={() => open(g.group)}>Open its rules</GhostButton>{canChange && <DangerButton onClick={() => stage({ op: 'group.delete', group: g.group })}>Delete group</DangerButton>}</Row>
        </Card>
      ))}
      {canChange && <Row><input aria-label="New security group name" placeholder="New group name" style={{ ...SEL, maxWidth: 220 }} value={name} maxLength={18} onChange={e => setName(e.target.value)} /><PrimaryButton disabled={!NAME.test(name) || name.length > 18} onClick={() => { if (stage({ op: 'group.add', group: name })) setName('') }}>Stage new group</PrimaryButton></Row>}
    </div>
  )
}
