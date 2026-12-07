/**
 * What each MCP tool does to the vault, as MCP tool annotations (spec 2025-03-26+): sent on every `tools/list` at
 * every door, so a client can tell a read from a change without calling it.
 *
 * Why (T-456, 11-12): with no annotations a client must assume the worst. ChatGPT treats every unannotated tool as a
 * consequential write: its "Allow read-only tools" setting then still asks before each read. The hints are honest
 * rather than generous: a client may skip asking for a read-only tool, so a tool is read-only only if no call this
 * connection may make can change the vault. `create-*` can overwrite (`if_exists: "replace"`), so it counts as
 * destructive. Two tools reach further with the connection's level, so their hints depend on it (`BY_LEVEL`):
 * `vault-info` sets the vault's description (text every AI connection's instructions carry): a writer one the vault
 * lacks (T-476, 11-30), an admin any; and `attachment-url` uploads for a writer; below that, each only reads.
 * (For 1.0: setting the description moves to a write tool, so `vault-info` reads only at every level. ChatGPT asked
 * before each `vault-info` on a new vault, 12-04; dropping `description` from it would break 0.9 callers. CHANGELOG.)
 *
 *   title            human-readable display name (MCP spec 2025-03-26+ `annotations.title`, also mirrored at top-level `title`, T-573)
 *   readOnlyHint     no call changes the vault
 *   destructiveHint  (changes only) a call can overwrite or remove what was there
 *   idempotentHint   (changes only) the same call again changes nothing more
 *   openWorldHint    false but for `docs`: a tool reaches this vault only (`docs` reads the docs site, nothing of the vault)
 *
 * Every vault tool a door lists is here; a contract checks every listed tool carries all four hints and a title. The
 * account door's own tools (list-vaults …) carry theirs where they are defined (packages/hub/src/account-mcp.ts).
 * Pure: no imports, so the cloud runtime uses the same table.
 */
export interface McpToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface McpToolAnnotations extends McpToolHints {
  title: string;
}

export const READ: McpToolHints = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Adds, never overwrites (an upload ticket). */
const ADD: McpToolHints = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Can overwrite or remove. */
const CHANGE: McpToolHints = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
/** Removes, and a repeat removes nothing more. */
const REMOVE: McpToolHints = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

/** Human-readable display titles for every vault MCP tool (T-573). */
export const TOOL_TITLES: Readonly<Record<string, string>> = {
  // Active 0.9 tools.
  "query-records": "Query records",
  "create-record": "Create record",
  "update-record": "Update record",
  "delete-record": "Delete record",
  "list-types": "List types",
  "vault-info": "Vault info",
  docs: "Parachute docs",
  doctor: "Check vault health",
  "read-attachment": "Read attachment",
  "add-attachment": "Add attachment",
  "attachment-url": "Attachment upload/download URL",
  "manage-types": "Manage types",
  "manage-keys": "Manage keys",
  // Deprecated 0.8 aliases + fold-only tools.
  "query-notes": "Query notes (deprecated)",
  "create-note": "Create note (deprecated)",
  "update-note": "Update note (deprecated)",
  "delete-note": "Delete note (deprecated)",
  "list-tags": "List tags (deprecated)",
  "find-path": "Find link path (deprecated)",
  "update-tag": "Update tag (deprecated)",
  "rename-tag": "Rename tag (deprecated)",
  "merge-tags": "Merge tags (deprecated)",
  "delete-tag": "Delete tag (deprecated)",
  "prune-schema": "Prune schema (deprecated)",
  "migrate-field": "Migrate field",
  "request-attachment-upload": "Request attachment upload URL (deprecated)",
  "request-attachment-download": "Request attachment download URL (deprecated)",
  "manage-token": "Manage tokens (deprecated)",
};

/** Human-readable display title for `name`, with a readable fallback for any unlisted tool. */
export function toolTitle(name: string): string {
  const known = TOOL_TITLES[name];
  if (known) return known;
  const words = name.replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

const withTitle = (name: string, hints: McpToolHints): McpToolAnnotations => ({ title: toolTitle(name), ...hints });

export const TOOL_ANNOTATIONS: Readonly<Record<string, McpToolAnnotations>> = {
  // Reads.
  "query-records": withTitle("query-records", READ),
  "query-notes": withTitle("query-notes", READ),
  "list-types": withTitle("list-types", READ),
  "list-tags": withTitle("list-tags", READ),
  "vault-info": withTitle("vault-info", READ), // an admin's: BY_LEVEL
  doctor: withTitle("doctor", READ),
  "read-attachment": withTitle("read-attachment", READ),
  "find-path": withTitle("find-path", READ),
  docs: withTitle("docs", { ...READ, openWorldHint: true }), // reads the docs site (T-476)
  "request-attachment-download": withTitle("request-attachment-download", READ), // mints a one-use download URL for bytes the caller can already read
  // Changes.
  "create-record": withTitle("create-record", CHANGE), // if_exists: "update" | "replace" overwrite
  "create-note": withTitle("create-note", CHANGE),
  "update-record": withTitle("update-record", CHANGE),
  "update-note": withTitle("update-note", CHANGE),
  "delete-record": withTitle("delete-record", REMOVE),
  "delete-note": withTitle("delete-note", REMOVE),
  "attachment-url": withTitle("attachment-url", ADD), // upload: a ticket that adds an attachment; download: as above; a reader's: BY_LEVEL
  "request-attachment-upload": withTitle("request-attachment-upload", ADD),
  // Adds an attachment and never overwrites one; marked destructive because Claude's connector review asks it of a
  // tool that saves a file (T-476 proposal §2).
  "add-attachment": withTitle("add-attachment", { ...ADD, destructiveHint: true }),
  "manage-types": withTitle("manage-types", CHANGE), // rename, merge, delete, prune, migrate
  "update-tag": withTitle("update-tag", CHANGE),
  "rename-tag": withTitle("rename-tag", CHANGE),
  "merge-tags": withTitle("merge-tags", CHANGE),
  "delete-tag": withTitle("delete-tag", REMOVE),
  "prune-schema": withTitle("prune-schema", REMOVE),
  "migrate-field": withTitle("migrate-field", CHANGE),
  "manage-keys": withTitle("manage-keys", CHANGE), // revokes keys
  "manage-token": withTitle("manage-token", CHANGE),
};

/** A connection's level on the vault: the highest verb it holds there. */
export type McpLevel = "read" | "write" | "admin";

/** Where a tool's reach depends on the level, the hints at the levels that differ from its entry above. */
export const BY_LEVEL: Readonly<Record<string, Partial<Record<McpLevel, McpToolAnnotations>>>> = {
  // `description`: a writer may set one the vault lacks (it overwrites nothing); an admin replaces it. The same call
  // again changes nothing more.
  "vault-info": {
    write: { title: TOOL_TITLES["vault-info"]!, readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    admin: { title: TOOL_TITLES["vault-info"]!, readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  // A reader is refused the upload, so it can only download.
  "attachment-url": { read: withTitle("attachment-url", READ) },
};

/**
 * A tool's annotations for a connection at `level`, or the cautious default for a name the table doesn't know (a
 * change that can overwrite). `describes`: may this connection set the vault's description now? A tag-scoped key never
 * may, and a writer only while the vault has none (type-write.ts writeMaySetVaultDescription); when it may not,
 * vault-info only reads for it, so a client needn't ask before each call (T-456).
 */
export function toolAnnotations(name: string, level: McpLevel, describes = level !== "read"): McpToolAnnotations {
  if (!describes && name === "vault-info") return TOOL_ANNOTATIONS[name]!;
  return BY_LEVEL[name]?.[level] ?? TOOL_ANNOTATIONS[name] ?? withTitle(name, CHANGE);
}
