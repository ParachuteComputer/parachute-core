// Export and import give back the same vault when a list item holds a colon: a URL, a mailto:, a time (T-395).
//
// Before the fix the exporter wrote `- https://example.org/a` unquoted and the importer read it as an object,
// {"https":"//example.org/a"}. Enum values on a type went the same way. Fixed in packages/vault
// (core/src/portable-md.ts): the exporter quotes such an item, and the importer's list rule follows YAML (a key's colon
// has a space or the end of the line after it), which also restores exports already on disk. Mutants
// "list-colon-unquoted" and "list-colon-parsed-as-key" put each half back. Only the CLI and the box's files here.
import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { cli, freePort, newHome } from "../candidate-lib.ts";
import { must, operator, putType, runId, services } from "../lib.ts";

const s = services();
const R = runId("rt").replace(/-/g, "");
const TYPE = `${R}event`;
const path = `${R}/one`;
const SCRATCH = join(s.home, "..", `roundtrip-${R}`);

const METADATA = {
  urls: ["https://example.org/a", "plain", "http://example.org:8080/b?c=d#e"],
  mail: ["mailto:sam@example.org"],
  times: ["2027-02-03T17:00:00Z", "12:30"],
  refs: ["room:ops", "a.b-c:d", "a :b", "ends:", ":starts", "two:co:lons"],
  spaced: ["key: value", "already quoted: yes"],
  people: [{ address: "mailto:sam@example.org", name: "Sam" }],
  scalar: "https://example.org/s",
  when: "2027-02-03T17:00:00Z",
};
const ENUM = ["a:b", "https://example.org/c", "plain"];

const run = async (home: string, args: string[]) => {
  const r = await cli(home, args, { vault: true });
  must(r.code === 0, `parachute-vault ${args[0]} exited ${r.code}: ${r.stderr.slice(-400)}`);
  return r;
};

const canon = (v: unknown): unknown =>
  Array.isArray(v)
    ? v.map(canon)
    : v && typeof v === "object"
      ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]))
      : v;
const sha = (t: string) => createHash("sha256").update(t).digest("hex");

const dbFile = (home: string, vault: string) => join(home, "vault", "data", vault, "vault.db");

/** What a vault holds for this run: the note's lines and the type's, read from the file, and a digest of each. */
function digest(home: string, vault: string) {
  const db = new Database(dbFile(home, vault), { readonly: true });
  try {
    const hasTypes = !!db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'record_types'").get();
    const rows = db.query("SELECT id, path, content, metadata, created_at, updated_at FROM notes WHERE path LIKE ?").all(`${R}/%`) as any[];
    const notes = rows.map((n) => {
      // Schema 34 (T-643) keeps a record's types in record_types beside its plain tags in note_tags; read both.
      const names = (db.query("SELECT tag_name AS name FROM note_tags WHERE note_id = ?").all(n.id) as any[]).map((t) => t.name);
      if (hasTypes) names.push(...(db.query("SELECT type_name AS name FROM record_types WHERE note_id = ?").all(n.id) as any[]).map((t) => t.name));
      const tags = names.sort();
      return JSON.stringify([n.id, n.path, n.content.replace(/\n+$/, ""), canon(JSON.parse(n.metadata)), tags, n.created_at, n.updated_at]);
    });
    const tag = db.query(`SELECT fields FROM ${hasTypes ? "types" : "tags"} WHERE name = ?`).get(TYPE) as { fields: string } | null;
    const fields = JSON.stringify(canon(tag ? JSON.parse(tag.fields) : null));
    return { notes, fields, digest: sha(`${[...notes].sort().join("\n")}|${fields}`) };
  } finally {
    db.close();
  }
}

/**
 * A second box's home with one vault, to import into. Import refuses while a daemon answers on the home's port, so
 * this home names a free one and nothing serves it: the import is what a restore onto a stopped box does.
 */
async function restoreTarget(label: string): Promise<{ home: string; vault: string }> {
  const home = newHome(label);
  mkdirSync(join(home, "vault"), { recursive: true });
  writeFileSync(join(home, "vault", "config.yaml"), `port: ${await freePort()}\n`);
  await run(home, ["create", "restored", "--no-mirror", "--json"]);
  return { home, vault: "restored" };
}

describe("export, then import into a new vault", () => {
  let dir: string;
  let v1: string;
  beforeAll(async () => {
    const op = operator();
    const t = await putType(op, TYPE, { fields: { status: { type: "string", enum: ENUM } } });
    if (t.status >= 300) throw new Error(`setup: declaring the type gave ${t.status}: ${JSON.stringify(t.body)}`);
    const n = await op.post("/notes", { path, content: "made up", tags: [TYPE], metadata: METADATA });
    if (n.status !== 201) throw new Error(`setup: the note gave ${n.status}`);
    dir = join(SCRATCH, "export");
    await run(s.home, ["export", dir, "--vault", s.vaultName]);
    v1 = join(SCRATCH, "export-v1");
    await run(s.home, ["export", v1, "--vault", s.vaultName, "--format", "1"]);
  });

  test("digests equal: every list item comes back the string it was", async () => {
    const target = await restoreTarget("rt-copy");
    await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    const before = digest(s.home, s.vaultName);
    const after = digest(target.home, target.vault);
    expect(before.notes.length).toBe(1);
    expect(after.notes).toEqual(before.notes);
    expect(after.fields).toEqual(before.fields);
    expect(after.digest).toBe(before.digest);
  });

  // An importer from before the fix reads format 1 only (formats 2 and 3 came later and read lists by YAML's rule),
  // so the quoting is a format 1 promise: ask for format 1, as a box restoring onto an older program would.
  test("a format 1 export quotes them, so an importer from before the fix reads them right too", async () => {
    const text = readFileSync(join(v1, `${path}.md`), "utf8");
    expect(text).toContain("- 'https://example.org/a'");
    expect(text).toContain("- 'room:ops'");
    expect(text).toContain("- 'ends:'");
    const schema = readFileSync(join(v1, ".parachute", "schemas", `${TYPE}.yaml`), "utf8");
    expect(schema).toContain("- 'a:b'");
    // Format 3 (the default since schema 34, T-643) files the type under .parachute/types/, and still quotes what
    // YAML would misread.
    expect(readFileSync(join(dir, ".parachute", "types", `${TYPE}.yaml`), "utf8")).toContain("- 'a:b'");
    expect(readFileSync(join(dir, `${path}.md`), "utf8")).toContain("- 'ends:'");
  });

  test("only list items change: a scalar and an object item's value stay as they were", () => {
    const text = readFileSync(join(dir, `${path}.md`), "utf8");
    // Format 3 writes a record's fields flat at the top of the front matter (no `metadata:` block).
    expect(text).toContain("\nscalar: https://example.org/s\n");
    expect(text).toContain("- address: mailto:sam@example.org\n");
    // Format 1 keeps scalars and object item values unquoted too (T-395: quoting every colon rewrites git mirrors).
    const textV1 = readFileSync(join(v1, `${path}.md`), "utf8");
    expect(textV1).toContain("\n  scalar: https://example.org/s\n");
    expect(textV1).toContain("- address: mailto:sam@example.org\n");
  });
});

describe("an object item whose first key holds a colon", () => {
  test("an object item keeps its other keys, and stays an object, in an export written before keys were quoted", async () => {
    const op = operator();
    const made = await op.post("/notes", { path: `${R}/colon-key`, content: "made up", metadata: { items: [{ "x:y": 1, z: 2 }, { "x:y": 3 }] } });
    expect(made.status).toBe(201);
    const dir = join(SCRATCH, "colon-key");
    await run(s.home, ["export", dir, "--vault", s.vaultName]);
    // Since #75 the exporter quotes this key ('x:y'); an export written before that holds it bare. Restore that one.
    const file = join(dir, `${R}/colon-key.md`);
    const written = readFileSync(file, "utf8");
    expect(written).toContain("'x:y': 1");
    writeFileSync(file, written.replaceAll("'x:y':", "x:y:"));
    const target = await restoreTarget("rt-key");
    await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    const db = new Database(dbFile(target.home, target.vault), { readonly: true });
    try {
      const row = db.query("SELECT metadata FROM notes WHERE id = ?").get(made.body.id) as { metadata: string };
      const [first, second] = JSON.parse(row.metadata).items;
      expect(first.z).toBe(2);
      expect(typeof second).toBe("object");
    } finally {
      db.close();
    }
  });
});

describe("an export already on disk, written before the fix", () => {
  // Both sides of FLOW_QUOTING_SINCE (core/src/portable-md.ts): the importer reads scalars differently by export date.
  test.each(["2026-10-01T00:00:00.000Z", "2026-11-01T00:00:00.000Z"])("restores its colon list items as strings, and its object items as objects (exported %s)", async (exportedAt) => {
    const dir = join(SCRATCH, `old-export-${exportedAt.slice(0, 10)}`);
    mkdirSync(join(dir, ".parachute"), { recursive: true });
    writeFileSync(join(dir, ".parachute", "vault.yaml"), `exported_at: ${exportedAt}\nformat_version: 1\nname: old\n`);
    const id = "01M66HE43WKN0Z7EZ0766D7S6N";
    // Exactly what the old exporter wrote for these values. Made-up data.
    writeFileSync(
      join(dir, "old.md"),
      `---
id: ${id}
path: ${R}/old
metadata:
  people:
    - address: mailto:sam@example.org
      name: Sam
    - nested:
        - room:ops
  times:
    - 2027-02-03T17:00:00Z
  urls:
    - https://example.org/a
    - plain
created_at: 2026-10-27T13:54:21.437Z
updated_at: 2026-10-27T13:54:21.437Z
---
body
`,
    );
    const target = await restoreTarget("rt-old");
    await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    const db = new Database(dbFile(target.home, target.vault), { readonly: true });
    try {
      const row = db.query("SELECT metadata FROM notes WHERE id = ?").get(id) as { metadata: string };
      expect(JSON.parse(row.metadata)).toEqual({
        people: [{ address: "mailto:sam@example.org", name: "Sam" }, { nested: ["room:ops"] }],
        times: ["2027-02-03T17:00:00Z"],
        urls: ["https://example.org/a", "plain"],
      });
    } finally {
      db.close();
    }
  });
});

// YAML-special keys (#75). The exporter wrote a key as it stood, so `it's`, `@at`, `#hash`, `[x]`, `-dash` and `a: b`
// went out bare; the importer's key rule (`[\w][\w.-]*`) skipped the line with no word, and the whole value was lost.
// The exporter now quotes such a key, the importer reads a quoted key, and a key line it still can't take is a warning
// that names the file and the key.
const KEYS: Record<string, unknown> = {
  "it's": "[[X]]",
  "@at": "plain",
  "#hash": "tagged",
  "[x]": ["one", "two"],
  "-dash": 7,
  "a: b": "colon in the key",
  "two words": "spaced",
  plain_key: "stays bare",
};

describe("keys that are not plain YAML words", () => {
  test("export then import gives equal digests, keys and values intact", async () => {
    const op = operator();
    const made = await op.post("/notes", {
      path: `${R}/keys`,
      content: "made up",
      metadata: { ...KEYS, nested: { "it's": { "@at": "deep" } }, items: [{ "#hash": 1, "[x]": 2 }, { "a: b": 3 }] },
    });
    expect(made.status).toBe(201);
    const dir = join(SCRATCH, "keys");
    await run(s.home, ["export", dir, "--vault", s.vaultName]);
    const text = readFileSync(join(dir, `${R}/keys.md`), "utf8");
    // Format 3: fields flat at the top level.
    expect(text).toContain("\n'it''s': '[[X]]'\n");
    expect(text).toContain("\n'@at': plain\n");
    expect(text).toContain("\nplain_key: stays bare\n");
    const target = await restoreTarget("rt-keys");
    await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    const db = new Database(dbFile(target.home, target.vault), { readonly: true });
    try {
      const row = db.query("SELECT metadata FROM notes WHERE id = ?").get(made.body.id) as { metadata: string };
      expect(canon(JSON.parse(row.metadata))).toEqual(
        canon({ ...KEYS, nested: { "it's": { "@at": "deep" } }, items: [{ "#hash": 1, "[x]": 2 }, { "a: b": 3 }] }),
      );
    } finally {
      db.close();
    }
  });

  test("a bare key the reader can't take is a warning naming the file and the key, never a silent drop", async () => {
    const dir = join(SCRATCH, "bare-key");
    mkdirSync(join(dir, ".parachute"), { recursive: true });
    writeFileSync(join(dir, ".parachute", "vault.yaml"), "exported_at: 2027-01-01T00:00:00.000Z\nformat_version: 1\nname: old\n");
    const id = "01M66HE43WKN0Z7EZ0766D7S6P";
    writeFileSync(join(dir, "bare.md"), `---\nid: ${id}\npath: ${R}/bare\nmetadata:\n  kept: yes\n  @bare: lost\ncreated_at: 2026-10-27T13:54:21.437Z\n---\nbody\n`);
    const target = await restoreTarget("rt-bare");
    const r = await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    const out = r.stdout + r.stderr;
    expect(out).toContain("bare.md");
    expect(out).toContain("@bare");
  });
});

// R4-P0-03: a typed link's title in an export is its record's first line. One holding `]` (a wikilink, a markdown
// link, a task box) was written as it stood, and the importer, which read a title only up to the first `]`, brought
// the link back as a waiting link to the whole string: its record lost, its fields hung on nothing. The importer now
// reads any title up to the closing `]]` (so exports already on disk restore) and the exporter writes titles without
// brackets (so an importer from before the fix reads new exports). Through the box's own export and import.
describe("a typed link to a record whose first line holds brackets or a bar", () => {
  const FIRST = ["South field. Next to [[Other]].", "[md](https://example.com) notes", "- [ ] todo", "a | b"];
  const base = `${R}/brk`;
  let made: { plan: string; targets: string[] };
  beforeAll(async () => {
    const op = operator();
    const targets: string[] = [];
    for (const [i, first] of FIRST.entries()) {
      const t = await op.post("/notes", { path: `${base}/t${i}`, content: `${first}\nMore made-up text.` });
      if (t.status !== 201) throw new Error(`setup: a target gave ${t.status}`);
      targets.push(t.body.id);
    }
    const plan = await op.post("/notes", { path: `${base}/plan`, content: "A made-up plan." });
    if (plan.status !== 201) throw new Error(`setup: the plan gave ${plan.status}`);
    const add = targets.map((target, i) => ({ target, relationship: "covers", metadata: { order: i, role: `r${i}` } }));
    const l = await op.patch(`/notes/${plan.body.id}`, { links: { add }, if_updated_at: plan.body.updatedAt });
    if (l.status !== 200) throw new Error(`setup: the links gave ${l.status}: ${JSON.stringify(l.body).slice(0, 300)}`);
    made = { plan: plan.body.id, targets };
  });

  /** The plan's direct links in a vault's file: relationship, state, the record they reach, their fields. */
  function links(home: string, vault: string) {
    const db = new Database(dbFile(home, vault), { readonly: true });
    try {
      return (db.query("SELECT relationship, state, target_id, metadata FROM links WHERE source_id = ? AND via = 'direct' ORDER BY target_id").all(made.plan) as any[])
        .map((r) => ({ relationship: r.relationship, state: r.state, target: r.target_id, fields: JSON.parse(r.metadata ?? "{}") }));
    } finally {
      db.close();
    }
  }
  const expected = () => made.targets.map((target, i) => ({ relationship: "covers", state: "bound", target, fields: { order: i, role: `r${i}` } }))
    .sort((a, b) => a.target.localeCompare(b.target));

  test("export then import: every link comes back bound to its record, with its fields", async () => {
    const dir = join(SCRATCH, "brackets");
    await run(s.home, ["export", dir, "--vault", s.vaultName]);
    expect(links(s.home, s.vaultName)).toEqual(expected());
    const target = await restoreTarget("rt-brk");
    await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    expect(links(target.home, target.vault)).toEqual(expected());
  });

  test("an export already on disk, its titles written with brackets, restores every link to its record", async () => {
    const dir = join(SCRATCH, "brackets-old");
    await run(s.home, ["export", dir, "--vault", s.vaultName]);
    const file = join(dir, `${base}/plan.md`);
    let md = readFileSync(file, "utf8");
    // Exactly what the exporter wrote before the fix: the record's first line as it stood.
    for (const [i, first] of FIRST.entries()) {
      const rx = new RegExp(`\\[\\[${`${base}/t${i}`.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\|[^']*\\]\\]`);
      expect(md, `t${i}`).toMatch(rx);
      md = md.replace(rx, `[[${base}/t${i}|${first.replaceAll("'", "''")}]]`);
    }
    expect(md).toContain(`[[${base}/t0|South field. Next to [[Other]].]]`);
    writeFileSync(file, md);
    const target = await restoreTarget("rt-brk-old");
    await run(target.home, ["import", dir, "--vault", target.vault, "--blow-away", "--yes"]);
    expect(links(target.home, target.vault)).toEqual(expected());
  });
});
