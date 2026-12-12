import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  checkTranscriptFaithfulness,
  tokenizeForFaithfulness,
} from "./faithfulness.ts";

describe("checkTranscriptFaithfulness", () => {
  test("allows punctuation, capitalization, paragraph breaks, and contraction apostrophes", () => {
    const raw = "hello world i dont know why we waited so long theyre shipping it today";
    const cleaned = "Hello, world! I don't know why we waited so long.\n\nThey're shipping it today.";
    const res = checkTranscriptFaithfulness(raw, cleaned);
    expect(res.ok).toBe(true);
    expect(res.removedFillers).toEqual([]);
  });

  test("allows dropping pure hesitation fillers while keeping every content word", () => {
    const raw = "um, i think uh we should erm deploy the release ah tomorrow hmm";
    const cleaned = "I think we should deploy the release tomorrow.";
    const res = checkTranscriptFaithfulness(raw, cleaned);
    expect(res.ok).toBe(true);
    expect(res.removedFillers).toEqual(["um", "uh", "erm", "ah", "hmm"]);
  });

  test("allows keeping fillers if cleanup leaves them in place", () => {
    const raw = "um hello uh world";
    const cleaned = "Um, hello, uh, world.";
    expect(checkTranscriptFaithfulness(raw, cleaned).ok).toBe(true);
  });

  test("allows hyphenation and curly-quote punctuation changes", () => {
    const raw = "thats a well known fact we couldnt ignore";
    const cleaned = "That’s a well-known fact we couldn’t ignore.";
    expect(checkTranscriptFaithfulness(raw, cleaned).ok).toBe(true);
  });

  test("allows CJK punctuation insertion without breaking character preservation", () => {
    const raw = "你好世界今天天气很好";
    const cleaned = "你好，世界！今天天气很好。";
    expect(checkTranscriptFaithfulness(raw, cleaned).ok).toBe(true);
  });

  test("rejects adding a content word (including LLM preamble or commentary)", () => {
    const added = checkTranscriptFaithfulness(
      "ship the release tomorrow",
      "Ship the new release tomorrow.",
    );
    expect(added.ok).toBe(false);
    expect(added.reason).toBe("word_added");

    const preamble = checkTranscriptFaithfulness(
      "ship the release tomorrow",
      "Cleaned transcript: Ship the release tomorrow.",
    );
    expect(preamble.ok).toBe(false);
    expect(preamble.reason).toBe("word_added");

    const trailing = checkTranscriptFaithfulness(
      "ship the release tomorrow",
      "Ship the release tomorrow please.",
    );
    expect(trailing.ok).toBe(false);
    expect(trailing.reason).toBe("word_added");
  });

  test("rejects adding even a filler word that was not in raw", () => {
    const res = checkTranscriptFaithfulness("hello world", "Um, hello world.");
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("word_added");
  });

  test("rejects substituting/altering any content word", () => {
    const res = checkTranscriptFaithfulness(
      "deploy the patch on Tuesday",
      "Release the patch on Tuesday.",
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("word_altered");

    const properNoun = checkTranscriptFaithfulness(
      "meet Ellen at 3",
      "Meet Allen at 3.",
    );
    expect(properNoun.ok).toBe(false);
    expect(properNoun.reason).toBe("word_altered");
  });

  test("rejects dropping any content word — including ambiguous discourse words like 'like' or 'just'", () => {
    const dropped = checkTranscriptFaithfulness(
      "do not ship the broken build",
      "Do ship the broken build.",
    );
    expect(dropped.ok).toBe(false);
    expect(dropped.reason).toBe("word_dropped");

    const droppedTrailing = checkTranscriptFaithfulness(
      "ship the build today",
      "Ship the build.",
    );
    expect(droppedTrailing.ok).toBe(false);
    expect(droppedTrailing.reason).toBe("word_dropped");

    const droppedLike = checkTranscriptFaithfulness(
      "I like apples and just want one",
      "I apples and want one.",
    );
    expect(droppedLike.ok).toBe(false);
    expect(droppedLike.reason).toBe("word_dropped");
  });

  test("rejects reordering content words", () => {
    const res = checkTranscriptFaithfulness(
      "call alice after bob",
      "Call Bob after Alice.",
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("word_reordered");
  });

  test("rejects empty cleanup output for non-empty raw transcript (even filler-only raw)", () => {
    expect(checkTranscriptFaithfulness("hello world", "").ok).toBe(false);
    expect(checkTranscriptFaithfulness("hello world", "   ").reason).toBe("empty_output");
    expect(checkTranscriptFaithfulness("um uh", "").ok).toBe(false);
    expect(checkTranscriptFaithfulness("um uh", "...").reason).toBe("empty_output");
  });

  test("rejects markdown code fences added around the transcript", () => {
    const res = checkTranscriptFaithfulness(
      "hello world",
      "```\nHello world.\n```",
    );
    expect(res.ok).toBe(false);
    expect(res.reason).toBe("formatting_artifact");
  });

  test("rejects an apostrophe that turns one real word into another (were → we're, its → it's)", () => {
    const r = checkTranscriptFaithfulness("well were going its fine", "We'll, we're going, it's fine.");
    expect(r.ok).toBe(false);
    expect(r.reason).toBe("word_altered");
    // Restoring an apostrophe where the bare form isn't a word stays allowed.
    expect(checkTranscriptFaithfulness("i dont know were late", "I don't know, were late.").ok).toBe(true);
    // An apostrophe the raw already had passes through; one it lacked on `its` doesn't.
    expect(checkTranscriptFaithfulness("its fine we're here", "It's fine. We're here.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("it's fine we're here", "It's fine. We're here.").ok).toBe(true);
  });

  test("rejects markdown the raw transcript didn't have: links, tags, headings, emphasis, lists", () => {
    const raw = "call alice about the project then buy milk";
    for (const cleaned of [
      "Call [[Alice]] about the project, then buy milk.",
      "Call Alice about the #project, then buy milk.",
      "# Call Alice about the project, then buy milk.",
      "Call *Alice* about the project, then buy milk.",
      "Call Alice about the project.\n- Then buy milk.",
      "> Call Alice about the project, then buy milk.",
    ]) {
      const r = checkTranscriptFaithfulness(raw, cleaned);
      expect(r.ok, cleaned).toBe(false);
      expect(r.reason, cleaned).toBe("formatting_artifact");
    }
    // Plain sentence punctuation and an em dash stay allowed.
    expect(checkTranscriptFaithfulness(raw, "Call Alice about the project — then buy milk.").ok).toBe(true);
  });

  test("rejects a changed sign, currency, percent or separator in a number, and keeps punctuation after one", () => {
    const raw = "it was -5 degrees and costs $1,500 a 20% cut at 10:30 or 3.5 hours";
    for (const cleaned of [
      "It was 5 degrees and costs $1,500, a 20% cut at 10:30 or 3.5 hours.",
      "It was -5 degrees and costs 1,500, a 20% cut at 10:30 or 3.5 hours.",
      "It was -5 degrees and costs $1.500, a 20% cut at 10:30 or 3.5 hours.",
      "It was -5 degrees and costs $1,500, a 20 cut at 10:30 or 3.5 hours.",
      "It was -5 degrees and costs $1,500, a 20% cut at 10.30 or 3,5 hours.",
    ]) {
      const r = checkTranscriptFaithfulness(raw, cleaned);
      expect(r.ok, cleaned).toBe(false);
      expect(r.reason, cleaned).toBe("word_altered");
    }
    expect(checkTranscriptFaithfulness(raw, "It was -5 degrees, and costs $1,500: a 20% cut at 10:30, or 3.5 hours.").ok).toBe(true);
    // A hyphenated word is not a minus sign.
    expect(checkTranscriptFaithfulness("a covid-19 test", "A COVID-19 test.").ok).toBe(true);
  });

  test("rejects a rule or setext heading line and an indented code block the raw didn't have", () => {
    const raw = "first point second point";
    for (const cleaned of ["First point.\n---\nSecond point.", "First point.\n===\nSecond point.", "First point.\n\n    Second point."]) {
      const r = checkTranscriptFaithfulness(raw, cleaned);
      expect(r.ok, cleaned).toBe(false);
      expect(r.reason, cleaned).toBe("formatting_artifact");
    }
  });

  test("never drops a filler-looking word next to a number, nor mm or er", () => {
    expect(checkTranscriptFaithfulness("cut it to 5 mm", "Cut it to 5.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("treffen um 5 uhr er kommt", "Treffen 5 Uhr, er kommt.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("treffen um 5 uhr er kommt", "Treffen um 5 Uhr, kommt.").ok).toBe(false);
    // A filler away from numbers still goes.
    expect(checkTranscriptFaithfulness("um, so we meet at 5", "So we meet at 5.").ok).toBe(true);
  });

  test("keeps German um unless set off, and both halves of uh-huh / uh-oh", () => {
    expect(checkTranscriptFaithfulness("wir treffen uns um halb fünf", "Wir treffen uns halb fünf.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("wir gehen um die ecke", "Wir gehen die Ecke.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("i think, um, we should go", "I think we should go.").ok).toBe(true);
    expect(checkTranscriptFaithfulness("uh-huh that works", "Huh, that works.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("uh-oh we missed it", "Oh, we missed it.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("uh-huh that works", "Uh-huh, that works.").ok).toBe(true);
    expect(checkTranscriptFaithfulness("wir gehen los. um die ecke ist es", "Wir gehen los. Die Ecke ist es.").ok).toBe(false);
    // A stutter's trailing hyphen isn't a hyphened word, and a sentence end parts a filler from a number.
    expect(checkTranscriptFaithfulness("so uh- we should go", "So we should go.").ok).toBe(true);
    expect(checkTranscriptFaithfulness("it costs 5. uh anyway lets go", "It costs 5. Anyway lets go.").ok).toBe(true);
    // Even leading the text, um stays unless punctuation follows it ("Um die Ecke…"); a Unicode hyphen joins uh‐huh,
    // while `--` is a dash.
    expect(checkTranscriptFaithfulness("um die ecke ist ein cafe", "Die Ecke ist ein Cafe.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("um, i think we should ship it", "I think we should ship it.").ok).toBe(true);
    expect(checkTranscriptFaithfulness("uh\u2010huh that works", "Huh, that works.").ok).toBe(false);
    expect(checkTranscriptFaithfulness("we should--uh--go", "We should go.").ok).toBe(true);
    // A spaced dash isn't a hyphen.
    expect(checkTranscriptFaithfulness("we should - uh - go", "We should go.").ok).toBe(true);
  });

  test("handles empty raw transcript consistently", () => {
    expect(checkTranscriptFaithfulness("", "").ok).toBe(true);
    expect(checkTranscriptFaithfulness("   ", "").ok).toBe(true);
    expect(checkTranscriptFaithfulness("", "hallucinated").ok).toBe(false);
  });

  test("tokenizeForFaithfulness folds internal apostrophes and splits punctuation", () => {
    expect(tokenizeForFaithfulness("Don't stop, rock'n'roll — well-known!")).toEqual([
      "dont",
      "stop",
      "rocknroll",
      "well",
      "known",
    ]);
  });
});

describe("core/src/transcription/ workerd safety boundary", () => {
  const NODE_BUILTINS = new Set<string>([
    ...builtinModules,
    ...builtinModules.map((m) => (m.startsWith("node:") ? m.slice(5) : `node:${m}`)),
  ]);
  const HOST_GLOBALS = [
    /(?<![.\w$])(?:Buffer|Bun|process|global|__dirname|__filename|setImmediate)(?![\w$])/,
    /(?<![.\w$])require\s*\(/,
    /\bimport\.meta\.(?:dir|dirname|file|filename|path|require|main)\b/,
  ];

  test("every non-test .ts file under core/src/transcription/ has zero Node/Bun built-ins or globals", () => {
    const dir = import.meta.dir;
    const coreSrc = resolve(dir, "..");
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts") && !f.endsWith(".spec.ts"))
      .map((f) => join(dir, f))
      .sort();

    expect(files.length).toBeGreaterThanOrEqual(3);

    const violations: string[] = [];
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const rel = relative(coreSrc, file);
      for (const imp of transpiler.scanImports(source)) {
        const spec = imp.path;
        if (spec === "bun" || spec.startsWith("bun:") || spec.startsWith("node:") || NODE_BUILTINS.has(spec)) {
          violations.push(`${rel}: forbidden runtime import "${spec}"`);
        } else if (!spec.startsWith("./") && !spec.startsWith("../")) {
          violations.push(`${rel}: forbidden package import "${spec}"`);
        } else {
          const target = relative(coreSrc, resolve(dirname(file), spec));
          if (target === "" || target.startsWith("..") || isAbsolute(target)) {
            violations.push(`${rel}: import escapes core/src ("${spec}")`);
          }
        }
      }
      const noComments = source
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "")
        .replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`/g, '""');
      for (const re of HOST_GLOBALS) {
        if (re.test(noComments)) {
          violations.push(`${rel}: forbidden host global matching ${re.source}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });
});
