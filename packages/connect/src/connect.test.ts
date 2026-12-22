import { describe, expect, test } from "bun:test";
import { connect } from "./connect.ts";
import { doorOrigin } from "./door.ts";
import { MemoryKV } from "./storage.ts";
import { APP, DOOR, fakeDoor, REDIRECT, signedIn } from "./test-helpers.ts";

function setup(door = fakeDoor()) {
  const storage = { session: new MemoryKV(), local: new MemoryKV() };
  let went = "";
  const c = connect({ app: APP, redirectUri: REDIRECT, fetch: door.fetch, storage, idb: async () => ({}) as any, locks: null, navigate: (u) => (went = u) });
  return { c, door, storage, went: () => went };
}

describe("signing in", () => {
  test("the authorize URL carries PKCE S256, a state, and the registered client; the door is remembered", async () => {
    const { c, door, went, storage } = setup();
    const url = new URL(await c.signIn({ door: "door.test" }));
    expect(went()).toBe(url.href);
    expect(url.origin + url.pathname).toBe(`${DOOR}/oauth/authorize`);
    const q = url.searchParams;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(q.get("state")).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(q.get("client_id")).toBe("client-1");
    expect(q.get("redirect_uri")).toBe(REDIRECT);
    expect(c.doorChoices()).toEqual([{ label: "door.test", door: DOOR }]);
    expect(door.calls.filter((x) => x === "POST /oauth/register")).toHaveLength(1);
    // The verifier stays in this tab's session storage and never travels in the URL.
    const pending = JSON.parse(storage.session.getItem(`parachute-connect:${APP}:pending`)!);
    expect(pending.issuer).toBe(DOOR);
    expect(url.href).not.toContain(pending.verifier);
  });

  test("a reply with another state is refused, and no code is spent", async () => {
    const { c, door } = setup();
    await c.signIn({ door: DOOR });
    door.codes.set("c1", "ok");
    await expect(c.resume(`${REDIRECT}?code=c1&state=not-mine`)).rejects.toMatchObject({ code: "state_mismatch" });
    expect(door.calls).not.toContain("POST /oauth/token");
  });

  test("a reply naming another issuer is refused (RFC 9207 mix-up defence)", async () => {
    const { c, door } = setup();
    const state = new URL(await c.signIn({ door: DOOR })).searchParams.get("state");
    door.codes.set("c1", "ok");
    await expect(c.resume(`${REDIRECT}?code=c1&state=${state}&iss=${encodeURIComponent("https://evil.test")}`)).rejects.toMatchObject({ code: "iss_mismatch" });
    expect(door.calls).not.toContain("POST /oauth/token");
  });

  test("a door that promises iss must send it", async () => {
    const { c, door } = setup(fakeDoor({ iss: true }));
    const state = new URL(await c.signIn({ door: DOOR })).searchParams.get("state");
    door.codes.set("c1", "ok");
    await expect(c.resume(`${REDIRECT}?code=c1&state=${state}`)).rejects.toMatchObject({ code: "iss_mismatch" });
  });

  test("the right state and iss: tokens, the vault's name and URL from the token reply", async () => {
    const { c, door } = setup();
    const state = new URL(await c.signIn({ door: DOOR })).searchParams.get("state");
    door.codes.set("c1", "ok");
    const s = await c.resume(`${REDIRECT}?code=c1&state=${state}&iss=${encodeURIComponent(DOOR)}`);
    expect(s?.vault).toEqual({ name: "v", url: `${DOOR}/vault/v` });
    // The sign-in in flight is used once.
    await expect(c.resume(`${REDIRECT}?code=c1&state=${state}`)).resolves.toBe(s);
  });

  test("an error reply is reported, not exchanged", async () => {
    const { c, door } = setup();
    const state = new URL(await c.signIn({ door: DOOR })).searchParams.get("state");
    await expect(c.resume(`${REDIRECT}?error=access_denied&state=${state}`)).rejects.toMatchObject({ code: "access_denied" });
    expect(door.calls).not.toContain("POST /oauth/token");
  });

  test("a later page load restores the session from storage", async () => {
    const { storage, door } = await signedIn();
    const again = connect({ app: APP, redirectUri: REDIRECT, fetch: door.fetch, storage, locks: null, idb: async () => ({}) as any });
    expect((await again.resume(REDIRECT))?.vault.name).toBe("v");
  });

  test("a door address is https unless it is this computer", async () => {
    const { c } = setup();
    await expect(c.discover("http://door.test")).rejects.toMatchObject({ code: "bad_door" });
    expect(doorOrigin("door.test")).toBe("https://door.test");
    expect(doorOrigin("localhost:1939")).toBe("http://localhost:1939");
    expect(doorOrigin("[::1]:1939")).toBe("http://[::1]:1939");
  });
});

test("the platform's own WebSocket fits the option as it is (types only)", () => {
  const opts: Parameters<typeof connect>[0] = { app: APP, WebSocket: globalThis.WebSocket };
  expect(opts.WebSocket).toBe(globalThis.WebSocket);
});

test("an address that serves a web page, not OAuth metadata, is not a door (a ConnectError, not a parse error)", async () => {
  const html = (async () => new Response("<!doctype html>", { status: 200 })) as unknown as typeof fetch;
  const c = connect({ app: APP, redirectUri: REDIRECT, fetch: html, storage: { session: new MemoryKV(), local: new MemoryKV() }, locks: null, idb: async () => ({}) as any });
  await expect(c.discover("https://site.test")).rejects.toMatchObject({ code: "not_a_door" });
});
