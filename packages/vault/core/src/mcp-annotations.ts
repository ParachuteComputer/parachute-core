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
 *   readOnlyHint     no call changes the vault
 *   destructiveHint  (changes only) a call can overwrite or remove what was there
 *   idempotentHint   (changes only) the same call again changes nothing more
 *   openWorldHint    false but for `docs`: a tool reaches this vault only (`docs` reads the docs site, nothing of the vault)
 *
 * Every vault tool a door lists is here; a contract checks every listed tool carries all four. The account door's
 * own five (list-vaults …) carry theirs where they are defined (packages/hub/src/account-mcp.ts).
 * Pure: no imports, so the cloud runtime uses the same table.
 */
export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export const READ: McpToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
/** Adds, never overwrites (an upload ticket). */
const ADD: McpToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
/** Can overwrite or remove. */
const CHANGE: McpToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false };
/** Removes, and a repeat removes nothing more. */
const REMOVE: McpToolAnnotations = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

export const TOOL_ANNOTATIONS: Readonly<Record<string, McpToolAnnotations>> = {
  // Reads.
  "query-records": READ,
  "query-notes": READ,
  "list-types": READ,
  "list-tags": READ,
  "vault-info": READ, // an admin's: BY_LEVEL
  doctor: READ,
  "read-attachment": READ,
  "find-path": READ,
  docs: { ...READ, openWorldHint: true }, // reads the docs site (T-476)
  "request-attachment-download": READ, // mints a one-use download URL for bytes the caller can already read
  // Changes.
  "create-record": CHANGE, // if_exists: "update" | "replace" overwrite
  "create-note": CHANGE,
  "update-record": CHANGE,
  "update-note": CHANGE,
  "delete-record": REMOVE,
  "delete-note": REMOVE,
  "attachment-url": ADD, // upload: a ticket that adds an attachment; download: as above; a reader's: BY_LEVEL
  "request-attachment-upload": ADD,
  // Adds an attachment and never overwrites one; marked destructive because Claude's connector review asks it of a
  // tool that saves a file (T-476 proposal §2).
  "add-attachment": { ...ADD, destructiveHint: true },
  "manage-types": CHANGE, // rename, merge, delete, prune, migrate
  "update-tag": CHANGE,
  "rename-tag": CHANGE,
  "merge-tags": CHANGE,
  "delete-tag": REMOVE,
  "prune-schema": REMOVE,
  "migrate-field": CHANGE,
  "manage-keys": CHANGE, // revokes keys
  "manage-token": CHANGE,
};

/** A connection's level on the vault: the highest verb it holds there. */
export type McpLevel = "read" | "write" | "admin";

/** Where a tool's reach depends on the level, the hints at the levels that differ from its entry above. */
export const BY_LEVEL: Readonly<Record<string, Partial<Record<McpLevel, McpToolAnnotations>>>> = {
  // `description`: a writer may set one the vault lacks (it overwrites nothing); an admin replaces it. The same call
  // again changes nothing more.
  "vault-info": {
    write: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    admin: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  },
  // A reader is refused the upload, so it can only download.
  "attachment-url": { read: READ },
};

/**
 * A tool's annotations for a connection at `level`, or the cautious default for a name the table doesn't know (a
 * change that can overwrite). `describes`: may this connection set the vault's description now? A tag-scoped key never
 * may, and a writer only while the vault has none (type-write.ts writeMaySetVaultDescription); when it may not,
 * vault-info only reads for it, so a client needn't ask before each call (T-456).
 */
export function toolAnnotations(name: string, level: McpLevel, describes = level !== "read"): McpToolAnnotations {
  if (!describes && name === "vault-info") return TOOL_ANNOTATIONS[name]!;
  return BY_LEVEL[name]?.[level] ?? TOOL_ANNOTATIONS[name] ?? CHANGE;
}
