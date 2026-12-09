// An AI on any door knows where Parachute's docs are, for the version it is talking to, and where a refusal's fix is
// (T-476; Aaron, 11-25: an agent "using parachute to really know effectively how to find the parachute docs … thinking
// about what version number is calling it"). The brief names the `docs` tool and the version; the tool answers a fix
// page and a search; a refusal's `docs` address works as its topic.
//
// These runs have no network (the candidate's sandbox), so the pages come from the copy built into Parachute: the same
// words the site's fix pages start with. A run with the network reads the site instead; the checks hold either way.
import { describe, expect, test } from "bun:test";
import { accountToken, door, fp, mcp, mcpUrl, rest, runId, safeFetch, token } from "./_door.ts";

const is09 = door().release.startsWith("0.9");
const text = (r: any) => (r?.content ?? []).map((b: any) => b.text ?? "").join("");

describe.skipIf(!is09)("docs: where the fix is, for this version", () => {
  test("the brief names the docs tool and the version this door runs", async () => {
    const c = await mcp("read");
    try {
      const brief = c.client.getInstructions() ?? "";
      // the line under the vault's name (core docs-tool.ts docsBriefLine); the docs' host only when not parachute.computer
      const line = brief.split("\n").find((l) => l.includes("`docs {search}`")) ?? "";
      expect(line).toMatch(/^Docs for Parachute \d+\.\d+\.\d+(-[0-9A-Za-z.]+)?( \(\S+ is out\))?(, from \S+)?: `docs \{search\}`, `docs \{topic\}`; a refusal's `docs` is its fix page\.$/);
      expect(brief.split("\n").indexOf(line)).toBeLessThanOrEqual(2);
      fp("docs/brief-line", line.replace(/Parachute [^\s:,]+( \(\S+ is out\))?/, "Parachute <version>"));
    } finally {
      await c.close();
    }
  });

  test("a reader, refused a write, follows the refusal's docs to the page that says who can fix it and how", async () => {
    const c = await mcp("read");
    try {
      const r: any = await c.client.callTool({ name: "create-record", arguments: { path: "docs-contract/x", body: "x" } });
      expect(r.isError).toBe(true);
      const refusal = r.structuredContent;
      expect(refusal.error_type).toBe("unknown_tool");
      expect(refusal.docs).toMatch(/\/fix\/needs-admin\/#a-tool-it-cant-see$/);
      // the address, as given, is a topic the tool takes
      const page: any = await c.client.callTool({ name: "docs", arguments: { topic: refusal.docs } });
      expect(page.isError).toBeFalsy();
      const words = text(page);
      expect(words).toMatch(/admin/i);
      expect(words).toMatch(/read, write|read; write|level/i);
      expect(words).toContain(`(For a person: ${refusal.docs})`);
    } finally {
      await c.close();
    }
  });

  // T-476 (Aaron, 11-28): "the right skill for how we build these things wherever they live". A client that can't read
  // MCP skills (claude.ai speaks MCP 2025-11-25) gets the same three texts here: where a screen should live, and the
  // recipe for each place. Before, the brief's own live-page topic was refused and the applet page was one line.
  test("how to build a screen over the vault is three pages any client can read: where it lives, a live page, an applet", async () => {
    const c = await mcp("read");
    try {
      const read = async (topic: string) => {
        const r: any = await c.client.callTool({ name: "docs", arguments: { topic } });
        expect({ topic, refused: !!r.isError, said: r.isError ? text(r).slice(0, 160) : "" }).toEqual({ topic, refused: false, said: "" });
        return text(r);
      };
      const choose = await read("build/page-or-applet");
      expect(choose).toMatch(/live page/i);
      expect(choose).toMatch(/applet/);
      // the built-in copy names the other two as topics this tool takes
      if (choose.includes("copy built into Parachute")) {
        expect(choose).toContain('docs {topic: "use/claude-artifacts"}');
        expect(choose).toContain('docs {topic: "build/make-an-applet"}');
        expect(choose).toContain("Should this live here in our chat, or in your Parachute app?");
      }
      const page = await read("use/claude-artifacts");
      expect(page).toMatch(/Refresh/);
      expect(page).toMatch(/if_updated_at/);
      const applet = await read("build/make-an-applet");
      expect(applet).toMatch(/"contract": 2/);
      expect(applet).toMatch(/create-record/);
      expect(applet).toMatch(/"parachute\/applet"/);
      expect(applet).toMatch(/Allow/);
    } finally {
      await c.close();
    }
  });

  // T-476 (Aaron, 12-01: "it didnt understand what I meant by applet"): asked to make his task list "an applet",
  // Claude in claude.ai took it to mean a desktop app and made an artifact. A client may never show its model the
  // brief, so the word is in a tool's own words too: what an applet is, and the page that says how to make one. Asked
  // for an applet with the tools and no brief, Sonnet made an artifact in 7 of 10 runs on next, and with these words
  // read the page and wrote the applet record (contracts/evals/applet-word).
  test("the docs tool's own words say what an applet is and name the page that makes one", async () => {
    const c = await mcp("write");
    try {
      const docs = (await c.tools()).find((t) => t.name === "docs");
      expect(docs?.description ?? "").toMatch(/\bapplet\b[^.]*\bParachute app\b[^.]*`build\/make-an-applet`/);
    } finally {
      await c.close();
    }
  });

  test("a search finds the fix page for each of the three walls", async () => {
    const c = await mcp("write");
    try {
      for (const [q, topic] of [["needs admin", "fix/needs-admin"], ["file too large", "fix/file-too-large"], ["tag_not_found", "fix/unknown-type"]] as const) {
        const r: any = await c.client.callTool({ name: "docs", arguments: { search: q } });
        expect({ q, isError: !!r.isError }).toEqual({ q, isError: false });
        expect({ q, found: text(r).includes(`\`${topic}\``) }).toEqual({ q, found: true });
      }
    } finally {
      await c.close();
    }
  });

  test("a type that isn't there: the refusal and the empty list's warning both point at the same page", async () => {
    const c = await mcp("write");
    try {
      const refused = await c.refused("list-types", { name: "docs-contract-no-such-type" });
      expect(refused?.error_type).toBe("tag_not_found");
      expect(refused.docs).toMatch(/\/fix\/unknown-type\/#no-type-by-that-name$/);
      const listed: any = await c.call("query-records", { type: "docs-contract-no-such-type" });
      const warning = (listed.warnings ?? []).find((w: any) => w.code === "unknown_tag");
      expect(warning?.docs).toBe(refused.docs);
    } finally {
      await c.close();
    }
  });

  test("a topic that isn't a page name is refused before anything leaves the server", async () => {
    const bearer = await token("read");
    const c = await mcp("read", { bearer });
    try {
      for (const topic of ["../etc/passwd", "//evil.example/x", "fix/needs-admin?x=1"]) {
        const r = await c.refused("docs", { topic });
        expect({ topic, type: r?.error_type }).toEqual({ topic, type: "invalid_topic" });
      }
    } finally {
      await c.close();
    }
  });

  // T-476 (Aaron, Nov/12-01): new vaults start empty (no starter guides seeded); the AI's start-here pointer and
  // vault-info's `getting_started` point at the live docs at parachute.computer instead of a seeded note.
  test.skipIf(door().release === "0.9")("a fresh vault starts with zero notes and points getting_started and Start here at the live docs", async () => {
    const d = door();
    const freshName = `emp${runId("v")}`.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
    const headers = { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" };
    const made = await safeFetch(`${d.issuer}/account/vaults`, { method: "POST", headers, body: JSON.stringify({ name: freshName }) });
    expect(made.status).toBe(201);
    try {
      const notes = await rest("read", freshName).get("/notes?limit=50");
      expect(notes.status).toBe(200);
      expect(notes.body).toEqual([]);
      const tags = await rest("read", freshName).get("/tags");
      expect(tags.status).toBe(200);
      expect(Array.isArray(tags.body) ? tags.body : tags.body?.tags ?? []).toEqual([]);

      const c = await mcp("write", { url: mcpUrl(freshName), bearer: await token("write", freshName) });
      try {
        const info = await c.call("vault-info", {});
        expect(info.map?.total_notes).toBe(0);
        expect(typeof info.getting_started).toBe("string");
        expect(info.getting_started).toMatch(/^https?:\/\/.+\/docs\/$/);
        if (typeof info.description === "string") {
          expect(info.description).not.toContain('read the "Getting Started" note');
          expect(info.description).not.toContain("starter guides");
        }
        const brief = c.client.getInstructions() ?? "";
        expect(brief).toContain("## Start here");
        expect(brief).toContain(info.getting_started);
        const startHere = brief.split("## Start here")[1]?.split("\n## ")[0] ?? "";
        expect(startHere).not.toMatch(/getting started|query-notes/i);
      } finally {
        await c.close();
      }
    } finally {
      await safeFetch(`${d.issuer}/account/vaults/${freshName}`, { method: "DELETE", headers, body: JSON.stringify({ confirm: freshName }) });
    }
  });
});
