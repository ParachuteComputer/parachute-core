/**
 * Account-level MCP tools for the self-host hub — the payload behind
 * `/account/mcp`.
 *
 * Hub-native tools live here (list-vaults, create-vault, grant/revoke/
 * list-access). The admin-shaped trio needs the `admin` verb on the vault,
 * which only `user_vaults.role = 'write'` carries — a `member`-role principal
 * reads and writes the vault but never sees these tools in `tools/list`.
 * Vault-shaped tools are a live `tools/list` + JSON-RPC proxy
 * (`account-mcp-backend.ts`) onto `/vault/<name>/mcp` — not REST clones. Cloud's twin in the identity worker is still a REST facade and
 * is out of this cut. Coverage is hub-shaped:
 *
 *   - Bearer is the cloud-shaped connection grant: `account:self:vaults`
 *     (legacy blanket / narrowed) or composed `account:self:vaults:*:<verb>`,
 *     plus `parachute:host:admin` as the operator bypass. REST `account:self:read`
 *     does NOT open this door — that scope lists vaults and usage, not notes.
 *   - NIP-98 is the Buzz path. First-admin → every vault + create. Anyone
 *     else → `user_vaults` ∩ services.json (fail-closed; read verb required).
 *     Auto-provisioned key-only users have no rows → empty list, no create.
 *
 * query-notes (the one account overlay) fans out through a 60s
 * `vault:<name>:read` mint to each vault's MCP `query-notes`. A failed
 * vault becomes that vault's `{ vault, error }` — never a whole-call
 * failure. Opt-in reuse: `PARACHUTE_ACCOUNT_MCP_HOP_TTL_SECONDS` (1..599)
 * mints once per (user, vault, verb) and reuses until TTL; unset keeps
 * the per-call 60s hop. See `account-mcp-hop.ts` (hub#918). Default off.
 */
import type { Database } from "bun:sqlite";
import {
  ACCOUNT_VAULTS_UNNARROWED,
  COMPOSED_VERB_RANK,
  type ComposedVaultVerb,
  accountVaultsGrant,
  composedAccountGrant,
} from "@openparachute/door-contract";
import { type AccountVaultMeta, listVaultsWithMeta } from "./account-api.ts";
import { type BriefVault, CREATE_VAULT_RULE, mainOf } from "./account-brief.ts";
import { HOST_ADMIN_SCOPE, provisionVault } from "./admin-vaults.ts";
import {
  GrantError,
  callerCanAdminVault,
  grantAccess,
  listAccess,
  parseGrantPubkey,
  parseGrantVault,
  revokeAccess,
} from "./grant-access.ts";
import type { SignAccessTokenOpts } from "./jwt-sign.ts";
import { keyLevelOnVault, levelSatisfies } from "./key-level.ts";
import type { KeyClaim } from "./keys.ts";
import { findPubkeyLink } from "./pubkey-links.ts";
import { inviteToVault, nameOnVault, openInvites, takeBackInvite } from "./share-invites.ts";
import { getUserById, isHubAdmin, vaultVerbsForUserVault } from "./users.ts";
import { endFiledGrants, typedKeysOn } from "./vault-grants.ts";
import { ownsShared, sharedWith, wordsFor } from "./vault-words.ts";

/** Hub account sentinel — account ≡ box. */
export const HUB_ACCOUNT_ID = "self";

/** Per-vault timeout for MCP JSON-RPC forwards and query-notes fan-out. */
export const FANOUT_TIMEOUT_MS = 10_000;

export const ACCOUNT_MCP_CLIENT_ID = "parachute-account";
export const FANOUT_TOKEN_TTL_SECONDS = 60;

export type AccountMcpAuthKind = "bearer" | "nostr";

export interface AccountConnectionGrant {
  wildcard: ComposedVaultVerb | null;
  /**
   * True when the wildcard is a 0.9.0 coverage scope with no level (`account:vaults`, `account:self:vaults`):
   * the person's role applies there. A verb-carrying `account:self:vaults:*:<verb>` caps at its verb (key-level.ts).
   */
  levelless: boolean;
  vaults: Map<string, ComposedVaultVerb>;
  create: boolean;
}

export interface AccountMcpPrincipal {
  userId: string;
  scopes: string[];
  authKind: AccountMcpAuthKind;
  clientId: string | undefined;
  /**
   * The Nostr pubkey that SIGNED this request (64 lowercase hex, NIP-01 form).
   *
   * Set only on the NIP-98 path (hub#937). Bearer / password / OAuth
   * connections leave it `undefined` — there is no key to name, and inventing
   * one would fabricate attribution.
   *
   * Several agents, each with their own key, routinely link to ONE hub user.
   * `userId` therefore cannot tell them apart; this can. It is carried
   * separately from `clientId` (which the NIP-98 door also formats as
   * `nostr:<pubkey>`) so downstream code never has to string-parse an
   * identifier whose format is a display choice.
   */
  pubkey?: string;
  /**
   * The named key this Bearer is (its signed top-level `key` claim, `{name, kind}`; keys.ts `KeyClaim`). The hop to
   * each vault carries it unchanged, so a write through the account door is stamped `via key:<name>`, exactly as the
   * same key writing at a vault door (vault core write-stamp.ts). Read only from the token the hub signed, never
   * from the request. Absent for NIP-98 and for credentials that are not named keys.
   */
  key?: KeyClaim;
  /**
   * The `jti` of the Bearer this request came with. The hop cache is keyed by it (account-mcp-backend.ts), so a hop
   * minted for one key is never handed to another, and a revoked key, refused at the door on every request, can
   * never reach its cached hop again.
   */
  tokenId?: string;
  /** First-admin, or a Bearer that already carries host:admin. */
  isHubAdmin: boolean;
  /** Present on Bearer (null only for NIP-98). host:admin is a synthetic wildcard. */
  grant: AccountConnectionGrant | null;
}

export class AccountToolError extends Error {
  constructor(
    public readonly errorType: string,
    message: string,
    public readonly extra?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "AccountToolError";
  }
}

export interface Coverage {
  covered: "all" | "listed";
  vaults: AccountVaultMeta[];
  names: string[];
  create: boolean;
}

export interface AccountToolContext {
  db: Database;
  issuer: string;
  manifestPath: string;
  principal: AccountMcpPrincipal;
  now?: () => Date;
  runCommand?: (cmd: readonly string[]) => Promise<{
    exitCode: number;
    stdout: string;
    stderr: string;
  }>;
  fetchImpl?: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  signToken?: (db: Database, opts: SignAccessTokenOpts) => Promise<{ token: string }>;
  /** Send a request to a vault through the hub's own proxy (vault-grants.ts): revoke-access ends the vault's grants
   *  for the person's typed keys with it, as leaving and the statements route do. */
  forward?: (req: Request) => Promise<Response | undefined>;
}

/** MCP tool annotations (T-456, T-573): display title and what a tool does to the account, so a client can tell a read from a change. */
export interface AccountToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}
const READ_ONLY = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

export interface AccountMcpTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations: AccountToolAnnotations;
  execute(args: Record<string, unknown>, ctx: AccountToolContext): Promise<unknown>;
}

function raiseVaultVerb(
  map: Map<string, ComposedVaultVerb>,
  name: string,
  verb: ComposedVaultVerb,
): void {
  const cur = map.get(name);
  if (!cur || COMPOSED_VERB_RANK[verb] > COMPOSED_VERB_RANK[cur]) map.set(name, verb);
}

/**
 * Unify legacy Wave A `account:<id>:vaults` with the composed grammar.
 * Returns null when the set confers nothing that opens this door.
 */
export function buildAccountConnectionGrant(
  scopes: readonly string[],
  accountId: string = HUB_ACCOUNT_ID,
): AccountConnectionGrant | null {
  const composed = composedAccountGrant(scopes, accountId);
  let wildcard = composed.wildcard;
  const vaults = new Map(composed.vaults);
  let create = composed.create;
  let levelless = false;
  if (scopes.includes(ACCOUNT_VAULTS_UNNARROWED)) {
    create = true;
    levelless = true;
    if (wildcard === null) wildcard = "read";
  }
  const legacy = accountVaultsGrant(scopes, accountId);
  if (legacy !== null) {
    create = true;
    if ("blanket" in legacy) {
      levelless = true;
      if (wildcard === null) wildcard = "read";
    } else {
      for (const name of legacy.vaults) raiseVaultVerb(vaults, name, "read");
    }
  }
  if (scopes.includes(HOST_ADMIN_SCOPE)) {
    return { wildcard: "admin", levelless: false, vaults, create: true };
  }
  const opensDoor = wildcard !== null || vaults.size > 0 || create;
  return opensDoor ? { wildcard, levelless, vaults, create } : null;
}

function canCreate(principal: AccountMcpPrincipal): boolean {
  if (principal.authKind === "nostr") return principal.isHubAdmin;
  return principal.grant?.create === true;
}

function assignedReadable(
  db: Database,
  userId: string,
  installed: AccountVaultMeta[],
): AccountVaultMeta[] {
  const user = getUserById(db, userId);
  const assigned = new Set(user?.assignedVaults ?? []);
  return installed.filter((v) => {
    if (!assigned.has(v.name)) return false;
    const verbs = vaultVerbsForUserVault(db, userId, v.name);
    return verbs?.includes("read");
  });
}

/**
 * Live coverage. NIP-98 is assignment. Bearer is the connection grant ∩
 * currently installed vaults (and ∩ assignment when the subject is not
 * first-admin). host:admin is unrestricted.
 */
export function resolveCoverage(
  db: Database,
  principal: AccountMcpPrincipal,
  installed: AccountVaultMeta[],
): Coverage {
  if (principal.authKind === "nostr") {
    if (principal.isHubAdmin || isHubAdmin(db, principal.userId)) {
      return {
        covered: "all",
        vaults: installed,
        names: installed.map((v) => v.name),
        create: true,
      };
    }
    const vaults = assignedReadable(db, principal.userId, installed);
    return { covered: "listed", vaults, names: vaults.map((v) => v.name), create: false };
  }

  const grant = principal.grant;
  const create = grant?.create === true;
  const owned =
    principal.isHubAdmin || isHubAdmin(db, principal.userId)
      ? installed
      : assignedReadable(db, principal.userId, installed);

  if (!grant || grant.wildcard !== null) {
    const covered = grant?.wildcard !== null || principal.isHubAdmin ? "all" : "listed";
    return { covered, vaults: owned, names: owned.map((v) => v.name), create };
  }
  const vaults = owned.filter((v) => grant.vaults.has(v.name));
  return { covered: "listed", vaults, names: vaults.map((v) => v.name), create };
}

export function installedVaults(ctx: AccountToolContext): AccountVaultMeta[] {
  return listVaultsWithMeta(ctx.manifestPath, ctx.issuer);
}

/**
 * Per-call write check: the key's level on that vault is at least write (`keyLevelOnVault`, the 1.0 grants seam).
 * Opening the account door (list/query) is not write.
 */
export function canWriteVault(
  db: Database,
  principal: AccountMcpPrincipal,
  vaultName: string,
): boolean {
  return levelSatisfies(keyLevelOnVault(db, principal, vaultName), "write");
}

/** The verb of the hop token for `vaultName`: the key's level there (`keyLevelOnVault`), never the person's role. */
export function verbForVault(ctx: AccountToolContext, vaultName: string): ComposedVaultVerb {
  const level = keyLevelOnVault(ctx.db, ctx.principal, vaultName);
  // Coverage only lists vaults this connection reaches, so no level here is a bug: refuse rather than mint a guess.
  if (level === null) throw new AccountToolError("forbidden", `this connection has no access to vault "${vaultName}"`);
  return level;
}

/**
 * What this connection is told about each vault it reaches (T-476 several vaults): its level there, whether other
 * people read it, the person's own line on what it is for, and which one is main. The connect brief and `list-vaults`
 * are both built from these rows, so they never disagree. The person's words come from `vault_words`; a vault's own
 * description is never read here (another person can write it).
 */
export function briefRows(ctx: AccountToolContext, coverage: Coverage = resolveCoverage(ctx.db, ctx.principal, installedVaults(ctx))): BriefVault[] {
  const now = ctx.now?.() ?? new Date();
  const words = wordsFor(ctx.db, ctx.principal.userId);
  const rows = coverage.vaults.flatMap((v) => {
    const level = keyLevelOnVault(ctx.db, ctx.principal, v.name);
    if (level === null) return [];
    const s = sharedWith(ctx.db, ctx.principal.userId, v.name, now);
    // T-641: a shared vault is theirs only while nobody else there may write its skills (vault-words.ts ownsShared).
    return [{ name: v.name, level, ...s, owned: !s.shared || ownsShared(ctx.db, ctx.principal.userId, v.name, now), for: words.get(v.name)?.for ?? null }];
  });
  const hint = [...words].find(([, w]) => w.main)?.[0] ?? null;
  const main = mainOf(rows, hint);
  return rows.map((r) => ({ ...r, main: r.name === main }));
}

const listVaultsTool: AccountMcpTool = {
  name: "list-vaults",
  annotations: { title: "List vaults", ...READ_ONLY },
  description:
    "List the vaults this connection can reach: each one's name, URL and version, your level there (`level`), whether " +
    "other people read it (`shared`), which is the person's main vault (`main`), and their own line on what it is for " +
    "(`for`). `covered` says whether the grant covers ALL of the hub's vaults or a listed subset. " +
    "Catalog caveat: the other tools are listed from your highest-level vault; a vault where you hold less may refuse one.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  async execute(_args, ctx) {
    const coverage = resolveCoverage(ctx.db, ctx.principal, installedVaults(ctx));
    const rows = new Map(briefRows(ctx, coverage).map((r) => [r.name, r]));
    return {
      covered: coverage.covered,
      vaults: coverage.vaults.map((v) => {
        const r = rows.get(v.name);
        return {
          name: v.name,
          url: v.url,
          version: v.version,
          ...(r ? { level: r.level, main: r.main, shared: r.shared, ...(r.for ? { for: r.for } : {}) } : {}),
        };
      }),
    };
  },
};

/** The longest description `create-vault` takes (T-573). */
const MAX_VAULT_DESCRIPTION = 10_000;

const createVaultTool: AccountMcpTool = {
  name: "create-vault",
  annotations: { title: "Create vault", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    `${CREATE_VAULT_RULE} Creates a new vault on this hub. Returns the new vault's name and URL. ` +
    "Does not return a vault token — mint one out of band if you need a credential.",
  inputSchema: {
    type: "object",
    properties: {
      name: {
        type: "string",
        description: "The vault name (lowercase letters, numbers, hyphens, and underscores).",
      },
      description: {
        type: "string",
        description: "Optional description for the new vault (included in AI connections' initialize instructions).",
        maxLength: 10_000,
      },
    },
    required: ["name"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    if (!canCreate(ctx.principal)) {
      throw new AccountToolError(
        "create_not_granted",
        "This connection was not granted permission to create vaults.",
      );
    }
    let description: string | undefined;
    if (args.description !== undefined) {
      if (typeof args.description !== "string") {
        throw new AccountToolError(
          "invalid_description",
          "description must be a string.",
        );
      }
      const trimmed = args.description.trim();
      // Every AI connection's instructions carry it, and it reaches the vault CLI as one argument: keep it short.
      if (trimmed.length > MAX_VAULT_DESCRIPTION) {
        throw new AccountToolError(
          "invalid_description",
          `description is ${trimmed.length} characters; at most ${MAX_VAULT_DESCRIPTION}.`,
        );
      }
      if (trimmed.length > 0) {
        description = trimmed;
      }
    }
    const rawName = typeof args.name === "string" ? args.name : "";
    const provisioned = await provisionVault(rawName, {
      db: ctx.db,
      issuer: ctx.issuer,
      manifestPath: ctx.manifestPath,
      ...(getUserById(ctx.db, ctx.principal.userId) ? { ownerUserId: ctx.principal.userId } : {}),
      ...(description !== undefined ? { description } : {}),
      ...(ctx.runCommand ? { runCommand: ctx.runCommand } : {}),
    });
    if (!provisioned.ok) {
      const message = provisioned.message;
      if (provisioned.status === 400 && /reserved/i.test(message)) {
        throw new AccountToolError("reserved", "That name is reserved. Please choose another.");
      }
      if (provisioned.status === 400) {
        throw new AccountToolError(
          "invalid_name",
          "Use lowercase letters, numbers, hyphens, and underscores.",
        );
      }
      throw new AccountToolError("server_error", message);
    }
    if (!provisioned.created) {
      throw new AccountToolError("vault_taken", "That vault name is already taken.");
    }
    return {
      name: provisioned.entry.name,
      url: provisioned.entry.url,
      ...(description !== undefined ? { description } : {}),
    };
  },
};

function installedNameSet(ctx: AccountToolContext): Set<string> {
  return new Set(installedVaults(ctx).map((v) => v.name));
}

function throwGrant(err: unknown): never {
  if (err instanceof GrantError) throw new AccountToolError(err.errorType, err.message);
  throw err;
}

const grantAccessTool: AccountMcpTool = {
  name: "grant-access",
  annotations: { title: "Grant vault access", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, // can lower a role already there
  description:
    "Give a Nostr pubkey access to one vault. Creates a key-only hub user if the " +
    "pubkey is not yet linked. Writes one user_vaults row — does not replace the " +
    "target's other vaults. Role is read, member, or write, and cannot be granted " +
    "unless you can admin that vault. Prefer `member` unless the target genuinely " +
    "needs to re-grant: `write` carries vault admin.",
  inputSchema: {
    type: "object",
    properties: {
      pubkey: {
        type: "string",
        description:
          "Nostr public key, hex or npub: either a 64-character lowercase-hex x-only " +
          "key or an npub1… (NIP-19 bech32) key. The npub is decoded to hex.",
      },
      vault: { type: "string", description: "Installed vault name." },
      role: {
        type: "string",
        enum: ["read", "member", "write"],
        description:
          'Access role. "read" is read-only; "member" is read+write with NO admin ' +
          "(cannot grant/revoke/list access) and may not shape the vault: no new type or " +
          'field, no description (a guest; for your own AI use "write"); "write" is full vault authority ' +
          "(read/write/admin, and therefore may re-grant to anyone).",
      },
    },
    required: ["pubkey", "vault", "role"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      return await grantAccess(
        ctx.db,
        // `via` is stamped at the door, not carried on the principal: the
        // principal describes WHO, this describes WHICH ENTRANCE.
        { ...ctx.principal, via: "mcp" },
        args,
        installedNameSet(ctx),
        ctx.now ?? (() => new Date()),
      );
    } catch (err) {
      throwGrant(err);
    }
  },
};

const revokeAccessTool: AccountMcpTool = {
  name: "revoke-access",
  annotations: { title: "Revoke vault access", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  description:
    "Remove one vault grant from a Nostr pubkey. Their apps' tokens and consent for that vault " +
    "end at once. Leaves the hub user and any other vaults in place. Refuses the hub owner " +
    "(unrestricted by construction).",
  inputSchema: {
    type: "object",
    properties: {
      pubkey: {
        type: "string",
        description:
          "Nostr public key, hex or npub: either a 64-character lowercase-hex x-only " +
          "key or an npub1… (NIP-19 bech32) key. The npub is decoded to hex.",
      },
      vault: { type: "string", description: "Installed vault name." },
    },
    required: ["pubkey", "vault"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const now = ctx.now?.() ?? new Date();
      // their keys held to types, read before the role goes, so the grants the vault keeps for them end too: the same
      // cleanup as leaving and the statements route (vault-grants.ts endMembership)
      let typed: string[] = [];
      try {
        const link = findPubkeyLink(ctx.db, parseGrantPubkey(args.pubkey));
        if (link) typed = typedKeysOn(ctx.db, link.userId, parseGrantVault(args.vault), now);
      } catch (err) {
        // a bad pubkey or vault: revokeAccess answers it in words below
        if (!(err instanceof GrantError)) throw err;
      }
      const result = revokeAccess(ctx.db, { ...ctx.principal, via: "mcp" }, args, installedNameSet(ctx));
      if (result.revoked && typed.length > 0) {
        if (ctx.forward) {
          await endFiledGrants({ db: ctx.db, issuer: ctx.issuer, forward: ctx.forward }, result.vault, typed);
        } else {
          console.warn(`[grants] revoke-access on ${result.vault}: no route to the vault, so its grants for ${typed.join(", ")} stay behind revoked tokens`);
        }
      }
      return result;
    } catch (err) {
      throwGrant(err);
    }
  },
};

const listAccessTool: AccountMcpTool = {
  name: "list-access",
  annotations: { title: "List vault access", ...READ_ONLY },
  description:
    "List pubkey → vault grants this connection can admin. Omit `vault` for every " +
    "such grant; pass it to filter to one vault. Password-only users without a " +
    "linked key are not included. Each row carries granted_by_pubkey and " +
    "granted_via (both null for grants made before the hub recorded a grantor).",
  inputSchema: {
    type: "object",
    properties: {
      vault: {
        type: "string",
        description: "Restrict to one installed vault. Omit to list every vault you can admin.",
      },
    },
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      const { access } = listAccess(ctx.db, ctx.principal, args, installedNameSet(ctx));
      // each person's name on that vault (share-invites.ts), and, for one vault, its open invites
      const named = access.map((r) => ({ ...r, name: nameOnVault(ctx.db, r.user_id, r.vault) }));
      const vault = typeof args.vault === "string" && args.vault !== "" ? parseGrantVault(args.vault) : null;
      return vault ? { access: named, invites: openInvites(ctx.db, vault, ctx.now?.() ?? new Date()) } : { access: named };
    } catch (err) {
      throwGrant(err);
    }
  },
};

/**
 * Invites are made and taken back with the owner's own key (NIP-98), or the operator's credential: never by an app's
 * or an AI's connection (an OAuth `account:vaults` connection takes the person's role, so it could otherwise mint a
 * link that lets anyone in). app docs/design/SHARING.md.
 */
function signedByThePerson(ctx: AccountToolContext): boolean {
  return ctx.principal.authKind === "nostr" || ctx.principal.scopes.includes(HOST_ADMIN_SCOPE);
}
function needsTheirKey(ctx: AccountToolContext): void {
  if (!signedByThePerson(ctx)) {
    throw new AccountToolError("key_required", "Invites are made with the owner's own key (a request it signs), not an app's or an AI's connection.");
  }
}

const inviteToVaultTool: AccountMcpTool = {
  name: "invite-to-vault",
  annotations: { title: "Invite to vault", readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  description:
    "Invite someone to one vault, by name. Answers a link that works once, for 7 days: whoever accepts it with their " +
    "own Nostr key becomes a collaborator on the vault (`role`: \"read\", \"member\" [default: read and write, never admin], " +
    "or \"write\" [read, write and manage]), named as you named them. The code in the link is shown only now. " +
    "`from` is your own name, as the people you invite will see it.",
  inputSchema: {
    type: "object",
    properties: {
      vault: { type: "string", description: "Installed vault name." },
      name: { type: "string", description: "Who the invite is for, as you'd call them (1 to 40 characters)." },
      role: {
        type: "string",
        enum: ["read", "member", "write"],
        description: 'Access level for the invitee: "read" (read only), "member" (read and write, no admin; default), or "write" (read, write and manage).',
      },
      from: { type: "string", description: "Your own name, as they will see it (kept for next time)." },
    },
    required: ["vault", "name"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      needsTheirKey(ctx);
      const now = ctx.now ?? (() => new Date());
      return inviteToVault(ctx.db, { ...ctx.principal, via: "mcp" }, args, installedNameSet(ctx), ctx.issuer, now);
    } catch (err) {
      throwGrant(err);
    }
  },
};

const takeBackInviteTool: AccountMcpTool = {
  name: "take-back-invite",
  annotations: { title: "Cancel vault invite", readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  description: "Take back an invite to a vault nobody has accepted yet (its id is in list-access's `invites`).",
  inputSchema: {
    type: "object",
    properties: {
      vault: { type: "string", description: "Installed vault name." },
      id: { type: "string", description: "The invite's id." },
    },
    required: ["vault", "id"],
    additionalProperties: false,
  },
  async execute(args, ctx) {
    try {
      needsTheirKey(ctx);
      const now = ctx.now ?? (() => new Date());
      return takeBackInvite(ctx.db, { ...ctx.principal, via: "mcp" }, args, installedNameSet(ctx), now);
    } catch (err) {
      throwGrant(err);
    }
  },
};

/** The tools only a connection that can admin some vault sees. */
const ADMIN_TOOLS: ReadonlySet<string> = new Set(["grant-access", "revoke-access", "list-access", "invite-to-vault", "take-back-invite"]);

/** Hub-native catalog. Vault-shaped tools come from a live module `tools/list`. */
export const ACCOUNT_MCP_TOOLS: readonly AccountMcpTool[] = [
  listVaultsTool,
  createVaultTool,
  grantAccessTool,
  revokeAccessTool,
  listAccessTool,
  inviteToVaultTool,
  takeBackInviteTool,
];

/** Hub-native names win on collision with a module backend. */
export const HUB_NATIVE_TOOL_NAMES: ReadonlySet<string> = new Set(
  ACCOUNT_MCP_TOOLS.map((t) => t.name),
);

/**
 * Hub-native catalog filtered by what this principal can actually call.
 * Admin-shaped tools are invisible below the verb, not just refused.
 * Vault-shaped tools are merged in by `account-mcp-http.ts` from a live list.
 */
export function toolsForPrincipal(ctx: AccountToolContext): readonly AccountMcpTool[] {
  const installed = installedVaults(ctx);
  const coverage = resolveCoverage(ctx.db, ctx.principal, installed);
  const canAdmin = coverage.vaults.some((v) => callerCanAdminVault(ctx.db, ctx.principal, v.name));
  const create = canCreate(ctx.principal);
  return ACCOUNT_MCP_TOOLS.filter((t) => {
    if (t.name === "create-vault") return create;
    if ((t.name === "invite-to-vault" || t.name === "take-back-invite") && !signedByThePerson(ctx)) return false;
    if (ADMIN_TOOLS.has(t.name)) {
      return canAdmin;
    }
    return true;
  });
}
