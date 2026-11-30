/**
 * What write access may do with types (T-476; docs/contracts/write-defines-types.md).
 *
 * A caller with `write` and not `admin`, and no tag scope, may widen the vault's types, never narrow them (Aaron,
 * 11-30: "a normal connection may grow a type"):
 *   - define a type nobody has defined yet;
 *   - add a field to any type (a new name; on a type it didn't make, not required, strict or indexed);
 *   - add values to a field's list (`enum`), keeping every value it had;
 *   - give a type a description when it has none (or change its own type's);
 *   - make a plain tag the vault already uses into a type, with no fields in the same call.
 * Renames, merges, removals, changing a field's kind or anything else about a field stay admin: those can lose
 * something. One rule for both doors: MCP `manage-types {action: "update"}` (mcp-surface.ts) and REST
 * `PUT /api/types/:name`, the record door's (src/routing.ts, src/routes.ts). REST's `PUT /api/tags/:name` stays admin
 * (Prism's compat suite pins it). The vault's own description: `descriptionWriteProblem` below.
 */
import type { Database } from "bun:sqlite";
import { getTagRecord } from "./tag-schemas.js";
import { DEFAULT_TAG_NAME } from "./tag-hierarchy.js";
import { hasSkillType } from "./skills.js";
import { reservedType } from "./app-links.js";

/** The caller's write stamp: the same two facts its record writes carry. */
export interface TypeWriter {
  by: string | null;
  via: string | null;
}

/** What a write-only caller asks to change on a type. Keys absent from the request are absent here. */
export interface TypeChange {
  description?: unknown;
  fields?: unknown;
  relationships?: unknown;
  parent_names?: unknown;
  kind?: unknown;
  /** REST only: replace the field map instead of merging. */
  replace_fields?: unknown;
}

/** A refusal: its words, and whether admin could make the change (false: the call itself is malformed). */
export type TypeRefusal = { message: string; needsAdmin: boolean };

/** What write access may do with types, for the refusal's words. */
export const WRITE_MAY = "With write access you can make a new type, add a field to a type, add values to a field's list, give a type a description it lacks, and make a tag you use into a type.";

/**
 * How to correct a field whose kind is wrong (often set by the first record: "4 stars" made `rating` text), said
 * where a write caller is refused for changing it.
 */
export const KIND_FIX = "To correct a field's kind (a first record's \"4 stars\" made `rating` text), a connection with admin converts the values and changes it: `manage-types {action: \"migrate\"}`, then `update`. Ask the person whether to connect you with admin; until then write the field in the kind it has.";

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
  const row = db.prepare("SELECT created_by, created_via FROM tags WHERE name = ?").get(name) as
    | { created_by: string | null; created_via: string | null }
    | null;
  if (!row || (row.created_by === null && row.created_via === null)) return null;
  return { by: row.created_by, via: row.created_via };
}

/** Does any type name `name` among its parents (whether or not `name` has a row)? Fields flow to a parent's children. */
export function namedAsParent(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM tags t, json_each(CASE WHEN json_valid(t.parent_names) THEN t.parent_names ELSE '[]' END) p WHERE p.value = ? LIMIT 1").get(name);
}

/**
 * Has anyone defined this name as a type yet? No row, or a bare type row that records made by naming it as a type
 * (`create-record {types: ["book"]}`). A plain label (`tags: ["pinned"]`) is not a type nobody defined: making it one
 * stays admin's.
 */
export function typeIsUndefined(db: Database, name: string): boolean {
  const t = getTagRecord(db, name);
  if (!t) return true;
  if (t.kind !== "type" || typeCreator(db, name)) return false;
  return empty(t.fields) && empty(t.description) && empty(t.parent_names) && empty(t.relationships);
}

/**
 * Why a write-only caller may not make this change to type `name`, or null when it may. `scoped`: the caller is
 * tag-scoped (it may not). Read-only: changes nothing.
 */
export function writeTypeProblem(db: Database, name: string, change: TypeChange, writer: TypeWriter | null, scoped: boolean): TypeRefusal | null {
  const needs = (what: string, tail = ` ${WRITE_MAY}`): TypeRefusal => ({ message: `${what} needs admin.${tail}`, needsAdmin: true });
  const malformed = (message: string): TypeRefusal => ({ message, needsAdmin: false });
  if (!name) return malformed("A type needs a name: `tag`.");
  if (scoped) return needs("Defining a type with a tag-scoped key");
  if (change.parent_names !== undefined) return needs("Setting parent_names");
  if (change.relationships !== undefined) return needs("Setting relationships");
  if (change.replace_fields !== undefined && change.replace_fields !== false) return needs("Replacing a type's fields");
  if (change.kind !== undefined && change.kind !== "type") return needs(`Making "${name}" a plain tag`);
  if (change.fields === null) return needs("Removing a type's fields");
  if (change.fields !== undefined && (typeof change.fields !== "object" || Array.isArray(change.fields))) {
    return malformed("fields is an object: {field_name: {type, enum?, indexed?, default?}}.");
  }
  // Names whose fields reach other types' records: `_default` (every record's implicit parent), any `_` name the
  // vault keeps, and a name some type lists as its parent (its fields flow to that type's records).
  if (name === DEFAULT_TAG_NAME || name.startsWith("_")) return needs(`Changing "${name}", which every record inherits from,`);
  // T-476: the skill type's fields and defaults land on every skill (instructions every connected AI may follow).
  if (hasSkillType([name])) return needs(`Defining "${name}", the skill type,`);
  // A parent's fields reach its children's records: write may widen it like any type, but nothing that binds them.
  if (typeIsUndefined(db, name) && !namedAsParent(db, name)) return null;
  const record = getTagRecord(db, name);
  const creator = typeCreator(db, name);
  const own = creator !== null && writer !== null && writer.by !== null && writer.via !== null &&
    creator.by === writer.by && (creator.via === writer.via || madeBeforeKeysWereNamed(creator.via, writer.via));
  // A plain tag: write may make it a type when the vault already uses it, with nothing else in the call but a
  // description (which it may set only if the tag has none). Names the app or the vault keep for themselves don't.
  if (record && record.kind !== "type") {
    if (change.kind !== "type") return needs(`Changing "${name}", a plain tag,`);
    if (reservedType(name) || name.toLowerCase() === "guide") return needs(`Making "${name}", a name the vault keeps for itself, a type`);
    if (change.fields !== undefined && !empty(change.fields)) {
      return needs(`Adding fields while making "${name}" a type`, ` Make it a type first (kind: "type" alone), then add the fields in a second call.`);
    }
    if (!tagInUse(db, name)) return needs(`Making "${name}", a tag no record carries, a type`);
    if (change.description !== undefined && !empty(record.description) && stable(change.description) !== stable(record.description)) {
      return needs(`Changing the description of "${name}"`);
    }
    return null;
  }
  if (!own && change.description !== undefined && !empty(record?.description) && stable(change.description) !== stable(record?.description)) {
    return needs(`Changing the description of "${name}", which you didn't make,`);
  }
  const existing = (record?.fields ?? {}) as unknown as Record<string, Record<string, unknown>>;
  for (const [field, spec] of Object.entries((change.fields ?? {}) as Record<string, unknown>)) {
    if (field in existing) {
      if (stable(existing[field]) === stable(spec)) continue;
      const widening = enumWidening(existing[field]!, spec);
      if (widening === true) continue;
      if (widening === "kind") return needs(`Changing the kind of the field "${field}" of "${name}"`, ` ${KIND_FIX}`);
      if (widening === "drops") return needs(`Removing a value from the list of "${field}" on "${name}"`, ` To add a value, send the field's whole definition with every value it has and the new one.`);
      return needs(`Changing the field "${field}" of "${name}"`, ` To add values to its list, send the field's whole definition with every value it has and the new ones.`);
    }
    // A new field on a type the caller didn't make (or one whose fields reach another type's records) may not bind
    // records already there: no `required` or `strict` (their next edit could be refused) and no index (the vault's
    // index room is the admin's).
    const s = (spec ?? {}) as Record<string, unknown>;
    const binds = s.required === true || s.strict === true || s.indexed === true;
    if (binds && (!own || namedAsParent(db, name))) {
      return needs(`Adding "${field}" to "${name}" as required, strict or indexed`, ` Add it without them.`);
    }
  }
  return null;
}

/** Does any record carry the tag? */
function tagInUse(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM note_tags WHERE tag_name = ? LIMIT 1").get(name);
}

/**
 * Is `next` the same field definition as `prev` with values added to its list? true; "drops": a value it had is
 * missing; "kind": the field's kind changes; false: anything else differs.
 */
function enumWidening(prev: Record<string, unknown>, nextRaw: unknown): true | "drops" | "kind" | false {
  if (!nextRaw || typeof nextRaw !== "object" || Array.isArray(nextRaw)) return false;
  const next = nextRaw as Record<string, unknown>;
  if (next.type !== undefined && next.type !== prev.type) return "kind";
  const { enum: pe, ...prest } = prev;
  const { enum: ne, ...nrest } = next;
  if (stable(prest) !== stable(nrest)) return false;
  if (!Array.isArray(pe) || !Array.isArray(ne)) return false;
  if (!pe.every((v) => ne.includes(v))) return "drops";
  return true;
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
 * Record who defined a type, once: when it had no creator stamp and no definition before this call. `wasUndefined` is
 * typeIsUndefined read before the write. Never overwrites a stamp.
 */
export function stampTypeCreator(db: Database, name: string, writer: TypeWriter | null, wasUndefined: boolean): void {
  if (!wasUndefined || !writer || (writer.by === null && writer.via === null)) return;
  db.prepare("UPDATE tags SET created_by = ?, created_via = ? WHERE name = ? AND created_by IS NULL AND created_via IS NULL")
    .run(writer.by, writer.via, name);
}

/**
 * The vault's own description (T-476, 11-30): write access with no tag scope may set it when the vault has none, or
 * only the starter text a new or imported vault is given.
 * Changing or clearing one stays admin (it is the text every AI connection is handed). Both doors, MCP `vault-info
 * {description}` and REST `PATCH /api/vault`, on a box (src/mcp-tools.ts, src/routes.ts) and on Cloud.
 */
export function writeMaySetVaultDescription(current: unknown, next: unknown): boolean {
  const blank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
  return (blank(current) || isStarterDescription(current)) && typeof next === "string" && !blank(next);
}

/**
 * The text a vault starts with (seed-packs.ts DEFAULT_VAULT_DESCRIPTION, IMPORTED_VAULT_DESCRIPTION, in any of their
 * wordings so far) counts as no description: it asks to be replaced with a picture of the vault.
 */
export function isStarterDescription(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const t = v.trim();
  return t.startsWith("This is a brand-new personal vault") || t.startsWith("This vault was imported —");
}

/** What a write caller is told when it may not change the vault's description. */
export const VAULT_DESCRIPTION_WRITE_MAY = "With write access you can set the vault's description while it has none, or only its starter text.";
