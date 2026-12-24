/**
 * Which parts of a Markdown body are code (where `[[words]]` is sample text, not a link) and which are table rows
 * (where a bare `|` ends the cell). Close to CommonMark/GFM, with two deliberate differences, both so a link's row
 * doesn't come and go while someone types: a fence that is still open at the end of the body isn't code yet, and a
 * span of one or two backticks ends on its own line.
 */

/** A block that holds others: a quote, or a list item whose content starts `width` columns in. */
type Box = { width: number | "quote" };
/** Deeper nesting than this reads as text (it bounds the work per line). */
const MAX_DEPTH = 100;

const FENCE = /(`{3,})(?!`)(?![^\n]*`)|(~{3,})/y;
const HEADING = /#{1,6}(?=[ \t\r\n]|$)/y;
const RULE = /(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})\r?(?=\n|$)/y;
/** The line under a heading written over two lines. */
const UNDERLINE = /(?:=+|-+)[ \t]*\r?(?=\n|$)/y;
const ITEM = /(?:[-*+]|(\d{1,9})[.)])(?=[ \t\r\n]|$)/y;
/** Nothing but blank lines, or quote marks waiting for their text, up to the end. */
const REST_BLANK = /[ \t>\r\n]*$/y;

const matchAt = (re: RegExp, s: string, at: number) => {
  re.lastIndex = at;
  return re.exec(s);
};
const lineEnd = (s: string, at: number) => {
  const e = s.indexOf("\n", at);
  return e === -1 ? s.length : e;
};

/** A place in a line: the next character that isn't a space, its column, and the column the open boxes end at. */
interface Place { pos: number; col: number; base: number }

function skipSpace(s: string, { pos, col, base }: Place): Place {
  for (; s[pos] === " " || s[pos] === "\t"; pos++) col += s[pos] === "\t" ? 4 - (col % 4) : 1;
  return { pos, col, base };
}
const isBlank = (s: string, { pos }: Place) => pos >= s.length || s[pos] === "\n" || (s[pos] === "\r" && s[pos + 1] === "\n");

/** Past a `>`, and the one space that may follow it. */
function pastQuote(s: string, { pos, col }: Place): Place {
  const spaced = s[pos + 1] === " " || s[pos + 1] === "\t";
  return skipSpace(s, { pos: pos + 1, col: col + 1, base: col + (spaced ? 2 : 1) });
}

/** How many of `boxes` the line at `at` goes on with, and where its own text starts. */
function enter(s: string, at: number, boxes: Box[]): Place & { matched: number } {
  let p = skipSpace(s, { pos: at, col: 0, base: 0 });
  let matched = 0;
  for (const { width } of boxes) {
    if (width === "quote") {
      if (s[p.pos] !== ">" || p.col - p.base > 3) break;
      p = pastQuote(s, p);
    } else if (!isBlank(s, p)) {
      if (p.col - p.base < width) break;
      p = { ...p, base: p.base + width };
    }
    matched++;
  }
  return { ...p, matched };
}

/** The cells of a table's line. A `|` in a code span ends its cell too. */
const cells = (line: string) => line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/);
/** A table's second line: `|---|:-:|`, with at least one `|` or `:` (else it underlines a heading). */
const isDelimiter = (line: string) => /^[-:|][-:| \t\r]*$/.test(line) && /[|:]/.test(line) && cells(line).every((cell) => /^:?-+:?$/.test(cell.trim()));

/** A line of text (no code, heading, rule or blank): its offsets, where its text starts, and what it is to a table. */
interface TextLine {
  start: number;
  end: number;
  pos: number;
  /** `row` of a table under its header; `delimiter` of a table; `long`: a delimiter with more cells than the line above. */
  table: "row" | "delimiter" | "long" | null;
}

/** The fenced and indented code blocks of `s`, in order. An indented block is a range per line. */
const codeBlocks = (s: string) => (/```|~~~| {4}|\t/.test(s) ? readBlocks(s) : []);

/** Read `s` as blocks: its code blocks are returned, and each line of text goes to `onText`. */
function readBlocks(s: string, onText?: (line: TextLine) => void): [number, number][] {
  const ranges: [number, number][] = [];
  // After a fence that found no close: the longest closing fence seen for its box and character. A later, longer one
  // won't find its close either (no second scan).
  const longest = { "`": new Map<Box | undefined, number>(), "~": new Map<Box | undefined, number>() };
  let boxes: Box[] = [];
  let inText = false; // the last line is a paragraph's, so an indented line goes on with it
  let above: string | undefined; // the line of text just read
  let inTable = false; // it is a table's, under the header
  let bare: Box | undefined; // the item the last line opened with nothing beside its marker

  /** The end of the fence `mark` opened on the line ending at `eol`; null when it is still open at the end. */
  const fenceEnd = (mark: string, eol: number): number | null => {
    const box = boxes.at(-1);
    const known = longest[mark[0] as "`" | "~"];
    if (mark.length > (known.get(box) ?? Infinity)) return null;
    let seen = 0;
    for (let line = eol + 1; line < s.length; line = lineEnd(s, line) + 1) {
      const p = enter(s, line, boxes);
      if (p.matched < boxes.length) {
        if (matchAt(REST_BLANK, s, line)) break; // the next line is being typed
        return line - 1; // the box ended, and the fence with it
      }
      if (p.col - p.base > 3 || s[p.pos] !== mark[0]) continue;
      let end = p.pos;
      while (s[end] === mark[0]) end++;
      if (!isBlank(s, skipSpace(s, { pos: end, col: 0, base: 0 }))) continue;
      if (end - p.pos >= mark.length) return lineEnd(s, line);
      seen = Math.max(seen, end - p.pos);
    }
    known.set(box, seen);
    return null;
  };

  for (let line = 0, eol = 0; line < s.length; line = eol + 1) {
    eol = lineEnd(s, line);
    const { matched, ...start } = enter(s, line, boxes);
    let p: Place = start;
    const all = matched === boxes.length;
    let open = boxes.slice(0, matched);
    // A paragraph goes on over a line that leaves its boxes, unless the line starts a block.
    let goesOn = inText && !inTable;
    inTable &&= inText;
    /** The line is text, all in `boxes`; `inside` when it opened none of them and left none. */
    const text = (at: number, inside: boolean) => {
      const own = s.slice(at, eol);
      let table: TextLine["table"] = null;
      if (inTable && inside) table = "row";
      else if (goesOn && inside && above !== undefined && isDelimiter(own)) {
        const more = cells(own).length - cells(above).length;
        table = more === 0 ? "delimiter" : more > 0 ? "long" : null;
      }
      inTable = table === "row" || table === "delimiter";
      inText = true;
      above = own;
      onText?.({ start: line, end: eol, pos: at, table });
    };
    const wasBare = bare;
    bare = undefined;
    let noRule = ""; // characters that make no rule up to the next quote mark (each tried once)
    for (;;) {
      if (isBlank(s, p)) {
        // An item with nothing beside its marker ends at a blank line.
        if (all && open.length === matched && wasBare && open.at(-1) === wasBare) open = open.slice(0, -1);
        bare = open.length > matched && open.at(-1)!.width !== "quote" ? open.at(-1) : undefined;
        boxes = open;
        inText = false;
        break;
      }
      if (p.col - p.base > 3) {
        if (goesOn) {
          text(p.pos, false);
          break;
        }
        boxes = open;
        inText = false;
        ranges.push([line, eol]);
        break;
      }
      if (s[p.pos] === ">" && open.length < MAX_DEPTH) {
        open = [...open, { width: "quote" }];
        p = pastQuote(s, p);
        noRule = "";
        goesOn = false;
        continue;
      }
      const fence = matchAt(FENCE, s, p.pos);
      if (fence) {
        boxes = open;
        const end = fenceEnd(fence[0], eol);
        inText = false;
        if (end !== null) ranges.push([line, (eol = end)]);
        else {
          goesOn = false;
          inTable = false;
          text(p.pos, false);
        }
        break;
      }
      const rule = !noRule.includes(s[p.pos]!) && matchAt(RULE, s, p.pos);
      if (!rule) noRule += s[p.pos];
      if (rule || matchAt(HEADING, s, p.pos) || (goesOn && all && matchAt(UNDERLINE, s, p.pos))) {
        boxes = open;
        inText = false;
        break;
      }
      const item = open.length < MAX_DEPTH ? matchAt(ITEM, s, p.pos) : null;
      if (item) {
        const len = item[0].length;
        let next = skipSpace(s, { pos: p.pos + len, col: p.col + len, base: p.col + len + 1 });
        const empty = isBlank(s, next);
        // In the middle of a paragraph only a list that starts at 1, with something in it, is one.
        if (!(goesOn && all && (empty || (item[1] !== undefined && Number(item[1]) !== 1)))) {
          if (!empty && next.col - next.base < 4) next = { ...next, base: next.col };
          open = [...open, { width: next.base - p.base }];
          p = next;
          goesOn = false;
          continue;
        }
      }
      if (!goesOn) boxes = open;
      text(p.pos, all && open.length === matched);
      break;
    }
  }
  return ranges;
}

/** The code spans of `s` from `from` to `to` (a stretch between code blocks), added to `ranges`. */
function codeSpans(s: string, from: number, to: number, ranges: [number, number][]): void {
  const runAt = (i: number) => {
    let e = i;
    while (s[e] === "`") e++;
    return e - i;
  };
  // Run lengths with no later run of that length: for 3 or more in the stretch, for 1 and 2 on the line.
  const unmatched = new Set<number>();
  const unmatchedOnLine = new Set<number>();
  let eol = -1; // the end of the line `i` is on, when `eol >= i`
  for (let i = from; i < to; ) {
    if (s[i] === "\\" && s[i + 1] !== "\n") {
      i += 2; // an escaped backtick opens nothing
      continue;
    }
    if (s[i] !== "`") {
      i++;
      continue;
    }
    const run = runAt(i);
    if (eol < i) {
      eol = lineEnd(s, i);
      unmatchedOnLine.clear();
    }
    const stop = run >= 3 ? to : Math.min(eol, to);
    const none = run >= 3 ? unmatched : unmatchedOnLine;
    let close = none.has(run) ? -1 : s.indexOf("`", i + run);
    while (close !== -1 && close < stop) {
      const len = runAt(close);
      if (len === run) break;
      close = s.indexOf("`", close + len);
    }
    if (close !== -1 && close < stop) {
      ranges.push([i, close + run]);
      i = close + run;
    } else {
      none.add(run);
      i += run;
    }
  }
}

/** The code spans and code blocks of `content`, in order, as `[start, end)` offsets. */
export function codeRanges(content: string): [number, number][] {
  const ranges: [number, number][] = [];
  const ticks = content.includes("`");
  let last = 0;
  for (const block of codeBlocks(content)) {
    if (ticks) codeSpans(content, last, block[0], ranges);
    ranges.push(block);
    last = block[1];
  }
  if (ticks) codeSpans(content, last, content.length, ranges);
  return ranges;
}

/**
 * Where the words before a link's `|` end, and where its label starts; null with no `|`. An odd run of backslashes
 * before the pipe escapes it (`[[Target\|label]]`, in a table cell), and the last of them isn't the words'.
 */
export function linkPipe(inner: string): { end: number; label: number; escaped: boolean } | null {
  const pipe = inner.indexOf("|");
  if (pipe === -1) return null;
  let slashes = 0;
  while (inner[pipe - 1 - slashes] === "\\") slashes++;
  const escaped = slashes % 2 === 1;
  return { end: escaped ? pipe - 1 : pipe, label: pipe + 1, escaped };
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

/**
 * Whether an offset is in a table row: a line of a GFM table, or any line of text starting with `|` (a row on its way
 * into a table). A table shown in a code block is none. Ask in order of offset: each answer goes on from the last.
 */
export function tableRowTest(content: string): (offset: number) => boolean {
  const lines: (TextLine & { row: boolean })[] = [];
  readBlocks(content, (l) => {
    // The line above a delimiter is the table's header. One still short of a cell counts: a bare pipe would fill it.
    if (l.table === "delimiter" || l.table === "long") lines.at(-1)!.row = true;
    lines.push({ ...l, row: content[l.pos] === "|" || l.table === "row" || l.table === "delimiter" });
  });
  let at = 0;
  return (offset) => {
    while (at < lines.length && lines[at]!.end < offset) at++;
    return at < lines.length && lines[at]!.start <= offset && lines[at]!.row;
  };
}
