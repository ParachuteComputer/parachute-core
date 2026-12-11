// A record's links, read the same way from either answer `include_links=true` has given.
//
// Before schema 35 it was a flat list of rows: `[{sourceId, targetId, relationship, ...}]` (REST) or the same with
// snake-case ends. From schema 35 (T-655) it is grouped by direction and relationship:
// `{out: [{relationship, via, count, more?, items: [{id, path, ...} | {href, ...}]}], in: [...]}`. A `today`
// contract runs against both (the pinned commits and the candidate), so it reads links through here. No imports:
// the door suites use it too.

export interface Edge {
  sourceId: string;
  /** The record at the far end; absent for an external link. */
  targetId?: string;
  /** An external link's URI (grouped form only). */
  href?: string;
  relationship?: string;
  /** The link's own facts: `metadata` on the note door, `fields` on the record door. */
  facts?: unknown;
}

/** The edges in a record's `links` answer. `noteId` is the record that was read: grouped items name only the far end. */
export function linkEdges(noteId: string, links: unknown): Edge[] {
  if (Array.isArray(links)) {
    return links.map((l: any) => ({
      sourceId: l.sourceId ?? l.source_id ?? l.source ?? noteId,
      targetId: l.targetId ?? l.target_id ?? l.target,
      relationship: l.relationship,
      facts: l.metadata ?? l.fields,
    }));
  }
  if (!links || typeof links !== "object") return [];
  const g = links as { out?: any[]; in?: any[] };
  const edges: Edge[] = [];
  for (const group of g.out ?? []) {
    for (const it of group.items ?? []) {
      const end = it.href ? { href: it.href } : { targetId: it.id };
      edges.push({ sourceId: noteId, ...end, relationship: group.relationship, facts: it.metadata ?? it.fields });
    }
  }
  for (const group of g.in ?? []) {
    for (const it of group.items ?? []) edges.push({ sourceId: it.id, targetId: noteId, relationship: group.relationship, facts: it.metadata ?? it.fields });
  }
  return edges;
}

/** Whether a `links` answer holds no link at all, in either form. */
export function noLinks(links: unknown): boolean {
  if (links === undefined || links === null) return true;
  if (Array.isArray(links)) return links.length === 0;
  const g = links as { out?: unknown[]; in?: unknown[] };
  return (g.out ?? []).length === 0 && (g.in ?? []).length === 0;
}
