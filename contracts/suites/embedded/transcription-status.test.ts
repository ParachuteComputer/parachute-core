// embedded/transcription-status (T-701 P1-8): `parachute vault transcription status` says what the running box says.
//
// In the pre-beta box simulation a box had latched `engine_broken` and refused every memo, while `transcription
// status` read only the files on disk and printed "ready". Black box: the candidate's own bin, a served box on random
// ports (the sandbox has no transcription engine, so the box's engine is `unavailable`), HTTP and the CLI.
//   - the box's /health carries the live engine state;
//   - `transcription status` finds the running box from run/ready.json and reports its state, naming it;
//   - with the box stopped it falls back to the files on disk, and says nothing about a live server.
import { describe, expect, test } from "bun:test";
import { cli, newHome, safeFetch } from "../candidate-lib.ts";
import { embeddedHome, must, tail } from "./_lib.ts";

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
});
