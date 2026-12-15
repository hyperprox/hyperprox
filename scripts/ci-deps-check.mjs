// Reads `pnpm audit --json` output and the allow-list; prints what blocks and exits 1 if anything does.
import { readFileSync } from 'node:fs';

const [auditFile, allowFile] = process.argv.slice(2);
const audit = JSON.parse(readFileSync(auditFile, 'utf8'));
if (!audit.advisories) {
  console.error('pnpm audit returned no advisory data (registry unreachable?):', JSON.stringify(audit).slice(0, 300));
  process.exit(1);
}
const allow = JSON.parse(readFileSync(allowFile, 'utf8')).advisories ?? [];
const today = new Date().toISOString().slice(0, 10);

let bad = 0;
for (const e of allow) {
  if (!e.id || !e.reason || !/^\d{4}-\d{2}-\d{2}$/.test(e.expires ?? '')) {
    console.error(`allow-list entry needs id, reason and expires (YYYY-MM-DD): ${JSON.stringify(e)}`);
    bad++;
  }
}
const live = new Map(allow.filter((e) => e.expires >= today).map((e) => [e.id, e]));
for (const e of allow) if (e.expires < today) console.error(`allow-list entry for ${e.id} expired on ${e.expires}; it no longer counts`);

const used = new Set();
for (const a of Object.values(audit.advisories)) {
  if (a.severity !== 'high' && a.severity !== 'critical') continue;
  const id = a.github_advisory_id;
  if (live.has(id)) { used.add(id); continue; }
  bad++;
  console.error(`${a.severity.toUpperCase()} ${id} ${a.module_name} ${a.vulnerable_versions} (fixed in ${a.patched_versions}): ${a.title}`);
  for (const f of a.findings ?? []) for (const p of f.paths ?? []) console.error(`    via ${p}`);
}
for (const id of live.keys()) if (!used.has(id)) console.log(`note: allow-list entry ${id} matched nothing; it can be removed`);
console.log(bad ? `${bad} blocking problem(s)` : `no blocking advisories (${used.size} allow-listed)`);
process.exit(bad ? 1 : 0);
