/**
 * What a person says about their vaults, for their AI (T-476 several vaults): which one is main, and one line on what
 * each is for. Kept with the person's account on this hub (`vault_words`, migration 25) and repeated by the account
 * door in its connect brief and in `list-vaults` (account-mcp.ts `briefRows`).
 *
 * `GET|PUT /account/vaults/<v>/brief` is how Parachute tells the hub. It takes a credential of the person's for that
 * vault: a whole-vault token (their Parachute's sign-in), or the owner's account token. An account-door connection
 * (a key or token for `/account/mcp`, which is what an AI holds there) is not one, so an AI on the one address can't
 * rewrite what it is told. The words are a hint and never authority: the door calls a vault main only when nobody
 * else is in it (`mainOf`), so a wrong hint can misfile a note among the person's own vaults and nowhere else.
 */
import type { Database } from "bun:sqlite";
import { LABEL_MAX, cleanLabel } from "./account-brief.ts";
import { ACCOUNT_SELF_ADMIN_SCOPE, ACCOUNT_SELF_WRITE_SCOPE } from "@openparachute/door-contract";
import { HOST_ADMIN_SCOPE } from "./admin-vaults.ts";
import { validateAccessToken } from "./jwt-sign.ts";
import { personLevelOnVault } from "./key-level.ts";
import { openInvites } from "./share-invites.ts";
import { isHubAdmin } from "./users.ts";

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
    db.prepare("DELETE FROM vault_words WHERE user_id = ? AND label IS NULL AND main = 0").run(userId);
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
 * Who else is in `vault`, from `userId`'s side. The hub's owner reaches every vault on the box, so for anyone else
 * every vault is shared (the owner reads it and may write it). For the owner, a vault is shared once another person
 * has a role there, or an invite to it is open (someone may join at any moment; a private note must not be waiting).
 */
export function sharedWith(db: Database, userId: string, vault: string, now: Date = new Date()): { shared: boolean; othersWrite: boolean } {
  if (!isHubAdmin(db, userId)) return { shared: true, othersWrite: true };
  const others = db
    .query<{ user_id: string; role: string }, [string, string]>("SELECT user_id, role FROM user_vaults WHERE vault_name = ? AND user_id <> ?")
    .all(vault, userId)
    .filter((r) => !isHubAdmin(db, r.user_id));
  const invited = openInvites(db, vault, now).length > 0;
  return { shared: others.length > 0 || invited, othersWrite: invited || others.some((r) => r.role !== "read") };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const err = (status: number, error: string, message: string) => json(status, { error, message });

/** Token fields that narrow nothing (vault-grants.ts keeps the same two). */
const NOT_NARROWING = new Set(["acts_for", "principal_pubkey"]);

/** The person a request is from, when it carries a credential of theirs for `vault`; else the refusal. */
async function personFor(req: Request, db: Database, vault: string, issuers: readonly string[]): Promise<{ sub: string; level: "read" | "write" } | Response> {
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
  if ([HOST_ADMIN_SCOPE, ACCOUNT_SELF_ADMIN_SCOPE, ACCOUNT_SELF_WRITE_SCOPE].some((s) => scopes.includes(s))) return { sub, level: person === "read" ? "read" : "write" };
  const perms = payload.permissions;
  const narrowed = perms !== undefined && perms !== null && (typeof perms !== "object" || Array.isArray(perms) || Object.keys(perms as object).some((k) => !NOT_NARROWING.has(k)));
  const has = (v: string) => scopes.includes(`vault:${vault}:${v}`);
  if (narrowed || !(has("read") || has("write") || has("admin"))) {
    return err(403, "insufficient_scope", `this needs your own sign-in for ${vault}, whole-vault, or the owner's account token; a connection to the account door can't change what it is told`);
  }
  return { sub, level: (has("write") || has("admin")) && person !== "read" ? "write" : "read" };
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
  const who = await personFor(req, deps.db, vault, deps.knownIssuers ?? [deps.issuer]);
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
  if (change.main === true) {
    if (who.level !== "write") return err(403, "insufficient_scope", `marking ${vault} as your main vault needs write there`);
    // a main vault is where a thing goes when nobody said where, so nobody else may be in it
    if (sharedWith(deps.db, who.sub, vault, now).shared) return err(409, "shared_vault", `${vault} is shared: a main vault is one that is yours alone`);
  }
  return reply(setWords(deps.db, who.sub, vault, change, now));
}
