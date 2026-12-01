/**
 * The hub's account-brief.ts is a copy of the vault core's (its header says why). Every door must tell an AI the same
 * thing about a person's vaults, so the two files must be the same below their headers, byte for byte. A test-only
 * reach into the vault's source: tests run in the monorepo, never ship.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

const HUB = join(import.meta.dir, "../account-brief.ts");
const VAULT = join(import.meta.dir, "../../../vault/core/src/account-brief.ts");
const body = (path: string) => {
  const s = readFileSync(path, "utf8");
  return s.slice(s.indexOf(" */") + 4);
};

describe.skipIf(!existsSync(VAULT))("the hub's account brief = the vault core's", () => {
  test("the same code below the header", () => expect(body(HUB)).toBe(body(VAULT)));
});
