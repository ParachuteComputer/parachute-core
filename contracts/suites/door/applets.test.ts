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
      expect(w.docs).toMatch(/build\/make-an-applet/);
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
    const id = runId("beds").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    const problems = async (args: Record<string, unknown>) => {
      const r = await c.call("create-record", { path: `Applets/${runId("a")}`, tags: ["applet"], extension: "tsx", body: CODE, fields: { applet: manifest(id) }, ...args });
      made.push(r.id);
      return (said(r)?.problems ?? []).join(" | ") as string;
    };
    try {
      // the default extension is `md`: a markdown note, which never runs
      expect(await problems({ extension: undefined })).toMatch(/`extension`[^|]*"tsx"/);
      expect(await problems({ body: "" })).toMatch(/body[^|]*code/);
      expect(await problems({ fields: { applet: { ...manifest(id), description: "x", permissions: ["all"] } } })).toMatch(/`description`, `permissions`/);
      expect(await problems({ fields: { applet: { ...manifest(id), id: "My Applet" } } })).toMatch(/`id`/);
      expect(await problems({ fields: {} })).toMatch(/`fields\.applet`/);
      expect(await problems({ fields: { applet: { ...manifest(id), access: [{ vault: "here", allow: [{ path: "Seeds/", verbs: ["read", "delete"] }] }] } } })).toMatch(/`delete`/);
      expect(await problems({ fields: { applet: { ...manifest(id), access: [{ vault: "here", allow: [] }] } } })).toMatch(/`access` is/);
      // what the app runs is never warned about: no `access` at all (an applet that reads no folder), an empty one,
      // a name of 40 characters that are each two code units
      expect(await problems({ fields: { applet: { contract: 2, id, name: "Seeds" } } })).toBe("");
      expect(await problems({ fields: { applet: { ...manifest(id), access: [] } } })).toBe("");
      expect(await problems({ fields: { applet: { ...manifest(id), name: "🌱".repeat(40) } } })).toBe("");
      // T-476 gptsim: an emoji glyph carrying its variation selector (U+FE0F) is hidden text to the app, which refuses
      // the whole applet; the plain emoji runs
      expect(await problems({ fields: { applet: { ...manifest(id), glyph: "🍽️" } } })).toMatch(/`glyph`[^|]*U\+FE0F/);
      expect(await problems({ fields: { applet: { ...manifest(id), glyph: "🍽" } } })).toBe("");
      // a batch says it on the record it is about, and only there
      const batch = await c.call("create-record", { records: [
        { path: `Applets/${runId("b")}`, tags: ["applet"], body: CODE, fields: { applet: manifest(id) } },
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
