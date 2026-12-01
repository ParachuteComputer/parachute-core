import { describe, expect, test } from "bun:test";
import { ACCOUNT_BRIEF_BUDGET_CHARS, LABEL_MAX, accountBrief, cleanLabel, mainOf, type BriefVault } from "./account-brief.ts";

const ari: BriefVault = { name: "ari", level: "write", shared: false, main: true, for: "Ari's own notes: clients, ideas, teaching, a journal." };
const podcast: BriefVault = { name: "podcast", level: "write", shared: true, othersWrite: true, main: false, for: "The podcast Ari makes with Yun" };
const family: BriefVault = { name: "family", level: "read", shared: true, othersWrite: true, main: false, for: "The household: shopping, chores." };

describe("the one address's connect brief", () => {
  test("several vaults: which is main, which are shared, and that a shared vault is never chosen by topic", () => {
    const b = accountBrief([family, podcast, ari]);
    const lines = b.split("\n");
    expect(lines[0]).toContain("in 3 vaults");
    expect(lines[0]).toContain('a tag like "private" hides nothing');
    // main first, then shared, each with the person's own line
    expect(lines[1]).toBe("- ari (main): theirs alone. Ari's own notes: clients, ideas, teaching, a journal.");
    expect(lines[3]).toBe("- podcast: shared, others read and write it. The podcast Ari makes with Yun.");
    expect(lines[2]).toBe("- family: shared, others read and write it; you may read it, not write it. The household: shopping, chores.");
    expect(b).toContain("write it down in this turn. It goes in the main vault, ari, unless they name another vault");
    expect(b).toContain("A shared vault is never chosen by topic alone");
    expect(b).toContain("If you can't tell, use the main vault");
    expect(b).toContain("Every write names its vault in `vault`.");
    expect(b).toContain("for a shared one, that others see it");
    expect(b).toContain("do not put it somewhere else instead");
    expect(b).toContain("One record per thing");
  });

  test("one vault of their own: nothing about sharing, main or other vaults", () => {
    const b = accountBrief([{ name: "noor", level: "write", shared: false, main: true }]);
    expect(b).toContain("in the vault `noor`.");
    expect(b).toContain("write it down in this turn");
    for (const word of ["shared", "main", "private", "others"]) expect(b).not.toContain(word);
  });

  test("no main: a thing of theirs goes to a vault that is theirs alone, never a shared one", () => {
    const b = accountBrief([{ ...ari, main: false }, { name: "work", level: "write", shared: false, main: false }, podcast]);
    expect(b).toContain("No main vault is set.");
    expect(b).toContain("theirs alone (ari, work)");
    expect(b).not.toContain("(main)");
    expect(b).not.toContain("use the main vault");
  });

  test("a guest who owns nothing: no main, and others read what is written", () => {
    const b = accountBrief([{ ...podcast, name: "family" }]);
    expect(b).toContain("None of these vaults is theirs alone");
    expect(b).toContain("what you write here, others read");
  });

  test("a connection that only reads is told so and told nothing about where to write", () => {
    const b = accountBrief([{ ...ari, level: "read" }, family]);
    expect(b).toContain("You may read these vaults, not write them.");
    expect(b).not.toContain("write it down in this turn");
    expect(b).not.toContain("One record per thing");
  });

  test("it stays in its budget whatever the person keeps: labels give way, then rows, never the rule", () => {
    const many: BriefVault[] = Array.from({ length: 40 }, (_, i) => ({
      name: `vault-with-a-long-name-${i}`, level: "write" as const, shared: i % 2 === 1, main: i === 0, for: "x".repeat(LABEL_MAX),
    }));
    const b = accountBrief(many);
    expect(b.length).toBeLessThanOrEqual(ACCOUNT_BRIEF_BUDGET_CHARS);
    expect(b).toContain("It goes in the main vault, vault-with-a-long-name-0");
    expect(b).toContain("A shared vault is never chosen by topic alone");
    expect(b).toContain("and 34 more, 15 of them shared: list-vaults names each");
    expect(b).toContain("- vault-with-a-long-name-1: shared");
    expect(accountBrief([ari, podcast, family]).length).toBeLessThan(2600);
  });
});

describe("a label", () => {
  test("is one plain line: no newlines, no backticks or angle brackets, cut at the cap", () => {
    expect(cleanLabel("  The podcast\nwith `Yun` <b>  ")).toBe("The podcast with Yun b");
    expect(cleanLabel("\n\t ")).toBeNull();
    expect(cleanLabel(7)).toBeNull();
    expect(cleanLabel("y".repeat(500))!.length).toBe(LABEL_MAX);
  });
});

describe("which vault is main", () => {
  const rows = [{ name: "ari", shared: false }, { name: "work", shared: false }, { name: "podcast", shared: true }];
  test("the hint, when nobody else is in that vault", () => expect(mainOf(rows, "work")).toBe("work"));
  test("never a shared vault, whatever the hint says", () => expect(mainOf(rows, "podcast")).toBeNull());
  test("a hint for a vault this connection doesn't reach is no hint", () => expect(mainOf(rows, "gone")).toBeNull());
  test("no hint and exactly one vault of their own: that one", () => expect(mainOf([rows[0]!, rows[2]!], null)).toBe("ari"));
  test("no hint and two of their own: none", () => expect(mainOf(rows, null)).toBeNull());
});
