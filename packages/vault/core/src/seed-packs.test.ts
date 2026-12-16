/**
 * Content + registry pins for the named seed packs (core/src/seed-packs.ts).
 *
 * Pure content tests — no DB. The applier's behavior (idempotence, seeding,
 * tag/metadata write-through) is exercised store-level in
 * src/onboarding-seed.test.ts and CLI-level in src/add-pack.test.ts.
 *
 * The load-bearing pins:
 *   - the `welcome` pack's tags must CONTAIN notes-ui's NOTES_REQUIRED_SCHEMA
 *     byte-for-byte — the Notes PWA's connect-time audit compares `description`
 *     verbatim, and its schema banner only clears when the capture tag genuinely
 *     carries the semantics Notes declares. (Containment, not equality: the
 *     welcome pack now also ships the #guide tag.)
 *   - `#guide` is the vault's skill-file tag (no schema — guides are AI-first
 *     and human-readable markdown, so no per-guide audience field). Every seeded
 *     guide note is tagged `#guide`.
 *   - the five-guide welcome ring links into a connected web with no dangling
 *     wikilinks across the default seed.
 */

import { describe, test, expect } from "bun:test";
import {
  ALL_NOTES_VIEW_PATH,
  applySeedPack,
  ARCHIVE_VIEW_PATH,
  ARCHIVED_TAG,
  CAPTURE_ANYTHING_PATH,
  CONNECT_AI_PATH,
  currentStarterDescription,
  DEFAULT_VAULT_DESCRIPTION,
  IMPORTED_VAULT_DESCRIPTION,
  YOURS_TO_KEEP_PATH,
  GETTING_STARTED_CONTENT,
  GETTING_STARTED_PACK,
  GETTING_STARTED_PATH,
  getSeedPack,
  GUIDE_TAG,
  listSeedPacks,
  NOTES_REQUIRED_TAGS,
  PINNED_TAG,
  PINNED_VIEW_PATH,
  RECENT_VIEW_PATH,
  SEED_PACK_NAMES,
  STARTER_ONTOLOGY_PACK,
  SURFACE_STARTER_CONTENT,
  SURFACE_STARTER_PACK,
  SURFACE_STARTER_PATH,
  TAGS_GRAPH_PATH,
  VIEW_TAG,
  VIEWS_PATH_PREFIX,
  WELCOME_PATH,
  welcomePack,
  YOURS_TO_KEEP_PATH,
  type SeedPack,
  type SeedPackNote,
} from "./seed-packs.ts";
import * as onboardingShim from "./onboarding.ts";

/**
 * LITERAL copy of `NOTES_REQUIRED_SCHEMA.tags` from
 * parachute-surface/packages/notes-ui/src/lib/vault/schema.ts — deliberately
 * NOT imported (different repo; and the whole point is an independent copy
 * that breaks this test when either side drifts). If this test fails, change
 * notes-ui and the pack in lockstep, never one side alone.
 */
const NOTES_UI_REQUIRED_SCHEMA_TAGS = [
  {
    name: "capture",
    description: "Notes captured directly by the user (text or voice).",
  },
];

/**
 * Extract every REAL `[[wikilink]]` target from note content — mirroring the
 * store's parser (core/src/wikilinks.ts), which ignores wikilinks inside
 * fenced/inline code. So an illustrative `[[wikilinks]]` in a code span (as in
 * the Getting Started guide) is not counted — it never becomes a link.
 */
function wikilinkTargets(content: string): string[] {
  const stripped = content
    .replace(/```[\s\S]*?```/g, (m) => " ".repeat(m.length)) // fenced code
    .replace(/`[^`]*`/g, (m) => " ".repeat(m.length)); // inline code
  return [...stripped.matchAll(/\[\[([^\]]+)\]\]/g)].map((m) => m[1]!);
}

/** A note in a pack, by path (fails loudly if absent). */
function noteAt(pack: SeedPack, path: string): SeedPackNote {
  const note = pack.notes.find((n) => n.path === path);
  if (!note) throw new Error(`no note at path ${path}`);
  return note;
}

describe("guide tag — the vault's skill-file tag", () => {
  test("GUIDE_TAG is the skill-file tag with no per-guide audience schema", () => {
    expect(GUIDE_TAG.name).toBe("guide");
    expect(GUIDE_TAG.description).toContain("skill file");
    // written_for was dropped (2026-07-06): guides are AI-first + human-readable
    // markdown, so a per-guide audience field earns nothing. No schema on the tag.
    expect(GUIDE_TAG.fields).toBeUndefined();
  });

});

describe("welcome pack — notes-ui schema parity (containment)", () => {
  test("welcome tags CONTAIN notes-ui's NOTES_REQUIRED_SCHEMA byte-for-byte", () => {
    // The independent copy still matches, and the welcome pack still ships it.
    expect(NOTES_REQUIRED_TAGS).toEqual(NOTES_UI_REQUIRED_SCHEMA_TAGS);
    for (const req of NOTES_UI_REQUIRED_SCHEMA_TAGS) {
      const found = welcomePack().tags.find((t) => t.name === req.name);
      expect(found).toBeDefined();
      // Field-level byte pins (toEqual ignores key order; these don't).
      expect(found!.name).toBe(req.name);
      expect(found!.description).toBe(req.description);
      expect(found!.parent_names).toBeUndefined();
    }
  });

  test("welcome tags = capture + guide (the guide tag rides along)", () => {
    expect(welcomePack().tags.map((t) => t.name)).toEqual([
      "capture",
      "guide",
    ]);
    expect(welcomePack().tags).toContain(GUIDE_TAG);
  });

  test("exactly ONE capture tag — no subtype tags, no parent_names (2026-07-03)", () => {
    // Entry method is metadata.source (text|voice), not taxonomy. The old
    // capture/text + capture/voice subtypes must not creep back into the seed
    // (existing vaults carrying them stay valid — tags are user data).
    expect(NOTES_REQUIRED_TAGS).toHaveLength(1);
    expect(NOTES_REQUIRED_TAGS[0]!.name).toBe("capture");
    expect(NOTES_REQUIRED_TAGS[0]!.parent_names).toBeUndefined();
  });
});

describe("welcome pack — the five-guide ring", () => {
  test("five guides at the ratified paths, in order", () => {
    const pack = welcomePack();
    expect(pack.name).toBe("welcome");
    expect(pack.notes.map((n) => n.path)).toEqual([
      WELCOME_PATH,
      CAPTURE_ANYTHING_PATH,
      TAGS_GRAPH_PATH,
      CONNECT_AI_PATH,
      YOURS_TO_KEEP_PATH,
    ]);
  });

  test("the link web: welcome → all four; 2→3→4→5→1; connect → the docs", () => {
    const pack = welcomePack();

    // Welcome wikilinks to all four siblings.
    const welcomeLinks = wikilinkTargets(noteAt(pack, WELCOME_PATH).content);
    for (const target of [
      CAPTURE_ANYTHING_PATH,
      TAGS_GRAPH_PATH,
      CONNECT_AI_PATH,
      YOURS_TO_KEEP_PATH,
    ]) {
      expect(welcomeLinks).toContain(target);
    }

    // The chain forward: 2→3, 3→4, 4→5, 5→1.
    expect(wikilinkTargets(noteAt(pack, CAPTURE_ANYTHING_PATH).content)).toContain(
      TAGS_GRAPH_PATH,
    );
    expect(wikilinkTargets(noteAt(pack, TAGS_GRAPH_PATH).content)).toContain(
      CONNECT_AI_PATH,
    );
    expect(wikilinkTargets(noteAt(pack, CONNECT_AI_PATH).content)).toContain(
      YOURS_TO_KEEP_PATH,
    );
    expect(wikilinkTargets(noteAt(pack, YOURS_TO_KEEP_PATH).content)).toContain(
      WELCOME_PATH,
    );

    // T-476: each pack is opt-in on its own, so Connect your AI points at the
    // live docs, not at the Getting Started note of another pack.
    expect(wikilinkTargets(noteAt(pack, CONNECT_AI_PATH).content)).not.toContain(
      GETTING_STARTED_PATH,
    );
    expect(noteAt(pack, CONNECT_AI_PATH).content).toContain("https://parachute.computer/docs/");
  });

  test("NO dangling wikilinks across welcome + getting-started added together", () => {
    // Every [[target]] across their notes resolves to a note one of them writes.
    const seededPaths = new Set<string>([
      ...welcomePack().notes.map((n) => n.path),
      ...GETTING_STARTED_PACK.notes.map((n) => n.path),
    ]);
    for (const pack of [welcomePack(), GETTING_STARTED_PACK]) {
      for (const note of pack.notes) {
        for (const target of wikilinkTargets(note.content)) {
          expect(seededPaths.has(target)).toBe(true);
        }
      }
    }
  });

  test("the welcome pack added on its own leaves no dangling wikilink (T-476: every pack is opt-in)", () => {
    const own = new Set(welcomePack().notes.map((n) => n.path));
    for (const note of welcomePack().notes) {
      for (const target of wikilinkTargets(note.content)) expect(own.has(target)).toBe(true);
    }
  });

  test("every welcome guide is tagged #guide", () => {
    for (const note of welcomePack().notes) {
      expect(note.tags).toContain("guide");
    }
  });

  test("no seeded note is pinned (pinning is a user action, not seeded)", () => {
    // The vestigial #pinned seed was dropped 2026-07-07 — it did nothing visible
    // on a fresh vault. Pinning still works when a user pins a note in the app.
    const pinned = welcomePack().notes.filter((n) => n.tags?.includes("pinned"));
    expect(pinned).toEqual([]);
    expect(noteAt(welcomePack(), WELCOME_PATH).tags).toEqual(["guide"]);
  });

  test("content anchors: the ratified copy is present (guards body drift)", () => {
    const pack = welcomePack();
    expect(noteAt(pack, WELCOME_PATH).content).toContain("This vault is yours.");
    expect(noteAt(pack, WELCOME_PATH).content).toContain("tagged #guide");
    expect(noteAt(pack, CAPTURE_ANYTHING_PATH).content).toContain(
      "The one habit that makes a vault work",
    );
    expect(noteAt(pack, TAGS_GRAPH_PATH).content).toContain(
      "Notes and links come first. Tags come later",
    );
    expect(noteAt(pack, YOURS_TO_KEEP_PATH).content).toContain(
      "the moral center of the",
    );
    // Yours to keep carries the self-host export command (backtick-wrapped).
    expect(noteAt(pack, YOURS_TO_KEEP_PATH).content).toContain(
      "`parachute-vault export <dir>`",
    );
  });

  test("consoleOrigin renders both modes on the Connect-your-AI note", () => {
    const origin = "https://cloud.parachute.computer";

    // With origin: the console sentence names it, no `undefined`, no `at .`.
    const withOrigin = noteAt(welcomePack({ consoleOrigin: origin }), CONNECT_AI_PATH);
    expect(withOrigin.content).toContain(
      `Copy the address from Connect in your Parachute app at ${origin}.`,
    );
    expect(withOrigin.content).not.toContain("undefined");

    // Without origin: the line stays generic — no baked loopback, no `at .`.
    const generic = noteAt(welcomePack(), CONNECT_AI_PATH);
    expect(generic.content).toContain(
      "Copy the address from Connect in your Parachute app.",
    );
    expect(generic.content).not.toContain("undefined");
    expect(generic.content).not.toContain("at .");
    expect(generic.content).not.toContain(origin);
  });
});

describe("getting-started pack", () => {
  test("carries the AI-facing guide note, tagged #guide", () => {
    expect(GETTING_STARTED_PACK.name).toBe("getting-started");
    // Declares the guide tag (self-sufficient — converges with the welcome pack).
    expect(GETTING_STARTED_PACK.tags).toEqual([GUIDE_TAG]);
    expect(GETTING_STARTED_PACK.notes).toEqual([
      {
        path: GETTING_STARTED_PATH,
        tags: ["guide"],
        content: GETTING_STARTED_CONTENT,
      },
    ]);
  });

  test("the Getting Started body is byte-unchanged", () => {
    // The AI-facing doctrine copy is not touched by the ring rewrite.
    expect(noteAt(GETTING_STARTED_PACK, GETTING_STARTED_PATH).content).toBe(
      GETTING_STARTED_CONTENT,
    );
    expect(GETTING_STARTED_CONTENT.startsWith("# Getting Started\n")).toBe(true);
  });

  test("no third way to build a screen: one question, never the words (T-476 picks)", () => {
    // Surface Starter is out of the default seed (ratified 2026-07-02), and since T-476 the default guide no longer
    // offers it: a screen lives in the Parachute app or in the chat, and the AI asks where when it isn't clear.
    expect(GETTING_STARTED_CONTENT).not.toContain("[[Surface Starter]]");
    expect(GETTING_STARTED_CONTENT).not.toMatch(/surface/i);
    expect(GETTING_STARTED_CONTENT).toContain("pages-and-applets");
    expect(GETTING_STARTED_CONTENT).toContain("Should this live here in our chat, or in your Parachute app?");
  });

  test("Getting Started is onboarding-first + carries no dead CLI guidance (2026-07-06 rewrite)", () => {
    // Two-part structure: onboarding conversation leads, mechanics reference follows.
    expect(GETTING_STARTED_CONTENT).toContain("## Part 1 — Onboarding the person");
    expect(GETTING_STARTED_CONTENT).toContain("## Part 2 — Vault mechanics");
    // Points the person at the five human guides by name (all resolve to seeds).
    for (const g of [WELCOME_PATH, CAPTURE_ANYTHING_PATH, TAGS_GRAPH_PATH, CONNECT_AI_PATH, YOURS_TO_KEEP_PATH]) {
      expect(GETTING_STARTED_CONTENT).toContain("[[" + g + "]]");
    }
    // The old live bug: it told cloud AIs to run a CLI that doesn't exist there.
    expect(GETTING_STARTED_CONTENT).not.toContain("parachute-vault import");
    // Data-in leads with the import UI + MCP bridge, not the terminal.
    expect(GETTING_STARTED_CONTENT).toContain("Import a vault");
    expect(GETTING_STARTED_CONTENT).toContain("over MCP");
  });

  test("Getting Started carries the journaling / agent-memory / search conventions (vault#555)", () => {
    expect(GETTING_STARTED_CONTENT).toContain("## A few shapes worth reusing");
    // Journaling: indexed entry_date + mood enum.
    expect(GETTING_STARTED_CONTENT).toContain("entry_date");
    expect(GETTING_STARTED_CONTENT).toContain("mood");
    // Agent-memory pattern: thread + messages + the if_exists:"ignore" crash-replay recipe.
    expect(GETTING_STARTED_CONTENT).toContain("`thread` record");
    expect(GETTING_STARTED_CONTENT).toContain("`message` records");
    expect(GETTING_STARTED_CONTENT).toContain('if_exists: "ignore"');
    // Search one-liner: literal by default, search_mode:"advanced" for FTS syntax.
    expect(GETTING_STARTED_CONTENT).toContain("literal by default");
    expect(GETTING_STARTED_CONTENT).toContain('search_mode: "advanced"');
  });

  test("Getting Started teaches the tools this server has: manage-types, the record tools, write may make a type (T-476)", () => {
    // The audit's walk 4: a cold AI read "update-tag" here, and the server answered "Unknown tool".
    // the old names appear once, in the line for a server that lists only those (Parachute Cloud, until its door has 0.9's)
    const older = GETTING_STARTED_CONTENT.slice(GETTING_STARTED_CONTENT.indexOf("a server that lists only the older ones"));
    const rest = GETTING_STARTED_CONTENT.replace(older.slice(0, older.indexOf("\n\n")), "");
    for (const gone of ["update-tag", "delete-tag", "rename-tag", "merge-tags", "prune-schema", "query-notes", "create-note", "update-note", "list-tags", "find-path", "manage-token"]) {
      expect({ gone, found: rest.includes(gone) }).toEqual({ gone, found: false });
    }
    expect(GETTING_STARTED_CONTENT).toContain("manage-types {");
    expect(GETTING_STARTED_CONTENT).toContain("**make new types**");
    expect(GETTING_STARTED_CONTENT).toContain("A type when it is one of several of a kind");
  });

  test("default vault-description constants orient + point at live docs + point to app / admin update-vault", () => {
    for (const d of [DEFAULT_VAULT_DESCRIPTION, IMPORTED_VAULT_DESCRIPTION]) {
      expect(d.length).toBeGreaterThan(100);
      expect(d).toContain("https://parachute.computer/docs/");
      expect(d).toContain("`docs`");
      expect(d).toContain("`update-vault`");
      expect(d).toContain("Parachute app");
      expect(d).not.toContain("vault-info { description:");
      expect(d).not.toContain('read the "Getting Started" note');
      expect(d).not.toContain("starter guides");
    }
    expect(DEFAULT_VAULT_DESCRIPTION).toContain("brand-new");
    expect(IMPORTED_VAULT_DESCRIPTION).toContain("imported");
  });

  test("an earlier release's starter text is served in today's wording; an edited one is the person's own (T-573)", () => {
    // 0.9.1-pre.1's two, word for word: both said to set the description with vault-info, which is now refused.
    const oldNew =
      'This is a brand-new personal vault — empty so far; the person it belongs to is probably new to Parachute. For how Parachute works, use the `docs` tool or read https://parachute.computer/docs/. Short version: start with a conversation, not a filing system; learn how they want to use this and where their notes live today; do one small real thing first. When the vault has real structure, replace this description (vault-info { description: "..." }; write access may replace this starter text, admin any later one) with a current picture of what lives here and how to work it — so every future session, yours or another AI\'s, starts oriented.';
    const oldImported =
      "This vault was imported — it arrived with its own notes, tags, and history. Orient before you write: vault-info { include_stats: true }, list-tags, read a sample, and read \"Getting Started\" if present. Your first job is to learn the shape that's already here and reflect it back to the person — not to propose new structure cold. When you understand it, replace this description (vault-info { description: \"...\" }) with a current picture.";
    expect(currentStarterDescription(oldNew)).toBe(DEFAULT_VAULT_DESCRIPTION);
    expect(currentStarterDescription(`  ${oldImported}\n`)).toBe(IMPORTED_VAULT_DESCRIPTION);
    expect(currentStarterDescription(DEFAULT_VAULT_DESCRIPTION)).toBe(DEFAULT_VAULT_DESCRIPTION);
    const edited = `${oldNew} Also: my reading list lives under Books/.`;
    expect(currentStarterDescription(edited)).toBe(edited);
    expect(currentStarterDescription("A reading list and a garden.")).toBe("A reading list and a garden.");
  });
});

describe("surface-starter pack", () => {
  test("carries the surface guide, tagged #guide (opt-in, not default)", () => {
    expect(SURFACE_STARTER_PACK.name).toBe("surface-starter");
    expect(SURFACE_STARTER_PACK.tags).toEqual([GUIDE_TAG]);
    expect(SURFACE_STARTER_PACK.notes).toEqual([
      {
        path: SURFACE_STARTER_PATH,
        tags: ["guide"],
        content: SURFACE_STARTER_CONTENT,
      },
    ]);
    expect(SURFACE_STARTER_PACK.description).toContain("not seeded by default");
  });

  test("links back to Getting Started (default-seeded, so the wikilink resolves)", () => {
    expect(SURFACE_STARTER_CONTENT).toContain("[[Getting Started]]");
  });
});

describe("starter-ontology pack", () => {
  test("exactly four tags, in constitution order: view, archived, pinned, capture", () => {
    expect(STARTER_ONTOLOGY_PACK.name).toBe("starter-ontology");
    expect(STARTER_ONTOLOGY_PACK.tags.map((t) => t.name)).toEqual([
      "view",
      "archived",
      "pinned",
      "capture",
    ]);
  });

  test("opt-in, not seeded by default", () => {
    expect(STARTER_ONTOLOGY_PACK.description).toContain("Opt-in — not seeded by default.");
  });

  test("view is the one meta tag — carries the kind/query/lane_by/date_field schema", () => {
    expect(VIEW_TAG.name).toBe("view");
    expect(VIEW_TAG.description).toContain("meta tag");
    expect(VIEW_TAG.fields).toBeDefined();
    expect(Object.keys(VIEW_TAG.fields!)).toEqual([
      "kind",
      "query",
      "lane_by",
      "date_field",
    ]);

    const kind = VIEW_TAG.fields!.kind!;
    expect(kind.type).toBe("string");
    expect(kind.enum).toEqual(["list", "board", "calendar", "gallery"]);
    expect(kind.default).toBe("list");

    const query = VIEW_TAG.fields!.query!;
    expect(query.type).toBe("string");

    // lane_by / date_field are optional (no default — absent stays absent).
    expect(VIEW_TAG.fields!.lane_by!.default).toBeUndefined();
    expect(VIEW_TAG.fields!.date_field!.default).toBeUndefined();
  });

  test("archived + pinned are plain tags — no schema", () => {
    expect(ARCHIVED_TAG.name).toBe("archived");
    expect(ARCHIVED_TAG.fields).toBeUndefined();
    expect(ARCHIVED_TAG.description).toContain("out of the flow of the present");

    expect(PINNED_TAG.name).toBe("pinned");
    expect(PINNED_TAG.fields).toBeUndefined();
    expect(PINNED_TAG.description).toContain("partition");
  });

  test("capture is reused verbatim from NOTES_REQUIRED_TAGS — byte-equal, no drift risk", () => {
    const capture = STARTER_ONTOLOGY_PACK.tags.find((t) => t.name === "capture");
    expect(capture).toBe(NOTES_REQUIRED_TAGS[0]); // SAME object reference, not just equal content
    expect(capture!.description).toBe(NOTES_REQUIRED_TAGS[0]!.description);
  });

  test("four seed #view notes mirroring the app's default pages", () => {
    expect(STARTER_ONTOLOGY_PACK.notes.map((n) => n.path)).toEqual([
      ALL_NOTES_VIEW_PATH,
      RECENT_VIEW_PATH,
      PINNED_VIEW_PATH,
      ARCHIVE_VIEW_PATH,
    ]);
    for (const note of STARTER_ONTOLOGY_PACK.notes) {
      expect(note.path.startsWith(VIEWS_PATH_PREFIX)).toBe(true);
      expect(note.tags).toEqual(["view"]);
      expect(note.metadata?.kind).toBe("list");
      expect(typeof note.metadata?.query).toBe("string");
      // Every seeded query must itself be valid JSON — a downstream reader
      // parses it as query-notes params.
      expect(() => JSON.parse(note.metadata!.query as string)).not.toThrow();
    }
  });

  test("All notes / Recent exclude archived explicitly (authoring-time default, not magic)", () => {
    for (const path of [ALL_NOTES_VIEW_PATH, RECENT_VIEW_PATH]) {
      const note = noteAt(STARTER_ONTOLOGY_PACK, path);
      const query = JSON.parse(note.metadata!.query as string);
      expect(query.exclude_tags).toEqual(["archived"]);
    }
  });

  test("Recent orders by updated_at desc", () => {
    const query = JSON.parse(noteAt(STARTER_ONTOLOGY_PACK, RECENT_VIEW_PATH).metadata!.query as string);
    expect(query.order_by).toBe("updated_at");
    expect(query.sort).toBe("desc");
  });

  test("Pinned queries tag:pinned; Archive queries tag:archived (the deliberate exception to exclude_tags)", () => {
    const pinnedQuery = JSON.parse(noteAt(STARTER_ONTOLOGY_PACK, PINNED_VIEW_PATH).metadata!.query as string);
    expect(pinnedQuery.tag).toBe("pinned");

    const archiveQuery = JSON.parse(noteAt(STARTER_ONTOLOGY_PACK, ARCHIVE_VIEW_PATH).metadata!.query as string);
    expect(archiveQuery.tag).toBe("archived");
    expect(archiveQuery.exclude_tags).toBeUndefined();
  });

  test("no dangling wikilinks within the pack", () => {
    const seededPaths = new Set(STARTER_ONTOLOGY_PACK.notes.map((n) => n.path));
    for (const note of STARTER_ONTOLOGY_PACK.notes) {
      for (const target of wikilinkTargets(note.content)) {
        expect(seededPaths.has(target)).toBe(true);
      }
    }
  });
});

describe("pack registry", () => {
  test("lists exactly the four packs, in order", () => {
    expect([...SEED_PACK_NAMES]).toEqual([
      "welcome",
      "getting-started",
      "surface-starter",
      "starter-ontology",
    ]);
    expect(listSeedPacks().map((p) => p.name)).toEqual([...SEED_PACK_NAMES]);
    for (const p of listSeedPacks()) {
      expect(p.description.length).toBeGreaterThan(0);
    }
  });

  test("getSeedPack resolves each name and returns null for unknown", () => {
    for (const name of SEED_PACK_NAMES) {
      expect(getSeedPack(name)?.name).toBe(name);
    }
    expect(getSeedPack("nope")).toBeNull();
    expect(getSeedPack("")).toBeNull();
  });

  test("applySeedPack is exported for both runtimes", () => {
    expect(typeof applySeedPack).toBe("function");
  });
});

describe("onboarding.ts back-compat shim", () => {
  test("re-exports the canonical paths + contents from seed-packs", () => {
    expect(onboardingShim.GETTING_STARTED_PATH).toBe(GETTING_STARTED_PATH);
    expect(onboardingShim.GETTING_STARTED_CONTENT).toBe(GETTING_STARTED_CONTENT);
    expect(onboardingShim.SURFACE_STARTER_PATH).toBe(SURFACE_STARTER_PATH);
    expect(onboardingShim.SURFACE_STARTER_CONTENT).toBe(SURFACE_STARTER_CONTENT);
  });
});
