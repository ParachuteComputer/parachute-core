// embedded/jobs (T-476, the app repo's docs/design/JOBS.md): `parachute jobs run` takes one kind of `job` record from
// a vault as it appears and saves what the box owner's command made on the record the job is for. Black box: the
// candidate's own bin, a served box, HTTP, and stub commands in sh that stand in for a model.
//   - woken by the change feed: a job left after the runner started is taken within seconds, its file attached and
//     its field set, and closed `done`;
//   - two runners on one folder never both take a job: each job's command runs once;
//   - a failing command is tried again after `after`, then the job is `failed` with why;
//   - a job whose record is outside --reach is refused without running the command;
//   - a job a lost runner left `working` past its lease is taken again;
//   - the command never sees the key; what it makes as a new record lands inside the reach;
//   - a file it links in from outside its folder (soft or hard) is refused; a job whose takers keep dying is failed;
//   - --wake hands the job's id to typed code that claims it itself; no runner's feed dropped during the run.
import { afterAll, beforeAll, describe, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { newHome, safeFetch, start, until, type Served } from "../candidate-lib.ts";
import { bootstrap, mint, must, serveEmbedded, tail, type Embedded } from "./_lib.ts";

const VAULT = "lang";
let home = "";
let box: Embedded;
let owner = "";
let tokenFile = "";
let stubs = "";
const runners: Served[] = [];

async function api(method: string, path: string, body?: unknown, token = owner): Promise<any> {
  const r = await safeFetch(`${box.hub}/vault/${VAULT}/api/${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  must(r.status < 300, `${method} ${path}: HTTP ${r.status} ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : null;
}

/** A stub command: an sh script in the test's own folder. */
function stub(name: string, body: string): string {
  const p = join(stubs, name);
  writeFileSync(p, `#!/bin/sh\n${body}\n`);
  chmodSync(p, 0o755);
  return p;
}

/** Start a runner for `kind` in Jobs/Languages/, reaching Words/, Books/ and Summaries/. */
function runner(kind: string, command: string[], more: string[] = [], env?: Record<string, string>): Served {
  const key = env?.PARACHUTE_JOBS_TOKEN ? [] : ["--token-file", tokenFile];
  const r = start(home, ["jobs", "run", "--hub", box.hub, "--vault", VAULT, ...key, "--kind", kind,
    "--folder", "Jobs/Languages/", "--reach", "Words/", "--reach", "Books/", "--reach", "Summaries/", ...more, "--", ...command], { env });
  runners.push(r);
  return r;
}

async function waitFor(id: string, ok: (m: Record<string, unknown>) => boolean, ms = 10_000): Promise<any> {
  let last: any;
  const done = await until(async () => { last = await api("GET", `notes/${encodeURIComponent(id)}`); return ok(last.metadata ?? {}); }, ms, 50);
  must(done, `${id} never got there; it is ${JSON.stringify(last?.metadata)}; the last runner said: ${tail(runners.at(-1)?.log() ?? "", 800)}`);
  return last;
}

const word = (w: string) => api("POST", "notes", { path: `Words/Spanish/${w}`, content: w, tags: ["word"], metadata: { word: w } });
const job = (name: string, kind: string, more: Record<string, unknown>) =>
  api("POST", "notes", { path: `Jobs/Languages/${name}`, content: "", tags: ["job"], metadata: { kind, status: "waiting", ...more } });

beforeAll(async () => {
  home = newHome("jobs");
  const b = await bootstrap(home, ["--vault", VAULT]);
  must(b.code === 0, `bootstrap: ${tail(b.stderr || b.stdout)}`);
  box = await serveEmbedded(home);
  owner = (await mint(home, `vault:${VAULT}:write`)).token;
  // the runner's key: write, but only on records typed job, word, book or summary (the hub's bound)
  const worker = (await mint(home, `vault:${VAULT}:write`, ["--permissions", JSON.stringify({ scoped_tags: ["job", "word", "book", "summary"] })])).token;
  stubs = join(dirname(home), "stubs");
  mkdirSync(stubs, { recursive: true });
  tokenFile = join(stubs, "worker.token");
  writeFileSync(tokenFile, worker, { mode: 0o600 });
}, 90_000);

afterAll(async () => {
  for (const r of runners) await r.stop();
  await box?.stop();
});

describe("embedded/jobs", () => {
  test("a word-sound job left after the runner started is taken within seconds; the sound is attached and set", async () => {
    // a stand-in for a model: a few bytes that start like an MP3 frame, named for the word
    const cmd = stub("tone.sh", `w=$(cat | sed -n 's/.*"word":"\\([^"]*\\)".*/\\1/p')
printf '\\377\\373\\220\\144tone' > "$JOB_OUT/$w.mp3"
echo "{\\"files\\":[{\\"file\\":\\"$w.mp3\\",\\"type\\":\\"audio/mpeg\\",\\"field\\":\\"sound\\"}],\\"note\\":\\"a test tone\\"}"`);
    const r = runner("word-sound", [cmd], ["--by", "runner-a"]);
    must(await until(() => r.log().includes("waiting for word-sound jobs"), 15_000), `the runner never started: ${tail(r.log())}`);
    await Bun.sleep(500);
    const w = await word("perro");
    const t0 = Date.now();
    const j = await job("perro sound", "word-sound", { target: w.id });
    const done = await waitFor(j.id, (m) => m.status === "done", 5_000);
    const took = Date.now() - t0;
    must(took < 5_000, `took ${took} ms`);
    must(done.metadata.by === "runner-a" && done.metadata.attempts === 1 && done.metadata.result === "Words/Spanish/perro", `the job says ${JSON.stringify(done.metadata)}`);
    const after = await api("GET", `notes/${w.id}?include_attachments=true`);
    const sound = String(after.metadata?.sound ?? "");
    must(sound.startsWith("/api/storage/") && sound.endsWith(".mp3"), `sound is ${sound}`);
    must((after.attachments ?? []).some((a: any) => `/api/storage/${a.path}` === sound && a.mimeType === "audio/mpeg"), `the sound isn't attached: ${JSON.stringify(after.attachments)}`);
    const bytes = new Uint8Array(await (await safeFetch(`${box.hub}/vault/${VAULT}${sound}`, { headers: { authorization: `Bearer ${owner}` } })).arrayBuffer());
    must(bytes[0] === 0xff && bytes[1] === 0xfb, "the stored sound isn't the bytes the command made");
    console.log(`[jobs] left → done in ${took} ms`);
  }, 30_000);

  test("two runners on one folder: each of ten jobs is run exactly once", async () => {
    const ran = join(stubs, "ran.log");
    const cmd = stub("count.sh", `cat > /dev/null; echo "$JOB_ID" >> "${ran}"; sleep 0.2; echo '{"fields":{"gloss":"counted"}}'`);
    runner("word-count", [cmd], ["--by", "runner-b"]);
    runner("word-count", [cmd], ["--by", "runner-c"]);
    await Bun.sleep(1500);
    const ids: string[] = [];
    for (let i = 0; i < 10; i++) {
      const w = await word(`w${i}`);
      ids.push((await job(`count ${i}`, "word-count", { target: w.id })).id);
    }
    const ended = await Promise.all(ids.map((id) => waitFor(id, (m) => m.status === "done", 20_000)));
    const lines = readFileSync(ran, "utf8").trim().split("\n");
    for (const id of ids) must(lines.filter((l) => l === id).length === 1, `${id} ran ${lines.filter((l) => l === id).length} times`);
    console.log(`[jobs] ten jobs: runner-b took ${ended.filter((e) => e.metadata.by === "runner-b").length}, runner-c ${ended.filter((e) => e.metadata.by === "runner-c").length}`);
  }, 40_000);

  test("a failing command is tried again after a wait, then the job is failed with why", async () => {
    const tries = join(stubs, "tries.log");
    const cmd = stub("fail.sh", `cat > /dev/null; date +%s%N >> "${tries}"; echo "no model here" >&2; exit 3`);
    runner("word-fail", [cmd], ["--attempts", "2", "--retry-after", "2"]);
    await Bun.sleep(1500);
    const w = await word("roto");
    const j = await job("roto", "word-fail", { target: w.id });
    const between = await waitFor(j.id, (m) => m.status === "waiting" && m.attempts === 1, 8_000);
    must(typeof between.metadata.after === "string" && Date.parse(between.metadata.after) > Date.now() - 500, `no after: ${JSON.stringify(between.metadata)}`);
    must(String(between.metadata.note).includes("no model here"), `the note doesn't say why: ${between.metadata.note}`);
    const failed = await waitFor(j.id, (m) => m.status === "failed", 10_000);
    must(failed.metadata.attempts === 2, `attempts ${failed.metadata.attempts}`);
    const t = readFileSync(tries, "utf8").trim().split("\n").map((x) => Number(x) / 1e6);
    must(t.length === 2 && t[1]! - t[0]! >= 1800, `tries at ${t.map((x) => Math.round(x - t[0]!)).join(", ")} ms: the second must wait out --retry-after`);
  }, 40_000);

  test("a job whose target is outside --reach is refused, and its command never runs", async () => {
    const marker = join(stubs, "outside.ran");
    const cmd = stub("outside.sh", `cat > /dev/null; touch "${marker}"; echo '{"fields":{"gloss":"x"}}'`);
    runner("word-outside", [cmd]);
    await Bun.sleep(1500);
    const diary = await api("POST", "notes", { path: "Diary/today", content: "made-up diary", tags: ["word"], metadata: { word: "x" } });
    const j = await job("outside", "word-outside", { target: diary.id });
    const failed = await waitFor(j.id, (m) => m.status === "failed", 8_000);
    must(/outside/.test(String(failed.metadata.note)), `note: ${failed.metadata.note}`);
    must(!existsSync(marker), "the command ran on a record outside the reach");
    const still = await api("GET", `notes/${diary.id}`);
    must(still.metadata?.gloss === undefined, "the record outside the reach was changed");
  }, 30_000);

  test("a job left working by a lost runner, past its lease, is taken again", async () => {
    const cmd = stub("again.sh", `cat > /dev/null; echo '{"fields":{"gloss":"again"}}'`);
    const w = await word("perdido");
    const j = await job("lost", "word-again", { target: w.id, status: "working", by: "a runner that died", taken: new Date(Date.now() - 3600_000).toISOString(), attempts: 1 });
    runner("word-again", [cmd], ["--by", "runner-d"]);
    const done = await waitFor(j.id, (m) => m.status === "done", 15_000);
    must(done.metadata.by === "runner-d" && done.metadata.attempts === 2, `the job says ${JSON.stringify(done.metadata)}`);
  }, 30_000);

  test("summarize-book: the command never sees the key, and the summary it makes lands in the reach as the result", async () => {
    const seen = join(stubs, "seen.txt");
    const cmd = stub("summary.sh", `in=$(cat); { echo "$in"; env; } > "${seen}"
echo '{"create":{"path":"Summaries/El libro","body":"A stub summary.","types":["summary"],"fields":{"by":"stub"}},"note":"one summary"}'`);
    runner("summarize-book", [cmd]);
    await Bun.sleep(1500);
    const book = await api("POST", "notes", { path: "Books/El libro", content: "Érase una vez un libro de prueba.", tags: ["book"], metadata: { author: "Nadie" } });
    const j = await job("El libro", "summarize-book", { target: book.id, input: "short" });
    const done = await waitFor(j.id, (m) => m.status === "done", 8_000);
    must(done.metadata.result === "Summaries/El libro", `result ${done.metadata.result}`);
    must((await api("GET", `notes/${book.id}`)).updatedAt === book.updatedAt, "the book was changed: the command only made a summary");
    const s = await api("GET", `notes/${encodeURIComponent("Summaries/El libro")}`);
    must(s.content === "A stub summary." && (s.tags ?? []).includes("summary"), `summary ${JSON.stringify(s).slice(0, 200)}`);
    const text = readFileSync(seen, "utf8");
    must(text.includes('"input":"short"') && text.includes("Érase una vez un libro de prueba.") && text.includes('"path":"Books/El libro"'), "the command didn't get the job's input and the book it is for");
    must(!text.includes(readFileSync(tokenFile, "utf8").trim()) && !text.includes(tokenFile), "the command saw the runner's key");
  }, 30_000);

  test("a file linked in from outside the command's folder, soft or hard, is refused and nothing is attached", async () => {
    const secret = join(stubs, "secret.mp3");
    writeFileSync(secret, "\xff\xfbnot yours");
    const soft = stub("soft.sh", `cat > /dev/null; ln -s "${secret}" "$JOB_OUT/x.mp3"; echo '{"files":[{"file":"x.mp3","type":"audio/mpeg","field":"sound"}]}'`);
    const hard = stub("hard.sh", `cat > /dev/null; ln "${secret}" "$JOB_OUT/x.mp3"; echo '{"files":[{"file":"x.mp3","type":"audio/mpeg","field":"sound"}]}'`);
    runner("word-soft", [soft]);
    runner("word-hard", [hard]);
    await Bun.sleep(1500);
    for (const kind of ["word-soft", "word-hard"]) {
      const w = await word(kind);
      const j = await job(kind, kind, { target: w.id });
      const failed = await waitFor(j.id, (m) => m.status === "failed", 8_000);
      must(/outside its folder/.test(String(failed.metadata.note)), `${kind}: ${failed.metadata.note}`);
      const after = await api("GET", `notes/${w.id}?include_attachments=true`);
      must(!after.metadata?.sound && !(after.attachments ?? []).length, `${kind}: a file from outside was attached`);
    }
  }, 30_000);

  test("the key in the environment reaches the runner, never the command; nor does any PARACHUTE_ setting", async () => {
    const seen = join(stubs, "env.txt");
    const cmd = stub("env.sh", `cat > /dev/null; env > "${seen}"; echo '{"fields":{"gloss":"env"}}'`);
    const token = readFileSync(tokenFile, "utf8").trim();
    runner("word-env", [cmd], [], { PARACHUTE_JOBS_TOKEN: token });
    await Bun.sleep(1500);
    const w = await word("ambiente");
    const j = await job("env", "word-env", { target: w.id });
    await waitFor(j.id, (m) => m.status === "done", 8_000);
    const env = readFileSync(seen, "utf8");
    must(!env.includes(token), "the command's environment holds the key");
    must(!/^PARACHUTE_/m.test(env), `the command's environment names Parachute settings: ${env.match(/^PARACHUTE_\w+/gm)?.join(", ")}`);
  }, 30_000);

  test("a job whose takers were lost as many times as --attempts is failed, not run again", async () => {
    const marker = join(stubs, "crash.ran");
    const cmd = stub("crash.sh", `cat > /dev/null; touch "${marker}"; echo '{}'`);
    const w = await word("caido");
    const j = await job("crash", "word-crash", { target: w.id, status: "working", by: "a runner that died", taken: new Date(Date.now() - 3600_000).toISOString(), attempts: 3 });
    runner("word-crash", [cmd]);
    const failed = await waitFor(j.id, (m) => m.status === "failed", 15_000);
    must(/lost 3 times/.test(String(failed.metadata.note)), `note: ${failed.metadata.note}`);
    must(!existsSync(marker), "the command ran a fourth time");
  }, 30_000);

  test("--wake hands the job's id to the command, which claims it itself", async () => {
    const cmd = stub("wake.sh", `id="$1"; echo "$id" >> "${join(stubs, "woke.log")}"`);
    runner("import-thing", [cmd, "{id}"], ["--wake"]);
    await Bun.sleep(1500);
    const j = await job("wake", "import-thing", {});
    must(await until(() => existsSync(join(stubs, "woke.log")) && readFileSync(join(stubs, "woke.log"), "utf8").includes(j.id), 5_000, 50), "the command wasn't woken with the job's id");
    const still = await api("GET", `notes/${j.id}`);
    must(still.metadata.status === "waiting", "--wake wrote to the job itself");
  }, 30_000);

  test("--wake: a command that left the job as it was is woken again after --retry-after, not at once and not never", async () => {
    const log = join(stubs, "rewoke.log");
    const cmd = stub("rewake.sh", `echo "$1 $(date +%s%N)" >> "${log}"`);
    runner("import-again", [cmd, "{id}"], ["--wake", "--retry-after", "2"]);
    await Bun.sleep(1500);
    const j = await job("again", "import-again", {});
    const times = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").filter((l) => l.startsWith(j.id)).map((l) => Number(l.split(" ")[1]) / 1e6) : []);
    must(await until(() => times().length >= 2, 10_000, 100), `woken ${times().length} times`);
    const t = times();
    must(t[1]! - t[0]! >= 1800, `woken again after ${Math.round(t[1]! - t[0]!)} ms: --retry-after is 2 s`);
  }, 30_000);

  test("a job whose earlier try made its record (then failed on a file) is done on the next try, not made twice", async () => {
    const cmd = stub("twice.sh", `cat > /dev/null; printf '\\377\\373' > "$JOB_OUT/t.mp3"
echo '{"create":{"path":"Summaries/Twice","body":"once","types":["summary"]},"files":[{"file":"t.mp3","type":"audio/mpeg","field":"sound"}]}'`);
    const w = await word("dos");
    // as a first try leaves it: the record made and named in result, then a failed upload sent the job back
    await api("POST", "notes", { path: "Summaries/Twice", content: "once", tags: ["summary"] });
    const j = await job("twice", "make-twice", { target: w.id, attempts: 1, result: "Summaries/Twice", note: "upload: 503" });
    runner("make-twice", [cmd], ["--retry-after", "1"]);
    const done = await waitFor(j.id, (m) => m.status === "done" || m.status === "failed", 15_000);
    must(done.metadata.status === "done" && done.metadata.attempts === 2 && done.metadata.result === "Summaries/Twice", `the job says ${JSON.stringify(done.metadata)}`);
    must(String((await api("GET", `notes/${w.id}`)).metadata?.sound ?? "").endsWith(".mp3"), "the second try's file wasn't set");
  }, 30_000);

  test("no runner lost its change feed during the run", () => {
    for (const r of runners) must(!/change feed (closed|went quiet)/.test(r.log()), `a runner's feed dropped: ${tail(r.log(), 400)}`);
  });
});
