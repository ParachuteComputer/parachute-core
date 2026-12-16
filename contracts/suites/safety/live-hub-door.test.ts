// The live socket through the hub: a refused subscribe says why, and a revoked pass stops at once (T-700 P1-6, P1-7).
//
// P1-6. A subscribe the vault refuses before upgrading (`?snapshot=bogus`: 400 invalid_query) came back through the
// hub as 101 and then close 1011 "upstream error", so a client saw a broken socket instead of the vault's 400. The
// hub now dials the vault first and hands a refusal back as the vault's own HTTP status and body.
//
// P1-7. Revoking a pass at the hub refused REST at once, but a live socket under it kept streaming until the vault's
// revocation list (cached up to 60 s) caught up, about a minute. The hub now tells the vaults on its own box straight
// away, so the socket closes 4401 within a second or two and no later write reaches it.
//
// Spoken black-box: a raw WebSocket handshake to the hub (node:http, so the refusal's status and body are visible),
// and a subscribe through the hub revoked with the hub's CLI. Candidate only (safety/).
import http from "node:http";
import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, test } from "bun:test";
import { checkUrl } from "../../harness/guard.ts";
import { hubCli } from "../../harness/services.ts";
import { rest, runId, services } from "../lib.ts";
import { claims, note, pass, subscribe, type LiveSocket } from "./_lib.ts";

const s = services();
const TAG = `${runId("now").replace(/-/g, "")}revoke`;
const open: LiveSocket[] = [];

afterAll(() => {
  for (const ws of open) ws.close();
});

/** A WebSocket handshake to `url`, as a client sends it: 101, or the refusal's status and body. */
function handshake(url: string): Promise<{ status: number; body: string }> {
  checkUrl(url);
  const u = new URL(url);
  return new Promise((resolve, reject) => {
    const req = http.request({
      hostname: u.hostname,
      port: u.port,
      path: `${u.pathname}${u.search}`,
      headers: {
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      resolve({ status: 101, body: "" });
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

describe("the live socket through the hub", () => {
  test("a subscribe the vault refuses comes back as the vault's 400, not 101 then 1011", async () => {
    const r = await handshake(`${s.vaultViaHub}/api/subscribe?snapshot=bogus`);
    const body = r.status === 101 ? {} : (JSON.parse(r.body) as Record<string, unknown>);
    expect({ status: r.status, error_type: body.error_type, field: body.field }).toEqual({
      status: 400,
      error_type: "invalid_query",
      field: "snapshot",
    });
  });

  test("revoked at the hub on the same box: closed 4401 within 2 s, and no frame for a write after", async () => {
    const token = await pass({ level: "read" });
    const ws = await subscribe(token, `?tag=${TAG}`);
    open.push(ws);
    const closed = ws.waitFor(() => false, "close", 30_000).then(
      () => 0,
      (err: Error) => Number(/closed (\d+)/.exec(err.message)?.[1] ?? -1),
    );
    await note(`${TAG}/before.md`, "before revoke", [TAG]);
    await ws.waitFor((f) => f.type === "upsert" && f.note.content === "before revoke", "the write before the revoke");

    await hubCli(s, ["auth", "revoke-token", claims(token).jti]);
    const t0 = Date.now();
    await note(`${TAG}/after.md`, "after revoke", [TAG]);
    const code = await Promise.race([closed, Bun.sleep(2_000).then(() => 0)]);
    const elapsed = Date.now() - t0;
    await Bun.sleep(300);
    const upserts = ws.frames.filter((f) => f.type === "upsert").map((f) => f.note.content as string);
    expect({ code, inTime: elapsed < 2_000, upserts }).toEqual({ code: 4401, inTime: true, upserts: ["before revoke"] });
    expect((await rest(s.vaultViaHub, token).get("/notes?limit=1")).status).toBe(401);
  }, 60_000);
});
