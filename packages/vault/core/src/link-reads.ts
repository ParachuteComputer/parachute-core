/**
 * A record's links as a reply carries them (T-655 Phase 2, D11/D12). `include_links` has two forms:
 *
 * - `true`: on one record, its links grouped by what they mean, each way:
 *   `{out: [group], in: [group], also?, more?}`, a group being `{relationship, via, count, more?, items}`. A group
 *   counts up to 100 links (`more: true` past that) and shows 5 (`items`); a record shows at most 12 groups each way,
 *   and `also` says how many groups and links the rest hold. The read stops at 2,000 index rows (`more: true` on the
 *   whole). On a list page, `true` gives each record up to 5 links each way, without counts.
 * - `{direction, relationship?, via?, limit?, offset?, context?}`: one page of one slice, `{items, next_offset?, more?}`;
 *   `context: true` adds the line of text a body link sits in. `limit: 0` gives the counts only.
 *
 * Only links that point somewhere are here: bound links between records, and links out (`href`). A link still waiting
 * (missing, ambiguous) is read through `include_broken_links` / `include_ambiguous_links`. The row's own bookkeeping
 * (scope, state, was_id, bound_at) is never in a reply (D5).
 *
 * Every read is in the reader's view: `visible` (a narrow key's records) hides a link whose far end it can't see, and
 * `typeSeen` its types; counts are of what the reader can see. Reads walk the indexes (the primary key outward,
 * `links_in` inward) in their order and stop early, so a record with a million backlinks costs 2,000 rows.
 */
import type { Database } from "bun:sqlite";
import { chunkForInClause } from "./sql-in.js";
import { getNoteTypesForNotes } from "./notes.js";

export const GROUP_COUNT_CAP = 100;
export const GROUP_ITEMS = 5;
export const MAX_GROUPS = 12;
export const READ_CAP = 2000;
export const LIST_ITEMS = 5;
export const SLICE_LIMIT_DEFAULT = 20;
export const SLICE_LIMIT_MAX = 100;

export interface LinkItem {
  /** The record at the far end (absent on a link out). */
  id?: string;
  path?: string | null;
  types?: string[];
  /** A link out of the vault: its URI as written, and its text. */
  href?: string;
  label?: string;
  /** The link's own facts. */
  metadata?: Record<string, unknown>;
  /** On a list page or a slice: what the link means and where it was written. */
  relationship?: string;
  via?: "body" | "field" | "direct";
  /** With `context: true`: the line of the source's text a body link sits in. */
  context?: string;
}

export interface LinkGroup {
  relationship: string;
  via: "body" | "field" | "direct";
  count: number;
  more?: true;
  items: LinkItem[];
}

export interface GroupedLinks {
  out: LinkGroup[];
  in: LinkGroup[];
  /** The groups past the first 12, each way: how many, and how many links they hold. */
  also?: { out?: { groups: number; links: number }; in?: { groups: number; links: number } };
  /** The read stopped at 2,000 index rows: there are more links than these counts. */
  more?: true;
}

export interface LinkSliceSpec {
  direction?: "out" | "in";
  relationship?: string;
  via?: "body" | "field" | "direct";
  limit?: number;
  offset?: number;
  context?: boolean;
}

export interface LinkSlice {
  direction: "out" | "in";
  relationship?: string;
  via?: string;
  items: LinkItem[];
  next_offset?: number;
  /** The walk stopped at its row budget before the page filled: there may be more than `items` and `next_offset` say. */
  more?: true;
}

export interface LinkCounts {
  out: { relationship: string; via: string; count: number }[];
  in: { relationship: string; via: string; count: number }[];
  more?: true;
}

export interface LinkReadView {
  visible?: (noteId: string) => boolean;
  typeSeen?: (type: string) => boolean;
}

interface Edge {
  via: "body" | "field" | "direct";
  relationship: string;
  /** The far end's id; null on a link out. */
  other: string | null;
  /** The source record (for a body link's context). */
  source: string;
  written: string;
  external: boolean;
  metadata: string | null;
}

const OUT_SQL =
  "SELECT via, relationship, target_id AS other, source_id AS source, written, state, metadata FROM links WHERE source_id = ? AND (target_id IS NOT NULL OR state = 'external') LIMIT ?";
const IN_SQL =
  "SELECT via, relationship, source_id AS other, source_id AS source, written, state, metadata FROM links WHERE target_id = ? LIMIT ?";

/**
 * Read up to `cap` edges one way, in index order, with the reader's view applied and aliased words (a path and a
 * title for one record, under one relationship and via) counted once. `read` says how many index rows it took.
 */
function readEdges(db: Database, noteId: string, dir: "out" | "in", cap: number, view: LinkReadView): { edges: Edge[]; read: number; stopped: boolean } {
  if (cap <= 0) return { edges: [], read: 0, stopped: true };
  const rows = db.prepare(dir === "out" ? OUT_SQL : IN_SQL).all(noteId, cap + 1) as {
    via: Edge["via"]; relationship: string; other: string | null; source: string; written: string; state: string; metadata: string | null;
  }[];
  const stopped = rows.length > cap;
  const taken = stopped ? rows.slice(0, cap) : rows;
  const seen = new Set<string>();
  const edges: Edge[] = [];
  for (const r of taken) {
    const external = r.state === "external";
    if (!external && view.visible && r.other && !view.visible(r.other)) continue;
    const key = `${r.relationship}\u0000${r.via}\u0000${external ? `>${r.written}` : r.other}`;
    if (seen.has(key)) continue;
    seen.add(key);
    edges.push({ via: r.via, relationship: r.relationship, other: external ? null : r.other, source: r.source, written: r.written, external, metadata: r.metadata });
  }
  return { edges, read: taken.length, stopped };
}

/**
 * Walk one way in index order, in growing chunks, until `want` edges in the reader's view (aliased words counted once)
 * are found, the rows run out, or `budget` rows have been read. `filters` narrow the walk (relationship, via).
 * `exhausted` says every row was seen.
 */
function walkEdges(
  db: Database,
  noteId: string,
  dir: "out" | "in",
  want: number,
  budget: number,
  view: LinkReadView,
  filters: { sql: string; params: string[] } = { sql: "", params: [] },
): { edges: Edge[]; exhausted: boolean } {
  const base = dir === "out" ? OUT_SQL : IN_SQL;
  const sql = base.replace(" LIMIT ?", `${filters.sql} LIMIT ? OFFSET ?`);
  const stmt = db.prepare(sql);
  const seen = new Set<string>();
  const edges: Edge[] = [];
  let read = 0;
  let chunk = Math.min(want + 1, budget);
  while (chunk > 0) {
    const rows = stmt.all(noteId, ...filters.params, chunk, read) as {
      via: Edge["via"]; relationship: string; other: string | null; source: string; written: string; state: string; metadata: string | null;
    }[];
    read += rows.length;
    for (const r of rows) {
      const external = r.state === "external";
      if (!external && view.visible && r.other && !view.visible(r.other)) continue;
      const key = `${r.relationship}\u0000${r.via}\u0000${external ? `>${r.written}` : r.other}`;
      if (seen.has(key)) continue;
      seen.add(key);
      edges.push({ via: r.via, relationship: r.relationship, other: external ? null : r.other, source: r.source, written: r.written, external, metadata: r.metadata });
      if (edges.length >= want) return { edges, exhausted: false };
    }
    if (rows.length < chunk) return { edges, exhausted: true };
    chunk = Math.min(chunk * 2, budget - read);
  }
  // The budget is spent: is there a row past it?
  return { edges, exhausted: stmt.all(noteId, ...filters.params, 1, read).length === 0 };
}

function parseMeta(raw: string | null): Record<string, unknown> | undefined {
  if (!raw || raw === "{}") return undefined;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length > 0 ? v : undefined;
  } catch {
    return undefined;
  }
}

/** Paths and types of the far ends, batched. */
function farEnds(db: Database, ids: string[], view: LinkReadView): Map<string, { path: string | null; types: string[] }> {
  const out = new Map<string, { path: string | null; types: string[] }>();
  const unique = [...new Set(ids)];
  if (unique.length === 0) return out;
  for (const chunk of chunkForInClause(unique)) {
    const rows = db.prepare(`SELECT id, path FROM notes WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { id: string; path: string | null }[];
    for (const r of rows) out.set(r.id, { path: r.path, types: [] });
  }
  const types = getNoteTypesForNotes(db, unique);
  for (const [id, t] of types) {
    const end = out.get(id);
    if (end) end.types = view.typeSeen ? t.filter((x) => view.typeSeen!(x)) : t;
  }
  return out;
}

function toItem(e: Edge, ends: Map<string, { path: string | null; types: string[] }>, withKind: boolean): LinkItem {
  const item: LinkItem = {};
  if (e.external) {
    item.href = e.written;
    const meta = parseMeta(e.metadata);
    if (meta && typeof meta.label === "string") {
      item.label = meta.label;
      delete meta.label;
    }
    if (meta && Object.keys(meta).length > 0) item.metadata = meta;
  } else {
    item.id = e.other!;
    const end = ends.get(e.other!);
    item.path = end?.path ?? null;
    if (end && end.types.length > 0) item.types = end.types;
    const meta = parseMeta(e.metadata);
    if (meta) item.metadata = meta;
  }
  if (withKind) {
    item.relationship = e.relationship;
    item.via = e.via;
  }
  return item;
}

/** D11: one record's links, grouped (`include_links: true` on one record). */
export function groupedLinks(db: Database, noteId: string, view: LinkReadView = {}): GroupedLinks {
  const out = readEdges(db, noteId, "out", READ_CAP, view);
  const inn = readEdges(db, noteId, "in", READ_CAP - out.read, view);
  const result: GroupedLinks = { out: [], in: [] };
  const groupsOf = (edges: Edge[]) => {
    const groups = new Map<string, Edge[]>();
    for (const e of edges) {
      const k = `${e.relationship}\u0000${e.via}`;
      const g = groups.get(k);
      if (g) g.push(e);
      else groups.set(k, [e]);
    }
    // The biggest groups first; ties by name, so a reply reads the same each time.
    return [...groups.values()].sort((a, b) => b.length - a.length || a[0]!.relationship.localeCompare(b[0]!.relationship) || a[0]!.via.localeCompare(b[0]!.via));
  };
  const outGroups = groupsOf(out.edges);
  const inGroups = groupsOf(inn.edges);
  const shown = [...outGroups.slice(0, MAX_GROUPS), ...inGroups.slice(0, MAX_GROUPS)];
  const ends = farEnds(db, shown.flatMap((g) => g.slice(0, GROUP_ITEMS).filter((e) => e.other).map((e) => e.other!)), view);
  const build = (gs: Edge[][]): LinkGroup[] =>
    gs.slice(0, MAX_GROUPS).map((g) => ({
      relationship: g[0]!.relationship,
      via: g[0]!.via,
      count: Math.min(g.length, GROUP_COUNT_CAP),
      ...(g.length > GROUP_COUNT_CAP ? { more: true as const } : {}),
      items: g.slice(0, GROUP_ITEMS).map((e) => toItem(e, ends, false)),
    }));
  result.out = build(outGroups);
  result.in = build(inGroups);
  const rest = (gs: Edge[][]) => (gs.length > MAX_GROUPS ? { groups: gs.length - MAX_GROUPS, links: gs.slice(MAX_GROUPS).reduce((n, g) => n + g.length, 0) } : undefined);
  const alsoOut = rest(outGroups);
  const alsoIn = rest(inGroups);
  if (alsoOut || alsoIn) result.also = { ...(alsoOut ? { out: alsoOut } : {}), ...(alsoIn ? { in: alsoIn } : {}) };
  if (out.stopped || inn.stopped) result.more = true;
  return result;
}

/** D12: a list page's links: up to 5 each way per record, no counts (`include_links: true` on a list). */
export function listPageLinks(db: Database, noteIds: string[], view: LinkReadView = {}): Map<string, { out: LinkItem[]; in: LinkItem[] }> {
  const per = new Map<string, { out: Edge[]; in: Edge[] }>();
  // Walk until 5 are found. Aliased words (two rows, one link) cost a row more each; a narrow reader may lose many
  // rows to its view, so its walk stops sooner: still a bounded index walk per record.
  const budget = view.visible ? LIST_ITEMS * 8 : READ_CAP;
  for (const id of new Set(noteIds)) {
    per.set(id, {
      out: walkEdges(db, id, "out", LIST_ITEMS, budget, view).edges,
      in: walkEdges(db, id, "in", LIST_ITEMS, budget, view).edges,
    });
  }
  const ends = farEnds(db, [...per.values()].flatMap((p) => [...p.out, ...p.in]).filter((e) => e.other).map((e) => e.other!), view);
  const result = new Map<string, { out: LinkItem[]; in: LinkItem[] }>();
  for (const [id, p] of per) result.set(id, { out: p.out.map((e) => toItem(e, ends, true)), in: p.in.map((e) => toItem(e, ends, true)) });
  return result;
}

/** D12: the counts only (`include_links: {limit: 0}`): every group each way, from up to 2,000 index rows. */
export function linkCounts(db: Database, noteId: string, view: LinkReadView = {}, spec: LinkSliceSpec = {}): LinkCounts {
  const out = spec.direction === "in" ? { edges: [], read: 0, stopped: false } : readEdges(db, noteId, "out", READ_CAP, view);
  const inn = spec.direction === "out" ? { edges: [], read: 0, stopped: false } : readEdges(db, noteId, "in", READ_CAP - out.read, view);
  const count = (edges: Edge[]) => {
    const m = new Map<string, { relationship: string; via: string; count: number }>();
    for (const e of edges) {
      if (spec.relationship && e.relationship !== spec.relationship) continue;
      if (spec.via && e.via !== spec.via) continue;
      const k = `${e.relationship}\u0000${e.via}`;
      const c = m.get(k);
      if (c) c.count++;
      else m.set(k, { relationship: e.relationship, via: e.via, count: 1 });
    }
    return [...m.values()].sort((a, b) => b.count - a.count || a.relationship.localeCompare(b.relationship));
  };
  return { out: count(out.edges), in: count(inn.edges), ...(out.stopped || inn.stopped ? { more: true as const } : {}) };
}

/** The line of `content` a `[[words…]]` link sits in, cut to 240 characters around it. */
function contextLine(content: string, words: string): string | undefined {
  const lower = content.toLowerCase();
  const at = lower.indexOf(`[[${words.toLowerCase()}`);
  if (at < 0) return undefined;
  const start = content.lastIndexOf("\n", at) + 1;
  const endNl = content.indexOf("\n", at);
  const end = endNl < 0 ? content.length : endNl;
  let line = content.slice(start, end).trim();
  if (line.length > 240) {
    const rel = at - start;
    const from = Math.max(0, Math.min(rel - 100, line.length - 240));
    line = `${from > 0 ? "…" : ""}${line.slice(from, from + 240)}${from + 240 < line.length ? "…" : ""}`;
  }
  return line;
}

/** D12: one page of one slice (`include_links: {direction, relationship?, via?, limit?, offset?, context?}`). */
export function linkSlice(db: Database, noteId: string, spec: LinkSliceSpec, view: LinkReadView = {}): LinkSlice {
  const direction = spec.direction === "in" ? "in" : "out";
  const limit = Math.min(Math.max(0, Math.floor(spec.limit ?? SLICE_LIMIT_DEFAULT)), SLICE_LIMIT_MAX);
  const offset = Math.max(0, Math.floor(spec.offset ?? 0));
  const want = offset + limit + 1;
  // Walk the index in order, filtered, until one more than the page is found (aliased words counted once).
  const filters = { sql: "", params: [] as string[] };
  if (spec.relationship) {
    filters.sql += " AND relationship = ?";
    filters.params.push(spec.relationship);
  }
  if (spec.via) {
    filters.sql += " AND via = ?";
    filters.params.push(spec.via);
  }
  const walk = walkEdges(db, noteId, direction, want, Math.max(want * 4, READ_CAP), view, filters);
  const edges = walk.edges;
  const page = edges.slice(offset, offset + limit);
  const ends = farEnds(db, page.filter((e) => e.other).map((e) => e.other!), view);
  const items = page.map((e) => toItem(e, ends, true));
  if (spec.context) {
    const bodies = page.filter((e) => e.via === "body");
    const sources = [...new Set(bodies.map((e) => e.source))];
    const text = new Map<string, string>();
    for (const chunk of chunkForInClause(sources)) {
      const rs = db.prepare(`SELECT id, content FROM notes WHERE id IN (${chunk.map(() => "?").join(",")})`).all(...chunk) as { id: string; content: string }[];
      for (const r of rs) text.set(r.id, r.content);
    }
    page.forEach((e, i) => {
      if (e.via !== "body") return;
      const line = contextLine(text.get(e.source) ?? "", e.written);
      if (line !== undefined) items[i]!.context = line;
    });
  }
  return {
    direction,
    ...(spec.relationship ? { relationship: spec.relationship } : {}),
    ...(spec.via ? { via: spec.via } : {}),
    items,
    ...(edges.length > offset + limit ? { next_offset: offset + limit } : {}),
    ...(edges.length < want && !walk.exhausted ? { more: true as const } : {}),
  };
}

/**
 * Read `include_links` as a caller gave it: `true` (or "true"), an object (or its JSON), or nothing. Returns the
 * slice spec for the object form, `true` for the grouped form, or a problem to refuse with.
 */
export function parseIncludeLinks(raw: unknown): { form: "none" } | { form: "grouped" } | { form: "slice"; spec: LinkSliceSpec } | { form: "error"; message: string } {
  if (raw === undefined || raw === null || raw === false || raw === "false" || raw === "0" || raw === 0 || raw === "") return { form: "none" };
  if (raw === true || raw === "true" || raw === "1") return { form: "grouped" };
  let v: unknown = raw;
  if (typeof raw === "string" && raw.trim().startsWith("{")) {
    try {
      v = JSON.parse(raw);
    } catch {
      return { form: "error", message: "`include_links` is true, or an object {direction, relationship?, via?, limit?, offset?, context?}." };
    }
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) {
    return { form: "error", message: "`include_links` is true, or an object {direction, relationship?, via?, limit?, offset?, context?}." };
  }
  const o = v as Record<string, unknown>;
  const known = new Set(["direction", "relationship", "via", "limit", "offset", "context"]);
  const unknown = Object.keys(o).filter((k) => !known.has(k));
  if (unknown.length > 0) return { form: "error", message: `\`include_links\` has no \`${unknown[0]}\`: it takes direction ("out" or "in"), relationship, via ("body", "field" or "direct"), limit (0–100; 0 gives counts), offset and context.` };
  if (o.direction !== undefined && o.direction !== "out" && o.direction !== "in") return { form: "error", message: '`include_links.direction` is "out" or "in".' };
  if (o.via !== undefined && o.via !== "body" && o.via !== "field" && o.via !== "direct") return { form: "error", message: '`include_links.via` is "body", "field" or "direct".' };
  if (o.relationship !== undefined && typeof o.relationship !== "string") return { form: "error", message: "`include_links.relationship` is a name." };
  for (const k of ["limit", "offset"] as const) {
    if (o[k] !== undefined && (typeof o[k] !== "number" || !Number.isFinite(o[k] as number) || (o[k] as number) < 0)) return { form: "error", message: `\`include_links.${k}\` is a number, 0 or more.` };
  }
  if (o.context !== undefined && typeof o.context !== "boolean") return { form: "error", message: "`include_links.context` is true or false." };
  return { form: "slice", spec: o as LinkSliceSpec };
}

/** The `links` a reply carries for one record, in the form the caller asked for. */
export function linksForRecord(db: Database, noteId: string, form: ReturnType<typeof parseIncludeLinks>, view: LinkReadView = {}): GroupedLinks | LinkSlice | LinkCounts | undefined {
  if (form.form === "grouped") return groupedLinks(db, noteId, view);
  if (form.form === "slice") return form.spec.limit === 0 ? linkCounts(db, noteId, view, form.spec) : linkSlice(db, noteId, form.spec, view);
  return undefined;
}
