// Every core module loads first, on its own (T-592 S1-F1). notes.ts, links.ts and wikilinks.ts import each other; a
// value one of them reads from another at module load is uninitialised when the cycle is entered from the wrong end.
// Under bun that is a ReferenceError; in a bundle (parachute-cloud's esbuild build) it is `undefined`, and every
// `[[wikilink]]` write failed with "NOT NULL constraint failed: links.relationship". Each import here runs in a fresh
// process, because inside `bun test` the preload and earlier test files have already loaded the modules in a safe order.
import { describe, expect, it } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const DIR = import.meta.dir;

function run(args: string[], cwd: string): { code: number; out: string } {
  // The live environment, so the preload's temp PARACHUTE_HOME reaches the child (packages/vault/CLAUDE.md).
  const p = Bun.spawnSync([process.execPath, ...args], { cwd, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, out: p.stdout.toString() + p.stderr.toString() };
}

/** Loads notes.ts before anything else, then writes a `[[wikilink]]` and prints the link rows it made. */
const WIKILINK_WRITE = `
await import(${JSON.stringify(join(DIR, "notes.ts"))});
const { SqliteStore } = await import(${JSON.stringify(join(DIR, "store.ts"))});
const { WIKILINK_RELATIONSHIP } = await import(${JSON.stringify(join(DIR, "links.ts"))});
const { Database } = await import("bun:sqlite");
const db = new Database(":memory:");
const store = new SqliteStore(db);
await store.createNote("the target", { path: "Target" });
const source = await store.createNote("see [[Target]] and [[Nowhere]]", { path: "Source" });
const rows = db.query("SELECT relationship, state FROM links WHERE source_id = ? ORDER BY written").all(source.id);
console.log(JSON.stringify({ rel: WIKILINK_RELATIONSHIP, rows }));
`;

const WANT = { rel: "wikilink", rows: [{ relationship: "wikilink", state: "missing" }, { relationship: "wikilink", state: "bound" }] };

function lastJson(out: string): unknown {
  const line = out.trim().split("\n").reverse().find((l) => l.startsWith("{"));
  return line ? JSON.parse(line) : out;
}

describe("module load order (T-592 S1-F1)", () => {
  it("notes.ts imported first: the wikilink relationship is defined and a [[wikilink]] write makes its rows", () => {
    const tmp = mkdtempSync(join(tmpdir(), "core-load-order-"));
    try {
      const entry = join(tmp, "entry.ts");
      writeFileSync(entry, WIKILINK_WRITE);
      const r = run([entry], tmp);
      expect(lastJson(r.out)).toEqual(WANT);
      expect(r.code).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("the same, bundled into one file (how a host like parachute-cloud ships core)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "core-load-order-bundle-"));
    try {
      const entry = join(tmp, "entry.ts");
      // Static imports, so the bundler orders the modules: notes.ts first.
      writeFileSync(
        entry,
        [
          `import ${JSON.stringify(join(DIR, "notes.ts"))};`,
          `import { SqliteStore } from ${JSON.stringify(join(DIR, "store.ts"))};`,
          `import { WIKILINK_RELATIONSHIP } from ${JSON.stringify(join(DIR, "links.ts"))};`,
          `import { Database } from "bun:sqlite";`,
          `const db = new Database(":memory:");`,
          `const store = new SqliteStore(db);`,
          `await store.createNote("the target", { path: "Target" });`,
          `const source = await store.createNote("see [[Target]] and [[Nowhere]]", { path: "Source" });`,
          `const rows = db.query("SELECT relationship, state FROM links WHERE source_id = ? ORDER BY written").all(source.id);`,
          `console.log(JSON.stringify({ rel: WIKILINK_RELATIONSHIP, rows }));`,
        ].join("\n"),
      );
      const built = run(["build", entry, "--target", "bun", "--outfile", join(tmp, "out.js")], tmp);
      expect(built.code).toBe(0);
      const r = run([join(tmp, "out.js")], tmp);
      expect(lastJson(r.out)).toEqual(WANT);
      expect(r.code).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("every core module loads when it is the first one imported", async () => {
    const files: string[] = [];
    const walk = (d: string) => {
      for (const name of readdirSync(d)) {
        const p = join(d, name);
        if (statSync(p).isDirectory()) {
          if (name !== "__fixtures__") walk(p);
        } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "test-preload.ts") files.push(p);
      }
    };
    walk(DIR);
    expect(files.length).toBeGreaterThan(100);
    const failed: string[] = [];
    // A few at a time: each is its own bun process.
    for (let i = 0; i < files.length; i += 8) {
      await Promise.all(
        files.slice(i, i + 8).map(async (f) => {
          const p = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(f)})`], { cwd: tmpdir(), env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
          const [code, err] = await Promise.all([p.exited, new Response(p.stderr).text()]);
          if (code !== 0) failed.push(`${relative(DIR, f)}: ${err.split("\n").find((l) => /Error/.test(l)) ?? err.trim().slice(0, 200)}`);
        }),
      );
    }
    expect(failed.sort()).toEqual([]);
  }, 120_000);
});
