import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../package.json";
import { entry, leaks, OTHERS } from "../scripts/entries.ts";

let dir = "";
beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "connect-dist-"));
  for (const name of ["index", ...OTHERS] as const) writeFileSync(join(dir, `${name}.js`), await entry(name));
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("an app that imports only the core ships no other entry's text", async () => {
  expect(await leaks()).toEqual([]);
});

test("every entry built is one the package exports, and the reverse", () => {
  expect(Object.keys(pkg.exports).sort()).toEqual([".", ...OTHERS.map((o) => `./${o}`)].sort());
});

test("the built entries work together: /testing signs in with the core's own connect", async () => {
  const core = await import(join(dir, "index.js"));
  const testing = await import(join(dir, "testing.js"));
  const { session } = await testing.signedIn();
  expect(session).toBeInstanceOf(core.Session);
});
