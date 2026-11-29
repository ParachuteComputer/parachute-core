// Run many: node tools/batch.mjs <arm> <scenarios|all> <models> <reps e.g. 1-3> [concurrency=6] [slot0=0]
import { spawn } from 'node:child_process'; import fs from 'node:fs'; import { SCENARIOS } from './scenarios.mjs'; import { ROOT } from './lib.mjs';
const [arm, scs, models, reps, concS = '6', slot0S = '0'] = process.argv.slice(2); const [r0, r1] = reps.split('-').map(Number);
const jobs = []; for (let rep = r0; rep <= (r1 ?? r0); rep++) for (const sc of scs === 'all' ? Object.keys(SCENARIOS) : scs.split(',')) for (const m of models.split(',')) if (!fs.existsSync(`${ROOT}/runs/${arm}/${sc}/${m}-${rep}/meta.json`) || process.env.REDO) jobs.push([arm, sc, m, String(rep)]);
console.log(`${jobs.length} runs`); const free = Array.from({ length: Number(concS) }, (_, i) => Number(slot0S) + i); let live = 0;
await new Promise((done) => { const next = () => { if (!jobs.length && !live) return done(); while (jobs.length && free.length) { const j = jobs.shift(), slot = free.pop(); live++;
  const p = spawn('node', [`${ROOT}/tools/run.mjs`, ...j, String(slot)], { stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => (out += d)); p.stderr.on('data', (d) => (out += d));
  p.on('close', (c) => { console.log(c === 0 ? out.trim().split('\n').pop() : `FAILED ${j.join('/')}: ${out.slice(-400)}`); free.push(slot); live--; next(); }); } }; next(); });
