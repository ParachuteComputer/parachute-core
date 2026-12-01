// A run as a person would read it: node tools/show.mjs <run dir> [W]
import fs from 'node:fs'; import { readTranscript } from './lib.mjs';
const dir = process.argv[2], W = Number(process.argv[3] ?? 300);
for (const f of fs.readdirSync(dir).filter((x) => /^d\d+-t\d+(-yes)?\.jsonl$/.test(x)).sort()) {
  const t = readTranscript(`${dir}/${f}`); console.log(`\n── ${f}`);
  for (const c of t.calls) console.log(`  ${c.ok ? '→' : '✗'} ${c.name} ${JSON.stringify(c.input).slice(0, W)}${c.ok ? '' : '\n     ' + (c.result ?? '').slice(0, 300)}`);
  console.log('  AI: ' + t.final.slice(0, W * 3).replace(/\n/g, '\n      '));
}
