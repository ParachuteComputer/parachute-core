import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { initSchema, migrateToV34, SCHEMA_VERSION } from "./schema.js";
import { SqliteStore, type BuiltinWriteStanding } from "./store.js";
import {
  BUILTIN_TYPES,
  BuiltinRecordError,
  BuiltinTypeLockedError,
  ENGINE_APP_LEVEL,
  reshape,
  unshape,
  validateBuiltinRecord,
} from "./builtin-types.js";
import { mergeMetadata } from "./notes.js";
import { tagChangeGuard } from "./tag-change-guard.js";
import { checkDoorGrant } from "./grants.js";
import { generateMcpTools } from "./mcp.js";
import { shapeRecordSurface } from "./mcp-surface.js";
import {
  EXPORT_FORMAT_VERSION,
  exportVaultToDir,
  importPortableVault,
  SIDECAR_DIR,
} from "./portable-md.js";
import * as linkOps from "./links.js";

const OWNER_ADMIN: BuiltinWriteStanding = {
  admin: true,
  scoped: false,
  member: false,
  shell: true,
  requireShellClaim: true,
  actor: "owner-1",
  via: "key:owner-shell",
};

const OWNER_WRITE_NO_SHELL: BuiltinWriteStanding = {
  admin: false,
  scoped: false,
  member: false,
  shell: false,
  requireShellClaim: true,
  actor: "owner-1",
  via: "key:claude",
};

const MEMBER_WRITE_NO_SHELL: BuiltinWriteStanding = {
  admin: false,
  scoped: false,
  member: true,
  shell: false,
  requireShellClaim: true,
  actor: "member-1",
  via: "key:guest-ai",
};

const MEMBER_SHELL: BuiltinWriteStanding = {
  admin: false,
  scoped: false,
  member: true,
  shell: true,
  requireShellClaim: true,
  actor: "member-1",
  via: "key:guest-app",
};

const SCOPED_WRITE: BuiltinWriteStanding = {
  admin: false,
  scoped: true,
  member: false,
  shell: false,
  requireShellClaim: true,
  actor: "owner-1",
  via: "key:scoped-bot",
};

function makeSchema32FixtureDb(): Database {
  const db = new Database(":memory:");
  db.exec(`
    PRAGMA foreign_keys = ON;
    PRAGMA user_version = 32;
    CREATE TABLE notes (
      id TEXT PRIMARY KEY,
      path TEXT,
      extension TEXT DEFAULT 'md',
      content TEXT NOT NULL DEFAULT '',
      metadata TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      updated_at_ms INTEGER,
      created_by TEXT,
      created_via TEXT,
      last_updated_by TEXT,
      last_updated_via TEXT
    );
    CREATE TABLE tags (
      name TEXT PRIMARY KEY,
      description TEXT,
      fields TEXT,
      relationships TEXT,
      parent_names TEXT,
      kind TEXT,
      created_at TEXT,
      updated_at TEXT,
      created_by TEXT,
      created_via TEXT
    );
    CREATE TABLE note_tags (
      note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      tag_name TEXT NOT NULL,
      PRIMARY KEY (note_id, tag_name)
    );
    CREATE TABLE links (
      source_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      target_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
      relationship TEXT NOT NULL,
      metadata TEXT DEFAULT '{}',
      created_at TEXT NOT NULL,
      PRIMARY KEY (source_id, target_id, relationship)
    );
    CREATE TABLE indexed_fields (
      field TEXT PRIMARY KEY,
      sqlite_type TEXT NOT NULL,
      col_name TEXT NOT NULL,
      idx_name TEXT NOT NULL,
      declarer_tags TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL
    );
    CREATE TABLE schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
    INSERT INTO schema_version (version, applied_at) VALUES (32, '2026-11-01T10:00:00.000Z');
    CREATE TABLE note_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id TEXT NOT NULL,
      version_ix INTEGER NOT NULL,
      op TEXT NOT NULL,
      path TEXT,
      extension TEXT,
      metadata TEXT,
      content_hash TEXT,
      content_len INTEGER,
      encoding TEXT,
      superseded_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      actor TEXT,
      via TEXT,
      via_kind TEXT,
      byte_size INTEGER,
      UNIQUE(note_id, version_ix)
    );
    CREATE TABLE note_blobs (
      hash TEXT PRIMARY KEY,
      content TEXT NOT NULL,
      byte_size INTEGER NOT NULL,
      encoding TEXT,
      delta_of TEXT
    );
    CREATE VIRTUAL TABLE notes_fts USING fts5(
      path,
      content,
      content='notes',
      content_rowid='rowid'
    );
    CREATE TRIGGER notes_ai AFTER INSERT ON notes BEGIN
      INSERT INTO notes_fts(rowid, path, content) VALUES (new.rowid, new.path, new.content);
    END;
    CREATE TRIGGER notes_ad AFTER DELETE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, path, content) VALUES('delete', old.rowid, old.path, old.content);
    END;
    CREATE TRIGGER notes_au AFTER UPDATE ON notes BEGIN
      INSERT INTO notes_fts(notes_fts, rowid, path, content) VALUES('delete', old.rowid, old.path, old.content);
      INSERT INTO notes_fts(rowid, path, content) VALUES (new.rowid, new.path, new.content);
    END;
  `);

  const ts = "2026-11-01T10:00:00.000Z";
  const tsMs = Date.parse(ts);
  const insTag = db.prepare(
    "INSERT INTO tags (name, description, fields, parent_names, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insTag.run("book", "Books I read", JSON.stringify({ rating: { type: "integer" } }), null, "type", ts, ts);
  insTag.run("guide", "Vault guides", null, null, "type", ts, ts);
  insTag.run("template", "Templates", null, null, "type", ts, ts);
  insTag.run("skill", "Vault skills", null, null, "type", ts, ts);
  insTag.run("agent/skill", "Agent skills", null, JSON.stringify(["skill"]), "type", ts, ts);
  insTag.run("view", "Saved views", null, null, "type", ts, ts);
  insTag.run("pinned", "Pinned notes", null, null, "tag", ts, ts);
  insTag.run("parachute-settings", null, null, null, "tag", ts, ts);
  insTag.run("parachute-bundle", null, null, null, "tag", ts, ts);
  insTag.run("parachute-app", null, null, null, "tag", ts, ts);
  insTag.run("parachute-theme", null, null, null, "tag", ts, ts);
  insTag.run("parachute-approval", null, null, null, "tag", ts, ts);
  insTag.run("parachute-keys", null, null, null, "tag", ts, ts);
  insTag.run("parachute-allowed", null, null, null, "tag", ts, ts);
  insTag.run("parachute-pointer", null, null, null, "tag", ts, ts);
  insTag.run("parachute-receipt", null, null, null, "tag", ts, ts);
  insTag.run("applet", null, null, null, "tag", ts, ts);
  insTag.run("component", null, null, null, "tag", ts, ts);
  insTag.run("frame", null, null, null, "tag", ts, ts);

  const insNote = db.prepare(
    `INSERT INTO notes (id, path, extension, content, metadata, created_at, updated_at, updated_at_ms, created_by, created_via, last_updated_by, last_updated_via)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insNoteTag = db.prepare("INSERT INTO note_tags (note_id, tag_name) VALUES (?, ?)");

  // 1. Valid applet
  insNote.run(
    "01A00000000000000000000001",
    "Parachute/Applets/tracker",
    "tsx",
    "export default () => null;",
    JSON.stringify({
      applet: {
        contract: 2,
        id: "tracker",
        name: "Habit Tracker",
        glyph: "flame",
        access: [{ vault: "home", allow: [{ path: "Habits", verbs: ["read", "create"] }] }],
      },
      custom_note: "keep-me",
    }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000001", "applet");

  // 2. Valid bundle (legacy parachute-app tag!)
  insNote.run(
    "01A00000000000000000000002",
    "Parachute/Apps/studio",
    "md",
    "# Studio",
    JSON.stringify({
      app: {
        contract: 1,
        id: "studio",
        name: "Studio",
        applets: ["tracker"],
        sources: [{ applet: "tracker", hub: "https://hub.example", vault: "main" }],
      },
    }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000002", "parachute-app");

  // 3. Valid settings with deprecated bar/start/app and camelCase keys
  insNote.run(
    "01A00000000000000000000003",
    "Parachute/Settings",
    "md",
    "",
    JSON.stringify({
      parachute: {
        notNew: [{ vault: "home", applet: "tracker" }],
        hiddenVaults: ["archive"],
        bar: ["old"],
        start: "legacy",
        app: "old-bundle",
        bundle: "studio",
      },
    }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000003", "parachute-settings");

  // 4. Applet settings at Parachute/Settings/<Name>
  insNote.run(
    "01A00000000000000000000004",
    "Parachute/Settings/tracker",
    "md",
    "",
    JSON.stringify({ streakGoal: 7 }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );

  // 5. Valid skill + skill subtype
  insNote.run(
    "01A00000000000000000000005",
    "Skills/daily",
    "md",
    "Follow daily review rules.",
    JSON.stringify({ name: "daily", description: "Daily review" }),
    ts, ts, tsMs, "owner-1", "key:owner", "owner-1", "key:owner",
  );
  insNoteTag.run("01A00000000000000000000005", "skill");

  insNote.run(
    "01A00000000000000000000006",
    "Skills/agent-daily",
    "md",
    "Agent instructions.",
    JSON.stringify({ name: "agent-daily", description: "Agent skill" }),
    ts, ts, tsMs, "owner-1", "key:owner", "owner-1", "key:owner",
  );
  insNoteTag.run("01A00000000000000000000006", "agent/skill");

  // 6. Platform view vs user's own view
  insNote.run(
    "01A00000000000000000000007",
    "Views/open-tasks",
    "md",
    "",
    JSON.stringify({
      name: "Open Tasks",
      kind: "board",
      lane_by: "status",
      query: JSON.stringify({ tag: "task", sort: "desc" }),
    }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000007", "view");

  insNote.run(
    "01A00000000000000000000008",
    "Travel/mountain-view",
    "md",
    "Scenic vista",
    JSON.stringify({ elevation: 2400 }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000008", "view");

  // 7. Signed approval (pinned path) + carried Allow (pinned path)
  const approvalEvent = {
    id: "a".repeat(64),
    pubkey: "b".repeat(64),
    created_at: 1762000000,
    kind: 37441,
    tags: [["d", "https://hub.example|home|01A00000000000000000000001"]],
    content: "{}",
    sig: "c".repeat(128),
  };
  insNote.run(
    "01A00000000000000000000009",
    "Parachute/Approvals/tracker",
    "md",
    "",
    JSON.stringify({ approval: approvalEvent }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000009", "parachute-approval");

  insNote.run(
    "01A00000000000000000000010",
    "Parachute/Allowed/tracker",
    "md",
    "",
    JSON.stringify({
      allowed: {
        v: 1,
        subject: {
          hub: "https://hub.example",
          vault: "home",
          record: "01A00000000000000000000001",
          applet: "tracker",
        },
        allowed: true,
        code: "d".repeat(64),
        asks: "e".repeat(64),
        at: "2026-11-01T10:00:00.000Z",
      },
    }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000010", "parachute-allowed");

  // 8. User's own book + plain tag
  insNote.run(
    "01A00000000000000000000011",
    "Books/Dune",
    "md",
    "Fear is the mind-killer.",
    JSON.stringify({ rating: 5 }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000011", "book");
  insNoteTag.run("01A00000000000000000000011", "pinned");

  // 9. Malformed bundle (invalid sources) -> must land in parachute/held
  insNote.run(
    "01A00000000000000000000012",
    "Parachute/Bundles/broken",
    "md",
    "Broken bundle body",
    JSON.stringify({ bundle: { name: "Broken", sources: [{ vault: 123 }] } }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000012", "parachute-bundle");

  // 10. Clashing blob vs top-level key -> must land in parachute/held
  insNote.run(
    "01A00000000000000000000013",
    "Parachute/Applets/clash",
    "tsx",
    "export default () => null;",
    JSON.stringify({
      applet: { contract: 2, id: "clash", name: "From Blob" },
      name: "From Top Level",
    }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000013", "applet");

  // 11. Out-of-path trust record -> must land in parachute/held
  insNote.run(
    "01A00000000000000000000014",
    "Notes/wrong-place-approval",
    "md",
    "",
    JSON.stringify({ approval: approvalEvent }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000014", "parachute-approval");

  // 12. Duplicate singleton settings -> must land in parachute/held
  insNote.run(
    "01A00000000000000000000015",
    "Notes/second-settings",
    "md",
    "",
    JSON.stringify({ parachute: { theme: { scheme: "light" } } }),
    ts, ts, tsMs, "owner-1", "key:app", "owner-1", "key:app",
  );
  insNoteTag.run("01A00000000000000000000015", "parachute-settings");

  return db;
}

describe("T-643 Phase 2 (Schema 34)", () => {
  test("Gate 1 & 2: migrateToV34 splits types/tags, reshapes platform records, holds invalid ones, preserves stamps, and is idempotent", async () => {
    const db = makeSchema32FixtureDb();
    const beforeBodies = new Map(
      (db.prepare("SELECT id, content, updated_at, last_updated_by, last_updated_via FROM notes").all() as any[]).map((r) => [r.id, r]),
    );

    initSchema(db);

    const ver = (db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v;
    expect(ver).toBe(SCHEMA_VERSION);
    expect(ver).toBe(35);

    // Slim tags table has no retired columns
    const tagCols = (db.prepare("PRAGMA table_info(tags)").all() as { name: string }[]).map((c) => c.name);
    expect(tagCols).not.toContain("kind");
    expect(tagCols).not.toContain("fields");
    expect(tagCols).not.toContain("parent_names");
    expect(tagCols).not.toContain("relationships");

    // All 16 built-ins registered with origin='builtin', hidden=1
    const builtinRows = db.prepare("SELECT name, origin, hidden FROM types WHERE origin = 'builtin'").all() as any[];
    expect(builtinRows.length).toBe(16);
    expect(builtinRows.every((r) => r.hidden === 1)).toBe(true);

    // guide & template hidden=1
    const guide = db.prepare("SELECT hidden FROM types WHERE name = 'guide'").get() as { hidden: number };
    const template = db.prepare("SELECT hidden FROM types WHERE name = 'template'").get() as { hidden: number };
    expect(guide.hidden).toBe(1);
    expect(template.hidden).toBe(1);

    // Every note body & write stamp preserved untouched
    for (const [id, before] of beforeBodies) {
      const after = db.prepare("SELECT content, updated_at, last_updated_by, last_updated_via FROM notes WHERE id = ?").get(id) as any;
      expect(after.content).toBe(before.content);
      expect(after.updated_at).toBe(before.updated_at);
      expect(after.last_updated_by).toBe(before.last_updated_by);
      expect(after.last_updated_via).toBe(before.last_updated_via);
    }

    const store = new SqliteStore(db);

    // 1. Applet reshaped
    const applet = (await store.getNote("01A00000000000000000000001"))!;
    expect(applet.types).toEqual(["parachute/applet"]);
    expect((applet.metadata as any).slug).toBe("tracker");
    expect((applet.metadata as any).name).toBe("Habit Tracker");
    expect((applet.metadata as any).custom_note).toBe("keep-me");
    expect((applet.metadata as any).applet).toBeUndefined();

    // 2. Legacy parachute-app -> parachute/bundle
    const bundle = (await store.getNote("01A00000000000000000000002"))!;
    expect(bundle.types).toEqual(["parachute/bundle"]);
    expect((bundle.metadata as any).name).toBe("Studio");
    expect((bundle.metadata as any).sources).toEqual([{ applet: "tracker", hub: "https://hub.example", vault: "main" }]);

    // 3. Settings reshaped & bar/start/app dropped
    const settings = (await store.getNote("01A00000000000000000000003"))!;
    expect(settings.types).toEqual(["parachute/settings"]);
    expect((settings.metadata as any).not_new).toEqual([{ vault: "home", applet: "tracker" }]);
    expect((settings.metadata as any).hidden_vaults).toEqual(["archive"]);
    expect((settings.metadata as any).bar).toBeUndefined();
    expect((settings.metadata as any).start).toBeUndefined();
    expect((settings.metadata as any).app).toBeUndefined();

    // 4. Applet settings discovered by path
    const appSettings = (await store.getNote("01A00000000000000000000004"))!;
    expect(appSettings.types).toEqual(["parachute/applet-settings"]);
    expect((appSettings.metadata as any).applet).toBe("tracker");
    expect((appSettings.metadata as any).streakGoal).toBe(7);

    // 5. Skill + skill subtype
    const skill = (await store.getNote("01A00000000000000000000005"))!;
    expect(skill.types).toEqual(["parachute/skill"]);
    const subSkill = (await store.getNote("01A00000000000000000000006"))!;
    expect(subSkill.types).toContain("parachute/skill");
    expect(subSkill.types).toContain("agent/skill");
    const subSkillParents = JSON.parse((db.prepare("SELECT parents FROM types WHERE name = 'agent/skill'").get() as any).parents);
    expect(subSkillParents).not.toContain("skill");

    // 6. Platform view vs user's own view
    const platView = (await store.getNote("01A00000000000000000000007"))!;
    expect(platView.types).toEqual(["parachute/view"]);
    expect((platView.metadata as any).layout).toBe("board");
    expect((platView.metadata as any).group).toBe("status");
    const userView = (await store.getNote("01A00000000000000000000008"))!;
    expect(userView.types).toEqual(["view"]);

    // 7. Approval + carried Allow
    const approval = (await store.getNote("01A00000000000000000000009"))!;
    expect(approval.types).toEqual(["parachute/approval"]);
    expect((approval.metadata as any).subject).toBe("https://hub.example|home|01A00000000000000000000001");
    expect((approval.metadata as any).event.kind).toBe(37441);

    const allowed = (await store.getNote("01A00000000000000000000010"))!;
    expect(allowed.types).toEqual(["parachute/allowed"]);
    expect((allowed.metadata as any).subject).toBe("https://hub.example|home|01A00000000000000000000001|tracker");

    // 8. User's book + plain tag
    const book = (await store.getNote("01A00000000000000000000011"))!;
    expect(book.types).toEqual(["book"]);
    expect(book.tags).toContain("pinned");

    // 9-12. Held records
    for (const heldId of [
      "01A00000000000000000000012",
      "01A00000000000000000000013",
      "01A00000000000000000000014",
      "01A00000000000000000000015",
    ]) {
      const rec = (await store.getNote(heldId))!;
      expect(rec.types).toEqual(["parachute/held"]);
      expect(typeof (rec.metadata as any).why).toBe("string");
      expect(typeof (rec.metadata as any).was).toBe("string");
    }

    // Doctor flags held records via record_fails_type
    const diag = await store.doctor();
    expect(diag.findings.some((f) => f.type === "record_fails_type")).toBe(true);

    // Idempotent re-run
    migrateToV34(db);
    expect((await store.getNote("01A00000000000000000000001"))!.types).toEqual(["parachute/applet"]);
    expect((await store.getNote("01A00000000000000000000012"))!.types).toEqual(["parachute/held"]);
  });

  test("Gate 1 (§8.3): Approval & Make-it-mine hash parity via reshape <-> unshape", () => {
    const oldApplet = {
      path: "Parachute/Applets/tasks",
      extension: "tsx",
      types: [],
      tags: ["applet"],
      fields: {
        applet: {
          contract: 2,
          id: "tasks",
          name: "Tasks",
          glyph: "check",
          access: [{ vault: "home", allow: [{ folder: "Tasks", can: ["read", "create", "update"] }] }],
        },
        needs: 10,
      },
    };
    const digest = (x: unknown) => createHash("sha256").update(JSON.stringify(x)).digest("hex");

    const shaped = reshape(oldApplet);
    expect(shaped.types).toEqual(["parachute/applet"]);
    expect(shaped.fields.slug).toBe("tasks");

    const back = unshape({ ...oldApplet, types: shaped.types, tags: shaped.tags, fields: shaped.fields });
    expect(digest(back.fields.applet)).toBe(digest(oldApplet.fields.applet));

    // Make-it-mine: comparing old copy vs new-shape shipped copy after reshape matches identically
    const newShipped = {
      path: "Parachute/Applets/tasks",
      extension: "tsx",
      types: ["parachute/applet"],
      tags: [],
      fields: shaped.fields,
    };
    expect(reshape(oldApplet)).toEqual(reshape(newShipped));
  });

  test("RFC 7386 JSON Merge Patch, replace_fields, json whole replace, and list {add, remove} by key", () => {
    const existing = {
      theme: { accent: "indigo", dark: true, font: "inter" },
      sources: [
        { hub: "https://a.example", vault: "one", label: "A" },
        { hub: "https://b.example", vault: "two", label: "B" },
      ],
      event: { id: "1", tags: [["d", "x"]] },
    };
    const schemaFields = new Map<string, any>([
      ["sources", { type: "object", many: true, key: ["hub", "vault"] }],
      ["event", { type: "json" }],
    ]);

    // Deep merge + null delete at depth + list add/remove by composite key
    const merged = mergeMetadata(
      existing,
      {
        theme: { accent: "plum", dark: null },
        sources: {
          add: [{ hub: "https://a.example", vault: "one", label: "A2" }, { hub: "https://c.example", vault: "three" }],
          remove: [{ hub: "https://b.example", vault: "two" }],
        },
        event: { id: "2" },
      },
      { schemaFields },
    );
    expect(merged.theme).toEqual({ accent: "plum", font: "inter" });
    expect(merged.sources).toEqual([
      { hub: "https://a.example", vault: "one", label: "A2" },
      { hub: "https://c.example", vault: "three" },
    ]);
    // `json` field is replaced whole, never deep-merged
    expect(merged.event).toEqual({ id: "2" });

    // `replaceFields` replaces a top-level object whole instead of merging
    const replaced = mergeMetadata(
      existing,
      { theme: { accent: "coral" } },
      { replaceFields: ["theme"], schemaFields },
    );
    expect(replaced.theme).toEqual({ accent: "coral" });
  });

  test("Built-in validation enforces nested paths, closed objects, gate/needs floor, and future needs tolerance", () => {
    const bundleDef = BUILTIN_TYPES["parachute/bundle"]!;
    const bad = validateBuiltinRecord(bundleDef, {
      contract: 1,
      slug: "demo",
      name: "Demo",
      sources: [{ applet: "a", vault: "ok" }, { applet: "b", vault: 123 }],
    });
    expect(bad.violations.length).toBeGreaterThan(0);
    expect(bad.violations[0]!.path).toBe("sources[1].vault");

    // Unknown nested key inside declared object is refused
    const badNested = validateBuiltinRecord(bundleDef, {
      contract: 1,
      slug: "demo",
      name: "Demo",
      sources: [{ applet: "a", vault: "ok", secret_unknown: true }],
    });
    expect(badNested.violations.some((v) => v.path === "sources[0].secret_unknown")).toBe(true);

    // Gate field with needs < since refused
    const appletDef = BUILTIN_TYPES["parachute/applet"]!;
    const gateFail = validateBuiltinRecord(appletDef, {
      contract: 2,
      slug: "demo",
      name: "Demo",
      needs: 0,
      reach: ["voice"],
    });
    expect(gateFail.violations.some((v) => v.message.includes("needs"))).toBe(true);

    // Future needs > ENGINE_APP_LEVEL: keeps unknown nested fields with a warning
    const future = validateBuiltinRecord(bundleDef, {
      contract: 1,
      slug: "future",
      name: "Future",
      needs: ENGINE_APP_LEVEL + 5,
      sources: [{ applet: "a", vault: "ok", future_key: 1 }],
    });
    expect(future.violations).toEqual([]);
    expect(future.warnings.length).toBeGreaterThan(0);
  });

  test("Gate 5 (§5.4): Built-in type lock ignores admin + force and never mentions override/force", async () => {
    const db = new Database(":memory:");
    initSchema(db);
    const store = new SqliteStore(db);

    // Tag-change guard refuses delete/rename/merge/reparent even with admin + force: true
    for (const change of [
      { kind: "delete" as const, tag: "parachute/settings" },
      { kind: "rename" as const, from: "parachute/settings", to: "my-settings" },
      { kind: "merge" as const, sources: ["parachute/settings"], target: "my-settings" },
      { kind: "reparent" as const, tag: "my-applet", parents: ["parachute/applet"] },
    ]) {
      const refusal = tagChangeGuard(store, change, { keys: [], privateTags: [] }, { admin: true, scoped: false, force: true });
      expect(refusal).not.toBeNull();
      expect(refusal!.status).toBe(403);
      expect(refusal!.body.error_type).toBe("builtin_type_locked");
      expect(String(refusal!.body.message).toLowerCase()).not.toContain("force");
      expect(String(refusal!.body.message).toLowerCase()).not.toContain("override");
    }

    // Store refuses mutating built-in description/declared field, or adding fields to shell/trust
    await expect(
      store.upsertTagRecord("parachute/settings", { description: "hacked" }),
    ).rejects.toThrow(BuiltinTypeLockedError);
    await expect(
      store.upsertTagRecord("parachute/settings", { fields: { extra: { type: "string" } } }),
    ).rejects.toThrow(BuiltinTypeLockedError);
    await expect(
      store.upsertTagRecord("parachute/approval", { fields: { extra: { type: "string" } } }),
    ).rejects.toThrow(BuiltinTypeLockedError);

    // Adding a custom user field on a builder built-in IS allowed
    const updated = await store.upsertTagRecord("parachute/applet", {
      fields: { team_owner: { type: "string" } },
    });
    expect(updated.fields?.team_owner?.type).toBe("string");
  });

  test("Gate 5 (§6.2, §6.3): Store-level write classes, shell claim enforcement, pinned paths, singletons & uniqueness", async () => {
    const db = new Database(":memory:");
    initSchema(db);
    const store = new SqliteStore(db);

    // Builder class: owner write allowed, member & scoped refused
    const bundle = await store.createNote("# B", {
      path: "Parachute/Bundles/b1",
      types: ["parachute/bundle"],
      metadata: { name: "B1" },
      skillAuthority: "caller-may-not",
      standing: OWNER_WRITE_NO_SHELL,
    });
    expect(bundle.types).toEqual(["parachute/bundle"]);

    await expect(
      store.createNote("# Member Bundle", {
        path: "Parachute/Bundles/b2",
        types: ["parachute/bundle"],
        metadata: { name: "B2" },
        skillAuthority: "caller-may-not",
        standing: MEMBER_WRITE_NO_SHELL,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    await expect(
      store.createNote("# Scoped Bundle", {
        path: "Parachute/Bundles/b3",
        types: ["parachute/bundle"],
        metadata: { name: "B3" },
        skillAuthority: "caller-may-not",
        standing: SCOPED_WRITE,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    // Shell class with requireShellClaim=true: AI write without shell refused; shell allowed; singleton refused
    await expect(
      store.createNote("", {
        path: "Parachute/Settings",
        types: ["parachute/settings"],
        metadata: { theme: "dark" },
        skillAuthority: "caller-may-not",
        standing: OWNER_WRITE_NO_SHELL,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    const settings = await store.createNote("", {
      path: "Parachute/Settings",
      types: ["parachute/settings"],
      metadata: { theme: "dark" },
      skillAuthority: "caller-may",
      standing: OWNER_ADMIN,
    });
    expect(settings.types).toEqual(["parachute/settings"]);

    // Second singleton refused even with shell claim
    await expect(
      store.createNote("", {
        path: "Notes/second-settings",
        types: ["parachute/settings"],
        metadata: { theme: "light" },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    // Member with shell claim: allowed on applet-settings, refused on settings
    const memberAppSettings = await store.createNote("", {
      path: "Parachute/Settings/tracker",
      types: ["parachute/applet-settings"],
      metadata: { applet: "tracker", compact: true },
      skillAuthority: "caller-may-not",
      standing: MEMBER_SHELL,
    });
    expect(memberAppSettings.types).toEqual(["parachute/applet-settings"]);

    await expect(
      store.updateNote(settings.id, {
        metadata: { theme: "hacked" },
        skillAuthority: "caller-may-not",
        standing: MEMBER_SHELL,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    // Trust class: pinned path both directions, closed fields/tags
    const validEvent = {
      id: "a".repeat(64),
      pubkey: "b".repeat(64),
      created_at: 1762000000,
      kind: 37441,
      tags: [["d", "sub1"]],
      content: "{}",
      sig: "c".repeat(128),
    };
    await expect(
      store.createNote("", {
        path: "Notes/wrong-place",
        types: ["parachute/approval"],
        metadata: { subject: "sub1", event: validEvent },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    await expect(
      store.createNote("Sneaky note at trust path", {
        path: "Parachute/Approvals/sneaky",
        types: ["book"],
        metadata: {},
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    await expect(
      store.createNote("", {
        path: "Parachute/Approvals/extra-field",
        types: ["parachute/approval"],
        metadata: { subject: "sub1", event: validEvent, sneaky: 1 },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      }),
    ).rejects.toThrow(BuiltinRecordError);

    // Grant cannot name root `parachute` or shell/trust types
    const grantRoot = checkDoorGrant("g1", {
      grantee: "key:bot",
      types: { parachute: ["read"] },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect("problem" in grantRoot).toBe(true);
    const grantSettings = checkDoorGrant("g2", {
      grantee: "key:bot",
      types: { "parachute/settings": ["read"] },
      expires_at: new Date(Date.now() + 86_400_000).toISOString(),
    });
    expect("problem" in grantSettings).toBe(true);
  });

  test("Gate 3 & 8 (§2.7): Format 3 export/import round-trip (nested objects + Nostr event), merge vs replace table, and held records", async () => {
    // Schema 35 (T-655) made Format 4 the default; this gate keeps proving Format 3, still written on request.
    expect(EXPORT_FORMAT_VERSION).toBe(4);
    const dir = mkdtempSync(join(tmpdir(), "p-fmt3-"));
    try {
      const db1 = new Database(":memory:");
      initSchema(db1);
      const src = new SqliteStore(db1);
      await src.upsertTagRecord("scene", {
        description: "Story scene",
        fields: { beats: { type: "object", many: true } },
      });
      await src.upsertTagRecord("parachute/applet", {
        fields: { owner_note: { type: "string" } },
      });

      const nostrEvent = {
        id: "1".repeat(64),
        pubkey: "2".repeat(64),
        created_at: 1762000000,
        kind: 37441,
        tags: [["d", "https://hub.example|home|app1"], ["v", "1"]],
        content: "{}",
        sig: "3".repeat(128),
      };

      const scene = await src.createNote("The storm came in.", {
        path: "Novel/Scene1",
        types: ["scene"],
        tags: ["draft"],
        metadata: {
          status: "second-pass",
          types: "user-field-named-types",
          beats: [{ what: "Storm", tags: [["a", "b"]] }],
        },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      });
      await src.createNote("", {
        path: "Parachute/Settings",
        types: ["parachute/settings"],
        metadata: { theme: "dusk" },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      });
      await src.createNote("", {
        path: "Parachute/Approvals/app1",
        types: ["parachute/approval"],
        metadata: { subject: "https://hub.example|home|app1", event: nostrEvent },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      });
      await src.createNote("", {
        path: "Parachute/Allowed/app1",
        types: ["parachute/allowed"],
        metadata: {
          v: 1,
          subject: "https://hub.example|home|app1|hash1",
          code: "4".repeat(64),
          asks: "5".repeat(64),
          at: "2026-11-01T10:00:00.000Z",
        },
        skillAuthority: "caller-may",
        standing: OWNER_ADMIN,
      });

      const exp = await exportVaultToDir(src, { outDir: dir, vaultName: "src", format: 3, exportedAt: "2026-12-01T00:00:00.000Z" });
      expect(exp.notes).toBe(4);
      // Format 3 writes `.parachute/types/scene.yaml` and user-added fields for `parachute/applet`, NOT unmodified built-ins
      expect(existsSync(join(dir, SIDECAR_DIR, "types", "scene.yaml"))).toBe(true);
      expect(existsSync(join(dir, SIDECAR_DIR, "types", "parachute__applet.yaml"))).toBe(true);
      expect(existsSync(join(dir, SIDECAR_DIR, "types", "parachute__settings.yaml"))).toBe(false);

      // 1) Merge import (default) into an empty vault: skips carried Allows; imports shell records (T-700 F5: it used
      //    to drop them without a word, even here, where nothing can clash)
      const dbMerge = new Database(":memory:");
      initSchema(dbMerge);
      const mergeStore = new SqliteStore(dbMerge);
      const mergeStats = await importPortableVault(mergeStore, { inDir: dir, blowAway: false });
      expect(mergeStats.skipped_builtins?.map((b) => b.kind)).toEqual(["parachute/allowed"]);
      expect((await mergeStore.queryNotes({ types: ["parachute/settings"], includeHidden: true })).map((n) => (n.metadata as any).theme)).toEqual(["dusk"]);

      // 1b) Merge into a vault with its own settings: the vault keeps its own, and the import's is reported by path,
      //     kind and reason
      const dbOwn = new Database(":memory:");
      initSchema(dbOwn);
      const ownStore = new SqliteStore(dbOwn);
      await ownStore.createNote("", { path: "Parachute/Settings", types: ["parachute/settings"], metadata: { theme: "noon" }, skillAuthority: "caller-may", standing: OWNER_ADMIN });
      const ownStats = await importPortableVault(ownStore, { inDir: dir, blowAway: false });
      const keptOwn = ownStats.skipped_builtins?.find((b) => b.kind === "parachute/settings");
      expect(keptOwn).toMatchObject({ path: "Parachute/Settings", kind: "parachute/settings" });
      expect(keptOwn!.reason).toContain("keeps the vault's own");
      expect((await ownStore.queryNotes({ types: ["parachute/settings"], includeHidden: true })).map((n) => (n.metadata as any).theme)).toEqual(["noon"]);
      const importedScene = (await mergeStore.getNote(scene.id))!;
      expect(importedScene.types).toEqual(["scene"]);
      expect(importedScene.tags).toContain("draft");
      expect((importedScene.metadata as any).types).toBe("user-field-named-types");
      expect((importedScene.metadata as any).beats).toEqual([{ what: "Storm", tags: [["a", "b"]] }]);
      // Signed Nostr event tags: [["d", ...]] survived intact!
      const approvals = await mergeStore.queryNotes({ types: ["parachute/approval"], includeHidden: true });
      expect(approvals.length).toBe(1);
      expect((approvals[0]!.metadata as any).event.tags).toEqual(nostrEvent.tags);

      // 2) Full/blowAway import: keeps shell records, STILL skips carried Allows!
      const dbFull = new Database(":memory:");
      initSchema(dbFull);
      const fullStore = new SqliteStore(dbFull);
      const fullStats = await importPortableVault(fullStore, { inDir: dir, blowAway: true });
      expect(fullStats.skipped_builtins?.length).toBe(1); // only allowed skipped
      const restoredSettings = await fullStore.queryNotes({ types: ["parachute/settings"], includeHidden: true });
      expect(restoredSettings.length).toBe(1);
      expect((restoredSettings[0]!.metadata as any).theme).toBe("dusk");

      // 3) Hand-edited invalid built-in on disk lands in `parachute/held` whole instead of aborting
      const settingsFile = join(dir, "Parachute/Settings.md");
      const rawSettings = readFileSync(settingsFile, "utf-8");
      writeFileSync(settingsFile, rawSettings.replace("theme: dusk", "not_new: 12345"));
      const dbHeld = new Database(":memory:");
      initSchema(dbHeld);
      const heldStore = new SqliteStore(dbHeld);
      const heldStats = await importPortableVault(heldStore, { inDir: dir, blowAway: true });
      expect(heldStats.held_records?.length).toBe(1);
      const held = await heldStore.queryNotes({ types: ["parachute/held"], includeHidden: true });
      expect(held.length).toBe(1);
      expect((held[0]!.metadata as any).was).toContain("parachute/settings");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("Gate 9 (§8.2): Restoring a pre-v34 bundle version yields a valid schema-34 parachute/bundle", async () => {
    const db = new Database(":memory:");
    initSchema(db);
    const store = new SqliteStore(db);
    const bundle = await store.createNote("# Bundle v2", {
      path: "Parachute/Bundles/my-bundle",
      types: ["parachute/bundle"],
      metadata: { name: "Current", sources: [{ vault: "main" }] },
      skillAuthority: "caller-may",
      standing: OWNER_ADMIN,
    });
    // Inject a pre-v34 version snapshot carrying the old `{ bundle: { name, sources } }` blob shape
    const oldMeta = JSON.stringify({ bundle: { contract: 1, id: "my-bundle", name: "Restored Old", sources: [{ vault: "old" }] } });
    const oldBody = "# Bundle v0";
    const hash = createHash("sha256").update(oldBody).digest("hex");
    db.prepare("INSERT OR IGNORE INTO note_blobs (hash, content, byte_size) VALUES (?, ?, ?)").run(
      hash,
      oldBody,
      Buffer.byteLength(oldBody),
    );
    db.prepare(
      `INSERT INTO note_versions (note_id, version_ix, op, path, extension, metadata, content_hash, content_len, superseded_at, actor, via)
       VALUES (?, 99, 'update', ?, 'md', ?, ?, ?, ?, 'owner-1', 'key:app')`,
    ).run(bundle.id, bundle.path, oldMeta, hash, Buffer.byteLength(oldBody), "2026-10-01T00:00:00.000Z");

    const restored = await store.restoreNoteVersion(bundle.id, 99, {
      actor: "owner-1",
      via: "key:app",
      if_updated_at: bundle.updatedAt,
      skillAuthority: "caller-may",
      standing: OWNER_ADMIN,
    });
    expect(restored.types).toEqual(["parachute/bundle"]);
    expect((restored.metadata as any).name).toBe("Restored Old");
    expect((restored.metadata as any).sources).toEqual([{ vault: "old" }]);
    expect((restored.metadata as any).bundle).toBeUndefined();
  });

  test("MCP surface: list-types envelope, unnamed query left_out.hidden, promote action, old plain name refusal, and link far-end types", async () => {
    const db = new Database(":memory:");
    initSchema(db);
    const store = new SqliteStore(db);
    await store.createNote("Book 1", {
      path: "Books/B1",
      types: ["book"],
      tags: ["favorite"],
      skillAuthority: "caller-may",
      standing: OWNER_ADMIN,
    });
    const bundle = await store.createNote("# Bundle", {
      path: "Parachute/Bundles/b1",
      types: ["parachute/bundle"],
      metadata: { name: "B1" },
      skillAuthority: "caller-may",
      standing: OWNER_ADMIN,
    });
    const book = (await store.getNoteByPath("Books/B1"))!;
    linkOps.createLink(db, book.id, bundle.id, "references");

    // Link far-end includes `types` (§6.1)
    const links = linkOps.getLinksHydrated(db, book.id);
    expect(links.length).toBe(1);
    expect(links[0]!.targetNote.types).toEqual(["parachute/bundle"]);

    const tools = shapeRecordSurface(generateMcpTools(store, { maySkills: true, standing: OWNER_ADMIN }), {
      db,
      vaultName: "test",
    });
    const call = async (name: string, args: Record<string, unknown>) => {
      const t = tools.find((x) => x.name === name);
      if (!t) throw new Error(`tool ${name} missing`);
      return await t.execute(args);
    };

    // list-types returns { types, also: { tags, hidden } } without `kind`
    const listed = (await call("list-types", {})) as any;
    expect(Array.isArray(listed.types)).toBe(true);
    expect(listed.types.some((t: any) => t.name === "book")).toBe(true);
    expect(listed.types.some((t: any) => t.name === "parachute/bundle")).toBe(false);
    expect(listed.types[0].kind).toBeUndefined();
    expect(listed.also.tags).toBeGreaterThanOrEqual(1);
    expect(listed.also.hidden).toBeGreaterThanOrEqual(15);

    // list-types { builtin: true } shows builder built-ins, hides plumbing built-ins
    const builtins = (await call("list-types", { builtin: true })) as any;
    expect(builtins.types.some((t: any) => t.name === "parachute/bundle")).toBe(true);
    expect(builtins.types.some((t: any) => t.name === "parachute/settings")).toBe(false);

    // Unnamed query leaves out hidden built-ins and reports left_out.hidden
    const unnamed = (await call("query-records", {})) as any;
    expect(unnamed.records.length).toBe(1);
    expect(unnamed.records[0].path).toBe("Books/B1");
    expect(unnamed.left_out).toEqual({ hidden: 1 });

    // include_hidden: true lifts it
    const withHidden = (await call("query-records", { include_hidden: true })) as any[];
    expect(withHidden.length).toBe(2);

    // Old plain name `skill` is refused with the fix when no user `skill` type exists
    await expect(call("query-records", { type: "skill" })).rejects.toThrow(/parachute\/skill/);

    // promote moves plain tag `favorite` -> type `favorite`
    const promoted = (await call("manage-types", { action: "promote", name: "favorite" })) as any;
    expect(promoted.promoted).toBe(true);
    expect(promoted.records_moved).toBe(1);
    expect((await store.getNote(book.id))!.types).toContain("favorite");
  });
});
