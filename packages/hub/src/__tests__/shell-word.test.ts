import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { copyAside } from "../shell-word.ts";

test("a lost vault's folder is copied beside the home, or into it where beside it is the root (a container's /data)", () => {
  const base = mkdtempSync(join(tmpdir(), "copy-aside-"));
  try {
    const home = mkdtempSync(join(base, "home-"));
    expect(copyAside(home, "journal")).toStartWith(`cp -a ${home}/vault/data/journal ${base}/journal-kept-`);
    expect(copyAside(`${home}/../${basename(home)}/`, "journal")).toContain(` ${base}/journal-kept-`);
  } finally {
    rmSync(base, { recursive: true });
  }
  expect(copyAside("/made-up-data", "journal")).toStartWith("cp -a /made-up-data/vault/data/journal /made-up-data/journal-kept-");
});
