/**
 * The box's holder source for the one tag-change guard (core/src/tag-change-guard.ts `tagChangeGuard`, scope gap 6,
 * T-576): the live hub keys limited to tags, the in-force door grants in this vault's own `grants` table (T-292 G6),
 * this vault's `private_tags` and its published tag.
 *
 * The keys live in the hub's database (`hub.db`, `keys` joined to `tokens`), beside this vault in the same home; the
 * vault reads them read-only. No hub.db (a vault run on its own, or a test) means no keys. A hub.db that exists but
 * can't be read fails closed: the change is refused, saying so. Shared by the REST tag routes and the MCP tag tools.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { grantReach, grantState, listGrants } from "../core/src/grants.ts";
import type { TagHolderKey, TagHolders } from "../core/src/tag-change-guard.ts";
import { CONFIG_DIR, readPrivateTagsConfig, readVaultConfig } from "./config.ts";

export { forceFlag, parentsChange, tagChangeGuard, type TagChange } from "../core/src/tag-change-guard.ts";

/** The live keys for `vaultName` that carry a tag limit, or why they can't be read. */
export function liveScopedKeys(vaultName: string, now: Date = new Date()): TagHolderKey[] | { unreadable: string } {
  const path = join(CONFIG_DIR, "hub.db");
  if (!existsSync(path)) return [];
  let db: Database | undefined;
  try {
    db = new Database(path, { readonly: true });
    const rows = db
      .query(
        `SELECT k.name AS name, t.scopes AS scopes, t.permissions AS permissions
         FROM keys k JOIN tokens t ON t.jti = k.jti
         WHERE t.revoked_at IS NULL AND t.rotated_to IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?)
           AND t.permissions LIKE '%scoped_tags%'`,
      )
      .all(now.toISOString()) as { name: string; scopes: string | null; permissions: string | null }[];
    const out: TagHolderKey[] = [];
    for (const r of rows) {
      const scopes = (r.scopes ?? "").split(/\s+/);
      const forVault = scopes.some((s) => /^vault:(read|write|admin)$/.test(s) || s.startsWith(`vault:${vaultName}:`));
      if (!forVault) continue;
      let tags: unknown;
      try {
        tags = (JSON.parse(r.permissions ?? "{}") as { scoped_tags?: unknown }).scoped_tags;
      } catch {
        tags = undefined;
      }
      if (Array.isArray(tags) && tags.length > 0) out.push({ name: r.name, tags: tags.filter((t): t is string => typeof t === "string") });
    }
    return out;
  } catch (err) {
    return { unreadable: (err as Error)?.message ?? String(err) };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

/** Live in-force door grants stored in the vault's own `grants` table (G6). */
export function liveGrantHolders(db: Database, now: Date = new Date(), vaultName = ""): TagHolderKey[] | { unreadable: string } {
  try {
    const out: TagHolderKey[] = [];
    for (const g of listGrants(db)) {
      if (grantState(g, now) !== "in_force") continue;
      const tags = grantReach(g).types;
      // a grant in force always has types: none means its row can't be read here (core grants.ts `shown`)
      if (tags.length === 0) throw new Error(`grant ${g.id}: its types can't be read`);
      // Named by its grantee key (`key:<name>`), as hub keys are named, never by the grant id.
      out.push({ name: g.grantee.replace(/^key:/, ""), tags });
    }
    return out;
  } catch (err) {
    const why = (err as Error)?.message ?? String(err);
    console.warn(`[grants] a type change${vaultName ? ` in ${vaultName}` : ""} can't be checked: ${why}`); // the refusal doesn't say which grant
    return { unreadable: why };
  }
}

function mergeHolderKeys(
  a: TagHolderKey[] | { unreadable: string },
  b: TagHolderKey[] | { unreadable: string },
): TagHolderKey[] | { unreadable: string } {
  if (!Array.isArray(a)) return a;
  if (!Array.isArray(b)) return b;
  if (b.length === 0) return a;
  const byName = new Map<string, Set<string>>();
  for (const k of [...a, ...b]) {
    let set = byName.get(k.name);
    if (!set) {
      set = new Set<string>();
      byName.set(k.name, set);
    }
    for (const t of k.tags) set.add(t);
  }
  return [...byName.entries()].map(([name, tags]) => ({ name, tags: [...tags] }));
}

/** What decides who sees what in box vault `vaultName`: its hub's tag-limited keys, live vault grants, `private_tags`, published tag. */
export function boxTagHolders(vaultName: string, db?: Database, now: Date = new Date()): TagHolders {
  const priv = readPrivateTagsConfig(vaultName);
  const hubKeys = liveScopedKeys(vaultName, now);
  const grantKeys = db ? liveGrantHolders(db, now, vaultName) : [];
  return {
    keys: mergeHolderKeys(hubKeys, grantKeys),
    privateTags: priv.kind === "ok" ? priv.tags : priv.kind === "invalid" ? { unreadable: priv.reason } : [],
    publishedTag: readVaultConfig(vaultName)?.published_tag ?? "publish",
  };
}
