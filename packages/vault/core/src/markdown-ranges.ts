/**
 * Which parts of a Markdown body are code (where `[[words]]` is sample text, not a link) and which are table rows
 * (where a bare `|` ends the cell). Close to CommonMark/GFM, with two deliberate differences, both so a link's row
 * doesn't come and go while someone types: a fence with no close and no end of its quote isn't code yet, and a span of one or two
 * backticks ends on its own line.
 */

/** What may stand before a fence on its line: indent, quote marks, list markers. */
const FENCE_OPEN = /((?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*)(`{3,}(?!`)(?![^\n]*`)|~{3,})/y;
const FENCE_CLOSE = /([ \t>]*)(`{3,}|~{3,})[ \t\r]*(?=\n|$)/y;
const QUOTE = /[ \t>]*/y;

/** How many quote marks a line's prefix holds, and how far it indents after the last one. */
const place = (prefix: string) => ({
  depth: prefix.split(">").length - 1,
  indent: prefix.slice(prefix.lastIndexOf(">") + 1).replace(/\t/g, "    ").length,
});

/** The code spans and fenced blocks of `content`, in order, as `[start, end)` offsets. */
export function codeRanges(content: string): [number, number][] {
  const ranges: [number, number][] = [];
  if (!content.includes("`") && !content.includes("~~~")) return ranges;
  const n = content.length;
  const lineEnd = (i: number) => {
    const e = content.indexOf("\n", i);
    return e === -1 ? n : e;
  };
  // Opening fences that found no close: a later one that is as long and no deeper won't either (no second scan).
  const unclosed: { mark: string; depth: number; indent: number }[] = [];
  // Lengths of 3 or more backticks with no later run of that length.
  const unmatched = new Set<number>();

  const fenceEnd = (at: number): number | null => {
    FENCE_OPEN.lastIndex = at;
    const open = FENCE_OPEN.exec(content);
    if (!open) return null;
    const mark = open[2]!;
    const { depth, indent } = place(open[1]!);
    if (unclosed.some((u) => mark.startsWith(u.mark) && u.depth === depth && indent <= u.indent)) return null;
    for (let line = lineEnd(at) + 1; line <= n; line = lineEnd(line) + 1) {
      if (depth > 0 && line < n) {
        QUOTE.lastIndex = line;
        if (place(QUOTE.exec(content)![0]).depth < depth) return line - 1; // the quote ended, and the fence with it
      }
      FENCE_CLOSE.lastIndex = line;
      const close = FENCE_CLOSE.exec(content);
      if (!close || !close[2]!.startsWith(mark)) continue;
      // A fence shown inside this one (quoted, or indented as code) doesn't close it.
      const at = place(close[1]!);
      if (at.depth === depth && at.indent <= indent + 3) return lineEnd(line);
    }
    unclosed.push({ mark, depth, indent });
    return null;
  };
  const runAt = (i: number) => {
    let e = i;
    while (content[e] === "`") e++;
    return e - i;
  };

  let i = 0;
  let lineStart = true;
  let eol = -1; // the end of the line `i` is on, when `eol >= i`
  while (i < n) {
    if (lineStart) {
      lineStart = false;
      const end = fenceEnd(i);
      if (end !== null) {
        ranges.push([i, end]);
        i = end;
        continue;
      }
    }
    const ch = content[i];
    if (ch === "\n") {
      lineStart = true;
      i++;
    } else if (ch === "\\" && content[i + 1] !== "\n") {
      i += 2; // an escaped backtick opens nothing
    } else if (ch === "`") {
      const run = runAt(i);
      if (eol < i) eol = lineEnd(i);
      const stop = run >= 3 ? n : eol;
      let close = unmatched.has(run) ? -1 : content.indexOf("`", i + run);
      while (close !== -1 && close < stop) {
        const len = runAt(close);
        if (len === run) break;
        close = content.indexOf("`", close + len);
      }
      if (close !== -1 && close < stop) {
        ranges.push([i, close + run]);
        i = close + run;
      } else {
        if (run >= 3) unmatched.add(run);
        i += run;
      }
    } else {
      i++;
    }
  }
  return ranges;
}

/** `content` with its code blanked to spaces: offsets hold, and nothing in code matches as a link. */
export function blankCode(content: string): string {
  let out = "";
  let last = 0;
  for (const [start, end] of codeRanges(content)) {
    out += content.slice(last, start) + " ".repeat(end - start);
    last = end;
  }
  return last === 0 ? content : out + content.slice(last);
}

/** A table's second line: `|---|:-:|`, with at least one pipe. */
const isDelimiter = (line: string) =>
  line.includes("|") && cells(line).every((cell) => /^:?-+:?$/.test(cell.trim()));
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/);
/** A line that starts another block, so it ends a table without a blank line. */
const OTHER_BLOCK = /^\s*(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s)/;

/**
 * Whether an offset is in a table row: a line of a GFM table, or any line starting with `|` (a row on its way into a
 * table). A table shown in a code block is none. Ask in order of offset: each answer goes on from the last.
 */
export function tableRowTest(content: string): (offset: number) => boolean {
  let read = "";
  let last = 0;
  for (const [start, end] of codeRanges(content)) {
    // A block reads as a blank line (one whose quote ended at once is a single line); a span is something in its cell.
    FENCE_OPEN.lastIndex = start;
    const block = content.slice(start, end).includes("\n") || ((start === 0 || content[start - 1] === "\n") && FENCE_OPEN.test(content));
    read += content.slice(last, start) + (block ? " " : "x").repeat(end - start);
    last = end;
  }
  const lines = (read + content.slice(last)).split("\n");
  const text = lines.map((l) => l.replace(/^[ \t>]+/, ""));
  const depth = lines.map((l) => /^[ \t>]*/.exec(l)![0].replace(/[ \t]/g, "").length); // of quote marks
  const rows = text.map((l) => l.startsWith("|"));
  for (let i = 1; i < lines.length; i++) {
    // The line above is the header: in the same quote, with as many cells.
    if (!isDelimiter(text[i]!) || depth[i - 1] !== depth[i] || cells(text[i - 1]!).length !== cells(text[i]!).length || text[i - 1]!.trim() === "") continue;
    rows[i - 1] = true;
    const quoted = depth[i];
    for (; i < lines.length && depth[i] === quoted && text[i]!.trim() !== "" && !OTHER_BLOCK.test(text[i]!); i++) rows[i] = true;
  }
  let line = 0;
  let end = lines[0]!.length;
  return (offset) => {
    while (end < offset && line < lines.length - 1) end += lines[++line]!.length + 1;
    return rows[line] ?? false;
  };
}
