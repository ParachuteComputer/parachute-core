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
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { backupCommand } from "./backup.ts";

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
    const created = runCli(home, ["vault", "new", "demo", "--no-mirror"]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toContain("parachute keys new <name> --vault demo --can read");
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
