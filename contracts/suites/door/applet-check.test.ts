// An applet checked as the Parachute app will run it, before anyone opens it (T-721 Phase 1). Before this an AI wrote
// an applet blind: the write landed, and only the person opening it saw "This applet stopped". Now a door answers what
// the app's compiler and frame would say: `check-applet` (MCP, read) and `POST /api/applets/check` (REST, read) take
// `{body, extension?, fields?}` (a dry run, nothing written) or `{id}` (the record as it is, with its own files), and
// answer `{ok, errors, warnings, imports, bytes}`. Every write of an applet carries the same findings in its
// `applet_manifest` warning, and lands: the app owns the rules, so they are never a refusal.
//
// Written red first: before T-721 there was no `check-applet`, no route, and a write of the broken applet below
// answered with no warning.
import { describe, expect, test } from "bun:test";
import { door, fp, lacks, mcp, rest, runId, shape } from "./_door.ts";

const is09 = door().release.startsWith("0.9");
const GOOD = 'import { useState } from "react";\nimport { Page, Button } from "parachute";\nexport default function Seeds() {\n  const [n, setN] = useState(0);\n  return <Page title="Seeds"><Button onClick={() => setN(n + 1)}>{n}</Button></Page>;\n}\n';
// what an AI writes when it guesses: an invented part, an npm package, JSX left open, no default export
const GUESSED = 'import { Page, Modal } from "parachute";\nimport { Plus } from "lucide-react";\nexport function Seeds() {\n  return <Page title="Seeds"><Modal><Plus /></Page>;\n}\n';
const INVENTED = 'import { Page, Modal } from "parachute";\nimport { Plus } from "lucide-react";\nexport default function Seeds() {\n  return <Page title="Seeds"><Modal><Plus /></Modal></Page>;\n}\n';
const APPLET = ["parachute/applet"];
const manifest = (slug: string) => ({ contract: 2, slug, name: "Seeds" });
const said = (r: any) => (r.warnings ?? []).find((w: any) => w.code === "applet_manifest");

describe.skipIf(!is09)("check-applet: an applet checked as the app will run it", () => {
  test("a read key has it; a dry run of a good applet is ok, of a guessed one names each error, and writes nothing", async () => {
    const c = await mcp("read");
    try {
      expect((await c.tools()).map((t) => t.name)).toContain("check-applet");
      const ok = await c.call("check-applet", { body: GOOD, extension: "tsx", fields: manifest("seeds") });
      expect(ok).toEqual({ ok: true, errors: [], warnings: [], imports: ["react/jsx-runtime", "react", "parachute"], bytes: new TextEncoder().encode(GOOD).byteLength });
      fp("applet-check/ok.shape", shape(ok));

      const broken = await c.call("check-applet", { body: GUESSED, extension: "tsx" });
      expect(broken.ok).toBe(false);
      // JSX left open: the compiler's error, with where
      expect(broken.errors.join(" | ")).toMatch(/doesn't compile: .* at line \d+, column \d+/);
      expect(broken.errors.join(" | ")).toMatch(/"Modal" from "parachute".*`Drawer`/);

      const invented = await c.call("check-applet", { body: INVENTED, extension: "tsx" });
      expect(invented.ok).toBe(false);
      expect(invented.errors).toHaveLength(2);
      expect(invented.errors.join(" | ")).toMatch(/imports "lucide-react", which no applet has/);
      expect(invented.errors.join(" | ")).toMatch(/"Modal" from "parachute"/);
      expect(invented.imports).toContain("lucide-react");
      fp("applet-check/errors.shape", shape(invented));

      const refused = await c.refused("check-applet", { id: "Applets/x", body: GOOD });
      expect(refused?.error_type, JSON.stringify(refused)).toBe("invalid_request");
      const missing = await c.refused("check-applet", { id: "Applets/no-such-applet-here" });
      expect(missing?.error_type, JSON.stringify(missing)).toBe("not_found");
      expect(missing?.message).toBe('Record not found: "Applets/no-such-applet-here"');
    } finally {
      await c.close();
    }
  });

  test("a write of a guessed applet lands with the findings; check-applet {id} says the same until it is fixed", async () => {
    const c = await mcp("admin");
    const id = runId("seeds").toLowerCase().replace(/[^a-z0-9]+/g, "-");
    const made: string[] = [];
    try {
      const wrote = await c.call("create-record", { path: `Applets/${id}`, extension: "tsx", types: APPLET, fields: manifest(id), body: INVENTED });
      made.push(wrote.id);
      const w = said(wrote);
      expect(w, JSON.stringify(wrote.warnings)).toBeDefined();
      expect(w.problems.join(" | ")).toMatch(/"lucide-react"/);
      expect(w.problems.join(" | ")).toMatch(/"Modal"/);
      fp("applet-check/write-warning.shape", shape(w));

      const checked = await c.call("check-applet", { id: wrote.id });
      expect(checked.ok).toBe(false);
      expect(checked.errors).toEqual(w.problems);

      const fixed = await c.call("update-record", { id: wrote.id, if_updated_at: wrote.updatedAt, body: GOOD });
      expect(said(fixed), JSON.stringify(fixed.warnings)).toBeUndefined();
      expect((await c.call("check-applet", { id: `Applets/${id}` })).ok).toBe(true);
    } finally {
      if (made.length) await c.call("delete-record", { ids: made }).catch(() => {});
      await c.close();
    }
  });

  test.skipIf(lacks("applets-check"))("POST /api/applets/check is the same check over REST, at read", async () => {
    const reader = rest("read");
    const ok = await reader.post("/applets/check", { body: GOOD, extension: "tsx", fields: manifest("seeds") });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body).toEqual({ ok: true, errors: [], warnings: [], imports: ["react/jsx-runtime", "react", "parachute"], bytes: new TextEncoder().encode(GOOD).byteLength });

    const invented = await reader.post("/applets/check", { body: INVENTED, extension: "tsx" });
    expect(invented.status).toBe(200);
    expect(invented.body.ok).toBe(false);
    expect(invented.body.errors.join(" | ")).toMatch(/"Modal" from "parachute"/);
    fp("applet-check/rest.errors.shape", shape(invented.body));

    const refused = await reader.post("/applets/check", { code: GOOD });
    expect(refused.status).toBe(400);
    expect(refused.body.error_type).toBe("invalid_request");
    const missingRest = await reader.post("/applets/check", { id: "Applets/no-such-applet-here" });
    expect(missingRest.status).toBe(404);
    expect(missingRest.body.error).toBe('Record not found: "Applets/no-such-applet-here"');
  });

  // A check costs CPU on the door. Code past 400,000 characters is refused before the compiler runs, and code under
  // that is read in linear time: before, a 1 MiB body took seconds to compile, and 400,000 characters of `import` lines
  // took about 38 seconds of regex work, from any read key. Written red first against the box before the ceiling.
  test.skipIf(lacks("applets-check-ceiling"))("code too large to check is refused fast, and code under the ceiling is read in linear time", async () => {
    const reader = rest("read");
    const head = "export default function A() { return null; }\n// ";
    const huge = head + "x".repeat(1024 * 1024);
    let t0 = performance.now();
    const big = await reader.post("/applets/check", { body: huge, extension: "tsx" });
    expect(big.status, big.text).toBe(200);
    expect(big.body.ok).toBe(false);
    expect(big.body.errors).toEqual([expect.stringMatching(/too large to check .*limit is 400,000/)]);
    expect(performance.now() - t0).toBeLessThan(3_000);

    const c = await mcp("read");
    try {
      t0 = performance.now();
      const viaMcp = await c.call("check-applet", { body: huge, extension: "tsx" });
      expect(viaMcp.ok).toBe(false);
      expect(viaMcp.errors).toEqual(big.body.errors);
      expect(performance.now() - t0).toBeLessThan(3_000);
    } finally {
      await c.close();
    }

    // Under the ceiling, the shape that cost the most: line after line of a bare `import`.
    t0 = performance.now();
    const slow = await reader.post("/applets/check", { body: "import\n".repeat(56_000), extension: "tsx" });
    expect(slow.status, slow.text).toBe(200);
    expect(slow.body.ok).toBe(false);
    expect(performance.now() - t0).toBeLessThan(5_000);
  });
});
