/**
 * What write access may do with types (T-476; docs/contracts/write-defines-types.md).
 *
 * A caller with `write` and not `admin`, and no tag scope, may widen the vault's types, never narrow them (Aaron,
 * 11-30: "a normal connection may grow a type"):
 *   - define a type nobody has defined yet;
 *   - add a field to any type (a new name; required, strict, a default or a new index only where every record of the
 *     type is its own, so nothing binds the person's records; never `published` or a `_` name);
 *   - add values to a field's list (`enum`), keeping every value it had;
 *   - give a type a description when it has none (or change its own type's);
 *   - make a plain tag the vault already uses into a type, with no fields in the same call.
 * Renames, merges, removals, changing a field's kind or anything else about a field stay admin: those can lose
 * something. One rule for both doors: MCP `manage-types {action: "update"}` (mcp-surface.ts) and REST
 * `PUT /api/types/:name`, the record door's (src/routing.ts, src/routes.ts). REST's `PUT /api/tags/:name` stays admin
 * (Prism's compat suite pins it). The vault's own description: `writeMaySetVaultDescription` below.
 *
 * All of that is for the vault's own person (T-476, the fresh-eyes review's finding 2). A member, someone the owner
 * let in to write, adds records and uses the types the vault has, and changes none of this: a type's name, its field
 * names and its description, and the vault's description, are handed to every AI the owner connects. `member` on the
 * writer says so; the door reads it from the token (write-stamp.ts `parseMemberClaim`).
 */
import type { Database } from "bun:sqlite";
import { getTagRecord, listTagSchemas } from "./tag-schemas.js";
import { DEFAULT_TAG_NAME, stripTagHash } from "./tag-hierarchy.js";
import { hasSkillType } from "./skills.js";
import { reservedType } from "./app-links.js";
import { DEFAULT_VAULT_DESCRIPTION, IMPORTED_VAULT_DESCRIPTION } from "./seed-packs.js";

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
  kind?: unknown;
  /** REST only: replace the field map instead of merging. */
  replace_fields?: unknown;
}

/** A refusal: its words, and whether admin could make the change (false: the call itself is malformed). */
export type TypeRefusal = { message: string; needsAdmin: boolean; /** refused because the caller is a member: say MEMBER_HINT */ member?: boolean };

/** What write access may do with types, for the refusal's words. */
export const WRITE_MAY = "With write access you can make a new type, add a field to a type, add values to a field's list, give a type a description it lacks, and make a tag you use into a type.";

/** What a member is told when a change to the vault's shape is refused. */
export const MEMBER_MAY = "This vault is shared with you: its types, their fields and its description are its owner's to change. You can add and change records, and use the types and tags it has.";
/** The member's next step, in place of the needs-admin one (no door gives a member admin). */
export const MEMBER_HINT = "Ask the vault's owner to make this change in their own Parachute; it can't be granted to a connection of yours. Until then use the types and fields the vault has.";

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
  name = stripTagHash(name ?? "");
  if (!name) return malformed("A type needs a name: `tag`.");
  if (writer?.member === true) return { message: MEMBER_MAY, needsAdmin: true, member: true };
  if (scoped) return needs("Defining a type with a tag-scoped key");
  if (change.parent_names !== undefined) return needs("Setting parent_names");
  if (change.relationships !== undefined) return needs("Setting relationships");
  if (change.replace_fields !== undefined && change.replace_fields !== false) return needs("Replacing a type's fields");
  if (change.kind !== undefined && change.kind !== "type") return needs(`Making "${name}" a plain tag`);
  if (change.fields === null) return needs("Removing a type's fields");
  if (change.fields !== undefined && (typeof change.fields !== "object" || Array.isArray(change.fields))) {
    return malformed("fields is an object: {field_name: {type, enum?, indexed?, default?}}.");
  }
  // Names whose fields reach every record: `_default` (every record's implicit parent) and any `_` name the vault
  // keeps. (A name some type lists as its parent is widened like any type, but binds nothing: below.)
  if (name === DEFAULT_TAG_NAME || name.startsWith("_")) return needs(`Changing "${name}", which every record inherits from,`);
  // T-476: the skill type's fields and defaults land on every skill (instructions every connected AI may follow).
  if (hasSkillType([name])) return needs(`Defining "${name}", the skill type,`);
  // Fields write may never declare: `published` (a default of true would publish the person's later records) and `_`
  // names (the vault's own).
  for (const field of Object.keys((change.fields ?? {}) as Record<string, unknown>)) {
    if (field === "published" || field.startsWith("_")) return needs(`Declaring the field "${field}", which the vault keeps for itself,`);
  }
  const parent = namedAsParent(db, name);
  const undefinedType = typeIsUndefined(db, name) && !parent;
  const record = getTagRecord(db, name);
  const creator = typeCreator(db, name);
  const own = creator !== null && writer !== null && writer.by !== null && writer.via !== null &&
    creator.by === writer.by && (creator.via === writer.via || madeBeforeKeysWereNamed(creator.via, writer.via));
  // A field binds when it can refuse or fill records already there or to come: required, strict, a default, a new
  // index. Write may bind only a type it made (or one nobody defined) whose records are all its own, and that no other
  // type names as a parent. Else a promoted tag, or a type the person's records carry, would take the person's records.
  const mayBind = (undefinedType || own) && !parent && !othersRecords(db, name, writer);
  const bindingProblem = (fields: Record<string, unknown>): TypeRefusal | null => {
    if (mayBind) return null;
    for (const [field, spec] of Object.entries(fields)) {
      const sp = (spec ?? {}) as Record<string, unknown>;
      if (sp.required === true || sp.strict === true || sp.default !== undefined || (sp.indexed === true && !indexedElsewhere(db, name, field))) {
        return needs(`Adding "${field}" to "${name}" as required, strict, indexed or with a default`, ` That would bind records that aren't all yours (or another type's): add the field without them.`);
      }
    }
    return null;
  };
  if (undefinedType) return bindingProblem((change.fields ?? {}) as Record<string, unknown>);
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
    if (!Object.hasOwn(existing, field)) continue;
    if (stable(existing[field]) === stable(spec)) continue;
    const widening = enumWidening(existing[field]!, spec, own);
    if (widening === true) continue;
    // T-476 gptsim: GPT re-sent every field (one with `indexed` and an enum added) to add one more, and fell back to
    // tags when refused. Fields left out stay as they are, so the new one alone would have landed: say so first.
    // Said only when the call also carries a new field: an AI that meant only to change this one would loop on it.
    const addsOne = Object.keys((change.fields ?? {}) as Record<string, unknown>).some((f) => !Object.hasOwn(existing, f));
    const alone = addsOne ? ` Fields you leave out of \`fields\` stay as they are: to add a field, send only the new one.` : "";
    if (widening === "kind") return needs(`Changing the kind of the field "${field}" of "${name}"`, `${alone} ${KIND_FIX}`);
    if (widening === "drops") return needs(`Removing a value from the list of "${field}" on "${name}"`, `${alone} To add a value, send the field's whole definition with every value it has and the new one.`);
    return needs(`Changing the field "${field}" of "${name}"`, `${alone} To add values to its list, send the field's whole definition with every value it has and the new ones.`);
  }
  // New fields only from here (existing ones passed above).
  return bindingProblem(Object.fromEntries(Object.entries((change.fields ?? {}) as Record<string, unknown>).filter(([f]) => !Object.hasOwn(existing, f))));
}

/** Does a record carrying the tag come from someone other than `writer` (made or last changed by another stamp)? */
function othersRecords(db: Database, name: string, writer: TypeWriter | null): boolean {
  if (!writer || writer.by === null || writer.via === null) return tagInUse(db, name);
  return !!db.prepare(
    "SELECT 1 FROM notes n JOIN note_tags t ON t.note_id = n.id WHERE t.tag_name = ? AND NOT (n.created_by IS ? AND n.created_via IS ? AND n.last_updated_by IS ? AND n.last_updated_via IS ?) LIMIT 1",
  ).get(name, writer.by, writer.via, writer.by, writer.via);
}

/** Does another type already declare `field` indexed (so indexing it here takes no new index room)? */
function indexedElsewhere(db: Database, name: string, field: string): boolean {
  return listTagSchemas(db).some((t) => t.tag !== name && (t.fields?.[field] as { indexed?: unknown } | undefined)?.indexed === true);
}

/** Does any record carry the tag? */
function tagInUse(db: Database, name: string): boolean {
  return !!db.prepare("SELECT 1 FROM note_tags WHERE tag_name = ? LIMIT 1").get(name);
}

/**
 * Is `next` the same field definition as `prev` with values added to its list (or, for the type's maker, a first
 * list on a text field)? true; "drops": a value it had is missing; "kind": the field's kind changes; false: anything
 * else differs.
 */
function enumWidening(prev: Record<string, unknown>, nextRaw: unknown, own = false): true | "drops" | "kind" | false {
  if (!nextRaw || typeof nextRaw !== "object" || Array.isArray(nextRaw)) return false;
  const next = nextRaw as Record<string, unknown>;
  if (next.type !== undefined && next.type !== prev.type) return "kind";
  const { enum: pe, ...prest } = prev;
  const { enum: ne, ...nrest } = next;
  if (stable(prest) !== stable(nrest)) return false;
  // A type's maker may give a text field with no list its status list (advisory: values outside it are flagged,
  // never refused, unless the field is strict).
  if (own && pe === undefined && Array.isArray(ne) && prev.type === "string" && prev.strict !== true) return true;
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
 * Record who defined a type, once: when it had no creator stamp and no definition before this call, and no one else's
 * records carry it. `wasUndefined` is typeIsUndefined read before the write. Never overwrites a stamp.
 */
export function stampTypeCreator(db: Database, name: string, writer: TypeWriter | null, wasUndefined: boolean): void {
  if (!wasUndefined || !writer || (writer.by === null && writer.via === null)) return;
  // Not the maker of a type others' records already carry (review round 2): its maker may replace the description.
  // Nor of another type's parent, whose fields reach records it didn't type.
  if (othersRecords(db, name, writer) || namedAsParent(db, name)) return;
  db.prepare("UPDATE tags SET created_by = ?, created_via = ? WHERE name = ? AND created_by IS NULL AND created_via IS NULL")
    .run(writer.by, writer.via, name);
}

/**
 * The vault's own description (T-476, 11-30): write access with no tag scope may set it when the vault has none, or
 * only the starter text a new or imported vault is given.
 * Changing or clearing one stays admin (it is the text every AI connection is handed). Both doors, MCP `vault-info
 * {description}` and REST `PATCH /api/vault`, on a box (src/mcp-tools.ts, src/routes.ts) and on Cloud.
 *
 * A member of a shared vault never sets it (`member`; T-476, the fresh-eyes review's finding 2): it is the owner's.
 * So the first writer to set a blank one is always the owner's own connection. A description a member set before
 * this rule is changed like any other, with admin: write is given no way around that, because record text a guest
 * planted could then talk the owner's own AI into replacing the description (the review's confused deputy).
 */
export function writeMaySetVaultDescription(current: unknown, next: unknown, who: { member?: boolean } = {}): boolean {
  const blank = (v: unknown) => v === null || v === undefined || (typeof v === "string" && v.trim() === "");
  if (who.member === true) return false;
  return (blank(current) || isStarterDescription(current)) && typeof next === "string" && !blank(next);
}

/**
 * The text a vault starts with (seed-packs.ts DEFAULT_VAULT_DESCRIPTION, IMPORTED_VAULT_DESCRIPTION, in any of their
 * wordings so far, whole) counts as no description: it asks to be replaced with a picture of the vault.
 */
export function isStarterDescription(v: unknown): boolean {
  if (typeof v !== "string") return false;
  const t = v.trim();
  return t === DEFAULT_VAULT_DESCRIPTION || t === IMPORTED_VAULT_DESCRIPTION || PREVIOUS_STARTER_DESCRIPTIONS.includes(t);
}

/**
 * The starter texts earlier releases gave a vault (parachute-vault #545, #584), word for word: a vault keeps the one it
 * was given. Matched whole, never by their first words: a person who edited one has a description of their own.
 */
const PREVIOUS_STARTER_DESCRIPTIONS: readonly string[] = [
  "This is a brand-new personal vault — just its starter guides so far; the person it belongs to is probably new to Parachute. Before helping them set it up, read the \"Getting Started\" note — it's your onboarding brief. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: \"...\" }) with a current picture of what lives here and how to work it — so every future session, yours or another AI's, starts oriented.",
  "This vault was imported — it arrived with its own notes, tags, and history. Orient before you write: vault-info { include_stats: true }, list-tags, read a sample, and read \"Getting Started\" if present. Your first job is to learn the shape that's already here and reflect it back to the person — not to propose new structure cold. When you understand it, replace this description (vault-info { description: \"...\" }) with a current picture.",
  "This is a brand-new personal vault — just its starter guides so far; the person it belongs to is probably new to Parachute. Before helping them set it up, read the \"Getting Started\" note — it's your onboarding brief. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: \"...\" } — an admin-scope action) with a current picture of what lives here and how to work it — so every future session, yours or another AI's, starts oriented.",
  "This vault was imported — it arrived with its own notes, tags, and history. Orient before you write: vault-info { include_stats: true }, list-tags, read a sample, and read \"Getting Started\" if present. Your first job is to learn the shape that's already here and reflect it back to the person — not to propose new structure cold. When you understand it, replace this description (vault-info { description: \"...\" } — an admin-scope action) with a current picture.",
  'This is a brand-new personal vault — just its starter guides so far; the person it belongs to is probably new to Parachute. Before helping them set it up, read the "Getting Started" note — it\'s your onboarding brief. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: "..." }; write access may replace this starter text, admin any later one) with a current picture of what lives here and how to work it — so every future session, yours or another AI\'s, starts oriented.',
  'This vault was imported — it arrived with its own notes, tags, and history. Orient before you write: vault-info { include_stats: true }, list-tags, read a sample, and read "Getting Started" if present. Your first job is to learn the shape that\'s already here and reflect it back to the person — not to propose new structure cold. When you understand it, replace this description (vault-info { description: "..." }; write access may replace this starter text, admin any later one) with a current picture.',
];

/** What a write caller is told when it may not change the vault's description. */
export const VAULT_DESCRIPTION_WRITE_MAY = "With write access you can set the vault's description while it has none, or only its starter text.";
/** What a member is told. */
export const VAULT_DESCRIPTION_MEMBER = "This vault is shared with you: its description is its owner's to set.";
