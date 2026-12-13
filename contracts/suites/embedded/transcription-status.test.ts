// embedded/transcription-status (T-701 P1-8): `parachute vault transcription status` says what the running box says.
//
// In the pre-beta box simulation a box had latched `engine_broken` and refused every memo, while `transcription
// status` read only the files on disk and printed "ready". Black box: the candidate's own bin, a served box on random
// ports (the sandbox has no transcription engine, so the box's engine is `unavailable`), HTTP and the CLI.
//   - the box's /health carries the live engine state;
//   - `transcription status` finds the running box from run/ready.json and reports its state, naming it;
//   - with the box stopped it falls back to the files on disk, and says nothing about a live server.
// T-700: and why it can't, in `transcription.state`: `off` when the owner turned it off (TRANSCRIPTION_ENGINE=off),
// `unavailable` when an engine is meant to run but isn't there, `ready` when it is.
// T-701 C5: the vault's info says whether the box takes a long recording whole (`transcription.long_audio`), so a
// client knows it need not slice: absent while transcription is off or unavailable, true with an `http` engine
// configured (the engine's URL is a closed local port; nothing is transcribed, so nothing calls it).
import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { cli, newHome, safeFetch } from "../candidate-lib.ts";
import { embeddedHome, mint, must, ports, tail } from "./_lib.ts";

async function vaultInfo(home: string, origin: string, vault: string, env?: Record<string, string>): Promise<any> {
  const { token } = await mint(home, `vault:${vault}:read`, [], env);
  const r = await safeFetch(`${origin}/vault/${vault}/api/vault`, { headers: { authorization: `Bearer ${token}` } });
  const text = await r.text();
  must(r.status === 200, `GET /api/vault answered ${r.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

describe("embedded/transcription-status", () => {
  test("transcription status reports the running box's live engine state, and the files on disk once it stops", async () => {
    const home = newHome("txstatus");
    const e = await embeddedHome(home);
    try {
      const health = await (await safeFetch(`${e.vault}/health`)).json();
      const tx = health?.transcription;
      expect(tx?.status, JSON.stringify(health)).toBe("unavailable");
      expect(tx?.ready, JSON.stringify(tx)).toBe(false);
      expect(tx?.error_code, JSON.stringify(tx)).toBe("missing_provider");

      const r = await cli(home, ["vault", "transcription", "status"]);
      must(r.code === 0, `transcription status exited ${r.code}: ${tail(r.stderr || r.stdout)}`);
      expect(r.stdout, r.stdout).toContain(`[live server: ${e.vault}]`);
      expect(r.stdout, r.stdout).toContain("Transcription: NOT running");
      expect(r.stdout, r.stdout).not.toContain("Transcription: ready");
    } finally {
      await e.stop();
    }

    const after = await cli(home, ["vault", "transcription", "status"]);
    must(after.code === 0, `transcription status (stopped) exited ${after.code}: ${tail(after.stderr || after.stdout)}`);
    expect(after.stdout, after.stdout).toContain("Transcription:");
    expect(after.stdout, after.stdout).not.toContain("live server:");
  }, 120_000);

  test("the vault's info says long_audio only when an engine that takes long recordings is ready", async () => {
    const home = newHome("txlong-off");
    const vault = `tl${randomBytes(3).toString("hex")}`;
    const e = await embeddedHome(home, { vault });
    try {
      const info = await vaultInfo(home, e.vault, vault);
      expect(info?.transcription, JSON.stringify(info?.transcription)).toEqual({ enabled: false, state: "unavailable" });
    } finally {
      await e.stop();
    }

    // Turned off by its owner: "off", not "unavailable", so an app says Off rather than "can't transcribe right now".
    const offEnv = { TRANSCRIPTION_ENGINE: "off" };
    const homeOff = newHome("txlong-engine-off");
    const vaultOff = `to${randomBytes(3).toString("hex")}`;
    const eOff = await embeddedHome(homeOff, { vault: vaultOff, env: offEnv });
    try {
      const info = await vaultInfo(homeOff, eOff.vault, vaultOff, offEnv);
      expect(info?.transcription, JSON.stringify(info?.transcription)).toEqual({ enabled: false, state: "off" });
    } finally {
      await eOff.stop();
    }

    const [closed] = await ports(1);
    const env = { TRANSCRIPTION_ENGINE: "http", TRANSCRIPTION_URL: `http://127.0.0.1:${closed}` };
    const home2 = newHome("txlong-http");
    const vault2 = `th${randomBytes(3).toString("hex")}`;
    const e2 = await embeddedHome(home2, { vault: vault2, env });
    try {
      const info = await vaultInfo(home2, e2.vault, vault2, env);
      expect(info?.transcription, JSON.stringify(info?.transcription)).toEqual({
        enabled: true,
        state: "ready",
        provider: "http",
        long_audio: true,
        diarize: true,
      });
    } finally {
      await e2.stop();
    }
  }, 120_000);
});
