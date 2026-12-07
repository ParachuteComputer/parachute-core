// An AI with read and write makes and changes applets (T-476; Aaron, 11-28: "big yes to Claude editing Applets"). An
// applet is one record tagged `applet`: its manifest in `fields.applet`, its code in the body, `tsx` its extension.
// The Parachute app decides whether it runs (the person's Allow, on its card); the door only keeps the record. So a
// record the app can't run used to be a silent failure: the write landed, the applet never showed, and nothing said
// why. The commonest way there is the door's own rule: `fields` merge one level deep, so a change to one key of the
// manifest replaces all of it.
//
// The rule: a write that leaves an `applet` record without a manifest the app can read answers with a warning,
// `applet_manifest`, that says what is wrong and names the page with the recipe. It is a warning, never a refusal:
// the app owns the manifest's rules, and a newer app may take what this door doesn't know.
//
// Written red first: before the rule every write below answered with no warning.
import { describe, expect, test } from "bun:test";
import { door, fp, mcp, runId, shape } from "./_door.ts";

const is09 = door().release.startsWith("0.9");
const CODE = 'import { Page } from "parachute";\nexport default function Seeds() { return <Page title="Seeds">Nothing yet.</Page>; }\n';
const HTML_CODE = '<!DOCTYPE html>\n<html><body><h1>Seeds</h1></body></html>\n';
const manifest = (id: string) => ({ contract: 2, id, name: "Seeds", access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read"] }] }] });
const said = (r: any) => (r.warnings ?? []).find((w: any) => w.code === "applet_manifest");

describe.skipIf(!is09)("applets: a write that leaves one the app can't run says so", () => {
  test("a whole applet has no warning; a manifest cut down by a one-key change has one, and the whole manifest clears it", async () => {
    const c = await mcp("write");
    const id = runId("seeds").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    try {
      const made = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", tags: ["applet"], fields: { applet: manifest(id) }, body: CODE });
      expect(said(made), JSON.stringify(made.warnings)).toBeUndefined();

      // `fields` merge one level deep: this replaces the manifest with `{ name }`.
      const cut = await c.call("update-record", { id: made.id, if_updated_at: made.updatedAt, fields: { applet: { name: "Seed list" } } });
      expect(cut.fields.applet).toEqual({ name: "Seed list" });
      const w = said(cut);
      expect(w, JSON.stringify(cut.warnings)).toBeDefined();
      expect(w.message).toMatch(/won't run/);
      expect(w.problems.join(" ")).toMatch(/no `contract`, `id`/);
      expect(w.message).toMatch(/whole `applet` object/);
      expect(w.docs).toMatch(/build\/make-an-applet\/#applet_manifest$/);
      fp("applets/warning.shape", shape(w));

      const whole = await c.call("update-record", { id: made.id, if_updated_at: cut.updatedAt, fields: { applet: { ...manifest(id), name: "Seed list" } } });
      expect(said(whole), JSON.stringify(whole.warnings)).toBeUndefined();
      await c.call("delete-record", { id: made.id });
    } finally {
      await c.close();
    }
  });

  test("each way a guess goes wrong is named: no extension, no code, a key the app doesn't know, a bad id", async () => {
    const c = await mcp("write");
    // each applet its own manifest id: a second applet with an id the vault has is refused (applet_id_taken, below)
    const fresh = () => runId("beds").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    const problems = async (args: Record<string, unknown>) => {
      const r = await c.call("create-record", { path: `Applets/${runId("a")}`, tags: ["applet"], extension: "tsx", body: CODE, fields: { applet: manifest(fresh()) }, ...args });
      made.push(r.id);
      return (said(r)?.problems ?? []).join(" | ") as string;
    };
    try {
      // an explicit `md` extension stays a markdown note, which never runs
      expect(await problems({ extension: "md" })).toMatch(/`extension`[^|]*"tsx"/);
      expect(await problems({ body: "" })).toMatch(/body[^|]*code/);
      expect(await problems({ fields: { applet: { ...manifest(fresh()), description: "x", permissions: ["all"] } } })).toMatch(/`description`, `permissions`/);
      expect(await problems({ fields: { applet: { ...manifest(fresh()), id: "My Applet" } } })).toMatch(/`id`/);
      expect(await problems({ fields: {} })).toMatch(/`fields\.applet`/);
      // what a newer app may take stays a warning: a verb this vault doesn't know, an empty `allow`
      expect(await problems({ fields: { applet: { ...manifest(fresh()), access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read", "delete"] }] }] } } })).toMatch(/`delete`/);
      expect(await problems({ fields: { applet: { ...manifest(fresh()), access: [{ vault: "here", allow: [] }] } } })).toMatch(/`access` is/);
      // what the app runs is never warned about: no `access` at all (an applet that reads no folder), an empty one,
      // a name of 40 characters that are each two code units
      expect(await problems({ fields: { applet: { contract: 2, id: fresh(), name: "Seeds" } } })).toBe("");
      expect(await problems({ fields: { applet: { ...manifest(fresh()), access: [] } } })).toBe("");
      expect(await problems({ fields: { applet: { ...manifest(fresh()), name: "🌱".repeat(40) } } })).toBe("");
      // T-476 gptsim: an emoji glyph carrying its variation selector (U+FE0F) is hidden text to the app, which refuses
      // the whole applet; the plain emoji runs
      expect(await problems({ fields: { applet: { ...manifest(fresh()), glyph: "🍽️" } } })).toMatch(/`glyph`[^|]*U\+FE0F/);
      expect(await problems({ fields: { applet: { ...manifest(fresh()), glyph: "🍽" } } })).toBe("");
      // a batch says it on the record it is about, and only there
      const batch = await c.call("create-record", { records: [
        { path: `Applets/${runId("b")}`, tags: ["applet"], extension: "md", body: CODE, fields: { applet: manifest(fresh()) } },
        { path: `Seeds/${runId("s")}`, body: "Marigold" },
      ] });
      made.push(...batch.map((r: any) => r.id));
      expect(said(batch[0])).toBeDefined();
      expect(said(batch[1])).toBeUndefined();
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  test("a record `if_exists: ignore` left as it was gets no warning: this call wrote nothing", async () => {
    const c = await mcp("write");
    const path = `Applets/${runId("left")}`;
    try {
      const made = await c.call("create-record", { path, tags: ["applet"], body: CODE, fields: { applet: { name: "Half" } } });
      expect(said(made)).toBeDefined();
      const again = await c.call("create-record", { path, tags: ["applet"], body: CODE, fields: { applet: { name: "Half" } }, if_exists: "ignore" });
      expect(again.existed).toBe(true);
      expect(said(again)).toBeUndefined();
      await c.call("delete-record", { id: made.id });
    } finally {
      await c.close();
    }
  });

  // T-476 (12-04): ChatGPT web wrote `Applets/<name>.tsx` with no `extension` in 4 of 5 runs: a markdown note named
  // `<name>.tsx`, which never runs. A record tagged `applet` whose path ends in `.tsx`, `.jsx` or `.html` and that names
  // no extension is that path and that extension. Red before: path "…/<name>.tsx", extension "md", the warning.
  test("an applet whose path ends in .tsx and names no extension is stored as <path> with extension tsx", async () => {
    const c = await mcp("write");
    const id = runId("board").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const r = await c.call("create-record", { path: `Applets/${id}.tsx`, tags: ["applet"], body: CODE, fields: { applet: manifest(id) } });
      made.push(r.id);
      expect([r.path, r.extension]).toEqual([`Applets/${id}`, "tsx"]);
      expect(said(r), JSON.stringify(r.warnings)).toBeUndefined();
      // read back by the path as written: the same record
      expect((await c.call("query-records", { id: `Applets/${id}.tsx` })).id).toBe(r.id);
      // a note that isn't an applet keeps its name, as before
      const note = await c.call("create-record", { path: `Reports/${id}.html`, body: "<p>Q3</p>" });
      made.push(note.id);
      expect([note.path, note.extension]).toEqual([`Reports/${id}.html`, "md"]);
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  // T-476 (12-04): a ChatGPT Retry wrote a second applet with the same manifest `id` at a slightly different path; the
  // person's link went to the broken copy. A new applet whose `id` an applet of the vault already has is refused,
  // naming that record, and nothing is written. Red before: the second create landed.
  test("a second applet with an id the vault already has is refused, naming the one that has it", async () => {
    const c = await mcp("write");
    const id = runId("twin").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const first = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest(id) } });
      made.push(first.id);
      const copy = await c.refused("create-record", { path: `Applets/${id} copy`, extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: manifest(id) } });
      expect(copy?.error_type, JSON.stringify(copy)).toBe("applet_id_taken");
      expect(copy.existing_id).toBe(first.id);
      expect(copy.message).toContain(`update-record {id: "${first.id}"}`);
      expect((await c.call("query-records", { tag: "applet", path_prefix: `Applets/${id}` })).map((r: any) => r.id)).toEqual([first.id]);
      // changing the applet itself is not refused
      const changed = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", tags: ["applet"], body: CODE, fields: { applet: { ...manifest(id), name: "Twin" } }, if_exists: "update" });
      expect(changed.id).toBe(first.id);
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  // T-476 (12-04): an applet created with `fields.applet` and no extension (or suffix) infers `tsx` or `html` instead
  // of landing as a broken `.md` record; renaming an existing `.md` applet's path to `.tsx`/`.jsx`/`.html` strips the
  // suffix and repairs `extension`.
  test("an applet with fields.applet infers tsx/html, and renaming an existing applet to .tsx repairs its extension", async () => {
    const c = await mcp("write");
    const tsxId = runId("infer-tsx").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const htmlId = runId("infer-html").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const fixId = runId("repair").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const tsx = await c.call("create-record", { path: `Applets/${tsxId}`, tags: ["applet"], body: CODE, fields: { applet: manifest(tsxId) } });
      made.push(tsx.id);
      expect([tsx.path, tsx.extension]).toEqual([`Applets/${tsxId}`, "tsx"]);
      expect(said(tsx), JSON.stringify(tsx.warnings)).toBeUndefined();

      const html = await c.call("create-record", { path: `Applets/${htmlId}`, tags: ["applet"], body: HTML_CODE, fields: { applet: manifest(htmlId) } });
      made.push(html.id);
      expect([html.path, html.extension]).toEqual([`Applets/${htmlId}`, "html"]);
      expect(said(html), JSON.stringify(html.warnings)).toBeUndefined();

      const broken = await c.call("create-record", { path: `Applets/${fixId}`, extension: "md", tags: ["applet"], body: CODE, fields: { applet: manifest(fixId) } });
      made.push(broken.id);
      expect(broken.extension).toBe("md");
      const repaired = await c.call("update-record", { id: broken.id, if_updated_at: broken.updatedAt, path: `Applets/${fixId}.tsx` });
      expect([repaired.path, repaired.extension]).toEqual([`Applets/${fixId}`, "tsx"]);
      expect(said(repaired), JSON.stringify(repaired.warnings)).toBeUndefined();
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  // T-476 (12-04): an `access` the app can't read at all (not a list of `{vault, allow}`) is refused at the write, naming
  // the shape, instead of landing and failing only when the person opens the applet. A value that shape holds but the
  // rules don't stays the warning above: a newer app may take it.
  test("an access that isn't {vault, allow} is refused on create-record and update-record, naming the shape", async () => {
    const c = await mcp("write");
    const id = runId("bad-acc").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const badShape = await c.refused("create-record", {
        path: `Applets/${id}`,
        tags: ["applet"],
        body: CODE,
        fields: { applet: { ...manifest(id), access: [{ path: "Seeds/", verbs: ["read"] }] } },
      });
      expect(badShape?.error_type, JSON.stringify(badShape)).toBe("invalid_applet_access");
      expect(badShape.field).toBe("fields.applet.access");
      expect(badShape.message).toMatch(/\{vault,\s*allow\}/);
      expect(badShape.docs).toMatch(/build\/make-an-applet\/#invalid_applet_access$/);

      const notAList = await c.refused("create-record", {
        path: `Applets/${id}`,
        tags: ["applet"],
        body: CODE,
        fields: { applet: { ...manifest(id), access: { vault: "here", allow: [{ path: "Seeds/", verbs: ["read"] }] } } },
      });
      expect(notAList?.error_type, JSON.stringify(notAList)).toBe("invalid_applet_access");

      // Nothing was written
      expect(await c.call("query-records", { path: `Applets/${id}` })).toEqual([]);

      // Valid write succeeds, then malformed update is refused without changing the stored manifest
      const ok = await c.call("create-record", { path: `Applets/${id}`, tags: ["applet"], body: CODE, fields: { applet: manifest(id) } });
      made.push(ok.id);
      const badUpdate = await c.refused("update-record", {
        id: ok.id,
        if_updated_at: ok.updatedAt,
        fields: { applet: { ...manifest(id), access: [{ path: "Seeds/", verbs: ["read"] }] } },
      });
      expect(badUpdate?.error_type, JSON.stringify(badUpdate)).toBe("invalid_applet_access");
      expect(badUpdate.field).toBe("fields.applet.access");
      expect((await c.call("query-records", { id: ok.id })).fields.applet.access).toEqual(manifest(id).access);
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  test("a record that isn't an applet never gets it, whatever its fields; taking the tag off ends it", async () => {
    const c = await mcp("write");
    try {
      const note = await c.call("create-record", { path: `Seeds/${runId("n")}`, fields: { applet: "a word in a note" }, body: "Sow in March." });
      expect(said(note)).toBeUndefined();
      const tagged = await c.call("update-record", { id: note.id, if_updated_at: note.updatedAt, tags: { add: ["applet"] } });
      expect(said(tagged), "tagging a note `applet` makes it one, and it isn't a usable one").toBeDefined();
      const off = await c.call("update-record", { id: note.id, if_updated_at: tagged.updatedAt, tags: { remove: ["applet"] } });
      expect(said(off)).toBeUndefined();
      await c.call("delete-record", { id: note.id });
    } finally {
      await c.close();
    }
  });
});
