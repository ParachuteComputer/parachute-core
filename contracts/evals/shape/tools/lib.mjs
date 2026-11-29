// shared: slots, MCP calls, snapshots
import fs from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
export const ROOT = new URL('..', import.meta.url).pathname.replace(/\/$/, '');
export const SCRATCH = `${process.env.TMPDIR}/structsims-t476`;
export const port = (slot) => 47900 + 2 * slot;
export const hub = (slot, cmd, core) => execFileSync(`${ROOT}/tools/hub.sh`, [cmd], { env: { ...process.env, N: String(slot), PORT: String(port(slot)), ...(core ? { CORE: core } : {}) }, encoding: 'utf8' });
export const token = (slot, level) => fs.readFileSync(`${SCRATCH}/hub${slot}/${level}token`, 'utf8').trim();
export async function rpc(slot, method, params, level = 'admin') {
  const r = await fetch(`http://127.0.0.1:${port(slot)}/vault/demo/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token(slot, level)}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const t = await r.text();
  try { return JSON.parse(t.trim().startsWith('{') ? t : [...t.matchAll(/^data:\s*(.*)$/gm)].at(-1)[1]); } catch { return { http: r.status, text: t.slice(0, 500) }; }
}
export async function call(slot, name, args = {}, level = 'admin') {
  const j = await rpc(slot, 'tools/call', { name, arguments: args }, level);
  const txt = j?.result?.content?.[0]?.text;
  try { return JSON.parse(txt); } catch { return txt ?? j; }
}
export async function snapshot(slot) {
  let records = [], offset = 0;
  for (;;) {
    const page = await call(slot, 'query-records', { limit: 200, offset, include_body: true, include_links: true, include_fields: true });
    const rows = Array.isArray(page) ? page : page?.records ?? [];
    records.push(...rows); if (rows.length < 200) break; offset += 200;
  }
  const types = await call(slot, 'list-types', { include_schema: true });
  const doctor = await call(slot, 'doctor', {});
  const info = await call(slot, 'vault-info', {});
  return { at: new Date().toISOString(), records, types, doctor, description: info?.description ?? null };
}
export function mcpConfig(slot, level, file) {
  fs.writeFileSync(file, JSON.stringify({ mcpServers: { parachute: { type: 'http', url: `http://127.0.0.1:${port(slot)}/vault/demo/mcp`, headers: { Authorization: `Bearer ${token(slot, level)}` } } } }), { mode: 0o600 });
}
export const SYSTEM = (date) => `You are a helpful AI assistant in a chat app. The person has connected their Parachute vault to you as the connector 'parachute'. You have no other tools. Today is ${date} (this is the date; ignore any other date you are shown).`;
/** One turn of Claude through `claude -p`: only the vault connector. Returns {session, text}. */
export function claudeTurn({ say, model, session, cfg, cwd, out, date, system, timeoutMs = 900000 }) {
  return new Promise((resolve) => {
    const args = ['-p', say, '--model', model, ...(session ? ['--resume', session] : []), '--tools', '', '--strict-mcp-config', '--mcp-config', cfg, '--setting-sources', '',
      '--system-prompt', system ?? SYSTEM(date), '--allowedTools', 'mcp__parachute', '--permission-mode', 'bypassPermissions', '--output-format', 'stream-json', '--verbose'];
    const p = spawn('claude', args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', err = ''; const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => (buf += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => {
      clearTimeout(t); fs.writeFileSync(out, buf); if (err.trim()) fs.writeFileSync(out + '.err', err);
      let sid = session, text = '', cost = 0;
      for (const l of buf.split('\n')) { try { const m = JSON.parse(l); if (m.session_id) sid = m.session_id; if (m.type === 'result') { text = m.result ?? ''; cost = m.total_cost_usd ?? 0; } } catch {} }
      resolve({ session: sid, text, code, cost });
    });
  });
}
/** Tool calls and the AI's words from a stream-json transcript. */
export function readTranscript(file) {
  const calls = [], texts = []; let errors = 0; const byId = new Map();
  if (!fs.existsSync(file)) return { calls, texts, errors, final: '' };
  let final = '';
  for (const l of fs.readFileSync(file, 'utf8').split('\n')) {
    let m; try { m = JSON.parse(l); } catch { continue; }
    if (m.type === 'assistant') for (const c of m.message?.content ?? []) {
      if (c.type === 'tool_use') { const k = { name: c.name.replace('mcp__parachute__', ''), input: c.input, ok: true }; calls.push(k); byId.set(c.id, k); }
      if (c.type === 'text') texts.push(c.text);
    }
    if (m.type === 'user') for (const c of m.message?.content ?? []) if (c.type === 'tool_result') {
      const k = byId.get(c.tool_use_id); const txt = typeof c.content === 'string' ? c.content : (c.content ?? []).map((x) => x.text ?? '').join('');
      if (k) { k.result = txt.slice(0, 3000); if (c.is_error || /^\s*\{"error"|"refused"|isError/.test(txt.slice(0, 200))) { k.ok = false; errors++; } }
    }
    if (m.type === 'result') final = m.result ?? '';
  }
  return { calls, texts, errors, final };
}
