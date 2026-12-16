// Write access may add a new type (T-476; packages/vault/docs/contracts/write-defines-types.md).
//
// An AI holding the write access a person grants could make records but not say what they are: manage-types was
// admin-only, so it wasn't even in tools/list, and the AI fell back on note bodies the app couldn't read as fields
// (the audit's walk 4). Now a write credential may make a type nobody has defined yet, and (Aaron, 11-30) widen any
// type through MCP's manage-types: a new field (on a type it didn't make, not required, strict or indexed), more
// values in a field's list, a description the type lacks, a plain tag it uses made a type. Changing or removing a
// field, a field's kind, parents, relationships, rename, merge, delete, prune and migrate stay admin. A tag-scoped
// credential gets none of it. REST's PUT /api/tags/:name stays admin.
// Default chosen by Uni; Aaron or Benjamin may overrule (a change to what a contract means).
import { describe, expect, test } from "bun:test";
import { enc, mcp, operator, pass, rest, runId, services } from "../lib.ts";

const field = () => runId("f").replace(/-/g, "_");

async function writer() {
  const s = services();
  return mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write" }));
}

describe("mcp/write-types: write access may add a new type", () => {
  test("a write session lists manage-types and makes a new type with fields; its records carry them", async () => {
    const c = await writer();
    expect(await c.tools()).toContain("manage-types");
    const book = runId("book");
    const status = field();
    await c.call("manage-types", { tag: book, fields: { [status]: { type: "string", enum: ["to-read", "reading", "read"] } } });
    const t = await c.call("list-types", { name: book });
    expect(t.name).toBe(book); // schema 34 (T-643): list-types answers types only, with no `kind`
    expect(t).not.toHaveProperty("kind");
    expect(Object.keys(t.fields ?? {})).toContain(status);
    const r = await c.call("create-record", { path: runId("b"), types: [book], fields: { [status]: "to-read" } });
    expect(r.types).toEqual([book]);
    expect(r.fields?.[status] ?? r.metadata?.[status]).toBe("to-read");
    await c.close();
  });

  test("it may define a type its records already named, and add fields to a type it made", async () => {
    const c = await writer();
    const book = runId("book");
    await c.call("create-record", { path: runId("b"), types: [book] }); // the name exists, nobody defined it
    const a = field();
    const b = field();
    await c.call("manage-types", { tag: book, description: "A book", fields: { [a]: { type: "string" } } });
    await c.call("manage-types", { tag: book, fields: { [b]: { type: "integer" } } });
    const t = await c.call("list-types", { name: book });
    expect(Object.keys(t.fields ?? {}).sort()).toEqual([a, b].sort());
    expect(t.fields[a].type).toBe("string");
    await c.close();
  });

  test("on its own type it may not change or remove a field, set relationships, prune, or delete a non-empty type", async () => {
    const c = await writer();
    const book = runId("book");
    const a = field();
    await c.call("manage-types", { tag: book, fields: { [a]: { type: "string" } } });
    // Seed a record with a non-integer value so converting string -> integer is lossy and deleting `book` is non-empty.
    await c.call("create-record", { path: runId("b"), types: [book], fields: { [a]: "not-an-int" } });
    await expect(c.call("manage-types", { tag: book, fields: { [a]: { type: "integer" } } })).rejects.toThrow(/admin/);
    await expect(c.call("manage-types", { tag: book, fields: { [a]: { type: "string", indexed: true } } })).rejects.toThrow(/admin/);
    await expect(c.call("manage-types", { tag: book, fields: null })).rejects.toThrow(/admin/);
    await expect(c.call("manage-types", { tag: runId("rel"), relationships: { cites: {} } })).rejects.toThrow(/admin/);
    for (const [action, args] of [
      ["delete", { tag: book }],
      ["prune", {}],
    ] as const) {
      await expect(c.call("manage-types", { action, ...args })).rejects.toThrow(/admin/);
    }
    const t = await c.call("list-types", { name: book });
    expect(t.fields[a].type).toBe("string");
    await c.close();
  });

  test("owner write performs lossless cross-AI schema evolution: rename, merge, migrate, lossless retype, unused enum drop, empty delete, parent_names, name alias, and batch types (T-581)", async () => {
    const c = await writer();
    const client = runId("client");
    const inv = runId("inv");
    const draft = runId("draft");
    const parent = runId("parent");
    const clientField = field();
    const amountField = field();
    const statusField = field();

    // Batch update using `name` alias and `parent_names`
    const batch = await c.call("manage-types", {
      types: [
        { name: parent, kind: "type", description: "Base kind" },
        { name: client, kind: "type", description: "Clients" },
        {
          name: inv,
          parent_names: [parent],
          fields: {
            [clientField]: { type: "string" },
            [amountField]: { type: "string" },
            [statusField]: { type: "string", enum: ["draft", "sent", "void"] },
          },
        },
        { name: draft, kind: "type", description: "Empty unused type" },
      ],
    });
    expect(batch.updated).toBe(4);

    // Seed records
    const clientTitle = runId("Elena");
    await c.call("create-record", { path: `Clients/${clientTitle}`, types: [client], body: `# ${clientTitle}` });
    await c.call("create-record", {
      path: runId("invrec"),
      types: [inv],
      fields: { [clientField]: clientTitle, [amountField]: "42", [statusField]: "sent" },
    });

    // Lossless string -> reference (with target_tags)
    await c.call("manage-types", { name: inv, fields: { [clientField]: { type: "reference", target_tags: [client] } } });
    expect((await c.call("list-types", { name: inv })).fields[clientField].type).toBe("reference");

    // Drop unused enum value ("void"), keep in-use ("sent")
    await c.call("manage-types", { name: inv, fields: { [statusField]: { type: "string", enum: ["draft", "sent"] } } });
    expect((await c.call("list-types", { name: inv })).fields[statusField].enum).toEqual(["draft", "sent"]);

    // Migrate string -> int, then lossless retype to integer
    const dry = await c.call("manage-types", { action: "migrate", name: inv, field: amountField, transform: { kind: "to_int" } });
    expect(dry.applied).toBe(false);
    expect(dry.would_change).toBe(1);
    const applied = await c.call("manage-types", { action: "migrate", name: inv, field: amountField, transform: { kind: "to_int" }, apply: true });
    expect(applied.applied).toBe(true);
    await c.call("manage-types", { name: inv, fields: { [amountField]: { type: "integer" } } });
    expect((await c.call("list-types", { name: inv })).fields[amountField].type).toBe("integer");

    // Empty delete succeeds
    const del = await c.call("manage-types", { action: "delete", name: draft });
    expect(del.deleted).toBe(true);

    // Rename & merge succeed
    const renamedName = runId("bill");
    await c.call("manage-types", { action: "rename", old_name: inv, new_name: renamedName });
    const extra = runId("extra");
    await c.call("manage-types", { name: extra, description: "Extra" });
    await c.call("manage-types", { action: "merge", sources: [extra], target: renamedName });
    expect((await c.call("list-types", { name: renamedName })).fields[amountField].type).toBe("integer");

    // Unknown-parameter refusal lists accepted parameters for the action
    const unk = await c.call("manage-types", { action: "rename", old_name: renamedName, target: "x" }).then(() => null, (e: Error) => e.message);
    expect(unk).toMatch(/Accepted parameters for action \\?"rename\\?": action, old_name, new_name/);
    await c.close();
  });

  test("re-sending a field changed while adding one: the refusal says to send only the new field, and that lands (T-476 gptsim)", async () => {
    const c = await writer();
    const book = runId("book");
    const [a, b] = [field(), field()];
    await c.call("manage-types", { tag: book, fields: { [a]: { type: "string" } } });
    // what GPT sent: every field again, one of them changed, to add one more
    const refused = await c.call("manage-types", { tag: book, fields: { [a]: { type: "string", enum: ["x", "y"], indexed: true }, [b]: { type: "boolean" } } }).then(() => null, (e: Error) => e.message);
    expect(refused).toMatch(/admin/);
    expect(refused).toContain("to add a field, send only the new one");
    expect(Object.keys((await c.call("list-types", { name: book })).fields)).not.toContain(b); // a refusal writes nothing
    // a call that adds nothing new isn't told to send "only the new one"
    const changeOnly = await c.call("manage-types", { tag: book, fields: { [a]: { type: "string", indexed: true } } }).then(() => null, (e: Error) => e.message);
    expect(changeOnly).toMatch(/admin/);
    expect(changeOnly).not.toContain("send only the new one");
    await c.call("manage-types", { tag: book, fields: { [b]: { type: "boolean" } } });
    const t = await c.call("list-types", { name: book });
    expect(t.fields[a]).toEqual({ type: "string" });
    expect(t.fields[b].type).toBe("boolean");
    await c.close();
  });

  test("fields must be an object: any other shape is refused, and nothing else in the call lands (T-476 review)", async () => {
    const theirs = runId("theirs");
    expect((await operator().put(`/types/${enc(theirs)}`, { description: "theirs", fields: { [field()]: { type: "string" } } })).status).toBe(200);
    const c = await writer();
    for (const fields of [[], 0, true, "x"]) {
      await expect(c.call("manage-types", { tag: theirs, fields, description: "changed" })).rejects.toThrow(/fields is an object/);
    }
    const label = runId("label");
    await c.call("create-record", { path: runId("n"), tags: [label] });
    await expect(c.call("manage-types", { tag: label, kind: "type", fields: [] })).rejects.toThrow(/fields is an object/);
    expect((await operator().get(`/types/${enc(theirs)}`)).body.description).toBe("theirs");
    // a malformed call says what's wrong with it, not that admin could make it; a name that strips to nothing is none
    await expect(c.call("manage-types", { tag: runId("x"), fields: [] })).rejects.toThrow(/^(?!.*admin).*fields is an object/s);
    await expect(c.call("manage-types", { tag: "#", fields: { [field()]: { type: "string" } } })).rejects.toThrow(/needs a name/);
    await c.close();
  });

  test("it may not define what other types' records inherit: _default, or a binding field on a parent (T-476 review; 11-30)", async () => {
    const c = await writer();
    const admin = await mcp(`${services().vaultViaHub}/mcp`, services().operatorToken);
    await expect(c.call("manage-types", { tag: "_default", fields: { [field()]: { type: "string", required: true, strict: true } } })).rejects.toThrow(/admin/);
    await expect(c.call("manage-types", { tag: "_default", fields: { [field()]: { type: "string" } } })).rejects.toThrow(/admin/);
    const child = runId("child");
    const parent = runId("parent"); // no row: only named as the child's parent
    await admin.call("manage-types", { tag: child, parent_names: [parent] });
    await expect(c.call("manage-types", { tag: parent, fields: { [field()]: { type: "string", required: true, strict: true } } })).rejects.toThrow(/admin/);
    const mine = runId("mine");
    await c.call("manage-types", { tag: mine, fields: { [field()]: { type: "string" } } });
    await admin.call("manage-types", { tag: runId("kid"), parent_names: [mine] });
    await expect(c.call("manage-types", { tag: mine, fields: { [field()]: { type: "string", required: true } } })).rejects.toThrow(/admin/);
    // a plain field widens a parent like any type
    await c.call("manage-types", { tag: mine, fields: { [field()]: { type: "string" } } });
    // records still write: nothing was declared that every record must carry
    expect((await admin.call("create-record", { path: runId("still"), body: "x" })).id).toBeTruthy();
    await admin.close();
    await c.close();
  });

  // T-576 (P2-4): the app's and the vault's own types (`applet`, `view`, `capture`, `component`, `publish`,
  // `parachute…`, `guide`, and names under them) bind the records the app writes later. Nobody defined one yet (or only
  // its bare name exists) is no opening: write defines none of them, with or without binding fields. `theme` is not one
  // of them (the look lives in the app's settings, and the vault keeps only `parachute…` names): a person's own name.
  test("it may not define a type the vault keeps for itself, even one nobody has defined yet (T-576)", async () => {
    const c = await writer();
    const admin = await mcp(`${services().vaultViaHub}/mcp`, services().operatorToken);
    const id = runId("r").toLowerCase();
    const names = [`applet/${id}`, `view/${id}`, `capture/${id}`, `component/${id}`, `publish/${id}`, `parachute-${id}`, `guide/${id}`];
    for (const name of names) {
      await expect(c.call("manage-types", { tag: name, fields: { [field()]: { type: "string", required: true, default: "x" } } })).rejects.toThrow(/admin/);
      await expect(c.call("manage-types", { tag: name, fields: { [field()]: { type: "string" } } })).rejects.toThrow(/admin/);
      await expect(c.call("manage-types", { tag: name, description: "mine now" })).rejects.toThrow(/admin/);
      expect(Object.keys((await admin.call("list-types", { name }).catch(() => ({})))?.fields ?? {})).toEqual([]);
    }
    // a bare row (admin named it as a type, no fields, no maker, no records): the same
    const bare = `applet/${id}-bare`;
    await admin.call("manage-types", { tag: bare, kind: "type" });
    await expect(c.call("manage-types", { tag: bare, fields: { [field()]: { type: "string", strict: true } } })).rejects.toThrow(/admin/);
    // in a batch too
    await expect(c.call("manage-types", { types: [{ tag: `view/${id}-b`, fields: { [field()]: { type: "string", default: "x" } } }] })).rejects.toThrow(/admin/);
    // a name merely like one is a person's own
    const theme = `theme/${id}`;
    await c.call("manage-types", { tag: theme, fields: { [field()]: { type: "string" } } });
    expect((await c.call("list-types", { name: theme })).name).toBe(theme); // listed by list-types: a type (schema 34: no `kind`)
    await admin.close();
    await c.close();
  });

  test("it may widen a type someone else made, and narrowing it is refused as admin's (11-30; T-581)", async () => {
    const theirs = runId("theirs");
    const status = field();
    const put = await operator().put(`/types/${enc(theirs)}`, { description: "theirs", fields: { [status]: { type: "string", enum: ["a", "b"] } } });
    expect(put.status).toBe(200);
    const c = await writer();
    const pages = field();
    await c.call("manage-types", { tag: theirs, fields: { [pages]: { type: "integer" } } });
    await c.call("manage-types", { tag: theirs, fields: { [status]: { type: "string", enum: ["a", "b", "c"] } } });
    // Cross-AI description edit is lossless and succeeds
    await c.call("manage-types", { tag: theirs, description: "updated across AIs" });
    // Seed a record using status="b" and pages=10 so lossy retype and dropping in-use enum value stay admin
    await c.call("create-record", { path: runId("r"), types: [theirs], fields: { [status]: "b", [pages]: 10 } });
    // a refusal (T-476: insufficient_scope, the person's step, the fix page), not a crash said as internal_error
    const r = await c.call("manage-types", { tag: theirs, fields: { [pages]: { type: "string" } } }).then(() => null, (e: { refusal?: Record<string, unknown> }) => e.refusal);
    expect(String(r?.message)).toMatch(/admin/);
    expect(String(r?.message)).toMatch(/migrate/);
    expect(r?.error_type).toBe("insufficient_scope");
    expect(String(r?.docs)).toMatch(/\/fix\/needs-admin\/#what-the-refusal-says$/);
    await expect(c.call("manage-types", { tag: theirs, fields: { [status]: { type: "string", enum: ["a"] } } })).rejects.toThrow(/admin/);
    // Dropping unused "c" succeeds
    await c.call("manage-types", { tag: theirs, fields: { [status]: { type: "string", enum: ["a", "b"] } } });
    const t = await c.call("list-types", { name: theirs });
    expect(t.fields[pages].type).toBe("integer");
    expect(t.fields[status].enum).toEqual(["a", "b"]);
    expect(t.description).toBe("updated across AIs");
    await c.close();
  });

  test("over REST, PUT /api/tags/:name stays admin (Prism's compat suite pins a write pass's 403; /api/types: compat/types-write-rest)", async () => {
    const w = rest(services().vaultViaHub, await pass({ level: "write" }));
    expect((await w.put(`/tags/${enc(runId("mine"))}`, { fields: { [field()]: { type: "string" } } })).status).toBe(403);
  });

  test("a tag-scoped write credential can't define types, and read can't either", async () => {
    const s = services();
    const scoped = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "write", tags: [runId("scope")] }));
    await expect(scoped.call("manage-types", { tag: runId("book"), fields: { [field()]: { type: "string" } } })).rejects.toThrow(/admin|Unknown tool/);
    await scoped.close();
    const reader = await mcp(`${s.vaultViaHub}/mcp`, await pass({ level: "read" }));
    expect(await reader.tools()).not.toContain("manage-types");
    await reader.close();
  });
});
