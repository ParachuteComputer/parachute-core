// Sharing a vault by email (T-476; parachute-cloud vault-members.ts, the app's Sharing on Parachute Cloud): the owner
// invites an address; the link's code shows the invite and opens nothing; Join mails the address a sign-in code; that
// code lets the person in, as a member (read and write, or read only; never admin); Parachute's own web app is then
// minted a token for the vault, and their writes are stamped as them; the owner ends it and their next request is
// refused; a member leaves by themself. HTTP only. Parachute Cloud has it; a box shares by link and key
// (sharing.test.ts); a personal door mails nothing and lets a person in another way (deliberate.json `share-by-email`).
//
// The door must echo its mail for a run (the dev headers a staging or local Cloud door sends: the invite's link, the
// sign-in code); on a door that doesn't, the first test fails with that said. What a run leaves on the vault (invites,
// members) is taken back and ended after it, so a reused door's limits aren't spent.
import { afterAll, describe, expect, test } from "bun:test";
import { door, enc, fp, lacks, safeFetch } from "./_door.ts";
import { letIn, ownApp, ownerOf, tag, tidy, vaultOf } from "./_share.ts";

const d = door();
const owner = ownerOf(d.vault);
const vault = vaultOf(d.vault);

afterAll(async () => {
  if (d.release !== "0.9.1" || lacks("share-by-email")) return;
  await tidy(d.vault);
});

// 0.9.1 doors only: an older line (a 0.8 Cloud, a 0.9 box) has nothing here, and the entry names no difference there.
describe.skipIf(d.release !== "0.9.1" || lacks("share-by-email"))("sharing a vault by email", () => {
  test("invite an address; the link opens nothing; the mailed code lets them in, writing as themself; End refuses their next request", async () => {
    const email = `bo-${tag()}@example.com`;
    const { go, code } = await letIn(email, "Bo", "write");
    // used once
    expect((await go("/account/invites/look", { json: { code } })).status).toBe(404);
    const t = await ownApp(go, `vault:${d.vault}:read vault:${d.vault}:write`);
    expect(t, "Parachute's own web app is minted a token for the shared vault").toBeString();
    // never admin, and no other vault of the owner's
    expect(await ownApp(go, `vault:${d.vault}:admin`)).toBeNull();
    expect(await ownApp(go, `vault:${d.otherVault}:read`)).toBeNull();
    const made = await vault(t!, "/api/notes", { method: "POST", body: JSON.stringify({ content: "Dal (made up)", path: `share-by-email/${tag()}` }) });
    expect(made.status).toBe(201);
    const sub = JSON.parse(Buffer.from(t!.split(".")[1]!, "base64url").toString()).sub as string;
    const names = await safeFetch(`${d.issuer}/account/vaults/${enc(d.vault)}/names?by=${sub}`, { headers: { authorization: `Bearer ${t}` } });
    expect(((await names.json()) as any).names[sub]).toEqual({ name: "Bo", you: true });
    // the owner's list: Bo, by email; then End
    const people = await owner("GET", "/people");
    const bo = (people.json.people as any[]).find((p) => p.email === email);
    expect(bo).toMatchObject({ name: "Bo", can: "write", signs_in: "email" });
    // and the owner's other doors stay the owner's: a member makes no invite
    const refused = await go(`/account/vaults/${enc(d.vault)}/invites`, { auth: t!, json: { email: `cy-${tag()}@example.com`, name: "Cy" } });
    expect(refused.status).toBe(404);
    fp("share-by-email/member-invites", { status: refused.status, error: ((await refused.json()) as { error?: string }).error });
    // the vault is told at once: the next request is refused because of it, not because a token ran out
    expect((await owner("DELETE", `/people/${enc(bo.id)}`)).json).toMatchObject({ ended: true, cut_now: true });
    expect((await vault(t!, "/api/notes?limit=1")).status).toBe(401);
  });

  test("read only is read only; a member leaves by themself, and is refused after", async () => {
    const { go } = await letIn(`cy-${tag()}@example.com`, "Cy", "read");
    expect(await ownApp(go, `vault:${d.vault}:read vault:${d.vault}:write`)).toBeNull();
    const t = await ownApp(go, `vault:${d.vault}:read`);
    expect(t).toBeString();
    expect((await vault(t!, "/api/notes?limit=1")).status).toBe(200);
    expect((await vault(t!, "/api/notes", { method: "POST", body: JSON.stringify({ content: "x", path: `share-by-email/${tag()}` }) })).status).toBe(403);
    const left = await go(`/account/vaults/${enc(d.vault)}/membership`, { method: "DELETE", auth: t! });
    expect(left.status).toBe(200);
    expect((await vault(t!, "/api/notes?limit=1")).status).toBe(401);
  });
});
