// `parachute jobs run` (also `parachute-core jobs run`; T-476): take one kind of `job` record from a vault as it
// appears, run the box owner's own command on it, and save what it made on the record the job is for. The design is
// the app repo's docs/design/JOBS.md; in short:
//
//   - A job is an ordinary typed record (`job`): kind, target, input, status, by, taken, until, attempts, after, result,
//     note.
//     Nothing in the vault knows about jobs; this command is a client like any other.
//   - It is woken by the vault's change feed (the live query, a WebSocket at /api/subscribe), never a timer: the
//     snapshot on each connect is the catch-up, and each upsert after it is a job that appeared or changed.
//   - It claims a job by writing `status: working` on the version it read (`if_updated_at`): of two runners, one
//     write lands and the other gets 409 and leaves the job.
//   - The command is never handed the key (it runs as this user, so this is not a sandbox: docs/jobs/README.md). It reads the job and the record it is for as JSON on stdin, and prints what it
//     made as JSON on stdout: fields to set, files to attach (written in $JOB_OUT), a record to create. This command
//     writes them, and only onto the record the job names, and only inside the folders it was given (--reach).
//   - A failed run is tried again later (`after`), up to --attempts; then the job is `failed`, with why. A runner
//     that died holding a job leaves `taken` behind: past --lease, any runner takes it again.
//
// The key it holds is the box owner's choice: a key tag-scoped to the types the jobs touch (`parachute auth
// mint-token --scope vault:<v>:write --permissions '{"scoped_tags":["job","word"]}'`) is the hub's bound; --folder and
// --reach are this command's bound inside it.
//
// --wake runs the command once for each waiting job (its id where the command says {id}) and leaves the claiming and
// the writing to the command: for typed code that writes many records with a key of its own (Library's importer).
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { basename, join, sep } from "node:path";

export const JOBS_USAGE = `usage: parachute jobs run --hub <url> --vault <name> --token-file <path> --kind <kind>
           --folder <Jobs/App/> [--reach <Folder/>]... [--by <name>] [--attempts <n>] [--lease <s>] [--timeout <s>]
           [--retry-after <s>] [--once] [--wake] -- <command> [args...]

Takes each \`job\` record of one kind in one folder as it appears (the vault's change feed), runs <command> on it, and
saves what the command made on the record the job is for.

  --hub         the hub's origin, e.g. http://127.0.0.1:1939 (or PARACHUTE_JOBS_HUB)
  --vault       the vault's name
  --token-file  a file holding the key it works with (or PARACHUTE_JOBS_TOKEN). The command never sees it.
  --kind        the job kind it takes, e.g. word-sound
  --folder      the folder the jobs are left in, e.g. Jobs/Languages/
  --reach       a folder the job's record and anything it makes may be in; repeat for more (none: only the job)
  --by          the name it writes in \`by\` (default: jobs on <host> (<pid>))
  --attempts    tries before a job is failed for good (default 3)
  --lease       seconds a taken job stays its own before another runner may take it again (default 600)
  --timeout     seconds the command may run (default 300)
  --retry-after seconds before a failed job is tried again (default 30; four times longer each try, an hour at most)
  --once        take the jobs waiting now, then exit
  --wake        only wake the command, once per waiting job, {id} in its arguments replaced by the job's id; the
                command claims and writes itself, with a key of its own

The command reads {"job": {...}, "target": {...} | null} on stdin and prints one JSON object on stdout:
  {"fields": {...}, "files": [{"file": "<name in $JOB_OUT>", "type": "audio/mpeg", "field": "sound"}],
   "create": {"path": "...", "body": "...", "types": ["summary"], "fields": {...}}, "note": "..."}
every key optional. Exit 0 is done; anything else, or a timeout, is a failed try.`;

export type JobsConfig = {
  hub: string;
  vault: string;
  tokenFile: string | null;
  token: string | null;
  kind: string;
  folder: string;
  reach: string[];
  by: string;
  attempts: number;
  leaseS: number;
  timeoutS: number;
  retryS: number;
  once: boolean;
  wake: boolean;
  command: string[];
};

const KIND = /^[a-z][a-z0-9-]{0,62}$/;
/** A folder: no leading slash, no dot segments, ends in a slash. */
const FOLDER = /^(?!\/)(?!.*(?:^|\/)\.\.?(?:\/|$))[^\u0000-\u001f\\]{1,200}\/$/;

export function jobsConfig(args: string[], env: Record<string, string | undefined>): JobsConfig | { error: string } {
  const cut = args.indexOf("--");
  const flags = cut < 0 ? args : args.slice(0, cut);
  const command = cut < 0 ? [] : args.slice(cut + 1);
  if (flags[0] !== "run") return { error: "say `jobs run`" };
  const one: Record<string, string> = {};
  const reach: string[] = [];
  let once = false, wake = false;
  const takes = new Set(["--hub", "--vault", "--token-file", "--kind", "--folder", "--reach", "--by", "--attempts", "--lease", "--timeout", "--retry-after"]);
  for (let i = 1; i < flags.length; i++) {
    const a = flags[i]!;
    if (a === "--once") { once = true; continue; }
    if (a === "--wake") { wake = true; continue; }
    if (a === "--token") return { error: "--token is refused: an argument shows in `ps`. Use --token-file or PARACHUTE_JOBS_TOKEN" };
    if (!takes.has(a)) return { error: `unknown flag ${a}` };
    const v = flags[++i];
    if (v === undefined) return { error: `${a} needs a value` };
    if (a === "--reach") reach.push(v);
    else one[a] = v;
  }
  const hub = (one["--hub"] ?? env.PARACHUTE_JOBS_HUB ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\/[^/?#]+$/.test(hub)) return { error: "--hub must be a hub's origin, like http://127.0.0.1:1939" };
  const vault = one["--vault"] ?? "";
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(vault)) return { error: "--vault must name a vault" };
  const kind = one["--kind"] ?? "";
  if (!KIND.test(kind)) return { error: "--kind must be a kind, like word-sound" };
  const folder = one["--folder"] ?? "";
  if (!FOLDER.test(folder)) return { error: "--folder must be a folder ending in /, like Jobs/Languages/" };
  for (const r of reach) if (!FOLDER.test(r)) return { error: `--reach ${r} must be a folder ending in /` };
  // a job may never be the record a job is for, nor what one makes: the jobs' folder stays out of the reach
  // (the vault matches folders without regard to case, so neither does this)
  const lower = folder.toLowerCase();
  if (reach.some((r) => r.toLowerCase().startsWith(lower) || lower.startsWith(r.toLowerCase()))) return { error: "--reach may not hold --folder: a job never writes jobs" };
  const num = (k: string, d: number, lo: number, hi: number): number | null => {
    if (one[k] === undefined) return d;
    const n = Number(one[k]);
    return Number.isInteger(n) && n >= lo && n <= hi ? n : null;
  };
  const attempts = num("--attempts", 3, 1, 100), leaseS = num("--lease", 600, 10, 7 * 86400), timeoutS = num("--timeout", 300, 1, 86400), retryS = num("--retry-after", 30, 1, 3600);
  if (attempts === null || leaseS === null || timeoutS === null || retryS === null) return { error: "--attempts, --lease, --timeout and --retry-after are whole numbers in range" };
  if (timeoutS >= leaseS) return { error: "--timeout must be shorter than --lease, or another runner takes the job while it runs" };
  if (!command.length) return { error: "name the command after --" };
  const tokenFile = one["--token-file"] ?? null;
  const token = tokenFile ? null : env.PARACHUTE_JOBS_TOKEN?.trim() || null;
  if (!tokenFile && !token) return { error: "give the key in a file (--token-file) or PARACHUTE_JOBS_TOKEN" };
  return { hub, vault, tokenFile, token, kind, folder, reach, by: one["--by"] ?? `jobs on ${hostname()} (${process.pid})`, attempts, leaseS, timeoutS, retryS, once, wake, command };
}

// ── what a job is, and when it may be taken ───────────────────────────────────────────────────────────────────

export type Note = { id: string; path: string; updatedAt: string; content?: string; tags?: string[]; metadata?: Record<string, unknown> };

const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const when = (v: unknown): number | null => { const s = str(v); if (!s) return null; const t = Date.parse(s); return Number.isFinite(t) ? t : null; };

/** Whether this job may be taken at `now`, and if not yet, when it may: waiting (and past `after`), or working with
 *  its taker's lease run out. `null`: never (done, failed, another kind). */
export function takeableAt(job: Note, c: Pick<JobsConfig, "kind" | "folder" | "leaseS">): number | null {
  const m = job.metadata ?? {};
  if (!job.path.startsWith(c.folder) || m.kind !== c.kind || !(job.tags ?? ["job"]).includes("job")) return null;
  if (m.status === "waiting") return when(m.after) ?? 0;
  // the taker's own lease (`until`, written when it took it), else this runner's from `taken` (a taker that writes none)
  // (an `until` older than `taken` is a former taker's: the one that took it since wrote none)
  const until = when(m.until), taken = when(m.taken);
  if (m.status === "working") return until !== null && (taken === null || until >= taken) ? until : (taken ?? 0) + c.leaseS * 1000;
  return null;
}

/** A path inside one of the folders. */
export const within = (path: string, folders: string[]) => folders.some((f) => path.startsWith(f)) && !/(^|\/)\.\.?(\/|$)/.test(path);

/** How long a failed try waits before the next: --retry-after (30 s), then four times longer each try, at most an hour. */
export const backoffS = (attempt: number, first = 30) => Math.min(3600, first * 4 ** Math.max(0, attempt - 1));

export type FileOut = { file: string; type: string; field: string | null };
export type Output = { fields: Record<string, unknown>; files: FileOut[]; create: { path: string; body: string; types: string[]; fields: Record<string, unknown> } | null; note: string | null };

const PLAIN = (v: unknown): boolean => v === null || ["string", "number", "boolean"].includes(typeof v) || (Array.isArray(v) && v.length <= 100 && v.every((x) => ["string", "number", "boolean"].includes(typeof x)));
const FIELD = /^[a-z][a-z0-9_]{0,62}$/;
/** Fields a command may never set: publishing (the person's own say, on the app's sheet). The job's own fields are
 *  this runner's to write, and a job is never in the reach. */
const NOT_SET = new Set(["published", "publish"]);
/** Sound and picture types a command may attach (what an applet can play or draw), and documents. */
const TYPES = /^(audio\/(mpeg|ogg|webm|mp4)|image\/(png|jpeg|gif|webp)|text\/(plain|markdown)|application\/pdf)$/;
const EXT: Record<string, string> = { "audio/mpeg": "mp3", "audio/ogg": "ogg", "audio/webm": "webm", "audio/mp4": "m4a", "image/png": "png", "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp", "text/plain": "txt", "text/markdown": "md", "application/pdf": "pdf" };

/** What the command printed, checked: plain fields only, files by name in its folder, one record inside the reach. */
export function readOutput(stdout: string, reach: string[]): Output | { error: string } {
  const text = stdout.trim();
  let o: unknown = {};
  if (text) {
    try { o = JSON.parse(text); } catch {
      const last = text.split("\n").filter((l) => l.trim().startsWith("{")).pop();
      try { o = last ? JSON.parse(last) : null; } catch { o = null; }
    }
  }
  if (!o || typeof o !== "object" || Array.isArray(o)) return { error: "the command printed no JSON object" };
  const r = o as Record<string, unknown>;
  for (const k of Object.keys(r)) if (!["fields", "files", "create", "note"].includes(k)) return { error: `the command printed an unknown key: ${k.slice(0, 40)}` };
  const fieldsOf = (v: unknown, what: string): { ok: Record<string, unknown> } | { error: string } => {
    if (v === undefined) return { ok: {} };
    if (!v || typeof v !== "object" || Array.isArray(v)) return { error: `${what} must be an object` };
    for (const [k, x] of Object.entries(v)) {
      if (!FIELD.test(k) || NOT_SET.has(k)) return { error: `${what} may not set ${k.slice(0, 40)}` };
      if (!PLAIN(x)) return { error: `${what}.${k} must be plain` };
    }
    return { ok: v as Record<string, unknown> };
  };
  const fields = fieldsOf(r.fields, "fields");
  if ("error" in fields) return fields;
  const files: FileOut[] = [];
  if (r.files !== undefined) {
    if (!Array.isArray(r.files) || r.files.length > 10) return { error: "files must be a list of ten at most" };
    for (const f of r.files) {
      const x = f as Record<string, unknown>;
      if (!x || typeof x.file !== "string" || basename(x.file) !== x.file || x.file.startsWith(".") || typeof x.type !== "string" || !TYPES.test(x.type)) return { error: "each file is {file: a name in $JOB_OUT, type: a sound, picture or document type}" };
      if (x.field !== undefined && (typeof x.field !== "string" || !FIELD.test(x.field) || NOT_SET.has(x.field))) return { error: "a file's field must be a field name" };
      files.push({ file: x.file, type: x.type, field: (x.field as string | undefined) ?? null });
    }
  }
  let create: Output["create"] = null;
  if (r.create !== undefined) {
    const c = r.create as Record<string, unknown>;
    if (!c || typeof c.path !== "string" || !within(c.path, reach) || c.path.length > 400 || (c.body !== undefined && typeof c.body !== "string")) return { error: "create needs a path inside the reach" };
    const types = c.types === undefined ? [] : c.types;
    if (!Array.isArray(types) || !types.every((t) => typeof t === "string" && /^[a-z][a-z0-9-]{0,62}$/.test(t)) || types.includes("job") || types.some((t) => t.startsWith("parachute") || ["applet", "component"].includes(t))) return { error: "create.types must be plain type names (never job, applet or the app's own)" };
    const cf = fieldsOf(c.fields, "create.fields");
    if ("error" in cf) return cf;
    create = { path: c.path, body: (c.body as string | undefined) ?? "", types: types as string[], fields: cf.ok };
  }
  if (r.note !== undefined && typeof r.note !== "string") return { error: "note must be text" };
  return { fields: fields.ok, files, create, note: r.note === undefined ? null : String(r.note).slice(0, 500) };
}

// ── the hub ─────────────────────────────────────────────────────────────────────────────────────────────────────

class Http extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
/** A refusal that trying again won't change (a 4xx other than a conflict, a timeout or a rate limit). */
const refused = (e: unknown) => e instanceof Http && e.status >= 400 && e.status < 500 && ![408, 409, 429].includes(e.status);

/** A request that stalls is cut off: a minute, or ten for an upload. */
const CALL_MS = 60_000, UPLOAD_MS = 600_000;

function client(c: JobsConfig) {
  const token = () => c.token ?? readFileSync(c.tokenFile!, "utf8").trim();
  const base = `${c.hub}/vault/${encodeURIComponent(c.vault)}/api`;
  async function call(method: string, path: string, body?: unknown): Promise<any> {
    const r = await fetch(`${base}/${path}`, {
      method, redirect: "manual", signal: AbortSignal.timeout(CALL_MS),
      headers: { authorization: `Bearer ${token()}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    if (r.status >= 300) throw new Http(r.status, `${method} ${path.split("?")[0]}: ${r.status}`);
    return text ? JSON.parse(text) : null;
  }
  const query = { tag: "job", path_prefix: c.folder, "meta[kind]": c.kind, "meta[status][in]": "waiting,working" };
  return {
    token,
    socket: () => `${base.replace(/^http/, "ws")}/subscribe?${new URLSearchParams({ ...query, include_content: "false" })}`,
    get: (id: string): Promise<Note> => call("GET", `notes/${encodeURIComponent(id)}?include_content=true`),
    patch: (id: string, at: string, metadata: Record<string, unknown>): Promise<Note> => call("PATCH", `notes/${encodeURIComponent(id)}`, { if_updated_at: at, metadata }),
    create: (n: { path: string; body: string; types: string[]; fields: Record<string, unknown> }): Promise<Note> =>
      call("POST", "notes", { path: n.path, content: n.body, ...(n.types.length ? { tags: n.types } : {}), ...(Object.keys(n.fields).length ? { metadata: n.fields } : {}) }),
    /** Every waiting or working job of the kind (--once), a page of 200 at a time. */
    async waiting(): Promise<Note[]> {
      const all: Note[] = [];
      for (let offset = 0; offset < 10_000; offset += 200) {
        const page = (await call("GET", `notes?${new URLSearchParams({ ...query, include_metadata: "true", limit: "200", offset: String(offset) })}`)) as Note[];
        all.push(...page);
        if (page.length < 200) break;
      }
      return all;
    },
    async attach(id: string, file: string, type: string): Promise<string> {
      const form = new FormData();
      form.append("file", new File([readFileSync(file)], `${basename(file).replace(/\.[^.]*$/, "")}.${EXT[type]}`, { type }));
      const up = await fetch(`${base}/storage/upload`, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(UPLOAD_MS), headers: { authorization: `Bearer ${token()}` }, body: form });
      if (up.status >= 300) throw new Http(up.status, `upload: ${up.status}`);
      const { path } = (await up.json()) as { path: string };
      // a sound made for a record is that record's sound, not a voice memo to transcribe
      await call("POST", `notes/${encodeURIComponent(id)}/attachments`, { path, mimeType: type, transcribe: false });
      return path;
    },
  };
}
type Client = ReturnType<typeof client>;

/** Set fields on a record, read again and set again when someone else changed it first (fields merge). */
async function setFields(h: Client, id: string, fields: Record<string, unknown>): Promise<Note> {
  for (let i = 0; ; i++) {
    const now = await h.get(id);
    try { return await h.patch(id, now.updatedAt, fields); } catch (e) {
      if (!(e instanceof Http && e.status === 409) || i >= 4) throw e;
    }
  }
}

// ── running one job ─────────────────────────────────────────────────────────────────────────────────────────────

const log = (line: string) => console.log(`${new Date().toISOString()} ${line}`);

/** The command running now, as its own process group: a timeout, or this runner stopping, ends all of it. */
let running: number | null = null;
const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch { /* gone already */ } };

/** Run the command with `stdin`, in a folder of its own; its stdout, or why it failed. */
function runCommand(c: JobsConfig, argv: string[], stdin: string, out: string, jobId: string): Promise<{ ok: true; stdout: string } | { ok: false; why: string }> {
  return new Promise((resolve) => {
    const env: Record<string, string> = {};
    // the owner's own environment (a model's key the command needs), never this runner's key nor where a Parachute
    // home is (PARACHUTE_*). Not a sandbox: a command runs as this user (docs/jobs/README.md)
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("PARACHUTE_")) env[k] = v;
    Object.assign(env, { JOB_OUT: out, JOB_ID: jobId, JOB_KIND: c.kind });
    const p = spawn(argv[0]!, argv.slice(1), { cwd: out, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    if (p.pid) running = p.pid;
    let stdout = "", stderr = "", done = false, exited: number | null | undefined;
    const finish = (r: { ok: true; stdout: string } | { ok: false; why: string }) => {
      if (done) return;
      done = true; clearTimeout(timer); clearTimeout(grace);
      // whatever it left running (a child holding its output) ends with it
      if (p.pid) killGroup(p.pid);
      running = null;
      resolve(r);
    };
    const ended = (code: number | null) => finish(code === 0 ? { ok: true, stdout } : { ok: false, why: `it exited ${code}${stderr.trim() ? `: ${stderr.trim().split("\n").pop()!.slice(0, 200)}` : ""}` });
    const timer = setTimeout(() => finish({ ok: false, why: `it ran past ${c.timeoutS} s` }), c.timeoutS * 1000);
    let grace: ReturnType<typeof setTimeout> | undefined;
    p.stdout.setEncoding("utf8");
    p.stderr.setEncoding("utf8");
    p.stdout.on("data", (d: string) => { if (stdout.length < 1_000_000) stdout += d; });
    p.stderr.on("data", (d: string) => { if (stderr.length < 4000) stderr += d; });
    p.on("error", (e) => finish({ ok: false, why: `it didn't start: ${e.message}` }));
    // its output closes after it exits; a child it left holding the output gets two seconds, then the group ends
    p.on("exit", (code) => { exited = code; grace = setTimeout(() => ended(code), 2000); });
    p.on("close", (code) => ended(exited !== undefined ? exited : code));
    p.stdin.on("error", () => {});
    p.stdin.end(stdin);
  });
}

/** Take the job (if it is still takeable on the version read now), run the command, save what it made, close it. */
export async function takeAndRun(c: JobsConfig, h: Client, id: string): Promise<"done" | "failed" | "again" | "taken" | "not-takeable"> {
  let job = await h.get(id);
  const at = takeableAt(job, c);
  if (at === null || at > Date.now()) return "not-takeable";
  const m = job.metadata ?? {};
  const attempt = (typeof m.attempts === "number" ? m.attempts : 0) + 1;
  const lease = () => new Date(Date.now() + c.leaseS * 1000).toISOString();
  const taken = new Date().toISOString();
  // a job whose takers were lost every time (one that crashes its runner) stops being taken
  const fields = attempt > c.attempts
    ? { status: "failed", note: m.status === "working" ? `its taker was lost ${attempt - 1} times` : `tried ${attempt - 1} times`, taken: null, until: null }
    : { status: "working", by: c.by, taken, until: lease(), attempts: attempt, after: null };
  try {
    job = await h.patch(id, job.updatedAt, fields);
  } catch (e) {
    if (e instanceof Http && e.status === 409) { log(`${job.path}: another runner took it`); return "taken"; }
    throw e;
  }
  if (fields.status === "failed") { log(`${job.path}: failed: ${fields.note}`); return "failed"; }
  log(`${job.path}: taken (try ${attempt} of ${c.attempts})`);
  /** Write on the version we hold; if it changed meanwhile, only while it is still ours (our `taken`). */
  const mine = () => job.metadata?.status === "working" && job.metadata?.taken === taken;
  const write = async (f: Record<string, unknown>) => {
    for (let i = 0; i < 5; i++) {
      try { job = await h.patch(id, job.updatedAt, f); return true; } catch (e) {
        if (!(e instanceof Http && e.status === 409)) throw e;
        job = await h.get(id);
        if (!mine()) { log(`${job.path}: changed while it ran; left as it is`); return false; }
      }
    }
    return false;
  };
  const fail = async (why: string, final = false) => {
    const last = final || attempt >= c.attempts;
    await write(last ? { status: "failed", note: why, taken: null, until: null } : { status: "waiting", note: why, taken: null, until: null, after: new Date(Date.now() + backoffS(attempt, c.retryS) * 1000).toISOString() });
    log(`${job.path}: ${last ? "failed" : "will be tried again"}: ${why}`);
    return last ? "failed" as const : "again" as const;
  };
  // the record it is for (`target`): named by id or path, inside the reach, never a job
  const ref = str(m.target);
  let target: Note | null = null;
  if (ref) {
    try { target = await h.get(ref); } catch (e) {
      return fail(e instanceof Http && e.status === 404 ? "the record it is for isn't there" : `the record it is for couldn't be read (${e instanceof Error ? e.message.slice(0, 100) : "it failed"})`, e instanceof Http && e.status === 404);
    }
    if (!within(target.path, c.reach) || (target.tags ?? []).includes("job")) return fail("the record it is for is outside what this runner may change", true);
  }
  const out = realpathSync(mkdtempSync(join(tmpdir(), "parachute-job-")));
  try {
    const input = { job: { id: job.id, path: job.path, kind: m.kind, input: m.input ?? null, attempt }, target: target && { id: target.id, path: target.path, body: target.content ?? "", tags: target.tags ?? [], fields: target.metadata ?? {} } };
    const ran = await runCommand(c, c.command, JSON.stringify(input), out, job.id);
    if (!ran.ok) return fail(ran.why);
    const o = readOutput(ran.stdout, c.reach);
    if ("error" in o) return fail(o.error);
    if ((o.files.length || Object.keys(o.fields).length) && !target) return fail("it made fields or files, but the job names no target record for them", true);
    // files: only ones it made in its own folder (no link out, hard or soft), 25 MB at most each
    const files: { real: string; type: string; field: string | null }[] = [];
    for (const f of o.files) {
      let real: string;
      try { real = realpathSync(join(out, f.file)); } catch { return fail(`it named a file it didn't make: ${f.file}`); }
      const st = statSync(real);
      if (!real.startsWith(out + sep) || !st.isFile() || st.nlink > 1) return fail(`it named a file outside its folder: ${f.file}`, true);
      if (st.size > 25 * 1024 * 1024) return fail(`${f.file} is over 25 MB`, true);
      files.push({ real, type: f.type, field: f.field });
    }
    // still ours, for a lease long enough to write it all (and another runner sees that)
    if (!(await write({ until: lease() }))) return "taken";
    // the record it makes first: the write most likely to be refused (its path taken, a field its type refuses), and
    // then nothing else was written for a retry to write twice
    let result: string | null = target?.path ?? null;
    // made on an earlier try that failed later (an upload): not made twice
    if (o.create && m.result === o.create.path) result = o.create.path;
    else if (o.create) {
      result = (await h.create(o.create)).path;
      if (!(await write({ result }))) return "taken";
    }
    const set: Record<string, unknown> = { ...o.fields };
    for (const f of files) {
      const stored = await h.attach(target!.id, f.real, f.type);
      if (f.field) set[f.field] = `/api/storage/${stored}`;
    }
    if (Object.keys(set).length) await setFields(h, target!.id, set);
    await write({ status: "done", result, note: o.note, taken: null, until: null });
    log(`${job.path}: done${result ? ` (${result})` : ""}`);
    return "done";
  } catch (e) {
    return fail(e instanceof Error ? e.message.slice(0, 200) : "it failed", refused(e));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

// ── waking ─────────────────────────────────────────────────────────────────────────────────────────────────────

/** The runner: a live query for this kind's waiting and working jobs, one job at a time, a timer only for the next
 *  job that becomes takeable later (a retry's `after`, a lost taker's lease). */
export async function runJobs(c: JobsConfig): Promise<number> {
  const h = client(c);
  const known = new Map<string, Note>();
  const queue: string[] = [];
  /** --wake: a job the command was woken for and left as it was (it died before claiming it, say) waits this long
   *  before it is woken again (--retry-after, longer each time); a change to the job starts it afresh. */
  const notBefore = new Map<string, { at: number; tries: number; version: string }>();
  const due = (n: Note) => { const at = takeableAt(n, c); return at === null ? null : Math.max(at, notBefore.get(n.id)?.at ?? 0); };
  let busy = false, timer: ReturnType<typeof setTimeout> | null = null, stopping = false;

  const consider = (n: Note, armNow = true) => {
    if (notBefore.get(n.id) && notBefore.get(n.id)!.version !== n.updatedAt) notBefore.delete(n.id);
    known.set(n.id, n);
    const at = due(n);
    if (at === null) { known.delete(n.id); return; }
    if (at <= Date.now()) { if (!queue.includes(n.id)) queue.push(n.id); } else if (armNow) arm();
  };
  /** One timer, for the soonest job that isn't takeable yet. */
  const arm = () => {
    if (timer) clearTimeout(timer);
    const soonest = Math.min(...[...known.values()].map((n) => due(n) ?? Infinity).filter((t) => t > Date.now()));
    if (!Number.isFinite(soonest)) { timer = null; return; }
    timer = setTimeout(() => { timer = null; for (const n of known.values()) consider(n, false); arm(); void drain(); }, Math.min(soonest - Date.now() + 50, 2 ** 31 - 1));
  };
  const wake = async (id: string) => {
    const n = known.get(id);
    if (!n || (due(n) ?? Infinity) > Date.now()) return;
    const out = realpathSync(mkdtempSync(join(tmpdir(), "parachute-job-")));
    try {
      const r = await runCommand(c, c.command.map((a) => a.replaceAll("{id}", id)), "", out, id);
      log(`${n.path}: woke the command: ${r.ok ? "it finished" : r.why}`);
    } finally { rmSync(out, { recursive: true, force: true }); }
    // left as it was: woken again later, not at once and not never
    // (a read that failed counts as left: woken again later rather than only on the next change)
    const now = await h.get(id).catch(() => n);
    if (now.updatedAt === n.updatedAt && takeableAt(now, c) !== null) {
      const tries = (notBefore.get(id)?.tries ?? 0) + 1;
      notBefore.set(id, { at: Date.now() + backoffS(tries, c.retryS) * 1000, tries, version: n.updatedAt });
    }
  };
  const drain = async () => {
    if (busy) return;
    busy = true;
    try {
      for (let id = queue.shift(); id && !stopping; id = queue.shift()) {
        try {
          if (c.wake) await wake(id);
          else await takeAndRun(c, h, id);
        } catch (e) {
          log(`${known.get(id)?.path ?? id}: ${e instanceof Error ? e.message : "it failed"}`);
        }
      }
    } finally { busy = false; }
    arm();
  };

  if (c.once) {
    for (const n of await h.waiting()) consider(n, false);
    await drain();
    if (timer) clearTimeout(timer);
    return 0;
  }

  const stop = () => { stopping = true; if (timer) clearTimeout(timer); if (running) killGroup(running); };
  process.on("SIGTERM", () => { stop(); process.exit(0); });
  process.on("SIGINT", () => { stop(); process.exit(0); });
  log(`waiting for ${c.kind} jobs in ${c.folder} on ${c.vault}`);
  let wait = 1000;
  for (;;) {
    const closed = await new Promise<{ code: number; opened: boolean }>((resolve) => {
      let opened = false, snapshot: Note[] = [], heard = Date.now();
      const ws = new WebSocket(h.socket());
      // a connection that went quiet (a laptop asleep, a dropped route) says nothing: no pong in a minute ends it
      const ping = setInterval(() => {
        if (Date.now() - heard > 60_000) { clearInterval(ping); log("the change feed went quiet; connecting again"); try { ws.close(); } catch {} resolve({ code: 1006, opened }); return; }
        try { ws.send("ping"); } catch {}
      }, 20_000);
      ws.onopen = () => ws.send(JSON.stringify({ type: "auth", token: h.token() }));
      ws.onmessage = (m) => {
        heard = Date.now();
        if (m.data === "pong") return;
        let e: any;
        try { e = JSON.parse(String(m.data)); } catch { return; }
        if (e.type === "snapshot") {
          snapshot.push(...(e.notes ?? []));
          if (!e.done) return;
          // each connect: the snapshot is the whole set now, so what was missed while away is in it
          opened = true; wait = 1000;
          known.clear();
          for (const n of snapshot) consider(n, false);
          snapshot = [];
          arm();
          void drain();
        } else if (e.type === "upsert" && e.note) { consider(e.note); void drain(); }
        else if (e.type === "remove" && e.id) { known.delete(e.id); notBefore.delete(e.id); }
      };
      ws.onclose = (ev) => { clearInterval(ping); resolve({ code: ev.code, opened }); };
      ws.onerror = () => {};
    });
    if (closed.code === 4401 || closed.code === 4403) { log(`the hub refused the key (${closed.code}): check --token-file`); return 1; }
    if (closed.code === 4400) { log("the hub refused the live query (4400)"); return 1; }
    log(`the change feed closed (${closed.code}); connecting again in ${Math.round(wait / 1000)} s`);
    await Bun.sleep(wait);
    wait = closed.opened ? 1000 : Math.min(wait * 2, 60_000);
  }
}

export async function jobs(args: string[]): Promise<number> {
  if (args.length === 0 || args.includes("--help") || args.includes("-h")) { console.log(JOBS_USAGE); return args.length ? 0 : 2; }
  const c = jobsConfig(args, process.env);
  if ("error" in c) { console.error(`parachute jobs: ${c.error}\n\n${JOBS_USAGE}`); return 2; }
  if (c.tokenFile) {
    try { readFileSync(c.tokenFile, "utf8"); } catch { console.error(`parachute jobs: can't read ${c.tokenFile}`); return 2; }
  }
  return runJobs(c);
}
