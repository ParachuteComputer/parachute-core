/**
 * T-685 P1 — Clean CLI error handling on read-only (`chmod 500`) paths:
 * `parachute vault new` and `parachute vault export` emit a crisp one-line
 * plain-English refusal with non-zero exit code instead of a raw Bun TypeScript stack trace.
 */
import { describe, test, expect, afterEach } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const PARACHUTE = fileURLToPath(new URL("../bin/parachute", import.meta.url));
const BIN_DIR = fileURLToPath(new URL("../bin", import.meta.url));
const tempDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runParachute(args: string[], home: string): { exitCode: number; stdout: string; stderr: string } {
  const proc = Bun.spawnSync({
    cmd: [PARACHUTE, ...args],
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
    exitCode: proc.exitCode ?? -1,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

function assertCleanError(stderr: string, expectedPathFragment: string): void {
  const lines = stderr.trim().split("\n").filter(Boolean);
  expect(lines.length, `expected concise error, got:\n${stderr}`).toBeGreaterThanOrEqual(1);
  expect(lines.length, `expected concise error without stack dump, got:\n${stderr}`).toBeLessThanOrEqual(3);
  expect(stderr).toContain(expectedPathFragment);
  expect(stderr).toMatch(/permission denied|not writable|EACCES|EROFS/i);
  // No Bun source snippet or JS stack frames.
  expect(stderr).not.toMatch(/^\s*\d+\s*\|/m);
  expect(stderr).not.toMatch(/^\s+at\s+/m);
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {}
    try {
      chmodSync(join(dir, "vault"), 0o700);
    } catch {}
    try {
      chmodSync(join(dir, "vault", "data"), 0o700);
    } catch {}
    try {
      chmodSync(join(dir, "ro-export"), 0o700);
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("T-685 P1 — crisp CLI EACCES errors without Bun stack traces", () => {
  const isRoot = typeof process.getuid === "function" && process.getuid() === 0;

  test.skipIf(isRoot)("parachute vault new on chmod 500 PARACHUTE_HOME fails cleanly without stack trace", () => {
    const home = makeTemp("parachute-eacces-home-");
    chmodSync(home, 0o500);
    const res = runParachute(["vault", "new", "blocked"], home);
    expect(res.exitCode).not.toBe(0);
    assertCleanError(res.stderr, home);
  });

  test.skipIf(isRoot)("parachute vault new with writable run/ but chmod 500 vault/ fails cleanly without stack trace", () => {
    const home = makeTemp("parachute-eacces-vault-");
    mkdirSync(join(home, "run"), { recursive: true, mode: 0o700 });
    const vaultRoot = join(home, "vault");
    mkdirSync(vaultRoot, { recursive: true, mode: 0o700 });
    chmodSync(vaultRoot, 0o500);

    const res = runParachute(["vault", "new", "blocked"], home);
    expect(res.exitCode).not.toBe(0);
    assertCleanError(res.stderr, vaultRoot);
  });

  test.skipIf(isRoot)("parachute vault export to chmod 500 destination fails cleanly without stack trace", () => {
    const home = makeTemp("parachute-eacces-export-");
    const created = runParachute(["vault", "new", "sample", "--no-mirror"], home);
    expect(created.exitCode, created.stderr).toBe(0);

    const roExport = join(home, "ro-export");
    mkdirSync(roExport, { recursive: true, mode: 0o700 });
    chmodSync(roExport, 0o500);

    const res = runParachute(["vault", "export", roExport, "--vault", "sample"], home);
    expect(res.exitCode).not.toBe(0);
    assertCleanError(res.stderr, roExport);
  });
});
