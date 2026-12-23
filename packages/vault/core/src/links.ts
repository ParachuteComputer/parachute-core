import { Database } from "bun:sqlite";
import type { Link, NoteSummary, HydratedLink, SupersededBy } from "./types.js";
import { getNoteTagsForNotes, getNoteTypesForNotes } from "./notes.js";
import { chunkForInClause } from "./sql-in.js";
import { isExternalUri } from "./wikilinks.js";
import { WIKILINK_RELATIONSHIP } from "./link-schema.js";

/** The relationship name a body `[[wikilink]]` writes (defined in link-schema.ts, outside the notes/links/wikilinks
 *  import cycle; re-exported here for the callers that import it from links). */
export { WIKILINK_RELATIONSHIP };

/** True when `relationship` is the reserved body-link name, in any case or with spaces around it (T-655 B5). */
export function isReservedRelationship(relationship: unknown): boolean {
  return typeof relationship === "string" && relationship.trim().toLowerCase() === WIKILINK_RELATIONSHIP;
}

/**
 * What is wrong with a structured link entry a caller asked to add, or null when it's fine (T-655 B1, B5). Shared by
 * MCP and REST so both doors refuse the same things in the same words. Checks only what the doors used to let
 * through: a reserved `wikilink` relationship, and a `metadata` that isn't an object.
 */
export function linkEntryProblem(link: { relationship?: unknown; metadata?: unknown; href?: unknown; label?: unknown }): { field: "relationship" | "metadata" | "href" | "label"; message: string; hint: string } | null {
  // T-655 Phase 2: a link out of the vault is `href` (a URI with a scheme), with an optional `label`.
  if (link.href !== undefined && link.href !== null) {
    if (typeof link.href !== "string" || !isExternalUri(link.href.trim())) {
      return { field: "href", message: "`href` must be a URI with a scheme (https://…, mailto:…, doi:…), not javascript:, data:, vbscript: or file:.", hint: '"href": "https://example.org/paper"' };
    }
  }
  if (link.label !== undefined && link.label !== null && typeof link.label !== "string") {
    return { field: "label", message: "a link's `label` is text.", hint: '"label": "The paper"' };
  }
  if (isReservedRelationship(link.relationship)) {
    return {
      field: "relationship",
      message: "`wikilink` is reserved for [[...]] links written in a record's body.",
      hint: "write [[Target]] in the content for a body link, or name what this link means (e.g. \"mentions\", \"part-of\")",
    };
  }
  const m = link.metadata;
  if (m !== undefined && m !== null && (typeof m !== "object" || Array.isArray(m))) {
    return {
      field: "metadata",
      message: "a link's `metadata` must be an object.",
      hint: '"metadata": {"page": 12}',
    };
  }
  return null;
}

/**
 * Add a link to a record already resolved to `targetId`, or update the one that's already there (T-655 B2). A link
 * is one row per (source, relationship, target): when that row exists, a non-empty `metadata` is merged into its
 * metadata one level deep and a key set to null is removed; an omitted or empty `metadata` leaves it as it was.
 *
 * Schema 35: the row is a direct link written as the target's id (a `wikilink` one is a body link written as the
 * target's path, for callers that rebuild body links by id, like an import). Words that were waiting under that key
 * (missing, ambiguous or orphaned) bind.
 */
export function createLink(
  db: Database,
  sourceId: string,
  targetId: string,
  relationship: string,
  metadata?: Record<string, unknown>,
): Link {
  const now = new Date().toISOString();
  const via = relationship === WIKILINK_RELATIONSHIP ? "body" : "direct";
  const hasMetadata = metadata !== undefined && metadata !== null && Object.keys(metadata).length > 0;
  const existing = db.prepare(
    `SELECT * FROM links WHERE source_id = ? AND relationship = ? AND target_id = ? ORDER BY via = ? DESC LIMIT 1`,
  ).get(sourceId, relationship, targetId, via) as LinkRow | null;

  if (existing) {
    if (hasMetadata) {
      const merged = withoutNulls({ ...parseObject(existing.metadata), ...metadata });
      db.prepare(
        `UPDATE links SET metadata = ? WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
      ).run(JSON.stringify(merged), existing.source_id, existing.via, existing.relationship, existing.text_key);
    }
    return rowToLink(db.prepare(
      `SELECT * FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
    ).get(existing.source_id, existing.via, existing.relationship, existing.text_key) as LinkRow);
  }

  let written = targetId;
  if (via === "body") {
    const t = db.prepare("SELECT path FROM notes WHERE id = ?").get(targetId) as { path: string | null } | null;
    written = t?.path ?? targetId;
  }
  const key = written.trim().toLowerCase();
  const metadataJson = hasMetadata ? JSON.stringify(withoutNulls(metadata!)) : "{}";
  db.prepare(
    `INSERT INTO links (source_id, via, relationship, written, text_key, state, target_id, was_id, scope, bound_at, metadata, created_at)
     VALUES (?, ?, ?, ?, ?, 'bound', ?, NULL, NULL, ?, ?, ?)
     ON CONFLICT(source_id, via, relationship, text_key) DO UPDATE SET
       state = 'bound', target_id = excluded.target_id, was_id = NULL, bound_at = excluded.bound_at,
       metadata = CASE WHEN ? THEN excluded.metadata ELSE links.metadata END`,
  ).run(sourceId, via, relationship, written, key, targetId, now, metadataJson, now, hasMetadata ? 1 : 0);
  return rowToLink(db.prepare(
    `SELECT * FROM links WHERE source_id = ? AND via = ? AND relationship = ? AND text_key = ?`,
  ).get(sourceId, via, relationship, key) as LinkRow);
}

function withoutNulls(o: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(o)) if (v !== null) out[k] = v;
  return out;
}

function parseObject(raw: string | null): Record<string, unknown> {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Remove the link from `sourceId` to `targetId` under `relationship`, wherever it lives (direct, field or body). */
export function deleteLink(
  db: Database,
  sourceId: string,
  targetId: string,
  relationship: string,
): void {
  db.prepare(
    "DELETE FROM links WHERE source_id = ? AND target_id = ? AND relationship = ?",
  ).run(sourceId, targetId, relationship);
}

export function getLinks(
  db: Database,
  noteId: string,
  opts?: { direction?: "outbound" | "inbound" | "both" },
): Link[] {
  return listLinks(db, { noteId, direction: opts?.direction });
}

/**
 * List links with optional filters.
 * - If `noteId` is provided: restricts to links touching that note
 *   (respects `direction`: outbound, inbound, or both).
 * - If `relationship` is provided: restricts to links of that type.
 * - Without filters: returns every link in the vault.
 *
 * Returns bare `Link[]` (no hydration). Callers that need note details
 * should pair the result with `getNote` / `getNotes`.
 */
export function listLinks(
  db: Database,
  opts?: {
    noteId?: string;
    direction?: "outbound" | "inbound" | "both";
    relationship?: string;
  },
): Link[] {
  const conditions: string[] = [];
  const params: string[] = [];

  if (opts?.noteId) {
    const direction = opts.direction ?? "both";
    if (direction === "outbound") {
      conditions.push("source_id = ?");
      params.push(opts.noteId);
    } else if (direction === "inbound") {
      conditions.push("target_id = ?");
      params.push(opts.noteId);
    } else {
      conditions.push("(source_id = ? OR target_id = ?)");
      params.push(opts.noteId, opts.noteId);
    }
  }

  if (opts?.relationship) {
    conditions.push("relationship = ?");
    params.push(opts.relationship);
  }

  // Schema 35: a link between two records is a bound row; missing, ambiguous, orphaned and external rows are read
  // through their own surfaces (broken/ambiguous links, external links).
  conditions.push("target_id IS NOT NULL");
  const where = `WHERE ${conditions.join(" AND ")}`;
  const sql = `SELECT * FROM links ${where} ORDER BY created_at DESC`;
  const rows = db.prepare(sql).all(...params) as LinkRow[];
  return oneEdgeEach(rows).map(rowToLink);
}

const VIA_RANK: Record<string, number> = { direct: 0, field: 1, body: 2 };

/**
 * One link per (source, target, relationship), as the graph has always read (schema 35 keeps a row per words, so two
 * words for one record — a path and its title — are two rows). The direct row wins, then the field's, then the body's;
 * input order is kept otherwise.
 */
function oneEdgeEach(rows: LinkRow[]): LinkRow[] {
  const best = new Map<string, LinkRow>();
  for (const r of rows) {
    const k = `${r.source_id}\u0000${r.target_id}\u0000${r.relationship}`;
    const have = best.get(k);
    if (!have || (VIA_RANK[r.via] ?? 3) < (VIA_RANK[have.via] ?? 3)) best.set(k, r);
  }
  const keep = new Set(best.values());
  return rows.filter((r) => keep.has(r));
}

// ---- Note Summaries (for hydrated results) ----

interface SummaryRow {
  id: string;
  path: string | null;
  metadata: string | null;
  created_at: string;
  updated_at: string | null;
}

function parseMetadata(raw: string | null): Record<string, unknown> | undefined {
  if (!raw || raw === "{}") return undefined;
  try { return JSON.parse(raw); } catch { return undefined; }
}

function getNoteSummaries(db: Database, noteIds: string[]): Map<string, NoteSummary> {
  const map = new Map<string, NoteSummary>();
  if (noteIds.length === 0) return map;
  const ids = [...new Set(noteIds)];
  const rows: SummaryRow[] = [];
  // Chunk under the DO 100-bound-param cap (see sql-in.ts).
  for (const chunk of chunkForInClause(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    rows.push(...db.prepare(
      `SELECT id, path, metadata, created_at, updated_at FROM notes WHERE id IN (${placeholders})`,
    ).all(...chunk) as SummaryRow[]);
  }
  // ONE batched tag lookup for every summary on the page — this used to be
  // a per-summary query, which made hydrating a well-linked note cost
  // O(linked notes) round-trips (2026-06-10 perf measurements).
  const tagsById = getNoteTagsForNotes(db, rows.map((r) => r.id));
  const typesById = getNoteTypesForNotes(db, rows.map((r) => r.id));
  for (const row of rows) {
    map.set(row.id, {
      id: row.id,
      path: row.path ?? undefined,
      metadata: parseMetadata(row.metadata),
      createdAt: row.created_at,
      updatedAt: row.updated_at ?? undefined,
      tags: tagsById.get(row.id) ?? [],
      types: typesById.get(row.id) ?? [],
    });
  }
  return map;
}

/**
 * Get links for a note with hydrated note summaries.
 * Always includes note path/tags. Optionally includes content.
 */
export function getLinksHydrated(
  db: Database,
  noteId: string,
  opts?: { direction?: "outbound" | "inbound" | "both"; include_content?: boolean },
): HydratedLink[] {
  const links = getLinks(db, noteId, opts);
  return hydrateLinks(db, links);
}

/** Attach source/target note summaries to a set of links (batched). */
function hydrateLinks(db: Database, links: Link[]): HydratedLink[] {
  const noteIds = new Set<string>();
  for (const link of links) {
    noteIds.add(link.sourceId);
    noteIds.add(link.targetId);
  }

  const summaries = getNoteSummaries(db, [...noteIds]);

  return links.map((link) => ({
    ...link,
    sourceNote: summaries.get(link.sourceId),
    targetNote: summaries.get(link.targetId),
  }));
}

/**
 * Batch variant of `getLinksHydrated`, for REST `?format=graph` (since
 * T-655 `include_links` reads through link-reads.ts): hydrates links for
 * a whole PAGE of notes in a constant number of queries — two indexed
 * IN-list scans over `links` per chunk, one summary fetch, one batched tag
 * lookup — instead of (1 link query + 1 summary query + N tag queries) per
 * note. See the 2026-06-10 perf measurements (include_links scaled
 * per-returned-note).
 *
 * Returns a map keyed by every requested note id (empty array when the note
 * has no links). Each note's list contains links touching it in either
 * direction, ordered created_at DESC — same contract as the single-note
 * `getLinksHydrated`. A link between two notes that are BOTH on the page
 * appears in both notes' lists, exactly as the per-note calls produced.
 */
export function getLinksHydratedForNotes(
  db: Database,
  noteIds: string[],
): Map<string, HydratedLink[]> {
  const result = new Map<string, HydratedLink[]>();
  if (noteIds.length === 0) return result;
  const ids = [...new Set(noteIds)];
  for (const id of ids) result.set(id, []);

  // Collect every link touching any requested note, deduped on the
  // (source, target, relationship) primary key so a link whose endpoints
  // are both on the page is fetched once.
  const rowsByKey = new Map<string, LinkRow>();
  // Chunk under the DO 100-bound-param cap (see sql-in.ts).
  for (const chunk of chunkForInClause(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");
    for (const column of ["source_id", "target_id"] as const) {
      const rows = db.prepare(
        `SELECT * FROM links WHERE ${column} IN (${placeholders}) AND target_id IS NOT NULL`,
      ).all(...chunk) as LinkRow[];
      for (const row of rows) {
        rowsByKey.set(`${row.source_id}|${row.via}|${row.relationship}|${row.text_key}`, row);
      }
    }
  }

  // Stable sort newest-first to mirror the single-note SQL's
  // ORDER BY created_at DESC (ISO timestamps sort lexicographically).
  const links = oneEdgeEach([...rowsByKey.values()]
    .sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0)))
    .map(rowToLink);

  const hydrated = hydrateLinks(db, links);
  for (const link of hydrated) {
    result.get(link.sourceId)?.push(link);
    if (link.targetId !== link.sourceId) result.get(link.targetId)?.push(link);
  }
  return result;
}

/**
 * Batch link-degree counter (vault feedback #4).
 *
 * Returns the link **degree** (raw row count) for each requested note id,
 * never materializing link rows. Degree is defined as a sum of two
 * directional row counts:
 *
 *   - `outbound` = `COUNT(*) FROM links WHERE source_id = id`
 *   - `inbound`  = `COUNT(*) FROM links WHERE target_id = id`
 *   - `both`     = outbound + inbound   (default)
 *
 * It is a **row count**, matching `getVaultStats.linkCount` (notes.ts):
 * two typed links A→B (different `relationship`) count as 2, and a
 * **self-loop** (source_id == target_id) counts as **degree 2** under
 * `both` — once via the outbound query, once via the inbound query.
 *
 * ⚠️ This directional-sum definition MUST stay identical to the
 * `order_by=link_count` sort key in `queryNotes` (notes.ts), which uses
 * `(SELECT COUNT(*) ... source_id=n.id) + (SELECT COUNT(*) ... target_id=n.id)`.
 * A single `COUNT(*) ... WHERE source_id=id OR target_id=id` would count a
 * self-loop ONCE and diverge — do NOT use that shape here.
 *
 * Each direction is one grouped query over an existing B-tree index
 * (`idx_links_source` / `idx_links_target`), so the whole page costs at
 * most two index scans regardless of page size. The IN-list is chunked to
 * stay under SQLite's bound-variable limit on very large pages.
 *
 * With a visibility predicate, callers supply visible note ids and only rows
 * whose other endpoint is visible count. The indexed selects return neighbour
 * ids instead of grouped counts; absent the predicate, SQL is unchanged.
 * Returns 0 for ids with no links (every requested id is present in the map).
 */
export function getLinkCounts(
  db: Database,
  noteIds: string[],
  direction: "both" | "outbound" | "inbound" = "both",
  visible?: (noteId: string) => boolean,
): Map<string, number> {
  const counts = new Map<string, number>();
  if (noteIds.length === 0) return counts;

  // Dedupe so a repeated id doesn't inflate the IN-list or get summed twice
  // when the same chunk runs the outbound + inbound grouped queries.
  const ids = [...new Set(noteIds)];
  for (const id of ids) counts.set(id, 0);

  const wantOutbound = direction === "outbound" || direction === "both";
  const wantInbound = direction === "inbound" || direction === "both";

  // Chunk under the Cloudflare Durable Object SQLite 100-bound-param cap
  // (bun:sqlite tolerates 999+, DO SQLite rejects >100). See sql-in.ts.
  for (const chunk of chunkForInClause(ids)) {
    const placeholders = chunk.map(() => "?").join(", ");

    // Scoped callers supply visible page-note ids. Count a row only when
    // its other endpoint is visible too; a visible self-loop still adds 2.
    if (visible) {
      if (wantOutbound) {
        const rows = db.prepare(
          `SELECT DISTINCT source_id AS id, target_id AS other, relationship FROM links WHERE source_id IN (${placeholders}) AND target_id IS NOT NULL`,
        ).all(...chunk) as { id: string; other: string }[];
        for (const row of rows) {
          if (visible(row.other)) counts.set(row.id, counts.get(row.id)! + 1);
        }
      }
      if (wantInbound) {
        const rows = db.prepare(
          `SELECT DISTINCT target_id AS id, source_id AS other, relationship FROM links WHERE target_id IN (${placeholders})`,
        ).all(...chunk) as { id: string; other: string }[];
        for (const row of rows) {
          if (visible(row.other)) counts.set(row.id, counts.get(row.id)! + 1);
        }
      }
      continue;
    }

    if (wantOutbound) {
      const rows = db.prepare(
        `SELECT source_id AS id, COUNT(DISTINCT target_id || char(0) || relationship) AS c FROM links
         WHERE source_id IN (${placeholders}) AND target_id IS NOT NULL GROUP BY source_id`,
      ).all(...chunk) as { id: string; c: number }[];
      for (const row of rows) {
        counts.set(row.id, (counts.get(row.id) ?? 0) + row.c);
      }
    }

    if (wantInbound) {
      const rows = db.prepare(
        `SELECT target_id AS id, COUNT(DISTINCT source_id || char(0) || relationship) AS c FROM links
         WHERE target_id IN (${placeholders}) GROUP BY target_id`,
      ).all(...chunk) as { id: string; c: number }[];
      for (const row of rows) {
        counts.set(row.id, (counts.get(row.id) ?? 0) + row.c);
      }
    }
  }

  return counts;
}

/** The most replacements a search row names; one record can be replaced over and over. */
const MAX_SUPERSEDED_BY = 5;

/** The relationship a record uses to say it replaces another: A `supersedes` B. */
export const SUPERSEDES_RELATIONSHIP = "supersedes";

/**
 * Mark each search row that another record replaces: `superseded_by: [{id, path}]`, the 5 newest, newest first, absent when
 * nothing does. A mark only: the order stays as ranked, since "how was it before" wants the older record. `visible` (a scoped
 * caller): a replacement it can't see is not named. One query per page of rows.
 */
export function markSuperseded(db: Database, rows: { id: string; superseded_by?: SupersededBy[] }[], visible?: (noteId: string) => boolean): void {
  const byId = new Map(rows.map((r) => [r.id, r]));
  for (const chunk of chunkForInClause([...byId.keys()])) {
    const found = db.prepare(
      `SELECT l.target_id AS old, n.id AS id, n.path AS path FROM links l JOIN notes n ON n.id = l.source_id
       WHERE l.target_id IN (${chunk.map(() => "?").join(", ")}) AND l.relationship = ? AND l.source_id <> l.target_id
       GROUP BY l.target_id, n.id ORDER BY n.created_at DESC, n.id DESC`,
    ).all(...chunk, SUPERSEDES_RELATIONSHIP) as { old: string; id: string; path: string | null }[];
    for (const { old, id, path } of found) {
      if (visible && !visible(id)) continue;
      const named = (byId.get(old)!.superseded_by ??= []);
      if (named.length < MAX_SUPERSEDED_BY) named.push({ id, ...(path ? { path } : {}) });
    }
  }
}

/** Lift both has_links polarities from SQL under scope (vault#714). */
export function sqlHasLinks(wanted: boolean | undefined, scoped: boolean): boolean | undefined {
  return scoped ? undefined : wanted;
}

/** Presence and degree share one oracle; narrowing can shorten a scoped page. */
export function narrowByVisibleLinks<T extends { id: string }>(
  db: Database,
  notes: T[],
  wanted: boolean | undefined,
  visible: ((noteId: string) => boolean) | undefined,
): T[] {
  if (wanted === undefined || !visible || notes.length === 0) return notes;
  const counts = getLinkCounts(db, notes.map((n) => n.id), "both", visible);
  return notes.filter((n) => (counts.get(n.id)! > 0) === wanted);
}

// ---- Deeper Link Queries ----

export interface TraversalNode {
  noteId: string;
  depth: number;
  relationship: string;
  direction: "outbound" | "inbound";
  note?: NoteSummary;
}

/**
 * Traverse the link graph from a starting note up to `maxDepth` hops.
 * Returns all reachable notes with their depth and how they were reached.
 *
 * `isTraversable` (vault#439) is an OPTIONAL per-note predicate. When
 * provided, a neighbor that fails the predicate is treated as a WALL: it is
 * neither added to the results nor pushed onto the frontier, so the BFS
 * cannot reach further notes THROUGH it. This makes a tag-scoped traversal
 * symmetric with `find-path` (which guards every hop) — scope acts as a wall,
 * not a sieve. Omitted (every unscoped / internal caller) → the full graph is
 * walked exactly as before. Core stays scope-unaware: it receives a plain
 * `(noteId) => boolean` closure and never imports the server's tag-scope
 * module. The anchor `noteId` is never passed through the predicate — the
 * caller is responsible for confirming the anchor is in scope before calling.
 */
export function traverseLinks(
  db: Database,
  noteId: string,
  opts?: {
    max_depth?: number;
    relationship?: string;
    direction?: "outbound" | "inbound" | "both";
    isTraversable?: (noteId: string) => boolean;
    /** D13: false skips the note summaries (a caller that wants only ids, like `near`). Default true. */
    hydrate?: boolean;
  },
): TraversalNode[] {
  const maxDepth = opts?.max_depth ?? 2;
  const relFilter = opts?.relationship;
  const direction = opts?.direction ?? "both";
  if (!["outbound", "inbound", "both"].includes(direction)) throw new Error("Invalid traversal direction");
  const isTraversable = opts?.isTraversable;
  const visited = new Set<string>([noteId]);
  const results: TraversalNode[] = [];
  let frontier = [noteId];

  for (let depth = 1; depth <= maxDepth; depth++) {
    const nextFrontier: string[] = [];
    // D13: one query per 90 frontier notes and direction, not one per note.
    const out = direction === "inbound" ? new Map<string, Edge[]>() : frontierEdges(db, frontier, "outbound", relFilter);
    const inn = direction === "outbound" ? new Map<string, Edge[]>() : frontierEdges(db, frontier, "inbound", relFilter);
    for (const currentId of frontier) {
      for (const [edges, dir] of [[out.get(currentId) ?? [], "outbound"], [inn.get(currentId) ?? [], "inbound"]] as const) {
        for (const edge of edges) {
          if (visited.has(edge.other)) continue;
          visited.add(edge.other);
          // Wall (vault#439): an out-of-scope neighbor is marked visited (so it isn't re-evaluated) but is NOT added
          // to the frontier or the results — the BFS can't traverse THROUGH it to reach notes beyond.
          if (isTraversable && !isTraversable(edge.other)) continue;
          nextFrontier.push(edge.other);
          results.push({ noteId: edge.other, depth, relationship: edge.relationship, direction: dir });
        }
      }
    }
    frontier = nextFrontier;
    if (frontier.length === 0) break;
  }

  if (opts?.hydrate !== false) {
    const summaries = getNoteSummaries(db, results.map((r) => r.noteId));
    for (const result of results) result.note = summaries.get(result.noteId);
  }
  return results;
}

interface Edge { other: string; relationship: string }

/**
 * The bound edges touching a frontier, by frontier note: `outbound` reads the primary key (source_id first),
 * `inbound` reads `links_in`. Chunked under the bound-param cap (D13).
 */
function frontierEdges(
  db: Database,
  frontier: string[],
  dir: "outbound" | "inbound",
  relationship?: string,
): Map<string, Edge[]> {
  const out = new Map<string, Edge[]>();
  const [self, other] = dir === "outbound" ? ["source_id", "target_id"] : ["target_id", "source_id"];
  for (const chunk of chunkForInClause([...new Set(frontier)])) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(
      `SELECT ${self} AS f, ${other} AS o, relationship FROM links
        WHERE ${self} IN (${placeholders}) AND target_id IS NOT NULL${relationship !== undefined ? " AND relationship = ?" : ""}`,
    ).all(...chunk, ...(relationship !== undefined ? [relationship] : [])) as { f: string; o: string; relationship: string }[];
    for (const r of rows) {
      let list = out.get(r.f);
      if (!list) out.set(r.f, (list = []));
      list.push({ other: r.o, relationship: r.relationship });
    }
  }
  return out;
}

export interface NearSpec {
  depth?: number;
  relationship?: string;
  direction?: "outbound" | "inbound" | "both";
  /** Optional second hop: re-walk from every note in the first neighborhood. */
  then?: { depth?: number; relationship?: string; direction?: "outbound" | "inbound" | "both" };
}

const NEAR_DIRECTIONS = ["inbound", "outbound", "both"];

/** Returns an error message for a malformed `near` spec, else null. */
export function validateNearSpec(near: NearSpec): string | null {
  if (near.direction !== undefined && !NEAR_DIRECTIONS.includes(near.direction)) return "Invalid near.direction";
  if (near.then !== undefined) {
    if (typeof near.then !== "object" || near.then === null || Array.isArray(near.then)) return "Invalid near.then";
    if (near.then.direction !== undefined && !NEAR_DIRECTIONS.includes(near.then.direction)) return "Invalid near.then.direction";
  }
  return null;
}

/**
 * Resolve a `near` spec to the set of allowed note ids. Without `then`: the
 * anchor plus its directed neighborhood (depth capped at 5). With `then`: the
 * first neighborhood (anchor included) is the frontier of a second directed
 * walk; the result is the notes that second walk reaches (so "tasks whose
 * `node` points into the subtree"). `isTraversable` (tag-scope wall) applies
 * at every hop of both walks. Cycles are harmless: each walk has a visited set.
 */
export function resolveNearScope(
  db: Database,
  anchorId: string,
  near: NearSpec,
  isTraversable?: (noteId: string) => boolean,
): Set<string> {
  const first = new Set<string>([
    anchorId,
    ...traverseLinks(db, anchorId, {
      max_depth: Math.min(near.depth ?? 2, 5),
      relationship: near.relationship,
      direction: near.direction,
      isTraversable,
      hydrate: false,
    }).map((t) => t.noteId),
  ]);
  if (!near.then) return first;
  const second = new Set<string>();
  for (const id of first) {
    for (const t of traverseLinks(db, id, {
      max_depth: Math.min(near.then.depth ?? 1, 5),
      relationship: near.then.relationship,
      direction: near.then.direction,
      isTraversable,
      hydrate: false,
    })) second.add(t.noteId);
  }
  return second;
}

/** Hydrated find-path result — see `hydratePathResult` for field semantics. */
export interface FindPathResult {
  /** Note IDs, source → target (unchanged shape — back-compat). */
  path: string[];
  /** relationships[i] is the edge connecting path[i] to path[i+1] (unchanged shape). */
  relationships: string[];
  /**
   * Hydrated companion to `path[]` (vault#550, additive): one entry per
   * node, in the same order, carrying the note's `path` field alongside
   * its `id` — so a caller doesn't have to round-trip each id through a
   * separate note fetch just to render a human-legible chain.
   */
  nodes: { id: string; path: string | null }[];
  /**
   * Hydrated companion to `relationships[]` (vault#550, additive): each
   * hop as a self-contained `{source, target, relationship}` edge plus
   * both endpoints' note `path`, so a graph-rendering client can draw the
   * chain without cross-referencing `nodes`.
   */
  edges: {
    source: string;
    target: string;
    relationship: string;
    sourcePath: string | null;
    targetPath: string | null;
  }[];
}

/**
 * Hydrate a raw BFS result (`path` ids + `relationships`) with each node's
 * note `path` field, in ONE batched query (not one fetch per hop). `path`
 * and `relationships` pass through byte-identical to before this existed —
 * `nodes`/`edges` are pure additions.
 */
function hydratePathResult(db: Database, path: string[], relationships: string[]): FindPathResult {
  const pathById = new Map<string, string | null>();
  for (const chunk of chunkForInClause(path)) {
    const placeholders = chunk.map(() => "?").join(", ");
    const rows = db.prepare(`SELECT id, path FROM notes WHERE id IN (${placeholders})`).all(...chunk) as
      { id: string; path: string | null }[];
    for (const row of rows) pathById.set(row.id, row.path);
  }

  const nodes = path.map((id) => ({ id, path: pathById.get(id) ?? null }));
  const edges: FindPathResult["edges"] = [];
  for (let i = 0; i < path.length - 1; i++) {
    const source = path[i]!;
    const target = path[i + 1]!;
    edges.push({
      source,
      target,
      relationship: relationships[i] ?? "",
      sourcePath: pathById.get(source) ?? null,
      targetPath: pathById.get(target) ?? null,
    });
  }

  return { path, relationships, nodes, edges };
}

/**
 * Find a path between two notes in the link graph.
 * Returns the sequence of note IDs from source to target, or null if no path exists.
 *
 * `isTraversable` is the same wall `traverseLinks` takes: a note that fails it is never stepped onto, so the search
 * finds the shortest path that stays inside what the caller may see. Checking hops after an unwalled search (as the
 * doors did before T-655 B9) let a hidden short-cut turn a visible longer path into null, which told a scoped caller
 * that a hidden bridge existed. The two ends are not passed through it; the caller checks them.
 */
export function findPath(
  db: Database,
  sourceId: string,
  targetId: string,
  opts?: { max_depth?: number; isTraversable?: (noteId: string) => boolean },
): FindPathResult | null {
  const maxDepth = opts?.max_depth ?? 5;
  const isTraversable = opts?.isTraversable;

  if (sourceId === targetId) {
    return hydratePathResult(db, [sourceId], []);
  }

  // BFS from source, one level at a time: each level's edges in one query per 90 notes and direction (D13). The wall
  // is checked before a note joins the search, so the shortest path found is the shortest the caller can see.
  const visited = new Map<string, { parent: string; relationship: string }>();
  visited.set(sourceId, { parent: "", relationship: "" });
  let frontier = [sourceId];

  for (let depth = 0; depth < maxDepth; depth++) {
    const nextFrontier: string[] = [];
    const out = frontierEdges(db, frontier, "outbound");
    const inn = frontierEdges(db, frontier, "inbound");

    for (const currentId of frontier) {
      const neighbors = [...(out.get(currentId) ?? []), ...(inn.get(currentId) ?? [])];
      for (const neighbor of neighbors) {
        if (visited.has(neighbor.other)) continue;
        if (isTraversable && neighbor.other !== targetId && !isTraversable(neighbor.other)) continue;
        visited.set(neighbor.other, { parent: currentId, relationship: neighbor.relationship });
        nextFrontier.push(neighbor.other);

        if (neighbor.other === targetId) {
          const path: string[] = [];
          const relationships: string[] = [];
          let current = targetId;
          while (current !== sourceId) {
            path.unshift(current);
            const entry = visited.get(current)!;
            relationships.unshift(entry.relationship);
            current = entry.parent;
          }
          path.unshift(sourceId);
          return hydratePathResult(db, path, relationships);
        }
      }
    }

    frontier = nextFrontier;
    if (frontier.length === 0) break;
  }

  return null;
}

// ---- Internal ----

interface LinkRow {
  source_id: string;
  via: "body" | "field" | "direct";
  relationship: string;
  written: string;
  text_key: string;
  state: string;
  target_id: string;
  metadata: string | null;
  created_at: string;
}

function rowToLink(row: LinkRow): Link {
  let metadata: Record<string, unknown> | undefined;
  if (row.metadata && row.metadata !== "{}") {
    try { metadata = JSON.parse(row.metadata); } catch {}
  }
  return {
    sourceId: row.source_id,
    targetId: row.target_id,
    relationship: row.relationship,
    metadata,
    createdAt: row.created_at,
  };
}
