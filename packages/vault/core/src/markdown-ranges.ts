/**
 * Which parts of a Markdown body are code (where `[[words]]` is sample text, not a link) and which are table rows
 * (where a bare `|` ends the cell). Close to CommonMark/GFM, with two deliberate differences, both so a link's row
 * doesn't come and go while someone types: a fence that never closes isn't code yet, and a span of one or two
 * backticks ends on its own line.
 */

/** What may stand before a fence on its line: indent, quote marks, list markers. */
const FENCE_OPEN = /(?:[ \t>]|[-*+][ \t]|\d{1,9}[.)][ \t])*(`{3,}(?!`)(?![^\n]*`)|~{3,})/y;
const FENCE_CLOSE = /[ \t>]*(`{3,}|~{3,})[ \t\r]*(?=\n|$)/y;

/** The code spans and fenced blocks of `content`, in order, as `[start, end)` offsets. */
export function codeRanges(content: string): [number, number][] {
  const ranges: [number, number][] = [];
  if (!content.includes("`") && !content.includes("~~~")) return ranges;
  const n = content.length;
  const lineEnd = (i: number) => {
    const e = content.indexOf("\n", i);
    return e === -1 ? n : e;
  };
  // Shortest opening fence per mark that found no close: a later one as long won't either (keeps the scan linear).
  const unclosed: Record<string, number> = { "`": Infinity, "~": Infinity };
  // Lengths of 3 or more backticks with no later run of that length.
  const unmatched = new Set<number>();

  const fenceEnd = (at: number): number | null => {
    FENCE_OPEN.lastIndex = at;
    const mark = FENCE_OPEN.exec(content)?.[1];
    if (!mark || mark.length >= unclosed[mark[0]!]!) return null;
    for (let line = lineEnd(at) + 1; line <= n; line = lineEnd(line) + 1) {
      FENCE_CLOSE.lastIndex = line;
      const close = FENCE_CLOSE.exec(content)?.[1];
      if (close && close[0] === mark[0] && close.length >= mark.length) return lineEnd(line);
    }
    unclosed[mark[0]!] = mark.length;
    return null;
  };
  const runAt = (i: number) => {
    let e = i;
    while (content[e] === "`") e++;
    return e - i;
  };

  let i = 0;
  let lineStart = true;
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
      const stop = run >= 3 ? n : lineEnd(i);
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
  line.includes("|") && line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").every((cell) => /^:?-+:?$/.test(cell.trim()));
/** A line that starts another block, so it ends a table without a blank line. */
const OTHER_BLOCK = /^\s*(?:#{1,6}\s|[-*+]\s|\d{1,9}[.)]\s)/;

/**
 * Whether an offset is in a table row: a line of a GFM table, or any line starting with `|` (a row on its way into a
 * table). `blanked` is the body with its code blanked, so a table shown in a code block is none.
 */
export function tableRowTest(blanked: string): (offset: number) => boolean {
  const lines = blanked.split("\n");
  const text = lines.map((l) => l.replace(/^[ \t>]+/, ""));
  const depth = lines.map((l) => /^[ \t>]*/.exec(l)![0].replace(/[ \t]/g, "").length); // of quote marks
  const rows = text.map((l) => l.startsWith("|"));
  for (let i = 1; i < lines.length; i++) {
    if (!isDelimiter(text[i]!) || text[i - 1]!.trim() === "") continue;
    rows[i - 1] = true;
    const quoted = depth[i];
    for (; i < lines.length && depth[i] === quoted && text[i]!.trim() !== "" && !OTHER_BLOCK.test(text[i]!); i++) rows[i] = true;
  }
  return (offset) => {
    let line = 0;
    for (let end = lines[0]!.length; end < offset; end += lines[line]!.length + 1) line++;
    return rows[line] ?? false;
  };
}
