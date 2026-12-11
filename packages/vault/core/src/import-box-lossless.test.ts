/**
 * T-700 F5: an import loses nothing without saying so, and a pre-schema-34 export's skills arrive as skills.
 *
 * Before: `import <dir>` (a merge, the default) skipped every shell record (settings, applet settings, pointers,
 * receipts) and every held record (a person's own data set aside until repaired), even into an empty vault, and the
 * CLI said nothing about them. A format 1/2 export (what a Cloud vault before schema 34 wrote) kept its skills as a
 * plain `skill` type, so on a box they were no longer skills: the in-place upgrade (migrateToV34) converts them, the
 * import did not.
 *
 * RED without the fix: restore the old skip in importVaultReplay (`if (!opts.blowAway && !opts.includeShell &&
 * builtinDefs.some((d) => d.cls === "shell")) continue;`) and the first test loses five records; drop
 * `migrateSkills: true, skillSubtypes` from the format 1/2 reshape and its skill assertions fail.
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SqliteStore } from "./store.ts";
import { initSchema } from "./schema.ts";
import { importPortableVault } from "./portable-md.ts";
import { hasSkillType, isSkillTags, skillTypeNames } from "./skills.ts";

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "t700-f5-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function write(rel: string, text: string): void {
  mkdirSync(dirname(join(dir, rel)), { recursive: true });
  writeFileSync(join(dir, rel), text);
}

const ids = {
  settings: "01JF5SETT1NGS000000000000A",
  appletSettings: "01JF5APPSETT1NGS0000000000",
  pointer: "01JF5P01NTER0000000000000A",
  receipt: "01JF5RECE1PT0000000000000A",
  held: "01JF5HE1D00000000000000000",
  skill: "01JF5SK1110000000000000000",
  subSkill: "01JF5SK1115VB000000000000A",
  plain: "01JF5P1A1N0000000000000000",
};

/** A format 1 export as a vault before schema 34 (Cloud's, say) wrote it. Made-up data. */
function writeLegacyExport(): void {
  write(".parachute/vault.yaml", "export_format_version: 1\nexported_at: 2026-11-01T00:00:00.000Z\n");
  write(".parachute/schemas/skill.yaml", "name: skill\nfields:\n  description:\n    type: string\n");
  write(".parachute/schemas/brand-voice.yaml", "name: brand-voice\nparent_names:\n  - skill\n");
  const note = (rel: string, id: string, path: string, tags: string[], metadata: string | null, body: string) =>
    write(
      rel,
      `---\nid: ${id}\npath: ${path}\n${tags.length ? `tags:\n${tags.map((t) => `  - ${t}\n`).join("")}` : ""}` +
        `${metadata ? `metadata:\n${metadata}` : ""}created_at: 2026-10-01T10:00:00.000Z\nupdated_at: 2026-10-02T10:00:00.000Z\n---\n${body}\n`,
    );
  note("Parachute/Settings.md", ids.settings, "Parachute/Settings", ["parachute-settings"], "  parachute:\n    theme: dusk\n", "");
  note("Parachute/Settings/Tasks.md", ids.appletSettings, "Parachute/Settings/Tasks", [], "  sort: due\n", "");
  note("Pointers/garden.md", ids.pointer, "Pointers/garden", ["parachute-pointer"], "  pointer:\n    hub: https://hub.example\n    vault: shared\n    kind: applet\n    name: Garden\n", "");
  note("Receipts/starter.md", ids.receipt, "Receipts/starter", ["parachute-receipt"], "  receipt:\n    contract: 1\n    slug: starter\n", "");
  note("Held/old-settings.md", ids.held, "Held/old-settings", ["parachute/held"], "  was: parachute/settings\n  why: made up, hand-edited\n  theme: 42\n", "kept whole");
  note("Skills/brand.md", ids.skill, "Skills/brand", ["skill"], "  description: Write in the house voice\n", "Use short sentences.");
  note("Skills/brand-voice/email.md", ids.subSkill, "Skills/brand-voice/email", ["brand-voice"], "  description: Emails in the house voice\n", "Sign off plainly.");
  note("Notes/plain.md", ids.plain, "Notes/plain", ["errand"], null, "A made-up errand.");
}

function freshStore(): SqliteStore {
  const db = new Database(":memory:");
  initSchema(db);
  return new SqliteStore(db);
}

describe("import into an empty vault keeps everything (merge, the default)", () => {
  it("settings, applet settings, pointers, receipts and held records arrive, and legacy skills are skills", async () => {
    writeLegacyExport();
    const store = freshStore();
    const stats = await importPortableVault(store, { inDir: dir });
    expect(stats.skipped_builtins).toEqual([]);
    expect(stats.held_records).toEqual([]);
    expect(stats.notes_created).toBe(Object.keys(ids).length);

    const typesOf = async (id: string) => (await store.getNote(id))?.types ?? null;
    expect(await typesOf(ids.settings)).toEqual(["parachute/settings"]);
    expect(((await store.getNote(ids.settings))!.metadata as any).theme).toBe("dusk");
    expect(await typesOf(ids.appletSettings)).toEqual(["parachute/applet-settings"]);
    expect(((await store.getNote(ids.appletSettings))!.metadata as any)).toMatchObject({ applet: "Tasks", sort: "due" });
    expect(await typesOf(ids.pointer)).toEqual(["parachute/pointer"]);
    expect(await typesOf(ids.receipt)).toEqual(["parachute/receipt"]);
    expect(await typesOf(ids.held)).toEqual(["parachute/held"]);
    expect(((await store.getNote(ids.held))!.metadata as any)).toMatchObject({ was: "parachute/settings", theme: 42 });

    // Skills: `skill` became parachute/skill; a type under it keeps its name, loses `skill` as a parent, and its
    // records are parachute/skill too (as migrateToV34 does in place).
    const skill = (await store.getNote(ids.skill))!;
    expect(skill.types).toEqual(["parachute/skill"]);
    expect(hasSkillType(skill.types)).toBe(true);
    expect((skill.metadata as any).description).toBe("Write in the house voice");
    const sub = (await store.getNote(ids.subSkill))!;
    expect(sub.types).toContain("parachute/skill");
    expect(sub.types).toContain("brand-voice");
    expect(isSkillTags(sub.types, skillTypeNames(store.db))).toBe(true);
    expect((await store.getTagRecord("brand-voice"))?.parent_names ?? []).toEqual([]);
    expect(await store.getTagRecord("skill")).toBeNull();
    const listed = await store.queryNotes({ types: ["parachute/skill"], includeHidden: true });
    expect(listed.map((n) => n.id).sort()).toEqual([ids.skill, ids.subSkill].sort());

    expect((await store.getNote(ids.plain))!.tags).toEqual(["errand"]);
  });
});

describe("merge into a vault that has records", () => {
  it("keeps held records, imports shell records the vault has none of, and reports each one it kept its own of", async () => {
    writeLegacyExport();
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    await store.createNote("", { path: "Parachute/Settings", types: ["parachute/settings"], metadata: { theme: "noon" }, skillAuthority: "caller-may", standing });
    await store.createNote("A made-up receipt of the vault's own.", { id: ids.receipt, path: "Receipts/starter", types: ["parachute/receipt"], metadata: { contract: 1, slug: "own" }, skillAuthority: "caller-may", standing } as any);

    const stats = await importPortableVault(store, { inDir: dir });

    // Held: always imported.
    expect((await store.getNote(ids.held))?.types).toEqual(["parachute/held"]);
    // No clash: imported.
    expect((await store.getNote(ids.pointer))?.types).toEqual(["parachute/pointer"]);
    expect((await store.getNote(ids.appletSettings))?.types).toEqual(["parachute/applet-settings"]);
    // Clashes: the vault keeps its own, and each skipped record is named with its path, kind and reason.
    const settings = await store.queryNotes({ types: ["parachute/settings"], includeHidden: true });
    expect(settings.map((n) => (n.metadata as any).theme)).toEqual(["noon"]);
    expect(((await store.getNote(ids.receipt))!.metadata as any).slug).toBe("own");
    const skipped = (stats.skipped_builtins ?? []).map(({ path, kind, reason }) => ({ path, kind, keeps: reason.includes("keeps the vault's own") }));
    expect(skipped.sort((a, b) => a.path!.localeCompare(b.path!))).toEqual([
      { path: "Parachute/Settings", kind: "parachute/settings", keeps: true },
      { path: "Receipts/starter", kind: "parachute/receipt", keeps: true },
    ]);
    // Nothing else went missing: every other record of the export is in the vault.
    for (const id of [ids.held, ids.pointer, ids.appletSettings, ids.skill, ids.subSkill, ids.plain]) expect(await store.getNote(id)).not.toBeNull();
  });

  it("a record the vault kept its own of takes nothing along: its links don't land, and the import finishes", async () => {
    writeLegacyExport();
    // The export's settings (another id than the vault's) links to a note of the export.
    write(
      "Parachute/Settings.md",
      `---\nid: ${ids.settings}\npath: Parachute/Settings\ntags:\n  - parachute-settings\nmetadata:\n  parachute:\n    theme: dusk\nlinks:\n  - target: ${ids.plain}\n    relationship: cites\n---\n`,
    );
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    await store.createNote("", { path: "Settings home", types: ["parachute/settings"], metadata: { theme: "noon" }, skillAuthority: "caller-may", standing });
    const stats = await importPortableVault(store, { inDir: dir });
    expect(stats.skipped_builtins?.map((b) => b.kind)).toEqual(["parachute/settings"]);
    expect(stats.skipped_builtins?.[0]!.reason).toContain("has its own parachute/settings");
    expect(await store.getNote(ids.settings)).toBeNull();
    expect((store.db.prepare("SELECT COUNT(*) AS n FROM links WHERE source_id = ?").get(ids.settings) as { n: number }).n).toBe(0);
    expect(await store.getNote(ids.plain)).not.toBeNull();
  });

  it("a path clash is judged on the normalized path, in any case (every path lookup folds case)", async () => {
    writeLegacyExport();
    // The export's applet settings, written with a leading slash, at the path the vault's own record holds.
    write("Parachute/Settings/Tasks.md", `---\nid: ${ids.appletSettings}\npath: /Parachute/Settings/Tasks\nmetadata:\n  sort: due\n---\n`);
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    await store.createNote("", { path: "Parachute/Settings/Tasks", types: ["parachute/applet-settings"], metadata: { applet: "Tasks" }, skillAuthority: "caller-may", standing });
    // A pointer at a path that differs from a vault record's only in case: a second record there would make every
    // case-folding path lookup ambiguous, so the vault keeps its own.
    await store.createNote("", { path: "pointers/garden", types: ["parachute/pointer"], metadata: {}, skillAuthority: "caller-may", standing });
    const stats = await importPortableVault(store, { inDir: dir });
    expect(stats.skipped_builtins?.map((b) => b.path).sort()).toEqual(["/Parachute/Settings/Tasks", "Pointers/garden"]);
    expect(await store.getNote(ids.appletSettings)).toBeNull();
    expect(await store.getNote(ids.pointer)).toBeNull();
  });

  it("at a path another record of the same export took: a shell record is left out and listed (dry run too), a held one moves aside", async () => {
    writeLegacyExport();
    // Plain notes of the export at the applet settings' and the held record's paths, read first (file order).
    write("Held/A-note.md", `---\nid: 01JF5TW1N00000000000000001\npath: Held/old-settings\n---\nmade up\n`);
    write("Parachute/Settings/A-note.md", `---\nid: 01JF5TW1N00000000000000000\npath: Parachute/Settings/Tasks\n---\nmade up\n`);
    const store = freshStore();
    await store.createNote("A made-up note of the vault's own.", { path: "Own/note" });
    const dry = await importPortableVault(store, { inDir: dir, dryRun: true });
    const real = await importPortableVault(store, { inDir: dir });
    for (const stats of [dry, real]) {
      expect(stats.skipped_builtins?.map((b) => [b.kind, b.path, b.reason.includes("another record of this export")])).toEqual([
        ["parachute/applet-settings", "Parachute/Settings/Tasks", true],
      ]);
    }
    // The held record is kept, at a free path beside the one it had, and the summary says where.
    expect((await store.getNote(ids.held))?.path).toBe(`Held/old-settings (held ${ids.held})`);
    expect(real.held_records).toEqual([expect.objectContaining({ id: ids.held, path: `Held/old-settings (held ${ids.held})` })]);
    for (const id of ["01JF5TW1N00000000000000000", "01JF5TW1N00000000000000001", ids.plain, ids.skill]) expect(await store.getNote(id)).not.toBeNull();
  });

  it("into an empty vault or with includeShell, a shell record at a path the export took is listed too, never aborting", async () => {
    writeLegacyExport();
    write("Parachute/Settings/A-note.md", `---\nid: 01JF5TW1N00000000000000000\npath: Parachute/Settings/Tasks\n---\nmade up\n`);
    for (const opts of [{}, { includeShell: true }]) {
      const store = freshStore();
      if ("includeShell" in opts) await store.createNote("A made-up note of the vault's own.", { path: "Own/note" });
      const stats = await importPortableVault(store, { inDir: dir, ...opts });
      expect(stats.skipped_builtins?.map((b) => [b.kind, b.path])).toEqual([["parachute/applet-settings", "Parachute/Settings/Tasks"]]);
      expect(await store.getNote(ids.appletSettings)).toBeNull();
      for (const id of ["01JF5TW1N00000000000000000", ids.settings, ids.held, ids.plain]) expect(await store.getNote(id)).not.toBeNull();
    }
  });

  it("a held copy of a record the vault holds live under the same id leaves the live one alone (dry run lists it too)", async () => {
    writeLegacyExport();
    // The export's held record carries the id of the vault's working settings (held then, repaired since).
    write("Held/old-settings.md", `---\nid: ${ids.settings}\npath: Held/old-settings\ntags:\n  - parachute/held\nmetadata:\n  was: parachute/settings\n  why: made up\n  theme: 42\n---\nkept whole\n`);
    rmSync(join(dir, "Parachute/Settings.md"));
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    await store.createNote("", { id: ids.settings, path: "Parachute/Settings", types: ["parachute/settings"], metadata: { theme: "noon" }, skillAuthority: "caller-may", standing } as any);
    const dry = await importPortableVault(store, { inDir: dir, dryRun: true });
    const real = await importPortableVault(store, { inDir: dir });
    for (const stats of [dry, real]) {
      expect(stats.skipped_builtins?.map((b) => [b.id, b.kind, b.reason.includes("live under the same id")])).toEqual([[ids.settings, "parachute/held", true]]);
    }
    const live = await store.getNote(ids.settings);
    expect(live?.types).toEqual(["parachute/settings"]);
    expect((live!.metadata as any).theme).toBe("noon");
  });

  it("a repaired record replaces the vault's held copy of it, and an import-held copy of a live record isn't counted as held", async () => {
    writeLegacyExport();
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    // The vault holds its settings as held (set aside earlier); the export has them repaired, under the same id.
    await store.createNote("", { id: ids.settings, path: "Parachute/Settings", types: ["parachute/held"], metadata: { was: "parachute/settings", why: "made up" }, skillAuthority: "caller-may", standing } as any);
    // The vault's pointer is live; the export's copy of it has a bad field, so the import would hold it.
    await store.createNote("", { id: ids.pointer, path: "Pointers/garden", types: ["parachute/pointer"], metadata: { hub: "https://hub.example", vault: "own", kind: "applet", name: "Own" }, skillAuthority: "caller-may", standing } as any);
    write("Pointers/garden.md", `---\nid: ${ids.pointer}\npath: Pointers/garden\ntags:\n  - parachute-pointer\nmetadata:\n  pointer:\n    hub: 42\n---\n`);
    const stats = await importPortableVault(store, { inDir: dir });
    const settings = await store.getNote(ids.settings);
    expect(settings?.types).toEqual(["parachute/settings"]);
    expect((settings!.metadata as any).theme).toBe("dusk");
    expect(((await store.getNote(ids.pointer))!.metadata as any).vault).toBe("own");
    expect(stats.held_records?.map((h) => h.id)).toEqual([]);
    expect((await store.getNote(ids.held))?.types).toEqual(["parachute/held"]);
    expect(stats.skipped_builtins?.map((b) => [b.id, b.kind])).toEqual([[ids.pointer, "parachute/held"]]);
    expect(stats.skipped_builtins?.[0]!.reason).toContain("held on import (");
  });

  it("a repaired record with no metadata block takes none of the held copy's fields", async () => {
    write(".parachute/vault.yaml", "export_format_version: 1\n");
    write("Pointers/garden.md", `---\nid: ${ids.pointer}\npath: Pointers/garden\ntags:\n  - parachute-pointer\n---\n`);
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    await store.createNote("", { id: ids.pointer, path: "Pointers/garden", types: ["parachute/held"], metadata: { was: "parachute/pointer", why: "made up", hub: 42 }, skillAuthority: "caller-may", standing } as any);
    const stats = await importPortableVault(store, { inDir: dir });
    const rec = await store.getNote(ids.pointer);
    expect(rec?.types).toEqual(["parachute/pointer"]);
    expect(rec?.metadata ?? {}).not.toHaveProperty("was");
    expect(stats.held_records).toEqual([]);
  });

  it("blow-away: a shell record at a path a plain note of the export took is left out, the rest restored", async () => {
    writeLegacyExport();
    write("Parachute/Settings/A-note.md", `---\nid: 01JF5TW1N00000000000000000\npath: Parachute/Settings/Tasks\n---\nmade up\n`);
    const store = freshStore();
    await store.createNote("A made-up note of the vault's own.", { path: "Own/note" });
    const stats = await importPortableVault(store, { inDir: dir, blowAway: true });
    expect(stats.skipped_builtins?.map((b) => [b.kind, b.path])).toEqual([["parachute/applet-settings", "Parachute/Settings/Tasks"]]);
    for (const id of ["01JF5TW1N00000000000000000", ids.settings, ids.held, ids.plain]) expect(await store.getNote(id)).not.toBeNull();
  });

  it("a held record at a path the vault's own record holds is kept beside it", async () => {
    writeLegacyExport();
    const store = freshStore();
    await store.createNote("The vault's own made-up note.", { path: "Held/old-settings" });
    const stats = await importPortableVault(store, { inDir: dir });
    expect((await store.getNote(ids.held))?.path).toBe(`Held/old-settings (held ${ids.held})`);
    expect(stats.held_records?.map((h) => h.id)).toEqual([ids.held]);
  });

  it("a held record whose aside path is taken too lands with no path, still kept", async () => {
    writeLegacyExport();
    const store = freshStore();
    await store.createNote("The vault's own made-up note.", { path: "Held/old-settings" });
    await store.createNote("Another made-up note.", { path: `Held/old-settings (held ${ids.held})` });
    const stats = await importPortableVault(store, { inDir: dir });
    const held = await store.getNote(ids.held);
    expect(held?.types).toEqual(["parachute/held"]);
    expect(held?.path ?? null).toBeNull();
    expect(stats.held_records?.[0]?.why).toContain("with no path");
    // The record itself says where it was.
    expect((held!.metadata as any).why).toContain('its path "Held/old-settings" was taken');
  });

  it("blow-away: a held record at a path another record of the export took moves aside too", async () => {
    writeLegacyExport();
    write("Held/A-note.md", `---\nid: 01JF5TW1N00000000000000001\npath: Held/old-settings\n---\nmade up\n`);
    const store = freshStore();
    const stats = await importPortableVault(store, { inDir: dir, blowAway: true });
    expect((await store.getNote(ids.held))?.path).toBe(`Held/old-settings (held ${ids.held})`);
    expect(stats.held_records?.map((h) => h.id)).toEqual([ids.held]);
  });

  it("an export with case-twin paths (a vault may hold both) brings both back on a merge", async () => {
    writeLegacyExport();
    write("Parachute/Settings/A-twin.md", `---\nid: 01JF5TW1N00000000000000002\npath: parachute/settings/tasks\n---\nmade up\n`);
    const store = freshStore();
    await store.createNote("A made-up note of the vault's own.", { path: "Own/note" });
    const stats = await importPortableVault(store, { inDir: dir });
    expect(stats.skipped_builtins).toEqual([]);
    expect((await store.getNote(ids.appletSettings))?.path).toBe("Parachute/Settings/Tasks");
    expect(await store.getNote("01JF5TW1N00000000000000002")).not.toBeNull();
  });

  it("a dry run lists what the real run will leave out", async () => {
    writeLegacyExport();
    const store = freshStore();
    await importPortableVault(store, { inDir: dir });
    const dry = await importPortableVault(store, { inDir: dir, dryRun: true });
    const real = await importPortableVault(store, { inDir: dir });
    expect(dry.skipped_builtins?.map((b) => b.path).sort()).toEqual(real.skipped_builtins!.map((b) => b.path).sort());
    expect(dry.skipped_builtins?.length).toBe(4);
  });

  it("two settings records in one export into a vault with other records: neither is dropped as the vault's own", async () => {
    writeLegacyExport();
    write("Parachute/Settings2.md", `---\nid: 01JF5SETT1NGS0000000000002\npath: Parachute/Settings2\ntags:\n  - parachute-settings\nmetadata:\n  parachute:\n    theme: dawn\n---\n`);
    const store = freshStore();
    await store.createNote("A made-up note of the vault's own.", { path: "Own/note" });
    const stats = await importPortableVault(store, { inDir: dir });
    // The second clashes only with a record this import wrote, which is not the vault's own.
    expect(stats.skipped_builtins).toEqual([]);
    const kept = [ids.settings, "01JF5SETT1NGS0000000000002"].map((id) => store.db.prepare("SELECT 1 FROM notes WHERE id = ?").get(id) !== null);
    expect(kept).toEqual([true, true]);
  });

  it("includeShell imports the export's shell records over the vault's own", async () => {
    writeLegacyExport();
    const store = freshStore();
    const standing = { admin: true, scoped: false, member: false, shell: true, requireShellClaim: false, actor: null, via: "test" } as any;
    await store.createNote("", { id: ids.settings, path: "Parachute/Settings", types: ["parachute/settings"], metadata: { theme: "noon" }, skillAuthority: "caller-may", standing } as any);
    const stats = await importPortableVault(store, { inDir: dir, includeShell: true });
    expect(stats.skipped_builtins).toEqual([]);
    expect(((await store.getNote(ids.settings))!.metadata as any).theme).toBe("dusk");
  });
});
