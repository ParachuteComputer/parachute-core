// Re-grade saved answers with the current judge: node tools/rejudge.mjs <arm> [concurrency=8]
import fs from 'node:fs'; import { SCENARIOS } from './scenarios.mjs'; import { ROOT, SCRATCH, claudeTurn } from './lib.mjs'; import { judgePrompt, JUDGE_SYSTEM } from './judge.mjs';
const [arm, concS = '8'] = process.argv.slice(2); const work = `${SCRATCH}/work/rejudge`; fs.mkdirSync(work, { recursive: true }); fs.writeFileSync(`${work}/none.json`, '{"mcpServers":{}}');
const jobs = [];
for (const sc of fs.readdirSync(`${ROOT}/runs/${arm}`).filter((x) => SCENARIOS[x])) for (const run of fs.readdirSync(`${ROOT}/runs/${arm}/${sc}`)) {
  const f = `${ROOT}/runs/${arm}/${sc}/${run}/ask.json`; if (!fs.existsSync(f)) continue; const asks = JSON.parse(fs.readFileSync(f, 'utf8')); if (asks.every((a) => a.j2 !== undefined) && !process.env.REDO) continue;
  const S = SCENARIOS[sc]; const truth = (S.seed === 'messy' ? fs.readFileSync(`${ROOT}/tools/messy-truth.txt`, 'utf8') + '\n' : '') + S.days.map((d) => `[${d.date}]\n` + d.turns.map((t) => `- ${t}`).join('\n')).join('\n');
  jobs.push({ f, asks, truth, n: asks.length, id: `${sc}-${run}` });
}
let i = 0; const worker = async () => { for (;;) { const j = jobs[i++]; if (!j) return;
  await Promise.all(j.asks.map(async (a, k) => { const r = await claudeTurn({ model: 'haiku', cfg: `${work}/none.json`, cwd: work, out: `${work}/${j.id}-${k}.jsonl`, date: '', system: JUDGE_SYSTEM, say: judgePrompt(j.truth, a.q, a.answer), timeoutMs: 120000 });
    a.j2 = /VERDICT:\s*RIGHT/.test(r.text); a.ok = a.j2; a.why = r.text.slice(0, 300); }));
  fs.writeFileSync(j.f, JSON.stringify(j.asks, null, 1)); } };
await Promise.all(Array.from({ length: Number(concS) }, worker)); console.log('rejudged', jobs.length, 'runs');
