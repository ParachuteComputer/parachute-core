// `bun run mutants:candidate`: mutants and flips applied to the candidate's source, then the candidate rebuilt
// (PLAN §7.2: "mutants are applied to the candidate's source, then the candidate is rebuilt"); since T-476 the rebuild
// is derived from one build (below), with the same bytes.
//
// For each entry: the core candidate (harness/build-core-candidate.ts) from this repo's working tree with the one
// change applied to packages/<repo>/ (vault, hub or cli), run the named suite against that candidate with
// `bun run candidate`, and require
//   - a mutant: every contract in `catches` red;
//   - a flip:   every red() contract in `catches` reporting "now green" (the fix makes it pass).
// A mutant with `processModel` is built that way (e.g. "child": a bug only the child path can have, until Nov 3).
//
// The candidate is built once (the base); each mutant's candidate is derived from it (deriveCandidate): a hard-linked
// copy with only the changed file rewritten, hashed afresh, which is byte for byte what a full rebuild with that change
// gives. The run proves that for the first mutant of each kind of edit (find/replace or patch, default or child build:
// a full rebuild beside the derived one; the hashes must match), and
// at the end requires the base unchanged (a run that wrote through a hard link would have touched it).
//
//   bun run mutants:candidate [name ...]          all of MUTANTS, CANDIDATE_MUTANTS and FLIPS, or only those named
//   bun run mutants:candidate --shard <k>/<n>     only every n-th entry, starting at the k-th (1-based; CI's matrix)
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { buildCoreCandidate, deriveCandidate, stageWorkspace } from "./build-core-candidate.ts";
import { treeHash } from "./candidate.ts";
import { installWorkspace } from "../../release/bundle.ts";
import { CANDIDATE_MUTANTS, FLIPS, MUTANTS, type Mutant } from "./mutants.ts";

async function run(cmd: string[], opts: { cwd: string; env?: Record<string, string> }) {
  const p = Bun.spawn(cmd, { cwd: opts.cwd, env: { ...process.env, ...opts.env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out + err, code };
}

const all: (Mutant & { kind: "mutant" | "flip" })[] = [
  ...MUTANTS.map((m) => ({ ...m, kind: "mutant" as const })),
  ...CANDIDATE_MUTANTS.map((m) => ({ ...m, kind: "mutant" as const })),
  ...FLIPS.map((m) => ({ ...m, kind: "flip" as const })),
];
const args = process.argv.slice(2);
const shardAt = args.indexOf("--shard");
const shardArg = shardAt >= 0 ? (args.splice(shardAt, 2)[1] ?? "") : undefined;
const shard = shardArg?.match(/^(\d+)\/(\d+)$/);
if (shardArg !== undefined && (!shard || +shard[1]! < 1 || +shard[1]! > +shard[2]!)) {
  console.error(`--shard is <k>/<n> with 1 <= k <= n, not ${shardArg}`);
  process.exit(2);
}
const only = args;
const unknown = only.filter((n) => !all.some((m) => m.name === n));
if (unknown.length) {
  console.error(`unknown: ${unknown.join(", ")}; known: ${all.map((m) => m.name).join(", ")}`);
  process.exit(2);
}
const contracts = resolve(import.meta.dir, "..");
// One snapshot of the workspace for the whole run: every mutant is built from the same source.
const snapshot = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "pcore-cmut-base-"));
const staged = { dir: join(snapshot, "lib"), rev: await stageWorkspace(resolve(contracts, ".."), join(snapshot, "lib")), installed: true };
// Installed once, here: each mutant gets a copy of the installed workspace with its one change, so a network blip
// in a mutant's own install can't stand in for a missed mutant. No mutant may change what install builds.
// The bundle's install (release/bundle.ts): production node_modules, the admin pages built, the embedding stack left out.
await installWorkspace(staged.dir).catch((err) => {
  throw new Error(`install of the snapshot failed: ${(err as Error).message}`);
});
console.log(`[mutants:candidate] source ${staged.rev}`);
// The base: every mutant's candidate is derived from it (deriveCandidate), from the same installed snapshot.
const base = join(snapshot, "base");
const baseBuilt = await buildCoreCandidate({ out: base, staged });
console.log(`[mutants:candidate] base candidate sha256 ${baseBuilt.sha256}`);
let current: string | null = null;
let child: ReturnType<typeof Bun.spawn> | null = null;
const cleanup = async () => {
  child?.kill();
  if (child) await child.exited;
  if (current) rmSync(current, { recursive: true, force: true });
  rmSync(snapshot, { recursive: true, force: true });
};
process.on("SIGINT", async () => (await cleanup(), process.exit(130)));
process.on("SIGTERM", async () => (await cleanup(), process.exit(130)));

const results: { name: string; kind: string; ok: boolean; error?: boolean }[] = [];
const chosen = all.filter((m, i) => (only.length === 0 || only.includes(m.name)) && (!shard || i % +shard[2]! === +shard[1]! - 1));
if (shard) console.log(`[mutants:candidate] shard ${shard[1]}/${shard[2]}: ${chosen.length} of ${all.length}`);
// Each kind of edit (a find/replace or a patch, on the default or the child build) is checked against a full rebuild once.
const proved = new Set<string>();
for (const m of chosen) {
  const which = m.repo ?? "vault";
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), `pcore-cmut-${m.name}-`));
  current = dir;
  let ok = false;
  let errored = false;
  try {
    const cand = join(dir, "candidate");
    // The change goes into the copied workspace, never this checkout: patches and paths are relative to the
    // package (packages/vault or packages/hub), as they were to today's repos.
    const file = m.candidateFile ?? m.file;
    if (m.edits && (m.edits.length === 0 || m.patch || m.find !== undefined)) throw new Error(`${m.name}: edits must be non-empty and not combined with patch or find/replace`);
    const edits = m.patch ? [] : (m.edits ?? [{ file, find: m.find!, replace: m.replace! }]).map((e) => {
      const f = e.file ?? file;
      if (!f) throw new Error(`${m.name}: an edit names no file (set file on the edit or on the mutant)`);
      return { file: f, find: e.find, replace: e.replace };
    });
    const apply = async (lib: string) => {
      const pkg = join(lib, "packages", which);
      for (const e of edits) {
        if (e.file.startsWith("packages/")) throw new Error(`${m.name}: ${which}/${e.file} is built at install (the snapshot is installed once)`);
      }
      if (m.patch) {
        if (file?.startsWith("packages/")) throw new Error(`${m.name}: ${which}/${file} is built at install (the snapshot is installed once)`);
        const ap = await run(["git", "apply", join(import.meta.dir, m.patch)], { cwd: pkg });
        if (ap.code !== 0) throw new Error(`${m.name}: git apply ${m.patch} failed: ${ap.out}`);
      } else {
        for (const e of edits) {
          const path = join(pkg, e.file);
          const src = readFileSync(path, "utf8");
          const hits = src.split(e.find).length - 1;
          if (hits !== 1) throw new Error(`${m.name}: expected the target text once in packages/${which}/${e.file}, found ${hits}`);
          writeFileSync(path, src.replace(e.find, e.replace));
        }
      }
    };
    const pkgRel = (f: string) => `packages/${which}/${f}`;
    const touches = m.patch
      ? [...readFileSync(join(import.meta.dir, m.patch), "utf8").matchAll(/^(?:---|\+\+\+) [^/\s]+\/(\S+)/gm)].map((x) => pkgRel(x[1]!))
      : [...new Set(edits.map((e) => pkgRel(e.file)))];
    if (touches.length === 0) throw new Error(`${m.name}: ${m.patch} names no file`);
    const edit = { label: `${m.kind} ${m.name}`, apply };
    const pm = m.processModel ? { processModel: m.processModel } : {};
    const t0 = Date.now();
    const derived = await deriveCandidate({ base, out: cand, touches, edit, ...pm });
    const shape = `${m.patch ? "patch" : touches.length > 1 ? "multi-file find/replace" : "find/replace"} on the ${m.processModel ?? "default"} build`;
    if (!proved.has(shape)) {
      // Once per kind of edit: the derived tree must be the tree a full rebuild with the same change gives.
      const full = join(dir, "full");
      const rebuilt = await buildCoreCandidate({ out: full, staged, edit, ...pm });
      rmSync(full, { recursive: true, force: true });
      if (rebuilt.sha256 !== derived.sha256) throw new Error(`derived candidate ${derived.sha256} differs from a full rebuild ${rebuilt.sha256}; the sweep can't trust derived builds`);
      console.log(`[mutants:candidate] derived = rebuilt for ${m.name} (${shape}): sha256 ${derived.sha256}`);
      proved.add(shape);
    }
    if (m.processModel) console.log(`[${m.kind} ${m.name}] built as the ${m.processModel} path`);
    // focus: only the named contracts (a regex of their names, escaped), so a long suite file runs only what counts.
    const focusArgs = m.kind === "mutant" && m.focus ? ["-t", m.catches.map((c) => c.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")] : [];
    // A door contract (suites/door/) runs through the door harness, on this candidate as a box (it needs a door file).
    const doorSuite = m.suite.split(" ").every((f) => /^suites\/(door|v093)\//.test(f));
    const cmd = doorSuite
      ? ["bun", "run", "harness/doors/run.ts", "--doors", "box", ...m.suite.split(" ")]
      : ["bun", "run", "harness/run-candidate.ts", ...m.suite.split(" "), ...focusArgs];
    const t1 = Date.now();
    child = Bun.spawn(cmd, {
      cwd: contracts,
      env: { ...process.env, CANDIDATE_DIR: cand, CANDIDATE_SHA256: "", CONTRACT_SHOW_LOGS: "0", ...(doorSuite ? { DOOR_RESULTS: join(dir, "doors") } : {}) },
      stdout: "pipe",
      stderr: "pipe",
    });
    const [o, e, code] = await Promise.all([new Response(child.stdout as ReadableStream).text(), new Response(child.stderr as ReadableStream).text(), child.exited]);
    child = null;
    const out = o + e;
    const times = `build ${((t1 - t0) / 1000).toFixed(1)} s, suite ${((Date.now() - t1) / 1000).toFixed(1)} s`;
    // The run wrote into its candidate; with hard links that may have reached the base, so the entry isn't tested.
    if (/the candidate changed during the run/.test(out)) throw new Error(`the candidate changed during the run (${times})\n${out.slice(-2000)}`);
    const red = [...out.matchAll(/^\(fail\) (.+?)(?: \[[\d.]+m?s\])?$/gm)].map((x) => x[1]!);
    if (m.kind === "mutant") {
      const missing = m.catches.filter((want) => !red.some((t) => t.includes(want)));
      ok = code !== 0 && missing.length === 0;
      console.log(`\n[mutant ${m.name}] ${m.why} (${times})`);
      console.log(ok ? `  CAUGHT: ${red.length} contract(s) red` : `  NOT CAUGHT (exit ${code}); expected red: ${missing.join(" | ")}`);
    } else {
      // A red() contract that passes fails with `now green: "<its name>" passes` (suites/lib.ts).
      const greened = [...out.matchAll(/now green: "(.+?)" passes\./g)].map((x) => x[1]!);
      const flipped = m.catches.filter((want) => greened.some((n) => n.includes(want)));
      const missing = m.catches.filter((w) => !flipped.includes(w));
      ok = missing.length === 0;
      console.log(`\n[flip ${m.name}] ${m.why} (${times})`);
      console.log(ok ? `  FLIPPED: ${flipped.length} red contract(s) now green under the fix` : `  NOT FLIPPED: ${missing.join(" | ")}`);
    }
    for (const t of red) console.log(`    red: ${t}`);
    if (!ok) console.log(out.slice(-3000));
  } catch (err) {
    errored = true;
    console.log(`\n[${m.kind} ${m.name}] ERROR ${(err as Error).message}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    current = null;
  }
  results.push({ name: m.name, kind: m.kind, ok, error: errored });
}
// The base must be as built: a run that wrote through a hard link would have changed every later mutant's tree.
const baseAfter = await treeHash(base);
const baseIntact = baseAfter === baseBuilt.sha256;
rmSync(snapshot, { recursive: true, force: true });
console.log("");
const width = Math.max(...results.map((r) => r.name.length));
for (const r of results) console.log(`[mutants:candidate] ${r.kind.padEnd(6)} ${r.name.padEnd(width)}  ${r.ok ? (r.kind === "flip" ? "flipped" : "caught") : r.error ? "ERROR (not tested)" : "MISSED"}`);
const missed = results.filter((r) => !r.ok);
console.log(`[mutants:candidate] ${results.length - missed.length}/${results.length} ok`);
if (!baseIntact) console.log(`[mutants:candidate] the base candidate changed during the sweep (${baseBuilt.sha256} → ${baseAfter}): no result above can be trusted`);
if (results.length === 0) console.log("[mutants:candidate] nothing selected");
process.exit(missed.length || !baseIntact || results.length === 0 ? 1 : 0);
