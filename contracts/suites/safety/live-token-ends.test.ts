// An open live socket stops when its token stops (T-700 B2).
//
// The live socket (<vault>/api/subscribe) checked its token once, at the first message. After that a self-hosted
// vault kept streaming every write to it: past the token's exp, and after the hub revoked it (a key revoked, a member
// removed, a password reset), while REST with the same token got 401. The cloud door already checked each socket's
// token before delivering.
//
// Fixed in packages/vault (src/ws-server.ts): the socket keeps the token and its exp. No frame goes out past exp (the
// check runs before every event and on every client frame), and every 10 s each socket's token goes through the full
// auth seam again, so a revoked one closes once the vault's revocation list (cached up to 60 s) has it. Both close
// 4401. A client that re-auths with a fresh token before exp keeps its socket.
//
// Spoken black-box: a WebSocket through the hub, first message {"type":"auth","token"}; passes from the hub's CLI;
// a short-lived pass is the same pass re-signed with an earlier exp by the box's own key (_lib.ts resignClaims).
// Candidate only (safety/). The revocation case waits out the vault's revocation cache, up to about 70 s.
import { afterAll, describe, expect, test } from "bun:test";
import { hubCli } from "../../harness/services.ts";
import { rest, runId, services } from "../lib.ts";
import { claims, note, pass, resignClaims, subscribe, type LiveSocket } from "./_lib.ts";

const s = services();
const TAG = `${runId("live").replace(/-/g, "")}watch`;
const open: LiveSocket[] = [];

afterAll(() => {
  for (const ws of open) ws.close();
});

/** The same pass, ending `seconds` from now; with its exp in ms. */
function endingIn(token: string, seconds: number): { token: string; exp: number } {
  const exp = Math.floor(Date.now() / 1000) + seconds;
  return { token: resignClaims(token, { exp }), exp: exp * 1000 };
}

/** Subscribe to `?tag=<TAG>` under `token`; also records how the socket closed. */
async function watch(token: string): Promise<LiveSocket & { closed: Promise<{ code: number; reason: string }> }> {
  const ws = await subscribe(token, `?tag=${TAG}`);
  open.push(ws);
  const closed = ws
    .waitFor(() => false, "close", 120_000)
    .then(
      () => ({ code: 0, reason: "" }),
      (err: Error) => {
        const m = /closed (\d+) ?(.*?) before/.exec(err.message);
        return m ? { code: Number(m[1]), reason: m[2]! } : { code: -1, reason: err.message };
      },
    );
  return Object.assign(ws, { closed });
}

const upserts = (ws: LiveSocket) => ws.frames.filter((f) => f.type === "upsert").map((f) => f.note.content as string);

describe("a live socket stops when its token stops", () => {
  test("past the token's exp: no frame for a later write, closed 4401", async () => {
    const short = endingIn(await pass({ level: "read" }), 8);
    const ws = await watch(short.token);
    await note(`${TAG}/before-exp.md`, "before exp", [TAG]);
    await ws.waitFor((f) => f.type === "upsert" && f.note.content === "before exp", "the write before exp");

    // Write just after exp: the frame must not go out.
    await Bun.sleep(short.exp - Date.now() + 150);
    await note(`${TAG}/after-exp.md`, "after exp", [TAG]);
    const closed = await Promise.race([ws.closed, Bun.sleep(15_000).then(() => ({ code: 0, reason: "still open" }))]);
    // The reason pins which check closed it: the one before each frame, not the 10 s one (which says "token no longer
    // valid"), so a missing per-frame check can't hide behind a check that happened to run in between.
    expect({ closed: closed.code, reason: closed.reason, upserts: upserts(ws) }).toEqual({ closed: 4401, reason: "token expired", upserts: ["before exp"] });
  }, 40_000);

  test("revoked at the hub: closed 4401 within the revocation window, no frame after, and REST refuses it too", async () => {
    const token = await pass({ level: "read" });
    const ws = await watch(token);
    await note(`${TAG}/before-revoke.md`, "before revoke", [TAG]);
    await ws.waitFor((f) => f.type === "upsert" && f.note.content === "before revoke", "the write before the revoke");

    await hubCli(s, ["auth", "revoke-token", claims(token).jti]);
    // The vault's revocation list is cached up to 60 s, and the socket is checked every 10 s.
    const closed = await Promise.race([ws.closed, Bun.sleep(85_000).then(() => ({ code: 0, reason: "still open" }))]);
    expect(closed.code).toBe(4401);
    await note(`${TAG}/after-revoke.md`, "after revoke", [TAG]);
    await Bun.sleep(500);
    expect(upserts(ws)).toEqual(["before revoke"]);
    expect((await rest(s.vaultViaHub, token).get("/notes?limit=1")).status).toBe(401);
  }, 120_000);

  test("a client that re-auths with a fresh token before exp keeps its socket past the old exp", async () => {
    const token = await pass({ level: "read" });
    const short = endingIn(token, 8);
    const ws = await watch(short.token);
    ws.send(JSON.stringify({ type: "auth", token })); // the same pass, ending later (an hour, the mint's default)
    await Bun.sleep(short.exp - Date.now() + 1_000);
    await note(`${TAG}/after-refresh.md`, "after refresh", [TAG]);
    await ws.waitFor((f) => f.type === "upsert" && f.note.content === "after refresh", "the write after the old exp");
    const closed = await Promise.race([ws.closed, Bun.sleep(500).then(() => null)]);
    expect(closed).toBeNull();
  }, 40_000);
});
