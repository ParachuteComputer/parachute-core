// `bun run doors`: run the door contracts (suites/door) against each door, then compare the doors.
//
//   bun run doors                              the box (the built candidate) and, when CLOUD_REPO is set, cloud
//   bun run doors -- --doors box,cloud,personal
//   bun run doors -- suites/door/rest.test.ts  only those files; other args go to `bun test`
//   bun run doors -- --doors box --check-golden          the box must match the fingerprint kept in suites/door/golden
//   bun run doors -- --doors cloud --with-golden box-0.8 compare cloud with the box's kept fingerprint (another
//                                                        repo's CI: it runs its own door and needs no box)
//   bun run doors -- --doors box --embeddings suites/v093  the box with meaning search on (the bundled model)
//   bun run doors:keep box-0.8                           keep the last run's fingerprint as the golden one
//   bun run doors -- --remote <door.json>                a deployed door, from a door file written by hand (or by
//                                                        harness/doors/remote-cloud.ts for a staging cloud); no
//                                                        sandbox (it needs the network), DOOR_REMOTE_HOSTS names it
//
//   CANDIDATE_DIR=<dir>     the box: a built candidate (default .cache/candidate-core, from `bun run build:core`)
//   CLOUD_REPO=<dir>        cloud: a parachute-cloud checkout, dependencies installed, engine pin materialised; its
//                           pin's version picks the release line (0.8, or 0.9.1 with a linked owner key)
//   PERSONAL_REPO=<dir>     personal: a checkout that has the single-owner profile (OWNER_PUBKEY)
//   DOOR_RESULTS=<dir>      where the results go (default .cache/doors); the only thing a run leaves behind
//
// Everything runs inside the sandbox (harness/sandbox.ts): the box and both workers of each cloud-style door share
// one private loopback, and nothing can reach the network or the machine's own Parachute. The contracts are the same
// files for every door. What differs per door is how the first sign-in is made, and that happens here.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { enterSandbox, inSandbox } from "../sandbox.ts";
import { BOX_APP_ORIGIN, loadCandidate, prepareInfo } from "../candidate.ts";
import { safeFetch } from "../guard.ts";
import type { Door } from "../../suites/door/_door.ts";
import { probeDoor } from "../../suites/door/_probes.ts";
import { linkOwnerKeyOnBox, startBoxDoor } from "./box.ts";
import { linkOwnerKeyOnCloud, makeOwnerKey, nostrAuthorization, signUp, startWorkersDoor } from "./workers.ts";
import { compare, expiredDrift, matrix, readFingerprint, readJunit, serializeFingerprint, validateDeliberate, type Deliberate } from "./compare.ts";

const contracts = resolve(import.meta.dir, "..", "..");
if (!inSandbox() && !process.env.PCORE_SANDBOX) {
  // Outside: name what the sandbox must keep. Results and the cloud checkouts are writable (wrangler builds into its
  // checkout); everything else of the host's home stays hidden.
  const results = resolve(process.env.DOOR_RESULTS ?? join(contracts, ".cache", "doors"));
  mkdirSync(results, { recursive: true });
  process.env.DOOR_RESULTS = results;
  const share = [results, process.env.CLOUD_REPO, process.env.PERSONAL_REPO].filter(Boolean).map((p) => resolve(p!));
  process.env.DOOR_SHARE = [...(process.env.DOOR_SHARE ?? "").split(":").filter(Boolean), ...share].join(":");
  // The sandbox's /tmp is its own; a TMPDIR under the hidden home would not exist inside.
  delete process.env.TMPDIR;
}
const remoteAt = process.argv.indexOf("--remote");
const remoteFile = remoteAt >= 0 ? resolve(process.argv[remoteAt + 1] ?? "") : null;
// A deployed door is reached over the network, which the sandbox doesn't have. Nothing local is started for it.
if (!remoteFile) await enterSandbox();

const args = process.argv.slice(2);
const flag = (name: string) => {
  const i = args.indexOf(name);
  return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
flag("--remote");
const has = (name: string) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const withGolden = flag("--with-golden");
const checkGolden = has("--check-golden");
const failExpired = has("--fail-expired") || process.env.DOOR_FAIL_EXPIRED === "1";
// The box with meaning search on (the bundled model): for the suites that need embeddings (suites/v093/hybrid). The
// suites see it as DOOR_EMBEDDINGS=on.
if (has("--embeddings")) process.env.DOOR_EMBEDDINGS = "on";
const goldenDir = join(contracts, "suites", "door", "golden");
const want = remoteFile ? ["remote"] : (flag("--doors") ?? ["box", process.env.CLOUD_REPO ? "cloud" : "", process.env.PERSONAL_REPO ? "personal" : ""].filter(Boolean).join(",")).split(",");
const files = args.filter((a) => a.startsWith("suites/"));
const rest = args.filter((a) => !a.startsWith("suites/"));
const results = process.env.DOOR_RESULTS!;
const scratch = join(process.env.TMPDIR ?? "/tmp", `doors-${randomBytes(4).toString("hex")}`);
mkdirSync(scratch, { recursive: true });

/** Make a vault through the account door, the same call on every door. */
async function ensureVault(issuer: string, accountBearer: string, name: string): Promise<void> {
  const r = await safeFetch(`${issuer}/account/vaults`, {
    method: "POST",
    headers: { authorization: `Bearer ${accountBearer}`, "content-type": "application/json" },
    body: JSON.stringify({ name }),
  });
  if (r.status !== 201 && r.status !== 200) throw new Error(`door: making vault ${name} through the account door gave ${r.status}: ${(await r.text()).slice(0, 300)}`);
}
async function accountBearer(issuer: string, s: { cookie: string; csrf: string }): Promise<string> {
  const r = await safeFetch(`${issuer}/account/token`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: issuer, cookie: s.cookie },
    body: JSON.stringify({ __csrf: s.csrf }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(`door: POST /account/token gave ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j.token;
}

interface Started {
  door: Door;
  provenance: string;
  stop(): Promise<void>;
  logs(): Promise<string> | string;
}

async function startBox(): Promise<Started> {
  const dir = resolve(process.env.CANDIDATE_DIR ?? join(contracts, ".cache", "candidate-core"));
  const { manifest, sha256 } = await loadCandidate(dir);
  const info = prepareInfo(dir, manifest, sha256);
  const box = await startBoxDoor(info, { embeddings: process.env.DOOR_EMBEDDINGS === "on" });
  const other = `other${randomBytes(3).toString("hex")}`;
  await ensureVault(box.issuer, await accountBearer(box.issuer, box.session), other);
  // The release line decides which contracts apply and which doors are compared with each other. 0.9.1 is 0.9 with
  // owner keys (`/account/keys`); the version string doesn't say, so the door is asked.
  let release = /\b0\.9\./.test(JSON.stringify(manifest.version ?? "")) ? "0.9" : "0.8";
  if (release === "0.9" && (await safeFetch(`${box.issuer}/account/keys`)).status !== 404) release = "0.9.1";
  // A 0.9.1 box: link a made-up key to the admin's account, as its owner would.
  let ownerKey: string | undefined;
  if (release === "0.9.1") {
    const owner = await makeOwnerKey();
    await linkOwnerKeyOnBox(box.issuer, box.session, owner.secretKey, box.admin.password);
    ownerKey = owner.secretKey;
  }
  return {
    door: { kind: "box", label: `box-${release}`, release, issuer: box.issuer, vaultOrigin: box.vaultOrigin, accountMcp: box.accountMcp, vault: box.vault, otherVault: other, app: BOX_APP_ORIGIN, signIn: { how: "cookie", ...box.session }, ...(ownerKey ? { ownerKey } : {}) },
    provenance: `box: candidate ${sha256.slice(0, 16)} (${manifest.name}, profile ${manifest.profile}, core ${manifest.core_commit})`,
    stop: async () => {
      await box.running.stop();
      rmSync(info.scratch, { recursive: true, force: true });
    },
    logs: () => box.running.logs(),
  };
}

function gitHead(repo: string): string {
  const r = Bun.spawnSync(["git", "-C", repo, "rev-parse", "--short", "HEAD"], { stdout: "pipe", stderr: "ignore" });
  const dirty = Bun.spawnSync(["git", "-C", repo, "status", "--porcelain", "--untracked-files=no"], { stdout: "pipe", stderr: "ignore" }).stdout.toString().trim();
  return `${r.stdout.toString().trim() || "?"}${dirty ? " (edited)" : ""}`;
}
/** The release line a cloud checkout runs: its engine pin's version says (0.8.x, or 0.9 with owner keys, 0.9.1). */
function cloudRelease(repo: string): string {
  const f = join(repo, "scripts", "core-source.env");
  const v = existsSync(f) ? readFileSync(f, "utf8").match(/^PARACHUTE_CORE_VERSION="([^"]+)"/m)?.[1] : undefined;
  return v && /^0\.9\./.test(v) ? "0.9.1" : "0.8";
}
function corePin(repo: string): string {
  const f = join(repo, "scripts", "core-source.env");
  return existsSync(f) ? (readFileSync(f, "utf8").match(/^PARACHUTE_CORE_REF="([0-9a-f]{7})/m)?.[1] ?? "?") : "?";
}

async function startCloud(): Promise<Started> {
  const repo = resolve(process.env.CLOUD_REPO ?? "");
  if (!process.env.CLOUD_REPO || !existsSync(join(repo, "workers", "vault"))) throw new Error("door: set CLOUD_REPO to a parachute-cloud checkout");
  const w = await startWorkersDoor({ repo, scratch, label: "cloud" });
  try {
    const me = await signUp(w.issuer);
    const bearer = await accountBearer(w.issuer, me);
    const id = randomBytes(3).toString("hex");
    const vault = `door${id}`;
    const other = `other${id}`;
    await ensureVault(w.issuer, bearer, vault);
    await ensureVault(w.issuer, bearer, other);
    // A 0.9.1 cloud door: link a made-up key to the account, as its owner would.
    const release = cloudRelease(repo);
    let ownerKey: string | undefined;
    if (release === "0.9.1") {
      const owner = await makeOwnerKey();
      await linkOwnerKeyOnCloud(w.issuer, bearer, owner.secretKey);
      ownerKey = owner.secretKey;
    }
    return {
      door: { kind: "cloud", label: `cloud-${release}`, release, issuer: w.issuer, vaultOrigin: w.vaultOrigin, accountMcp: w.accountMcp, vault, otherVault: other, app: w.issuer, signIn: { how: "cookie", cookie: me.cookie, csrf: me.csrf }, ...(ownerKey ? { ownerKey } : {}) },
      provenance: `cloud: parachute-cloud ${gitHead(repo)}, core pin ${corePin(repo)}, local workerd`,
      stop: w.stop,
      logs: w.logs,
    };
  } catch (err) {
    await w.stop();
    throw err;
  }
}

/** The owner of a key-only door signs in with the key: NIP-98 on POST /account/token. */
async function accountBearerByKey(issuer: string, secretKey: string): Promise<string> {
  const url = `${issuer}/account/token`;
  const r = await safeFetch(url, { method: "POST", headers: { authorization: await nostrAuthorization(secretKey, url, "POST") } });
  const j: any = await r.json().catch(() => ({}));
  if (!r.ok || !j.token) throw new Error(`door: the owner key's sign-in gave ${r.status}: ${JSON.stringify(j).slice(0, 200)}`);
  return j.token;
}

async function startPersonal(): Promise<Started> {
  const repo = resolve(process.env.PERSONAL_REPO ?? "");
  if (!process.env.PERSONAL_REPO || !existsSync(join(repo, "deploy", "personal"))) throw new Error("door: set PERSONAL_REPO to a parachute-cloud checkout that has deploy/personal");
  const owner = await makeOwnerKey();
  const w = await startWorkersDoor({ repo, scratch, label: "personal", profile: { kind: "personal", ownerPubkey: owner.pubkey } });
  try {
    const bearer = await accountBearerByKey(w.issuer, owner.secretKey);
    const id = randomBytes(3).toString("hex");
    const vault = `door${id}`;
    const other = `other${id}`;
    await ensureVault(w.issuer, bearer, vault);
    await ensureVault(w.issuer, bearer, other);
    return {
      door: { kind: "personal", label: "personal-0.9.1", release: "0.9.1", issuer: w.issuer, vaultOrigin: w.vaultOrigin, accountMcp: w.accountMcp, vault, otherVault: other, app: null, signIn: { how: "nostr", secretKey: owner.secretKey }, ownerKey: owner.secretKey },
      provenance: `personal: parachute-cloud ${gitHead(repo)} (deploy/personal profile), core pin ${corePin(repo)}, local workerd`,
      stop: w.stop,
      logs: w.logs,
    };
  } catch (err) {
    const tail = w.logs();
    await w.stop();
    throw new Error(`${(err as Error).message}\n${tail.slice(-1500)}`);
  }
}

/**
 * A deployed door, from a door file written by hand (or by remote-cloud.ts): kind, label, release, issuer,
 * vaultOrigin, accountMcp (left out: `<issuer>/account/mcp` on a box, `<issuer>/mcp` otherwise), and a sign-in
 * kept in a file, a key (`signIn: {how: "nostr", secretKeyFile}`) or a browser session
 * (`signIn: {how: "cookie", cookieFile}`, with the owner key in `ownerKeyFile`). Use absolute paths: the suite reads
 * them again from its own folder (suites/door/_door.ts). The run makes its own two vaults there through the account
 * door and removes them at the end. DOOR_REMOTE_HOSTS must name the door's hosts.
 */
async function startRemote(): Promise<Started> {
  const d = JSON.parse(readFileSync(remoteFile!, "utf8")) as Door & { signIn: { how: string; secretKeyFile?: string; cookieFile?: string }; ownerKeyFile?: string };
  const byCookie = d.signIn?.how === "cookie" && !!d.signIn.cookieFile;
  if (!byCookie && (d.signIn?.how !== "nostr" || !d.signIn.secretKeyFile)) {
    throw new Error('door: a remote door file signs in with a key file (signIn {how: "nostr", secretKeyFile}) or a session file (signIn {how: "cookie", cookieFile})');
  }
  const accountMcp = d.accountMcp ?? (d.kind === "box" ? `${d.issuer}/account/mcp` : `${d.issuer}/mcp`);
  const { allowOrigins } = await import("../guard.ts");
  for (const url of [d.issuer, d.vaultOrigin, accountMcp]) {
    const host = new URL(url).hostname;
    if (/(^|\.)parachute\.computer$/.test(host)) throw new Error(`refused: ${host} is Parachute Cloud`);
    if (!(process.env.DOOR_REMOTE_HOSTS ?? "").split(",").map((h) => h.trim()).includes(host)) throw new Error(`refused: name ${host} in DOOR_REMOTE_HOSTS to run against it`);
  }
  allowOrigins(d.issuer, d.vaultOrigin, new URL(accountMcp).origin);
  // A session file (a cloud door's browser sign-in, for the approval contracts) holds {cookie, csrf}; its owner key, if
  // any, is in ownerKeyFile. Neither is ever written into a door file or a result.
  const session = byCookie ? (JSON.parse(readFileSync(d.signIn.cookieFile!, "utf8")) as { cookie: string; csrf: string }) : null;
  const secretKey = byCookie ? null : readFileSync(d.signIn.secretKeyFile!, "utf8").trim();
  const bearerNow = () => (session ? accountBearer(d.issuer, session) : accountBearerByKey(d.issuer, secretKey!));
  const id = randomBytes(3).toString("hex");
  const [vault, other] = [`doorrun${id}`, `doorother${id}`];
  const bearer = await bearerNow();
  await ensureVault(d.issuer, bearer, vault);
  await ensureVault(d.issuer, bearer, other);
  return {
    // The door file the suite reads keeps the file paths, never what they hold (suites/door/_door.ts reads them).
    door: { ...d, accountMcp, vault, otherVault: other } as Door,
    provenance: `remote: ${d.label} at ${new URL(d.issuer).host} and ${new URL(d.vaultOrigin).host}`,
    stop: async () => {
      const b = await bearerNow();
      for (const name of [vault, other]) {
        await safeFetch(`${d.issuer}/account/vaults/${name}`, { method: "DELETE", headers: { authorization: `Bearer ${b}`, "content-type": "application/json" }, body: JSON.stringify({ confirm: name }) }).catch(() => {});
      }
    },
    logs: () => "",
  };
}

const starters: Record<string, () => Promise<Started>> = { box: startBox, cloud: startCloud, personal: startPersonal, remote: startRemote };

let failed = 0;
const lines: string[] = [];
const labels: string[] = [];
for (const name of want) {
  const start = starters[name];
  if (!start) throw new Error(`door: no such door "${name}" (have: ${Object.keys(starters).join(", ")})`);
  const t0 = Date.now();
  let s: Started;
  try {
    s = await start();
  } catch (err) {
    console.error(`[doors] ${name}: did not start: ${(err as Error).message}`);
    failed++;
    continue;
  }
  const label = s.door.label;
  const out = join(results, label);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const doorFile = join(scratch, `${label}.door.json`);
  const fingerprint = join(out, "fingerprint.jsonl");
  let probed: Awaited<ReturnType<typeof probeDoor>>;
  try {
    probed = await probeDoor(s.door);
  } catch (err) {
    console.error(`[doors] ${label}: the probes got no answer: ${(err as Error).message}`);
    lines.push(`FAIL ${label} (probes: ${(err as Error).message.slice(0, 200)})`);
    failed++;
    await s.stop();
    continue;
  }
  labels.push(label);
  const hasLines = Object.keys(probed)
    .sort()
    .map((id) => JSON.stringify({ key: `has/${id}`, value: probed[id as keyof typeof probed] }));
  writeFileSync(fingerprint, `${hasLines.join("\n")}\n`);
  writeFileSync(doorFile, JSON.stringify({ ...s.door, has: probed, fingerprint }), { mode: 0o600 });
  console.log(`[doors] ${label}: ${s.provenance} (${Date.now() - t0} ms)`);
  writeFileSync(join(out, "provenance.txt"), `${s.provenance}\n`);
  const child = Bun.spawn(
    ["bun", "test", "--timeout", "120000", "--reporter=junit", `--reporter-outfile=${join(out, "junit.xml")}`, ...(files.length ? files : ["suites/door"]).map((d) => `./${d}`), ...rest],
    { cwd: contracts, env: { ...process.env, CONTRACT_DOOR: doorFile }, stdout: "pipe", stderr: "pipe" },
  );
  const [so, se, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  writeFileSync(join(out, "output.txt"), `${so}${se}`.replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<token>"));
  const summary = `${so}${se}`.split("\n").filter((l) => /^\s*\d+ (pass|fail|skip)|^Ran \d+ tests/.test(l)).map((l) => l.trim()).join(", ");
  console.log(`[doors] ${label}: ${code === 0 ? "PASS" : "FAIL"} (${summary})`);
  lines.push(`${code === 0 ? "PASS" : "FAIL"} ${label} (${summary})`);
  if (code !== 0) {
    failed++;
    console.log(`${so}${se}`.split("\n").filter((l) => /\(fail\)|error:|Expected|Received|^\s+at /.test(l)).slice(0, 80).join("\n"));
    writeFileSync(join(out, "door.log"), String(await s.logs()).replace(/eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, "<token>").replace(/pvk_[A-Za-z0-9_-]+/g, "pvk_<redacted>").slice(-200_000));
  }
  await s.stop();
}

// One table of every contract on every door.
if (!files.length && labels.length) writeFileSync(join(results, "MATRIX.md"), matrix(Object.fromEntries(labels.map((l) => [l, readJunit(join(results, l, "junit.xml"))]))));

// The second half: what an app could branch on must be the same on every door, apart from what deliberate.json names.
if (!files.length && labels.length) {
  const deliberate: Deliberate[] = JSON.parse(readFileSync(join(contracts, "suites", "door", "deliberate.json"), "utf8")).differences;
  const prints = Object.fromEntries(labels.map((l) => [l, readFingerprint(join(results, l, "fingerprint.jsonl"))]));
  let checkedGolden = 0;
  for (const l of labels) {
    const kept = join(goldenDir, `${l}.jsonl`);
    // This run's fingerprint in the kept form. The repo is read-only in here; `bun run doors:keep <label>` copies it.
    writeFileSync(join(results, l, "golden.jsonl"), serializeFingerprint(prints[l]!));
    if (checkGolden && existsSync(kept)) {
      checkedGolden++;
      // The kept fingerprint is what other doors are compared with where this one isn't run (another repo's CI).
      // A change here is a change to what every door is held to: it shows in the diff of the kept file.
      const golden = readFingerprint(kept);
      const now = serializeFingerprint(prints[l]!);
      const same = serializeFingerprint(golden) === now;
      if (!same) {
        const was = new Map(golden);
        const changed = [...new Set([...was.keys(), ...prints[l]!.keys()])].filter((k) => was.get(k) !== prints[l]!.get(k)).sort();
        console.log(`[doors] ${l}: differs from the kept fingerprint in ${changed.length} fact(s): ${changed.slice(0, 12).join(", ")}${changed.length > 12 ? ", …" : ""}`);
        console.log(`[doors] if the change is meant: bun run doors:keep ${l}, and commit suites/door/golden/${l}.jsonl`);
        failed++;
      }
      lines.push(`${same ? "PASS" : "FAIL"} golden ${l}`);
    }
  }
  // A door with no kept file is not checked against one (cloud and personal are compared with a box instead). But
  // a --check-golden run that found no kept file for any of its doors checked nothing, and says so.
  if (checkGolden && checkedGolden === 0) {
    console.log(`[doors] --check-golden: no kept fingerprint in suites/door/golden for ${labels.join(", ")}. After a first run: bun run doors:keep <label>`);
    lines.push("FAIL golden (no kept fingerprint for any door in this run)");
    failed++;
  }
  if (withGolden) {
    const kept = join(goldenDir, `${withGolden}.jsonl`);
    if (!existsSync(kept)) throw new Error(`door: no kept fingerprint ${kept}`);
    if (!prints[withGolden]) prints[withGolden] = readFingerprint(kept);
  }
  if (Object.keys(prints).length > 1) {
    const c = compare(prints, deliberate, { failExpired });
    writeFileSync(join(results, "COMPARE.md"), c.report);
    console.log(c.summary);
    lines.push(c.summary);
    if (!c.ok) failed++;
  } else {
    // One door, nothing to compare: deliberate.json is still checked (compare() does this when it runs).
    const schemaErrors = validateDeliberate(deliberate);
    if (schemaErrors.length) {
      for (const err of schemaErrors) console.error(`[doors] deliberate.json: ${err}`);
      lines.push(`FAIL deliberate.json (${schemaErrors.length} schema errors)`);
      failed++;
    }
    const expired = expiredDrift(deliberate);
    if (failExpired && expired.length) {
      for (const d of expired) console.error(`[doors] expired drift: ${d.id} (review_by ${d.review_by}; owner: ${d.owner})`);
      lines.push(`FAIL expired drift (${expired.length} past review_by)`);
      failed++;
    }
  }
}
writeFileSync(join(results, "SUMMARY.txt"), `${lines.join("\n")}\n`);
rmSync(scratch, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
