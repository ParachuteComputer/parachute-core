/**
 * Types and tags (T-318 design §8a). One membership store (`note_tags`,
 * unchanged); each tag record carries an explicit `kind`:
 *
 *   - `type`: has fields and/or a hierarchy (`parent_names`), or is named as
 *     another tag's parent. `person`, `task`, `event/meeting`.
 *   - `tag`: a flat label. `a/b` names are allowed, but they are just names.
 *
 * Fields and parents belong to types only. Setting either on a tag record
 * makes it a type, unless the caller explicitly says `kind: "tag"`, which is
 * refused with the fix. A record made implicitly (a note tagged with a new
 * name) has `kind` NULL and is read by the same rule the migration applies,
 * so it reads as a tag until it gains fields or children.
 *
 * Notes keep `tags` (every name, as before, so 0.8 clients and Prism's
 * contract hold through 0.9) and gain `types`, the subset that are types.
 */
import { chunkForInClause } from "./sql-in.js";
import type { Database } from "bun:sqlite";
import { nearestName, stripTagHash } from "./tag-hierarchy.js";

export type TagKind = "type" | "tag";

/** SQL for "this row has fields or parents" (stored as JSON text; '{}' / '[]' / 'null' are empty). */
const HAS_STRUCTURE = `((t.fields IS NOT NULL AND t.fields NOT IN ('', '{}', 'null'))
  OR (t.parent_names IS NOT NULL AND t.parent_names NOT IN ('', '[]', 'null')))`;

/** SQL for "some tag names this row as a parent". */
const IS_PARENT = `t.name IN (SELECT DISTINCT p.value FROM tags pt, json_each(CASE WHEN json_valid(pt.parent_names) THEN pt.parent_names ELSE '[]' END) p)`;

/** The rule: what a row's kind is when nothing explicit is recorded (and what the v33 migration records). */
const DERIVED_KIND = `CASE WHEN ${HAS_STRUCTURE} OR ${IS_PARENT} THEN 'type' ELSE 'tag' END`;

/**
 * A row's effective kind, as SQL over `tags t`: a type when it has fields or
 * parents or is named as a parent (whatever was recorded: an older program
 * may have added fields to a record this one called a tag), else its recorded
 * kind (a type promoted with no fields stays one), else a tag. Being a parent is
 * read, never written onto the parent's record, so declaring a parent can't
 * change a record the caller may not be allowed to touch.
 */
export const KIND_SQL = `CASE WHEN ${IS_PARENT} OR ${HAS_STRUCTURE} THEN 'type' ELSE COALESCE(t.kind, 'tag') END`;

/** Every tag record's effective kind. */
export function tagKinds(db: Database): Map<string, TagKind> {
  const rows = db.prepare(`SELECT t.name AS name, ${KIND_SQL} AS kind FROM tags t`).all() as { name: string; kind: TagKind }[];
  return new Map(rows.map((r) => [r.name, r.kind]));
}

/** Which of `names` are types (only those rows are read: cheap on every note read). */
export function typeNamesAmong(db: Database, names: string[]): Set<string> {
  if (!names.length) return new Set();
  const out = new Set<string>();
  // Chunked under Durable Object SQLite's 100-bound-param cap (sql-in.ts), as every other IN list in core.
  for (const chunk of chunkForInClause(names)) {
    const rows = db
      .prepare(`SELECT t.name AS name FROM tags t WHERE t.name IN (${chunk.map(() => "?").join(", ")}) AND ${KIND_SQL} = 'type'`)
      .all(...chunk) as { name: string }[];
    for (const r of rows) out.add(r.name);
  }
  return out;
}

/** The names whose effective kind is `type`. */
export function typeNames(db: Database): Set<string> {
  const rows = db.prepare(`SELECT t.name AS name FROM tags t WHERE ${KIND_SQL} = 'type'`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/**
 * The v33 migration's rule (§8a step 1): every row records its kind, `type`
 * when it has fields or parents, else `tag`. Being named as a parent is not
 * recorded: it is read live (KIND_SQL), on a migrated vault as on a new one,
 * so dropping the last child reads the same everywhere. Returns the effective
 * counts (parents included). Idempotent: rows that already have a kind keep it.
 */
export function recordTagKinds(db: Database): { types: number; tags: number } {
  db.exec(`UPDATE tags AS t SET kind = CASE WHEN ${HAS_STRUCTURE} THEN 'type' ELSE 'tag' END WHERE t.kind IS NULL`);
  // An older program may have given fields or parents to a record recorded as a tag.
  db.exec(`UPDATE tags AS t SET kind = 'type' WHERE t.kind = 'tag' AND ${HAS_STRUCTURE}`);
  const kinds = [...tagKinds(db).values()];
  return { types: kinds.filter((k) => k === "type").length, tags: kinds.filter((k) => k === "tag").length };
}

/**
 * The names whose recorded kind is `type` (tags.kind, not KIND_SQL): what the
 * record says, without being a parent. A tag promoted with `kind: "type"` keeps
 * this when its last child goes, so the portable export carries it.
 */
export function recordedTypeNames(db: Database): Set<string> {
  const rows = db.prepare(`SELECT name FROM tags WHERE kind = 'type'`).all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/** Whether some tag names `name` as a parent. */
export function isParent(db: Database, name: string): boolean {
  return !!db.prepare(`SELECT 1 FROM tags t WHERE t.name = ? AND ${IS_PARENT}`).get(name);
}

/**
 * The dry-run report (§8a step 2): plain tags used like a type, for the owner
 * to promote with `manage-types {tag, kind: "type"}`. "Used like a type" is
 * a plain tag on at least `minNotes` notes. Counts and names only.
 */
export function typeKindReport(db: Database, minNotes = 20): {
  types: number;
  tags: number;
  look_like_types: { name: string; notes: number }[];
  slash_tags: number;
} {
  const kinds = tagKinds(db);
  const counts = db.prepare("SELECT tag_name AS name, COUNT(*) AS n FROM note_tags GROUP BY tag_name").all() as { name: string; n: number }[];
  const look = counts
    .filter((c) => (kinds.get(c.name) ?? "tag") === "tag" && c.n >= minNotes)
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
    .map((c) => ({ name: c.name, notes: c.n }));
  const all = [...kinds.values()];
  return {
    types: all.filter((k) => k === "type").length,
    tags: all.filter((k) => k === "tag").length,
    look_like_types: look,
    slash_tags: [...kinds.entries()].filter(([name, k]) => k === "tag" && name.includes("/")).length,
  };
}

/** A structured, teaching error (mcp-http maps `error_type` to JSON-RPC invalid params; REST to 400/422). */
export function kindError(message: string, field: string, hint: string): Error {
  return Object.assign(new Error(message), { error_type: "tag_kind", field, hint });
}

/**
 * The `types` a write names (§8a "writes accept both"): each must be a type
 * or a new name. A plain tag is refused with the fix, never silently promoted.
 * Reads only: nothing is made until the write has succeeded (markTypes).
 */
export function validateTypes(db: Database, names: string[], opts: { member?: boolean } = {}): string[] {
  const kinds = tagKinds(db);
  const pending = PENDING.get(db);
  const out = [...new Set(names.map(stripTagHash).filter(Boolean))];
  for (const name of out) {
    // A member uses the types the vault has (T-476, type-write.ts): a name nobody made a type stays its owner's to
    // make. Not even one another write is making right now: that write may be the member's own.
    if (opts.member === true && kinds.get(name) !== "type") {
      throw Object.assign(
        kindError(
          `"${name}" isn't a type in this vault, and a vault shared with you keeps its types its owner's to make. Use a type it has (list-types), or a tag: tags: ["${name}"].`,
          "types",
          `list-types, or tags: ["${name}"]`,
        ),
        { member: true },
      );
    }
    // A name another write is making a type right now (its membership is in, its kind not yet) counts as one.
    if (kinds.get(name) === "tag" && !pending?.has(name)) {
      throw kindError(
        `"${name}" is a plain tag, not a type. Use tags: ["${name}"], or make it a type first: manage-types {tag: "${name}", kind: "type"}.`,
        "types",
        `manage-types {tag: "${name}", kind: "type"}`,
      );
    }
  }
  return out;
}

/**
 * After a write that named `types` returned: each name a note now carries says
 * type. Only names with a membership are marked, so a write that made nothing
 * (refused, rolled back, or an `if_exists: "ignore"` create that found its note)
 * leaves no type behind. The write itself made the record (tagNote).
 */
export function markTypes(db: Database, names: string[]): void {
  for (const name of new Set(names)) {
    db.prepare("UPDATE tags SET kind = 'type' WHERE name = ? AND kind IS NULL AND EXISTS (SELECT 1 FROM note_tags WHERE tag_name = ?)").run(name, name);
  }
}

/** Types writes in flight are making, per database: counted as types by validateTypes until they are marked. */
const PENDING = new WeakMap<Database, Map<string, number>>();

/** Hold `names` as pending types for the length of a write; returns the release. */
export function holdTypes(db: Database, names: string[]): () => void {
  if (!names.length) return () => {};
  let map = PENDING.get(db);
  if (!map) PENDING.set(db, (map = new Map()));
  for (const n of names) map.set(n, (map.get(n) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    for (const n of names) {
      const c = (map!.get(n) ?? 1) - 1;
      if (c > 0) map!.set(n, c);
      else map!.delete(n);
    }
  };
}

/**
 * For a query's `type` filter: a plain tag is refused with the fix. A name
 * with no record matches nothing, as `tag` does: no error, so a tag-scoped
 * caller (whose hidden names the server rewrites before this runs) can't tell
 * a hidden type from an absent one.
 */
export function assertTypes(db: Database, names: string[]): void {
  const kinds = tagKinds(db);
  for (const name of names.map(stripTagHash)) {
    if (kinds.get(name) !== "tag") continue;
    throw kindError(`"${name}" is a plain tag, not a type: filter with tag: "${name}".`, "type", `tag: "${name}"`);
  }
}

/**
 * query-notes `type` (§8a "queries"): a type and its subtypes. Folded into the
 * tag filter, which already expands subtypes: several types match any of them;
 * `type` with `tag` matches all of them.
 */
export function foldTypeFilter(
  db: Database,
  params: Record<string, unknown>,
  visible?: (name: string) => boolean,
): Record<string, unknown> {
  if (params.type === undefined) return params;
  const types = (Array.isArray(params.type) ? params.type : [params.type]).map(String);
  // `visible`: a tag-scoped caller's names. A name it can't see is never checked, so its kind isn't told; it
  // filters as `tag` would (matching nothing the caller can read).
  assertTypes(db, visible ? types.filter((t) => visible(stripTagHash(t))) : types);
  if (params.expand !== undefined && params.expand !== "subtypes") {
    throw kindError("type always includes subtypes; drop expand, or use tag.", "expand", "drop expand");
  }
  const { type: _type, ...rest } = params;
  if (rest.tag === undefined) return { ...rest, tag: types, tag_match: rest.tag_match ?? "any" };
  const tags = (Array.isArray(rest.tag) ? rest.tag : [rest.tag]).map(String);
  // One filter carries both: only "all of them" can be said exactly. Anything else is refused, not guessed.
  if (types.length > 1 || (tags.length > 1 && rest.tag_match !== "all")) {
    throw kindError(
      "type with tag matches notes carrying all of them: pass one type, and one tag or tag_match: \"all\". For either-or, make two queries.",
      "type",
      'one type, and tag_match: "all"',
    );
  }
  return { ...rest, tag: [...tags, ...types], tag_match: "all" };
}

/**
 * A write's `types`, ready for it: validated (a plain tag is refused) and
 * merged into its tags, plus the names to mark as types once the write has
 * succeeded. An update that names no note (no id: the write will be refused for
 * that) is only merged, so nothing about a type, or a hidden tag's kind, is
 * looked at on the way. `named`: the caller names the note elsewhere (REST
 * PATCH, in its URL).
 */
export function prepareTypes(
  db: Database,
  item: Record<string, unknown>,
  mode: "create" | "update",
  opts: { named?: boolean; member?: boolean } = {},
): { item: Record<string, unknown>; types: string[] } {
  if (!item || item.types === undefined) return { item, types: [] };
  assertNoBatchLevelTypes(item);
  if (mode === "update" && !opts.named && !item.id) return { item: mergeTypesIntoTags(item, mode), types: [] };
  const types = validateTypes(db, typesAdded(item, mode), { member: opts.member });
  return { item: mergeTypesIntoTags(item, mode), types };
}

/** prepareTypes over a call: its own types, or each batch item's. */
export function prepareCallTypes(
  db: Database,
  params: Record<string, unknown>,
  mode: "create" | "update",
  opts: { named?: boolean; member?: boolean } = {},
): { params: Record<string, unknown>; types: string[] } {
  const top = prepareTypes(db, params, mode, opts);
  if (!Array.isArray(top.item.notes)) return { params: top.item, types: top.types };
  const types = [...top.types];
  const notes = (top.item.notes as Record<string, unknown>[]).map((n) => {
    const r = prepareTypes(db, n, mode, { member: opts.member });
    types.push(...r.types);
    return r.item;
  });
  return { params: { ...top.item, notes }, types };
}

const typesShapeError = (hint: string) => kindError(`types takes ${hint}.`, "types", hint);
const asList = (v: unknown, hint = "a list of names"): string[] => {
  if (v === undefined || v === null) return [];
  const list = Array.isArray(v) ? v : [v];
  if (list.some((x) => typeof x !== "string")) throw typesShapeError(hint);
  return list.map((x) => stripTagHash(x as string)).filter(Boolean);
};

/** The type names a write adds. */
function typesAdded(item: Record<string, unknown>, mode: "create" | "update"): string[] {
  const t = item.types as { add?: unknown } | string[] | string | undefined;
  if (mode === "create") return asList(t, "a list of names, e.g. types: [\"task\"]");
  if (Array.isArray(t) || typeof t === "string") return asList(t);
  if (!t || typeof t !== "object") throw typesShapeError('a list of names or {add, remove}');
  return asList(t.add, "{add: [names], remove: [names]}");
}

/**
 * The same write with its `types` moved into `tags`, with no side effects: what
 * a scope check must see (a tag-scoped writer's types are memberships like any
 * other). create: tags ∪ types; update: tags.add ∪ types.add, tags.remove ∪ types.remove.
 */
export function mergeTypesIntoTags(item: Record<string, unknown>, mode: "create" | "update"): Record<string, unknown> {
  if (!item || item.types === undefined) return item;
  assertNoBatchLevelTypes(item);
  const { types, ...rest } = item as { types: unknown } & Record<string, unknown>;
  const add = typesAdded(item, mode);
  if (mode === "create") return { ...rest, tags: [...new Set([...asList(rest.tags), ...add])] };
  const t = types as { remove?: unknown } | string[] | string;
  const remove = Array.isArray(t) || typeof t === "string" ? [] : asList(t?.remove, "{add: [names], remove: [names]}");
  const tags = rest.tags as { add?: unknown; remove?: unknown } | string[] | undefined;
  const tagAdd = Array.isArray(tags) ? asList(tags) : asList(tags?.add);
  const tagRemove = Array.isArray(tags) ? [] : asList(tags?.remove);
  return { ...rest, tags: { add: [...new Set([...tagAdd, ...add])], remove: [...new Set([...tagRemove, ...remove])] } };
}

/**
 * The record door's `tags` hold plain labels only (SPEC §2.4): a type's name there is refused with the fix, so the
 * field that promises nothing can't apply a type's contract. Checked on a record-door write (MCP create-record and
 * update-record, REST `/api/records`) after its words are translated: `params` is the note-door call, with `tags`
 * (a list, or `{add, remove}`) and a batch in `notes`. The note door keeps 0.8's behaviour (a type in `tags` lands
 * as the type) until 1.0. `visible`: a tag-scoped caller's names; one it can't see is left to the scope check, so
 * its kind isn't told. Reads only.
 */
export function refuseTypesInTags(
  db: Database,
  params: Record<string, unknown>,
  mode: "create" | "update",
  visible?: (name: string) => boolean,
): void {
  const named: [name: string, op: string, at: number][] = [];
  const items = Array.isArray(params?.notes) ? (params.notes as unknown[]) : [];
  [params, ...items].forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const tags = (item as Record<string, unknown>).tags;
    // A create takes a list; an update a list (its add) or {add, remove}.
    const lists: [string, unknown][] = Array.isArray(tags) || typeof tags === "string"
      ? [[mode === "create" ? "" : "add", tags]]
      : tags && typeof tags === "object"
        ? [["add", (tags as { add?: unknown }).add], ["remove", (tags as { remove?: unknown }).remove]]
        : [];
    for (const [op, list] of lists) {
      for (const raw of Array.isArray(list) ? list : [list]) {
        const name = typeof raw === "string" ? stripTagHash(raw) : "";
        if (name && (!visible || visible(name))) named.push([name, op, i - 1]);
      }
    }
  });
  if (!named.length) return;
  const types = typeNamesAmong(db, [...new Set(named.map(([n]) => n))]);
  // A name another record of the same batch makes a type (its `types`) counts too, unless it is a plain tag already
  // (that record's own write is refused for it). A record naming a new type in its own `types` and `tags` isn't
  // refused: it makes the type.
  const typesOf = (item: unknown): string[] => {
    const t = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>).types : undefined;
    const list = Array.isArray(t) || typeof t === "string" ? t : t && typeof t === "object" ? (t as { add?: unknown }).add : undefined;
    return (Array.isArray(list) ? list : [list]).filter((n): n is string => typeof n === "string").map(stripTagHash).filter(Boolean);
  };
  let kinds: Map<string, TagKind> | null = null;
  const madeByAnother = (n: string, at: number) =>
    at >= 0 && items.some((x, j) => j !== at && typesOf(x).includes(n)) && (kinds ??= tagKinds(db)).get(n) !== "tag";
  const hit = named.find(([n, , at]) => types.has(n) || madeByAnother(n, at));
  if (!hit) return;
  const [name, op] = hit;
  // The hint is the fix's shape, without the name (the message names it), so it reads the same for every type.
  const fix = op ? `types: {${op}: [...]}` : "types: [...]";
  throw kindError(`"${name}" is a type, and tags holds plain labels only: pass it as ${fix.replace("...", `"${name}"`)}.`, "tags", fix);
}

/** `types` belongs to each note of a batch, never beside `notes`: refused before anything is checked or made. */
function assertNoBatchLevelTypes(item: Record<string, unknown>): void {
  if (Array.isArray(item.notes)) {
    throw kindError("types goes inside each note of a batch, not beside notes: notes: [{…, types: [...]}].", "types", "notes: [{…, types: [...]}]");
  }
}

/** After markTypes: the `types` of the notes a write returned, read again (they were computed before the marking). */
export function refreshTypes<T>(db: Database, out: T): T {
  const fix = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(fix);
    if (!n || typeof n !== "object") return n;
    const o = n as Record<string, unknown>;
    if (Array.isArray(o.notes)) return { ...o, notes: o.notes.map(fix) };
    if (Array.isArray(o.tags) && "types" in o) {
      const types = typeNamesAmong(db, o.tags as string[]);
      return { ...o, types: (o.tags as string[]).filter((t) => types.has(t)) };
    }
    return n;
  };
  return fix(out) as T;
}

/** A write that adds a new type one letter from an existing one (0.9.2): kept, with this warning. */
export interface NearTypeWarning {
  code: "near_name";
  kind: "type";
  name: string;
  nearest: string;
  message: string;
}

/**
 * For each type name a write adds that the vault doesn't have yet: the
 * existing type one letter from it ({@link nearName}), if any. Called before
 * the write (afterwards the new name exists). `visible` limits the existing
 * names a tag-scoped caller may be shown.
 */
export function nearTypeWarnings(db: Database, names: string[], visible?: (tag: string) => boolean): NearTypeWarning[] {
  if (names.length === 0) return [];
  const known = new Set((db.prepare("SELECT name FROM tags").all() as { name: string }[]).map((r) => r.name));
  const fresh = [...new Set(names)].filter((n) => !known.has(n));
  if (fresh.length === 0) return [];
  const types = [...typeNames(db)].filter((t) => !visible || visible(t));
  const out: NearTypeWarning[] = [];
  for (const name of fresh) {
    const nearest = nearestName(types, name);
    if (nearest === undefined) continue;
    out.push({
      code: "near_name",
      kind: "type",
      name,
      nearest,
      message: `"${name}" is a new type, one letter from the existing type "${nearest}". Kept as written: if you meant "${nearest}", use it instead (types: {add: ["${nearest}"], remove: ["${name}"]}).`,
    });
  }
  return out;
}

/** Add each warning to the `warnings` of every note in `out` that carries its name. */
export function attachNearTypeWarnings<T>(out: T, warnings: NearTypeWarning[]): T {
  if (warnings.length === 0) return out;
  const fix = (n: unknown): unknown => {
    if (Array.isArray(n)) return n.map(fix);
    if (!n || typeof n !== "object") return n;
    const o = n as Record<string, unknown>;
    if (Array.isArray(o.notes)) return { ...o, notes: o.notes.map(fix) };
    if (!Array.isArray(o.tags)) return n;
    const mine = warnings.filter((w) => (o.tags as string[]).includes(w.name));
    if (mine.length === 0) return n;
    return { ...o, warnings: [...(Array.isArray(o.warnings) ? o.warnings : []), ...mine] };
  };
  return fix(out) as T;
}

/** A type PUT naming a new type, or a new field, one letter from an existing one (0.9.2). */
export interface NearSchemaWarning {
  code: "near_name";
  kind: "type" | "field";
  name: string;
  nearest: string;
  /** kind "field": the types that declare `nearest` (a tag-scoped reply keeps the warning only if it may see one). */
  declared_by?: string[];
  message: string;
}

/**
 * The type PUT's nearest-name warnings, computed before the write: the tag if
 * it is new and one letter from an existing type, and each field it declares
 * that no type declares yet and that is one letter from a field some type
 * does. `visible` (a tag-scoped caller) limits the types, and the types whose
 * fields, it may be shown.
 */
export function nearSchemaWarnings(
  db: Database,
  tag: string,
  fields: Record<string, unknown> | null | undefined,
  visible?: (tag: string) => boolean,
): NearSchemaWarning[] {
  const out: NearSchemaWarning[] = [];
  const rows = db.prepare("SELECT name, fields FROM tags").all() as { name: string; fields: string | null }[];
  if (!rows.some((r) => r.name === tag)) {
    const nearest = nearestName([...typeNames(db)].filter((t) => !visible || visible(t)), tag);
    if (nearest !== undefined) {
      out.push({ code: "near_name", kind: "type", name: tag, nearest, message: `"${tag}" is new, one letter from the existing type "${nearest}". Made as written: if you meant "${nearest}", change that one instead.` });
    }
  }
  if (fields && typeof fields === "object") {
    const declared = new Map<string, string[]>();
    const keysOf = (raw: string | null | undefined): string[] => {
      try {
        const f = raw ? JSON.parse(raw) : null;
        return f && typeof f === "object" && !Array.isArray(f) ? Object.keys(f) : [];
      } catch {
        return []; // a malformed fields row is doctor's business
      }
    };
    for (const r of rows) {
      if (!r.fields || (visible && !visible(r.name)) || r.name === tag) continue;
      for (const k of keysOf(r.fields)) declared.set(k, [...(declared.get(k) ?? []), r.name]);
    }
    const ownKeys = new Set<string>(keysOf(rows.find((r) => r.name === tag)?.fields));
    const incoming = Object.keys(fields);
    for (const name of incoming) {
      if (declared.has(name) || ownKeys.has(name)) continue;
      // The type's own fields first (the commonest slip: adding `statu` beside its `status`), then the fields
      // this same PUT declares, then other types'.
      const own = nearestName([...ownKeys, ...incoming.filter((k) => k !== name)], name);
      if (own !== undefined) {
        out.push({ code: "near_name", kind: "field", name, nearest: own, declared_by: [tag], message: `"${name}" is a new field, one letter from "${own}" on this type. Declared as written: if you meant "${own}", use that name.` });
        continue;
      }
      const nearest = nearestName(declared.keys(), name);
      if (nearest === undefined) continue;
      out.push({ code: "near_name", kind: "field", name, nearest, declared_by: declared.get(nearest), message: `"${name}" is a new field, one letter from "${nearest}", which other types declare. Declared as written: if you meant "${nearest}", use that name.` });
    }
  }
  return out;
}
