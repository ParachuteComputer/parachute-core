/**
 * Red-proved tests for T-700 P2 CLI ergonomics cleanup:
 *   1. `parachute user --help` (and `user`, `user -h`, `user pubkey --help`)
 *      prints user command help (exit 0), never "unknown command"; unknown
 *      `user` subcommands exit 2 with help.
 *   2. `parachute backup` rejects unknown flags / unexpected arguments cleanly
 *      (exit 2) across every subcommand instead of silently ignoring them.
 *   3. Stale/deprecated command names (`auth mint-token`, `auth rotate-operator`,
 *      `auth revoke-token … jti … registry`) are replaced with current 0.9
 *      command names in CLI hints and error messages.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backupCommand } from "./backup.ts";
import { CHANGES } from "./front.ts";

const PARACHUTE = fileURLToPath(new URL("../bin/parachute", import.meta.url));
const BIN_DIR = fileURLToPath(new URL("../bin", import.meta.url));
const root = mkdtempSync(join(tmpdir(), "pcli-p2-ergo-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function runCli(home: string, args: string[]) {
  const r = Bun.spawnSync([PARACHUTE, ...args], {
    env: {
      ...process.env,
      PATH: `${BIN_DIR}:${process.env.PATH ?? ""}`,
      PARACHUTE_HOME: home,
      PARACHUTE_OFFLINE: "1",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    code: r.exitCode,
    stdout: r.stdout.toString(),
    stderr: r.stderr.toString(),
  };
}

describe("P2 CLI ergonomics — user --help", () => {
  test("`parachute user --help`, `-h`, `help`, bare `user`, and `user pubkey --help` print user help and exit 0", () => {
    const home = join(root, "user-help");
    for (const args of [["user", "--help"], ["user", "-h"], ["user", "help"], ["user"], ["user", "pubkey", "--help"]]) {
      const r = runCli(home, args);
      expect(r.code, `args=${args.join(" ")} stderr=${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("parachute user list");
      expect(r.stdout).toContain("parachute user password");
      expect(r.stdout).toContain("parachute user 2fa");
      expect(r.stdout).toContain("parachute user pubkey add");
      expect(r.stderr.toLowerCase()).not.toContain("unknown command");
    }
  });

  test("`parachute user bogus` exits 2 with user help on stderr", () => {
    const home = join(root, "user-bogus");
    const r = runCli(home, ["user", "bogus"]);
    expect(r.code).toBe(2);
    expect(r.stderr).toContain("parachute user: unknown command 'bogus'");
    expect(r.stderr).toContain("parachute user list");
  });
});

describe("P2 CLI ergonomics — backup rejects unknown flags cleanly", () => {
  test("unknown flags and extra positionals exit 2 across all backup subcommands", () => {
    const home = join(root, "backup-flags");
    const cases: string[][] = [
      ["--bogus"],
      ["--dir", "/tmp/somewhere"],
      ["now", "--bogus"],
      ["now", "extra"],
      ["status", "--bogus"],
      ["status", "extra"],
      ["list", "--bogus"],
      ["list", "extra"],
      ["verify", "--bogus"],
      ["verify", "snap1", "snap2"],
      ["schedule", "--bogus"],
      ["schedule", "03:00", "extra"],
    ];
    for (const args of cases) {
      const out: string[] = [];
      const errs: string[] = [];
      const code = backupCommand(args, home, {}, (l) => out.push(l), (l) => errs.push(l));
      expect(code, `backup ${args.join(" ")} out=${out.join("\n")} err=${errs.join("\n")}`).toBe(2);
      expect(out).toEqual([]);
      expect(errs.join("\n")).toMatch(/unknown (flag|argument)|unexpected argument/);
    }
  });

  test("`parachute backup --bogus` and `parachute backup now --bogus` exit 2 via CLI binary", () => {
    const home = join(root, "backup-cli-flags");
    for (const args of [["backup", "--bogus"], ["backup", "now", "--bogus"], ["backup", "status", "--bogus"]]) {
      const r = runCli(home, args);
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("unknown flag");
    }
  });
});

describe("P2 CLI ergonomics — deprecated CLI hints updated to 0.9 names", () => {
  test("`parachute keys revoke nonexistent` prints 0.9 keys error, never `auth revoke-token … jti … registry`", () => {
    const home = join(root, "keys-revoke-hint");
    const pw = runCli(home, ["user", "password", "--username", "alice", "--password", "Test-Password-700!"]);
    expect(pw.code, pw.stderr).toBe(0);

    const r = runCli(home, ["keys", "revoke", "no-such-key"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("parachute keys revoke: no key or token 'no-such-key' found");
    expect(r.stderr).toContain("parachute keys list --all");
    expect(r.stderr).not.toContain("auth revoke-token");
    expect(r.stderr).not.toContain("found in registry");

    const badFlag = runCli(home, ["keys", "revoke", "no-such-key", "--bogus"]);
    expect(badFlag.code).toBe(2);
    expect(badFlag.stderr).toContain("parachute keys revoke: unknown flag '--bogus'");
    expect(badFlag.stderr).not.toContain("auth revoke-token");
  });

  test("`parachute vault new` and `parachute-core probe --help` recommend `parachute keys new`, never `auth mint-token`", () => {
    const home = join(root, "vault-new-hint");
    const created = runCli(home, ["vault", "new", "garden", "--no-mirror"]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain("parachute keys new <name> --vault garden --can read");
    expect(created.stdout).not.toContain("auth mint-token");

    const probeHelp = Bun.spawnSync([process.execPath, fileURLToPath(new URL("./parachute-core.ts", import.meta.url)), "probe", "--help"], {
      env: { ...process.env, PARACHUTE_HOME: home },
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(probeHelp.exitCode).toBe(0);
    const text = probeHelp.stdout.toString();
    expect(text).toContain("parachute keys new");
    expect(text).not.toContain("auth mint-token");
  });
});

describe("R2-P2-04 — keys new validates vault existence", () => {
  test("`parachute keys new <name> --vault <missing>` refuses cleanly and lists existing vaults", () => {
    const home = join(root, "keys-vault-exists");
    const pw = runCli(home, ["user", "password", "--username", "alice", "--password", "Test-Password-700!"]);
    expect(pw.code, pw.stderr).toBe(0);

    // No vaults exist yet.
    const noVaults = runCli(home, ["keys", "new", "bot", "--vault", "typo", "--can", "read"]);
    expect(noVaults.code).toBe(1);
    expect(noVaults.stderr).toContain("typo");
    expect(noVaults.stderr).toContain("parachute vault new");

    // Create a vault `garden`, then try to mint for a typo `garde`.
    const created = runCli(home, ["vault", "new", "garden", "--no-mirror"]);
    expect(created.code, created.stderr).toBe(0);

    const typo = runCli(home, ["keys", "new", "bot", "--vault", "garde", "--can", "read"]);
    expect(typo.code).toBe(1);
    expect(typo.stderr).toContain("garde");
    expect(typo.stderr).toContain("garden");
    expect(typo.stdout.trim()).toBe("");

    // Confirm no key was minted for the typo.
    const listed = runCli(home, ["keys", "list", "--all", "--json"]);
    expect(listed.code, listed.stderr).toBe(0);
    expect(JSON.parse(listed.stdout).some((k: { name: string }) => k.name === "bot")).toBe(false);

    // Valid vault succeeds.
    const ok = runCli(home, ["keys", "new", "bot", "--vault", "garden", "--can", "read"]);
    expect(ok.code, ok.stderr).toBe(0);
    expect(ok.stdout.trim().split("\n").pop()!.split(".").length).toBe(3);
  });
});

describe("R2-P2-02 & R2-P2-03 — vault export/import --help & vault import <bad-file>", () => {
  test("`parachute vault export --help|-h` and `parachute vault import --help|-h` exit 0 with clean usage", () => {
    const home = join(root, "vault-exp-imp-help");
    for (const args of [
      ["vault", "export", "--help"],
      ["vault", "export", "-h"],
      ["vault", "import", "--help"],
      ["vault", "import", "-h"],
    ]) {
      const r = runCli(home, args);
      expect(r.code, `args=${args.join(" ")} stderr=${r.stderr}`).toBe(0);
      expect(r.stdout).toContain(`parachute vault ${args[1]}`);
      expect(r.stdout).not.toContain(`parachute-vault ${args[1]}`);
      expect(r.stderr).not.toContain("Path not found");
    }
  });

  test("`parachute vault import <bad-file>` checks file existence/readability/type before complaining Vault 'default' not found", () => {
    const home = join(root, "vault-import-bad-file");
    // 1. Nonexistent path
    const missing = runCli(home, ["vault", "import", join(root, "does-not-exist")]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/not found/i);
    expect(missing.stderr).not.toContain('Vault "default" not found');

    // 2. Existing regular file (e.g. a .tar archive or corrupt file) when no default vault exists
    const tarFile = join(root, "corrupt-export.tar");
    writeFileSync(tarFile, "not a directory");
    const badFile = runCli(home, ["vault", "import", tarFile]);
    expect(badFile.code).toBe(1);
    expect(badFile.stderr).toMatch(/not a directory|parachute restore/i);
    expect(badFile.stderr).not.toContain('Vault "default" not found');

    // 3. Unreadable path (skip permission test if running as root)
    if (typeof process.getuid === "function" && process.getuid() !== 0) {
      const unreadable = join(root, "unreadable-export");
      writeFileSync(unreadable, "secret");
      chmodSync(unreadable, 0o000);
      try {
        const res = runCli(home, ["vault", "import", unreadable]);
        expect(res.code).toBe(1);
        expect(res.stderr).toMatch(/not readable|permission/i);
        expect(res.stderr).not.toContain('Vault "default" not found');
      } finally {
        chmodSync(unreadable, 0o600);
      }
    }
  });
});

describe("R2-P2-07 — unknown top-level commands suggest nearest match and map common aliases", () => {
  test("typo `statsu` suggests `parachute status` and never tells users to run `parachute init`", () => {
    const home = join(root, "unknown-typo");
    const r = runCli(home, ["statsu"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("did you mean `parachute status`?");
    expect(r.stderr).not.toContain("parachute init");
  });

  test("common aliases `export` and `import` point to `parachute vault export` and `parachute restore`", () => {
    const home = join(root, "unknown-alias");
    const exp = runCli(home, ["export"]);
    expect(exp.code).toBe(1);
    expect(exp.stderr).toContain("parachute vault export");
    expect(exp.stderr).not.toContain("parachute init");

    const imp = runCli(home, ["import"]);
    expect(imp.code).toBe(1);
    expect(imp.stderr).toContain("parachute restore");
    expect(imp.stderr).not.toContain("parachute init");
  });

  test("distant unknown command gives clean error without bogus suggestion or `parachute init`", () => {
    const home = join(root, "unknown-distant");
    const r = runCli(home, ["zzznosuchcommand"]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('unknown command "zzznosuchcommand"');
    expect(r.stderr).not.toContain("did you mean");
    expect(r.stderr).not.toContain("parachute init");
  });
});

describe("`parachute logs` with no service prints the hub log (the hints name it bare)", () => {
  test("bare `logs` exits 0 without a usage error", () => {
    const home = join(root, "logs-bare");
    const r = runCli(home, ["logs"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("usage:");
  });
});

describe("R2-P2-01 & R2-P2-06 — regression guardrail: no stale pre-0.9 command names in CLI help/usage", () => {
  test("CLI help surfaces never recommend live deprecated command names from changes-0.9.json", () => {
    const home = join(root, "help-guardrail");
    // The forbidden names come from changes-0.9.json: every live rename/move/merge/drop's old command, cut to its
    // command words ("parachute auth set-password [--username …]" → "parachute auth set-password"), unless the new
    // form keeps those words. A name added to the change map is guarded here with no edit to this test.
    const liveDeprecated = CHANGES.changes.filter(
      (c) => c.kind === "command" && c.state === "live" && c.action !== "keep" && c.new !== c.old,
    );
    const fromChangeMap = liveDeprecated
      .map((c) => ({ old: c.old.split(/\s+[[<(]|\||,|\s+--|\s+…/)[0]!.trim(), now: c.new ?? "" }))
      .filter(({ old, now }) => old.split(" ").length > 1 && !now.includes(old))
      .map(({ old }) => old)
      // Kept on purpose: 0.9 reuses `install` for installing the program itself (`parachute install [--prefix]`), and
      // `bootstrap --embedded` is the embedding host's v1 contract name, and `migrate` is going away with nothing in its
      // place yet (front.ts: now null), so the hub-unit hints still name it.
      .filter((old) => !["parachute install", "parachute bootstrap", "parachute migrate"].includes(old));
    expect(fromChangeMap.length).toBeGreaterThan(10);
    // Pre-0.9 names the change map files under a broader entry, named here as they were typed.
    const handNamed = [
      "parachute-vault init",
      "parachute-vault mcp-install",
      "parachute auth mint-token",
      "parachute install app",
      "parachute start vault",
      "parachute logs hub",
      "parachute vault create",
    ];
    const escape = (t: string) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const forbidden = [...new Set([...fromChangeMap, ...handNamed])].map((label) => ({
      label,
      re: new RegExp(`(^|[^\\w-])${escape(label)}${label.endsWith("-") ? "" : "(?![\\w-])"}`),
    }));

    // Strip intentional compatibility notices before scanning: "Old names (...)" lines, "(was `...`)" asides, and the
    // 0.7 hub reference `help --all` appends ("The hub's commands, for reference:").
    const stripCompatNotices = (text: string) =>
      text
        .split("The hub's commands, for reference:")[0]!
        .split("\n")
        .filter((line) => !/Old names \(/.test(line))
        .map((line) => line.replace(/\(was `[^`]+`\)/g, ""))
        .join("\n");

    const helpInvocations: string[][] = [
      ["--help"],
      ["help", "--all"],
      ["vault", "--help"],
      ["vault", "export", "--help"],
      ["vault", "import", "--help"],
      ["keys", "--help"],
      ["user", "--help"],
      ["backup", "--help"],
      ["doctor", "--help"],
      ["logs", "--help"],
      ["start", "--help"],
      ["stop", "--help"],
      ["serve", "--help"],
      ["vault", "channel", "list", "--help"],
    ];

    for (const args of helpInvocations) {
      const r = runCli(home, args);
      expect(r.code, `help args=${args.join(" ")} stderr=${r.stderr}`).toBe(0);
      const cleaned = stripCompatNotices(`${r.stdout}\n${r.stderr}`);
      for (const { label, re } of forbidden) {
        expect(
          re.test(cleaned),
          `stale pre-0.9 command "${label}" found in \`parachute ${args.join(" ")}\`:\n${cleaned}`,
        ).toBe(false);
      }
    }
  });
});
