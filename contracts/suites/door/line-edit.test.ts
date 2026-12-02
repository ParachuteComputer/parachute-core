// A record read and edited by line, the way an agent works on a file (T-476; Aaron, 12-01: "an agent can just read a
// few lines of a file, can we do that with our records?"). On every 0.9 door, over MCP and REST:
//   read     query-records {id, lines: {from, to}}   numbered lines and the total, not the whole body
//   search   query-records {id, find}                the lines holding a text, numbered, with context
//   edit     update-record {body_edit: [...]}        several edits in one write, by text or by line range, all or none
//   reply    changed                                 the lines each edit left, numbered; over MCP, instead of the body
// Each write records its writer, as any write does.
import { describe, expect, test } from "bun:test";
import { door, enc, fp, mcp, rest, runId, shape } from "./_door.ts";

const is09 = door().release.startsWith("0.9");
const one = (r: any) => (Array.isArray(r) ? r[0] : r);

/** Forty made-up lines: `line 1` … `line 40`, with `timeout: 3000,` on three of them and a word in two cases. */
const BODY =
  Array.from({ length: 40 }, (_, i) => {
    const n = i + 1;
    if (n === 8 || n === 18 || n === 28) return "  timeout: 3000,";
    if (n === 7) return "const loadConfig = {";
    if (n === 17) return "const syncConfig = {";
    if (n === 27) return "const saveConfig = {";
    if (n === 33) return "Larkspur by the fence";
    if (n === 36) return "more larkspur seed";
    return `line ${n}`;
  }).join("\n") + "\n";
const lines = (s: string) => s.replace(/\n$/, "").split("\n");

async function seeded(c: Awaited<ReturnType<typeof mcp>>, label: string) {
  const path = `line-edit/${runId(label)}`;
  const made = await c.call("create-record", { path, body: BODY });
  const read = one(await c.call("query-records", { id: path, lines: { from: 1, to: 1 } }));
  return { path, updatedAt: made.updatedAt as string, body_rev: read.body_rev as string };
}

describe.skipIf(!is09)("a record by line over MCP", () => {
  test("lines {from, to} returns those lines numbered and the total, not the body", async () => {
    const c = await mcp("write");
    try {
      const { path } = await seeded(c, "read");
      const r = one(await c.call("query-records", { id: path, lines: { from: 16, to: 19 } }));
      expect(r.lines).toEqual({ from: 16, to: 19, total: 40, text: "16\tline 16\n17\tconst syncConfig = {\n18\t  timeout: 3000,\n19\tline 19" });
      expect(r.body).toBeUndefined();
      expect(r.content).toBeUndefined();
      // what an edit by line needs comes with the lines
      expect(typeof r.updatedAt).toBe("string");
      expect(typeof r.body_rev).toBe("string");
      expect(r.body_rev.length).toBeGreaterThanOrEqual(8);
      fp("line-edit/mcp.lines.shape", shape(r));
      // to the end, and past it
      expect(one(await c.call("query-records", { id: path, lines: { from: 39 } })).lines.text).toBe("39\tline 39\n40\tline 40");
      expect(one(await c.call("query-records", { id: path, lines: { from: 39, to: 90 } })).lines.to).toBe(40);
      // without `lines` the whole body comes, as before
      expect(one(await c.call("query-records", { id: path })).body).toBe(BODY);
      // lines is for one record
      const refused = await c.refused("query-records", { lines: { from: 1, to: 3 } });
      expect(refused?.error_type).toBe("invalid_query");
      expect(refused?.field).toBe("lines");
      expect((await c.refused("query-records", { id: path, lines: { from: 5, to: 2 } }))?.error_type).toBe("invalid_lines");
      // a file tool's words for it are refused with the fix, never read as "the whole record"
      const fileWords = await c.refused("query-records", { id: path, lines: { offset: 5, limit: 3 } });
      expect(fileWords?.error_type).toBe("invalid_lines");
      expect(fileWords?.message).toMatch(/\{from, to\}/);
      expect((await c.refused("query-records", { id: path, lines: {} }))?.error_type).toBe("invalid_lines");
      // Line numbers must be the stored body's: with other records inlined they would point an edit at the wrong line.
      for (const args of [{ lines: { from: 1, to: 3 } }, { find: "line" }]) {
        const expanded = await c.refused("query-records", { id: path, expand_links: true, ...args });
        expect(expanded?.error_type).toBe("invalid_query");
        expect(expanded?.message).toMatch(/expand_links/);
      }
    } finally {
      await c.close();
    }
  });

  test("find returns the lines holding a text, numbered, with a line of context", async () => {
    const c = await mcp("write");
    try {
      const { path } = await seeded(c, "find");
      const r = one(await c.call("query-records", { id: path, find: "larkspur" }));
      expect(r.found.count).toBe(2);
      expect(r.found.lines).toEqual([33, 36]);
      expect(r.found.total).toBe(40);
      expect(r.found.text).toBe("32\tline 32\n33\tLarkspur by the fence\n34\tline 34\n35\tline 35\n36\tmore larkspur seed\n37\tline 37");
      expect(r.body).toBeUndefined();
      expect(typeof r.body_rev).toBe("string");
      fp("line-edit/mcp.find.shape", shape(r));
      const three = one(await c.call("query-records", { id: path, find: "timeout: 3000", context: 0 }));
      expect(three.found.lines).toEqual([8, 18, 28]);
      expect(three.found.text).toBe("8\t  timeout: 3000,\n--\n18\t  timeout: 3000,\n--\n28\t  timeout: 3000,");
      // within a range of lines
      expect(one(await c.call("query-records", { id: path, find: "timeout", lines: { from: 10, to: 20 } })).found.lines).toEqual([18]);
      const none = one(await c.call("query-records", { id: path, find: "line 1.*" })).found;
      expect(none).toMatchObject({ count: 0, lines: [], total: 40, text: "" });
      // nothing found says how find reads its text, so a pattern isn't tried twice
      expect(none.hint).toMatch(/plain text/);
    } finally {
      await c.close();
    }
  });

  test("several edits land in one write, by text and by line; the reply shows the changed lines, not the body", async () => {
    const c = await mcp("write");
    try {
      const { path, body_rev } = await seeded(c, "edit");
      const r = await c.call("update-record", {
        id: path,
        if_body_rev: body_rev,
        body_edit: [
          { from: 18, to: 18, text: "  timeout: 8000," },
          { old_text: "Larkspur by the fence", new_text: "Delphinium by the fence" },
          { from: 2, to: 4, text: "" },
        ],
      });
      const want = lines(BODY);
      want[17] = "  timeout: 8000,";
      want[32] = "Delphinium by the fence";
      want.splice(1, 3);
      expect(r.body).toBeUndefined();
      expect(r.total_lines).toBe(37);
      expect(r.replaced).toBe(3);
      expect(typeof r.body_rev).toBe("string");
      expect(r.body_rev).not.toBe(body_rev);
      expect(one(await c.call("query-records", { id: path, lines: { from: 1, to: 1 } })).body_rev).toBe(r.body_rev);
      expect(r.changed).toEqual([
        { from: 2, to: 1, text: "1\tline 1\n2\tline 5" },
        { from: 15, to: 15, text: "14\tconst syncConfig = {\n15\t  timeout: 8000,\n16\tline 19" },
        { from: 30, to: 30, text: "29\tline 32\n30\tDelphinium by the fence\n31\tline 34" },
      ]);
      fp("line-edit/mcp.edit.shape", shape(r));
      expect(one(await c.call("query-records", { id: path })).body).toBe(want.join("\n") + "\n");
      // the body comes back when asked for
      const again = await c.call("update-record", { id: path, force: true, include_body: true, body_edit: [{ old_text: "line 5", new_text: "line five" }] });
      expect(again.body).toContain("line five");
      expect(again.changed[0].from).toBe(2);
    } finally {
      await c.close();
    }
  });

  test("all or none: one edit that can't apply, or two that overlap, and the record is untouched", async () => {
    const c = await mcp("write");
    try {
      const { path } = await seeded(c, "atomic");
      const missing = await c.refused("update-record", { id: path, force: true, body_edit: [{ old_text: "line 13", new_text: "thirteen" }, { old_text: "not in the record", new_text: "x" }] });
      expect(missing?.error_type).toBe("content_edit_not_found");
      expect(missing?.field).toBe("body_edit[1].old_text");
      const twice = await c.refused("update-record", { id: path, force: true, body_edit: [{ old_text: "line 13", new_text: "thirteen" }, { old_text: "  timeout: 3000,", new_text: "  timeout: 1," }] });
      expect(twice?.error_type).toBe("content_edit_ambiguous");
      expect(twice?.message).toMatch(/lines 8 and 18/);
      const read = one(await c.call("query-records", { id: path, lines: { from: 1, to: 1 } }));
      const overlap = await c.refused("update-record", { id: path, if_body_rev: read.body_rev, body_edit: [{ from: 10, to: 12, text: "x" }, { old_text: "line 11", new_text: "eleven" }] });
      expect(overlap?.error_type).toBe("content_edit_overlap");
      // an edit that looks for another edit's result (a file tool applies them in turn) is told the rule
      const inTurn = await c.refused("update-record", { id: path, force: true, body_edit: [{ old_text: "line 13", new_text: "thirteen" }, { old_text: "thirteen", new_text: "13" }] });
      expect(inTurn?.error_type).toBe("content_edit_not_found");
      expect(inTurn?.message).toMatch(/as it was before this call/);
      // two records in one call: the second can't apply, so the first isn't changed either
      const other = await seeded(c, "atomic-b");
      const batch = await c.refused("update-record", { records: [{ id: path, force: true, body_edit: [{ old_text: "line 13", new_text: "thirteen" }] }, { id: other.path, force: true, body_edit: [{ from: 2, text: "two" }] }] });
      expect(batch?.error_type).toBe("precondition_required");
      expect(one(await c.call("query-records", { id: path })).body).toBe(BODY);
    } finally {
      await c.close();
    }
  });

  test("replace_all changes every occurrence; one edit as a bare object still works", async () => {
    const c = await mcp("write");
    try {
      const { path } = await seeded(c, "all");
      const r = await c.call("update-record", { id: path, force: true, body_edit: { old_text: "timeout: 3000", new_text: "timeout: 5000", replace_all: true } });
      expect(r.changed.map((x: any) => x.from)).toEqual([8, 18, 28]);
      const body = one(await c.call("query-records", { id: path })).body as string;
      expect(body.match(/timeout: 5000/g)?.length).toBe(3);
      expect(body).not.toContain("3000");
      expect(r.replaced).toBe(3);
      // more places than the reply shows: it says how many changed and that the list was cut
      const many = `line-edit/${runId("many")}`;
      await c.call("create-record", { path: many, body: Array.from({ length: 300 }, (_, i) => (i % 3 === 0 ? `row ${i} old` : `row ${i}`)).join("\n") + "\n" });
      const cut = await c.call("update-record", { id: many, force: true, body_edit: [{ old_text: " old", new_text: " new", replace_all: true }] });
      expect(cut.replaced).toBe(100);
      expect(cut.changed.length).toBeLessThan(100);
      expect(cut.changed_more).toBe(true);
      // a long line is cut short in the reply (it would bring a one-line body back whole); a lines read still has it all
      const wide = `line-edit/${runId("wide")}`;
      await c.call("create-record", { path: wide, body: `short\n${"word ".repeat(2000)}end\nlast\n` });
      const w = await c.call("update-record", { id: wide, force: true, body_edit: [{ old_text: "short", new_text: "brief" }] });
      expect(w.changed[0].text.length).toBeLessThan(800);
      expect(w.changed[0].text).toMatch(/more characters/);
      const emoji = `line-edit/${runId("emoji")}`;
      await c.call("create-record", { path: emoji, body: `x\n${"a".repeat(399)}😀${"b".repeat(50)}\n` });
      const e = await c.call("update-record", { id: emoji, force: true, body_edit: [{ old_text: "x\n", new_text: "y\n" }] });
      // cut beside the emoji, never through it
      expect(e.changed[0].text.isWellFormed()).toBe(true);
      expect(one(await c.call("query-records", { id: wide, find: "end" })).found.text.length).toBeLessThan(800);
      expect(one(await c.call("query-records", { id: wide, lines: { from: 2, to: 2 } })).lines.text.length).toBeGreaterThan(10000);
      // 0.8's shape, one {old_text, new_text}: still an edit, and it answers with its changed line too
      const old = await c.call("update-record", { id: path, force: true, body_edit: { old_text: "line 1\n", new_text: "LINE 1\n" } });
      expect(old.changed).toEqual([{ from: 1, to: 1, text: "1\tLINE 1\n2\tline 2" }]);
      expect(old.body).toBeUndefined();
      // the note-named tool keeps 0.8's reply (the whole content) and gains the changed lines
      const note = await c.call("update-note", { id: path, force: true, content_edit: { old_text: "line 2\n", new_text: "LINE 2\n" } });
      expect(note.content).toContain("LINE 2");
      expect(note.changed[0].from).toBe(2);
    } finally {
      await c.close();
    }
  });

  test("an edit by line number needs the body_rev it was read at; force and if_updated_at alone can't stand in, and a stale one conflicts", async () => {
    const c = await mcp("write");
    try {
      const { path, updatedAt, body_rev } = await seeded(c, "stale");
      const forced = await c.refused("update-record", { id: path, force: true, body_edit: [{ from: 3, to: 3, text: "three" }] });
      expect(forced?.error_type).toBe("precondition_required");
      expect(forced?.field).toBe("if_body_rev");
      expect(forced?.message).toMatch(/line number.*if_body_rev/);
      // if_updated_at alone isn't enough either: a machine write can move lines without moving updatedAt (#200)
      const byTime = await c.refused("update-record", { id: path, if_updated_at: updatedAt, body_edit: [{ from: 3, to: 3, text: "three" }] });
      expect(byTime?.error_type).toBe("precondition_required");
      expect(byTime?.field).toBe("if_body_rev");
      expect(byTime?.message).toMatch(/line number.*if_body_rev/);
      // with neither, it is told the same, not offered the force that would then be refused
      const bare = await c.refused("update-record", { id: path, body_edit: [{ from: 3, to: 3, text: "three" }] });
      expect(bare?.error_type).toBe("precondition_required");
      expect(bare?.field).toBe("if_body_rev");
      expect(bare?.message).toMatch(/line number.*if_body_rev/);
      expect(JSON.stringify(bare)).not.toMatch(/pass force: true/);
      // malformed if_body_rev is a bad request, not a conflict
      const bad = await c.refused("update-record", { id: path, if_body_rev: "", body_edit: [{ from: 3, to: 3, text: "three" }] });
      expect(bad?.error_type).toBe("invalid_request");
      expect(bad?.field).toBe("if_body_rev");
      // changing only fields moves updatedAt, not body_rev: a body-only line edit still lands
      const metaOnly = await c.call("update-record", { id: path, force: true, fields: { note: "untouched body" } });
      expect(metaOnly.updatedAt).not.toBe(updatedAt);
      // combining a line edit with fields still needs if_updated_at or force for the fields
      const mixed = await c.refused("update-record", { id: path, if_body_rev: body_rev, fields: { note: "other" }, body_edit: [{ from: 3, to: 3, text: "three" }] });
      expect(mixed?.error_type).toBe("precondition_required");
      // someone else adds a line at the top: every line number moves
      const afterPrepend = await c.call("update-record", { id: path, prepend: "a new first line\n" });
      // even with the current updatedAt, the stale body_rev conflicts
      const stale = await c.refused("update-record", { id: path, if_updated_at: afterPrepend.updatedAt, if_body_rev: body_rev, body_edit: [{ from: 3, to: 3, text: "three" }] });
      expect(stale?.error_type).toBe("conflict");
      expect(stale?.message).toMatch(/body.*changed|body_rev/i);
      expect(one(await c.call("query-records", { id: path })).body).toBe(`a new first line\n${BODY}`);
    } finally {
      await c.close();
    }
  });

  test("a line range can add lines without retyping one, keeps a record's own line endings, and a list sent as a string is read", async () => {
    const c = await mcp("write");
    try {
      const { path, body_rev } = await seeded(c, "insert");
      // to = from - 1: nothing replaced, the text goes in before line `from`
      const r = await c.call("update-record", { id: path, if_body_rev: body_rev, body_edit: [{ from: 3, to: 2, text: "a new line" }] });
      expect(r.total_lines).toBe(41);
      expect(r.changed).toEqual([{ from: 3, to: 3, text: "2\tline 2\n3\ta new line\n4\tline 3" }]);
      // the reply says the lines below moved, so a number from the earlier read isn't used again
      expect(r.lines_shifted).toBe(1);
      const same = await c.call("update-record", { id: path, force: true, body_edit: [{ old_text: "line 40", new_text: "line forty" }] });
      expect(same.lines_shifted).toBeUndefined();
      // removing the last line reports the end, not the line before it; the edit reply's body_rev chains to the next edit
      const last = await c.call("update-record", { id: path, if_body_rev: same.body_rev, body_edit: [{ from: 41, to: 41, text: "" }] });
      expect(last.changed).toEqual([{ from: 41, to: 40, text: "40\tline 39" }]);
      expect(last.lines_shifted).toBe(-1);
      expect(one(await c.call("query-records", { id: path, lines: JSON.stringify({ from: 1, to: 1 }) })).lines.text).toBe("1\tline 1");
      // a client that sends the list as a JSON string (small models do) is read, not refused for its shape
      const s = await c.call("update-record", { id: path, force: true, body_edit: JSON.stringify([{ old_text: "a new line", new_text: "a newer line" }]) });
      expect(s.changed[0].text).toContain("a newer line");
      // a record kept with \r\n line endings: lines are shown without the \r, and a line edit keeps the ending
      const crlf = `line-edit/${runId("crlf")}`;
      await c.call("create-record", { path: crlf, body: "a\r\nb\r\nc\r\n" });
      const crlfRead = one(await c.call("query-records", { id: crlf, lines: { from: 1, to: 2 } }));
      expect(crlfRead.lines.text).toBe("1\ta\n2\tb");
      await c.call("update-record", { id: crlf, if_body_rev: crlfRead.body_rev, body_edit: [{ from: 2, text: "B" }] });
      expect(one(await c.call("query-records", { id: crlf })).body).toBe("a\r\nB\r\nc\r\n");
      // text copied from the shown lines (no \r) still finds two lines of it
      await c.call("update-record", { id: crlf, force: true, body_edit: [{ old_text: "B\nc", new_text: "B\nC" }] });
      expect(one(await c.call("query-records", { id: crlf })).body).toBe("a\r\nB\r\nC\r\n");
      // and so does one edit sent as a bare object, on the note-named tool too
      await c.call("update-record", { id: crlf, force: true, body_edit: { old_text: "a\nB", new_text: "A\nB" } });
      await c.call("update-note", { id: crlf, force: true, content_edit: { old_text: "B\nC", new_text: "B\nc" } });
      expect(one(await c.call("query-records", { id: crlf })).body).toBe("A\r\nB\r\nc\r\n");
      const viaRest = await rest("write").patch(`/records/${enc(crlf)}`, { force: true, body_edit: { old_text: "A\nB", new_text: "a\nB" } });
      expect(viaRest.status, JSON.stringify(viaRest.body).slice(0, 200)).toBe(200);
      expect(viaRest.body.body).toBe("a\r\nB\r\nc\r\n");
    } finally {
      await c.close();
    }
  });

  test("an append answers with the lines it added, and an edit records its writer", async () => {
    const c = await mcp("write");
    try {
      const { path } = await seeded(c, "append");
      const r = await c.call("update-record", { id: path, append: "line 41\nline 42\n" });
      expect(r.body).toBeUndefined();
      expect(r.total_lines).toBe(42);
      expect(r.changed).toEqual([{ from: 41, to: 42, text: "40\tline 40\n41\tline 41\n42\tline 42" }]);
      // a prepend goes in after a frontmatter block; the reply shows where it landed
      const fm = `line-edit/${runId("fm")}`;
      await c.call("create-record", { path: fm, body: "---\nPRE\n---\nfirst\n" });
      const pre = await c.call("update-record", { id: fm, prepend: "PRE\n" });
      const stored = one(await c.call("query-records", { id: fm })).body as string;
      // the same words are already in the frontmatter: the reply points at the added line, wherever this door put it
      const at = stored.startsWith("PRE\n") ? 1 : stored.split("\n").lastIndexOf("PRE") + 1;
      expect(at).toBeGreaterThan(0);
      expect(pre.changed[0].from).toBe(at);
      expect(pre.changed[0].text).toContain(`${at}\tPRE`);
      const plain = await c.call("update-record", { id: path, force: true, fields: { seen: true } });
      const edited = await c.call("update-record", { id: path, force: true, body_edit: [{ old_text: "line 41", new_text: "line forty-one" }] });
      expect(typeof edited.lastUpdatedVia).toBe("string");
      expect(edited.lastUpdatedVia).toBe(plain.lastUpdatedVia);
      expect(edited.lastUpdatedBy).toBe(plain.lastUpdatedBy);
      expect(edited.lastUpdatedBy).toBeTruthy();
    } finally {
      await c.close();
    }
  });

  test("the tool list shows them: lines and find on query-records, a list of edits on update-record", async () => {
    const c = await mcp("write");
    try {
      const tools = await c.tools();
      const q = tools.find((t) => t.name === "query-records")!;
      const u = tools.find((t) => t.name === "update-record")!;
      expect(Object.keys((q.inputSchema as any).properties)).toEqual(expect.arrayContaining(["lines", "find"]));
      expect((u.inputSchema as any).properties.body_edit.type).toBe("array");
      expect(Object.keys((u.inputSchema as any).properties)).toContain("if_body_rev");
      expect(q.description).toMatch(/`lines: \{from, to\}`/);
      expect(u.description).toMatch(/replace_all/);
      expect(u.description).toMatch(/\{from, to, text\}/);
      expect(u.description).toMatch(/if_body_rev/);
      // and the full reference types an edit
      const help = await c.call("vault-info", { help: "update-record" });
      expect(JSON.stringify(help.parameters.properties.body_edit)).toContain("replace_all");
      expect(help.parameters.properties).toHaveProperty("if_body_rev");
      const qhelp = await c.call("vault-info", { help: "query-records" });
      expect(Object.keys(qhelp.parameters.properties)).toEqual(expect.arrayContaining(["lines", "find", "context"]));
    } finally {
      await c.close();
    }
  });
});

describe.skipIf(!is09)("a record by line over REST", () => {
  const api = rest("write");

  test("GET ?lines= and ?find= answer as the tools do", async () => {
    const path = `line-edit/${runId("rest-read")}`;
    const made = await api.post("/records", { path, body: BODY });
    expect(made.status).toBe(201);
    const r = await api.get(`/records/${made.body.id}?lines=16-19`);
    expect(r.status).toBe(200);
    expect(r.body.lines).toEqual({ from: 16, to: 19, total: 40, text: "16\tline 16\n17\tconst syncConfig = {\n18\t  timeout: 3000,\n19\tline 19" });
    expect(r.body.body).toBeUndefined();
    expect(typeof r.body.body_rev).toBe("string");
    expect(r.body.body_rev.length).toBeGreaterThanOrEqual(8);
    fp("line-edit/rest.lines.shape", shape(r.body));
    const f = await api.get(`/records/${made.body.id}?find=${enc("larkspur")}&context=0`);
    expect(f.body.found).toEqual({ count: 2, lines: [33, 36], total: 40, text: "33\tLarkspur by the fence\n--\n36\tmore larkspur seed" });
    expect(f.body.body_rev).toBe(r.body.body_rev);
    const bad = await api.get(`/records/${made.body.id}?lines=9-2`);
    expect(bad.status).toBe(400);
    expect(bad.body.error_type).toBe("invalid_lines");
    fp("line-edit/rest.lines.refused", { status: bad.status, type: bad.body.error_type });
    const expanded = await api.get(`/records/${made.body.id}?lines=1-3&expand_links=true`);
    expect(expanded.status).toBe(400);
    expect(expanded.body.error_type).toBe("invalid_query");
  });

  test("PATCH takes a list of edits, all or none, and answers with the changed lines beside the body", async () => {
    const path = `line-edit/${runId("rest-edit")}`;
    const made = await api.post("/records", { path, body: BODY });
    const at = `/records/${made.body.id}`;
    const read = await api.get(`${at}?lines=16-19`);
    const rev = read.body.body_rev as string;
    expect(typeof rev).toBe("string");
    const forced = await api.patch(at, { force: true, body_edit: [{ from: 18, text: "  timeout: 8000," }] });
    expect(forced.status).toBe(428);
    expect(forced.body.error_type).toBe("precondition_required");
    expect(forced.body.field).toBe("if_body_rev");
    const byTime = await api.patch(at, { if_updated_at: made.body.updatedAt, body_edit: [{ from: 18, text: "  timeout: 8000," }] });
    expect(byTime.status).toBe(428);
    expect(byTime.body.error_type).toBe("precondition_required");
    expect(byTime.body.field).toBe("if_body_rev");
    const badRev = await api.patch(at, { if_body_rev: 123, body_edit: [{ from: 18, text: "  timeout: 8000," }] });
    expect(badRev.status).toBe(400);
    expect(badRev.body.error_type).toBe("invalid_request");
    expect(badRev.body.field).toBe("if_body_rev");
    const half = await api.patch(at, { force: true, body_edit: [{ old_text: "line 13", new_text: "thirteen" }, { old_text: "not in the record", new_text: "x" }] });
    expect(half.status).toBe(422);
    expect(half.body.error_type).toBe("content_edit_not_found");
    const over = await api.patch(at, { if_body_rev: rev, body_edit: [{ from: 10, to: 12, text: "x" }, { old_text: "line 11", new_text: "eleven" }] });
    expect(over.status).toBe(409);
    expect(over.body.error_type).toBe("content_edit_overlap");
    fp("line-edit/rest.edit.refused", { forced: forced.status, half: half.status, over: over.status });
    expect((await api.get(at)).body.body).toBe(BODY);
    const ok = await api.patch(at, { if_body_rev: rev, body_edit: [{ from: 18, text: "  timeout: 8000," }, { old_text: "line 40", new_text: "the end" }] });
    expect(ok.status, JSON.stringify(ok.body).slice(0, 300)).toBe(200);
    expect(ok.body.changed).toEqual([
      { from: 18, to: 18, text: "17\tconst syncConfig = {\n18\t  timeout: 8000,\n19\tline 19" },
      { from: 40, to: 40, text: "39\tline 39\n40\tthe end" },
    ]);
    expect(ok.body.total_lines).toBe(40);
    expect(typeof ok.body.body_rev).toBe("string");
    expect(ok.body.body_rev).not.toBe(rev);
    // a program gets the body back as before
    expect(ok.body.body).toContain("  timeout: 8000,");
    fp("line-edit/rest.edit.shape", shape(ok.body));
    // stale if_body_rev conflicts with 409 and a plain message
    const stale = await api.patch(at, { if_body_rev: rev, body_edit: [{ from: 18, text: "  timeout: 9000," }] });
    expect(stale.status).toBe(409);
    expect(stale.body.error_type).toBe("conflict");
    expect(stale.body.message).toMatch(/body.*changed|body_rev/i);
  });
});

// Core #200: a machine write (webhook trigger, transcription worker) writes the body with skipUpdatedAt so updatedAt
// stays untouched for people. A line edit after that write must still be refused because body_rev moved.
// Runs on a box (triggers are a box-only surface); Cloud tests its own patchNoteBody path beside its worker tests.
describe.skipIf(!is09 || door().kind !== "box")("a line edit sees a machine body write that skipped updatedAt (core #200)", () => {
  async function withSkipUpdatedAtTrigger<T>(
    run: (tag: string, waitForHook: () => Promise<void>, releaseHook: () => void) => Promise<T>,
  ): Promise<T> {
    const admin = rest("admin");
    const trigName = runId("bodyrev-trig-");
    const trigTag = runId("bodyrev-tag-");
    let arriveResolve!: () => void;
    let releaseResolve!: () => void;
    let arrived = new Promise<void>((r) => { arriveResolve = r; });
    let release = new Promise<void>((r) => { releaseResolve = r; });
    const resetGates = () => {
      arrived = new Promise<void>((r) => { arriveResolve = r; });
      release = new Promise<void>((r) => { releaseResolve = r; });
    };
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const payload = (await req.json()) as { note?: { content?: string } };
        arriveResolve();
        await release;
        const orig = payload.note?.content ?? "";
        return Response.json({ content: `transcript line 1\ntranscript line 2\n${orig}` });
      },
    });
    const made = await admin.post("/triggers", {
      name: trigName,
      when: { tags: [trigTag] },
      action: { webhook: `http://127.0.0.1:${server.port}/hook` },
    });
    expect(made.status, made.text.slice(0, 200)).toBe(200);
    try {
      return await run(
        trigTag,
        async () => { await arrived; },
        () => {
          const r = releaseResolve;
          resetGates();
          r();
        },
      );
    } finally {
      await admin.del(`/triggers/${enc(trigName)}`).catch(() => {});
      server.stop(true);
    }
  }

  async function waitUntil(check: () => Promise<boolean>, timeoutMs = 5000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await check()) return;
      await Bun.sleep(25);
    }
    throw new Error("timed out waiting for machine body write");
  }

  test("MCP: a line edit after a skipUpdatedAt body write is refused with conflict, leaving the body untouched", async () => {
    await withSkipUpdatedAtTrigger(async (trigTag, waitForHook, releaseHook) => {
      const c = await mcp("write");
      try {
        const path = `line-edit/${runId("skip-mcp")}`;
        await c.call("create-record", { path, body: BODY, tags: [trigTag] });
        await waitForHook();
        // Read lines while the machine write is in flight (like reading a voice memo before its transcript lands)
        const read = one(await c.call("query-records", { id: path, lines: { from: 16, to: 19 } }));
        const readUpdatedAt = read.updatedAt as string;
        const readBodyRev = read.body_rev as string | undefined;
        // Now the trigger writes the body with skipUpdatedAt: true, shifting every line down by 2
        releaseHook();
        let after: any;
        await waitUntil(async () => {
          after = one(await c.call("query-records", { id: path }));
          return typeof after.body === "string" && after.body.startsWith("transcript line 1\n");
        });
        // updatedAt kept its meaning for people — it did NOT move
        expect(after.updatedAt).toBe(readUpdatedAt);
        // Line edit using what came back from the line read MUST be refused, not land on moved lines
        const refused = await c.refused("update-record", {
          id: path,
          if_updated_at: readUpdatedAt,
          ...(readBodyRev !== undefined ? { if_body_rev: readBodyRev } : {}),
          body_edit: [{ from: 18, to: 18, text: "  timeout: 8000," }],
        });
        expect(refused?.error_type).toBe("conflict");
        expect(refused?.message).toMatch(/body.*changed|body_rev/i);
        // Body was not corrupted
        const unchanged = one(await c.call("query-records", { id: path }));
        expect(unchanged.body).toBe(`transcript line 1\ntranscript line 2\n${BODY}`);
        // Re-reading lines gives the moved line numbers and new body_rev, and the edit then lands cleanly
        const fresh = one(await c.call("query-records", { id: path, lines: { from: 19, to: 21 } }));
        expect(fresh.body_rev).not.toBe(readBodyRev);
        expect(fresh.lines.text).toContain("20\t  timeout: 3000,");
        const ok = await c.call("update-record", {
          id: path,
          if_body_rev: fresh.body_rev,
          body_edit: [{ from: 20, to: 20, text: "  timeout: 8000," }],
        });
        expect(ok.changed).toEqual([{ from: 20, to: 20, text: "19\tconst syncConfig = {\n20\t  timeout: 8000,\n21\tline 19" }]);
      } finally {
        await c.close();
      }
    });
  });

  test("REST: a line edit after a skipUpdatedAt body write is refused 409 conflict, leaving the body untouched", async () => {
    await withSkipUpdatedAtTrigger(async (trigTag, waitForHook, releaseHook) => {
      const api = rest("write");
      const path = `line-edit/${runId("skip-rest")}`;
      const made = await api.post("/records", { path, body: BODY, tags: [trigTag] });
      expect(made.status).toBe(201);
      const at = `/records/${made.body.id}`;
      await waitForHook();
      const read = await api.get(`${at}?lines=16-19`);
      expect(read.status).toBe(200);
      const readUpdatedAt = read.body.updatedAt as string;
      const readBodyRev = read.body.body_rev as string | undefined;
      releaseHook();
      let after: any;
      await waitUntil(async () => {
        after = await api.get(at);
        return typeof after.body?.body === "string" && after.body.body.startsWith("transcript line 1\n");
      });
      expect(after.body.updatedAt).toBe(readUpdatedAt);
      const refused = await api.patch(at, {
        if_updated_at: readUpdatedAt,
        ...(readBodyRev !== undefined ? { if_body_rev: readBodyRev } : {}),
        body_edit: [{ from: 18, to: 18, text: "  timeout: 8000," }],
      });
      expect(refused.status).toBe(409);
      expect(refused.body.error_type).toBe("conflict");
      expect(refused.body.message).toMatch(/body.*changed|body_rev/i);
      expect((await api.get(at)).body.body).toBe(`transcript line 1\ntranscript line 2\n${BODY}`);
      const fresh = await api.get(`${at}?lines=19-21`);
      expect(fresh.body.body_rev).not.toBe(readBodyRev);
      expect(fresh.body.lines.text).toContain("20\t  timeout: 3000,");
      const ok = await api.patch(at, {
        if_body_rev: fresh.body.body_rev,
        body_edit: [{ from: 20, to: 20, text: "  timeout: 8000," }],
      });
      expect(ok.status, JSON.stringify(ok.body).slice(0, 200)).toBe(200);
      expect(ok.body.changed).toEqual([{ from: 20, to: 20, text: "19\tconst syncConfig = {\n20\t  timeout: 8000,\n21\tline 19" }]);
    });
  });
});
