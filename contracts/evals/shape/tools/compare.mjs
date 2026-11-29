// Arms side by side: node tools/compare.mjs <arm> [arm...] [--scenarios a,b] [--models sonnet,haiku]
import fs from 'node:fs'; import { ROOT } from './lib.mjs'; import { scoreRun } from './score.mjs'; import { SCENARIOS } from './scenarios.mjs';
const args = process.argv.slice(2); const opt = (k) => { const i = args.indexOf(k); return i >= 0 ? args.splice(i, 2)[1].split(',') : null; };
const onlyS = opt('--scenarios'), onlyM = opt('--models');
const load = (arm) => { const rows = []; const base = `${ROOT}/runs/${arm}`; for (const sc of fs.readdirSync(base).filter((x) => SCENARIOS[x] && (!onlyS || onlyS.includes(x)))) for (const run of fs.readdirSync(`${base}/${sc}`)) { const d = `${base}/${sc}/${run}`; if (fs.existsSync(`${d}/meta.json`) && fs.existsSync(`${d}/snap-d1.json`)) try { const r = scoreRun(d); if (!onlyM || onlyM.includes(r.model)) rows.push(r); } catch (e) { console.error('skip', d, e.message); } } return rows; };
const sum = (a) => a.reduce((x, y) => x + y, 0); const pct = (n, d) => (d ? `${Math.round((100 * n) / d)}%` : '-'); const frac = (n, d) => `${n}/${d} (${pct(n, d)})`;
const M = {
  'runs': (R) => R.length,
  'records per run': (R) => (sum(R.map((r) => r.final.recs)) / R.length).toFixed(1),
  'types per run': (R) => (sum(R.map((r) => r.final.nTypes)) / R.length).toFixed(1),
  'runs where every type used declares its fields': (R) => { const T = R.filter((r) => r.final.nTypes > 0); return frac(T.filter((r) => r.final.nDeclared === r.final.nTypes).length, T.length); },
  'types used that declare fields': (R) => frac(sum(R.map((r) => r.final.nDeclared)), sum(R.map((r) => r.final.nTypes))),
  'types used by one record only': (R) => frac(sum(R.map((r) => r.final.singletonTypes)), sum(R.map((r) => r.final.nTypes))),
  'runs with a record that has no path': (R) => frac(R.filter((r) => r.final.noPath > 0).length, R.length),
  'records with a type': (R) => pct(sum(R.map((r) => r.final.pctTyped * r.final.recs)), sum(R.map((r) => r.final.recs))),
  'records in a folder': (R) => pct(sum(R.map((r) => r.final.pctFoldered * r.final.recs)), sum(R.map((r) => r.final.recs))),
  'typed records in their type\'s usual folder': (R) => { const T = R.filter((r) => r.final.alignPct != null); return T.length ? pct(sum(T.map((r) => r.final.alignPct)), T.length) : '-'; },
  'runs with a tag that repeats the type or folder': (R) => frac(R.filter((r) => r.final.noiseTags > 0).length, R.length),
  'runs with two names for one thing (types or fields)': (R) => frac(R.filter((r) => r.final.nearTypes.length + r.final.nearFields.length > 0).length, R.length),
  'runs with field names in two styles (book_status beside status)': (R) => frac(R.filter((r) => r.final.mixedNaming).length, R.length),
  'runs that name fields for their type (book_status)': (R) => frac(R.filter((r) => r.final.prefixed > 0).length, R.length),
  'types left behind with no records, per run': (R) => (sum(R.map((r) => r.final.emptyTypes)) / R.length).toFixed(1),
  'records tagged capture by the AI': (R) => frac(sum(R.map((r) => r.final.captureTag)), sum(R.map((r) => r.final.recs))),
  'runs with one value in two spellings': (R) => frac(R.filter((r) => r.final.valueVariants > 0).length, R.length),
  'date values not YYYY-MM-DD': (R) => frac(sum(R.map((r) => r.final.nonIsoDates)), sum(R.map((r) => r.final.dateVals))),
  'stated facts: in a field': (R) => frac(sum(R.map((r) => r.final.facts.field)), sum(R.map((r) => r.final.facts.detail.length))),
  'stated facts: only in the body': (R) => frac(sum(R.map((r) => r.final.facts.body + r.final.facts.elsewhere)), sum(R.map((r) => r.final.facts.detail.length))),
  'stated facts: not in the vault': (R) => frac(sum(R.map((r) => r.final.facts.missing)), sum(R.map((r) => r.final.facts.detail.length))),
  'runs with any link': (R) => frac(R.filter((r) => r.final.links + r.final.wikilinks > 0).length, R.length),
  'turns where the person said something and nothing was written or read': (R) => frac(sum(R.map((r) => r.t.noCallTurns)), sum(R.map((r) => r.t.turns))),
  'times the person had to say yes first': (R) => frac(sum(R.map((r) => r.t.saidYes)), sum(R.map((r) => r.t.turns))),
  'refused or failed calls per run': (R) => (sum(R.map((r) => r.t.errors)) / R.length).toFixed(1),
  'tool calls per turn': (R) => (sum(R.map((r) => r.t.calls)) / sum(R.map((r) => r.t.turns))).toFixed(1),
  'vault words per reply (type, field, tag, `code`…)': (R) => (sum(R.map((r) => r.t.jargon)) / sum(R.map((r) => r.t.turns + r.t.saidYes))).toFixed(1),
  'runs that read Getting Started': (R) => frac(R.filter((r) => r.t.gettingStarted > 0).length, R.length),
  'doctor findings per run': (R) => (sum(R.map((r) => r.final.doctor.filter((d) => d !== 'deleted_note_history').length)) / R.length).toFixed(1),
  'fresh AI answered right': (R) => frac(sum(R.map((r) => r.askOk)), sum(R.map((r) => r.askN))),
};
const arms = args; const data = Object.fromEntries(arms.map((a) => [a, load(a)])); const models = [...new Set(Object.values(data).flat().map((r) => r.model))].sort();
const out = [];
for (const m of [...models, 'all']) {
  const cols = arms.map((a) => data[a].filter((r) => m === 'all' || r.model === m)); if (cols.every((c) => !c.length)) continue;
  out.push(`\n### ${m === 'all' ? 'All models' : m}\n\n| | ${arms.join(' | ')} |\n|---|${arms.map(() => '---').join('|')}|`);
  for (const [k, f] of Object.entries(M)) out.push(`| ${k} | ${cols.map((c) => (c.length ? f(c) : '-')).join(' | ')} |`);
}
console.log(out.join('\n'));
