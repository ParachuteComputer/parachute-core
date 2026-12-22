import { expect, test } from "bun:test";
import type { Reach } from "./index.ts";
import { fakeDoor, signedIn } from "./testing.ts";

const rw = "vault:v:read vault:v:write";
const table: [what: string, scope: string, claims: Record<string, unknown>, reach: Reach][] = [
  ["an ordinary sign-in", rw, {}, { level: "write", types: "all", owner: null, applets: true }],
  ["read only", "vault:v:read", {}, { level: "read", types: "all", owner: null, applets: true }],
  ["admin, in the unnamed form", "vault:read vault:admin", {}, { level: "admin", types: "all", owner: null, applets: true }],
  ["another vault's scope says nothing of this one", "vault:v:read vault:other:admin", {}, { level: "read", types: "all", owner: null, applets: true }],
  ["no vault scope at all", "account:self:admin", {}, { level: "unknown", types: "all", owner: null, applets: true }],
  ["a key limited to some types", rw, { permissions: { scoped_tags: ["person"] } }, { level: "write", types: ["person"], owner: null, applets: false }],
  ["a limited key that reads applets", rw, { permissions: { scoped_tags: ["person", "parachute/applet"] } }, { level: "write", types: ["person", "parachute/applet"], owner: null, applets: true }],
  ["a grant whose types the token doesn't name", rw, { permissions: { grant: "g1" } }, { level: "write", types: "unknown", owner: null, applets: null }],
  ["a token that says nothing", rw, { sub: undefined }, { level: "write", types: "unknown", owner: null, applets: null }],
  ["a member of someone else's vault", rw, { member: ["v"] }, { level: "write", types: "all", owner: false, applets: true }],
  ["a member somewhere else", rw, { member: ["other"] }, { level: "write", types: "all", owner: null, applets: true }],
];

for (const [what, scope, claims, reach] of table) {
  test(`reach: ${what}`, async () => {
    const { session } = await signedIn({}, fakeDoor({ scope, claims }));
    expect(session.reach()).toEqual(reach);
  });
}

test("reach: still answers once access has ended", async () => {
  const { session } = await signedIn();
  await session.signOut();
  expect(session.reach().level).toBe("write");
});
