/**
 * Deterministic faithfulness guard for speech-to-text transcript cleanup.
 *
 * The raw ASR transcript is sacred: an optional LLM cleanup pass may ONLY fix
 * punctuation, capitalization, paragraphing, and remove pure hesitation
 * fillers (`um`, `uh`, `er`, `erm`, `ah`, `hmm`, `mm`, etc.). It may NEVER
 * add, substitute, reorder, or drop content words.
 *
 * This module is pure TypeScript with zero Node, Bun, or Cloudflare runtime
 * dependencies so both the box vault and Parachute Cloud (`workerd`) import it
 * directly.
 */

export type FaithfulnessRejectionReason =
  | "empty_output"
  | "word_added"
  | "word_dropped"
  | "word_altered"
  | "word_reordered"
  | "formatting_artifact";

export interface FaithfulnessResult {
  /** True iff `cleaned` preserves every non-filler word of `raw` in exact order. */
  ok: boolean;
  /** Machine-readable rejection code when `ok` is false. */
  reason?: FaithfulnessRejectionReason;
  /** Human-readable explanation when `ok` is false. */
  detail?: string;
  /** Hesitation fillers present in `raw` that `cleaned` legitimately dropped. */
  removedFillers?: string[];
}

/**
 * Pure spoken-hesitation fillers that cleanup is allowed to remove (never add).
 *
 * Deliberately excludes words that are also content words, so the guard never accepts a lost word: `mm`
 * (millimetres), `er` (German "he"), `like`, `so`, `well`, `right`, `actually`, `just`, `you know`.
 */
export const ALLOWED_FILLER_WORDS: ReadonlySet<string> = new Set([
  "um",
  "umm",
  "ummm",
  "uh",
  "uhh",
  "uhhh",
  "uhm",
  "uhmm",
  "erm",
  "errm",
  "ah",
  "ahh",
  "ahhh",
  "hmm",
  "hmmm",
  "mmm",
]);

/**
 * Words that are real words both with and without an apostrophe (`were` / `we're`, `its` / `it's`). Adding or
 * removing the apostrophe in one of these changes what was said, so the guard compares them exactly; elsewhere
 * (`dont` → `don't`) an apostrophe is punctuation.
 */
export const APOSTROPHE_AMBIGUOUS_WORDS: ReadonlySet<string> = new Set([
  "were", "well", "its", "ill", "hell", "shell", "shed", "wed", "id", "lets",
]);

/**
 * Characters that turn plain text into markdown structure in a note body: a `[[link]]` becomes a graph link, `#word`
 * a tag, `*`/`_` emphasis, `>` a quote, `|` a table. Cleanup may not add any the raw transcript didn't have.
 */
const MARKDOWN_CHARS = "[]#*_|<>`~{}\\";
const LIST_MARKER = /^[ \t]*(?:[-+]|\d+[.)])[ \t]/gm;

/** A `---` / `===` line (a rule, or a setext heading of the line above) and a 4-space indent (a code block). */
const RULE_LINE = /^[ \t]*(?:-{3,}|={3,})[ \t]*$/gm;
const CODE_INDENT = /^(?: {4}|\t)[ \t]*\S/gm;

function introducedMarkdown(raw: string, cleaned: string): string | null {
  for (const ch of MARKDOWN_CHARS) {
    if (cleaned.split(ch).length > raw.split(ch).length) return ch;
  }
  const more = (re: RegExp) => (cleaned.match(re)?.length ?? 0) > (raw.match(re)?.length ?? 0);
  if (more(LIST_MARKER)) return "list marker";
  if (more(RULE_LINE)) return "rule or heading line";
  if (more(CODE_INDENT)) return "indented code";
  return null;
}

/**
 * Numbers with what changes their meaning: a sign, a currency symbol, `%`, and inner `.`/`,`/`:` (`-5`, `$1,500`,
 * `20%`, `3.5`, `10:30`). Word tokens see only the digits, so these are compared whole and in order.
 */
const NUMBER = /[$€£¥]?(?:(?<![\p{L}\p{N}])[-−+])?[$€£¥]?\p{N}+(?:[.,:]\p{N}+)*%?/gu;

function numbers(text: string): string[] {
  return (text.normalize("NFKC").match(NUMBER) ?? []).map((n) => n.replace("−", "-"));
}

/** Tokens with apostrophes kept (curly folded to straight), aligned one-to-one with `tokenizeForFaithfulness`. */
function exactTokens(text: string): string[] {
  return (
    text
      .normalize("NFKC")
      .toLowerCase()
      .replace(/([\p{L}\p{N}])’(?=[\p{L}\p{N}])/gu, "$1'")
      .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu) ?? []
  );
}

/**
 * Normalize text into a deterministic sequence of lowercase word tokens for
 * word-level faithfulness comparison:
 *
 * - Unicode NFKC normalization + lowercase.
 * - Internal apostrophes (`don't` / `don’t`) are folded out so adding or
 *   restoring contraction/possessive apostrophes (`dont` → `don't`) counts as
 *   punctuation-only.
 * - Punctuation, whitespace, and hyphens separate words (`well-known` ↔ `well known`).
 * - CJK ideographs/kana tokenize per character so inserting CJK punctuation
 *   does not change token boundaries.
 */
export function tokenizeForFaithfulness(text: string): string[] {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/([\p{L}\p{N}])['’](?=[\p{L}\p{N}])/gu, "$1");
  const matches = normalized.match(
    /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+/gu,
  );
  return matches ?? [];
}

/**
 * Verify that `cleaned` is faithful to `raw`.
 *
 * Every token in `cleaned` must match a token in `raw` in the exact same
 * order, and any token in `raw` omitted from `cleaned` must belong to
 * `ALLOWED_FILLER_WORDS`. Non-empty raw transcripts can never be cleaned down
 * to an empty string, and cleanup may not wrap output in markdown code fences.
 */
export function checkTranscriptFaithfulness(raw: string, cleaned: string): FaithfulnessResult {
  const rawTrimmed = raw.trim();
  const cleanedTrimmed = cleaned.trim();

  if (rawTrimmed.length === 0) {
    if (cleanedTrimmed.length === 0) return { ok: true, removedFillers: [] };
    return {
      ok: false,
      reason: "word_added",
      detail: "cleanup produced text for an empty raw transcript",
    };
  }

  if (cleanedTrimmed.length === 0) {
    return {
      ok: false,
      reason: "empty_output",
      detail: "cleanup returned an empty transcript",
    };
  }

  // Reject markdown the raw transcript didn't have (code fences, links, tags, emphasis, lists, quotes).
  if (cleanedTrimmed.includes("```") && !rawTrimmed.includes("```")) {
    return {
      ok: false,
      reason: "formatting_artifact",
      detail: "cleanup introduced markdown code fences",
    };
  }
  const markdown = introducedMarkdown(rawTrimmed, cleanedTrimmed);
  if (markdown) {
    return {
      ok: false,
      reason: "formatting_artifact",
      detail: `cleanup introduced markdown (${markdown})`,
    };
  }

  const rawNumbers = numbers(rawTrimmed);
  const cleanedNumbers = numbers(cleanedTrimmed);
  if (rawNumbers.join("\u0000") !== cleanedNumbers.join("\u0000")) {
    const k = rawNumbers.findIndex((n, idx) => n !== cleanedNumbers[idx]);
    const at = k === -1 ? rawNumbers.length : k;
    return {
      ok: false,
      reason: "word_altered",
      detail: `cleanup changed a number ("${rawNumbers[at] ?? ""}" → "${cleanedNumbers[at] ?? ""}")`,
    };
  }

  const rawTokens = tokenizeForFaithfulness(rawTrimmed);
  const cleanedTokens = tokenizeForFaithfulness(cleanedTrimmed);

  if (rawTokens.length > 0 && cleanedTokens.length === 0) {
    return {
      ok: false,
      reason: "empty_output",
      detail: "cleanup removed all words from the transcript",
    };
  }

  const rawExact = exactTokens(rawTrimmed);
  const rawCtx = rawContext(rawTrimmed);
  const cleanedExact = exactTokens(cleanedTrimmed);

  const removedFillers: string[] = [];
  let i = 0;
  let j = 0;

  while (i < rawTokens.length && j < cleanedTokens.length) {
    const r = rawTokens[i]!;
    const c = cleanedTokens[j]!;
    if (r === c) {
      if (APOSTROPHE_AMBIGUOUS_WORDS.has(r) && rawExact[i] !== cleanedExact[j]) {
        return {
          ok: false,
          reason: "word_altered",
          detail: `cleanup altered word "${rawExact[i]}" to "${cleanedExact[j]}"`,
        };
      }
      i++;
      j++;
      continue;
    }
    if (droppableFiller(rawTokens, i, rawCtx)) {
      removedFillers.push(r);
      i++;
      continue;
    }
    return classifyMismatch(rawTokens, cleanedTokens, i, j);
  }

  // Consume any trailing fillers in raw.
  while (i < rawTokens.length && droppableFiller(rawTokens, i, rawCtx)) {
    removedFillers.push(rawTokens[i]!);
    i++;
  }

  if (j < cleanedTokens.length) {
    return {
      ok: false,
      reason: "word_added",
      detail: `cleanup added trailing word "${cleanedTokens[j]}"`,
    };
  }

  if (i < rawTokens.length) {
    return {
      ok: false,
      reason: "word_dropped",
      detail: `cleanup dropped trailing word "${rawTokens[i]}"`,
    };
  }

  return { ok: true, removedFillers };
}

/**
 * Fillers that are also words in another language (German `um`: "Um halb fünf"). Cleanup may drop one only where
 * punctuation or the text's end follows it (`Um, so…`, `…and um.`), even at the start of the text.
 */
const SET_OFF_ONLY: ReadonlySet<string> = new Set(["um"]);

/** Where each raw token sits, and whether punctuation, a hyphen or the text's edge borders it. */
interface RawToken {
  /** The nearest non-space character on each side ("" at the text's edge). */
  before: string;
  after: string;
  /** Whether a hyphen touches it with no space between. */
  hyphened: boolean;
}

function rawContext(text: string): RawToken[] {
  const s = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/([\p{L}\p{N}])’(?=[\p{L}\p{N}])/gu, "$1'")
    .replace(/[\u2010\u2011]/g, "-");
  const re = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]|[\p{L}\p{N}]+(?:'[\p{L}\p{N}]+)*/gu;
  const out: RawToken[] = [];
  for (const m of s.matchAll(re)) {
    const start = m.index!;
    const end = start + m[0].length;
    out.push({
      before: s.slice(0, start).replace(/[ \t]+$/, "").slice(-1),
      after: s.slice(end).replace(/^[ \t]+/, "").slice(0, 1),
      // A hyphen joining it to another word (`uh-huh`), not a trailing stutter (`uh- we`).
      // One hyphen between it and a word (`uh-huh`); `--` is a dash, and a trailing `uh-` a stutter.
      hyphened: /[\p{L}\p{N}]-$/u.test(s.slice(Math.max(0, start - 2), start)) || /^-[\p{L}\p{N}]/u.test(s.slice(end, end + 2)),
    });
  }
  return out;
}

/**
 * A filler may go unless dropping it would change what is said: next to a number in the same sentence (`um 5 Uhr`,
 * `5 uh`, a unit), half of a hyphened word (`uh-huh`, `uh-oh`), or a word in another language that punctuation
 * doesn't close off after it (German `um die Ecke`; `um,` or a final `um` may go).
 */
function droppableFiller(tokens: string[], i: number, ctx: RawToken[]): boolean {
  const t = tokens[i]!;
  if (!ALLOWED_FILLER_WORDS.has(t)) return false;
  const c = ctx[i];
  if (!c) return false;
  const isNumber = (x: string | undefined) => x !== undefined && /^\p{N}/u.test(x);
  const sentenceEnd = (ch: string) => /[.!?…]/u.test(ch);
  if (isNumber(tokens[i - 1]) && !sentenceEnd(c.before)) return false;
  if (isNumber(tokens[i + 1]) && !sentenceEnd(c.after)) return false;
  if (c.hyphened) return false;
  if (SET_OFF_ONLY.has(t)) return c.after === "" || c.after === "\n" || /\p{P}/u.test(c.after);
  return true;
}

function classifyMismatch(
  rawTokens: string[],
  cleanedTokens: string[],
  i: number,
  j: number,
): FaithfulnessResult {
  const r = rawTokens[i]!;
  const c = cleanedTokens[j]!;

  if (sameMultiset(rawTokens.slice(i), cleanedTokens.slice(j))) {
    return {
      ok: false,
      reason: "word_reordered",
      detail: `cleanup reordered words near "${r}" / "${c}"`,
    };
  }

  // If `r` appears later in `cleanedTokens`, one or more words starting with `c` were inserted.
  if (cleanedTokens.indexOf(r, j + 1) !== -1) {
    return {
      ok: false,
      reason: "word_added",
      detail: `cleanup added word "${c}" before "${r}"`,
    };
  }

  // If `c` appears later in `rawTokens`, one or more non-filler words starting with `r` were dropped.
  if (rawTokens.indexOf(c, i + 1) !== -1) {
    return {
      ok: false,
      reason: "word_dropped",
      detail: `cleanup dropped word "${r}" before "${c}"`,
    };
  }

  return {
    ok: false,
    reason: "word_altered",
    detail: `cleanup altered word "${r}" to "${c}"`,
  };
}

function sameMultiset(rawSlice: string[], cleanedSlice: string[]): boolean {
  // Check exact multiset equality of remaining tokens (accounting for fillers
  // legitimately dropped from raw, never added into cleaned).
  const rawCounts = new Map<string, number>();
  for (const t of rawSlice) {
    rawCounts.set(t, (rawCounts.get(t) ?? 0) + 1);
  }
  for (const t of cleanedSlice) {
    const prev = rawCounts.get(t);
    if (!prev) return false;
    if (prev === 1) rawCounts.delete(t);
    else rawCounts.set(t, prev - 1);
  }
  // Any leftover tokens in raw must be allowed fillers.
  for (const t of rawCounts.keys()) {
    if (!ALLOWED_FILLER_WORDS.has(t)) return false;
  }
  return true;
}
