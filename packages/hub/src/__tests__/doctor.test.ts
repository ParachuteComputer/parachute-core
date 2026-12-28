import { describe, expect, test, beforeAll, afterAll, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setBackupHealthProbe, setRestoreWaysProbe } from "../backup-health.ts";
import { channelGrantVia } from "../channel-reconciler.ts";
import { upsertChannelVault } from "../channel-vaults.ts";
import {
  type CheckResult,
  type DoctorDeps,
  type GrantsSnapshot,
  doctor,
} from "../commands/doctor.ts";
import { hubDbPath, openHubDb } from "../hub-db.ts";
import { recordTokenMint, revokeTokenByJti } from "../jwt-sign.ts";
import { writePid } from "../process-state.ts";
import { createUser, upsertUserVault } from "../users.ts";

// doctor reads PORT (the hub port serve uses); a PORT exported in the shell must not change these tests.
const SAVED_PORT = process.env.PORT;
beforeAll(() => { delete process.env.PORT; });
afterAll(() => { if (SAVED_PORT !== undefined) process.env.PORT = SAVED_PORT; });

/**
 * Doctor tests. The headline is the fresh-install-green guard (#717): a
 * sandboxed PARACHUTE_HOME with a minimal-but-current services.json + a valid
 * operator.token → ALL GREEN, zero WARN/FAIL. Every other test drives ONE
 * failure mode and asserts that check fails while the others stay green.
 *
 * Every external side effect is stubbed through the `deps` seam — no real
 * network probe, no real launchd/systemd query, no touching `~/.parachute`. The
 * only real fs is the sandboxed PARACHUTE_HOME (services.json / operator.token /
 * pidfiles) so the on-disk readers exercise genuine state.
 */

interface Harness {
  configDir: string;
  manifestPath: string;
  cleanup: () => void;
}

function makeHarness(): Harness {
  const dir = mkdtempSync(join(tmpdir(), "parachute-doctor-test-"));
  return {
    configDir: dir,
    manifestPath: join(dir, "services.json"),
    cleanup: () => rmSync(dir, { recursive: true, force: true }),
  };
}

/** A minimal-but-current services.json with the canonical vault row. */
function seedCurrentManifest(manifestPath: string): void {
  const services = [
    {
      name: "parachute-vault",
      port: 1940,
      paths: ["/vault/default"],
      health: "/health",
      version: "0.7.4",
    },
  ];
  writeFileSync(manifestPath, JSON.stringify({ services }, null, 2));
}

/** A hand-rolled (unsigned) JWT — doctor DECODES `iss`, never verifies it. */
function fakeOperatorToken(iss: string, jti?: string): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return [
    b64({ alg: "none", typ: "JWT" }),
    b64({ iss, aud: "operator", sub: "u1", pa_scope_set: "admin", ...(jti ? { jti } : {}) }),
    "sig",
  ].join(".");
}

function seedOperatorToken(configDir: string, iss = "http://127.0.0.1:1939", jti?: string): void {
  writeFileSync(join(configDir, "operator.token"), `${fakeOperatorToken(iss, jti)}\n`, {
    mode: 0o600,
  });
}

/**
 * Seed a real hub.db with ONE tokens row for `jti`, optionally already
 * revoked. Used by the hub#931 checks — doctor reads `tokens.revoked_at`
 * out of the registry, so the test needs a genuine migrated DB, not a stub.
 */
function seedTokenRow(configDir: string, jti: string, revoked: boolean): void {
  const db = openHubDb(hubDbPath(configDir));
  try {
    recordTokenMint(db, {
      jti,
      createdVia: "operator_mint",
      subject: "operator",
      clientId: "parachute-hub",
      scopes: ["parachute:host:auth"],
      expiresAt: new Date("2027-01-01T00:00:00Z").toISOString(),
    });
    if (revoked) revokeTokenByJti(db, jti, new Date("2026-06-26T00:00:00Z"));
  } finally {
    db.close();
  }
}

/**
 * Deps for a HEALTHY box: hub answers /health, the vault module answers /health,
 * the manager reports active, every bin resolves on PATH, nothing exposed.
 * Individual tests override one field to drive a specific failure.
 */
function healthyDeps(over: Partial<DoctorDeps> = {}): DoctorDeps {
  return {
    probeHubHealth: async () => true,
    probeModuleHealth: async () => true,
    probePublicHealth: async () => true,
    queryHubUnitState: () => ({ state: "active" }),
    // A `which` that resolves everything — so the bin exec-bit check passes
    // without the real module binaries being on the test host's PATH.
    which: (binary) => `/usr/local/bin/${binary}`,
    now: () => new Date("2026-06-27T00:00:00Z"),
    ...over,
  };
}

async function runDoctor(
  h: Harness,
  deps: DoctorDeps,
): Promise<{ code: number; checks: CheckResult[] }> {
  const lines: string[] = [];
  const code = await doctor({
    configDir: h.configDir,
    manifestPath: h.manifestPath,
    print: (l) => lines.push(l),
    json: true,
    deps,
  });
  const payload = JSON.parse(lines.join("\n")) as { checks: CheckResult[] };
  return { code, checks: payload.checks };
}

function byName(checks: CheckResult[], name: string): CheckResult | undefined {
  return checks.find((c) => c.name === name);
}

function expectNoUnexpectedNonPass(checks: CheckResult[], allowedFailing: string[]): void {
  const offenders = checks.filter((c) => c.status !== "pass" && !allowedFailing.includes(c.name));
  if (offenders.length > 0) {
    throw new Error(
      `unexpected non-pass checks: ${offenders.map((c) => `${c.name}=${c.status}`).join(", ")}`,
    );
  }
}

describe("doctor — the fresh-install-green headline guard (#717)", () => {
  test("a minimal-but-current install with a valid operator.token → ALL GREEN, exit 0", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());

      // The load-bearing assertion: not a single WARN or FAIL anywhere.
      const nonPass = checks.filter((c) => c.status !== "pass");
      expect(nonPass.map((c) => `${c.name}=${c.status}`)).toEqual([]);
      expect(checks.every((c) => c.status === "pass")).toBe(true);
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("a brand-new box (no services.json, no operator.token) → ALL GREEN, exit 0", async () => {
    const h = makeHarness();
    try {
      // Nothing seeded at all — the truly-fresh case before `parachute init`.
      const { code, checks } = await runDoctor(h, healthyDeps());
      const nonPass = checks.filter((c) => c.status !== "pass");
      expect(nonPass.map((c) => `${c.name}=${c.status}`)).toEqual([]);
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("an EXPOSED + reachable box stays GREEN", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir, "https://vault.example.com");
      writeFileSync(
        join(h.configDir, "expose-state.json"),
        JSON.stringify({
          version: 1,
          layer: "public",
          mode: "path",
          canonicalFqdn: "vault.example.com",
          port: 1939,
          funnel: true,
          entries: [],
          hubOrigin: "https://vault.example.com",
        }),
      );
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({ probePublicHealth: async () => true }),
      );
      const nonPass = checks.filter((c) => c.status !== "pass");
      expect(nonPass.map((c) => `${c.name}=${c.status}`)).toEqual([]);
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor — failure modes (each detected in isolation; others stay green)", () => {
  test("hub down → hub-reachable FAILs, exit 1, modules check WARNs (not N fails)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          probeHubHealth: async () => false,
          queryHubUnitState: () => ({ state: "inactive" }),
        }),
      );
      expect(byName(checks, "hub-reachable")?.status).toBe("fail");
      // A down hub → don't pile N module FAILs; surface one WARN pointing at the hub.
      expect(byName(checks, "modules-alive")?.status).toBe("warn");
      expect(code).toBe(1);
      // Everything else stays green.
      expectNoUnexpectedNonPass(checks, ["hub-reachable", "modules-alive"]);
    } finally {
      h.cleanup();
    }
  });

  test("the hub's port from PORT (parachute.yaml's server.port is copied there) is the one probed, not 1939", async () => {
    const h = makeHarness();
    const saved = process.env.PORT;
    process.env.PORT = "47311";
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const probed: number[] = [];
      const { checks } = await runDoctor(h, healthyDeps({ probeHubHealth: async (port: number) => { probed.push(port); return port === 47311; } }));
      expect(probed[0]).toBe(47311);
      expect(byName(checks, "hub-reachable")?.status).toBe("pass");
      expect(byName(checks, "hub-reachable")?.title).toContain(":47311");
      // A PORT that isn't a plain number isn't a port serve would take: doctor stays on the default.
      process.env.PORT = "47311abc";
      const probed2: number[] = [];
      await runDoctor(h, healthyDeps({ probeHubHealth: async (port: number) => { probed2.push(port); return true; } }));
      expect(probed2[0]).toBe(1939);
    } finally {
      if (saved === undefined) delete process.env.PORT; else process.env.PORT = saved;
      h.cleanup();
    }
  });

  test("a configured module that doesn't answer /health on a healthy hub → that module FAILs", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({ probeModuleHealth: async () => false }),
      );
      const mod = byName(checks, "module-alive:vault");
      expect(mod?.status).toBe("fail");
      expect(mod?.fix).toContain("parachute restart vault");
      expect(code).toBe(1);
      expectNoUnexpectedNonPass(checks, ["module-alive:vault"]);
    } finally {
      h.cleanup();
    }
  });

  test("missing operator token → operator-token PASSES (feature-not-configured, NOT a failure)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      // No operator.token seeded.
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "operator-token")?.status).toBe("pass");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("corrupt operator token (not a JWT) → operator-token FAILs, exit 1", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      writeFileSync(join(h.configDir, "operator.token"), "not-a-jwt\n", { mode: 0o600 });
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "operator-token")?.status).toBe("fail");
      expect(byName(checks, "operator-token")?.detail).toContain("decodable");
      expect(code).toBe(1);
      expectNoUnexpectedNonPass(checks, ["operator-token"]);
    } finally {
      h.cleanup();
    }
  });

  test("issuer mismatch (foreign iss) → operator-token FAILs with the 'not signed in' detail", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      // An `iss` that is neither loopback nor any exposed/env origin.
      seedOperatorToken(h.configDir, "https://stale.example.com");
      const { code, checks } = await runDoctor(h, healthyDeps());
      const op = byName(checks, "operator-token");
      expect(op?.status).toBe("fail");
      expect(op?.detail).toContain("not signed in");
      expect(op?.fix).toContain("start hub");
      expect(code).toBe(1);
      expectNoUnexpectedNonPass(checks, ["operator-token"]);
    } finally {
      h.cleanup();
    }
  });

  // hub#931. The observed shape on the mini: a structurally-valid,
  // correctly-issued operator.token whose registry row had been revoked.
  // doctor said issuer-matches → green, while every module-ops call 401'd.
  test("revoked operator token → operator-token FAILs even though `iss` matches", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir, "http://127.0.0.1:1939", "revoked-jti-931");
      seedTokenRow(h.configDir, "revoked-jti-931", true);
      const { code, checks } = await runDoctor(h, healthyDeps());
      const op = byName(checks, "operator-token");
      expect(op?.status).toBe("fail");
      expect(op?.detail).toContain("REVOKED");
      expect(op?.detail).toContain("revoked-jti-931");
      expect(op?.fix).toContain("parachute user password");
      expect(code).toBe(1);
      expectNoUnexpectedNonPass(checks, ["operator-token"]);
    } finally {
      h.cleanup();
    }
  });

  test("un-revoked operator token with a registry row → operator-token still PASSES", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir, "http://127.0.0.1:1939", "live-jti-931");
      seedTokenRow(h.configDir, "live-jti-931", false);
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "operator-token")?.status).toBe("pass");
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, []);
    } finally {
      h.cleanup();
    }
  });

  test("operator token with a jti but no hub.db → operator-token PASSES (can't tell ≠ broken)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir, "http://127.0.0.1:1939", "orphan-jti-931");
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "operator-token")?.status).toBe("pass");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("module bin missing the exec bit (100644) → module-bin FAILs with a chmod +x fix", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // `which` returns null (Bun.which requires X_OK → null on a 100644 bin),
      // and the secondary probe finds the present-but-non-executable file.
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          which: () => null,
          findNonExecutable: (binary) => `/usr/local/bin/${binary}`,
        }),
      );
      const bin = byName(checks, "module-bin:vault");
      expect(bin?.status).toBe("fail");
      expect(bin?.detail).toContain("NOT executable");
      expect(bin?.fix).toContain("chmod +x");
      expect(code).toBe(1);
      expectNoUnexpectedNonPass(checks, ["module-bin:vault"]);
    } finally {
      h.cleanup();
    }
  });

  test("module bin genuinely not on PATH → module-bin FAILs with a reinstall fix", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({ which: () => null, findNonExecutable: () => null }),
      );
      const bin = byName(checks, "module-bin:vault");
      expect(bin?.status).toBe("fail");
      expect(bin?.fix).toContain("parachute install vault");
      expect(code).toBe(1);
      expectNoUnexpectedNonPass(checks, ["module-bin:vault"]);
    } finally {
      h.cleanup();
    }
  });

  test("malformed services.json → services-manifest FAILs, exit 1", async () => {
    const h = makeHarness();
    try {
      // A row missing the required `port` field → strict readManifest throws.
      writeFileSync(
        h.manifestPath,
        JSON.stringify({
          services: [{ name: "parachute-vault", paths: ["/v"], health: "/health", version: "1" }],
        }),
      );
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "services-manifest")?.status).toBe("fail");
      expect(code).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("legacy detached install (hub pidfile present) → migration WARNs, exit STAYS 0", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // The detached-era fingerprint: a hub pidfile.
      mkdirSync(join(h.configDir, "hub", "run"), { recursive: true });
      writePid("hub", 12345, h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "migration-detached")?.status).toBe("warn");
      expect(byName(checks, "migration-detached")?.fix).toContain("--to-supervised");
      // Title must describe the DETECTED condition, not its absence — a warn
      // titled "No legacy detached install" is the title-vs-status bug.
      const detachedTitle = byName(checks, "migration-detached")?.title ?? "";
      expect(detachedTitle.toLowerCase()).toContain("detached");
      expect(detachedTitle).not.toMatch(/^no /i);
      // A WARN is advisory — exit code stays 0.
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, ["migration-detached"]);
    } finally {
      h.cleanup();
    }
  });

  test("known cruft at the ecosystem root → migration WARNs, exit STAYS 0", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // `server.yaml` is an explicit KNOWN_CRUFT rule (legacy server config).
      writeFileSync(join(h.configDir, "server.yaml"), "legacy: true\n");
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "migration-cruft")?.status).toBe("warn");
      expect(byName(checks, "migration-cruft")?.fix).toBe("parachute migrate");
      // Title must describe the DETECTED condition, not its absence.
      const cruftTitle = byName(checks, "migration-cruft")?.title ?? "";
      expect(cruftTitle.toLowerCase()).toContain("cruft");
      expect(cruftTitle).not.toMatch(/^no /i);
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, ["migration-cruft"]);
    } finally {
      h.cleanup();
    }
  });

  test("an UNKNOWN file at the root does NOT trip migration (allowlist, not blocklist)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // A file doctor has never heard of — the exact thing #717 forbids flagging.
      writeFileSync(join(h.configDir, "my-own-thing.json"), "{}\n");
      const { code, checks } = await runDoctor(h, healthyDeps());
      // Migration stays a single PASS — no false WARN on the unfamiliar file.
      expect(byName(checks, "migration")?.status).toBe("pass");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor — Tier 2 exposure (guarded hard)", () => {
  test("not exposed → 'loopback only' is benign info (PASS), not a warning", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // No expose-state.json — the loopback-only box.
      const { code, checks } = await runDoctor(h, healthyDeps());
      const ex = byName(checks, "exposure");
      expect(ex?.status).toBe("pass");
      expect(ex?.detail).toContain("loopback only");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("exposed but the public origin doesn't answer → WARN (never FAIL), exit STAYS 0", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir, "https://vault.example.com");
      writeFileSync(
        join(h.configDir, "expose-state.json"),
        JSON.stringify({
          version: 1,
          layer: "public",
          mode: "path",
          canonicalFqdn: "vault.example.com",
          port: 1939,
          funnel: true,
          entries: [],
          hubOrigin: "https://vault.example.com",
        }),
      );
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({ probePublicHealth: async () => false }),
      );
      expect(byName(checks, "exposure")?.status).toBe("warn");
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, ["exposure"]);
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor — version drift (cosmetic; never FAIL)", () => {
  test("a stopgap row whose installed package reads fine (the app hub serves itself) → PASS", async () => {
    const h = makeHarness();
    try {
      const installDir = join(h.configDir, "installed-app");
      mkdirSync(installDir, { recursive: true });
      writeFileSync(join(installDir, "package.json"), JSON.stringify({ version: "0.22.15" }));
      writeFileSync(
        h.manifestPath,
        JSON.stringify({
          services: [
            {
              name: "parachute-app",
              port: 1944,
              paths: ["/app"],
              health: "/app/health",
              version: "0.0.0-linked",
              installDir,
            },
          ],
        }),
      );
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "version-drift")?.status).toBe("pass");

      // Nothing readable there, and the warning still has something to say.
      rmSync(join(installDir, "package.json"));
      const again = await runDoctor(h, healthyDeps());
      expect(byName(again.checks, "version-drift")?.status).toBe("warn");
    } finally {
      h.cleanup();
    }
  });

  test("a 0.0.0-linked stopgap version → WARN labeled cosmetic, exit STAYS 0", async () => {
    const h = makeHarness();
    try {
      writeFileSync(
        h.manifestPath,
        JSON.stringify({
          services: [
            {
              name: "parachute-vault",
              port: 1940,
              paths: ["/vault/default"],
              health: "/health",
              version: "0.0.0-linked",
            },
          ],
        }),
      );
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      const vd = byName(checks, "version-drift");
      expect(vd?.status).toBe("warn");
      expect(vd?.detail).toContain("cosmetic");
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, ["version-drift"]);
    } finally {
      h.cleanup();
    }
  });
});

// ---------------------------------------------------------------------------
// Canonical-port-drift detection + `doctor --fix` repair (#267 doctor sub-item)
// ---------------------------------------------------------------------------

/** Write a services.json with the given rows (verbatim — for drift fixtures). */
function writeManifestRows(manifestPath: string, services: unknown[]): void {
  writeFileSync(manifestPath, JSON.stringify({ services }, null, 2));
}

/** Read services.json back as parsed rows for post-fix assertions. */
function readRows(manifestPath: string): Record<string, unknown>[] {
  const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as {
    services: Record<string, unknown>[];
  };
  return parsed.services;
}

/** Run `doctor --fix`, capturing printed lines + exit code. */
async function runFix(
  h: Harness,
  over: Partial<DoctorDeps> = {},
  flags: { yes?: boolean } = {},
): Promise<{ code: number; lines: string[] }> {
  const lines: string[] = [];
  const code = await doctor({
    configDir: h.configDir,
    manifestPath: h.manifestPath,
    print: (l) => lines.push(l),
    fix: true,
    yes: flags.yes ?? false,
    deps: healthyDeps(over),
  });
  return { code, lines };
}

describe("doctor — canonical-port-drift detection (read-only)", () => {
  test("a non-canonical port + a duplicate-port pair → port-drift WARNs naming the services", async () => {
    const h = makeHarness();
    try {
      // Scribe drifted off 1943 onto Surface's canonical 1946 (a collision).
      writeManifestRows(h.manifestPath, [
        {
          name: "parachute-vault",
          port: 1940,
          paths: ["/vault/default"],
          health: "/h",
          version: "1",
        },
        { name: "parachute-scribe", port: 1946, paths: ["/scribe"], health: "/h", version: "1" },
        { name: "parachute-surface", port: 1946, paths: ["/surface"], health: "/h", version: "1" },
      ]);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      const pd = byName(checks, "port-drift");
      expect(pd?.status).toBe("warn");
      expect(pd?.detail).toContain("scribe");
      expect(pd?.detail).toContain("1946");
      expect(pd?.detail).toContain("parachute-scribe + parachute-surface");
      expect(pd?.fix).toBe("parachute doctor --fix");
      expect([0, 1]).toContain(code);
    } finally {
      h.cleanup();
    }
  });

  test("a clean file → port-drift PASSES with no drift", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      const pd = byName(checks, "port-drift");
      expect(pd?.status).toBe("pass");
      expect(pd?.detail).toContain("canonical");
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, []);
    } finally {
      h.cleanup();
    }
  });

  test("a third-party service with NO canonical port is not flagged", async () => {
    const h = makeHarness();
    try {
      // An unknown module on a non-1939–1949 port — no canonical to drift from.
      writeManifestRows(h.manifestPath, [
        {
          name: "parachute-vault",
          port: 1940,
          paths: ["/vault/default"],
          health: "/h",
          version: "1",
        },
        { name: "acme-thing", port: 5000, paths: ["/acme"], health: "/h", version: "1" },
      ]);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      const pd = byName(checks, "port-drift");
      expect(pd?.status).toBe("pass");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("a named multi-vault row sharing 1940 is NOT flagged (drift or duplicate)", async () => {
    const h = makeHarness();
    try {
      // A legit multi-vault setup: the canonical vault row plus a second named
      // vault instance, both on 1940 (the documented carve-out). Neither should
      // be flagged as drifted (named vault rows have no canonical port) nor as a
      // duplicate-port collision (all-vault-on-1940 is by design).
      writeManifestRows(h.manifestPath, [
        {
          name: "parachute-vault",
          port: 1940,
          paths: ["/vault/default"],
          health: "/h",
          version: "1",
        },
        {
          name: "parachute-vault-work",
          port: 1940,
          paths: ["/vault/work"],
          health: "/h",
          version: "1",
        },
      ]);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(h, healthyDeps());
      const pd = byName(checks, "port-drift");
      // PASS (clean) — neither flagged as drifted nor as a duplicate collision.
      expect(pd?.status).toBe("pass");
      expect(pd?.detail).toContain("canonical");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor --fix — canonical-port repair (confirm-gated, idempotent, non-tty-safe)", () => {
  test("--fix on a clean file → 'no drift', exit 0, file unchanged (idempotent)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      const before = readFileSync(h.manifestPath, "utf8");
      const { code, lines } = await runFix(h, { isInteractive: () => true }, { yes: true });
      expect(code).toBe(0);
      expect(lines.join("\n").toLowerCase()).toContain("nothing to fix");
      expect(readFileSync(h.manifestPath, "utf8")).toBe(before);
    } finally {
      h.cleanup();
    }
  });

  test("--fix on an absent services.json (fresh install) → 'nothing to fix', exit 0", async () => {
    const h = makeHarness();
    try {
      // No services.json at all — the truly-fresh case. --fix must NOT report a
      // corrupt-file error; it's the idempotent no-op path.
      const { code, lines } = await runFix(h, { isInteractive: () => false }, { yes: false });
      expect(code).toBe(0);
      expect(lines.join("\n").toLowerCase()).toContain("nothing to fix");
      expect(lines.join("\n").toLowerCase()).not.toContain("can't read");
    } finally {
      h.cleanup();
    }
  });

  test("--fix --yes rewrites the drifted port to canonical + preserves other fields", async () => {
    const h = makeHarness();
    try {
      // scribe drifted onto 1944; carries an optional displayName/tagline that
      // must survive the rewrite.
      writeManifestRows(h.manifestPath, [
        {
          name: "parachute-scribe",
          port: 1944,
          paths: ["/scribe"],
          health: "/scribe/health",
          version: "0.7.4",
          displayName: "Scribe",
          tagline: "Local audio transcription.",
          stripPrefix: true,
        },
      ]);
      const { code, lines } = await runFix(h, {}, { yes: true });
      expect(code).toBe(0);
      expect(lines.join("\n")).toContain("→ :1943");
      const rows = readRows(h.manifestPath);
      const scribe = rows.find((r) => r.name === "parachute-scribe");
      expect(scribe?.port).toBe(1943);
      // Optional + unknown fields preserved verbatim.
      expect(scribe?.displayName).toBe("Scribe");
      expect(scribe?.tagline).toBe("Local audio transcription.");
      expect(scribe?.stripPrefix).toBe(true);

      // Re-run → idempotent: now clean, exit 0, nothing to fix.
      const again = await runFix(h, {}, { yes: true });
      expect(again.code).toBe(0);
      expect(again.lines.join("\n").toLowerCase()).toContain("nothing to fix");
    } finally {
      h.cleanup();
    }
  });

  test("--fix in a TTY without --yes prompts; 'y' applies the rewrite", async () => {
    const h = makeHarness();
    try {
      writeManifestRows(h.manifestPath, [
        { name: "parachute-scribe", port: 1944, paths: ["/scribe"], health: "/h", version: "1" },
      ]);
      const { code } = await runFix(
        h,
        { isInteractive: () => true, readLine: async () => "y" },
        { yes: false },
      );
      expect(code).toBe(0);
      expect(readRows(h.manifestPath).find((r) => r.name === "parachute-scribe")?.port).toBe(1943);
    } finally {
      h.cleanup();
    }
  });

  test("--fix in a TTY answered 'n' → aborts, exit non-zero, file UNCHANGED", async () => {
    const h = makeHarness();
    try {
      writeManifestRows(h.manifestPath, [
        { name: "parachute-scribe", port: 1944, paths: ["/scribe"], health: "/h", version: "1" },
      ]);
      const before = readFileSync(h.manifestPath, "utf8");
      const { code, lines } = await runFix(
        h,
        { isInteractive: () => true, readLine: async () => "n" },
        { yes: false },
      );
      expect(code).not.toBe(0);
      expect(lines.join("\n").toLowerCase()).toContain("unchanged");
      expect(readFileSync(h.manifestPath, "utf8")).toBe(before);
    } finally {
      h.cleanup();
    }
  });

  test("--fix in a NON-TTY without --yes → bails, exit non-zero, file UNCHANGED", async () => {
    const h = makeHarness();
    try {
      writeManifestRows(h.manifestPath, [
        { name: "parachute-scribe", port: 1944, paths: ["/scribe"], health: "/h", version: "1" },
      ]);
      const before = readFileSync(h.manifestPath, "utf8");
      const { code, lines } = await runFix(h, { isInteractive: () => false }, { yes: false });
      expect(code).not.toBe(0);
      expect(lines.join("\n")).toContain("--yes");
      // The load-bearing guarantee: no write happened.
      expect(readFileSync(h.manifestPath, "utf8")).toBe(before);
    } finally {
      h.cleanup();
    }
  });

  test("--fix reports a duplicate-port collision but does not auto-resolve it", async () => {
    const h = makeHarness();
    try {
      // Two supported services collide on unassigned 1945; both are off canonical.
      writeManifestRows(h.manifestPath, [
        { name: "parachute-scribe", port: 1945, paths: ["/scribe"], health: "/h", version: "1" },
        { name: "parachute-surface", port: 1945, paths: ["/surface"], health: "/h", version: "1" },
      ]);
      const { code, lines } = await runFix(h, {}, { yes: true });
      const text = lines.join("\n");
      expect(text.toLowerCase()).toContain("shared by");
      expect(text).toContain("parachute-scribe + parachute-surface");
      expect(code).toBe(0);
      const rows = readRows(h.manifestPath);
      expect(rows.find((r) => r.name === "parachute-scribe")?.port).toBe(1943);
      expect(rows.find((r) => r.name === "parachute-surface")?.port).toBe(1946);
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor — loopback-hijack check (hub#737)", () => {
  test("no hub-instance.json → PASS (benign; the Hub check owns 'down') — #717", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // No instance file seeded, no seams overridden — defaults read the empty
      // sandbox and short-circuit before any real network/lsof.
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "loopback-hijack")?.status).toBe("pass");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("loopback nonce matches ours + single listener → PASS", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          readInstanceRecord: () => ({ instance: "n1", pid: 1, port: 1939, startedAt: "" }),
          probeLoopbackInstance: async () => ({ reachable: true, status: 200, instance: "n1" }),
          countHubListeners: () => 1,
        }),
      );
      const c = byName(checks, "loopback-hijack");
      expect(c?.status).toBe("pass");
      expect(c?.detail).toContain("instance nonce");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("loopback nonce MISMATCH → FAIL with lsof/orb remediation + incident ref", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          readInstanceRecord: () => ({ instance: "ours", pid: 1, port: 1939, startedAt: "" }),
          probeLoopbackInstance: async () => ({
            reachable: true,
            status: 200,
            instance: "rogue-hub",
          }),
          countHubListeners: () => 2,
        }),
      );
      const c = byName(checks, "loopback-hijack");
      expect(c?.status).toBe("fail");
      expect(c?.detail).toContain("rogue-hub");
      expect(c?.detail).toContain("2 listeners");
      expect(c?.detail).toContain("hub#737");
      expect(c?.fix).toContain("lsof -nP -iTCP:1939 -sTCP:LISTEN");
      expect(c?.fix).toContain("orb list");
      expect(code).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("foreign process answering with NO nonce → FAIL (the OrbStack container-hub shape)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(
        h,
        healthyDeps({
          readInstanceRecord: () => ({ instance: "ours", pid: 1, port: 1939, startedAt: "" }),
          probeLoopbackInstance: async () => ({ reachable: true, status: 200 }),
          countHubListeners: () => undefined, // lsof indeterminate — still FAILs on the nonce alone
        }),
      );
      const c = byName(checks, "loopback-hijack");
      expect(c?.status).toBe("fail");
      expect(c?.detail).toContain("foreign process");
    } finally {
      h.cleanup();
    }
  });

  test("nonce matches but a SECOND listener exists → WARN (latent shadow, not FAIL)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          readInstanceRecord: () => ({ instance: "n1", pid: 1, port: 1939, startedAt: "" }),
          probeLoopbackInstance: async () => ({ reachable: true, status: 200, instance: "n1" }),
          countHubListeners: () => 2,
        }),
      );
      const c = byName(checks, "loopback-hijack");
      expect(c?.status).toBe("warn");
      expect(c?.detail).toContain("2 listeners");
      // WARN never fails the exit code.
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("record present but loopback unreachable → PASS (defers to the Hub check)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(
        h,
        healthyDeps({
          readInstanceRecord: () => ({ instance: "n1", pid: 1, port: 1939, startedAt: "" }),
          probeLoopbackInstance: async () => ({ reachable: false }),
        }),
      );
      expect(byName(checks, "loopback-hijack")?.status).toBe("pass");
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor — Grants group (inventory + two advisories)", () => {
  /** A snapshot row with sane defaults; each test overrides what it drives. */
  function row(over: Partial<GrantsSnapshot["rows"][number]> = {}): GrantsSnapshot["rows"][number] {
    return {
      vault: "beta",
      userId: "u1",
      username: "alice",
      role: "member",
      hubAdmin: false,
      grantedByUserId: "owner",
      grantedByPubkey: "a".repeat(64),
      grantedVia: "mcp",
      createdAt: "2026-06-27T00:00:00.000Z",
      ...over,
    };
  }

  test("no hub.db → one benign PASS, and the fresh-install-green guard holds", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      // No readGrants override: the REAL reader runs against a configDir with
      // no hub.db at all — the truly-fresh case.
      const { code, checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "grants")?.status).toBe("pass");
      expect(checks.filter((c) => c.status !== "pass")).toEqual([]);
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("renders one row per assignment, with grantor and door", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [row(), row({ vault: "personal", username: "bob", userId: "u2" })],
          }),
        }),
      );
      const beta = byName(checks, "grant:beta:alice");
      expect(beta?.status).toBe("pass");
      expect(beta?.title).toBe("beta → alice");
      expect(beta?.detail).toContain("role=member");
      expect(beta?.detail).toContain(`granted_by_pubkey=${"a".repeat(64)}`);
      expect(beta?.detail).toContain("granted_via=mcp");
      expect(beta?.detail).toContain("created_at=2026-06-27T00:00:00.000Z");
      expect(byName(checks, "grant:personal:bob")?.status).toBe("pass");
      expect(byName(checks, "grants-least-privilege")?.status).toBe("pass");
      expect(byName(checks, "grants-attributed")?.status).toBe("pass");
      expectNoUnexpectedNonPass(checks, []);
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("a non-admin write assignment WARNs least-privilege (exit still 0)", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [row({ role: "write" }), row({ vault: "personal", username: "bob" })],
          }),
        }),
      );
      const lp = byName(checks, "grants-least-privilege");
      expect(lp?.status).toBe("warn");
      expect(lp?.detail).toContain("alice@beta");
      expect(lp?.detail).toContain("holds admin via write; consider role member");
      // Advisory only — a warning never fails the run.
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, ["grants-least-privilege"]);
    } finally {
      h.cleanup();
    }
  });

  test("a hub admin's write row does NOT trip least-privilege", async () => {
    // Hub admins are unrestricted by construction; the row adds nothing.
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [row({ role: "write", hubAdmin: true })],
          }),
        }),
      );
      expect(byName(checks, "grants-least-privilege")?.status).toBe("pass");
    } finally {
      h.cleanup();
    }
  });

  test("attribution: post-migration rows without a grantor WARN; pre-migration rows do not", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [
              // Older than the migration — the hub genuinely wasn't recording.
              row({
                username: "old",
                createdAt: "2026-01-01T00:00:00.000Z",
                grantedByUserId: null,
                grantedByPubkey: null,
                grantedVia: null,
              }),
              // Written after it with nothing recorded at all.
              row({
                username: "new",
                createdAt: "2026-06-27T00:00:00.000Z",
                grantedByUserId: null,
                grantedByPubkey: null,
                grantedVia: null,
              }),
            ],
          }),
        }),
      );
      const attributed = byName(checks, "grants-attributed");
      expect(attributed?.status).toBe("warn");
      expect(attributed?.detail).toContain("new@beta");
      expect(attributed?.detail).not.toContain("old@beta");
    } finally {
      h.cleanup();
    }
  });

  test("a keyless (Bearer/CLI/API) grant counts as attributed — no false positive", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [row({ grantedByPubkey: null, grantedVia: "cli" })],
          }),
        }),
      );
      expect(byName(checks, "grants-attributed")?.status).toBe("pass");
    } finally {
      h.cleanup();
    }
  });

  test("the REAL reader reads a real hub.db read-only and reports its rows", async () => {
    // Exercises the actual SQL + the readonly open, not just the seam.
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const db = openHubDb(hubDbPath(h.configDir));
      const owner = await createUser(db, "owner", "correct-horse-battery-staple", {
        passwordChanged: true,
      });
      const alice = await createUser(db, "alice", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
      });
      upsertUserVault(db, alice.id, "beta", "write", () => new Date(), {
        grantedByUserId: owner.id,
        grantedByPubkey: "b".repeat(64),
        grantedVia: "mcp",
      });
      db.close();

      const { code, checks } = await runDoctor(h, healthyDeps());
      const rendered = byName(checks, "grant:beta:alice");
      expect(rendered?.status).toBe("pass");
      expect(rendered?.detail).toContain("role=write");
      expect(rendered?.detail).toContain(`granted_by_pubkey=${"b".repeat(64)}`);
      expect(rendered?.detail).toContain("granted_via=mcp");
      // The owner is a hub admin with no user_vaults row — nothing rendered.
      expect(byName(checks, "grant:beta:owner")).toBeUndefined();
      // write on a non-admin trips the advisory; attribution is complete.
      expect(byName(checks, "grants-least-privilege")?.status).toBe("warn");
      expect(byName(checks, "grants-attributed")?.status).toBe("pass");
      expect(code).toBe(0);
    } finally {
      h.cleanup();
    }
  });

  test("one line per sync channel binding, with the rows that binding owns", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [],
            channels: [
              {
                relayHost: "buzz.techne.coop",
                channelId: "3ff68a58",
                vault: "parachute",
                members: 4,
                syncedAt: "2026-09-03T12:00:00.000Z",
                lastError: null,
                lastAttemptAt: "2026-09-03T12:00:00.000Z",
              },
            ],
          }),
        }),
      );
      const line = byName(checks, "channel-sync:buzz.techne.coop:3ff68a58");
      expect(line?.status).toBe("pass");
      expect(line?.title).toBe("3ff68a58 @ buzz.techne.coop");
      expect(line?.detail).toContain("vault=parachute");
      expect(line?.detail).toContain("members=4");
      expect(line?.detail).toContain("synced_at=2026-09-03T12:00:00.000Z");
      // A hub with bindings but no grants still shows them.
      expect(byName(checks, "grants")?.status).toBe("pass");
      expectNoUnexpectedNonPass(checks, []);
    } finally {
      h.cleanup();
    }
  });

  test("a frozen binding WARNs with its reason — the freeze is otherwise invisible", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({
          readGrants: () => ({
            attributionSince: "2026-06-01T00:00:00.000Z",
            rows: [],
            channels: [
              {
                relayHost: "buzz.techne.coop",
                channelId: "3ff68a58",
                vault: "parachute",
                members: 4,
                syncedAt: "2026-09-01T00:00:00.000Z",
                lastError: "relay_unreachable",
                lastAttemptAt: "2026-09-03T12:00:00.000Z",
              },
            ],
          }),
        }),
      );
      const line = byName(checks, "channel-sync:buzz.techne.coop:3ff68a58");
      expect(line?.status).toBe("warn");
      expect(line?.detail).toContain("last_error=relay_unreachable");
      expect(line?.detail).toContain("frozen at the last good roster");
      // Still advisory — doctor never fails a run over a relay outage.
      expect(code).toBe(0);
      expectNoUnexpectedNonPass(checks, ["channel-sync:buzz.techne.coop:3ff68a58"]);
    } finally {
      h.cleanup();
    }
  });

  test("the REAL reader counts only the rows a binding owns", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      const db = openHubDb(hubDbPath(h.configDir));
      await createUser(db, "owner", "correct-horse-battery-staple", { passwordChanged: true });
      const synced = await createUser(db, "synced", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
      });
      const byHand = await createUser(db, "byhand", "correct-horse-battery-staple", {
        allowMulti: true,
        passwordChanged: true,
      });
      upsertChannelVault(db, {
        relayHost: "buzz.techne.coop",
        channelId: "3ff68a58",
        vault: "beta",
      });
      const via = channelGrantVia("buzz.techne.coop", "3ff68a58");
      upsertUserVault(db, synced.id, "beta", "member", () => new Date(), { grantedVia: via });
      // Same vault, granted by a human — counted in `grants`, NOT in the
      // binding's member count.
      upsertUserVault(db, byHand.id, "beta", "member", () => new Date(), { grantedVia: "cli" });
      db.close();

      const { checks } = await runDoctor(h, healthyDeps());
      const line = byName(checks, "channel-sync:buzz.techne.coop:3ff68a58");
      expect(line?.detail).toContain("members=1");
      expect(line?.detail).toContain("synced_at=never");
      expect(byName(checks, "grant:beta:synced")?.status).toBe("pass");
      expect(byName(checks, "grant:beta:byhand")?.status).toBe("pass");
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor --fix — data housekeeping gate (stale history hints, unused OAuth clients)", () => {
  const stale = { vault: "v1", checked: 3, drifted: 2 };
  const oldClient = { clientId: "c-old", clientName: "Made-up client", registeredAt: "2026-01-01T00:00:00.000Z", status: "approved" as const, ageDays: 90 };
  function dataDeps() {
    const calls: string[] = [];
    return {
      calls,
      data: {
        listVaults: () => ["v1"],
        historyDrift: () => ({ checked: stale.checked, drifted: stale.drifted }),
        rebuildHistory: (_: string, v: string) => (calls.push(`rebuild ${v}`), true),
        findReapable: () => [oldClient],
        reapClients: (_: string, ids: string[]) => (calls.push(`reap ${ids.join(",")}`), ids),
      },
    };
  }

  test("a terminal: 'n' at the prompt changes nothing, 'y' runs both fixers", async () => {
    const h = makeHarness();
    try {
      const d = dataDeps();
      const no = await runFix(h, { isInteractive: () => true, readLine: async () => "n", data: d.data });
      expect(no.code).toBe(1);
      expect(d.calls).toEqual([]);
      const yes = await runFix(h, { isInteractive: () => true, readLine: async () => "y", data: d.data });
      expect(yes.code).toBe(0);
      expect(d.calls).toEqual(["rebuild v1", "reap c-old"]);
    } finally {
      h.cleanup();
    }
  });

  test("a client that stopped being unused while the prompt waited is kept, and each reaped client is logged", async () => {
    const { openHubDb, hubDbPath } = await import("../hub-db.ts");
    const { registerClient } = await import("../clients.ts");
    const h = makeHarness();
    try {
      const db = openHubDb(hubDbPath(h.configDir));
      const old = new Date(Date.now() - 60 * 86_400_000);
      const gone = registerClient(db, { clientName: "Made-up gone", redirectUris: ["http://127.0.0.1:9/cb"], now: () => old });
      const busy = registerClient(db, { clientName: "Made-up busy", redirectUris: ["http://127.0.0.1:9/cb"], now: () => old });
      const listed = [gone, busy].map((c) => ({ clientId: c.client.clientId, clientName: c.client.clientName ?? null, registeredAt: old.toISOString(), status: "approved" as const, ageDays: 60 }));
      // The list was made; then the user finished connecting "busy" (here: it is registered again, so it is new).
      db.prepare("UPDATE clients SET registered_at = ? WHERE client_id = ?").run(new Date().toISOString(), busy.client.clientId);
      db.close();
      const { lines, code } = await runFix(h, { data: { listVaults: () => [], findReapable: () => listed } }, { yes: true });
      expect(code).toBe(0);
      const out = lines.join("\n");
      expect(out).toContain(`client reaped: client_id=${gone.client.clientId} client_name=Made-up gone age_days=60`);
      expect(out).toContain(`client kept: client_id=${busy.client.clientId}`);
      const after = openHubDb(hubDbPath(h.configDir));
      expect((after.query("SELECT client_name FROM clients").all() as { client_name: string }[]).map((r) => r.client_name)).toEqual(["Made-up busy"]);
      after.close();
    } finally {
      h.cleanup();
    }
  });

  test("a vault that can't be asked, and a hub.db that can't be read, are findings, not silence", async () => {
    const h = makeHarness();
    try {
      const lines: string[] = [];
      await doctor({
        configDir: h.configDir,
        manifestPath: h.manifestPath,
        print: (l) => lines.push(l),
        json: true,
        deps: healthyDeps({ data: { listVaults: () => ["v1"], historyDrift: () => null, findReapable: () => null } }),
      });
      const checks = JSON.parse(lines.join("\n")).checks as { name: string; status: string; detail: string }[];
      expect(checks.find((c) => c.name === "history-state:v1")).toMatchObject({ status: "warn" });
      expect(checks.find((c) => c.name === "history-state:v1")?.detail).toContain("could not check");
      expect(checks.find((c) => c.name === "oauth-clients")).toMatchObject({ status: "warn" });
    } finally {
      h.cleanup();
    }
  });

  test("a failed rebuild makes --fix exit 1 and says which vault", async () => {
    const h = makeHarness();
    try {
      const d = dataDeps();
      const { code, lines } = await runFix(h, { data: { ...d.data, rebuildHistory: () => false } }, { yes: true });
      expect(code).toBe(1);
      expect(lines.join("\n")).toContain('Could not rebuild the compaction hints of vault "v1"');
    } finally {
      h.cleanup();
    }
  });
});

describe("doctor — each database checked by itself (T-700 P1-4)", () => {
  // What core tells the hub of a home whose vaults keep their own attachments.
  beforeEach(() => setRestoreWaysProbe((lost) => ({
      wholeHome: "parachute restore <snapshot>",
      vaults: new Map(lost.map((v) => [v, { as: `${v}-recovered`, after: "Made-up steps after it" }])),
    })));
  afterEach(() => {
    setRestoreWaysProbe(null);
    setBackupHealthProbe(null);
  });

  test("a damaged hub.db and a vault whose vault.db is gone are named by path, with the restore that brings each back", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      writeFileSync(hubDbPath(h.configDir), "this is not a database, just made-up bytes ".repeat(200));
      const data = join(h.configDir, "vault", "data");
      mkdirSync(join(data, "lost"), { recursive: true });
      writeFileSync(join(data, "lost", "vault.yaml"), "name: lost\n");
      const { code, checks } = await runDoctor(
        h,
        healthyDeps({ probeHubHealth: async () => false, queryHubUnitState: () => ({ state: "inactive" }) }),
      );
      const hubDb = byName(checks, "database:hub");
      expect(hubDb?.status).toBe("fail");
      expect(hubDb?.detail).toContain(`${hubDbPath(h.configDir)} is damaged`);
      // With a vault lost too, it asks first (no --yes): what is said of the vault comes before it.
      expect(hubDb?.fix).toBe("parachute stop && parachute restore <snapshot>");
      expect(hubDb?.detail).toContain("Vaults are lost too");
      const lost = byName(checks, "database:vault:lost");
      expect(lost?.status).toBe("fail");
      expect(lost?.detail).toContain(`${join(data, "lost", "vault.db")} is missing`);
      expect(lost?.fix).toBe("parachute restore <snapshot> --vault lost --as lost-recovered");
      expect(lost?.detail).toContain("Made-up steps after it"); // core's words (its own tests hold them)
      expect(lost?.detail).toContain(`First copy its folder aside, since a backup doesn't copy the attachments`);
      expect(lost?.detail).toContain(`\`cp -a ${join(data, "lost")} `);
      // Not "the hub is not running" alone, and not "an older hub database": the damaged file is the cause given.
      const hub = byName(checks, "hub-reachable");
      expect(hub?.detail).toContain("is damaged");
      expect(hub?.fix).toContain("parachute restore");
      expect(JSON.stringify(checks)).not.toContain("older hub database");
      expect(code).toBe(1);
    } finally {
      h.cleanup();
    }
  });

  test("a damaged hub.db alone: the whole home's restore, with no question asked", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      writeFileSync(hubDbPath(h.configDir), "this is not a database, just made-up bytes ".repeat(200));
      const { checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "database:hub")?.fix).toBe("parachute stop && parachute restore <snapshot> --yes");
    } finally {
      h.cleanup();
    }
  });

  test("a whole hub.db and vault.db pass", async () => {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      seedOperatorToken(h.configDir);
      openHubDb(hubDbPath(h.configDir)).close();
      mkdirSync(join(h.configDir, "vault", "data", "fine"), { recursive: true });
      writeFileSync(join(h.configDir, "vault", "data", "fine", "vault.yaml"), "name: fine\n");
      const { Database } = await import("bun:sqlite");
      const db = new Database(join(h.configDir, "vault", "data", "fine", "vault.db"));
      db.exec("CREATE TABLE notes (id TEXT PRIMARY KEY)");
      db.close();
      const { checks } = await runDoctor(h, healthyDeps());
      expect(byName(checks, "database:hub")?.status).toBe("pass");
      expect(byName(checks, "database:vault:fine")?.status).toBe("pass");
    } finally {
      h.cleanup();
    }
  });

  /** Doctor's checks on a home with a damaged hub.db and two vaults whose vault.db is gone. */
  async function lostTwo() {
    const h = makeHarness();
    try {
      seedCurrentManifest(h.manifestPath);
      writeFileSync(hubDbPath(h.configDir), "this is not a database, just made-up bytes ".repeat(200));
      for (const v of ["lost", "gone"]) {
        mkdirSync(join(h.configDir, "vault", "data", v), { recursive: true });
        writeFileSync(join(h.configDir, "vault", "data", v, "vault.yaml"), `name: ${v}\n`);
      }
      setBackupHealthProbe(() => ({ status: "degraded", detail: "made up", schedule: "03:00", dir: "/made-up", vaults_missing: ["gone", "lost"] }));
      return (await runDoctor(h, healthyDeps())).checks;
    } finally {
      h.cleanup();
    }
  }

  test("where core refuses one vault's restore, every fix is the whole home's, said once", async () => {
    // Core is asked once, of all that is lost (hub.db too), so it can answer with one restore.
    const asked: [string[], boolean][] = [];
    setRestoreWaysProbe((lost, hubLost) => {
      asked.push([lost, hubLost]);
      return { wholeHome: "ASSETS_DIR=/made-up/shared parachute restore <snapshot>", vaults: new Map(lost.map((v) => [v, { instead: "vaults here share one folder" }])) };
    });
    const checks = await lostTwo();
    const fix = "parachute stop && ASSETS_DIR=/made-up/shared parachute restore <snapshot>";
    expect(asked).toEqual([[["gone", "lost"], true]]);
    for (const name of ["database:hub", "database:vault:lost", "database:vault:gone", "backup"]) expect(byName(checks, name)?.fix, name).toBe(fix);
    expect(byName(checks, "database:vault:lost")?.detail).toContain("vaults here share one folder");
    expect(JSON.stringify(checks)).not.toContain("-recovered");
  });

  test("with no core to ask, a lost vault's fix says both ways, and why", async () => {
    setRestoreWaysProbe(null);
    const checks = await lostTwo();
    // The command is the one never refused; the words give both ways, and why, with no name made up for the copy.
    for (const name of ["database:vault:lost", "backup"]) expect(byName(checks, name)?.fix, name).toBe("parachute stop && parachute restore <snapshot>");
    const said = byName(checks, "database:vault:lost")?.detail;
    expect(said).toContain("`parachute restore <snapshot> --vault lost --as <new-name>`");
    expect(said).toContain("share one folder of attachments (ASSETS_DIR): that is refused");
    expect(said).toContain("`ASSETS_DIR=<its full path> parachute restore <snapshot>`");
  });
});
