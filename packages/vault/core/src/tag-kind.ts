/**
 * Types and tags on Schema 34 (T-643): physically separated into `types` + `record_types`
 * and plain `tags` + `note_tags`. `tags.kind` and `KIND_SQL` are retired (§8.6).
 *
 * One name, one space: a name lives in `types` OR `tags`, never both.
 * Old `parachute-…` names are translated with a deprecation warning through 0.9.x (§5.1).
 * Old plain platform names (`applet`, `component`, `view`, `skill`) are refused with the fix
 * unless the vault has its own type/tag of that name (§5.1).
 */
import { chunkForInClause } from "./sql-in.js";
import type { Database } from "bun:sqlite";
import { nearestName, stripTagHash } from "./tag-hierarchy.js";
import {
  OLD_PLAIN_PLATFORM_NAMES,
  isBuiltinType,
  isLegacyParachuteName,
  isOldPlainPlatformName,
  isReservedParachuteName,
  typeOfLegacy,
} from "./builtin-types.js";

export type TagKind = "type" | "tag";

export interface LegacyNameWarning {
  code: "legacy_platform_name" | "vault_own_plain_name" | "type_in_tags";
  name: string;
  replacement: string;
  message: string;
  /** Optional 0-based batch item index for per-item warnings on array write responses. */
  index?: number;
}

/** Every name in `types` ('type') and `tags` ('tag'). */
export function tagKinds(db: Database): Map<string, TagKind> {
  const out = new Map<string, TagKind>();
  const tagRows = db.prepare("SELECT name FROM tags").all() as { name: string }[];
  for (const r of tagRows) out.set(r.name, "tag");
  const typeRows = db.prepare("SELECT name FROM types").all() as { name: string }[];
  for (const r of typeRows) out.set(r.name, "type");
  return out;
}

/** Which of `names` are types (cheap PK lookup on `types`). */
export function typeNamesAmong(db: Database, names: string[]): Set<string> {
  if (!names.length) return new Set();
  const out = new Set<string>();
  for (const chunk of chunkForInClause(names)) {
    const rows = db
      .prepare(`SELECT name FROM types WHERE name IN (${chunk.map(() => "?").join(", ")})`)
      .all(...chunk) as { name: string }[];
    for (const r of rows) out.add(r.name);
  }
  return out;
}

/** Every type name in `types` (both user and built-in). */
export function typeNames(db: Database): Set<string> {
  const rows = db.prepare("SELECT name FROM types").all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/** User-defined type names (`origin = 'user'`). Used by portable export (built-in definitions are not exported). */
export function recordedTypeNames(db: Database): Set<string> {
  const rows = db.prepare("SELECT name FROM types WHERE origin = 'user'").all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/** Hidden type names (`hidden = 1` in `types`, covering every built-in plus user-hidden types like `guide`/`template`). */
export function hiddenTypeNames(db: Database): Set<string> {
  const rows = db.prepare("SELECT name FROM types WHERE hidden = 1").all() as { name: string }[];
  return new Set(rows.map((r) => r.name));
}

/** Whether some type names `name` as a parent. */
export function isParent(db: Database, name: string): boolean {
  return !!db
    .prepare(
      `SELECT 1 FROM types t, json_each(CASE WHEN json_valid(t.parents) THEN t.parents ELSE '[]' END) p WHERE p.value = ? LIMIT 1`,
    )
    .get(name);
}

/**
 * Dry-run report for `doctor`: plain tags used like a type (`count >= minNotes`),
 * ready for the owner to promote with `manage-types {action: "promote", name}`.
 */
export function typeKindReport(db: Database, minNotes = 20): {
  types: number;
  tags: number;
  look_like_types: { name: string; notes: number }[];
  slash_tags: number;
} {
  const typeCount = (db.prepare("SELECT COUNT(*) AS n FROM types WHERE origin = 'user'").get() as { n: number }).n;
  const allTags = db.prepare("SELECT name FROM tags").all() as { name: string }[];
  const counts = db
    .prepare("SELECT tag_name AS name, COUNT(*) AS n FROM note_tags GROUP BY tag_name")
    .all() as { name: string; n: number }[];
  const look = counts
    .filter((c) => c.n >= minNotes)
    .sort((a, b) => b.n - a.n || a.name.localeCompare(b.name))
    .map((c) => ({ name: c.name, notes: c.n }));
  return {
    types: typeCount,
    tags: allTags.length,
    look_like_types: look,
    slash_tags: allTags.filter((r) => r.name.includes("/")).length,
  };
}

/** A structured, teaching error (mcp-http maps `error_type` to JSON-RPC invalid params; REST to 400/422). */
export function kindError(message: string, field: string, hint: string, errorType = "tag_kind"): Error {
  return Object.assign(new Error(message), { error_type: errorType, field, hint });
}

/**
 * Resolve a single type/tag input name under §5.1 rules:
 * - Old `parachute-*` names are translated to their `parachute/*` built-in with a deprecation warning.
 * - Reserved `parachute*` names that aren't one of the built-ins are refused.
 * - Old plain platform names (`applet`, `component`, `view`, `skill`):
 *   - If the vault has its own type/tag of that name, allowed with an informational note.
 *   - Otherwise refused with the fix (`use "parachute/..."`; to make your own, create it with `manage-types`).
 */
export function resolvePlatformName(
  name: string,
  kinds: Map<string, TagKind>,
  opts: { field?: string; checkOldPlain?: boolean; warnings?: LegacyNameWarning[] } = {},
): string {
  const clean = stripTagHash(name);
  const field = opts.field ?? "types";
  if (isLegacyParachuteName(clean)) {
    const replacement = typeOfLegacy(clean)!;
    opts.warnings?.push({
      code: "legacy_platform_name",
      name: clean,
      replacement,
      message: `"${clean}" is now "${replacement}"; translated for 0.9.x compatibility. Use "${replacement}" from now on.`,
    });
    return replacement;
  }
  if (isReservedParachuteName(clean) && !isBuiltinType(clean)) {
    throw kindError(
      `"${clean}" is in the reserved "parachute" namespace. Only Parachute's built-in types live under "parachute/".`,
      field,
      "use a built-in parachute/* type or a name outside the parachute namespace",
      "reserved_namespace",
    );
  }
  if (opts.checkOldPlain !== false && isOldPlainPlatformName(clean)) {
    const builtin = OLD_PLAIN_PLATFORM_NAMES[clean]!;
    const ownKind = kinds.get(clean);
    if (!ownKind) {
      throw kindError(
        `"${clean}" moved to "${builtin}". Use "${builtin}"; to make your own type called "${clean}", create it with manage-types.`,
        field,
        `use "${builtin}"`,
        "old_platform_name",
      );
    }
    opts.warnings?.push({
      code: "vault_own_plain_name",
      name: clean,
      replacement: builtin,
      message: `"${clean}" is this vault's own ${ownKind}; Parachute's built-in is "${builtin}".`,
    });
  }
  return clean;
}

/**
 * The `types` a write names: each must be a type or a new name (not a plain tag, not a reserved non-builtin,
 * and not an absent old plain platform word). Translates old `parachute-*` names with a warning.
 */
export function validateTypes(
  db: Database,
  names: string[],
  opts: { member?: boolean; warnings?: LegacyNameWarning[] } = {},
): string[] {
  const kinds = tagKinds(db);
  const pending = PENDING.get(db);
  const rawList = [...new Set(names.map(stripTagHash).filter(Boolean))];
  const out: string[] = [];
  for (const raw of rawList) {
    const name = resolvePlatformName(raw, kinds, { field: "types", checkOldPlain: true, warnings: opts.warnings });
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
    if (kinds.get(name) === "tag" && !pending?.has(name)) {
      throw kindError(
        `"${name}" is a plain tag, not a type. Use tags: ["${name}"], or promote it first: manage-types {action: "promote", name: "${name}"}.`,
        "types",
        `manage-types {action: "promote", name: "${name}"}`,
      );
    }
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Ensure each newly-written type name lives in `types` + `record_types` (never in `tags` + `note_tags`).
 * Only creates rows for names that actually have a membership (or already exist), so a refused/ignored write
 * leaves no empty type behind.
 */
export function markTypes(db: Database, names: string[]): void {
  const now = new Date().toISOString();
  const insertType = db.prepare(
    "INSERT OR IGNORE INTO types (name, fields, parents, origin, hidden, created_at, updated_at) VALUES (?, '{}', '[]', 'user', 0, ?, ?)",
  );
  for (const raw of new Set(names)) {
    const name = stripTagHash(raw);
    if (!name) continue;
    // Move any memberships that landed in note_tags into record_types
    const ntRows = db
      .prepare("SELECT note_id FROM note_tags WHERE tag_name = ?")
      .all(name) as { note_id: string }[];
    if (ntRows.length > 0) {
      insertType.run(name, now, now);
      const insRT = db.prepare("INSERT OR IGNORE INTO record_types (note_id, type_name) VALUES (?, ?)");
      for (const r of ntRows) insRT.run(r.note_id, name);
      db.prepare("DELETE FROM note_tags WHERE tag_name = ?").run(name);
      db.prepare("DELETE FROM tags WHERE name = ?").run(name);
    }
  }
}

/** Types writes in flight are making, per database: counted as types by validateTypes until committed. */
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

/** Is a write in flight making `name` a type (its memberships are plain tags until {@link markTypes})? */
export function isHeldType(db: Database, name: string): boolean {
  return PENDING.get(db)?.has(name) === true;
}

/**
 * For a query's `type` filter: a plain tag is refused with the fix; an absent old plain platform name is
 * refused with the fix (§5.1); an old `parachute-*` name is translated with a warning.
 */
export function assertTypes(
  db: Database,
  names: string[],
  opts: { warnings?: LegacyNameWarning[]; visible?: (name: string) => boolean } = {},
): string[] {
  const kinds = tagKinds(db);
  const out: string[] = [];
  for (const raw of names) {
    const clean = stripTagHash(raw);
    if (!clean) continue;
    // Translate legacy parachute-* names even before visibility check
    if (isLegacyParachuteName(clean)) {
      const rep = typeOfLegacy(clean)!;
      opts.warnings?.push({
        code: "legacy_platform_name",
        name: clean,
        replacement: rep,
        message: `"${clean}" is now "${rep}"; translated for 0.9.x compatibility.`,
      });
      out.push(rep);
      continue;
    }
    // Visible check: a tag-scoped caller shouldn't probe hidden tag kinds
    if (opts.visible && !opts.visible(clean)) {
      out.push(clean);
      continue;
    }
    if (isOldPlainPlatformName(clean) && !kinds.has(clean)) {
      const builtin = OLD_PLAIN_PLATFORM_NAMES[clean]!;
      throw kindError(
        `"${clean}" moved to "${builtin}". Filter with type: "${builtin}"; to make your own type called "${clean}", create it with manage-types.`,
        "type",
        `type: "${builtin}"`,
        "old_platform_name",
      );
    }
    if (kinds.get(clean) === "tag") {
      throw kindError(`"${clean}" is a plain tag, not a type: filter with tag: "${clean}".`, "type", `tag: "${clean}"`);
    }
    out.push(clean);
  }
  return out;
}

/** Parse a `type` or `exclude_type` query parameter (string, comma-separated string, or string[]). */
export function parseTypeListParam(raw: unknown): string[] {
  if (raw === undefined || raw === null) return [];
  const items = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const item of items) {
    for (const part of String(item).split(",")) {
      const clean = stripTagHash(part);
      if (clean && !out.includes(clean)) out.push(clean);
    }
  }
  return out;
}

/**
 * Normalize `query-records` / REST `type` and `exclude_type` filters.
 * Keeps `types` and `exclude_types` as first-class filters (matching `record_types` directly, with `?type=a,b`
 * matching ANY of the listed types and `exclude_type=...` excluding records carrying those types or their prefixes).
 */
export function foldTypeFilter(
  db: Database,
  params: Record<string, unknown>,
  visible?: (name: string) => boolean,
): Record<string, unknown> {
  const hasType = params.type !== undefined;
  const hasExcludeType = params.exclude_type !== undefined;
  if (!hasType && !hasExcludeType) return params;

  const warnings: LegacyNameWarning[] = [];
  let next: Record<string, unknown> = { ...params };

  if (hasType) {
    const rawTypes = parseTypeListParam(params.type);
    const resolvedTypes = assertTypes(db, rawTypes, { warnings, visible });
    if (params.expand !== undefined && params.expand !== "subtypes") {
      throw kindError("type always includes subtypes; drop expand, or use tag.", "expand", "drop expand");
    }
    const { type: _type, ...rest } = next;
    next = { ...rest, _types: resolvedTypes };
  }

  if (hasExcludeType) {
    const rawEx = parseTypeListParam(params.exclude_type);
    const resolvedEx = rawEx.map((n) => (isLegacyParachuteName(n) ? typeOfLegacy(n)! : n));
    const { exclude_type: _ex, ...rest } = next;
    next = { ...rest, _excludeTypes: resolvedEx };
  }

  if (warnings.length > 0) {
    next._legacyWarnings = [...(Array.isArray(next._legacyWarnings) ? next._legacyWarnings : []), ...warnings];
  }
  return next;
}

/**
 * A write's `types`, ready for it: validated (plain tags & absent old plain names refused; `parachute-*` translated)
 * and carried both in `_types` and merged into `tags` for note-door scope checks.
 */
export function prepareTypes(
  db: Database,
  item: Record<string, unknown>,
  mode: "create" | "update",
  opts: { named?: boolean; member?: boolean; warnings?: LegacyNameWarning[] } = {},
): { item: Record<string, unknown>; types: string[] } {
  if (!item || item.types === undefined) return { item, types: [] };
  assertNoBatchLevelTypes(item);
  if (mode === "update" && !opts.named && !item.id) return { item: mergeTypesIntoTags(item, mode), types: [] };
  const added = typesAdded(item, mode);
  const translated = validateTypes(db, added, { member: opts.member, warnings: opts.warnings });
  // Rewrite any translated parachute-* names in item.types before merging
  const rewritten = rewriteItemTypes(item, mode, opts.warnings);
  return { item: mergeTypesIntoTags(rewritten, mode), types: translated };
}

function rewriteItemTypes(
  item: Record<string, unknown>,
  mode: "create" | "update",
  warnings?: LegacyNameWarning[],
): Record<string, unknown> {
  const mapOne = (raw: string): string => {
    const clean = stripTagHash(raw);
    if (isLegacyParachuteName(clean)) return typeOfLegacy(clean)!;
    return clean;
  };
  const t = item.types;
  if (Array.isArray(t)) return { ...item, types: t.map((x) => (typeof x === "string" ? mapOne(x) : x)) };
  if (typeof t === "string") return { ...item, types: mapOne(t) };
  if (t && typeof t === "object") {
    const obj = t as { add?: unknown; remove?: unknown };
    const mapList = (v: unknown) =>
      Array.isArray(v) ? v.map((x) => (typeof x === "string" ? mapOne(x) : x)) : typeof v === "string" ? mapOne(v) : v;
    const nextT: Record<string, unknown> = { ...obj };
    if (obj.add !== undefined) nextT.add = mapList(obj.add);
    if (obj.remove !== undefined) {
      // Translate legacy parachute-* on remove too
      const rem = asList(obj.remove, "{add: [names], remove: [names]}");
      nextT.remove = rem.map((r) => {
        if (isLegacyParachuteName(r)) {
          const rep = typeOfLegacy(r)!;
          warnings?.push({
            code: "legacy_platform_name",
            name: r,
            replacement: rep,
            message: `"${r}" is now "${rep}"; translated for 0.9.x compatibility.`,
          });
          return rep;
        }
        return r;
      });
    }
    return { ...item, types: nextT };
  }
  return item;
}

/** prepareTypes over a call: its own types, or each batch item's. */
export function prepareCallTypes(
  db: Database,
  params: Record<string, unknown>,
  mode: "create" | "update",
  opts: { named?: boolean; member?: boolean; warnings?: LegacyNameWarning[] } = {},
): { params: Record<string, unknown>; types: string[] } {
  const top = prepareTypes(db, params, mode, opts);
  if (!Array.isArray(top.item.notes)) return { params: top.item, types: top.types };
  const types = [...top.types];
  const notes = (top.item.notes as Record<string, unknown>[]).map((n) => {
    const r = prepareTypes(db, n, mode, { member: opts.member, warnings: opts.warnings });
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
  if (mode === "create") return asList(t, 'a list of names, e.g. types: ["task"]');
  if (Array.isArray(t) || typeof t === "string") return asList(t);
  if (!t || typeof t !== "object") throw typesShapeError("a list of names or {add, remove}");
  return asList(t.add, "{add: [names], remove: [names]}");
}

/**
 * Move `types` into `tags` for scope checks and note-door plumbing while preserving the list of added types.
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
 * Names in a write's `tags`, under §5.1, before anything else reads them: an old `parachute-…` name is translated to
 * its built-in type (with a warning); any other `parachute…` name is refused; an old plain platform word (`applet`,
 * `component`, `view`, `skill`) the vault has no name of its own for is refused with the fix. Removals are only
 * translated. Batch items too. Returns the params with translated names.
 */
export function translateTagNames(
  db: Database,
  params: Record<string, unknown>,
  mode: "create" | "update",
  warnings: LegacyNameWarning[],
): Record<string, unknown> {
  let kinds: Map<string, TagKind> | null = null;
  const one = (raw: unknown, adding: boolean): unknown => {
    if (typeof raw !== "string") return raw;
    const name = stripTagHash(raw);
    if (!name) return raw;
    if (isLegacyParachuteName(name)) {
      const rep = typeOfLegacy(name)!;
      warnings.push({
        code: "legacy_platform_name",
        name,
        replacement: rep,
        message: `"${name}" is now "${rep}"; translated for 0.9.x compatibility. Use "${rep}" from now on.`,
      });
      return rep;
    }
    if (!adding) return raw;
    if (isReservedParachuteName(name) && !isBuiltinType(name)) {
      throw kindError(
        `"${name}" is in the reserved "parachute" namespace. Only Parachute's built-in types live under "parachute/".`,
        "tags",
        "use a name outside the parachute namespace",
        "reserved_namespace",
      );
    }
    if (isOldPlainPlatformName(name) && !(kinds ??= tagKinds(db)).has(name)) {
      const builtin = OLD_PLAIN_PLATFORM_NAMES[name]!;
      throw kindError(
        `"${name}" moved to "${builtin}". Use types: ["${builtin}"]; to make your own tag or type called "${name}", create it with manage-types.`,
        "tags",
        `types: ["${builtin}"]`,
        "old_platform_name",
      );
    }
    return raw;
  };
  const list = (v: unknown, adding: boolean): unknown =>
    Array.isArray(v) ? v.map((x) => one(x, adding)) : typeof v === "string" ? one(v, adding) : v;
  const item = (it: unknown): unknown => {
    if (!it || typeof it !== "object" || Array.isArray(it)) return it;
    const rec = it as Record<string, unknown>;
    const t = rec.tags;
    if (t === undefined) return it;
    if (Array.isArray(t) || typeof t === "string") return { ...rec, tags: list(t, true) };
    if (t && typeof t === "object" && mode === "update") {
      const o = t as { add?: unknown; remove?: unknown };
      return {
        ...rec,
        tags: { ...o, ...(o.add !== undefined ? { add: list(o.add, true) } : {}), ...(o.remove !== undefined ? { remove: list(o.remove, false) } : {}) },
      };
    }
    return it;
  };
  const top = item(params) as Record<string, unknown>;
  return Array.isArray(top.notes) ? { ...top, notes: (top.notes as unknown[]).map(item) } : top;
}

/** Warnings from translateTagNames / prepareTypes / resolveTypesInTags, added to a write's reply (`warnings`). */
export function attachNameWarnings<T>(out: T, warnings: LegacyNameWarning[]): T {
  if (!warnings.length || !out || typeof out !== "object") return out;
  const append = (o: Record<string, unknown>, list: LegacyNameWarning[]): Record<string, unknown> => {
    if (!list.length) return o;
    const prior = Array.isArray(o.warnings) ? (o.warnings as unknown[]) : [];
    const seen = new Set<string>(
      prior
        .map((w) =>
          w && typeof w === "object" && typeof (w as { message?: unknown }).message === "string"
            ? (w as { message: string }).message
            : "",
        )
        .filter(Boolean),
    );
    const add = list
      .filter((w) => (seen.has(w.message) ? false : (seen.add(w.message), true)))
      .map((w) => ({ code: w.code, message: w.message }));
    return add.length ? { ...o, warnings: [...prior, ...add] } : o;
  };
  if (Array.isArray(out)) {
    return out.map((el, i) => {
      if (!el || typeof el !== "object" || Array.isArray(el)) return el;
      // A batch answered as an array carries each item's own warnings (those with its index); others stay off, as before.
      return append(el as Record<string, unknown>, warnings.filter((w) => w.index === i));
    }) as T;
  }
  return append(out as Record<string, unknown>, warnings) as T;
}

export interface ResolvedTypesInTags {
  params: Record<string, unknown>;
  warnings: LegacyNameWarning[];
}

/**
 * The record door's `tags` hold plain labels (§2.2, §5.1):
 * - Reserved / system names (`parachute/*` built-ins, legacy `parachute-*`, reserved `parachute*`,
 *   and absent old plain platform words) are hard-refused with the fix.
 * - Existing user types (and new types introduced by a sibling item in the same batch) passed in `tags`
 *   are auto-filed into `types` with a soft `type_in_tags` warning so callers learn the right field
 *   without failing writes as plain tags graduate into types.
 * - Visibility guard (`visible`): names a tag-scoped caller cannot see are never inspected, auto-filed,
 *   or warned on — they pass through untouched to tag-scope enforcement with zero existence leak.
 */
export function resolveTypesInTags(
  db: Database,
  params: Record<string, unknown>,
  mode: "create" | "update",
  visible?: (name: string) => boolean,
): ResolvedTypesInTags {
  const isBatch = Array.isArray(params?.notes);
  const items = isBatch ? (params.notes as unknown[]) : [];
  const named: [name: string, op: string, at: number][] = [];
  [params, ...items].forEach((item, i) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return;
    const tags = (item as Record<string, unknown>).tags;
    const lists: [string, unknown][] =
      Array.isArray(tags) || typeof tags === "string"
        ? [[mode === "create" ? "" : "add", tags]]
        : tags && typeof tags === "object"
          ? [
              ["add", (tags as { add?: unknown }).add],
              ["remove", (tags as { remove?: unknown }).remove],
            ]
          : [];
    for (const [op, list] of lists) {
      for (const raw of Array.isArray(list) ? list : [list]) {
        const name = typeof raw === "string" ? stripTagHash(raw) : "";
        if (name && (!visible || visible(name))) named.push([name, op, i - 1]);
      }
    }
  });
  if (!named.length) return { params, warnings: [] };

  // Refuse reserved `parachute*` names and built-in/legacy/old-plain platform names in `tags`.
  let ownKinds: Map<string, TagKind> | null = null;
  for (const [name, op] of named) {
    if (op !== "remove" && isOldPlainPlatformName(name) && !(ownKinds ??= tagKinds(db)).has(name)) {
      const builtin = OLD_PLAIN_PLATFORM_NAMES[name]!;
      throw kindError(
        `"${name}" moved to "${builtin}". Use types: ["${builtin}"]; to make your own tag or type called "${name}", create it with manage-types.`,
        "tags",
        `types: ["${builtin}"]`,
        "old_platform_name",
      );
    }
    if (isLegacyParachuteName(name)) {
      const rep = typeOfLegacy(name)!;
      const fix = op ? `types: {${op}: ["${rep}"]}` : `types: ["${rep}"]`;
      throw kindError(
        `"${name}" is now built-in type "${rep}", and tags holds plain labels only: pass it as ${fix}.`,
        "tags",
        fix,
      );
    }
    if (isBuiltinType(name)) {
      const fix = op ? `types: {${op}: ["${name}"]}` : `types: ["${name}"]`;
      throw kindError(
        `"${name}" is a built-in type, and tags holds plain labels only: pass it as ${fix}.`,
        "tags",
        fix,
      );
    }
    if (isReservedParachuteName(name)) {
      throw kindError(
        `"${name}" is in the reserved "parachute" namespace and cannot be used as a tag.`,
        "tags",
        "use a tag outside the parachute namespace",
        "reserved_namespace",
      );
    }
  }

  const types = typeNamesAmong(db, [...new Set(named.map(([n]) => n))]);
  const typesOf = (item: unknown): string[] => {
    const t = item && typeof item === "object" && !Array.isArray(item) ? (item as Record<string, unknown>).types : undefined;
    const list =
      Array.isArray(t) || typeof t === "string" ? t : t && typeof t === "object" ? (t as { add?: unknown }).add : undefined;
    return (Array.isArray(list) ? list : [list])
      .filter((n): n is string => typeof n === "string")
      .map(stripTagHash)
      .filter(Boolean);
  };
  let kinds: Map<string, TagKind> | null = null;
  const madeByAnother = (n: string, at: number) =>
    at >= 0 && items.some((x, j) => j !== at && typesOf(x).includes(n)) && (kinds ??= tagKinds(db)).get(n) !== "tag";
  const isUserTypeAt = (n: string, at: number) => types.has(n) || madeByAnother(n, at);
  if (!named.some(([n, , at]) => isUserTypeAt(n, at))) return { params, warnings: [] };
  // `tags` beside a batch's `notes` belongs to no record, and `types` can't go there: a type's name is refused.
  const besideNotes = isBatch ? named.find(([n, , at]) => at < 0 && types.has(n)) : undefined;
  if (besideNotes) {
    const [name] = besideNotes;
    throw kindError(
      `"${name}" is a type, and tags beside a batch's records belongs to no record: pass it inside each record as types: ["${name}"].`,
      "tags",
      "records: [{…, types: [...]}]",
    );
  }

  const warnings: LegacyNameWarning[] = [];
  const mergeNames = (existing: unknown, extra: string[]): unknown => {
    if (!extra.length) return existing;
    if (existing === undefined || existing === null) return [...extra];
    if (typeof existing === "string") {
      const base = stripTagHash(existing);
      const out: string[] = [existing];
      for (const n of extra) {
        if (n !== base && !out.some((x) => stripTagHash(x) === n)) out.push(n);
      }
      return out;
    }
    if (Array.isArray(existing)) {
      const seen = new Set(existing.filter((x): x is string => typeof x === "string").map(stripTagHash));
      const out = [...existing];
      for (const n of extra) {
        if (!seen.has(n)) {
          seen.add(n);
          out.push(n);
        }
      }
      return out;
    }
    return existing;
  };

  const transformItem = (rawItem: unknown, at: number): unknown => {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) return rawItem;
    const rec = rawItem as Record<string, unknown>;
    const tags = rec.tags;
    if (tags === undefined || tags === null) return rawItem;

    const shouldMove = (raw: unknown): string | null => {
      if (typeof raw !== "string") return null;
      const name = stripTagHash(raw);
      if (!name || (visible && !visible(name))) return null;
      return isUserTypeAt(name, at) ? name : null;
    };

    const partitionArray = (v: unknown): { kept: unknown; moved: string[] } => {
      if (!Array.isArray(v)) return { kept: v, moved: [] };
      const kept: unknown[] = [];
      const moved: string[] = [];
      for (const el of v) {
        const m = shouldMove(el);
        if (m) {
          if (!moved.includes(m)) moved.push(m);
        } else {
          kept.push(el);
        }
      }
      return { kept, moved };
    };

    let nextTags: unknown = tags;
    let movedAdd: string[] = [];
    let movedRemove: string[] = [];
    if (Array.isArray(tags)) {
      const part = partitionArray(tags);
      const kept = part.kept as unknown[];
      // On an update the note door takes `types` only beside `tags: {add, remove}` (a list there is refused), so the
      // names left behind go to tags.add, as update-record applies a list anyway.
      nextTags = mode === "create" ? kept : kept.length ? { add: kept } : undefined;
      movedAdd = part.moved;
    } else if (mode === "update" && typeof tags === "object") {
      const obj = tags as Record<string, unknown>;
      const addPart = partitionArray(obj.add);
      const remPart = partitionArray(obj.remove);
      movedAdd = addPart.moved;
      movedRemove = remPart.moved;
      if (movedAdd.length || movedRemove.length) {
        nextTags = {
          ...obj,
          ...(obj.add !== undefined ? { add: addPart.kept } : {}),
          ...(obj.remove !== undefined ? { remove: remPart.kept } : {}),
        };
      }
    }
    if (!movedAdd.length && !movedRemove.length) return rawItem;

    let nextTypes: unknown;
    const existingTypes = rec.types;
    if (mode === "create") {
      if (existingTypes !== undefined && existingTypes !== null && !Array.isArray(existingTypes) && typeof existingTypes !== "string") {
        // Leave invalid `types` shape untouched so downstream shape validation refuses it cleanly.
        return rawItem;
      }
      nextTypes = mergeNames(existingTypes, movedAdd);
    } else {
      if (existingTypes === undefined || existingTypes === null) {
        nextTypes = {
          ...(movedAdd.length ? { add: movedAdd } : {}),
          ...(movedRemove.length ? { remove: movedRemove } : {}),
        };
      } else if (Array.isArray(existingTypes) || typeof existingTypes === "string") {
        nextTypes = movedRemove.length
          ? { add: mergeNames(existingTypes, movedAdd), remove: movedRemove }
          : mergeNames(existingTypes, movedAdd);
      } else if (typeof existingTypes === "object") {
        const tObj = existingTypes as Record<string, unknown>;
        nextTypes = {
          ...tObj,
          ...(movedAdd.length ? { add: mergeNames(tObj.add, movedAdd) } : {}),
          ...(movedRemove.length ? { remove: mergeNames(tObj.remove, movedRemove) } : {}),
        };
      } else {
        return rawItem;
      }
    }

    for (const name of movedAdd) {
      const fix = mode === "create" ? `types: ["${name}"]` : `types: {add: ["${name}"]}`;
      warnings.push({
        code: "type_in_tags",
        name,
        replacement: name,
        message: `"${name}" is a type, not a plain tag — filed under ${fix}. Pass it in types directly next time.`,
        ...(at >= 0 ? { index: at } : {}),
      });
    }
    for (const name of movedRemove) {
      const fix = `types: {remove: ["${name}"]}`;
      warnings.push({
        code: "type_in_tags",
        name,
        replacement: name,
        message: `"${name}" is a type, not a plain tag — filed under ${fix}. Pass it in types directly next time.`,
        ...(at >= 0 ? { index: at } : {}),
      });
    }

    const { tags: _old, ...rest } = rec;
    return { ...rest, ...(nextTags !== undefined ? { tags: nextTags } : {}), types: nextTypes };
  };

  if (isBatch) {
    const nextNotes = items.map((item, idx) => transformItem(item, idx));
    return { params: { ...params, notes: nextNotes }, warnings };
  }
  return { params: transformItem(params, -1) as Record<string, unknown>, warnings };
}

/** `types` belongs to each note of a batch, never beside `notes`: refused before anything is checked or made. */
function assertNoBatchLevelTypes(item: Record<string, unknown>): void {
  if (Array.isArray(item.notes)) {
    throw kindError(
      "types goes inside each note of a batch, not beside notes: notes: [{…, types: [...]}].",
      "types",
      "notes: [{…, types: [...]}]",
    );
  }
}

/** After markTypes: refresh `types` on notes returned by a write. */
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

export function nearTypeWarnings(db: Database, names: string[], visible?: (tag: string) => boolean): NearTypeWarning[] {
  if (names.length === 0) return [];
  const known = new Set([
    ...(db.prepare("SELECT name FROM types").all() as { name: string }[]).map((r) => r.name),
    ...(db.prepare("SELECT name FROM tags").all() as { name: string }[]).map((r) => r.name),
  ]);
  const fresh = [...new Set(names)].filter((n) => !known.has(n));
  if (fresh.length === 0) return [];
  const types = [...typeNames(db)].filter((t) => !isBuiltinType(t) && (!visible || visible(t)));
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
    const names = [...(Array.isArray(o.types) ? (o.types as string[]) : []), ...(Array.isArray(o.tags) ? (o.tags as string[]) : [])];
    if (names.length === 0) return n;
    const mine = warnings.filter((w) => names.includes(w.name));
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
  declared_by?: string[];
  message: string;
}

export function nearSchemaWarnings(
  db: Database,
  tag: string,
  fields: Record<string, unknown> | null | undefined,
  visible?: (tag: string) => boolean,
): NearSchemaWarning[] {
  const out: NearSchemaWarning[] = [];
  const rows = db.prepare("SELECT name, fields, origin FROM types").all() as {
    name: string;
    fields: string | null;
    origin: string;
  }[];
  if (!rows.some((r) => r.name === tag)) {
    const nearest = nearestName(
      rows.filter((r) => r.origin === "user" && (!visible || visible(r.name))).map((r) => r.name),
      tag,
    );
    if (nearest !== undefined) {
      out.push({
        code: "near_name",
        kind: "type",
        name: tag,
        nearest,
        message: `"${tag}" is new, one letter from the existing type "${nearest}". Made as written: if you meant "${nearest}", change that one instead.`,
      });
    }
  }
  if (fields && typeof fields === "object") {
    const declared = new Map<string, string[]>();
    const keysOf = (raw: string | null | undefined): string[] => {
      try {
        const f = raw ? JSON.parse(raw) : null;
        return f && typeof f === "object" && !Array.isArray(f) ? Object.keys(f) : [];
      } catch {
        return [];
      }
    };
    for (const r of rows) {
      // Built-in declared fields are local to their type (§2.5) and excluded from vault-wide field hints
      if (r.origin === "builtin" || !r.fields || (visible && !visible(r.name)) || r.name === tag) continue;
      for (const k of keysOf(r.fields)) declared.set(k, [...(declared.get(k) ?? []), r.name]);
    }
    const ownKeys = new Set<string>(keysOf(rows.find((r) => r.name === tag)?.fields));
    const incoming = Object.keys(fields);
    for (const name of incoming) {
      if (declared.has(name) || ownKeys.has(name)) continue;
      const own = nearestName([...ownKeys, ...incoming.filter((k) => k !== name)], name);
      if (own !== undefined) {
        out.push({
          code: "near_name",
          kind: "field",
          name,
          nearest: own,
          declared_by: [tag],
          message: `"${name}" is a new field, one letter from "${own}" on this type. Declared as written: if you meant "${own}", use that name.`,
        });
        continue;
      }
      const nearest = nearestName(declared.keys(), name);
      if (nearest === undefined) continue;
      out.push({
        code: "near_name",
        kind: "field",
        name,
        nearest,
        declared_by: declared.get(nearest),
        message: `"${name}" is a new field, one letter from "${nearest}", which other types declare. Declared as written: if you meant "${nearest}", use that name.`,
      });
    }
  }
  return out;
}
