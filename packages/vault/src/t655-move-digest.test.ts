/**
 * T-655 Phase 2: the move proof (tools/move/digest.ts) reads a vault's links two ways, from the box's database and
 * over REST, and they must agree. Schema 35 keeps links that reach no record in the same table, can hold one link
 * twice (in the text and by `links.add`), and a REST list page shows only the first few links each way.
 */
import { test, expect } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdirSync, rmSync } from "fs";
import { join } from "path";
import { tmpdir } from "os";
import { BunStore } from "./vault-store.ts";
import { handleNotes, handleTags, handleVault } from "./routes.ts";
import { digestFromBox, digestOverRest } from "../../../tools/move/digest.ts";

test("the REST digest equals the database digest: bound links only, each once, past a list page's first five", async () => {
  const dir = join(tmpdir(), `dg-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(dir, "assets"), { recursive: true });
  const db = new Database(join(dir, "vault.db"));
  const store = new BunStore(db);
  const targets = [];
  for (let i = 0; i < 8; i++) targets.push(await store.createNote(`t${i}`, { path: `T/n${i}` }));
  const hub = await store.createNote(`${targets.map((t, i) => `[[T/n${i}]]`).join(" ")} [[Nowhere]] [site](https://example.com/x)`, { path: "Hub" });
  await store.addLink(hub.id, { target: targets[0]!.id, relationship: "wikilink", metadata: { note: "dup" } });
  await store.addLink(hub.id, { target: targets[1]!.id, relationship: "cites", metadata: { why: "x" } });
  const get = async (p: string) => {
    const url = new URL(`http://x${p}`);
    const req = new Request(url);
    const rest = url.pathname.replace(/^\/api/, "");
    if (rest.startsWith("/notes")) return handleNotes(req, store, rest.slice("/notes".length));
    if (rest.startsWith("/tags")) return handleTags(req, store, "");
    if (rest.startsWith("/types")) return new Response("[]");
    if (rest === "/vault") return new Response(JSON.stringify({ description: null }));
    return new Response("{}", { status: 404 });
  };
  const viaRest = await digestOverRest(get as any, "v");
  const viaDb = await digestFromBox(join(dir, "vault.db"), join(dir, "assets"), "v");
  expect(viaRest.digests.links).toBe(viaDb.digests.links);
  expect(viaRest.digests.link_meta).toBe(viaDb.digests.link_meta);
  expect(viaDb.counts.links).toBe(9); // eight [[links]] and one `cites`; not [[Nowhere]] or the URL, the duplicate once
  db.close();
  rmSync(dir, { recursive: true, force: true });
});
