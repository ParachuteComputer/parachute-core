// Core stands alone (T-592 S1-F2). A host like parachute-cloud installs packages/vault/core and nothing around it, so
// no module of core may reach a file outside packages/vault/core. version.ts used to import ../../package.json (the
// vault's), which broke Cloud's build and typecheck. Here core is copied alone into a temp dir with no package.json
// above it, every non-test module is bundled (bare packages left external: they are core's declared dependencies),
// and the version resolves from core's own manifest.
import { describe, expect, it } from "bun:test";
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const CORE = join(import.meta.dir, "..");
const SEMVER = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

function modulesUnder(dir: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) {
      if (name !== "__fixtures__") out.push(...modulesUnder(p));
    } else if (name.endsWith(".ts") && !name.endsWith(".test.ts") && name !== "test-preload.ts") out.push(p);
  }
  return out;
}

function run(args: string[], cwd: string): { code: number; out: string } {
  const p = Bun.spawnSync([process.execPath, ...args], { cwd, env: { ...process.env }, stdout: "pipe", stderr: "pipe" });
  return { code: p.exitCode ?? -1, out: p.stdout.toString() + p.stderr.toString() };
}

describe("core installed alone (T-592 S1-F2)", () => {
  it("every core module bundles from a copy of packages/vault/core with nothing above it, and the version is core's own", () => {
    const tmp = mkdtempSync(join(tmpdir(), "core-alone-"));
    try {
      const copy = join(tmp, "core");
      cpSync(join(CORE, "package.json"), join(copy, "package.json"));
      cpSync(join(CORE, "src"), join(copy, "src"), { recursive: true, filter: (p) => !p.endsWith(".test.ts") });

      const entries = modulesUnder(join(copy, "src")).map((p) => relative(copy, p));
      expect(entries).toContain("src/rest/json.ts");
      expect(entries).toContain("src/version.ts");
      const built = run(["build", ...entries, "--target", "bun", "--packages", "external", "--outdir", join(tmp, "out")], copy);
      expect(built.out.split("\n").filter((l) => /^error:/.test(l.trim()))).toEqual([]);
      expect(built.code).toBe(0);

      const read = run(["-e", 'const { PARACHUTE_VERSION } = await import("./src/version.ts"); console.log(PARACHUTE_VERSION);'], copy);
      expect(read.code).toBe(0);
      const version = read.out.trim();
      expect(version).toMatch(SEMVER);
      expect(version).toBe(JSON.parse(readFileSync(join(CORE, "package.json"), "utf8")).version);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 120_000);
});
