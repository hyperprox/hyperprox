// Plain-English readings of the Update rules (config/updates.yaml), for the rules card and the reboot controls.

import type { UpdatesRulesView } from '@hyperprox/types'

export type Rules = NonNullable<UpdatesRulesView['rules']>

export const RULES_STATE_LABEL: Record<UpdatesRulesView['state'], string> = {
  defaults: 'Rules: safe defaults',
  customised: 'Rules: customised',
  error: 'Rules file has an error',
  missing: 'Rules: being written',
}

/** Two or three lines on what the rules do. */
export function rulesSummary(r: Rules): string[] {
  const what = r.allowNodes && r.allowGuests ? 'Nodes and guests are updated' : r.allowNodes ? 'Only nodes are updated; guests are left alone' : r.allowGuests ? 'Only guests are updated; nodes and Ceph are left alone' : 'Nothing is updated: nodes and guests are both switched off'
  const verb = r.nodeUpgrade === 'upgrade' ? 'a plain upgrade, never a full upgrade' : 'a full upgrade (dist-upgrade), except on protected nodes'
  const lines = [`${what}. Nodes go one at a time and get ${verb}.`]
  const reboot = r.nodeReboot === 'manual' ? 'Nodes are never rebooted on their own: a reboot waits for a person or the Automatic reboots window.' : 'A node that needs a reboot after its update is rebooted straight away, one at a time.'
  lines.push(`${reboot} ${guestRebootText(r.guestReboot)}`)
  if (r.protectedNodes.length) lines.push(`Held packages and pinned kernels are protected on ${r.protectedNodes.map(n => n.node).join(', ')}: a run stops before it would change them.`)
  return lines
}

export function guestRebootText(g: Rules['guestReboot']): string {
  return g === 'never' ? 'Guests are never rebooted by updates.'
    : g === 'if-required' ? 'A VM that asks for a reboot after its update is rebooted then.'
    : 'Guests that ask for a reboot are rebooted in the Automatic reboots window.'
}

/** What "Reboot now (rolling)" does under the rules. */
export function rollingRebootText(r: Rules | null | undefined, waiting: number): string {
  const which = waiting ? `the ${waiting} machine${waiting === 1 ? '' : 's'} waiting for a reboot` : 'only machines that ask for a reboot'
  const prot = r?.protectedNodes.length ? ` Protected nodes (${r.protectedNodes.map(n => n.node).join(', ')}) boot their pinned kernel; a missing hold or pin stops the run.` : ''
  return `Reboots ${which}, one node at a time. Nothing is installed.${prot}`
}

/** What the rules mean for automatic reboots. */
export function autoRebootRulesText(r: Rules | null | undefined): string | null {
  if (!r) return null
  const nodes = r.nodeReboot === 'manual' ? 'Updates never reboot a node by themselves; nodes that need one wait for this window (when on) or for you.' : 'The rules reboot a node straight after its update when it needs one, one at a time.'
  return `Under the current rules: ${nodes} ${guestRebootText(r.guestReboot)}`
}
