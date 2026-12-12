// The second half of door parity: compare what each door's run recorded (suites/door/_door.ts `fp`).
//
// Doors on the same release line are compared key by key. A difference passes only if an entry in
// suites/door/deliberate.json names it, with a reason, an owner, and how it ends (`decided` on `deliberate`,
// `review_by` on `drift`). An entry that excuses nothing — or whose `lacks` door now probes `has/<id>: true` — fails
// as stale: the list of deliberate differences can't outlive the differences.
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { PROBE_IDS } from "../../suites/door/_probes.ts";

export interface Deliberate {
  /** A short id, used in reports. */
  id: string;
  /** Fingerprint keys it excuses: exact, or with `*` for any run of characters. */
  keys: string[];
  /** The kinds of door it is a difference between, e.g. ["box", "cloud"]. Both orders match. */
  between: string[];
  /** Why the doors differ here, in a sentence a person building an app can act on. */
  why: string;
  /** Who decides if this stays: a person or a planned release. */
  owner: string;
  /** "deliberate": meant to differ. "drift": not meant, not yet fixed; `owner` says where the fix is tracked. */
  status: "deliberate" | "drift";
  /** Required on `status: "deliberate"`: who decided it stays, and when (e.g. "Aaron, 2026-12-11"). */
  decided?: string;
  /** Required on `status: "drift"`: ISO date (YYYY-MM-DD) by which this drift must be fixed or re-decided. */
  review_by?: string;
  /** Release lines it applies to, e.g. ["0.8"]. Absent: every release. */
  releases?: string[];
  /** Kinds of door that lack the surface altogether (suites/door/_door.ts `lacks`). */
  lacks?: string[];
  /** Optional maintainer note. */
  note?: string;
}

export type Fingerprint = Map<string, string>;

export interface CompareOptions {
  /** Fail when any `status: "drift"` entry's `review_by` date is before `today` (nightly check; off on PR runs). */
  failExpired?: boolean;
  /** Override current UTC date (`YYYY-MM-DD`) for expiry checks. */
  today?: string;
}

/** Read one door's fingerprint. The same key recorded twice with different values is an error in the suite. */
export function readFingerprint(file: string): Fingerprint {
  const fp: Fingerprint = new Map();
  if (!existsSync(file)) return fp;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    const { key, value } = JSON.parse(line) as { key: string; value: unknown };
    const v = JSON.stringify(value);
    if (fp.has(key) && fp.get(key) !== v) throw new Error(`fingerprint: "${key}" was recorded twice with different values in ${file}`);
    fp.set(key, v);
  }
  return fp;
}

const kindOf = (label: string) => label.split("-")[0]!;
const releaseOf = (label: string) => label.split("-").slice(1).join("-");
const matches = (pattern: string, key: string) =>
  new RegExp(`^${pattern.split("*").map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`).test(key);

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const parsed = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
}

/** Validate `deliberate.json` entries: every `deliberate` entry names `decided`, every `drift` entry names `review_by`. */
export function validateDeliberate(entries: Deliberate[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  for (const d of entries) {
    const label = typeof d.id === "string" && d.id.trim() ? d.id : "(missing id)";
    if (typeof d.id !== "string" || !d.id.trim()) errors.push(`${label}: id must be a non-empty string`);
    else if (seen.has(d.id)) errors.push(`${d.id}: duplicate id`);
    else seen.add(d.id);

    if (!Array.isArray(d.keys) || d.keys.length === 0) errors.push(`${label}: keys must be a non-empty array`);
    if (!Array.isArray(d.between) || d.between.length < 2) errors.push(`${label}: between must name at least two door kinds`);
    if (typeof d.why !== "string" || !d.why.trim()) errors.push(`${label}: why must be a non-empty string`);
    if (typeof d.owner !== "string" || !d.owner.trim()) errors.push(`${label}: owner must be a non-empty string`);

    if (d.status === "deliberate") {
      if (typeof d.decided !== "string" || !d.decided.trim()) {
        errors.push(`${label}: status "deliberate" requires decided (who and when, e.g. "Aaron, 2026-12-11")`);
      }
      if (d.review_by !== undefined) {
        errors.push(`${label}: status "deliberate" must not set review_by (use status "drift" for time-boxed drift)`);
      }
    } else if (d.status === "drift") {
      if (!isIsoDate(d.review_by)) {
        errors.push(`${label}: status "drift" requires review_by as a valid ISO date YYYY-MM-DD`);
      }
      if (d.decided !== undefined) {
        errors.push(`${label}: status "drift" must not set decided (use status "deliberate" once decided)`);
      }
    } else {
      errors.push(`${label}: status must be "deliberate" or "drift"`);
    }

    if (d.lacks?.length && Array.isArray(d.keys) && !d.keys.some((p) => matches(p, `has/${d.id}`))) {
      errors.push(`${label}: lacks entry must cover "has/${d.id}" in keys`);
    }
    // Without a probe no door records has/<id>, so the entry could never switch itself off.
    if (d.lacks?.length && !(PROBE_IDS as readonly string[]).includes(d.id)) {
      errors.push(`${label}: lacks entry has no probe in suites/door/_probes.ts`);
    }
  }
  return errors;
}

/** Drift entries whose `review_by` date is before `today` (YYYY-MM-DD, UTC by default). */
export function expiredDrift(deliberate: Deliberate[], today = new Date().toISOString().slice(0, 10)): Deliberate[] {
  return deliberate.filter((d) => d.status === "drift" && isIsoDate(d.review_by) && d.review_by < today);
}

function short(v: string | undefined): string {
  if (v === undefined) return "(not recorded)";
  return v.length > 160 ? `${v.slice(0, 157)}…` : v;
}

export function compare(
  prints: Record<string, Fingerprint>,
  deliberate: Deliberate[],
  opts: CompareOptions = {},
): { ok: boolean; summary: string; report: string } {
  const labels = Object.keys(prints);
  const out: string[] = ["# Door comparison", ""];
  const schemaErrors = validateDeliberate(deliberate);
  const expired = expiredDrift(deliberate, opts.today);
  let unexplained = 0;
  let pairs = 0;
  let same = 0;
  const used = new Set<string>();
  const compared: [string, string][] = [];
  const matchesPair = (d: Deliberate, a: string, b: string) =>
    d.between.includes(kindOf(a)) && d.between.includes(kindOf(b)) && (!d.releases || d.releases.includes(releaseOf(a)));
  const nowHas = (d: Deliberate, a: string, b: string): string[] =>
    d.lacks?.length ? [a, b].filter((label) => d.lacks!.includes(kindOf(label)) && prints[label]?.get(`has/${d.id}`) === "true") : [];
  const applies = (d: Deliberate, a: string, b: string) => matchesPair(d, a, b) && nowHas(d, a, b).length === 0;
  const lonely: string[] = [];
  for (const a of labels) {
    if (!labels.some((b) => b !== a && releaseOf(b) === releaseOf(a))) lonely.push(a);
  }
  for (let i = 0; i < labels.length; i++) {
    for (let j = i + 1; j < labels.length; j++) {
      const [a, b] = [labels[i]!, labels[j]!];
      if (releaseOf(a) !== releaseOf(b)) continue;
      // With a box on the release line, every other door is compared with the box, never with each other: the
      // differences deliberate.json names are differences from a box (two cloud-style doors would otherwise be held
      // to entries that only ever apply against one).
      const boxHere = labels.some((l) => kindOf(l) === "box" && releaseOf(l) === releaseOf(a));
      if (boxHere && kindOf(a) !== "box" && kindOf(b) !== "box") continue;
      pairs++;
      compared.push([a, b]);
      const keys = [...new Set([...prints[a]!.keys(), ...prints[b]!.keys()])].sort();
      const rows: string[] = [];
      for (const key of keys) {
        const [va, vb] = [prints[a]!.get(key), prints[b]!.get(key)];
        if (va === vb) {
          same++;
          continue;
        }
        const excuse = deliberate.find((d) => applies(d, a, b) && d.keys.some((p) => matches(p, key)));
        if (excuse) used.add(`${excuse.id}@${a}|${b}`);
        else unexplained++;
        rows.push(`| \`${key}\` | ${short(va).replace(/\|/g, "\\|")} | ${short(vb).replace(/\|/g, "\\|")} | ${excuse ? `${excuse.status}: ${excuse.id}` : "**UNEXPLAINED**"} |`);
      }
      out.push(`## ${a} and ${b}`, "", `${keys.length} facts recorded, ${rows.length} differ.`, "");
      if (rows.length) out.push(`| Fact | ${a} | ${b} | Verdict |`, "|---|---|---|---|", ...rows, "");
    }
  }
  // An entry is stale for a pair of doors when a door it listed as lacking the surface now probes `has/<id>: true`,
  // or when it still applies there and excused nothing.
  const stale: string[] = [];
  for (const [a, b] of compared) {
    for (const d of deliberate) {
      if (!matchesPair(d, a, b)) continue;
      const gained = nowHas(d, a, b);
      if (gained.length) stale.push(`${d.id} (between ${a} and ${b}): ${gained.join(", ")} now has ${d.id} (has/${d.id} is true)`);
      else if (!used.has(`${d.id}@${a}|${b}`)) stale.push(`${d.id} (between ${a} and ${b}): ${d.keys.join(", ")}`);
    }
  }
  if (schemaErrors.length) out.push("## Schema errors in deliberate.json", "", ...schemaErrors.map((l) => `- ${l}`), "");
  if (stale.length) out.push("## Entries in deliberate.json that excuse nothing", "", ...stale.map((l) => `- ${l}`), "");
  if (expired.length) {
    out.push(
      `## Drift entries past review_by${opts.failExpired ? "" : " (warning only; pass --fail-expired to fail)"}`,
      "",
      ...expired.map((d) => `- **${d.id}** (review_by: ${d.review_by}; owner: ${d.owner})`),
      "",
    );
  }
  if (lonely.length) out.push("## Doors with no partner on the same release", "", ...lonely.map((l) => `- ${l}: ran the contracts, compared with nothing`), "");
  const usedIds = new Set([...used].map((u) => u.split("@")[0]));
  const usedList = deliberate.filter((d) => usedIds.has(d.id));
  if (usedList.length) {
    out.push(
      "## Differences named in deliberate.json",
      "",
      ...usedList.map((d) => `- **${d.id}** (${d.status}; ${d.decided ? `decided: ${d.decided}` : `review_by: ${d.review_by}`}; ${d.between.join(" and ")}; owner: ${d.owner}): ${d.why}`),
      "",
    );
  }
  const expiredFail = !!opts.failExpired && expired.length > 0;
  const ok = schemaErrors.length === 0 && unexplained === 0 && stale.length === 0 && pairs > 0 && !expiredFail;
  const extras = [
    schemaErrors.length ? `; ${schemaErrors.length} schema error${schemaErrors.length === 1 ? "" : "s"}` : "",
    expired.length ? `; ${expired.length} expired drift` : "",
    lonely.length ? `; no partner: ${lonely.join(", ")}` : "",
  ].join("");
  const summary = `${ok ? "PASS" : "FAIL"} compare (${pairs} pair${pairs === 1 ? "" : "s"}; ${same} facts equal; ${usedIds.size} named differences; ${unexplained} unexplained; ${stale.length} stale entries${extras})`;
  out.splice(2, 0, summary, "");
  return { ok, summary, report: `${out.join("\n")}\n` };
}

/** A fingerprint as it is kept in the repo: one fact per line, sorted, so a change reads as a diff. */
export function serializeFingerprint(fp: Fingerprint): string {
  return `${[...fp.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, v]) => JSON.stringify({ key, value: JSON.parse(v) })).join("\n")}\n`;
}

/** The contracts' results from a junit file: name → passed, failed or skipped. */
export function readJunit(file: string): Map<string, "pass" | "fail" | "skip"> {
  const out = new Map<string, "pass" | "fail" | "skip">();
  if (!existsSync(file)) return out;
  const xml = readFileSync(file, "utf8");
  const unescape = (s: string) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
  for (const m of xml.matchAll(/<testcase\b([^>]*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attr = (k: string) => unescape(new RegExp(`${k}="([^"]*)"`).exec(m[1]!)?.[1] ?? "");
    const name = [attr("classname"), attr("name")].filter(Boolean).join(" > ");
    const body = m[3] ?? "";
    out.set(name, /<failure|<error/.test(body) ? "fail" : /<skipped/.test(body) ? "skip" : "pass");
  }
  return out;
}

/** One table: every contract, every door. */
export function matrix(byDoor: Record<string, Map<string, "pass" | "fail" | "skip">>): string {
  const labels = Object.keys(byDoor);
  const names = [...new Set(labels.flatMap((l) => [...byDoor[l]!.keys()]))].sort();
  const mark = { pass: "pass", fail: "**FAIL**", skip: "skipped" } as const;
  const rows = names.map((n) => `| ${n.replace(/\|/g, "\\|")} | ${labels.map((l) => (byDoor[l]!.has(n) ? mark[byDoor[l]!.get(n)!] : "–")).join(" | ")} |`);
  const totals = labels.map((l) => {
    const v = [...byDoor[l]!.values()];
    return `${v.filter((x) => x === "pass").length} pass, ${v.filter((x) => x === "fail").length} fail, ${v.filter((x) => x === "skip").length} skipped`;
  });
  return [`# Door contracts: every contract, every door`, "", `| Contract | ${labels.join(" | ")} |`, `|---|${labels.map(() => "---").join("|")}|`, ...rows, `| **Total** | ${totals.join(" | ")} |`, "", "A skipped contract is one the door's release doesn't have yet (the record door and keys are 0.9), or one whose surface the door's live probe (`suites/door/_probes.ts`) found missing.", ""].join("\n");
}

// Standalone schema + expiry check for nightly / cron runs:
//   bun run harness/doors/compare.ts [--fail-expired] [--today YYYY-MM-DD] [--file path/to/deliberate.json]
if (import.meta.main) {
  const argv = process.argv.slice(2);
  const valueOf = (flag: string) => {
    const i = argv.indexOf(flag);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const failExpired = argv.includes("--fail-expired") || process.env.DOOR_FAIL_EXPIRED === "1";
  const today = valueOf("--today") ?? new Date().toISOString().slice(0, 10);
  const file = resolve(valueOf("--file") ?? resolve(import.meta.dir, "..", "..", "suites", "door", "deliberate.json"));
  const entries = (JSON.parse(readFileSync(file, "utf8")) as { differences: Deliberate[] }).differences;
  const errors = validateDeliberate(entries);
  const expired = expiredDrift(entries, today);
  if (errors.length) {
    for (const e of errors) console.error(`[deliberate] schema: ${e}`);
    process.exit(1);
  }
  if (expired.length) {
    const log = failExpired ? console.error : console.log;
    for (const d of expired) log(`[deliberate] expired drift: ${d.id} (review_by ${d.review_by} < ${today}; owner: ${d.owner})`);
    if (failExpired) process.exit(1);
  }
  console.log(`[deliberate] OK (${entries.length} entries; ${expired.length} expired as of ${today})`);
}
