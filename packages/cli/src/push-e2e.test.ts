/**
 * T-668 Phase 2.3 end to end, on random local ports in a temp PARACHUTE_HOME (never the live 1939/1940):
 *
 *   real `parachute serve --embedded` (hub + vault in its own process) and a real TLS push server on `localhost`,
 *   which the owner trusts (PARACHUTE_TRUSTED_PUSH_HOSTS; its test certificate via NODE_EXTRA_CA_CERTS).
 *
 *   1. The person signs in and takes Parachute's own account token (shell + person), reads the VAPID key and
 *      registers a device whose endpoint is the push server.
 *   2. A key of theirs writes a `parachute/notification` over REST; a service principal's token (no person) is
 *      refused 403.
 *   3. The vault's outbox hands it to the hub; the hub seals and POSTs it. The push server gets exactly 1,638 bytes
 *      with a VAPID signature that verifies against the published key, and decrypts the app's v2 envelope.
 *   4. Marking it read sends a `read` push the same way.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "bun:sqlite";
import { b64urlDecode, b64urlEncode, generateP256, openWebPush, verifyVapidJwt } from "@openparachute/hub/src/push-crypto.ts";

const PARACHUTE = fileURLToPath(new URL("../bin/parachute", import.meta.url));
const BIN_DIR = fileURLToPath(new URL("../bin", import.meta.url));
const PASSWORD = "Test-Password-668!";

function freePort(): number {
  const s = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const p = s.port as number;
  s.stop(true);
  return p;
}

function cli(home: string, args: string[], env: Record<string, string>) {
  const r = Bun.spawnSync([PARACHUTE, ...args], {
    env: { ...process.env, PATH: `${BIN_DIR}:${process.env.PATH ?? ""}`, PARACHUTE_HOME: home, PARACHUTE_OFFLINE: "1", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return { code: r.exitCode, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}

async function waitFor<T>(what: string, f: () => T | undefined | Promise<T | undefined>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    try {
      const v = await f();
      if (v !== undefined) return v;
    } catch {}
    await Bun.sleep(100);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const cookieOf = (res: Response, name: string) =>
  res.headers.getSetCookie().map((c) => c.match(new RegExp(`^${name}=([^;]+)`))?.[1]).find(Boolean);

describe("T-668 2.3: a box is a push sender, end to end", () => {
  test("notification over REST → vault outbox → hub seals → 1,638-byte push the device decrypts; then a read push", async () => {
    const home = mkdtempSync(join(tmpdir(), "pcli-push-e2e-"));
    const certDir = mkdtempSync(join(tmpdir(), "pcli-push-cert-"));
    const ssl = Bun.spawnSync(
      ["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", join(certDir, "k.pem"), "-out", join(certDir, "c.pem"), "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost"],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(ssl.exitCode, ssl.stderr.toString()).toBe(0);

    // The push server: records each push, answers 201.
    const pushes: { path: string; headers: Record<string, string>; body: Uint8Array }[] = [];
    const pushServer = Bun.serve({
      port: 0,
      hostname: "::",
      tls: { key: Bun.file(join(certDir, "k.pem")), cert: Bun.file(join(certDir, "c.pem")) },
      async fetch(req) {
        pushes.push({ path: new URL(req.url).pathname, headers: Object.fromEntries(req.headers), body: new Uint8Array(await req.arrayBuffer()) });
        return new Response(null, { status: 201 });
      },
    });

    const hubPort = freePort();
    const vaultPort = freePort();
    const issuer = `http://127.0.0.1:${hubPort}`;
    const env = { PARACHUTE_HUB_ORIGIN: issuer };
    expect(cli(home, ["user", "password", "--username", "alice", "--password", PASSWORD], env).code).toBe(0);
    const made = cli(home, ["vault", "new", "garden", "--no-mirror"], { ...env, PORT: String(vaultPort) });
    expect(made.code, made.stderr).toBe(0);
    await Bun.write(
      join(home, "services.json"),
      JSON.stringify({ services: [{ name: "parachute-vault", port: vaultPort, paths: ["/vault/garden", "/vault/admin", "/.well-known/oauth-protected-resource"], health: "/health", version: "0.9.1" }] }),
    );
    const proc = Bun.spawn([PARACHUTE, "serve", "--embedded", "--home", home, "--listen", `127.0.0.1:${hubPort}`, "--vault-listen", `127.0.0.1:${vaultPort}`], {
      env: {
        ...process.env,
        PATH: `${BIN_DIR}:${process.env.PATH ?? ""}`,
        PARACHUTE_HOME: home,
        PARACHUTE_OFFLINE: "1",
        PARACHUTE_HUB_ORIGIN: issuer,
        PARACHUTE_TRUSTED_PUSH_HOSTS: "localhost",
        NODE_EXTRA_CA_CERTS: join(certDir, "c.pem"),
      },
      stdout: "pipe",
      stderr: "pipe",
    });

    try {
      await waitFor("the hub", async () => ((await fetch(`${issuer}/api/ready`)).ok ? true : undefined));

      // 1. sign in, take the account token (Parachute's own client: shell, and the person)
      const page = await fetch(`${issuer}/login`);
      const csrf = cookieOf(page, "parachute_hub_csrf")!;
      const field = (await page.text()).match(/name="__csrf"\s+value="([^"]+)"/)?.[1] ?? csrf;
      const login = await fetch(`${issuer}/login`, {
        method: "POST",
        redirect: "manual",
        headers: { "content-type": "application/x-www-form-urlencoded", cookie: `parachute_hub_csrf=${csrf}`, origin: issuer },
        body: new URLSearchParams({ __csrf: field, username: "alice", password: PASSWORD }),
      });
      const session = cookieOf(login, "parachute_hub_session");
      expect(session, `login answered ${login.status}`).toBeTruthy();
      const tokRes = await fetch(`${issuer}/account/token`, {
        method: "POST",
        headers: { "content-type": "application/json", origin: issuer, cookie: `parachute_hub_session=${session}; parachute_hub_csrf=${csrf}`, "x-csrf-token": csrf },
        body: JSON.stringify({ __csrf: csrf }),
      });
      expect(tokRes.status, await tokRes.clone().text()).toBe(200);
      const shellToken = ((await tokRes.json()) as { token: string }).token;
      const claims = JSON.parse(Buffer.from(shellToken.split(".")[1]!, "base64url").toString());
      expect(claims.shell).toBe(true);
      expect(claims.person).toBe(claims.sub);
      const alice = claims.sub as string;
      const bearer = { authorization: `Bearer ${shellToken}`, "content-type": "application/json" };

      const key = (await (await fetch(`${issuer}/account/push/key`, { headers: bearer })).json()) as { key_id: string; vapid: string; account_id: string };
      expect(key.account_id).toBe(alice); // the `to` of every push below
      const ua = await generateP256();
      const authSecret = crypto.getRandomValues(new Uint8Array(16));
      const reg = await fetch(`${issuer}/account/push/devices`, {
        method: "POST",
        headers: bearer,
        body: JSON.stringify({
          endpoint: `https://localhost:${pushServer.port}/push/dev1`,
          keys: { p256dh: b64urlEncode(ua.publicKey), auth: b64urlEncode(authSecret) },
          key_id: key.key_id,
          platform: "linux",
          label: "Test laptop",
        }),
      });
      expect(reg.status, await reg.clone().text()).toBe(201);

      // 2. a key of alice's writes a notification; a service's token (no person) can't
      const k = cli(home, ["keys", "new", "reminders", "--vault", "garden", "--can", "write", "--json"], env);
      expect(k.code, k.stderr).toBe(0);
      const writer = (JSON.parse(k.stdout) as { token: string }).token;
      // A service principal's token: a real vault credential with no person behind it.
      const svc = cli(home, ["auth", "mint-token", "--scope", "vault:garden:write", "--service", "cron-runner", "--json"], env);
      expect(svc.code, svc.stderr).toBe(0);
      const service = (JSON.parse(svc.stdout) as { token: string }).token;
      const write = (tok: string, title: string) =>
        fetch(`${issuer}/vault/garden/api/notes`, {
          method: "POST",
          headers: { authorization: `Bearer ${tok}`, "content-type": "application/json" },
          body: JSON.stringify({ content: "The ferns on the porch need water before noon.", tags: ["parachute/notification"], metadata: { title, priority: "high" } }),
        });
      const refused = await write(service, "from a service");
      expect(refused.status).toBe(403);
      expect(((await refused.json()) as { error_type: string }).error_type).toBe("notification_person_required");
      const created = await write(writer, "Water the plants");
      const note = (await created.json()) as { id: string; metadata: Record<string, unknown> };
      expect(created.status, JSON.stringify(note)).toBe(201);
      expect(note.metadata.for).toBe(alice);

      // 3. the push arrives, sealed, 1,638 bytes, VAPID-signed with the published key
      const first = await waitFor("the notice push", () => pushes[0]);
      expect(pushes).toHaveLength(1);
      expect(first.path).toBe("/push/dev1");
      expect(first.body.length).toBe(1638);
      expect(first.headers["content-encoding"]).toBe("aes128gcm");
      expect(first.headers.ttl).toBe("86400");
      expect(first.headers.urgency).toBe("high");
      const [, jwt, k64] = first.headers.authorization!.match(/^vapid t=([^,]+), k=(.+)$/)!;
      expect(k64).toBe(key.vapid);
      const vapid = await verifyVapidJwt(jwt!, b64urlDecode(key.vapid)!);
      expect(vapid?.aud).toBe(`https://localhost:${pushServer.port}`);
      const env1 = JSON.parse(new TextDecoder().decode(await openWebPush(first.body, { ...ua, authSecret })));
      // the app's v2 envelope (@openparachute/push shape.ts): opaque subject and thread, ts in seconds
      expect(env1).toEqual({
        v: 2, kind: "notice", subject: expect.stringMatching(/^[A-Za-z0-9_-]{22}$/), to: alice, thread: expect.any(String), id: note.id,
        ts: expect.any(Number), from: { name: "reminders", vault: "garden" }, title: "Water the plants", body: "The ferns on the porch need water before noon.",
      });
      expect(Math.abs(env1.ts - Date.now() / 1000)).toBeLessThan(120);

      // 4. read → a read push
      const read = await fetch(`${issuer}/vault/garden/api/notes/${note.id}`, {
        method: "PATCH",
        headers: { authorization: `Bearer ${writer}`, "content-type": "application/json" },
        body: JSON.stringify({ metadata: { ...note.metadata, read_at: new Date().toISOString() }, force: true }),
      });
      expect(read.status, await read.clone().text()).toBe(200);
      const second = await waitFor("the read push", () => pushes[1]);
      expect(second.body.length).toBe(1638);
      expect(second.headers.ttl).toBe("3600");
      const env2 = JSON.parse(new TextDecoder().decode(await openWebPush(second.body, { ...ua, authSecret })));
      // no words, and the notice's subject and thread: the phone clears that notification
      expect(env2).toEqual({ v: 2, kind: "read", subject: env1.subject, to: alice, thread: env1.thread, id: note.id, ts: expect.any(Number) });

      // the outbox is empty once the hub has both
      const db = new Database(join(home, "vault", "data", "garden", "vault.db"), { readonly: true });
      try {
        await waitFor("an empty outbox", () => ((db.query("SELECT COUNT(*) AS n FROM notification_outbox").get() as { n: number }).n === 0 ? true : undefined));
      } finally {
        db.close();
      }
      // the device was marked working
      const devices = (await (await fetch(`${issuer}/account/push/devices`, { headers: bearer })).json()) as { devices: { last_ok_at: number | null }[] };
      expect(devices.devices[0]!.last_ok_at).not.toBeNull();
    } finally {
      try {
        proc.kill("SIGTERM");
      } catch {}
      await Promise.race([proc.exited, Bun.sleep(5_000)]);
      try {
        proc.kill("SIGKILL");
      } catch {}
      pushServer.stop(true);
      rmSync(home, { recursive: true, force: true });
      rmSync(certDir, { recursive: true, force: true });
    }
  }, 90_000);
});
