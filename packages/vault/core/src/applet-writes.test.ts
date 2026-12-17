// Two ways ChatGPT's web runs (T-476, 12-04) left an applet the app couldn't open, on the engine's own record tools:
// a path ending in the code's extension with no `extension` (a markdown note named `x.tsx`), and a Retry that wrote a
// second applet with the same manifest `id` (`slug` since schema 34). Follow-up (12-04): no `vault-info {help: ...}`
// directive in tool descriptions, infer extension for a `parachute/applet` or on `.tsx`/`.jsx`/`.html` rename, and
// refuse malformed `fields.access` at write time. The door contracts hold the same on a running door; these hold the corners.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { generateMcpTools } from "./mcp.ts";
import { shapeRecordSurface } from "./mcp-surface.ts";
import { appletCodePath } from "./applet-record.ts";

const CODE = 'import { Page } from "parachute";\nexport default function Seeds() { return <Page title="Seeds">Nothing yet.</Page>; }\n';
const HTML_CODE = '<!DOCTYPE html>\n<html><body><h1>Seeds</h1></body></html>\n';
// Schema 34 (spec §4.3): an applet is a `parachute/applet`; its manifest's keys sit flat in `fields`, `id` renamed `slug`.
const APPLET = ["parachute/applet"];
const manifest = (slug: string) => ({ contract: 2, slug, name: "Seeds" });

function door(visible?: (id: string) => boolean) {
  const store = new BunSqliteStore(new Database(":memory:"));
  const tools = shapeRecordSurface(generateMcpTools(store, { maySkills: true, ...(visible ? { ambiguityVisible: visible } : {}) }), { db: store.db, vaultName: "v" });
  const call = (name: string, params: Record<string, unknown>) => tools.find((t) => t.name === name)!.execute(params) as Promise<any>;
  const rows = () => store.db.prepare("SELECT id, path, extension FROM notes ORDER BY rowid").all() as { id: string; path: string; extension: string }[];
  return { store, tools, call, rows };
}
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e as { error_type?: string; message: string; field?: string; hint?: string; index?: number; existing_id?: string; existing_path?: string });

describe("an applet's path that ends in its code's extension", () => {
  test("is read as the path and the extension, on create-record, a batch, and update-record's if_missing", async () => {
    const d = door();
    const made = await d.call("create-record", { path: "Applets/bakery-order-board.tsx", types: APPLET, body: CODE, fields: manifest("bakery-order-board") });
    expect(made.path).toBe("Applets/bakery-order-board");
    expect(made.extension).toBe("tsx");
    expect((made.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);

    const batch = await d.call("create-record", { records: [
      { path: "Applets/One.JSX", types: APPLET, body: CODE, fields: manifest("one") },
      { path: "Applets/two.html", types: APPLET, body: "<p>two</p>", fields: manifest("two") },
    ] });
    expect(batch.map((r: any) => [r.path, r.extension])).toEqual([["Applets/One", "jsx"], ["Applets/two", "html"]]);

    const upserted = await d.call("update-record", { id: "Applets/three.tsx", if_missing: "create", types: APPLET, body: CODE, fields: manifest("three") });
    expect([upserted.path, upserted.extension]).toEqual(["Applets/three", "tsx"]);
    // the same call again finds it (a lookup reads the path's last `.tsx` the same way) and changes it, no copy
    const again = await d.call("update-record", { id: "Applets/three.tsx", if_missing: "create", append: "\n// again", force: true });
    expect(again.id).toBe(upserted.id);
    expect(d.rows().filter((r) => r.path.startsWith("Applets/three"))).toHaveLength(1);
  });

  test("a retry at the same path meets the record already there, not a second copy", async () => {
    const d = door();
    await d.call("create-record", { path: "Applets/seeds.tsx", types: APPLET, body: CODE, fields: manifest("seeds") });
    const again = await refusal(d.call("create-record", { path: "Applets/seeds.tsx", types: APPLET, body: CODE, fields: manifest("seeds") }));
    expect(again?.error_type).toBe("path_conflict");
    expect(d.rows()).toHaveLength(1);
  });

  test("leaves everything else as it was: an explicit extension, a note that isn't an applet, another extension", async () => {
    const d = door();
    const explicit = await d.call("create-record", { path: "Applets/x.tsx", extension: "jsx", types: APPLET, body: CODE, fields: manifest("x") });
    expect([explicit.path, explicit.extension]).toEqual(["Applets/x.tsx", "jsx"]);
    const note = await d.call("create-record", { path: "Reports/q3.html", body: "<p>Q3</p>" });
    expect([note.path, note.extension]).toEqual(["Reports/q3.html", "md"]);
    // the type as the store saves it, and the path as it keeps it (review round 1: `#applet` and a trailing slash missed both)
    expect(appletCodePath("Applets/y.tsx/", ["#parachute/applet"], undefined)).toEqual({ path: "Applets/y", extension: "tsx" });
    expect(appletCodePath(" Applets/y.html ", [" parachute/applet"], undefined)).toEqual({ path: "Applets/y", extension: "html" });
    expect(appletCodePath("Applets/y.ts", APPLET, undefined)).toBeNull();
    expect(appletCodePath("Applets/.tsx", APPLET, undefined)).toBeNull();
    expect(appletCodePath("Applets/y.tsx", ["view"], undefined)).toBeNull();
    expect(appletCodePath("Applets/y.tsx", ["applet"], undefined)).toBeNull(); // the plain word is no longer the platform's (spec §5.1)
    expect(appletCodePath("Applets/y.tsx", APPLET, "md")).toBeNull();
  });
});

describe("a second applet with an id the vault already has", () => {
  test("is refused, naming the applet that has it and how to change that one; nothing is written", async () => {
    const d = door();
    const first = await d.call("create-record", { path: "Applets/bakery-order-board", extension: "tsx", types: APPLET, body: CODE, fields: manifest("bakery-order-board") });
    const r = await refusal(d.call("create-record", { path: "Applets/Bakery Order Board", extension: "tsx", types: APPLET, body: CODE, fields: manifest("bakery-order-board") }));
    expect(r?.error_type).toBe("applet_id_taken");
    expect(r?.existing_id).toBe(first.id);
    expect(r?.existing_path).toBe("Applets/bakery-order-board.tsx");
    expect((r as any)?.field).toBe("fields.slug");
    expect(r?.message).toContain('"Applets/bakery-order-board.tsx"');
    expect(r?.message).toContain(`update-record {id: "${first.id}"}`);
    expect(r?.message).toMatch(/`slug` in `fields`/);
    expect(d.rows()).toHaveLength(1);

    // a batch that holds one rolls back whole; two in one batch with one id, the same
    const batch = await refusal(d.call("create-record", { records: [
      { path: "Notes/a", body: "a" },
      { path: "Applets/copy", extension: "tsx", types: APPLET, body: CODE, fields: manifest("bakery-order-board") },
    ] }));
    expect(batch?.error_type).toBe("applet_id_taken");
    expect((batch as any)?.index).toBe(1); // which item of the batch
    // a type written `#parachute/applet` is the applet type (the store drops the `#`)
    expect((await refusal(d.call("create-record", { path: "Applets/hash", extension: "tsx", types: ["#parachute/applet"], body: CODE, fields: manifest("bakery-order-board") })))?.error_type).toBe("applet_id_taken");
    const twins = await refusal(d.call("create-record", { records: [
      { path: "Applets/t1", extension: "tsx", types: APPLET, body: CODE, fields: manifest("twin") },
      { path: "Applets/t2", extension: "tsx", types: APPLET, body: CODE, fields: manifest("twin") },
    ] }));
    expect(twins?.error_type).toBe("applet_id_taken");
    expect(d.rows()).toHaveLength(1);

    // update-record's if_missing create is a create too
    const upsert = await refusal(d.call("update-record", { id: "Applets/other", if_missing: "create", types: APPLET, body: CODE, fields: manifest("bakery-order-board") }));
    expect(upsert?.error_type).toBe("applet_id_taken");
    expect(d.rows()).toHaveLength(1);
  });

  test("a markdown copy an earlier write left never blocks the applet; a path in another case is another applet", async () => {
    const d = door();
    // before this change, `Applets/board.tsx` with no extension landed as a markdown note that never runs
    await d.call("create-record", { path: "Applets/board.tsx", extension: "md", types: APPLET, body: CODE, fields: manifest("board") });
    const fixed = await d.call("create-record", { path: "Applets/board.tsx", types: APPLET, body: CODE, fields: manifest("board") });
    expect([fixed.path, fixed.extension]).toEqual(["Applets/board", "tsx"]);
    const cased = await refusal(d.call("create-record", { path: "applets/BOARD", extension: "tsx", types: APPLET, body: CODE, fields: manifest("board") }));
    // the store keeps paths that differ only in case apart, so this would be a second applet with the id
    expect(cased?.error_type).toBe("applet_id_taken");
  });

  test("changing the applet itself, another id, or a record that isn't an applet are not refused", async () => {
    const d = door();
    const first = await d.call("create-record", { path: "Applets/seeds", extension: "tsx", types: APPLET, body: CODE, fields: manifest("seeds") });
    await d.call("create-record", { path: "Applets/seeds", extension: "tsx", types: APPLET, body: CODE, fields: manifest("seeds"), if_exists: "update" });
    await d.call("update-record", { id: first.id, append: "\n// more" });
    await d.call("create-record", { path: "Applets/beds", extension: "tsx", types: APPLET, body: CODE, fields: manifest("beds") });
    await d.call("create-record", { path: "Notes/about seeds", body: "x", fields: manifest("seeds") });
    expect(d.rows()).toHaveLength(3);
  });

  test("an applet the session can't see never refuses (the refusal would name it)", async () => {
    let hidden = "";
    const d = door((id) => id !== hidden);
    hidden = (await d.call("create-record", { path: "Private/seeds", extension: "tsx", types: APPLET, body: CODE, fields: manifest("seeds") })).id;
    const mine = await d.call("create-record", { path: "Applets/seeds", extension: "tsx", types: APPLET, body: CODE, fields: manifest("seeds") });
    expect(mine.id).not.toBe(hidden);
  });
});

// Schema 34 (spec §5.1): the plain word `applet` is no longer the platform's. On a vault with no `applet` of its own,
// a write naming it, as a type or a tag, in the old shape, is refused with the fix, and nothing is written.
describe("the old applet shape on a fresh vault", () => {
  test("is refused with old_platform_name, naming `parachute/applet`; nothing is written", async () => {
    const d = door();
    const old = { contract: 2, id: "seeds", name: "Seeds" };
    for (const how of [{ tags: ["applet"] }, { types: ["applet"] }, { tags: ["#applet"] }]) {
      const r = await refusal(d.call("create-record", { path: "Applets/seeds", extension: "tsx", ...how, body: CODE, fields: { applet: old } }));
      expect(r?.error_type, JSON.stringify(how)).toBe("old_platform_name");
      expect(`${r?.message} ${r?.hint}`, JSON.stringify(how)).toContain("parachute/applet");
    }
    // update-record's if_missing create and a batch are writes too
    const upsert = await refusal(d.call("update-record", { id: "Applets/seeds", if_missing: "create", tags: ["applet"], body: CODE, fields: { applet: old } }));
    expect(upsert?.error_type).toBe("old_platform_name");
    const batch = await refusal(d.call("create-record", { records: [{ path: "Notes/a", body: "a" }, { path: "Applets/seeds", types: ["applet"], body: CODE, fields: { applet: old } }] }));
    expect(batch?.error_type).toBe("old_platform_name");
    expect(d.rows()).toHaveLength(0);
  });
});

describe("MCP tool descriptions have no vault-info {help: ...} directive", () => {
  test("no listed tool description points the model to vault-info {help: ...}", async () => {
    const d = door();
    const hits = d.tools.filter((t) => /vault-info\s*\{\s*help\s*:|every parameter\s*:\s*vault-info/i.test(t.description));
    expect(hits.map((t) => `${t.name}: ${t.description}`)).toEqual([]);
    // vault-info {help} still works for callers who already know it
    const help = await d.call("vault-info", { help: "create-record" });
    expect(help.tool).toBe("create-record");
  });
});

describe("inferring applet extension for a parachute/applet and on path rename", () => {
  test("an HTML body after a comment or opening on any tag is html; an empty body, or a record not typed parachute/applet, stays md", async () => {
    const d = door();
    const commented = await d.call("create-record", { path: "Applets/c1", types: APPLET, body: "<!-- Seeds -->\n<!DOCTYPE html><html></html>", fields: manifest("c1") });
    const div = await d.call("create-record", { path: "Applets/c2", types: APPLET, body: "<div id=\"app\"></div><script>1</script>", fields: manifest("c2") });
    const empty = await d.call("create-record", { path: "Applets/c3", types: APPLET, body: "", fields: manifest("c3") });
    const review = await d.call("create-record", { path: "Reviews/clock", body: "# Great app", fields: manifest("clock") });
    const jsx = await d.call("create-record", { path: "Applets/c4", types: APPLET, body: '<Page title="Seeds">Nothing yet.</Page>', fields: manifest("c4") });
    const upper = await d.call("create-record", { path: "Applets/c5", types: APPLET, body: "<HTML><BODY>Hi</BODY></HTML>", fields: manifest("c5") });
    expect([commented.extension, div.extension, empty.extension, review.extension, jsx.extension, upper.extension]).toEqual(["html", "html", "md", "md", "tsx", "html"]);
  });

  test("a retry onto the markdown copy an earlier write left repairs it (if_exists) or is a path conflict, never a second record", async () => {
    const d = door();
    const md = await d.call("create-record", { path: "Applets/board", extension: "md", types: APPLET, body: CODE, fields: manifest("board") });
    const plain = await refusal(d.call("create-record", { path: "Applets/board", types: APPLET, body: CODE, fields: manifest("board") }));
    expect(plain?.error_type).toBe("path_conflict");
    const again = await d.call("create-record", { path: "Applets/board", types: APPLET, body: CODE, fields: manifest("board"), if_exists: "update" });
    expect([again.id, again.path, again.extension]).toEqual([md.id, "Applets/board", "tsx"]);
    expect(d.rows()).toHaveLength(1);
    // ignore hands the copy back as it is
    const kept = await d.call("create-record", { path: "Applets/board", types: APPLET, body: CODE, fields: manifest("board"), if_exists: "ignore" });
    expect(kept.id).toBe(md.id);
    // a markdown note at that path that isn't this applet holds the path, whatever `if_exists`, and is left alone
    const doc = await d.call("create-record", { path: "Applets/plan", body: "# The plan" });
    for (const if_exists of [undefined, "update", "ignore"]) {
      const r = await refusal(d.call("create-record", { path: "Applets/plan", types: APPLET, body: CODE, fields: manifest("plan"), ...(if_exists ? { if_exists } : {}) }));
      expect(r?.error_type, String(if_exists)).toBe("path_conflict");
    }
    expect((await d.call("query-records", { id: doc.id })).body).toBe("# The plan");
    expect(d.rows()).toHaveLength(2);
  });


  test("a rename that makes a markdown copy runnable is refused when another applet holds its id", async () => {
    const d = door();
    const md = await d.call("create-record", { path: "Applets/board-old", extension: "md", types: APPLET, body: CODE, fields: manifest("board") });
    const live = await d.call("create-record", { path: "Applets/board", types: APPLET, body: CODE, fields: manifest("board") });
    const r = await refusal(d.call("update-record", { id: md.id, if_updated_at: md.updatedAt, path: "Applets/board-v2.tsx" }));
    expect([r?.error_type, r?.existing_id]).toEqual(["applet_id_taken", live.id]);
    // a markdown copy whose stored `access` the app can't read isn't made runnable by a rename
    // (an older write left it: today's write refuses it, so it goes in under the tools)
    const bad = await d.call("create-record", { path: "Applets/bad", extension: "md", types: APPLET, body: CODE, fields: manifest("bad") });
    d.store.db.prepare("UPDATE notes SET metadata = ? WHERE id = ?").run(JSON.stringify({ ...manifest("bad"), access: [{ path: "A/", verbs: ["read"] }] }), bad.id);
    const r2 = await refusal(d.call("update-record", { id: bad.id, if_updated_at: bad.updatedAt, path: "Applets/bad.tsx" }));
    expect(r2?.error_type).toBe("invalid_applet_access");
    // a running applet renamed keeps its own id
    const moved = await d.call("update-record", { id: live.id, if_updated_at: live.updatedAt, path: "Applets/board-new.tsx" });
    expect([moved.path, moved.extension]).toEqual(["Applets/board-new", "tsx"]);
  });

  test("tags.remove that isn't a list is refused, naming it", async () => {
    const d = door();
    const n = await d.call("create-record", { path: "Notes/t", body: "x", tags: ["a"] });
    const r = await refusal(d.call("update-record", { id: n.id, force: true, tags: { remove: "a" } }));
    expect([r?.error_type, r?.field]).toEqual(["invalid_query", "tags.remove"]);
    // null is an optional the caller isn't using
    const ok = await d.call("update-record", { id: n.id, force: true, tags: { add: ["b"], remove: null } });
    expect(ok.tags).toEqual(["a", "b"]);
  });

  test("create-record of a parachute/applet with no extension or suffix infers tsx or html", async () => {
    const d = door();
    const tsx = await d.call("create-record", { path: "Applets/order-board", types: APPLET, body: CODE, fields: manifest("order-board") });
    expect([tsx.path, tsx.extension]).toEqual(["Applets/order-board", "tsx"]);
    expect((tsx.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);

    const html = await d.call("create-record", { path: "Applets/card", types: APPLET, body: `  \n${HTML_CODE}`, fields: manifest("card") });
    expect([html.path, html.extension]).toEqual(["Applets/card", "html"]);
    expect((html.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);

    const htmlTag = await d.call("create-record", { path: "Applets/card2", types: APPLET, body: "<html><body>Hi</body></html>", fields: manifest("card2") });
    expect([htmlTag.path, htmlTag.extension]).toEqual(["Applets/card2", "html"]);

    // the type makes an applet: without it, the manifest's fields are fields like any other and the record stays a note
    const fieldsOnly = await d.call("create-record", { path: "Applets/no-tag", body: CODE, fields: manifest("no-tag") });
    expect([fieldsOnly.path, fieldsOnly.extension]).toEqual(["Applets/no-tag", "md"]);

    const fieldsWithSuffix = await d.call("create-record", { path: "Applets/no-tag-jsx.jsx", body: CODE, fields: manifest("no-tag-jsx") });
    expect([fieldsWithSuffix.path, fieldsWithSuffix.extension]).toEqual(["Applets/no-tag-jsx.jsx", "md"]);

    // works on a fresh vault with the built-in type, named as `types` (schema 34, spec §4.3: `applet` was a tag or a type)
    const dTyped = door();
    const typed = await dTyped.call("create-record", { path: "Applets/typed", types: APPLET, body: CODE, fields: manifest("typed") });
    expect([typed.path, typed.extension, typed.types]).toEqual(["Applets/typed", "tsx", APPLET]);
    const typedSuffix = await dTyped.call("create-record", { path: "Applets/typed-suffix.tsx", types: APPLET, body: CODE, fields: manifest("typed-suffix") });
    expect([typedSuffix.path, typedSuffix.extension]).toEqual(["Applets/typed-suffix", "tsx"]);

    // update-record with if_missing: "create" also infers extension
    const upserted = await d.call("update-record", { id: "Applets/upserted", if_missing: "create", types: APPLET, body: CODE, fields: manifest("upserted") });
    expect([upserted.path, upserted.extension]).toEqual(["Applets/upserted", "tsx"]);

    const upsertedHtml = await d.call("update-record", { id: "Applets/upserted-html", if_missing: "create", types: APPLET, body: HTML_CODE, fields: manifest("upserted-html") });
    expect([upsertedHtml.path, upsertedHtml.extension]).toEqual(["Applets/upserted-html", "html"]);
  });

  test("explicit extension always wins and non-applet notes stay md", async () => {
    const d = door();
    const explicitMd = await d.call("create-record", { path: "Applets/forced-md", extension: "md", types: APPLET, body: CODE, fields: manifest("forced-md") });
    expect([explicitMd.path, explicitMd.extension]).toEqual(["Applets/forced-md", "md"]);

    const explicitJsx = await d.call("create-record", { path: "Applets/forced-jsx", extension: "jsx", types: APPLET, body: HTML_CODE, fields: manifest("forced-jsx") });
    expect([explicitJsx.path, explicitJsx.extension]).toEqual(["Applets/forced-jsx", "jsx"]);

    const nonApplet = await d.call("create-record", { path: "Notes/about-applets", body: HTML_CODE, fields: manifest("about-applets") });
    expect([nonApplet.path, nonApplet.extension]).toEqual(["Notes/about-applets", "md"]);
  });

  test("update-record renaming an existing applet path to .tsx/.jsx/.html strips suffix and updates extension", async () => {
    const d = door();
    // Seed a broken .md applet (as an older write or explicit extension: "md" left it)
    const broken = await d.call("create-record", { path: "Applets/order-board", extension: "md", types: APPLET, body: CODE, fields: manifest("order-board") });
    expect([broken.path, broken.extension]).toEqual(["Applets/order-board", "md"]);
    expect((broken.warnings ?? []).some((w: any) => w.code === "applet_manifest")).toBe(true);

    const fixed = await d.call("update-record", { id: broken.id, if_updated_at: broken.updatedAt, path: "Applets/order-board.tsx" });
    expect([fixed.path, fixed.extension]).toEqual(["Applets/order-board", "tsx"]);
    expect((fixed.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);

    // Rename to .html updates extension to html
    const asHtml = await d.call("update-record", { id: broken.id, if_updated_at: fixed.updatedAt, path: "Applets/order-board-v2.HTML", body: HTML_CODE });
    expect([asHtml.path, asHtml.extension]).toEqual(["Applets/order-board-v2", "html"]);

    // Explicit extension on rename still wins
    const explicit = await d.call("update-record", { id: broken.id, if_updated_at: asHtml.updatedAt, path: "Applets/order-board.tsx", extension: "jsx" });
    expect([explicit.path, explicit.extension]).toEqual(["Applets/order-board.tsx", "jsx"]);

    // Non-applet note renamed to .html stays md with literal path
    const note = await d.call("create-record", { path: "Reports/q3", body: "<p>Q3</p>" });
    const renamedNote = await d.call("update-record", { id: note.id, if_updated_at: note.updatedAt, path: "Reports/q3.html" });
    expect([renamedNote.path, renamedNote.extension]).toEqual(["Reports/q3.html", "md"]);
  });
});

describe("a fields.access the app can't read is refused at write time", () => {
  test("a shape that isn't {vault, allow} is refused, naming it; what the shape holds but the rules don't is a warning", async () => {
    const d = door();
    const refused: [string, unknown][] = [
      ["entry missing vault/allow (Sorin shape)", [{ path: "Sorin/", verbs: ["read"] }]],
      ["not an array", { vault: "here", allow: [{ path: "Sorin/", verbs: ["read"] }] }],
      ["array of strings", ["Sorin/"]],
      ["allow of strings", [{ vault: "here", allow: ["Sorin/"] }]],
      ["rule without verbs", [{ vault: "here", allow: [{ path: "Sorin/" }] }]],
      ["entry with a key besides vault and allow", [{ vault: "here", allow: [{ path: "Sorin/", verbs: ["read"] }], path: "Sorin/" }]],
      ["null access (the app: access must be a short list)", null],
    ];
    for (const [label, access] of refused) {
      const r = await refusal(d.call("create-record", {
        path: `Applets/${label.replace(/[^a-z0-9]+/gi, "-")}`,
        types: APPLET,
        body: CODE,
        fields: { ...manifest("sorin"), access },
      }));
      expect(r?.error_type, label).toBe("invalid_applet_access");
      expect(r?.field, label).toBe("fields.access");
      expect(r?.message, label).toMatch(/\{vault, allow\}/);
      expect(r?.hint, label).toMatch(/"vault": "here"/);
    }
    expect(d.rows()).toHaveLength(0);
    // a newer app may take these (applet-record.ts): they land, with the applet_manifest warning
    const warned: [string, unknown, RegExp][] = [
      ["empty allow", [{ vault: "here", allow: [] }], /`access` is/],
      ["wrong vault name", [{ vault: "other", allow: [{ path: "Sorin/", verbs: ["read"] }] }], /always `"here"`/],
      ["multiple vault entries", [{ vault: "here", allow: [{ path: "A/", verbs: ["read"] }] }, { vault: "here", allow: [{ path: "B/", verbs: ["read"] }] }], /one entry/],
      ["path without trailing slash", [{ vault: "here", allow: [{ path: "Sorin", verbs: ["read"] }] }], /ending in `\/`/],
    ];
    for (const [label, access, pattern] of warned) {
      const id = label.replace(/[^a-z0-9]+/gi, "-").toLowerCase();
      const r = await d.call("create-record", { path: `Applets/${id}`, types: APPLET, body: CODE, fields: { ...manifest(id), access } });
      const w = (r.warnings ?? []).find((x: any) => x.code === "applet_manifest");
      expect((w?.problems ?? []).join(" | "), label).toMatch(pattern);
    }
    // a verb outside read/create/update was a warning; the registry declares `verbs` an enum, so since schema 34 the
    // write is refused (spec §4.3), naming where
    const del = await refusal(d.call("create-record", { path: "Applets/verb-delete", types: APPLET, body: CODE, fields: { ...manifest("verb-delete"), access: [{ vault: "here", allow: [{ path: "Sorin/", verbs: ["read", "delete"] }] }] } }));
    expect((del as any)?.code).toBe("SCHEMA_VALIDATION");
    expect(del?.message).toContain("access[0].allow[0].verbs[1]");
    expect(d.rows().some((r) => r.path === "Applets/verb-delete")).toBe(false);
    // not an applet (no `parachute/applet` type): a field like any other, not refused
    const other = await d.call("create-record", { path: "Notes/about", body: "hi", fields: { contract: 2, slug: "x", access: "public" } });
    expect(other.extension).toBe("md");
  });

  test("batch create, update-record, and if_missing create refuse bad access without partial writes", async () => {
    const d = door();
    const badAccess = [{ path: "Sorin/", verbs: ["read"] }];

    // Batch rolls back completely
    const batch = await refusal(d.call("create-record", { records: [
      { path: "Notes/ok", body: "fine" },
      { path: "Applets/sorin", types: APPLET, body: CODE, fields: { ...manifest("sorin"), access: badAccess } },
    ] }));
    expect(batch?.error_type).toBe("invalid_applet_access");
    expect(batch?.index).toBe(1);
    expect(d.rows()).toHaveLength(0);

    // if_missing: "create" refuses
    const upsert = await refusal(d.call("update-record", {
      id: "Applets/sorin",
      if_missing: "create",
      types: APPLET,
      body: CODE,
      fields: { ...manifest("sorin"), access: badAccess },
    }));
    expect(upsert?.error_type).toBe("invalid_applet_access");
    expect(d.rows()).toHaveLength(0);

    // Valid applet creates cleanly, then bad update-record refuses and leaves existing applet untouched
    const valid = await d.call("create-record", {
      path: "Applets/sorin",
      types: APPLET,
      body: CODE,
      fields: { ...manifest("sorin"), access: [{ vault: "here", allow: [{ path: "Sorin/", verbs: ["read", "update"] }] }] },
    });
    expect(valid.extension).toBe("tsx");

    const badUpdate = await refusal(d.call("update-record", {
      id: valid.id,
      if_updated_at: valid.updatedAt,
      fields: { access: badAccess }, // fields merge at any depth since schema 34 (spec §2.6): only the key that changes
    }));
    expect(badUpdate?.error_type).toBe("invalid_applet_access");
    expect(badUpdate?.field).toBe("fields.access");

    // Existing valid applet is still intact
    const read = await d.call("query-records", { id: valid.id });
    expect(read.fields.access).toEqual([{ vault: "here", allow: [{ path: "Sorin/", verbs: ["read", "update"] }] }]);

    // Valid shapes: omitted access, empty access [], and non-applet string field are all allowed
    const noAccess = await d.call("create-record", { path: "Applets/no-access", types: APPLET, body: CODE, fields: manifest("no-access") });
    const emptyAccess = await d.call("create-record", { path: "Applets/empty-access", types: APPLET, body: CODE, fields: { ...manifest("empty-access"), access: [] } });
    const nonApplet = await d.call("create-record", { path: "Notes/plain", body: "hi", fields: { slug: "not-an-applet" } });
    expect([noAccess.extension, emptyAccess.extension, nonApplet.extension]).toEqual(["tsx", "tsx", "md"]);
  });

  test("queryRecords({ type }) saves with no warning; opens + link.open without onOpen saves with non-blocking advice", async () => {
    const d = door();
    const withType = await d.call("create-record", {
      path: "Applets/books",
      types: APPLET,
      body: 'import { vault } from "parachute";\nexport default function Books() { vault.queryRecords({ type: "book" }); return null; }\n',
      fields: { ...manifest("books"), access: [{ vault: "here", allow: [{ path: "Books/", verbs: ["read"] }] }] },
    });
    expect(withType.extension).toBe("tsx");
    expect((withType.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);

    const looping = await d.call("create-record", {
      path: "Applets/clients",
      types: APPLET,
      body: 'import { link } from "parachute";\nexport default function Clients({ c }: any) { return <button onClick={() => link.open(c)} />; }\n',
      fields: {
        ...manifest("clients"), access: [{ vault: "here", allow: [{ path: "Clients/", verbs: ["read"] }] }],
        opens: [{ type: "client", path: "Clients/" }],
      },
    });
    expect(looping.extension).toBe("tsx");
    expect(d.rows().some((r) => r.id === looping.id)).toBe(true);
    const w = (looping.warnings ?? []).find((x: any) => x.code === "applet_manifest");
    expect(w).toBeDefined();
    expect(w.message).toMatch(/`link\.open`[\s\S]*`onOpen`/);
  });
});
