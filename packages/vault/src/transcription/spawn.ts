/**
 * Shared subprocess runner and cancellation scope for local transcription.
 *
 * All local transcription providers and install verifiers spawn through
 * `defaultSpawnRunner` (or an injected `SpawnRunner` in tests). The
 * transcription worker wraps each call in `runInTranscriptionScope` so
 * `worker.stop()` can kill in-flight subprocesses and prevent late spawns
 * when a vault shuts down inside a longer-lived `parachute-core serve` process.
 */

import { AsyncLocalStorage } from "node:async_hooks";

/** Result of running a subprocess: exit code + captured streams (as text). */
export interface SubprocessResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/**
 * Injection seam for subprocess calls. Production uses `defaultSpawnRunner`
 * (`Bun.spawn`); tests pass a mock so no real binary runs. A launch failure
 * (binary not found) resolves to `exitCode: 127` rather than throwing, so
 * callers map it to a friendly terminal error.
 */
export type SpawnRunner = (
  cmd: string[],
  opts?: { timeoutMs?: number },
) => Promise<SubprocessResult>;

/**
 * Cancellation scope for transcription work. The worker runs each provider
 * call inside its own scope (`runInTranscriptionScope`); every await inside
 * keeps it, down to the spawn below. When the worker stops, it cancels the
 * scope: subprocesses started in it are killed, and the runner starts no new
 * one in it (e.g. a provider still preparing audio when stop arrived).
 */
export interface TranscriptionScope {
  cancelled: boolean;
}

const scopes = new AsyncLocalStorage<TranscriptionScope>();

/** Every transcription subprocess running now, and the scope it was started in. */
const running = new Map<ReturnType<typeof Bun.spawn>, TranscriptionScope | undefined>();

export function runInTranscriptionScope<T>(scope: TranscriptionScope, fn: () => Promise<T>): Promise<T> {
  return scopes.run(scope, fn);
}

/** Cancel `scope`: kill the subprocesses started in it; the runner starts no more in it. */
export function cancelTranscriptionScope(scope: TranscriptionScope): void {
  scope.cancelled = true;
  for (const [proc, s] of running) if (s === scope) proc.kill();
}

/** Production spawn runner over `Bun.spawn`. */
export const defaultSpawnRunner: SpawnRunner = async (cmd, opts) => {
  const scope = scopes.getStore();
  if (scope?.cancelled) return { exitCode: 125, stdout: "", stderr: "transcription stopped" };
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    running.set(proc, scope);
  } catch (err) {
    // ENOENT etc. — the binary couldn't be launched at all.
    return { exitCode: 127, stdout: "", stderr: err instanceof Error ? err.message : String(err) };
  }
  let timedOut = false;
  const timer = opts?.timeoutMs
    ? setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, opts.timeoutMs)
    : null;
  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return { exitCode: 124, stdout, stderr: `${stderr}\n[transcription subprocess timed out]` };
    }
    return { exitCode, stdout, stderr };
  } finally {
    if (timer) clearTimeout(timer);
    running.delete(proc);
  }
};
