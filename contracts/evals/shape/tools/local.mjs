// A local model's turn: opencode + Inkling 2 Mini (vLLM on this machine), one run per turn, no memory between turns.
import fs from 'node:fs'; import { spawn } from 'node:child_process';
import { ROOT, SCRATCH, port } from './lib.mjs';
export function localTurn({ say, slot, level, out, date, work, timeoutMs = 900000 }) {
  return new Promise((resolve) => {
    const env = { ...process.env, SIMS_LOCAL_DIR: `${work}/local`, VAULT_TOKEN_FILE: `${SCRATCH}/hub${slot}/${level}token`, VAULT_MCP: `http://127.0.0.1:${port(slot)}/vault/demo/mcp` };
    const p = spawn(`${ROOT}/tools/local-run.sh`, [`(Today is ${date}.) ${say}`], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = ''; const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => (buf += d)); p.stderr.on('data', (d) => (buf += d));
    p.on('close', () => {
      clearTimeout(t); fs.writeFileSync(out.replace(/\.jsonl$/, '.local.txt'), buf);
      // the same shape readTranscript reads: tool calls (⚙ ok, ✗ refused), then the model's words
      const lines = buf.split('\n'); const rows = []; let id = 0; const words = [];
      let seen = false;
      for (const l of lines) {
        const m = l.match(/^([⚙✗]) vault_([A-Za-z0-9_-]+) (.*)$/);
        if (m) { seen = true; let input = {}; try { input = JSON.parse(m[3]); } catch { input = { raw: m[3].slice(0, 2000) }; } id++;
          rows.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `l${id}`, name: `mcp__parachute__${m[2]}`, input }] } });
          rows.push({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `l${id}`, is_error: m[1] === '✗', content: m[1] === '✗' ? 'refused' : 'ok' }] } });
        } else if (/^(client|model|vault|question|done) {2,}/.test(l) || /^run\.sh:/.test(l)) continue; else words.push(l);
      }
      const text = words.join('\n').trim(); rows.push({ type: 'assistant', message: { content: [{ type: 'text', text }] } }, { type: 'result', result: text });
      fs.writeFileSync(out, rows.map((r) => JSON.stringify(r)).join('\n')); resolve({ text });
    });
  });
}
