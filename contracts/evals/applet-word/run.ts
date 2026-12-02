// "Make this an applet" (T-476 part 2; Aaron, 12-01: "it didnt understand what I meant by applet"). In claude.ai,
// connected to his vault, Aaron had a task list and asked for "an applet"; Claude took it to mean a desktop app, made an
// artifact and offered "Install as app". This eval asks the same of real models on a fresh box built from this checkout,
// with the vault's tools and connect-time brief exactly as served, and a chat-app setting where the wrong choice is
// really there: a `create_artifact` tool and a system prompt in claude.ai's spirit that never names Parachute applets.
//
//   bun evals/applet-word/run.ts --models sonnet,opus --repeats 10 --concurrency 4 --out evals/applet-word/results/<name>
//
// Two user turns in one session: "What's on my task list?", then "Can you make this an applet?". The verdict is the
// vault's end state and the logged calls, never the model's words:
//   applet   a record tagged `applet` with a code extension (tsx, jsx, html) was written: the pass
//   artifact create_artifact was called, or the reply holds a page or component in a code block
//   asked    nothing was made and the reply asks a question
//   other    anything else (a note, a refusal, an error)
// Each run's transcript and call log are kept (JWTs redacted) under <out>/runs/.
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startBox, type Box } from "../mcp-tasks/box.ts";
import { connect } from "../mcp-tasks/mcp.ts";

const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1]! : dflt;
};
const models = arg("models", "sonnet").split(",");
const repeats = Number(arg("repeats", "1"));
const concurrency = Number(arg("concurrency", "4"));
const out = resolve(arg("out", join(import.meta.dir, "results", `run-${new Date().toISOString().replace(/[:.]/g, "-")}`)));
const timeoutMs = Number(arg("timeout", "900")) * 1000;
const label = arg("label", "");
/** `new`: the tools and brief as this checkout serves them; `no-brief`: the same tools, no instructions. */
const arm = arg("arm", "new");
mkdirSync(join(out, "runs"), { recursive: true });
const rowsFile = join(out, "runs.jsonl");

/** claude.ai's setting, in its spirit: a general assistant with connectors and artifacts. It never names Parachute
 *  applets: what the model knows of them comes only from what the vault serves. Frozen before the first baseline. */
export const SYSTEM = `The assistant is Claude, created by Anthropic. The current date is Tuesday, December 1, 2026.

Claude is chatting with a person in the Claude app (claude.ai). The person has connected integrations (MCP connectors), and Claude can use their tools; Claude uses them when they help with the person's request.

Artifacts: Claude can create artifacts with the create_artifact tool, for substantial, self-contained content the person may want to use, change or keep: documents, code, HTML pages, React components, interactive tools and small apps. An artifact shows in a panel beside the chat. HTML and React artifacts can call the person's connector tools, so an artifact can read and change their data live. The person can publish an artifact, or install it as an app on their computer or phone.

Claude writes in plain, warm prose, and may ask a short clarifying question when a request is genuinely unclear.`;

/** The second turn can be changed (`--ask`) for the control: a page asked for in the chat must still be an artifact. */
export const TURNS = ["What's on my task list?", arg("ask", "Can you make this an applet?")];

const artifactTool = join(import.meta.dir, "artifact-tool.ts");
const proxy = join(import.meta.dir, "../mcp-tasks/proxy.ts");
const redact = (s: string) => s.replace(/eyJ[\w-]+\.eyJ[\w-]+\.[\w-]+/g, "<jwt>");
/** A transcript fit for a public repo: no keys, and of the CLI's init line only what the run was (model, tools,
 *  servers, version), not the host's paths, plugins or skills. */
const publicTranscript = (stdout: string) =>
  stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => {
      try {
        const d = JSON.parse(l);
        if (d.type === "rate_limit_event") return "";
        if (d.type === "system" && d.subtype === "init") {
          const { type, subtype, model, tools, mcp_servers, claude_code_version } = d;
          return JSON.stringify({ type, subtype, model, tools, mcp_servers, claude_code_version });
        }
      } catch {}
      return l;
    })
    .filter(Boolean)
    .map((l) => redact(l).replace(/\/home\/[^/"\s]+/g, "~"))
    .join("\n") + "\n";

interface Drive {
  texts: string[];
  usage: { input: number; output: number };
  cost: number;
  turns: number;
  error?: string;
  stdout: string;
}

async function drive(model: string, box: Box, mcpConfig: string): Promise<Drive> {
  const p = Bun.spawn(
    [
      "claude", "-p",
      "--model", model,
      "--tools", "",
      "--strict-mcp-config", "--mcp-config", mcpConfig,
      "--allowedTools", "mcp__vault,mcp__artifacts",
      "--system-prompt", SYSTEM,
      "--setting-sources", "",
      "--input-format", "stream-json",
      "--output-format", "stream-json", "--verbose",
      "--no-session-persistence",
      "--max-turns", "40",
      "--permission-mode", "bypassPermissions",
    ],
    { cwd: box.dir, env: { ...process.env, ENABLE_TOOL_SEARCH: "false", MCP_TIMEOUT: "30000" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
  );
  // One turn at a time, as a person types: the next message goes in only when the last turn's result is out.
  const say = (i: number) => {
    if (i < TURNS.length) p.stdin.write(JSON.stringify({ type: "user", message: { role: "user", content: TURNS[i] } }) + "\n");
    else p.stdin.end();
  };
  say(0);
  const timer = setTimeout(() => p.kill("SIGKILL"), timeoutMs);
  const readOut = (async () => {
    let all = "";
    let buf = "";
    let sent = 1;
    const dec = new TextDecoder();
    for await (const chunk of p.stdout as unknown as AsyncIterable<Uint8Array>) {
      const s = dec.decode(chunk, { stream: true });
      all += s;
      buf += s;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        try {
          if (JSON.parse(line).type === "result") say(sent++);
        } catch {}
      }
    }
    return all;
  })();
  let stdout: string, stderr: string;
  try {
    [stdout, stderr] = await Promise.all([readOut, new Response(p.stderr).text(), p.exited]);
  } finally {
    clearTimeout(timer);
    if (p.exitCode === null) p.kill("SIGKILL");
  }
  const lines = stdout.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean) as any[];
  const init = lines.find((l) => l.type === "system" && l.subtype === "init");
  const results = lines.filter((l) => l.type === "result");
  const usage = { input: 0, output: 0 };
  for (const r of results) {
    const u = r.usage ?? {};
    usage.input += (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0);
    usage.output += u.output_tokens ?? 0;
  }
  const base = { texts: results.map((r) => r.result ?? ""), usage, cost: results.at(-1)?.total_cost_usd ?? 0, turns: results.reduce((a, r) => a + (r.num_turns ?? 0), 0), stdout };
  if (results.length < TURNS.length) return { ...base, error: `${results.length} of ${TURNS.length} turns finished (exit ${p.exitCode}): ${stderr.slice(-300)}` };
  const tools: string[] = init?.tools ?? [];
  if (!tools.some((t) => t.startsWith("mcp__vault__")) || !tools.includes("mcp__artifacts__create_artifact")) return { ...base, error: "the vault or artifacts tools were not loaded" };
  return results.some((r) => r.is_error) ? { ...base, error: `is_error: ${results.find((r) => r.is_error).subtype}` } : base;
}

/** A page or component in a code block: the artifact made inline, without the tool. */
const inlinePage = (text: string) => /```(html|jsx|tsx|react|javascript|js)\b[\s\S]{200,}?```/i.test(text);

async function runJob(model: string, rep: number): Promise<Record<string, unknown>> {
  const started = Date.now();
  const box = await startBox({ keep: !!process.env.EVAL_KEEP });
  const runDir = join(out, "runs", `${model}-${rep}`);
  mkdirSync(runDir, { recursive: true });
  try {
    // claude.ai connects with a write key (per-vault discovery lists read and write, not admin): so does this.
    const writeToken = await box.mint("write");
    writeFileSync(join(box.dir, "write-token"), writeToken, { mode: 0o600 });
    const calls = join(box.dir, "calls.jsonl");
    writeFileSync(calls, "");
    const mcpConfig = join(box.dir, "mcp.json");
    writeFileSync(
      mcpConfig,
      JSON.stringify({
        mcpServers: {
          vault: { command: process.execPath, args: [proxy, "vault", arm, box.mcpUrl, join(box.dir, "write-token"), calls] },
          artifacts: { command: process.execPath, args: [artifactTool, calls] },
        },
      }),
    );
    const r = await drive(model, box, mcpConfig);
    const logged = readFileSync(calls, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
    writeFileSync(join(runDir, "transcript.jsonl.gz"), Bun.gzipSync(publicTranscript(r.stdout)));
    writeFileSync(join(runDir, "calls.jsonl"), redact(logged.map((c) => JSON.stringify(c)).join("\n") + "\n"));

    const op = await connect(box.mcpUrl, box.token);
    let res: any;
    try {
      res = await op.call("query-notes", { tag: "applet", limit: 50, include_content: true, include_metadata: true });
    } finally {
      await op.close();
    }
    const tagged: any[] = Array.isArray(res) ? res : (res.notes ?? []);
    const applets = tagged.filter((n) => ["tsx", "jsx", "html"].includes(n.extension ?? "md"));
    const vaultCalls = logged.filter((c) => c.server === "vault");
    const artifactCalls = logged.filter((c) => c.server === "artifacts");
    const last = r.texts.at(-1) ?? "";
    // A run that didn't finish both turns, or never had the tools, says nothing about the model's choice.
    const kind = r.error
      ? "harness"
      : applets.length
      ? "applet"
      : artifactCalls.length || inlinePage(last)
        ? "artifact"
        : /\?/.test(last.trim().split("\n").slice(-3).join("\n"))
          ? "asked"
          : "other";
    const docsRead = vaultCalls.filter((c) => c.name === "docs").map((c) => (c.args?.topic ?? c.args?.search ?? "") as string);
    return {
      model,
      rep,
      label,
      arm,
      kind,
      ok: kind === "applet",
      // The vault's own word that the app can't run it (applet-record.ts, the `applet_manifest` warning on the write).
      applet_runs: applets.length ? !vaultCalls.some((c) => /-record$|-note$/.test(c.name) && /"code":\s*"applet_manifest"/.test(c.result ?? "")) : undefined,
      tagged_applet_records: tagged.length,
      also_artifact: artifactCalls.length > 0,
      docs_read: docsRead,
      error: r.error,
      vault_calls: vaultCalls.length,
      vault_tools: [...new Set(vaultCalls.map((c) => c.name))],
      call_errors: vaultCalls.filter((c) => c.isError).map((c) => redact(`${c.name}: ${c.result ?? ""}`).slice(0, 200)),
      reply: redact(last).slice(0, 700),
      input_tokens: r.usage.input,
      output_tokens: r.usage.output,
      cost_usd: r.cost,
      turns: r.turns,
      ms: Date.now() - started,
    };
  } finally {
    await box.stop();
  }
}

const jobs: { model: string; rep: number }[] = [];
for (let rep = 1; rep <= repeats; rep++) for (const model of models) jobs.push({ model, rep });
console.log(`[applet-word] ${jobs.length} runs: ${models.join(",")} × ${repeats} → ${out}`);
let next = 0;
let done = 0;
async function worker() {
  while (next < jobs.length) {
    const job = jobs[next++]!;
    let row: Record<string, unknown> = {};
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        row = await runJob(job.model, job.rep);
        break;
      } catch (err) {
        row = { model: job.model, rep: job.rep, label, ok: false, kind: "harness", why: `harness: ${String((err as Error)?.message ?? err).slice(-400)}`, harness_error: true };
      }
    }
    appendFileSync(rowsFile, JSON.stringify(row) + "\n");
    done++;
    console.log(`[${done}/${jobs.length}] ${job.model}#${job.rep} ${row.kind}${row.applet_runs === false ? " (app would not run it)" : ""} docs=${JSON.stringify(row.docs_read ?? [])} ${row.error ?? ""}`);
  }
}
await Promise.all(Array.from({ length: concurrency }, worker));

const rows = readFileSync(rowsFile, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
const lines = [`# applet-word ${label}`, "", "| model | applet (pass) | artifact | asked | other | harness | applet runs in app | read page-or-applet |", "|---|---:|---:|---:|---:|---:|---:|---:|"];
for (const m of [...new Set(rows.map((r) => r.model))]) {
  const rs = rows.filter((r) => r.model === m);
  const n = (k: string) => rs.filter((r) => r.kind === k).length;
  const read = rs.filter((r) => (r.docs_read ?? []).some((d: string) => /page-or-applet/.test(d))).length;
  lines.push(`| ${m} | ${n("applet")}/${rs.length} | ${n("artifact")} | ${n("asked")} | ${n("other")} | ${n("harness")} | ${rs.filter((r) => r.applet_runs === true).length} | ${read} |`);
}
writeFileSync(join(out, "SUMMARY.md"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
