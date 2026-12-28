/**
 * T-655 Phase 2, D10/D3: Portable Markdown Format 4. A record's own links go under `parachute.links` as a map from
 * relationship to `"[[file|Title]]"`, `{link, metadata?, scope?}` or a link out `{href, label?, metadata?}`; its body's
 * and fields' links are not written twice. A waiting link comes back waiting. `scope` comes back only into the vault
 * the export came from. Format 3's list of links by id is still read.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { SqliteStore } from "./store.js";
import { exportVaultToDir, importPortableVault, readExportVaultId, SIDECAR_DIR } from "./portable-md.js";
import { addDirectLink, setLinkScopeResolver } from "./wikilinks.js";
import { getNoteTags } from "./notes.js";
import { vaultId, storedVaultId } from "./vault-id.js";

const own = { skillAuthority: "owner" as const };
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "pmd-v4-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Row = { source_id: string; via: string; relationship: string; written: string; state: string; target_id: string | null; scope: string | null; metadata: string };
const byPath = (db: Database, path: string): { id: string } => db.prepare("SELECT id FROM notes WHERE path = ?").get(path) as { id: string };
const rows = (db: Database, source: string): Row[] =>
  db.prepare("SELECT source_id, via, relationship, written, state, target_id, scope, metadata FROM links WHERE source_id = ? ORDER BY via, relationship, written").all(source) as Row[];

async function source() {
  const db = new Database(":memory:");
  const store = new SqliteStore(db);
  await store.upsertTagSchema("project", { fields: { lead: { type: "reference" } } });
  const ada = await store.createNote("# Ada Lovelace\nA person.", { path: "People/Ada", ...own });
  const doc = await store.createNote("About [[People/Ada]].", { path: "Projects/Doc", tags: ["project"], metadata: { lead: "People/Ada" }, ...own });
  addDirectLink(db, doc.id, { target: ada.id, relationship: "credits", metadata: { role: "author" } });
  addDirectLink(db, doc.id, { target: "People/Later", relationship: "cites" }, { visible: () => true, scope: "view:{\"tags\":[\"project\"],\"pin\":null}" });
  addDirectLink(db, doc.id, { href: "https://example.org/data", relationship: "cites", label: "Data", metadata: { year: 2024 } });
  return { db, store, ada, doc };
}

describe("Format 4 export", () => {
  it("writes the record's own links as a map, and nothing for its body's or fields' links", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const md = readFileSync(join(dir, "Projects/Doc.md"), "utf8");
    const block = md.slice(md.indexOf("\n  links:\n"), md.indexOf("\n  path:"));
    expect(block).toBe([
      "",
      "  links:",
      "    cites:",
      "      - href: https://example.org/data",
      "        label: Data",
      "        metadata:",
      "          year: 2024",
      "      - link: '[[People/Later]]'",
      "        scope: view:{\"tags\":[\"project\"],\"pin\":null}",
      "    credits:",
      "      link: '[[People/Ada|Ada Lovelace]]'",
      "      metadata:",
      "        role: author",
    ].join("\n"));
    expect(block).not.toContain("lead");
    expect(block).not.toContain("wikilink");
    expect(readFileSync(join(dir, SIDECAR_DIR, "vault.yaml"), "utf8")).toContain(`vault_id: ${vaultId(store.db)}`);
  });
});

describe("Format 4 import", () => {
  it("into another vault: every link comes back (the waiting one waiting), with no scope", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const copy = new SqliteStore(db);
    const stats = await importPortableVault(copy, { inDir: dir });
    expect(stats.skipped_links).toEqual([]);
    const doc = byPath(db, "Projects/Doc");
    const ada = byPath(db, "People/Ada");
    const got = rows(db, doc.id).map(({ source_id, metadata, ...r }) => ({ ...r, metadata: JSON.parse(metadata) }));
    expect(got).toEqual([
      { via: "body", relationship: "wikilink", written: "People/Ada", state: "bound", target_id: ada.id, scope: null, metadata: {} },
      { via: "direct", relationship: "cites", written: "People/Later", state: "missing", target_id: null, scope: null, metadata: {} },
      { via: "direct", relationship: "cites", written: "https://example.org/data", state: "external", target_id: null, scope: null, metadata: { label: "Data", year: 2024 } },
      { via: "direct", relationship: "credits", written: "People/Ada", state: "bound", target_id: ada.id, scope: null, metadata: { role: "author" } },
      { via: "field", relationship: "lead", written: "People/Ada", state: "bound", target_id: ada.id, scope: null, metadata: {} },
    ]);
    // The waiting link binds when its record arrives.
    const later = await copy.createNote("later", { path: "People/Later", ...own });
    expect(rows(db, doc.id).find((r) => r.relationship === "cites" && r.via === "direct" && r.state !== "external")).toMatchObject({ state: "bound", target_id: later.id });
  });

  it("a file: link out in an export is skipped, not recorded (T-1527)", async () => {
    const { store, db, doc } = await source();
    // An older vault could hold one: written before file: was refused.
    db.prepare(`INSERT INTO links (source_id, via, relationship, written, text_key, state, metadata, created_at)
      VALUES (?, 'direct', 'cites', 'file:///etc/passwd', 'file:///etc/passwd', 'external', '{}', '2026-12-01T00:00:00.000Z')`).run(doc.id);
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const copy = new SqliteStore(new Database(":memory:"));
    const warn = console.warn;
    const warned: string[] = [];
    console.warn = (...a: unknown[]) => void warned.push(a.join(" "));
    try {
      await importPortableVault(copy, { inDir: dir });
    } finally {
      console.warn = warn;
    }
    expect(warned.filter((w) => w.includes("file:"))).toHaveLength(1);
    const written = rows(copy.db, byPath(copy.db, "Projects/Doc").id).map((r) => r.written);
    expect(written).toContain("https://example.org/data");
    expect(written).not.toContain("file:///etc/passwd");
  });

  it("back into the vault it came from (a restore): scope comes back too", async () => {
    const { store, db, doc } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    await importPortableVault(store, { inDir: dir, blowAway: true });
    const waiting = rows(db, doc.id).find((r) => r.written === "People/Later")!;
    expect(waiting.scope).toBe("view:{\"tags\":[\"project\"],\"pin\":null}");
    // A fresh vault restoring the export takes its id, so it keeps the scope as well.
    const fresh = new SqliteStore(new Database(":memory:"));
    await importPortableVault(fresh, { inDir: dir, blowAway: true });
    expect(vaultId(fresh.db)).toBe(vaultId(db));
    const freshDoc = byPath(fresh.db, "Projects/Doc");
    expect(rows(fresh.db, freshDoc.id).find((r) => r.written === "People/Later")!.scope).toBe("view:{\"tags\":[\"project\"],\"pin\":null}");
  });

  it("a restore resolves a narrow key's links in that key's view: a hidden record is never bound (D1)", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const scope = 'view:{"tags":["work"],"pin":null}';
    const work = (id: string) => getNoteTags(db, id).includes("work");
    setLinkScopeResolver(db, (s) => (s === scope ? work : null));
    const mine = await store.createNote("m", { path: "Work/Mine", tags: ["work"], ...own });
    const seen = await store.createNote("s", { path: "Work/Seen", tags: ["work"], ...own });
    const hidden = await store.createNote("h", { path: "Personal/Plan", tags: ["personal"], ...own });
    addDirectLink(db, mine.id, { target: "Personal/Plan", relationship: "follows" }, { visible: work, scope });
    addDirectLink(db, mine.id, { target: "Work/Seen", relationship: "cites" }, { visible: work, scope });
    const before = rows(db, mine.id).map(({ relationship, state, target_id, scope }) => ({ relationship, state, target_id, scope }));
    expect(before).toEqual([
      { relationship: "cites", state: "bound", target_id: seen.id, scope },
      { relationship: "follows", state: "missing", target_id: null, scope },
    ]);
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    await importPortableVault(store, { inDir: dir, blowAway: true });
    const m2 = byPath(db, "Work/Mine");
    const after = rows(db, m2.id).map(({ relationship, state, target_id, scope }) => ({ relationship, state, target_id, scope }));
    expect(after).toEqual([
      { relationship: "cites", state: "bound", target_id: byPath(db, "Work/Seen").id, scope },
      { relationship: "follows", state: "missing", target_id: null, scope },
    ]);
    expect(byPath(db, "Personal/Plan").id).toBe(hidden.id);
    setLinkScopeResolver(db, null);
  });

  it("a restore keeps a narrow key's body and field links in its view too: scope kept, a hidden record never bound", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const scope = 'view:{"tags":["work"],"pin":null}';
    const work = (id: string) => getNoteTags(db, id).includes("work");
    setLinkScopeResolver(db, (s) => (s === scope ? work : null));
    await store.upsertTagSchema("work", { fields: { lead: { type: "reference" } } });
    const seen = await store.createNote("s", { path: "Work/Seen", tags: ["work"], ...own });
    await store.createNote("h", { path: "Personal/Plan", tags: ["personal"], ...own });
    const mine = await store.createNote("[[Personal/Plan]] and [[Work/Seen]]", {
      path: "Work/Mine", tags: ["work"], metadata: { lead: "Personal/Plan" }, linkVisible: work, linkScope: scope, ...own,
    });
    const view = (id: string) => rows(db, id).map(({ via, written, state, target_id, scope }) => ({ via, written, state, target_id, scope }));
    expect(view(mine.id)).toEqual([
      { via: "body", written: "Personal/Plan", state: "missing", target_id: null, scope },
      { via: "body", written: "Work/Seen", state: "bound", target_id: seen.id, scope },
      { via: "field", written: "Personal/Plan", state: "missing", target_id: null, scope },
    ]);
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    await importPortableVault(store, { inDir: dir, blowAway: true });
    expect(view(byPath(db, "Work/Mine").id)).toEqual([
      { via: "body", written: "Personal/Plan", state: "missing", target_id: null, scope },
      { via: "body", written: "Work/Seen", state: "bound", target_id: byPath(db, "Work/Seen").id, scope },
      { via: "field", written: "Personal/Plan", state: "missing", target_id: null, scope },
    ]);
    setLinkScopeResolver(db, null);
  });

  it("restoring a link's view never binds a body link to its own record", async () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    const scope = 'view:{"tags":["work"],"pin":null}';
    const work = (id: string) => getNoteTags(db, id).includes("work");
    setLinkScopeResolver(db, (s) => (s === scope ? work : null));
    await store.createNote("h", { path: "Personal/Mine", tags: ["personal"], ...own });
    // In the key's view [[Mine]] names only the record itself; unscoped it names two.
    await store.createNote("see [[Mine]]", { path: "Work/Mine", tags: ["work"], ...own });
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const file = join(dir, "Work/Mine.md");
    const md = readFileSync(file, "utf8");
    writeFileSync(file, md.replace("\nparachute:\n", `\nparachute:\n  link_scopes:\n    - via: body\n      relationship: wikilink\n      words: Mine\n      scope: '${scope}'\n`));
    await importPortableVault(store, { inDir: dir, blowAway: true });
    const mine = byPath(db, "Work/Mine");
    expect(rows(db, mine.id).filter((r) => r.target_id === mine.id)).toEqual([]);
    setLinkScopeResolver(db, null);
  });

  it("a restore into a fresh vault takes the export's id even after a dry run (which makes no id)", async () => {
    const { store } = await source();
    const exported = vaultId(store.db);
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const fresh = new SqliteStore(db);
    await importPortableVault(fresh, { inDir: dir, blowAway: true, dryRun: true });
    expect(storedVaultId(db)).toBeNull();
    await importPortableVault(fresh, { inDir: dir, blowAway: true });
    expect(vaultId(db)).toBe(exported);
    const doc = byPath(db, "Projects/Doc");
    expect(rows(db, doc.id).find((r) => r.written === "People/Later")!.scope).not.toBeNull();
  });

  it("an export of an empty vault makes no id, so a restore into it still takes the backup's", async () => {
    const { store } = await source();
    const exported = vaultId(store.db);
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const empty = new SqliteStore(db);
    const emptyOut = mkdtempSync(join(tmpdir(), "pmd-v4-empty-"));
    await exportVaultToDir(empty, { outDir: emptyOut, exportedAt: "2026-12-10T00:00:00.000Z" });
    rmSync(emptyOut, { recursive: true, force: true });
    expect(storedVaultId(db)).toBeNull();
    await importPortableVault(empty, { inDir: dir, blowAway: true });
    expect(vaultId(db)).toBe(exported);
  });

  it("a vault whose records were all deleted exports with its id: it has been used", async () => {
    const db = new Database(":memory:");
    const once = new SqliteStore(db);
    const gone = await once.createNote("brief", { path: "Brief", ...own });
    await once.deleteNote(gone.id, own);
    const out = mkdtempSync(join(tmpdir(), "pmd-v4-used-"));
    await exportVaultToDir(once, { outDir: out, exportedAt: "2026-12-10T00:00:00.000Z" });
    const yaml = readFileSync(join(out, ".parachute", "vault.yaml"), "utf8");
    rmSync(out, { recursive: true, force: true });
    expect(storedVaultId(db)).not.toBeNull();
    expect(yaml).toContain(`vault_id: ${storedVaultId(db)}`);
  });

  it("a vault whose records were all deleted isn't fresh: its history keeps its id", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const other = new SqliteStore(db);
    const gone = await other.createNote("mine", { path: "Mine", ...own });
    const ownId = vaultId(db);
    await other.deleteNote(gone.id, own);
    await importPortableVault(other, { inDir: dir, blowAway: true });
    expect(vaultId(db)).toBe(ownId);
  });

  it("a vault whose id went out in an export keeps it, even with its records and their history gone", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const other = new SqliteStore(db);
    const gone = await other.createNote("mine", { path: "Mine", ...own });
    const otherOut = mkdtempSync(join(tmpdir(), "pmd-v4-other-"));
    await exportVaultToDir(other, { outDir: otherOut, exportedAt: "2026-12-10T00:00:00.000Z" });
    rmSync(otherOut, { recursive: true, force: true });
    const ownId = vaultId(db);
    await other.deleteNote(gone.id, own);
    db.exec("DELETE FROM note_versions"); // history swept
    await importPortableVault(other, { inDir: dir, blowAway: true });
    expect(vaultId(db)).toBe(ownId);
  });

  it("a blow-away import over another vault in use keeps that vault's id, so the export's scopes don't come along", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const other = new SqliteStore(db);
    await other.createNote("mine", { path: "Mine", ...own });
    const ownId = vaultId(db);
    await importPortableVault(other, { inDir: dir, blowAway: true });
    expect(vaultId(db)).toBe(ownId);
    const doc = byPath(db, "Projects/Doc");
    expect(rows(db, doc.id).find((r) => r.written === "People/Later")!.scope).toBeNull();
  });

  it("reads a hand-written map: a bare [[file]], a list, and an unreadable value left out", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const file = join(dir, "Projects/Doc.md");
    const md = readFileSync(file, "utf8");
    const start = md.indexOf("\n  links:\n");
    const end = md.indexOf("\n  path:");
    writeFileSync(file, md.slice(0, start) + "\n  links:\n    mentions:\n      - '[[People/Ada]]'\n      - 7\n    follows: '[[Nowhere|Somewhere]]'" + md.slice(end));
    const db = new Database(":memory:");
    const copy = new SqliteStore(db);
    await importPortableVault(copy, { inDir: dir });
    const doc = byPath(db, "Projects/Doc");
    const ada = byPath(db, "People/Ada");
    const direct = rows(db, doc.id).filter((r) => r.via === "direct").map((r) => [r.relationship, r.written, r.state, r.target_id]);
    expect(direct).toEqual([["follows", "Nowhere", "missing", null], ["mentions", "People/Ada", "bound", ada.id]]);
  });

  it("still reads a Format 3 export's list of links by id", async () => {
    const { store, ada, doc } = await source();
    await exportVaultToDir(store, { outDir: dir, format: 3, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const copy = new SqliteStore(db);
    const stats = await importPortableVault(copy, { inDir: dir });
    expect(stats.links_restored).toBeGreaterThan(0);
    expect(rows(db, doc.id).some((r) => r.relationship === "credits" && r.target_id === ada.id && JSON.parse(r.metadata).role === "author")).toBe(true);
  });
});

// R4-P0-03: a link's title is its record's first line, and a first line can hold `]` (a wikilink, a markdown link, a
// task box). The importer read `[[file|Title]]` only when the title held no `]`, so such a link came back as a waiting
// link to the whole string: its record lost. The importer now reads any title up to the closing `]]`; the exporter
// writes a title with no brackets, so an importer from before the fix reads a new export right too.
describe("a link to a record whose first line holds brackets or a bar (R4-P0-03)", () => {
  const FIRST_LINES: Record<string, string> = {
    "Sites/South": "South field. Next to [[Sites/North]].",
    "Sites/Docs": "[md](https://example.com) notes",
    "Sites/Todo": "- [ ] todo",
    "Sites/Bar": "a | b",
  };
  async function bracketSource() {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    await store.createNote("North field.", { path: "Sites/North", ...own });
    const ids: Record<string, string> = {};
    for (const [path, first] of Object.entries(FIRST_LINES)) ids[path] = (await store.createNote(`${first}\nMore.`, { path, ...own })).id;
    const plan = await store.createNote("A plan.", { path: "Plans/Field", ...own });
    for (const [i, path] of Object.keys(FIRST_LINES).entries()) {
      addDirectLink(db, plan.id, { target: ids[path]!, relationship: "covers", metadata: { order: i, note: `n${i}` } });
      addDirectLink(db, plan.id, { target: ids[path]!, relationship: `plain-${i}` });
    }
    return { db, store, plan };
  }
  const direct = (db: Database, path: string) =>
    rows(db, byPath(db, path).id).filter((r) => r.via === "direct")
      .map((r) => ({ relationship: r.relationship, state: r.state, target: r.target_id ? (db.prepare("SELECT path FROM notes WHERE id = ?").get(r.target_id) as { path: string }).path : r.written, metadata: JSON.parse(r.metadata) }))
      .sort((a, b) => a.relationship.localeCompare(b.relationship) || a.target.localeCompare(b.target));

  it("export → import gives back every link bound to its record, with its fields", async () => {
    const { db: before, store } = await bracketSource();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const db = new Database(":memory:");
    const stats = await importPortableVault(new SqliteStore(db), { inDir: dir });
    expect(stats.skipped_links).toEqual([]);
    const got = direct(db, "Plans/Field");
    expect(got).toHaveLength(8);
    expect(got.every((l) => l.state === "bound")).toBe(true);
    expect(got).toEqual(direct(before, "Plans/Field"));
  });

  it("the export writes each title without brackets, readable by an importer from before the fix", async () => {
    const { store } = await bracketSource();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const md = readFileSync(join(dir, "Plans/Field.md"), "utf8");
    const words = [...md.matchAll(/'(\[\[.*?\]\])'/g)].map((m) => m[1]!.replaceAll("''", "'"));
    expect(words.length).toBeGreaterThanOrEqual(8);
    for (const w of words) expect(w).toMatch(/^\[\[([^\]|]+)(?:\|([^\]]*))?\]\]$/); // the old importer's pattern
    expect(md).toContain("[[Sites/South|South field. Next to Sites/North.]]");
    expect(md).toContain("[[Sites/Todo|- todo]]");
    expect(md).toContain("[[Sites/Bar|a | b]]");
  });

  it("an export already on disk, its titles written with brackets, restores every link to its record", async () => {
    const { db: before, store } = await bracketSource();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const file = join(dir, "Plans/Field.md");
    let md = readFileSync(file, "utf8");
    // Put back exactly what the exporter wrote before the fix: the first line as it stands.
    for (const [path, first] of Object.entries(FIRST_LINES)) {
      md = md.replace(/\[\[([^|\]]+)\|[^']*\]\]/g, (all, p: string) => (p === path ? `[[${p}|${first.replaceAll("'", "''")}]]` : all));
    }
    expect(md).toContain("'[[Sites/South|South field. Next to [[Sites/North]].]]'");
    expect(md).toContain("'[[Sites/Todo|- [ ] todo]]'");
    writeFileSync(file, md);
    const db = new Database(":memory:");
    await importPortableVault(new SqliteStore(db), { inDir: dir });
    const got = direct(db, "Plans/Field");
    expect(got.every((l) => l.state === "bound")).toBe(true);
    expect(got).toEqual(direct(before, "Plans/Field"));
  });
});

describe("readExportVaultId", () => {
  const id = "11111111-2222-4333-8444-555555555555";
  it("reads a vault id of the shape a vault makes (a UUID), and nothing else", () => {
    expect(readExportVaultId(`export_format_version: 4\nvault_id: ${id}\n`)).toBe(id);
    expect(readExportVaultId(`export_format_version: 4\nvault_id: ${id.toUpperCase()}`)).toBe(id.toUpperCase());
    expect(readExportVaultId("export_format_version: 3\n")).toBeNull();
    for (const bad of ["''", "42", "1234-5678", "../../etc/passwd", `"${id}' OR 1=1"`, `"${id}\\n"`, `"x${id}"`, `[${id}]`]) {
      expect(readExportVaultId(`export_format_version: 4\nvault_id: ${bad}\n`), bad).toBeNull();
    }
  });

  it("an export whose vault_id isn't one a vault makes restores without taking it, and keeps no link scope", async () => {
    const { store } = await source();
    await exportVaultToDir(store, { outDir: dir, exportedAt: "2026-12-10T00:00:00.000Z" });
    const yamlPath = join(dir, SIDECAR_DIR, "vault.yaml");
    const yaml = readFileSync(yamlPath, "utf8");
    expect(yaml).toMatch(/vault_id: [0-9a-f-]{36}/);
    writeFileSync(yamlPath, yaml.replace(/vault_id: .*/, 'vault_id: "../not-a-vault-id"'));
    const fresh = new SqliteStore(new Database(":memory:"));
    await importPortableVault(fresh, { inDir: dir, blowAway: true });
    expect(storedVaultId(fresh.db)).toBeNull();
    const freshDoc = byPath(fresh.db, "Projects/Doc");
    expect(rows(fresh.db, freshDoc.id).find((r) => r.written === "People/Later")!.scope).toBeNull();
  });
});
