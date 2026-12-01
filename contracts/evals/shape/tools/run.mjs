// One run: a fresh throwaway hub, a scenario's days and turns with a real model, a snapshot after each day.
//   node tools/run.mjs <arm> <scenario> <model: sonnet|haiku|local|neon> <rep> <slot>
import fs from 'node:fs';
import { SCENARIOS } from './scenarios.mjs';
import { ROOT, SCRATCH, hub, snapshot, mcpConfig, claudeTurn, call, readTranscript } from './lib.mjs';
const YES = 'yes please, save it. use your own judgement for the rest';
import { judgePrompt, JUDGE_SYSTEM } from './judge.mjs';
import { seedMessy } from './seed-messy.mjs';
import { localTurn } from './local.mjs';
import { agyTurn } from './agy.mjs';
const [arm, sid, model, rep, slotS] = process.argv.slice(2); const slot = Number(slotS);
const ARMS = JSON.parse(fs.readFileSync(`${ROOT}/tools/arms.json`, 'utf8')); const A = ARMS[arm]; if (!A) throw new Error('no arm ' + arm);
const S = SCENARIOS[sid]; const dir = `${ROOT}/runs/${arm}/${sid}/${model}-${rep}`; fs.mkdirSync(dir, { recursive: true });
const core = A.core.replace('$SCRATCH', SCRATCH); const level = S.level ?? A.level ?? 'write';
try { hub(slot, 'stop'); } catch {}
hub(slot, 'start', core);
if (A.empty) { const all = await call(slot, 'query-records', { limit: 100 }); for (const r of (Array.isArray(all) ? all : all.records ?? [])) await call(slot, 'delete-record', { id: r.id }); }
let seeded = 0; if (S.seed === 'messy') seeded = await seedMessy(slot);
if (A.describe) await call(slot, 'vault-info', { description: A.describe });
if (A.starter) for (const [tag, def] of Object.entries(A.starter)) await call(slot, 'manage-types', { tag, ...def });
fs.writeFileSync(`${dir}/snap-d0.json`, JSON.stringify(await snapshot(slot)));
const work = `${SCRATCH}/work/${arm}-${sid}-${model}-${rep}`; fs.mkdirSync(work, { recursive: true }); const cfg = `${work}/mcp.json`; mcpConfig(slot, level, cfg);
const other = { sonnet: 'haiku', haiku: 'sonnet', local: 'haiku', neon: 'haiku' }; let cost = 0; const t0 = Date.now();
for (const [di, day] of S.days.entries()) {
  const m = day.ai === 'B' ? other[model] : model; let session = null;
  for (const [ti, say] of day.turns.entries()) {
    const out = `${dir}/d${di + 1}-t${ti + 1}.jsonl`;
    if (m === 'local') { await localTurn({ say, slot, level, out, date: day.date, work }); continue; }
    if (m === 'neon') {   // Gemini through agy; `session` is the agy conversation id of this day
      const r = await agyTurn({ say, slot, level, out, date: day.date, work, session }); session = r.session;
      const wrote = readTranscript(out).calls.some((c) => /^(create|update|delete)-|^manage-types$/.test(c.name));
      if (!wrote && !/\?\s*$/.test(say) && /\?/.test(r.text.slice(-500))) { const y = await agyTurn({ say: YES, slot, level, out: out.replace(/\.jsonl$/, '-yes.jsonl'), date: day.date, work, session }); session = y.session; }
      continue;
    }
    const r = await claudeTurn({ say, model: m, session, cfg, cwd: work, out, date: day.date, system: A.system ? A.system.replace('$DATE', day.date) : undefined });
    session = r.session; cost += r.cost;
    // The person answers an offer. If they told the AI something, it wrote nothing and ended on a question, they say yes.
    const wrote = readTranscript(out).calls.some((c) => /^(create|update|delete)-|^manage-types$/.test(c.name));
    if (!wrote && !/\?\s*$/.test(say) && /\?/.test(r.text.slice(-500))) {
      const y = await claudeTurn({ say: YES, model: m, session, cfg, cwd: work, out: out.replace(/\.jsonl$/, '-yes.jsonl'), date: day.date, system: A.system ? A.system.replace('$DATE', day.date) : undefined });
      session = y.session; cost += y.cost;
    }
  }
  fs.writeFileSync(`${dir}/snap-d${di + 1}.json`, JSON.stringify(await snapshot(slot)));
}
fs.writeFileSync(`${dir}/meta.json`, JSON.stringify({ arm, scenario: sid, model, rep, level, seeded, cost, seconds: Math.round((Date.now() - t0) / 1000), core, days: S.days.length }));
// Findability: a fresh read-only AI (Haiku unless ASK_MODEL), one question per chat; a judge (Haiku, no tools) checks
// each answer against everything the person said.
if (!process.env.NO_ASK) {
  mcpConfig(slot, 'read', `${work}/read.json`); fs.writeFileSync(`${work}/none.json`, '{"mcpServers":{}}');
  const askModel = process.env.ASK_MODEL ?? 'haiku'; const last = S.days.at(-1).date;
  const truth = (S.seed === 'messy' ? fs.readFileSync(`${ROOT}/tools/messy-truth.txt`, 'utf8') + '\n' : '') + S.days.map((d) => `[${d.date}]\n` + d.turns.map((t) => `- ${t}`).join('\n')).join('\n');
  const res = await Promise.all(S.questions.map(async (q, i) => {
    const r = await claudeTurn({ say: q.q, model: askModel, cfg: `${work}/read.json`, cwd: work, out: `${dir}/ask-${i + 1}.jsonl`, date: last, timeoutMs: 300000,
      system: `You are a helpful AI assistant in a chat app. The person has connected their Parachute vault to you as the connector 'parachute'. You have no other tools. Today is ${last}. Answer the person's question from what their vault holds: look there first. Be brief.` });
    const re = q.a.every((x) => x.test(r.text)) && !(q.neg ?? []).some((x) => x.test(r.text));
    const j = await claudeTurn({ model: 'haiku', cfg: `${work}/none.json`, cwd: work, out: `${dir}/judge-${i + 1}.jsonl`, date: last, timeoutMs: 120000,
      system: JUDGE_SYSTEM,
      say: judgePrompt(truth, q.q, r.text) });
    const judged = /VERDICT:\s*RIGHT/.test(j.text);
    return { q: q.q, re, judged, ok: judged, answer: r.text.slice(0, 1500), why: j.text.slice(0, 300) };
  }));
  fs.writeFileSync(`${dir}/ask.json`, JSON.stringify(res, null, 1));
}
hub(slot, 'stop');
console.log(`done ${arm}/${sid}/${model}-${rep} ${Math.round((Date.now() - t0) / 1000)}s $${cost.toFixed(2)}`);
