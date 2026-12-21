/**
 * Query-count regression tests for `runDoctorScan` (T-624).
 *
 *   1. Unscoped `doctor` runs the same small number of statements however many notes, indexed fields or
 *      compact-state hints a vault has, and reads `notes` in one pass.
 *   2. Tag-scoped `doctor` (default and with a `noteTagsInScope` private-tag predicate) loads scope in batched
 *      `note_tags` queries (no per-note lookup), and a narrow scope reads only its notes by id.
 *   3. `near_names` stays exact on hundreds of distinct field names.
 *   4. The one-pass scan keeps the edge cases: `1.0` (real) vs `1` (integer) vs `null` on indexed fields,
 *      overflow tombstones, delta orphans, unknown encodings, compact-state drift on live and deleted notes.
 */
import { describe, it, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { SqliteStore } from "./store.js";
import { runDoctorScan, findMixedTypeIndexedFieldNotes } from "./doctor.js";
import { declareField } from "./indexed-fields.js";
import { hashContent } from "./history.js";
import { encodeDelta } from "./delta.js";
import { rebuildCompactState } from "./history-compact-state.js";

/** A Database subclass that records every prepared/executed SQL statement. */
class CountingDatabase extends Database {
  preparedSql: string[] = [];

  override prepare(sql: string, ...rest: unknown[]): any {
    this.preparedSql.push(sql);
    return (super.prepare as (...args: unknown[]) => unknown)(sql, ...rest);
  }

  override query(sql: string): any {
    this.preparedSql.push(sql);
    return super.query(sql);
  }

  resetCounts(): void {
    this.preparedSql = [];
  }
}

function seedSyntheticVault(opts: {
  notes: number;
  types: number;
  plainTags: number;
  indexedFields: number;
  versionsPerNote: number;
  deletedNotes: number;
}): { db: CountingDatabase; store: SqliteStore } {
  const db = new CountingDatabase(":memory:");
  const store = new SqliteStore(db);
  const now = new Date().toISOString();

  const insertType = db.prepare(
    "INSERT OR IGNORE INTO types (name, description, fields, parents, origin, hidden, created_at, updated_at) VALUES (?, ?, ?, '[]', 'user', 0, ?, ?)",
  );
  const insertTag = db.prepare(
    "INSERT OR IGNORE INTO tags (name, description, created_at, updated_at) VALUES (?, ?, ?, ?)",
  );
  db.exec("BEGIN");
  for (let i = 0; i < opts.types; i++) {
    const name = `type_${String(i).padStart(3, "0")}`;
    const fields: Record<string, unknown> = {
      status: { type: "string", enum: ["open", "done", "archived"] },
      priority: { type: "integer" },
    };
    if (i < opts.indexedFields) {
      fields[`idx_f_${i}`] = { type: "string", indexed: true };
    }
    insertType.run(name, null, JSON.stringify(fields), now, now);
  }
  for (let i = 0; i < opts.plainTags; i++) {
    insertTag.run(`label_${String(i).padStart(3, "0")}`, null, now, now);
  }
  insertTag.run("private", null, now, now);
  db.exec("COMMIT");

  for (let i = 0; i < opts.indexedFields; i++) {
    declareField(db, `idx_f_${i}`, "TEXT", `type_${String(i).padStart(3, "0")}`);
  }

  const insertNote = db.prepare(
    "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, updated_at_ms) VALUES (?, ?, ?, ?, ?, ?, 'md', ?)",
  );
  const insertNoteTag = db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) VALUES (?, ?)");
  const insertRecordType = db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) VALUES (?, ?)");
  const insertBlob = db.prepare(
    "INSERT OR IGNORE INTO note_blobs (hash, content, byte_size, encoding, delta_of) VALUES (?, ?, ?, ?, ?)",
  );
  const insertVer = db.prepare(
    "INSERT INTO note_versions (note_id, version_ix, content_hash, path, metadata, extension, superseded_at, op, content_len, encoding) VALUES (?, ?, ?, ?, '{}', 'md', ?, 'update', ?, NULL)",
  );

  const nowMs = Date.now();
  db.exec("BEGIN");
  for (let i = 0; i < opts.notes; i++) {
    const id = `n_${String(i).padStart(5, "0")}`;
    const path = `items/Item ${i}`;
    const typeIdx = i % opts.types;
    const tagIdx = i % opts.plainTags;
    const meta: Record<string, unknown> = {
      status: i % 2 === 0 ? "open" : "done",
      priority: i === 0 ? "high" : i % 5, // mixed-type non-indexed
      category: i % 10 === 0 ? "retired_tag" : `label_${String(tagIdx % 5).padStart(3, "0")}`,
      ref_item: `items/Item ${(i + 1) % Math.max(2, Math.min(opts.notes, 20))}`,
    };
    if (typeIdx < opts.indexedFields) {
      meta[`idx_f_${typeIdx}`] = `v_${i % 20}`;
    }
    insertNote.run(id, `# Item ${i}\nBody text ${i}`, path, JSON.stringify(meta), now, now, nowMs - i);
    insertRecordType.run(id, `type_${String(typeIdx).padStart(3, "0")}`);
    insertNoteTag.run(id, `label_${String(tagIdx).padStart(3, "0")}`);
    if (i % 7 === 0) insertNoteTag.run(id, "private");
  }

  for (let i = 0; i < opts.notes; i++) {
    const id = `n_${String(i).padStart(5, "0")}`;
    const baseBody = `# Item ${i}\nBase revision body for ${i}.`;
    const baseHash = hashContent(baseBody);
    insertBlob.run(baseHash, baseBody, baseBody.length, null, null);
    for (let v = 0; v < opts.versionsPerNote; v++) {
      let h = baseHash;
      let len = baseBody.length;
      if (v === 1) {
        const revBody = `${baseBody}\nSecond edit`;
        h = hashContent(revBody);
        len = revBody.length;
        const delta = encodeDelta(baseBody, revBody);
        insertBlob.run(h, delta, delta.length, "fossil-delta", baseHash);
      }
      insertVer.run(id, v, h, `items/Item ${i}`, now, len);
    }
  }

  for (let i = 0; i < opts.deletedNotes; i++) {
    const id = `del_${String(i).padStart(4, "0")}`;
    const body = `# Deleted ${i}`;
    const h = hashContent(body);
    insertBlob.run(h, body, body.length, null, null);
    insertVer.run(id, 0, h, `trash/${i}`, now, body.length);
    insertVer.run(id, 1, h, `trash/${i}`, now, body.length);
  }
  db.exec("COMMIT");

  rebuildCompactState(db);
  return { db, store };
}

describe("doctor query complexity (no N+1 regressions)", () => {
  it("unscoped doctor runs an O(1) number of SQL statements regardless of vault scale and indexed-field count", () => {
    const small = seedSyntheticVault({
      notes: 50,
      types: 10,
      plainTags: 10,
      indexedFields: 5,
      versionsPerNote: 3,
      deletedNotes: 5,
    });
    const large = seedSyntheticVault({
      notes: 600,
      types: 60,
      plainTags: 40,
      indexedFields: 35,
      versionsPerNote: 4,
      deletedNotes: 30,
    });

    try {
      small.db.resetCounts();
      const smallReport = runDoctorScan(small.db);
      const smallStmts = [...small.db.preparedSql];

      large.db.resetCounts();
      const largeReport = runDoctorScan(large.db);
      const largeStmts = [...large.db.preparedSql];

      // The statement count must not grow with notes, indexed fields or the compact-state sample
      // (the old scan ran one notes scan per indexed field and one hint query per sampled row).
      expect(largeStmts.length).toBeLessThanOrEqual(smallStmts.length);
      // 27: T-655 added two constant queries (relationship names for near_names, and frozen_links).
      // 28: T-685 added one (every type's fields and parents, for the schema_drift check).
      // 29: one for history_by_type (which types hold the past versions).
      expect(largeStmts.length).toBeLessThanOrEqual(29);

      // One pass over `notes` feeds every per-note check (the history checks' joins and the batched
      // compact-state query don't count: they read notes by id).
      const fullNotesScans = largeStmts.filter((s) => /\bFROM\s+notes\b/i.test(s) && !/\bWHERE\s+id\s+IN\b/i.test(s));
      expect(fullNotesScans.length).toBe(1);

      // Sanity: findings are actually detected on the seeded vault.
      const types = new Set(largeReport.findings.map((f) => f.type));
      expect(types.has("mixed_type_field")).toBe(true);
      expect(types.has("dead_tag_metadata_reference")).toBe(true);
      expect(types.has("declared_reference_gap")).toBe(true);
      expect(types.has("deleted_note_history")).toBe(true);
      expect(types.has("history_storage")).toBe(true);
      expect(smallReport.findings.length).toBeGreaterThan(0);
    } finally {
      small.db.close();
      large.db.close();
    }
  });

  it("tag-scoped doctor (default and with noteTagsInScope private-tag deny) runs O(1) SQL queries with zero per-note lookups", () => {
    const { db } = seedSyntheticVault({
      notes: 500,
      types: 40,
      plainTags: 30,
      indexedFields: 25,
      versionsPerNote: 2,
      deletedNotes: 10,
    });
    try {
      const allowedTags = new Set<string>();
      for (let i = 0; i < 20; i++) allowedTags.add(`type_${String(i).padStart(3, "0")}`);

      // Default scoped run
      db.resetCounts();
      const rep1 = runDoctorScan(db, { allowedTags });
      const stmts1 = [...db.preparedSql];
      expect(stmts1.length).toBeLessThanOrEqual(15);
      expect(stmts1.filter((s) => /WHERE\s+note_id\s*=\s*\?/i.test(s))).toEqual([]);
      expect(rep1.findings.length).toBeGreaterThan(0);

      // Scoped run with private-tag deny predicate
      db.resetCounts();
      const rep2 = runDoctorScan(db, {
        allowedTags,
        noteTagsInScope: (tags) => tags.some((t) => allowedTags.has(t)) && !tags.includes("private"),
      });
      const stmts2 = [...db.preparedSql];
      expect(stmts2.length).toBeLessThanOrEqual(15);
      expect(stmts2.filter((s) => /WHERE\s+note_id\s*=\s*\?/i.test(s))).toEqual([]);
      expect(rep2.findings.length).toBeGreaterThan(0);

      // Narrow scope uses PK-indexed lookup instead of full-scanning `notes`
      db.resetCounts();
      runDoctorScan(db, { allowedTags: new Set(["type_000"]) });
      const stmtsNarrow = [...db.preparedSql];
      expect(stmtsNarrow.some((s) => /\bFROM\s+notes\s+WHERE\s+id\s+IN\b/i.test(s))).toBe(true);
      expect(stmtsNarrow.filter((s) => /\bFROM\s+notes\b(?!\s+WHERE\s+id\s+IN)/i.test(s))).toEqual([]);
    } finally {
      db.close();
    }
  });
});

describe("near_names linear-time bucketing", () => {
  it("handles 500+ distinct field names quickly and accurately preserves near-name and series rules", () => {
    const db = new Database(":memory:");
    new SqliteStore(db);
    try {
      const now = new Date().toISOString();
      const meta: Record<string, number> = {
        // Planted true near-names (deletion, substitution, case-only)
        due_on: 1,
        dueon: 2,
        owner: 3,
        ownar: 4,
        Status: 5,
        status: 6,
        // Planted series exclusions (must NOT be flagged)
        item: 1,
        item1: 2,
        item2: 3,
        "phase-a": 4,
        "phase-b": 5,
        // Short names (<3 chars, must NOT be flagged)
        ax: 1,
        ay: 2,
      };
      // Add 500 distant field names that would make O(N^2) pairwise Levenshtein slow
      for (let i = 0; i < 500; i++) {
        meta[`field_alpha_${String(i).padStart(4, "0")}_zz`] = i;
      }
      db.prepare(
        "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, updated_at_ms) VALUES ('n1', '', 'p/1', ?, ?, ?, 'md', 1)",
      ).run(JSON.stringify(meta), now, now);

      const report = runDoctorScan(db);

      const nearSubjects = report.findings
        .filter((f) => f.type === "near_names")
        .map((f) => f.subject);

      expect(nearSubjects).toContain("dueon, due_on");
      expect(nearSubjects).toContain("ownar, owner");
      expect(nearSubjects).toContain("Status, status");
      // Series and short names excluded
      expect(nearSubjects.some((s) => s.includes("item1") || s.includes("phase-a") || s.includes("ax"))).toBe(false);
    } finally {
      db.close();
    }
  });
});

describe("one-pass accuracy on edge cases", () => {
  it("matches SQLite json_type exactly for 1.0 (real), 1 (integer), and null in indexed fields", () => {
    const db = new Database(":memory:");
    const store = new SqliteStore(db);
    try {
      store.upsertTagRecord("rec", {
        kind: "type",
        fields: {
          txt_idx: { type: "string", indexed: true },
          int_idx: { type: "integer", indexed: true },
        },
      });
      const now = new Date().toISOString();
      const ins = db.prepare(
        "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, updated_at_ms) VALUES (?, '', ?, ?, ?, ?, 'md', 1)",
      );
      ins.run("r1", "p/1", `{"txt_idx": 1.0, "int_idx": null}`, now, now);
      ins.run("r2", "p/2", `{"txt_idx": 42, "int_idx": "oops"}`, now, now);
      ins.run("r3", "p/3", `{"txt_idx": "ok", "int_idx": 3.5}`, now, now);

      // Direct helper agrees with doctor scan
      expect(findMixedTypeIndexedFieldNotes(db, "txt_idx", "TEXT")).toEqual([
        { id: "r1", jt: "real" },
        { id: "r2", jt: "integer" },
      ]);
      expect(findMixedTypeIndexedFieldNotes(db, "int_idx", "INTEGER")).toEqual([
        { id: "r1", jt: "null" },
        { id: "r2", jt: "text" },
      ]);

      const report = runDoctorScan(db);
      const bySub = new Map(
        report.findings.filter((f) => f.type === "mixed_type_indexed_field").map((f) => [f.subject, f]),
      );
      expect(bySub.get("txt_idx")?.detail).toContain("r1 (real), r2 (integer)");
      expect(bySub.get("int_idx")?.detail).toContain("r1 (null), r2 (text)");
    } finally {
      db.close();
    }
  });

  it("detects history_compact_state_drift on both live and deleted notes, overflow tombstones, and orphan/unknown blobs", () => {
    const db = new Database(":memory:");
    new SqliteStore(db);
    try {
      const now = new Date().toISOString();
      db.prepare(
        "INSERT INTO notes (id, content, path, metadata, created_at, updated_at, extension, updated_at_ms) VALUES ('live_1', 'hello', 'p/live', '{}', ?, ?, 'md', 1)",
      ).run(now, now);

      const base = "base content ".repeat(10);
      const rev = base + "v2";
      const hBase = hashContent(base);
      const hRev = hashContent(rev);
      const hOrphanNull = hashContent("orphan-null");
      const hOrphanDepth2 = hashContent("orphan-depth2");
      const hUnknown = hashContent("unknown-enc");
      const delta = encodeDelta(base, rev);

      const insBlob = db.prepare(
        "INSERT INTO note_blobs (hash, content, byte_size, encoding, delta_of) VALUES (?, ?, ?, ?, ?)",
      );
      insBlob.run(hBase, base, base.length, null, null);
      insBlob.run(hRev, delta, delta.length, "fossil-delta", hBase);
      insBlob.run(hOrphanNull, delta, delta.length, "fossil-delta", null);
      insBlob.run(hOrphanDepth2, delta, delta.length, "fossil-delta", hRev);
      insBlob.run(hUnknown, "mystery", 7, "mystery-v99", null);

      const insVer = db.prepare(
        "INSERT INTO note_versions (note_id, version_ix, content_hash, path, metadata, extension, superseded_at, op, content_len, encoding) VALUES (?, ?, ?, ?, '{}', 'md', ?, ?, ?, ?)",
      );
      insVer.run("live_1", 0, hBase, "p/live", now, "update", base.length, null);
      insVer.run("live_1", 1, hRev, "p/live", now, "update", rev.length, null);
      insVer.run("del_1", 0, hBase, "p/del", now, "update", base.length, null);
      insVer.run("del_1", 1, null, "p/del", now, "delete", 2_500_000, "overflow");

      rebuildCompactState(db);
      // Clean state: no drift finding
      expect(runDoctorScan(db).findings.some((f) => f.type === "history_compact_state_drift")).toBe(false);

      // Drift on deleted note's `live` length hint
      db.prepare("UPDATE history_compact_state SET live = live + 1 WHERE note_id = 'del_1'").run();
      const report = runDoctorScan(db);
      const byType = new Map(report.findings.map((f) => [f.type, f]));

      expect(byType.get("history_compact_state_drift")?.detail).toContain("1 of 2 sampled hint rows");
      expect(byType.get("deleted_note_history")?.detail).toContain("1 of these are overflow tombstone(s)");
      expect(byType.get("history_delta_orphan")?.detail).toContain("2 blob(s) are stored as fossil deltas");
      expect(byType.get("history_delta_orphan")?.detail).toContain("1 carry an encoding");
      expect(byType.get("history_storage")?.detail).toContain("live_1");
    } finally {
      db.close();
    }
  });
});
