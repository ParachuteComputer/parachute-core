/**
 * Schema 34 survival gate on real 0.9.0 vaults (T-643 Phase 2).
 *
 * The fixtures in `__fixtures__/v33-vaults/` were written by the 0.9.0-line engine through its own write paths (see
 * the generator's header for how to regenerate). Each test loads one as it is on disk, runs today's `initSchema`, and
 * checks what the upgrade promises a person: every body and every value of theirs is byte-identical, write stamps and
 * history don't move, platform records change shape only by the documented renames and drops, signed records still
 * verify, a scoped key or door grant reads the same records, records that don't fit are held whole, and a second run
 * changes nothing. `schema34-t643.test.ts` covers the same migration on hand-built rows; this file is the one that
 * starts from what 0.9.0 actually wrote.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { schnorr } from "@noble/curves/secp256k1.js";
import { initSchema, migrateToV34, SCHEMA_VERSION } from "./schema.js";
import { BUILTINS, canonicalJson, isBuiltinType, reshape, unshape } from "./builtin-types.js";
import { getGrant, grantReach } from "./grants.js";
import { writeVaultConfig, vaultDbPath, vaultDir } from "../../src/config.ts";
import { clearVaultStoreCache, getVaultStore } from "../../src/vault-store.ts";
import { generateScopedMcpTools } from "../../src/mcp-tools.ts";
import type { AuthResult } from "../../src/auth.ts";

const DIR = join(import.meta.dir, "__fixtures__", "v33-vaults");
const VAULTS = ["home", "studio", "desk"] as const;
type VaultName = (typeof VAULTS)[number];

interface FixtureMeta {
  engine_schema: number;
  private_tags: string[];
  ids: Record<string, string>;
  scopes: { scoped_tags: string[]; grant?: string; visible: string[] }[];
}

const sql = (v: VaultName) => readFileSync(join(DIR, `${v}.sql`), "utf8");
const meta = (v: VaultName): FixtureMeta => JSON.parse(readFileSync(join(DIR, `${v}.scopes.json`), "utf8"));

function load(v: VaultName): Database {
  const db = new Database(":memory:");
  db.exec(sql(v));
  return db;
}

const STAMPS = ["path", "extension", "content", "created_at", "updated_at", "updated_at_ms", "created_by", "created_via", "last_updated_by", "last_updated_via"] as const;

interface NoteRow {
  id: string;
  path: string | null;
  extension: string;
  content: string;
  metadata: string;
  created_at: string;
  updated_at: string;
  updated_at_ms: number | null;
  created_by: string | null;
  created_via: string | null;
  last_updated_by: string | null;
  last_updated_via: string | null;
}

interface Snapshot {
  notes: Map<string, NoteRow>;
  /** Every name on a note: note_tags before, record_names (types and tags) after. */
  names: Map<string, string[]>;
  types: Map<string, string[]>;
  plainTags: Map<string, string[]>;
  /** Rows that no part of the migration may touch, serialized. */
  untouched: Record<string, string>;
}

function rowsOf(db: Database, q: string): string {
  return JSON.stringify(db.prepare(q).all());
}

function hasTable(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE name = ?").get(name);
}

function snapshot(db: Database): Snapshot {
  const notes = new Map<string, NoteRow>();
  for (const r of db.prepare(`SELECT id, metadata, ${STAMPS.join(", ")} FROM notes ORDER BY id`).all() as NoteRow[]) notes.set(r.id, r);
  const group = (q: string) => {
    const m = new Map<string, string[]>();
    for (const id of notes.keys()) m.set(id, []);
    for (const r of db.prepare(q).all() as { note_id: string; name: string }[]) m.get(r.note_id)?.push(r.name);
    for (const l of m.values()) l.sort();
    return m;
  };
  const after = hasTable(db, "record_types");
  const untouched: Record<string, string> = {
    // Schema 35 runs on the same open: it adds note_versions.links (NULL on every old row) and reshapes links, so
    // the gate compares what must survive of each, not the raw rows.
    note_versions: rowsOf(db, "SELECT note_id, version_ix, content_hash, path, metadata, extension, superseded_at, actor, via, via_kind, op, content_len, encoding, created_at FROM note_versions ORDER BY note_id, version_ix"),
    note_blobs: rowsOf(db, "SELECT * FROM note_blobs ORDER BY hash"),
    links: rowsOf(db, "SELECT source_id, target_id, CASE relationship WHEN 'transcript_of' THEN 'transcript-of' ELSE relationship END AS relationship, COALESCE(metadata, '{}') AS metadata, created_at FROM links WHERE target_id IS NOT NULL ORDER BY source_id, target_id, relationship"),
    attachments: rowsOf(db, "SELECT * FROM attachments ORDER BY id"),
    grants: hasTable(db, "grants") ? rowsOf(db, "SELECT * FROM grants ORDER BY id") : "[]",
    tokens: rowsOf(db, "SELECT * FROM tokens ORDER BY token_hash"),
  };
  return {
    notes,
    names: group(after ? "SELECT note_id, name FROM record_names" : "SELECT note_id, tag_name AS name FROM note_tags"),
    types: after ? group("SELECT note_id, type_name AS name FROM record_types") : new Map(),
    plainTags: group("SELECT note_id, tag_name AS name FROM note_tags"),
    untouched,
  };
}

/** A digest of every row of every table and every schema object: equal means nothing changed. */
function dumpDigest(db: Database): string {
  const h = createHash("sha256");
  const objs = db.prepare("SELECT type, name, sql FROM sqlite_master ORDER BY type, name").all() as { type: string; name: string; sql: string | null }[];
  h.update(JSON.stringify(objs));
  for (const o of objs) {
    if (o.type !== "table" || o.name.startsWith("sqlite_") || o.name.startsWith("notes_fts")) continue;
    h.update(o.name);
    h.update(JSON.stringify(db.prepare(`SELECT * FROM "${o.name}"`).all().map((r) => canonicalJson(r)).sort()));
  }
  return h.digest("hex");
}

const parse = (raw: string): Record<string, unknown> => JSON.parse(raw);

/** Names 0.9.0 used for the platform's own records (they become built-in types, so they leave the name list). */
const PLATFORM_NAMES = new Set(["applet", "component", "view", "skill", ...BUILTINS.flatMap((b) => b.legacy)]);

interface Migrated {
  db: Database;
  before: Snapshot;
  after: Snapshot;
  meta: FixtureMeta;
}

const migrated = new Map<VaultName, Migrated>();
function migrate(v: VaultName): Migrated {
  let m = migrated.get(v);
  if (!m) {
    const db = load(v);
    const before = snapshot(db);
    initSchema(db);
    m = { db, before, after: snapshot(db), meta: meta(v) };
    migrated.set(v, m);
  }
  return m;
}

/** What the documented reshape does to a blob's keys (§8.2): the older `bundle` and `app` blobs read as `setup`; settings drop three keys. */
const DROPPED_SETTINGS_KEYS = ["bar", "start", "app"];

function expectSameValue(got: unknown, want: unknown, where: string): void {
  // byte-identical JSON: same value, same key order, nothing re-parsed
  expect({ where, json: JSON.stringify(got) }).toEqual({ where, json: JSON.stringify(want) });
}

/**
 * Every field value of `before` survives in `after` as the type of record `after` became says it must.
 * Returns the keys that left the live record by a documented drop, so the caller can name them.
 */
function expectFieldsSurvive(id: string, path: string | null, before: Record<string, unknown>, after: Record<string, unknown>, types: string[]): string[] {
  const builtin = types.find(isBuiltinType);
  const where = `${path} (${id})`;

  if (!builtin || builtin === "parachute/skill") {
    // A person's own record, or a skill (no blob): every value as it was, nothing added.
    expect({ where, fields: after }).toEqual({ where, fields: before });
    for (const k of Object.keys(before)) expectSameValue(after[k], before[k], `${where}.${k}`);
    return [];
  }

  if (builtin === "parachute/held") {
    // Held whole: every field it had, plus `was` and `why`; a `was`/`why` of its own moves to `before_held`.
    expect(typeof after.was).toBe("string");
    expect(isBuiltinType(after.was)).toBe(true);
    expect(typeof after.why).toBe("string");
    expect((after.why as string).length).toBeGreaterThan(0);
    const own = (after.before_held ?? {}) as Record<string, unknown>;
    for (const [k, v] of Object.entries(before)) {
      if ((k === "was" || k === "why") && JSON.stringify(after[k]) !== JSON.stringify(v)) expectSameValue(own[k], v, `${where}.before_held.${k}`);
      else expectSameValue(after[k], v, `${where}.${k}`);
    }
    const added = Object.keys(after).filter((k) => !(k in before));
    expect(added.every((k) => ["was", "why", "before_held"].includes(k))).toBe(true);
    return [];
  }

  if (builtin === "parachute/applet-settings") {
    // Found by its path; gains the applet's slug, keeps everything else.
    const { applet, ...rest } = after;
    expect(typeof applet).toBe("string");
    expect(path?.endsWith(`/${applet}`)).toBe(true);
    for (const [k, v] of Object.entries(before)) expectSameValue(k === "applet" ? applet : rest[k], v, `${where}.${k}`);
    return [];
  }

  if (builtin === "parachute/view" && !("view" in before)) {
    // Core's starter-ontology view (§4.3): kind → layout, lane_by → group, the JSON `query` string → search/for/sort/where.
    const { kind, lane_by, query, ...rest } = before;
    if (kind !== undefined) expectSameValue(after.layout, kind, `${where}.layout`);
    if (lane_by !== undefined) expectSameValue(after.group, lane_by, `${where}.group`);
    for (const [k, v] of Object.entries(rest)) expectSameValue(after[k], v, `${where}.${k}`);
    if (typeof query === "string" && query.trim() !== "") {
      const q = JSON.parse(query) as Record<string, unknown>;
      if (q.search !== undefined) expectSameValue(after.search, q.search, `${where}.search`);
      if (q.tag !== undefined) expect(after.where).toContainEqual({ field: "tag", op: "eq", value: q.tag });
      if (q.exclude_tags !== undefined) expect(after.where).toContainEqual({ field: "tag", op: "not_in", value: q.exclude_tags });
      if (q.order_by !== undefined) expect(after.sort).toEqual({ by: q.order_by, dir: q.sort ?? "desc" });
    }
    return [];
  }

  // A blob-carrying built-in: the inverse reshape gives back the old record, value for value.
  const back = unshape({ types, tags: [], fields: after }).fields;
  const def = BUILTINS.find((b) => b.type === builtin)!;
  const spec = def.blob!;
  const oldBlobKey = [spec.name, ...("older" in spec ? (spec.older ?? []) : [])].find((n) => typeof before[n] === "object" && before[n] !== null);
  expect({ where, oldBlobKey }).not.toEqual({ where, oldBlobKey: undefined });
  const oldBlob = before[oldBlobKey!] as Record<string, unknown>;
  const newBlob = back[spec.name] as Record<string, unknown>;
  const dropped: string[] = [];
  for (const [k, v] of Object.entries(oldBlob)) {
    if (def.type === "parachute/settings" && DROPPED_SETTINGS_KEYS.includes(k)) {
      expect(newBlob[k]).toBeUndefined();
      dropped.push(`${oldBlobKey}.${k}`);
      continue;
    }
    expectSameValue(newBlob[k], v, `${where} ${oldBlobKey}.${k}`);
  }
  expect(Object.keys(newBlob).filter((k) => !(k in oldBlob))).toEqual([]);
  // fields outside the blob stay as they were
  for (const [k, v] of Object.entries(before)) if (k !== oldBlobKey) expectSameValue(after[k], v, `${where}.${k}`);
  return dropped;
}

describe("schema 34 survival gate on real 0.9.0 vaults", () => {
  test("the fixtures are what 0.9.0 wrote: schema 32 vaults with old-shape platform records", () => {
    for (const v of VAULTS) {
      const db = load(v);
      expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(32);
      expect(meta(v).engine_schema).toBe(32);
      const cols = (db.prepare("PRAGMA table_info(tags)").all() as { name: string }[]).map((c) => c.name);
      expect(cols).toContain("fields");
      expect(cols).toContain("parent_names");
      expect(hasTable(db, "record_types")).toBe(false);
    }
    expect(Bun.file(join(DIR, "home.sql")).size + Bun.file(join(DIR, "studio.sql")).size + Bun.file(join(DIR, "desk.sql")).size).toBeLessThan(200_000);
  });

  for (const v of VAULTS) {
    test(`${v}: bodies, values, write stamps and history survive; names move only by the documented renames`, () => {
      const { db, before, after } = migrate(v);
      expect((db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
      expect([...after.notes.keys()]).toEqual([...before.notes.keys()]);

      const droppedAll: string[] = [];
      for (const [id, b] of before.notes) {
        const a = after.notes.get(id)!;
        // the body and every write stamp: identical
        for (const s of STAMPS) expect({ id, [s]: a[s] }).toEqual({ id, [s]: b[s] });

        const types = after.types.get(id)!;
        droppedAll.push(...expectFieldsSurvive(id, b.path, parse(b.metadata), parse(a.metadata), types));

        // names: the person's own names stay, the platform's old names become one built-in type
        const ownBefore = before.names.get(id)!.filter((n) => !PLATFORM_NAMES.has(n));
        const ownAfter = after.names.get(id)!.filter((n) => !isBuiltinType(n));
        expect({ id, names: ownAfter }).toEqual({ id, names: ownBefore });
        expect(types.filter(isBuiltinType).length).toBeLessThanOrEqual(1);
        if (before.names.get(id)!.some((n) => PLATFORM_NAMES.has(n))) expect({ id, builtin: types.some(isBuiltinType) }).toEqual({ id, builtin: true });
      }

      // history, blobs, links, files, grants, keys: not one row changed
      expect(after.untouched).toEqual(before.untouched);
      expect(JSON.parse(after.untouched.note_versions).length).toBe(JSON.parse(before.untouched.note_versions).length);

      // the only values that leave a live record are the three deprecated settings keys (§10), and only from settings
      expect(droppedAll).toEqual(v === "studio" ? ["parachute.bar"] : []);
    });
  }

  test("home: user types keep their fields, parents and indexed columns; a parent-only name becomes a type", () => {
    const { db, meta: m } = migrate("home");
    const type = (name: string) => db.prepare("SELECT fields, parents, origin, hidden FROM types WHERE name = ?").get(name) as
      | { fields: string; parents: string; origin: string; hidden: number }
      | null;
    expect(JSON.parse(type("project")!.fields)).toEqual({
      status: { type: "string", enum: ["active", "paused", "done"], indexed: true, strict: true },
      due: { type: "date" },
    });
    expect(JSON.parse(type("project")!.parents)).toEqual(["area"]);
    expect(type("area")).not.toBeNull();
    expect(JSON.parse(type("novel")!.parents)).toEqual(["book"]);
    // a skill subtype keeps its own name, gains parachute/skill, and no longer names `skill` as a parent
    expect(JSON.parse(type("agent-skill")!.parents)).toEqual([]);
    expect(type("skill")).toBeNull();
    // plain labels stay plain tags
    for (const t of ["idea", "pinned", "capture", "health/food"]) {
      expect(type(t)).toBeNull();
      expect(db.prepare("SELECT 1 FROM tags WHERE name = ?").get(t)).not.toBeNull();
    }
    // the indexed columns still answer
    expect(db.prepare("SELECT id FROM notes WHERE meta_status = 'paused'").all()).toEqual([{ id: m.ids.project }]);
    expect(db.prepare("SELECT id FROM notes WHERE meta_rating = 4").all()).toEqual([{ id: m.ids.novel }]);
    expect(JSON.parse((db.prepare("SELECT declarer_tags FROM indexed_fields WHERE field = 'status'").get() as { declarer_tags: string }).declarer_tags)).toEqual(["project"]);
    // the skill, its supporting file and the subtype's record are all skills now
    for (const k of ["skill", "skillFile", "agentSkill"]) expect(migrate("home").after.types.get(m.ids[k]!)).toContain("parachute/skill");
  });

  test("studio: the signed approval and the carried Allow survive byte for byte and still verify", () => {
    const { before, after, meta: m } = migrate("studio");
    const hex = (h: string) => Uint8Array.from(Buffer.from(h, "hex"));
    const verify = (ev: { id: string; pubkey: string; created_at: number; kind: number; tags: string[][]; content: string; sig: string }) => {
      const id = createHash("sha256").update(JSON.stringify([0, ev.pubkey, ev.created_at, ev.kind, ev.tags, ev.content])).digest("hex");
      return id === ev.id && schnorr.verify(hex(ev.sig), hex(ev.id), hex(ev.pubkey));
    };

    const oldApproval = parse(before.notes.get(m.ids.approval!)!.metadata);
    const newApproval = parse(after.notes.get(m.ids.approval!)!.metadata);
    expect(after.types.get(m.ids.approval!)).toEqual(["parachute/approval"]);
    expect(verify(oldApproval.approval as any)).toBe(true);
    expect(verify(newApproval.event as any)).toBe(true);
    expect(JSON.stringify(newApproval.event)).toBe(JSON.stringify(oldApproval.approval));
    expect(newApproval.subject).toBe((oldApproval.approval as any).tags[0][1]);
    // the app's hash input (the old record shape) is identical through unshape(reshape(x))
    const oldRecord = { types: [], tags: ["parachute-approval"], fields: oldApproval, path: before.notes.get(m.ids.approval!)!.path };
    const round = unshape({ ...reshape(oldRecord), path: oldRecord.path });
    expect(JSON.stringify(round.fields.approval)).toBe(JSON.stringify(oldApproval.approval));
    expect(JSON.stringify(unshape({ types: ["parachute/approval"], tags: [], fields: newApproval }).fields.approval)).toBe(
      JSON.stringify(oldApproval.approval),
    );

    const oldAllowed = parse(before.notes.get(m.ids.allowed!)!.metadata);
    const newAllowed = parse(after.notes.get(m.ids.allowed!)!.metadata);
    expect(after.types.get(m.ids.allowed!)).toEqual(["parachute/allowed"]);
    expect(JSON.stringify(unshape({ types: ["parachute/allowed"], tags: [], fields: newAllowed }).fields.allowed)).toBe(
      JSON.stringify(oldAllowed.allowed),
    );
    const s = (oldAllowed.allowed as any).subject;
    expect(newAllowed.subject).toBe(`${s.hub}|${s.vault}|${s.record}|${s.applet}`);
    // the Allow still names the applet's code as it is now
    const applet = after.notes.get(m.ids.applet!)!;
    expect(newAllowed.code).toBe(`tsx:${createHash("sha256").update(applet.content, "utf8").digest("hex")}`);
    expect(JSON.parse((newApproval.event as any).content).code).toBe(newAllowed.code);
  });

  test("studio and desk: records that don't fit are held whole, with was and why, and a was/why of their own kept", () => {
    const st = migrate("studio");
    const held = (m: Migrated, key: string) => {
      const id = m.meta.ids[key]!;
      expect({ key, types: m.after.types.get(id) }).toEqual({ key, types: ["parachute/held"] });
      return { before: parse(m.before.notes.get(id)!.metadata), after: parse(m.after.notes.get(id)!.metadata) };
    };
    const clash = held(st, "heldClash");
    expect(clash.after.was).toBe("parachute/applet");
    expect(clash.after.why).toContain("name");
    expect(clash.after.applet).toEqual(clash.before.applet);
    expect(clash.after.name).toBe("Name on the record");

    const stray = held(st, "heldStray");
    expect(stray.after.was).toBe("parachute/approval");
    expect(JSON.stringify(stray.after.approval)).toBe(JSON.stringify(stray.before.approval));

    const draft = held(st, "heldWasWhy");
    expect(draft.after.was).toBe("parachute/setup");
    expect(draft.after.why).toContain("contract");
    expect(draft.after.before_held).toEqual({ was: "draft one", why: "trying the bar" });
    expect(draft.after.bundle).toEqual(draft.before.bundle);

    const desk = migrate("desk");
    const bad = held(desk, "badView");
    expect(bad.after.was).toBe("parachute/view");
    expect(bad.after.query).toBe(bad.before.query);
    expect(bad.after.kind).toBe("list");

    // and the view pack's good views are parachute/view with the documented translation
    const board = parse(desk.after.notes.get(desk.meta.ids.board!)!.metadata);
    expect(board).toEqual({
      layout: "board",
      group: "status",
      sort: { by: "updated_at", dir: "asc" },
      where: [
        { field: "tag", op: "eq", value: "draft" },
        { field: "tag", op: "not_in", value: ["archived"] },
      ],
    });
    expect(desk.after.types.get(desk.meta.ids.list!)).toEqual(["parachute/view"]);
    expect(desk.after.plainTags.get(desk.meta.ids.list!)).toEqual(["pinned"]);
  });

  test("reshape's own holds (a blob/top-level clash, a cut-off view query) keep a record's own was and why too", () => {
    const clash = reshape({
      tags: ["applet"],
      extension: "tsx",
      fields: { applet: { contract: 2, id: "x", name: "A" }, name: "B", was: "mine", why: 3 },
    });
    expect(clash.types).toEqual(["parachute/held"]);
    expect(clash.fields).toMatchObject({ was: "parachute/applet", before_held: { was: "mine", why: 3 }, name: "B" });
    const view = reshape({ tags: ["view"], fields: { kind: "list", query: "{", was: "parachute/view" } }, { isCoreViewPack: true });
    expect(view.types).toEqual(["parachute/held"]);
    // the same `was` it would have set: nothing of its own to keep
    expect(view.fields.before_held).toBeUndefined();
    expect(view.fields.was).toBe("parachute/view");
  });

  for (const v of VAULTS) {
    test(`${v}: a second initSchema, and migrateToV34 run again, change nothing`, () => {
      const db = load(v);
      initSchema(db);
      const once = dumpDigest(db);
      initSchema(db);
      expect(dumpDigest(db)).toBe(once);
      migrateToV34(db);
      expect(dumpDigest(db)).toBe(once);
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------
// Scoped reads, end to end: the vault opened the way the server opens it (which migrates it), read through the
// scoped MCP tools with the vault's private_tags in force, against the set 0.9.0 returned for the same scope.
// ---------------------------------------------------------------------------------------------------------------

describe("schema 34: a scoped key or door grant reads the same records before and after", () => {
  beforeAll(() => clearVaultStoreCache());
  afterAll(() => {
    clearVaultStoreCache();
    for (const v of VAULTS) rmSync(vaultDir(v), { recursive: true, force: true });
  });

  function open(v: VaultName, m: FixtureMeta) {
    rmSync(vaultDir(v), { recursive: true, force: true });
    mkdirSync(vaultDir(v), { recursive: true });
    const db = new Database(vaultDbPath(v));
    db.exec(sql(v));
    db.close();
    writeVaultConfig({ name: v, api_keys: [], created_at: "2026-11-01T09:00:00.000Z", ...(m.private_tags.length ? { private_tags: m.private_tags } : {}) });
    return getVaultStore(v);
  }

  const auth = (v: string, scoped: string[]): AuthResult =>
    ({
      permission: "read",
      scopes: [`vault:${v}:read`],
      legacyDerived: false,
      scoped_tags: scoped,
      vault_name: null,
      caller_jti: null,
      actor: "reader",
      via: "key:scoped",
    }) as AuthResult;

  async function visible(v: string, scoped: string[]): Promise<string[]> {
    const tool = generateScopedMcpTools(v, auth(v, scoped)).find((t) => t.name === "query-notes")!;
    const res: any = await tool.execute({ limit: 500, include_content: false, include_hidden: true });
    const notes = Array.isArray(res) ? res : (res?.notes ?? []);
    return notes.map((n: any) => n.id).sort();
  }

  for (const v of VAULTS) {
    test(`${v}: every scope 0.9.0 recorded`, async () => {
      const m = meta(v);
      const store = open(v, m);
      expect((store.db.prepare("SELECT MAX(version) AS v FROM schema_version").get() as { v: number }).v).toBe(SCHEMA_VERSION);
      // A record held by the migration is no longer the platform type its old name meant, so a scope that reached it
      // only by that old name no longer does. Named here so any other difference fails.
      const heldIds = new Set(
        (store.db.prepare("SELECT note_id FROM record_types WHERE type_name = 'parachute/held'").all() as { note_id: string }[]).map((r) => r.note_id),
      );
      const lost = new Set<string>();
      for (const s of m.scopes) {
        let scoped = s.scoped_tags;
        if (s.grant) {
          const g = getGrant(store.db, s.grant);
          expect(g).not.toBeNull();
          scoped = grantReach(g!).types;
          expect(scoped).toEqual(s.scoped_tags);
        }
        const got = await visible(v, scoped);
        const lostToHold = s.visible.filter((id) => !got.includes(id) && heldIds.has(id));
        expect({ scope: s.grant ?? scoped, got }).toEqual({ scope: s.grant ?? scoped, got: s.visible.filter((id) => !lostToHold.includes(id)) });
        for (const id of lostToHold) lost.add(id);
      }
      // exactly these: the applet whose manifest and record disagree (reached by `applet`), the view whose query is
      // cut off (reached by `view`)
      const expectLost = { home: [], studio: [m.ids.heldClash], desk: [m.ids.badView] }[v];
      expect([...lost].sort()).toEqual(expectLost.sort());
    });
  }
});
