/**
 * Generator for the schema-34 links fixture used by `core/src/schema35-links.test.ts` (T-655 Phase 2 survival gate).
 *
 * A real schema-34 vault: every record and link is written through the schema-34 engine's own write paths (its MCP
 * tools and store), then the database is dumped as SQL text. Nothing is hand-inserted into tables. All data is made up.
 * It holds what schema 35 must carry over: body links resolved by path, basename and H1 title; unresolved and
 * ambiguous body links; structured links with metadata, one waiting on a record that doesn't exist yet; a `transcript_of`
 * link (the name before T-655 Phase 0) and a `transcript_of` / `transcript-of` pair; scalar and array reference fields;
 * external links in body text; attachments; history.
 *
 * Regenerate (from packages/vault, with the schema-34 tree, e.g. next@c5d68969, extracted and node_modules linked):
 *
 *   T655_BASE=/path/to/old/parachute-core bun core/src/__fixtures__/v34-links/generate.ts
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Database } from "bun:sqlite";

const BASE = process.env.T655_BASE;
if (!BASE) {
  console.error("Set T655_BASE to a schema-34 parachute-core tree.");
  process.exit(1);
}
const OLD = join(BASE, "packages/vault");
const OUT = import.meta.dir;
process.env.PARACHUTE_HOME ??= mkdtempSync(join(tmpdir(), "t655-v34-home-"));

const { SqliteStore } = await import(join(OLD, "core/src/store.ts"));
const { generateMcpTools } = await import(join(OLD, "core/src/mcp.ts"));
const { SCHEMA_VERSION } = await import(join(OLD, "core/src/schema.ts"));
if (SCHEMA_VERSION !== 34) throw new Error(`T655_BASE is schema ${SCHEMA_VERSION}, not 34`);

const dir = mkdtempSync(join(tmpdir(), "t655-v34-"));
const dbPath = join(dir, "links.db");
const db = new Database(dbPath);
const store = new SqliteStore(db);
type Tool = { name: string; execute: (p: Record<string, unknown>) => Promise<any> };
const tools = new Map((generateMcpTools(store) as Tool[]).map((t) => [t.name, t]));
const call = (name: string, p: Record<string, unknown>) => tools.get(name)!.execute(p);
const own = { skillAuthority: "owner" as const };

const ada = await call("create-note", { path: "People/Ada", content: "# Ada Lovelace\n\nWrote the first program." });
const grace = await call("create-note", { path: "People/Grace", content: "Grace Hopper." });
await call("create-note", { path: "a/Dup", content: "one" });
await call("create-note", { path: "b/Dup", content: "two" });
const journal = await call("create-note", {
  path: "Journal/2026-12-01",
  content: [
    "Met [[People/Ada]] and [[Grace]] about [[Ada Lovelace|her notes]].",
    "Still to write: [[Nowhere]]. Which one? [[Dup]].",
    "See [the spec](https://example.com/spec) and <https://example.org/faq>.",
  ].join("\n"),
});

// Structured links with metadata, and one waiting on a record that doesn't exist yet.
await call("update-note", {
  id: journal.id,
  links: { add: [
    { target: "People/Grace", relationship: "mentors", metadata: { since: 2024 } },
    { target: "People/Future", relationship: "cites" },
  ] },
  force: true,
});

// Reference fields on a type: a scalar `lead`, an array `team` (one value names no record yet).
await store.upsertTagSchema("project", {
  fields: { lead: { type: "reference" }, team: { type: "reference", cardinality: "many" } },
});
const engine = await call("create-note", {
  path: "Projects/Engine",
  content: "The analytical engine.",
  tags: ["project"],
  metadata: { lead: "People/Ada", team: ["People/Grace", "People/Carol"] },
});

// Transcripts: an old `transcript_of` link, and a pair of both names between one record and its audio.
const audio = await call("create-note", { path: "Audio/standup", content: "audio" });
const transcript = await call("create-note", { path: "Transcripts/standup", content: "We met." });
await store.createLink(transcript.id, audio.id, "transcript_of", { language: "en" }, own);
const audio2 = await call("create-note", { path: "Audio/retro", content: "audio" });
const transcript2 = await call("create-note", { path: "Transcripts/retro", content: "We looked back." });
await store.createLink(transcript2.id, audio2.id, "transcript_of", { language: "en", speakers: 2 }, own);
await store.createLink(transcript2.id, audio2.id, "transcript-of", { speakers: 3 }, own);

// Attachments and a little history.
await store.addAttachment(engine.id, "2026-12-01/engine.png", "image/png", { width: 640 }, own);
await call("update-note", { id: engine.id, content: "The analytical engine, revised.", force: true });

console.log({ ada: ada.id, grace: grace.id, journal: journal.id, engine: engine.id });

function sqlValue(v: unknown): string {
  if (v === null || v === undefined) return "NULL";
  if (typeof v === "number" || typeof v === "bigint") return String(v);
  if (v instanceof Uint8Array) return `X'${Buffer.from(v).toString("hex")}'`;
  return `'${String(v).replace(/'/g, "''")}'`;
}

/** Schema in creation order, ordinary table rows by rowid, FTS rebuilt from its content table (as v33-vaults does). */
function dumpSql(path: string): string {
  const d = new Database(path, { readonly: true });
  const objs = d
    .prepare("SELECT type, name, tbl_name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY rowid")
    .all() as { type: string; name: string; tbl_name: string; sql: string }[];
  const virtuals = objs.filter((o) => o.type === "table" && /^CREATE VIRTUAL TABLE/i.test(o.sql)).map((o) => o.name);
  const isShadow = (name: string) => virtuals.some((v) => name.startsWith(`${v}_`));
  const out: string[] = [
    "-- Generated by generate.ts against the schema-34 engine. Made-up data. Do not edit by hand.",
    "PRAGMA foreign_keys = OFF;",
    "BEGIN;",
  ];
  const tables = objs.filter((o) => o.type === "table" && !o.name.startsWith("sqlite_") && !isShadow(o.name));
  for (const t of tables) out.push(`${t.sql};`);
  for (const t of tables) {
    if (virtuals.includes(t.name)) continue;
    const cols = (d.prepare(`PRAGMA table_xinfo("${t.name}")`).all() as { name: string; hidden: number }[])
      .filter((c) => c.hidden === 0)
      .map((c) => `"${c.name}"`);
    const rows = d.prepare(`SELECT ${cols.join(", ")} FROM "${t.name}"${/WITHOUT\s+ROWID/i.test(t.sql) ? "" : " ORDER BY rowid"}`).values() as unknown[][];
    for (const r of rows) out.push(`INSERT INTO "${t.name}" (${cols.join(", ")}) VALUES (${r.map(sqlValue).join(", ")});`);
  }
  for (const o of objs) if (o.type === "index" || o.type === "view" || o.type === "trigger") out.push(`${o.sql};`);
  for (const v of virtuals) {
    const sql = objs.find((o) => o.name === v)!.sql;
    if (/content\s*=\s*'[^']+'/i.test(sql)) out.push(`INSERT INTO "${v}"("${v}") VALUES ('rebuild');`);
  }
  out.push("COMMIT;", "PRAGMA foreign_keys = ON;", "");
  d.close();
  return out.join("\n");
}

db.close();
writeFileSync(join(OUT, "links.sql"), dumpSql(dbPath));
rmSync(dir, { recursive: true, force: true });
console.log(`wrote ${join(OUT, "links.sql")}`);
