/**
 * T-685 (F-02): store-level applet-protection unit tests (mirrors store-skill-guard.test.ts).
 *
 * Verifies every mutation method on `BunSqliteStore` enforces admin standing on `parachute/applet`
 * directly inside the store (not only at HTTP/MCP route layers):
 *   - `"caller-may-not"` (and omitted/untyped runtime callers) cannot create, update, delete, forget,
 *     erase history, restore a version, restore timestamps, tag/untag, type/untype, batchTag/batchUntag,
 *     or add/delete/edit an attachment on a `parachute/applet` record (or promote an ordinary record to
 *     `parachute/applet` / `#Parachute/Applet`).
 *   - `cascadeRename` and `repairReferenceFieldPaths` never rewrite an applet's code or reference fields
 *     when a non-admin renames a linked note.
 *   - Tag-scoped callers receive `builtin_class_forbidden` without leaking the word `"applet"`.
 *   - `"caller-may"` (unscoped admin) and `"owner-below-door"` (packs, imports, CLI) succeed cleanly.
 */
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { APPLET_TYPE, AppletWriteError } from "./skills.ts";
import { APPLET_TAG } from "./applet-record.ts";
import { BuiltinRecordError, BuiltinTypeLockedError } from "./builtin-types.ts";
import { exportVaultToDir, importPortableVault } from "./portable-md.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CODE = 'import { Page } from "parachute";\nexport default function Demo() { return <Page title="Demo">Ok</Page>; }\n';
const manifest = (slug: string) => ({ contract: 2, slug, name: `Demo ${slug}` });

function freshStore(): BunSqliteStore {
  return new BunSqliteStore(new Database(":memory:"));
}

async function expectAppletError(p: Promise<unknown>): Promise<void> {
  let caught: unknown;
  try {
    await p;
  } catch (e) {
    caught = e;
  }
  expect(caught).toBeInstanceOf(AppletWriteError);
  expect((caught as AppletWriteError).code).toBe("APPLET_NEEDS_ADMIN");
  expect((caught as AppletWriteError).error_type).toBe("applet_needs_admin");
  expect((caught as AppletWriteError).hint).toMatch(/admin key/);
}

describe("Store-level parachute/applet admin enforcement (T-685)", () => {
  test("the guard's applet type is the type the app runs", () => {
    expect(APPLET_TYPE).toBe(APPLET_TAG);
  });

  test("createNote / createNoteRaw / createNotes refuse parachute/applet for caller-may-not, allow caller-may & owner-below-door", async () => {
    const store = freshStore();
    await expect(store.upsertTagRecord("custom-applet", { parent_names: ["parachute/applet"] })).rejects.toThrow(BuiltinTypeLockedError);

    // Refused for caller-may-not (types, tags, mixed-case #Parachute/Applet, raw, bulk)
    await expectAppletError(
      store.createNote(CODE, {
        path: "Applets/a",
        extension: "tsx",
        types: ["parachute/applet"],
        metadata: manifest("a"),
        skillAuthority: "caller-may-not",
      }),
    );
    await expectAppletError(
      store.createNote(CODE, {
        path: "Applets/b",
        extension: "tsx",
        tags: ["#Parachute/Applet"],
        metadata: manifest("b"),
        skillAuthority: "caller-may-not",
      }),
    );
    await expectAppletError(
      store.createNoteRaw(CODE, {
        path: "Applets/raw",
        extension: "tsx",
        tags: ["parachute/applet"],
        metadata: manifest("raw"),
        skillAuthority: "caller-may-not",
      }),
    );
    await expectAppletError(
      store.createNotes(
        [
          { path: "Notes/ok", content: "ok" },
          { path: "Applets/bad", content: CODE, extension: "tsx", tags: ["parachute/applet"], metadata: manifest("bad") },
        ],
        { skillAuthority: "caller-may-not" },
      ),
    );
    // Atomic bulk create: the ordinary sibling wasn't created either.
    expect(await store.getNoteByPath("Notes/ok")).toBeNull();

    // Untyped runtime caller omitting skillAuthority fails closed.
    await expectAppletError(
      (store as any).createNote(CODE, { path: "Applets/u", extension: "tsx", types: ["parachute/applet"], metadata: manifest("u") }),
    );

    // Allowed for caller-may and owner-below-door.
    const adminApplet = await store.createNote(CODE, {
      path: "Applets/admin",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("admin"),
      skillAuthority: "caller-may",
    });
    expect(adminApplet.types).toContain("parachute/applet");
    const ownerApplet = await store.createNote(CODE, {
      path: "Applets/owner",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("owner"),
      skillAuthority: "owner-below-door",
    });
    expect(ownerApplet.types).toContain("parachute/applet");
    const rawApplet = await store.createNoteRaw(CODE, {
      path: "Applets/raw-ok",
      extension: "tsx",
      tags: ["parachute/applet"],
      metadata: manifest("raw-ok"),
      skillAuthority: "owner-below-door",
    });
    expect(rawApplet.tags).toContain("parachute/applet");
    const bulkApplets = await store.createNotes(
      [{ path: "Applets/bulk", content: CODE, extension: "tsx", tags: ["parachute/applet"], metadata: manifest("bulk") }],
      { skillAuthority: "owner-below-door" },
    );
    expect(bulkApplets).toHaveLength(1);
  });

  test("updateNote / restoreNoteTimestamps / restoreNoteVersion enforce admin standing (live & deleted)", async () => {
    const store = freshStore();
    const applet = await store.createNote(CODE, {
      path: "Applets/v",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("v"),
      skillAuthority: "caller-may",
    });
    const v2 = await store.updateNote(applet.id, { content: `${CODE}// v2\n`, skillAuthority: "caller-may" });

    await expectAppletError(store.updateNote(applet.id, { content: "// hijacked", skillAuthority: "caller-may-not" }));
    await expectAppletError(
      store.restoreNoteTimestamps(applet.id, "2020-01-01T00:00:00Z", "2020-01-01T00:00:00Z", { skillAuthority: "caller-may-not" }),
    );
    await expectAppletError(
      store.restoreNoteVersion(applet.id, 0, { if_updated_at: v2.updatedAt, skillAuthority: "caller-may-not" }),
    );
    expect((await store.getNote(applet.id))!.content).toBe(`${CODE}// v2\n`);

    // Admin can restore live version; owner-below-door can restore timestamps.
    const restored = await store.restoreNoteVersion(applet.id, 0, { if_updated_at: v2.updatedAt, skillAuthority: "caller-may" });
    expect(restored.content).toBe(CODE);
    await store.restoreNoteTimestamps(applet.id, "2026-01-01T00:00:00.000Z", "2026-01-02T00:00:00.000Z", { skillAuthority: "owner-below-door" });
    expect((await store.getNote(applet.id))!.createdAt).toBe("2026-01-01T00:00:00.000Z");

    // Deleted applet restored by non-admin strips parachute/applet type so it cannot return as executable code.
    await store.deleteNote(applet.id, { skillAuthority: "caller-may" });
    const restoredDeleted = await store.restoreNoteVersion(applet.id, 0, { skillAuthority: "caller-may-not" });
    expect(restoredDeleted.types).not.toContain("parachute/applet");
  });

  test("deleteNote / forgetNote / eraseNoteHistory enforce admin standing", async () => {
    const store = freshStore();
    const applet = await store.createNote(CODE, {
      path: "Applets/del",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("del"),
      skillAuthority: "caller-may",
    });
    await store.updateNote(applet.id, { content: `${CODE}// v2\n`, skillAuthority: "caller-may" });

    await expectAppletError(store.deleteNote(applet.id, { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.forgetNote(applet.id, { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.eraseNoteHistory(applet.id, { skillAuthority: "caller-may-not" }));
    expect(await store.getNote(applet.id)).not.toBeNull();
    expect(await store.countNoteVersions(applet.id)).toBe(1);

    // Admin can delete and erase history cleanly.
    await store.deleteNote(applet.id, { skillAuthority: "caller-may" });
    expect(await store.getNote(applet.id)).toBeNull();
    const erased = await store.eraseNoteHistory(applet.id, { skillAuthority: "caller-may" });
    expect(erased.versionsDeleted).toBeGreaterThanOrEqual(1);
  });

  test("tagNote / untagNote / typeNote / untypeNote / batchTag / batchUntag enforce admin standing", async () => {
    const store = freshStore();
    const applet = await store.createNote(CODE, {
      path: "Applets/t",
      extension: "tsx",
      types: ["parachute/applet"],
      tags: ["extra"],
      metadata: manifest("t"),
      skillAuthority: "caller-may",
    });
    const plain = await store.createNote("notes", { path: "Notes/p", tags: ["draft"], skillAuthority: "caller-may-not" });

    // Promoting plain to parachute/applet refused
    await expectAppletError(store.tagNote(plain.id, ["parachute/applet"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.tagNote(plain.id, ["#Parachute/Applet"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.typeNote(plain.id, ["parachute/applet"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.batchTag([plain.id], ["parachute/applet"], { skillAuthority: "caller-may-not" }));

    // Mutating tags/types on an existing applet refused
    await expectAppletError(store.tagNote(applet.id, ["other"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.untagNote(applet.id, ["parachute/applet"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.untagNote(applet.id, ["extra"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.untypeNote(applet.id, ["parachute/applet"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.batchTag([plain.id, applet.id], ["other"], { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.batchUntag([plain.id, applet.id], ["parachute/applet"], { skillAuthority: "caller-may-not" }));

    expect((await store.getNote(applet.id))!.types).toContain("parachute/applet");
    expect((await store.getNote(applet.id))!.tags).toEqual(expect.arrayContaining(["parachute/applet", "extra"]));
    expect((await store.getNote(plain.id))!.tags).toEqual(["draft"]);

    // Admin can untag extra tags on an applet.
    await store.untagNote(applet.id, ["extra"], { skillAuthority: "caller-may" });
    expect((await store.getNote(applet.id))!.tags).toEqual(["parachute/applet"]);
  });

  test("addAttachment / deleteAttachment / setAttachmentMetadata enforce admin standing", async () => {
    const store = freshStore();
    const applet = await store.createNote(CODE, {
      path: "Applets/att",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("att"),
      skillAuthority: "caller-may",
    });
    const adminAtt = await store.addAttachment(applet.id, "2026/a.txt", "text/plain", { size: 5 }, { skillAuthority: "caller-may" });

    await expectAppletError(store.addAttachment(applet.id, "2026/evil.txt", "text/plain", { size: 4 }, { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.setAttachmentMetadata(adminAtt.id, { hacked: true }, { skillAuthority: "caller-may-not" }));
    await expectAppletError(store.deleteAttachment(applet.id, adminAtt.id, { skillAuthority: "caller-may-not" }));

    expect((await store.getAttachments(applet.id)).map((a) => a.id)).toEqual([adminAtt.id]);

    await store.setAttachmentMetadata(adminAtt.id, { size: 5, reviewed: true }, { skillAuthority: "caller-may" });
    expect((await store.getAttachment(adminAtt.id))!.metadata?.reviewed).toBe(true);
    const del = await store.deleteAttachment(applet.id, adminAtt.id, { skillAuthority: "caller-may" });
    expect(del.deleted).toBe(true);
  });

  test("cascadeRename never rewrites an applet's code when a non-admin renames a linked note", async () => {
    const store = freshStore();
    const target = await store.createNote("Ref.", { path: "Notes/Ref", skillAuthority: "caller-may-not" });
    const appletBody = `${CODE}// see [[Notes/Ref]]\n`;
    const applet = await store.createNote(appletBody, {
      path: "Applets/linked",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("linked"),
      skillAuthority: "caller-may",
    });

    await store.updateNote(target.id, { path: "Notes/RefInjected", skillAuthority: "caller-may-not" });
    expect((await store.getNote(applet.id))!.content).toBe(appletBody);
  });

  test("tag-scoped standing refuses without leaking the word applet", async () => {
    const store = freshStore();
    const applet = await store.createNote(CODE, {
      path: "Applets/scoped",
      extension: "tsx",
      types: ["parachute/applet"],
      tags: ["task"],
      metadata: manifest("scoped"),
      skillAuthority: "caller-may",
    });
    let caught: unknown;
    try {
      await store.updateNote(applet.id, {
        content: "// bad",
        skillAuthority: "caller-may-not",
        standing: { admin: false, scoped: true, member: false },
      });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BuiltinRecordError);
    expect((caught as BuiltinRecordError).error_type).toBe("builtin_class_forbidden");
    expect((caught as Error).message.toLowerCase()).not.toContain("applet");
  });

  test("owner-below-door portable-md importer imports applets cleanly", async () => {
    const src = freshStore();
    await src.createNote(CODE, {
      path: "Applets/imported",
      extension: "tsx",
      types: ["parachute/applet"],
      metadata: manifest("imported"),
      skillAuthority: "owner-below-door",
    });

    const dir = mkdtempSync(join(tmpdir(), "pcore-applet-import-"));
    try {
      await exportVaultToDir(src, { outDir: dir, vaultName: "src" });
      const dest = freshStore();
      const stats = await importPortableVault(dest, { inDir: dir });
      expect(stats.notes_created).toBe(1);
      const imported = await dest.getNoteByPath("Applets/imported", "tsx");
      expect(imported?.types).toContain("parachute/applet");
      expect(imported?.content.trim()).toBe(CODE.trim());
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
