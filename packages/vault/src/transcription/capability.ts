/**
 * Transcription capability flag.
 *
 * The vault landing (`GET /vault/<name>/api/vault`) surfaces a `transcription`
 * capability so a surface (Notes) can gate its microphone affordance on
 * whether transcription is actually possible — distinct from the
 * `auto_transcribe.enabled` policy toggle (which defaults on even when no
 * engine is reachable). `enabled` is true only when an engine is configured
 * AND its `available()` probe passes.
 *
 * `minutes_remaining` is deliberately omitted: it's a cloud/plan concern, and
 * self-host is unmetered.
 */

import type { TranscriptionProvider } from "../../core/src/transcription/provider.ts";
import { TranscriptionError } from "../../core/src/transcription/provider.ts";
import { HttpTranscriptionProvider } from "./providers/http.ts";
import { WhisperCppProvider } from "./providers/whisper-cpp.ts";
import { getCachedTranscriptionUrl } from "../scribe-discovery.ts";
import { resolveTranscriptionToken } from "../scribe-env.ts";
import { getTranscriptionReadiness } from "../transcription-registry.ts";
import { findModel } from "./models.ts";
import { managedModelDir, resolveCliBinary, resolveFfmpeg } from "./resolve-binary.ts";
import { join } from "path";
import {
  engineSupportsDiarize,
  engineSupportsLongAudio,
  resolveExplicitTranscriptionModel,
  resolveTranscriptionEngine,
  resolveTranscriptionHttpExtensions,
  resolveTranscriptionModelId,
} from "./select.ts";

export interface TranscriptionCapability {
  /** True when an engine is configured AND available. Surfaces gate the mic on this. */
  enabled: boolean;
  /**
   * Why, in one word: `ready` (enabled), `off` (the owner turned it off: `TRANSCRIPTION_ENGINE=off`), or
   * `unavailable` (an engine is meant to run but is missing, broken or unreachable). Lets a surface say "Off" rather
   * than "can't transcribe right now". Same words as `embeddings.state` where they overlap.
   */
  state: TranscriptionState;
  /** The active engine's name (e.g. "local", "http"). Omitted when disabled. */
  provider?: string;
  /**
   * True when the active engine supports long recordings without client
   * slicing (local server-side windowing or HTTP with scaled timeouts).
   * Omitted when disabled (matching `provider`; the disabled shape is
   * `{ enabled, state }`, pinned by `contracts/suites/door/golden/box-0.9.1.jsonl`).
   */
  long_audio?: boolean;
  /**
   * True when the active engine supports speaker diarization inline (`http`
   * with `http_extensions: true`), false otherwise. Omitted when disabled
   * (keeping the disabled `{ enabled, state }` shape pinned by `box-0.9.1.jsonl`).
   */
  diarize?: boolean;
}

export type TranscriptionState = "ready" | "off" | "unavailable";

const OFF_PROVIDER: TranscriptionProvider = {
  name: "off",
  supportsDiarize: false,
  async available() {
    return { ok: false, code: "missing_provider", reason: "transcription is disabled (engine=off)" };
  },
  async transcribe() {
    throw new TranscriptionError("transcription is disabled (engine=off)", {
      code: "missing_provider",
      retriable: false,
    });
  },
};

/**
 * Build the default provider from live per-process config, honoring
 * `TRANSCRIPTION_ENGINE` (and legacy `TRANSCRIPTION_PROVIDER`):
 *
 *   - `local` (legacy `whisper-cpp`) → local whisper.cpp CLIs (`parakeet-cli` /
 *     `whisper-cli`). Default on a box with no configured HTTP endpoint.
 *   - `http` (legacy `scribe-http`) → OpenAI-compatible HTTP endpoint
 *     (`TRANSCRIPTION_URL` / legacy `SCRIBE_URL` / `services.json`, bearer from
 *     `TRANSCRIPTION_TOKEN` / legacy `SCRIBE_AUTH_TOKEN`).
 *   - `off` → transcription explicitly disabled.
 */
export function defaultTranscriptionProvider(): TranscriptionProvider {
  const engine = resolveTranscriptionEngine();
  if (engine === "off") {
    return OFF_PROVIDER;
  }
  if (engine === "local") {
    const model = findModel(resolveTranscriptionModelId());
    return new WhisperCppProvider({
      binPath: model ? resolveCliBinary(model.engine) : undefined,
      engine: model?.engine ?? "whisper",
      modelId: model?.id,
      modelPath: model ? join(managedModelDir(), model.filename) : undefined,
      ffmpegPath: resolveFfmpeg(),
    });
  }
  return new HttpTranscriptionProvider({
    url: getCachedTranscriptionUrl(),
    token: resolveTranscriptionToken(),
    model: resolveExplicitTranscriptionModel(),
    httpExtensions: resolveTranscriptionHttpExtensions(),
  });
}

/**
 * Resolve the transcription capability for the vault landing. `enabled` is the
 * engine's `available()` result; `provider` is its name when enabled. A
 * "no engine configured" deployment resolves cleanly to
 * `{ enabled: false, state: "unavailable" }` (no throw); an engine turned off
 * on purpose (`off`) to `{ enabled: false, state: "off" }`.
 */
export async function resolveTranscriptionCapability(
  provider?: TranscriptionProvider,
): Promise<TranscriptionCapability> {
  // When using the process's live default provider (no test injection), honor
  // the header-check / boot-probe state: never advertise `{ enabled: true }`
  // for an `engine_broken` engine. While `starting`, uploads queue and wait
  // for the probe, so the capability says yes, matching the upload routes.
  // Turned off on purpose: said first, from the setting alone (cheap; nothing is probed).
  if (provider ? provider.name === OFF_PROVIDER.name : resolveTranscriptionEngine() === "off") return { enabled: false, state: "off" };
  if (!provider) {
    const runtime = getTranscriptionReadiness();
    if (runtime?.status === "engine_broken") {
      return { enabled: false, state: "unavailable" };
    }
  }
  const active = provider ?? defaultTranscriptionProvider();
  const avail = await active.available();
  if (!avail.ok) return { enabled: false, state: "unavailable" };
  const diarize =
    typeof active.supportsDiarize === "boolean"
      ? active.supportsDiarize
      : engineSupportsDiarize(active.name);
  return {
    enabled: true,
    state: "ready",
    provider: active.name,
    long_audio: engineSupportsLongAudio(active.name),
    diarize,
  };
}
