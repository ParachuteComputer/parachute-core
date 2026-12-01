/**
 * A record's text read and edited by line, the way an agent works on a file (T-476; Aaron, 12-01: "an agent can
 * just read a few lines of a file, can we do that with our records?").
 *
 *   read    `lines: {from, to}`      numbered lines and the total
 *   search  `find: "text"`           the lines that hold it, numbered, with a line of context each side
 *   edit    `content_edit: [...]`    several edits in one write, each `{old_text, new_text, replace_all?}` or a line
 *                                    range `{from, to, text}`; all land or none does
 *   reply   `changed`                the lines each edit left, numbered, so the agent checks without reading again
 *
 * A numbered line is `<n>\t<text>`. Lines are 1-based and split on "\n"; a text that ends with "\n" has no empty
 * last line (a 3-line file is 3 lines, as an editor counts).
 *
 * Every edit of one call is located in the text as it was BEFORE the call (line numbers are the ones just read, and
 * `old_text` is looked for in the stored text, never in another edit's result). Edits that touch the same text are
 * refused. So the order of `edits` never matters and a half-applied list can't happen.
 *
 * Pure: no imports, so the manifest's import graph and the cloud runtime can use it.
 */

export interface LineEditError extends Error {
  error_type: string;
  field?: string;
  hint?: string;
}

function refuse(message: string, extra: { error_type: string; field?: string; hint?: string }): LineEditError {
  return Object.assign(new Error(message), extra) as LineEditError;
}

/** Split into lines. A trailing newline ends the last line; it doesn't start an empty one. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

export const countLines = (text: string): number => splitLines(text).length;

const numbered = (lines: string[], first: number): string => lines.map((l, i) => `${first + i}\t${l}`).join("\n");

function positiveInt(v: unknown): number | null {
  const n = typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return typeof n === "number" && Number.isInteger(n) && n >= 1 ? n : null;
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

export interface LineRange {
  from: number;
  /** Absent: to the end. */
  to?: number;
}

/** `lines` as a caller passes it: `{from, to?}`, `[from, to]` or `"from-to"`. Null when absent. */
export function parseLineRange(raw: unknown, field = "lines"): LineRange | null {
  if (raw === undefined || raw === null) return null;
  let from: unknown;
  let to: unknown;
  if (Array.isArray(raw)) [from, to] = raw;
  else if (typeof raw === "string" && /^\s*\d+\s*(-\s*\d*\s*)?$/.test(raw)) {
    const [a, b] = raw.split("-");
    from = a;
    to = b !== undefined && b.trim() !== "" ? b : raw.includes("-") ? undefined : a;
  } else if (typeof raw === "object") ({ from, to } = raw as { from?: unknown; to?: unknown });
  else from = raw; // a bare number is that one line; anything else fails the check below
  if (typeof raw === "number") to = raw;
  const f = from === undefined || from === null ? 1 : positiveInt(from);
  const t = to === undefined || to === null ? undefined : positiveInt(to);
  if (f === null || t === null || (t !== undefined && t < f)) {
    throw refuse(`\`${field}\` takes {from, to}: line numbers from 1, to not before from.`, {
      error_type: "invalid_lines",
      field,
      hint: `pass ${field}: {from: 1, to: 40}`,
    });
  }
  return t === undefined ? { from: f } : { from: f, to: t };
}

export interface LinesRead {
  from: number;
  to: number;
  total: number;
  /** `<n>\t<text>` per line. */
  text: string;
}

/** Lines `from`..`to` of a text, numbered. A range past the end returns what there is (`to` = the last line read). */
export function readLines(content: string, range: LineRange): LinesRead {
  const all = splitLines(content);
  const total = all.length;
  const from = Math.min(range.from, total + 1);
  const to = Math.min(range.to ?? total, total);
  return { from, to: Math.max(to, from - 1), total, text: numbered(all.slice(from - 1, to), from) };
}

// ---------------------------------------------------------------------------
// Search inside one text
// ---------------------------------------------------------------------------

export const MAX_FIND_MATCHES = 50;
export const MAX_FIND_CONTEXT = 5;

export interface FindResult {
  /** How many lines hold the text (every one, also past the cap). */
  count: number;
  /** Their line numbers (the first MAX_FIND_MATCHES). */
  lines: number[];
  total: number;
  /** The matching lines with their context, numbered; `--` between blocks that don't touch. */
  text: string;
  /** Set when more lines matched than are listed. */
  more?: true;
}

/**
 * The lines of a text that hold `needle` (plain text, letter case ignored), with `context` lines each side.
 * `range` narrows the search to those lines.
 */
export function findInLines(content: string, needle: unknown, context: unknown = 1, range?: LineRange | null): FindResult {
  if (typeof needle !== "string" || needle.length === 0) {
    throw refuse("`find` takes the text to look for.", { error_type: "invalid_find", field: "find", hint: 'pass find: "some text"' });
  }
  const ctxRaw = context === undefined || context === null ? 1 : Number(context);
  if (!Number.isInteger(ctxRaw) || ctxRaw < 0) {
    throw refuse("`context` takes a whole number of lines, 0 or more.", { error_type: "invalid_find", field: "context", hint: "pass context: 1" });
  }
  const ctx = Math.min(ctxRaw, MAX_FIND_CONTEXT);
  const all = splitLines(content);
  const lo = range ? range.from : 1;
  const hi = Math.min(range?.to ?? all.length, all.length);
  const want = needle.toLowerCase();
  const hits: number[] = [];
  for (let n = lo; n <= hi; n++) if (all[n - 1]!.toLowerCase().includes(want)) hits.push(n);
  const listed = hits.slice(0, MAX_FIND_MATCHES);
  const blocks: string[] = [];
  let start = 0;
  let end = 0;
  const flush = () => {
    if (start) blocks.push(numbered(all.slice(start - 1, end), start));
  };
  for (const n of listed) {
    const a = Math.max(1, n - ctx);
    const b = Math.min(all.length, n + ctx);
    if (start && a <= end + 1) end = Math.max(end, b);
    else {
      flush();
      start = a;
      end = b;
    }
  }
  flush();
  return { count: hits.length, lines: listed, total: all.length, text: blocks.join("\n--\n"), ...(hits.length > listed.length ? { more: true as const } : {}) };
}

// ---------------------------------------------------------------------------
// Edit
// ---------------------------------------------------------------------------

export const MAX_EDITS = 100;
/** A changed block longer than this is shown by its first and last lines. */
const MAX_CHANGED_BLOCK = 12;
const MAX_CHANGED_BLOCKS = 40;

export interface ChangedBlock {
  /** The lines the edit left, in the text after the write. `to` is `from - 1` when it only removed lines. */
  from: number;
  to: number;
  /** Those lines with one line of context each side, numbered. */
  text: string;
}

export interface EditOutcome {
  content: string;
  changed: ChangedBlock[];
  total_lines: number;
  /** How many places changed (a `replace_all` counts each). */
  replaced: number;
}

interface Span {
  start: number;
  end: number;
  text: string;
  /** Which edit it came from, for messages. */
  ix: number;
}

/** True when `content_edit` (in either word) is the list form or names a line range: the edits this file adds. */
export function isLineEdit(raw: unknown): boolean {
  if (Array.isArray(raw)) return true;
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  return "from" in o || "to" in o || "text" in o || "replace_all" in o;
}

/** Does any edit address the text by line number? Those need the reader's `if_updated_at`: `force` can't vouch for a line number. */
export function usesLineNumbers(raw: unknown): boolean {
  const list = Array.isArray(raw) ? raw : [raw];
  return list.some((e) => e && typeof e === "object" && ("from" in (e as object) || "to" in (e as object)));
}

/**
 * Apply `edits` (one edit or a list) to `content`. Each is `{old_text, new_text, replace_all?}` or `{from, to?, text}`.
 * Every edit is found in `content` as given; overlapping edits are refused; nothing is applied unless all can be.
 * `where` names the parameter in messages (`content_edit`; the record door rewrites it).
 */
export function applyEdits(content: string, edits: unknown, where = "content_edit"): EditOutcome {
  const list = Array.isArray(edits) ? edits : [edits];
  const at = (i: number) => (Array.isArray(edits) ? `${where}[${i}]` : where);
  if (list.length === 0 || list.length > MAX_EDITS) {
    throw refuse(`\`${where}\` takes 1 to ${MAX_EDITS} edits.`, { error_type: "invalid_content_edit", field: where, hint: "pass [{old_text, new_text}] or [{from, to, text}]" });
  }
  // Line starts, for line ranges and for reporting.
  const starts: number[] = [0];
  for (let i = content.indexOf("\n"); i >= 0; i = content.indexOf("\n", i + 1)) starts.push(i + 1);
  if (starts[starts.length - 1] === content.length && content.length > 0) starts.pop();
  const total = content.length === 0 ? 0 : starts.length;
  const spans: Span[] = [];
  list.forEach((raw, ix) => {
    const e = raw as Record<string, unknown> | null;
    const byText = !!e && typeof e === "object" && ("old_text" in e || "new_text" in e);
    const byLine = !!e && typeof e === "object" && ("from" in e || "to" in e || "text" in e);
    if (!e || typeof e !== "object" || byText === byLine) {
      throw refuse(`\`${at(ix)}\` takes {old_text, new_text, replace_all?} or a line range {from, to, text}.`, {
        error_type: "invalid_content_edit",
        field: at(ix),
        hint: "pass {old_text, new_text} or {from, to, text}, not a mix",
      });
    }
    if (byText) {
      if (typeof e.old_text !== "string" || typeof e.new_text !== "string" || e.old_text.length === 0) {
        throw refuse(`\`${at(ix)}\` requires { old_text: string, new_text: string } (old_text not empty).`, {
          error_type: "invalid_content_edit",
          field: at(ix),
          hint: "pass { old_text: string, new_text: string }",
        });
      }
      const first = content.indexOf(e.old_text);
      if (first < 0) {
        throw refuse(`${at(ix)}: \`old_text\` not found. It must match the text exactly (spaces, line breaks); line numbers from a read are not part of it. Re-read and retry.`, {
          error_type: "content_edit_not_found",
          field: `${at(ix)}.old_text`,
          hint: "re-read the lines and retry with text copied exactly",
        });
      }
      // The same test 0.8 refused on: any second occurrence, overlapping or not.
      const second = content.indexOf(e.old_text, first + 1);
      if (second >= 0 && e.replace_all !== true) {
        throw refuse(`${at(ix)}: \`old_text\` matches more than once (lines ${lineOf(starts, first)} and ${lineOf(starts, second)}). Add surrounding text so it matches once, pass replace_all: true to change every one, or edit by line: {from, to, text}.`, {
          error_type: "content_edit_ambiguous",
          field: `${at(ix)}.old_text`,
          hint: "add surrounding context to old_text so it matches exactly once, or pass replace_all: true",
        });
      }
      const found: number[] = [];
      for (let i = first; i >= 0; i = content.indexOf(e.old_text, i + e.old_text.length)) found.push(i);
      for (const i of found) spans.push({ start: i, end: i + e.old_text.length, text: e.new_text, ix });
      return;
    }
    const from = positiveInt(e.from);
    const to = e.to === undefined || e.to === null ? from : positiveInt(e.to);
    if (from === null || to === null || to < from || typeof e.text !== "string") {
      throw refuse(`\`${at(ix)}\` takes {from, to, text}: the lines from..to (numbered from 1) become \`text\`; text "" removes them.`, {
        error_type: "invalid_content_edit",
        field: at(ix),
        hint: "pass {from: 12, to: 14, text: \"the new lines\"}",
      });
    }
    if (to > total) {
      throw refuse(`${at(ix)}: lines ${from}-${to} are past the end (${total} lines). Read the lines again; use append to add at the end.`, {
        error_type: "content_edit_not_found",
        field: `${at(ix)}.to`,
        hint: `the text has ${total} lines`,
      });
    }
    const start = starts[from - 1]!;
    const end = to < total ? starts[to]! : content.length;
    // The range holds whole lines, line breaks included: the new text ends its last line itself, unless it is empty.
    const keepsBreak = end > start && content[end - 1] === "\n";
    const text = e.text === "" ? "" : e.text.endsWith("\n") || !keepsBreak ? e.text : `${e.text}\n`;
    spans.push({ start, end, text, ix });
  });
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  for (let i = 1; i < spans.length; i++) {
    if (spans[i]!.start < spans[i - 1]!.end) {
      const a = spans[i - 1]!;
      const b = spans[i]!;
      throw refuse(`${at(a.ix)} and ${at(b.ix)} change the same text (around line ${lineOf(starts, b.start)}). Each edit is found in the text as it was before this call; merge the two.`, {
        error_type: "content_edit_overlap",
        field: at(b.ix),
        hint: "merge the overlapping edits into one",
      });
    }
  }
  let out = "";
  let cursor = 0;
  const marks: { start: number; end: number }[] = [];
  for (const s of spans) {
    out += content.slice(cursor, s.start);
    marks.push({ start: out.length, end: out.length + s.text.length });
    out += s.text;
    cursor = s.end;
  }
  out += content.slice(cursor);
  return { content: out, changed: changedBlocks(out, marks), total_lines: countLines(out), replaced: spans.length };
}

function lineOf(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid]! <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo + 1;
}

/** The lines each written span left in `content`, numbered, with a line of context; neighbours merge. */
export function changedBlocks(content: string, marks: { start: number; end: number }[]): ChangedBlock[] {
  const starts: number[] = [0];
  for (let i = content.indexOf("\n"); i >= 0; i = content.indexOf("\n", i + 1)) starts.push(i + 1);
  if (starts[starts.length - 1] === content.length && content.length > 0) starts.pop();
  const all = splitLines(content);
  const ranges: { from: number; to: number }[] = [];
  for (const m of marks) {
    const from = Math.min(lineOf(starts, m.start), Math.max(all.length, 1));
    // An empty span (text removed) sits before `from`; a span ending on a line break ends on the line before it.
    const lastChar = m.end > m.start ? m.end - 1 : m.start;
    const to = m.end > m.start ? lineOf(starts, content[lastChar] === "\n" && lastChar > m.start ? lastChar - 1 : lastChar) : from - 1;
    const prev = ranges[ranges.length - 1];
    if (prev && from <= Math.max(prev.to, prev.from) + 2) prev.to = Math.max(prev.to, to);
    else ranges.push({ from, to });
  }
  const blocks = ranges.slice(0, MAX_CHANGED_BLOCKS).map(({ from, to }) => {
    const a = Math.max(1, from - 1);
    const b = Math.min(all.length, Math.max(to, from - 1) + 1);
    let text: string;
    if (b - a + 1 > MAX_CHANGED_BLOCK) {
      const head = numbered(all.slice(a - 1, a + 3), a);
      const tail = numbered(all.slice(b - 3, b), b - 2);
      text = `${head}\n… (${b - a + 1 - 7} more lines)\n${tail}`;
    } else text = numbered(all.slice(a - 1, b), a);
    return { from, to, text };
  });
  return blocks;
}

/** The lines an append or prepend added, for the reply. */
export function addedBlocks(content: string, prepend: string | undefined, append: string | undefined): ChangedBlock[] {
  const marks: { start: number; end: number }[] = [];
  if (prepend) marks.push({ start: 0, end: prepend.length });
  if (append) marks.push({ start: content.length - append.length, end: content.length });
  return changedBlocks(content, marks);
}
