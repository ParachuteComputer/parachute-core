import { describe, test, expect } from "bun:test";
import {
  defaultSpawnRunner,
  runInTranscriptionScope,
  cancelTranscriptionScope,
} from "./spawn.ts";

describe("transcription cancellation scope", () => {
  // The worker's stop() cancels its scope, so a local provider's subprocess doesn't run on to its timeout, or start
  // late, after the vault stopped inside a longer-lived process (`parachute-core serve`).
  test("cancelling a scope ends a subprocess started in it", async () => {
    const scope = { cancelled: false };
    const t0 = Date.now();
    const running = runInTranscriptionScope(scope, () => defaultSpawnRunner(["sleep", "30"], { timeoutMs: 60_000 }));
    await Bun.sleep(100);
    cancelTranscriptionScope(scope);
    const result = await running;
    expect(result.exitCode).not.toBe(0);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  test("a provider still preparing when its scope is cancelled starts no subprocess afterwards", async () => {
    const scope = { cancelled: false };
    let release!: () => void;
    const preparing = new Promise<void>((r) => (release = r));
    const t0 = Date.now();
    const call = runInTranscriptionScope(scope, async () => {
      await preparing; // e.g. writing the audio to a temp file before ffmpeg
      return defaultSpawnRunner(["sleep", "30"], { timeoutMs: 60_000 });
    });
    cancelTranscriptionScope(scope);
    release();
    const result = await call;
    expect(result.exitCode).toBe(125);
    expect(Date.now() - t0).toBeLessThan(5_000);
  });

  test("another scope is left alone", async () => {
    const mine = { cancelled: false };
    const theirs = { cancelled: false };
    const running = runInTranscriptionScope(theirs, () => defaultSpawnRunner(["sh", "-c", "sleep 0.3; echo done"]));
    await Bun.sleep(50);
    cancelTranscriptionScope(mine);
    const result = await running;
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe("done");
  });
});
