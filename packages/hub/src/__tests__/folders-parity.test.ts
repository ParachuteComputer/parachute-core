// The hub's copy of the folder rule (folders.ts) and the vault's own (vault core folders.ts) give the same answer, so a
// person is never asked to allow a folder the vault then refuses, and the hub never refuses one the vault would hold.
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { MAX_FOLDERS, folderWithin, foldersProblem } from "../folders.ts";

const many = (n: number) => Array.from({ length: n }, (_, i) => `f${i}/`);
const ASKS: unknown[] = [
  ["Todo/"], ["Todo/", "Work Notes/2026/"], ["a/b/c/"], ["_x/"], ["Parachute-notes/"], [`${"x".repeat(299)}/`], many(MAX_FOLDERS),
  undefined, null, "Todo/", {}, [], [1], [null], [""], ["/"], ["Todo"], ["/Todo/"], ["Todo//x/"], ["./"], ["../"], ["Todo/../"], ["Todo/./x/"], ["To\\do/"], ["100%/"], ["Todo/\n"], ["To\tdo/"], ["Tödo/"], [" Todo/"], ["Todo /"], ["Todo/ x/"], [" /"],
  [".hidden/"], ["Todo/.x/"], ["Parachute/"], ["parachute/Keys/"], ["PARACHUTE/x/"], ["Applets/"], ["Components/x/"], ["Todo/", "todo/"], ["Todo/", "Todo/2026/"], ["todo/2026/may/", "x/", "Todo/"], ["Todo/", "Todo-2026/"], [`${"x".repeat(300)}/`], many(MAX_FOLDERS + 1),
];

describe("folders a grant can hold", () => {
  test("the hub's rule is the vault's, in the same words", async () => {
    const vault = (await import(join(import.meta.dir, "../../../vault/core/src/folders.ts"))) as { MAX_FOLDERS: number; foldersProblem: (raw: unknown) => string | null };
    expect(MAX_FOLDERS).toBe(vault.MAX_FOLDERS);
    let held = 0;
    for (const ask of ASKS) {
      expect(foldersProblem(ask), JSON.stringify(ask)).toBe(vault.foldersProblem(ask));
      if (foldersProblem(ask) === null) held++;
    }
    expect(held).toBe(8);
  });

  test("a folder is within another by its whole name, in either case", () => {
    expect(folderWithin("Todo/2026/", ["todo/"])).toBe(true);
    expect(folderWithin("Todo/", ["Todo/2026/", "Work/"])).toBe(false);
    expect(folderWithin("Todo-private/", ["Todo/"])).toBe(false);
  });
});
