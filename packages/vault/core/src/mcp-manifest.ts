import { SEARCH_MODES } from "./search-query.js";
import { HYBRID_TEXT } from "./hybrid.js";
import { MIN_CONTENT_LENGTH } from "./content-range-constants.js";
import { MAX_TICKET_UPLOAD_BYTES } from "./attachment/tickets.js";
import { SHORT_TOOLS } from "./mcp-short.js";
import { FILE_INPUT, MAX_INLINE_ATTACHMENT_BYTES } from "./attachment/inline.js";

/**
 * Pure-data MCP tool manifest — the single source of truth for every core MCP
 * tool's `name`, `description`, `inputSchema`, the minimum scope verb it
 * requires (`requiredVerb`), and the `condition` under which it's exposed.
 * NO store, NO closures, NO execution — data only.
 *
 * `generateMcpTools(store)` (core/src/mcp.ts) builds the live, store-bound
 * tool set BY ITERATING this manifest and attaching an `execute` closure per
 * entry; the metadata here is emitted verbatim. An account-level front-of-house
 * layer (cloud's identity worker, the hub) can import this same manifest to
 * enumerate/verb-filter the tool set without ever touching the store code.
 *
 * IMPORT-GRAPH INVARIANT (front-of-house Wave 0): this module's transitive
 * imports MUST stay free of `bun:sqlite` (and any bun-only / node-only runtime
 * import) so it loads cleanly under Cloudflare workerd. The three imported
 * constants above each come from a driver-free module (`search-query.ts` and
 * `attachment/tickets.ts` import nothing; `content-range-constants.ts` holds
 * only the extracted `MIN_CONTENT_LENGTH` literal) — keep it that way. See
 * `mcp-manifest.test.ts`, which asserts the closure is sqlite-free.
 */

/** Minimum scope verb a caller must hold for a vault to see + invoke a tool. */
export type McpToolVerb = "read" | "write" | "admin";

/**
 * Inclusion gate for a tool. `core` tools are always present;
 * `attachment-tickets` requires the caller wire an `attachmentTickets` seam;
 * `attachment-bytes` requires an `attachmentBytes` seam; `attachment-store`
 * requires the ticket seam's `storeUpload` (see
 * `GenerateMcpToolsOpts`). A front-of-house layer reads this to know which
 * tools a given runtime can actually back.
 */
export type McpToolCondition = "core" | "attachment-tickets" | "attachment-bytes" | "attachment-store";

/** One pure-data tool entry. Mirrors the metadata half of `McpToolDef` (no `execute`/`resultContent`). */
export interface McpToolManifestEntry {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  requiredVerb: McpToolVerb;
  condition: McpToolCondition;
}

/**
 * The full reference for every core tool: the long descriptions and complete
 * input schemas agents saw before 0.9's description budget. No longer sent in
 * `tools/list`; `vault-info { help: "<tool>" }` returns an entry, and its
 * schema's property names are the parameters a tool accepts
 * (`unknownParams`, mcp-short.ts).
 */
/** One `content_edit` (line-edit.ts): by exact text, or by line range. */
const CONTENT_EDIT = {
  type: "object",
  properties: {
    old_text: { type: "string", description: "Exact text to find. Must match exactly once in the note's current content, unless `replace_all`." },
    new_text: { type: "string", description: "Replacement text." },
    replace_all: { type: "boolean", description: "Replace every occurrence of `old_text` (default false: more than one is refused)." },
    from: { type: "integer", minimum: 1, description: "Instead of old_text/new_text: the first line to replace (numbered from 1)." },
    to: { type: "integer", minimum: 0, description: "The last line to replace, inclusive (default: `from`). `from - 1`: replace nothing, add `text` before line `from`." },
    text: { type: "string", description: "What the lines from..to become; \"\" removes them." },
  },
};

export const MCP_TOOL_REFERENCE: readonly McpToolManifestEntry[] = [
    {
      name: "query-notes",
      requiredVerb: "read",
      description: `Query notes. Returns notes matching the given filters.

- **Single note**: pass \`id\` (accepts note ID, path, e.g., "Projects/README", or — as a last-resort fallback when id/path both miss cleanly and exactly one note matches — its H1 title, e.g. "Weekly Review")
- **Filter**: pass \`tag\`, \`path\`, \`path_prefix\`, \`exclude_path_prefix\`, \`search\`, \`metadata\`, date range
- **Graph neighborhood**: pass \`near\` to scope results to notes within N hops of an anchor note
- **No filters**: returns all notes (paginated)

Defaults: include_content=true for single note, false for lists. include_links=false. tag_match="any".

Each result carries \`validation_status\` when any tag it carries declares \`fields\` (vault#555) — same advisory-warnings shape create-note/update-note attach, now also on reads (an out-of-enum value on a non-strict field is stored and findable, but still surfaces its \`enum_mismatch\` warning here, not just on the write that introduced it). Absent entirely when no tag on the note declares a schema.

Who wrote (T-709): each result carries \`createdVia\`/\`lastUpdatedVia\` (the key or channel of the first and latest write) and, when that key has a name (the one the person approved for that app), \`createdViaName\`/\`lastUpdatedViaName\` beside it; a version carries \`via_name\` beside its \`via\`. Only the writers of what you're shown are named.

Large notes: pass \`content_offset\` / \`content_length\` (UTF-8 bytes) for a bounded read of note content — the response carries the slice plus \`content_total_length\` and \`content_next_offset\` (null when complete). Loop, feeding \`content_next_offset\` back as \`content_offset\`, to read a note too large for one response.

Link expansion: pass \`expand_links: true\` to inline [[wikilinks]] from returned content. Tune with \`expand_depth\` (1–3, default 1) and \`expand_mode\` ("full" inlines full content, "summary" inlines only metadata.summary). Expansions are deduplicated across the query and cycle-guarded.

Broken links (vault#555): a \`[[wikilink]]\` or structured \`links\` target that never resolved to a note used to be invisible — silently dropped from the response with no signal it existed. Pass \`has_broken_links: true\`/\`false\` to filter notes by whether they have any dangling outbound link, and/or \`include_broken_links: true\` to attach each note's pending targets as \`broken_links: [{target, relationship}]\` (empty array when none). Both read the vault's pending-resolution table — the same source \`create-note\`/\`update-note\`'s \`unresolved_link\` warning draws from; a target created later (this session or any future one) backfills the edge automatically and the note drops out of \`has_broken_links: true\`.

Ambiguous links (vault#581): the twin of the above, for a target that matched TOO MANY notes rather than none — \`[[Dup]]\` when two notes share that basename or H1 title. No link is created and none is guessed at; before #581 that was visible only in the write-time \`ambiguous_link\` warning, so a later audit couldn't find it. Pass \`has_ambiguous_links: true\`/\`false\` to filter, and/or \`include_ambiguous_links: true\` to attach \`ambiguous_links: [{target, relationship, candidate_count}]\` (empty array when none). Disjoint from \`has_broken_links\`: dangling = matched nothing, ambiguous = matched several. The record is persisted, so it survives restarts — and it self-heals: delete or rename one of the colliding notes and the link resolves for real (the note drops out of \`has_ambiguous_links: true\`); delete them ALL and it demotes to an ordinary broken link. (For a tag-scoped session that demotion has already happened at read time — see \`has_broken_links\`.)

Response shape (vault#550 — three variants, pick by what you passed):
- Default (no \`cursor\`, no warnings): a bare array of notes.
- Cursor mode (\`cursor\` param present — including \`cursor: ""\` to bootstrap): \`{notes: [...], next_cursor}\`. See \`cursor\` below for the bootstrap flow.
- Warnings present (e.g. an unrecognized \`tag\`) and NOT in cursor mode: \`{notes: [...], warnings: [...]}\`. Cursor mode + warnings compose: \`{notes, next_cursor, warnings}\`. Absent \`warnings\` key means nothing to flag — don't assume its presence either way.
- \`aggregate\` mode: \`[{group, value}]\` — a rollup row per group, NOT notes. See \`aggregate\` below.

\`aggregate\` (count/sum, optional group_by): pass \`aggregate: {op, group_by?, field?}\` to get counts/sums instead of note rows. \`{op: "count"}\` with no \`group_by\` is the filtered total — one row \`[{group: null, value: N}]\` (vault#626). Grouped examples: "how many notes per status" (\`{group_by: "status", op: "count"}\`) or "total amount per category" (\`{group_by: "category", op: "sum", field: "amount"}\`). Every other filter (\`tag\`, \`metadata\`, date range, ...) narrows the input set FIRST, exactly like a normal query. \`group_by\` is either \"tag\" (group by tag membership) or an indexed metadata field; omit it on \`count\` for the total. \`op: "sum"\` requires both \`group_by\` and \`field\` (indexed NUMERIC). Mutually exclusive with \`search\`/\`cursor\`/\`semantic\`; composes with \`near\` (the neighborhood id set scopes the rollup before every other filter, complete — never LIMIT-truncated). Subtree rollup in ONE request: \`{tag:"task", metadata:{state:"open"}, near:{note_id:X, relationship:"parent", direction:"inbound", depth:5, then:{relationship:"node", direction:"inbound"}}, aggregate:{group_by:"owner", op:"count"}}\`.

\`search\` is literal-by-default (vault#551): your text is escaped and phrase-quoted before it reaches FTS5, so ordinary punctuation ("didn't", "eleven-day", "18.6") is matched as literal content instead of being parsed as query syntax (a bare hyphen used to mean NOT; an apostrophe or decimal point used to break the parse and silently return \`[]\`). Pass \`search_mode: "advanced"\` to opt back into raw FTS5 syntax (AND/OR/NOT, manual phrase quoting, prefix \`*\`) — a malformed advanced query now throws a structured error instead of silently returning \`[]\`. \`sort\` is honored under \`search\` too: omit it for relevance ranking (default), or pass "asc"/"desc" to order by \`created_at\` instead.

\`search\` indexes BOTH a note's title (\`path\`) and its \`content\` (vault#551 WS2C, schema v25) — a title match is weighted far above a passing body mention, so a dedicated note on a topic outranks another note that merely references it. Field values (the text of every metadata value) are searched too, ranked below title and body hits. So are the transcripts of a record's attachments (finished, or the words a failed run saved), so a voice memo is found by what was said; a record found only through a transcript ranks just below one found in its body. Every result carries a \`score\` field (higher = more relevant; only meaningful as a RELATIVE comparison within one result set). Word matching also stems regular English affixes ("firefighter" matches "firefighters", "microbe" matches "microbes") — irregular plurals with a consonant change ("wolf"/"wolves") aren't covered by stemming. A literal search of 2+ words that no note holds ALL of answers with the notes holding SOME of them, best matches first, and a \`search_any_word\` warning (so an empty page really means none of the words is there; one-word and \`advanced\` searches never fall back). A search that still returns ZERO results may carry a \`search_did_you_mean\` warning suggesting the closest indexed term when one looks like a likely typo (only unscoped sessions — tag-scoped tokens never see it, since the suggestion is computed vault-wide).`,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Get one note by ID, path, or (fallback, only when id/path both miss and exactly one note matches) its H1 title" },
          tag: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Filter by tag(s)",
          },
          type: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Filter by type(s) (match any; subtypes included)",
          },
          exclude_type: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Exclude records of these type(s) (or root prefix, e.g. 'parachute')",
          },
          include_hidden: {
            type: "boolean",
            description: "Include records of hidden types (built-ins and user hidden types) in an unnamed query",
          },
          tag_match: { type: "string", enum: ["any", "all"], description: "How to match multiple tags: 'any' (OR, default) or 'all' (AND)" },
          expand: {
            type: "string",
            enum: ["subtypes", "namespace", "both", "exact"],
            description: "How each `tag` expands. 'subtypes' (DEFAULT): the tag plus its declared parent_names descendants — the semantic is-a axis (e.g. tag:entity also matches person/work). 'namespace': the tag plus everything filed under it by NAME (tag:entity also matches entity/archived) — the lexical filing axis. 'both': union of the two. 'exact': only the literal tag, no expansion. Omit for 'subtypes' (current behavior).",
          },
          exclude_tags: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Exclude notes with these tag(s). Accepts a single tag or an array. Aliases `excludeTags` and `exclude_tag` are also accepted. If multiple alias forms are provided, `exclude_tags` takes precedence (then `excludeTags`, then `exclude_tag`).",
          },
          // The runtime alias-fallback chain accepts these too. Declared
          // here so schema-introspecting clients (Claude, MCP clients
          // that surface tool schemas) see them as valid inputs rather
          // than thinking the canonical is the only option.
          excludeTags: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Alias for `exclude_tags` (camelCase). Same shape and semantics — pick whichever is more natural for your client.",
          },
          exclude_tag: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Alias for `exclude_tags` (singular). Same shape and semantics — accepts a single tag or an array.",
          },
          has_tags: { type: "boolean", description: "Presence filter: true = only notes with at least one tag; false = only untagged notes. Ignored when `tag` is set." },
          has_links: { type: "boolean", description: "Presence filter: true = only notes with at least one inbound or outbound link; false = only orphaned notes (no links in either direction). For a TAG-SCOPED session both endpoints must be visible. Both polarities are decided after the page is drawn, so a scoped page may be shorter than `limit` while more results remain; this filter does not participate in a scoped cursor query hash." },
          has_broken_links: { type: "boolean", description: "Presence filter (vault#555): true = only notes with at least one dangling outbound link — a [[wikilink]] or structured `links` target that never resolved to a note; false = only notes with none. Backed by the links table's missing and orphaned rows (same data `doctor`/list-unresolved surfaces); safe on a vault where no link has ever gone unresolved (true matches nothing, false is a no-op). For a TAG-SCOPED session both polarities are answered on the notes the session can see (vault#239): a target whose candidates are ALL out of scope matches nothing in that session's sub-vault, so it counts as broken there even though the vault-wide record calls it ambiguous or a content wikilink resolves to an invisible note. A structured link resolved to an invisible note is not named as broken, so the hidden note's path is never disclosed. Decided after the page is drawn, so a scoped page may come back shorter than `limit` while more results remain." },
          href: { type: "string", description: "Only notes with a link out of the vault to exactly this URI (as written: in the body as [label](uri) or <uri>, in a field, or added with `links.add [{href}]`). For a TAG-SCOPED session, only notes it can see." },
          has_ambiguous_links: { type: "boolean", description: "Presence filter (vault#581): true = only notes with at least one AMBIGUOUS outbound link — a [[wikilink]] or structured `links` target that matched TWO OR MORE notes, so no link was created and none was guessed at; false = only notes with none. Disjoint from `has_broken_links` (dangling = matched nothing; ambiguous = matched too much). Backed by the links table's ambiguous rows — the same source `create-note`/`update-note`'s `ambiguous_link` warning draws from; safe on a vault where no link has ever been ambiguous (true matches nothing, false is a no-op). For a TAG-SCOPED session both polarities are answered on the notes the session can see — a collision between a visible and an invisible note is neither reported by `true` nor excluded by `false` — so a scoped page may come back shorter than `limit` while more results remain." },
          path: { type: "string", description: "Exact path match (case-insensitive)" },
          path_prefix: { type: "string", description: "Path prefix match (e.g., 'Projects/')" },
          exclude_path_prefix: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Exclude notes whose path matches any of these prefixes (vault#628). Same matching as `path_prefix`. Repeatable. A note with no path is not excluded. First client: `.parachute/` system-space. Alias `excludePathPrefix` is also accepted.",
          },
          excludePathPrefix: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Alias for `exclude_path_prefix` (camelCase).",
          },
          extension: {
            oneOf: [
              { type: "string" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Filter by file extension (vault#328). Pass a single extension (e.g. \"csv\") or an array (e.g. [\"csv\", \"yaml\", \"json\"]). Notes default to \"md\"; case-insensitive match.",
          },
          search: {
            type: "string",
            description:
              'Full-text search query, matched against a note\'s title (path), its content, its field values and its attachments\' transcripts — a title match ranks far above a passing body mention, a transcript hit ranks just below a body hit, and a field-only match comes after title, body and transcript matches. (vault#551): your text is escaped and phrase-quoted before reaching FTS5, so punctuation ("didn\'t", "eleven-day", "18.6") is matched as literal content rather than parsed as FTS5 query syntax. Pass `search_mode: "advanced"` for raw FTS5 syntax (boolean/phrase/prefix operators). `sort` is honored under a literal or advanced search (see below) — default is relevance ranking. ' + HYBRID_TEXT.refSearch + '. Matching stems regular affixes ("firefighter"/"firefighters") but not irregular plurals ("wolf"/"wolves"). Results carry a `score` field (higher = more relevant, relative within this result set only). A record another one replaces (a `supersedes` link to it) carries `superseded_by: [{id, path}]`, newest first; the order is the same, so read the replacement for what is true now and the older record for how it was. A literal search of 2+ words that no note holds all of answers with the notes holding some of them (best matches first) and a `search_any_word` warning; one that matches nothing may carry a `search_did_you_mean` warning (unscoped sessions only).',
          },
          search_mode: {
            type: "string",
            enum: [...SEARCH_MODES],
            description:
              'How `search` text is turned into an FTS5 query (vault#551). "literal": escape + phrase-quote the text so punctuation is literal content, not FTS5 syntax — the fix for `search: "didn\'t"` / "eleven-day" / "18.6" silently returning `[]`. "advanced": pass the text through to FTS5 raw, for callers who want boolean (AND/OR/NOT), manual phrase quoting, or prefix (`*`) syntax — a malformed advanced query throws a structured error (`error_type: "invalid_search_syntax"`) instead of silently returning `[]`. ' + HYBRID_TEXT.refMode,
          },
          near_text: {
            type: "string",
            description:
              'EXPERIMENTAL (semantic search MVP — may change or be removed while quality is validated). Free text to rank notes by MEANING rather than keyword — "that idea about music remixes as community building" finds the note even if it never uses those exact words. Requires `semantic: true`; mutually exclusive with `search`/`aggregate`/`cursor`. Composes with every other filter (`tag`, `metadata`, date range, ...) exactly like `search` does — those narrow the candidate set FIRST, then ranking runs over just that set. The note\'s name is compared along with its content. Long notes are chunked internally and ranked by their BEST-matching section, so a match buried in one part of a long note still surfaces the whole note. Results carry a `score` field — cosine similarity in `[-1, 1]` (typically 0.2–0.9), NOT the same scale as `search`\'s bm25 `score`; also sent as `similarity`, the name hybrid search uses for it.',
          },
          semantic: {
            type: "boolean",
            description:
              'EXPERIMENTAL. Opt into vector ranking via `near_text` (required when true). No embedding provider configured, or the vault hasn\'t finished indexing, is reported HONESTLY — never a silent fallback to keyword search: a provider-less vault throws a structured `semantic_unavailable` error; a mid-backfill vault returns real (possibly partial) results plus an `embeddings_pending` warning naming how many candidate notes aren\'t embedded yet.',
          },
          metadata: {
            type: "object",
            description: "Filter by metadata values. Each value is either a primitive (exact match by JSON type, so `{done: true}` and `{streak: 4}` find a stored boolean and number; a stored string that reads the same also matches, but a string filter like `{streak: \"4\"}` finds only the string) or an operator object: `{eq|ne|gt|gte|lt|lte|in|not_in|exists: value}`. Operators work on any field: an indexed one (declared `indexed: true`) routes through its B-tree index, any other is read in full and the reply warns `scan`. `{exists: false}` finds notes that lack the field (e.g. meetings with no follow_up). Multiple operators on one field AND together (e.g. `{gt: 5, lt: 10}`). `in`/`not_in` take arrays; `exists` takes a boolean.",
          },
          created_by: { type: "string", description: "Write-attribution filter (vault#298): only notes whose FIRST write was attributed to this principal (a JWT subject, an operator/token label, or `<key name>:<id>` for a key writing on behalf of someone). Exact match; indexed. Legacy/unattributed notes (NULL) never match." },
          last_updated_by: { type: "string", description: "Write-attribution filter (vault#298): only notes whose MOST RECENT write was attributed to this principal. Exact match; indexed." },
          created_via: { type: "string", description: "Write-attribution filter (vault#298): only notes FIRST written through this interface/channel — e.g. `mcp`, `key:<name>` (a named key), `surface:<name>`, `agent:<id>`, `nostr:<64-hex-pubkey>`, `operator`, `api`. `nostr:<pubkey>` (vault#698) is the Nostr key that SIGNED the request, and is the axis that tells two agents apart when they share one hub user (`created_by`). Emitted by BOTH doors — self-hosted hub (parachute-hub#937) and cloud (parachute-cloud#277). Exact match; indexed." },
          last_updated_via: { type: "string", description: "Write-attribution filter (vault#298): only notes whose MOST RECENT write came through this interface/channel — same vocabulary as `created_via`, including `nostr:<64-hex-pubkey>` for the signing key. Exact match; indexed." },
          order_by: { type: "string", description: "Sort by an indexed metadata field instead of `created_at`. Field must be declared `indexed: true`; errors otherwise. Two special values need no declaration: `link_count` sorts by visible link DEGREE (both-directions row count, counting only edges whose endpoints are visible under tag scope), matching the `include_link_count` field; `updated_at` (vault#585) sorts on the integer `updated_at_ms` mirror column — correct on non-canonical/imported timestamps — with `id` as the tiebreaker. Direction is taken from `sort` (default 'asc'); for other fields `created_at` is appended as a stable tiebreaker." },
          since: { type: "string", description: "What changed since then: notes made OR edited at or after this time (ISO). Shorthand for `date_filter: { field: 'updated_at', from }`. For only the notes made since then, use `date_from`." },
          date_from: { type: "string", description: "Start date (ISO, inclusive). Filters on `created_at` (vault ingestion time), so it misses edits to older notes; for what changed, use `since`. Shorthand for `date_filter: { field: 'created_at', from }`." },
          date_to: { type: "string", description: "End date (ISO, exclusive). Filters on `created_at` (vault ingestion time). Shorthand for `date_filter: { field: 'created_at', to }`." },
          date_filter: {
            type: "object",
            properties: {
              field: { type: "string", description: "Field to filter on. Defaults to `created_at` (vault ingestion time). `updated_at` is also recognized as a real column — use it for incremental rebuilds (\"what changed since X\"). Any other field must be declared `indexed: true` in a tag schema — same contract as metadata operator queries and `order_by`." },
              from: { type: "string", description: "Inclusive lower bound (ISO date)." },
              to: { type: "string", description: "Exclusive upper bound (ISO date)." },
            },
            description: "Generalized date-range filter. Use this when the date that matters is the *content* date (e.g. an email's received date, a meeting's scheduled date) rather than the vault ingestion time, or when paging by `updated_at` for incremental rebuilds. Mutually exclusive with the top-level `date_from` / `date_to` shorthand.",
          },
          aggregate: {
            type: "object",
            properties: {
              group_by: { type: "string", description: "What to group by: an indexed metadata field name (declared `indexed: true` in a tag schema; aggregate refuses any other with FIELD_NOT_INDEXED, and so does a `metadata` operator or `date_filter` beside it, though a plain list scans them), or the special value \"tag\" to group by tag membership. Under \"tag\", a note carrying N of the tags present in the filtered result set contributes to N separate groups (a membership rollup, not a partition). Optional when op is \"count\" — omit it for a single filtered-total row `{group: null, value: N}` (vault#626). Required for \"sum\"." },
              op: { type: "string", enum: ["count", "sum"], description: "\"count\": number of matching notes per group, or the filtered total when group_by is omitted. \"sum\": sum of `field` per group." },
              field: { type: "string", description: "Required when `op` is \"sum\"; ignored for \"count\". Must be an indexed metadata field with a numeric storage type (declared `type: \"integer\"` or `type: \"boolean\"` — the only indexable numeric shapes; a bare `type: \"number\"` field is never indexed and a TEXT-backed field can't be summed)." },
            },
            required: ["op"],
            description: "Aggregation / rollup mode. Every OTHER filter above (tag, metadata, date range, write-attribution, ...) is applied FIRST, exactly as a normal query would; the matching notes are then grouped and the response becomes `[{group, value}]` instead of note rows — one row per group, `value` is the count/sum. Omit `group_by` with `op: \"count\"` for a filtered total (`[{group: null, value: N}]`, including `value: 0` on an empty match). A note whose group_by value is absent collects into one `{group: null, value: ...}` row rather than being dropped. Mutually exclusive with `search`, `cursor`, and `semantic`; composes with `near` (neighborhood ids scope the rollup first; see `near`). Tag-scoped sessions see the SAME visibility enforcement as every other read — the rollup is computed only over notes the token can see.",
          },
          near: {
            type: "object",
            properties: {
              note_id: { type: "string", description: "Anchor note ID, path, or (fallback) H1 title" },
              depth: { type: "number", description: "Max hops from anchor (default 2, max 5)" },
              relationship: { type: "string", description: "Only follow links with this relationship" },
              direction: { type: "string", enum: ["inbound", "outbound", "both"], description: "both (default) | inbound = notes that link TO the current note (e.g. children via parent) | outbound = notes the current note links to" },
              then: {
                type: "object",
                properties: {
                  depth: { type: "number", description: "Max hops for the second walk (default 1, max 5)" },
                  relationship: { type: "string", description: "Only follow links with this relationship in the second walk" },
                  direction: { type: "string", enum: ["inbound", "outbound", "both"], description: "Direction of the second walk (default both)" },
                },
                description: "Optional second hop: walk again from EVERY note in the first neighborhood (anchor included); the result is the notes the second walk reaches (anchor/subtree excluded unless re-reached). E.g. first walk = node subtree via parent/inbound, then = tasks whose `node` link points into it (relationship node, direction inbound). Tag-scope wall applies at every hop of both walks.",
              },
            },
            required: ["note_id"],
            description: "Scope results to notes within N hops of an anchor note. Composes with `aggregate` (rollup over the neighborhood). A tag-scoped token cannot anchor on a note it cannot see.",
          },
          versions: {
            type: "object",
            properties: {
              note_id: { type: "string", description: "Note ID or path" },
              version_ix: { type: "integer", minimum: 0 },
              origin: { type: "string", enum: ["git-import"] },
              import_ix: { type: "integer", minimum: 0 },
              limit: { type: "integer", minimum: 0, maximum: 200 },
              offset: { type: "integer", minimum: 0 },
            },
            required: ["note_id"],
            oneOf: [
              { required: ["origin", "import_ix"], not: { required: ["version_ix"] } },
              { not: { anyOf: [{ required: ["origin"] }, { required: ["import_ix"] }] } },
            ],
            description: "Read note history; mutually exclusive with id, search, near, cursor, aggregate, and semantic. Tag-scoped sessions see the SAME visibility enforcement as every other read — a note outside the token's tag scope answers `not_found`, and a deleted note's history is not readable by a scoped session at all. Deleted-note history is also unavailable to unscoped MCP sessions; restore is REST-only.",
          },
          sort: {
            type: "string",
            enum: ["asc", "desc"],
            description:
              'Sort by created_at. Under a structured query this is the only ordering (default "asc"). Under `search` (vault#551): omit for FTS5 relevance ranking (default, unchanged) — pass "asc"/"desc" to EXPLICITLY switch to created_at ordering instead of relevance.',
          },
          limit: { type: "number", description: "Max results (default 50, at most 1000: a larger limit returns 1000 with a `limit_clamped` warning; page with `cursor` for more)" },
          offset: { type: "number", description: "Pagination offset (default 0)" },
          cursor: {
            type: "string",
            description:
              "Opaque cursor for 'since last checked' agent loops (vault#313). Bootstrap flow (vault#550): FIRST call passes `cursor: \"\"` (empty string) — this opts into cursor mode with no watermark yet and the response comes back as `{notes, next_cursor}`. Persist `next_cursor` and pass it back verbatim as `cursor` on every SUBSEQUENT call to receive only notes created or updated since the prior page. Omitting `cursor` entirely (not passing the key at all) is a DIFFERENT thing — a plain one-shot list with no cursor envelope and no way to resume; use that when you don't want pagination at all. The cursor binds to the query's filters (tag, path, metadata, etc.); changing them between calls returns a structured `cursor_query_mismatch` error, and a malformed/expired cursor returns `cursor_invalid` naming the bootstrap flow again. Pagination via cursor orders results by `updated_at ASC` and is mutually exclusive with `order_by` and `sort: \"desc\"`.",
          },
          include_content: { type: "boolean", description: "Include note content (default: true for single, false for list)" },
          content_offset: {
            type: "number",
            description:
              "Byte offset (UTF-8) into note content to start reading from (default 0). For reading a note too large for one response: pass the previous response's `content_next_offset` here to continue. An offset landing mid-codepoint is aligned DOWN to the codepoint's leading byte (chained `content_next_offset` values are always aligned); the effective start is echoed back as `content_offset` on the response. Requires content in the response — errors when combined with include_content=false (or a list query without include_content=true).",
          },
          content_length: {
            type: "number",
            description:
              `Maximum bytes (UTF-8) of note content to return (minimum ${MIN_CONTENT_LENGTH}). When this or content_offset is set, the returned \`content\` is the byte slice and the response gains \`content_offset\` (effective start), \`content_total_length\` (full content size in bytes), and \`content_next_offset\` (pass back as content_offset to continue; null when the slice reaches the end). Slices end on a UTF-8 codepoint boundary, so a slice may be up to 3 bytes under the budget — never over. Concatenating the slices from offset 0 through content_next_offset=null reconstructs the content byte-for-byte. On list queries the same window applies to each note's content independently. When expand_links=true the range applies to the returned (expanded) content.`,
          },
          lines: {
            type: "object",
            properties: { from: { type: "integer", minimum: 1, description: "First line (default 1)" }, to: { type: "integer", minimum: 1, description: "Last line, inclusive (default: the last)" } },
            description: "With `id`: read these lines of the note's content, as a file is read. The reply carries `lines: {from, to, total, text}` and `body_rev` (the body's revision hash) instead of `content`: `text` is one `<n>\\t<line>` per line (the number and tab are not part of the note), `total` the note's line count. Lines are numbered from 1 and split on line breaks. A range past the end returns the lines there are. Only `from` and `to` are taken; not combinable with `expand_links`. Read the lines you mean to change, then edit them with `update-note`'s `content_edit` by `old_text` or by line number (passing `body_rev` as `if_body_rev`). For a text with no line breaks (one very long line), read a byte window with `content_offset`/`content_length` instead.",
          },
          find: { type: "string", description: "With `id`: search inside this one note. Plain text, letter case ignored. The reply carries `found: {count, lines, total, text}` and `body_rev` instead of `content`: `lines` the matching line numbers (the first 50; `more: true` when there are more), `text` those lines numbered with `context` lines each side, `--` between blocks (a line over 400 characters is cut short). Nothing found comes with a `hint`. Not combinable with `expand_links`. `lines: {from, to}` beside it narrows the search to that range. To search across notes use `search`." },
          context: { type: "integer", minimum: 0, maximum: 5, description: "With `find`: lines of context each side of a match (default 1, at most 5)." },
          include_metadata: {
            oneOf: [
              { type: "boolean" },
              { type: "array", items: { type: "string" } },
            ],
            description: "Control metadata in response: true (all, default), false (none), or array of field names to include",
          },
          include_links: { oneOf: [{ type: "boolean" }, { type: "object", properties: { direction: { type: "string", enum: ["out", "in"] }, relationship: { type: "string" }, via: { type: "string", enum: ["body", "field", "direct"] }, limit: { type: "number" }, offset: { type: "number" }, context: { type: "boolean" } } }], description: "A note's links (default: none). `true` on one note: `links: {out, in}`, each a list of groups `{relationship, via, count, more?, items}` (via: body = a [[link]] in the text, field = a field's value, direct = added with `links`). A group counts up to 100 (`more: true` past that) and shows 5 items `{id, path, types?, metadata?}`, or `{href, label?}` for a link out of the vault; at most 12 groups each way, the rest summed in `also`; `more: true` on the whole when the read stopped at 2,000 links. `true` on a list: each note's first 5 links each way as items with `relationship` and `via`, no counts. An object `{direction: \"out\"|\"in\", relationship?, via?, limit? (default 20, at most 100), offset?, context?}`: one page of that slice, `{items, next_offset?, more?}` (`more: true`: the read stopped before the page filled); `context: true` adds the line of text a body link sits in; `limit: 0` gives the counts only. For the notes around one note use `near`, for the route between two use `path_between`." },
          include_broken_links: { type: "boolean", description: "Include each note's dangling outbound links as `broken_links: [{target, relationship}]` (default: false; vault#555). `target` is the unresolved path/title the [[wikilink]] or structured `links` entry named; `relationship` is \"wikilink\" for content-parsed links or the caller's own relationship string for a structured link. Empty array when the note has none. One batched query per request regardless of page size — mirrors `has_broken_links` (same backing table) and `include_links`. For a TAG-SCOPED session this also lists a target whose candidates are all out of scope, including a content wikilink resolved to an invisible note (vault#239, vault#714). Resolved structured links to invisible targets are suppressed but not named as broken: the hidden target must not be disclosed." },
          include_ambiguous_links: { type: "boolean", description: "Include each note's ambiguous outbound links as `ambiguous_links: [{target, relationship, candidate_count}]` (default: false; vault#581). `target` is the path/title the [[wikilink]] or structured `links` entry named; `relationship` is \"wikilink\" for content-parsed links or the caller's own relationship string; `candidate_count` is how many notes it matched. For a TAG-SCOPED session the candidates are re-counted within the session's scope, and a target with fewer than two visible candidates is omitted — a scoped reader gets exactly what an unscoped one would get on a vault holding only the notes it can see. Empty array when the note has none. One batched query per request regardless of page size — mirrors `has_ambiguous_links` (same backing table) and `include_broken_links`." },
          include_link_count: {
            type: "boolean",
            description:
              "Include the note's link DEGREE as a `linkCount` field, without hauling the link objects (default: false). Degree is a raw row count: outbound (source) + inbound (target). A self-loop counts as 2. Cheap COUNT over indexes; batched once per request. For a tag-scoped token, only edges with BOTH endpoints visible count, in every direction; a visible self-loop still counts as 2. Scoped counts select neighbour ids over the same indexes; unscoped counts are unchanged.",
          },
          link_count_direction: {
            type: "string",
            enum: ["both", "outbound", "inbound"],
            description:
              "Which edges `include_link_count` counts: both (default), outbound only (source_id), or inbound only (target_id). For tag-scoped tokens only edges with both endpoints visible count in all three directions, and order_by=link_count ranks by that same visible both-directions degree.",
          },
          include_attachments: { type: "boolean", description: "Include attachment records (default: false)" },
          expand_links: { type: "boolean", description: "Inline [[wikilinks]] in returned content (default: false). Has no effect if content is not included (e.g., default list mode with include_content=false); wikilinks inside fenced or inline code are not expanded." },
          expand_depth: { type: "number", description: "Recursion depth for link expansion (default 1, max 3). Only meaningful in 'full' mode — 'summary' mode does not recurse." },
          expand_mode: { type: "string", enum: ["full", "summary"], description: "Expansion rendering: 'full' inlines the linked note's content, 'summary' inlines metadata.summary — falling back to the note's opening paragraph when no metadata.summary exists. Default: 'full'." },
        },
      },
      condition: "core",
    },
    {
      name: "create-note",
      requiredVerb: "write",
      description: `Create one or more notes. Pass a single note's fields directly, or pass a \`notes\` array for batch creation. Each note accepts content, path, metadata, tags, links, and created_at.

**Path-conflict handling** — \`if_exists: "error"|"ignore"|"update"|"replace"\` (vault#555, default \`"error"\`): what to do when the note's \`path\` already names an existing note.
- \`"error"\` (DEFAULT — unchanged behavior): the write is rejected with a \`path_conflict\` error (409); nothing is mutated.
- \`"ignore"\`: return the existing note UNCHANGED — no error and no mutation of any kind (content/metadata/tags/links untouched; no schema-default backfill runs either). Response carries \`existed: true\`. The idempotent-retry primitive: a crash-replay or the losing side of a create-race gets back the same note a first-time caller would have created, safely, any number of times.
- \`"update"\`: merge this payload into the existing note — \`content\` (if provided) fully replaces the existing content, exactly like \`update-note\`'s \`content\` field (omit to leave it untouched); \`metadata\` (if provided) is RFC-7386 merged — existing keys preserved, incoming keys overwrite, an incoming \`null\` value deletes a key — same semantics as \`update-note\`; \`tags\`/\`links\` (if provided) are ADDED to the existing set (union — nothing already there is removed). Response carries \`existed: true\`.
- \`"replace"\`: overwrite \`content\` and \`metadata\` WHOLESALE — \`content\` becomes exactly the incoming value (or \`""\` if omitted) and \`metadata\` becomes exactly the incoming object (or \`{}\` if omitted), NOT merged, so a prior metadata key absent from this payload is dropped. \`tags\`/\`links\` stay additive (same union behavior as \`"update"\`) — a replace targets the free-form fields, not the taxonomy/graph, so it can't silently orphan links or detach tags the caller didn't mention. The note's \`id\` and \`created_at\` are preserved either way.

A note's response carries \`existed\` (true/false) whenever ITS \`if_exists\` was one of \`"ignore"\`/\`"update"\`/\`"replace"\` — \`true\` when the collision branch fired, \`false\` when a normal fresh insert happened instead (including when \`path\` was never set, so there was nothing to conflict with — \`if_exists\` is a no-op without a \`path\`, but still reports \`existed: false\`). Absent entirely under the default \`"error"\` mode — a plain create-note call's response shape is byte-identical to before this feature. Batch-aware, per-item (like \`if_missing\` on \`update-note\`): set \`if_exists\` inside each \`notes[]\` entry — a top-level \`if_exists\` alongside a \`notes\` array is NOT inherited by items that omit their own (it only takes effect on the single-note form, where \`params\` IS the one item).

**Batch summary** — pass \`summary: true\` (batch/\`notes\` calls only; ignored on a single-note call) to receive a compact \`{created, ids, failed}\` shape instead of N full note objects: \`created\` counts items that resulted in a BRAND-NEW insert (excludes \`if_exists\` collisions); \`ids\` lists every resulting note id in item order (fresh creates AND \`existed\` hits alike); \`failed\` is reserved for future partial-batch-failure reporting — today a batch create is all-or-nothing (any thrown error aborts and rolls back the WHOLE call, same with or without \`summary\`), so it's always \`[]\`.`,
      inputSchema: {
        type: "object",
        properties: {
          // Single note fields
          content: { type: "string", description: "Note content (markdown). Wikilinks like [[Target]] auto-resolve." },
          path: { type: "string", description: "Note path (e.g., 'Projects/README')" },
          extension: { type: "string", description: "File extension (vault#328). Default \"md\". Use \"csv\"/\"yaml\"/\"json\"/\"mdx\"/etc. for non-markdown notes. Lowercase alphanumeric, 1–16 chars; no '.' or '/'. The \"parachute\" prefix is reserved." },
          metadata: { type: "object", description: "Metadata fields" },
          tags: { type: "array", items: { type: "string" }, description: "Tags to apply" },
          links: {
            type: "array",
            items: {
              type: "object",
              properties: {
                target: { type: "string", description: "Target note ID, path, or (fallback) H1 title" },
                href: { type: "string", description: "A link out of the vault instead of `target`: a URI with a scheme (https://…, mailto:…, doi:…), not javascript:, data:, vbscript: or file:. Kept as written." },
                label: { type: "string", description: "With `href`: the link's text." },
                relationship: { type: "string", description: "What the link means, as a kebab-case verb phrase read from this note to the target (Maya `mentors` Jonas; a note `part-of` a project). The names the vault already uses fit best. A `[[wikilink]]` in the content is already a link (relationship \"wikilink\"): a mention needs no entry here." },
                metadata: { type: "object", description: "Facts about the link itself (since, role), kept on the link. Adding a link that exists merges these into its facts; null deletes a key." },
              },
              required: ["relationship"],
            },
            description: "Links to create from this note (each with `target`, or `href` for a link out). `target` resolves with the SAME semantics as a [[wikilink]] (vault#555) — ID, then exact path, then basename, then (only on a clean miss, and only when exactly one note matches) an H1-title fallback. A target created LATER in the same `notes` batch, or by a future call, resolves automatically (queued + backfilled) — the response carries an `unresolved_link` warning naming the target in the meantime; never silently dropped.",
          },
          created_at: { type: "string", description: "ISO timestamp (defaults to now)" },
          if_exists: {
            type: "string",
            enum: ["error", "ignore", "update", "replace"],
            description: "What to do when `path` already names an existing note (vault#555). See the tool description for the full contract of each mode. Default \"error\" — unchanged path_conflict behavior.",
          },
          if_skills_rev: {
            type: "string",
            description: "Skills revision precondition (from GET /api/skills). Rejects with a `skills_changed` conflict when the vault's skills revision does not match.",
          },
          summary: {
            type: "boolean",
            description: "Batch calls only (a `notes` array): return a compact `{created, ids, failed}` shape instead of N full note objects. See the tool description. Ignored on a single-note call.",
          },
          // Batch
          notes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                content: { type: "string", description: "Optional — defaults to \"\" (vault#555 fix: this item's schema previously marked it `required`, but it was never enforced; an empty-content batch item has always succeeded)." },
                path: { type: "string" },
                extension: { type: "string", description: "File extension (vault#328). See top-level docs." },
                metadata: { type: "object" },
                tags: { type: "array", items: { type: "string" } },
                links: { type: "array" },
                created_at: { type: "string" },
                if_exists: { type: "string", enum: ["error", "ignore", "update", "replace"], description: "Per-item: see top-level `if_exists` docs. Each batch item carries its own setting." },
              },
            },
            description: "Array of notes for batch creation",
          },
        },
      },
      condition: "core",
    },
    {
      name: "update-note",
      requiredVerb: "write",
      description: `Update one or more notes. Accepts ID, path, or (fallback, only when id/path both miss and exactly one note matches) its H1 title. Supports content, path, metadata updates plus tag and link mutations.

- Three content-modification modes (mutually exclusive):
  - \`content\` — full replace.
  - \`append\` / \`prepend\` — atomic concatenation at the SQL layer. Multiple agents appending to the same note never overwrite each other. No separator is added; include trailing/leading whitespace yourself if needed. May be combined with each other.
  - \`content_edit: { old_text, new_text }\` — surgical find-and-replace. \`old_text\` must occur exactly once; zero or multiple matches return an error. Add surrounding context to disambiguate, or pass \`replace_all: true\` to change every occurrence.
  - \`content_edit: { from, to, text }\` — replace the lines \`from\`..\`to\` (numbered from 1, as \`query-notes {id, lines}\` shows them) with \`text\`; \`text: ""\` removes them; \`to\` defaults to \`from\`; \`to: from - 1\` replaces nothing and adds \`text\` before line \`from\` (\`from\`: last line + 1 adds at the end). The new lines get the note's own line ending. An edit by line number needs \`if_body_rev\`, the \`body_rev\` that came with the lines (\`force\` and \`if_updated_at\` don't cover it: a transcript or trigger can move lines without moving \`updatedAt\`), so a line that moved since the read is never overwritten.
  - \`content_edit: [ … ]\` — several of either kind in one call (up to 100). Each is located in the content as it was before the call, so their order doesn't matter and line numbers don't shift between them; edits that touch the same text are refused (\`content_edit_overlap\`); all are applied or none.
  - Every \`content_edit\`, \`append\` and \`prepend\` reply carries \`changed: [{from, to, text}]\` (the lines each edit left, numbered, with one line of context each side; a long block shows its first and last lines, a line over 400 characters is cut short) \`total_lines\` and the new \`body_rev\` (for the next edit by line number), so the edit can be checked without reading the note again. A \`content_edit\` reply also has \`replaced\` (how many places changed), \`changed_more: true\` when more places changed than the 40 blocks \`changed\` shows, and \`lines_shifted\` (how many lines the content grew or shrank by) when its line count moved: line numbers read earlier are then stale below the first change, so read again before another edit by line number.
- \`tags: { add: ["x"], remove: ["y"] }\` — add/remove tags
- \`links: { add: [{ target (or href), relationship, metadata? }], remove: [{ target (or href), relationship? }], point: [{ words, target }] }\` — add/remove links (\`metadata\`: facts about the link itself); \`point\` says which note a body link's words mean
- A removed link goes wherever it lives: a body link loses its \`[[brackets]]\`, a field link its value.
- For batch: pass a \`notes\` array, each with an \`id\` field.
- **Optimistic concurrency is required by default.** Pass \`if_updated_at\` with the note's \`updatedAt\` as you last read it — the update is rejected with a conflict error if the note has changed since. Re-read, reconcile, and retry. To skip the safety check (e.g. bulk migration), pass \`force: true\` instead; the update then runs unconditionally. \`force\` only waives the *requirement to supply* \`if_updated_at\` — if you pass both, the precondition you supplied still applies and a mismatch returns a conflict error. \`append\` / \`prepend\` only updates are exempt from the precondition (no-conflict-by-design); an append or prepend that also changes links, metadata, tags, types or the path needs it like any other change. **Batch default (vault#554):** a top-level \`force\` and/or \`if_updated_at\` alongside a \`notes\` array applies as the DEFAULT for every item that doesn't set its own — e.g. \`{force: true, notes: [{id: "a", content: "..."}, {id: "b", content: "...", if_updated_at: "..."}]}\` forces item "a" but still enforces the precondition on item "b" (its own \`if_updated_at\` wins). Per-item values always take precedence over the top-level default.
- **Idempotent upsert via \`if_missing: "create"\`** — when the note doesn't exist, create it from this same payload (content/path/tags/metadata become the create fields; OC precondition skipped — nothing to conflict with). Response carries \`created: true\`. Useful for nightly sync loops that don't know ahead of time whether the note exists. Default \`"fail"\` (current behavior — missing note errors). See vault#309.
- \`include_content\` (default \`true\`) — set \`false\` to receive a lean index shape (\`id\`, \`path\`, \`createdAt\`, \`updatedAt\`, \`createdBy\`, \`createdVia\`, \`lastUpdatedBy\`, \`lastUpdatedVia\`, \`tags\`, \`metadata\`, \`byteSize\`, \`preview\`, \`displayTitle\`) instead of full content. Useful for agents making frequent small edits to large notes (e.g. via \`append\` or \`content_edit\`) where re-receiving the body is the dominant cost. \`validation_status\` is preserved on the lean shape when present. \`displayTitle\` is the note's first non-empty content line (heading markers stripped, ~120 chars max), \`null\` when content is empty — never stored, computed fresh from content already in hand.

Write-attribution (vault#298): every result carries \`createdBy\`/\`createdVia\` (the principal + interface of the first write) and \`lastUpdatedBy\`/\`lastUpdatedVia\` (the most recent write). NULL on notes written before attribution existed. Filter on them with \`created_by\`/\`last_updated_by\`/\`created_via\`/\`last_updated_via\`. When the write was signed with a Nostr key (the hub's NIP-98 door), the \`*Via\` value is \`nostr:<64-hex-pubkey>\` — \`createdBy\` stays the hub USER, so the pubkey is what distinguishes two agents sharing that user.`,
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Note ID, path, or (fallback, only when id/path both miss and exactly one note matches) its H1 title" },
          content: { type: "string", description: "New content (full replace). Mutually exclusive with `append`/`prepend` and `content_edit`." },
          append: { type: "string", description: "Text to append to the end of the note. Atomic at the SQL layer — concurrent appends are safe. Mutually exclusive with `content` and `content_edit`. No precondition required." },
          prepend: { type: "string", description: "Text to prepend to the start of the note. Atomic at the SQL layer. Mutually exclusive with `content` and `content_edit`. May combine with `append`. No precondition required." },
          content_edit: {
            oneOf: [CONTENT_EDIT, { type: "array", items: CONTENT_EDIT, minItems: 1, maxItems: 100 }],
            description: "One edit or a list (all applied or none): `{old_text, new_text, replace_all?}` finds exact text (once, unless `replace_all`); `{from, to, text}` replaces those lines (needs `if_body_rev`). Errors if `old_text` is not found or matches multiple locations, or if two edits overlap. Mutually exclusive with `content` and `append`/`prepend`. See the tool description.",
          },
          path: { type: "string", description: "New path" },
          extension: { type: "string", description: "Change the note's file extension (vault#328). Allowed but caller-owned — you're responsible for content validity if you switch a non-empty note's extension. Lowercase alphanumeric, 1–16 chars; \"parachute\" prefix reserved." },
          metadata: { type: "object", description: "Metadata to merge (keys are merged, not replaced wholesale). A value of `null` deletes that key (RFC 7386 merge-patch) — e.g. `{\"new_key\": \"v\", \"old_key\": null}` renames in one call. Omitting a key preserves its existing value." },
          created_at: { type: "string", description: "New created_at timestamp" },
          if_updated_at: { type: "string", description: "Optimistic concurrency check: the note's `updatedAt` as you last read it. Rejects with a conflict error if the note has been modified since. Required unless `force: true` is set, the call is `append`/`prepend`-only, or a body-only edit carries `if_body_rev`." },
          if_body_rev: { type: "string", description: "Body-revision concurrency check (core #200): the `body_rev` returned by a `lines`/`find` read or a prior edit reply. Rejects with a `conflict` error if the body changed since — including machine writes (transcripts, triggers) that leave `updatedAt` untouched. Required for line-number edits (`{from, to, text}`); `force` and `if_updated_at` alone don't cover them." },
          if_skills_rev: { type: "string", description: "Skills revision precondition (from GET /api/skills). Rejects with a `skills_changed` conflict when the vault's skills revision does not match." },
          force: { type: "boolean", description: "Waive the *requirement to supply* `if_updated_at` and run the update unconditionally. Use only for bulk migrations or scripted writes where concurrency is known-safe. Note: this does not override an `if_updated_at` you actually pass — if you supply both, the precondition still applies and a mismatch returns a conflict error." },
          if_missing: { type: "string", enum: ["fail", "create"], description: "What to do when the note (by `id`/path) doesn't exist. `\"fail\"` (default) — error, current behavior. `\"create\"` — create the note from this same payload (content/path/tags/metadata become the create fields; the response carries `created: true`). Skips the `if_updated_at` precondition on the create branch (nothing to conflict with). Idempotent for sync loops that don't know ahead of time whether the note exists. See vault#309." },
          state_transition: {
            type: "object",
            properties: {
              field: { type: "string", description: "Metadata field to transition." },
              from: { description: "Required current value. The transition only commits if the field currently equals this. A missing field is a conflict; pass `null` to match a field that is absent or explicitly null." },
              to: { description: "New value to set when the `from` precondition holds." },
            },
            required: ["field", "from", "to"],
            description: "Atomic compare-and-set state transition (vault#299). If the metadata `field` currently equals `from`, set it to `to` and commit; otherwise the write is rejected with a `transition_conflict` error (a missing field counts as a conflict; `from: null` matches absent-or-null). A transition-ONLY update needs no `if_updated_at`/`force` — the compare-and-set is the precondition. Combinable with other field updates (they land in the same atomic UPDATE), but a combined call still needs `if_updated_at`/`force` for the OTHER fields — the CAS only guards the transitioned field. Use this to advance a state machine race-safely in one round trip instead of read → check → conditional update.",
          },
          tags: {
            type: "object",
            properties: {
              add: { type: "array", items: { type: "string" } },
              remove: { type: "array", items: { type: "string" } },
            },
            description: "Tags to add/remove",
          },
          links: {
            type: "object",
            properties: {
              add: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    target: { type: "string", description: "Target note ID, path, or (fallback) H1 title" },
                    href: { type: "string", description: "A link out of the vault instead of `target`: a URI with a scheme (https://…, mailto:…, doi:…), not javascript:, data:, vbscript: or file:. Kept as written." },
                    label: { type: "string", description: "With `href`: the link's text." },
                    relationship: { type: "string", description: "A kebab-case verb phrase read from this note to the target (`mentors`, `part-of`); names already in use fit best. A relationship that is a field of this note (a reference field, or a field holding links) is refused (`link_is_field`) with the update that writes it in the field." },
                    metadata: { type: "object", description: "Facts about the link itself (since, role). Re-adding an existing link merges these; null deletes a key." },
                  },
                  required: ["relationship"],
                },
              },
              remove: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    target: { type: "string", description: "Target note ID, path, or (fallback) H1 title; or the words a waiting link was written with" },
                    href: { type: "string", description: "A link out, by its URI" },
                    relationship: { type: "string", description: "Only links of this relationship (any when left out)" },
                  },
                },
              },
              point: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    words: { type: "string", description: "The words of a [[link]] in the body" },
                    target: { type: "string", description: "The note they mean (ID, path or title)" },
                  },
                  required: ["words", "target"],
                },
                description: "Say which note a body link's words mean: `[[Ada]]` becomes `[[People/Ada|Ada]]`, so the text reads the same. For words that name two notes (an `ambiguous_link`), or the wrong one. Words not in the body, or a target that isn't one note or has no path or title a link here can name it by, come back as a `link_not_pointed` warning.",
              },
            },
            description: "Links to add/remove. A link lives where it was written: in the body as [[words]], in a field, or in the note's own list (`add`). `remove` takes it out wherever it lives: a body link loses its brackets (the words stay), a field link its value, a listed link its entry. `add[].target` resolves with the SAME semantics as a [[wikilink]] (vault#555) — ID, then exact path, then basename, then (only on a clean miss, and only when exactly one note matches) an H1-title fallback — and lazily backfills (queued) when the target arrives later; the response carries an `unresolved_link` warning naming the target in the meantime, never a silent drop. `add[].target` resolves with the SAME semantics as a [[wikilink]] (vault#555) — ID, then exact path, then basename, then (only on a clean miss, and only when exactly one note matches) an H1-title fallback — and lazily backfills (queued) when the target arrives later; the response carries an `unresolved_link` warning naming the target in the meantime, never a silent drop.",
          },
          include_content: {
            type: "boolean",
            description: "Response shape opt-out. Default `true` (returns the full Note with content); on `update-record` over MCP a call that edits in place (`content_edit`, `append`, `prepend`) defaults to `false` and answers with the `changed` lines. Set `false` to receive the lean index shape (drops `content`, adds `byteSize`, a whitespace-collapsed `preview`, and a computed `displayTitle`). `validation_status` is preserved on the lean shape when present. Applies uniformly to single and batch responses.",
          },
          include_links: {
            type: "boolean",
            description: "Echo the note's links on the response, grouped each way as `query-notes {include_links: true}` gives them (vault feedback #8). Links are *also* echoed automatically whenever the update itself mutated links (`links.add`/`links.remove`/`links.point`), so you rarely need to set this — its purpose is to fetch the current link set on an update that didn't touch links. Default: `false` (and absent from the response unless mutated or requested). Mirrors `query-notes`'s `include_links`. This top-level flag applies to the single-note form only; for a batch, set `include_links` on each note object in `notes` (a top-level `include_links` is ignored when `notes` is present).",
          },
          replace_fields: {
            type: "array",
            items: { type: "string" },
            description: "Top-level field names to replace whole instead of deep-merging under RFC 7386 JSON Merge Patch",
          },
          // Batch
          notes: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                content: { type: "string" },
                append: { type: "string" },
                prepend: { type: "string" },
                content_edit: {
                  type: "object",
                  properties: {
                    old_text: { type: "string" },
                    new_text: { type: "string" },
                  },
                  required: ["old_text", "new_text"],
                },
                path: { type: "string" },
                extension: { type: "string", description: "Change the note's file extension (vault#328). See top-level docs." },
                metadata: { type: "object" },
                replace_fields: { type: "array", items: { type: "string" } },
                created_at: { type: "string" },
                if_updated_at: { type: "string", description: "Optimistic concurrency check for this item; rejects with a conflict error if the note has been modified since. Required unless `force: true` is set on this item, the item is `append`/`prepend`-only, or a body-only edit carries `if_body_rev`." },
                if_body_rev: { type: "string", description: "Body-revision concurrency check for this item (`body_rev` from a `lines`/`find` read or edit reply). Required for line-number edits." },
                force: { type: "boolean", description: "Waive the *requirement to supply* `if_updated_at` for this item. Does not override an `if_updated_at` you actually pass — a supplied precondition still applies and a mismatch conflicts." },
                if_missing: { type: "string", enum: ["fail", "create"], description: "Per-item: see top-level `if_missing` docs. Each batch item carries its own setting." },
                state_transition: {
                  type: "object",
                  properties: {
                    field: { type: "string" },
                    from: {},
                    to: {},
                  },
                  required: ["field", "from", "to"],
                  description: "Per-item compare-and-set state transition (vault#299). See top-level `state_transition` docs.",
                },
                tags: { type: "object" },
                links: { type: "object" },
                include_links: { type: "boolean", description: "Per-item: echo this item's links, grouped as query-notes' `include_links: true` gives them (vault feedback #8). Also implied when this item mutates links." },
              },
              required: ["id"],
            },
            description: "Array of note updates for batch",
          },
        },
      },
      condition: "core",
    },
    {
      name: "delete-note",
      // `write` — same destructive verb as update-note. Aaron's call
      // 2026-05-27: "delete- in write; right now the only admin gated
      // thing is tokens." Reserving `admin` for "operator-only
      // capabilities" (token mgmt + future config writes). A future
      // finer-grained model might split `vault:write:no-delete` for
      // genuinely append-only callers — gating WITHIN write rather
      // than promoting deletes out of it.
      requiredVerb: "write",
      description: "Delete a note and all its tags and links. Accepts ID, path, or (fallback, only when id/path both miss and exactly one note matches) its H1 title; or `ids`, a list (up to 500), all resolved before any is deleted, so a list naming a missing note deletes nothing. A delete keeps a version of the note (restorable from its history) unless `erase_history: true`, which also erases every saved version, so the vault itself has nothing left to restore (a git mirror, exports and backups keep their own copies); that needs the vault's admin scope, and with it an id may also be a note already deleted whose history is left (list them with REST `GET /api/history/deleted`). Returns `{deleted, id}` (plus `history_erased`) for `id`, `{deleted: <count>, results: [...]}` for `ids`.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "Note ID, path, or (fallback, only when id/path both miss and exactly one note matches) its H1 title" },
          ids: { type: "array", items: { type: "string" }, description: "Several notes (IDs or paths), instead of `id`; up to 500" },
          erase_history: { type: "boolean", description: "Also erase every saved version, so the vault can't restore the note (default false; a git mirror or backup keeps its own copy). Needs admin scope. Takes only an exact id or path." },
          if_skills_rev: { type: "string", description: "Skills revision precondition (from GET /api/skills). Rejects with a `skills_changed` conflict when the vault's skills revision does not match." },
        },
      },
      condition: "core",
    },
    {
      name: "list-tags",
      requiredVerb: "read",
      description: `List tags with usage counts. Each row carries \`count\` (notes carrying the EXACT tag) and \`expanded_count\` (vault#550 — distinct notes matching the tag OR any transitive descendant under the default subtypes expansion; use this to see a parent tag's true rollup when its notes are actually tagged with a more specific child). Pass \`tag\` to get a single tag's full record (description, fields, relationships, parent_names, timestamps) — errors with \`error_type: "tag_not_found"\` (plus a \`did_you_mean\` hint when a close match exists) if the tag has no identity row and no notes. Pass \`include_schema: true\` to include the full record for every tag. NOTE (vault#555): this list includes zero-membership tags (\`count: 0\` — a declared schema never yet applied, or a tag every note was since untagged from), so its length can run higher than \`vault-info\`'s stats \`tagCount\`, which counts only tags at least one note currently carries.`,
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Get details for a single tag" },
          include_schema: { type: "boolean", description: "Include full tag record (description, fields, relationships, parent_names, timestamps) for each tag (default: false)" },
          builtin: { type: "boolean", description: "List builder built-in types" },
          hidden: { type: "boolean", description: "List user hidden types" },
        },
      },
      condition: "core",
    },
    {
      name: "update-tag",
      // `admin` (was `write`) — this PR: update-tag defines a tag's SCHEMA
      // (description, indexed-field types, relationship vocabulary,
      // hierarchy parents), which every note carrying the tag inherits.
      // That's structure/taxonomy curation, not content authorship — the
      // same distinction that keeps content out of admin and structure out
      // of write. See the `generateMcpTools` doc comment above for the full
      // re-tier rationale + BREAKING note.
      requiredVerb: "admin",
      description: "Create or update a tag's identity row: description, indexed-field schemas, relationship-vocabulary map, and hierarchy parents. If the tag doesn't exist, it's created. Fields are merged (new keys added, existing keys replaced); relationships and parent_names are replaced wholesale when provided. Pass null for fields/relationships/parent_names to clear that column. See parachute-vault/docs/contracts/tag-data-model.md.",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Tag name" },
          description: { type: "string", description: "Human-readable description of what this tag means" },
          fields: {
            type: "object",
            description: 'Metadata fields notes with this tag should have. E.g., { "status": { "type": "string", "enum": ["active", "archived"], "strict": true, "default": "active" } }. Constraints are ADVISORY by default (violations surface as validation_status warnings; the write still succeeds). Mark a field `strict: true` to ENFORCE all its constraints — type + enum + required + cardinality flip to hard write rejections (vault#299). Mark a field `indexed: true` to make it queryable — an indexed field\'s TYPE is ALWAYS enforced (a type-mismatched write is REJECTED, independent of `strict`) because a bad-typed value silently poisons range-query ordering (vault#553).',
            additionalProperties: {
              type: "object",
              properties: {
                type: { type: "string", description: "Field type: string, boolean, integer, number, array, object, reference, date — all eight are accepted for storage + advisory validation; any OTHER value is rejected outright (error_type invalid_field_type, vault#555 — bundled with every other violation in the same call, see the `update-tag` tool description). Only string/integer/boolean/reference/date are INDEXABLE (see `indexed` below); declaring `indexed: true` with number/array/object is rejected (unsupported_indexed_type / invalid_indexed_field). `reference` is a DUAL-WRITE type (typed-reference-field): the value is stored + validated exactly like `string` (pass a note id, path, or title), AND create-note/update-note additionally resolve that value to a note and maintain a graph `links` edge from this note to it, with `relationship` set to the field name — kept in sync on every write that changes the field (a new value re-points the link; clearing the field drops it). A target that doesn't resolve yet is queued and backfills automatically, same as a structured `links` entry — see `docs/design/typed-reference-field.md`. `date` stores/validates exactly like `string`, but the value must be an ISO-8601 date (`2026-07-09`) or full timestamp (`2026-07-09T00:00:00.000Z`) — an unparseable value is a type_mismatch (advisory) or a rejected write (`strict: true` / `indexed: true`), same treatment as any other type mismatch. A full timestamp carrying an explicit `±HH:MM` offset is normalized to canonical UTC (`Z`-suffixed) on write — the offset is accepted, but not persisted verbatim — so indexed `date` fields sort/filter correctly under the TEXT comparison `gt`/`gte`/`lt`/`lte`/`date_filter`/`order_by` all use; a bare date (no time component) is left as-is." },
                description: { type: "string" },
                enum: { type: "array", items: { type: "string" }, description: "Allowed values. Does NOT auto-backfill — a note that omits this field stays without it unless `default` is also set (vault#553; the pre-0.7.0 behavior of silently defaulting to the first enum value is retired). Set `default` explicitly if you want backfill." },
                default: { description: "Explicit backfill value (vault#553) applied when a note gains this tag without setting the field. Must conform to this field's own `type` (and `enum`, if declared) — a non-conforming default is rejected (invalid_default / invalid_field_default) rather than silently stored. Omit entirely to leave the field ABSENT (not backfilled) on notes that don't set it — this is what makes `exists:false` a trustworthy \"never set\" query." },
                indexed: { type: "boolean", description: "When true, a generated column + index are maintained on notes.metadata.<field>, making it queryable via metadata operator objects and order_by. Global: all tags declaring the field must agree on both type and indexed. Only string/integer/boolean/reference/date are indexable. Indexed ⇒ a type-mismatched write is HARD-REJECTED (schema_validation), not just warned — vault#553." },
                strict: { type: "boolean", description: "vault#299. Default false (advisory). When true, ALL of this field's declared constraints (type + enum + required + cardinality) are ENFORCED — a violating write is rejected with a schema_validation error, not just warned. All-or-nothing per field; free-form fields on a strict tag simply leave strict off. Note: `indexed: true` fields enforce their TYPE constraint regardless of this flag (vault#553)." },
                required: { type: "boolean", description: "vault#299. The field must be present + non-null on a note with this tag. Advisory unless `strict: true`." },
                target_types: { type: "array", items: { type: "string" }, description: "`reference` fields only. Opt-in target-type check: the referenced note must be of one of these types (or a subtype via parent_names). Mismatch → `target_tag_mismatch` warning (advisory) or schema_validation rejection when `strict: true`. A value that does not resolve to a note yet → advisory `unresolved_reference` only (never rejected; the queued forward-ref still backfills). `target_tags` is its old name, still taken." },
                target_tags: { type: "array", items: { type: "string" }, description: "Old name of `target_types`, still taken." },
                cardinality: { type: "string", enum: ["one", "many"], description: "vault#299. 'one' (scalar, default) or 'many' (array). Advisory unless `strict: true`." },
              },
              required: ["type"],
            },
          },
          relationships: {
            type: "object",
            description: 'Opaque relationship-vocabulary map: keys are relationship names, values are arbitrary JSON the declaring app interprets. Vault stores and returns the values verbatim and does NOT enforce any inner shape — only that this is a JSON object (a map), not an array or primitive. Replaces any prior map wholesale when provided; pass null to clear. The historical typed shape { "lives_in": { "target_tag": "place", "cardinality": "one" } } is still a valid value, as is any app-defined shape e.g. { "works-on": { "from": "person", "to": "project" } }.',
            additionalProperties: true,
          },
          parent_names: {
            type: "array",
            items: { type: "string" },
            description: "Tag names this tag is a child of, for the query-time hierarchy. Replaces any prior parent list. Pass [] (empty array) or null to clear. Taking a parent off a type needs admin. E.g., parent_names: [\"manual\", \"note\"] makes this tag a descendant of both.",
          },
          hidden: {
            type: "boolean",
            description: "Hide this user type from connect briefs (one line names it), default list-types, and unnamed queries. Its records get no vectors, so search by meaning can't find them until it is shown again",
          },
          max_versions: {
            type: ["integer", "null"],
            description: "Admin only. How many past versions each record of this type keeps (1 to 10000; 5 suits a run log); null follows a parent's cap, else the vault's history setting. Subtypes inherit it. A record with several types is capped only when all of them are, by the largest. Deletes nothing in this call: `over_limit` counts what later writes and history compaction will drop.",
          },
          replace_fields: {
            type: "boolean",
            description: "Replace the type's entire field map instead of merging",
          },
        },
        required: ["tag"],
      },
      condition: "core",
    },
    {
      name: "delete-tag",
      // `admin` (was `write` — Aaron's 2026-05-27 call reserved admin for
      // token mgmt + future config writes; deletes were write-tier
      // mutations, see delete-note's rationale). Superseded by this PR:
      // delete-tag removes a tag's identity row + schema and untags it
      // vault-wide — that's structure/taxonomy curation, the same class as
      // update-tag/rename-tag/merge-tags, not content authorship. See the
      // `generateMcpTools` doc comment above for the full re-tier rationale
      // + BREAKING note.
      requiredVerb: "admin",
      description: "Delete a tag, remove it from all notes, and delete its schema. Notes themselves are NOT deleted — just untagged. Refused with error_type \"tag_referenced_as_parent\" (vault#552) when another tag's parent_names still names this one — pass cascade OR detach (either — both mean the same thing: strip the stale reference from the referencing tag(s)' parent_names, never delete them) to proceed anyway. Also refused with error_type \"tag_in_use_by_tokens\" (vault#555 fix — this case existed pre-#555 but was undocumented here; see \"merge-tags\" for the identical guard) when the tag is referenced by a tag-scoped token's allowlist — revoke or re-mint the token(s) first. Refused with error_type \"tag_in_use\" (0.9.1) when a live key's tag limit, private_tags or the published tag reaches the tag (or the caller is tag-scoped), until you pass force: true; the refusal names the keys (not to a tag-scoped caller). A no-op on a tag with no identity row and no notes returns {deleted: false, notes_untagged: 0} rather than erroring.",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Tag name to delete" },
          cascade: { type: "boolean", description: "Proceed even though another tag's parent_names references this one, stripping the reference. Synonym of detach." },
          detach: { type: "boolean", description: "Same as cascade — proceed and strip the stale parent_names reference from referencing tag(s)." },
        },
        required: ["tag"],
      },
      condition: "core",
    },
    {
      name: "rename-tag",
      // `admin` (was `write`) — this PR: an atomic cascading rename across
      // note memberships, other tags' parent_names, tokens' allowlists,
      // indexed-field declarer lists, and inline #tag mentions is structural
      // taxonomy surgery, not content authorship. Same tier as
      // update-tag/delete-tag/merge-tags. See the `generateMcpTools` doc
      // comment above for the full re-tier rationale + BREAKING note.
      requiredVerb: "admin",
      description:
        "Atomically rename a tag across EVERY surface that references it: note memberships, OTHER tags' parent_names, tag-scoped tokens' allowlists, indexed-field declarer lists, inline #tag mentions in note bodies, and _tags/<name> config-note paths — all in one transaction. THIS is the fix for the manual retag→delete dance (create the new tag, retag notes, delete the old one): that dance silently orphans parent_names references (the renamed-away tag stays a live query surface via subtype expansion while list-tags reports it at count 0, and the new tag misses every child-tagged note) and leaves stale #tag mentions behind. Sub-tags rename recursively — renaming \"task\" to \"todo\" also renames \"task/work\" to \"todo/work\". Does NOT rewrite metadata values that happen to equal the old tag name (e.g. metadata.epic: \"task\") — that's a distinct drift class the doctor tool's dead_tag_metadata_reference finding flags heuristically; rename-tag's job is structural (tags/note_tags/parent_names/tokens/content), not a blind string search-and-replace over arbitrary metadata.",
      inputSchema: {
        type: "object",
        properties: {
          old_name: { type: "string", description: "The tag to rename. Aliases: from, tag." },
          new_name: { type: "string", description: "The new name. Alias: to." },
          from: { type: "string", description: "Alias for old_name." },
          to: { type: "string", description: "Alias for new_name." },
          tag: { type: "string", description: "Alias for old_name." },
        },
      },
      condition: "core",
    },
    {
      name: "merge-tags",
      // `admin` (was `write`) — this PR: merging N source tags into a
      // target (retagging every note, dropping the sources' identity rows)
      // is structural taxonomy surgery, not content authorship. Same tier
      // as update-tag/delete-tag/rename-tag. See the `generateMcpTools` doc
      // comment above for the full re-tier rationale + BREAKING note.
      requiredVerb: "admin",
      description:
        "Atomically merge one or more source tags into a target tag: every note carrying any source is retagged with the target, then the source tags (and their identity rows — description/fields/relationships/parent_names) are dropped. target is created if it doesn't exist yet; target's own schema is preserved (sources' schemas are consumed, not merged field-by-field). Sources that don't exist are reported at count 0. Refused with error_type \"tag_in_use_by_tokens\" if a source is referenced by a tag-scoped token — revoke or re-mint it first. Refused with error_type \"tag_in_use\" (0.9.1) when a live key's tag limit, private_tags or the published tag reaches a source or the target (or the caller is tag-scoped), until you pass force: true.",
      inputSchema: {
        type: "object",
        properties: {
          sources: { type: "array", items: { type: "string" }, description: "Tag names to merge away into target." },
          target: { type: "string", description: "The tag that survives; sources are retagged onto it and dropped." },
          kind: { type: "string", enum: ["tag", "type", "relationship"], description: "\"relationship\" (T-655 D8): merge link relationships instead. Each source's direct links move to target; a link that meets its twin under target becomes one when their metadata agrees, and is left as it is (listed in `skipped`) when it disagrees. Links written in a body or a field stay (`left_in_text`): rename the field." },
          reverse: { type: "boolean", description: "With kind \"relationship\": each source is target read the other way (mentored-by into mentors), so A -source-> B becomes B -target-> A." },
        },
        required: ["sources", "target"],
      },
      condition: "core",
    },
    {
      name: "find-path",
      requiredVerb: "read",
      description: "Find the shortest path between two notes in the link graph. Accepts IDs, paths, or (fallback, only when id/path both miss and exactly one note matches) H1 titles. Returns null if no path exists, else `{path, relationships, nodes, edges}`: `path` (note IDs, source→target) and `relationships` (relationships[i] connects path[i] to path[i+1]) are the original id-only shape; `nodes` (vault#550, additive) hydrates each id in `path` with the note's own `path` field — `[{id, path}]` in the same order; `edges` (additive) is the self-contained hop list — `[{source, target, relationship, sourcePath, targetPath}]` — for rendering the chain without cross-referencing `nodes`.",
      inputSchema: {
        type: "object",
        properties: {
          source: { type: "string", description: "Starting note ID, path, or (fallback) H1 title" },
          target: { type: "string", description: "Destination note ID, path, or (fallback) H1 title" },
          max_depth: { type: "number", description: "Max path length (default 5)" },
        },
        required: ["source", "target"],
      },
      condition: "core",
    },
    {
      name: "check-applet",
      requiredVerb: "read",
      description:
        "Check an applet (a `parachute/applet` record) the way the Parachute app will run it, without writing anything (T-721). Call it before writing an applet, with the code you mean to write, or after, with the record's `id`. Pass `{id}` (a record's id or path: the record as it is, with the records beside it in its folder, which its `import … from \"./name\"` loads) or `{body, extension?, fields?, path?, types?, tags?}` (a dry run: `fields` is the manifest; left out, only the code is checked; `extension` defaults to the one a create would infer, else tsx). It compiles TSX/JSX with the app's compiler (sucrase) and reads what the app's frame reads. Returns `{ok, errors, warnings, imports, bytes}`; `ok` is true when `errors` is empty. Errors keep the app from running it: the manifest's problems (contract, slug, name, access), a syntax error (with its line and column), no default export, an import no applet has (an applet may import react, react-dom, react-dom/client, react/jsx-runtime, parachute, yaml, its own files and component:<id>), a name `\"parachute\"` hasn't got (`Modal`, `Spinner`: its parts are Page, List, Card, Button, Field, Write, Drawer and the rest of the parts catalogue), and TSX/JSX too large to check (past 400,000 characters, or 1,000,000 with its own files: not compiled, so not known to fail; a write gives it as advice). Warnings are what runs but not right: advice on the manifest and `queryRecords`, a top-level name that shadows an import, CSS an older phone's WebView can't read (`:has(`, `color-mix(`, `light-dark(`), and code past 200,000 characters. A create-record or update-record of an applet carries the same findings in its `applet_manifest` warning. The same check is `POST /api/applets/check`.",
      inputSchema: {
        type: "object",
        properties: {
          id: { type: "string", description: "A record's id or path: check it as it is in the vault, with its own files. Not with `body`." },
          body: { type: "string", description: "The applet's code, to check before writing it" },
          extension: { type: "string", enum: ["tsx", "jsx", "html"], description: "Its code's kind (default: inferred from `path` or the body, else tsx)" },
          fields: { type: "object", description: "The manifest, as create-record's `fields`: contract, slug, name, access… Left out, only the code is checked." },
          path: { type: "string", description: "Where it would be written (a path ending .tsx/.jsx/.html sets the extension)" },
          types: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "Its types (parachute/applet is assumed)" },
          tags: { oneOf: [{ type: "string" }, { type: "array", items: { type: "string" } }], description: "Its tags" },
        },
      },
      condition: "core",
    },
    {
      name: "vault-info",
      // Strictly read-only at every level (T-573). Setting or clearing the
      // vault's description lives on the admin-only `update-vault` tool.
      requiredVerb: "read",
      description: "Get a comprehensive read-only vault projection: name, description, `coordinates` (this vault's own REST/MCP URL templates — `{name, base_url, rest_api, mcp}`, always present), tags-with-schemas (own + effective parents/fields per #270 inheritance), indexed metadata fields catalog, query hints, `map` (front-door structural orientation, always present — see below), and (when docs are enabled) a `getting_started` docs URL (`https://parachute.computer/docs/`). Pass `include_stats: true` to add note/tag/link counts and the monthly distribution as a `stats` field. Call this anytime mid-session to refresh schema context. Changing the vault description is done through the admin-only `update-vault` tool or the Parachute app. NOTE (vault#555): the stats `tagCount` counts only tags at least one note currently carries (`COUNT(DISTINCT tag_name)` over note-tag memberships) — `list-tags`'s row count can run higher because it also lists zero-membership tags (an identity row from a declared schema or a since-untagged tag). Neither is wrong; they answer different questions. `map` — `{ total_notes, tags: [{name, count}], path_buckets: [{name, count}], unfiled_notes }` — is a compact, counts-only structural rollup (no content) meant to orient a fresh reader in this ONE call, no `include_stats` needed: every tag currently in use with its membership count, and every top-level path segment (the text before the first `/`) with how many notes live under it, plus how many notes carry no path at all. For a tag-scoped token, `map.tags`/`map.path_buckets`/`map.total_notes`/`map.unfiled_notes` cover only notes reachable through an in-scope tag — same confidentiality posture as the `tags`/`indexed_fields` catalogs above.",
      inputSchema: {
        type: "object",
        properties: {
          include_stats: { type: "boolean", description: "Include note count, tag count, attachment/link counts, and the monthly note distribution (default: false)" },
        },
      },
      // execute is overridden in mcp-tools.ts where vault config is available
      condition: "core",
    },
    {
      name: "update-vault",
      // `admin` — vault description is handed to every AI connection on
      // initialize, so updating or clearing it is vault-wide admin curation
      // (unscoped, non-member admin only; T-573).
      requiredVerb: "admin",
      description: "Set or clear the vault description (`description: string | null`). The vault description is handed to every AI connection in its initialize instructions, so updating it requires unscoped `vault:admin` access (never read, write, tag-scoped keys, or shared-vault members). Pass a string to set the description, or `null` to clear it. Returns `{ name, description }`.",
      inputSchema: {
        type: "object",
        properties: {
          description: {
            oneOf: [{ type: "string" }, { type: "null" }],
            description: "The new vault description, or null to clear it",
          },
        },
        required: ["description"],
      },
      // execute is overridden in mcp-tools.ts where vault config is available
      condition: "core",
    },
    {
      name: "prune-schema",
      // `admin` — a destructive schema-maintenance op, same tier as
      // manage-token. Operator-only; hidden from read/write sessions.
      requiredVerb: "admin",
      description:
        "Drop orphaned indexed-field columns + indexes whose declaring tags no longer exist (the result of a deleted tag never releasing its fields). Dry-run by default — returns the drop plan without mutating. Pass `apply: true` to execute. A field co-declared by a still-live tag is never dropped; only the dead declarers are trimmed from its set. Generated columns are derived from notes.metadata JSON, so a drop loses only the index, never source data — declare the field again to rebuild it.",
      inputSchema: {
        type: "object",
        properties: {
          apply: {
            type: "boolean",
            description: "Execute the prune. Default false (dry-run — report what would be dropped without changing anything).",
          },
        },
      },
      condition: "core",
    },
    {
      name: "promote-tag",
      requiredVerb: "admin",
      description: "Promote a plain tag to a type, moving its memberships from note_tags to record_types in one transaction. Reached via manage-types {action: 'promote', name}.",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "Tag name to promote to a type" },
        },
        required: ["tag"],
      },
      condition: "core",
    },
    {
      name: "migrate-field",
      // `admin` (0.9.2), like prune-schema: it rewrites a field on every
      // record carrying the type. Reached only as manage-types {action:
      // "migrate"}; not listed on its own (src/mcp-tools.ts FOLD_ONLY).
      requiredVerb: "admin",
      description:
        "Change a field's values on every record carrying a type (and its subtypes), e.g. before retyping the field. A dry run unless apply: true: it returns {would_change, unchanged, errored, sample, errors}. Atomic: if any value can't be converted, nothing is written unless continue_on_error: true.",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "The type whose records carry the field." },
          field: { type: "string", description: "The field whose values change." },
          transform: {
            type: "object",
            description: '{kind: "to_string"|"to_int"|"to_number"|"to_boolean"} converts each value; {kind: "rename", to} moves it to another field; {kind: "remap", map: {old: new}, default?}; {kind: "set_default", value, onlyInvalid?}.',
          },
          apply: { type: "boolean", description: "Write the change. Default false: a dry run." },
          continue_on_error: { type: "boolean", description: "Write the values that convert and report the rest. Default false: all or nothing." },
        },
        required: ["tag", "field", "transform"],
      },
      condition: "core",
    },
    {
      name: "doctor",
      // `read` (was `admin` — the original reasoning: same tier as
      // prune-schema, a diagnostic over the WHOLE vault's taxonomy, not
      // scoped to any one tag's write authority). Superseded by this PR:
      // doctor never mutates and is ALREADY tag-scope-restricted at the MCP
      // layer (see `applyTagScopeWrappers`'s `doctor` wrapper in
      // src/mcp-tools.ts, which re-runs the scan against the caller's
      // allowlist) — it's a read, not a curation op, and read-scoped
      // monitoring/tending jobs need to be able to run it without an admin
      // credential. The REST `GET /api/doctor` endpoint (routing.ts) is
      // re-tiered to `read` too, so both doors agree — no MCP/REST divergence.
      requiredVerb: "read",
      description:
        "Read-only integrity scan across the tag/metadata taxonomy — run this after any bulk tag reorg (rename/merge/delete/subtree move) to confirm nothing leaked. Returns {findings, summary, scanned_at} — findings is an array, each entry {type, severity, subject, detail, remedy} — NEVER auto-fixes; apply the suggested remedy (usually rename-tag/merge-tags/update-tag/prune-schema) yourself. Finding types: dangling_parent_name (a parent_names entry naming a tag with no identity row), parent_names_cycle (a tag reaching itself through its ancestor chain — traversal tolerates this, but it's dishonest hierarchy state), mixed_type_indexed_field (a note's metadata value for an indexed field has a JSON type disagreeing with the field's declared storage type — the ordering/filtering-goes-silently-wrong precursor), orphaned_indexed_field_declarer (an indexed field naming a dead declarer tag — see prune-schema), dead_tag_metadata_reference (HEURISTIC, always carries heuristic:true — a metadata value that looks like a stale reference to a renamed/merged/deleted tag, inferred from sibling notes using the same metadata key with values that ARE live tags; can never be certain since vault keeps no tag-rename history), mixed_type_field (a field that isn't indexed holding values of two data types), declared_reference_gap (a field whose values name other notes in most notes but that no tag declares a reference; the remedy names the update), near_names (two type names or two field names one letter apart; advice, both may be meant) and dotted_type_name (a type whose first part has a dot: an app's own or a shared one, which only admin may change).",
      inputSchema: { type: "object", properties: {
        deep: { type: "boolean", description: "Opt-in, unrestricted sessions only: materialize and hash-check a bounded history blob page. Check history_audit.complete; incomplete is not a clean audit." },
        history_after: { type: "string", description: "Resume after history_audit.next_after. Pages are not a snapshot; audit a consistent backup for snapshot assurance." },
        history_max_blobs: { type: "integer", minimum: 1, maximum: 500, description: "Maximum blobs in a deep page; default 100." },
        history_budget_ms: { type: "integer", minimum: 1, maximum: 1000, description: "Between-blob budget; default 250ms. One blob may exceed it." },
      } },
      condition: "core",
    },
    {
      name: "request-attachment-upload",
      requiredVerb: "write",
      description:
        "Mint a short-lived, single-use upload URL for a note attachment. Bytes never pass through this tool — you get back a URL (+ a ready-to-run `curl_example`) your runtime's shell spends directly; no MCP session credential is needed to spend it. If your runtime can't reach this host (a code sandbox, as in claude.ai), use add-attachment instead. Provide the target `note` (id or path) and the `filename`; `size_bytes` is optional — when you declare it, it is the cap the upload is held to (a larger upload, or a declared size over the 100 MiB REST upload cap, fails the mint or the upload); when you leave it out, the upload is held to the 100 MiB cap and the attachment records the size that arrived. `mime_type` is inferred from the filename's extension when omitted. Pass `transcribe: true` for an audio file to enqueue it exactly like the REST attach flow does; `segment_index` additionally splits one recording across several attachments on the same note (voice W2 — see that field's description). The ticket's `expires_at` scales with declared size (10 minutes base + 10s per MiB, capped at 30 minutes; with no declared size, as for 100 MiB) and can be spent exactly once — a failed curl means re-minting, not retrying the same URL.",
      inputSchema: {
        type: "object",
        properties: {
          note: { type: "string", description: "Target note ID or path" },
          filename: { type: "string", description: "Original filename — sanitized for a blocked extension (active-content types: .html/.svg/.xml/.js/.css/…) and used to infer the MIME type when `mime_type` is omitted." },
          size_bytes: {
            type: "number",
            description: `Optional declared upload size in bytes. When given, must be > 0 and <= ${MAX_TICKET_UPLOAD_BYTES} (100 MiB — the same ceiling REST's own /storage/upload enforces), and the spend endpoint rejects (413) any upload that exceeds it. When omitted, the spend endpoint holds the upload to that 100 MiB ceiling.`,
          },
          mime_type: { type: "string", description: "MIME type to store on the attachment row. Inferred from `filename`'s extension when omitted (`application/octet-stream` for an uncurated extension)." },
          transcribe: { type: "boolean", description: "Opt into transcription for an audio attachment — mirrors the REST `POST /notes/:id/attachments` `transcribe` flag." },
          transcription: {
            type: "object",
            description: "Optional transcription hints (e.g. `{ diarize: true | false | \"auto\" }`).",
            properties: {
              diarize: { oneOf: [{ type: "boolean" }, { const: "auto" }] },
            },
          },
          segment_index: {
            type: "number",
            description: "Only meaningful alongside `transcribe: true`. An integer >= 0 that marks this attachment as one part of a multi-part recording linked to the same note — each part resolves into its own `_Transcript pending (part N)._` marker (N = segment_index + 1) instead of overwriting a shared bare marker. A malformed value (non-integer, negative, non-number) is silently ignored, falling back to the un-segmented bare marker.",
          },
        },
        required: ["note", "filename"],
      },
      condition: "attachment-tickets",
    },
    {
      name: "request-attachment-download",
      requiredVerb: "read",
      description:
        "Mint a short-lived, single-use download URL for an existing attachment's bytes. Bytes never pass through this tool — you get back a URL (+ a ready-to-run `curl_example`) your runtime's shell spends directly; no MCP session credential is needed to spend it. Pass the `attachment_id` from a note's `include_attachments: true` rows (query-notes) or `GET .../attachments`. The ticket's `expires_at` follows the same size-scaled window as upload tickets (10 minutes base, up to 30) and can be spent exactly once.",
      inputSchema: {
        type: "object",
        properties: {
          attachment_id: { type: "string", description: "The attachment's id (from a note's attachment rows)" },
        },
        required: ["attachment_id"],
      },
      condition: "attachment-tickets",
    },
    {
      name: "add-attachment",
      requiredVerb: "write",
      description: `Store a file on a record, its bytes in this call (T-476): for an agent that holds the file but whose runtime can't reach this vault's URL, such as a code sandbox. \`file\` is the FileInput object of MCP's file-transfer extension (io.modelcontextprotocol/files): \`id\` (any label), \`name\` (the file's name; its extension sets the stored type, and active content such as .html/.svg/.js is refused), \`mimeType\`, \`size\` (the exact decoded byte count), \`digest\` ({algorithm: "sha-256", value}: the SHA-256 of the bytes in base64url without padding, as the extension says, or in hex) and \`data\` (the bytes in RFC 4648 base64; line breaks are ignored). The size and the SHA-256 are checked before anything is stored: a mismatch is refused (\`size_mismatch\`, \`digest_mismatch\`), so a file copied wrong never lands. The limit is ${MAX_INLINE_ATTACHMENT_BYTES} bytes (${MAX_INLINE_ATTACHMENT_BYTES / 1024} KiB, what a model can type into one call); a bigger file is refused (\`inline_too_large\`): use attachment-url {action: "upload"} and PUT the bytes to its URL instead, which takes up to 100 MiB if your runtime can reach this host. Stored exactly as an upload ticket stores it; \`transcribe: true\` transcribes an audio file. Returns {attachment: {id, path, mime_type, size}, record}.`,
      inputSchema: {
        type: "object",
        properties: {
          record: { type: "string", description: "The record's id or path" },
          file: FILE_INPUT,
          transcribe: { type: "boolean", description: "Transcribe an audio file, as attachment-url's upload does" },
          transcription: {
            type: "object",
            description: "Optional transcription hints (e.g. `{ diarize: true | false | \"auto\" }`).",
            properties: {
              diarize: { oneOf: [{ type: "boolean" }, { const: "auto" }] },
            },
          },
        },
        required: ["record", "file"],
      },
      condition: "attachment-store",
    },
    {
      name: "read-attachment",
      requiredVerb: "read",
      description:
        "Read an attachment's content directly into this conversation (the model lane — bytes DO pass through this tool, unlike request-attachment-upload/download). Behavior depends on mime type: text/* (+ json/ndjson/yaml — csv/markdown are already text/*) returns a byte-windowed `content` slice using the exact query-notes content_offset/content_length/content_next_offset pagination contract (default 65536 bytes / 64 KiB, max 262144 / 256 KiB per call — loop, feeding content_next_offset back as content_offset, for more). image/* returns a real image you can see, capped at 4 MiB raw (over-cap refuses with a pointer to request-attachment-download; content_offset/content_length don't apply to images). audio/video never send bytes: once transcribed (transcribe_status: done) you get the transcript as `content`, byte-windowed with the same content_offset/content_length contract as text, plus note_id and a transcript_note when one exists; while it is pending or failed you get transcribe_status (and transcribe_error) with `content: null`. PDF and other binary formats aren't directly readable here — mint a download ticket with request-attachment-download and process the file with your own runtime.",
      inputSchema: {
        type: "object",
        properties: {
          attachment_id: {
            type: "string",
            description: "The attachment's id (from a note's attachment rows, e.g. include_attachments: true on query-notes)",
          },
          content_offset: {
            type: "number",
            description: "Text attachments and audio/video transcripts. Byte offset to start reading from (UTF-8 bytes). Defaults to 0.",
          },
          content_length: {
            type: "number",
            description: "Text attachments and audio/video transcripts. Byte budget for this call. Defaults to 65536 (64 KiB); max 262144 (256 KiB).",
          },
        },
        required: ["attachment_id"],
      },
      condition: "attachment-bytes",
    },
];

/**
 * What `tools/list` sends: each reference entry with its short description and
 * schema from mcp-short.ts (T-318 §4 description budget). Same names, verbs,
 * conditions and order as the reference.
 */
export const MCP_TOOL_MANIFEST: readonly McpToolManifestEntry[] = MCP_TOOL_REFERENCE.map((entry) => {
  const short = SHORT_TOOLS[entry.name];
  if (!short) throw new Error(`mcp-short.ts has no entry for MCP tool "${entry.name}"`);
  return { ...entry, description: short.description, inputSchema: short.inputSchema };
});

/** The parameter names a core tool accepts: every property of its full reference schema. */
export function acceptedParams(tool: string): string[] | null {
  const entry = MCP_TOOL_REFERENCE.find((e) => e.name === tool);
  if (!entry) return null;
  return Object.keys(((entry.inputSchema as { properties?: Record<string, unknown> }).properties) ?? {});
}
