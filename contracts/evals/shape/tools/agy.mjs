// A Gemini turn through the `agy` CLI (model gemini-4-neon-high). Plugged into run.mjs as the model name `neon`.
//
// Restricting the AI to the vault, without touching the user's agy configuration:
//  - a private HOME per run (<work>/agy-home) holds the MCP config (http server `parachute`, bearer header), the
//    conversations and a settings.json; only the OAuth token file is a symlink to the real login. agy never sees
//    the user's own ~/.gemini config, so `agy mcp add` is not needed and nothing global changes.
//  - a custom agent file in the scratch folder (<work>/agy/.agents/agents/vaultchat.md) with
//    `excludeDefaultComponents: true`: no built-in tools (shell, files, web). Its body is the system prompt, SYSTEM(date).
//    What is left: call_mcp_tool (the vault), plus agy's own list_resources / read_resource / manage_task.
//  - --settings adds session-only deny rules for command, read_file and write_file as a second line.
//  - after each turn every tool step other than call_mcp_tool is counted as `otherTools` in the transcript.
import fs from 'node:fs'; import os from 'node:os'; import { spawn, execFileSync } from 'node:child_process';
import { SYSTEM, token } from './lib.mjs';
import { port } from './lib.mjs';
export const AGY_MODEL = 'gemini-4-neon-high';
let BIN = process.env.AGY_BIN;
function bin() { if (!BIN) BIN = fs.realpathSync(execFileSync('mise', ['which', 'agy'], { encoding: 'utf8' }).trim()); return BIN; }
export function agyTurn({ say, slot, level, out, date, work, session, timeoutMs = 600000 }) {
  const home = `${work}/agy-home`, cwd = `${work}/agy`, tok = token(slot, level);
  fs.mkdirSync(`${home}/.gemini/antigravity-cli`, { recursive: true }); fs.mkdirSync(`${home}/.gemini/config`, { recursive: true });
  fs.mkdirSync(`${cwd}/.agents/agents`, { recursive: true });
  const real = `${os.homedir()}/.gemini/antigravity-cli/antigravity-oauth-token`, link = `${home}/.gemini/antigravity-cli/antigravity-oauth-token`;
  if (!fs.existsSync(link)) fs.symlinkSync(real, link);
  fs.writeFileSync(`${home}/.gemini/antigravity-cli/settings.json`, JSON.stringify({ trustedWorkspaces: [cwd, home] }));
  fs.writeFileSync(`${home}/.gemini/config/mcp_config.json`, JSON.stringify({ mcpServers: { parachute: { url: `http://127.0.0.1:${port(slot)}/vault/demo/mcp`, headers: { Authorization: `Bearer ${tok}` } } } }), { mode: 0o600 });
  fs.writeFileSync(`${cwd}/.agents/agents/vaultchat.md`, `---\nname: vaultchat\ndescription: Chat assistant with only the vault connector\nexcludeDefaultComponents: true\n---\n${SYSTEM(date)}\n`);
  const settings = JSON.stringify({ permissions: { deny: ['command(*)', 'read_file(*)', 'write_file(*)'] } });
  const args = ['-p', say, '--model', AGY_MODEL, '--agent', 'vaultchat', '--dangerously-skip-permissions', '--disable-slash-commands', '--settings', settings, '--output-format', 'stream-json', ...(session ? ['--conversation', session] : [])];
  const env = { ...process.env, HOME: home }; for (const k of ['XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_STATE_HOME', 'XDG_CACHE_HOME']) delete env[k];
  const once = () => new Promise((resolve) => {
    const p = spawn(bin(), args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let buf = '', err = ''; const t = setTimeout(() => p.kill('SIGKILL'), timeoutMs);
    p.stdout.on('data', (d) => (buf += d)); p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => { clearTimeout(t); resolve({ buf: buf.split(tok).join('TOKEN'), err: err.split(tok).join('TOKEN'), code }); });
  });
  return (async () => {
    let r = await once(); const parse = (b) => b.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
    let ev = parse(r.buf);
    // one retry for an outage before anything ran (no tool step, no result): nothing can be doubled
    if (!ev.some((e) => e.event === 'result') && !ev.some((e) => e.step_update?.step_type === 'tool')) { await new Promise((s) => setTimeout(s, 5000)); r = await once(); ev = parse(r.buf); }
    fs.writeFileSync(out.replace(/\.jsonl$/, '.agy.jsonl'), r.buf); if (r.err.trim()) fs.writeFileSync(out.replace(/\.jsonl$/, '.agy.err'), r.err);
    let sid = session, text = '', otherTools = 0, other = []; const rows = []; const done = new Set();
    for (const e of ev) {
      if (e.event === 'init' && e.conversation_id) sid = sid ?? e.conversation_id;
      if (e.event === 'result') { sid = e.result?.conversation_id ?? sid; text = e.result?.response ?? ''; if (e.result?.status && e.result.status !== 'SUCCESS') text = text || `[agy ${e.result.status}]`; }
      const s = e.step_update; if (!s || s.step_type !== 'tool' || !['DONE', 'ERROR'].includes(s.state)) continue;
      const key = `${s.conversation_id}:${s.step_index}`; if (done.has(key)) continue; done.add(key);
      const info = s.tool_info ?? {}, prm = info.parameters ?? {};
      if (s.tool_name === 'call_mcp_tool') {
        const id = `agy${rows.length}`; const res = s.state === 'ERROR' ? JSON.stringify(info.error ?? 'error') : (info.output ?? '');
        rows.push({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: `mcp__parachute__${prm.ToolName}`, input: prm.Arguments ?? {} }] } },
          { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: s.state === 'ERROR', content: typeof res === 'string' ? res : JSON.stringify(res) }] } });
      } else { otherTools++; other.push(s.tool_name); }
    }
    rows.push({ type: 'assistant', message: { content: [{ type: 'text', text }] } }, { type: 'result', result: text, otherTools, otherToolNames: other, conversation_id: sid, agyExit: r.code });
    fs.writeFileSync(out, rows.map((x) => JSON.stringify(x)).join('\n') + '\n');
    return { session: sid, text, otherTools, code: r.code };
  })();
}
