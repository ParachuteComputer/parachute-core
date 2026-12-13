/**
 * T-684 Phase 0, over real HTTP: a vault served by `Bun.serve` through the real router (`route`), keys that are
 * hub-signed JWTs (a throwaway hub serves the JWKS), one of them held to a tag scope by its `permissions` claim.
 *
 *   0.1  a scoped key can't attach a hidden record's file (and then read it), or an old unowned file; a fresh upload
 *        still attaches and reads back
 *   0.2  a record's permanent delete (REST, REST erase, MCP) removes its files unless another record holds them
 *   0.3  REST attach records original_name, size and media facts
 *   0.5  the byte-serve path check needs the separator: a sibling folder named like the assets folder is outside
 *
 * Test data is made up.
 */
import { describe, test, expect, beforeAll, afterAll } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const V = "phase0vault";
const tmpHome = join(tmpdir(), `vault-t684-${Date.now()}-${Math.random().toString(36).slice(2)}`);
const saved: Record<string, string | undefined> = {};
for (const k of ["PARACHUTE_HOME", "PARACHUTE_HUB_ORIGIN", "PARACHUTE_HUB_JWKS_ORIGIN", "ASSETS_DIR"]) saved[k] = process.env[k];
process.env.PARACHUTE_HOME = tmpHome;
delete process.env.ASSETS_DIR;

const { writeVaultConfig, assetsDir, vaultDir } = await import("./config.ts");
const { clearVaultStoreCache, getVaultStore } = await import("./vault-store.ts");
const { resetJwksCache, resetRevocationCache } = await import("./hub-jwt.ts");
const { route } = await import("./routing.ts");

let privateKey: CryptoKey;
let hub: ReturnType<typeof Bun.serve>;
let vault: ReturnType<typeof Bun.serve>;
let base: string;
let admin: string;
let scoped: string;

async function mint(verbs: string[], scopedTags?: string[]): Promise<string> {
  return await new SignJWT({
    scope: verbs.map((v) => `vault:${V}:${v}`).join(" "),
    client_id: "t684-test",
    jti: `jti-${Math.random().toString(36).slice(2)}`,
    vault_scope: [V],
    ...(scopedTags ? { permissions: { scoped_tags: scopedTags } } : {}),
  })
    .setProtectedHeader({ alg: "RS256", kid: "k1" })
    .setIssuer(`http://127.0.0.1:${hub.port}`).setSubject("someone").setAudience(`vault.${V}`)
    .setIssuedAt().setExpirationTime("10m").sign(privateKey);
}

function call(token: string, path: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("Authorization", `Bearer ${token}`);
  if (typeof init.body === "string") headers.set("Content-Type", "application/json");
  return fetch(`${base}/vault/${V}${path}`, { ...init, headers });
}
const postJson = (token: string, path: string, body: unknown) => call(token, path, { method: "POST", body: JSON.stringify(body) });

async function upload(token: string, name: string, text: string): Promise<{ path: string; size: number }> {
  const form = new FormData();
  form.append("file", new File([new TextEncoder().encode(text)], name, { type: "text/plain" }));
  const r = await call(token, "/api/storage/upload", { method: "POST", body: form });
  expect(r.status).toBe(201);
  return (await r.json()) as { path: string; size: number };
}

async function note(token: string, path: string, tags: string[]): Promise<string> {
  const r = await postJson(token, "/api/notes", { content: `made up ${path}`, path, tags });
  expect(r.status).toBe(201);
  return ((await r.json()) as { id: string }).id;
}

/** A file on disk in the upload shape, stamped `ageMs` ago (what an upload that long ago left behind). */
function seedUploadShaped(ageMs: number, text: string): string {
  const at = Date.now() - ageMs;
  const rel = `${new Date(at).toISOString().split("T")[0]}/${at}-${crypto.randomUUID()}.txt`;
  const full = join(assetsDir(V), rel);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, text);
  return rel;
}

async function mcpCall(token: string, name: string, args: Record<string, unknown>): Promise<any> {
  const r = await call(token, "/mcp", {
    method: "POST",
    headers: { accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  });
  const text = await r.text();
  const dataLine = text.split("\n").find((l) => l.startsWith("data: "));
  const body = JSON.parse(dataLine ? dataLine.slice(6) : text);
  if (body.error || body.result?.isError) throw new Error(`MCP ${name} failed: ${text.slice(0, 300)}`);
  return body.result;
}

beforeAll(async () => {
  const kp = await generateKeyPair("RS256", { extractable: true });
  privateKey = kp.privateKey;
  const jwk = await exportJWK(kp.publicKey);
  const publicJwk = { kty: "RSA", n: jwk.n!, e: jwk.e!, kid: "k1", alg: "RS256", use: "sig" };
  hub = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const p = new URL(req.url).pathname;
      if (p === "/.well-known/jwks.json") return Response.json({ keys: [publicJwk] });
      if (p === "/.well-known/parachute-revocation.json") return Response.json({ generated_at: new Date().toISOString(), jtis: [] });
      return new Response("not found", { status: 404 });
    },
  });
  process.env.PARACHUTE_HUB_ORIGIN = `http://127.0.0.1:${hub.port}`;
  process.env.PARACHUTE_HUB_JWKS_ORIGIN = `http://127.0.0.1:${hub.port}`;
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  resetJwksCache();
  resetRevocationCache();
  clearVaultStoreCache();
  writeVaultConfig({ name: V, api_keys: [], created_at: new Date().toISOString() });
  getVaultStore(V);
  vault = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => route(req, new URL(req.url).pathname) });
  base = `http://127.0.0.1:${vault.port}`;
  admin = await mint(["read", "write", "admin"]);
  scoped = await mint(["read", "write"], ["work"]);
});

afterAll(() => {
  vault?.stop(true);
  hub?.stop(true);
  clearVaultStoreCache();
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

describe("0.1 a scoped key attaches only what it could already read, or a fresh upload", () => {
  test("a hidden record's file: refused, and its bytes stay unreadable", async () => {
    const hidden = await note(admin, "t684/hidden", ["secret"]);
    const visible = await note(admin, "t684/visible", ["work"]);
    const up = await upload(admin, "hidden.txt", "made-up hidden words");
    expect((await postJson(admin, `/api/notes/${hidden}/attachments`, { path: up.path, mimeType: "text/plain" })).status).toBe(201);
    // The file is fresh, so only the ownership rule stands between the scoped key and it.
    const before = await call(scoped, `/api/storage/${up.path}`);
    expect(before.status).toBe(404);

    const attach = await postJson(scoped, `/api/notes/${visible}/attachments`, { path: up.path, mimeType: "text/plain" });
    expect(attach.status).toBe(404);
    const body = await attach.text();
    expect(body).not.toContain("hidden");
    expect(body).not.toContain(hidden);

    const after = await call(scoped, `/api/storage/${up.path}`);
    expect(after.status).toBe(404);
    expect(await after.text()).not.toContain("made-up hidden words");
    const atts = (await (await call(scoped, `/api/notes/${visible}/attachments`)).json()) as unknown[];
    expect(atts).toEqual([]);
  });

  test("a file no record owns: refused when older than an hour or not in the upload shape", async () => {
    const visible = await note(admin, "t684/visible-stale", ["work"]);
    const stale = seedUploadShaped(2 * 60 * 60 * 1000, "made-up stale words");
    const odd = "2026-05-28/foo.txt";
    mkdirSync(join(assetsDir(V), "2026-05-28"), { recursive: true });
    writeFileSync(join(assetsDir(V), odd), "made-up odd words");
    for (const path of [stale, odd, seedUploadShaped(0, "x").replace(/\.txt$/, ".missing")]) {
      const r = await postJson(scoped, `/api/notes/${visible}/attachments`, { path, mimeType: "text/plain" });
      expect(r.status).toBe(404);
      expect((await call(scoped, `/api/storage/${path}`)).status).toBe(404);
    }
    // A path that leaves the assets folder is refused for every key.
    for (const token of [scoped, admin]) {
      const r = await postJson(token, `/api/notes/${visible}/attachments`, { path: "../assets-evil/x.txt", mimeType: "text/plain" });
      expect(r.status).toBe(400);
      expect(((await r.json()) as any).error_type).toBe("invalid_path");
    }
  });

  test("a fresh upload attaches (201) and reads back (200); so does a file on a record the key sees", async () => {
    const visible = await note(scoped, "t684/scoped-own", ["work"]);
    const up = await upload(scoped, "mine.txt", "made-up words of my own");
    const attach = await postJson(scoped, `/api/notes/${visible}/attachments`, { path: up.path, mimeType: "text/plain" });
    expect(attach.status).toBe(201);
    const read = await call(scoped, `/api/storage/${up.path}`);
    expect(read.status).toBe(200);
    expect(await read.text()).toBe("made-up words of my own");

    // Hours later the file is owned by a record this key sees, so it may hang on another of its records.
    const second = await note(scoped, "t684/scoped-second", ["work"]);
    expect((await postJson(scoped, `/api/notes/${second}/attachments`, { path: up.path, mimeType: "text/plain" })).status).toBe(201);
  });

  test("an unscoped key still attaches an older file (old clients attach long after uploading)", async () => {
    const n = await note(admin, "t684/admin-late", ["work"]);
    const stale = seedUploadShaped(3 * 60 * 60 * 1000, "made-up late words");
    expect((await postJson(admin, `/api/notes/${n}/attachments`, { path: stale, mimeType: "text/plain" })).status).toBe(201);
  });
});

describe("0.2 a record's permanent delete removes its files", () => {
  async function withFile(token: string, path: string, tags: string[], text: string) {
    const id = await note(token, path, tags);
    const up = await upload(token, "f.txt", text);
    expect((await postJson(token, `/api/notes/${id}/attachments`, { path: up.path, mimeType: "text/plain" })).status).toBe(201);
    return { id, rel: up.path, file: join(assetsDir(V), up.path) };
  }

  test("REST DELETE removes the file", async () => {
    const { id, file } = await withFile(admin, "t684/del-rest", ["work"], "made up");
    expect(existsSync(file)).toBe(true);
    expect((await call(admin, `/api/notes/${id}`, { method: "DELETE" })).status).toBe(200);
    expect(existsSync(file)).toBe(false);
  });

  test("REST DELETE with erase_history removes the file", async () => {
    const { id, file } = await withFile(admin, "t684/del-erase", ["work"], "made up");
    expect((await call(admin, `/api/notes/${id}?erase_history=true`, { method: "DELETE" })).status).toBe(200);
    expect(existsSync(file)).toBe(false);
  });

  test("the file stays while another record attaches it, and goes with the last", async () => {
    const a = await withFile(admin, "t684/del-shared-a", ["work"], "made up shared");
    const b = await note(admin, "t684/del-shared-b", ["work"]);
    expect((await postJson(admin, `/api/notes/${b}/attachments`, { path: a.rel, mimeType: "text/plain" })).status).toBe(201);
    await call(admin, `/api/notes/${a.id}`, { method: "DELETE" });
    expect(existsSync(a.file)).toBe(true);
    expect((await call(admin, `/api/storage/${a.rel}`)).status).toBe(200);
    await call(admin, `/api/notes/${b}`, { method: "DELETE" });
    expect(existsSync(a.file)).toBe(false);
  });

  test("MCP delete-record removes the file", async () => {
    const { id, file } = await withFile(scoped, "t684/del-mcp", ["work"], "made up");
    await mcpCall(scoped, "delete-record", { id });
    expect(existsSync(file)).toBe(false);
  });

  test("one file under two spellings is one file: stored canonical, kept while either row holds it", async () => {
    const a = await withFile(admin, "t684/del-spell-a", ["work"], "made up spelled");
    const b = await note(admin, "t684/del-spell-b", ["work"]);
    const spelled = `/${a.rel.replace("/", "/./")}`;
    const r = await postJson(admin, `/api/notes/${b}/attachments`, { path: spelled, mimeType: "text/plain" });
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).path).toBe(a.rel);
    await call(admin, `/api/notes/${b}`, { method: "DELETE" });
    expect(existsSync(a.file)).toBe(true);
  });

  test("a row stored before paths had one spelling still holds its file", async () => {
    const a = await withFile(admin, "t684/legacy-a", ["work"], "made up legacy");
    const b = await note(admin, "t684/legacy-b", ["work"]);
    // What an older build stored as sent (no canonical form then): the same file, spelled with a leading slash.
    const store = getVaultStore(V);
    await store.addAttachment(b, `/${a.rel}`, "text/plain", undefined, { skillAuthority: "caller-may" });
    await call(admin, `/api/notes/${a.id}`, { method: "DELETE" });
    expect(existsSync(a.file)).toBe(true);
    await call(admin, `/api/notes/${b}`, { method: "DELETE" });
    expect(existsSync(a.file)).toBe(false);
  });

  test("a spelling with a trailing /., or another string that reaches the same file, still holds it", async () => {
    const store = getVaultStore(V);
    for (const [i, spell] of [
      (rel: string) => `${rel}/.`,
      (rel: string) => {
        // Another string for the same file, as a case variant is on macOS. Linux tells case apart, so a link stands in;
        // its name keeps the file's, as a case variant's does.
        const link = `${dirname(rel)}/link-${rel.split("/").pop()}`;
        symlinkSync(join(assetsDir(V), rel), join(assetsDir(V), link));
        return link;
      },
    ].entries()) {
      const a = await withFile(admin, `t684/spell-${i}-a`, ["work"], "made up spelling");
      const b = await note(admin, `t684/spell-${i}-b`, ["work"]);
      await store.addAttachment(b, spell(a.rel), "text/plain", undefined, { skillAuthority: "caller-may" });
      await call(admin, `/api/notes/${a.id}`, { method: "DELETE" });
      expect(existsSync(a.file)).toBe(true);
    }
    // A row whose path runs through a regular file (ENOTDIR) is no holder, and doesn't stop the release.
    const c = await withFile(admin, "t684/spell-notdir", ["work"], "made up");
    await store.addAttachment(await note(admin, "t684/spell-notdir-b", ["work"]), `${c.rel}.bak/x`, "text/plain", undefined, { skillAuthority: "caller-may" });
    writeFileSync(`${c.file}.bak`, "made up");
    await call(admin, `/api/notes/${c.id}`, { method: "DELETE" });
    expect(existsSync(c.file)).toBe(false);
  });

  test("a file on disk no record owns is left alone", async () => {
    const loose = seedUploadShaped(5 * 60 * 60 * 1000, "made-up loose file");
    const { id } = await withFile(admin, "t684/del-loose", ["work"], "made up");
    await call(admin, `/api/notes/${id}`, { method: "DELETE" });
    expect(existsSync(join(assetsDir(V), loose))).toBe(true);
  });
});

describe("0.3 REST attach records what the file is", () => {
  test("original_name, size from the file on disk, width, height, duration_ms", async () => {
    const n = await note(admin, "t684/meta", ["work"]);
    const up = await upload(admin, "photo.txt", "twelve bytes");
    const r = await postJson(admin, `/api/notes/${n}/attachments`, {
      path: up.path, mimeType: "image/png", original_name: "Beach day.png", size: 999, width: 640, height: 480, duration_ms: 0,
    });
    expect(r.status).toBe(201);
    const att = (await r.json()) as any;
    expect(att.metadata).toEqual({ original_name: "Beach day.png", size: 12, width: 640, height: 480, duration_ms: 0 });
    const listed = (await (await call(admin, `/api/notes/${n}/attachments`)).json()) as any[];
    expect(listed[0].metadata).toEqual(att.metadata);
  });

  test("`name` stands for original_name; with nothing given the size still comes from disk", async () => {
    const n = await note(admin, "t684/meta-name", ["work"]);
    const up = await upload(admin, "memo.txt", "abc");
    const named = (await (await postJson(admin, `/api/notes/${n}/attachments`, { path: up.path, mimeType: "text/plain", name: "memo.txt" })).json()) as any;
    expect(named.metadata).toEqual({ original_name: "memo.txt", size: 3 });
    const bare = (await (await postJson(admin, `/api/notes/${n}/attachments`, { path: up.path, mimeType: "text/plain" })).json()) as any;
    expect(bare.metadata).toEqual({ size: 3 });
  });

  test("values of the wrong kind are left out; a file not on disk keeps the caller's size", async () => {
    const n = await note(admin, "t684/meta-bad", ["work"]);
    const r = await postJson(admin, `/api/notes/${n}/attachments`, {
      path: "elsewhere/not-here.png", mimeType: "image/png", size: 42, width: -1, height: "480", duration_ms: "long",
    });
    expect(r.status).toBe(201);
    expect(((await r.json()) as any).metadata).toEqual({ size: 42 });
  });

  // T-700: the name is a display name, never a path: only its last segment is kept, without control or direction
  // characters, at most 255 characters. An original_name that isn't a string is refused (400), and nothing attached.
  test("original_name is cut to its file name and cleaned; one that isn't a string is refused", async () => {
    const n = await note(admin, "t700/name", ["work"]);
    const up = await upload(admin, "budget.pdf", "made-up pdf");
    const attach = async (original_name: unknown) =>
      postJson(admin, `/api/notes/${n}/attachments`, { path: up.path, mimeType: "application/pdf", original_name });
    const named = async (original_name: unknown) => ((await (await attach(original_name)).json()) as any).metadata.original_name;
    expect(await named("../foo/bar.pdf")).toBe("bar.pdf");
    expect(await named("..\\windows\\path\\report.pdf")).toBe("report.pdf");
    expect(await named("  in\u0000voice\u0007 2026\n.pdf ")).toBe("invoice 2026.pdf");
    expect(await named("evil\u202Efdp.exe")).toBe("evilfdp.exe");
    expect(await named(`${"a".repeat(300)}.pdf`)).toBe(`${"a".repeat(251)}.pdf`); // the type kept
    expect(await named("a".repeat(300))).toBe("a".repeat(255));
    expect(await named("line\u2028break\u061c\ufeff.pdf")).toBe("linebreak.pdf");
    expect(await named("\u{1F468}\u200d\u{1F469} family.png")).toBe("\u{1F468}\u200d\u{1F469} family.png"); // the joiner in an emoji stays
    expect(await named("Ünïcödé 📎.pdf")).toBe("Ünïcödé 📎.pdf");
    expect(await named(" \u200d ")).toBeUndefined(); // only a joiner: nothing to show
    expect(await named("\u200dreport.pdf\u200d")).toBe("report.pdf"); // a joiner at either end goes
    expect(await named("..\u200d")).toBeUndefined();
    expect(await named("\u180e\u{E0001}")).toBeUndefined(); // other blank-looking characters
    expect(await named("\u034f\u180b\u180c")).toBeUndefined();
    expect(await named("\u{E0041}\u{E0042}")).toBeUndefined(); // tag letters alone spell nothing visible
    expect(await named("report\u{E0049}\u{E0047}.pdf")).toBe("report.pdf"); // nor a hidden text
    expect(await named("a\u{1F3F4}\u{E0049}\u{E0047}\u{E004E}\u{E004F}\u{E0052}\u{E0045}\u{E0020}\u{E0041}\u{E004C}\u{E004C}\u{E007F}.pdf")).toBe("a\u{1F3F4}.pdf"); // not a flag
    expect(await named("a\u{E0100}\u{E0101}.pdf")).toBe("a.pdf");
    const scotland = "\u{1F3F4}\u{E0067}\u{E0062}\u{E0073}\u{E0063}\u{E0074}\u{E007F}";
    expect(await named(`${scotland} trip.jpg`)).toBe(`${scotland} trip.jpg`); // a flag's tag letters stay
    expect(await named("\u3164\u2800x.pdf")).toBe("x.pdf"); // blank-looking fillers go
    expect(await named("../")).toBeUndefined(); // nothing left: no name rather than an empty one
    const before = ((await (await call(admin, `/api/notes/${n}/attachments`)).json()) as any[]).length;
    for (const bad of [5, true, ["a.pdf"], { name: "a.pdf" }]) {
      const r = await attach(bad);
      expect(r.status).toBe(400);
      expect(await r.json()).toMatchObject({ error_type: "invalid_request", field: "original_name" });
    }
    expect(((await (await call(admin, `/api/notes/${n}/attachments`)).json()) as any[]).length).toBe(before);
    // The upload says the cleaned name it came with, to pass on to the attach; the record lists it.
    const form = new FormData();
    form.append("file", new File([new TextEncoder().encode("x")], "../../etc/notes.txt", { type: "text/plain" }));
    const sent = (await (await call(admin, "/api/storage/upload", { method: "POST", body: form })).json()) as any;
    expect(sent.original_name).toBe("notes.txt");
    await postJson(admin, `/api/notes/${n}/attachments`, { path: sent.path, mimeType: "text/plain", original_name: sent.original_name });
    const got = (await (await call(admin, `/api/notes/${n}?include_attachments=true`)).json()) as any;
    expect(got.attachments.map((a: any) => a.metadata?.original_name)).toContain("notes.txt");
  });
});

describe("0.5 the byte-serve path check needs the separator", () => {
  test("a sibling folder named like the assets folder is outside (403), for every key", async () => {
    const evil = join(dirname(assetsDir(V)), "assets-evil");
    mkdirSync(evil, { recursive: true });
    writeFileSync(join(evil, "secret.txt"), "made-up secret beside the assets folder");
    expect(assetsDir(V)).toBe(join(vaultDir(V), "assets"));
    // `%2F` keeps the client from folding the `..` away; the server decodes it.
    const r = await call(admin, "/api/storage/..%2Fassets-evil%2Fsecret.txt");
    expect(r.status).toBe(403);
    expect(await r.text()).not.toContain("made-up secret");
    expect(readFileSync(join(evil, "secret.txt"), "utf8")).toContain("made-up secret");
  });
});
