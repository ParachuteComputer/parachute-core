/**
 * Unit tests for the shared, `workerd`-safe live subscription engine in
 * `packages/vault/core/src/live/` (T-700 Pass 2 PR K-4).
 *
 * Covers:
 *   1. Workerd import & global boundary (`core/src/live/` has zero `bun:*`/`node:*`
 *      imports, zero external package imports, zero escapes outside `core/src/`,
 *      and zero Node/Bun globals such as `Buffer`/`process`/`setImmediate`).
 *   2. Subscribe-query validation (`snapshot=full|none|bogus`, `include_body=false`,
 *      `include_content=false`, `tag`/`type`/`path_prefix` filters, unsupported rejects).
 *   3. `LiveSink` fan-out (upsert, remove on delete, remove on leaving tag scope for
 *      a narrowed key seeded via ids-only query, `include_body=false` stripping bodies
 *      on BOTH snapshot and live upserts, `type=` live filtering, `attachment.transcribed`
 *      delivery, dead-sink cleanup, grant revocation).
 *   4. Full-snapshot 5,000-record ceiling (`MAX_FULL_SNAPSHOT_RECORDS = 5000`,
 *      exact count cap, `{ ..., done: true, truncated: true }` on overflow, omitted
 *      when within ceiling).
 *   5. Whole-vault `snapshot=none` performs zero SQLite note/body reads; narrowed
 *      `snapshot=none` (tag-scoped and skills-pinned) seeds via ids-only SQL (zero
 *      content reads) and accurately emits `remove` when a record leaves scope.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AttachmentTranscribedEvent } from "../hooks.ts";
import { SqliteStore } from "../store.ts";
import {
  buildLiveMatcher,
  buildSnapshotFrames,
  createWsLiveSink,
  LiveHub,
  listMatchingNoteIds,
  MAX_FULL_SNAPSHOT_RECORDS,
  prepareLiveSubscription,
  seedHeldNoteIds,
  SNAPSHOT_NONE_FRAME,
  validateWsSubscribeQuery,
  WS_CLOSE,
  type LiveSink,
} from "./index.ts";

const OWNER = { skillAuthority: "caller-may" as const };
const LIVE_DIR = import.meta.dir;
const CORE_SRC_DIR = resolve(LIVE_DIR, "..");

const NODE_BUILTINS = new Set<string>([
  ...builtinModules,
  ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
]);

function walkNonTestTs(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkNonTestTs(full));
    else if (
      entry.isFile() &&
      entry.name.endsWith(".ts") &&
      !entry.name.endsWith(".test.ts") &&
      !entry.name.endsWith(".spec.ts")
    ) {
      out.push(full);
    }
  }
  return out.sort();
}

function makeTestSink() {
  const frames: Array<Record<string, unknown>> = [];
  const rawFrames: string[] = [];
  let closed: { code?: number; reason?: string } | null = null;
  let alive = true;
  const sink: LiveSink = {
    send(frame: string): boolean {
      if (!alive) return false;
      rawFrames.push(frame);
      frames.push(JSON.parse(frame) as Record<string, unknown>);
      return true;
    },
    close(code?: number, reason?: string): void {
      alive = false;
      closed = { code, reason };
    },
  };
  return {
    sink,
    frames,
    rawFrames,
    get closed() {
      return closed;
    },
    kill() {
      alive = false;
    },
  };
}

let db: Database;
let store: SqliteStore;

beforeEach(() => {
  db = new Database(":memory:");
  store = new SqliteStore(db);
});

afterEach(() => {
  db.close();
});

describe("core/src/live/ import boundary (workerd safety)", () => {
  test("every non-test .ts file under core/src/live/ has zero bun:*/node:* imports, escapes, or host globals", () => {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const files = walkNonTestTs(LIVE_DIR);
    expect(files.length).toBeGreaterThanOrEqual(5);

    const violations: string[] = [];
    const hostGlobals = [
      /(?<![.\w$])(?:Buffer|Bun|process|global|__dirname|__filename|setImmediate)(?![\w$])/,
      /(?<![.\w$])require\s*\(/,
      /\bimport\.meta\.(?:dir|dirname|file|filename|path|require|main)\b/,
    ];

    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const relFile = relative(CORE_SRC_DIR, file);
      const specs = new Set<string>(transpiler.scanImports(source).map((i) => i.path));
      const noComments = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "");
      for (const m of noComments.matchAll(/\b(?:import|export)\s+(?:type\s+)?(?:[\s\S]*?\s+from\s+)["']([^"']+)["']/g)) {
        if (m[1]) specs.add(m[1]);
      }
      for (const spec of specs) {
        if (spec === "bun" || spec.startsWith("bun:") || spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
          violations.push(`${relFile}: forbidden built-in "${spec}"`);
          continue;
        }
        if (!spec.startsWith("./") && !spec.startsWith("../")) {
          violations.push(`${relFile}: forbidden non-relative import "${spec}"`);
          continue;
        }
        const target = resolve(dirname(file), spec);
        const relTarget = relative(CORE_SRC_DIR, target);
        if (relTarget === "" || relTarget.startsWith("..") || isAbsolute(relTarget)) {
          violations.push(`${relFile}: import escapes core/src/ ("${spec}")`);
          continue;
        }
        const tsTarget = target.endsWith(".js") ? `${target.slice(0, -3)}.ts` : `${target}.ts`;
        if (!existsSync(target) && !existsSync(tsTarget)) {
          violations.push(`${relFile}: missing target "${spec}"`);
        }
      }
      const blanked = noComments.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, (m) => m[0]! + m[0]!);
      for (const re of hostGlobals) {
        if (re.test(blanked)) violations.push(`${relFile}: forbidden host global ${re.source}`);
      }
    }

    expect(violations).toEqual([]);
  });
});

describe("validateWsSubscribeQuery", () => {
  const at = (qs: string) => validateWsSubscribeQuery(new URL(`https://vault.local/vault/v/api/subscribe${qs}`));

  test("parses snapshot=full, snapshot=none, omitted default, and rejects bogus values", async () => {
    const def = at("?tag=chat");
    expect("error" in def).toBe(false);
    if (!("error" in def)) {
      expect(def.snapshotNone).toBe(false);
      expect(def.snapshotMode).toBe("full");
    }

    const full = at("?tag=chat&snapshot=full");
    expect("error" in full).toBe(false);
    if (!("error" in full)) {
      expect(full.snapshotNone).toBe(false);
      expect(full.snapshotMode).toBe("full");
    }

    const none = at("?tag=chat&snapshot=none");
    expect("error" in none).toBe(false);
    if (!("error" in none)) {
      expect(none.snapshotNone).toBe(true);
      expect(none.snapshotMode).toBe("none");
    }

    for (const bad of ["bogus", "None", "true", ""]) {
      const res = at(`?snapshot=${encodeURIComponent(bad)}`);
      expect("error" in res).toBe(true);
      if ("error" in res) {
        expect(res.error.status).toBe(400);
        const body = (await res.error.json()) as Record<string, unknown>;
        expect(body.code).toBe("INVALID_QUERY");
        expect(body.field).toBe("snapshot");
        expect(body.got).toBe(bad);
      }
    }
  });

  test("supports include_body=false and include_content=false as lean opt-ins", () => {
    const def = at("?tag=chat");
    expect("error" in def ? null : def.includeContent).toBe(true);

    const bodyFalse = at("?tag=chat&include_body=false");
    expect("error" in bodyFalse ? null : bodyFalse.includeContent).toBe(false);

    const bodyZero = at("?tag=chat&include_body=0");
    expect("error" in bodyZero ? null : bodyZero.includeContent).toBe(false);

    const bodyTrue = at("?tag=chat&include_body=true");
    expect("error" in bodyTrue ? null : bodyTrue.includeContent).toBe(true);

    const contentFalse = at("?tag=chat&include_content=false");
    expect("error" in contentFalse ? null : contentFalse.includeContent).toBe(false);
  });

  test("parses tag, type, and path_prefix filters and rejects unsupported queries", async () => {
    const ok = at("?tag=work&type=meeting&path_prefix=Notes/");
    expect("error" in ok).toBe(false);
    if (!("error" in ok)) {
      expect(ok.queryOpts.tags).toEqual(["work"]);
      expect(ok.queryOpts.types).toEqual(["meeting"]);
      expect(ok.queryOpts.pathPrefix).toBe("Notes/");
    }

    for (const qs of ["?search=hello", "?near[note_id]=abc", "?cursor=tok", "?has_links=true"]) {
      const bad = at(qs);
      expect("error" in bad).toBe(true);
      if ("error" in bad) {
        expect(bad.error.status).toBe(400);
        const body = (await bad.error.json()) as Record<string, unknown>;
        expect(body.code).toBe("UNSUPPORTED_SUBSCRIPTION_QUERY");
      }
    }
  });
});

describe("snapshot=none and ids-only seeding", () => {
  test("whole-vault snapshot=none performs ZERO SQLite note/body reads and emits SNAPSHOT_NONE_FRAME", async () => {
    await store.createNote("secret body 1", { tags: ["chat"], ...OWNER });
    await store.createNote("secret body 2", { tags: ["other"], ...OWNER });

    let queryNotesCalls = 0;
    const origQueryNotes = store.queryNotes.bind(store);
    (store as unknown as { queryNotes: typeof store.queryNotes }).queryNotes = async (opts) => {
      queryNotesCalls++;
      return origQueryNotes(opts);
    };

    const sqlStatements: string[] = [];
    const origPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      sqlStatements.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare;

    try {
      const prepared = await prepareLiveSubscription({
        store,
        queryOpts: {},
        includeContent: true,
        snapshotNone: true,
        tagScopeRaw: null,
        privateTags: [],
      });

      expect(prepared.frames).toEqual([SNAPSHOT_NONE_FRAME]);
      expect(JSON.parse(prepared.frames[0]!)).toEqual({
        type: "snapshot",
        mode: "none",
        notes: [],
        done: true,
      });
      expect(prepared.heldIds).toEqual([]);
      expect(prepared.truncated).toBe(false);
      expect(queryNotesCalls).toBe(0);
      expect(sqlStatements).toEqual([]);
    } finally {
      (store as unknown as { queryNotes: typeof store.queryNotes }).queryNotes = origQueryNotes;
      (db as unknown as { prepare: typeof db.prepare }).prepare = origPrepare;
    }
  });

  test("narrowed tag-scoped snapshot=none seeds heldIds via ids-only SQL (zero bodies read) and emits remove on leaving scope", async () => {
    const inScopeNote = await store.createNote("very large body that must not be read", {
      tags: ["work/eng", "shared"],
      ...OWNER,
    });
    const outScopeNote = await store.createNote("sales body", {
      tags: ["work/sales", "shared"],
      ...OWNER,
    });

    let queryNotesCalls = 0;
    const origQueryNotes = store.queryNotes.bind(store);
    (store as unknown as { queryNotes: typeof store.queryNotes }).queryNotes = async (opts) => {
      queryNotesCalls++;
      return origQueryNotes(opts);
    };

    const sqlStatements: string[] = [];
    const origPrepare = db.prepare.bind(db);
    (db as unknown as { prepare: typeof db.prepare }).prepare = ((sql: string) => {
      sqlStatements.push(sql);
      return origPrepare(sql);
    }) as typeof db.prepare;

    let prepared: Awaited<ReturnType<typeof prepareLiveSubscription>>;
    try {
      prepared = await prepareLiveSubscription({
        store,
        queryOpts: {},
        includeContent: true,
        snapshotNone: true,
        tagScopeRaw: ["work/eng"],
        privateTags: [],
      });
    } finally {
      (store as unknown as { queryNotes: typeof store.queryNotes }).queryNotes = origQueryNotes;
      (db as unknown as { prepare: typeof db.prepare }).prepare = origPrepare;
    }

    expect(prepared.frames).toEqual([SNAPSHOT_NONE_FRAME]);
    expect(prepared.heldIds).toEqual([inScopeNote.id]);
    expect(prepared.heldIds).not.toContain(outScopeNote.id);
    // Must NEVER call queryNotes or select note bodies (`content` / `SELECT * FROM notes`).
    expect(queryNotesCalls).toBe(0);
    expect(sqlStatements.some((s) => /SELECT\s+\*\s+FROM\s+notes|\bcontent\b/i.test(s))).toBe(false);
    expect(sqlStatements.some((s) => /SELECT\s+n\.id\s+FROM\s+notes\s+n/i.test(s))).toBe(true);

    // Wire into LiveHub and prove leaving scope emits `remove` ONLY for the held note.
    const hub = new LiveHub();
    const rec = makeTestSink();
    hub.register({
      vaultName: "v",
      matcher: prepared.matcher,
      tagScopeAllowed: prepared.tagScopeAllowed,
      tagScopeRaw: ["work/eng"],
      sink: rec.sink,
      heldIds: prepared.heldIds,
      lean: prepared.lean,
      tracksFlush: false,
      countsTowardCap: false,
    });

    // Remove the scoped tag and update the note → must emit remove{id}.
    await store.untagNote(inScopeNote.id, ["work/eng"], OWNER);
    const moved = (await store.updateNote(inScopeNote.id, { content: "moved out", ...OWNER }))!;
    hub.dispatchNoteEvent("updated", moved, store, { vaultName: "v", privateTags: [] });

    expect(rec.frames).toEqual([{ type: "remove", id: inScopeNote.id }]);

    // Updating the out-of-scope note that was NEVER held must stay completely silent.
    const salesUpdated = (await store.updateNote(outScopeNote.id, { content: "still hidden", ...OWNER }))!;
    hub.dispatchNoteEvent("updated", salesUpdated, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames).toHaveLength(1);
  });

  test("narrowed skills-pinned snapshot=none seeds only non-skill IDs via ids-only query", async () => {
    const normal = await store.createNote("plain note", { tags: ["chat"], ...OWNER });
    const skill = await store.createNote("skill body", { types: ["parachute/skill"], ...OWNER });

    const prepared = await prepareLiveSubscription({
      store,
      queryOpts: {},
      includeContent: true,
      snapshotNone: true,
      tagScopeRaw: null,
      skillsPin: "none",
      privateTags: [],
    });

    expect(prepared.frames).toEqual([SNAPSHOT_NONE_FRAME]);
    expect(prepared.heldIds).toContain(normal.id);
    expect(prepared.heldIds).not.toContain(skill.id);
  });

  test("listMatchingNoteIds and seedHeldNoteIds honor tag filters, private_tags, and path_prefix", async () => {
    const keep = await store.createNote("keep", { path: "Work/a", tags: ["mine"], ...OWNER });
    const priv = await store.createNote("priv", { path: "Work/b", tags: ["mine", "secret"], ...OWNER });
    const otherPath = await store.createNote("other", { path: "Home/c", tags: ["mine"], ...OWNER });

    const allWorkIds = listMatchingNoteIds(db, { pathPrefix: "Work/" });
    expect(allWorkIds.sort()).toEqual([keep.id, priv.id].sort());

    const prepared = await prepareLiveSubscription({
      store,
      queryOpts: { pathPrefix: "Work/" },
      includeContent: true,
      snapshotNone: true,
      tagScopeRaw: ["mine"],
      privateTags: ["secret"],
    });
    expect(prepared.heldIds).toEqual([keep.id]);

    // Cloud DO wake path: direct call to seedHeldNoteIds produces the exact same ID set.
    const reseeded = await seedHeldNoteIds(store, { pathPrefix: "Work/" }, {
      tagScopeAllowed: prepared.tagScopeAllowed,
      tagScopeRaw: ["mine"],
      skillsPin: null,
    });
    expect(reseeded).toEqual([keep.id]);
    expect(reseeded).not.toContain(otherPath.id);
  });
});

describe("LiveSink fan-out", () => {
  test("upsert, remove on delete, lean include_body=false on snapshot + live updates, and tag scrubbing", async () => {
    const existing = await store.createNote("# Initial title\n\ninitial full body", {
      tags: ["mine", "hidden-co-tag"],
      ...OWNER,
    });

    const parsed = validateWsSubscribeQuery(
      new URL("https://vault.local/vault/v/api/subscribe?include_body=false"),
    );
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;

    const prepared = await prepareLiveSubscription({
      store,
      queryOpts: parsed.queryOpts,
      includeContent: parsed.includeContent,
      snapshotNone: parsed.snapshotNone,
      tagScopeRaw: ["mine"],
      privateTags: [],
    });

    // Snapshot stripped body and scrubbed out-of-scope co-tag.
    const snapFrame = JSON.parse(prepared.frames[0]!) as { type: string; notes: Array<Record<string, unknown>>; done: boolean };
    expect(snapFrame.type).toBe("snapshot");
    expect(snapFrame.done).toBe(true);
    expect(snapFrame.notes).toHaveLength(1);
    expect(snapFrame.notes[0]!.id).toBe(existing.id);
    expect(snapFrame.notes[0]!.content).toBeUndefined();
    expect(snapFrame.notes[0]!.displayTitle).toBe("Initial title");
    expect(snapFrame.notes[0]!.tags).toEqual(["mine"]);

    const hub = new LiveHub();
    const rec = makeTestSink();
    hub.register({
      vaultName: "v",
      matcher: prepared.matcher,
      tagScopeAllowed: prepared.tagScopeAllowed,
      tagScopeRaw: ["mine"],
      sink: rec.sink,
      heldIds: prepared.heldIds,
      lean: prepared.lean,
      tracksFlush: false,
      countsTowardCap: false,
    });

    // Live create → lean upsert (no body, scrubbed tags).
    const created = await store.createNote("# Live note\n\nlive body", {
      tags: ["mine", "hidden-co-tag"],
      ...OWNER,
    });
    hub.dispatchNoteEvent("created", created, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames).toHaveLength(1);
    expect(rec.frames[0]!.type).toBe("upsert");
    const liveNote = rec.frames[0]!.note as Record<string, unknown>;
    expect(liveNote.id).toBe(created.id);
    expect(liveNote.content).toBeUndefined();
    expect(liveNote.displayTitle).toBe("Live note");
    expect(liveNote.tags).toEqual(["mine"]);

    // Live update → lean upsert with updated displayTitle.
    const updated = await store.updateNote(created.id, { content: "# Edited title\n\nnew body", ...OWNER });
    hub.dispatchNoteEvent("updated", updated, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames).toHaveLength(2);
    const editedNote = rec.frames[1]!.note as Record<string, unknown>;
    expect(editedNote.content).toBeUndefined();
    expect(editedNote.displayTitle).toBe("Edited title");

    // Delete of visible note → remove{id}.
    hub.dispatchNoteEvent("deleted", { id: created.id, tags: ["mine"] }, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames[2]).toEqual({ type: "remove", id: created.id });

    // Delete of out-of-scope note never held → silent (zero id leak).
    hub.dispatchNoteEvent("deleted", { id: "never-held-hidden-id", tags: ["other"] }, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames).toHaveLength(3);
  });

  test("type= filter matches typed records in snapshot and live updates", async () => {
    await store.upsertTagRecord("meeting", {
      description: "Meeting type",
      fields: { topic: { type: "string" } },
    });
    const m1 = await store.createNote("standup", { types: ["meeting"], ...OWNER });
    const other = await store.createNote("plain", { tags: ["chat"], ...OWNER });

    const parsed = validateWsSubscribeQuery(new URL("https://vault.local/vault/v/api/subscribe?type=meeting"));
    expect("error" in parsed).toBe(false);
    if ("error" in parsed) return;

    const prepared = await prepareLiveSubscription({
      store,
      queryOpts: parsed.queryOpts,
      includeContent: parsed.includeContent,
      snapshotNone: parsed.snapshotNone,
      tagScopeRaw: null,
      privateTags: [],
    });
    const snapNotes = prepared.frames.flatMap((f) => (JSON.parse(f) as { notes: Array<{ id: string }> }).notes);
    expect(snapNotes.map((n) => n.id)).toEqual([m1.id]);

    const hub = new LiveHub();
    const rec = makeTestSink();
    hub.register({
      vaultName: "v",
      matcher: prepared.matcher,
      tagScopeAllowed: null,
      tagScopeRaw: null,
      sink: rec.sink,
      lean: false,
      tracksFlush: false,
      countsTowardCap: false,
    });

    hub.dispatchNoteEvent("created", other, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames).toHaveLength(0);

    const m2 = await store.createNote("retro", { types: ["meeting"], ...OWNER });
    hub.dispatchNoteEvent("created", m2, store, { vaultName: "v", privateTags: [] });
    expect(rec.frames).toHaveLength(1);
    expect(rec.frames[0]!.type).toBe("upsert");
    expect((rec.frames[0]!.note as { id: string }).id).toBe(m2.id);
  });

  test("a subscription held to folders without a grant row stays in them, and a deleted record's path is the one it had", async () => {
    const prepared = await prepareLiveSubscription({ store, queryOpts: {}, includeContent: true, snapshotNone: true, tagScopeRaw: ["task"], scopedPaths: ["Todo/"], privateTags: [] });
    const hub = new LiveHub();
    const rec = makeTestSink();
    hub.register({ vaultName: "v", matcher: prepared.matcher, tagScopeAllowed: prepared.tagScopeAllowed, tagScopeRaw: ["task"], sink: rec.sink, lean: false, tracksFlush: false, countsTowardCap: false });
    const ctx = { vaultName: "v", privateTags: [] };
    // the private tags can't be read for one event: nothing is sent, and the folders are kept after it
    hub.dispatchNoteEvent("created", await store.createNote("early", { path: "Todo/early", tags: ["task"], ...OWNER }), store, { vaultName: "v", privateTags: { vaultName: "v", privateTags: () => ({ state: "invalid", reason: "made up" }) } });
    const inside = await store.createNote("in", { path: "Todo/a", tags: ["task"], ...OWNER });
    for (const [content, path] of [["out", "Work/a"], ["none", undefined]] as const) hub.dispatchNoteEvent("created", await store.createNote(content, { ...(path ? { path } : {}), tags: ["task"], ...OWNER }), store, ctx);
    // deleted when it had no path; a record of that id is in the folder by the time it is told
    hub.dispatchNoteEvent("deleted", { id: inside.id, tags: ["task"] }, store, ctx);
    expect(rec.frames).toEqual([]);
    hub.dispatchNoteEvent("created", inside, store, ctx);
    expect(rec.frames.map((f) => f.type)).toEqual(["upsert"]);
  });

  test("delivers attachment.transcribed to matching in-scope subscribers and withholds from out-of-scope/non-matching ones", async () => {
    const voiceNote = await store.createNote("voice memo", { tags: ["work/eng", "voice"], ...OWNER });

    const hub = new LiveHub();
    const inScope = makeTestSink();
    const wrongTagFilter = makeTestSink();
    const outOfScope = makeTestSink();

    hub.register({
      vaultName: "v",
      matcher: await buildLiveMatcher(store, { tags: ["voice"] }),
      tagScopeAllowed: new Set(["work/eng"]),
      tagScopeRaw: ["work/eng"],
      sink: inScope.sink,
      tracksFlush: false,
      countsTowardCap: false,
    });
    hub.register({
      vaultName: "v",
      matcher: await buildLiveMatcher(store, { tags: ["other"] }),
      tagScopeAllowed: null,
      tagScopeRaw: null,
      sink: wrongTagFilter.sink,
      tracksFlush: false,
      countsTowardCap: false,
    });
    hub.register({
      vaultName: "v",
      matcher: await buildLiveMatcher(store, {}),
      tagScopeAllowed: new Set(["work/sales"]),
      tagScopeRaw: ["work/sales"],
      sink: outOfScope.sink,
      tracksFlush: false,
      countsTowardCap: false,
    });

    const event: AttachmentTranscribedEvent = {
      vault: "v",
      note_id: voiceNote.id,
      note_path: voiceNote.path ?? null,
      attachment_id: "att-1",
      path: "audio/memo.wav",
      mime_type: "audio/wav",
      status: "done",
      transcribe_diarize: "done",
      audio_seconds: 12.5,
      source: "worker",
    };

    await hub.dispatchAttachmentTranscribed(event, store, { vaultName: "v", privateTags: [] });

    expect(inScope.frames).toEqual([{ type: "attachment.transcribed", ...event }]);
    expect(wrongTagFilter.frames).toHaveLength(0);
    expect(outOfScope.frames).toHaveLength(0);
  });

  test("drops dead LiveSinks on send failure and closes grant-revoked subs with 4401", async () => {
    const hub = new LiveHub();
    const dead = makeTestSink();
    const live = makeTestSink();
    const granted = makeTestSink();
    const matcher = await buildLiveMatcher(store, {});

    hub.register({
      vaultName: "v",
      matcher,
      tagScopeAllowed: null,
      tagScopeRaw: null,
      sink: dead.sink,
      tracksFlush: false,
      countsTowardCap: true,
    });
    hub.register({
      vaultName: "v",
      matcher,
      tagScopeAllowed: null,
      tagScopeRaw: null,
      sink: live.sink,
      tracksFlush: false,
      countsTowardCap: true,
    });
    expect(hub.size).toBe(2);

    dead.kill();
    const note = await store.createNote("ping", OWNER);
    hub.dispatchNoteEvent("created", note, store, { vaultName: "v", privateTags: [] });
    expect(hub.size).toBe(1);
    expect(dead.closed).not.toBeNull();
    expect(live.frames).toHaveLength(1);

    // Register a granted sub and verify closeGrant immediately closes it with 4401.
    hub.register({
      vaultName: "v",
      matcher,
      tagScopeAllowed: null,
      tagScopeRaw: null,
      sink: granted.sink,
      grant: "g-1",
      tracksFlush: false,
      countsTowardCap: true,
    });
    expect(hub.size).toBe(2);

    const closedCount = hub.closeGrant("v", "g-1");
    expect(closedCount).toBe(1);
    expect(hub.size).toBe(1);
    expect(granted.closed).toEqual({ code: WS_CLOSE.UNAUTHORIZED, reason: "grant ended" });

    // A sub whose grant is no longer in force is also closed with 4401 on the next dispatch.
    const expiredGrant = makeTestSink();
    hub.register({
      vaultName: "v",
      matcher,
      tagScopeAllowed: null,
      tagScopeRaw: null,
      sink: expiredGrant.sink,
      grant: "g-ended",
      tracksFlush: false,
      countsTowardCap: true,
    });
    hub.dispatchNoteEvent("updated", note, store, { vaultName: "v", privateTags: [] });
    expect(expiredGrant.closed).toEqual({ code: WS_CLOSE.UNAUTHORIZED, reason: "grant ended" });
    expect(expiredGrant.frames).toHaveLength(0);

    // createWsLiveSink returns false on throwing send and swallows close errors.
    const brokenWs = createWsLiveSink({
      send() {
        throw new Error("socket closed");
      },
      close() {
        throw new Error("already closed");
      },
    });
    expect(brokenWs.send("hi")).toBe(false);
    expect(() => brokenWs.close()).not.toThrow();
  });
});

describe("full-snapshot 5,000-record ceiling (MAX_FULL_SNAPSHOT_RECORDS)", () => {
  test("MAX_FULL_SNAPSHOT_RECORDS defaults to 5000", () => {
    expect(MAX_FULL_SNAPSHOT_RECORDS).toBe(5000);
  });

  test("buildSnapshotFrames caps at maxRecords and marks final frame done:true, truncated:true", () => {
    const makeNotes = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        id: `n-${i}`,
        content: `body ${i}`,
        createdAt: "2026-01-01T00:00:00.000Z",
        tags: ["chat"],
        metadata: {},
      }));

    // At the ceiling: NOT truncated (truncated key omitted).
    const atCap = buildSnapshotFrames(makeNotes(5), { maxRecords: 5 });
    expect(atCap).toHaveLength(1);
    const parsedAtCap = JSON.parse(atCap[0]!) as Record<string, unknown>;
    expect(parsedAtCap.done).toBe(true);
    expect(parsedAtCap.truncated).toBeUndefined();
    expect((parsedAtCap.notes as unknown[]).length).toBe(5);

    // Over the ceiling: stops at exact cap, final frame has done: true, truncated: true.
    const overCap = buildSnapshotFrames(makeNotes(9), { maxRecords: 5 });
    const parsedOver = overCap.map((f) => JSON.parse(f) as Record<string, unknown>);
    const totalNotes = parsedOver.flatMap((p) => p.notes as unknown[]);
    expect(totalNotes).toHaveLength(5);
    expect(parsedOver[parsedOver.length - 1]!.done).toBe(true);
    expect(parsedOver[parsedOver.length - 1]!.truncated).toBe(true);

    // Multi-chunk over the ceiling: intermediate frames have done: false and NO truncated; final frame has done: true, truncated: true.
    const multiChunk = buildSnapshotFrames(makeNotes(215), { maxRecords: 205 });
    expect(multiChunk.length).toBeGreaterThan(1);
    const parsedMulti = multiChunk.map((f) => JSON.parse(f) as Record<string, unknown>);
    expect(parsedMulti.slice(0, -1).every((p) => p.done === false && p.truncated === undefined)).toBe(true);
    expect(parsedMulti[parsedMulti.length - 1]!.done).toBe(true);
    expect(parsedMulti[parsedMulti.length - 1]!.truncated).toBe(true);
    expect(parsedMulti.flatMap((p) => p.notes as unknown[])).toHaveLength(205);
  });

  test("prepareLiveSubscription enforces maxFullSnapshotRecords for both whole-vault and narrowed keys", async () => {
    for (let i = 0; i < 8; i++) {
      await store.createNote(`note ${i}`, { tags: ["chat", "mine"], ...OWNER });
    }
    await store.createNote("other vault note", { tags: ["other"], ...OWNER });

    // Whole-vault over cap (8 matching > 5 cap): stops at 5, sets truncated: true.
    const wholeOver = await prepareLiveSubscription({
      store,
      queryOpts: { tags: ["chat"] },
      includeContent: true,
      snapshotNone: false,
      tagScopeRaw: null,
      privateTags: [],
      maxFullSnapshotRecords: 5,
    });
    expect(wholeOver.truncated).toBe(true);
    const wholeLast = JSON.parse(wholeOver.frames[wholeOver.frames.length - 1]!) as Record<string, unknown>;
    expect(wholeLast.done).toBe(true);
    expect(wholeLast.truncated).toBe(true);
    expect(wholeOver.frames.flatMap((f) => (JSON.parse(f) as { notes: unknown[] }).notes)).toHaveLength(5);

    // Whole-vault exact cap (8 matching === 8 cap): NOT truncated.
    const wholeExact = await prepareLiveSubscription({
      store,
      queryOpts: { tags: ["chat"] },
      includeContent: true,
      snapshotNone: false,
      tagScopeRaw: null,
      privateTags: [],
      maxFullSnapshotRecords: 8,
    });
    expect(wholeExact.truncated).toBe(false);
    const exactLast = JSON.parse(wholeExact.frames[wholeExact.frames.length - 1]!) as Record<string, unknown>;
    expect(exactLast.done).toBe(true);
    expect(exactLast.truncated).toBeUndefined();
    expect(wholeExact.frames.flatMap((f) => (JSON.parse(f) as { notes: unknown[] }).notes)).toHaveLength(8);

    // Narrowed tag-scoped key over cap (8 matching > 5 cap): stops at 5, sets truncated: true, holds the 5 delivered IDs.
    const scopedOver = await prepareLiveSubscription({
      store,
      queryOpts: {},
      includeContent: true,
      snapshotNone: false,
      tagScopeRaw: ["mine"],
      privateTags: [],
      maxFullSnapshotRecords: 5,
    });
    expect(scopedOver.truncated).toBe(true);
    expect(scopedOver.heldIds).toHaveLength(5);
    const scopedLast = JSON.parse(scopedOver.frames[scopedOver.frames.length - 1]!) as Record<string, unknown>;
    expect(scopedLast.done).toBe(true);
    expect(scopedLast.truncated).toBe(true);
    expect(scopedOver.frames.flatMap((f) => (JSON.parse(f) as { notes: unknown[] }).notes)).toHaveLength(5);
  });
});
