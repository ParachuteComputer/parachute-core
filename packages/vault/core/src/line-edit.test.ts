// Lines, find and edits over one text (T-476). The logic is the point here: where a line starts and ends, what an
// edit touches, and what the reply shows. The doors' side is contracts/suites/door/line-edit.test.ts.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { addedBlocks, applyEdits, bodyRevision, countLines, findInLines, isValidIfBodyRev, parseLineRange, readLines } from "./line-edit.js";

const TEXT = "one\ntwo\nthree\nfour\nfive\n";

describe("lines", () => {
  test("a trailing line break ends the last line; it doesn't start another", () => {
    expect(countLines(TEXT)).toBe(5);
    expect(countLines("one\ntwo")).toBe(2);
    expect(countLines("")).toBe(0);
    expect(countLines("\n")).toBe(1);
  });

  test("a range reads numbered lines and says how many there are", () => {
    expect(readLines(TEXT, { from: 2, to: 3 })).toEqual({ from: 2, to: 3, total: 5, text: "2\ttwo\n3\tthree" });
    expect(readLines(TEXT, { from: 4 })).toEqual({ from: 4, to: 5, total: 5, text: "4\tfour\n5\tfive" });
    // past the end: what there is, and a range wholly past it is empty, not an error
    expect(readLines(TEXT, { from: 4, to: 99 }).to).toBe(5);
    expect(readLines(TEXT, { from: 9, to: 12 })).toEqual({ from: 6, to: 5, total: 5, text: "" });
  });

  test("a range is {from, to}, [from, to] or \"from-to\"; anything else is refused", () => {
    expect(parseLineRange({ from: 3, to: 9 })).toEqual({ from: 3, to: 9 });
    expect(parseLineRange([3, 9])).toEqual({ from: 3, to: 9 });
    expect(parseLineRange("3-9")).toEqual({ from: 3, to: 9 });
    expect(parseLineRange("7")).toEqual({ from: 7, to: 7 });
    expect(parseLineRange({ to: 4 })).toEqual({ from: 1, to: 4 });
    expect(parseLineRange(undefined)).toBeNull();
    expect(parseLineRange('{"from": 3, "to": 9}')).toEqual({ from: 3, to: 9 }); // the object sent as a JSON string
    // a file tool's {offset, limit}, or {}, must not read as "every line"
    for (const bad of [{ from: 0 }, { from: 5, to: 2 }, { from: 1.5 }, "abc", { from: "x" }, true, { offset: 5, limit: 3 }, {}, { from: 2, limit: 3 }]) {
      expect(() => parseLineRange(bad)).toThrow(/lines/);
    }
  });
});

describe("find", () => {
  const log = "alpha\nBeta larkspur\ngamma\ndelta\nepsilon\nLarkspur again\nzeta\n";
  test("the lines holding a text, whatever its case, with a line each side and -- between blocks", () => {
    const r = findInLines(log, "larkspur");
    expect(r.count).toBe(2);
    expect(r.lines).toEqual([2, 6]);
    expect(r.total).toBe(7);
    expect(r.text).toBe("1\talpha\n2\tBeta larkspur\n3\tgamma\n--\n5\tepsilon\n6\tLarkspur again\n7\tzeta");
  });
  test("context 0 lists only the lines; touching blocks merge; a range narrows the search", () => {
    expect(findInLines(log, "a", 0, { from: 3, to: 4 }).text).toBe("3\tgamma\n4\tdelta");
    expect(findInLines(log, "larkspur", 2).text.split("--").length).toBe(1);
    expect(findInLines(log, "nothing here")).toMatchObject({ count: 0, lines: [], total: 7, text: "" });
    expect(findInLines(log, "lark.*").hint).toMatch(/plain text/);
    expect(findInLines(log, "larkspur").hint).toBeUndefined();
  });
  test("more matches than the cap are counted, and the reply says there are more", () => {
    const many = Array.from({ length: 80 }, (_, i) => `row ${i}`).join("\n");
    const r = findInLines(many, "row", 0);
    expect(r.count).toBe(80);
    expect(r.lines.length).toBe(50);
    expect(r.more).toBe(true);
  });
  test("an empty needle is refused", () => {
    expect(() => findInLines(log, "")).toThrow(/find/);
    expect(() => findInLines(log, "a", -1)).toThrow(/context/);
  });
});

describe("edits", () => {
  test("several edits land together, each found in the text as it was", () => {
    const r = applyEdits(TEXT, [
      { old_text: "two", new_text: "2" },
      { from: 4, to: 5, text: "last" },
    ]);
    expect(r.content).toBe("one\n2\nthree\nlast\n");
    expect(r.total_lines).toBe(4);
    expect(r.lines_shifted).toBe(-1); // numbers read before are stale below the first change
    expect(applyEdits(TEXT, { old_text: "two", new_text: "2" }).lines_shifted).toBeUndefined();
    // lines 2 and 4 of the new text, each with its neighbours; blocks that touch are one
    expect(r.changed).toEqual([{ from: 2, to: 4, text: "1\tone\n2\t2\n3\tthree\n4\tlast" }]);
  });

  test("order doesn't matter, and an earlier edit's result is never searched", () => {
    const a = applyEdits(TEXT, [{ old_text: "one", new_text: "two" }, { old_text: "two", new_text: "TWO" }]);
    expect(a.content).toBe("two\nTWO\nthree\nfour\nfive\n");
    const b = applyEdits(TEXT, [{ old_text: "two", new_text: "TWO" }, { old_text: "one", new_text: "two" }]);
    expect(b.content).toBe(a.content);
  });

  test("one bad edit and nothing is applied: not found, twice without replace_all, overlapping, past the end", () => {
    const type = (edits: unknown) => {
      try {
        applyEdits(TEXT, edits);
        return "applied";
      } catch (e: any) {
        return e.error_type;
      }
    };
    expect(type([{ old_text: "two", new_text: "2" }, { old_text: "absent", new_text: "x" }])).toBe("content_edit_not_found");
    expect(type([{ old_text: "o", new_text: "0" }])).toBe("content_edit_ambiguous");
    expect(type([{ from: 2, to: 3, text: "x" }, { old_text: "three", new_text: "3" }])).toBe("content_edit_overlap");
    expect(type([{ from: 5, to: 6, text: "x" }])).toBe("content_edit_not_found");
    expect(type([{ from: 2, new_text: "x", old_text: "two" }])).toBe("invalid_content_edit");
    expect(type([{ old_text: "", new_text: "x" }])).toBe("invalid_content_edit");
    expect(type([])).toBe("invalid_content_edit");
    expect(type("two")).toBe("invalid_content_edit");
  });

  test("an ambiguous old_text names the lines it was found on", () => {
    expect(() => applyEdits(TEXT, { old_text: "o", new_text: "0" })).toThrow(/lines 1 and 2.*replace_all/);
  });

  test("replace_all changes every occurrence and reports each place", () => {
    const r = applyEdits("a habitList b\nc\nd\ne\nf habitList\n", { old_text: "habitList", new_text: "habits", replace_all: true });
    expect(r.content).toBe("a habits b\nc\nd\ne\nf habits\n");
    expect(r.replaced).toBe(2);
    expect(r.changed.map((c) => [c.from, c.to])).toEqual([[1, 1], [5, 5]]);
  });

  test("a line range replaces whole lines: text gets its line break, \"\" removes the lines, to defaults to from", () => {
    expect(applyEdits(TEXT, { from: 2, text: "TWO" }).content).toBe("one\nTWO\nthree\nfour\nfive\n");
    expect(applyEdits(TEXT, { from: 2, to: 3, text: "a\nb\nc\n" }).content).toBe("one\na\nb\nc\nfour\nfive\n");
    const gone = applyEdits(TEXT, { from: 2, to: 4, text: "" });
    expect(gone.content).toBe("one\nfive\n");
    expect(gone.changed).toEqual([{ from: 2, to: 1, text: "1\tone\n2\tfive" }]);
    // a last line with no line break keeps none
    expect(applyEdits("one\ntwo", { from: 2, text: "TWO" }).content).toBe("one\nTWO");
  });

  test("to = from - 1 adds lines and replaces none: before a line, at the top, at the end", () => {
    expect(applyEdits(TEXT, { from: 3, to: 2, text: "new" }).content).toBe("one\ntwo\nnew\nthree\nfour\nfive\n");
    expect(applyEdits(TEXT, { from: 1, to: 0, text: "top" }).content).toBe("top\none\ntwo\nthree\nfour\nfive\n");
    expect(applyEdits(TEXT, { from: 6, to: 5, text: "six" }).content).toBe("one\ntwo\nthree\nfour\nfive\nsix\n");
    expect(applyEdits("one\ntwo", { from: 3, to: 2, text: "three" }).content).toBe("one\ntwo\nthree");
    expect(applyEdits("one\ntwo", { from: 3, to: 2, text: "three" }).changed).toEqual([{ from: 3, to: 3, text: "2\ttwo\n3\tthree" }]);
    expect(applyEdits("", { from: 1, to: 0, text: "first" }).content).toBe("first\n");
    const r = applyEdits(TEXT, { from: 3, to: 2, text: "new" });
    expect(r.changed).toEqual([{ from: 3, to: 3, text: "2\ttwo\n3\tnew\n4\tthree" }]);
    expect(() => applyEdits(TEXT, { from: 8, to: 7, text: "x" })).toThrow(/past the end/);
    expect(() => applyEdits(TEXT, { from: 3, to: 1, text: "x" })).toThrow(/from, to, text/);
  });

  test("a text kept with \\r\\n: shown without the \\r, and a line edit keeps the ending", () => {
    const crlf = "a\r\nb\r\nc\r\n";
    expect(readLines(crlf, { from: 1, to: 2 }).text).toBe("1\ta\n2\tb");
    expect(findInLines(crlf, "b", 0).text).toBe("2\tb");
    expect(applyEdits(crlf, { from: 2, text: "B" }).content).toBe("a\r\nB\r\nc\r\n");
    expect(applyEdits(crlf, { from: 2, text: "B\nB2" }).content).toBe("a\r\nB\r\nB2\r\nc\r\n");
    expect(applyEdits(crlf, { from: 2, text: "B" }).changed[0]!.text).toBe("1\ta\n2\tB\n3\tc");
    // words copied from the shown lines (no \r) find two lines of it, and what replaces them keeps the ending
    expect(applyEdits(crlf, { old_text: "b\nc", new_text: "B\nC" }).content).toBe("a\r\nB\r\nC\r\n");
  });

  test("words removed inside a line leave that line; whole lines removed leave none", () => {
    expect(applyEdits("a\nb x y\nc\n", { old_text: " x", new_text: "" }).changed).toEqual([{ from: 2, to: 2, text: "1\ta\n2\tb y\n3\tc" }]);
    expect(applyEdits("a\nb\nc\n", { old_text: "b\n", new_text: "" }).changed).toEqual([{ from: 2, to: 1, text: "1\ta\n2\tc" }]);
    // the last line removed: the report is at the end, not on the line before it
    expect(applyEdits("a\nb\nc\n", { from: 3, text: "" }).changed).toEqual([{ from: 3, to: 2, text: "2\tb" }]);
    expect(applyEdits("a\nb\nc", { from: 3, text: "" }).changed).toEqual([{ from: 3, to: 2, text: "2\tb" }]);
    expect(applyEdits("a\nb x", { old_text: " x", new_text: "" }).changed).toEqual([{ from: 2, to: 2, text: "1\ta\n2\tb" }]);
    expect(applyEdits("a\n", { from: 1, text: "" })).toMatchObject({ content: "", total_lines: 0, changed: [{ from: 1, to: 0, text: "" }] });
  });

  test("more places than the reply shows, and a very long line, are cut and say so", () => {
    const many = Array.from({ length: 300 }, (_, i) => (i % 3 === 0 ? `row ${i} old` : `row ${i}`)).join("\n");
    const r = applyEdits(many, { old_text: " old", new_text: " new", replace_all: true });
    expect(r.replaced).toBe(100);
    expect(r.changed.length).toBe(40);
    expect(r.changed_more).toBe(true);
    expect(applyEdits(TEXT, { old_text: "two", new_text: "2" }).changed_more).toBeUndefined();
    const wide = `short\n${"word ".repeat(2000)}end\n`;
    const w = applyEdits(wide, { old_text: "short", new_text: "brief" });
    expect(w.changed[0]!.text).toMatch(/^1\tbrief\n2\tword .* … \(\d+ more characters\)$/);
    expect(readLines(wide, { from: 2, to: 2 }).text.length).toBeGreaterThan(10000);
    // the cut never goes through an emoji
    const e = applyEdits(`x\n${"a".repeat(399)}😀${"b".repeat(50)}\n`, { old_text: "x", new_text: "y" });
    expect(e.changed[0]!.text.isWellFormed()).toBe(true);
    expect(e.changed[0]!.text).toContain(`${"a".repeat(399)} … (52 more characters)`);
  });

  test("in a list, an edit that looks for another edit's result is told the rule", () => {
    expect(() => applyEdits(TEXT, [{ old_text: "two", new_text: "2" }, { old_text: "2", new_text: "II" }])).toThrow(/as it was before this call/);
    expect(() => applyEdits(TEXT, { old_text: "2", new_text: "II" })).not.toThrow(/as it was before this call/);
  });

  test("a long changed block shows its first and last lines", () => {
    const body = Array.from({ length: 30 }, (_, i) => `new ${i + 1}`).join("\n");
    const r = applyEdits(TEXT, { from: 3, to: 3, text: body });
    expect(r.total_lines).toBe(34);
    expect(r.changed[0]!.from).toBe(3);
    expect(r.changed[0]!.to).toBe(32);
    expect(r.changed[0]!.text).toMatch(/^2\ttwo\n3\tnew 1\n.*… \(\d+ more lines\)\n.*33\tfour$/s);
    expect(r.changed[0]!.text.split("\n").length).toBeLessThan(10);
  });

  test("an append's and a prepend's lines are the reply's changed lines", () => {
    expect(addedBlocks("one\ntwo\nthree\nfour\n", undefined, "four\n")).toEqual([{ from: 4, to: 4, text: "3\tthree\n4\tfour" }]);
    expect(addedBlocks("zero\none\ntwo\n", "zero\n", undefined)).toEqual([{ from: 1, to: 1, text: "1\tzero\n2\tone" }]);
    // a prepend lands after a frontmatter block: the reply shows where it is, not line 1
    expect(addedBlocks("---\na: 1\n---\nPRE\nbody\n", "PRE\n", undefined)).toEqual([{ from: 4, to: 4, text: "3\t---\n4\tPRE\n5\tbody" }]);
    // also when the frontmatter holds the same words
    expect(addedBlocks("---\nPRE\n---\nPRE\nbody\n", "PRE\n", undefined)[0]).toMatchObject({ from: 4, to: 4 });
  });
});

describe("bodyRevision", () => {
  test("matches the first 16 hex chars of SHA-256(UTF-8) across padding boundaries and unicode", () => {
    const cases = [
      "",
      "a",
      "a".repeat(55),
      "a".repeat(56),
      "a".repeat(63),
      "a".repeat(64),
      "a".repeat(65),
      "a".repeat(128),
      "a\nb\n",
      "a\r\nb\r\n",
      "hello 🌍 café — 中文\n",
      "line ".repeat(5000),
    ];
    for (const s of cases) {
      const want = createHash("sha256").update(s, "utf8").digest("hex").slice(0, 16);
      expect(bodyRevision(s)).toBe(want);
    }
    expect(bodyRevision("a\nb\n")).not.toBe(bodyRevision("a\r\nb\r\n"));
  });

  test("isValidIfBodyRev accepts non-empty strings and rejects empty or non-strings", () => {
    expect(isValidIfBodyRev("e3b0c44298fc1c14")).toBe(true);
    expect(isValidIfBodyRev("")).toBe(false);
    expect(isValidIfBodyRev("   ")).toBe(false);
    expect(isValidIfBodyRev(123)).toBe(false);
    expect(isValidIfBodyRev(null)).toBe(false);
    expect(isValidIfBodyRev({})).toBe(false);
  });
});
