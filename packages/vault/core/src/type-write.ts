/**
 * What write access may do with types (T-476; widened T-581; docs/contracts/write-defines-types.md).
 *
 * An owner caller with `write` and not `admin`, and no tag scope (`!member`, `!scoped`), may perform all lossless
 * schema evolution across any type in the vault (not limited to types that single connection created):
 *   - create and update types, edit descriptions, add fields, add or re-order `parent_names` (cycle-checked), and promote
 *     plain tags to types (never `_default`, `_`-prefixed names, `skill`/skill subtypes, or `published`/`_` fields);
 *   - add values to a field's `enum`, or drop `enum` values currently used by 0 records of that type;
 *   - convert a field's type (e.g. `string` → `reference`, `integer`, `number`, `boolean`, `date`) when every existing
 *     non-null value on records of that type resolves/converts cleanly without data loss;
 *   - rename types/tags, or merge them (not away from a type that names one as a parent), unless `force` would be needed past a scoped-key / `private_tags` / `published` fence;
 *   - migrate field values (dry-run and `apply: true`) for lossless/reversible transforms;
 *   - delete an empty unused type/tag (0 records carry it, 0 subtypes name it as parent, no fence hit).
 *
 * Admin stays for destructive / non-history-recoverable or security actions: deleting a non-empty type/tag (tag
 * removals and schema deletions are outside `note_versions`), dropping/narrowing a field or converting a field's type
 * when existing values would lose data or fail to resolve, taking a parent off a type, adding binding constraints (`required`, `strict`, `unique`, `default`,
 * new `indexed`) on types with others' records or subtypes, `force: true` past key tag-scopes / `private_tags` /
 * `published`, `prune`, `relationships`, `kind: "tag"`, `_default` / `_` / `skill` / `published`, keys/grants/sharing,
 * a type's history cap (`max_versions`, which deletes old versions; so a record's types can't be changed to lower the
 * cap it follows either: store.ts `assertTypeChangeKeepsHistory`), vault delete, and `erase_history`.
 *
 * So does an app's or a shared type, any name with a dot in its first part (`dev.example.app/thing`, type-names.ts):
 * making, changing, renaming, merging or deleting one, and putting a type under one (Aaron, 2026-12-24). The same for
 * a type a grant in force names is the tag-change guard's (tag-change-guard.ts), which knows who holds what.
 *
 * One rule for both doors: MCP `manage-types` (mcp-surface.ts) and REST `/api/types/*`, the record door's
 * (src/routing.ts, src/routes.ts). REST's `/api/tags/*` stays admin (Prism's compat suite pins it).
 *
 * All of that is for the vault's own person (T-476, the fresh-eyes review's finding 2). A member, someone the owner
 * let in to write, adds records and uses the types the vault has, and changes none of this.
 */
import type { Database } from "bun:sqlite";
import { getPlainTag, getTagRecord, getTypeRecord, listTagSchemas, VALID_FIELD_TYPES } from "./tag-schemas.js";
import { DEFAULT_TAG_NAME, getTagDescendants, loadTagHierarchy, stripTagHash } from "./tag-hierarchy.js";
import { hasSkillType, isSkillTypeName, skillTypeNames } from "./skills.js";
import { reservedType } from "./app-links.js";
import { hasDottedRoot } from "./type-names.js";
import { builtinOf, isBuiltinType, isReservedParachuteName } from "./builtin-types.js";
import { chunkForInClause } from "./sql-in.js";
import { historyCapOf } from "./history.js";
import { getNotes, getNoteTagsForNotes } from "./notes.js";
import { filledDefault, inheritHistoryCaps, loadSchemaConfig, parseFieldsJson, resolveNoteSchemas, tagsSatisfyTargets, valueMatchesType, type ResolvedSchemas, type SchemaField } from "./schema-defaults.js";
import { resolveLinkTargetDetailed } from "./wikilinks.js";

/** The caller's write stamp: the same two facts its record writes carry. */
export interface TypeWriter {
  by: string | null;
  via: string | null;
  /** The caller is a member of a vault someone else owns (write-stamp.ts `parseMemberClaim`): it may not shape it. */
  member?: boolean;
}

/** What a write-only caller asks to change on a type. Keys absent from the request are absent here. */
export interface TypeChange {
  description?: unknown;
  fields?: unknown;
  relationships?: unknown;
  parent_names?: unknown;
  max_versions?: unknown;
  kind?: unknown;
  /** REST only: replace the field map instead of merging. */
  replace_fields?: unknown;
}

/** A refusal: its words, and whether admin could make the change (false: the call itself is malformed). */
export type TypeRefusal = { message: string; needsAdmin: boolean; /** refused because the caller is a member: say MEMBER_HINT */ member?: boolean };

/** What write access may do with types, for the refusal's words. */
export const WRITE_MAY =
  "With write access you can create and update types (but not one named by a domain, like dev.example.app/thing), edit descriptions, add fields and parents, promote tags to types, rename types, merge types no other type has as a parent, migrate field values, losslessly convert field types, drop unused enum values, and delete empty unused types.";

/** What a member is told when a change to the vault's shape is refused. */
export const MEMBER_MAY = "This vault is shared with you: its types, their fields and its description are its owner's to change. You can add and change records, and use the types and tags it has.";
/** The member's next step, in place of the needs-admin one (no door gives a member admin). */
export const MEMBER_HINT = "Ask the vault's owner to make this change in their own Parachute; it can't be granted to a connection of yours. Until then use the types and fields the vault has.";

/**
 * How to correct a field whose kind doesn't match existing values (often set by the first record: "4 stars" made
 * `rating` text), said where a write caller is refused for a lossy kind change.
 */
export const KIND_FIX =
  "Migrate the non-matching values first with `manage-types {action: \"migrate\"}` (dry run, then `apply: true`), then `update`, or use admin.";

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}

function empty(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (Array.isArray(v)) return v.length === 0;
  if (typeof v === "object") return Object.keys(v as object).length === 0;
  return v === "";
}

/** The type's creator stamp, or null when it has none (made before this rule, by tagging, or imported). */
export function typeCreator(db: Database, name: string): TypeWriter | null {
  const row = db.prepare("SELECT created_by, created_via FROM types WHERE name = ?").get(name) as
    | { created_by: string | null; created_via: string | null }
    | null;
  if (!row || (row.created_by === null && row.created_via === null)) return null;
  return { by: row.created_by, via: row.created_via };
}

/** The types that name `name` among their parents. */
function typesNaming(db: Database, name: string): string[] {
  const rows = db.prepare("SELECT DISTINCT t.name AS name FROM types t, json_each(CASE WHEN json_valid(t.parents) THEN t.parents ELSE '[]' END) p WHERE p.value = ? ORDER BY t.name").all(name) as { name: string }[];
  return rows.map((r) => r.name);
}

/** Does any type name `name` among its parents (whether or not `name` has a row)? Fields flow to a parent's children. */
export function namedAsParent(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM types t, json_each(CASE WHEN json_valid(t.parents) THEN t.parents ELSE '[]' END) p WHERE p.value = ? LIMIT 1").get(name);
}

/**
 * Has anyone defined this name as a type yet? No row (and not a plain tag), or a bare user type row that records
 * made by naming it as a type (`create-record {types: ["book"]}`).
 */
export function typeIsUndefined(db: Database, name: string): boolean {
  if (isBuiltinType(name)) return false;
  const t = getTypeRecord(db, name);
  if (!t) {
    // A plain label in `tags` is not an undefined type
    const inTags = db.prepare("SELECT 1 FROM tags WHERE name = ?").get(name);
    return !inTags;
  }
  if (t.origin !== "user" || typeCreator(db, name)) return false;
  return empty(t.fields) && empty(t.description) && empty(t.parent_names) && empty(t.relationships) && t.max_versions === undefined;
}

/** Collect every note carrying `tag` or any of its descendants (unbounded, chunked under SQLite param cap). */
function notesForType(db: Database, tag: string) {
  const tagSet = Array.from(getTagDescendants(loadTagHierarchy(db), tag));
  if (tagSet.length === 0) return [];
  const idSet = new Set<string>();
  for (const chunk of chunkForInClause(tagSet)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db
      .prepare(`SELECT DISTINCT note_id FROM record_names WHERE name IN (${placeholders})`)
      .all(...chunk) as { note_id: string }[];
    for (const r of rows) idSet.add(r.note_id);
  }
  if (idSet.size === 0) return [];
  const out = [];
  for (const chunk of chunkForInClause(Array.from(idSet))) {
    out.push(...getNotes(db, chunk));
  }
  return out;
}

const MAX_VALUE_SAMPLES = 5;

function formatValueSample(v: unknown): string {
  const raw = JSON.stringify(v);
  return raw.length > 60 ? `${raw.slice(0, 57)}…` : raw;
}

function migrateCallHint(tag: string, field: string, targetType: SchemaField["type"]): string {
  const kind =
    targetType === "string"
      ? "to_string"
      : targetType === "integer"
        ? "to_int"
        : targetType === "number"
          ? "to_number"
          : targetType === "boolean"
            ? "to_boolean"
            : null;
  if (kind) {
    return `Migrate the values first with \`manage-types {action: "migrate", name: "${tag}", field: "${field}", transform: {kind: "${kind}"}, apply: true}\`, then retry \`update\`; or an admin key can make the change as it is.`;
  }
  if (targetType === "reference") {
    return `Fix or remap the unresolved values first (e.g. create the missing records, or run \`manage-types {action: "migrate", name: "${tag}", field: "${field}", transform: {kind: "remap", map: {...}}, apply: true}\`), then retry \`update\`; or an admin key can make the change as it is.`;
  }
  return `Migrate the values first with \`manage-types {action: "migrate", name: "${tag}", field: "${field}", transform: {kind: "remap", map: {...}}, apply: true}\`, then retry \`update\`; or an admin key can make the change as it is.`;
}

/**
 * Check existing non-null values of `field` across all records carrying `tag` (and descendants) against a proposed
 * `targetType` (and optional `targetTags` for `reference`). Returns the count and a sample of failing values.
 */
function findLossyRetypeValues(
  db: Database,
  tag: string,
  field: string,
  targetType: SchemaField["type"],
  cardinality: SchemaField["cardinality"],
  targetTags: string[] | undefined,
): { count: number; sample: string[] } {
  const notes = notesForType(db, tag);
  if (notes.length === 0) return { count: 0, sample: [] };
  const resolvedSchemas = targetType === "reference" && targetTags && targetTags.length > 0 ? loadSchemaConfig(db) : null;
  const tagCache = new Map<string, string[]>();
  const getTargetTags = (noteId: string): string[] => {
    let cached = tagCache.get(noteId);
    if (!cached) {
      cached = (db.prepare("SELECT name AS tag_name FROM record_names WHERE note_id = ?").all(noteId) as { tag_name: string }[]).map((r) => r.tag_name);
      tagCache.set(noteId, cached);
    }
    return cached;
  };
  let count = 0;
  const sample: string[] = [];
  const pushSample = (text: string) => {
    if (sample.length < MAX_VALUE_SAMPLES && !sample.includes(text)) sample.push(text);
  };
  for (const note of notes) {
    const meta = note.metadata;
    if (!meta || !Object.hasOwn(meta, field)) continue;
    const value = meta[field];
    if (value === null || value === undefined) continue;
    if (targetType && !valueMatchesType(value, targetType, cardinality)) {
      count++;
      pushSample(formatValueSample(value));
      continue;
    }
    if (targetType === "reference") {
      const items = cardinality === "many" ? (value as string[]) : [value as string];
      let noteBad = false;
      for (const item of items) {
        if (item.trim() === "") {
          noteBad = true;
          pushSample(`${formatValueSample(item)} (empty)`);
          continue;
        }
        const hit = resolveLinkTargetDetailed(db, item);
        if (!hit.resolved || !hit.note_id) {
          noteBad = true;
          pushSample(`${formatValueSample(item)}${hit.ambiguous ? " (ambiguous)" : " (not found)"}`);
          continue;
        }
        if (resolvedSchemas && targetTags && targetTags.length > 0) {
          const tTags = getTargetTags(hit.note_id);
          if (!tagsSatisfyTargets(resolvedSchemas, tTags, targetTags)) {
            noteBad = true;
            pushSample(`${formatValueSample(item)} (target not tagged ${targetTags.join("/")})`);
          }
        }
      }
      if (noteBad) count++;
    }
  }
  return { count, sample };
}

/** Find which values from `dropped` are currently held by >= 1 record carrying `tag` (or descendants). */
function findInUseEnumValues(db: Database, tag: string, field: string, dropped: readonly unknown[]): { value: unknown; count: number }[] {
  const droppedSet = new Set(dropped);
  if (droppedSet.size === 0) return [];
  const notes = notesForType(db, tag);
  const counts = new Map<unknown, number>();
  for (const note of notes) {
    const meta = note.metadata;
    if (!meta || !Object.hasOwn(meta, field)) continue;
    const value = meta[field];
    if (value === null || value === undefined) continue;
    const items = Array.isArray(value) ? value : [value];
    for (const item of items) {
      if (droppedSet.has(item)) counts.set(item, (counts.get(item) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([value, count]) => ({ value, count }));
}

/** Find existing non-null values of `field` on `tag` (and descendants) that fall outside `allowed`. */
function findValuesOutsideEnum(db: Database, tag: string, field: string, allowed: ReadonlySet<unknown>): { count: number; sample: string[] } {
  const notes = notesForType(db, tag);
  let count = 0;
  const sample: string[] = [];
  for (const note of notes) {
    const meta = note.metadata;
    if (!meta || !Object.hasOwn(meta, field)) continue;
    const value = meta[field];
    if (value === null || value === undefined) continue;
    const items = Array.isArray(value) ? value : [value];
    const bad = items.filter((item) => !allowed.has(item));
    if (bad.length > 0) {
      count++;
      for (const b of bad) {
        const s = formatValueSample(b);
        if (sample.length < MAX_VALUE_SAMPLES && !sample.includes(s)) sample.push(s);
      }
    }
  }
  return { count, sample };
}

/** Extract the constraint/non-evolvable part of a field spec so we can compare cleanly. */
function fixedFieldProps(spec: Record<string, unknown>): Record<string, unknown> {
  // Both names of a reference's targets are evolvable (checked below as a lossy retype); T-678: `target_types`, the
  // documented one, used to land in `other` and made every such change admin-only.
  // T-797 H1: only keys a field takes count. One it doesn't (`values`, stored before such keys were refused) bound
  // nothing, so dropping it binds nothing either: it used to land in `other` and made fixing `values` → `enum` admin's.
  // `many` is `cardinality: "many"` by another name (tag-schemas.ts).
  const { strict, required, indexed, default: dflt, cardinality, many, fields, open, key, unique } = spec;
  return {
    strict: strict === true,
    required: required === true,
    indexed: indexed === true,
    ...(dflt !== undefined ? { default: dflt } : {}),
    cardinality: cardinality ?? (many === true ? "many" : "one"),
    ...(fields !== undefined ? { fields } : {}),
    ...(open !== undefined ? { open } : {}),
    ...(key !== undefined ? { key } : {}),
    ...(unique !== undefined ? { unique } : {}),
  };
}

/** The fixed props that differ between two specs, named as a caller writes them. */
function changedFixedProps(prev: Record<string, unknown>, next: Record<string, unknown>): string[] {
  const a = fixedFieldProps(prev);
  const b = fixedFieldProps(next);
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter((k) => stable(a[k]) !== stable(b[k]));
}

/** A name the app or the vault keeps for itself (app-links.ts `reservedType`, plus `guide`): write changes none. */
function reservedName(name: string): boolean {
  const n = stripTagHash(name).toLowerCase();
  return isBuiltinType(stripTagHash(name)) || isReservedParachuteName(name) || reservedType(n) || n === "guide" || n.startsWith("guide/");
}

const APPS_OWN = "an app's or a shared type (its name starts with a domain)";
const isType = (db: Database, name: string): boolean => !!db.prepare("SELECT 1 FROM types WHERE name = ?").get(name);
/** A type whose first part has a dot. A plain tag with such a name (`node.js`) is a label like any other. */
const dottedType = (db: Database, name: string): boolean => hasDottedRoot(name) && isType(db, name);
/** Such a type that names one of `names` as its parent, if any: a rename rewrites that parent, and a merge or a delete
 *  leaves it naming nothing, so either changes a type that is admin's. */
const dottedTypeUnder = (db: Database, names: Iterable<string>): string | undefined =>
  (db
    .prepare("SELECT DISTINCT t.name FROM types t, json_each(CASE WHEN json_valid(t.parents) THEN t.parents ELSE '[]' END) p WHERE p.value IN (SELECT value FROM json_each(?))")
    .all(JSON.stringify([...names])) as { name: string }[]).find((t) => hasDottedRoot(t.name))?.name;

/**
 * The first thing that binds records on any of `names` or their ancestors, in words: a field that is required, strict,
 * unique or has a default, or a history cap (it deletes their old versions, and only admin sets one). Walks `parent_names` as
 * schema-defaults.ts does when a record inherits fields. An inherited index refuses and fills nothing, and adds no
 * index room (the parent's column exists), so it isn't counted.
 */
function bindingUp(db: Database, names: readonly string[]): { tag: string; why: string } | null {
  const seen = new Set<string>();
  // The names as given (a legacy `#name` row is its own row); parents are stored stripped.
  const queue = names.filter(Boolean);
  while (queue.length > 0) {
    const p = queue.shift()!;
    if (seen.has(p)) continue;
    seen.add(p);
    const t = getTagRecord(db, p);
    for (const [field, spec] of Object.entries((t?.fields ?? {}) as Record<string, unknown>)) {
      const sp = (spec ?? {}) as Record<string, unknown>;
      if (sp.required === true || sp.strict === true || sp.unique === true || sp.default !== undefined) return { tag: p, why: `the field "${field}" of "${p}" is required, strict, unique or has a default` };
    }
    if (t?.max_versions !== undefined) return { tag: p, why: `"${p}" keeps only ${t.max_versions} past version${t.max_versions === 1 ? "" : "s"} of each record` };
    for (const gp of (t?.parent_names ?? []) as string[]) queue.push(stripTagHash(gp));
  }
  return null;
}

/** What `strict` holds a value to. */
const enforced = ({ type, enum: values, cardinality, target_types, fields, open, key }: SchemaField) => ({ type, values: values && [...values].sort(), cardinality: cardinality ?? "one", target_types: target_types && [...target_types].sort(), fields, open, key });

/**
 * The first inherited rule this change takes off a field by letting another declaration decide it, on `name` or a type
 * under it: a new field of the type's own, or a new or re-ordered parent, that has the field without the rule (or, for
 * a strict one, with other values allowed). Taking a parent off is refused before this.
 */
export function loosens(db: Database, name: string, change: TypeChange): ReturnType<typeof firstLoss> {
  if (!change.fields && change.parent_names === undefined) return null;
  const now = loadSchemaConfig(db);
  const then = { ...now, tagToFields: new Map(now.tagToFields), tagToParents: new Map(now.tagToParents) };
  // A field the type already has is checked on its own, prop by prop.
  if (change.fields) then.tagToFields.set(name, { ...parseFieldsJson(JSON.stringify(change.fields)), ...now.tagToFields.get(name) });
  if (change.parent_names !== undefined) {
    const parents = ((change.parent_names ?? []) as unknown[]).filter((p): p is string => typeof p === "string").map(stripTagHash).filter(Boolean);
    then.tagToParents.set(name, parents);
  }
  return firstLoss(now, then, getTagDescendants(loadTagHierarchy(db), name));
}

/** The first inherited rule a rename takes off a type, with every name in `moved` (old to new) changed at once. */
function renameLoosens(db: Database, moved: ReadonlyMap<string, string>): ReturnType<typeof firstLoss> {
  const hierarchy = loadTagHierarchy(db);
  const named = [...moved.values()].filter((to) => namedAsParent(db, to));
  const under = new Set(named.flatMap((to) => [...getTagDescendants(hierarchy, to)]).filter((type) => isType(db, type)));
  if (under.size === 0) return null;
  const now = loadSchemaConfig(db);
  const name = (n: string) => moved.get(n) ?? n;
  const then = {
    ...now,
    allTags: new Set([...now.allTags].map(name)),
    tagToFields: new Map([...now.tagToFields].map(([n, fields]) => [name(n), fields])),
    tagToParents: new Map([...now.tagToParents].map(([n, parents]) => [name(n), parents.map(name)])),
  };
  return firstLoss(now, then, under, name);
}

/** The first rule one of `types` has in `now` and not in `then`, where it is called `renamed(type)`. */
function firstLoss(now: ResolvedSchemas, then: ResolvedSchemas, types: Iterable<string>, renamed = (type: string) => type): { type: string; field: string; lost: string[]; by: string } | null {
  for (const type of types) {
    const after = resolveNoteSchemas(then, { tags: [renamed(type)] }).mergedFields;
    for (const [field, was] of resolveNoteSchemas(now, { tags: [type] }).mergedFields) {
      const is = after.get(field);
      if (!is) continue;
      const lost: string[] = (["strict", "required", "indexed"] as const).filter((rule) => was.spec[rule] && !is.spec[rule]);
      if (was.unique && !is.unique) lost.push("unique");
      const filled = filledDefault(was);
      if (filled !== undefined && stable(filled) !== stable(filledDefault(is))) lost.push("default");
      if (was.spec.strict && is.spec.strict && stable(enforced(was.spec)) !== stable(enforced(is.spec))) lost.push("what strict allows");
      if (lost.length > 0) return { type, field, lost, by: is.sourceTag };
    }
  }
  return null;
}

/**
 * The first type whose records would keep fewer past versions once `parents` replaces a type's parents, or the `gone`
 * types are removed, in words; or null. Losing a parent (merged away) can do it as well as adding one: of two equally
 * near caps the larger holds, and without it the smaller does. Only admin may lower how much history is kept.
 * `carriedOnly`: only types some record carries count (the caller's own type, which it may shape before its first record).
 */
function capFalls(db: Database, change: { parents?: [name: string, parents: string[]]; gone?: string[] }, carriedOnly = false): { tag: string; why: string } | null {
  const now = loadSchemaConfig(db);
  if (now.ownHistoryCaps.size === 0) return null;
  const carried = db.prepare("SELECT 1 FROM record_names WHERE name = ? LIMIT 1");
  const names = new Set(now.allTags), parents = new Map(now.tagToParents), own = new Map(now.ownHistoryCaps);
  if (change.parents) {
    names.add(change.parents[0]);
    parents.set(...change.parents);
  }
  for (const g of change.gone ?? []) for (const m of [names, parents, own]) m.delete(g);
  for (const [tag, cap] of inheritHistoryCaps(names, parents, own)) {
    const before = now.historyCaps.get(tag);
    if ((before === undefined || cap < before) && (!carriedOnly || carried.get(tag))) return { tag, why: `records of "${tag}" would keep only ${cap} past version${cap === 1 ? "" : "s"}${before === undefined ? "" : `, not ${before}`}` };
  }
  return null;
}

/**
 * Why a write-only caller may not make this change to type `name`, or null when it may. `scoped`: the caller is
 * tag-scoped (it may not). Read-only: changes nothing.
 */
export function writeTypeProblem(db: Database, name: string, change: TypeChange, writer: TypeWriter | null, scoped: boolean): TypeRefusal | null {
  const needs = (what: string, tail = ` ${WRITE_MAY}`): TypeRefusal => ({ message: `${what} needs admin.${tail}`, needsAdmin: true });
  const malformed = (message: string): TypeRefusal => ({ message, needsAdmin: false });
  name = stripTagHash(name ?? "");
  if (!name) return malformed("A type needs a name: `tag` (or `name`).");
  if (writer?.member === true) return { message: MEMBER_MAY, needsAdmin: true, member: true };
  if (scoped) return needs("Defining a type with a tag-scoped key");
  if (change.relationships !== undefined) return needs("Setting relationships");
  if (change.max_versions !== undefined) return needs("Setting max_versions (how many past versions each record keeps)");
  if (change.replace_fields !== undefined && change.replace_fields !== false) return needs("Replacing a type's fields");
  if (change.kind !== undefined && change.kind !== "type") return needs(`Making "${name}" a plain tag`);
  if (change.fields === null) return needs("Removing a type's fields");
  if (change.fields !== undefined && (typeof change.fields !== "object" || Array.isArray(change.fields))) {
    return malformed("fields is an object: {field_name: {type, enum?, indexed?, default?}}.");
  }
  if (change.parent_names !== undefined && change.parent_names !== null && !Array.isArray(change.parent_names)) {
    return malformed("parent_names must be an array of tag names, or null to clear.");
  }
  // Names whose fields reach every record: `_default` (every record's implicit parent) and any `_` name the vault
  // keeps. (A name some type lists as its parent is widened like any type, but binds nothing: below.)
  if (name === DEFAULT_TAG_NAME || name.startsWith("_")) return needs(`Changing "${name}", which every record inherits from,`);
  // T-476: the skill type's fields and defaults land on every skill (instructions every connected AI may follow).
  if (hasSkillType([name])) return needs(`Defining "${name}", the skill type,`);
  if (isSkillTypeName(db, name)) return needs(`Changing "${name}", a skill type,`);
  // T-576 (P2-4): the app's and the vault's own types bind the records the app writes later, so nobody having defined
  // one yet (no row, or a bare row: no fields, no maker) is no opening for write. Judged before the undefined branch
  // below, which would otherwise let write define one, binding fields and all. A defined one takes a plain new field
  // (below), as the contract says.
  if (reservedName(name) && typeIsUndefined(db, name)) return needs(`Defining "${name}", a type the vault keeps for itself,`);
  if (hasDottedRoot(name)) return needs(`Making or changing "${name}", ${APPS_OWN},`);
  if (Array.isArray(change.parent_names)) {
    const under = new Set(getTypeRecord(db, name)?.parent_names ?? []);
    const skills = skillTypeNames(db);
    for (const rawParent of change.parent_names) {
      if (typeof rawParent !== "string") return malformed("parent_names must be an array of tag name strings.");
      const p = stripTagHash(rawParent);
      if (!p) continue;
      if (p === DEFAULT_TAG_NAME || p.startsWith("_")) return needs(`Setting "${p}" as a parent`);
      if (skills.has(p.toLowerCase())) return needs(`Setting "${p}", a skill type, as a parent`);
      if (reservedName(p)) return needs(`Setting "${p}", a name the vault keeps for itself, as a parent`);
      if (hasDottedRoot(p) && !under.has(p)) return needs(`Setting "${p}", ${APPS_OWN}, as a parent`);
    }
  }
  // A parent's rules go with it, so taking one off is admin's, on any type and whatever it passed down (Aaron, 2026-12-25).
  if (change.parent_names !== undefined) {
    const next = new Set(((change.parent_names ?? []) as string[]).map(stripTagHash));
    const off = ((getTypeRecord(db, name)?.parent_names ?? []) as string[]).map(stripTagHash).find((p) => p && !next.has(p));
    if (off) return needs(`Taking the parent "${off}" off "${name}"`, ` \`parent_names\` replaces the whole list: send the parents it has too. ${WRITE_MAY}`);
  }
  // Fields write may never declare: `published` (a default of true would publish the person's later records) and `_`
  // names (the vault's own).
  for (const field of Object.keys((change.fields ?? {}) as Record<string, unknown>)) {
    if (field === "published" || field.startsWith("_")) return needs(`Declaring the field "${field}", which the vault keeps for itself,`);
  }
  const parent = namedAsParent(db, name);
  const undefinedType = typeIsUndefined(db, name) && !parent;
  const record = getTypeRecord(db, name);
  const plainTag = !record ? getPlainTag(db, name) : null;
  // The app's own types (an applet's manifest field, a view's): write may add a field, as before T-581, and change
  // nothing it has (T-581 review round 4).
  if (record && reservedName(name)) {
    if (change.parent_names !== undefined) return needs(`Setting the parents of "${name}", a type the vault keeps for itself,`);
    if (change.description !== undefined && !empty(record.description) && stable(change.description) !== stable(record.description)) {
      return needs(`Changing the description of "${name}", a type the vault keeps for itself,`);
    }
    const have = (record.fields ?? {}) as Record<string, unknown>;
    for (const [f, spec] of Object.entries((change.fields ?? {}) as Record<string, unknown>)) {
      if (Object.hasOwn(have, f) && stable(have[f]) !== stable(spec)) return needs(`Changing the field "${f}" of "${name}", a type the vault keeps for itself,`);
    }
  }
  const creator = typeCreator(db, name);
  const own = creator !== null && writer !== null && writer.by !== null && writer.via !== null &&
    creator.by === writer.by && (creator.via === writer.via || madeBeforeKeysWereNamed(creator.via, writer.via));
  // A field binds when it can refuse or fill records already there or to come: required, strict, unique, a default, a new
  // index. Write may bind only a type it made (or one nobody defined) whose records are all its own, and that no other
  // type names as a parent. Else a promoted tag, or a type the person's records carry, would take the person's records.
  // Never on a type the vault keeps for itself: its records are the app's (T-576).
  const mayBind = (undefinedType || own) && !parent && !reservedName(name) && !othersRecords(db, name, writer);
  const bindingProblem = (fields: Record<string, unknown>): TypeRefusal | null => {
    if (mayBind) return null;
    for (const [field, spec] of Object.entries(fields)) {
      const sp = (spec ?? {}) as Record<string, unknown>;
      if (sp.required === true || sp.strict === true || sp.unique === true || sp.default !== undefined || (sp.indexed === true && !indexedElsewhere(db, name, field))) {
        return needs(`Adding "${field}" to "${name}" as required, strict, unique, indexed or with a default`, ` That would bind records that aren't all yours (or another type's): add the field without them.`);
      }
    }
    return null;
  };
  // A new parent passes its fields down (schema-defaults.ts): a parent whose field is required, strict, unique or has a
  // default binds this type's records as if the field were added here, so the same rule holds (T-581 review: define a
  // fresh `base` with a strict field, then name it as the parent of a type the person's records carry).
  if (Array.isArray(change.parent_names) && !mayBind) {
    const had = new Set(((record?.parent_names ?? []) as string[]).map((p) => stripTagHash(p)));
    const added = (change.parent_names as string[]).map((p) => stripTagHash(p)).filter((p) => p && !had.has(p));
    const binds = bindingUp(db, added);
    if (binds) {
      return needs(
        `Setting "${binds.tag}" as a parent of "${name}" (${binds.why})`,
        ` That would bind records that aren't all yours (or another type's): give "${name}" the field without them instead.`,
      );
    }
  }
  if (change.parent_names !== undefined) {
    const next = ((change.parent_names ?? []) as string[]).map((p) => stripTagHash(p)).filter(Boolean);
    const falls = capFalls(db, { parents: [name, next] }, mayBind);
    if (falls) return needs(`Changing the parents of "${name}" (${falls.why})`);
  }
  const loosened = mayBind ? null : loosens(db, name, change);
  if (loosened) {
    return needs(
      `Having "${loosened.by}" decide the field "${loosened.field}" of "${loosened.type}" (${loosened.lost.join(", ")} would be lost)`,
      ` That would take inherited rules off records that aren't all yours (or another type's).`,
    );
  }
  if (undefinedType) return bindingProblem((change.fields ?? {}) as Record<string, unknown>);
  // A plain tag: owner write may promote it to a type (across any non-reserved tag), optionally adding non-binding
  // fields, description, or parent_names in the same call.
  if (plainTag) {
    if (change.kind !== "type") return needs(`Changing "${name}", a plain tag,`);
    if (reservedName(name)) return needs(`Making "${name}", a name the vault keeps for itself, a type`);
    return bindingProblem((change.fields ?? {}) as Record<string, unknown>);
  }
  const existing = (record?.fields ?? {}) as unknown as Record<string, Record<string, unknown>>;
  const incoming = (change.fields ?? {}) as Record<string, unknown>;
  const addsOne = Object.keys(incoming).some((f) => !Object.hasOwn(existing, f));
  const alone = addsOne ? ` Fields you leave out of \`fields\` stay as they are: to add a field, send only the new one.` : "";
  for (const [field, spec] of Object.entries(incoming)) {
    if (!Object.hasOwn(existing, field)) continue;
    const prev = existing[field]!;
    if (stable(prev) === stable(spec)) continue;
    if (spec === null) return needs(`Removing the field "${field}" of "${name}"`, alone ? `${alone}` : ` ${WRITE_MAY}`);
    if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
      return malformed(`Field "${field}" definition must be an object.`);
    }
    const next = spec as Record<string, unknown>;
    if (prev.type !== undefined && next.type === undefined) {
      return needs(`Changing the field "${field}" of "${name}"`, `${alone} Include the field's full definition (including \`type\`).`);
    }
    if (next.type !== undefined && (typeof next.type !== "string" || !(VALID_FIELD_TYPES as readonly string[]).includes(next.type))) {
      return malformed(`Field "${field}" has invalid type ${JSON.stringify(next.type)}. Valid types: ${VALID_FIELD_TYPES.join(", ")}.`);
    }
    const changed = changedFixedProps(prev, next);
    if (changed.length > 0) {
      return needs(
        `Changing the field "${field}" of "${name}"`,
        `${alone} Changing ${changed.join(", ")} on an existing field requires admin (strict, required, indexed, default, cardinality, fields, open, key and unique bind its records).`,
      );
    }
    const effectiveType = (next.type ?? prev.type) as SchemaField["type"];
    // T-678: `target_types` is the name every reply and schema uses; `target_tags` stays as its old alias (tag-schemas.ts).
    const nextTargets = next.target_types ?? next.target_tags;
    const prevTargets = prev.target_types ?? prev.target_tags;
    if (nextTargets !== undefined && effectiveType !== "reference") {
      return malformed(`target_types on "${field}" applies only to reference fields.`);
    }
    if (nextTargets !== undefined && (!Array.isArray(nextTargets) || !nextTargets.every((x) => typeof x === "string"))) {
      return malformed(`target_types on "${field}" must be an array of type names.`);
    }
    if (next.enum !== undefined && !Array.isArray(next.enum)) {
      return malformed(`enum on "${field}" must be an array of strings.`);
    }
    // Enum evolution: adding values is always lossless; removing enum is widening; dropping values is lossless iff 0
    // records of this type (or its subtypes) currently hold any dropped value; adding a first enum is lossless when all
    // existing non-null values are in the list (or on own non-strict string field).
    if (stable(prev.enum) !== stable(next.enum)) {
      if (Array.isArray(prev.enum) && Array.isArray(next.enum)) {
        const dropped = prev.enum.filter((v) => !(next.enum as unknown[]).includes(v));
        if (dropped.length > 0) {
          const inUse = findInUseEnumValues(db, name, field, dropped);
          if (inUse.length > 0) {
            const list = inUse.map((x) => `${formatValueSample(x.value)} (${x.count})`).join(", ");
            return needs(
              `Removing in-use enum value(s) ${list} from "${field}" on "${name}"`,
              `${alone} Remap those records first with \`manage-types {action: "migrate", name: "${name}", field: "${field}", transform: {kind: "remap", map: {...}}, apply: true}\`; or an admin key can remove them as they are.`,
            );
          }
        }
      } else if (prev.enum === undefined && Array.isArray(next.enum)) {
        const outside = findValuesOutsideEnum(db, name, field, new Set(next.enum));
        if (outside.count > 0 && !(own && prev.type === "string" && prev.strict !== true)) {
          return needs(
            `Restricting "${field}" on "${name}" to enum [${next.enum.join(", ")}]`,
            `${alone} ${outside.count} existing record(s) hold values outside that list: ${outside.sample.join(", ")}. Migrate them first or use admin.`,
          );
        }
      }
    }
    // Type conversion or target_tags change: lossless iff every existing non-null value on records of this type (and
    // subtypes) matches the new type and (for reference) resolves cleanly to an existing record matching target_tags.
    const typeChanged = prev.type !== next.type;
    const targetTagsChanged = stable(prevTargets) !== stable(nextTargets);
    if (typeChanged || (targetTagsChanged && Array.isArray(nextTargets) && nextTargets.length > 0)) {
      const cardinality = (next.cardinality ?? prev.cardinality) as SchemaField["cardinality"];
      const targetTags = Array.isArray(nextTargets)
        ? (nextTargets as string[]).filter((x) => x.length > 0)
        : undefined;
      const bad = findLossyRetypeValues(db, name, field, effectiveType, cardinality, targetTags);
      if (bad.count > 0) {
        const why = effectiveType === "reference" ? "fail to resolve cleanly" : `don't match ${effectiveType}`;
        return needs(
          `Changing the kind of the field "${field}" of "${name}" to ${effectiveType}`,
          `${alone} ${bad.count} existing record(s) have values that ${why}: ${bad.sample.join(", ")}. ${migrateCallHint(name, field, effectiveType)}`,
        );
      }
    }
  }
  // New fields only from here (existing ones passed above).
  return bindingProblem(Object.fromEntries(Object.entries(incoming).filter(([f]) => !Object.hasOwn(existing, f))));
}

/** Why a write-only caller may not promote the plain tag `rawName` to a type, or null when it may (Schema 34 §2.2). */
export function writePromoteProblem(rawName: unknown, scoped: boolean): TypeRefusal | null {
  if (scoped) return { message: "Promoting a tag to a type is vault-wide: a tag-scoped key can't.", needsAdmin: true };
  if (typeof rawName !== "string" || !hasDottedRoot(rawName)) return null;
  return { message: `Making "${stripTagHash(rawName)}", ${APPS_OWN}, needs admin. ${WRITE_MAY}`, needsAdmin: true };
}

/**
 * Why a write-only caller may not rename `oldName` → `newName`, or null when it may (T-581).
 * Note: scope/private/published fence checks run in the door's tag-change guard (never bypassed by `force` for write).
 */
export function writeRenameProblem(
  db: Database,
  oldName: unknown,
  newName: unknown,
  writer: TypeWriter | null,
  scoped: boolean,
): TypeRefusal | null {
  const needs = (what: string, tail = ` ${WRITE_MAY}`): TypeRefusal => ({ message: `${what} needs admin.${tail}`, needsAdmin: true });
  if (writer?.member === true) return { message: MEMBER_MAY, needsAdmin: true, member: true };
  if (scoped) return needs("Renaming a type with a tag-scoped key");
  if (typeof oldName !== "string" || typeof newName !== "string") return null; // let core return invalid_request
  const from = stripTagHash(oldName);
  const to = stripTagHash(newName);
  if (!from || !to) return null;
  if (from === DEFAULT_TAG_NAME || from.startsWith("_") || to === DEFAULT_TAG_NAME || to.startsWith("_")) {
    return needs(`Renaming "${from}" to "${to}"`);
  }
  if (hasSkillType([from, to]) || isSkillTypeName(db, from) || isSkillTypeName(db, to)) {
    return needs(`Renaming a skill type ("${from}" to "${to}")`);
  }
  if (reservedName(from) || reservedName(to)) return needs(`Renaming "${from}" to "${to}" (a name the vault keeps for itself)`);
  // A type that lists a new name as its parent inherits whatever the renamed type brings (T-581 review rounds 2-3).
  // The rename moves `from` and every `from/…` sub-type (notes.ts renameTag: the source as given, its sub-types by
  // case-insensitive prefix), so each one is checked under the name it lands on. A plain tag's rename moves plain tags
  // only, so a type beneath its name stays put.
  const table = !isType(db, oldName) && (getPlainTag(db, oldName) ?? getPlainTag(db, from)) ? "tags" : "types";
  const moves: { src: string; dst: string }[] = [];
  for (const base of new Set([oldName, from])) {
    moves.push({ src: base, dst: to });
    const subRows = db
      .prepare(`SELECT name FROM ${table} WHERE instr(lower(name), lower(?)) = 1`)
      .all(`${base}/`) as { name: string }[];
    for (const r of subRows) moves.push({ src: r.name, dst: `${to}${r.name.slice(base.length)}` });
  }
  const under = dottedTypeUnder(db, moves.map((m) => m.src));
  if (under !== undefined) return needs(`Renaming "${from}", which changes the parent of "${under}", ${APPS_OWN},`);
  for (const { src, dst } of moves) {
    if (isType(db, src) && (hasDottedRoot(src) || hasDottedRoot(dst))) return needs(`Renaming "${src}" to "${dst}" (${APPS_OWN})`);
    if (!namedAsParent(db, dst)) continue;
    const binds = bindingUp(db, [src]);
    if (binds) {
      return needs(
        `Renaming "${src}" to "${dst}", which other types name as their parent (${binds.why}),`,
        " That would bind their records.",
      );
    }
  }
  // A new name others name as a parent brings its own fields and parents: one may now decide a field over the parent with the rule.
  // `#name` and `name` can be two types, and the rename moves one with what is under it: each is checked on its own.
  for (const base of new Set([oldName, from])) {
    const own = moves.filter(({ src }) => isType(db, src) && (src === base || src.toLowerCase().startsWith(`${base.toLowerCase()}/`)));
    const loosened = renameLoosens(db, new Map(own.map((m) => [m.src, m.dst])));
    if (!loosened) continue;
    return needs(
      `Renaming "${from}" to "${to}", which would have "${loosened.by}" decide the field "${loosened.field}" of "${loosened.type}" (${loosened.lost.join(", ")} would be lost),`,
      " That would take inherited rules off records of a type that names it as a parent.",
    );
  }
  const skills = skillTypeNames(db);
  const prefix = `${from.toLowerCase()}/`;
  if ([...skills].some((s) => s.startsWith(prefix))) {
    return needs(`Renaming "${from}", which contains a skill subtype,`);
  }
  return null;
}

/**
 * Why a write-only caller may not merge `sources` → `target`, or null when it may (T-581).
 * Note: scope/private/published fence checks run in the door's tag-change guard (never bypassed by `force` for write).
 */
export function writeMergeProblem(
  db: Database,
  sources: unknown,
  target: unknown,
  writer: TypeWriter | null,
  scoped: boolean,
): TypeRefusal | null {
  const needs = (what: string, tail = ` ${WRITE_MAY}`): TypeRefusal => ({ message: `${what} needs admin.${tail}`, needsAdmin: true });
  if (writer?.member === true) return { message: MEMBER_MAY, needsAdmin: true, member: true };
  if (scoped) return needs("Merging types with a tag-scoped key");
  if (!Array.isArray(sources) || sources.length === 0 || typeof target !== "string" || !target) return null; // let core return invalid_request
  const skills = skillTypeNames(db);
  for (const raw of [...sources, target]) {
    if (typeof raw !== "string") continue;
    const n = stripTagHash(raw);
    if (!n) continue;
    if (n === DEFAULT_TAG_NAME || n.startsWith("_")) return needs(`Merging "${n}"`);
    if (skills.has(n.toLowerCase())) return needs(`Merging a skill type ("${n}")`);
    if (reservedName(n)) return needs(`Merging "${n}", a name the vault keeps for itself,`);
  }
  // As mergeTags does it: with a type on either side, the target is one from then on.
  const named = sources.filter((s): s is string => typeof s === "string").flatMap((s) => [s, stripTagHash(s)]);
  const apps = named.find((n) => dottedType(db, n)) ?? (hasDottedRoot(target) && [target, stripTagHash(target), ...named].some((n) => isType(db, n)) ? target : undefined);
  if (apps !== undefined) return needs(`Merging "${stripTagHash(apps)}", ${APPS_OWN},`);
  const under = dottedTypeUnder(db, named.filter((n) => n !== stripTagHash(target)));
  if (under !== undefined) return needs(`Merging away the parent of "${under}", ${APPS_OWN},`);
  // The sources' records (and the types naming a source as parent) take the target's fields (T-581 review round 2).
  const binds = bindingUp(db, [target, stripTagHash(target)]);
  if (binds) {
    for (const raw of sources) {
      if (typeof raw !== "string") continue;
      const src = stripTagHash(raw);
      if (!src || raw === target) continue;
      // Both spellings: mergeTags takes a source as written, so a legacy `#name` row is merged as itself.
      const spellings = raw === src ? [src] : [raw, src];
      if (spellings.some((n) => othersRecords(db, n, writer) || namedAsParent(db, n))) {
        return needs(
          `Merging "${src}" into "${stripTagHash(target)}" (${binds.why})`,
          ` That would bind records that aren't all yours (or another type's): merge into a type without binding fields, or use admin.`,
        );
      }
    }
  }
  // The sources' records take the target's cap, whoever made them.
  const caps = loadSchemaConfig(db).historyCaps;
  const to = stripTagHash(target); // as mergeTags reads it
  if (caps.has(to)) {
    const gone = new Set((sources as unknown[]).filter((s): s is string => typeof s === "string").flatMap((s) => [s, stripTagHash(s)]).filter((s) => s !== to));
    const typesOf = db.prepare("SELECT type_name FROM record_types WHERE note_id = ?");
    const carrying = db.prepare("SELECT DISTINCT note_id FROM record_names WHERE name IN (SELECT value FROM json_each(?))").all(JSON.stringify([...gone])) as { note_id: string }[];
    for (const { note_id } of carrying) {
      const types = (typesOf.all(note_id) as { type_name: string }[]).map((r) => r.type_name);
      const after = historyCapOf([...types.filter((t) => !gone.has(t)), to], caps);
      if (after !== null && after < (historyCapOf(types, caps) ?? Infinity)) {
        return needs(`Merging into "${to}" (some records would keep only ${after} past version${after === 1 ? "" : "s"})`);
      }
    }
  }
  // A merged source is gone, and the types that named it as a parent lose the cap it passed down.
  const falls = capFalls(db, { gone: (sources as unknown[]).filter((s): s is string => typeof s === "string" && s !== to) });
  if (falls) return needs(`Merging these types (${falls.why})`);
  // The types that name a source keep a parent that isn't there, and lose what it passed down, as when it is taken off.
  const gone = named.filter((n) => n !== to);
  for (const parent of gone) {
    // A merge takes a source by the name as written: `#kid` leaves `kid` where it is.
    const child = typesNaming(db, parent).find((t) => t === to || !sources.includes(t));
    if (child !== undefined) return needs(`Merging away "${stripTagHash(parent)}", a parent of "${child}",`);
  }
  return null;
}

/**
 * Would a write key be refused this change too, for want of admin? For a door that must name the scope a key without
 * write lacks. Judged as for a key that made nothing here. `body` is the request's, as sent.
 */
export function writeKeyNeedsAdmin(db: Database, action: "update" | "delete" | "rename" | "migrate" | "promote" | "merge", name: string, body: Record<string, unknown>): boolean {
  const problem = {
    update: () => writeTypeProblem(db, name, body, null, false),
    delete: () => writeDeleteProblem(db, name, null, false),
    rename: () => writeRenameProblem(db, name, body.new_name, null, false),
    migrate: () => writeMigrateProblem(db, name, body, null, false),
    promote: () => writePromoteProblem(name, false),
    merge: () => writeMergeProblem(db, body.sources, body.target, null, false),
  }[action]();
  return problem?.needsAdmin === true;
}

/**
 * Why a write-only caller may not delete `rawTag`, or null when it may (T-581).
 * Owner write may delete only an empty unused type/tag (0 records carry it, 0 subtypes name it as parent, not protected,
 * and no fence hit). Deleting a non-empty type/tag stays admin because tag removals and schema deletions are not in
 * record history.
 */
export function writeDeleteProblem(
  db: Database,
  rawTag: unknown,
  writer: TypeWriter | null,
  scoped: boolean,
): TypeRefusal | null {
  const needs = (what: string, tail = ` ${WRITE_MAY}`): TypeRefusal => ({ message: `${what} needs admin.${tail}`, needsAdmin: true });
  if (writer?.member === true) return { message: MEMBER_MAY, needsAdmin: true, member: true };
  if (scoped) return needs("Deleting a type with a tag-scoped key");
  if (typeof rawTag !== "string" || !stripTagHash(rawTag)) {
    return { message: "delete needs a type or tag name: `tag` (or `name`).", needsAdmin: false };
  }
  const name = stripTagHash(rawTag);
  if (name === DEFAULT_TAG_NAME || name.startsWith("_")) return needs(`Deleting "${name}"`);
  if (hasSkillType([name]) || isSkillTypeName(db, name)) return needs(`Deleting "${name}", a skill type,`);
  if (reservedName(name) || (rawTag !== name && reservedName(rawTag))) return needs(`Deleting "${name}", a type the vault keeps for itself,`);
  const namesToCheck = rawTag === name ? [name] : [name, rawTag];
  if (namesToCheck.some((n) => dottedType(db, n))) return needs(`Deleting "${name}", ${APPS_OWN},`);
  const placeholders = namesToCheck.map(() => "?").join(", ");
  const recordCount = (
    db.prepare(`SELECT COUNT(DISTINCT note_id) as c FROM record_names WHERE name IN (${placeholders})`).get(...namesToCheck) as { c: number }
  ).c;
  if (recordCount > 0) {
    return needs(
      `Deleting non-empty type/tag "${name}" (${recordCount} record${recordCount === 1 ? "" : "s"} carry it)`,
      " Deleting a non-empty type or tag strips it from records and removes its schema outside record history, so it requires admin. With write access you can delete an empty unused type/tag, or rename/merge it instead.",
    );
  }
  if (namedAsParent(db, name) || (rawTag !== name && namedAsParent(db, rawTag))) {
    return needs(
      `Deleting "${name}", which other type(s) name in parent_names,`,
      " Taking it off their parent_names is admin's too.",
    );
  }
  return null;
}

/**
 * Why a write-only caller may not run `migrate` on `rawTag`, or null when it may (T-581).
 * Owner write may run lossless/reversible field migrations (dry-run and `apply: true`) on non-protected types/fields.
 */
export function writeMigrateProblem(
  db: Database,
  rawTag: unknown,
  body: Record<string, unknown>,
  writer: TypeWriter | null,
  scoped: boolean,
): TypeRefusal | null {
  const needs = (what: string, tail = ` ${WRITE_MAY}`): TypeRefusal => ({ message: `${what} needs admin.${tail}`, needsAdmin: true });
  if (writer?.member === true) return { message: MEMBER_MAY, needsAdmin: true, member: true };
  if (scoped) return needs("Migrating field values with a tag-scoped key");
  if (typeof rawTag !== "string" || !stripTagHash(rawTag)) return null; // let runMigrateRequest report 400
  const name = stripTagHash(rawTag);
  if (name === DEFAULT_TAG_NAME || name.startsWith("_")) return needs(`Migrating fields on "${name}"`);
  const skills = skillTypeNames(db);
  if (hasSkillType([name]) || skills.has(name.toLowerCase())) return needs(`Migrating fields on "${name}", a skill type,`);
  if (reservedName(name)) return needs(`Migrating fields on "${name}", a type the vault keeps for itself,`);
  if (dottedType(db, name)) return needs(`Migrating fields on "${name}", ${APPS_OWN},`);
  const descendants = Array.from(getTagDescendants(loadTagHierarchy(db), name));
  if (descendants.some((d) => skills.has(d.toLowerCase()))) return needs(`Migrating fields on "${name}", which has a skill subtype,`);
  // Never let write mutate a record carrying a skill tag via migrate (skills are owner instructions), nor one the app
  // reads as its own (an applet's manifest, a view): their checks run on record writes, not here.
  const notes = notesForType(db, name);
  if (notes.length > 0) {
    const tagsById = getNoteTagsForNotes(db, notes.map((n) => n.id));
    for (const note of notes) {
      const tags = tagsById.get(note.id) ?? note.tags ?? [];
      if (tags.some((t) => skills.has(stripTagHash(t).toLowerCase()))) {
        return needs(`Migrating fields on "${name}", whose records include a skill,`);
      }
      if (tags.some((t) => reservedName(t))) {
        return needs(`Migrating fields on "${name}", whose records include one the vault keeps for itself,`);
      }
    }
  }
  const field = body.field;
  if (typeof field === "string" && (field === "published" || field.startsWith("_"))) {
    return needs(`Migrating the protected field "${field}"`);
  }
  const transform = body.transform;
  if (transform && typeof transform === "object" && !Array.isArray(transform)) {
    const t = transform as Record<string, unknown>;
    if (t.kind === "rename" && typeof t.to === "string") {
      if (t.to === "published" || t.to.startsWith("_")) {
        return needs(`Renaming field "${String(field ?? "")}" to the protected field "${t.to}"`);
      }
      if (typeof field === "string" && field.length > 0 && t.to !== field) {
        let overwriteCount = 0;
        for (const note of notes) {
          const meta = note.metadata;
          if (!meta || !Object.hasOwn(meta, field)) continue;
          if (Object.hasOwn(meta, t.to) && meta[t.to] !== null && meta[t.to] !== undefined) {
            overwriteCount++;
          }
        }
        if (overwriteCount > 0) {
          return needs(
            `Renaming field "${field}" to "${t.to}" on "${name}"`,
            ` ${overwriteCount} record${overwriteCount === 1 ? "" : "s"} already carry a non-null "${t.to}" value that would be overwritten.`,
          );
        }
      }
    }
    if (t.kind === "remap" && t.map && typeof t.map === "object" && !Array.isArray(t.map)) {
      if (Object.values(t.map as Record<string, unknown>).some((v) => v === null || v === undefined)) {
        return needs(`Remapping "${String(field ?? "")}" values to null on "${name}"`, " Clearing field values across records requires admin.");
      }
      if ("default" in t && (t.default === null || t.default === undefined)) {
        return needs(`Setting null default in remap of "${String(field ?? "")}" on "${name}"`);
      }
    }
    if (t.kind === "set_default" && "value" in t && (t.value === null || t.value === undefined)) {
      return needs(`Setting "${String(field ?? "")}" to null on "${name}"`, " Clearing field values across records requires admin.");
    }
  }
  return null;
}

/** Does a record carrying the tag come from someone other than `writer` (made or last changed by another stamp)? */
function othersRecords(db: Database, name: string, writer: TypeWriter | null): boolean {
  if (!writer || writer.by === null || writer.via === null) return tagInUse(db, name);
  return !!db.prepare(
    "SELECT 1 FROM notes n JOIN record_names rn ON rn.note_id = n.id WHERE rn.name = ? AND NOT (n.created_by IS ? AND n.created_via IS ? AND n.last_updated_by IS ? AND n.last_updated_via IS ?) LIMIT 1",
  ).get(name, writer.by, writer.via, writer.by, writer.via);
}

/** Does another type already declare `field` indexed (so indexing it here takes no new index room)? */
function indexedElsewhere(db: Database, name: string, field: string): boolean {
  return listTagSchemas(db).some((t) => t.tag !== name && (t.fields?.[field] as { indexed?: unknown } | undefined)?.indexed === true);
}

/** Does any record carry the type or tag? */
function tagInUse(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM record_names WHERE name = ? LIMIT 1").get(name);
}

/**
 * A type the same person's AI made over MCP before its door named the key (T-476 picks): Parachute Cloud stamped every
 * OAuth app's writes `mcp` until its tokens carried a key, so the type says `mcp` and the same AI now writes as
 * `key:<id>`. For the same account (checked by the caller) a named key may still add fields to it. Only `mcp`: a type
 * made through REST (`api`) or by another key stays the other writer's.
 */
function madeBeforeKeysWereNamed(creatorVia: string | null, writerVia: string): boolean {
  return creatorVia === "mcp" && writerVia.startsWith("key:");
}

/**
 * Record who defined a type, once: when it had no creator stamp and no definition before this call, and no one else's
 * records carry it. `wasUndefined` is typeIsUndefined read before the write. Never overwrites a stamp.
 */
export function stampTypeCreator(db: Database, name: string, writer: TypeWriter | null, wasUndefined: boolean): void {
  if (!wasUndefined || !writer || (writer.by === null && writer.via === null)) return;
  // Not the maker of a type others' records already carry (review round 2): its maker may replace the description.
  // Nor of another type's parent, whose fields reach records it didn't type.
  if (othersRecords(db, name, writer) || namedAsParent(db, name)) return;
  db.prepare("UPDATE types SET created_by = ?, created_via = ? WHERE name = ? AND created_by IS NULL AND created_via IS NULL")
    .run(writer.by, writer.via, name);
}

/** What a member is told when attempting to change the vault's description. */
export const VAULT_DESCRIPTION_MEMBER = "This vault is shared with you: its description is its owner's to set.";
