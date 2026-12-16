import { test, expect } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeVaultConfig } from "./config.ts";
import { getVaultStore, defaultHookRegistry } from "./vault-store.ts";
import { handleNotes } from "./routes.ts";
import { handleScopedMcp } from "./mcp-http.ts";
import { route } from "./routing.ts";
import { registerTranscriptionHook } from "./transcription-worker.ts";
import { findModel } from "./transcription/models.ts";
import {
  getTranscriptionWorker,
  getTranscriptionWorkerProvider,
  setTranscriptionReadiness,
  setTranscriptionWorker,
} from "./transcription-registry.ts";

// Fake the wired worker, not module imports or real ASR. Exercise both upload
// doors and the actual attachment-created hook without network/subprocess work.
for (const door of ["rest", "ticket"] as const) {
  for (const mode of ["local", "remote", "missing", "mismatch", "unready", "disabled", "explicit", "non-audio"] as const) {
    test(`${door}: ${mode} automatic worker eligibility`, async () => {
      const keys = ["PARACHUTE_HOME", "WHISPER_CPP_BIN_DIR", "TRANSCRIPTION_PROVIDER", "SCRIBE_URL", "TRANSCRIPTION_MODEL", "ASSETS_DIR"] as const;
      const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      const oldWorker = getTranscriptionWorker();
      const oldProvider = getTranscriptionWorkerProvider();
      const tmpHome = mkdtempSync(join(tmpdir(), "auto-worker-home-"));
      const vault = `auto-worker-${crypto.randomUUID()}`;
      const kicks: string[] = [];
      const worker = { stop: async () => {}, tick: async () => 0,
        kick: async (_vault: string, attachment: { id: string }) => { kicks.push(attachment.id); } };
      let unregister: (() => void) | undefined;
      try {
        // Sibling files may set a process-global storage root. These uploads
        // belong only to this unique vault, not that shared test directory.
        delete process.env.ASSETS_DIR;
        process.env.PARACHUTE_HOME = tmpHome;
        process.env.WHISPER_CPP_BIN_DIR = join(tmpHome, "bin");
        process.env.TRANSCRIPTION_PROVIDER = mode === "remote" ? "scribe-http" : "whisper-cpp";
        process.env.TRANSCRIPTION_MODEL = mode === "unready" ? "not-a-real-model" : "whisper-base.en";
        if (mode !== "unready") {
          mkdirSync(join(tmpHome, "bin"), { recursive: true });
          mkdirSync(join(tmpHome, "transcription", "models"), { recursive: true });
          writeFileSync(join(tmpHome, "bin", "whisper-cli"), "#!/bin/sh\nexit 0\n");
          writeFileSync(join(tmpHome, "bin", "ffmpeg"), "#!/bin/sh\nexit 0\n");
          writeFileSync(join(tmpHome, "transcription", "models", findModel("whisper-base.en")!.filename), "model");
        }
        // A stale URL must never make an absent/mismatched local worker ready.
        if (mode === "local") delete process.env.SCRIBE_URL;
        else process.env.SCRIBE_URL = "http://unused.invalid";
        writeVaultConfig({ name: vault, api_keys: [], created_at: new Date().toISOString(),
          auto_transcribe: { enabled: mode !== "disabled" && mode !== "explicit" } });
        const store = getVaultStore(vault);
        unregister = registerTranscriptionHook(defaultHookRegistry, worker, (s) => s === store ? vault : undefined);
        setTranscriptionWorker(mode === "missing" ? null : worker,
          mode === "mismatch" ? "scribe-http" : process.env.TRANSCRIPTION_PROVIDER);
        const note = await store.createNote("original body", { path: "memo" });
        const mime = mode === "non-audio" ? "image/png" : "audio/wav";
        let response: Response;
        if (door === "rest") {
          response = await handleNotes(new Request(`http://localhost/notes/${note.id}/attachments`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "memos/audio.wav", mimeType: mime,
              ...(mode === "explicit" ? { transcribe: true } : {}) }),
          }), store, `/${note.id}/attachments`, vault);
        } else {
          const mint = await handleScopedMcp(new Request(`http://localhost/vault/${vault}/mcp`, {
            method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
              name: "request-attachment-upload", arguments: { note: note.id, filename: "memo.wav", size_bytes: 4,
                mime_type: mime, ...(mode === "explicit" ? { transcribe: true } : {}) },
            } }),
          }), vault, { permission: "full", scopes: ["vault:read", "vault:write"], legacyDerived: false, scoped_tags: null } as any);
          const rpc = await mint.json() as any;
          expect(rpc.error).toBeUndefined();
          const ticket = JSON.parse(rpc.result.content[0].text);
          const req = new Request(ticket.url, { method: "PUT", headers: { "content-type": mime }, body: new Uint8Array([1, 2, 3, 4]) });
          response = await route(req, new URL(req.url).pathname);
        }
        expect(response.status).toBe(201);
        const attachment = await response.json() as any;
        await defaultHookRegistry.drain();
        const eligible = ["local", "remote", "explicit"].includes(mode);
        const unavailable = ["missing", "mismatch", "unready"].includes(mode);
        expect(attachment.metadata?.transcribe_status).toBe(eligible ? "pending" : unavailable ? "failed" : undefined);
        expect(kicks).toEqual(eligible ? [attachment.id] : []);
        if (unavailable) expect(attachment.metadata.transcribe_error).toContain("transcription status");
        if (eligible || unavailable) expect(attachment.metadata.transcribe_origin).toBe(mode === "explicit" ? "legacy" : "auto");
        const current = await store.getNote(note.id);
        expect(current!.content).toBe("original body");
        if (mode !== "explicit") expect((current!.metadata as any)?.transcribe_stub).toBeUndefined();
      } finally {
        await defaultHookRegistry.drain();
        unregister?.();
        setTranscriptionWorker(oldWorker, oldProvider);
        for (const key of keys) {
          if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
        }
        rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  }
}

// T-701 Slice C1 (B12): explicit `transcribe: true` enforces three-answer
// readiness (`ready` / `starting` / `unavailable` | `engine_broken`) across
// both REST and ticket upload doors.
for (const door of ["rest", "ticket"] as const) {
  for (const state of ["starting", "missing", "broken"] as const) {
    test(`${door}: explicit transcribe: true under ${state} readiness`, async () => {
      const keys = ["PARACHUTE_HOME", "WHISPER_CPP_BIN_DIR", "TRANSCRIPTION_PROVIDER", "TRANSCRIPTION_MODEL", "SCRIBE_URL", "ASSETS_DIR"] as const;
      const previous = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
      const oldWorker = getTranscriptionWorker();
      const oldProvider = getTranscriptionWorkerProvider();
      const tmpHome = mkdtempSync(join(tmpdir(), "explicit-b12-"));
      const vault = `explicit-b12-${crypto.randomUUID()}`;
      const kicks: string[] = [];
      const worker = {
        stop: async () => {},
        tick: async () => 0,
        kick: async (_vault: string, attachment: { id: string }) => { kicks.push(attachment.id); },
      };
      let unregister: (() => void) | undefined;
      try {
        delete process.env.ASSETS_DIR;
        delete process.env.SCRIBE_URL;
        process.env.PARACHUTE_HOME = tmpHome;
        process.env.WHISPER_CPP_BIN_DIR = join(tmpHome, "bin");
        process.env.TRANSCRIPTION_PROVIDER = "whisper-cpp";
        process.env.TRANSCRIPTION_MODEL = "whisper-base.en";

        writeVaultConfig({ name: vault, api_keys: [], created_at: new Date().toISOString(), auto_transcribe: { enabled: false } });
        const store = getVaultStore(vault);
        unregister = registerTranscriptionHook(defaultHookRegistry, worker, (s) => s === store ? vault : undefined);

        if (state === "starting") {
          mkdirSync(join(tmpHome, "bin"), { recursive: true });
          mkdirSync(join(tmpHome, "transcription", "models"), { recursive: true });
          writeFileSync(join(tmpHome, "bin", "whisper-cli"), "#!/bin/sh\nexit 0\n");
          writeFileSync(join(tmpHome, "bin", "ffmpeg"), "#!/bin/sh\nexit 0\n");
          writeFileSync(join(tmpHome, "transcription", "models", findModel("whisper-base.en")!.filename), "model");
          setTranscriptionWorker(worker, "whisper-cpp", {
            status: "starting",
            provider: "whisper-cpp",
            reason: "whisper-cpp is starting up (boot probe in progress)",
          });
        } else if (state === "broken") {
          setTranscriptionWorker(null);
          setTranscriptionReadiness({
            status: "engine_broken",
            provider: "whisper-cpp",
            reason: "whisper-cli is built for linux/x86-64 (ELF) — run `parachute setup transcription`",
            fixCommand: "parachute setup transcription",
          });
        } else {
          setTranscriptionWorker(null);
          setTranscriptionReadiness(null);
        }

        const note = await store.createNote("# Voice memo\n\n_Transcript pending._", { path: "memo" });
        let response: Response;
        if (door === "rest") {
          response = await handleNotes(new Request(`http://localhost/notes/${note.id}/attachments`, {
            method: "POST", headers: { "content-type": "application/json" },
            body: JSON.stringify({ path: "memos/audio.wav", mimeType: "audio/wav", transcribe: true }),
          }), store, `/${note.id}/attachments`, vault);
        } else {
          const mint = await handleScopedMcp(new Request(`http://localhost/vault/${vault}/mcp`, {
            method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({
              jsonrpc: "2.0", id: 1, method: "tools/call",
              params: { name: "request-attachment-upload", arguments: { note: note.id, filename: "memo.wav", size_bytes: 4, mime_type: "audio/wav", transcribe: true } },
            }),
          }), vault, { permission: "full", scopes: ["vault:read", "vault:write"], legacyDerived: false, scoped_tags: null } as any);
          const rpc = await mint.json() as any;
          const ticket = JSON.parse(rpc.result.content[0].text);
          const req = new Request(ticket.url, { method: "PUT", headers: { "content-type": "audio/wav" }, body: new Uint8Array([1, 2, 3, 4]) });
          response = await route(req, new URL(req.url).pathname);
        }

        expect(response.status).toBe(201);
        const attachment = await response.json() as any;
        await defaultHookRegistry.drain();
        const current = await store.getNote(note.id);

        if (state === "starting") {
          // Uploads arriving during `starting` queue cleanly — never falsely failed!
          expect(attachment.metadata?.transcribe_status).toBe("pending");
          expect(attachment.metadata?.transcribe_origin).toBe("legacy");
          expect(kicks).toEqual([attachment.id]);
          expect((current!.metadata as any)?.transcribe_stub).toBe(true);
          expect(current!.content).toBe("# Voice memo\n\n_Transcript pending._");
        } else {
          expect(attachment.metadata?.transcribe_status).toBe("failed");
          expect(attachment.metadata?.transcribe_origin).toBe("legacy");
          expect(attachment.metadata?.transcribe_error_code).toBe(
            state === "broken" ? "engine_broken" : "missing_provider",
          );
          expect(kicks).toEqual([]);
          expect(current!.content).toBe("# Voice memo\n\n_Transcription unavailable._");
        }
      } finally {
        await defaultHookRegistry.drain();
        unregister?.();
        setTranscriptionWorker(oldWorker, oldProvider);
        setTranscriptionReadiness(null);
        for (const key of keys) {
          if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
        }
        rmSync(tmpHome, { recursive: true, force: true });
      }
    });
  }
}
