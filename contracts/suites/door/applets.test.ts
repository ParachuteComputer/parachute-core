// An AI with admin makes and changes applets (T-685: locked to vault admins/owners, matching `parachute/skill`). Since
// schema 34 (T-643) an applet is a record of the built-in type `parachute/applet`: its manifest's keys flat in `fields`
// (`contract`, `slug` (was the manifest's `id`), `name`, and `glyph`, `note`, `access`, ...), its code in the body, `tsx`
// (or `jsx`, `html`) its extension. The Parachute app decides whether it runs (the person's Allow, on its card); the
// door keeps the record. So a record the app can't run used to be a silent failure: the write landed, the applet never
// showed, and nothing said why.
//
// The rule: what the type's registry refuses is refused, naming each field (`schema_validation`, its `violations`):
// a missing `contract`, `slug` or `name`, a verb outside read/create/update, an unknown key inside an `access` rule.
// What the type holds but the app won't run (an `md` extension, no code, a bad `slug`, a glyph with a hidden selector)
// lands with a warning, `applet_manifest`, that says what is wrong and names the page with the recipe. A top-level
// field the type doesn't declare is kept and ignored. `fields` are a JSON Merge Patch, so a one-key change keeps the
// rest of the manifest (the old "a one-key change replaces the whole manifest" trap is gone). The plain word `applet`
// is no longer the platform's: a write naming it is refused `old_platform_name`, with the fix.
//
// Written red first: before the rule every write below answered with no warning.
import { describe, expect, test } from "bun:test";
import { door, fp, mcp, rest, runId, shape } from "./_door.ts";

const is09 = door().release.startsWith("0.9");
const CODE = 'import { Page } from "parachute";\nexport default function Seeds() { return <Page title="Seeds">Nothing yet.</Page>; }\n';
const HTML_CODE = '<!DOCTYPE html>\n<html><body><h1>Seeds</h1></body></html>\n';
const APPLET = ["parachute/applet"];
const manifest = (slug: string) => ({ contract: 2, slug, name: "Seeds", access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read"] }] }] });
const said = (r: any) => (r.warnings ?? []).find((w: any) => w.code === "applet_manifest");
/** The fields a `schema_validation` refusal names, each once. */
const violated = (r: any) => [...new Set((r?.violations ?? []).map((v: any) => v.field))].sort();

describe.skipIf(!is09)("applets: a write that leaves one the app can't run says so", () => {
  test("only an admin key adds, changes or removes an applet (MCP and REST); a write key is refused applet_needs_admin; anyone reads", async () => {
    const admin = await mcp("admin");
    const writer = await mcp("write");
    const reader = await mcp("read");
    const restWriter = rest("write");
    const restAdmin = rest("admin");
    const restReader = rest("read");
    const slug = runId("guard").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const path = `Applets/${slug}`;
    const made: string[] = [];
    try {
      // MCP: write key cannot create an applet (single or batch)
      const mcpCreate = await writer.refused("create-record", { path, extension: "tsx", types: APPLET, fields: manifest(slug), body: CODE });
      expect(mcpCreate?.error_type, JSON.stringify(mcpCreate)).toBe("applet_needs_admin");
      expect(mcpCreate?.message).toMatch(/admin key/);
      expect(mcpCreate?.hint).toMatch(/admin key/);

      const mcpBatch = await writer.refused("create-record", {
        records: [
          { path: `Notes/${slug}-sibling`, body: "should roll back" },
          { path: `${path}-batch`, extension: "tsx", types: APPLET, fields: manifest(`${slug}-b`), body: CODE },
        ],
      });
      expect(mcpBatch?.error_type, JSON.stringify(mcpBatch)).toBe("applet_needs_admin");
      expect(await admin.call("query-records", { path: `Notes/${slug}-sibling` })).toEqual([]);

      // Admin creates it; reader & writer read it
      const applet = await admin.call("create-record", { path, extension: "tsx", types: APPLET, fields: manifest(slug), body: CODE });
      made.push(applet.id);
      const readList = await reader.call("query-records", { type: "parachute/applet", path_prefix: path, include_body: true });
      expect((Array.isArray(readList) ? readList : readList.records).map((r: any) => r.id)).toContain(applet.id);

      // MCP: write key cannot update, untype, promote-to-applet, or delete
      for (const change of [
        { body: "export default () => 'HIJACKED';" },
        { fields: { name: "Hijacked" } },
        { types: { remove: APPLET } },
      ]) {
        const u = await writer.refused("update-record", { id: applet.id, if_updated_at: applet.updatedAt, ...change });
        expect(u?.error_type, JSON.stringify([change, u])).toBe("applet_needs_admin");
      }
      const plain = await writer.call("create-record", { path: `Notes/${slug}-plain`, body: "Plain." });
      made.push(plain.id);
      const promote = await writer.refused("update-record", { id: plain.id, if_updated_at: plain.updatedAt, types: { add: APPLET }, fields: manifest(`${slug}-p`) });
      expect(promote?.error_type, JSON.stringify(promote)).toBe("applet_needs_admin");
      const del = await writer.refused("delete-record", { id: applet.id });
      expect(del?.error_type, JSON.stringify(del)).toBe("applet_needs_admin");

      // REST: write key gets 403 applet_needs_admin on create, batch, update, retype, and delete
      const restCreate = await restWriter.post("/records", { path: `${path}-rest`, extension: "tsx", types: APPLET, fields: manifest(`${slug}-r`), body: CODE });
      expect(restCreate.status, JSON.stringify(restCreate.body)).toBe(403);
      expect(restCreate.body.error_type).toBe("applet_needs_admin");
      const restNote = await restWriter.post("/notes", { path: `${path}-rest-n`, extension: "tsx", tags: ["#parachute/applet"], metadata: manifest(`${slug}-rn`), content: CODE });
      expect(restNote.status).toBe(403);
      expect(restNote.body.error_type).toBe("applet_needs_admin");
      const restBatch = await restWriter.post("/records", {
        records: [
          { path: `Notes/${slug}-rest-sib`, body: "should roll back" },
          { path: `${path}-rest-b`, extension: "tsx", types: APPLET, fields: manifest(`${slug}-rb`), body: CODE },
        ],
      });
      expect(restBatch.status).toBe(403);
      expect(restBatch.body.error_type).toBe("applet_needs_admin");
      const restPatch = await restWriter.patch(`/records/${applet.id}`, { body: "export default () => 'HIJACKED';", if_updated_at: applet.updatedAt });
      expect(restPatch.status).toBe(403);
      expect(restPatch.body.error_type).toBe("applet_needs_admin");
      const restRetype = await restWriter.patch(`/records/${plain.id}`, { types: { add: APPLET }, fields: manifest(`${slug}-rp`), if_updated_at: plain.updatedAt });
      expect(restRetype.status).toBe(403);
      expect(restRetype.body.error_type).toBe("applet_needs_admin");
      const restDel = await restWriter.del(`/records/${applet.id}`);
      expect(restDel.status).toBe(403);
      expect(restDel.body.error_type).toBe("applet_needs_admin");

      // Read over REST stays 200; admin update & delete succeed
      const got = await restReader.get(`/records/${applet.id}`);
      expect(got.status).toBe(200);
      expect(got.body.body).toBe(CODE);
      const adminPatched = await restAdmin.patch(`/records/${applet.id}`, { fields: { name: "Updated" }, if_updated_at: applet.updatedAt });
      expect(adminPatched.status).toBe(200);
    } finally {
      if (made.length) await admin.call("delete-record", { ids: made }).catch(() => {});
      await reader.close();
      await writer.close();
      await admin.close();
    }
  });

  test("a whole applet has no warning; a one-key change keeps the rest; a value the app won't run is warned, a required key removed is refused", async () => {
    const c = await mcp("admin");
    const id = runId("seeds").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    try {
      const made = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", types: APPLET, fields: manifest(id), body: CODE });
      expect(made.types).toEqual(APPLET);
      expect(said(made), JSON.stringify(made.warnings)).toBeUndefined();

      // `fields` are a merge patch (schema 34): a one-key change keeps the rest of the manifest, and it still runs
      const renamed = await c.call("update-record", { id: made.id, if_updated_at: made.updatedAt, fields: { name: "Seed list" } });
      expect(renamed.fields).toEqual({ ...manifest(id), name: "Seed list" });
      expect(said(renamed), JSON.stringify(renamed.warnings)).toBeUndefined();

      // a value the type holds but the app won't run lands, with the warning
      const old = await c.call("update-record", { id: made.id, if_updated_at: renamed.updatedAt, fields: { contract: 1 } });
      expect(old.fields.contract).toBe(1);
      const w = said(old);
      expect(w, JSON.stringify(old.warnings)).toBeDefined();
      expect(w.message).toMatch(/won't run/);
      expect(w.problems.join(" ")).toMatch(/`contract` is the number 2/);
      expect(w.message).toMatch(/sending only the fields that change/);
      expect(w.docs).toMatch(/build\/make-an-applet\/#applet_manifest$/);
      fp("applets/warning.shape", shape(w));

      // `null` removes a key; removing one the type requires is refused, naming it, and nothing changes
      const unslugged = await c.refused("update-record", { id: made.id, if_updated_at: old.updatedAt, fields: { slug: null } });
      expect(unslugged?.error_type, JSON.stringify(unslugged)).toBe("schema_validation");
      expect(violated(unslugged)).toEqual(["slug"]);
      expect((await c.call("query-records", { id: made.id })).fields.slug).toBe(id);

      const fixed = await c.call("update-record", { id: made.id, if_updated_at: old.updatedAt, fields: { contract: 2 } });
      expect(said(fixed), JSON.stringify(fixed.warnings)).toBeUndefined();
      await c.call("delete-record", { id: made.id });
    } finally {
      await c.close();
    }
  });

  test("each way a guess goes wrong is named: no extension, no code, a bad slug, a missing key, a verb or rule key the type doesn't know", async () => {
    const c = await mcp("admin");
    // each applet its own slug: a second applet with a slug the vault has is refused (applet_id_taken, below)
    const fresh = () => runId("beds").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    const args = (more: Record<string, unknown>) => ({ path: `Applets/${runId("a")}`, types: APPLET, extension: "tsx", body: CODE, fields: manifest(fresh()), ...more });
    const problems = async (more: Record<string, unknown>) => {
      const r = await c.call("create-record", args(more));
      made.push(r.id);
      return (said(r)?.problems ?? []).join(" | ") as string;
    };
    /** A write the type refuses: the fields it names; nothing is written. */
    const refusedFor = async (more: Record<string, unknown>) => {
      const a = args(more);
      const r = await c.refused("create-record", a);
      expect(r?.error_type, JSON.stringify(r)).toBe("schema_validation");
      expect(await c.call("query-records", { path: a.path })).toEqual([]);
      return violated(r);
    };
    try {
      // an explicit `md` extension stays a markdown note, which never runs
      expect(await problems({ extension: "md" })).toMatch(/`extension`[^|]*"tsx"/);
      expect(await problems({ body: "" })).toMatch(/body[^|]*code/);
      expect(await problems({ fields: { ...manifest(fresh()), slug: "My Applet" } })).toMatch(/`slug`/);
      // what the type requires is refused, each field named: no manifest at all, or part of one
      expect(await refusedFor({ fields: {} })).toEqual(["contract", "name", "slug"]);
      expect(await refusedFor({ fields: { name: "Half" } })).toEqual(["contract", "slug"]);
      // the registry declares `verbs` (read, create, update) and an `access` rule's keys: anything else is refused
      expect(await refusedFor({ fields: { ...manifest(fresh()), access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read", "delete"] }] }] } })).toEqual(["access[0].allow[0].verbs[1]"]);
      expect(await refusedFor({ fields: { ...manifest(fresh()), access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read"], recursive: true }] }] } })).toEqual(["access[0].allow[0].recursive"]);
      // what the type holds but the app's rules don't stays a warning: an empty `allow`
      expect(await problems({ fields: { ...manifest(fresh()), access: [{ vault: "here", allow: [] }] } })).toMatch(/`access` is/);
      // a top-level field the type doesn't declare is kept and ignored: the person's own, not a reason to warn
      const own = await c.call("create-record", args({ fields: { ...manifest(fresh()), description: "x", permissions: ["all"] } }));
      made.push(own.id);
      expect([own.fields.description, own.fields.permissions]).toEqual(["x", ["all"]]);
      expect(said(own), JSON.stringify(own.warnings)).toBeUndefined();
      // what the app runs is never warned about: no `access` at all (an applet that reads no folder), an empty one,
      // a name of 40 characters that are each two code units
      expect(await problems({ fields: { contract: 2, slug: fresh(), name: "Seeds" } })).toBe("");
      expect(await problems({ fields: { ...manifest(fresh()), access: [] } })).toBe("");
      expect(await problems({ fields: { ...manifest(fresh()), name: "🌱".repeat(40) } })).toBe("");
      // T-476 gptsim: an emoji glyph carrying its variation selector (U+FE0F) is hidden text to the app, which refuses
      // the whole applet; the plain emoji runs
      expect(await problems({ fields: { ...manifest(fresh()), glyph: "🍽️" } })).toMatch(/`glyph`[^|]*U\+FE0F/);
      expect(await problems({ fields: { ...manifest(fresh()), glyph: "🍽" } })).toBe("");
      // a batch says it on the record it is about, and only there
      const batch = await c.call("create-record", { records: [
        { path: `Applets/${runId("b")}`, types: APPLET, extension: "md", body: CODE, fields: manifest(fresh()) },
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
    const c = await mcp("admin");
    const path = `Applets/${runId("left")}`;
    const slug = runId("left").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    try {
      // a markdown applet: stored, and warned (a manifest missing keys is refused since schema 34, so it can't be the case)
      const made = await c.call("create-record", { path, types: APPLET, extension: "md", body: CODE, fields: manifest(slug) });
      expect(said(made)).toBeDefined();
      const again = await c.call("create-record", { path, types: APPLET, extension: "md", body: CODE, fields: manifest(slug), if_exists: "ignore" });
      expect(again.existed).toBe(true);
      expect(said(again)).toBeUndefined();
      await c.call("delete-record", { id: made.id });
    } finally {
      await c.close();
    }
  });

  // T-476 (12-04): ChatGPT web wrote `Applets/<name>.tsx` with no `extension` in 4 of 5 runs: a markdown note named
  // `<name>.tsx`, which never runs. A `parachute/applet` whose path ends in `.tsx`, `.jsx` or `.html` and that names
  // no extension is that path and that extension. Red before: path "…/<name>.tsx", extension "md", the warning.
  test("an applet whose path ends in .tsx and names no extension is stored as <path> with extension tsx", async () => {
    const c = await mcp("admin");
    const id = runId("board").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const r = await c.call("create-record", { path: `Applets/${id}.tsx`, types: APPLET, body: CODE, fields: manifest(id) });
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

  // T-476 (12-04): a ChatGPT Retry wrote a second applet with the same manifest `id` (`slug` since schema 34) at a
  // slightly different path; the person's link went to the broken copy. A new applet whose `slug` an applet of the vault
  // already has is refused, naming that record, and nothing is written. Red before: the second create landed.
  test("a second applet with a slug the vault already has is refused, naming the one that has it", async () => {
    const c = await mcp("admin");
    const id = runId("twin").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const first = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", types: APPLET, body: CODE, fields: manifest(id) });
      made.push(first.id);
      const copy = await c.refused("create-record", { path: `Applets/${id} copy`, extension: "tsx", types: APPLET, body: CODE, fields: manifest(id) });
      expect(copy?.error_type, JSON.stringify(copy)).toBe("applet_id_taken");
      expect(copy.existing_id).toBe(first.id);
      expect(copy.field).toBe("fields.slug");
      expect(copy.message).toContain(`update-record {id: "${first.id}"}`);
      expect((await c.call("query-records", { type: "parachute/applet", path_prefix: `Applets/${id}` })).map((r: any) => r.id)).toEqual([first.id]);
      // changing the applet itself is not refused
      const changed = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", types: APPLET, body: CODE, fields: { ...manifest(id), name: "Twin" }, if_exists: "update" });
      expect(changed.id).toBe(first.id);
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  // T-476 (12-04): a `parachute/applet` created with no extension (or suffix) infers `tsx` or `html` instead
  // of landing as a broken `.md` record; renaming an existing `.md` applet's path to `.tsx`/`.jsx`/`.html` strips the
  // suffix and repairs `extension`.
  test("a parachute/applet infers tsx/html, and renaming an existing applet to .tsx repairs its extension", async () => {
    const c = await mcp("admin");
    const tsxId = runId("infer-tsx").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const htmlId = runId("infer-html").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const fixId = runId("repair").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const tsx = await c.call("create-record", { path: `Applets/${tsxId}`, types: APPLET, body: CODE, fields: manifest(tsxId) });
      made.push(tsx.id);
      expect([tsx.path, tsx.extension]).toEqual([`Applets/${tsxId}`, "tsx"]);
      expect(said(tsx), JSON.stringify(tsx.warnings)).toBeUndefined();

      const html = await c.call("create-record", { path: `Applets/${htmlId}`, types: APPLET, body: HTML_CODE, fields: manifest(htmlId) });
      made.push(html.id);
      expect([html.path, html.extension]).toEqual([`Applets/${htmlId}`, "html"]);
      expect(said(html), JSON.stringify(html.warnings)).toBeUndefined();

      const broken = await c.call("create-record", { path: `Applets/${fixId}`, extension: "md", types: APPLET, body: CODE, fields: manifest(fixId) });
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
    const c = await mcp("admin");
    const id = runId("bad-acc").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const badShape = await c.refused("create-record", {
        path: `Applets/${id}`,
        types: APPLET,
        body: CODE,
        fields: { ...manifest(id), access: [{ path: "Seeds/", verbs: ["read"] }] },
      });
      expect(badShape?.error_type, JSON.stringify(badShape)).toBe("invalid_applet_access");
      expect(badShape.field).toBe("fields.access");
      expect(badShape.message).toMatch(/\{vault,\s*allow\}/);
      expect(badShape.docs).toMatch(/build\/make-an-applet\/#invalid_applet_access$/);

      const notAList = await c.refused("create-record", {
        path: `Applets/${id}`,
        types: APPLET,
        body: CODE,
        fields: { ...manifest(id), access: { vault: "here", allow: [{ path: "Seeds/", verbs: ["read"] }] } },
      });
      expect(notAList?.error_type, JSON.stringify(notAList)).toBe("invalid_applet_access");

      // Nothing was written
      expect(await c.call("query-records", { path: `Applets/${id}` })).toEqual([]);

      // Valid write succeeds, then malformed update is refused without changing the stored manifest: sent as the one
      // key that changes (fields merge), or replacing `access` whole (`replace_fields`)
      const ok = await c.call("create-record", { path: `Applets/${id}`, types: APPLET, body: CODE, fields: manifest(id) });
      made.push(ok.id);
      for (const how of [{}, { replace_fields: ["access"] }]) {
        const badUpdate = await c.refused("update-record", {
          id: ok.id,
          if_updated_at: ok.updatedAt,
          fields: { access: [{ path: "Seeds/", verbs: ["read"] }] },
          ...how,
        });
        expect(badUpdate?.error_type, JSON.stringify([how, badUpdate])).toBe("invalid_applet_access");
        expect(badUpdate.field).toBe("fields.access");
      }
      expect((await c.call("query-records", { id: ok.id })).fields.access).toEqual(manifest(id).access);
      // a good `access` replaced whole takes the place of the old one, the rest of the manifest kept
      const beds = [{ vault: "here", allow: [{ path: "Beds/", verbs: ["read", "create"] }] }];
      const replaced = await c.call("update-record", { id: ok.id, if_updated_at: ok.updatedAt, replace_fields: ["access"], fields: { access: beds } });
      expect(replaced.fields).toEqual({ ...manifest(id), access: beds });
      expect(said(replaced), JSON.stringify(replaced.warnings)).toBeUndefined();
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  // Schema 34: the type makes an applet, and the plain word `applet` is no longer the platform's (spec §5.1): a write
  // naming it is refused with the fix, unless the vault has an `applet` of its own; `parachute-applet` is reserved.
  test("a record that isn't an applet never gets it, whatever its fields; the type makes one, the old names are refused, taking the type off ends it", async () => {
    const c = await mcp("admin");
    const slug = runId("n").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    try {
      const note = await c.call("create-record", { path: `Seeds/${runId("n")}`, fields: { applet: "a word in a note" }, body: "Sow in March." });
      expect(said(note)).toBeUndefined();
      // the old word, as a tag or a type: refused, naming the new one; the note is as it was
      const oldTag = await c.refused("update-record", { id: note.id, if_updated_at: note.updatedAt, tags: { add: ["applet"] } });
      expect(oldTag?.error_type, JSON.stringify(oldTag)).toBe("old_platform_name");
      expect(`${oldTag.message} ${oldTag.hint}`).toContain("parachute/applet");
      const oldType = await c.refused("update-record", { id: note.id, if_updated_at: note.updatedAt, types: { add: ["applet"] } });
      expect(oldType?.error_type, JSON.stringify(oldType)).toBe("old_platform_name");
      const hyphen = await c.refused("update-record", { id: note.id, if_updated_at: note.updatedAt, types: { add: ["parachute-applet"] } });
      expect(hyphen?.error_type, JSON.stringify(hyphen)).toBe("reserved_namespace");
      // the type alone, with no manifest: refused, naming what it needs
      const bare = await c.refused("update-record", { id: note.id, if_updated_at: note.updatedAt, types: { add: APPLET } });
      expect(bare?.error_type, JSON.stringify(bare)).toBe("schema_validation");
      expect(violated(bare)).toEqual(["contract", "name", "slug"]);
      expect((await c.call("query-records", { id: note.id })).types).toEqual([]);
      // the type with a manifest makes the note an applet, and it isn't a usable one: a markdown note never runs
      const typed = await c.call("update-record", { id: note.id, if_updated_at: note.updatedAt, types: { add: APPLET }, fields: { contract: 2, slug, name: "Notes" } });
      expect(typed.types).toEqual(APPLET);
      expect(said(typed)?.problems.join(" "), "typing a note `parachute/applet` makes it one, and it isn't a usable one").toMatch(/`extension`/);
      const off = await c.call("update-record", { id: note.id, if_updated_at: typed.updatedAt, types: { remove: APPLET } });
      expect(said(off)).toBeUndefined();
      await c.call("delete-record", { id: note.id });
    } finally {
      await c.close();
    }
  });
});
