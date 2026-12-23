// A record's text is untrusted, so some URIs are never links out of the vault: `javascript:`, `data:`, `vbscript:`
// and (T-1527) `file:`, in any case. A click on one must not run script or open a file on the reader's machine.
// Written in a body they record no link; added as `links.add {href}` they are refused, on both doors. Other schemes
// still link out, and `?href=` finds them.
// Fixed in packages/vault (core/src/wikilinks.ts NEVER_LINK_SCHEMES). Mutant "file-uri-links-out" puts the bug back.
import { describe, expect, test } from "bun:test";
import { enc, mcp, operator, runId, services } from "../lib.ts";
import { linkEdges } from "../_links.ts";

const s = services();
const R = runId("ls");
const OK = `https://example.com/${R}/spec`;

async function make(path: string, content: string): Promise<string> {
  const r = await operator().post("/notes", { path, content });
  if (r.status !== 201) throw new Error(`setup: ${path} gave ${r.status}`);
  return (r.body as { id: string }).id;
}

async function hrefs(id: string): Promise<string[]> {
  const r = await operator().get(`/notes/${id}?include_links=true`);
  expect(r.status).toBe(200);
  return linkEdges(id, r.body.links).flatMap((e) => (e.href ? [e.href] : [])).sort();
}

describe("schemes that are never links out", () => {
  test("a file: link written in a body records no link; an https: one does, and ?href= finds it", async () => {
    const id = await make(`${R}/body`, `[spec](${OK}) [pw](file:///etc/passwd) <FILE:///${R}/x> [js](javascript:alert(1))`);
    expect(await hrefs(id)).toEqual([OK]);
    const found = await operator().get(`/notes?href=${enc(OK)}`);
    expect(found.status).toBe(200);
    expect((found.body as { id: string }[]).map((n) => n.id)).toEqual([id]);
    const none = await operator().get(`/notes?href=${enc("file:///etc/passwd")}`);
    expect(none.body).toEqual([]);
  });

  test("links.add with a file: href is refused over REST and MCP, in any case, and nothing is written", async () => {
    const id = await make(`${R}/add`, "no links");
    const viaRest = await operator().patch(`/notes/${id}`, { force: true, links: { add: [{ href: `FILE:///${R}/x`, relationship: "cites" }] } });
    expect(viaRest.status).toBeGreaterThanOrEqual(400);
    expect(viaRest.status).toBeLessThan(500);
    expect(viaRest.body.field).toBe("links.add.0.href");
    const c = await mcp(`${s.vaultViaHub}/mcp`, s.operatorToken);
    try {
      const refusal = await c.refused("update-note", { force: true, id, links: { add: [{ href: "file:///etc/passwd", relationship: "cites" }] } });
      expect(refusal?.field).toBe("links.add.0.href");
    } finally {
      await c.close();
    }
    expect(await hrefs(id)).toEqual([]);
  });
});
