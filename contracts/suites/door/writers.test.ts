// Who wrote it, in words a person reads (T-476 picks, "changes say who"). A write's stamp says which key made it
// (`via`, write-stamp.ts); a key is named for an app's client id, which no person can read. The token that the door
// signs may carry the name the person approved (top-level `key_label`: the app's name on the consent page), and the
// vault keeps it beside the key: `GET /api/writers` names every key that has written, so an app can say "Claude"
// where it said "An app (3f2a…)" or "You, in another app".
import { beforeAll, describe, expect, test } from "bun:test";
import { door, fp, lacks, mcp, rest, runId, safeFetch, shape, vaultUrl } from "./_door.ts";
import { connect, type Connected, type Discovery } from "./_connect.ts";

const RUN = runId("writers");
type Writer = { via: string; name: string | null; kind: string | null; seen_at: string };
const writersWith = async (bearer: string) => {
  const r = await safeFetch(`${vaultUrl()}/api/writers`, { headers: { authorization: `Bearer ${bearer}` } });
  return { status: r.status, body: (await r.json().catch(() => null)) as { writers: Writer[] } | null };
};

describe.skipIf(lacks("oauth-approval"))("a write names its writer in words", () => {
  let app: Connected & Discovery;
  let appName: string;
  let via: string;
  beforeAll(async () => {
    appName = `Door AI ${runId("w")}`;
    app = await connect({ appName });
    const c = await mcp("write", { bearer: app.access });
    try {
      await c.call("create-note", { content: "written by the AI", path: `${RUN}/by-ai` });
    } finally {
      await c.close();
    }
    const seen = await rest("read").get(`/notes/${encodeURIComponent(`${RUN}/by-ai`)}`);
    via = seen.body?.createdVia;
  });

  test("the app's writes say which key made them, a key of its own", () => {
    expect(typeof via).toBe("string");
    expect(via.startsWith("key:")).toBe(true);
    fp("writers/app.via", via.replace(app.clientId, "<client>"));
  });

  test("the vault names that key with the name the person approved", async () => {
    const r = await writersWith(app.access);
    expect(r.status).toBe(200);
    const w = r.body!.writers.find((x) => x.via === via);
    expect(w).toBeDefined();
    expect(w!.name).toBe(appName);
    expect(w!.kind).toBe("app");
    expect(Number.isNaN(Date.parse(w!.seen_at))).toBe(false);
    fp("writers/list.shape", shape({ writers: [w] }));
  });

  test("any reader of the whole vault sees the names, not only the writer", async () => {
    const r = await rest("read").get("/writers");
    expect(r.status).toBe(200);
    expect(r.body.writers.some((x: Writer) => x.via === via && x.name === appName)).toBe(true);
  });

  // T-709 (field studies): over MCP an agent saw only `key:<id>` and guessed who wrote from a record's text, or misread
  // a key's ending. A record now names its writer beside the stamp, which stays as it was.
  test.skipIf(lacks("writer-names"))("over MCP a record and a list name the writer beside its key", async () => {
    const c = await mcp("read");
    try {
      const one = await c.call("query-records", { id: `${RUN}/by-ai` });
      expect(one.createdVia).toBe(via);
      expect(one.createdViaName).toBe(appName);
      expect(one.lastUpdatedViaName).toBe(appName);
      const list = await c.call("query-records", { path_prefix: `${RUN}/by-ai`, include_body: false });
      const rows = Array.isArray(list) ? list : list.records;
      expect(rows.map((r: any) => [r.createdVia, r.createdViaName])).toEqual([[via, appName]]);
    } finally {
      await c.close();
    }
  });

  test("after a refresh the app's writes keep the same key and name", async () => {
    const res = await safeFetch(app.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: app.refresh!, client_id: app.clientId }),
    });
    expect(res.status).toBe(200);
    const fresh = await res.json();
    app.access = fresh.access_token;
    app.refresh = fresh.refresh_token;
    const c = await mcp("write", { bearer: app.access });
    try {
      await c.call("create-note", { content: "again", path: `${RUN}/again` });
    } finally {
      await c.close();
    }
    const seen = await rest("read").get(`/notes/${encodeURIComponent(`${RUN}/again`)}`);
    expect(seen.body.createdVia).toBe(via);
    const r = await writersWith(app.access);
    expect(r.body!.writers.filter((x) => x.via === via).map((x) => x.name)).toEqual([appName]);
  });

  test("no request can name its own writer: a write's header leaves the name as signed", async () => {
    const r = await safeFetch(`${vaultUrl()}/api/notes`, {
      method: "POST",
      headers: { authorization: `Bearer ${app.access}`, "content-type": "application/json", "parachute-key-label": "Someone else", "x-key-label": "Someone else" },
      body: JSON.stringify({ content: "header try", path: `${RUN}/header` }),
    });
    expect([200, 201]).toContain(r.status);
    const w = await writersWith(app.access);
    expect(w.body!.writers.some((x) => x.name === "Someone else")).toBe(false);
  });

  test("a reader without a token is refused", async () => {
    const r = await safeFetch(`${vaultUrl()}/api/writers`);
    expect(r.status).toBe(401);
    fp("writers/no-token.status", r.status);
  });
});
