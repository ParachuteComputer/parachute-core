// `parachute keys` (DESIGN-0.9 §1, §2): every way in is a key with a name, an owner and scopes.
//
//   keys list [--all] [--json]           every live key (the hub's `keys` table, PR #17); --all adds revoked and
//                                        expired keys and the CLI's own operator credential
//   keys list --pending                  apps waiting for approval (auth pending-clients)
//   keys new <name> --vault <v> [--can read|write|admin|export] [--expires-in <s> | --ephemeral] [--on-behalf-of] [--json]
//                                        auth mint-token, labelled with the name, so its key is called <name> and its
//                                        writes say "via key:<name>"; --on-behalf-of lets it write for people it
//                                        names, stamped "by <name>:<id>" (the owner's grant; vault write-stamp.ts)
//                                        --can export is the backup key: it downloads the vault's full export
//                                        (GET /api/export, for a cron pull) and can do nothing else
//   keys revoke <name|jti> [--json]      auth revoke-token on the key's token
//   keys approve <client>                auth approve-client
//
// New, list and revoke reuse the hub's own mint, revoke and key code: a key minted here verifies exactly as a token
// from `auth mint-token` does. Type scopes and denies (`--types`, `--deny`) are refused until 0.9.1 enforces them, so
// no key is ever broader than what was asked for.
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { hubDbPath, openHubDb } from "@openparachute/hub/src/hub-db.ts";
import { KEY_NAME_RE, listKeys, onBehalfNameProblem, type KeyView } from "@openparachute/hub/src/keys.ts";
import { KEYS_LOCK, takeFileLock } from "./file-lock.ts";
import { homeDir } from "./home.ts";

let held: Database | undefined;

/**
 * One `keys new` at a time per home, from the name check to the end of its mint: an exclusive SQLite lock on
 * run/keys.lock, held by this process until it exits (the mint runs in this process; the OS releases the lock however
 * it ends). Without it two `keys new worker` at once both pass the check and the mint names the second `worker-2`.
 */
export function holdKeysLock(): void {
  if (held) return;
  const run = join(homeDir(), "run");
  mkdirSync(run, { recursive: true, mode: 0o700 });
  held = takeFileLock(join(homeDir(), KEYS_LOCK), 30_000);
}

export type KeysResult = { exit: number } | { argv: string[] };

const PASS_NEW = new Set(["--expires-in", "--ephemeral", "--json", "--user", "--service", "--on-behalf-of"]);
const PASS_NEW_BARE = new Set(["--ephemeral", "--json", "--on-behalf-of"]);

function usage(): string {
  return [
    "parachute keys list [--all] [--json] | list --pending",
    "parachute keys new <name> --vault <vault> [--can read|write|admin|export] [--expires-in <seconds> | --ephemeral] [--on-behalf-of] [--json]",
    "parachute keys revoke <name|jti> [--json]",
    "parachute keys approve <client>",
  ].join("\n");
}

function withHubDb<T>(fn: (db: ReturnType<typeof openHubDb>) => T): T {
  const db = openHubDb(hubDbPath());
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function value(args: string[], i: number, flag: string): string {
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`${flag} takes a value`);
  return v;
}

function existingVaults(home: string): string[] {
  const dataDir = join(home, "vault", "data");
  if (!existsSync(dataDir)) return [];
  try {
    return readdirSync(dataDir)
      .filter(
        (n) =>
          !n.startsWith(".") &&
          (existsSync(join(dataDir, n, "vault.yaml")) || existsSync(join(dataDir, n, "vault.db"))),
      )
      .sort();
  } catch {
    return [];
  }
}

function keysNew(args: string[]): KeysResult {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage().split("\n")[1]);
    return { exit: 0 };
  }
  const [name, ...rest] = args;
  if (!name || name.startsWith("-")) {
    console.error("parachute keys new: name the key, e.g. `parachute keys new uni-tasks --vault uni --can write`");
    return { exit: 2 };
  }
  if (!KEY_NAME_RE.test(name)) {
    console.error(`parachute keys new: '${name}' is not a key name (letters, digits, '.', '_' and '-', up to 80)`);
    return { exit: 2 };
  }
  let vault: string | undefined;
  let can: string = "read";
  const pass: string[] = [];
  try {
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === "--vault") vault = value(rest, i++, a);
      else if (a === "--can") can = value(rest, i++, a);
      else if (a === "--types" || a === "--deny") {
        console.error(`parachute keys new: ${a} arrives in 0.9.1, when keys are enforced by type; this build would make a key broader than asked, so it makes none`);
        return { exit: 2 };
      } else if (PASS_NEW.has(a)) {
        pass.push(a);
        if (!PASS_NEW_BARE.has(a)) pass.push(value(rest, i++, a));
      } else {
        console.error(`parachute keys new: unknown argument '${a}'\nusage: ${usage().split("\n")[1]}`);
        return { exit: 2 };
      }
    }
  } catch (err) {
    console.error(`parachute keys new: ${(err as Error).message}`);
    return { exit: 2 };
  }
  if (!vault) {
    console.error("parachute keys new: --vault <name> is required (which vault the key opens)");
    return { exit: 2 };
  }
  const levels = ({ read: ["read"], write: ["read", "write"], admin: ["read", "write", "admin"], export: ["export"] } as Record<string, string[]>)[can];
  if (!levels) {
    console.error("parachute keys new: --can is read, write, admin or export");
    return { exit: 2 };
  }
  if (can === "export" && pass.includes("--on-behalf-of")) {
    console.error("parachute keys new: --on-behalf-of: an export key writes nothing, so it has nobody to write for");
    return { exit: 2 };
  }
  if (pass.includes("--on-behalf-of")) {
    const problem = onBehalfNameProblem(name);
    if (problem) {
      console.error(`parachute keys new: --on-behalf-of: ${problem}`);
      return { exit: 2 };
    }
  }
  const vaults = existingVaults(homeDir());
  if (!vaults.includes(vault)) {
    const available =
      vaults.length > 0
        ? `existing vaults: ${vaults.join(", ")}`
        : "no vaults exist yet (create one with `parachute vault new <name>`)";
    console.error(`parachute keys new: vault '${vault}' does not exist (${available})`);
    return { exit: 1 };
  }
  holdKeysLock();
  const taken = withHubDb((db) => db.prepare("SELECT 1 FROM keys WHERE name = ?").get(name));
  if (taken) {
    console.error(`parachute keys new: a key called '${name}' already exists (parachute keys list --all); pick another name`);
    return { exit: 1 };
  }
  // Each level brings the ones below it, as every pass the hub mints for a person does.
  return { argv: ["auth", "mint-token", "--scope", levels.map((l) => `vault:${vault}:${l}`).join(" "), "--label", name, ...pass] };
}

const REVOKE_FLAGS = new Set(["--json", "--break-glass"]);

function keysRevoke(args: string[]): KeysResult {
  if (args.includes("--help") || args.includes("-h")) {
    console.log(usage().split("\n")[2]);
    return { exit: 0 };
  }
  const unknownFlag = args.find((a) => a.startsWith("-") && !REVOKE_FLAGS.has(a));
  if (unknownFlag) {
    console.error(`parachute keys revoke: unknown flag '${unknownFlag}'\nusage: ${usage().split("\n")[2]}`);
    return { exit: 2 };
  }
  const positionals = args.filter((a) => !a.startsWith("-"));
  const flags = args.filter((a) => a.startsWith("-"));
  if (positionals.length === 0) {
    console.error("parachute keys revoke: name the key (parachute keys list) or give its jti");
    return { exit: 2 };
  }
  if (positionals.length > 1) {
    console.error(`parachute keys revoke: unexpected argument '${positionals[1]}'\nusage: ${usage().split("\n")[2]}`);
    return { exit: 2 };
  }
  const target = positionals[0]!;
  const found = withHubDb((db) => {
    const byName = db.prepare("SELECT jti FROM keys WHERE name = ?").get(target) as { jti: string } | null;
    if (byName) return byName.jti;
    const byJti = db.prepare("SELECT jti FROM tokens WHERE jti = ?").get(target) as { jti: string } | null;
    return byJti ? byJti.jti : null;
  });
  if (!found) {
    console.error(`parachute keys revoke: no key or token '${target}' found (run \`parachute keys list --all\` to see keys)`);
    return { exit: 1 };
  }
  return { argv: ["auth", "revoke-token", found, ...flags] };
}

function show(keys: KeyView[], users: Map<string, string>): string[] {
  if (!keys.length) return ["No keys. Make one: parachute keys new <name> --vault <vault> --can read|write|admin|export"];
  const rows = keys.map((k) => [
    k.name,
    `${k.owner_kind}${k.owner ? ` ${users.get(k.owner) ?? k.owner}` : ""}`,
    Object.entries(k.levels).map(([v, l]) => `${v}:${l}`).join(" ") || k.scopes.join(" "),
    [
      k.allow_tags ? `only #${k.allow_tags.join(" #")}` : "",
      k.types ? `only types ${k.types.join(", ")}` : "",
      k.paths ? `in ${k.paths.join(", ")}` : "",
    ].filter(Boolean).join("; "),
    k.status === "active" ? (k.expires_at ? `until ${k.expires_at.slice(0, 10)}` : "") : k.status,
    k.last_used_at ? k.last_used_at.slice(0, 16).replace("T", " ") : "never",
  ]);
  const head = ["NAME", "OWNER", "CAN", "LIMITS", "STATUS", "LAST USED"];
  const width = head.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i]!.length)));
  return [head, ...rows].map((r) => r.map((c, i) => c.padEnd(width[i]!)).join("  ").trimEnd());
}

/** Run `parachute keys <args>`: answered here, or the hub command it maps onto. */
export function keysCommand(args: string[]): KeysResult {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === "list" || sub === "ls") {
    if (rest.includes("--pending")) return { argv: ["auth", "pending-clients", ...rest.filter((a) => a !== "--pending")] };
    const unknown = rest.find((a) => a !== "--all" && a !== "--json");
    if (unknown) {
      console.error(`parachute keys list: unknown argument '${unknown}'\nusage: ${usage().split("\n")[0]}`);
      return { exit: 2 };
    }
    const { keys, users } = withHubDb((db) => ({
      keys: listKeys(db),
      users: new Map((db.prepare("SELECT id, username FROM users").all() as { id: string; username: string }[]).map((u) => [u.id, u.username])),
    }));
    // The CLI's own operator credential (host scopes) is plumbing, not a key anyone hands out (DESIGN §1: "the
    // operator token becomes invisible"); --all shows it, with revoked and expired keys.
    const hostCredential = (k: KeyView) => k.scopes.some((sc) => sc.startsWith("parachute:host:"));
    const shown = rest.includes("--all") ? keys : keys.filter((k) => k.status === "active" && !hostCredential(k));
    if (rest.includes("--json")) console.log(JSON.stringify(shown.map((k) => ({ ...k, owner_name: k.owner ? (users.get(k.owner) ?? null) : null }))));
    else for (const line of show(shown, users)) console.log(line);
    return { exit: 0 };
  }
  if (sub === "new") return keysNew(rest);
  if (sub === "revoke" || sub === "rm") return keysRevoke(rest);
  if (sub === "approve") return { argv: ["auth", "approve-client", ...rest] };
  if (sub === "--help" || sub === "-h" || sub === "help") {
    console.log(usage());
    return { exit: 0 };
  }
  console.error(`parachute keys: unknown command '${sub}'\n${usage()}`);
  return { exit: 2 };
}
