import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { vaultChannels } from "../commands/vault-channels.ts";
import { vaultRemove } from "../commands/vault-remove.ts";
import { vaultRename } from "../commands/vault-rename.ts";
import { hubPort, resolveHubBaseUrl, runningHubPort } from "../hub-control.ts";
import { hubDbPath, openHubDb } from "../hub-db.ts";
import { resolveHubIssuer } from "../hub-issuer.ts";
import { writeHubInstanceFile } from "../hub-instance.ts";
import { rotateSigningKey } from "../signing-keys.ts";
import { signAccessToken } from "../jwt-sign.ts";
import {
  OPERATOR_TOKEN_AUDIENCE,
  OPERATOR_TOKEN_CLIENT_ID,
  OPERATOR_TOKEN_SCOPE_SET_CLAIM,
  issueOperatorToken,
  useOperatorTokenWithAutoRotate,
} from "../operator-token.ts";
import { driveModuleOp } from "../module-ops-client.ts";

function makeTempHome(): { dir: string; cleanup: () => void } {
  const dir = mkdtempSync(join(tmpdir(), "pcli-hub-port-res-"));
  return {
    dir,
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

function writeReadyJson(dir: string, port: number, pid: number = process.pid): void {
  mkdirSync(join(dir, "run"), { recursive: true });
  writeFileSync(
    join(dir, "run", "ready.json"),
    JSON.stringify({
      ready: true,
      pid,
      listen: `127.0.0.1:${port}`,
      vault_listen: "127.0.0.1:41940",
      issuer: `http://127.0.0.1:${port}`,
    }),
  );
}

describe("R2-P1-09: shared hub URL resolver for CLI commands on non-default ports", () => {
  test("resolveHubBaseUrl priority: ready.json > hub-instance.json > parachute.yaml > 1939, never an ambient PORT", () => {
    const h = makeTempHome();
    const saved = process.env.PORT;
    try {
      // An ambient PORT (a shell's, for some other server) is never where the operator bearer goes.
      process.env.PORT = "41932";
      expect(resolveHubBaseUrl(h.dir)).toBe("http://127.0.0.1:1939");

      writeFileSync(join(h.dir, "parachute.yaml"), "server:\n  tls:\n    port: 443\n  port: 41931\n");
      expect(resolveHubBaseUrl(h.dir)).toBe("http://127.0.0.1:41931");
      // The operator-token issuer follows the same port (a token minted after `config set server.port` must name it).
      expect(resolveHubIssuer(undefined, h.dir)).toBe("http://127.0.0.1:41931");
      // `status`/`doctor` probe with hubPort, where PORT (what `serve` listens on) still beats parachute.yaml.
      expect(hubPort(h.dir, { PORT: "41932" })).toBe(41932);
      expect(hubPort(h.dir, {})).toBe(41931);

      // live hub-instance.json beats parachute.yaml
      writeHubInstanceFile(
        { instance: "inst-1", pid: process.pid, port: 41933, startedAt: new Date().toISOString() },
        { configDir: h.dir },
      );
      expect(resolveHubBaseUrl(h.dir)).toBe("http://127.0.0.1:41933");

      // live run/ready.json beats hub-instance.json
      writeReadyJson(h.dir, 41934, process.pid);
      expect(runningHubPort(h.dir)).toBe(41934);
      expect(resolveHubBaseUrl(h.dir)).toBe("http://127.0.0.1:41934");

      // stale ready.json (dead pid) is ignored
      writeReadyJson(h.dir, 41935, 999999);
      expect(runningHubPort(h.dir, (pid) => pid !== 999999)).toBe(41933);
    } finally {
      if (saved === undefined) delete process.env.PORT;
      else process.env.PORT = saved;
      h.cleanup();
    }
  });

  // The parachute.yaml contract (contracts/suites/lifecycle/parachute-yaml.test.ts): a home set up on the default port,
  // then moved by server.port (or PORT), keeps working. Its operator token names the old loopback port; it is this hub's
  // own (the signature verifies), so it is re-issued for the address the hub answers on now, scope-set and sub kept.
  test("an operator token minted under an old loopback port is re-issued for the hub's port now", async () => {
    const h = makeTempHome();
    try {
      await ensureOperatorTokenForTest(h.dir); // iss 127.0.0.1:1939: no port recorded yet
      const before = claimsOf(readFileSync(join(h.dir, "operator.token"), "utf8"));
      expect(before.iss).toBe("http://127.0.0.1:1939");
      writeFileSync(join(h.dir, "parachute.yaml"), "server:\n  port: 41931\n");
      const issuer = resolveHubIssuer(undefined, h.dir);
      const db = openHubDb(hubDbPath(h.dir));
      try {
        const used = await useOperatorTokenWithAutoRotate(db, { configDir: h.dir, issuer });
        expect(used?.status).toEqual({ kind: "reissued", from: "http://127.0.0.1:1939" });
        expect(used?.rotated).toBeUndefined(); // not an expiry rotation: callers must not say "within 7d of expiry"
        expect(used?.payload.iss).toBe("http://127.0.0.1:41931");
        const after = claimsOf(readFileSync(join(h.dir, "operator.token"), "utf8"));
        expect(after.iss).toBe("http://127.0.0.1:41931");
        expect(after.sub).toBe(before.sub);
        expect(after.pa_scope_set).toBe(before.pa_scope_set);
        expect(after.scope).toBe(before.scope);
        // The second use finds it current.
        expect((await useOperatorTokenWithAutoRotate(db, { configDir: h.dir, issuer }))?.status.kind).toBe("fresh");
      } finally {
        db.close();
      }
    } finally {
      h.cleanup();
    }
  });

  test("an operator token naming an address that isn't loopback still fails with the fix, and is left as it was", async () => {
    const h = makeTempHome();
    try {
      await ensureOperatorTokenForTest(h.dir, "https://old-hub.example.test");
      const tokenPath = join(h.dir, "operator.token");
      const before = readFileSync(tokenPath, "utf8");
      writeFileSync(join(h.dir, "parachute.yaml"), "server:\n  port: 41931\n");
      const err: string[] = [];
      const code = await vaultRename(["a", "b"], { configDir: h.dir, log: () => {}, logError: (l) => err.push(l) });
      expect(code).toBe(1);
      expect(err.join("\n")).toContain("parachute auth rotate-operator");
      expect(err.join("\n")).not.toContain("The hub must be running");
      expect(readFileSync(tokenPath, "utf8")).toBe(before);
    } finally {
      h.cleanup();
    }
  });

  // Signature first: a token another hub signed fails before the iss check, so it never reaches the re-issue.
  test("a loopback operator token signed by another hub's key is refused, never re-issued", async () => {
    const h = makeTempHome();
    const other = makeTempHome();
    try {
      await ensureOperatorTokenForTest(h.dir);
      await ensureOperatorTokenForTest(other.dir); // same sub and loopback iss, another hub's signing key
      const tokenPath = join(h.dir, "operator.token");
      const foreign = readFileSync(join(other.dir, "operator.token"), "utf8");
      writeFileSync(tokenPath, foreign, { mode: 0o600 });
      writeFileSync(join(h.dir, "parachute.yaml"), "server:\n  port: 41931\n");
      const db = openHubDb(hubDbPath(h.dir));
      try {
        await expect(
          useOperatorTokenWithAutoRotate(db, { configDir: h.dir, issuer: resolveHubIssuer(undefined, h.dir) }),
        ).rejects.toThrow();
      } finally {
        db.close();
      }
      expect(readFileSync(tokenPath, "utf8")).toBe(foreign);
    } finally {
      h.cleanup();
      other.cleanup();
    }
  });

  // The re-issue's own guards, on tokens this hub did sign at the old loopback port: each is refused with the fix and
  // the file is left as it was.
  // [what, a token to plant in place of the set-password one (null: keep it), the --hub-origin this run passes]
  const guarded: Array<[string, ((db: ReturnType<typeof openHubDb>) => Promise<string>) | null, string | undefined]> = [
    [
      "an audience other than operator",
      async (db) =>
        (
          await signAccessToken(db, {
            sub: "u-admin",
            scopes: ["scribe:transcribe"],
            audience: "scribe",
            clientId: OPERATOR_TOKEN_CLIENT_ID,
            issuer: "http://127.0.0.1:1939",
            extraClaims: { [OPERATOR_TOKEN_SCOPE_SET_CLAIM]: "admin" },
          })
        ).token,
      undefined,
    ],
    [
      "no scope-set claim",
      async (db) =>
        (
          await signAccessToken(db, {
            sub: "u-admin",
            scopes: ["hub:admin"],
            audience: OPERATOR_TOKEN_AUDIENCE,
            clientId: OPERATOR_TOKEN_CLIENT_ID,
            issuer: "http://127.0.0.1:1939",
          })
        ).token,
      undefined,
    ],
    ["a one-off --hub-origin for this run", null, "https://typo.example.test"],
  ];
  for (const [what, make, override] of guarded) {
    test(`not re-issued: ${what}`, async () => {
      const h = makeTempHome();
      try {
        await ensureOperatorTokenForTest(h.dir); // iss 127.0.0.1:1939, a user u-admin, this hub's key
        const tokenPath = join(h.dir, "operator.token");
        const db = openHubDb(hubDbPath(h.dir));
        try {
          if (make) writeFileSync(tokenPath, `${await make(db)}\n`, { mode: 0o600 });
          const before = readFileSync(tokenPath, "utf8");
          writeFileSync(join(h.dir, "parachute.yaml"), "server:\n  port: 41931\n");
          const issuer = resolveHubIssuer(override, h.dir);
          await expect(useOperatorTokenWithAutoRotate(db, { configDir: h.dir, issuer })).rejects.toThrow(
            /no longer answers on .*rotate-operator/,
          );
          expect(readFileSync(tokenPath, "utf8")).toBe(before);
        } finally {
          db.close();
        }
      } finally {
        h.cleanup();
      }
    });
  }

  test("vault rename and vault rm succeed against a live hub on a non-default port without --hub-origin", async () => {
    const h = makeTempHome();
    const seen: Array<{ method: string; path: string; auth: string | null; body: unknown }> = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      async fetch(req) {
        const url = new URL(req.url);
        const body = req.method === "GET" ? undefined : await req.json().catch(() => undefined);
        seen.push({
          method: req.method,
          path: url.pathname,
          auth: req.headers.get("authorization"),
          body,
        });
        if (req.method === "POST" && url.pathname === "/vaults/life-recovered/rename") {
          return Response.json({ ok: true, old_name: "life-recovered", new_name: "life" });
        }
        if (req.method === "DELETE" && url.pathname === "/vaults/life-old") {
          return Response.json({ ok: true, name: "life-old", cascade: { vault_removed: true } });
        }
        if (req.method === "GET" && url.pathname === "/api/channel-vaults") {
          return Response.json({ channel_vaults: [] });
        }
        if (req.method === "POST" && url.pathname === "/api/modules/vault/restart") {
          return Response.json({ ok: true, status: "running" });
        }
        return Response.json({ error: "not_found" }, { status: 404 });
      },
    });
    const port = server.port as number;
    try {
      // Seed a real hub.db + operator.token minted the way `user password` mints it (resolveHubIssuer), so the
      // token's iss must name this non-default port for every command below to accept it.
      writeReadyJson(h.dir, port);
      await ensureOperatorTokenForTest(h.dir);

      const out: string[] = [];
      const err: string[] = [];

      // 1. vault rename without --hub-origin or baseUrl
      const renameCode = await vaultRename(["life-recovered", "life"], {
        configDir: h.dir,
        log: (l) => out.push(l),
        logError: (l) => err.push(l),
      });
      expect(err).toEqual([]);
      expect(renameCode).toBe(0);

      // 2. vault rm without --hub-origin or baseUrl (via hub-instance.json after removing ready.json)
      rmSync(join(h.dir, "run", "ready.json"), { force: true });
      writeHubInstanceFile(
        { instance: "inst-live", pid: process.pid, port, startedAt: new Date().toISOString() },
        { configDir: h.dir },
      );
      const rmCode = await vaultRemove(["life-old", "--yes"], {
        configDir: h.dir,
        log: (l) => out.push(l),
        logError: (l) => err.push(l),
      });
      expect(err).toEqual([]);
      expect(rmCode).toBe(0);

      // 3. vault channel list without --hub-origin or baseUrl (via parachute.yaml)
      rmSync(join(h.dir, "hub-instance.json"), { force: true });
      writeFileSync(join(h.dir, "parachute.yaml"), `server:\n  port: ${port}\n`);
      const chCode = await vaultChannels("list-channels", [], {
        configDir: h.dir,
        log: (l) => out.push(l),
        logError: (l) => err.push(l),
      });
      expect(err).toEqual([]);
      expect(chCode).toBe(0);

      // 4. driveModuleOp without baseUrl
      const db = openHubDb(hubDbPath(h.dir));
      try {
        const opRes = await driveModuleOp("vault", "restart", {
          db,
          issuer: `http://127.0.0.1:${port}`,
          configDir: h.dir,
        });
        expect(opRes.status).toBe(200);
      } finally {
        db.close();
      }

      expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual([
        "POST /vaults/life-recovered/rename",
        "DELETE /vaults/life-old",
        "GET /api/channel-vaults",
        "POST /api/modules/vault/restart",
      ]);
      for (const s of seen) {
        expect(s.auth).toMatch(/^Bearer /);
      }
    } finally {
      server.stop(true);
      h.cleanup();
    }
  });
});

function claimsOf(token: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(token.trim().split(".")[1]!, "base64url").toString("utf8"));
}

async function ensureOperatorTokenForTest(dir: string, issuer?: string): Promise<void> {
  const db = openHubDb(hubDbPath(dir));
  try {
    rotateSigningKey(db);
    const stamp = new Date().toISOString();
    db.prepare(
      `INSERT INTO users (id, username, password_hash, created_at, updated_at, password_changed)
       VALUES (?, ?, 'x', ?, ?, 1)`,
    ).run("u-admin", "admin", stamp, stamp);
    await issueOperatorToken(db, "u-admin", {
      issuer: issuer ?? resolveHubIssuer(undefined, dir),
      dir,
    });
  } finally {
    db.close();
  }
}
