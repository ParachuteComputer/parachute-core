/**
 * The transcription setup snapshot.
 *
 * The behaviour worth pinning is that "configured" and "working" are DIFFERENT
 * — a box can have the right env vars and still transcribe nothing, which is
 * how audio silently went nowhere for weeks (vault#643). So every test here is
 * about the snapshot telling the truth about which piece is missing, rather
 * than collapsing to a single boolean an operator can't act on.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  buildTranscriptionSnapshot,
  handleTranscriptionGet,
  handleTranscriptionPut,
} from "./transcription-routes.ts";

const ORIG = { ...process.env };
let home: string;
/** Fake filesystem: only paths explicitly installed by a test exist. */
let present: Set<string>;
/** Resolution driven entirely by `present`, never by the real machine. */
function deps(active = false) {
  return {
    active,
    existsImpl: (p: string) => present.has(p),
    resolveBinaryImpl: (engine: "parakeet" | "whisper") => {
      const name = engine === "whisper" ? "whisper-cli" : "parakeet-cli";
      const p = join(home, "transcription", "bin", name);
      return present.has(p) ? p : undefined;
    },
    resolveFfmpegImpl: () => {
      const p = join(home, "ff", "ffmpeg");
      return present.has(p) ? p : undefined;
    },
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "tr-routes-"));
  present = new Set();
  process.env.PARACHUTE_HOME = home;
  // Isolate from the developer's real machine: an empty PATH plus no override
  // means nothing resolves unless a test puts it there.
  process.env.PATH = "";
  delete process.env.WHISPER_CPP_BIN_DIR;
  delete process.env.TRANSCRIPTION_ENGINE;
  delete process.env.TRANSCRIPTION_PROVIDER;
  delete process.env.TRANSCRIPTION_URL;
  delete process.env.SCRIBE_URL;
  delete process.env.TRANSCRIPTION_MODEL;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  for (const k of [
    "PARACHUTE_HOME",
    "PATH",
    "WHISPER_CPP_BIN_DIR",
    "TRANSCRIPTION_ENGINE",
    "TRANSCRIPTION_PROVIDER",
    "TRANSCRIPTION_MODEL",
    "TRANSCRIPTION_URL",
    "SCRIBE_URL",
  ]) {
    if (ORIG[k] === undefined) delete process.env[k];
    else process.env[k] = ORIG[k];
  }
});

/** Put a fake binary on the resolution ladder. */
function installBinary(name: string) {
  present.add(join(home, "transcription", "bin", name));
}
/** Put a model file where the resolver looks. */
function installModel(filename: string) {
  present.add(join(home, "transcription", "models", filename));
}
/** ffmpeg, via the explicit bin-dir override. */
function installFfmpeg() {
  present.add(join(home, "ff", "ffmpeg"));
}

describe("snapshot — the default engine on a fresh box", () => {
  test("nothing configured → local, and it reports what's missing", () => {
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.provider).toBe("local");
    expect(s.ready).toBe(false);
    expect(s.reason).toMatch(/parakeet-cli|model file|ffmpeg/);
    expect(s.fix_command).toBe("parachute-vault transcription install");
  });

  test("a box with a legacy SCRIBE_URL still resolves to http", () => {
    process.env.SCRIBE_URL = "http://127.0.0.1:1943";
    const s = buildTranscriptionSnapshot(deps(true));
    expect(s.provider).toBe("http");
    expect(s.ready).toBe(true);
  });

  test("an explicitly-pinned http (or legacy scribe-http) with nothing behind it still says why", () => {
    process.env.TRANSCRIPTION_PROVIDER = "scribe-http";
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.provider).toBe("http");
    expect(s.ready).toBe(false);
    expect(s.reason).toMatch(/no reachable backend/);
    expect(s.reason).toMatch(/local/);
    expect(s.fix_command).toBeTruthy();
  });

  test("TRANSCRIPTION_ENGINE=off reports unavailable and not active", () => {
    process.env.TRANSCRIPTION_ENGINE = "off";
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.provider).toBe("off");
    expect(s.ready).toBe(false);
    expect(s.active).toBe(false);
    expect(s.restart_required).toBe(false);
    expect(s.reason).toContain("off");
  });
});

describe("snapshot — whisper-cpp readiness names the MISSING piece", () => {
  beforeEach(() => {
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
  });

  test("nothing installed → names binary, model AND ffmpeg", () => {
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.ready).toBe(false);
    expect(s.reason).toMatch(/parakeet-cli/);
    expect(s.reason).toMatch(/model file/);
    expect(s.reason).toMatch(/ffmpeg/);
  });

  test("binary + model but NO ffmpeg → ffmpeg-specific fix, not a generic install", () => {
    // Different problem, different command. Telling someone to re-run
    // `transcription install` when the real gap is a system package wastes a
    // 400 MB download and doesn't fix it.
    installBinary("parakeet-cli");
    installModel("ggml-parakeet-tdt-0.6b-v3-q4_k.bin");
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.ready).toBe(false);
    expect(s.reason).toMatch(/ffmpeg/);
    expect(s.fix_command).toMatch(/brew install ffmpeg|apt install ffmpeg/);
  });

  test("everything present → ready, no reason, no fix", () => {
    installBinary("parakeet-cli");
    installModel("ggml-parakeet-tdt-0.6b-v3-q4_k.bin");
    installFfmpeg();
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.ready).toBe(true);
    expect(s.reason).toBeNull();
    expect(s.fix_command).toBeNull();
  });

  test("a whisper model asks for whisper-cli, not parakeet-cli", () => {
    process.env.TRANSCRIPTION_MODEL = "whisper-base.en";
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.binary.name).toBe("whisper-cli");
    expect(s.reason).toMatch(/whisper-cli/);
  });

  test("an unknown model id is reported, not silently defaulted", () => {
    process.env.TRANSCRIPTION_MODEL = "whisper-enormous";
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.model).toBeNull();
    expect(s.ready).toBe(false);
    expect(s.reason).toMatch(/isn't in the catalog/);
  });
});

describe("snapshot — ready vs active", () => {
  beforeEach(() => {
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    installBinary("parakeet-cli");
    installModel("ggml-parakeet-tdt-0.6b-v3-q4_k.bin");
    installFfmpeg();
  });

  test("ready but not active → restart_required", () => {
    // The operator just set a preference; the running worker hasn't picked it
    // up. Conflating the two would report success on a box still doing nothing.
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.ready).toBe(true);
    expect(s.active).toBe(false);
    expect(s.restart_required).toBe(true);
  });

  test("ready and active → nothing to do", () => {
    const s = buildTranscriptionSnapshot(deps(true));
    expect(s.restart_required).toBe(false);
  });
});

describe("snapshot — actionability", () => {
  test("reports the directories searched, so 'not found' is debuggable", () => {
    // On macOS the likeliest failure is a binary that IS installed but
    // invisible to a launchd-supervised vault (no login-shell PATH). A boolean
    // can't express that; a list of probed directories can.
    // Intentionally the real ladder — this asserts what we SHOW the operator.
    const s = buildTranscriptionSnapshot(false);
    expect(s.binary.searched.length).toBeGreaterThan(0);
    expect(s.binary.searched.some((d) => d.includes("homebrew") || d.includes("/usr/local"))).toBe(true);
  });

  test("offers the whole catalog with real sizes and per-model install state", () => {
    installModel("ggml-tiny.en.bin");
    const s = buildTranscriptionSnapshot(deps(false));
    expect(s.available_models.length).toBeGreaterThan(3);
    const tiny = s.available_models.find((m) => m.id === "whisper-tiny.en");
    expect(tiny?.installed).toBe(true);
    expect(tiny?.size_mb).toBe(74);
    // A model we didn't write is correctly reported as absent.
    expect(s.available_models.find((m) => m.id === "whisper-small.en")?.installed).toBe(false);
  });

  test("catalog is smallest-first, so the picker reads as a ladder", () => {
    const sizes = buildTranscriptionSnapshot(deps(false)).available_models.map((m) => m.size_mb);
    expect([...sizes].sort((a, b) => a - b)).toEqual(sizes);
  });
});

describe("GET handler", () => {
  test("200 + no-store (a polled status must never be cached stale)", async () => {
    const res = handleTranscriptionGet(false);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as { ready: boolean };
    expect(typeof body.ready).toBe("boolean");
  });
});

describe("snapshot — T-701 C1 header arch check & boot probe states", () => {
  beforeEach(() => {
    process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
    installBinary("parakeet-cli");
    installModel("ggml-parakeet-tdt-0.6b-v3-q4_k.bin");
    installFfmpeg();
  });

  test("wrong-arch binary reports status=engine_broken, ready=false, fix=parachute setup transcription", () => {
    const s = buildTranscriptionSnapshot({
      ...deps(false),
      checkBinaryArchImpl: () => ({
        ok: false,
        code: "engine_broken",
        binaryFormat: "elf",
        binaryArch: "linux/x86-64",
        hostPlatform: "linux",
        hostArch: "arm64",
        reason: "parakeet-cli is built for linux/x86-64 (ELF), which does not match this linux/arm64 host — run `parachute setup transcription`",
        fixCommand: "parachute setup transcription",
      }),
    });
    expect(s.ready).toBe(false);
    expect(s.status).toBe("engine_broken");
    expect(s.error_code).toBe("engine_broken");
    expect(s.active).toBe(false);
    expect(s.restart_required).toBe(false);
    expect(s.reason).toContain("x86-64");
    expect(s.fix_command).toBe("parachute setup transcription");
  });

  test("boot probe starting reports status=starting, ready=false, restart_required=false", () => {
    const s = buildTranscriptionSnapshot({
      ...deps(true),
      readiness: {
        status: "starting",
        provider: "whisper-cpp",
        reason: "whisper-cpp is starting up (boot probe in progress)",
      },
    });
    expect(s.ready).toBe(false);
    expect(s.status).toBe("starting");
    expect(s.error_code).toBeNull();
    expect(s.active).toBe(true);
    expect(s.restart_required).toBe(false);
  });

  test("failed boot probe reports status=engine_broken with repair hint", () => {
    const s = buildTranscriptionSnapshot({
      ...deps(true),
      readiness: {
        status: "engine_broken",
        provider: "whisper-cpp",
        reason: "parakeet-cli failed startup probe (exit 127): libggml.so missing — run `parachute setup transcription`",
        fixCommand: "parachute setup transcription",
      },
    });
    expect(s.ready).toBe(false);
    expect(s.status).toBe("engine_broken");
    expect(s.error_code).toBe("engine_broken");
    expect(s.active).toBe(false);
    expect(s.restart_required).toBe(false);
    expect(s.fix_command).toBe("parachute setup transcription");
  });

  test("after a repair on disk, the broken engine reads as 'retry or restart to try it', not the old reason", () => {
    const broken = {
      status: "engine_broken" as const,
      provider: "whisper-cpp",
      reason: "parakeet-cli is built for linux/x86-64 (ELF) — run `parachute setup transcription`",
      fixCommand: "parachute setup transcription",
      fingerprint: "boot-files",
    };
    // Same files as at boot: still broken, old reason.
    const still = buildTranscriptionSnapshot({ ...deps(false), readiness: broken, fingerprintImpl: () => "boot-files" });
    expect(still.status).toBe("engine_broken");
    expect(still.reason).toContain("x86-64");
    expect(still.restart_required).toBe(false);

    // The operator ran the repair: files changed, and they pass on their own.
    const fixed = buildTranscriptionSnapshot({ ...deps(false), readiness: broken, fingerprintImpl: () => "new-files" });
    expect(fixed.status).toBe("engine_broken");
    // Not "ready": only a fresh start's probe can say the new files work.
    expect(fixed.ready).toBe(false);
    expect(fixed.active).toBe(false);
    expect(fixed.restart_required).toBe(true);
    expect(fixed.reason).toContain("Retry a failed transcription");
    expect(fixed.reason).toContain("restart");
    expect(fixed.fix_command).toBe("parachute restart");

    // Files changed, but the binary on disk is still for another machine: a restart wouldn't help.
    const stillWrong = buildTranscriptionSnapshot({
      ...deps(false),
      readiness: broken,
      fingerprintImpl: () => "new-files",
      checkBinaryArchImpl: () => ({
        ok: false,
        code: "engine_broken",
        binaryFormat: "elf",
        binaryArch: "linux/x86-64",
        hostPlatform: "linux",
        hostArch: "arm64",
        reason: "built for linux/x86-64",
        fixCommand: "parachute setup transcription",
      }),
    });
    expect(stillWrong.status).toBe("engine_broken");
    expect(stillWrong.restart_required).toBe(false);
    expect(stillWrong.fix_command).toBe("parachute setup transcription");
  });
});

describe("PUT /.parachute/transcription — removed providers fail cleanly, legacy aliases normalize", () => {
  for (const removed of ["transcribe-cpp", "parakeet-mlx", "onnx-asr"]) {
    test(`rejects removed provider "${removed}" with 400 naming supported engines`, async () => {
      const res = await handleTranscriptionPut(
        new Request("http://localhost/vault/default/.parachute/transcription", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: removed }),
        }),
      );
      expect(res.status).toBe(400);
      const body = (await res.json()) as { error: string; field: string; message: string };
      expect(body.error).toBe("provider removed");
      expect(body.field).toBe("provider");
      expect(body.message).toContain(removed);
      expect(body.message).toContain("local");
      expect(body.message).toContain("http");
    });
  }

  test("accepts legacy aliases (scribe-http → http, whisper-cpp → local) and canonical off", async () => {
    for (const [input, expected] of [
      ["scribe-http", "http"],
      ["whisper-cpp", "local"],
      ["off", "off"],
    ] as const) {
      const res = await handleTranscriptionPut(
        new Request("http://localhost/vault/default/.parachute/transcription", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ provider: input }),
        }),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as { provider: string };
      expect(body.provider).toBe(expected);
    }
  });
});

describe("snapshot — long_audio capability flag (T-701 C5)", () => {
  test("true when local or http is ready, false when off, unavailable, or engine_broken", () => {
    // local unavailable (nothing installed) → long_audio: false
    process.env.TRANSCRIPTION_ENGINE = "local";
    const localMissing = buildTranscriptionSnapshot(deps(false));
    expect(localMissing.ready).toBe(false);
    expect(localMissing.long_audio).toBe(false);

    // local ready → long_audio: true, diarize: false
    installBinary("parakeet-cli");
    installModel("ggml-parakeet-tdt-0.6b-v3-q4_k.bin");
    installFfmpeg();
    const localReady = buildTranscriptionSnapshot(deps(true));
    expect(localReady.ready).toBe(true);
    expect(localReady.long_audio).toBe(true);
    expect(localReady.diarize).toBe(false);

    // local engine_broken → long_audio: false
    const localBroken = buildTranscriptionSnapshot({
      ...deps(false),
      readiness: {
        status: "engine_broken",
        provider: "local",
        reason: "crashed",
        fixCommand: "parachute setup transcription",
      },
    });
    expect(localBroken.status).toBe("engine_broken");
    expect(localBroken.long_audio).toBe(false);
    expect(localBroken.diarize).toBe(false);

    // http ready → long_audio: true, diarize: true (when http_extensions enabled), false when disabled
    process.env.TRANSCRIPTION_ENGINE = "http";
    process.env.TRANSCRIPTION_URL = "http://asr.test";
    const httpReady = buildTranscriptionSnapshot(deps(true));
    expect(httpReady.ready).toBe(true);
    expect(httpReady.long_audio).toBe(true);
    expect(httpReady.diarize).toBe(true);

    process.env.TRANSCRIPTION_HTTP_EXTENSIONS = "false";
    try {
      const httpStrict = buildTranscriptionSnapshot(deps(true));
      expect(httpStrict.ready).toBe(true);
      expect(httpStrict.long_audio).toBe(true);
      expect(httpStrict.diarize).toBe(false);
    } finally {
      delete process.env.TRANSCRIPTION_HTTP_EXTENSIONS;
    }

    // off → long_audio: false, diarize: false
    process.env.TRANSCRIPTION_ENGINE = "off";
    const offSnap = buildTranscriptionSnapshot(deps(false));
    expect(offSnap.ready).toBe(false);
    expect(offSnap.long_audio).toBe(false);
    expect(offSnap.diarize).toBe(false);
  });
});
