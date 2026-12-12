/**
 * Process-singleton holder for the active TranscriptionWorker (vault#353) and
 * its live startup/probe readiness state (T-701 Slice C1).
 *
 * The server registers its selected local or remote worker at boot after
 * wiring the attachment hook. Retry endpoints use the worker to kick jobs;
 * upload routes, status snapshots, and capability probes read the runtime
 * readiness state so `starting` (boot probe in flight) and `engine_broken`
 * (wrong-arch binary or failed boot probe) are surfaced honestly.
 */

import type { TranscriptionWorker } from "./transcription-worker.ts";

export type RuntimeTranscriptionReadiness =
  | { status: "ready"; provider: string }
  | { status: "starting"; provider: string; reason: string }
  | {
      status: "engine_broken";
      provider: string;
      reason: string;
      fixCommand: string;
      /** `engineFingerprint()` of the binary + model this process loaded (see transcription-routes.ts). */
      fingerprint?: string;
    };

export type ReadinessSource =
  | RuntimeTranscriptionReadiness
  | (() => RuntimeTranscriptionReadiness | null)
  | null;

let activeWorker: TranscriptionWorker | null = null;
let activeProvider: string | null = null;
let activeReadiness: ReadinessSource = null;

export function setTranscriptionWorker(
  worker: TranscriptionWorker | null,
  provider: string | null = null,
  readiness?: ReadinessSource,
): void {
  activeWorker = worker;
  activeProvider = worker ? provider : null;
  activeReadiness = worker ? (readiness ?? null) : null;
}

/**
 * Record an explicit runtime readiness state (for example `engine_broken` when
 * a wrong-arch binary prevented starting a worker at boot). Pass `null` to clear.
 */
export function setTranscriptionReadiness(readiness: ReadinessSource): void {
  activeReadiness = readiness;
}

/** Live runtime readiness of the process's transcription engine, or `null` when unset. */
export function getTranscriptionReadiness(): RuntimeTranscriptionReadiness | null {
  return typeof activeReadiness === "function" ? activeReadiness() : activeReadiness;
}

/** Provider bound at worker startup, not a newly edited environment value. */
export function getTranscriptionWorkerProvider(): string | null { return activeProvider; }

export function getTranscriptionWorker(): TranscriptionWorker | null {
  return activeWorker;
}
