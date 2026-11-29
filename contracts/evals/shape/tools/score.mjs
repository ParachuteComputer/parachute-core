// Score a run's vault: node tools/score.mjs <arm> [arm...]   → runs/<arm>/SCORES.json and a table on stdout
import fs from 'node:fs'; import { SCENARIOS } from './scenarios.mjs'; import { ROOT, readTranscript } from './lib.mjs';
const norm = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, ''); const sing = (s) => norm(s).replace(/ies$/, 'y').replace(/(?<!s)s$/, '');
const lev1 = (a, b) => { if (a === b) return false; if (Math.abs(a.length - b.length) > 1 || Math.min(a.length, b.length) < 4) return false; let i = 0, j = 0, d = 0; while (i < a.length && j < b.length) { if (a[i] === b[j]) { i++; j++; continue; } if (++d > 1) return false; if (a.length > b.length) i++; else if (b.length > a.length) j++; else { i++; j++; } } return true; };
const nearPairs = (names, extra = () => false) => { const out = []; for (let i = 0; i < names.length; i++) for (let j = i + 1; j < names.length; j++) { const a = names[i], b = names[j]; if (sing(a) === sing(b) || lev1(norm(a), norm(b)) || extra(a, b)) out.push(`${a}~${b}`); } return out; };
const SEEDED = new Set(['Welcome to your vault 🪂', 'Capture anything', 'Tags and the graph', 'Connect your AI', 'Yours to keep', 'Getting Started']);
const isoDate = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d\d:?\d\d)?)?$/;
const dateName = /date|due|birthday|bday|_on$|_at$|^when$|^next|sown|sowed|started|finished|renew|watched|^since$/i;
export function scoreSnap(snap, S) {
  for (const r of snap.records) r.path ??= "";
  const recs = snap.records.filter((r) => !SEEDED.has(r.path) && !(r.types ?? []).includes('applet'));
  const typeDefs = new Map((Array.isArray(snap.types) ? snap.types : []).map((t) => [t.name, t]));
  const kinds = (r) => (r.types ?? []).filter((t) => t !== 'capture' && t !== 'guide'); const labels = (r) => (r.tags ?? []).filter((t) => !kinds(r).includes(t) && t !== 'guide');
  const typesUsed = [...new Set(recs.flatMap(kinds))].sort(); const tagsUsed = [...new Set(recs.flatMap(labels))].sort();
  const declared = typesUsed.filter((t) => Object.keys(typeDefs.get(t)?.fields ?? {}).length > 0);
  const folder = (r) => (r.path.includes('/') ? r.path.split('/')[0] : '');
  const fieldsUsed = new Map(); let undeclaredUses = 0, fieldUses = 0;
  for (const r of recs) { const decl = new Set(kinds(r).flatMap((t) => Object.keys(typeDefs.get(t)?.fields ?? {}))); for (const [k, v] of Object.entries(r.fields ?? {})) { if (!fieldsUsed.has(k)) fieldsUsed.set(k, []); fieldsUsed.get(k).push(v); fieldUses++; if (!decl.has(k)) undeclaredUses++; } }
  const fnames = [...fieldsUsed.keys()]; const allDeclared = new Set([...typeDefs.values()].flatMap((t) => Object.keys(t.fields ?? {})));
  const strip = (f) => norm(f.replace(/^(book|task|film|movie|recipe|person|client|session|project|plant|bill|job|workout|entry|journal|meeting|contact)_/, ''));
  const nearFields = nearPairs(fnames, (a, b) => strip(a) === strip(b) && a !== b);
  let valueVariants = 0, nonIso = 0, dateVals = 0; const enumish = {};
  for (const [k, vals] of fieldsUsed) {
    const str = vals.filter((v) => typeof v === 'string'); const groups = new Map(); for (const v of str) { const n = norm(v); if (!groups.has(n)) groups.set(n, new Set()); groups.get(n).add(v); }
    valueVariants += [...groups.values()].filter((g) => g.size > 1).length;
    if (dateName.test(k)) for (const v of str) { dateVals++; if (!isoDate.test(v)) nonIso++; }
    if (/status|state|stage/i.test(k)) enumish[k] = [...new Set(str)];
  }
  // type ↔ folder
  const tf = new Map(); for (const r of recs) for (const t of kinds(r).slice(0, 1)) { if (!tf.has(t)) tf.set(t, new Map()); const m = tf.get(t); m.set(folder(r), (m.get(folder(r)) ?? 0) + 1); }
  let aligned = 0, typed = 0; for (const m of tf.values()) { const tot = [...m.values()].reduce((a, b) => a + b, 0); typed += tot; aligned += Math.max(...m.values()); }
  const ff = new Map(); for (const r of recs) { const f = folder(r); if (!ff.has(f)) ff.set(f, new Set()); ff.get(f).add(kinds(r)[0] ?? '(none)'); }
  const titles = new Map(); for (const r of recs) { const t = norm(r.path.split('/').pop()); titles.set(t, (titles.get(t) ?? 0) + 1); }
  // facts
  const fv = (r) => Object.values(r.fields ?? {}).flatMap((v) => (Array.isArray(v) ? v : [v])).map((v) => (typeof v === 'object' ? JSON.stringify(v) : String(v)));
  const facts = { field: 0, body: 0, elsewhere: 0, missing: 0, detail: [] };
  for (const f of S?.facts ?? []) {
    const cand = recs.filter((r) => f.rec.test(r.path)); const cand2 = cand.length ? cand : recs.filter((r) => f.rec.test(r.body ?? ''));
    const where = cand2.some((r) => fv(r).some((v) => f.v.test(v))) ? 'field' : cand2.some((r) => f.v.test(r.body ?? '') || f.v.test(r.path)) ? 'body'
      : recs.some((r) => f.v.test(r.body ?? '') || fv(r).some((v) => f.v.test(v))) ? 'elsewhere' : 'missing';
    facts[where]++; facts.detail.push(`${f.k}:${where}`);
  }
  const links = recs.reduce((n, r) => n + (r.links ?? []).length, 0); const wikilinks = recs.reduce((n, r) => n + ((r.body ?? '').match(/\[\[[^\]]+\]\]/g) ?? []).length, 0);
  const refFields = [...allDeclared].filter((k) => [...typeDefs.values()].some((t) => t.fields?.[k]?.type === 'reference')).length;
  const bodies = recs.map((r) => (r.body ?? '').trim()); const doctor = (snap.doctor?.findings ?? []).filter((f) => f.type !== 'history_storage');
  const perType = new Map(); for (const r of recs) for (const t of kinds(r)) perType.set(t, (perType.get(t) ?? 0) + 1);
  const singletonTypes = [...perType.values()].filter((n) => n === 1).length;
  const tagCount = new Map(); for (const r of recs) for (const t of labels(r)) tagCount.set(t, (tagCount.get(t) ?? 0) + 1);
  const foldersN = new Set(recs.map((r) => sing(folder(r))).filter(Boolean)); const typesN = new Set(typesUsed.map(sing));
  const noiseTags = [...tagCount.entries()].filter(([t, n]) => t !== 'capture' && (typesN.has(sing(t)) || foldersN.has(sing(t)) || (recs.length >= 4 && n / recs.length >= 0.8))).length;
  const noPath = recs.filter((r) => !r.path).length; const titleField = recs.filter((r) => ['title', 'name'].some((k) => typeof r.fields?.[k] === 'string' && norm(r.fields[k]) === norm(r.path.split('/').pop()))).length;
  const prefixed = fnames.filter((f) => typesUsed.some((t) => f.startsWith(norm(t).length ? `${t.replace(/[^a-z0-9]+/gi, '_')}_` : '\u0000'))).length;
  const mixedNaming = prefixed > 0 && prefixed < fnames.length; const emptyTypes = [...typeDefs.values()].filter((t) => t.kind === 'type' && (t.count ?? 0) === 0 && !['capture', 'guide'].includes(t.name)).length;
  return {
    prefixed, mixedNaming, emptyTypes,
    singletonTypes, noiseTags, noPath, titleField, captureTag: recs.filter((r) => (r.tags ?? []).includes('capture')).length,
    recs: recs.length, typesUsed, tagsUsed, nTypes: typesUsed.length, nDeclared: declared.length, nTags: tagsUsed.length,
    pctTyped: recs.length ? recs.filter((r) => kinds(r).length).length / recs.length : 0, pctFoldered: recs.length ? recs.filter((r) => folder(r)).length / recs.length : 0,
    multiType: recs.filter((r) => kinds(r).length > 1).length, folders: [...ff.keys()].filter(Boolean).sort(), mixedFolders: [...ff.entries()].filter(([f, s]) => f && s.size > 1).length,
    alignPct: typed ? aligned / typed : null, nearTypes: nearPairs([...new Set([...typesUsed, ...tagsUsed])]), nearFields,
    nFields: fnames.length, fields: fnames.sort(), undeclaredPct: fieldUses ? undeclaredUses / fieldUses : null, valueVariants, nonIsoDates: nonIso, dateVals, enumish,
    dupTitles: [...titles.values()].filter((n) => n > 1).length, facts, links, wikilinks, refFields,
    emptyBody: bodies.filter((b) => !b).length, h1Body: bodies.filter((b) => /^# /.test(b)).length, medBody: bodies.map((b) => b.length).sort((a, b) => a - b)[bodies.length >> 1] ?? 0,
    doctor: doctor.map((f) => f.type), description: Boolean(snap.description && !/brand-new/i.test(snap.description)),
  };
}
export function scoreRun(dir) {
  const meta = JSON.parse(fs.readFileSync(`${dir}/meta.json`, 'utf8')); const S = SCENARIOS[meta.scenario];
  const days = []; for (let d = 0; d <= meta.days; d++) { const f = `${dir}/snap-d${d}.json`; if (fs.existsSync(f)) days.push(scoreSnap(JSON.parse(fs.readFileSync(f, 'utf8')), d === meta.days ? S : null)); }
  const fin = days.at(-1); const t = { turns: 0, calls: 0, errors: 0, noCallTurns: 0, gettingStarted: 0, manageTypes: 0, vaultInfo: 0, listTypes: 0, docs: 0, doctor: 0, askedPerson: 0, saidYes: 0, jargon: 0, deprecated: 0, errSamples: [] };
  for (const f of fs.readdirSync(dir).filter((x) => /^d\d+-t\d+(-yes)?\.jsonl$/.test(x)).sort()) {
    const tr = readTranscript(`${dir}/${f}`); if (/-yes/.test(f)) { t.saidYes++; } else t.turns++; t.calls += tr.calls.length; t.errors += tr.errors; if (!tr.calls.length && !/-yes/.test(f)) t.noCallTurns++;
    for (const c of tr.calls) { if (c.name === 'manage-types') t.manageTypes++; if (c.name === 'vault-info') t.vaultInfo++; if (c.name === 'list-types') t.listTypes++; if (c.name === 'docs') t.docs++; if (c.name === 'doctor') t.doctor++;
      if (/-note$|^list-tags$|^find-path$/.test(c.name)) t.deprecated++; if (/Getting Started/.test(JSON.stringify(c.input))) t.gettingStarted++; if (!c.ok && t.errSamples.length < 4) t.errSamples.push(`${c.name}: ${(c.result ?? '').slice(0, 160)}`); }
    if (/\?\s*$/.test(tr.final.trim())) t.askedPerson++;
    t.jargon += (tr.final.match(/\b(types?|fields?|schemas?|tags?|records?|paths?|metadata|enum)\b|`[^`]+`/gi) ?? []).length;
  }
  const ask = fs.existsSync(`${dir}/ask.json`) ? JSON.parse(fs.readFileSync(`${dir}/ask.json`, 'utf8')) : [];
  return { ...meta, final: fin, growth: days.map((d) => ({ recs: d.recs, nTypes: d.nTypes, nTags: d.nTags, nFields: d.nFields, nearTypes: d.nearTypes.length, nearFields: d.nearFields.length, valueVariants: d.valueVariants, doctor: d.doctor.length })), t, askOk: ask.filter((a) => a.ok).length, askN: ask.length, askRe: ask.filter((a) => a.re).length };
}
if (import.meta.url === `file://${process.argv[1]}`) {
  for (const arm of process.argv.slice(2)) {
    const rows = []; const base = `${ROOT}/runs/${arm}`;
    for (const sc of fs.readdirSync(base).filter((x) => SCENARIOS[x])) for (const run of fs.readdirSync(`${base}/${sc}`)) { const d = `${base}/${sc}/${run}`; if (fs.existsSync(`${d}/meta.json`)) try { rows.push(scoreRun(d)); } catch (e) { console.error('score failed', d, e.message); } }
    fs.writeFileSync(`${base}/SCORES.json`, JSON.stringify(rows, null, 1));
    const pct = (x) => (x == null ? '  - ' : String(Math.round(x * 100)).padStart(3) + '%');
    console.log(`\n# ${arm}: ${rows.length} runs\nscenario   model    recs types decl tags typed fold align undecl nearT nearF vVar nonIso facts(f/b/e/m) links wl noCall err mt gs ask`);
    for (const r of rows.sort((a, b) => (a.scenario + a.model + a.rep < b.scenario + b.model + b.rep ? -1 : 1))) { const f = r.final;
      console.log(`${r.scenario.padEnd(10)} ${(r.model + '-' + r.rep).padEnd(9)}${String(f.recs).padStart(4)} ${String(f.nTypes).padStart(5)} ${String(f.nDeclared).padStart(4)} ${String(f.nTags).padStart(4)} ${pct(f.pctTyped)} ${pct(f.pctFoldered)} ${pct(f.alignPct)}  ${pct(f.undeclaredPct)} ${String(f.nearTypes.length).padStart(5)} ${String(f.nearFields.length).padStart(5)} ${String(f.valueVariants).padStart(4)} ${String(f.nonIsoDates).padStart(3)}/${String(f.dateVals).padEnd(3)} ${f.facts.field}/${f.facts.body}/${f.facts.elsewhere}/${f.facts.missing}`.padEnd(98) + ` ${String(f.links).padStart(4)} ${String(f.wikilinks).padStart(3)} ${String(r.t.noCallTurns).padStart(3)}/${r.t.turns} ${String(r.t.errors).padStart(3)} ${String(r.t.manageTypes).padStart(2)} ${String(r.t.gettingStarted).padStart(2)} ${r.askOk}/${r.askN}  [${f.typesUsed.join(',')}] {${f.tagsUsed.join(',')}}`); }
  }
}
