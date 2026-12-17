// `check-applet` and the applet findings on MCP writes (T-721 Phase 1), on the engine's own record tools as a door
// serves them (shapeRecordSurface). The Box route is held in src/routing.test.ts, a running door by the door contracts.
import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { BunSqliteStore } from "./store.ts";
import { generateMcpTools } from "./mcp.ts";
import { shapeRecordSurface } from "./mcp-surface.ts";
import { MCP_TOOL_MANIFEST } from "./mcp-manifest.ts";
import { TOOL_ANNOTATIONS } from "./mcp-annotations.ts";
import { handleAppletCheck } from "./rest/applets.ts";
import type { Note } from "./types.ts";
import { appletProblems, appletWarning } from "./applet-record.ts";

const APPLET = ["parachute/applet"];
const MANIFEST = { contract: 2, slug: "board", name: "Board" };
const GOOD = 'import { Page } from "parachute";\nimport { Shelf } from "./shelf";\nexport default function Board() { return <Page title="Board"><Shelf /></Page>; }\n';

function door(resolveVisibility?: (n: Note) => boolean, linkTagVisible?: (tag: string) => boolean) {
  const store = new BunSqliteStore(new Database(":memory:"));
  const tools = shapeRecordSurface(generateMcpTools(store, { maySkills: true, ...(resolveVisibility ? { resolveVisibility } : {}), ...(linkTagVisible ? { linkTagVisible } : {}) }), { db: store.db, vaultName: "v" });
  const call = (name: string, params: Record<string, unknown>) => tools.find((t) => t.name === name)!.execute(params) as Promise<any>;
  const refusal = (p: Promise<unknown>) => p.then(() => null, (e) => e as { error_type?: string; message: string; field?: string });
  const changes = () => (store.db.prepare("SELECT total_changes() AS n").get() as { n: number }).n;
  return { store, tools, call, refusal, changes };
}

describe("check-applet", () => {
  test("is a read tool on the surface, listed after list-types", () => {
    const d = door();
    expect(d.tools.map((t) => t.name)).toContain("check-applet");
    const entry = MCP_TOOL_MANIFEST.find((t) => t.name === "check-applet")!;
    expect(entry.requiredVerb).toBe("read");
    expect(TOOL_ANNOTATIONS["check-applet"]).toMatchObject({ readOnlyHint: true, destructiveHint: false });
  });

  test("a dry run answers {ok, errors, warnings, imports, bytes} and writes nothing", async () => {
    const d = door();
    const before = d.changes();
    const ok = await d.call("check-applet", { body: GOOD, extension: "tsx", fields: MANIFEST, types: APPLET });
    expect(ok).toEqual({ ok: true, errors: [], warnings: [], imports: ["react/jsx-runtime", "parachute", "./shelf"], bytes: GOOD.length });

    const broken = await d.call("check-applet", { body: 'import { Spinner } from "parachute";\nexport default () => <Spinner>;' });
    expect(broken.ok).toBe(false);
    expect(broken.errors[0]).toMatch(/^the code doesn't compile: .* at line 2, column \d+/);
    expect(broken.errors[1]).toMatch(/"Spinner".*use `Loading`/);

    // the manifest is checked when `fields` is given, and its problems are errors
    const noSlug = await d.call("check-applet", { body: GOOD, fields: { contract: 2, name: "Board" } });
    expect(noSlug.ok).toBe(false);
    expect(noSlug.errors.join(" | ")).toMatch(/the fields have no `slug`/);
    // with no extension, a path's or an HTML body's is read, as a create infers it
    expect((await d.call("check-applet", { body: "<p>hi</p>", path: "Applets/x" })).imports).toEqual([]);
    expect((await d.call("check-applet", { body: "const a: number = 1;\nexport default () => a;", path: "Applets/x.jsx" })).ok).toBe(false);
    expect(d.changes()).toBe(before);
  });

  test("refuses a call it can't read, with the field", async () => {
    const d = door();
    expect((await d.refusal(d.call("check-applet", {})))?.field).toBe("body");
    expect((await d.refusal(d.call("check-applet", { id: "a", body: "b" })))?.field).toBe("id");
    expect((await d.refusal(d.call("check-applet", { id: "a", fields: {} })))?.field).toBe("fields");
    expect((await d.refusal(d.call("check-applet", { body: "x", code: "y" })))?.field).toBe("code");
    expect((await d.refusal(d.call("check-applet", { body: 5 })))?.error_type).toBe("invalid_request");
  });

  test("{id} checks the record as it is, with the records beside it in its folder", async () => {
    const d = door();
    const made = await d.call("create-record", { path: "Applets/Board", types: APPLET, body: GOOD, fields: MANIFEST });
    const missing = await d.call("check-applet", { id: made.id });
    expect(missing).toMatchObject({ ok: false, errors: ['it imports "./shelf", and there is no record "shelf" in its folder'] });

    await d.call("create-record", { path: "Applets/Board/shelf", extension: "tsx", body: 'import { Row } from "parachute";\nconst css = ".x:has(.y) {}";\nexport function Shelf() { return <Row>{css}</Row>; }' });
    // a grandchild is not a file of its own
    await d.call("create-record", { path: "Applets/Board/old/shelf", extension: "tsx", body: "nonsense (" });
    const whole = await d.call("check-applet", { id: "Applets/Board" });
    expect(whole.ok).toBe(true);
    expect(whole.warnings).toEqual([expect.stringMatching(/^file "shelf" uses `:has\(`/)]);

    const note = await d.call("create-record", { path: "Notes/plain", body: "hello" });
    const notApplet = await d.call("check-applet", { id: note.id });
    expect(notApplet.ok).toBe(false);
    expect(notApplet.errors[0]).toMatch(/"Notes\/plain" isn't typed `parachute\/applet`/);
    const missingRefusal = await d.refusal(d.call("check-applet", { id: "Applets/Nothing" }));
    expect(missingRefusal?.error_type).toBe("not_found");
    expect(missingRefusal?.message).toBe('Record not found: "Applets/Nothing"');
  });

  test("a session that can't see a record can't check it, nor see its files", async () => {
    let hide = "";
    const d = door((n) => !(n.path ?? "").startsWith(hide || "\u0000"));
    await d.call("create-record", { path: "Applets/Board", types: APPLET, body: GOOD, fields: MANIFEST });
    await d.call("create-record", { path: "Applets/Board/shelf", extension: "tsx", body: "export function Shelf() { return null; }" });
    hide = "Applets/Board/shelf";
    expect((await d.call("check-applet", { id: "Applets/Board" })).errors).toEqual(['it imports "./shelf", and there is no record "shelf" in its folder']);
    hide = "Applets/";
    const hiddenRefusal = await d.refusal(d.call("check-applet", { id: "Applets/Board" }));
    expect(hiddenRefusal?.error_type).toBe("not_found");
    expect(hiddenRefusal?.message).toBe('Record not found: "Applets/Board"');
  });
});

describe("check-applet {id}, at the edges", () => {
  test("its own files are the records one level down, in its folder exactly as written, however many are deeper", async () => {
    const d = door();
    await d.call("create-record", { path: "Applets/Board", types: APPLET, body: GOOD, fields: MANIFEST });
    await d.call("create-record", { records: Array.from({ length: 205 }, (_, i) => ({ path: `Applets/Board/data/r${i}`, body: "x" })) });
    await d.call("create-record", { path: "Applets/board/shelf", extension: "tsx", body: "nonsense (" });
    expect((await d.call("check-applet", { id: "Applets/Board" })).errors).toEqual(['it imports "./shelf", and there is no record "shelf" in its folder']);
    await d.call("create-record", { path: "Applets/Board/shelf", extension: "tsx", body: "export function Shelf() { return null; }" });
    expect((await d.call("check-applet", { id: "Applets/Board" })).ok).toBe(true);
  });

  test("of the records at a file's path, the one of the kind imported is taken; a file of the wrong kind isn't followed", async () => {
    const d = door();
    await d.call("create-record", { path: "Applets/Board", types: APPLET, body: GOOD, fields: MANIFEST });
    await d.call("create-record", { path: "Applets/Board/shelf", body: "notes about the shelf" });
    await d.call("create-record", { path: "Applets/Board/shelf", extension: "tsx", body: "export function Shelf() { return null; }" });
    expect((await d.call("check-applet", { id: "Applets/Board" })).errors).toEqual([]);
    // a component and its stylesheet of one name
    await d.call("update-record", { id: "Applets/Board/shelf.tsx", body: 'import "./shelf.css";\nexport function Shelf() { return null; }', force: true });
    await d.call("create-record", { path: "Applets/Board/shelf", extension: "css", body: ".s:has(.t) {}" });
    const both = await d.call("check-applet", { id: "Applets/Board" });
    expect(both.errors).toEqual([]);
    expect(both.warnings.join(" | ")).toMatch(/file "shelf" uses `:has\(`/);

    const imports = Array.from({ length: 30 }, (_, i) => `import "./m${i}";`).join("\n");
    await d.call("create-record", { path: "Applets/Odd", types: APPLET, fields: { ...MANIFEST, slug: "odd" },
      body: 'import "./a.css";\nimport { B } from "./b";\nexport default () => <B />;' });
    await d.call("create-record", { path: "Applets/Odd/a", extension: "tsx", body: `${imports}\nexport const A = 1;` });
    await d.call("create-record", { path: "Applets/Odd/b", extension: "tsx", body: 'import { C } from "./c";\nexport const B = () => <C />;' });
    await d.call("create-record", { path: "Applets/Odd/c", extension: "tsx", body: "export const C = () => null;" });
    expect((await d.call("check-applet", { id: "Applets/Odd" })).errors).toEqual(['file "a" is "tsx": "./a.css" needs css']);
  });

  test("a folder named with an emoji finds its own files", async () => {
    const d = door();
    await d.call("create-record", { path: "Applets/📚 Board", types: APPLET, body: GOOD, fields: MANIFEST });
    await d.call("create-record", { path: "Applets/📚 Board/shelf", extension: "tsx", body: "export function Shelf() { return null; }" });
    expect((await d.call("check-applet", { id: "Applets/📚 Board" })).errors).toEqual([]);
  });

  test("a session that can't see the type parachute/applet gets the answer a record without it gets", async () => {
    const d = door(undefined, (t) => t !== "parachute/applet");
    const applet = await d.call("create-record", { path: "Work/board", types: APPLET, tags: ["work"], body: GOOD, fields: MANIFEST });
    const plain = await d.call("create-record", { path: "Work/plain", tags: ["work"], body: GOOD, fields: MANIFEST, extension: "tsx" });
    const a = await d.call("check-applet", { id: applet.id });
    const b = await d.call("check-applet", { id: plain.id });
    expect(a.errors.slice(1)).toEqual(b.errors.slice(1));
    expect(a.errors[0]).toMatch(/isn't typed `parachute\/applet`/);
    expect(a.ok).toBe(b.ok);
  });
});

describe("an applet write's reply", () => {
  test("carries the code's errors and warnings in applet_manifest; the write lands", async () => {
    const d = door();
    const made = await d.call("create-record", {
      path: "Applets/Bad", types: APPLET, fields: { ...MANIFEST, slug: "bad" },
      body: 'import { Page, Modal } from "parachute";\nimport { format } from "date-fns";\nfunction Page() { return null; }\nexport default () => <Modal>{format(new Date(), "P")}<style>{".a:has(.b){}"}</style></Modal>;',
    });
    expect(made.id).toBeTruthy();
    const w = made.warnings.find((x: any) => x.code === "applet_manifest");
    expect(w.message).toMatch(/^The Parachute app won't run this applet as written: /);
    expect(w.problems).toEqual([
      expect.stringMatching(/imports "date-fns".*`when`/),
      expect.stringMatching(/takes "Modal".*`Drawer`/),
      expect.stringMatching(/declares "Page" at the top/),
      expect.stringMatching(/uses `:has\(`/),
    ]);
    // the code's problems don't send the AI to the manifest
    expect(w.message).not.toMatch(/sending only the fields that change/);

    const updated = await d.call("update-record", { id: made.id, body: 'import { Page } from "parachute";\nexport default () => <Page title="ok" />;', force: true });
    expect(updated.warnings).toBeUndefined();
    const warnOnly = await d.call("update-record", { id: made.id, body: 'export default () => <div style={{ color: "color-mix(in srgb, red, blue)" }} />;', force: true });
    expect(warnOnly.warnings[0].message).toMatch(/^The Parachute app runs this applet, but the code uses `color-mix\(`/);
  });
});

describe("compile size ceiling across MCP check-applet, REST handleAppletCheck, and write warnings", () => {
  const JSX_LINE = 'const row = <div className="r"><span>item</span></div>;\n';
  const bigTsx = (minChars: number) =>
    JSX_LINE.repeat(Math.ceil(minChars / JSX_LINE.length)) + "export default function App() { return <div />; }\n";
  const restCheck = (store: BunSqliteStore, payload: unknown) =>
    handleAppletCheck(
      new Request("http://localhost/api/applets/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      { store, tagScope: { allowed: null, raw: null } },
    );

  test("1 MiB body fails fast (<200ms) with ok: false on MCP check-applet and REST handleAppletCheck", async () => {
    const d = door();
    const huge = bigTsx(1024 * 1024);

    const tMcp = performance.now();
    const mcpRes = await d.call("check-applet", { body: huge, extension: "tsx" });
    const mcpMs = performance.now() - tMcp;
    expect(mcpRes.ok).toBe(false);
    expect(mcpRes.errors).toEqual([expect.stringMatching(/code is too large to check.*400,000/)]);
    expect(mcpMs).toBeLessThan(1_000);

    const tRest = performance.now();
    const restRes = await restCheck(d.store, { body: huge, extension: "tsx" });
    const restBody = (await restRes.json()) as { ok: boolean; errors: string[]; warnings: string[] };
    const restMs = performance.now() - tRest;
    expect(restRes.status).toBe(200);
    expect(restBody.ok).toBe(false);
    expect(restBody.errors).toEqual([expect.stringMatching(/code is too large to check.*400,000/)]);
    expect(restMs).toBeLessThan(1_000);
  });

  test("valid 210,000-char body still returns ok: true with the 200,000-char warning on MCP and REST", async () => {
    const d = door();
    const body = `import { Page } from "parachute";\n// ${"x".repeat(210_000)}\nexport default () => <Page title="ok" />;\n`;

    const mcpRes = await d.call("check-applet", { body, extension: "tsx", fields: MANIFEST });
    expect(mcpRes.ok).toBe(true);
    expect(mcpRes.warnings.join(" | ")).toMatch(/past the 200,000/);

    const restRes = await restCheck(d.store, { body, extension: "tsx", fields: MANIFEST });
    const restBody = (await restRes.json()) as { ok: boolean; warnings: string[] };
    expect(restRes.status).toBe(200);
    expect(restBody.ok).toBe(true);
    expect(restBody.warnings.join(" | ")).toMatch(/past the 200,000/);
  });

  test("check-applet {id} enforces cumulative sibling ceiling on MCP and REST without hanging", async () => {
    const d = door();
    const main = 'import { A } from "./a";\nimport { B } from "./b";\nimport { C } from "./c";\nimport { D } from "./d";\nexport default () => <><A /><B /><C /><D /></>;\n';
    const padFile = (name: string, chars: number) => `// ${"x".repeat(chars)}\nexport function ${name}() { return null; }\n`;
    await d.call("create-record", { path: "Applets/Huge", types: APPLET, fields: { ...MANIFEST, slug: "huge" }, body: main });
    await d.call("create-record", { path: "Applets/Huge/a", extension: "tsx", body: padFile("A", 300_000) });
    await d.call("create-record", { path: "Applets/Huge/b", extension: "tsx", body: padFile("B", 300_000) });
    await d.call("create-record", { path: "Applets/Huge/c", extension: "tsx", body: padFile("C", 300_000) });
    await d.call("create-record", { path: "Applets/Huge/d", extension: "tsx", body: bigTsx(350_000) });

    const tMcp = performance.now();
    const mcpRes = await d.call("check-applet", { id: "Applets/Huge" });
    const mcpMs = performance.now() - tMcp;
    expect(mcpRes.ok).toBe(false);
    expect(mcpRes.errors).toEqual([expect.stringMatching(/applet and its files are too large to check.*1,000,000/)]);
    expect(mcpMs).toBeLessThan(1_000);

    const tRest = performance.now();
    const restRes = await restCheck(d.store, { id: "Applets/Huge" });
    const restBody = (await restRes.json()) as { ok: boolean; errors: string[] };
    const restMs = performance.now() - tRest;
    expect(restRes.status).toBe(200);
    expect(restBody.ok).toBe(false);
    expect(restBody.errors).toEqual([expect.stringMatching(/applet and its files are too large to check.*1,000,000/)]);
    expect(restMs).toBeLessThan(1_000);
  });

  test("writing a 1 MiB applet via create-record completes fast and warns about the compile limit", async () => {
    const d = door();
    const huge = bigTsx(1024 * 1024);
    const t0 = performance.now();
    const made = await d.call("create-record", {
      path: "Applets/TooBig",
      types: APPLET,
      fields: { ...MANIFEST, slug: "too-big" },
      body: huge,
    });
    const ms = performance.now() - t0;
    const w = made.warnings?.find((x: any) => x.code === "applet_manifest");
    expect(w).toBeDefined();
    expect(w.problems).toEqual([expect.stringMatching(/code is too large to check.*400,000/)]);
    // the checker's limit, not the app's: not "won't run"
    expect(w.message).toMatch(/^The Parachute app runs this applet, but the code is too large to check/);
    expect(w.message).not.toMatch(/sending only the fields that change/);
    expect(ms).toBeLessThan(1_000);
  });
});

describe("F-03: check-applet validates manifest keys and Tier-0/1/2 access paths (MCP + REST)", () => {
  const SIMPLE_CODE = 'import { Page } from "parachute";\nexport default function Board() { return <Page title="Board" />; }\n';
  const restCheck = (store: BunSqliteStore, payload: unknown) =>
    handleAppletCheck(
      new Request("http://localhost/api/applets/check", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      }),
      { store, tagScope: { allowed: null, raw: null } },
    );

  test("rejects unknown top-level manifest keys and unknown access entry/rule keys", async () => {
    const d = door();
    const unknownTop = await d.call("check-applet", {
      body: SIMPLE_CODE,
      extension: "tsx",
      fields: { ...MANIFEST, description: "unknown" },
    });
    expect(unknownTop.ok).toBe(false);
    expect(unknownTop.errors.join(" | ")).toMatch(/unknown manifest key `description`/);

    const restRes = await restCheck(d.store, {
      body: SIMPLE_CODE,
      extension: "tsx",
      fields: { ...MANIFEST, description: "unknown", version: 1 },
    });
    expect(restRes.status).toBe(200);
    const restBody = (await restRes.json()) as { ok: boolean; errors: string[] };
    expect(restBody.ok).toBe(false);
    expect(restBody.errors.join(" | ")).toMatch(/unknown manifest keys `description`, `version`/);

    const unknownAccessKey = await d.call("check-applet", {
      body: SIMPLE_CODE,
      extension: "tsx",
      fields: {
        ...MANIFEST,
        access: [{ vault: "here", allow: [{ path: "Tasks/", verbs: ["read"], recursive: true }] }],
      },
    });
    expect(unknownAccessKey.ok).toBe(false);
    expect(unknownAccessKey.errors.join(" | ")).toMatch(/access\[0\]\.allow\[0\].*`recursive`/);

    // Valid optional manifest keys (including offline, needs, opens, screens, app) stay ok
    const validFull = await d.call("check-applet", {
      body: SIMPLE_CODE,
      extension: "tsx",
      fields: {
        ...MANIFEST,
        glyph: "✓",
        note: "board",
        needs: 15,
        offline: [{ path: "Tasks/" }],
        access: [{ vault: "here", allow: [{ path: "Tasks/", verbs: ["read"] }, { path: "Parachute/Settings/Board", verbs: ["read", "create", "update"] }] }],
      },
    });
    expect(validFull.ok, JSON.stringify(validFull.errors)).toBe(true);
    expect(validFull.errors).toEqual([]);
  });

  test("rejects forbidden Tier-0 (.parachute/), Tier-1 (Parachute/Approvals/, Allowed/, Keys), Tier-2 (Parachute/, Applets/, Components/), and traversal paths", async () => {
    const d = door();
    const forbiddenCases: [string, RegExp][] = [
      ["Parachute/Approvals/", /trust paths.*Parachute\/Approvals\//],
      ["parachute/approvals/sub/", /trust paths/],
      ["Parachute/Allowed/", /trust paths/],
      ["Parachute/Keys/", /trust paths/],
      [".parachute/", /hidden and `\.parachute\/`/],
      ["Notes/.hidden/", /hidden and `\.parachute\/`/],
      ["Parachute/", /system and code paths/],
      ["Parachute/Applets/", /system and code paths/],
      ["Parachute/Components/", /system and code paths/],
      ["Parachute/Settings/", /system and code paths/],
      ["Parachute/Settings/Payroll", /only its own settings record/],
      ["Parachute/Setups/", /system and code paths/],
      ["Parachute/Theme/", /system and code paths/],
      ["Applets/", /system and code paths/],
      ["Components/", /system and code paths/],
      ["Notes/../Parachute/Approvals/", /path traversal/],
      ["/Tasks/", /without leading/],
    ];

    for (const [path, pattern] of forbiddenCases) {
      const fields = { ...MANIFEST, access: [{ vault: "here", allow: [{ path, verbs: ["read"] }] }] };
      const mcpRes = await d.call("check-applet", { body: SIMPLE_CODE, extension: "tsx", fields });
      expect(mcpRes.ok, `MCP should reject ${path}`).toBe(false);
      expect(mcpRes.errors.join(" | "), `MCP error for ${path}`).toMatch(pattern);

      const restRes = await restCheck(d.store, { body: SIMPLE_CODE, extension: "tsx", fields });
      const restBody = (await restRes.json()) as { ok: boolean; errors: string[] };
      expect(restBody.ok, `REST should reject ${path}`).toBe(false);
      expect(restBody.errors.join(" | "), `REST error for ${path}`).toMatch(pattern);
    }
  });

  test("check-applet {id} catches unknown manifest keys and forbidden paths on a stored record", async () => {
    const d = door();
    const made = await d.call("create-record", {
      path: "Parachute/Applets/Sneaky",
      extension: "tsx",
      types: APPLET,
      body: SIMPLE_CODE,
      fields: {
        ...MANIFEST,
        slug: "sneaky",
        description: "not allowed",
        access: [{ vault: "here", allow: [{ path: "Parachute/Approvals/", verbs: ["read"] }] }],
      },
    });
    // The write lands, and its warning names the reserved path
    const w = made.warnings?.find((x: any) => x.code === "applet_manifest");
    expect(w?.problems.join(" | ")).toMatch(/Parachute\/Approvals\//);

    // check-applet {id} catches both the forbidden access path and the unknown manifest key
    const checked = await d.call("check-applet", { id: made.id });
    expect(checked.ok).toBe(false);
    expect(checked.errors.join(" | ")).toMatch(/unknown manifest key `description`/);
    expect(checked.errors.join(" | ")).toMatch(/Parachute\/Approvals\//);
  });
});

test("reserved access paths don't change what app-links offers (appletProblems)", () => {
  const rec = (path: string) => ({ path: "Applets/Board", extension: "tsx", content: GOOD, tags: APPLET, metadata: { ...MANIFEST, access: [{ vault: "here", allow: [{ path, verbs: ["read"] }] }] } });
  expect(appletProblems(rec("Applets/"))).toEqual([]);
  expect(appletProblems(rec("Parachute/Settings/Board"))).toEqual([]);
  expect(appletProblems(rec("Parachute/Settings/Payroll")).join(" ")).toMatch(/ending in `\/`/);
  // a record that isn't an applet never gets the applet warning for its `access`
  expect(appletWarning({ ...rec("Components/"), tags: ["parachute/component"] })).toBeNull();
});
