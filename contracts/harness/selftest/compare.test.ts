// Self-tests for harness/doors/compare.ts: pairing, self-expiring `lacks`, stale checks, schema validation, and
// `--fail-expired` drift expiry.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compare, expiredDrift, validateDeliberate, type Deliberate } from "../doors/compare.ts";
import { PROBE_IDS } from "../../suites/door/_probes.ts";

const fp = (o: Record<string, unknown>) => new Map(Object.entries(o).map(([k, v]) => [k, JSON.stringify(v)]));
const box = fp({ "a/approval": "consent screen", "a/stamp": "key:<client>", "a/same": 1 });
const cloud = fp({ "a/approval": "consent screen", "a/stamp": "mcp", "a/same": 1 });
const personal = fp({ "a/approval": "none", "a/stamp": "key:<client>", "a/same": 1 });
const deliberate: Deliberate[] = [
  { id: "stamp", keys: ["a/stamp"], between: ["box", "cloud"], status: "drift", review_by: "2027-03-01", owner: "t", why: "t" },
  { id: "approval", keys: ["a/approval"], between: ["box", "personal"], status: "drift", review_by: "2027-03-01", owner: "t", why: "t" },
];

describe("compare", () => {
  test("cloud and personal are each compared with the box, not with each other", () => {
    const r = compare({ "box-0.9.1": box, "cloud-0.9.1": cloud, "personal-0.9.1": personal }, deliberate);
    expect(r.ok).toBe(true);
    expect(r.summary).toStartWith("PASS compare (2 pairs;");
  });

  test("an unnamed difference from the box still fails", () => {
    const r = compare({ "box-0.9.1": box, "cloud-0.9.1": fp({ "a/approval": "consent screen", "a/stamp": "key:<client>", "a/same": 2 }) }, deliberate);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("1 unexplained");
  });

  test("with no box on the line, the doors there are still compared with each other", () => {
    const r = compare({ "cloud-0.9.1": cloud, "personal-0.9.1": personal }, deliberate);
    expect(r.summary).toContain("1 pair;");
  });
});

describe("self-expiring lacks entries", () => {
  const entry: Deliberate = {
    id: "export-key",
    keys: ["has/export-key", "exit/export-key.*"],
    between: ["box", "cloud"],
    lacks: ["cloud"],
    status: "drift",
    review_by: "2027-02-01",
    owner: "t",
    why: "cloud lacks export-key",
  };

  test("when the door still probes has/<id>: false, the entry applies and excuses its keys", () => {
    const r = compare(
      {
        "box-0.9.1": fp({ "has/export-key": true, "exit/export-key.mint": { can: "string" } }),
        "cloud-0.9.1": fp({ "has/export-key": false }),
      },
      [entry],
    );
    expect(r.ok).toBe(true);
    expect(r.summary).toContain("1 named differences; 0 unexplained; 0 stale entries");
  });

  test("when a probe flips from false to true, the entry stops excusing differences AND is flagged stale", () => {
    const r = compare(
      {
        "box-0.9.1": fp({ "has/export-key": true, "exit/export-key.mint": { can: "string", a: 1 } }),
        "cloud-0.9.1": fp({ "has/export-key": true, "exit/export-key.mint": { can: "string", a: 2 } }),
      },
      [entry],
    );
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("1 unexplained");
    expect(r.summary).toContain("1 stale entries");
    expect(r.report).toContain("cloud-0.9.1 now has export-key");
  });

  test("when a probe flips from false to true and every fact matches, compare still fails as stale", () => {
    const r = compare(
      {
        "box-0.9.1": fp({ "has/export-key": true, "exit/export-key.mint": { can: "string" } }),
        "cloud-0.9.1": fp({ "has/export-key": true, "exit/export-key.mint": { can: "string" } }),
      },
      [entry],
    );
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("0 unexplained; 1 stale entries");
    expect(r.report).toContain("cloud-0.9.1 now has export-key");
  });
});

describe("deliberate.json schema validation and review_by expiry", () => {
  test("requires decided on deliberate and valid YYYY-MM-DD review_by on drift", () => {
    const bad: Deliberate[] = [
      { id: "no-decided", keys: ["a/1"], between: ["box", "cloud"], status: "deliberate", owner: "o", why: "w" },
      { id: "delib-with-review", keys: ["a/2"], between: ["box", "cloud"], status: "deliberate", decided: "Aaron, 2026-12-11", review_by: "2027-02-01", owner: "o", why: "w" },
      { id: "no-review", keys: ["a/3"], between: ["box", "cloud"], status: "drift", owner: "o", why: "w" },
      { id: "bad-date", keys: ["a/4"], between: ["box", "cloud"], status: "drift", review_by: "2027-02-31", owner: "o", why: "w" },
      { id: "drift-with-decided", keys: ["a/5"], between: ["box", "cloud"], status: "drift", review_by: "2027-02-01", decided: "Aaron, 2026-12-11", owner: "o", why: "w" },
      { id: "lacks-no-has-key", keys: ["x/*"], between: ["box", "cloud"], lacks: ["cloud"], status: "drift", review_by: "2027-02-01", owner: "o", why: "w" },
    ];
    const errs = validateDeliberate(bad);
    expect(errs.some((e) => e.includes("no-decided"))).toBe(true);
    expect(errs.some((e) => e.includes("delib-with-review"))).toBe(true);
    expect(errs.some((e) => e.includes("no-review"))).toBe(true);
    expect(errs.some((e) => e.includes("bad-date"))).toBe(true);
    expect(errs.some((e) => e.includes("drift-with-decided"))).toBe(true);
    expect(errs.some((e) => e.includes("lacks-no-has-key"))).toBe(true);
    const unprobed = validateDeliberate([{ id: "no-such-probe", keys: ["has/no-such-probe"], between: ["box", "cloud"], lacks: ["cloud"], status: "drift", review_by: "2027-02-01", owner: "o", why: "w" }]);
    expect(unprobed).toEqual(["no-such-probe: lacks entry has no probe in suites/door/_probes.ts"]);

    const r = compare({ "box-0.9.1": fp({ "a/1": 1 }), "cloud-0.9.1": fp({ "a/1": 2 }) }, [bad[0]!]);
    expect(r.ok).toBe(false);
    expect(r.summary).toContain("schema error");
  });

  test("expiredDrift and failExpired flag past review_by only when opted in", () => {
    const entries: Deliberate[] = [
      { id: "past", keys: ["a/1"], between: ["box", "cloud"], status: "drift", review_by: "2027-01-15", owner: "o", why: "w" },
      { id: "due-today", keys: ["a/2"], between: ["box", "cloud"], status: "drift", review_by: "2027-02-01", owner: "o", why: "w" },
      { id: "future", keys: ["a/3"], between: ["box", "cloud"], status: "drift", review_by: "2027-03-01", owner: "o", why: "w" },
      { id: "settled", keys: ["a/4"], between: ["box", "cloud"], status: "deliberate", decided: "Aaron, 2026-12-11", owner: "o", why: "w" },
    ];
    expect(expiredDrift(entries, "2027-02-01").map((e) => e.id)).toEqual(["past"]);

    const prints = {
      "box-0.9.1": fp({ "a/1": 1, "a/2": 1, "a/3": 1, "a/4": 1 }),
      "cloud-0.9.1": fp({ "a/1": 2, "a/2": 2, "a/3": 2, "a/4": 2 }),
    };
    // Default (PR runs): does NOT fail for the calendar.
    const prRun = compare(prints, entries, { today: "2027-02-01" });
    expect(prRun.ok).toBe(true);
    expect(prRun.report).toContain("warning only");

    // Nightly / explicit check: fails when any drift entry is past review_by.
    const nightly = compare(prints, entries, { failExpired: true, today: "2027-02-01" });
    expect(nightly.ok).toBe(false);
    expect(nightly.summary).toContain("1 expired drift");
    expect(nightly.report).toContain("**past**");
  });

  test("the real suites/door/deliberate.json is schema-valid, probes every lacks id, and drops stale entries", () => {
    const file = resolve(import.meta.dir, "..", "..", "suites", "door", "deliberate.json");
    const entries = (JSON.parse(readFileSync(file, "utf8")) as { differences: Deliberate[] }).differences;
    expect(validateDeliberate(entries)).toEqual([]);

    const ids = new Set(entries.map((e) => e.id));
    expect(ids.has("add-attachment")).toBe(false);
    expect(ids.has("account-manage-types")).toBe(false);
    expect(ids.has("multi-vault-door")).toBe(false);
    // Gone once every door took the multi-vault key (T-700 pass 2); the admin session is its own entry.
    expect(ids.has("account-door-key")).toBe(false);
    const admin = entries.find((e) => e.id === "account-door-admin");
    expect(admin?.status).toBe("deliberate");
    expect(admin?.lacks).toEqual(["cloud", "personal"]);
    // oauth-approval excuses only what needs the consent screen: the account door's own facts run with a key.
    const oauth = entries.find((e) => e.id === "oauth-approval")!;
    for (const k of ["account-door/admin.*", "account-door/read.*", "account-door/write.*", "annotations/account.*", "refusals/account.*"]) expect(oauth.keys).not.toContain(k);
    expect(entries.find((e) => e.id === "account-door-account-credential")?.status).toBe("deliberate");
    expect(entries.find((e) => e.id === "account-door-account-credential")?.keys).toEqual([
      "has/account-door-account-credential",
      "account-door/account-credential",
    ]);
    expect(entries.find((e) => e.id === "share-a-vault")?.status).toBe("deliberate");

    const probes = new Set<string>(PROBE_IDS);
    for (const e of entries) {
      if (e.lacks?.length) expect(probes.has(e.id), `missing probe for lacks entry "${e.id}"`).toBe(true);
    }

    // Standalone CLI check: passes today, passes without --fail-expired in the future, fails with --fail-expired in 2028.
    const script = resolve(import.meta.dir, "..", "doors", "compare.ts");
    const okNow = Bun.spawnSync(["bun", "run", script, "--fail-expired", "--today", "2026-12-12"], { stdout: "pipe", stderr: "pipe" });
    expect(okNow.exitCode, okNow.stderr.toString()).toBe(0);
    const okNoFlag = Bun.spawnSync(["bun", "run", script, "--today", "2028-01-01"], { stdout: "pipe", stderr: "pipe" });
    expect(okNoFlag.exitCode, okNoFlag.stderr.toString()).toBe(0);
    const failFuture = Bun.spawnSync(["bun", "run", script, "--fail-expired", "--today", "2028-01-01"], { stdout: "pipe", stderr: "pipe" });
    expect(failFuture.exitCode).toBe(1);
    expect(failFuture.stderr.toString()).toContain("expired drift");
  });
});
