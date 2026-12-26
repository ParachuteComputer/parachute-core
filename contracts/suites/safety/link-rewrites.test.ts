// When the vault rewrites the words of a record's links (a rename, a tag rename, `links.point`, `links.remove`), the
// links stay what they were:
//  - a link a tag-scoped key wrote still never points at a record that key can't see, after the record it named is
//    renamed (D1: the row keeps its writer's scope);
//  - nor does anyone's link after a scoped key renames its target to a path that reads as such a record;
//  - but such a link is still its writer's: restored, it goes back to its own record, whatever the renaming key sees by then;
//  - two keys' links that come to the same words point only at a record both can see;
//  - a key held to a root (`dev.example.app`) that names no type itself is still known when its links come back;
//  - `[[_tags/old]]` still points at its record after the tag is renamed;
//  - `links.point` in a table row escapes the pipe, so the row keeps its cells, and the link holds;
//  - `links.point` at a record whose path would end the link early (`]]`), or whose title goes to another record, writes nothing;
//  - `links.remove` and `links.point` leave sample links in code as they are.
// Fixed in packages/vault (core/src/link-rewrites.ts, link-writes.ts, markdown-ranges.ts). Mutants "rename-drops-link-scope", "rename-lends-link-scope", "renamer-counts-as-writer", "point-title-as-id",
// "tag-rename-leaves-link-rows", "point-breaks-table", "point-injects-link", "point-takes-anothers-row", "pipe-row-takes-anothers-view", "shared-row-forgets-a-key", "root-key-forgotten" and "remove-edits-code" put the bugs back.
import { describe, expect, test } from "bun:test";
import { enc, operator, pass, rest, runId, services } from "../lib.ts";
import { note } from "./_lib.ts";
import { linkEdges } from "../_links.ts";

const s = services();
const op = operator();
const R = runId("lrw").replace(/-/g, "");

async function targets(id: string): Promise<string[]> {
  const r = await op.get(`/notes/${enc(id)}?include_links=true`);
  expect(r.status).toBe(200);
  return linkEdges(id, r.body.links).flatMap((e) => (e.sourceId === id && e.targetId ? [e.targetId] : []));
}
const content = async (id: string): Promise<string> => (await op.get(`/notes/${enc(id)}`)).body.content;
async function patch(id: string, body: Record<string, unknown>): Promise<void> {
  const r = await op.patch(`/notes/${enc(id)}`, { force: true, ...body });
  expect(r.status).toBe(200);
}

describe("links whose words the vault rewrites", () => {
  test("a scoped key's link, renamed along with its target, never points at a record the key can't see", async () => {
    const MINE = `${R}mine`;
    const target = await note(`${R}/a/old`, "target", [MINE]);
    const w = rest(s.vaultViaHub, await pass({ level: "write", tags: [MINE] }));
    const made = await w.post("/notes", { path: `${R}/a/src`, content: `see [[${R}/a/old]]`, tags: [MINE] });
    expect(made.status).toBe(201);
    const src = made.body.id as string;
    expect(await targets(src)).toEqual([target]);

    await patch(target, { path: `${R}/a/new` });
    expect(await content(src)).toBe(`see [[${R}/a/new]]`);
    expect(await targets(src)).toEqual([target]);

    // The record goes, and one the key can't see takes its path.
    expect((await op.del(`/notes/${enc(target)}`)).status).toBe(200);
    await note(`${R}/a/new`, "hidden", [`${R}other`]);
    expect(await targets(src)).toEqual([]);
  });

  test("a scoped key's rename can't turn someone's link to a record the key can't see (a path that ends or cuts the link)", async () => {
    const MINE = `${R}mine4`;
    const w = rest(s.vaultViaHub, await pass({ level: "write", tags: [MINE] }));
    for (const [i, more] of ["]] [[x", "#x", "|x"].entries()) {
      const H = `${R}/n${i}/hidden`;
      const hidden = await note(H, "hidden", [`${R}other4`]);
      const target = await note(`${R}/n${i}/old`, "target", [MINE]);
      const src = await note(`${R}/n${i}/src`, `[[${R}/n${i}/old]]`, [MINE]);
      expect(await targets(src)).toEqual([target]);
      const r = await w.patch(`/notes/${enc(target)}`, { force: true, path: `${H}${more}` });
      expect(r.status, JSON.stringify(r.body)).toBe(200);
      expect(await targets(src), `renamed to …hidden${more}`).not.toContain(hidden);
    }
    // A path that does name the renamed record, by a name a hidden record shares: once the renamed one is gone.
    const name = `${R}shared`;
    const hidden = await note(`${R}/s/a/${name}`, "hidden", [`${R}other4`]);
    const target = await note(`${R}/s/old`, "target", [MINE]);
    const src = await note(`${R}/s/src`, `[[${R}/s/old]]`, [MINE]);
    expect((await w.patch(`/notes/${enc(target)}`, { force: true, path: name })).status).toBe(200);
    expect(await targets(src)).toEqual([target]);
    expect((await w.del(`/notes/${enc(target)}`)).status).toBe(200);
    expect((await w.patch(`/notes/${enc(src)}`, { force: true, append: " ." })).status).toBe(200);
    expect(await targets(src)).not.toContain(hidden);
  });

  test("the owner's link a scoped key's rename reworded is still the owner's: restored, it goes back to its record", async () => {
    const MINE = `${R}mine5`;
    const w = rest(s.vaultViaHub, await pass({ level: "write", tags: [MINE] }));
    const target = await note(`${R}/ow/old`, "target", [MINE]);
    const src = await note(`${R}/ow/src`, `[[${R}/ow/old]]`, [`${R}other5`]);
    expect((await w.patch(`/notes/${enc(target)}`, { force: true, path: `${R}/ow/new` })).status).toBe(200);
    expect(await content(src)).toBe(`[[${R}/ow/new]]`);
    // The owner files the record as something else, out of the key's view.
    await patch(target, { tags: { add: [`${R}other5`], remove: [MINE] } });
    expect(await targets(src)).toEqual([target]);
    for (const id of [src, target]) {
      expect((await op.del(`/notes/${enc(id)}`)).status).toBe(200);
      const versions = (await op.get(`/notes/${enc(id)}/versions`)).body.versions as { version_ix: number }[];
      const last = Math.max(...versions.map((v) => v.version_ix));
      expect((await op.post(`/notes/${enc(id)}/restore`, { version_ix: last })).status).toBe(200);
      expect(await targets(src), id === src ? "its own record restored" : "the record it points at restored").toEqual([target]);
    }
  });

  test("a key held to a root with no type of its own is still that key: its link is restored in its view, and heals", async () => {
    const root = `${R}.example`;
    const w = rest(s.vaultViaHub, await pass({ level: "write", tags: [root] }));
    const later = await note(`${R}/root/x`, "seen, for now", [`${root}/thing`]);
    const made = await w.post("/notes", { path: `${R}/root/src`, content: `[[${R}/root/x]] [[${R}/root/y]]`, tags: [`${root}/thing`] });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const src = made.body.id as string;
    expect(await targets(src)).toEqual([later]);
    const y = await note(`${R}/root/y`, "seen", [`${root}/thing`]);
    expect((await targets(src)).sort()).toEqual([later, y].sort());
    // Out of the key's view, then the record with the link goes and the owner brings it back.
    await patch(later, { tags: { add: [`${R}other`], remove: [`${root}/thing`] } });
    expect((await op.del(`/notes/${enc(src)}`)).status).toBe(200);
    expect((await op.post(`/notes/${enc(src)}/restore`, { version_ix: 0 })).status).toBe(200);
    expect(await targets(src)).toEqual([y]);
  });

  test("two keys' links a rename brings to the same words don't point at a record one of the keys can't see", async () => {
    const [BOTH, A, B] = [`${R}both`, `${R}onlya`, `${R}onlyb`];
    const target = await note(`${R}/m/old`, "b's", [B]);
    const a = rest(s.vaultViaHub, await pass({ level: "write", tags: [BOTH, A] }));
    const b = rest(s.vaultViaHub, await pass({ level: "write", tags: [BOTH, B] }));
    const made = await a.post("/notes", { path: `${R}/m/src`, content: `[[${R}/m/new]]`, tags: [BOTH] });
    expect(made.status).toBe(201);
    const src = made.body.id as string;
    expect((await b.patch(`/notes/${enc(src)}`, { force: true, append: ` [[${R}/m/old]]` })).status).toBe(200);
    expect(await targets(src)).toEqual([target]);
    await patch(target, { path: `${R}/m/new` });
    expect(await content(src)).toBe(`[[${R}/m/new]] [[${R}/m/new]]`);
    expect(await targets(src)).toEqual([]);
    // Nor at a later one, only the other can't see; one both can see is found.
    for (const [tag, found] of [[A, false], [BOTH, true]] as const) {
      expect((await op.del(`/notes/${enc((await op.get(`/notes/${enc(`${R}/m/new`)}`)).body.id)}`)).status).toBe(200);
      const next = await note(`${R}/m/new`, "next", [tag]);
      expect(await targets(src)).toEqual(found ? [next] : []);
    }
  });

  test("a tag rename's [[_tags/...]] links follow the text", async () => {
    await note(`${R}/t/tagged`, "x", [`${R}tag`]);
    const about = await note(`_tags/${R}tag`, "about it", []);
    const src = await note(`${R}/t/src`, `[[_tags/${R}tag]]`, []);
    expect(await targets(src)).toEqual([about]);
    const r = await op.post(`/tags/${enc(`${R}tag`)}/rename`, { new_name: `${R}job` });
    expect(r.status).toBe(200);
    expect(await content(src)).toBe(`[[_tags/${R}job]]`);
    // The link is known by its new words: the old ones name no link here, so removing them takes nothing away.
    await patch(src, { links: { remove: [{ target: `_tags/${R}tag` }] } });
    expect(await targets(src)).toEqual([about]);
  });

  test("links.point in a table row escapes the pipe and the link holds; outside one it doesn't", async () => {
    const target = await note(`${R}/p/target`, "t", []);
    const table = (cell: string) => `| a | b |\n|---|---|\n| ${cell} | baz |\n`;
    const src = await note(`${R}/p/src`, `${table("[[foo bar]]")}\n[[foo bar]]`, []);
    await patch(src, { links: { point: [{ words: "foo bar", target: `${R}/p/target` }] } });
    expect(await content(src)).toBe(`${table(`[[${R}/p/target\\|foo bar]]`)}\n[[${R}/p/target|foo bar]]`);
    const only = await note(`${R}/p/only`, table("[[foo bar]]"), []);
    await patch(only, { links: { point: [{ words: "foo bar", target: `${R}/p/target` }] } });
    expect(await targets(only)).toEqual([target]);
  });

  test("a scoped key that removes someone's link and points its own at the same record gets a link in its own view", async () => {
    const MINE = `${R}mine2`;
    const T = `${R}/o/target`;
    const target = await note(T, "t", [MINE]);
    const src = await note(`${R}/o/src`, `[[${T}]] and [[w]]`, [MINE]);
    const w = rest(s.vaultViaHub, await pass({ level: "write", tags: [MINE] }));
    const r = await w.patch(`/notes/${enc(src)}`, { force: true, links: { remove: [{ target: T }], point: [{ words: "w", target: T }] } });
    expect(r.status).toBe(200);
    expect(await targets(src)).toEqual([target]);
    expect((await op.del(`/notes/${enc(target)}`)).status).toBe(200);
    await note(T, "hidden", [`${R}other2`]);
    expect(await targets(src)).toEqual([]);
  });

  test("a scoped key's [[X\\|label]] in place of another key's [[X\\]] stays in its own view", async () => {
    const MINE = `${R}mine3`;
    const THEIRS = `${R}theirs3`;
    const H = `${R}/k/hidden`;
    const hidden = await note(H, "h", [THEIRS]);
    const wide = rest(s.vaultViaHub, await pass({ level: "write", tags: [MINE, THEIRS] }));
    const made = await wide.post("/notes", { path: `${R}/k/src`, content: `[[${H}\\]]`, tags: [MINE] });
    expect(made.status).toBe(201);
    const src = made.body.id as string;
    const narrow = rest(s.vaultViaHub, await pass({ level: "write", tags: [MINE] }));
    expect((await narrow.patch(`/notes/${enc(src)}`, { force: true, content: `[[${H}\\|x]]` })).status).toBe(200);
    expect(await targets(src)).not.toContain(hidden);
  });

  test("links.point at a record whose path holds `]]` writes no second link: the text stays, with a warning", async () => {
    const other = await note(`${R}/i/other`, "o", []);
    const path = `${R}/i/x]] [[${R}/i/other`;
    const target = await note(path, "t", []);
    const src = await note(`${R}/i/src`, "[[foo bar]]", []);
    const r = await op.patch(`/notes/${enc(src)}`, { force: true, links: { point: [{ words: "foo bar", target }] } });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body.warnings)).toContain("link_not_pointed");
    expect(await content(src)).toBe("[[foo bar]]");
    expect(await targets(src)).not.toContain(other);
  });

  test("links.point at a record whose title is its own id, and another record's path, leaves the text: it would go to the other", async () => {
    const id = `01JF3Q8Z9X${[...crypto.getRandomValues(new Uint8Array(16))].map((b) => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[b & 31]).join("")}`;
    const made = await op.post("/notes", { id, content: `# ${id}\n` });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const other = await note(id, "o", []);
    const src = await note(`${R}/id/src`, "[[foo bar]]", []);
    const r = await op.patch(`/notes/${enc(src)}`, { force: true, links: { point: [{ words: "foo bar", target: id }] } });
    expect(r.status).toBe(200);
    expect(JSON.stringify(r.body.warnings)).toContain("link_not_pointed");
    expect(await content(src)).toBe("[[foo bar]]");
    expect(await targets(src)).not.toContain(other);
  });

  test("links.remove takes the real link and leaves samples in code", async () => {
    const T = `${R}/r/target`;
    await note(T, "t", []);
    const code = `\`[[${T}]]\` \`\`a \` [[${T}]]\`\`\n\n\`\`\`\n[[${T}]]\n\`\`\`\n\n~~~\n[[${T}|x]]\n~~~\n\n    [[${T}]]\n`;
    const src = await note(`${R}/r/src`, `[[${T}|real]] ${code}`, []);
    await patch(src, { links: { remove: [{ target: T }] } });
    expect(await content(src)).toBe(`real ${code}`);
    expect(await targets(src)).toEqual([]);
  });
});
