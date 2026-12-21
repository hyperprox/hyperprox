// Prints real responses of the firewall service against the fake cluster of the tests (made-up names alpha/bravo/charlie,
// 10.20.0.x), as the routes send them ({ success, data }, or a refusal body). Run: node --import tsx test/firewall-samples.ts > api-samples.json
import { FwRefusal } from '../src/lib/firewall/model'
import { ADMIN, C, G101, actor, fakeCluster, ffile, harness } from './firewall-fake'

async function main() {
  const c = fakeCluster({ ceph: true })
  c.cluster.aliases = [{ name: 'office', cidr: '10.20.0.0/24', comment: 'Head office' }]
  c.cluster.ipset.trusted = { comment: 'Admin machines', entries: [{ cidr: '10.20.0.60' }, { cidr: '10.20.0.61', nomatch: 1 }] }
  c.cluster.groups.web = { comment: 'Public web', rules: [{ type: 'in', action: 'ACCEPT', macro: 'HTTPS', enable: 1 }] }
  c.cluster.options = { enable: 1, policy_in: 'DROP', policy_out: 'ACCEPT' }
  c.cluster.rules = [{ type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '22', source: 'office', enable: 1, comment: 'SSH from the office' }, { type: 'group', action: 'web', enable: 1 }, { type: 'in', action: 'ACCEPT', macro: 'Ping', enable: 0 }]
  c.guests[101] = ffile({ options: { enable: 1, policy_in: 'DROP' }, rules: [{ type: 'in', action: 'ACCEPT', macro: 'HTTPS', enable: 1 }], aliases: [{ name: 'db', cidr: '10.20.0.102' }] })
  c.guests[102] = ffile({ options: { enable: 1 }, rules: [{ type: 'in', action: 'DROP', proto: 'tcp', dport: '3306', enable: 1 }] })
  const h = harness(c)
  const ctx = { adminIp: ADMIN, webPort: 443 }
  const ok = (data: unknown) => ({ success: true, data })
  const refused = async (p: Promise<unknown>) => { try { await p } catch (e: any) { if (e instanceof FwRefusal) return { ok: false, success: false, code: e.code, error: e.message, ...e.extra, requestId: 'req-1' } ; throw e } throw new Error('expected refusal') }
  const out: Record<string, unknown> = {}
  out.overview = ok(await h.area.overview())
  out.levelCluster = ok(await h.area.level({ kind: 'cluster' }))
  out.levelGuest = ok(await h.area.level({ kind: 'guest', node: 'alpha', vmid: '101', type: 'lxc' }))
  out.previewSoftProblem = ok(await h.area.preview(actor(), { ops: [{ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '22', comment: 'No SSH' } }] }, ctx))
  out.previewHardProblem = ok(await h.area.preview(actor(), { ops: [{ op: 'rule.add', level: C, rule: { type: 'in', action: 'DROP', proto: 'tcp', dport: '8006' } }] }, ctx))
  out.previewRefusedStep = await refused(h.area.preview(actor(), { ops: [{ op: 'rule.delete', level: C, pos: 9 }] }, ctx))
  const hardPlan = (out.previewHardProblem as any).data.previewId
  out.applyRefusedHard = await refused(h.area.apply(actor(), { previewId: hardPlan, overrides: ['hyperprox-web'] }, ctx))
  const clean = await h.area.preview(actor(), { ops: [{ op: 'rule.add', level: G101, rule: { type: 'in', action: 'ACCEPT', proto: 'tcp', dport: '8080', comment: 'App' } }, { op: 'alias.add', level: G101, name: 'office', cidr: '10.20.0.0/24' }] }, ctx)
  out.previewClean = ok(clean)
  out.apply = ok(await h.area.apply(actor(), { previewId: clean.previewId }, ctx))
  out.pending = ok(await h.area.pendingAnswer())
  out.applyRefusedBusy = await refused(h.area.apply(actor(), { previewId: (await h.area.preview(actor(), { ops: [{ op: 'rule.delete', level: C, pos: 2 }] }, ctx)).previewId }, ctx))
  out.overviewWithPending = ok(await h.area.overview())
  await h.area.undo(actor(), (await h.area.pendingAnswer()).pending!.id)
  out.pendingAfterUndo = ok(await h.area.pendingAnswer())
  // the datacenter firewall is off, and turning it on
  const c2 = fakeCluster(); c2.cluster.options = {}
  const h2 = harness(c2)
  out.overviewFirewallOff = ok(await h2.area.overview())
  out.previewEnable = ok(await h2.area.preview(actor(), { ops: [{ op: 'options.set', level: C, set: { enable: 1, policy_in: 'DROP', policy_out: 'ACCEPT' }, delete: [] }] }, ctx))
  out.applyRefusedPhrase = await refused(h2.area.apply(actor(), { previewId: (out.previewEnable as any).data.previewId }, ctx))
  process.stdout.write(JSON.stringify(out, null, 2) + '\n')
}
main().catch(e => { console.error(e); process.exit(1) })
