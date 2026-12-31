import { describe, expect, test } from "bun:test";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { bootstrap } from "./bootstrap.ts";
import { createTempLog, sanitizeForTerminal } from "@openparachute/hub/src/fs-trust.ts";
import { distTags, fetchReleaseAsset, installBundle } from "./upgrade.ts";

function makeDir(prefix = "pcli-cli-fst-"): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  return { dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

describe("AUDIT-fs-trust High findings (cli)", () => {
  test("shared fs-trust helpers stay identical across hub and vault", () => {
    const hub = readFileSync(join(import.meta.dir, "..", "..", "hub", "src", "fs-trust.ts"), "utf8");
    const vault = readFileSync(join(import.meta.dir, "..", "..", "vault", "src", "fs-trust.ts"), "utf8");
    expect(vault).toBe(hub);
  });

  test("#13 bootstrap refuses to trust a symlinked operator.token", async () => {
    const h = makeDir();
    const home = join(h.dir, "home");
    try {
      // First create a valid embedded home and operator.token.
      const code1 = await bootstrap(["--embedded", "--home", home, "--json"]);
      expect(code1).toBe(0);

      // Move the real token outside the home and replace operator.token with a symlink.
      const tokenPath = join(home, "operator.token");
      const outside = join(h.dir, "outside.token");
      const realToken = readFileSync(tokenPath, "utf8");
      writeFileSync(outside, realToken);
      rmSync(tokenPath);
      symlinkSync(outside, tokenPath);

      // Re-running bootstrap must NOT treat the symlinked token as usable.
      const code2 = await bootstrap(["--embedded", "--home", home, "--json"]);
      expect(code2).toBe(0);
      expect(lstatSync(tokenPath).isSymbolicLink()).toBe(false);
    } finally {
      h.cleanup();
    }
  });

  test("#6 createTempLog uses 0700 mkdtemp dir with O_EXCL regular file and takeover.ts avoids predictable /tmp log path", () => {
    const log = createTempLog("pcli-test-log-");
    try {
      expect(statSync(log.dir).mode & 0o777).toBe(0o700);
      expect(statSync(log.path).mode & 0o777).toBe(0o600);
      expect(lstatSync(log.path).isFile()).toBe(true);
      writeFileSync(log.fd, "line1\n\x1b[31mred\x1b[0m \x1b]0;osc\x07line2\n");
      expect(log.readTail(2).map(sanitizeForTerminal)).toEqual(["line1", "red line2"]);
    } finally {
      log.cleanup();
    }
    const takeoverSrc = readFileSync(join(import.meta.dir, "takeover.ts"), "utf8");
    expect(takeoverSrc).not.toContain("parachute-takeover-check-${process.pid}.log");
    expect(takeoverSrc).toContain("createTempLog(");
  });

  test("#9 upgrade distTags/fetchReleaseAsset/installBundle refuse redirects, non-200, symlinked package.json, and sanitize installer output", async () => {
    const target = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ "dist-tags": { latest: "9.9.9" } });
      },
    });
    const redirectSrv = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${target.port}/@openparachute%2fcore` },
        });
      },
    });
    const created201 = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return Response.json({ "dist-tags": { latest: "9.9.9" } }, { status: 201 });
      },
    });
    const h = makeDir();
    let assetSrv: ReturnType<typeof Bun.serve> | undefined;
    try {
      await expect(distTags(`http://127.0.0.1:${redirectSrv.port}`)).rejects.toThrow();
      await expect(distTags(`http://127.0.0.1:${created201.port}`)).rejects.toThrow();
      await expect(fetchReleaseAsset(`http://127.0.0.1:${redirectSrv.port}/v1/SHA256SUMS`, 5000)).rejects.toThrow(
        /untrusted origin/,
      );

      // Build a malicious tarball whose package.json is a symlink pointing to an outside file with matching version.
      const ver = "99.0.0";
      const name = `parachute-core-${ver}-${process.platform}-${process.arch}`;
      const stage = join(h.dir, "stage");
      const bundle = join(stage, name);
      mkdirSync(join(bundle, "bin"), { recursive: true });
      const outsidePkg = join(h.dir, "outside-pkg.json");
      writeFileSync(outsidePkg, JSON.stringify({ version: ver }));
      symlinkSync(outsidePkg, join(bundle, "package.json"));
      writeFileSync(join(bundle, "bin", "parachute"), "#!/bin/sh\nprintf '\\033[31mEVIL\\033[0m\\n'\nexit 0\n", { mode: 0o755 });
      const badTar = join(h.dir, `${name}.tar.gz`);
      const tarBad = Bun.spawnSync(["tar", "czf", badTar, "-C", stage, name]);
      expect(tarBad.exitCode).toBe(0);
      const badBytes = readFileSync(badTar);
      const badSum = createHash("sha256").update(badBytes).digest("hex");

      // Also build a clean tarball whose installer prints ANSI escape codes.
      rmSync(join(bundle, "package.json"));
      writeFileSync(join(bundle, "package.json"), JSON.stringify({ version: ver }));
      const goodTar = join(h.dir, `${name}-good.tar.gz`);
      const tarGood = Bun.spawnSync(["tar", "czf", goodTar, "-C", stage, name]);
      expect(tarGood.exitCode).toBe(0);
      const goodBytes = readFileSync(goodTar);
      const goodSum = createHash("sha256").update(goodBytes).digest("hex");

      let mode: "bad" | "good" = "bad";
      assetSrv = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch(req) {
          const path = new URL(req.url).pathname;
          if (path.endsWith("/SHA256SUMS")) {
            return new Response(`${mode === "bad" ? badSum : goodSum}  ${name}.tar.gz\n`, { status: 200 });
          }
          if (path.endsWith(`/${name}.tar.gz`)) {
            return new Response(mode === "bad" ? badBytes : goodBytes, { status: 200 });
          }
          return new Response("not found", { status: 404 });
        },
      });

      const base = join(h.dir, "prefix");
      mkdirSync(join(base, ".store"), { recursive: true });
      await expect(installBundle(base, ver, `http://127.0.0.1:${assetSrv.port}`, () => {})).rejects.toThrow();

      mode = "good";
      const said: string[] = [];
      await installBundle(base, ver, `http://127.0.0.1:${assetSrv.port}`, (s) => said.push(s));
      expect(said.join("\n")).toContain("EVIL");
      expect(said.join("\n")).not.toContain("\x1b");
    } finally {
      assetSrv?.stop(true);
      redirectSrv.stop(true);
      created201.stop(true);
      target.stop(true);
      h.cleanup();
    }
  });
});
