// What `parachute jobs run` lets a command's output do (jobs.ts readOutput) and how it is set up (jobsConfig): the
// command is the box owner's, but it may be a model's, so what it prints is checked before anything is written.
// The runner itself, against a served box, is contracts/suites/embedded/jobs.test.ts.
import { describe, expect, test } from "bun:test";
import { backoffS, jobsConfig, readOutput, takeableAt } from "./jobs.ts";

const REACH = ["Words/", "Summaries/"];
const ok = (s: string) => { const o = readOutput(s, REACH); if ("error" in o) throw new Error(o.error); return o; };
const refused = (s: string) => { const o = readOutput(s, REACH); expect("error" in o).toBe(true); return (o as { error: string }).error; };

describe("readOutput", () => {
  test("fields, files and a record inside the reach pass", () => {
    const o = ok(JSON.stringify({ fields: { gloss: "dog" }, files: [{ file: "perro.mp3", type: "audio/mpeg", field: "sound" }], create: { path: "Summaries/A", body: "x", types: ["summary"], fields: { by: "stub" } }, note: "ok" }));
    expect(o.files).toEqual([{ file: "perro.mp3", type: "audio/mpeg", field: "sound" }]);
    expect(o.create?.path).toBe("Summaries/A");
  });
  test("a log line before the JSON is fine", () => {
    expect(ok('loading model…\n{"note":"done"}').note).toBe("done");
  });
  test("a record outside the reach, or one that climbs out of it, is refused", () => {
    expect(refused(JSON.stringify({ create: { path: "Private/Journal/x" } }))).toMatch(/inside the reach/);
    expect(refused(JSON.stringify({ create: { path: "Words/../Private/x" } }))).toMatch(/inside the reach/);
  });
  test("a file outside its folder is refused", () => {
    for (const file of ["../x.mp3", "/etc/passwd", "a/b.mp3", ".hidden.mp3"]) expect(refused(JSON.stringify({ files: [{ file, type: "audio/mpeg" }] }))).toMatch(/JOB_OUT/);
  });
  test("a page dressed as a file type, publishing, the job or applet types, and unknown keys are refused", () => {
    expect(refused(JSON.stringify({ files: [{ file: "x.html", type: "text/html" }] }))).toMatch(/type/);
    expect(refused(JSON.stringify({ fields: { published: true } }))).toMatch(/published/);
    expect(refused(JSON.stringify({ create: { path: "Words/x", types: ["applet"] } }))).toMatch(/types/);
    expect(refused(JSON.stringify({ create: { path: "Words/x", types: ["job"] } }))).toMatch(/types/);
    expect(refused(JSON.stringify({ fields: { gloss: { nested: 1 } } }))).toMatch(/plain/);
    expect(refused(JSON.stringify({ token: "x" }))).toMatch(/unknown key/);
    expect(refused("not json")).toMatch(/no JSON/);
  });
});

describe("jobsConfig", () => {
  const base = ["run", "--hub", "http://127.0.0.1:1", "--vault", "v", "--token-file", "/t", "--kind", "word-sound", "--folder", "Jobs/Languages/", "--reach", "Words/"];
  test("a usual setup", () => {
    const c = jobsConfig([...base, "--", "make-sound", "--fast"], {});
    expect("error" in c).toBe(false);
    if (!("error" in c)) expect(c.command).toEqual(["make-sound", "--fast"]);
  });
  test("the key is never an argument, and a reach never holds the jobs", () => {
    expect(jobsConfig([...base, "--token", "x", "--", "c"], {})).toHaveProperty("error");
    expect(jobsConfig([...base, "--reach", "Jobs/", "--", "c"], {})).toHaveProperty("error");
    expect(jobsConfig([...base, "--reach", "jobs/languages/x/", "--", "c"], {})).toHaveProperty("error");
  });
  test("a command must end before its lease does", () => {
    expect(jobsConfig([...base, "--lease", "60", "--timeout", "60", "--", "c"], {})).toHaveProperty("error");
  });
});

describe("takeableAt", () => {
  const c = { kind: "word-sound", folder: "Jobs/Languages/", leaseS: 600 };
  const job = (m: Record<string, unknown>, path = "Jobs/Languages/x") => ({ id: "1", path, updatedAt: "", tags: ["job"], metadata: { kind: "word-sound", ...m } });
  test("waiting now, waiting until after, working until the lease ends, never when done or elsewhere", () => {
    expect(takeableAt(job({ status: "waiting" }), c)).toBe(0);
    expect(takeableAt(job({ status: "waiting", after: "2030-01-01T00:00:00Z" }), c)).toBe(Date.parse("2030-01-01T00:00:00Z"));
    expect(takeableAt(job({ status: "working", taken: "2030-01-01T00:00:00Z" }), c)).toBe(Date.parse("2030-01-01T00:00:00Z") + 600_000);
    expect(takeableAt(job({ status: "working", taken: "2030-01-01T00:00:00Z", until: "2030-01-01T02:00:00Z" }), c)).toBe(Date.parse("2030-01-01T02:00:00Z"));
    // a former taker's until, older than the taken of the one that took it since (and wrote none): from taken
    expect(takeableAt(job({ status: "working", taken: "2030-01-01T00:00:00Z", until: "2029-12-31T00:00:00Z" }), c)).toBe(Date.parse("2030-01-01T00:00:00Z") + 600_000);
    expect(takeableAt(job({ status: "done" }), c)).toBeNull();
    expect(takeableAt(job({ status: "waiting", kind: "word-picture" }), c)).toBeNull();
    expect(takeableAt(job({ status: "waiting" }, "Jobs/Library/x"), c)).toBeNull();
  });
  test("retries wait longer each time, an hour at most", () => {
    expect([1, 2, 3, 9].map((n) => backoffS(n))).toEqual([30, 120, 480, 3600]);
  });
});
