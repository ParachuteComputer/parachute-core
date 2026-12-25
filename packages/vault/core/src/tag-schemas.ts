/**
 * Tag record CRUD — DB-backed storage for the per-tag identity row.
 *
 * Each tag row carries: human-readable description, indexed metadata field
 * declarations (`fields`), typed-link relationship declarations
 * (`relationships`), and the hierarchy parent list (`parent_names`).
 * See docs/contracts/tag-data-model.md.
 *
 * This module retains the historical `tag-schemas` filename and exports
 * (`TagSchema`, `listTagSchemas`, `getTagSchema`, `upsertTagSchema`,
 * `deleteTagSchema`, `getTagSchemaMap`) as a thin schema-only facade —
 * callers that only care about `description + fields` keep working without
 * change. New surface (`TagRecord`, `listTagRecords`, `getTagRecord`,
 * `upsertTagRecord`) returns the full row including relationships and
 * parent_names.
 */

import { Database } from "bun:sqlite";
import { mapFieldType, validateFieldName } from "./indexed-fields.js";
import { loadTagHierarchy, findParentCycle } from "./tag-hierarchy.js";
import { timestampToMs } from "./cursor.js";
import { closestParam, editDistance } from "./mcp-short.js";
import { isParent, kindError, type TagKind } from "./tag-kind.js";
import { dropHiddenTypeVectors } from "./embedding/vectors.js";
import {
  BuiltinTypeLockedError,
  builtinOf,
  isBuiltinType,
  isReservedParachuteName,
  sameJsonValue,
  type BuiltinAudience,
  type BuiltinClass,
} from "./builtin-types.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface TagFieldSchema {
  type: string;
  description?: string;
  enum?: string[];
  // When true, a generated column + index are maintained on `notes` for this
  // field, making it available for operator queries and `order_by`. Global
  // across declarers — all tags declaring this field must agree on both
  // `type` and `indexed`. See core/src/indexed-fields.ts for lifecycle.
  indexed?: boolean;
  // Strict-enforcement opt-in (vault#299). Default false (advisory). When
  // true, ALL declared constraints on this field (type + enum + required +
  // cardinality) flip from validation_status warnings to hard write
  // rejections — all-or-nothing per field. Stored verbatim in the `fields`
  // JSON column; the resolver (schema-defaults.ts) interprets it.
  strict?: boolean;
  // The field must be present + non-null on a note carrying this tag.
  // Advisory unless `strict:true`. vault#299.
  required?: boolean;
  // "one" (scalar, default) or "many" (array). Advisory unless `strict:true`.
  // Distinct from relationship cardinality. vault#299.
  cardinality?: "one" | "many";
  /** Alias of `cardinality: "many"` (§2.5). */
  many?: boolean;
  /** Object field only: declared nested fields (depth capped at 3, §2.5). */
  fields?: Record<string, TagFieldSchema>;
  /** Object field only: whether undeclared keys are allowed (default true for user types, false for built-ins). */
  open?: boolean;
  /** List-of-objects only: key field names used to match entries on `{add, remove}` patch (§2.6). */
  key?: string[];
  /** Scalar field only: no two records of this type visible to the caller share the same value (§2.5). */
  unique?: boolean;
  default?: unknown;
  /** `type: "reference"` only: allowed target types (`target_tags` stays as an alias, §2.5). */
  target_types?: string[];
  /** Alias of `target_types` for backwards compatibility. */
  target_tags?: string[];
}

/**
 * Cardinality vocabulary for the historical typed-relationship shape.
 * Names rather than algebra so AI clients reading `list-tags` can reason
 * about intent directly. Retained for callers that still want the typed
 * `{ target_tag, cardinality }` declaration — but `relationships` is now an
 * opaque vocabulary map (see `TagRelationshipMap` / `validateRelationships`),
 * so this is one valid value shape among many, not a required one.
 * See docs/contracts/tag-data-model.md §Relationships.
 */
export type TagRelCardinality = "one" | "optional" | "many" | "many-required";

export const TAG_REL_CARDINALITIES: readonly TagRelCardinality[] = [
  "one",
  "optional",
  "many",
  "many-required",
] as const;

/**
 * The historical typed-relationship declaration. Still a valid opaque-map
 * value — vault no longer enforces it. New apps (the Weaver / structural-link
 * picker) declare their own freeform vocabulary instead.
 */
export interface TagRelationship {
  target_tag: string;
  cardinality: TagRelCardinality;
  description?: string;
}

/**
 * `relationships` is an opaque vocabulary map: relationship-name → arbitrary
 * JSON value the declaring app interprets. Vault stores and returns the values
 * verbatim and enforces only that the top-level value is a JSON object (a map).
 */
export type TagRelationshipMap = Record<string, unknown>;

/**
 * Schema-only view of a tag — the historical shape. Backwards-compatible
 * with v13-and-earlier callers.
 */
export interface TagSchema {
  tag: string;
  description?: string;
  fields?: Record<string, TagFieldSchema>;
}

/**
 * Full tag record — schema + typed relationships + hierarchy parents.
 */
export interface TagRecord extends TagSchema {
  /** Schema 34: `'user'` or `'builtin'`. */
  origin?: "user" | "builtin";
  /** Schema 34: hidden types are left out of default lists and unnamed queries (§5.2). */
  hidden?: boolean;
  /** Built-in types only: `'builder'` or `'plumbing'`. */
  audience?: BuiltinAudience;
  /** Built-in types only: write class (§6.2). */
  cls?: BuiltinClass;
  /** Legacy field — omitted on schema 34 wire responses. */
  kind?: TagKind;
  relationships?: TagRelationshipMap;
  parent_names?: string[];
  /** How many past versions each record of this type keeps; absent: the vault's own history setting (or a parent's cap). */
  max_versions?: number;
  created_at?: string;
  updated_at?: string;
}

/** The most versions a type's history cap may keep. */
export const MAX_VERSIONS_LIMIT = 10_000;

/** What is wrong with a `max_versions` a caller sent for `type`, or null: a whole number from 1, or null to take the cap off. */
export function maxVersionsProblem(type: string, v: unknown): { error_type: "invalid_request"; field: "max_versions"; message: string; hint: string } | null {
  if (v === undefined || v === null || (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= MAX_VERSIONS_LIMIT)) {
    // Every record's implicit parent, untyped ones included: a cap there would be the vault's own setting.
    if (type !== "_default" || v === undefined || v === null) return null;
    return {
      error_type: "invalid_request",
      field: "max_versions",
      message: "_default takes no max_versions: how many versions every record keeps is the vault's own history setting. Nothing was changed.",
      hint: "set history.max_versions in the vault's vault.yaml, or max_versions on a type",
    };
  }
  return {
    error_type: "invalid_request",
    field: "max_versions",
    message: `max_versions must be a whole number from 1 to ${MAX_VERSIONS_LIMIT}, or null for a parent's cap or the vault's own history setting. Nothing was changed.`,
    hint: 'pass e.g. {"max_versions": 5}, or null to take the cap off',
  };
}

export interface PlainTagRecord {
  name: string;
  description?: string;
  created_at?: string;
  updated_at?: string;
}

// DB row shape (schema 34 `types` table).
interface TypeRow {
  name: string;
  description: string | null;
  fields: string | null;
  relationships: string | null;
  parents: string | null;
  origin: string | null;
  hidden: number | null;
  max_versions: number | null;
  created_at: string | null;
  updated_at: string | null;
}

// ---------------------------------------------------------------------------
// CRUD — types (`types` table) & plain tags (`tags` table)
// ---------------------------------------------------------------------------

/** List all type records, sorted by name. */
export function listTagRecords(db: Database): TagRecord[] {
  const rows = db.prepare(
    `SELECT name, description, fields, relationships, parents, origin, hidden, max_versions, created_at, updated_at FROM types ORDER BY name`,
  ).all() as TypeRow[];
  return rows.map(rowToRecord);
}

/** Get a single type record, or null if no type with that name exists. */
/** Make `name` a type, keeping a plain tag's description, stamps and records (the tag row and its memberships move). */
export function ensureParentType(db: Database, rawName: string): void {
  const name = rawName.replace(/^#+/, "").trim();
  if (!name || db.prepare("SELECT 1 FROM types WHERE name = ?").get(name)) return;
  const now = new Date().toISOString();
  const row = db.prepare("SELECT description, created_at, created_by, created_via FROM tags WHERE name = ?").get(name) as
    | { description: string | null; created_at: string | null; created_by: string | null; created_via: string | null }
    | null;
  db.prepare(
    `INSERT INTO types (name, description, fields, parents, origin, hidden, created_at, updated_at, created_by, created_via)
     VALUES (?, ?, '{}', '[]', 'user', 0, ?, ?, ?, ?)`,
  ).run(name, row?.description ?? null, row?.created_at ?? now, now, row?.created_by ?? null, row?.created_via ?? null);
  if (!row) return;
  db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) SELECT note_id, tag_name FROM note_tags WHERE tag_name = ?").run(name);
  db.prepare("DELETE FROM note_tags WHERE tag_name = ?").run(name);
  db.prepare("DELETE FROM tags WHERE name = ?").run(name);
}

export function getTypeRecord(db: Database, name: string): TagRecord | null {
  const row = db.prepare(
    `SELECT name, description, fields, relationships, parents, origin, hidden, max_versions, created_at, updated_at FROM types WHERE name = ?`,
  ).get(name.replace(/^#+/, "").trim()) as TypeRow | null;
  return row ? rowToRecord(row) : null;
}

/**
 * The record a name has: its type (fields, parents…) or, failing that, its plain tag (a description only, `kind:
 * "tag"`). Callers that must know whether a name is a type use getTypeRecord.
 */
export function getTagRecord(db: Database, tag: string): TagRecord | null {
  const t = db.prepare(
    `SELECT name, description, fields, relationships, parents, origin, hidden, max_versions, created_at, updated_at FROM types WHERE name = ?`,
  ).get(tag) as TypeRow | null;
  if (t) return rowToRecord(t);
  const p = getPlainTag(db, tag);
  if (!p) return null;
  return {
    tag: p.name,
    kind: "tag",
    ...(p.description !== undefined ? { description: p.description } : {}),
    ...(p.created_at ? { created_at: p.created_at } : {}),
    ...(p.updated_at ? { updated_at: p.updated_at } : {}),
  };
}

/** List all plain tags from the `tags` table, sorted by name. */
export function listPlainTags(db: Database): PlainTagRecord[] {
  const rows = db.prepare(
    `SELECT name, description, created_at, updated_at FROM tags ORDER BY name`,
  ).all() as { name: string; description: string | null; created_at: string | null; updated_at: string | null }[];
  return rows.map((r) => ({
    name: r.name,
    ...(r.description != null ? { description: r.description } : {}),
    ...(r.created_at ? { created_at: r.created_at } : {}),
    ...(r.updated_at ? { updated_at: r.updated_at } : {}),
  }));
}

/** Get a single plain tag from `tags`, or null. */
export function getPlainTag(db: Database, name: string): PlainTagRecord | null {
  const r = db.prepare(
    `SELECT name, description, created_at, updated_at FROM tags WHERE name = ?`,
  ).get(name) as { name: string; description: string | null; created_at: string | null; updated_at: string | null } | null;
  if (!r) return null;
  return {
    name: r.name,
    ...(r.description != null ? { description: r.description } : {}),
    ...(r.created_at ? { created_at: r.created_at } : {}),
    ...(r.updated_at ? { updated_at: r.updated_at } : {}),
  };
}

/** Create or update a plain tag's description in `tags`. Refuses types and reserved `parachute*` names. */
export function upsertPlainTag(db: Database, name: string, patch: { description?: string | null }): PlainTagRecord {
  if (isBuiltinType(name) || isReservedParachuteName(name)) {
    throw isBuiltinType(name)
      ? new BuiltinTypeLockedError(name)
      : kindError(`"${name}" is in the reserved "parachute" namespace and cannot be a tag.`, "tag", "choose a name outside the parachute namespace", "reserved_namespace");
  }
  const existingType = db.prepare("SELECT 1 FROM types WHERE name = ?").get(name);
  if (existingType) {
    throw kindError(
      `"${name}" is a type, not a plain tag. Manage it via /api/types/${encodeURIComponent(name)} or manage-types.`,
      "tag",
      `use /api/types/${encodeURIComponent(name)}`,
    );
  }
  const now = new Date().toISOString();
  db.prepare("INSERT OR IGNORE INTO tags (name, created_at, updated_at) VALUES (?, ?, ?)").run(name, now, now);
  if (patch.description !== undefined) {
    db.prepare("UPDATE tags SET description = ?, updated_at = ? WHERE name = ?").run(patch.description, now, name);
  }
  return getPlainTag(db, name)!;
}

/**
 * Thrown by `upsertTagRecord` (and therefore by both `PUT /api/tags/:name`
 * and the MCP `update-tag` tool — this is the single chokepoint both share,
 * see `core/src/store.ts:upsertTagRecord`) when the incoming `parent_names`
 * would create a cycle in the hierarchy (vault#552). Traversal elsewhere
 * (`getTagDescendants`) is already cycle-safe — a visited-set stops it from
 * looping forever — but the WRITE itself was dishonest about creating one:
 * an adversarial or accidental `A→B` then `B→A` (or a bare self-parent)
 * silently succeeded pre-#552. `cycle` is the offending path, e.g.
 * `["A", "B", "A"]` for a direct A↔B cycle, or the longer chain for a
 * transitive one; the SERVER layer scope-scrubs out-of-scope names in it
 * for a tag-scoped caller (`scrubParentCycleError` in core/src/rest/scope.ts),
 * same posture as `TagFieldConflictError`.
 */
/**
 * Thrown by `upsertTagRecord` (core/src/store.ts's chokepoint — REST
 * `PUT /api/tags/:name` and MCP `update-tag` both funnel through it) when a
 * field's declared `default` (vault#553 Decision B) doesn't conform to that
 * SAME field's own `type` (or `enum`, when declared). A bad default is a
 * tag-schema authoring error, not silently-accepted junk that would poison
 * every note gaining the tag — fail closed, same posture as
 * `IndexedFieldError` and `ParentCycleError`. `error_type` is stamped
 * directly (own-field validation leaf, one caller-facing shape) so the
 * generic MCP domain-error mapping (`src/mcp-http.ts`) and REST's dedicated
 * catch branch both surface it without a bespoke class-specific mapping.
 */
export class InvalidFieldDefaultError extends Error {
  code = "INVALID_FIELD_DEFAULT" as const;
  error_type = "invalid_field_default" as const;
  field: string;

  constructor(field: string, message: string) {
    super(message);
    this.name = "InvalidFieldDefaultError";
    this.field = field;
  }
}

/**
 * Thrown by `upsertTagRecord` (core/src/store.ts's chokepoint) when a
 * field's declared `type` isn't one of the recognized values (vault#555
 * — `update-tag{fields:{weird:{type:"frobnicator"}}}` used to be accepted
 * and persisted verbatim, no error, for any NON-indexed field: the only
 * existing type check, `mapFieldType`, ran solely on `indexed: true` fields
 * — see {@link validateFieldType}'s doc comment). Own-field validation leaf,
 * same posture as `InvalidFieldDefaultError`.
 */
export class InvalidFieldTypeError extends Error {
  code = "INVALID_FIELD_TYPE" as const;
  error_type = "invalid_field_type" as const;
  field: string;
  type: string;
  valid_types: readonly string[];

  constructor(field: string, type: string) {
    super(
      `field "${field}" declares unknown type "${type}" — must be one of [${VALID_FIELD_TYPES.join(", ")}]`,
    );
    this.name = "InvalidFieldTypeError";
    this.field = field;
    this.type = type;
    this.valid_types = VALID_FIELD_TYPES;
  }
}

/**
 * Validate that a field's declared `default` (vault#553 Decision B) conforms
 * to its own `type` and (when declared) `enum`. Returns `null` when the
 * field has no `default` (the common case) or the default is valid;
 * otherwise a {@link TagFieldViolation} with `reason: "invalid_default"`.
 * Pure — never throws; the two callers (the store chokepoint's fail-fast
 * pre-validate, and {@link collectTagFieldViolations}'s bundled MCP report)
 * each decide how to surface it.
 *
 * Deliberately independent of `schema-defaults.ts`'s `valueMatchesType` (this
 * module doesn't import that one, and vice versa — no cycle either way) so
 * the two modules' type vocabularies can drift without cross-coupling; the
 * rules are kept in lockstep by hand (string/number/integer/boolean/array/
 * object, the SAME six as `TagFieldSchema.type`'s documented vocabulary).
 */
export function validateFieldDefault(field: string, spec: TagFieldSchema): TagFieldViolation | null {
  if (spec.default === undefined) return null;
  const value = spec.default;
  const typeOk = defaultMatchesType(value, spec.type);
  if (!typeOk) {
    return {
      field,
      reason: "invalid_default",
      message: `field "${field}" declares default ${JSON.stringify(value)}, which does not match its own type "${spec.type}"`,
    };
  }
  if (spec.enum && spec.enum.length > 0 && typeof value === "string" && !spec.enum.includes(value)) {
    return {
      field,
      reason: "invalid_default",
      message: `field "${field}" declares default "${value}", which is not one of its own enum values [${spec.enum.join(", ")}]`,
    };
  }
  return null;
}

/**
 * The full recognized vocabulary for `TagFieldSchema.type` — storage/
 * advisory validation accepts all eight; only `string`/`integer`/`boolean`/
 * `reference`/`date` are INDEXABLE (that narrower subset is
 * `indexed-fields.ts`'s `TYPE_MAP`, enforced separately via `mapFieldType`
 * for `indexed: true` fields). Matches `defaultMatchesType`'s switch and
 * `schema-defaults.ts`'s `SchemaField.type` union — kept in lockstep by hand
 * across the two deliberately-decoupled modules (see `validateFieldDefault`'s
 * doc comment for why they don't cross-import).
 *
 * `reference` (vault#typed-reference-field) is a dual-write field type: the
 * value is stored + validated exactly like `string` (an id/path/title the
 * caller passes), AND the write path (`core/src/store.ts` — see
 * `BunSqliteStore.syncReferenceFieldLinks`) additionally resolves that value
 * to a note and maintains a graph `links` edge from this note to the
 * resolved target, with `relationship` set to the field name. See
 * `docs/design/typed-reference-field.md` for the full design + known gaps.
 *
 * `date` stores/validates like `string` (an ISO-8601 date or timestamp) so
 * indexed `date` fields sort correctly under a plain TEXT comparison — see
 * `defaultMatchesType`'s `"date"` case and `schema-defaults.ts`'s
 * `valueMatchesType`, both of which reuse `cursor.ts`'s `timestampToMs`
 * (the SAME UTC-correct parser `date_filter`'s `updated_at` bound uses) so
 * there's exactly one ISO-parsing implementation in the codebase, not two.
 */
export const VALID_FIELD_TYPES = ["string", "number", "integer", "boolean", "array", "object", "reference", "date", "json"] as const;

export const MAX_STRUCTURED_FIELD_DEPTH = 3;

/**
 * Every key a field declaration may carry: {@link TagFieldSchema}'s, plus the built-ins' own (`since`, `ask`, `gate`;
 * builtin-types.ts `StructuredFieldSpec`). A key outside this set was stored and then ignored (T-797 H1: `values`
 * beside `strict: true` enforced nothing), so a write that brings one is refused by {@link findUnknownFieldSpecKey}.
 */
export const FIELD_SPEC_KEYS: ReadonlySet<string> = new Set([
  "type",
  "description",
  "enum",
  "indexed",
  "strict",
  "required",
  "cardinality",
  "many",
  "fields",
  "open",
  "key",
  "unique",
  "default",
  "target_types",
  "target_tags",
  "since",
  "ask",
  "gate",
]);

/** Words people and models reach for in a field declaration, and the key that means it. */
export const FIELD_SPEC_KEY_ALIASES: Readonly<Record<string, string>> = {
  values: "enum",
  options: "enum",
  choices: "enum",
  allowed: "enum",
  allowed_values: "enum",
  target: "target_types",
  targets: "target_types",
  target_type: "target_types",
  references: "target_types",
  multiple: "cardinality",
  multi: "cardinality",
  list: "cardinality",
  is_array: "cardinality",
  index: "indexed",
  default_value: "default",
  defaultValue: "default",
  desc: "description",
  kind: "type",
};

export interface UnknownFieldSpecKey {
  /** The field's name, dotted for a nested one (`address.city`). */
  field: string;
  key: string;
  did_you_mean?: string;
}

/**
 * The first key in `incoming`'s field declarations that no field takes (see {@link FIELD_SPEC_KEYS}), or null. A key
 * already stored on the same field with the same value passes, so a schema saved before this check can be sent back
 * as it was (a read-modify-write of the whole map); `_`-prefixed keys pass, as on every REST body. Nested `fields` are
 * walked.
 */
export function findUnknownFieldSpecKey(
  incoming: Record<string, unknown>,
  existing?: Record<string, unknown> | null,
  prefix = "",
): UnknownFieldSpecKey | null {
  for (const [name, raw] of Object.entries(incoming)) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const spec = raw as Record<string, unknown>;
    const prevRaw = existing?.[name];
    const prev = prevRaw && typeof prevRaw === "object" && !Array.isArray(prevRaw) ? (prevRaw as Record<string, unknown>) : null;
    for (const key of Object.keys(spec)) {
      if (FIELD_SPEC_KEYS.has(key) || key.startsWith("_")) continue;
      if (prev && Object.hasOwn(prev, key) && stableJson(prev[key]) === stableJson(spec[key])) continue;
      const near = closestParam(key, FIELD_SPEC_KEYS, FIELD_SPEC_KEY_ALIASES);
      const aliased = FIELD_SPEC_KEY_ALIASES[key] === near;
      return {
        field: `${prefix}${name}`,
        key,
        // As REST's own suggestions (params.ts suggest): an alias always stands; a near name only when it is nearer
        // than the key is long.
        ...(near && (aliased || editDistance(key, near) < key.length) ? { did_you_mean: near } : {}),
      };
    }
    const nested = spec.fields;
    if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      const prevNested = prev?.fields && typeof prev.fields === "object" && !Array.isArray(prev.fields) ? (prev.fields as Record<string, unknown>) : null;
      const found = findUnknownFieldSpecKey(nested as Record<string, unknown>, prevNested, `${prefix}${name}.`);
      if (found) return found;
    }
  }
  return null;
}

/** JSON with object keys sorted, so a value sent back with its keys in another order still matches. */
function stableJson(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stableJson).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

/** The keys a caller may write, as the brief and refusals list them (the built-ins' own `since`, `ask`, `gate` aside). */
export const WRITABLE_FIELD_SPEC_KEYS: readonly string[] = [...FIELD_SPEC_KEYS].filter((k) => k !== "since" && k !== "ask" && k !== "gate");

/** The words of an unknown field-spec key's refusal, the same on REST and MCP. */
export function unknownFieldSpecKeyMessage(u: UnknownFieldSpecKey): { message: string; hint: string } {
  const accepted = WRITABLE_FIELD_SPEC_KEYS.join(", ");
  const fix = u.did_you_mean ? ` Did you mean \`${u.did_you_mean}\`?` : "";
  const example =
    u.did_you_mean === "enum"
      ? ' e.g. {"type": "string", "enum": ["a", "b"]}'
      : u.did_you_mean === "target_types"
        ? ' e.g. {"type": "reference", "target_types": ["client"]}'
        : u.did_you_mean === "cardinality"
          ? ' e.g. {"type": "reference", "cardinality": "many"}'
          : "";
  return {
    message: `A field declaration has no key \`${u.key}\` (field "${u.field}").${fix} A field takes: ${accepted}. Nothing was changed.`,
    hint: u.did_you_mean ? `use ${u.did_you_mean}${example}` : `a field takes: ${accepted}`,
  };
}

function validateStructuredSpecDepthAndTypes(
  fieldPath: string,
  spec: TagFieldSchema,
  depth: number,
): TagFieldViolation[] {
  const out: TagFieldViolation[] = [];
  if (spec.type && !(VALID_FIELD_TYPES as readonly string[]).includes(spec.type)) {
    out.push({
      field: fieldPath,
      reason: "invalid_type",
      message: `field "${fieldPath}" declares unknown type "${spec.type}" — must be one of [${VALID_FIELD_TYPES.join(", ")}]`,
    });
    return out;
  }
  if (spec.fields !== undefined) {
    if (spec.type && spec.type !== "object") {
      out.push({
        field: fieldPath,
        reason: "invalid_type",
        message: `field "${fieldPath}" declares nested \`fields\` but has type "${spec.type}" — nested fields only apply to type "object"`,
      });
      return out;
    }
    if (depth >= MAX_STRUCTURED_FIELD_DEPTH) {
      out.push({
        field: fieldPath,
        reason: "invalid_type",
        message: `field "${fieldPath}" exceeds maximum structured object depth of ${MAX_STRUCTURED_FIELD_DEPTH}`,
      });
      return out;
    }
    if (!spec.fields || typeof spec.fields !== "object" || Array.isArray(spec.fields)) {
      out.push({
        field: fieldPath,
        reason: "invalid_type",
        message: `field "${fieldPath}" nested \`fields\` must be a plain object mapping field name → spec`,
      });
      return out;
    }
    for (const [subName, subSpec] of Object.entries(spec.fields)) {
      if (!subSpec || typeof subSpec !== "object" || Array.isArray(subSpec)) {
        out.push({
          field: `${fieldPath}.${subName}`,
          reason: "invalid_type",
          message: `field "${fieldPath}.${subName}" must be a field spec object`,
        });
        continue;
      }
      out.push(...validateStructuredSpecDepthAndTypes(`${fieldPath}.${subName}`, subSpec, depth + 1));
    }
  }
  return out;
}

export function validateFieldType(field: string, spec: TagFieldSchema): TagFieldViolation | null {
  const all = validateStructuredSpecDepthAndTypes(field, spec, 0);
  return all[0] ?? null;
}

/** `target_tags` / `target_types` must be a non-empty array of non-empty strings, and only on `reference` fields. */
export function validateTargetTags(field: string, spec: TagFieldSchema): TagFieldViolation | null {
  const tt = (spec.target_types ?? spec.target_tags) as unknown;
  if (tt === undefined) return null;
  if (!Array.isArray(tt) || tt.length === 0 || !tt.every((t) => typeof t === "string" && t.trim() !== "")) {
    return {
      field,
      reason: "invalid_target_tags",
      message: `field "${field}" target_types must be a non-empty array of type names`,
    };
  }
  if (spec.type !== "reference") {
    return {
      field,
      reason: "invalid_target_tags",
      message: `field "${field}" declares target_types but has type "${spec.type}" — target_types only applies to type "reference"`,
    };
  }
  return null;
}

export function collectOwnFieldDefaultAndTypeViolations(
  incomingFields: Record<string, TagFieldSchema>,
): TagFieldViolation[] {
  const violations: TagFieldViolation[] = [];
  for (const [fieldName, spec] of Object.entries(incomingFields)) {
    violations.push(...validateStructuredSpecDepthAndTypes(fieldName, spec, 0));
    const defaultViolation = validateFieldDefault(fieldName, spec);
    if (defaultViolation) violations.push(defaultViolation);
    const ttViolation = validateTargetTags(fieldName, spec);
    if (ttViolation) violations.push(ttViolation);
  }
  return violations;
}

/** Same eight-type vocabulary as `TagFieldSchema.type`'s doc comment. Unknown/unset types pass (nothing to check against). */
function defaultMatchesType(value: unknown, type: string): boolean {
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
    // `reference` stores/validates like `string` — the value is the
    // id/path/title the write path resolves to a target note. See
    // VALID_FIELD_TYPES's doc comment.
    case "reference":
      return typeof value === "string";
    // `date` accepts an ISO-8601 date (`YYYY-MM-DD`) or full RFC3339
    // timestamp — the SAME grammar `date_filter`'s `updated_at` bound
    // parses (`timestampToMs`, imported from cursor.ts), not a second,
    // independently-drifting date parser. See VALID_FIELD_TYPES's doc
    // comment.
    case "date":
      return typeof value === "string" && timestampToMs(value) !== null;
    case "json":
      return true;
    default:
      return true;
  }
}

/**
 * What a type write asked for (`onlyNew`, `newFields`) isn't so, and nothing was written: the name is taken by a type or a
 * plain tag, the type has `fields` already, or there is no such type to add them to.
 */
export class TypeConditionError extends Error {
  constructor(readonly error_type: "type_exists" | "field_exists" | "tag_not_found", readonly type: string, readonly fields?: string[]) {
    super(`${error_type === "tag_not_found" ? `There is no type "${type}"` : fields ? `"${type}" already has ${fields.join(", ")}` : `"${type}" is there already`}, so nothing was written.`);
    this.name = "TypeConditionError";
  }
}

/** Throw when the name is a type or a plain tag. A caller that goes on to write does both in one transaction. */
export function assertNameFree(db: Database, name: string): void {
  if (getTypeRecord(db, name) || getPlainTag(db, name)) throw new TypeConditionError("type_exists", name);
}

export class ParentCycleError extends Error {
  code = "PARENT_CYCLE" as const;
  error_type = "parent_cycle" as const;
  tag: string;
  cycle: string[];

  constructor(tag: string, cycle: string[]) {
    super(
      `parent_cycle: setting "${tag}"'s parent_names would create a cycle: ${cycle.join(" → ")}`,
    );
    this.name = "ParentCycleError";
    this.tag = tag;
    this.cycle = cycle;
  }
}

/**
 * Upsert a tag record — partial update. Any field left `undefined` is
 * preserved. Pass `null` explicitly to clear a column. Always touches
 * `updated_at`; sets `created_at` on first insert.
 *
 * Cycle guard (vault#552): when `patch.parent_names` is a non-empty array,
 * validate it against the CURRENT hierarchy (loaded fresh — this function is
 * the shared chokepoint for both REST and MCP, so it can't rely on a
 * possibly-stale caller cache) before touching any row. A conflicting parent
 * throws {@link ParentCycleError} and nothing is persisted — same
 * fail-closed-before-any-write posture as the cross-tag field-conflict
 * checks in this module.
 */
export function upsertTagRecord(
  db: Database,
  tag: string,
  patch: {
    description?: string | null;
    fields?: Record<string, TagFieldSchema> | null;
    relationships?: TagRelationshipMap | null;
    parent_names?: string[] | null;
    hidden?: boolean;
    /** The history cap; null takes it off. */
    max_versions?: number | null;
    /** Legacy param: "tag" is refused on schema 34 types (demote is not allowed on built-ins or types with fields/parents). */
    kind?: TagKind;
  },
): TagRecord {
  if (patch.kind !== undefined && patch.kind !== "type" && patch.kind !== "tag") {
    throw kindError(`kind is "type" or "tag", not ${JSON.stringify(patch.kind)}.`, "kind", 'kind: "type"');
  }

  // Absolute built-in type lock (§5.4): no caller, admin included, force or not, may alter a built-in's
  // description, parents, relationships, hidden flag, or any registry-declared field. Adding undeclared fields is
  // allowed on open/builder/admin built-ins, refused on shell/trust.
  const builtin = builtinOf(tag);
  if (builtin) {
    if (patch.kind === "tag") throw new BuiltinTypeLockedError(tag);
    if (patch.description !== undefined && patch.description !== builtin.description) {
      throw new BuiltinTypeLockedError(
        tag,
        `[builtin_type_locked] "${tag}" is one of Parachute's own types: its description is locked. Leave it alone.`,
      );
    }
    if (patch.parent_names !== undefined && patch.parent_names !== null && patch.parent_names.length > 0) {
      throw new BuiltinTypeLockedError(
        tag,
        `[builtin_type_locked] "${tag}" is one of Parachute's own types: it cannot be re-parented.`,
      );
    }
    if (patch.relationships !== undefined && patch.relationships !== null) {
      throw new BuiltinTypeLockedError(tag);
    }
    if (patch.hidden !== undefined && patch.hidden !== true) {
      throw new BuiltinTypeLockedError(tag);
    }
    if (patch.max_versions !== undefined) {
      throw new BuiltinTypeLockedError(
        tag,
        `[builtin_type_locked] "${tag}" is one of Parachute's own types: its records follow the vault's history setting. Leave it alone.`,
      );
    }
    if (patch.fields !== undefined) {
      if (builtin.cls === "shell" || builtin.cls === "trust") {
        throw new BuiltinTypeLockedError(
          tag,
          `[builtin_type_locked] "${tag}" is one of Parachute's own ${builtin.cls} types: fields cannot be added to or changed on it. Leave it alone.`,
        );
      }
      if (patch.fields === null) {
        throw new BuiltinTypeLockedError(
          tag,
          `[builtin_type_locked] "${tag}" is one of Parachute's own types: its declared fields cannot be removed.`,
        );
      }
      // Check that no registry-declared field is being altered or removed (only user-added fields may be written)
      const userOnly: Record<string, TagFieldSchema> = {};
      for (const [fname, fspec] of Object.entries(patch.fields)) {
        if (fname in builtin.fields) {
          if (!sameJsonValue(fspec, builtin.fields[fname])) {
            throw new BuiltinTypeLockedError(
              tag,
              `[builtin_type_locked] "${tag}" is one of Parachute's own types: declared field "${fname}" cannot be altered.`,
            );
          }
          continue;
        }
        userOnly[fname] = fspec;
      }
      // A built-in that refuses undeclared fields (a notification, T-668) takes no added ones either.
      if (!builtin.openTopLevel && Object.keys(userOnly).length > 0) {
        throw new BuiltinTypeLockedError(
          tag,
          `[builtin_type_locked] "${tag}" is one of Parachute's own types and takes only its declared fields: none can be added. Leave it alone.`,
        );
      }
      const now = new Date().toISOString();
      db.prepare("UPDATE types SET fields = ?, updated_at = ? WHERE name = ?").run(
        JSON.stringify(userOnly),
        now,
        tag,
      );
    }
    return getTagRecord(db, tag)!;
  }

  const badCap = maxVersionsProblem(tag, patch.max_versions);
  if (badCap) throw Object.assign(new Error(badCap.message), badCap);

  // Reserved namespace guard (§5.1): nobody may create a non-builtin `parachute*` type
  if (isReservedParachuteName(tag)) {
    throw kindError(
      `"${tag}" is in the reserved "parachute" namespace. Only Parachute's built-in types live under "parachute/".`,
      "type",
      "choose a type name outside the parachute namespace",
      "reserved_namespace",
    );
  }

  // No subtypes of a built-in type (§5.4)
  if (patch.parent_names != null && patch.parent_names.length > 0) {
    for (const p of patch.parent_names) {
      if (isBuiltinType(p)) {
        throw new BuiltinTypeLockedError(
          p,
          `[builtin_type_locked] "${p}" is one of Parachute's own types and cannot have subtypes.`,
        );
      }
    }
    const hierarchy = loadTagHierarchy(db);
    const cycle = findParentCycle(hierarchy, tag, patch.parent_names);
    if (cycle) throw new ParentCycleError(tag, cycle);
    // Only types have parents and children (§2.2): a parent is a type. One named as a parent that is a plain tag, or
    // no name yet, becomes one, its records moved with it, so `type: <parent>` finds them. Never written back to a tag.
    for (const p of patch.parent_names) ensureParentType(db, p);
  }

  const now = new Date().toISOString();
  // One name, one space (§2.2): if the name is NOT already in `types`, check whether this patch defines
  // type semantics (`kind: "type"`, non-empty `fields`/`parent_names`/`relationships`, or `hidden`).
  // If NOT (e.g. a bare `upsertTagRecord("todo", {})` or description-only update on a plain tag), store in `tags`.
  const alreadyType = !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(tag);
  const hasStructuredProps =
    (patch.fields !== undefined && patch.fields !== null && Object.keys(patch.fields).length > 0) ||
    (patch.parent_names !== undefined && patch.parent_names !== null && patch.parent_names.length > 0) ||
    (patch.relationships !== undefined && patch.relationships !== null && Object.keys(patch.relationships).length > 0) ||
    typeof patch.max_versions === "number";
  if (patch.kind === "tag" && hasStructuredProps) {
    throw kindError(
      `"${tag}" can't be a plain tag while it has fields, parent_names or max_versions. Remove them first, or leave it a type.`,
      "kind",
      "drop kind, or clear fields, parent_names and max_versions",
    );
  }
  const hasTypeProps = patch.kind === "type" || hasStructuredProps || patch.hidden !== undefined;
  const inTags = !alreadyType && !!db.prepare("SELECT 1 FROM tags WHERE name = ?").get(tag);
  if (!alreadyType && !hasTypeProps) {
    if (patch.kind === "tag" && isParent(db, tag)) {
      throw kindError(
        `"${tag}" is another type's parent, and a parent is a type. Remove it from the children's parent_names first.`,
        "kind",
        "clear the children's parent_names",
      );
    }
    const updatedPlain = upsertPlainTag(db, tag, {
      ...(patch.description !== undefined ? { description: patch.description } : {}),
    });
    return {
      tag: updatedPlain.name,
      description: updatedPlain.description,
      kind: "tag",
      origin: "user",
      hidden: false,
      created_at: updatedPlain.created_at,
      updated_at: updatedPlain.updated_at,
    };
  }
  if (inTags) {
    const oldTagRow = db.prepare("SELECT description, created_at, created_by, created_via FROM tags WHERE name = ?").get(tag) as {
      description: string | null;
      created_at: string | null;
      created_by: string | null;
      created_via: string | null;
    } | null;
    db.prepare(
      `INSERT OR IGNORE INTO types (name, description, fields, parents, origin, hidden, created_at, updated_at, created_by, created_via)
       VALUES (?, ?, '{}', '[]', 'user', 0, ?, ?, ?, ?)`,
    ).run(tag, oldTagRow?.description ?? null, oldTagRow?.created_at ?? now, now, oldTagRow?.created_by ?? null, oldTagRow?.created_via ?? null);
    db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) SELECT note_id, tag_name FROM note_tags WHERE tag_name = ?").run(tag);
    db.prepare("DELETE FROM note_tags WHERE tag_name = ?").run(tag);
    db.prepare("DELETE FROM tags WHERE name = ?").run(tag);
  } else {
    db.prepare(
      "INSERT OR IGNORE INTO types (name, fields, parents, origin, hidden, created_at, updated_at) VALUES (?, '{}', '[]', 'user', 0, ?, ?)",
    ).run(tag, now, now);
  }

  const existing = getTagRecord(db, tag);

  const description =
    patch.description === undefined ? (existing?.description ?? null) : patch.description;
  const fieldsObj =
    patch.fields === undefined ? existing?.fields : patch.fields === null ? undefined : patch.fields;
  const fields = fieldsObj && Object.keys(fieldsObj).length > 0 ? JSON.stringify(fieldsObj) : "{}";
  const relationships =
    patch.relationships === undefined
      ? jsonOrNull(existing?.relationships)
      : jsonOrNull(patch.relationships);
  const parentsArr =
    patch.parent_names === undefined ? existing?.parent_names : patch.parent_names === null ? undefined : patch.parent_names;
  const parents = parentsArr && parentsArr.length > 0 ? JSON.stringify(parentsArr) : "[]";
  const hidden = patch.hidden === undefined ? (existing?.hidden ? 1 : 0) : patch.hidden ? 1 : 0;
  const maxVersions = patch.max_versions === undefined ? (existing?.max_versions ?? null) : patch.max_versions;

  if (patch.kind === "tag") {
    const structured = fields !== "{}" || parents !== "[]" || maxVersions !== null;
    if (structured) {
      throw kindError(
        `"${tag}" can't be a plain tag while it has fields, parent_names or max_versions. Remove them first, or leave it a type.`,
        "kind",
        "drop kind, or clear fields, parent_names and max_versions",
      );
    }
    if (isParent(db, tag)) {
      throw kindError(
        `"${tag}" is another type's parent, and a parent is a type. Remove it from the children's parent_names first.`,
        "kind",
        "clear the children's parent_names",
      );
    }
    // Demote empty user type back to plain tag
    db.prepare(
      "INSERT OR IGNORE INTO tags (name, description, created_at, updated_at) VALUES (?, ?, ?, ?)",
    ).run(tag, description, existing?.created_at ?? now, now);
    db.prepare("INSERT OR IGNORE INTO note_tags (note_id, tag_name) SELECT note_id, type_name FROM record_types WHERE type_name = ?").run(tag);
    db.prepare("DELETE FROM record_types WHERE type_name = ?").run(tag);
    db.prepare("DELETE FROM types WHERE name = ?").run(tag);
    return {
      tag,
      ...(description != null ? { description } : {}),
      created_at: existing?.created_at ?? now,
      updated_at: now,
    };
  }

  db.prepare(
    `UPDATE types
       SET description = ?, fields = ?, relationships = ?, parents = ?, hidden = ?, max_versions = ?, updated_at = ?
     WHERE name = ?`,
  ).run(description, fields, relationships, parents, hidden, maxVersions, now, tag);
  // Hiding a type drops its records' vectors (embedding/vectors.ts); showing it again leaves them pending.
  if (hidden === 1 && !existing?.hidden) dropHiddenTypeVectors(db, tag);

  return getTagRecord(db, tag)!;
}

// ---------------------------------------------------------------------------
// CRUD — schema-only facade (back-compat)
// ---------------------------------------------------------------------------

/** List schema-only views for user types that have a description or fields set. */
export function listTagSchemas(db: Database): TagSchema[] {
  const rows = db.prepare(
    "SELECT name, description, fields, origin FROM types WHERE origin = 'user' AND (description IS NOT NULL OR (fields IS NOT NULL AND fields NOT IN ('', '{}', 'null'))) ORDER BY name",
  ).all() as { name: string; description: string | null; fields: string | null; origin: string }[];
  return rows.map((r) => {
    const f = parseJson<Record<string, TagFieldSchema>>(r.fields);
    return {
      tag: r.name,
      description: r.description ?? undefined,
      fields: f && Object.keys(f).length > 0 ? f : undefined,
    };
  });
}

export function getTagSchema(db: Database, tag: string): TagSchema | null {
  const rec = getTagRecord(db, tag);
  if (!rec) return null;
  if (rec.description === undefined && (!rec.fields || Object.keys(rec.fields).length === 0)) return null;
  return {
    tag: rec.tag,
    description: rec.description,
    fields: rec.fields,
  };
}

export function getTagSchemaMap(
  db: Database,
): Record<string, { description?: string; fields?: Record<string, TagFieldSchema> }> {
  const map: Record<string, { description?: string; fields?: Record<string, TagFieldSchema> }> = {};
  for (const s of listTagSchemas(db)) {
    map[s.tag] = { description: s.description, fields: s.fields };
  }
  return map;
}

export function upsertTagSchema(
  db: Database,
  tag: string,
  schema: { description?: string; fields?: Record<string, TagFieldSchema> },
): TagSchema {
  upsertTagRecord(db, tag, {
    kind: "type",
    description: schema.description ?? null,
    fields: schema.fields ?? null,
  });
  return getTagSchema(db, tag) ?? { tag, description: schema.description, fields: schema.fields };
}

export function deleteTagSchema(db: Database, tag: string): boolean {
  if (isBuiltinType(tag)) throw new BuiltinTypeLockedError(tag);
  const before = getTagSchema(db, tag);
  if (!before) return false;
  db.prepare(
    "UPDATE types SET description = NULL, fields = '{}', updated_at = ? WHERE name = ?",
  ).run(new Date().toISOString(), tag);
  return true;
}

// ---------------------------------------------------------------------------
// Validation — relationships (opaque vocabulary map)
// ---------------------------------------------------------------------------

/**
 * Validate a `relationships` payload before persisting. `relationships` is
 * an **opaque vocabulary map**: a JSON object whose keys are relationship
 * names and whose values are arbitrary JSON the declaring app interprets
 * (e.g. the Weaver / structural-link picker's `{ "works-on": { from, to } }`
 * shape). Vault does not enforce any inner structure — it stores and returns
 * the values verbatim.
 *
 * Rules (the only ones):
 *   - The top-level value must be a plain JSON object (a map). A top-level
 *     array or primitive is rejected — relationships is a map, not a list.
 *   - The payload must be JSON-serializable (no circular refs / functions /
 *     bigints), since it's persisted as a JSON column.
 *
 * Returns the value verbatim (round-trips through JSON.parse(JSON.stringify)
 * to both prove serializability and strip anything non-serializable). The
 * historical typed shape `{ target_tag, cardinality }` is a valid opaque map,
 * so this is a backwards-compatible superset — existing typed declarations
 * and callers keep working unchanged.
 *
 * Phase 1 was already informational ("declarations are not enforced at write
 * time"); dropping the inner-shape gate is consistent with that intent.
 */
export function validateRelationships(raw: unknown): Record<string, unknown> {
  // `error_type` (vault#554) is attached directly on the thrown Error
  // (duck-typed extra property, same pattern as QueryError's optional
  // fields) rather than via a dedicated class — this is a validation
  // leaf with one caller-facing shape, not a reusable domain error. Both
  // REST (src/routes.ts, which already hardcodes this same string) and the
  // generic MCP domain-error mapping (src/mcp-http.ts) key off it.
  if (raw === null || raw === undefined) {
    throw relationshipsError("relationships: expected an object, got null/undefined");
  }
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw relationshipsError(
      "relationships: expected an object mapping relationship name → value (got an array or primitive)",
    );
  }
  for (const rel of Object.keys(raw as Record<string, unknown>)) {
    if (!rel) {
      throw relationshipsError("relationships: keys must be non-empty strings");
    }
  }
  // Round-trip through JSON to (a) confirm the payload is serializable —
  // the column is stored as JSON — and (b) return a clean, owned copy with
  // no non-JSON values lingering. Throws on circular refs / bigint / etc.
  let serialized: string;
  try {
    serialized = JSON.stringify(raw);
  } catch (err) {
    throw relationshipsError(`relationships: value must be JSON-serializable (${(err as Error).message})`);
  }
  return JSON.parse(serialized) as Record<string, unknown>;
}

function relationshipsError(message: string): Error {
  return Object.assign(new Error(message), { error_type: "invalid_relationships" as const });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function rowToRecord(row: TypeRow): TagRecord {
  const builtin = builtinOf(row.name);
  const storedFields = parseJson<Record<string, TagFieldSchema>>(row.fields);
  const userFields = storedFields && Object.keys(storedFields).length > 0 ? storedFields : undefined;
  const parents = parseJson<string[]>(row.parents);
  if (builtin) {
    // Registry is authoritative for built-in definitions; row holds only user-added fields (§4.1)
    const mergedFields: Record<string, TagFieldSchema> = {
      ...(userFields ?? {}),
      ...(builtin.fields as Record<string, TagFieldSchema>),
    };
    return {
      tag: row.name,
      origin: "builtin",
      hidden: true,
      audience: builtin.audience,
      cls: builtin.cls,
      description: builtin.description,
      fields: Object.keys(mergedFields).length > 0 ? mergedFields : undefined,
      created_at: row.created_at ?? undefined,
      updated_at: row.updated_at ?? undefined,
    };
  }
  return {
    tag: row.name,
    origin: "user",
    hidden: row.hidden === 1,
    description: row.description ?? undefined,
    fields: userFields,
    relationships: parseJson<TagRelationshipMap>(row.relationships),
    parent_names: parents && parents.length > 0 ? parents : undefined,
    ...(row.max_versions !== null ? { max_versions: row.max_versions } : {}),
    created_at: row.created_at ?? undefined,
    updated_at: row.updated_at ?? undefined,
  };
}

function parseJson<T>(raw: string | null): T | undefined {
  if (raw === null || raw === undefined) return undefined;
  try { return JSON.parse(raw) as T; } catch { return undefined; }
}

function jsonOrNull(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === "string") {
    // Already-encoded payload (e.g. when copying from an existing row).
    return value;
  }
  return JSON.stringify(value);
}

// ---------------------------------------------------------------------------
// Cross-tag field validation (vault#553 / #554) — update-tag messaging
// ---------------------------------------------------------------------------

/**
 * A single field-declaration violation surfaced by {@link collectTagFieldViolations}.
 * `reason` is a stable machine-checkable slug; `message` is the existing
 * human-readable prose (unchanged wording, just no longer thrown on the
 * first hit).
 */
export interface TagFieldViolation {
  field: string;
  reason:
    | "type_conflict"
    | "indexed_flag_conflict"
    | "unsupported_indexed_type"
    | "invalid_field_name"
    | "invalid_default"
    | "invalid_type"
    | "invalid_target_tags";
  message: string;
  /**
   * The conflicting declarer tag — present on the cross-tag reasons
   * (`type_conflict` / `indexed_flag_conflict`) only; the solo own-field
   * reasons have no other party. Core populates it unconditionally
   * (scope-unaware by architecture); the SERVER layers scrub it — and
   * generalize `message` — when the declarer is outside a tag-scoped
   * caller's allowlist (`scrubTagFieldViolationsByScope` in
   * core/src/rest/scope.ts), so a scoped session learns THAT a conflict exists
   * (the write is still rejected — integrity is scope-independent) but not
   * WHICH out-of-scope tag it conflicts with or what that tag declares.
   */
  other_tag?: string;
}

/**
 * Thrown by `update-tag` (MCP tool + REST `PUT /api/tags/:name`) when one or
 * more fields in the incoming `fields` payload conflict with another tag's
 * declaration, or declare an unindexable/invalid indexed field. Carries
 * EVERY violation found in the call (vault#553 settled complaint: the prior
 * behavior threw on the FIRST offending field and silently never reported
 * the rest — two testers independently assumed the other fields had landed).
 * The message states explicitly that no changes were applied — the whole
 * `upsertTagRecord` call is validated BEFORE any write, so a rejection here
 * always leaves the tag record untouched (atomicity unchanged from before;
 * this only improves what the caller is told).
 */
export class TagFieldConflictError extends Error {
  code = "TAG_FIELD_CONFLICT" as const;
  error_type = "tag_field_conflict" as const;
  tag: string;
  violations: TagFieldViolation[];

  constructor(tag: string, violations: TagFieldViolation[]) {
    const summary = violations.map((v) => `${v.field} (${v.reason}): ${v.message}`).join("; ");
    super(
      `tag_field_conflict: ${violations.length} field violation(s) for type "${tag}" — no changes were applied. ${summary}`,
    );
    this.name = "TagFieldConflictError";
    this.tag = tag;
    this.violations = violations;
  }
}

/**
 * Validate the fields a caller is declaring/redeclaring for `tag` against
 * every OTHER tag's schema — `type` and `indexed` must agree across all
 * declarers (both are global per field). Returns every violation found —
 * never throws — so the caller can report the complete set in one
 * structured error (or none, when the array is empty).
 *
 * `incomingFields` is the set of fields THIS call is declaring (MCP:
 * `params.fields`; REST: `body.fields`) — not the full merged field map.
 * Fields the call doesn't touch were already valid (or already accepted)
 * and are not re-validated here, matching the pre-#553 scope of the check.
 *
 * Two deliberate exclusions preserve pre-existing wire contracts
 * (vault#554 — statuses/error_types on previously-working calls must not
 * change):
 *
 * 1. The SEPARATE own-field checks (unsupported type for indexing,
 *    invalid identifier) are NOT included — REST's `PUT /api/tags/:name`
 *    has an established, tested single-violation `IndexedFieldError` →
 *    400 `invalid_indexed_field` contract for those (vault#478). Use
 *    {@link collectTagFieldViolations} (own-field checks included) for a
 *    caller — MCP's `update-tag` tool — with no such prior contract.
 * 2. The type-conflict check is SKIPPED for any field whose INCOMING spec
 *    is `indexed: true` (wire review, vault#554): a both-indexed cross-tag
 *    type conflict already errors on main via `store.upsertTagRecord` →
 *    `declareField`'s cross-declarer sqlite-type check (`IndexedFieldError`
 *    → 400 `invalid_indexed_field`), and reporting it here would flip that
 *    established 400 to a 422. Letting it fall through preserves the 400.
 *    No case is silently re-accepted by the skip: an incoming-indexed type
 *    conflict against an INDEXED declarer hits declareField's 400; against
 *    a NON-indexed declarer the indexed-FLAG conflict below still fires
 *    (the flags necessarily differ). What this function newly reports —
 *    both silent 200s on main — is (a) type conflicts on NON-indexed
 *    incoming fields and (b) indexed-flag conflicts.
 */
export function collectCrossTagFieldViolations(
  db: Database,
  tag: string,
  incomingFields: Record<string, TagFieldSchema>,
): TagFieldViolation[] {
  // Built-in declared fields are local to their type and exempt from vault-wide agreement (§2.5).
  if (isBuiltinType(tag)) return [];
  const violations: TagFieldViolation[] = [];
  const otherSchemas = listTagSchemas(db).filter((s) => s.tag !== tag && !isBuiltinType(s.tag));

  for (const [fieldName, spec] of Object.entries(incomingFields)) {
    const incomingIndexed = spec.indexed === true;
    for (const other of otherSchemas) {
      const otherSpec = other.fields?.[fieldName];
      if (!otherSpec) continue;
      // See doc comment exclusion 2: incoming-indexed type conflicts keep
      // their pre-existing declareField → 400 invalid_indexed_field path.
      if (!incomingIndexed && otherSpec.type !== spec.type) {
        violations.push({
          field: fieldName,
          reason: "type_conflict",
          message: `field "${fieldName}" type conflict: type "${other.tag}" declares it "${otherSpec.type}", and "${tag}" asks for "${spec.type}". A field name means the same in every type that declares it: declare it here as {type: "${otherSpec.type}"}, give this field another name, or change it on "${other.tag}" first (manage-types {name: "${other.tag}", fields: {"${fieldName}": {type: "${spec.type}"}}}).`,
          other_tag: other.tag,
        });
      }
      if ((otherSpec.indexed === true) !== incomingIndexed) {
        violations.push({
          field: fieldName,
          reason: "indexed_flag_conflict",
          message: `field "${fieldName}" indexed-flag conflict: type "${tag}" sets indexed=${incomingIndexed}; type "${other.tag}" sets indexed=${otherSpec.indexed === true}. A field name means the same in every type that declares it: match "${other.tag}" here (indexed: ${otherSpec.indexed === true}), or give this field another name.`,
          other_tag: other.tag,
        });
      }
    }
  }
  return violations;
}

/**
 * Full field-violation collection: {@link collectCrossTagFieldViolations}
 * PLUS EVERY own-field check — {@link collectOwnFieldDefaultAndTypeViolations}
 * (a non-conforming `default`, vault#553 Decision B; an unrecognized `type`,
 * vault#555) AND the indexed-only checks (unsupported type for indexing,
 * invalid identifier). Used by the MCP `update-tag` tool, which — unlike
 * REST's indexed-type/name path — had no prior single-violation
 * status-code contract to preserve for those two (its old inline loop threw
 * an unstructured `Error` for them, same as everything else pre-#554);
 * collecting everything here is a strict improvement. See
 * {@link collectCrossTagFieldViolations}'s doc comment for why REST calls
 * that narrower function directly for the CROSS-tag checks, then ALSO calls
 * {@link collectOwnFieldDefaultAndTypeViolations} itself (vault#555 fix 5 —
 * REST used to get `invalid_default` coverage only via
 * `store.upsertTagRecord`'s fail-fast pre-validate, a single-violation
 * `InvalidFieldDefaultError` → 400 that silently dropped every OTHER bad
 * field in the same call; both surfaces now report every own-field default/
 * type violation together, bundled with the cross-tag ones) — the
 * indexed-type/name pair stays REST's own single-violation `400
 * invalid_indexed_field` path (unchanged wire contract, vault#478).
 */
export function collectTagFieldViolations(
  db: Database,
  tag: string,
  incomingFields: Record<string, TagFieldSchema>,
): TagFieldViolation[] {
  const violations = collectCrossTagFieldViolations(db, tag, incomingFields);
  violations.push(...collectOwnFieldDefaultAndTypeViolations(incomingFields));

  for (const [fieldName, spec] of Object.entries(incomingFields)) {
    if (spec.indexed === true) {
      const mapped = mapFieldType(spec.type);
      if (!mapped) {
        violations.push({
          field: fieldName,
          reason: "unsupported_indexed_type",
          message: `field "${fieldName}" has unsupported type "${spec.type}" for indexing (supported: string, integer, boolean, reference, date)`,
        });
      } else {
        try {
          validateFieldName(fieldName);
        } catch (err) {
          violations.push({
            field: fieldName,
            reason: "invalid_field_name",
            message: (err as Error).message,
          });
        }
      }
    }
  }

  return violations;
}
