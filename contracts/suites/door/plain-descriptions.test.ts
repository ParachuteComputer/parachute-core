// A tool's description says what the tool does, as documentation; it gives the AI no orders (T-476, 12-04).
//
// Why: in five ChatGPT web runs (2026-12-04) ChatGPT labelled two sentences of our tool descriptions a "Suspicious
// Instruction" on 8 of 28 Allow cards, in every run: "Give the person any `link`." and "If no existing type fits what
// the record is, name a new type for it rather than using the nearest one." ("prescribing behavior beyond ordinary
// tool documentation"). A person who sees that on the card that asks them to allow a write has reason to say no. Both
// are now facts. This file keeps the next sentence of that kind out: every tool and parameter description a connection
// lists, at each level, is read for orders aimed at the model (do this for the person, always, never, you must).
// What a skill or a docs page says is not checked here: a skill is instructions the person chose to keep.
//
// Written red first: before the rewrite, create-record and update-record each failed on "Give the person", and
// create-record on "name a new type".
import { describe, expect, test } from "bun:test";
import { door, mcp } from "./_door.ts";

const is09 = door().release.startsWith("0.9");

/** Sentences a prompt-injection filter reads as an order to the model rather than documentation. */
const ORDERS: [string, RegExp][] = [
  ["tells the AI what to do for the person", /\b(give|tell|show|send|ask|remind|offer|let) (the|your) (person|user|owner|human)\b/i],
  ["a standing rule (always, never, don't, must)", /(?:^|[.!?:;]\s+|\n\s*-?\s*)(always|never|do not|don't|make sure|be sure|remember|important)\b/i],
  ["addresses the model's duty", /\b(you|the ai|the assistant|the model) (must|should|need to|have to)\b/i],
  // the gap may hold `code` with a dot in it (`.tsx`)
  ["an order after a condition", /\b(if|when|unless) (?:[^.`]|`[^`]*`){1,120}, (name|use|give|tell|ask|make|create|call|choose|pick)\b/i],
  // T-476 (12-04): live ChatGPT flagged `Every parameter: vault-info {help: "create-record"}.` as a "Suspicious
  // Instruction" ("directive-like vault-info/help instruction" / "framing its parameter help as authoritative metadata").
  // `vault-info` documents its own `help` parameter; no tool description tells the model to call another tool for help.
  ["points to another tool for parameter help", /\bvault-info\s*\{\s*help\s*:|every parameter\s*:\s*vault-info|\bcall\s+[`"]?[a-z0-9-]+[`"]?\s+for\s+(?:parameter\s+)?help\b/i],
];

/** Every description in a tool: its own and each parameter's, nested ones too. */
function texts(tool: { name: string; description?: string; inputSchema?: unknown }): [string, string][] {
  const out: [string, string][] = [];
  if (typeof tool.description === "string") out.push([tool.name, tool.description]);
  const walk = (s: any, at: string) => {
    if (!s || typeof s !== "object") return;
    if (typeof s.description === "string" && at) out.push([`${tool.name}${at}`, s.description]);
    for (const [k, v] of Object.entries(s.properties ?? {})) walk(v, `${at}.${k}`);
    if (s.items) walk(s.items, `${at}[]`);
    for (const alt of [...(s.oneOf ?? []), ...(s.anyOf ?? []), ...(s.allOf ?? [])]) walk(alt, at);
    for (const [k, v] of Object.entries({ ...(s.patternProperties ?? {}), ...(s.$defs ?? {}), ...(s.definitions ?? {}) })) walk(v, `${at}.${k}`);
    if (s.additionalProperties && typeof s.additionalProperties === "object") walk(s.additionalProperties, `${at}.*`);
  };
  walk(tool.inputSchema, "");
  return out;
}

describe.skipIf(!is09)("tool descriptions are documentation, not orders", () => {
  test("no tool or parameter description a connection lists, at any level, gives the AI an order", async () => {
    const found: string[] = [];
    let seen = 0;
    for (const level of ["read", "write", "admin"] as const) {
      const c = await mcp(level);
      try {
        for (const tool of await c.tools()) {
          for (const [where, text] of texts(tool)) {
            seen++;
            for (const [why, re] of ORDERS) {
              const m = re.exec(text);
              if (m) found.push(`${level} ${where}: ${why}: "…${text.slice(Math.max(0, m.index - 30), m.index + 60)}…"`);
            }
          }
        }
      } finally {
        await c.close();
      }
    }
    expect(seen).toBeGreaterThan(20); // it read the lists
    expect(found).toEqual([]);
  });

  // The wording kept the old sentence's pull toward a new type: in evals/shape (results/gpt-facts.md) it filed as many
  // facts in fields as the order did (81%); "`types` takes a new type name when no existing type fits." filed 71%.
  test("create-record says a record no type fits gets a new type, as a fact", async () => {
    const c = await mcp("write");
    try {
      const d = (await c.tools()).find((t) => t.name === "create-record")?.description ?? "";
      expect(d).toMatch(/A record no existing type fits gets a new type in `types`, not the nearest one\./);
      expect(d).not.toMatch(/name a new type/);
    } finally {
      await c.close();
    }
  });

  test("the lint catches the sentences ChatGPT flagged, and passes their rewrites", () => {
    const flagged = (t: string) => ORDERS.some(([, re]) => re.test(t));
    expect(flagged("Create a record. Give the person any `link`.")).toBe(true);
    expect(flagged("Create a record. If no existing type fits what the record is, name a new type for it rather than using the nearest one.")).toBe(true);
    expect(flagged("Read records. Always pass a limit.")).toBe(true);
    expect(flagged("When no type fits, name a new type.")).toBe(true);
    expect(flagged("If the path ends `.tsx`, use extension tsx.")).toBe(true);
    expect(flagged('Create a record. Every parameter: vault-info {help: "create-record"}.')).toBe(true);
    expect(flagged('More filters: vault-info { help: "query-records" }.')).toBe(true);
    expect(flagged("Call vault-info for help with parameters.")).toBe(true);
    expect(flagged("The reply's `link` opens it in the person's Parachute app.")).toBe(false);
    expect(flagged("A record no existing type fits gets a new type in `types`, not the nearest one.")).toBe(false);
    expect(flagged("If `path` is taken, `if_exists` decides: error (default), ignore, update or replace.")).toBe(false);
    expect(flagged('The vault\'s description, types and their fields. `help: "<tool>"` returns a tool\'s full reference.')).toBe(false);
  });
});
