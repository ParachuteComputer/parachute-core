/**
 * Schema validation: walk the tags carried by a note (plus their ancestors via
 * `parent_names`), look up each ancestor's `fields` declaration, merge them
 * (a subtype overrides its ancestors, then first-in-walk wins), and validate the note's metadata against
 * the merged field map. Writes are never blocked — schemas are guidance. The
 * MCP/REST layer surfaces a `validation_status` block on create/update
 * responses with any warnings the agent can act on (type mismatch, enum
 * mismatch, schema conflict).
 *
 * Storage: schemas live as `fields` columns on the `tags` table — same row
 * that already carries description, relationships, and parent_names. Authoring
 * is via `update-tag` (MCP) or PATCH /api/tags/:name (REST).
 *
 * This was a two-table subsystem (`note_schemas` + `schema_mappings`) prior
 * to v17 — see vault#267. Removed in v17 because zero operator vaults used
 * the path-prefix mapping kind, and tag-mapped schemas were fully redundant
 * with `tags.fields`. The single-axis tag-driven validation lives here.
 *
 * Inheritance (vault#270, 2026-05-09):
 * - A note's effective ancestor set = union of {tag ∪ ancestors(tag)} for each
 *   tag on the note, walking `parent_names` recursively (cycle-safe).
 * - `_default` is an implicit universal parent: if a tag named `_default`
 *   exists in the tags table, it's appended to every note's effective ancestor
 *   set (including untagged notes). The `tags.parent_names` column is never
 *   auto-mutated — the magic lives at resolve time only.
 * - Conflict resolution: a type's declaration overrides its ancestors', however
 *   the walk reaches them; of the rest first-in-walk wins. The walk visits each note tag
 *   in order, then DFS through its `parent_names` array in declaration order,
 *   so "first-in-`parent_names`-array wins" is the operator-controlled
 *   precedence. Conflicts surface as advisory `schema_conflict` warnings; no
 *   write blocking.
 * - `_default` can technically carry its own `parent_names` and the resolver
 *   handles it (cycle guard + visited Set), but the resulting interaction is
 *   non-obvious — `_default` is usually appended last, so its ancestors
 *   become low-precedence. Treat `_default` as a root tag in normal use.
 *
 * Resolution model:
 * - Lazy: rebuilt on first access, cached on the store.
 * - Invalidated when `tags.fields` or `tags.parent_names` is mutated, when a
 *   tag is deleted, renamed, or merged.
 * - When no ancestor declares fields, validation is a no-op (status omitted).
 */

import { Database } from "bun:sqlite";
import { timestampToMs } from "./cursor.js";
import { nearestName } from "./tag-hierarchy.js";
import { getTypeRecord, TypeConditionError } from "./tag-schemas.js";
import { builtinOf, isBuiltinType, validateStructuredFieldValue, type StructuredFieldSpec } from "./builtin-types.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface SchemaField {
  /**
   * Declared type for the field's metadata value. `"integer"` is distinct
   * from `"number"` only at validation time — JSON has no separate integer
   * type, so a JSON number with zero fractional part (`5`, `5.0`,
   * `Number.isInteger(n) === true`) is accepted as integer and a non-zero
   * fractional value (`5.5`) is rejected. This matches the indexed-fields
   * `"integer"` storage type (TYPE_MAP) and removes the false-positive
   * `type_mismatch` warning that previously fired on every integer-shaped
   * field because the validator had no `"integer"` case. See vault#310.
   */
  type?: "string" | "number" | "integer" | "boolean" | "array" | "object" | "reference" | "date" | "json";
  enum?: string[];
  description?: string;
  indexed?: boolean;
  strict?: boolean;
  required?: boolean;
  cardinality?: "one" | "many";
  many?: boolean;
  fields?: Record<string, SchemaField>;
  open?: boolean;
  key?: string[];
  unique?: boolean;
  default?: unknown;
  target_types?: string[];
  target_tags?: string[];
}

/**
 * Tag-record snapshot used by the resolver. Loaded from the `tags` table once
 * and cached on the store. `allTags` carries every known name (so `_default`
 * existence checks and query expansion can be answered without a re-read).
 */
export interface ResolvedSchemas {
  /** Set of all known tag names (for `_default` magic + presence checks). */
  allTags: Set<string>;
  /** Per-tag own fields (only entries with at least one declaration). */
  tagToFields: Map<string, Record<string, SchemaField>>;
  /** Per-tag `parent_names` (only entries with at least one parent declared). */
  tagToParents: Map<string, string[]>;
  /**
   * The history cap each type's records follow: its own `max_versions`, else its nearest ancestor's (two as near: the
   * larger). Only types that have one; empty when no type in the vault sets a cap.
   */
  historyCaps: Map<string, number>;
  /** The types' own caps (`max_versions`), before inheritance. */
  ownHistoryCaps: Map<string, number>;
}

export interface ValidationWarning {
  field: string;
  /** Tag whose schema declared the violated field (or won the conflict). */
  schema: string;
  /**
   * `type_mismatch` — value's type contradicts the declared `type`.
   * `enum_mismatch` — string value not in the declared `enum`.
   * `missing_required` — a `required` field is absent or null (vault#299).
   * `cardinality_mismatch` — value's shape (scalar vs array) contradicts the
   *   declared `cardinality` (vault#299).
   * `schema_conflict` — two ancestors declared the same field with
   * different specs, or the one that wins leaves out a rule of the other
   * (strict, required, unique, cardinality); a subtype overrides its ancestors, then
   * first-in-walk wins, and the loser surfaces here so the
   * operator can resolve the disagreement.
   */
  reason:
    | "type_mismatch"
    | "enum_mismatch"
    | "missing_required"
    | "cardinality_mismatch"
    | "target_tag_mismatch"
    | "unresolved_reference"
    | "schema_conflict"
    | "near_name";
  message: string;
  /**
   * `near_name` only (0.9.2) — the declared field `field` is one letter from.
   * The value is kept under the name as written; this is advice, never strict.
   */
  nearest?: string;
  /**
   * `schema_conflict` only — the tag whose declaration was overridden. Set
   * when `reason === "schema_conflict"`; absent on other reasons.
   * Surfaces structurally so agents don't have to regex `message` to find
   * the loser.
   */
  loser_schema?: string;
  /**
   * `true` when this violation comes from a `strict:true` field (vault#299).
   * A strict violation is an ENFORCEMENT error — the write path rejects it.
   * Absent/false for advisory warnings (the historical guidance behavior).
   * Surfaced structurally so the write path can split "block" from "warn"
   * without re-deriving the field's strict flag.
   */
  strict?: boolean;
}

export interface ValidationStatus {
  /** Tag names whose schemas contributed at least one field to the merged map. */
  schemas: string[];
  /** Empty when all checks pass. */
  warnings: ValidationWarning[];
}

// ---------------------------------------------------------------------------
// Loading
// ---------------------------------------------------------------------------

function parseFieldObject(parsed: Record<string, unknown>, depth = 0): Record<string, SchemaField> {
  const fields: Record<string, SchemaField> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (!v || typeof v !== "object" || Array.isArray(v)) continue;
    const f = v as Record<string, unknown>;
    const field: SchemaField = {};
    if (typeof f.type === "string") field.type = f.type as SchemaField["type"];
    if (Array.isArray(f.enum)) field.enum = f.enum.filter((x): x is string => typeof x === "string");
    if (typeof f.description === "string") field.description = f.description;
    if (f.indexed === true) field.indexed = true;
    if (f.strict === true) field.strict = true;
    if (f.required === true) field.required = true;
    if (f.many === true) {
      field.many = true;
      field.cardinality = "many";
    } else if (f.cardinality === "one" || f.cardinality === "many") {
      field.cardinality = f.cardinality;
    }
    if (typeof f.open === "boolean") field.open = f.open;
    if (Array.isArray(f.key)) {
      const keys = f.key.filter((x): x is string => typeof x === "string" && x.length > 0);
      if (keys.length > 0) field.key = keys;
    }
    if (f.unique === true) field.unique = true;
    if (f.default !== undefined) field.default = f.default;
    if (depth < 3 && f.fields && typeof f.fields === "object" && !Array.isArray(f.fields)) {
      field.fields = parseFieldObject(f.fields as Record<string, unknown>, depth + 1);
    }
    const rawTargets = Array.isArray(f.target_types) ? f.target_types : Array.isArray(f.target_tags) ? f.target_tags : null;
    if (rawTargets) {
      const tt = rawTargets.filter((x): x is string => typeof x === "string" && x.length > 0);
      if (tt.length > 0) {
        field.target_tags = tt;
        field.target_types = tt;
      }
    }
    fields[k] = field;
  }
  return fields;
}

export function parseFieldsJson(raw: string | null): Record<string, SchemaField> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return {};
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  return parseFieldObject(parsed as Record<string, unknown>, 0);
}

function parseParentsJson(raw: string | null): string[] {
  if (!raw) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return []; }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((x): x is string => typeof x === "string" && x.length > 0);
}

/**
 * Build a resolution map from the `types` table (plus built-in registry fields).
 */
export function loadSchemaConfig(db: Database): ResolvedSchemas {
  const allTags = new Set<string>();
  const tagToFields = new Map<string, Record<string, SchemaField>>();
  const tagToParents = new Map<string, string[]>();
  const ownCaps = new Map<string, number>();
  const rows = db.prepare(
    `SELECT name, fields, parents AS parent_names, origin, max_versions FROM types`,
  ).all() as { name: string; fields: string | null; parent_names: string | null; origin: string | null; max_versions: number | null }[];
  for (const row of rows) {
    if (!row.name) continue;
    allTags.add(row.name);
    const userFields = parseFieldsJson(row.fields);
    const b = builtinOf(row.name);
    if (b) {
      const regFields = parseFieldObject(b.fields as unknown as Record<string, unknown>, 0);
      for (const spec of Object.values(regFields)) spec.strict = true;
      const merged = { ...userFields, ...regFields };
      if (Object.keys(merged).length > 0) tagToFields.set(row.name, merged);
    } else if (Object.keys(userFields).length > 0) {
      tagToFields.set(row.name, userFields);
    }
    const parents = parseParentsJson(row.parent_names);
    if (parents.length > 0) tagToParents.set(row.name, parents);
    if (row.max_versions !== null && !b) ownCaps.set(row.name, row.max_versions);
  }
  return { allTags, tagToFields, tagToParents, historyCaps: inheritHistoryCaps(allTags, tagToParents, ownCaps), ownHistoryCaps: ownCaps };
}

/** Each type's effective history cap ({@link ResolvedSchemas.historyCaps}) from the types' own: walks up level by level, so the nearest cap decides. */
export function inheritHistoryCaps(names: Iterable<string>, parentsOf: ReadonlyMap<string, string[]>, own: ReadonlyMap<string, number>): Map<string, number> {
  const out = new Map<string, number>();
  if (own.size === 0) return out;
  for (const name of names) {
    const seen = new Set([name]);
    for (let level = [name]; level.length > 0; ) {
      const caps = level.flatMap((n) => own.get(n) ?? []);
      if (caps.length > 0) {
        out.set(name, Math.max(...caps));
        break;
      }
      const above: string[] = [];
      for (const p of level.flatMap((n) => parentsOf.get(n) ?? [])) {
        if (!seen.has(p)) {
          seen.add(p);
          above.push(p);
        }
      }
      level = above;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Resolution + validation
// ---------------------------------------------------------------------------

/**
 * Walk-order accumulator for a single note's effective ancestor set. DFS
 * through `parent_names` in declaration order, cycle-protected via a visited
 * Set. The output array preserves first-encounter order so the field-merge
 * pass can apply first-wins precedence.
 *
 * Exported so other consumers (vault projection, future hierarchy
 * inspectors) can reuse the exact walk semantics rather than carrying
 * their own copy. Mutating walks (push to `out`, add to `visited`) keep
 * the implementation cheap; callers pass fresh accumulators.
 */
export function walkAncestors(
  startTag: string,
  resolved: ResolvedSchemas,
  visited: Set<string>,
  out: string[],
): void {
  if (visited.has(startTag)) return;
  visited.add(startTag);
  out.push(startTag);
  const parents = resolved.tagToParents.get(startTag);
  if (!parents) return;
  for (const p of parents) {
    walkAncestors(p, resolved, visited, out);
  }
}

/**
 * The types whose records share one set of values for `field`, declared `unique` on `type`: the type and its subtypes,
 * except one that declares the field again without `unique` (it overrides the rule) and what lies only beneath it.
 */
export function uniqueAcross(resolved: ResolvedSchemas, childrenOf: ReadonlyMap<string, ReadonlySet<string>>, type: string, field: string): Set<string> {
  const out = new Set([type]);
  for (const t of out) {
    for (const child of childrenOf.get(t) ?? []) {
      const own = resolved.tagToFields.get(child)?.[field];
      if (!own || own.unique) out.add(child);
    }
  }
  return out;
}

/** Is a record with these types held to `field`'s `unique` on `type`? {@link uniqueAcross}, asked from the record's side. */
function uniqueReaches(resolved: ResolvedSchemas, tags: readonly string[], type: string, field: string): boolean {
  const above = new Set(tags);
  for (const t of above) {
    if (t === type) return true;
    const own = resolved.tagToFields.get(t)?.[field];
    if (!own || own.unique) for (const p of resolved.tagToParents.get(t) ?? []) above.add(p);
  }
  return false;
}

interface MergedField {
  spec: SchemaField;
  sourceTag: string;
  /**
   * The other types on the note that declare this field with a different
   * spec, in walk order (0.9.2). Their rules don't decide the write
   * (`sourceTag`'s do, and a `schema_conflict` names them), but
   * `validateNote` checks the value against each and warns, advisory only.
   */
  others?: { spec: SchemaField; sourceTag: string }[];
  /** Every declaration no subtype on the note overrides, the deciding one first, in walk order. */
  standing: { spec: SchemaField; sourceTag: string }[];
  /** Do the note's types hold the field `unique`, whichever type decides its other rules ({@link uniqueAcross})? */
  unique: boolean;
}

/**
 * The default a record is filled with: the deciding declaration's, or when it has none, the next that no subtype
 * overrides. None for a `unique` field, and none from `_default` or Parachute's own types (mcp.ts `schemaDefaultsFor`).
 */
export function filledDefault({ standing, unique }: MergedField): unknown {
  if (unique) return undefined;
  return standing.find((d) => d.sourceTag !== "_default" && !isBuiltinType(d.sourceTag) && d.spec.default !== undefined)?.spec.default;
}

interface NoteResolution {
  /** Walk-order tag list whose `fields` contributed at least one entry. */
  effectiveTags: string[];
  /** Field name → winning spec + source tag. A subtype on the note overrides its ancestors; then first-in-walk wins. */
  mergedFields: Map<string, MergedField>;
  /** Conflict warnings — same field declared by ≥2 ancestors with diverging specs. */
  conflicts: ValidationWarning[];
}

/** Throw unless `type` is there and has none of `fields`, of its own or from a parent. A caller that goes on to write does
 *  both in one transaction. */
export function assertFieldsNew(db: Database, type: string, fields: readonly string[]): void {
  const own = getTypeRecord(db, type);
  if (!own) throw new TypeConditionError("tag_not_found", type);
  const { mergedFields } = resolveNoteSchemas(loadSchemaConfig(db), { tags: [type] });
  const had = fields.filter((f) => mergedFields.has(f) || Object.hasOwn(own.fields ?? {}, f));
  if (had.length > 0) throw new TypeConditionError("field_exists", type, had);
}

/**
 * Resolve the effective schema for a note. Walks each note tag through its
 * `parent_names` chain (cycle-safe), implicitly appends `_default` when the
 * tag exists, and merges all encountered `fields` declarations: a subtype's
 * over its ancestors', then first-in-walk. A note with no tags still picks up `_default`'s
 * schema when one is declared.
 *
 * Internal — exported for tests. The public entry point is `validateNote`.
 */
export function resolveNoteSchemas(
  resolved: ResolvedSchemas,
  note: { tags?: string[] },
): NoteResolution {
  const visited = new Set<string>();
  const order: string[] = [];

  const ancestorCache = new Map<string, Set<string>>();
  const ancestorsOf = (tag: string): Set<string> => {
    let set = ancestorCache.get(tag);
    if (!set) {
      const chain: string[] = [];
      walkAncestors(tag, resolved, new Set(), chain);
      // `_default` is every note's implicit base, so every type overrides it.
      ancestorCache.set(tag, (set = new Set([...chain, "_default"])));
    }
    return set;
  };

  for (const tag of note.tags ?? []) {
    walkAncestors(tag, resolved, visited, order);
  }
  if (resolved.allTags.has("_default")) {
    walkAncestors("_default", resolved, visited, order);
  }

  const declaring = new Map<string, string[]>();
  for (const tagName of order) {
    for (const fieldName of Object.keys(resolved.tagToFields.get(tagName) ?? {})) {
      const types = declaring.get(fieldName);
      if (types) types.push(tagName);
      else declaring.set(fieldName, [tagName]);
    }
  }
  // (Two types under each other, from before cycles were refused, override neither way.)
  const overrides = (type: string, other: string) => ancestorsOf(type).has(other) && !ancestorsOf(other).has(type);

  const mergedFields = new Map<string, MergedField>();
  const conflicts: ValidationWarning[] = [];

  for (const [fieldName, types] of declaring) {
    const specOf = (t: string): SchemaField => resolved.tagToFields.get(t)![fieldName]!;
    // A type that redefines a field its ancestor (or `_default`) declares
    // overrides it on purpose (vault#270): the ancestor's rules aren't
    // checked, whichever type on the note it is overridden by, and however
    // the walk reached the two. Of the rest the first in the walk decides;
    // any other that declares the field differently is checked, warnings only.
    const standing = types.length === 1 ? types : types.filter((t) => !types.some((o) => o !== t && overrides(o, t)));
    const kept = standing[0]!;
    const spec = specOf(kept);
    const heldUnique = (t: string) => t !== "_default" && specOf(t).unique === true && uniqueReaches(resolved, note.tags ?? [], t, fieldName);
    const merged: MergedField = {
      spec,
      sourceTag: kept,
      standing: standing.map((t) => ({ spec: specOf(t), sourceTag: t })),
      unique: types.some(heldUnique),
    };
    mergedFields.set(fieldName, merged);
    for (const tagName of types) {
      if (tagName === kept) continue;
      const other = specOf(tagName);
      const overridden = !standing.includes(tagName);
      const dropped = droppedRules(spec, other);
      if (other.unique && !spec.unique && tagName !== "_default" && !heldUnique(tagName)) dropped.push("unique");
      if (dropped.length === 0 && fieldSpecsEqual(spec, other)) continue;
      if (!overridden) (merged.others ??= []).push({ spec: other, sourceTag: tagName });
      conflicts.push({
        field: fieldName,
        schema: kept,
        loser_schema: tagName,
        reason: "schema_conflict",
        message: `field '${fieldName}' has conflicting specs in ancestor tags '${kept}' (kept) and '${tagName}' (${overridden ? "overridden" : "checked, warnings only"})${dropped.length ? `; '${kept}' leaves out ${dropped.join(", ")}` : ""}`,
      });
    }
  }

  const contributing = new Set<string>();
  for (const { sourceTag } of mergedFields.values()) contributing.add(sourceTag);
  const effectiveTags = order.filter((t) => contributing.has(t));

  return { effectiveTags, mergedFields, conflicts };
}

/**
 * Normalize `date`-typed field VALUES in `metadata` to canonical UTC ISO
 * form (`Z`-suffixed) BEFORE persisting (vault#date-field-type — mixed-
 * offset corruption, caught in review).
 *
 * The bug: every consumer of an indexed `date` field — `buildOperatorClause`
 * (query-operators.ts), `date_filter` and `order_by` (notes.ts) — compares
 * the generated `meta_<field>` column as raw TEXT. ISO-8601 strings sort
 * correctly under a TEXT compare ONLY when every value shares the same
 * offset representation. `timestampToMs` (cursor.ts) — the validator both
 * `defaultMatchesType` and `valueMatchesType` reuse — correctly ACCEPTS an
 * explicit `±HH:MM` offset (validation was never the gap), but a value like
 * `"2026-07-16T10:00:00+02:00"` (= `08:00Z`) persisted VERBATIM sorts AFTER
 * `"2026-07-16T09:00:00Z"` (= `09:00Z`) under a raw string compare, even
 * though the actual instant is earlier — a mixed-offset vault silently gets
 * wrong range-query/order_by/date_filter results. This is the exact bug
 * class `updated_at` got a dedicated ms-mirror column for (vault#585/#586,
 * see `notes.ts`'s `dateFilter` block) that never extended to user-declared
 * `date` fields.
 *
 * The fix is normalize-on-write, not reject-on-write (matching the
 * "paths are normalized on write" precedent — instant preserved,
 * representation canonicalized) — rejecting offsets would defeat the
 * type's own motivation (calendar integrations and other emitters commonly
 * produce offset timestamps, not always `Z`). Only a FULL timestamp (has a
 * time component) is rewritten, to `new Date(ms).toISOString()` — always
 * UTC, millisecond precision, `Z`-suffixed. A bare `YYYY-MM-DD` value is
 * left untouched: it has no offset to normalize, is already canonical, and
 * prefix-sorts correctly against full timestamps sharing the same calendar
 * day. A value that fails `timestampToMs` is left untouched too — that's a
 * `type_mismatch` for `valueMatchesType` to catch, not this function's job.
 *
 * COPY-ON-WRITE, never mutates the input `metadata` object (vault#date-
 * field-type review round 2) — `core/` is a published library; a direct
 * embedder holding a reference to the object THEY passed in must never see
 * it change out from under them. Returns the SAME reference when nothing
 * needs rewriting (the common case — no unnecessary allocation on the
 * no-op path) or `metadata` is undefined; returns a freshly shallow-copied
 * object, with only the rewritten field(s) replaced, the first time a
 * rewrite is actually needed. Every call site must use the RETURNED value
 * (not assume its input was mutated) — see `store.createNote`/`updateNote`/
 * `createNotes`/`createNoteRaw`, all of which reassign their local
 * `opts`/`updates`/`input` binding from the return rather than relying on a
 * side effect.
 *
 * Called from `store.createNote`/`updateNote`/`createNotes`/`createNoteRaw`
 * — the lowest chokepoint every write path (MCP, REST, import) funnels
 * through — BEFORE the row is persisted, so the value that's validated by
 * `validateNote`/`valueMatchesType` upstream (offset-tolerant, so
 * normalization can't newly fail a write) and the value that's written +
 * echoed back on the response are the SAME normalized string.
 */
export function normalizeDateFields(
  resolved: ResolvedSchemas,
  note: { tags?: string[]; metadata?: Record<string, unknown> },
): Record<string, unknown> | undefined {
  const metadata = note.metadata;
  if (!metadata) return metadata;
  const { mergedFields } = resolveNoteSchemas(resolved, note);
  let copy: Record<string, unknown> | undefined;
  for (const [fieldName, { spec }] of mergedFields) {
    if (spec.type !== "date") continue;
    const value = metadata[fieldName];
    if (typeof value !== "string") continue;
    // Bare `YYYY-MM-DD` (no time component) has no offset to normalize.
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) continue;
    const ms = timestampToMs(value);
    if (ms === null) continue; // unparseable — valueMatchesType's job, not ours
    const canonical = new Date(ms).toISOString();
    if (canonical === value) continue;
    if (!copy) copy = { ...metadata }; // lazy: only copy once a rewrite is due
    copy[fieldName] = canonical;
  }
  return copy ?? metadata;
}

/** The rules checked on a value that `other` puts on a field and `kept`, which decides it, doesn't (`unique` apart). */
function droppedRules(kept: SchemaField, other: SchemaField): string[] {
  const out: string[] = (["strict", "required"] as const).filter((rule) => other[rule] && !kept[rule]);
  if (other.cardinality && other.cardinality !== kept.cardinality) out.push(`cardinality '${other.cardinality}'`);
  return out;
}

function fieldSpecsEqual(a: SchemaField, b: SchemaField): boolean {
  if (a.type !== b.type) return false;
  if (!stringArraysEqual(a.enum, b.enum)) return false;
  if (!stringArraysEqual(a.target_tags, b.target_tags)) return false;
  return true;
}

function stringArraysEqual(a: string[] | undefined, b: string[] | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/**
 * Human-readable JSON-shape name for a value, used to name the "got" side of
 * a `type_mismatch` message (vault#553 — "message names field + expected
 * type + got type"). Distinct from SQLite's `json_type()` vocabulary
 * (integer/real/true/false/text/...) — this is the JSON-Schema-ish vocabulary
 * `SchemaField.type` already uses, so the message reads as "expected X, got
 * Y" in the SAME words the schema declares.
 */
function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value; // "string" | "number" | "boolean" | "object" | ...
}

export function valueMatchesType(value: unknown, type: SchemaField["type"], cardinality?: SchemaField["cardinality"]): boolean {
  if (type === undefined || type === "json") return true;
  if (cardinality === "many" && type !== "array") {
    if (!Array.isArray(value)) return false;
    return value.every((item) => valueMatchesType(item, type, "one"));
  }
  switch (type) {
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "array":
      return Array.isArray(value);
    case "object":
      return !!value && typeof value === "object" && !Array.isArray(value);
    case "reference":
      return typeof value === "string";
    case "date":
      return typeof value === "string" && timestampToMs(value) !== null;
  }
}

/**
 * Resolves a `reference` field value to the tags of the note it points at.
 * Supplied by the store (needs DB access); when omitted, `target_tags` is not
 * checked. `unresolved` covers both "no such note yet" and "ambiguous".
 */
export type ReferenceTargetLookup = (
  value: string,
) => { status: "resolved"; tags: string[] } | { status: "unresolved" };

/** True when any of `noteTags` is, or descends (via parent_names) from, one of `targetTags`. */
export function tagsSatisfyTargets(resolved: ResolvedSchemas, noteTags: string[], targetTags: string[]): boolean {
  const wanted = new Set(targetTags);
  for (const t of noteTags) {
    const chain: string[] = [];
    walkAncestors(t, resolved, new Set(), chain);
    if (chain.some((c) => wanted.has(c))) return true;
  }
  return false;
}

/**
 * Validate a note's metadata against the merged schema. Returns null when no
 * ancestor declares any fields (so the caller can omit `validation_status`
 * entirely). Otherwise returns the status with conflict warnings prepended,
 * followed by per-field violations.
 *
 * Rules per merged field:
 * - `required` declared and value absent/null → `missing_required`
 * - Present and `type` declared and value's type doesn't match → `type_mismatch`
 * - Present and `enum` declared and value not in enum → `enum_mismatch`
 * - Present and `cardinality` declared and shape (scalar vs array) wrong
 *   → `cardinality_mismatch`
 *
 * Every violation carries `strict: true` iff its field declared `strict:true`
 * (vault#299) — EXCEPT a `type_mismatch` on an `indexed: true` field, which is
 * ALWAYS `strict: true` regardless of the field's own `strict` setting
 * (vault#553 Decision A — an indexed field's type is a query contract, not
 * just guidance). The list itself is the SAME whether or not a field is
 * strict — the difference is only the per-warning `strict` flag, which the
 * write path uses to decide block-vs-warn. Under `strict:false` (and
 * `indexed:false`) this is byte-identical to the historical advisory
 * behavior PLUS the new `required`/`cardinality` advisory reasons (which
 * fire for any field declaring those, strict or not).
 *
 * Fields not declared by any ancestor's schema are ignored entirely.
 */
export function validateNote(
  resolved: ResolvedSchemas,
  note: { path?: string | null; tags?: string[]; metadata?: Record<string, unknown> },
  ctx?: ReferenceTargetLookup,
): ValidationStatus | null {
  const resolution = resolveNoteSchemas(resolved, note);
  if (resolution.mergedFields.size === 0) return null;

  const m = note.metadata ?? {};
  const warnings: ValidationWarning[] = [...resolution.conflicts];

  function checkField(fieldName: string, spec: SchemaField, sourceTag: string, advisory: boolean): void {
    const strictFlag = spec.strict === true && !advisory ? { strict: true } : {};
    const present = fieldName in m;
    const value = present ? m[fieldName] : undefined;
    const absent = !present || value === undefined || value === null;

    if (spec.required === true && absent) {
      warnings.push({
        field: fieldName,
        schema: sourceTag,
        reason: "missing_required",
        message: `'${fieldName}' is required (type '${sourceTag}')`,
        ...strictFlag,
      });
      // A required field that's absent has no value to type/enum/cardinality
      // check — the missing_required violation stands alone.
      return;
    }

    if (absent) return;

    if (spec.type && !valueMatchesType(value, spec.type, spec.cardinality)) {
      // Decision A (vault#553): an INDEXED field's type is a query
      // contract — a type-mismatched write poisons range-query ordering
      // (SQLite's TEXT-sorts-above-INTEGER affinity) regardless of whether
      // this field opted into `strict`. Force `strict: true` on THIS
      // warning alone when the field is indexed; every other constraint
      // (enum/required/cardinality) stays governed by `spec.strict` as
      // before.
      const indexedTypeStrict = spec.indexed === true && !advisory;
      warnings.push({
        field: fieldName,
        schema: sourceTag,
        reason: "type_mismatch",
        message: `'${fieldName}' should be ${spec.type} (type '${sourceTag}'), got ${jsonTypeOf(value)}${indexedTypeStrict ? " — indexed fields reject type-mismatched writes (vault#553)" : ""}`,
        ...(strictFlag.strict || indexedTypeStrict ? { strict: true } : {}),
      });
    }

    if (spec.enum && spec.enum.length > 0 && typeof value === "string" && !spec.enum.includes(value)) {
      warnings.push({
        field: fieldName,
        schema: sourceTag,
        reason: "enum_mismatch",
        message: `'${fieldName}' must be one of [${spec.enum.join(", ")}] (type '${sourceTag}')`,
        ...strictFlag,
      });
    }

    if (spec.type === "reference" && spec.target_tags && spec.target_tags.length > 0 && ctx) {
      const values = Array.isArray(value) ? value : [value];
      for (const v of values) {
        if (typeof v !== "string" || v.trim() === "") continue; // shape errors are type_mismatch's job
        const hit = ctx(v);
        if (hit.status === "unresolved") {
          // Always advisory (never `strict`): a queued forward-ref is a supported state.
          warnings.push({
            field: fieldName,
            schema: sourceTag,
            reason: "unresolved_reference",
            message: `'${fieldName}' value "${v}" does not resolve to a record yet, so target_types [${spec.target_tags.join(", ")}] could not be checked (type '${sourceTag}')`,
          });
        } else if (!tagsSatisfyTargets(resolved, hit.tags, spec.target_tags)) {
          warnings.push({
            field: fieldName,
            schema: sourceTag,
            reason: "target_tag_mismatch",
            message: `'${fieldName}' value "${v}" must reference a record of type one of [${spec.target_tags.join(", ")}] (type '${sourceTag}')`,
            ...strictFlag,
          });
        }
      }
    }

    if (spec.type === "object" && spec.fields && !builtinOf(sourceTag)) {
      const subViolations = validateStructuredFieldValue(
        spec as unknown as StructuredFieldSpec,
        value,
        fieldName,
        { defaultOpenObject: spec.open ?? true },
      );
      for (const sv of subViolations) {
        warnings.push({
          field: sv.path,
          schema: sourceTag,
          reason: sv.reason === "missing_required" ? "missing_required" : sv.reason === "enum_mismatch" ? "enum_mismatch" : "type_mismatch",
          message: sv.message,
          ...strictFlag,
        });
      }
    }

    if (spec.cardinality) {
      const isArray = Array.isArray(value);
      const wantMany = spec.cardinality === "many";
      if (wantMany !== isArray) {
        warnings.push({
          field: fieldName,
          schema: sourceTag,
          reason: "cardinality_mismatch",
          message: wantMany
            ? `'${fieldName}' must be an array (cardinality 'many', type '${sourceTag}')`
            : `'${fieldName}' must be a single value, not an array (cardinality 'one', type '${sourceTag}')`,
          ...strictFlag,
        });
      }
    }
  }

  // 0.9.2: a key the note's types don't declare, one letter from one they do
  // (`statu` beside `status`), is kept as written, with a warning naming the
  // declared field. Never strict.
  for (const key of Object.keys(m)) {
    if (resolution.mergedFields.has(key)) continue;
    const nearest = nearestName(resolution.mergedFields.keys(), key);
    if (nearest === undefined) continue;
    const sourceTag = resolution.mergedFields.get(nearest)!.sourceTag;
    warnings.push({
      field: key,
      schema: sourceTag,
      reason: "near_name",
      nearest,
      message: `'${key}' isn't a field of '${sourceTag}'; it declares '${nearest}'. Kept as '${key}': if you meant '${nearest}', move the value there.`,
    });
  }

  for (const [fieldName, { spec, sourceTag, others }] of resolution.mergedFields) {
    checkField(fieldName, spec, sourceTag, false);
    // 0.9.2: every other type on the note that declares this field is checked
    // too, so a value is warned by each type whose rules it fails, whichever
    // type comes first. Advisory only: the first type's rules still decide
    // whether a write is refused (1.0 makes a field one type per vault).
    for (const o of others ?? []) checkField(fieldName, o.spec, o.sourceTag, true);
  }

  return { schemas: resolution.effectiveTags, warnings };
}

// ---------------------------------------------------------------------------
// Strict enforcement (vault#299)
// ---------------------------------------------------------------------------

/**
 * Thrown by the write path when a note violates one or more `strict:true`
 * field constraints. Carries ALL per-field violations in a single error (the
 * settled design lead — one `SchemaValidationError`, not per-axis errors), so
 * an agent sees the whole contract it broke in one response and can fix every
 * field before retrying.
 *
 * Each entry is a `ValidationWarning` with `strict: true`. `code` is stable
 * (`SCHEMA_VALIDATION`) for transport mapping (MCP error / HTTP 422).
 */
export class SchemaValidationError extends Error {
  code = "SCHEMA_VALIDATION" as const;
  violations: ValidationWarning[];

  constructor(violations: ValidationWarning[]) {
    const summary = violations
      .map((v) => `${v.field}: ${v.reason}`)
      .join("; ");
    super(`schema_validation: ${violations.length} strict field violation(s) — ${summary}`);
    this.name = "SchemaValidationError";
    this.violations = violations;
  }
}

/**
 * Extract the enforcement-level (strict) subset of a validation status —
 * the violations the write path must reject. Conflict warnings are advisory
 * by nature (they describe operator schema disagreements, not note data) and
 * are never enforced even when a field is strict. Returns `[]` when nothing
 * strict was violated (the common case — the caller then proceeds with the
 * write).
 */
export function strictViolations(status: ValidationStatus | null): ValidationWarning[] {
  if (!status) return [];
  return status.warnings.filter((w) => w.strict === true && w.reason !== "schema_conflict");
}

/**
 * Validate-and-enforce: run `validateNote`, and if any `strict:true` field is
 * violated, throw a single `SchemaValidationError` carrying every violation.
 * Returns the full advisory `ValidationStatus` (or null) on success so the
 * caller can still surface advisory warnings on the response. `bypass: true`
 * skips the throw entirely (migration-bypass scope) — the caller is
 * responsible for logging the bypass.
 *
 * The write path calls this BEFORE persisting so a rejection leaves the note
 * untouched.
 */
export function enforceStrictSchema(
  resolved: ResolvedSchemas,
  note: { path?: string | null; tags?: string[]; metadata?: Record<string, unknown> },
  opts?: { bypass?: boolean },
): { status: ValidationStatus | null; violations: ValidationWarning[] } {
  const status = validateNote(resolved, note);
  const violations = strictViolations(status);
  if (violations.length > 0 && opts?.bypass !== true) {
    throw new SchemaValidationError(violations);
  }
  return { status, violations };
}
