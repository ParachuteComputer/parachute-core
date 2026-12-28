/**
 * What a person says about their vaults, for their AI (T-476 several vaults): which one is main, and one line on what
 * each is for. Kept with the person's account on this hub (`vault_words`, hub-db.ts ensureVaultWords: no schema bump) and repeated by the account
 * door in its connect brief and in `list-vaults` (account-mcp.ts `briefRows`).
 *
 * `GET|PUT /account/vaults/<v>/brief` is how Parachute tells the hub. Who may say the words ({@link personFor}): the
 * owner's own account token, or a whole-vault sign-in for that vault at the level the person holds there (write,
 * unless they were only given read). Refused: any credential that opens the account door (what an AI holds on the
 * one address), a key made for an app or an agent (`POST /account/keys`, an agent's grant, a connection's), a
 * narrowed token, and a read-only sign-in of someone who may write. A token the owner mints by hand at write
 * (`parachute auth mint-token`) counts as theirs: give a script read, or a key. What this hub can't tell apart is the
 * person's Parachute from another app they signed in to one vault with write by OAuth: a box has no first-party
 * client (Parachute Cloud does, and holds its route to it). Such an app can already write every note in that vault;
 * here it can also set that one vault's line. So the line is cleaned hard (account-brief.ts cleanLabel), and the
 * words stay a hint and never authority: the door calls a vault main only when nobody else is in it (`mainOf`,
 * {@link sharedWith}), so a wrong hint can misfile a note among the person's own vaults and nowhere else.
 */
import type { Database } from "bun:sqlite";
import { LABEL_MAX, cleanLabel } from "./account-brief.ts";
import { ACCOUNT_SELF_ADMIN_SCOPE, ACCOUNT_SELF_WRITE_SCOPE } from "@openparachute/door-contract";
import { HOST_ADMIN_SCOPE } from "./admin-vaults.ts";
import { validateAccessToken } from "./jwt-sign.ts";
import { personLevelOnVault } from "./key-level.ts";
import { openInvites } from "./share-invites.ts";
import { isHubAdmin, vaultVerbsForRole } from "./users.ts";

export interface VaultWords {
  for: string | null;
  main: boolean;
}

/** Everything one person has said, by vault name. */
export function wordsFor(db: Database, userId: string): Map<string, VaultWords> {
  const rows = db.query<{ vault_name: string; label: string | null; main: number }, [string]>("SELECT vault_name, label, main FROM vault_words WHERE user_id = ?").all(userId);
  return new Map(rows.map((r) => [r.vault_name, { for: r.label, main: r.main === 1 }]));
}

/** Set a person's label and/or main mark on one vault. Marking one main unmarks their others: there is one. */
export function setWords(db: Database, userId: string, vault: string, change: { for?: string | null; main?: boolean }, now: Date = new Date()): VaultWords {
  const at = now.toISOString();
  db.transaction(() => {
    db.prepare("INSERT INTO vault_words (user_id, vault_name, label, main, updated_at) VALUES (?, ?, NULL, 0, ?) ON CONFLICT (user_id, vault_name) DO NOTHING").run(userId, vault, at);
    if (change.for !== undefined) db.prepare("UPDATE vault_words SET label = ?, updated_at = ? WHERE user_id = ? AND vault_name = ?").run(change.for, at, userId, vault);
    if (change.main === true) db.prepare("UPDATE vault_words SET main = 0, updated_at = ? WHERE user_id = ? AND vault_name <> ? AND main = 1").run(at, userId, vault);
    if (change.main !== undefined) db.prepare("UPDATE vault_words SET main = ?, updated_at = ? WHERE user_id = ? AND vault_name = ?").run(change.main ? 1 : 0, at, userId, vault);
    db.prepare("DELETE FROM vault_words WHERE user_id = ? AND vault_name = ? AND label IS NULL AND main = 0").run(userId, vault);
  })();
  return wordsFor(db, userId).get(vault) ?? { for: null, main: false };
}

/** A vault deleted: nobody's words about it stay, so a new vault of the same name inherits no label and is nobody's main. */
export function removeWordsForVault(db: Database, vault: string): number {
  return db.prepare("DELETE FROM vault_words WHERE vault_name = ?").run(vault).changes;
}

/** A vault renamed: the words follow it. */
export function renameWordsForVault(db: Database, oldName: string, newName: string): number {
  return db.prepare("UPDATE OR REPLACE vault_words SET vault_name = ? WHERE vault_name = ?").run(newName, oldName).changes;
}

/**
 * Who else is in `vault`, from `userId`'s side. Erring toward "shared": calling a vault theirs alone when someone else
 * reads it is the one mistake that puts a private note in front of a person.
 *   - Anyone but a hub admin: every vault is shared (the box's owner reads it and may write it).
 *   - Another hub admin exists: every vault is shared, for the same reason.
 *   - Another person has a role there (`user_vaults`).
 *   - An invite to it is open, of either kind (`share_invites`, or an older `invites` row that names the vault and
 *     makes no new one): someone may join at any moment, and a private note must not be waiting.
 *   - It is bound to a channel (`channel_vaults`): the room's roster becomes its members.
 * A key or an app acts as its owner, so it is not "someone else" here; a key handed to another person is one the hub
 * can't see.
 */
export function sharedWith(db: Database, userId: string, vault: string, now: Date = new Date()): { shared: boolean; othersWrite: boolean } {
  const all = { shared: true, othersWrite: true };
  if (!isHubAdmin(db, userId)) return all;
  if (db.query("SELECT 1 FROM users WHERE hub_role = 'admin' AND id <> ? LIMIT 1").get(userId)) return all;
  if (db.query("SELECT 1 FROM channel_vaults WHERE vault = ? LIMIT 1").get(vault)) return all;
  if (openInvites(db, vault, now).length > 0) return all;
  const legacy = db
    .query<{ role: string }, [string, string]>(
      "SELECT role FROM invites WHERE vault_name = ? AND provision_vault = 0 AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses",
    )
    .all(vault, now.toISOString());
  const others = db.query<{ role: string }, [string, string]>("SELECT role FROM user_vaults WHERE vault_name = ? AND user_id <> ?").all(vault, userId);
  const rows = [...legacy, ...others];
  return { shared: rows.length > 0, othersWrite: rows.some((r) => r.role !== "read") };
}

/**
 * Is a shared `vault` still `userId`'s own (T-641: "your shared vault", `BriefVault.owned`)? Its skills steer their AI
 * only if nobody else can write a skill there, so erring the other way from `sharedWith`: owned only when they are the
 * box's one hub admin, no one else holds a role that may mint admin on it (`write` does, vaultVerbsForRole; `member`
 * and `read` don't), no open invite of either kind would hand one out, and it is bound to no channel (whose roster the hub
 * doesn't rule). A vault theirs alone is owned without asking.
 */
export function ownsShared(db: Database, userId: string, vault: string, now: Date = new Date()): boolean {
  if (!isHubAdmin(db, userId)) return false;
  if (db.query("SELECT 1 FROM users WHERE hub_role = 'admin' AND id <> ? LIMIT 1").get(userId)) return false;
  if (db.query("SELECT 1 FROM channel_vaults WHERE vault = ? LIMIT 1").get(vault)) return false;
  const others = db.query<{ role: string }, [string, string]>("SELECT role FROM user_vaults WHERE vault_name = ? AND user_id <> ?").all(vault, userId);
  const legacy = db
    .query<{ role: string }, [string, string]>(
      "SELECT role FROM invites WHERE vault_name = ? AND provision_vault = 0 AND revoked_at IS NULL AND expires_at > ? AND used_count < max_uses",
    )
    .all(vault, now.toISOString());
  // an open share invite at `write` would hand out admin too, as an older invite would (T-1137)
  const shared = openInvites(db, vault, now);
  return ![...others, ...legacy, ...shared].some((r) => vaultVerbsForRole(r.role).includes("admin"));
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const err = (status: number, error: string, message: string) => json(status, { error, message });

/** How a token was made (`tokens.created_via`) when it was made on purpose for something other than the person:
 *  an app key (`POST /account/keys`), an agent's grant, a connection's credential. */
const MADE_FOR_ANOTHER = new Set(["app_key", "agent_grant", "connection_credential", "connection_provision"]);

/** Token fields that narrow nothing (vault-grants.ts keeps the same two). */
const NOT_NARROWING = new Set(["acts_for", "principal_pubkey"]);

/**
 * Why a valid credential isn't the person's own sign-in: a key made for an app or an agent, or one held to part of
 * the vault; null when it is theirs. A guest leaving a vault (api-share-invites.ts) asks the same.
 */
export function notThePersonsOwn(db: Database, payload: Record<string, unknown>): string | null {
  const via = typeof payload.jti === "string" ? (db.query<{ created_via: string | null }, [string]>("SELECT created_via FROM tokens WHERE jti = ?").get(payload.jti)?.created_via ?? null) : null;
  if (via !== null && MADE_FOR_ANOTHER.has(via)) return "this is a key made for an app or an agent";
  const perms = payload.permissions;
  const narrowed = perms !== undefined && perms !== null && (typeof perms !== "object" || Array.isArray(perms) || Object.keys(perms as object).some((k) => !NOT_NARROWING.has(k)));
  return narrowed ? "this credential is held to part of the vault" : null;
}

/** The person a request is from, when it carries a credential that may say their words for `vault`; else the refusal. */
async function personFor(req: Request, db: Database, vault: string, issuers: readonly string[], saying: boolean): Promise<{ sub: string } | Response> {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.get("authorization") ?? "");
  if (!m) return err(401, "unauthorized", "send your sign-in for this vault, or the owner's account token, as a Bearer");
  let payload: Record<string, unknown>;
  try {
    payload = (await validateAccessToken(db, m[1]!, issuers)).payload as Record<string, unknown>;
  } catch (e) {
    return err(401, "invalid_token", e instanceof Error ? e.message : String(e));
  }
  const sub = typeof payload.sub === "string" && payload.sub ? payload.sub : null;
  if (!sub) return err(401, "invalid_token", "token missing required `sub` claim");
  const scopes = typeof payload.scope === "string" ? payload.scope.split(/\s+/).filter(Boolean) : [];
  const person = personLevelOnVault(db, { userId: sub, isHubAdmin: false, authKind: "nostr", grant: null }, vault);
  if (person === null) return err(404, "vault_not_found", `you have no vault named "${vault}"`);
  // the owner's own account token (POST /account/token: a browser session or the owner's key)
  if (scopes.includes(HOST_ADMIN_SCOPE)) return { sub };
  const writes = scopes.includes(`vault:${vault}:write`) || scopes.includes(`vault:${vault}:admin`);
  const why =
    // anything that opens the account door is what an AI holds on the one address, whatever else it carries
    // (every scope that opens it is an `account:` scope: door-contract scopes.ts; host admin was let through above)
    scopes.some((s) => s.startsWith("account:"))
      ? "this is a connection to the account door"
      : // an OAuth sign-in is a key row too, the person's Parachute among them, so the test is how the token was made
        (notThePersonsOwn(db, payload) ??
        // reading the words back takes any sign-in for the vault; saying them takes all the person may do there
        // (write, unless they were only given read)
        (!(writes || scopes.includes(`vault:${vault}:read`)) || (saying && !writes && person !== "read")
          ? "this needs your own sign-in for the vault, at the level you hold there"
          : null));
  if (why) return err(403, "insufficient_scope", `${why}: what an AI is told about your vaults is said by you, in Parachute, with your own sign-in for ${vault}`);
  return { sub };
}

/** Route `GET|PUT /account/vaults/<v>/brief`; null for any other path. */
export async function routeVaultWords(req: Request, pathname: string, deps: { db: Database; issuer: string; knownIssuers?: readonly string[]; vaultExists: (name: string) => boolean; now?: () => Date }): Promise<Response | null> {
  const m = /^\/account\/vaults\/([^/]+)\/brief$/.exec(pathname);
  if (!m) return null;
  let vault: string;
  try {
    vault = decodeURIComponent(m[1]!);
  } catch {
    return err(400, "invalid_request", "the path is not valid percent-encoding");
  }
  if (req.method !== "GET" && req.method !== "PUT") return new Response(JSON.stringify({ error: "method_not_allowed", message: "use GET or PUT" }), { status: 405, headers: { allow: "GET, PUT", "content-type": "application/json" } });
  const who = await personFor(req, deps.db, vault, deps.knownIssuers ?? [deps.issuer], req.method === "PUT");
  if (who instanceof Response) return who;
  if (!deps.vaultExists(vault)) return err(404, "vault_not_found", `you have no vault named "${vault}"`);
  const now = deps.now?.() ?? new Date();
  const reply = (w: VaultWords) => {
    const s = sharedWith(deps.db, who.sub, vault, now);
    return json(200, { vault, for: w.for, main: w.main && !s.shared, shared: s.shared });
  };
  if (req.method === "GET") return reply(wordsFor(deps.db, who.sub).get(vault) ?? { for: null, main: false });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return err(400, "invalid_request", "send JSON: {for?: string | null, main?: boolean}");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return err(400, "invalid_request", "send JSON: {for?: string | null, main?: boolean}");
  const b = body as Record<string, unknown>;
  const change: { for?: string | null; main?: boolean } = {};
  if ("for" in b) {
    if (b.for !== null && typeof b.for !== "string") return err(400, "invalid_request", "`for` is one line of text, or null to clear it");
    if (typeof b.for === "string" && b.for.length > LABEL_MAX * 4) return err(400, "invalid_request", `\`for\` is one line, at most ${LABEL_MAX} characters`);
    change.for = cleanLabel(b.for);
  }
  if ("main" in b) {
    if (typeof b.main !== "boolean") return err(400, "invalid_request", "`main` is true or false");
    change.main = b.main;
  }
  if (change.for === undefined && change.main === undefined) return err(400, "invalid_request", "nothing to change: send `for`, `main` or both");
  // a main vault is where a thing goes when nobody said where, so nobody else may be in it
  if (change.main === true && sharedWith(deps.db, who.sub, vault, now).shared) return err(409, "shared_vault", `${vault} is shared: a main vault is one that is yours alone`);
  return reply(setWords(deps.db, who.sub, vault, change, now));
}
