/**
 * Format 3 (schema 34, the default export): `types:` and `tags:` kept apart, fields flat, the record's own keys under
 * `parachute:`. A round trip must give back every value exactly, including the shapes format 1 corrupts: a list
 * inside a list (a signed Nostr event's `tags: [["d", …]]`) and a field named like a reserved key. Made-up data.
 */
import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";

import { SqliteStore } from "./store.js";
import { exportVaultToDir, importPortableVault, SIDECAR_DIR } from "./portable-md.js";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "portable-v3-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A made-up signed Nostr event's fields, plus shapes format 1 can't carry. */
const FIELDS = {
  id: "5c83da77af1dec6d7289834998ad7aafbd9e2191396d75ec3cc27f5a77226f36",
  pubkey: "f7234bd4c1394dda46d09f35bd384dd30cc552ad5541990f98844fb06676e9ca",
  kind: 30023,
  tags: [["d", "x"], ["p", "f7234bd4c1394dda46d09f35bd384dd30cc552ad5541990f98844fb06676e9ca", "wss://relay.example.org"]],
  content: "a: line\nand another",
  sig: "a".repeat(128),
  types: "a field a person named types",
  parachute: { mine: true },
  nested: { place: { name: "Lighthouse", at: [1.5, -2] } },
  beats: [
    { what: "The storm comes in", where: "[[Places/Lighthouse]]" },
    { what: "Dawn", also: [{ deep: ["x", "y:z"] }] },
  ],
  empty_items: [{}],
};

/** Object keys sorted: the export writes fields in name order, so key order is not a value. */
function canon(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canon);
  if (v && typeof v === "object") {
    return Object.fromEntries(Object.keys(v).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])]));
  }
  return v;
}

async function digest(store: SqliteStore, id: string) {
  const n = (await store.getNote(id))!;
  return JSON.stringify(canon({ types: n.types, tags: n.tags, metadata: n.metadata, content: n.content, path: n.path ?? null }));
}

describe("format 3 round trip", () => {
  it("keeps types apart from tags and every field value exact, in a markdown file and in a sidecar", async () => {
    const source = new SqliteStore(new Database(":memory:"));
    await source.upsertTagRecord("event", { kind: "type" });
    const md = await source.createNote("The storm came in sideways.\n", {
      path: "Scenes/storm", types: ["event"], tags: ["pinned"], metadata: FIELDS, created_at: "2026-12-01T10:00:00.000Z",
    });
    const csv = await source.createNote("a,b\n1,2\n", {
      path: "Data/table", extension: "csv", types: ["event"], tags: ["pinned"], metadata: FIELDS, created_at: "2026-12-01T11:00:00.000Z",
    });
    expect(md.types).toEqual(["event"]);

    await exportVaultToDir(source, { outDir: dir, format: 3, exportedAt: "2026-12-09T00:00:00.000Z" });
    expect(readFileSync(join(dir, SIDECAR_DIR, "vault.yaml"), "utf8")).toContain("export_format_version: 3\n");
    const file = readFileSync(join(dir, "Scenes/storm.md"), "utf8");
    // `types:` and `tags:` apart; the person's `tags`, `types` and `parachute` fields escaped with `_`.
    expect(file.startsWith("---\ntypes:\n  - event\ntags:\n  - pinned\n")).toBe(true);
    expect(file).toContain("\n_tags:\n");
    expect(file).toContain("\n_types: a field a person named types\n");
    expect(file).toContain("\n_parachute:\n");
    expect(readFileSync(join(dir, SIDECAR_DIR, "notes-meta", `${csv.id}.yaml`), "utf8").startsWith("types:\n  - event\ntags:\n  - pinned\n")).toBe(true);
    // A user type is defined under types/, and a plain tag is not a type.
    expect(readFileSync(join(dir, SIDECAR_DIR, "types", "event.yaml"), "utf8")).toBe("name: event\n");

    const target = new SqliteStore(new Database(":memory:"));
    await importPortableVault(target, { inDir: dir, blowAway: true });
    for (const id of [md.id, csv.id]) {
      expect(await digest(target, id)).toBe(await digest(source, id));
      const back = (await target.getNote(id))!;
      expect(back.types).toEqual(["event"]);
      expect(back.metadata).toEqual(FIELDS);
      expect((back.metadata as typeof FIELDS).tags).toEqual(FIELDS.tags);
    }
    expect((await target.listTagRecords()).map((t) => t.tag)).toContain("event");
    expect((await target.listTagRecords()).map((t) => t.tag)).not.toContain("pinned");

    // A merge import over the same records (the update path) keeps them the same.
    await importPortableVault(target, { inDir: dir });
    for (const id of [md.id, csv.id]) expect(await digest(target, id)).toBe(await digest(source, id));

    // A merge import into a vault where the type's name is still a plain tag: the file says it is a type.
    const other = new SqliteStore(new Database(":memory:"));
    await other.createNote("x\n", { path: "elsewhere", tags: ["event"] });
    await importPortableVault(other, { inDir: dir });
    expect(await digest(other, md.id)).toBe(await digest(source, md.id));
    expect((await other.getNoteByPath("elsewhere"))!.types).toEqual(["event"]);

    // And it stays put: the import exports to the same bytes.
    const again = join(dir, "again");
    await exportVaultToDir(target, { outDir: again, exportedAt: "2026-12-09T00:00:00.000Z" });
    expect(readFileSync(join(again, "Scenes/storm.md"), "utf8")).toBe(file);
  });
});
