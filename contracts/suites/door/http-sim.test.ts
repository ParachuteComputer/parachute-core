// Surface: what a caller with only HTTP needs from the records door (T-797, from a cold simulation of an agent that
// had never seen Parachute). Each is something that agent tripped on: a field-declaration word no field takes saved
// in silence, a `/` in a name that matched no route, a `sort` word that sorted the other way, an `if_exists` that
// meant nothing, a `fields[...]` filter that filtered nothing, and a deleted record coming back without its types.
// These live in the engine every door shares; the scope 403s are each door's own routing and are not pinned here.
import { describe, expect, test } from "bun:test";
import { enc, rest, runId } from "./_door.ts";

const api = rest("write");

/** The `X-Parachute-Warnings` header, decoded. */
function warnings(h: Headers): { code?: string; param?: string; did_you_mean?: string; message?: string }[] {
  const raw = h.get("x-parachute-warnings");
  return raw ? JSON.parse(decodeURIComponent(raw)) : [];
}

describe("the records door, called cold", () => {
  test("a field-declaration word no field takes is refused 400 with the word it means, and nothing is saved", async () => {
    const name = runId("sim-type").toLowerCase();
    const r = await api.put(`/types/${enc(name)}`, { fields: { stage: { type: "string", values: ["lead", "won"], strict: true } } });
    expect(r.status, JSON.stringify(r.body)).toBe(400);
    expect(r.body.error).toBe("unknown_parameter");
    expect(r.body.field).toBe("fields.stage.values");
    expect(r.body.did_you_mean).toBe("enum");
    expect((await api.get(`/types/${enc(name)}`)).status).toBe(404);
    // The word it means is taken, and holds.
    expect((await api.put(`/types/${enc(name)}`, { fields: { stage: { type: "string", enum: ["lead", "won"], strict: true } } })).status).toBe(200);
    const bad = await api.post("/records", { path: `${runId("sim")}/stage`, body: "made up", types: [name], fields: { stage: "maybe" } });
    expect(bad.status).toBe(422);
  });

  test("a name with a `/` in the URL path answers 404 with the %2F form to use, a sub-route kept after it", async () => {
    const base = runId("sim");
    expect((await api.post("/records", { path: `${base}/Alex-Rivera`, body: "made up" })).status).toBe(201);
    const wrong = await api.get(`/records/${base}/Alex-Rivera`);
    expect(wrong.status).toBe(404);
    expect(wrong.body.did_you_mean).toBe(`/api/records/${enc(base)}%2FAlex-Rivera`);
    expect((await api.get(`/records/${enc(`${base}/Alex-Rivera`)}`)).status).toBe(200);
    const sub = await api.get(`/types/sim/theme/effective`);
    expect(sub.status).toBe(404);
    expect(sub.body.did_you_mean).toBe("/api/types/sim%2Ftheme/effective");
    // The hint names only a sub-route the request's method serves: a GET is never sent to a DELETE-only route.
    const get = await api.get(`/records/${base}/Alex-Rivera/attachments/a1`);
    expect(get.status).toBe(404);
    expect(get.body.did_you_mean).toBe(`/api/records/${enc(base)}%2FAlex-Rivera%2Fattachments%2Fa1`);
    const del = await api.del(`/records/${base}/Alex-Rivera/attachments/a1`);
    expect(del.status).toBe(404);
    expect(del.body.did_you_mean).toBe(`/api/records/${enc(base)}%2FAlex-Rivera/attachments/a1`);
  });

  test("a `sort` other than asc or desc is named in a warning with the nearer one; any case of desc sorts newest first", async () => {
    const r = await api.get("/records?sort=newest&limit=1");
    expect(r.status).toBe(200);
    const w = warnings(r.headers).find((x) => x.param === "sort");
    expect(w?.code).toBe("invalid_value");
    expect(w?.did_you_mean).toBe("desc");
    const nulls = await api.get("/records?sort=desc_nulls_last&limit=1");
    expect(warnings(nulls.headers).find((x) => x.param === "sort")?.did_you_mean).toBe("desc");
    const base = runId("sim-sort");
    await api.post("/records", { path: `${base}/a`, body: "first" });
    await api.post("/records", { path: `${base}/b`, body: "second" });
    const desc = await api.get(`/records?path_prefix=${enc(base)}&sort=DESC`);
    expect(warnings(desc.headers).find((x) => x.param === "sort")).toBeUndefined();
    expect(desc.body.map((n: { path: string }) => n.path)).toEqual([`${base}/b`, `${base}/a`]);
  });

  test("an `if_exists` the door doesn't know is refused 400, nothing written; a taken path's 409 names if_exists", async () => {
    const base = runId("sim-ifx");
    const bad = await api.post("/records", { path: `${base}/one`, body: "x", if_exists: "skip" });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(bad.body.field).toBe("if_exists");
    expect(bad.body.did_you_mean).toBe("ignore");
    expect((await api.get(`/records/${enc(`${base}/one`)}`)).status).toBe(404);
    expect((await api.post("/records", { path: `${base}/one`, body: "x" })).status).toBe(201);
    const taken = await api.post("/records", { path: `${base}/one`, body: "y" });
    expect(taken.status).toBe(409);
    expect(taken.body.hint).toContain("if_exists");
  });

  test("`fields[status]=` filters records (and aggregate), while `filter[status]=` warns with `fields[status][eq]`", async () => {
    const base = runId("sim-fields");
    expect((await api.post("/records", { path: `${base}/a`, body: "active one", fields: { status: "active" } })).status).toBe(201);
    expect((await api.post("/records", { path: `${base}/b`, body: "paused one", fields: { status: "paused" } })).status).toBe(201);
    const filtered = await api.get(`/records?pathPrefix=${enc(`${base}/`)}&fields%5Bstatus%5D=active`);
    expect(filtered.status, JSON.stringify(filtered.body)).toBe(200);
    expect(filtered.body.map((n: { path: string }) => n.path)).toEqual([`${base}/a`]);
    expect(warnings(filtered.headers).filter((w) => w.code === "unknown_parameter")).toEqual([]);
    const bad = await api.get("/records?filter%5Bstatus%5D=active&limit=1");
    expect(bad.status).toBe(200);
    expect(JSON.stringify(warnings(bad.headers))).toContain("fields[status][eq]");
  });

  test("a deleted record comes back with its types and plain tags", async () => {
    const name = runId("sim-client").toLowerCase();
    expect((await api.put(`/types/${enc(name)}`, { fields: { focus: { type: "string" } } })).status).toBe(200);
    const made = await api.post("/records", { path: `${runId("sim")}/client`, body: "made up", types: [name], tags: ["sim-cohort"], fields: { focus: "delegation" } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    expect((await api.del(`/records/${made.body.id}`)).status).toBeLessThan(300);
    const versions = await api.get(`/records/${made.body.id}/versions`);
    expect(versions.status).toBe(200);
    const ix = versions.body.versions[0].version_ix;
    const back = await api.post(`/records/${made.body.id}/restore`, { version_ix: ix });
    expect(back.status, JSON.stringify(back.body)).toBe(200);
    expect(back.body.types).toEqual([name]);
    expect(back.body.tags).toEqual(["sim-cohort"]);
    expect(back.body.fields).toEqual({ focus: "delegation" });
  });
});
