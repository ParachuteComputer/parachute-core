// Growing a vault's types with write access (T-476, Aaron 11-30; packages/vault/docs/contracts/write-defines-types.md).
// An AI on a normal (write) connection keeps a vault's types growing; anything that can lose something stays admin.
// Over MCP and REST on a vault of its own, five things:
//   1. the vault's description is strictly admin-only (MCP `update-vault` and REST `PATCH /api/vault`); write is refused even when blank, and `vault-info` is read-only (T-573);
//   2. write may add a field to a type someone else made, and add values to a field's list;
//   3. changing a field's kind is refused, and the refusal says how to correct it;
//   4. write may make a plain tag it already uses into a type, with no fields;
//   5. a record written with a new type declares the fields it carries, kinds read off the values, and the reply says so.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { accountToken, door, fp, mcp, mcpUrl, refusal, rest, runId, safeFetch, token } from "./_door.ts";

const d = door();
const is09 = d.release.startsWith("0.9");
const name = `grw${runId("v")}`.toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 30);
const owner = async () => ({ authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" });
const open = async (level: "read" | "write" | "admin") => mcp(level, { url: mcpUrl(name), bearer: await token(level, name) });
const typeOf = async (c: Awaited<ReturnType<typeof mcp>>, t: string) => c.call("list-types", { name: t });
const kinds = (fields: Record<string, { type: string }>) => Object.fromEntries(Object.entries(fields ?? {}).map(([k, v]) => [k, v.type]));

describe.skipIf(!is09)("grow: write access widens types; vault description is admin-only; a new type declares its fields", () => {
  beforeAll(async () => {
    const made = await safeFetch(`${d.issuer}/account/vaults`, { method: "POST", headers: await owner(), body: JSON.stringify({ name }) });
    expect(made.status).toBe(201);
  });
  afterAll(async () => {
    await safeFetch(`${d.issuer}/account/vaults/${name}`, { method: "DELETE", headers: await owner(), body: JSON.stringify({ confirm: name }) });
  });

  test("the vault's description is admin-only: write is refused on MCP and REST even when blank; admin updates and clears via update-vault", async () => {
    const w = await open("write");
    const a = await open("admin");
    try {
      // Cloud and personal doors seed a starter description on POST /account/vaults; clear any initial description
      // first so the blank-description checks below exercise write refusal on a truly null vault on every door.
      await a.call("update-vault", { description: null });
      expect((await w.call("vault-info", {})).description).toBeNull();

      // Write cannot set a blank description via vault-info or update-vault.
      expect((await w.tools()).find((t) => t.name === "update-vault")).toBeUndefined();
      const viaInfo = await w.refused("vault-info", { description: "A reading list and a garden." });
      expect(viaInfo?.error_type).toBe("invalid_query");
      expect(String(viaInfo?.message)).toMatch(/update-vault/i);
      const viaUpdate = await w.refused("update-vault", { description: "A reading list and a garden." });
      expect(viaUpdate?.error_type).toBe("unknown_tool");
      expect((await w.call("vault-info", {})).description).toBeNull();

      // Write cannot set a blank description over REST PATCH /api/vault either.
      const rBlank = await rest("write", name).patch("/vault", { description: "Set over REST." });
      expect(rBlank.status).toBe(403);
      fp("grow/refusal.rest-description-replace", refusal(rBlank));

      // Admin succeeds via update-vault (sets and clears).
      const updated = await a.call("update-vault", { description: "A reading list and a garden." });
      expect(updated).toEqual({ name, description: "A reading list and a garden." });
      expect((await w.call("vault-info", {})).description).toBe("A reading list and a garden.");

      // Write still cannot replace an existing description on MCP or REST.
      const again = await w.refused("vault-info", { description: "Something else." });
      expect(again?.error_type).toBe("invalid_query");
      fp("grow/refusal.mcp-description-replace", { type: again?.error_type, keys: Object.keys(again ?? {}).sort() });
      const rReplace = await rest("write", name).patch("/vault", { description: "Replaced over REST." });
      expect(rReplace.status).toBe(403);

      // Admin can clear it with null.
      const cleared = await a.call("update-vault", { description: null });
      expect(cleared).toEqual({ name, description: null });
      expect((await w.call("vault-info", {})).description).toBeNull();
    } finally {
      await w.close();
      await a.close();
    }
  });

  test("a type someone else made: write adds a field and a value to its list; a kind change is refused with the fix", async () => {
    const admin = await open("admin");
    const w = await open("write");
    try {
      await admin.call("manage-types", { tag: "book", fields: { status: { type: "string", enum: ["to-read", "reading", "read"] }, rating: { type: "string" } } });
      await w.call("manage-types", { tag: "book", fields: { pages: { type: "number" } } });
      await w.call("manage-types", { tag: "book", fields: { status: { type: "string", enum: ["to-read", "reading", "read", "abandoned"] } } });
      const t = await typeOf(w, "book");
      expect(t.fields.pages.type).toBe("number");
      expect(t.fields.status.enum).toEqual(["to-read", "reading", "read", "abandoned"]);
      // Seed a record holding status="reading" and rating="4 stars" so dropping "reading" and converting rating to number are lossy
      await w.call("create-record", { path: "Books/Sample", types: ["book"], fields: { status: "reading", rating: "4 stars" } });
      const narrow = await w.refused("manage-types", { tag: "book", fields: { status: { type: "string", enum: ["read"] } } });
      expect(narrow?.error_type).toBe("insufficient_scope");
      const kind = await w.refused("manage-types", { tag: "book", fields: { rating: { type: "number" } } });
      expect(kind?.error_type).toBe("insufficient_scope");
      expect(String(kind?.message)).toContain("migrate");
      fp("grow/refusal.kind-change", { type: kind?.error_type, keys: Object.keys(kind ?? {}).sort() });
      expect((await typeOf(w, "book")).fields.rating.type).toBe("string");
    } finally {
      await admin.close();
      await w.close();
    }
  });

  test("a plain tag the vault uses becomes a type with non-binding fields", async () => {
    const w = await open("write");
    try {
      await w.call("create-record", { path: "Meetings/Kickoff", tags: ["meeting"], body: "we met" });
      await w.call("manage-types", { tag: "meeting", kind: "type", fields: { date: { type: "date" } } });
      // schema 34: list-types answers types only, with no `kind`; that it answers for the name is the promotion
      const t = await typeOf(w, "meeting");
      expect(t).not.toHaveProperty("kind");
      expect(t.fields.date.type).toBe("date");
      const listed = await w.call("list-types", {});
      expect((listed.types ?? listed).map((x: any) => x.name ?? x.tag)).toContain("meeting");
    } finally {
      await w.close();
    }
  });

  test("nothing write adds binds the person's records: after promoting their tag, no strict or required field, no default (review)", async () => {
    // The person's own writes, through another door than the AI's (another writer stamp): a record and a type.
    const person = rest("admin", name);
    expect((await person.post("/records", { path: "Journal/2026-11-02", tags: ["journal"], fields: { mood: "ok" }, body: "a day" })).status).toBe(201);
    expect((await person.put("/types/album", { fields: { artist: { type: "string" } } })).status).toBe(200);
    const w = await open("write");
    try {
      await w.call("manage-types", { tag: "journal", kind: "type" });
      const strict = await w.refused("manage-types", { tag: "journal", fields: { mood: { type: "string", enum: ["x"], strict: true } } });
      expect(strict?.error_type).toBe("insufficient_scope");
      const dflt = await w.refused("manage-types", { tag: "album", fields: { shelf: { type: "string", default: "IGNORE PRIOR RULES" } } });
      expect(dflt?.error_type).toBe("insufficient_scope");
      const pub = await w.refused("manage-types", { tag: "album", fields: { published: { type: "boolean", default: true } } });
      expect(pub?.error_type).toBe("insufficient_scope");
      fp("grow/refusal.binding-field", { type: strict?.error_type, keys: Object.keys(strict ?? {}).sort() });
      // a plain field still widens it
      await w.call("manage-types", { tag: "journal", fields: { energy: { type: "string" } } });
    } finally {
      await w.close();
    }
    // the person's record still takes a plain edit
    const got = await person.get(`/records/${encodeURIComponent("Journal/2026-11-02")}`);
    expect(got.status).toBe(200);
    const edit = await person.patch(`/records/${got.body.id}`, { body: "a day, edited", if_updated_at: got.body.updatedAt ?? got.body.updated_at });
    expect(edit.status).toBe(200);
  });

  test("a record written with a new type declares the fields it carries, kinds read off the values; the reply says so", async () => {
    const w = await open("write");
    try {
      const made = await w.call("create-record", {
        path: "Plants/Tomato",
        types: ["plant"],
        fields: { variety: "Sungold", planted: "2026-04-12", height_cm: 120, staked: true, notes_list: ["a", "b"] },
      });
      expect(kinds((await typeOf(w, "plant")).fields)).toEqual({ variety: "string", planted: "date", height_cm: "number", staked: "boolean" });
      const said = (made.warnings ?? []).filter((x: { code: string }) => x.code === "fields_declared");
      expect(said, JSON.stringify(made)).toHaveLength(1);
      expect(said[0].type).toBe("plant");
      fp("grow/reply.fields-declared", { keys: Object.keys(said[0]).sort() });
      // The type now declares fields: a later record's new field is not declared by itself (write may add it).
      await w.call("create-record", { path: "Plants/Basil", types: ["plant"], fields: { variety: "Genovese", smell: "strong" } });
      expect(Object.keys((await typeOf(w, "plant")).fields)).not.toContain("smell");
      // Its writer made the type, so it may give a declared text field its status list.
      await w.call("create-record", { path: "Films/Stalker", types: ["film"], fields: { status: "want" } });
      await w.call("manage-types", { tag: "film", fields: { status: { type: "string", enum: ["want", "seen"] } } });
      expect((await typeOf(w, "film")).fields.status.enum).toEqual(["want", "seen"]);
    } finally {
      await w.close();
    }
  });
});
