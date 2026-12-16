/**
 * T-641 (K0): store-level skill-protection unit tests.
 *
 * Verifies every mutation method on `BunSqliteStore` enforces `skillAuthority`
 * directly inside the store (not only at HTTP/MCP route layers):
 *   - `"caller-may-not"` (and omitted/untyped runtime callers) cannot create,
 *     update, delete, forget, erase history, restore a version, restore
 *     timestamps, tag/untag, batchTag/batchUntag, or add/delete/edit an
 *     attachment on a skill record (or promote an existing record to `skill` or
 *     any subtype under `skill`).
 *   - `"caller-may"` (unscoped admin) and `"owner-below-door"` (packs, imports,
 *     CLI, backup restore) succeed cleanly.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { SkillWriteError } from "./skills.ts";
import { BuiltinTypeLockedError } from "./builtin-types.ts";
import { importObsidianNotes } from "./obsidian.ts";
import { exportVaultToDir, importPortableVault } from "./portable-md.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

function freshStore(): BunSqliteStore {
  return new BunSqliteStore(new Database(":memory:"));
}

async function expectSkillError(p: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(SkillWriteError);
  expect((caught as SkillWriteError).code).toBe("SKILL_NEEDS_ADMIN");
  expect((caught as SkillWriteError).error_type).toBe("skill_needs_admin");
}

describe("Store-level skillAuthority enforcement (T-641 K0)", () => {
  test("createNote / createNoteRaw / createNotes refuse parachute/skill for caller-may-not, allow caller-may & owner-below-door; subtypes of parachute/skill are locked", async () => {
    const store = freshStore();
    // Schema 34 (§5.4): built-in parachute/skill cannot have subtypes.
    await expect(store.upsertTagRecord("playbook", { parent_names: ["parachute/skill"] })).rejects.toThrow(BuiltinTypeLockedError);

    // Refused for caller-may-not (parachute/skill, #Parachute/Skill)
    await expectSkillError(store.createNote("evil", { path: "Skills/a", tags: ["parachute/skill"], skillAuthority: "caller-may-not" }));
    await expectSkillError(store.createNote("evil", { path: "Skills/b", tags: ["#Parachute/Skill"], skillAuthority: "caller-may-not" }));
    await expectSkillError(store.createNoteRaw("evil", { path: "Skills/d", tags: ["parachute/skill"], skillAuthority: "caller-may-not" }));
    await expectSkillError(
      store.createNotes(
        [
          { path: "Notes/ok", content: "ok" },
          { path: "Skills/bad", content: "bad", tags: ["parachute/skill"] },
        ],
        { skillAuthority: "caller-may-not" },
      ),
    );
    // Atomic bulk create: the ordinary sibling wasn't created either.
    expect(await store.getNoteByPath("Notes/ok")).toBeNull();

    // Untyped runtime caller omitting opts fails closed on skills.
    await expectSkillError((store as any).createNote("evil", { path: "Skills/u", tags: ["parachute/skill"] }));

    // Allowed for caller-may and owner-below-door.
    const adminSkill = await store.createNote("ok", { path: "Skills/admin", tags: ["parachute/skill"], skillAuthority: "caller-may" });
    expect(adminSkill.tags).toContain("parachute/skill");
    const ownerSkill = await store.createNote("ok", { path: "Skills/owner", tags: ["parachute/skill"], skillAuthority: "owner-below-door" });
    expect(ownerSkill.tags).toContain("parachute/skill");
    const rawSkill = await store.createNoteRaw("raw", { path: "Skills/raw", tags: ["parachute/skill"], skillAuthority: "owner-below-door" });
    expect(rawSkill.tags).toContain("parachute/skill");
    const bulkSkills = await store.createNotes([{ path: "Skills/bulk", content: "bulk", tags: ["parachute/skill"] }], { skillAuthority: "owner-below-door" });
    expect(bulkSkills).toHaveLength(1);
  });

  test("updateNote / restoreNoteTimestamps / restoreNoteVersion enforce skillAuthority", async () => {
    const store = freshStore();
    const skill = await store.createNote("v1", { path: "Skills/s", tags: ["parachute/skill"], skillAuthority: "caller-may" });
    const v2 = await store.updateNote(skill.id, { content: "v2", skillAuthority: "caller-may" });

    await expectSkillError(store.updateNote(skill.id, { content: "hijacked", skillAuthority: "caller-may-not" }));
    await expectSkillError(store.restoreNoteTimestamps(skill.id, "2020-01-01T00:00:00Z", "2020-01-01T00:00:00Z", { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.restoreNoteVersion(skill.id, 0, { if_updated_at: v2.updatedAt, skillAuthority: "caller-may-not" }));
    expect((await store.getNote(skill.id))!.content).toBe("v2");

    // Admin can restore version and owner-below-door can restore timestamps.
    const restored = await store.restoreNoteVersion(skill.id, 0, { if_updated_at: v2.updatedAt, skillAuthority: "caller-may" });
    expect(restored.content).toBe("v1");
    await store.restoreNoteTimestamps(skill.id, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", { skillAuthority: "owner-below-door" });
    expect((await store.getNote(skill.id))!.createdAt).toBe("2026-01-01T00:00:00.000Z");
  });

  test("deleteNote / forgetNote / eraseNoteHistory enforce skillAuthority (including deleted history)", async () => {
    const store = freshStore();
    const skill = await store.createNote("v1", { path: "Skills/del", tags: ["parachute/skill"], skillAuthority: "caller-may" });
    await store.updateNote(skill.id, { content: "v2", skillAuthority: "caller-may" });

    await expectSkillError(store.deleteNote(skill.id, { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.forgetNote(skill.id, { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.eraseNoteHistory(skill.id, { skillAuthority: "caller-may-not" }));
    expect(await store.getNote(skill.id)).not.toBeNull();
    expect(await store.countNoteVersions(skill.id)).toBe(1);

    // Admin soft-deletes the skill; its tombstone history still cannot be erased by caller-may-not.
    await store.deleteNote(skill.id, { skillAuthority: "caller-may" });
    expect(await store.getNote(skill.id)).toBeNull();
    await expectSkillError(store.eraseNoteHistory(skill.id, { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.forgetNote(skill.id, { skillAuthority: "caller-may-not" }));

    // Admin can erase leftover history cleanly.
    const erased = await store.eraseNoteHistory(skill.id, { skillAuthority: "caller-may" });
    expect(erased.versionsDeleted).toBeGreaterThanOrEqual(1);
  });

  test("tagNote / untagNote / batchTag / batchUntag enforce skillAuthority", async () => {
    const store = freshStore();
    const skill = await store.createNote("rules", { path: "Skills/t", tags: ["parachute/skill", "extra"], skillAuthority: "caller-may" });
    const plain = await store.createNote("notes", { path: "Notes/p", tags: ["draft"], skillAuthority: "caller-may-not" });

    // Promoting plain to parachute/skill / #Parachute/Skill refused
    await expectSkillError(store.tagNote(plain.id, ["parachute/skill"], { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.tagNote(plain.id, ["#Parachute/Skill"], { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.batchTag([plain.id], ["parachute/skill"], { skillAuthority: "caller-may-not" }));

    // Adding or removing ANY tag on an existing skill refused
    await expectSkillError(store.tagNote(skill.id, ["other"], { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.untagNote(skill.id, ["parachute/skill"], { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.untagNote(skill.id, ["extra"], { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.batchTag([plain.id, skill.id], ["other"], { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.batchUntag([plain.id, skill.id], ["parachute/skill"], { skillAuthority: "caller-may-not" }));

    expect((await store.getNote(skill.id))!.tags).toEqual(expect.arrayContaining(["parachute/skill", "extra"]));
    expect((await store.getNote(plain.id))!.tags).toEqual(["draft"]);

    // Ordinary tag operations on plain notes still work for caller-may-not
    await store.tagNote(plain.id, ["work"], { skillAuthority: "caller-may-not" });
    await store.untagNote(plain.id, ["draft"], { skillAuthority: "caller-may-not" });
    expect((await store.getNote(plain.id))!.tags).toEqual(["work"]);

    // Admin can tag/untag skills
    await store.untagNote(skill.id, ["extra"], { skillAuthority: "caller-may" });
    expect((await store.getNote(skill.id))!.tags).toEqual(["parachute/skill"]);
  });

  test("addAttachment / deleteAttachment / setAttachmentMetadata enforce skillAuthority", async () => {
    const store = freshStore();
    const skill = await store.createNote("rules", { path: "Skills/att", tags: ["parachute/skill"], skillAuthority: "caller-may" });
    const adminAtt = await store.addAttachment(skill.id, "2026/a.txt", "text/plain", { size: 5 }, { skillAuthority: "caller-may" });

    await expectSkillError(store.addAttachment(skill.id, "2026/evil.webm", "audio/webm", { transcribe_status: "pending" }, { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.setAttachmentMetadata(adminAtt.id, { transcribe_status: "pending" }, { skillAuthority: "caller-may-not" }));
    await expectSkillError(store.deleteAttachment(skill.id, adminAtt.id, { skillAuthority: "caller-may-not" }));

    expect((await store.getAttachments(skill.id)).map((a) => a.id)).toEqual([adminAtt.id]);

    // Admin can edit metadata and delete the attachment
    await store.setAttachmentMetadata(adminAtt.id, { size: 5, reviewed: true }, { skillAuthority: "caller-may" });
    expect((await store.getAttachment(adminAtt.id))!.metadata?.reviewed).toBe(true);
    const del = await store.deleteAttachment(skill.id, adminAtt.id, { skillAuthority: "caller-may" });
    expect(del.deleted).toBe(true);
  });

  test("owner-below-door importers (portable-md importPortableVault + importObsidianNotes) import skills cleanly", async () => {
    const src = freshStore();
    await src.createNote("Imported skill body.", {
      path: "Skills/imported",
      tags: ["parachute/skill"],
      metadata: { description: "Imported via portable-md." },
      skillAuthority: "owner-below-door",
    });

    const dir = mkdtempSync(join(tmpdir(), "pcore-skill-import-"));
    try {
      await exportVaultToDir(src, { outDir: dir, vaultName: "src" });
      const dest = freshStore();
      const stats = await importPortableVault(dest, { inDir: dir });
      expect(stats.notes_created).toBe(1);
      const imported = await dest.getNoteByPath("Skills/imported");
      expect(imported?.tags).toContain("parachute/skill");
      expect(imported?.content.trim()).toBe("Imported skill body.");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }

    // Legacy Obsidian importer also imports skills via owner-below-door
    const obsStore = freshStore();
    const obs = await importObsidianNotes(obsStore, [
      { path: "Skills/from-obsidian", content: "Obsidian skill.", tags: ["parachute/skill"], frontmatter: { description: "Obsidian." } },
    ]);
    expect(obs.imported).toBe(1);
    expect((await obsStore.getNoteByPath("Skills/from-obsidian"))?.tags).toContain("parachute/skill");
  });
});
