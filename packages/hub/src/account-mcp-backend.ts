/**
 * Module backends for the account MCP — live-list + JSON-RPC forward.
 *
 * Vault is the first implementation. A second module (scribe, surface, …)
 * is another object of this shape, not another REST clone.
 *
 * OPEN (module #2): hub-native names win against a backend (filtered here).
 * Two BACKENDS defining the same tool name have no resolution rule yet —
 * leave that until a second backend actually exists.
 *
 * Schema source: one covered vault's live `tools/list` stands in for all
 * installed vaults. Assumption — same vault-core version across vaults
 * (`parachute upgrade` keeps them together). Candidates are tried in
 * highest-verb order; only if every covered vault is down do we degrade
 * to hub-native only.
 */
import { plainMessage } from "./mcp-refusal.ts";
import { COMPOSED_VERB_RANK, type ComposedVaultVerb } from "@openparachute/door-contract";
import type { AccountVaultMeta } from "./account-api.ts";
import {
  hopCacheKey,
  lookupHopToken,
  parseAccountMcpHopTtl,
  storeHopToken,
} from "./account-mcp-hop.ts";
import {
  ACCOUNT_MCP_CLIENT_ID,
  type AccountMcpPrincipal,
  type AccountToolContext,
  AccountToolError,
  FANOUT_TIMEOUT_MS,
  HUB_NATIVE_TOOL_NAMES,
  installedVaults,
  resolveCoverage,
  verbForVault,
} from "./account-mcp.ts";
import { signAccessToken } from "./jwt-sign.ts";
import { keyLevelOnVault } from "./key-level.ts";

export interface ListedMcpTool {
  name: string;
  /** Human-readable display title (MCP spec 2025-06-18), passed through from the vault (T-573). */
  title?: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** The vault's own MCP annotations (title, readOnlyHint …), passed through as the vault sent them (T-456, T-573). */
  annotations?: Record<string, unknown>;
}

export interface ModuleMcpBackend {
  readonly id: string;
  listTools(ctx: AccountToolContext): Promise<readonly ListedMcpTool[]>;
  callTool(name: string, args: Record<string, unknown>, ctx: AccountToolContext): Promise<unknown>;
}

/**
 * The vault selector's words. Kept short: they ride on every proxied tool, and a writer's whole list through the
 * account door is held to the same 4,000-token budget as a per-vault door (contracts/suites/door/multivault.test.ts;
 * like it, the budget leaves out the tools' MCP annotations and display titles, which the model never reads).
 * The catalog caveat (the list comes from one vault's live list) is said once, on list-vaults.
 */
const VAULT_FIELD_REQUIRED = "Vault name";
const VAULT_FIELD_FAN_OUT = "Vault name; omit for all vaults";

/** The 0.8 names 0.9 lists as aliases until 1.0: vault core/src/mcp-short.ts TOOL_ALIASES (docs-links-parity.test.ts). */
export const OLD_NAMES: ReadonlySet<string> = new Set([
  "find-path", "update-tag", "rename-tag", "merge-tags", "delete-tag", "prune-schema",
  "request-attachment-upload", "request-attachment-download", "manage-token",
]);

const listCache = new WeakMap<AccountToolContext, Promise<readonly ListedMcpTool[]>>();

export function vaultMcpUrl(vault: AccountVaultMeta): string {
  const origin =
    typeof vault.port === "number" && vault.port > 0
      ? `http://127.0.0.1:${vault.port}`
      : vault.url.replace(/\/vault\/[^/]+\/?$/, "");
  return `${origin.replace(/\/$/, "")}/vault/${vault.name}/mcp`;
}

/** NIP-01 pubkey shape: 32 bytes, lowercase hex. */
const NOSTR_PUBKEY_RE = /^[0-9a-f]{64}$/;

/**
 * The attribution claim carried on a vault hop token (hub#937).
 *
 * Several agents, each holding their own Nostr key, routinely link to ONE hub
 * user. The hop token's `sub` is that shared user, so a vault writing
 * `created_by`/`last_updated_by` from `sub` cannot tell two agents apart.
 * This names the key that actually signed the NIP-98 request; the vault turns
 * it into `created_via`/`last_updated_via` = `nostr:<pubkey>`.
 *
 * Why nested under `permissions` rather than a top-level claim:
 * `@openparachute/scope-guard` (what vault, scribe, and agent all validate
 * with) returns a FIXED claim surface — `sub`, `scopes`, `aud`, `jti`,
 * `client_id`, `vault_scope`, `permissions` — and DROPS everything else. A new
 * top-level claim would be invisible to every consumer until scope-guard cut
 * a release and each one upgraded. `permissions` is scope-guard's documented
 * verbatim passthrough, so it is the one carrier that works today.
 *
 * Emitted ONLY for a NIP-98-authenticated principal. A password / cookie /
 * OAuth Bearer connection has no signing key, and stamping one would fabricate
 * attribution. Contract: parachute-vault `docs/contracts/nostr-principal-attribution.md`.
 */
export function principalAttributionClaims(
  principal: AccountMcpPrincipal,
): { permissions: { principal_pubkey: string } } | null {
  if (principal.authKind !== "nostr") return null;
  const pubkey = principal.pubkey;
  // Defensive and, via the real door, unreachable: `parseNostrEvent`
  // (`nostr-event.ts:106,131`) already rejects any event whose `pubkey` is not
  // `^[0-9a-f]{64}$`, before signature verification. Kept as a belt-and-braces
  // guard for direct callers; if it ever fires, attribution degrades silently
  // to the generic credential class.
  // The NIP-98 path only reaches here with a verified event pubkey,
  // but a malformed value must be dropped rather than shipped — the vault
  // fails soft on a bad claim and we should not make it exercise that path.
  if (typeof pubkey !== "string" || !NOSTR_PUBKEY_RE.test(pubkey)) return null;
  return { permissions: { principal_pubkey: pubkey } };
}

export async function mintVaultMcpToken(
  ctx: AccountToolContext,
  vault: AccountVaultMeta,
  verb: ComposedVaultVerb,
  env: NodeJS.ProcessEnv = process.env,
): Promise<string> {
  const hop = parseAccountMcpHopTtl(env);
  const nowMs = (ctx.now?.() ?? new Date()).getTime();
  const attribution = principalAttributionClaims(ctx.principal);
  // hub#937: the cache key MUST include the signer. Two agents on the same hub
  // user share (userId, vault, verb, issuer), so without this the first
  // agent's token — carrying the first agent's pubkey — would be handed to the
  // second, reintroducing the exact misattribution this change fixes (and
  // silently, since the token is otherwise valid). `null` for non-NIP-98
  // connections keeps their key byte-identical to before.
  // T-446: the hop carries the account credential's named key (its signed `key` claim), so the vault stamps the
  // write `via key:<name>` as it does at its own door. The cache is keyed by that credential (its jti): a hop minted
  // for one key is never handed to another, and a revoked key is refused at the door before it reaches the cache.
  const stampKey = ctx.principal.key;
  const key = hopCacheKey(
    ctx.principal.userId,
    vault.name,
    verb,
    ctx.issuer,
    attribution?.permissions.principal_pubkey ?? null,
    ctx.principal.tokenId ?? null,
  );
  if (hop.reuse) {
    const cached = lookupHopToken(key, nowMs);
    if (cached) return cached;
  }
  const sign = ctx.signToken ?? signAccessToken;
  const minted = await sign(ctx.db, {
    sub: ctx.principal.userId,
    scopes: [`vault:${vault.name}:${verb}`],
    audience: `vault.${vault.name}`,
    clientId: ACCOUNT_MCP_CLIENT_ID,
    issuer: ctx.issuer,
    ttlSeconds: hop.ttlSeconds,
    vaultScope: [vault.name],
    // NOTE: `extraClaims` is set to the attribution object WHOLESALE. That is
    // safe only while this mint has exactly one `permissions` producer. If a
    // future change gives the hop token tag-scoping, it MUST merge into
    // `permissions` rather than assign a second `extraClaims` — vault reads an
    // absent `scoped_tags` as UNSCOPED (`vault/src/auth.ts:470`), so clobbering
    // it would WIDEN the token to the full vault, not fail closed.
    ...(attribution || stampKey
      ? { extraClaims: { ...(attribution ?? {}), ...(stampKey ? { key: { name: stampKey.name, kind: stampKey.kind } } : {}) } }
      : {}),
    ...(ctx.now !== undefined ? { now: ctx.now } : {}),
  });
  if (hop.reuse) {
    storeHopToken(key, minted.token, nowMs + hop.ttlSeconds * 1000, nowMs);
  }
  return minted.token;
}

async function parseJsonRpcResult(res: Response, vaultName: string): Promise<unknown> {
  const text = await res.text();
  if (!res.ok) {
    let detail = `vault responded ${res.status}`;
    try {
      const body = JSON.parse(text) as { error?: unknown; message?: unknown };
      if (typeof body.error === "string") detail = body.error;
      else if (typeof body.message === "string") detail = body.message;
    } catch {
      // keep status-only detail
    }
    throw new AccountToolError("vault_error", detail, { status: res.status, vault: vaultName });
  }
  let parsed: { result?: unknown; error?: { message?: unknown; code?: unknown; data?: unknown } };
  const trimmed = text.trim();
  if (trimmed.startsWith("event:") || trimmed.includes("\ndata:")) {
    const dataLines = [...text.matchAll(/^data:\s*(.*)$/gm)].map((m) => m[1] ?? "");
    const last = dataLines.at(-1);
    if (!last) {
      throw new AccountToolError("vault_error", "empty SSE MCP response", { vault: vaultName });
    }
    parsed = JSON.parse(last) as typeof parsed;
  } else {
    parsed = JSON.parse(text) as typeof parsed;
  }
  if (parsed.error) {
    // A vault from before one way to refuse (T-476) said a tool's refusal as a JSON-RPC error: its own error_type and
    // fields are kept (not turned into vault_error). A new vault's refusal is an isError result, passed through as the
    // vault said it.
    const msg = typeof parsed.error.message === "string" ? plainMessage(parsed.error.message) : "vault MCP error";
    const data = parsed.error.data && typeof parsed.error.data === "object" ? (parsed.error.data as Record<string, unknown>) : null;
    if (data && typeof data.error_type === "string") {
      const { error_type, ...rest } = data;
      throw new AccountToolError(error_type, msg, { ...rest, vault: vaultName });
    }
    throw new AccountToolError("vault_error", msg, {
      vault: vaultName,
      ...(parsed.error.code !== undefined ? { code: parsed.error.code } : {}),
    });
  }
  return parsed.result;
}

export async function postVaultMcp(
  ctx: AccountToolContext,
  vault: AccountVaultMeta,
  verb: ComposedVaultVerb,
  method: string,
  params?: Record<string, unknown>,
): Promise<unknown> {
  const token = await mintVaultMcpToken(ctx, vault, verb);
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const res = await fetchImpl(vaultMcpUrl(vault), {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(params ? { params } : {}),
    }),
    signal: AbortSignal.timeout(FANOUT_TIMEOUT_MS),
  });
  return parseJsonRpcResult(res, vault.name);
}

/** The query tools the account door fans out across vaults: 0.9's record name and its note-named alias (T-407). */
export const FAN_OUT_TOOLS: ReadonlySet<string> = new Set(["query-records", "query-notes"]);
/** Tools that touch no vault (T-476: `docs` reads the docs site): listed as each vault lists them, with no `vault` to
 *  name, and answered by any vault the key covers. */
export const VAULT_AGNOSTIC_TOOLS: ReadonlySet<string> = new Set(["docs"]);

/** "find-path" → "Find path": a tool's name in words, when the vault sent no title. */
function humanTitle(name: string): string {
  const words = name.replace(/[-_]+/g, " ").trim();
  return words ? words[0]!.toUpperCase() + words.slice(1) : name;
}

function injectVaultSelector(tool: {
  name: string;
  title?: unknown;
  description?: unknown;
  inputSchema?: unknown;
  annotations?: unknown;
}): ListedMcpTool {
  const rawSchema =
    tool.inputSchema && typeof tool.inputSchema === "object"
      ? (tool.inputSchema as Record<string, unknown>)
      : { type: "object" };
  const agnostic = VAULT_AGNOSTIC_TOOLS.has(tool.name);
  const properties = {
    ...((rawSchema.properties && typeof rawSchema.properties === "object"
      ? rawSchema.properties
      : {}) as Record<string, unknown>),
    ...(agnostic
      ? {}
      : { vault: { type: "string", description: FAN_OUT_TOOLS.has(tool.name) ? VAULT_FIELD_FAN_OUT : VAULT_FIELD_REQUIRED } }),
  };
  const schema: Record<string, unknown> = { ...rawSchema, properties };
  if (!FAN_OUT_TOOLS.has(tool.name) && !agnostic) {
    const req = Array.isArray(schema.required)
      ? schema.required.filter((x): x is string => typeof x === "string")
      : [];
    if (!req.includes("vault")) schema.required = [...req, "vault"];
  }
  const description = typeof tool.description === "string" ? tool.description : tool.name;
  const rawAnnotations =
    tool.annotations && typeof tool.annotations === "object" && !Array.isArray(tool.annotations)
      ? (tool.annotations as Record<string, unknown>)
      : undefined;
  // T-573: every listed tool has a title, at the top and in annotations. The vault's own, else (a vault from before
  // titles) the name in words, as core's mcp-annotations.ts toolTitle does.
  const title =
    typeof tool.title === "string" && tool.title.length > 0
      ? tool.title
      : typeof rawAnnotations?.title === "string" && rawAnnotations.title.length > 0
        ? rawAnnotations.title
        : humanTitle(tool.name);
  return { name: tool.name, title, description, inputSchema: schema, annotations: { ...rawAnnotations, title } };
}

/**
 * Covered vaults, highest verb first, then name. Schema-source tries this
 * order and takes the first `tools/list` that succeeds.
 */
export function schemaSourceCandidates(
  ctx: AccountToolContext,
  vaults: readonly AccountVaultMeta[],
): AccountVaultMeta[] {
  return [...vaults].sort((a, b) => {
    const rank =
      COMPOSED_VERB_RANK[verbForVault(ctx, b.name)] - COMPOSED_VERB_RANK[verbForVault(ctx, a.name)];
    if (rank !== 0) return rank;
    return a.name.localeCompare(b.name);
  });
}

// The tools' annotations come with this list, from the covered vault where the key's level is highest, so a key that
// can write anywhere sees `attachment-url` as a change (the safe side). If that vault's list fails and a vault where
// the key holds less answers, its hints would say read-only for a tool the key can still change on the other vault, so
// they are dropped: with no hints a client treats every tool as a change.
async function listVaultToolsUncached(ctx: AccountToolContext): Promise<readonly ListedMcpTool[]> {
  const coverage = resolveCoverage(ctx.db, ctx.principal, installedVaults(ctx));
  if (coverage.vaults.length === 0) return [];
  const candidates = schemaSourceCandidates(ctx, coverage.vaults);
  const top = verbForVault(ctx, candidates[0]!.name);
  const topRank = COMPOSED_VERB_RANK[top];
  for (const vault of candidates) {
    try {
      const result = await postVaultMcp(ctx, vault, verbForVault(ctx, vault.name), "tools/list");
      const tools =
        result && typeof result === "object" && Array.isArray((result as { tools?: unknown }).tools)
          ? (result as { tools: unknown[] }).tools
          : null;
      if (!tools) continue;
      return tools
        .filter(
          (t): t is { name: string; title?: unknown; description?: unknown; inputSchema?: unknown; annotations?: unknown } =>
            !!t && typeof t === "object" && typeof (t as { name?: unknown }).name === "string",
        )
        .filter((t) => !HUB_NATIVE_TOOL_NAMES.has(t.name))
        // T-476: add-attachment (a file sent in the call) isn't listed here, for the 4,000-token budget of a writer's
        // list (contracts door/multivault): an AI stores a file through the vault it was connected to, and Cloud's
        // account door has no attachment tools. A call naming it still reaches the vault, which checks the write verb.
        .filter((t) => t.name !== "add-attachment")
        // T-592: a write session sees manage-types here as at the vault (Core #230: owner write evolves types). To keep
        // that list in the same budget, a write session isn't shown the 0.8 names (each has a 0.9 tool that does the
        // same: find-path is query-records, the request-attachment pair attachment-url); a call naming one still
        // reaches the vault. A read or admin session's list is as before, aliases and all.
        .filter((t) => top !== "write" || !OLD_NAMES.has(t.name))
        .map((t) => injectVaultSelector(COMPOSED_VERB_RANK[verbForVault(ctx, vault.name)] < topRank ? { ...t, annotations: undefined } : t));
    } catch {
      // Try the next covered vault (highest-verb first). Empty catch continues.
    }
  }
  return [];
}

export function listVaultModuleTools(ctx: AccountToolContext): Promise<readonly ListedMcpTool[]> {
  let pending = listCache.get(ctx);
  if (!pending) {
    pending = listVaultToolsUncached(ctx);
    listCache.set(ctx, pending);
  }
  return pending;
}

function coveredVault(ctx: AccountToolContext, raw: unknown): AccountVaultMeta {
  const coverage = resolveCoverage(ctx.db, ctx.principal, installedVaults(ctx));
  // The refusal teaches: it names the vaults this key reaches and its level on each, so the next call can be right.
  const reach = coverage.vaults
    .map((v) => `${v.name} (${keyLevelOnVault(ctx.db, ctx.principal, v.name) ?? "none"})`)
    .join(", ");
  const names =
    reach.length > 0 ? `This connection reaches: ${reach}.` : "This connection reaches no vault.";
  if (typeof raw !== "string" || raw.length === 0) {
    throw new AccountToolError(
      "invalid_vault",
      `vault is required: name the vault to use. ${names} list-vaults shows them.`,
      { vaults: coverage.names },
    );
  }
  const wanted = raw.toLowerCase();
  const hit = coverage.vaults.find((v) => v.name === wanted);
  if (!hit) {
    throw new AccountToolError(
      "vault_not_covered",
      `Vault "${raw}" is not among the vaults this connection can reach. ${names}`,
      { vaults: coverage.names },
    );
  }
  return hit;
}

function stripVaultArg(args: Record<string, unknown>): Record<string, unknown> {
  const { vault: _vault, ...rest } = args;
  return rest;
}

function notesFromMcpResult(result: unknown): unknown {
  if (!result || typeof result !== "object") {
    throw new Error("vault MCP result was not an object");
  }
  const rec = result as { isError?: unknown; structuredContent?: { message?: unknown; error_type?: unknown }; content?: Array<{ type?: unknown; text?: unknown }> };
  if (rec.isError === true) {
    // a vault's refusal (T-476): its words, and its error_type beside them in the fan-out's row
    const sc = rec.structuredContent;
    if (sc && typeof sc.message === "string") throw Object.assign(new Error(sc.message), { error_type: typeof sc.error_type === "string" ? sc.error_type : undefined });
    const text = rec.content?.find((c) => c.type === "text")?.text;
    throw new Error(typeof text === "string" ? text : "query failed");
  }
  const text = rec.content?.find((c) => c.type === "text")?.text;
  if (typeof text !== "string") throw new Error("vault MCP result had no text content");
  return JSON.parse(text) as unknown;
}

async function queryOneVaultMcp(
  ctx: AccountToolContext,
  vault: AccountVaultMeta,
  args: Record<string, unknown>,
  tool: string,
): Promise<
  { vault: string; notes?: unknown; records?: unknown } | { vault: string; error: string; error_type?: string }
> {
  try {
    const result = await postVaultMcp(ctx, vault, "read", "tools/call", {
      name: tool,
      arguments: args,
    });
    // Each vault answers in the words of the tool called: `records` for query-records, `notes` for query-notes.
    return {
      vault: vault.name,
      [tool === "query-records" ? "records" : "notes"]: notesFromMcpResult(result),
    };
  } catch (err) {
    // a vault's refusal (notesFromMcpResult) carries error_type; the hub's own and an older vault's are AccountToolErrors
    const type = err instanceof AccountToolError ? err.errorType : (err as { error_type?: unknown })?.error_type;
    return {
      vault: vault.name,
      error: err instanceof Error ? err.message : "query failed",
      ...(typeof type === "string" ? { error_type: type } : {}),
    };
  }
}

async function queryNotesOverlay(
  args: Record<string, unknown>,
  ctx: AccountToolContext,
  tool = "query-notes",
): Promise<{
  vaults_queried: string[];
  results: Array<{ vault: string; notes?: unknown; records?: unknown; error?: string; error_type?: string }>;
}> {
  const coverage = resolveCoverage(ctx.db, ctx.principal, installedVaults(ctx));
  let targets = coverage.vaults;
  if (typeof args.vault === "string" && args.vault.length > 0) {
    targets = [coveredVault(ctx, args.vault)];
  }
  const stripped = stripVaultArg(args);
  const settled = await Promise.allSettled(
    targets.map((v) => queryOneVaultMcp(ctx, v, stripped, tool)),
  );
  return {
    vaults_queried: targets.map((v) => v.name),
    results: settled.map((s, i) =>
      s.status === "fulfilled"
        ? s.value
        : {
            vault: targets[i]!.name,
            error: s.reason instanceof Error ? s.reason.message : "query failed",
          },
    ),
  };
}

export async function callVaultModuleTool(
  name: string,
  args: Record<string, unknown>,
  ctx: AccountToolContext,
): Promise<unknown> {
  if (FAN_OUT_TOOLS.has(name)) return queryNotesOverlay(args, ctx, name);
  if (VAULT_AGNOSTIC_TOOLS.has(name)) {
    // Any covered vault answers, tried in the order tools/list tries them, so the vault that listed it can answer it.
    // A `vault` given is ignored. A vault's own refusal (a page that isn't there) comes back as its isError result and is
    // answered as it is; only a vault that can't be reached (a throw) moves on to the next one.
    const coverage = resolveCoverage(ctx.db, ctx.principal, installedVaults(ctx));
    // A refusal, not a crash, when the key covers no vault to answer it (callTool answers AccountToolError as one).
    let last: unknown = new AccountToolError("no_vault", "This key covers no vault.");
    for (const v of schemaSourceCandidates(ctx, coverage.vaults)) {
      try {
        return await postVaultMcp(ctx, v, verbForVault(ctx, v.name), "tools/call", { name, arguments: stripVaultArg(args) });
      } catch (e) {
        last = e;
      }
    }
    throw last;
  }

  const hit = coveredVault(ctx, args.vault);
  const verb = verbForVault(ctx, hit.name);
  return postVaultMcp(ctx, hit, verb, "tools/call", {
    name,
    arguments: stripVaultArg(args),
  });
}

export const vaultModuleBackend: ModuleMcpBackend = {
  id: "vault",
  listTools: listVaultModuleTools,
  callTool: callVaultModuleTool,
};
