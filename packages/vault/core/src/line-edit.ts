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
 * last line (a 3-line file is 3 lines, as an editor counts). A text kept with "\r\n" is shown without the "\r", and a
 * line edit gives its new lines the ending the replaced ones had.
 *
 * Every edit of one call is located in the text as it was BEFORE the call (line numbers are the ones just read, and
 * `old_text` is looked for in the stored text, never in another edit's result). Edits that touch the same text are
 * refused. So the order of the list doesn't matter and a half-applied list can't happen. (One exception to order:
 * two edits that add lines before the same line land in list order.)
 *
 * Pure: no imports, so the manifest's import graph and the cloud runtime can use it.
 */

// ---------------------------------------------------------------------------
// Body revision (core #200): short SHA-256 of the stored body
// ---------------------------------------------------------------------------
// Every body write — including machine writes with skipUpdatedAt (transcripts,
// triggers, Cloud's patchNoteBody) — changes the body text and therefore its
// revision, without touching `updatedAt` (which keeps its meaning for people).
// Pure-JS SHA-256 keeps this module import-free (manifest / workerd safe) and
// matches `history.ts`'s `hashContent(text).slice(0, 16)`.

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const UTF8_ENC = new TextEncoder();

/** Short revision of a record's body: first 16 hex chars (64 bits) of SHA-256(UTF-8(content)). */
export function bodyRevision(content: string): string {
  const src = UTF8_ENC.encode(content);
  const len = src.length;
  const paddedLen = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(paddedLen);
  buf.set(src);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  const hiBits = Math.floor(len / 0x20000000);
  const loBits = (len << 3) >>> 0;
  view.setUint32(paddedLen - 8, hiBits, false);
  view.setUint32(paddedLen - 4, loBits, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let off = 0; off < paddedLen; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4, false);
    for (let i = 16; i < 64; i++) {
      const w15 = w[i - 15]!;
      const w2 = w[i - 2]!;
      const s0 = ((w15 >>> 7) | (w15 << 25)) ^ ((w15 >>> 18) | (w15 << 14)) ^ (w15 >>> 3);
      const s1 = ((w2 >>> 17) | (w2 << 15)) ^ ((w2 >>> 19) | (w2 << 13)) ^ (w2 >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const t1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return h0.toString(16).padStart(8, "0") + h1.toString(16).padStart(8, "0");
}

/** `if_body_rev` must be a non-empty string (a body_rev from a lines/find read or edit reply). */
export function isValidIfBodyRev(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export const IF_BODY_REV_HINT = "pass the body_rev from a lines/find read or edit reply";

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

/** A line longer than this is cut in `changed` and `found` (never in a `lines` read): one long line is a whole body. */
export const MAX_SHOWN_LINE = 400;

const shown = (line: string, clip: boolean): string => {
  const l = line.endsWith("\r") ? line.slice(0, -1) : line;
  if (!clip || l.length <= MAX_SHOWN_LINE) return l;
  // never through a surrogate pair: half an emoji is not valid text
  const code = l.charCodeAt(MAX_SHOWN_LINE - 1);
  const cut = code >= 0xd800 && code <= 0xdbff ? MAX_SHOWN_LINE - 1 : MAX_SHOWN_LINE;
  return `${l.slice(0, cut)} … (${l.length - cut} more characters)`;
};
const numbered = (lines: string[], first: number, clip = false): string => lines.map((l, i) => `${first + i}\t${shown(l, clip)}`).join("\n");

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
  // The object sent as a JSON string (small models do this) is the object it spells.
  if (typeof raw === "string" && /^\s*[{[]/.test(raw)) {
    try {
      raw = JSON.parse(raw);
    } catch {}
  }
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
  // `{offset, limit}` (a file tool's words) or `{}` must not read as "every line": name the keys instead.
  const keys = typeof raw === "object" && !Array.isArray(raw) ? Object.keys(raw as object) : ["from"];
  const strange = keys.length === 0 || keys.some((k) => k !== "from" && k !== "to");
  const f = from === undefined || from === null ? 1 : positiveInt(from);
  const t = to === undefined || to === null ? undefined : positiveInt(to);
  if (strange || f === null || t === null || (t !== undefined && t < f)) {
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
  /** Set when nothing matched: how `find` reads its text. */
  hint?: string;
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
    if (start) blocks.push(numbered(all.slice(start - 1, end), start, true));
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
  return {
    count: hits.length,
    lines: listed,
    total: all.length,
    text: blocks.join("\n--\n"),
    ...(hits.length > listed.length ? { more: true as const } : {}),
    ...(hits.length === 0 ? { hint: "find looks for plain text inside one line, any letter case: no patterns, no line breaks" } : {}),
  };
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
  /** Set when more places changed than `changed` shows. */
  changed_more?: true;
  /** How many lines the text grew (+) or shrank (-) by; absent when its line count is the same. */
  lines_shifted?: number;
}

interface Span {
  start: number;
  end: number;
  text: string;
  /** Which edit it came from, for messages. */
  ix: number;
}

/**
 * A text kept with "\r\n" is shown without the "\r". So when `old_text` has line breaks, isn't in the text as given,
 * and is there with "\r\n" breaks, that is what was meant: both texts are returned with the text's own line ending.
 * Otherwise they come back as they were.
 */
export function asKept(content: string, old_text: string, new_text: string): { old_text: string; new_text: string } {
  if (content.indexOf(old_text) < 0 && content.includes("\r\n") && old_text.includes("\n")) {
    const kept = old_text.replace(/\r?\n/g, "\r\n");
    if (content.includes(kept)) return { old_text: kept, new_text: new_text.replace(/\r?\n/g, "\r\n") };
  }
  return { old_text, new_text };
}

/** True when `content_edit` (in either word) is the list form or names a line range: the edits this file adds. */
export function isLineEdit(raw: unknown): boolean {
  if (Array.isArray(raw)) return true;
  if (!raw || typeof raw !== "object") return false;
  const o = raw as Record<string, unknown>;
  return "from" in o || "to" in o || "text" in o || "replace_all" in o;
}

/** Does any edit address the text by line number? Those need the reader's `if_body_rev`: `force` and `if_updated_at` alone can't vouch for a line number. */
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
    let e = raw as Record<string, unknown> | null;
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
      e = { ...e, ...asKept(content, e.old_text, e.new_text) };
      const oldText = e.old_text as string;
      const first = content.indexOf(oldText);
      if (first < 0) {
        const inList = list.length > 1 ? " Each edit is found in the text as it was before this call, not after the other edits: fold an edit of another edit's result into that one." : "";
        throw refuse(`${at(ix)}: \`old_text\` not found. It must match the text exactly (spaces, line breaks); line numbers from a read are not part of it.${inList} Re-read and retry.`, {
          error_type: "content_edit_not_found",
          field: `${at(ix)}.old_text`,
          hint: "re-read the lines and retry with text copied exactly",
        });
      }
      // The same test 0.8 refused on: any second occurrence, overlapping or not.
      const second = content.indexOf(oldText, first + 1);
      if (second >= 0 && e.replace_all !== true) {
        throw refuse(`${at(ix)}: \`old_text\` matches more than once (lines ${lineOf(starts, first)} and ${lineOf(starts, second)}). Add surrounding text so it matches once, pass replace_all: true to change every one, or edit by line: {from, to, text}.`, {
          error_type: "content_edit_ambiguous",
          field: `${at(ix)}.old_text`,
          hint: "add surrounding context to old_text so it matches exactly once, or pass replace_all: true",
        });
      }
      const found: number[] = [];
      for (let i = first; i >= 0; i = content.indexOf(oldText, i + oldText.length)) found.push(i);
      for (const i of found) spans.push({ start: i, end: i + oldText.length, text: e.new_text as string, ix });
      return;
    }
    const from = positiveInt(e.from);
    // `to: from - 1` replaces no line: the text goes in before line `from` (from: last + 1 adds at the end).
    const to = e.to === undefined || e.to === null ? from : e.to === 0 && from === 1 ? 0 : positiveInt(e.to);
    if (from === null || to === null || to < from - 1 || typeof e.text !== "string" || (to === from - 1 && e.text === "")) {
      throw refuse(`\`${at(ix)}\` takes {from, to, text}: the lines from..to (numbered from 1) become \`text\`; text "" removes them; to: from - 1 adds \`text\` before line from.`, {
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
    if (from > total + 1) {
      throw refuse(`${at(ix)}: line ${from} is past the end (${total} lines). Read the lines again; use append to add at the end.`, {
        error_type: "content_edit_not_found",
        field: `${at(ix)}.from`,
        hint: `the text has ${total} lines`,
      });
    }
    const start = from <= total ? starts[from - 1]! : content.length;
    const end = to < total ? starts[to]! : content.length;
    // The range holds whole lines, line breaks included, so the new text ends its last line itself, with the ending
    // the text uses there ("\r\n" stays "\r\n"). Added lines (to = from - 1) end theirs too; after a last line that
    // has no line break, they start with one.
    const crlf = content.includes("\r\n");
    const eol = crlf ? "\r\n" : "\n";
    const body = crlf ? e.text.replace(/\r?\n/g, "\r\n") : e.text;
    const insert = to === from - 1;
    const keepsBreak = insert ? start < content.length || content.endsWith("\n") || content === "" : end > start && content[end - 1] === "\n";
    let text = body === "" ? "" : body.endsWith("\n") || !keepsBreak ? body : `${body}${eol}`;
    if (insert && start === content.length && content !== "" && !content.endsWith("\n")) text = `${eol}${text}`;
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
  const { blocks, more } = changedBlocksOf(out, marks);
  // Line numbers read before this call are stale below the first change once the count moves: the reply says so.
  const shift = countLines(out) - total;
  return { content: out, changed: blocks, total_lines: countLines(out), replaced: spans.length, ...(more ? { changed_more: true as const } : {}), ...(shift !== 0 ? { lines_shifted: shift } : {}) };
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
  return changedBlocksOf(content, marks).blocks;
}

function changedBlocksOf(content: string, marks: { start: number; end: number }[]): { blocks: ChangedBlock[]; more: boolean } {
  const starts: number[] = [0];
  for (let i = content.indexOf("\n"); i >= 0; i = content.indexOf("\n", i + 1)) starts.push(i + 1);
  if (starts[starts.length - 1] === content.length && content.length > 0) starts.pop();
  const all = splitLines(content);
  const ranges: { from: number; to: number }[] = [];
  for (const m of marks) {
    // A span at the very end, after a line break, is on the line past the last (lines were removed there).
    const atEnd = m.start === content.length && content.length > 0 && (content.endsWith("\n") || m.end === m.start);
    // Lines added after a last line that had no line break start with one: they begin on the next line.
    const lead = m.end > m.start + 1 && content[m.start] === "\n" ? 1 : m.end > m.start + 2 && content.startsWith("\r\n", m.start) ? 2 : 0;
    const from = atEnd && content.endsWith("\n") ? all.length + 1 : Math.min(lineOf(starts, m.start + lead), Math.max(all.length, 1));
    // An empty span where a line starts is whole lines removed: nothing is left, so `to` is the line before `from`.
    // An empty span inside a line (words removed) leaves that line. A span ending on a line break ends on the line
    // before it.
    const lastChar = m.end > m.start ? m.end - 1 : m.start;
    const wholeLinesGone = m.end === m.start && (m.start === content.length ? content.endsWith("\n") || content === "" : starts[from - 1] === m.start);
    const to = m.end > m.start ? lineOf(starts, content[lastChar] === "\n" && lastChar > m.start ? lastChar - 1 : lastChar) : wholeLinesGone ? from - 1 : from;
    const prev = ranges[ranges.length - 1];
    if (prev && from <= Math.max(prev.to, prev.from) + 2) prev.to = Math.max(prev.to, to);
    else ranges.push({ from, to });
  }
  const blocks = ranges.slice(0, MAX_CHANGED_BLOCKS).map(({ from, to }) => {
    const a = Math.max(1, from - 1);
    const b = Math.min(all.length, Math.max(to, from - 1) + 1);
    let text: string;
    if (b - a + 1 > MAX_CHANGED_BLOCK) {
      const head = numbered(all.slice(a - 1, a + 3), a, true);
      const tail = numbered(all.slice(b - 3, b), b - 2, true);
      text = `${head}\n… (${b - a + 1 - 7} more lines)\n${tail}`;
    } else text = numbered(all.slice(a - 1, b), a, true);
    return { from, to, text };
  });
  return { blocks, more: ranges.length > blocks.length };
}

/** The lines an append or prepend added, for the reply. */
export function addedBlocks(content: string, prepend: string | undefined, append: string | undefined): ChangedBlock[] {
  const marks: { start: number; end: number }[] = [];
  // A prepend goes in after a frontmatter block (notes.ts: after the first "\n---\n" of a text that opens with
  // "---\n"), else at the top. The same rule here, checked against what is there.
  if (prepend) {
    const fence = content.startsWith("---\n") ? content.indexOf("\n---\n") : -1;
    const at = fence >= 0 && content.startsWith(prepend, fence + 5) ? fence + 5 : content.startsWith(prepend) ? 0 : -1;
    if (at >= 0) marks.push({ start: at, end: at + prepend.length });
  }
  if (append) marks.push({ start: content.length - append.length, end: content.length });
  return changedBlocks(content, marks);
}
