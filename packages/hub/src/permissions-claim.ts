/**
 * The `permissions` claim on a minted pass: which keys may ride on it, and how
 * a tag-scoped minter's own limit carries over to what it mints.
 *
 * Fix 14 (fail closed): the vault enforces exactly two keys — `scoped_tags`
 * (which notes the pass sees) and `principal_pubkey` (write attribution),
 * vault `src/auth.ts`. Any other key would be signed into the pass and then
 * ignored, so a pass its operator believes limited (the old CLI help
 * suggested `{"vault":{"default":{"write_tags":[...]}}}`) would be
 * whole-vault. Both mint doors refuse such keys instead.
 *
 * Fix 13 (attenuation): a minter limited to some tags may mint only passes
 * limited to those tags or tags under them (`health` → `health/food`). The
 * check is by name; a child declared through a tag schema is refused, which
 * errs closed.
 */

export const ENFORCED_PERMISSION_KEYS: readonly string[] = ["scoped_tags", "principal_pubkey", "skills_pin"];

const SKILLS_PIN_RE = /^[0-9a-f]{64}$/;
const isValidSkillsPin = (v: unknown): v is string => v === "none" || (typeof v === "string" && SKILLS_PIN_RE.test(v));

/**
 * Why `permissions.skills_pin` can't be signed, or null when absent or fine. A pin is one vault's skills revision, so
 * the pass must name exactly one vault (`vault:<name>:<verb>` scopes only): on any other vault the pin would never
 * match and would hide that vault's skills.
 */
export function skillsPinProblem(permissions: Record<string, unknown> | undefined, scopes: readonly string[] = []): string | null {
  if (!permissions || !("skills_pin" in permissions) || permissions.skills_pin === undefined) return null;
  if (!isValidSkillsPin(permissions.skills_pin)) {
    return 'permissions.skills_pin must be "none" or a 64-character lowercase SHA-256 hex digest';
  }
  const vaultScopes = scopes.filter((s) => s.startsWith("vault:"));
  const names = new Set(vaultScopes.map((s) => /^vault:([^:]+):[^:]+$/.exec(s)?.[1] ?? "*"));
  if (names.size !== 1 || names.has("*")) {
    return "permissions.skills_pin is one vault's skills revision: mint it on a pass whose scopes name exactly one vault (vault:<name>:<verb>)";
  }
  return null;
}

/**
 * Why a pass carrying `minterPermissions` may not mint a pass asking for `askedPermissions.skills_pin`,
 * or null when it may (T-641 K2 attenuation — a pinned minter may never mint a wider or unpinned pass).
 */
export function skillsPinWiderThanMinter(
  minterPermissions: unknown,
  askedPermissions: Record<string, unknown> | undefined,
): string | null {
  const held =
    minterPermissions && typeof minterPermissions === "object" && !Array.isArray(minterPermissions)
      ? (minterPermissions as Record<string, unknown>).skills_pin
      : undefined;
  if (held === undefined) return null;
  if (!isValidSkillsPin(held)) return "the minting pass's permissions.skills_pin is malformed";
  const asked = askedPermissions?.skills_pin;
  if (!isValidSkillsPin(asked)) {
    return `a pass pinned with skills_pin=${JSON.stringify(held)} can only mint passes carrying the same skills_pin or "none"`;
  }
  if (held === "none" && asked !== "none") {
    return 'a pass with permissions.skills_pin="none" can only mint passes with permissions.skills_pin="none"';
  }
  if (asked !== held && asked !== "none") {
    return `permissions.skills_pin (${JSON.stringify(asked)}) does not match the minting pass's pin (${JSON.stringify(held)})`;
  }
  return null;
}

/**
 * Keys the vault enforces that only the hub sets, from the key being minted, never from a request (the write stamp,
 * ROADMAP 0.9.1): `acts_for`, the on-behalf-of prefix the vault's owner granted at mint. A request asking for it is
 * refused; a minter carrying it passes it on to what it mints (`carriedPermissions`), with its top-level `key` claim
 * (the key's name and kind, outside `permissions` so an older vault ignores it rather than refusing the key), so a
 * key can't mint itself out of its own stamp.
 */
export const HUB_SET_PERMISSION_KEYS: readonly string[] = ["acts_for"];

/** The hub-set keys a minting pass carries, which every pass it mints inherits unchanged. */
export function carriedPermissions(minterPermissions: unknown): Record<string, unknown> {
  if (!minterPermissions || typeof minterPermissions !== "object" || Array.isArray(minterPermissions)) return {};
  const held = minterPermissions as Record<string, unknown>;
  return Object.fromEntries(HUB_SET_PERMISSION_KEYS.filter((k) => k in held).map((k) => [k, held[k]]));
}

/** Keys in a requested `permissions` object that no vault enforces. */
export function unknownPermissionKeys(permissions: Record<string, unknown>): string[] {
  return Object.keys(permissions).filter((k) => !ENFORCED_PERMISSION_KEYS.includes(k));
}

/**
 * Why a minting pass's own `permissions` claim makes it unusable as a minter,
 * or null when it's fine (absent, or an object with only enforced keys).
 */
export function bearerPermissionsProblem(permissions: unknown): string | null {
  if (permissions === undefined || permissions === null) return null;
  if (typeof permissions !== "object" || Array.isArray(permissions)) return "has a malformed permissions claim";
  const unknown = unknownPermissionKeys(permissions as Record<string, unknown>).filter((k) => !HUB_SET_PERMISSION_KEYS.includes(k));
  return unknown.length > 0 ? `carries permission key(s) no vault enforces: ${unknown.join(", ")}` : null;
}

/**
 * Why a pass carrying `minterPermissions` may not mint a pass asking for
 * `askedPermissions`, or null when it may. An unscoped minter (no
 * `scoped_tags`, or null) may ask for any tags, or none.
 */
export function scopedTagsWiderThanMinter(
  minterPermissions: unknown,
  askedPermissions: Record<string, unknown> | undefined,
): string | null {
  const held =
    minterPermissions && typeof minterPermissions === "object" && !Array.isArray(minterPermissions)
      ? (minterPermissions as Record<string, unknown>).scoped_tags
      : undefined;
  if (held === undefined || held === null) return null;
  if (!Array.isArray(held) || held.length === 0 || !held.every((t) => typeof t === "string" && t.length > 0)) {
    return "the minting pass's permissions.scoped_tags is malformed";
  }
  const heldTags = held as string[];
  const asked = askedPermissions?.scoped_tags;
  if (!Array.isArray(asked) || asked.length === 0) {
    return `a pass limited to tags [${heldTags.join(", ")}] can only mint passes limited to those tags: set permissions.scoped_tags`;
  }
  const outside = asked.filter(
    (t) => typeof t !== "string" || !heldTags.some((h) => t === h || t.startsWith(`${h}/`)),
  );
  if (outside.length > 0) {
    return `permissions.scoped_tags asks for ${outside.map((t) => JSON.stringify(t)).join(", ")}, outside the minting pass's tags [${heldTags.join(", ")}]`;
  }
  return null;
}

/**
 * Scope gap 4 (0.9.1, SPEC §3.3): a tag scope narrows read and write, never admin. An admin pass acts on the
 * whole vault (triggers, mirror, import, the description every agent reads, the tag graph), so a "tag-scoped
 * admin" can't be made coherent. Every mint refuses one: this check runs at the mint doors for a clear answer, and
 * again in `signAccessToken` so no other path signs one. Passes minted before 0.9.1 live until they expire; the
 * vault-wide routes refuse them and `parachute doctor` names their keys.
 *
 * Returns why `scopes` with `permissions` may not be minted, or null.
 */
export function scopedAdminProblem(scopes: readonly string[], permissions: unknown): string | null {
  const tags =
    permissions && typeof permissions === "object" && !Array.isArray(permissions)
      ? (permissions as Record<string, unknown>).scoped_tags
      : undefined;
  if (!Array.isArray(tags) || tags.length === 0) return null;
  const admin = scopes.filter((s) => /^vault:(?:[^:]+:)?admin$/.test(s));
  if (admin.length === 0) return null;
  return `a pass limited to tags (permissions.scoped_tags) can't hold vault admin (${admin.join(", ")}): admin acts on the whole vault. Mint it with read or write, or mint an admin pass with no tag limit.`;
}

const UNSCOPEABLE_BUILTINS = new Set([
  "parachute/settings",
  "parachute/applet-settings",
  "parachute/pointer",
  "parachute/receipt",
  "parachute/approval",
  "parachute/keys",
  "parachute/allowed",
  "parachute/held",
  "parachute-settings",
  "parachute-applet-settings",
  "parachute-pointer",
  "parachute-receipt",
  "parachute-approval",
  "parachute-keys",
  "parachute-allowed",
]);

/**
 * Schema 34 (T-643 §2.4): scoped keys and grants may never name the root `parachute` namespace or any shell/trust
 * built-in type. Builder/open/admin built-ins may be named explicitly (`parachute/applet`, `parachute/bundle`, etc.).
 */
export function scopedBuiltinProblem(permissions: unknown): string | null {
  const tags =
    permissions && typeof permissions === "object" && !Array.isArray(permissions)
      ? (permissions as Record<string, unknown>).scoped_tags
      : undefined;
  if (!Array.isArray(tags) || tags.length === 0) return null;
  for (const raw of tags) {
    if (typeof raw !== "string") continue;
    const clean = raw.replace(/^#/, "").trim();
    const lower = clean.toLowerCase();
    if (lower === "parachute" || lower === "parachute/") {
      return `permissions.scoped_tags cannot name "parachute": name specific built-in types instead (e.g. "parachute/bundle")`;
    }
    if (UNSCOPEABLE_BUILTINS.has(lower)) {
      return `permissions.scoped_tags cannot name "${clean}": shell and trust built-in records cannot be reached by scoped keys or grants`;
    }
  }
  return null;
}
