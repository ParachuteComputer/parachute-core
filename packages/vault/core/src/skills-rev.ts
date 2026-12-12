/**
 * Shared-vault working-rules revisioning, atomic snapshot, write preconditions, and fail-closed `skills_pin`
 * enforcement (T-641, K2).
 *
 * Pure core module: depends only on `bun:sqlite` (or its Durable Object shim) and sibling core helpers, so both the
 * self-hosted box (`packages/vault`) and Parachute Cloud (`workers/vault`, slice C3) run the exact same revision
 * digest, snapshot shape, precondition check, and pin-visibility rule without reimplementing logic.
 */
import type { Database } from "bun:sqlite";
import { hashContent } from "./history.js";
import { canonicalJson } from "./history-import.js";
import { isSkillTags, skillName, skillTypeNames } from "./skills.js";
import { chunkForInClause } from "./sql-in.js";
import { stripTagHash } from "./tag-hierarchy.js";
import { transactionAsync, txnState } from "./txn.js";

/** Explicit sentinel meaning "follow no shared working rules": hides every skill record unconditionally. */
export const SKILLS_PIN_NONE = "none";

/** Canonical SHA-256 hex digest shape (64 lowercase hex characters). */
export const SKILLS_PIN_RE = /^[0-9a-f]{64}$/;

/** Validated `permissions.skills_pin` value: either `"none"` or a 64-char lowercase SHA-256 hex digest. */
export type SkillsPin = string;

/** Canonical hashed representation of one skill record. Never includes volatile read/touch fields (`updated_at`, etc.). */
export interface SkillCanonicalEntry {
  id: string;
  path: string | null;
  extension: string;
  body_sha256: string;
  fields: Record<string, unknown>;
  types: string[];
  attachments: string[];
  /** Outbound links, as `GET /api/skills` returns them: a link the owner adds or drops is a change too. */
  links: Array<{ target_id: string; relationship: string; metadata: Record<string, unknown> }>;
}

export interface SkillSnapshotLink {
  target_id: string;
  target_path: string | null;
  relationship: string;
}

export interface SkillSnapshotItem {
  id: string;
  path: string | null;
  name: string;
  hash: string;
  fields: Record<string, unknown>;
  body: string;
  links: SkillSnapshotLink[];
  updated_at: string | null;
  last_updated_by: string | null;
}

/** One atomic snapshot returned by `GET /api/skills`: `rev` and `skills` come from the same synchronous DB read. */
export interface SkillsSnapshot {
  rev: string;
  skills: SkillSnapshotItem[];
}

/**
 * Thrown when `permissions.skills_pin` is present in a token but malformed (not `"none"` and not 64 lowercase hex
 * characters). Callers MUST fail closed (401) — never coerce to unpinned.
 */
export class MalformedSkillsPinError extends Error {
  readonly code = "MALFORMED_SKILLS_PIN";
  readonly error_type = "invalid_token";
  constructor(message = 'permissions.skills_pin must be "none" or a 64-character lowercase SHA-256 hex digest') {
    super(message);
    this.name = "MalformedSkillsPinError";
  }
}

/**
 * Refused (409 `skills_changed`): a skill write carried `if_skills_rev` that did not match the vault's live `skillsRev`
 * inside the write transaction.
 */
export class SkillsConflictError extends Error {
  readonly code = "SKILLS_CHANGED";
  readonly error_type = "skills_changed";
  readonly status = 409;
  readonly expected_skills_rev: string;
  readonly current_skills_rev?: string;
  readonly hint = "Read the current skills revision (GET /api/skills) and retry with the latest if_skills_rev.";
  constructor(expected: string, current?: string) {
    super(
      current !== undefined
        ? `Skills changed concurrently: expected skills_rev "${expected}", current is "${current}".`
        : `Skills changed concurrently: expected skills_rev "${expected}" does not match.`,
    );
    this.name = "SkillsConflictError";
    this.expected_skills_rev = expected;
    if (current !== undefined) this.current_skills_rev = current;
  }
}

/** True when `value` is `"none"` or a 64-char lowercase hex SHA-256 digest. */
export function isValidSkillsPin(value: unknown): value is SkillsPin {
  return value === SKILLS_PIN_NONE || (typeof value === "string" && SKILLS_PIN_RE.test(value));
}

/**
 * Parse `permissions.skills_pin` fail-closed.
 * - Key absent (or `undefined`): returns `null` (unpinned: personal vault / solo connection, unchanged behavior).
 * - `"none"` or 64 lowercase hex chars: returns that pin string.
 * - Anything else when key is present (including `null`, `""`, uppercase hex, non-string): throws {@link MalformedSkillsPinError}.
 */
export function parseSkillsPin(permissions: Record<string, unknown> | undefined): SkillsPin | null {
  if (!permissions || !("skills_pin" in permissions) || permissions.skills_pin === undefined) return null;
  const raw = permissions.skills_pin;
  if (isValidSkillsPin(raw)) return raw;
  throw new MalformedSkillsPinError();
}

/** True when `value` is a non-empty string acceptable as an `if_skills_rev` precondition value. */
export function isValidIfSkillsRev(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

const asciiCompare = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
  } catch {
    // malformed metadata falls back to empty object (matches core/src/notes.ts)
  }
  return {};
}

interface SkillNoteRow {
  id: string;
  content: string | null;
  path: string | null;
  metadata: string | null;
  extension: string | null;
  created_at: string | null;
  updated_at: string | null;
  created_by: string | null;
  last_updated_by: string | null;
}

interface AttachmentRow {
  id: string;
  note_id: string;
  path: string;
  mime_type: string;
  metadata: string | null;
}

/** Resolve a skill record's display/slug name, matching `skill-files.ts` precedence. */
function resolveSkillDisplayName(path: string | null, fields: Record<string, unknown>, body: string, id: string): string {
  const front = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(body)?.[1];
  if (front !== undefined && /^description:/m.test(front)) {
    const own = /^name:[ \t]*["']?([^"'#\r\n]+?)["']?[ \t]*(?:#.*)?$/m.exec(front)?.[1];
    if (own && own.trim().length > 0) return own.trim();
  }
  if (typeof fields.name === "string" && fields.name.trim().length > 0) return fields.name.trim();
  if (path) return skillName(path) || path;
  return id;
}

/**
 * Load every record matched by `type: "skill"` (`skill` and its subtypes), sorted deterministically by `id`,
 * together with its canonical entry and per-skill SHA-256 hash. Runs synchronously in one DB pass.
 */
function loadCanonicalSkills(db: Database): Array<{ row: SkillNoteRow; body: string; fields: Record<string, unknown>; entry: SkillCanonicalEntry; hash: string }> {
  const skillTypes = [...skillTypeNames(db)];
  const noteIdSet = new Set<string>();
  for (const chunk of chunkForInClause(skillTypes)) {
    const ph = chunk.map(() => "?").join(", ");
    // Schema 34: skill records carry `parachute/skill` in `record_types` (indexed by `record_types_by_type`).
    const rows = db
      .prepare(`SELECT DISTINCT note_id FROM record_types WHERE type_name IN (SELECT name FROM types WHERE lower(name) IN (${ph}))`)
      .all(...chunk) as { note_id: string }[];
    for (const r of rows) noteIdSet.add(r.note_id);
  }
  if (noteIdSet.size === 0) return [];

  const noteIds = [...noteIdSet].sort(asciiCompare);
  const noteRows: SkillNoteRow[] = [];
  for (const chunk of chunkForInClause(noteIds)) {
    const ph = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT id, content, path, metadata, extension, created_at, updated_at, created_by, last_updated_by
         FROM notes WHERE id IN (${ph})`,
      )
      .all(...chunk) as SkillNoteRow[];
    noteRows.push(...rows);
  }
  noteRows.sort((a, b) => asciiCompare(a.id, b.id));
  if (noteRows.length === 0) return [];

  const liveIds = noteRows.map((r) => r.id);
  const tagsByNote = new Map<string, Set<string>>();
  for (const chunk of chunkForInClause(liveIds)) {
    const ph = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT note_id, name AS tag_name FROM record_names WHERE note_id IN (${ph})`)
      .all(...chunk) as { note_id: string; tag_name: string }[];
    for (const r of rows) {
      let set = tagsByNote.get(r.note_id);
      if (!set) {
        set = new Set<string>();
        tagsByNote.set(r.note_id, set);
      }
      set.add(r.tag_name);
    }
  }

  const attsByNote = new Map<string, AttachmentRow[]>();
  for (const chunk of chunkForInClause(liveIds)) {
    const ph = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT id, note_id, path, mime_type, metadata FROM attachments WHERE note_id IN (${ph})`)
      .all(...chunk) as AttachmentRow[];
    for (const r of rows) {
      let list = attsByNote.get(r.note_id);
      if (!list) {
        list = [];
        attsByNote.set(r.note_id, list);
      }
      list.push(r);
    }
  }

  const linksByNote = new Map<string, SkillCanonicalEntry["links"]>();
  for (const chunk of chunkForInClause(liveIds)) {
    const ph = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT source_id, target_id, relationship, metadata FROM links WHERE source_id IN (${ph}) AND target_id IS NOT NULL`)
      .all(...chunk) as { source_id: string; target_id: string; relationship: string; metadata: string | null }[];
    for (const r of rows) {
      let list = linksByNote.get(r.source_id);
      if (!list) {
        list = [];
        linksByNote.set(r.source_id, list);
      }
      list.push({ target_id: r.target_id, relationship: r.relationship, metadata: parseJsonObject(r.metadata) });
    }
  }

  return noteRows.map((row) => {
    const body = row.content ?? "";
    const fields = parseJsonObject(row.metadata);
    const types = [...(tagsByNote.get(row.id) ?? [])].sort(asciiCompare);
    const attRows = (attsByNote.get(row.id) ?? []).sort((a, b) => asciiCompare(a.id, b.id));
    const attachments = attRows.map((att) =>
      hashContent(
        canonicalJson({
          id: att.id,
          path: att.path,
          mime_type: att.mime_type,
          metadata: parseJsonObject(att.metadata),
        }),
      ),
    );
    const entry: SkillCanonicalEntry = {
      id: row.id,
      path: row.path ?? null,
      extension: row.extension ?? "md",
      body_sha256: hashContent(body),
      fields,
      types,
      attachments,
      links: (linksByNote.get(row.id) ?? []).sort(
        (a, b) => asciiCompare(a.target_id, b.target_id) || asciiCompare(a.relationship, b.relationship),
      ),
    };
    const hash = hashContent(canonicalJson(entry));
    return { row, body, fields, entry, hash };
  });
}

/**
 * Deterministic SHA-256 hex digest over canonical JSON of every skill record (`type: "skill"` and its subtypes),
 * sorted by `id`. Sensitive to body (even when `updated_at` is unchanged), fields, path, extension, types/tags, outbound links,
 * attachments, and add/delete; insensitive to non-skill edits and reads.
 */
export function computeSkillsRev(db: Database): string {
  return skillState(db).rev;
}

function revOf(db: Database): string {
  const items = loadCanonicalSkills(db);
  return hashContent(canonicalJson(items.map((x) => x.entry)));
}

/** The revision and the skill type names, remembered until the database changes. */
interface SkillState {
  key: string | null;
  rev: string;
  typeNames: Set<string>;
}
const stateCache = new WeakMap<Database, SkillState>();

/**
 * What identifies the database's content right now: `data_version` moves on another connection's commit and
 * `total_changes()` on any write of this one, so a read never moves it and every write does. A rollback undoes writes
 * without moving `total_changes()`, so the key also carries the connection's rollback count, and is marked while a
 * transaction is open. Null when the backend lacks either query, and then nothing is remembered.
 */
function contentKey(db: Database): string | null {
  try {
    const { data_version } = db.query("PRAGMA data_version").get() as { data_version: number };
    const { c } = db.query("SELECT total_changes() AS c").get() as { c: number };
    const txn = txnState(db);
    return `${txn.open ? "txn:" : ""}${txn.rollbacks}:${data_version}:${c}`;
  } catch {
    return null;
  }
}

/** One computation per database state: a pinned read checks many records against the same revision. */
function skillState(db: Database): SkillState {
  const key = contentKey(db);
  const cached = stateCache.get(db);
  if (key !== null && cached && cached.key === key) return cached;
  const state: SkillState = { key, rev: revOf(db), typeNames: skillTypeNames(db) };
  if (key !== null) stateCache.set(db, state);
  return state;
}

/**
 * Build one atomic `{ rev, skills }` snapshot for `GET /api/skills` in a single synchronous DB pass so a client
 * can never display one revision and pin another.
 */
export function buildSkillsSnapshot(db: Database): SkillsSnapshot {
  const items = loadCanonicalSkills(db);
  const rev = hashContent(canonicalJson(items.map((x) => x.entry)));
  if (items.length === 0) return { rev, skills: [] };

  const liveIds = items.map((x) => x.row.id);
  const linksByNote = new Map<string, SkillSnapshotLink[]>();
  for (const chunk of chunkForInClause(liveIds)) {
    const ph = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(
        `SELECT l.source_id AS source_id, l.target_id AS target_id, l.relationship AS relationship, t.path AS target_path
         FROM links l
         LEFT JOIN notes t ON t.id = l.target_id
         WHERE l.source_id IN (${ph}) AND l.target_id IS NOT NULL`,
      )
      .all(...chunk) as { source_id: string; target_id: string; relationship: string; target_path: string | null }[];
    for (const r of rows) {
      let list = linksByNote.get(r.source_id);
      if (!list) {
        list = [];
        linksByNote.set(r.source_id, list);
      }
      list.push({ target_id: r.target_id, target_path: r.target_path ?? null, relationship: r.relationship });
    }
  }

  const skills: SkillSnapshotItem[] = items.map(({ row, body, fields, hash }) => {
    const links = (linksByNote.get(row.id) ?? []).sort(
      (a, b) => asciiCompare(a.target_id, b.target_id) || asciiCompare(a.relationship, b.relationship),
    );
    return {
      id: row.id,
      path: row.path ?? null,
      name: resolveSkillDisplayName(row.path ?? null, fields, body, row.id),
      hash,
      fields,
      body,
      links,
      updated_at: row.updated_at ?? row.created_at ?? null,
      last_updated_by: row.last_updated_by ?? row.created_by ?? null,
    };
  });

  return { rev, skills };
}

/**
 * True when skill records must be hidden for `skillsPin`:
 * - `skillsPin` absent (`null`/`undefined`): `false` (unpinned: unchanged behavior).
 * - `skillsPin === "none"`: `true` (always hidden).
 * - 64-hex pin: `true` iff live `computeSkillsRev(db) !== skillsPin` (fail closed on any change).
 */
export function skillsHiddenForPin(db: Database, skillsPin: string | null | undefined): boolean {
  if (!skillsPin) return false;
  if (skillsPin === SKILLS_PIN_NONE) return true;
  return computeSkillsRev(db) !== skillsPin;
}

/**
 * All exact `tag_name` strings currently present in `note_tags` that belong to `skill` or any of its subtypes
 * (case-insensitive). Feeds `excludeTags` in `getVaultMap` / `getVaultStats`.
 */
export function skillTypeNamesInUse(db: Database): string[] {
  const skillTypes = skillTypeNames(db);
  const names = (db.prepare("SELECT name FROM types").all() as { name: string }[])
    .map((r) => r.name)
    .filter((t) => skillTypes.has(t.toLowerCase()));
  const used = db.prepare("SELECT 1 FROM record_types WHERE type_name = ? LIMIT 1");
  return names.filter((t) => used.get(t) !== null);
}

/** True iff `note` is a skill record AND `skillsPin` currently hides skills in `db`. */
export function noteHiddenBySkillsPin(
  db: Database,
  note: { types?: readonly unknown[] | null; tags?: readonly unknown[] | null },
  skillsPin: string | null | undefined,
): boolean {
  if (!skillsPin) return false;
  if (!skillsHiddenForPin(db, skillsPin)) return false;
  const names = [...(note.types ?? []), ...(note.tags ?? [])];
  return isSkillTags(names, skillState(db).typeNames);
}

/** True iff the live note with `noteId` is a skill record AND `skillsPin` currently hides skills in `db`. */
export function noteIdHiddenBySkillsPin(
  db: Database,
  noteId: string,
  skillsPin: string | null | undefined,
): boolean {
  if (!skillsPin) return false;
  const rows = db.prepare("SELECT type_name FROM record_types WHERE note_id = ?").all(noteId) as { type_name: string }[];
  if (rows.length === 0) return false;
  if (!skillsHiddenForPin(db, skillsPin)) return false;
  return isSkillTags(rows.map((r) => r.type_name), skillState(db).typeNames);
}

/**
 * Build a pure visibility predicate for `skillsPin`, or `undefined` when unpinned.
 * Evaluates live against `db` on every call so a concurrent skill edit flips visibility immediately.
 */
export function createSkillsPinVisibility(
  db: Database,
  skillsPin: string | null | undefined,
): ((note: { types?: readonly unknown[] | null; tags?: readonly unknown[] | null }) => boolean) | undefined {
  if (!skillsPin) return undefined;
  return (note) => !noteHiddenBySkillsPin(db, note, skillsPin);
}

/**
 * True when a query's `type` or `tag` parameter explicitly names `skill` or any subtype of `skill`.
 * Used to attach `{ withheld: true }` when a caller asks for skills while `skills_pin` withholds them.
 */
export function queryAsksForSkills(db: Database, ...rawTagParams: unknown[]): boolean {
  const skillTypes = skillTypeNames(db);
  for (const param of rawTagParams) {
    if (typeof param === "string") {
      if (skillTypes.has(stripTagHash(param).toLowerCase())) return true;
    } else if (Array.isArray(param)) {
      for (const item of param) {
        if (typeof item === "string" && skillTypes.has(stripTagHash(item).toLowerCase())) return true;
      }
    }
  }
  return false;
}

/** Assert `computeSkillsRev(db) === ifSkillsRev` or throw {@link SkillsConflictError}. */
export function assertSkillsPrecondition(db: Database, ifSkillsRev: string): void {
  const current = computeSkillsRev(db);
  if (current !== ifSkillsRev) throw new SkillsConflictError(ifSkillsRev, current);
}

const asyncTxnQueues = new WeakMap<Database, Promise<void>>();

/**
 * Serialize concurrent async transactions on the same `Database` connection so racing async requests
 * (parallel `PATCH`es or racing `if_skills_rev` writes) never interleave `BEGIN IMMEDIATE` / `SAVEPOINT`
 * frames on one connection.
 */
export async function withSerializedAsyncTxn<T>(db: Database, fn: () => Promise<T>): Promise<T> {
  const prev = asyncTxnQueues.get(db) ?? Promise.resolve();
  let release!: () => void;
  const mine = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = prev.then(() => mine);
  asyncTxnQueues.set(db, tail);
  await prev;
  try {
    return await transactionAsync(db, fn);
  } finally {
    release();
    if (asyncTxnQueues.get(db) === tail) asyncTxnQueues.delete(db);
  }
}

/**
 * Run a write that may change a skill. With `if_skills_rev`, or when the write touches a skill record, it runs in one
 * serialized transaction that checks the precondition, writes, and computes `skills_rev_after` before committing.
 * Any other write runs as it did before, outside this transaction and without hashing skills (`skills_rev_after`
 * undefined): most writes touch no skill, and a transaction held across awaits must stay rare (txn.ts).
 */
export async function withSkillsPrecondition<T>(
  db: Database,
  ifSkillsRev: string | undefined,
  touchesSkill: boolean,
  fn: () => Promise<T>,
  /** The write is several store calls that must land together (a PATCH's update + tag/untag + links): one serialized
   *  transaction even when no skill is touched, so its single `updated` event fires after all of them (R3-P1-01/02). */
  atomic = false,
): Promise<{ result: T; skills_rev_after?: string }> {
  if (ifSkillsRev === undefined && !touchesSkill) {
    if (!atomic) return { result: await fn() };
    return { result: await withSerializedAsyncTxn(db, fn) };
  }
  return withSerializedAsyncTxn(db, async () => {
    if (ifSkillsRev !== undefined) assertSkillsPrecondition(db, ifSkillsRev);
    const result = await fn();
    const skills_rev_after = computeSkillsRev(db);
    return { result, skills_rev_after };
  });
}
