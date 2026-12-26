/**
 * A new type takes the fields its records carry (T-476 call 4, Aaron 11-30).
 *
 * A type made by naming it (`create-record {types: ["book"], fields: {author: "…", rating: 5}}`) used to declare no
 * fields: a cheap model made 87 types and declared 25, and nothing said to it changed that (structsims RESULTS.md).
 * A declared field is a column and a control in the person's app and a name the next AI sees. So when a write names a
 * type that declares no fields yet, the vault declares the fields its records carry, each field's kind read off its
 * values: text, number, date (`YYYY-MM-DD`, or an ISO time) or yes/no. Nothing else is guessed: no list of values
 * (`enum`: the AI or the person declares a status list), no required, strict or index, no lists or objects.
 *
 * The first record sets a field's kind ("4 stars" makes `rating` text). A write connection may add fields but not
 * change a kind (type-write.ts `KIND_FIX` says how to correct one). A field whose records disagree (5 and "4 stars")
 * is left undeclared, as is one another type declares with a kind these values don't fit; where another type
 * declares the field and the values fit, its kind (and index) is followed, since one field name is one kind of value
 * across the vault. A field the type inherits is already declared, with its parent's rules: it is never declared again
 * here, since a bare kind on the subtype would override the parent's enum, strict and required. Nor is one that would do
 * that to a type under it, which has the field with its rules from another parent.
 *
 * Callers: every write that names `types`, after the write: core mcp.ts (create-note/update-note
 * and so create-record/update-record), the box's REST notes and records, Cloud's REST notes. Not for a tag-scoped
 * writer: types sit above every tag scope, so a scoped writer's types stay the admin's to define.
 */
import type { Database } from "bun:sqlite";
import { getTypeRecord, listTagSchemas, type TagFieldSchema } from "./tag-schemas.js";
import { hasSkillType } from "./skills.js";
import { isBuiltinType } from "./builtin-types.js";
import { reservedType } from "./app-links.js";
import { loadSchemaConfig, resolveNoteSchemas } from "./schema-defaults.js";
import { hasDottedRoot } from "./type-names.js";
import { loosens } from "./type-write.js";

/** How many of the type's records are read (newest first). A new type has one or a few. */
const SAMPLE = 50;

const PLAIN = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

const DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;

type Kind = "string" | "number" | "date" | "boolean";

/** The kind a single value reads as, or null when it says nothing (null) or isn't one of the four (a list, an object). */
export function kindOfValue(v: unknown): Kind | null {
  if (typeof v === "boolean") return "boolean";
  if (typeof v === "number") return Number.isFinite(v) ? "number" : null;
  if (typeof v === "string") return DATE.test(v.trim()) && !Number.isNaN(Date.parse(v.trim().slice(0, 10))) ? "date" : "string";
  return null;
}

/** Does a value of kind `k` fit a field another type declared as `type`? */
function fits(k: Kind, type: string, values: unknown[]): boolean {
  if (type === k) return true;
  if (type === "integer") return k === "number" && values.every((v) => Number.isInteger(v));
  if (type === "string") return k === "date"; // a date is text too; the other type's kind wins
  return false;
}

/** Is `name` a type whose fields the vault may declare from its records? Not an app's own or a shared one: its app says. */
export function declaresFromRecords(db: Database, name: string): boolean {
  if (!name || name.startsWith("_") || hasSkillType([name]) || isBuiltinType(name) || hasDottedRoot(name) || reservedType(name) || /^guide(?:\/|$)/i.test(name)) return false;
  const t = getTypeRecord(db, name);
  return !!t && t.origin === "user" && Object.keys(t.fields ?? {}).length === 0;
}

/**
 * SQL: record `n` was written by nobody but the person bound as `?2` (null: a caller with no stamp). Its maker and its
 * last writer are that person or unstamped (imported, the vault's own), and no kept version of it carries another
 * person's stamp: a record someone else edited stays theirs too after its owner, or a rename's cascade, touches it
 * again. As far as history is kept: with history off or forgotten, only the two stamps on the record speak.
 */
export const OWN_RECORD =
  "(n.created_by IS NULL OR n.created_by IS ?2) AND (n.last_updated_by IS NULL OR n.last_updated_by IS ?2) AND " +
  "NOT EXISTS (SELECT 1 FROM note_versions v WHERE v.note_id = n.id AND v.actor IS NOT NULL AND v.actor IS NOT ?2)";

/**
 * The fields to declare on `name`, read off its newest records. Empty when its records carry none, or every field
 * is left out (see the module comment).
 *
 * `writer`: whose write this is. Only records nobody else has written are read ({@link OWN_RECORD}): on a shared
 * vault a member's records carry field names of the member's choosing, and the owner's next write must not declare
 * them (T-476, the fresh-eyes review's finding 2). Omitted: every record.
 */
export function fieldsFromRecords(db: Database, name: string, writer?: { by: string | null } | null): Record<string, TagFieldSchema> {
  // The newest records first, then whose they are: the check reads each one's kept versions, so it runs over the
  // sample, never over every record of the type.
  const newest = "SELECT n.id AS id, n.metadata AS metadata, n.created_by AS created_by, n.last_updated_by AS last_updated_by FROM notes n JOIN record_names rn ON rn.note_id = n.id WHERE rn.name = ?1 ORDER BY n.created_at DESC LIMIT ?3";
  const rows = db
    .prepare(writer ? `SELECT n.metadata AS metadata FROM (${newest}) n WHERE ${OWN_RECORD}` : newest)
    .all(name, writer?.by ?? null, SAMPLE) as { metadata: string | null }[];
  const seen = new Map<string, { kinds: Set<Kind>; values: unknown[]; other: boolean }>();
  for (const r of rows) {
    let m: unknown;
    try {
      m = JSON.parse(r.metadata ?? "{}");
    } catch {
      continue;
    }
    if (!m || typeof m !== "object" || Array.isArray(m)) continue;
    for (const [field, value] of Object.entries(m as Record<string, unknown>)) {
      // Plain names only (`status`, `due_date`): a name with spaces or punctuation stays an undeclared field.
      if (!PLAIN.test(field) || field.startsWith("_") || field === "published") continue;
      if (value === null || value === undefined) continue;
      const s = seen.get(field) ?? { kinds: new Set<Kind>(), values: [], other: false };
      const k = kindOfValue(value);
      if (k) s.kinds.add(k);
      else s.other = true;
      s.values.push(value);
      seen.set(field, s);
    }
  }
  const others = new Map<string, TagFieldSchema>();
  for (const s of listTagSchemas(db)) {
    if (s.tag === name) continue;
    for (const [f, spec] of Object.entries(s.fields ?? {})) if (!others.has(f)) others.set(f, spec);
  }
  const inherited = resolveNoteSchemas(loadSchemaConfig(db), { tags: [name] }).mergedFields;
  const out: Record<string, TagFieldSchema> = {};
  for (const [field, s] of seen) {
    if (inherited.has(field)) continue; // `name` declares none of its own (declaresFromRecords), so an ancestor does
    if (s.other || s.kinds.size === 0) continue;
    // A date and plain text in one field is text; any other mix is left for the AI or the person.
    const kinds = s.kinds.size === 2 && s.kinds.has("date") && s.kinds.has("string") ? new Set<Kind>(["string"]) : s.kinds;
    if (kinds.size !== 1) continue;
    const k = [...kinds][0]!;
    const theirs = others.get(field);
    if (theirs) {
      if (!fits(k, theirs.type, s.values)) continue;
      out[field] = { type: theirs.type, ...(theirs.indexed === true ? { indexed: true } : {}) };
    } else {
      out[field] = { type: k };
    }
    if (loosens(db, name, { fields: { [field]: out[field]! } })) delete out[field];
  }
  return out;
}

/** What a write declared on one type: field name → kind. */
export interface DeclaredFields {
  type: string;
  fields: Record<string, string>;
}

const WORD: Record<string, string> = { string: "text", number: "number", integer: "whole number", date: "date", boolean: "yes/no" };

/**
 * Say on the write's reply what the vault declared (MCP): each written note carrying a type that just took fields gets
 * a `fields_declared` warning, with how to correct a kind the first record set wrong.
 */
export function attachDeclaredFields<T>(out: T, declared: DeclaredFields[]): T {
  if (declared.length === 0) return out;
  const say = (d: DeclaredFields) => ({
    code: "fields_declared",
    type: d.type,
    fields: d.fields,
    message: `The type "${d.type}" now declares ${Object.entries(d.fields).map(([f, k]) => `${f} (${WORD[k] ?? k})`).join(", ")}, read off its records. Check each kind now: with write access you can add fields later, not change a kind.`,
  });
  const fix = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(fix);
    if (!n || typeof n !== "object") return n;
    const o = n as Record<string, unknown>;
    if (Array.isArray(o.notes)) return { ...o, notes: o.notes.map(fix) };
    if (typeof o.id !== "string" || !Array.isArray(o.tags)) return n;
    const mine = declared.filter((d) => (o.tags as unknown[]).includes(d.type));
    if (mine.length === 0) return n;
    return { ...o, warnings: [...(Array.isArray(o.warnings) ? o.warnings : []), ...mine.map(say)] };
  };
  return fix(out) as T;
}
