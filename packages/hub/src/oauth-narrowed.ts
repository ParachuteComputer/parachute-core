/**
 * An app held to some types at consent (BYOP slice 1; docs/SPEC-1.0-grants.md §7.3). It asks for them on the authorize
 * request (`types`, space-separated, beside `vault:read`/`vault:write`) and the person may only narrow that; or it
 * asks for the vault, as Claude and ChatGPT do, and the person ticks "Only some types" and picks them (S14: the page
 * comes back as if the app had asked for every type the vault has, none ticked). Beside `types` an app may ask for some
 * folders (`paths`, S15), which the person may likewise only narrow. Either way Allow files a door grant at the vault exactly as a typed key does (account-keys.ts). The app's tokens carry the grant's id
 * (`permissions.grant`) and are signed with its name as their key; the vault reads the rules from its own row.
 *
 * What the hub keeps must never turn into a plain whole-vault token, on this release, a later one, or an earlier one:
 *   - `permissions` is stored text, copied into every token the app gets as it stands, never read: what a later release
 *     writes there reaches the vault, which refuses what it doesn't know.
 *   - A hub from before this (0.9) mints without `permissions`, so it must find nothing to mint from: the refresh row's
 *     hash carries a prefix its lookup never matches (jwt-sign.ts NARROWED_HASH_PREFIX), and the code's PKCE method is
 *     one it refuses (auth-codes.ts NARROWED_PKCE).
 *   - No consent is remembered for it, and the ones that would let a hub skip the page for the whole vault go
 *     (`narrowApp`). So the page is always shown, and only a pressed Allow files a grant.
 * Narrowing ends what this client held in the vault before, unless the new Allow covers it (a second device with the
 * same types keeps its own). An older registration under the same name is another client: its tokens go on.
 */
import type { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import type { AuthCode } from "./auth-codes.ts";
import { redirectHome } from "./clients.ts";
import { folderWithin, foldersProblem } from "./folders.ts";
import { revokeFamily } from "./jwt-sign.ts";
import { scopedBuiltinProblem } from "./permissions-claim.ts";
import { GRANT_VERBS_READ, GRANT_VERBS_WRITE, type VaultGrantsDeps, callVault, callVaultGrants, endFiledGrant } from "./vault-grants.ts";

/** A type an app may be held to: printable ASCII with no space, not `*` or `__proto__` (vault core grants.ts holds the same rule). */
export const TYPE_NAME_RE = /^(?!__proto__$)[!-~]{1,128}$/;
export const MAX_TYPES = 64;
/** A narrowed app is asked again after a year (the vault holds a grant 366 days at most). */
const GRANT_MS = 365 * 86_400_000;
/** The door's own name on the calls that file and end these grants: a member who allows an app is no vault admin. */
const FILED_BY = "hub-internal";
const VAULT_LEVEL_RE = /^vault:(?:([a-z0-9_-]+):)?(read|write)$/;

/** The `types` ask as names; empty when the app asked for none. */
export const askedTypes = (raw: string | null | undefined): string[] => (raw ?? "").split(" ").filter(Boolean);

/** Why an app can't be held to this ask, in words; null when it can. Refused, never widened to the whole vault. */
export function typesAskProblem(raw: string, scopes: readonly string[]): string | null {
  const types = askedTypes(raw);
  if (types.length > MAX_TYPES) return `types: at most ${MAX_TYPES}`;
  return typesListProblem(raw, scopes);
}

/** typesAskProblem for the list the person picks from, which may be longer than what one app may be given. */
export function typesListProblem(raw: string, scopes: readonly string[]): string | null {
  const types = askedTypes(raw);
  if (types.length === 0) return "types: name at least one type, separated by spaces, once; leave it out for the whole vault";
  if (new Set(types).size !== types.length) return "types: each once";
  if (types.some((t) => !TYPE_NAME_RE.test(t) || t === "*")) return "types: type names, printable and not *; leave it out for the whole vault";
  if (scopedBuiltinProblem({ scoped_tags: types })) return "types: one of these is Parachute's own and can't be granted";
  return typedScopesProblem(scopes);
}

/** The `paths` ask as folders. They are separated by a space, and a folder may hold one, so only a space after a `/` parts two. */
export const askedPaths = (raw: string | null | undefined): string[] => (raw ? raw.split(/(?<=\/) /) : []);

/** Why an app can't be held to these folders, in words; null when it can, or asked for none. Refused, never widened to anywhere. */
export function pathsAskProblem(raw: string | null | undefined, types: string | null | undefined): string | null {
  if (raw == null) return null;
  if (types == null) return "paths: folders go with types; ask for the types too";
  const problem = foldersProblem(askedPaths(raw));
  return problem ? `paths: ${problem}` : null;
}

/** Types narrow read and write of one vault, nothing else: an admin or account scope beside them would reach past them. */
export function typedScopesProblem(scopes: readonly string[]): string | null {
  const vaults = new Set(scopes.map((s) => VAULT_LEVEL_RE.exec(s)).map((m) => (m ? (m[1] ?? "") : null)));
  return vaults.size === 1 && !vaults.has(null) ? null : "types go with vault:read and vault:write of one vault, and no other scope";
}

/** What an app that didn't ask for types keeps when the person holds it to some: read and write, never what is beside them. */
export const typedLevels = (scopes: readonly string[]): string[] => scopes.filter((s) => VAULT_LEVEL_RE.test(s));

export interface NarrowedDeps {
  issuer: string;
  /** The hub's own vault proxy (vault-grants.ts). */
  forward?: (req: Request) => Promise<Response | undefined>;
  /** `VAULT_ANSWERS_MS`, for a test. */
  vaultAnswersMs?: number;
  now?: () => Date;
}
/** An Allow waits for the vault, and the app's next Allow waits for that one. Well under the minute a code lasts. */
const VAULT_ANSWERS_MS = 15_000;
const vaultDeps = (db: Database, deps: NarrowedDeps): VaultGrantsDeps => ({ db, issuer: deps.issuer, vaultAnswersMs: deps.vaultAnswersMs ?? VAULT_ANSWERS_MS, ...(deps.forward ? { forward: deps.forward } : {}) });

/** The stored `permissions` as the claim to sign, whole and unread; null when it isn't an object (nothing is minted). */
export function storedPermissions(text: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(text) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** When this app's grant ends, by its key (made when the app got its first token); null when the family has no key. */
export function narrowedUntil(db: Database, familyId: string): Date | null {
  const key = db.prepare("SELECT k.created_at AS at FROM keys k JOIN tokens t ON t.jti = k.jti WHERE t.family_id = ? LIMIT 1").get(familyId) as { at: string } | null;
  return key ? new Date(Date.parse(key.at) + GRANT_MS) : null;
}
/** The end a grant filed now gets: what the consent page says. */
export const grantEnd = (now: Date): Date => new Date(now.getTime() + GRANT_MS);

/** A grant's id, and its key's name: the app's name, so its writes read well, and a random part, so none is reused. */
function newGrantId(clientName: string | null): string {
  const slug = (clientName ?? "").normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/, "");
  return `${slug || "app"}-${randomBytes(6).toString("hex")}`;
}

/** File the grant at the vault. Nothing is recorded here yet, so a vault that doesn't take it leaves nothing behind. */
export async function fileAppGrant(
  db: Database,
  deps: NarrowedDeps,
  ask: { clientName: string | null; vault: string; scopes: readonly string[]; types: readonly string[]; paths: readonly string[] | null },
): Promise<{ id: string } | { error: "grant_failed" | "types_refused" }> {
  const id = newGrantId(ask.clientName);
  const verbs = ask.scopes.includes(`vault:${ask.vault}:write`) ? [...GRANT_VERBS_WRITE] : [...GRANT_VERBS_READ];
  // a vault name just freed by a rename is still reserved, and signing for it throws
  // no answer in time, and taken after all: nobody holds it
  const late = (status: number) => void ((status === 200 || status === 201) && endAppGrants(db, deps, [{ vault: ask.vault, id }]));
  const filed = await callVaultGrants({ ...vaultDeps(db, deps), late }, FILED_BY, ask.vault, "PUT", id, {
    grantee: `key:${id}`,
    types: Object.fromEntries(ask.types.map((t) => [t, verbs])),
    ...(ask.paths ? { paths: ask.paths } : {}),
    expires_at: grantEnd(deps.now?.() ?? new Date()).toISOString(),
  }).catch((e) => {
    console.warn(`[grants] no call to ${ask.vault}: ${e instanceof Error ? e.message : String(e)}`);
    return undefined;
  });
  if (filed?.status === 201 || filed?.status === 200) return { id };
  console.warn(`[grants] ${ask.vault} didn't take an app's grant (${filed ? `${filed.status} ${(await filed.text().catch(() => "")).slice(0, 200)}` : "unreachable"})`);
  if (filed?.status === 400) return { error: "types_refused" };
  // no clear answer: it may have been kept
  void endAppGrants(db, deps, [{ vault: ask.vault, id }]);
  return { error: "grant_failed" };
}

/** The types of `vault` an app can be held to, by name, and how many of its own a grant can't name; null when the vault doesn't say. */
export async function vaultTypes(db: Database, deps: NarrowedDeps, vault: string): Promise<{ names: string[]; unnamable: number } | null> {
  try {
    const r = await callVault(vaultDeps(db, deps), FILED_BY, vault, "GET", "types");
    if (r?.status !== 200) return null;
    const all = [...new Set(((await r.json()) as { name?: unknown }[]).map((t) => t.name).filter((n): n is string => typeof n === "string"))];
    // whole names first: "meeting note" split at its space would be two other types
    const named = all.filter((n) => TYPE_NAME_RE.test(n));
    return { names: named.filter((n) => typesListProblem(n, ["vault:read"]) === null).sort((a, b) => a.localeCompare(b)), unnamable: all.length - named.length };
  } catch (e) {
    console.warn(`[grants] ${vault} didn't list its types: ${e instanceof Error ? e.message : String(e)}`);
    return null;
  }
}

/** This app and every registration of the same name that shares a redirect home with it (a client may register anew each time). */
function sameAppIds(db: Database, clientId: string): Set<string> {
  const homesOf = (uris: string) => (JSON.parse(uris) as string[]).map(redirectHome);
  const me = db.prepare("SELECT client_name, redirect_uris FROM clients WHERE client_id = ?").get(clientId) as { client_name: string | null; redirect_uris: string } | null;
  const ids = new Set([clientId]);
  if (!me?.client_name) return ids;
  const homes = new Set(homesOf(me.redirect_uris));
  for (const c of db.prepare("SELECT client_id, redirect_uris FROM clients WHERE client_name = ?").all(me.client_name) as { client_id: string; redirect_uris: string }[]) {
    if (homesOf(c.redirect_uris).some((h) => homes.has(h))) ids.add(c.client_id);
  }
  return ids;
}

/**
 * The types this person last held this app to, and the folders beside them (null: anywhere), in `vault`, or in any vault when the ask names none: what the page
 * starts from when the app asks again, so signing in again doesn't quietly give it the rest. Null when it last had the
 * whole vault, or nothing.
 */
export function lastHeldTo(db: Database, userId: string, clientId: string, vault: string | null): { types: string[]; paths: string[] | null } | null {
  const ids = [...sameAppIds(db, clientId)];
  const rows = db
    .prepare(`SELECT k.types AS types, k.paths AS paths, t.scopes AS scopes FROM keys k JOIN tokens t ON t.jti = k.jti WHERE t.user_id = ? AND t.client_id IN (${ids.map(() => "?").join(", ")}) ORDER BY k.created_at DESC, k.rowid DESC`)
    .all(userId, ...ids) as { types: string | null; paths: string | null; scopes: string }[];
  const seen = new Set<string>();
  for (const r of rows) {
    const vaults = list(r.scopes).flatMap((s) => /^vault:([^:]+):/.exec(s)?.[1] ?? []);
    // only the last in each vault counts
    const last = vaults.some((v) => (vault === null || v === vault) && !seen.has(v));
    for (const v of vaults) seen.add(v);
    if (last && r.types) return { types: JSON.parse(r.types) as string[], paths: r.paths ? (JSON.parse(r.paths) as string[]) : null };
  }
  return null;
}

export interface AppGrant {
  vault: string;
  id: string;
}
/** End grants at their vaults. Their tokens are already dead at the hub, so a vault that can't be reached is only logged. */
export async function endAppGrants(db: Database, deps: NarrowedDeps, grants: readonly AppGrant[]): Promise<void> {
  // at once: a vault that doesn't answer is waited for one time, not once for each
  await Promise.all(
    grants.map((g) => endFiledGrant(vaultDeps(db, deps), FILED_BY, g.vault, g.id).catch((e) => console.warn(`[grants] the grant ${g.id} in ${g.vault} could not be ended: ${e instanceof Error ? e.message : String(e)}`))),
  );
}

const list = (scopes: string): string[] => scopes.split(" ").filter(Boolean);
/** The vault these scopes name; null when they leave it to the person. */
export const vaultOf = (scopes: readonly string[]): string | null => scopes.map((s) => VAULT_LEVEL_RE.exec(s)?.[1]).find(Boolean) ?? null;
const keyOf = (db: Database, familyId: string) =>
  db.prepare("SELECT k.name AS name, k.types AS types, k.paths AS paths FROM keys k JOIN tokens t ON t.jti = k.jti WHERE t.family_id = ? LIMIT 1").get(familyId) as { name: string; types: string | null; paths: string | null } | null;

/** The grant behind a narrowed app's token row (its key's name is the grant's id); null for any other row. */
export function grantOfRow(db: Database, row: { familyId: string | null; scopes: readonly string[]; permissions: string | null }): AppGrant | null {
  if (!row.permissions || !row.familyId) return null;
  const vault = vaultOf(row.scopes);
  const key = keyOf(db, row.familyId);
  return vault && key?.types ? { vault, id: key.name } : null;
}
function grantOfCode(c: { scopes: string; permissions: string | null }): AppGrant | null {
  const id = c.permissions ? storedPermissions(c.permissions)?.grant : undefined;
  const vault = vaultOf(list(c.scopes));
  return vault && typeof id === "string" ? { vault, id } : null;
}

/**
 * Hold this app to `types` of `vault` (in `paths`, or anywhere) for this person, in the caller's transaction, before the new code is written. What
 * it held of that vault that the new grant doesn't cover ends: its refresh families (one that also reached other vaults
 * whole goes too; the app asks again there), its codes (a used one may be a redeem still signing: gone, the mint stops),
 * and every remembered consent a hub could skip the page on: its own, that of an app of the same name it shares a
 * redirect home with (grants.ts findGrantByClientName), and its mark as the owner's own app (`same_hub`: 0.9 skips the
 * page on it for everyone, so it goes whoever pressed Allow; that only takes trust away). Returns the
 * grants to end at the vault.
 */
export function narrowApp(db: Database, app: { userId: string; clientId: string; vault: string; scopes: readonly string[]; types: readonly string[]; paths: readonly string[] | null }, now: Date): AppGrant[] {
  const reaches = (s: string) => {
    const [kind, name, level] = s.split(":");
    return kind === "account" || (kind === "vault" && (level === undefined || name === "*" || name === app.vault));
  };
  const covered = (scopes: readonly string[], types: string | null, paths: string | null) => {
    if (!types || !scopes.every((s) => app.scopes.includes(s))) return false;
    if (app.paths !== null && !(paths && (JSON.parse(paths) as string[]).every((f) => folderWithin(f, app.paths!)))) return false;
    return (JSON.parse(types) as string[]).every((t) => app.types.includes(t));
  };
  const ended: AppGrant[] = [];
  const rows = db
    .prepare("SELECT family_id, scopes, permissions FROM tokens WHERE user_id = ? AND client_id = ? AND revoked_at IS NULL AND refresh_token_hash IS NOT NULL")
    .all(app.userId, app.clientId) as { family_id: string; scopes: string; permissions: string | null }[];
  for (const r of rows) {
    const scopes = list(r.scopes);
    const key = keyOf(db, r.family_id);
    if (!scopes.some(reaches) || (r.permissions && covered(scopes, key?.types ?? null, key?.paths ?? null))) continue;
    const grant = grantOfRow(db, { familyId: r.family_id, scopes, permissions: r.permissions });
    if (grant) ended.push(grant);
    revokeFamily(db, r.family_id, now);
  }
  const codes = db.prepare("SELECT code, scopes, permissions, grant_types, grant_paths FROM auth_codes WHERE user_id = ? AND client_id = ?").all(app.userId, app.clientId) as {
    code: string;
    scopes: string;
    permissions: string | null;
    grant_types: string | null;
    grant_paths: string | null;
  }[];
  for (const c of codes) {
    const scopes = list(c.scopes);
    if (!scopes.some(reaches) || (c.permissions && covered(scopes, c.grant_types, c.grant_paths))) continue;
    const grant = grantOfCode(c);
    if (grant) ended.push(grant);
    db.prepare("DELETE FROM auth_codes WHERE code = ?").run(c.code);
  }

  const same = sameAppIds(db, app.clientId);
  const consents = db.prepare("SELECT client_id, scopes FROM grants WHERE user_id = ?").all(app.userId) as { client_id: string; scopes: string }[];
  for (const g of consents) {
    if (!same.has(g.client_id)) continue;
    const kept = list(g.scopes).filter((s) => !reaches(s));
    if (kept.length === 0) db.prepare("DELETE FROM grants WHERE user_id = ? AND client_id = ?").run(app.userId, g.client_id);
    else db.prepare("UPDATE grants SET scopes = ? WHERE user_id = ? AND client_id = ?").run(kept.join(" "), app.userId, g.client_id);
  }
  db.prepare("UPDATE clients SET same_hub = 0 WHERE client_id = ?").run(app.clientId);
  return ended;
}

/** How long a redeemed code's token may take to be signed before its code counts as abandoned. */
const SIGNING_MS = 5 * 60_000;

/**
 * Codes of narrowed apps whose minute passed: an app that never came back for its token left a grant at the vault that
 * no credential can ever use. Taken away here, at the next Allow, with the code's row. One that was redeemed keeps its
 * grant (its key holds the name). A code redeemed in its minute is left alone while its token may still be signing
 * (`SIGNING_MS`): its key isn't written yet, and taking its row would stop a timely redeem.
 */
export function takeAbandoned(db: Database, now: Date): AppGrant[] {
  const past = db
    .prepare("SELECT code, scopes, permissions FROM auth_codes WHERE permissions IS NOT NULL AND expires_at < ? AND (used_at IS NULL OR used_at < ?)")
    .all(now.toISOString(), new Date(now.getTime() - SIGNING_MS).toISOString()) as (Pick<AuthCode, "code"> & { scopes: string; permissions: string })[];
  const out: AppGrant[] = [];
  for (const c of past) {
    const grant = grantOfCode(c);
    if (grant && !db.prepare("SELECT 1 FROM keys WHERE name = ?").get(grant.id)) out.push(grant);
    db.prepare("DELETE FROM auth_codes WHERE code = ?").run(c.code);
  }
  return out;
}
