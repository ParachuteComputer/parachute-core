// How often was a shape hint acted on in the same turn? node tools/followed.mjs <arm>
import fs from 'node:fs'; import { ROOT } from './lib.mjs';
const arm = process.argv[2]; const tally = {};
for (const sc of fs.readdirSync(`${ROOT}/runs/${arm}`)) { if (!fs.statSync(`${ROOT}/runs/${arm}/${sc}`).isDirectory()) continue; for (const run of fs.readdirSync(`${ROOT}/runs/${arm}/${sc}`)) { const model = run.split('-')[0]; const d = `${ROOT}/runs/${arm}/${sc}/${run}`;
  for (const f of fs.readdirSync(d).filter((x) => /^d\d+-t\d+(-yes)?\.jsonl$/.test(x))) {
    const seq = []; for (const l of fs.readFileSync(`${d}/${f}`, 'utf8').split('\n')) { let m; try { m = JSON.parse(l); } catch { continue; }
      if (m.type === 'assistant') for (const c of m.message?.content ?? []) if (c.type === 'tool_use') seq.push({ call: c.name.replace('mcp__parachute__', ''), input: JSON.stringify(c.input) });
      if (m.type === 'user') for (const c of m.message?.content ?? []) if (c.type === 'tool_result') { const t = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x) => x.text ?? '').join('\n'); seq.push({ result: t }); } }
    for (const [code, re] of [['undeclared_fields', /"undeclared_fields"/], ['no_path', /"no_path"/]]) { const i = seq.findIndex((s) => s.result && re.test(s.result)); if (i < 0) continue;
      const after = seq.slice(i + 1).filter((s) => s.call); const did = code === 'no_path' ? after.some((s) => s.call === 'update-record' && /"path"/.test(s.input)) : after.some((s) => s.call === 'manage-types');
      const k = `${model} ${code}`; tally[k] ??= { seen: 0, acted: 0 }; tally[k].seen++; if (did) tally[k].acted++; } } } }
for (const [k, v] of Object.entries(tally).sort()) console.log(`${arm} ${k}: acted in the same turn ${v.acted}/${v.seen}`);
