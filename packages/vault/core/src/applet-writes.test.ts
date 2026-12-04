// Two ways ChatGPT's web runs (T-476, 12-04) left an applet the app couldn't open, on the engine's own record tools:
// a path ending in the code's extension with no `extension` (a markdown note named `x.tsx`), and a Retry that wrote a
// second applet with the same manifest `id`. The door contract (contracts/suites/door/applets.test.ts) holds the same
// on a running door; these hold the corners: the note tool, a batch, `if_missing`, a scoped session.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { generateMcpTools } from "./mcp.ts";
import { shapeRecordSurface } from "./mcp-surface.ts";
import { appletCodePath } from "./applet-record.ts";

const CODE = 'import { Page } from "parachute";\nexport default function Seeds() { return <Page title="Seeds">Nothing yet.</Page>; }\n';
const manifest = (id: string) => ({ contract: 2, id, name: "Seeds" });

function door(visible?: (id: string) => boolean) {
  const store = new BunSqliteStore(new Database(":memory:"));
  const tools = shapeRecordSurface(generateMcpTools(store, visible ? { ambiguityVisible: visible } : {}), { db: store.db, vaultName: "v" });
  const call = (name: string, params: Record<string, unknown>) => tools.find((t) => t.name === name)!.execute(params) as Promise<any>;
  const rows = () => store.db.prepare("SELECT id, path, extension FROM notes ORDER BY rowid").all() as { id: string; path: string; extension: string }[];
  return { call, rows };
}
const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e as { error_type?: string; message: string; existing_id?: string; existing_path?: string });

describe("an applet's path that ends in its code's extension", () => {
  test("is read as the path and the extension, on create-record, a batch, and update-record's if_missing", async () => {
    const d = door();
    const made = await d.call("create-record", { path: "Applets/bakery-order-board.tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("bakery-order-board") } });
    expect(made.path).toBe("Applets/bakery-order-board");
    expect(made.extension).toBe("tsx");
    expect((made.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);

    const batch = await d.call("create-record", { records: [
      { path: "Applets/One.JSX", tags: ["applet"], body: CODE, fields: { applet: manifest("one") } },
      { path: "Applets/two.html", tags: ["applet"], body: "<p>two</p>", fields: { applet: manifest("two") } },
    ] });
    expect(batch.map((r: any) => [r.path, r.extension])).toEqual([["Applets/One", "jsx"], ["Applets/two", "html"]]);

    const upserted = await d.call("update-record", { id: "Applets/three.tsx", if_missing: "create", tags: ["applet"], body: CODE, fields: { applet: manifest("three") } });
    expect([upserted.path, upserted.extension]).toEqual(["Applets/three", "tsx"]);
    // the same call again finds it (a lookup reads the path's last `.tsx` the same way) and changes it, no copy
    const again = await d.call("update-record", { id: "Applets/three.tsx", if_missing: "create", append: "\n// again", force: true });
    expect(again.id).toBe(upserted.id);
    expect(d.rows().filter((r) => r.path.startsWith("Applets/three"))).toHaveLength(1);
  });

  test("a retry at the same path meets the record already there, not a second copy", async () => {
    const d = door();
    await d.call("create-record", { path: "Applets/seeds.tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("seeds") } });
    const again = await refusal(d.call("create-record", { path: "Applets/seeds.tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("seeds") } }));
    expect(again?.error_type).toBe("path_conflict");
    expect(d.rows()).toHaveLength(1);
  });

  test("leaves everything else as it was: an explicit extension, a note that isn't an applet, another extension", async () => {
    const d = door();
    const explicit = await d.call("create-record", { path: "Applets/x.tsx", extension: "jsx", tags: ["applet"], body: CODE });
    expect([explicit.path, explicit.extension]).toEqual(["Applets/x.tsx", "jsx"]);
    const note = await d.call("create-record", { path: "Reports/q3.html", body: "<p>Q3</p>" });
    expect([note.path, note.extension]).toEqual(["Reports/q3.html", "md"]);
    // the tag as the store saves it, and the path as it keeps it (review round 1: `#applet` and a trailing slash missed both)
    expect(appletCodePath("Applets/y.tsx/", ["#applet"], undefined)).toEqual({ path: "Applets/y", extension: "tsx" });
    expect(appletCodePath(" Applets/y.html ", [" applet"], undefined)).toEqual({ path: "Applets/y", extension: "html" });
    expect(appletCodePath("Applets/y.ts", ["applet"], undefined)).toBeNull();
    expect(appletCodePath("Applets/.tsx", ["applet"], undefined)).toBeNull();
    expect(appletCodePath("Applets/y.tsx", ["view"], undefined)).toBeNull();
    expect(appletCodePath("Applets/y.tsx", ["applet"], "md")).toBeNull();
  });
});

describe("a second applet with an id the vault already has", () => {
  test("is refused, naming the applet that has it and how to change that one; nothing is written", async () => {
    const d = door();
    const first = await d.call("create-record", { path: "Applets/bakery-order-board", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("bakery-order-board") } });
    const r = await refusal(d.call("create-record", { path: "Applets/Bakery Order Board", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("bakery-order-board") } }));
    expect(r?.error_type).toBe("applet_id_taken");
    expect(r?.existing_id).toBe(first.id);
    expect(r?.existing_path).toBe("Applets/bakery-order-board.tsx");
    expect((r as any)?.field).toBe("fields.applet.id");
    expect(r?.message).toContain('"Applets/bakery-order-board.tsx"');
    expect(r?.message).toContain(`update-record {id: "${first.id}"}`);
    expect(r?.message).toMatch(/`fields\.applet`/);
    expect(d.rows()).toHaveLength(1);

    // a batch that holds one rolls back whole; two in one batch with one id, the same
    const batch = await refusal(d.call("create-record", { records: [
      { path: "Notes/a", body: "a" },
      { path: "Applets/copy", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("bakery-order-board") } },
    ] }));
    expect(batch?.error_type).toBe("applet_id_taken");
    expect((batch as any)?.index).toBe(1); // which item of the batch
    // a tag written `#applet` is the applet tag (the store drops the `#`)
    expect((await refusal(d.call("create-record", { path: "Applets/hash", extension: "tsx", tags: ["#applet"], body: CODE, fields: { applet: manifest("bakery-order-board") } })))?.error_type).toBe("applet_id_taken");
    const twins = await refusal(d.call("create-record", { records: [
      { path: "Applets/t1", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("twin") } },
      { path: "Applets/t2", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("twin") } },
    ] }));
    expect(twins?.error_type).toBe("applet_id_taken");
    expect(d.rows()).toHaveLength(1);

    // update-record's if_missing create is a create too
    const upsert = await refusal(d.call("update-record", { id: "Applets/other", if_missing: "create", tags: ["applet"], body: CODE, fields: { applet: manifest("bakery-order-board") } }));
    expect(upsert?.error_type).toBe("applet_id_taken");
    expect(d.rows()).toHaveLength(1);
  });

  test("a markdown copy an earlier write left never blocks the applet; a path in another case is another applet", async () => {
    const d = door();
    // before this change, `Applets/board.tsx` with no extension landed as a markdown note that never runs
    await d.call("create-record", { path: "Applets/board.tsx", extension: "md", tags: ["applet"], body: CODE, fields: { applet: manifest("board") } });
    const fixed = await d.call("create-record", { path: "Applets/board.tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("board") } });
    expect([fixed.path, fixed.extension]).toEqual(["Applets/board", "tsx"]);
    const cased = await refusal(d.call("create-record", { path: "applets/BOARD", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("board") } }));
    // the store keeps paths that differ only in case apart, so this would be a second applet with the id
    expect(cased?.error_type).toBe("applet_id_taken");
  });

  test("changing the applet itself, another id, or a record that isn't an applet are not refused", async () => {
    const d = door();
    const first = await d.call("create-record", { path: "Applets/seeds", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("seeds") } });
    await d.call("create-record", { path: "Applets/seeds", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("seeds") }, if_exists: "update" });
    await d.call("update-record", { id: first.id, append: "\n// more" });
    await d.call("create-record", { path: "Applets/beds", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("beds") } });
    await d.call("create-record", { path: "Notes/about seeds", body: "x", fields: { applet: manifest("seeds") } });
    expect(d.rows()).toHaveLength(3);
  });

  test("an applet the session can't see never refuses (the refusal would name it)", async () => {
    let hidden = "";
    const d = door((id) => id !== hidden);
    hidden = (await d.call("create-record", { path: "Private/seeds", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("seeds") } })).id;
    const mine = await d.call("create-record", { path: "Applets/seeds", extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest("seeds") } });
    expect(mine.id).not.toBe(hidden);
  });
});
