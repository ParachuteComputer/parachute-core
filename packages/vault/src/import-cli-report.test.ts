/**
 * T-700 F5: `parachute-vault import` names every built-in record it didn't import as it came. Before, the summary
 * listed skipped duplicate ids only; shell records a merge skipped (and held records) went unmentioned.
 *
 * Import the same made-up export twice into one vault. The first run, into an empty vault, imports every record and
 * reports no skip. The second, a merge into a vault that now has them, keeps the vault's own shell records and lists
 * each one with its path, kind and reason; the held record is imported again, not skipped.
 *
 * RED without the fix: drop the skipped_builtins lines from the import summary in src/cli.ts and the second run's
 * output has no "Skipped 4 built-in record(s)".
 */
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "path";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { runSubprocess } from "./test-support/spawn.ts";

const CLI = resolve(import.meta.dir, "cli.ts");
let home: string;
let src: string;

function write(rel: string, text: string): void {
  mkdirSync(dirname(join(src, rel)), { recursive: true });
  writeFileSync(join(src, rel), text);
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "t700-f5-cli-"));
  src = mkdtempSync(join(tmpdir(), "t700-f5-cli-src-"));
  mkdirSync(join(home, "vault", "data", "default"), { recursive: true });
  writeFileSync(join(home, "vault", "data", "default", "vault.yaml"), "name: default\n");
  new Database(join(home, "vault", "data", "default", "vault.db")).close(); // made as `vault new` makes it (T-700 P0-1)
  // Port 1: nothing listens there, so the daemon-busy guard lets the import run.
  writeFileSync(join(home, "vault", "config.yaml"), "port: 1\n");
  write(".parachute/vault.yaml", "export_format_version: 1\n");
  const note = (path: string, id: string, tags: string[], metadata: string) =>
    write(`${path}.md`, `---\nid: ${id}\npath: ${path}\n${tags.length ? `tags:\n${tags.map((t) => `  - ${t}\n`).join("")}` : ""}metadata:\n${metadata}---\n`);
  note("Parachute/Settings", "01JF5SETT1NGS000000000000A", ["parachute-settings"], "  parachute:\n    theme: dusk\n");
  note("Parachute/Settings/Tasks", "01JF5APPSETT1NGS0000000000", [], "  sort: due\n");
  note("Pointers/garden", "01JF5P01NTER0000000000000A", ["parachute-pointer"], "  pointer:\n    hub: https://hub.example\n    kind: applet\n");
  note("Receipts/starter", "01JF5RECE1PT0000000000000A", ["parachute-receipt"], "  receipt:\n    contract: 1\n    slug: starter\n");
  note("Held/old", "01JF5HE1D00000000000000000", ["parachute/held"], "  was: parachute/settings\n  why: made up\n");
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(src, { recursive: true, force: true });
});

describe("import summary (T-700 F5)", () => {
  test("lists each built-in record a merge kept the vault's own of, by path, kind and reason", async () => {
    const run = () => runSubprocess({ cmd: ["bun", CLI, "import", src, "--vault", "default"], env: { PARACHUTE_HOME: home } });
    const first = await run();
    expect(first.exitCode).toBe(0);
    expect(first.stdout).toContain("created 5 note(s)");
    expect(first.stdout).not.toContain("Skipped");

    const second = await run();
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain("updated 1");
    expect(second.stdout).toContain("Skipped 4 built-in record(s):");
    for (const [path, kind] of [
      ["Parachute/Settings", "parachute/settings"],
      ["Parachute/Settings/Tasks", "parachute/applet-settings"],
      ["Pointers/garden", "parachute/pointer"],
      ["Receipts/starter", "parachute/receipt"],
    ]) {
      expect(second.stdout).toContain(`  ${path} (${kind}): this vault already has this ${kind} record; a merge keeps the vault's own`);
    }
  }, 30000);
});
