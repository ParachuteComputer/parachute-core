// After an AI makes or changes something, the person gets a link that opens it in their own Parachute app (T-476;
// Aaron, 11-29: "if an applet gets created, they ideally should get a link to that applet within their parachute
// app, which for most people will live at my.parachute.computer but for some people will live differently; so we do
// want to make sure that the parachute mcp knows clearly where a parachute lives so it can do links").
//
// The rule, for every door that has an app address:
//   - vault-info names the app's address and the address of any record, beside the vault's other coordinates;
//   - a write's reply carries `link`, ready: a record at <app>/v/<vault>/n/<id>, an applet (a `parachute/applet`) at
//     <app>/v/<vault>/a/<id>;
//   - when one of the vault's applets opens that kind of record (its `opens`), the reply also carries
//     `open_in: [{applet, link}]`, the record in that applet: <app>/v/<vault>/a/<applet's id>?note=<id>;
//   - the write tools and the skills say to give the person the link.
// These three addresses are the Parachute app's own routes and are stable: a link handed out today opens next year.
// A door with no web app (`app: null` in the door file: a personal Cloudflare door; a box nobody told where its app
// is, held by packages/vault/src/app-address.test.ts) gives no link at all and vault-info says `app: null`: an address
// that would not open is worse than none.
//
// Written red first: before the rule no reply had a `link` and nothing named the app.
import { describe, expect, test } from "bun:test";
import { door, fp, lacks, mcp, runId, shape } from "./_door.ts";

const is09 = door().release.startsWith("0.9");
const CODE = 'import { Page } from "parachute";\nexport default function Seeds() { return <Page title="Seeds">Nothing yet.</Page>; }\n';
const slug = (label: string) => runId(label).toLowerCase().replace(/[^a-z0-9]+/g, "-");

/** The app address the door itself names, in vault-info's coordinates. */
async function saidApp(c: Awaited<ReturnType<typeof mcp>>): Promise<string | null> {
  return (await c.call("vault-info", {})).coordinates?.app ?? null;
}

const noApp = lacks("app-links-no-web-app");

describe.skipIf(!is09 || !noApp)("app links: a door with no web app gives no link, and says so", () => {
  test("vault-info says app: null and names no address; a write's reply has no link", async () => {
    const c = await mcp("write");
    const made: string[] = [];
    try {
      const info = await c.call("vault-info", {});
      expect(info.coordinates.app).toBeNull();
      expect(info.coordinates).not.toHaveProperty("record_link");
      const r = await c.call("create-record", { path: `${runId("links")}/Buy milk`, body: "Two litres." });
      made.push(r.id);
      expect(r).not.toHaveProperty("link");
      expect(r).not.toHaveProperty("open_in");
      const changed = await c.call("update-record", { id: r.id, append: "\nAnd bread." });
      expect(changed).not.toHaveProperty("link");
      fp("app-links/vault-info.coordinates", shape(info.coordinates));
    } finally {
      for (const id of made) await c.call("delete-record", { id }).catch(() => {});
      await c.close();
    }
  });
});

describe.skipIf(!is09 || noApp)("app links: a write's reply carries a ready link into the person's Parachute app", () => {
  test("vault-info names the app's address, which is the door's, and the address of any record", async () => {
    const c = await mcp("read");
    try {
      const info = await c.call("vault-info", {});
      const app = info.coordinates?.app;
      expect(typeof app, JSON.stringify(info.coordinates)).toBe("string");
      if (door().app) expect(app).toBe(door().app!);
      expect(info.coordinates.record_link).toBe(`${app}/v/${door().vault}/n/<id>`);
      fp("app-links/vault-info.coordinates", shape(info.coordinates));
    } finally {
      await c.close();
    }
  });

  test("a record's link is <app>/v/<vault>/n/<id>, on create and on every kind of change", async () => {
    const c = await mcp("write");
    const app = await saidApp(c);
    const made: string[] = [];
    try {
      const r = await c.call("create-record", { path: `${runId("links")}/Buy milk`, body: "Two litres." });
      made.push(r.id);
      const want = `${app}/v/${door().vault}/n/${r.id}`;
      expect(r.link).toBe(want);
      expect(r).not.toHaveProperty("open_in");
      const changed = await c.call("update-record", { id: r.id, append: "\nAnd bread." });
      expect(changed.link).toBe(want);
      // the lean reply (no body) carries it too
      const lean = await c.call("update-note", { id: r.id, append: "\nAnd eggs.", include_content: false });
      expect(lean.link).toBe(want);
      expect(lean).not.toHaveProperty("content");
      // a batch: one link each
      const batch = await c.call("create-record", { records: [{ path: `${runId("links")}/a`, body: "a" }, { path: `${runId("links")}/b`, body: "b" }] });
      for (const b of batch) {
        made.push(b.id);
        expect(b.link).toBe(`${app}/v/${door().vault}/n/${b.id}`);
      }
      // the note-named tools answer with it as well (one rule for a write, whatever the tool is called)
      const note = await c.call("create-note", { path: `${runId("links")}/old words`, content: "x" });
      made.push(note.id);
      expect(note.link).toBe(`${app}/v/${door().vault}/n/${note.id}`);
      fp("app-links/record.link", r.link.replace(app!, "<app>").replace(r.id, "<id>").replace(door().vault, "<vault>"));
    } finally {
      for (const id of made) await c.call("delete-record", { id }).catch(() => {});
      await c.close();
    }
  });

  test("an applet's link opens the applet; a record it opens also says so, with the record's address in that applet", async () => {
    const c = await mcp("write");
    const app = await saidApp(c);
    const id = slug("seeds");
    const folder = `${runId("Seeds")}/`;
    const type = slug("seed");
    const made: string[] = [];
    try {
      const applet = await c.call("create-record", {
        path: `Applets/${id}`,
        extension: "tsx",
        types: ["parachute/applet"],
        fields: {
          contract: 2, slug: id, name: "Seeds", access: [{ vault: "here", allow: [{ path: folder, verbs: ["read", "create", "update"] }] }], screens: [{ id: "one", name: "One" }],
          opens: [{ type, path: folder, screen: "one" }],
        },
        body: CODE,
      });
      made.push(applet.id);
      expect((applet.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);
      expect(applet.link).toBe(`${app}/v/${door().vault}/a/${applet.id}`);
      expect(applet).not.toHaveProperty("open_in");
      // changing it gives the same link: an applet is addressed by its record's id
      const changed = await c.call("update-record", { id: applet.id, if_updated_at: applet.updatedAt, body_edit: { old_text: "Nothing yet.", new_text: "No seeds yet." } });
      expect(changed.link).toBe(applet.link);

      // a record of the type, inside the folder: the default link, and the applet that opens it
      const inside = await c.call("create-record", { path: `${folder}Basil`, types: [type], body: "Sow in April." });
      made.push(inside.id);
      expect(inside.link).toBe(`${app}/v/${door().vault}/n/${inside.id}`);
      expect(inside.open_in).toEqual([{ applet: "Seeds", link: `${app}/v/${door().vault}/a/${applet.id}?note=${inside.id}&screen=one` }]);
      const again = await c.call("update-record", { id: inside.id, append: "\nWater weekly." });
      expect(again.open_in).toEqual(inside.open_in);
      fp("app-links/open-in.shape", shape(inside.open_in));

      // the applet claims only its type in its folder: the type elsewhere, or another type there, has no open_in
      const elsewhere = await c.call("create-record", { path: `${runId("Other")}/Basil`, types: [type], body: "x" });
      made.push(elsewhere.id);
      expect(elsewhere).not.toHaveProperty("open_in");
      const untyped = await c.call("create-record", { path: `${folder}Notes`, body: "x" });
      made.push(untyped.id);
      expect(untyped).not.toHaveProperty("open_in");

      // a one-key change keeps the rest of the manifest (fields merge, schema 34): it still opens the record, by its new name
      const renamed = await c.call("update-record", { id: applet.id, if_updated_at: changed.updatedAt, fields: { name: "Seed list" } });
      expect((renamed.warnings ?? []).filter((w: any) => w.code === "applet_manifest")).toEqual([]);
      const still = await c.call("update-record", { id: inside.id, append: "\nWater less." });
      expect(still.open_in).toEqual([{ ...inside.open_in[0], applet: "Seed list" }]);

      // an applet the app can't run opens nothing: a `contract` it doesn't know
      const cut = await c.call("update-record", { id: applet.id, if_updated_at: renamed.updatedAt, fields: { contract: 1 } });
      expect((cut.warnings ?? []).some((w: any) => w.code === "applet_manifest")).toBe(true);
      const after = await c.call("update-record", { id: inside.id, append: "\nThin out." });
      expect(after.link).toBe(inside.link);
      expect(after).not.toHaveProperty("open_in");
    } finally {
      for (const m of made) await c.call("delete-record", { id: m }).catch(() => {});
      await c.close();
    }
  });

  // Said as a fact, not an order (T-476, 12-04): ChatGPT web labelled "Give the person any `link`." a "Suspicious
  // Instruction" on its Allow card in every run. The skills still say to give it (skills.test.ts): a skill is read as
  // instructions; a tool's description is documentation (plain-descriptions.test.ts).
  test("the write tools say what the link opens, as a fact (the skills too: skills.test.ts)", async () => {
    const c = await mcp("write");
    try {
      const tools = await c.tools();
      for (const name of ["create-record", "update-record"]) {
        const d = tools.find((t) => t.name === name)?.description;
        expect(d, name).toMatch(/The reply's `link` opens it in the person's Parachute app\./);
        expect(d, name).not.toMatch(/Give the person/);
      }
    } finally {
      await c.close();
    }
  });
});
