/**
 * T-701 Slice C7 end-to-end tests:
 *   1. `/api/notes/:id/retry-transcription` and `/api/records/:id/retry-transcription`
 *      share the exact same handler and behavior for:
 *      - `{ attachment_id }` on-demand transcription (never-transcribed, failed, re-requested, diarize override),
 *      - multi-failure note-level retry (all failed transcribable attachments queued),
 *      - 404 / 400 / 409 validation & P1-9 readiness refusals,
 *      - sidecar auto-flow retry parity.
 *   2. Boot-time deprecation warning when `config.yaml` configures a webhook
 *      trigger with `send: "attachment"` (B20, D11).
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultHookRegistry } from "../core/src/hooks.ts";
import { SqliteStore } from "../core/src/store.ts";
import {
  assetsDir,
  writeGlobalConfig,
  writeVaultConfig,
  type VaultConfig,
} from "./config.ts";
import { route } from "./routing.ts";
import { startVault } from "./start-vault.ts";
import {
  setTranscriptionReadiness,
  setTranscriptionReprobe,
  setTranscriptionWorker,
} from "./transcription-registry.ts";
import { clearLiveTriggers } from "./triggers-api.ts";
import { clearVaultStoreCache, getVaultStore } from "./vault-store.ts";

const VAULT = "c7vault";
const ADMIN_TOKEN = "c7-admin-token";

let tmpHome: string;
let prevHome: string | undefined;
let prevAuthToken: string | undefined;
let prevEngine: string | undefined;

const handleRoute = (req: Request) => route(req, new URL(req.url).pathname);

function setupVault(): { vaultConfig: VaultConfig; store: SqliteStore; assetsRoot: string } {
  const vaultConfig: VaultConfig = {
    name: VAULT,
    api_keys: [],
    created_at: new Date().toISOString(),
  };
  writeVaultConfig(vaultConfig);
  const store = getVaultStore(VAULT);
  const assetsRoot = assetsDir(VAULT);
  mkdirSync(assetsRoot, { recursive: true });
  return { vaultConfig, store, assetsRoot };
}

function writeAudioFile(assetsRoot: string, relPath: string, bytes = "fake-audio"): void {
  const full = join(assetsRoot, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, bytes);
}

function authedReq(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${ADMIN_TOKEN}`);
  }
  return new Request(`http://127.0.0.1:1940/vault/${VAULT}${path}`, { ...init, headers });
}

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-c7-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  prevAuthToken = process.env.VAULT_AUTH_TOKEN;
  prevEngine = process.env.TRANSCRIPTION_ENGINE;
  process.env.PARACHUTE_HOME = tmpHome;
  process.env.VAULT_AUTH_TOKEN = ADMIN_TOKEN;
  clearVaultStoreCache();
  clearLiveTriggers();
  defaultHookRegistry.clear();
  setTranscriptionWorker(null);
  setTranscriptionReadiness(null);
  setTranscriptionReprobe(null);
});

afterEach(() => {
  clearLiveTriggers();
  defaultHookRegistry.clear();
  clearVaultStoreCache();
  setTranscriptionWorker(null);
  setTranscriptionReadiness(null);
  setTranscriptionReprobe(null);
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (prevAuthToken === undefined) delete process.env.VAULT_AUTH_TOKEN;
  else process.env.VAULT_AUTH_TOKEN = prevAuthToken;
  if (prevEngine === undefined) delete process.env.TRANSCRIPTION_ENGINE;
  else process.env.TRANSCRIPTION_ENGINE = prevEngine;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

describe("T-701 C7: /api/notes and /api/records retry-transcription parity", () => {
  for (const prefix of ["/api/notes", "/api/records"] as const) {
    test(`${prefix}/:id/retry-transcription queues a never-transcribed audio or video attachment via { attachment_id }`, async () => {
      const { store, assetsRoot } = setupVault();
      const note = await store.createNote("Plain record body without markers.", { path: "rec/plain" });
      writeAudioFile(assetsRoot, "2026-12-13/memo.m4a");
      writeAudioFile(assetsRoot, "2026-12-13/clip.mp4");
      const audioAtt = await store.addAttachment(note.id, "2026-12-13/memo.m4a", "audio/mp4");
      const videoAtt = await store.addAttachment(note.id, "2026-12-13/clip.mp4", "video/mp4");

      const r1 = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ attachment_id: audioAtt.id, diarize: true }),
        }),
      );
      expect(r1.status).toBe(202);
      const b1 = (await r1.json()) as any;
      expect(b1.status).toBe("queued");
      expect(b1.attachment_id).toBe(audioAtt.id);
      expect(b1.attachment_ids).toEqual([audioAtt.id]);
      expect(b1.queued).toBe(1);
      expect(b1.transcript_note_id).toBe(note.id);

      const savedAudio = await store.getAttachment(audioAtt.id);
      expect(savedAudio?.metadata?.transcribe_status).toBe("pending");
      expect(savedAudio?.metadata?.transcribe_diarize).toBe("wanted");
      // Plain record gets no transcribe_stub stamped.
      expect(((await store.getNote(note.id))?.metadata as any)?.transcribe_stub).toBeUndefined();

      // Re-requesting while pending refuses 409 transcription_pending.
      const rDup = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ attachment_id: audioAtt.id }),
        }),
      );
      expect(rDup.status).toBe(409);
      expect(((await rDup.json()) as any).error_type).toBe("transcription_pending");

      // Video attachment is also transcribable media.
      const r2 = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ attachment_id: videoAtt.id }),
        }),
      );
      expect(r2.status).toBe(202);
      expect((await store.getAttachment(videoAtt.id))?.metadata?.transcribe_status).toBe("pending");
    });

    test(`${prefix}/:id/retry-transcription with empty body re-queues all failed attachments and enforces 404/400/409 parity`, async () => {
      const { store, assetsRoot } = setupVault();
      const note = await store.createNote("Multi-attachment note", { path: "rec/multi" });
      const otherNote = await store.createNote("Other note", { path: "rec/other" });
      writeAudioFile(assetsRoot, "2026-12-13/f1.webm");
      writeAudioFile(assetsRoot, "2026-12-13/f2.webm");
      writeAudioFile(assetsRoot, "2026-12-13/other.webm");
      const f1 = await store.addAttachment(note.id, "2026-12-13/f1.webm", "audio/webm", {
        transcribe_status: "failed",
        transcribe_error: "err1",
      });
      const f2 = await store.addAttachment(note.id, "2026-12-13/f2.webm", "audio/webm", {
        transcribe_status: "failed",
        transcribe_error: "err2",
      });
      const fMissingFile = await store.addAttachment(note.id, "2026-12-13/gone.webm", "audio/webm", {
        transcribe_status: "failed",
        transcribe_error: "err3",
      });
      const img = await store.addAttachment(note.id, "2026-12-13/photo.png", "image/png");
      const otherAtt = await store.addAttachment(otherNote.id, "2026-12-13/other.webm", "audio/webm");

      // Wrong-note attachment_id → 404 not_found
      const rWrong = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ attachment_id: otherAtt.id }),
        }),
      );
      expect(rWrong.status).toBe(404);
      expect(((await rWrong.json()) as any).error_type).toBe("not_found");

      // Non-audio attachment_id → 400 invalid_query
      const rImg = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ attachment_id: img.id }),
        }),
      );
      expect(rImg.status).toBe(400);
      expect(((await rImg.json()) as any).error_type).toBe("invalid_query");

      // Empty body (no Content-Type, no body) re-queues BOTH existing failed audio attachments
      // and leaves the missing-file attachment failed rather than falsely queuing it.
      const rAll = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, { method: "POST" }),
      );
      expect(rAll.status).toBe(202);
      const bAll = (await rAll.json()) as any;
      expect(bAll.status).toBe("queued");
      expect(bAll.queued).toBe(2);
      expect(bAll.attachment_ids).toEqual([f1.id, f2.id]);
      expect(bAll.attachment_id).toBe(f1.id);

      expect((await store.getAttachment(f1.id))?.metadata?.transcribe_status).toBe("pending");
      expect((await store.getAttachment(f2.id))?.metadata?.transcribe_status).toBe("pending");
      expect((await store.getAttachment(fMissingFile.id))?.metadata?.transcribe_status).toBe("failed");

      // Calling again now that only the missing-file attachment remains failed → 404 audio_missing.
      const rGone = await handleRoute(
        authedReq(`${prefix}/${note.id}/retry-transcription`, { method: "POST" }),
      );
      expect(rGone.status).toBe(404);
      expect(((await rGone.json()) as any).error_type).toBe("audio_missing");
    });

    test(`${prefix}/:id/retry-transcription preserves sidecar auto-flow retry and refuses 409 when pending`, async () => {
      const { store, assetsRoot } = setupVault();
      const owner = await store.createNote("Owner note", { path: "rec/owner" });
      writeAudioFile(assetsRoot, "2026-12-13/auto.webm");
      const att = await store.addAttachment(owner.id, "2026-12-13/auto.webm", "audio/webm", {
        transcribe_status: "failed",
        transcribe_origin: "auto",
      });
      const sidecar = await store.createNote("", {
        path: "2026-12-13/auto.webm.transcript",
        metadata: {
          transcript_of: "2026-12-13/auto.webm",
          transcript_attachment_id: att.id,
          transcript_status: "failed",
        },
      });

      const r1 = await handleRoute(
        authedReq(`${prefix}/${sidecar.id}/retry-transcription`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({}),
        }),
      );
      expect(r1.status).toBe(202);
      const b1 = (await r1.json()) as any;
      expect(b1.attachment_id).toBe(att.id);
      expect(b1.attachment_ids).toEqual([att.id]);
      expect(b1.queued).toBe(1);
      expect((await store.getAttachment(att.id))?.metadata?.transcribe_origin).toBe("auto");
      expect((await store.getAttachment(att.id))?.metadata?.transcribe_status).toBe("pending");

      // Second retry while still pending → 409 transcription_pending.
      const r2 = await handleRoute(
        authedReq(`${prefix}/${sidecar.id}/retry-transcription`, { method: "POST" }),
      );
      expect(r2.status).toBe(409);
      expect(((await r2.json()) as any).error_type).toBe("transcription_pending");
    });
  }
});

describe("T-701 C7 (B20): startVault boot warning for deprecated send: attachment trigger", () => {
  test("startVault logs a one-time deprecation warning on boot when config.yaml has a send: attachment trigger", async () => {
    process.env.TRANSCRIPTION_ENGINE = "off";
    writeGlobalConfig({
      port: 0,
      triggers: [
        {
          name: "legacy-scribe",
          events: ["created", "updated"],
          when: { tags: ["voice"], has_content: false },
          action: {
            webhook: "http://127.0.0.1:3200/v1/audio/transcriptions",
            send: "attachment",
          },
        },
      ],
    });

    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let running: Awaited<ReturnType<typeof startVault>> | null = null;
    try {
      running = await startVault({
        port: 0,
        hostname: "127.0.0.1",
        selfRegister: false,
        firstBoot: false,
      });
    } finally {
      console.warn = origWarn;
      if (running) await running.stop({ reason: "test" });
    }

    const depWarnings = warnings.filter((w) => w.includes('send: "attachment"'));
    expect(depWarnings).toHaveLength(1);
    expect(depWarnings[0]).toContain("DEPRECATION WARNING");
    expect(depWarnings[0]).toContain("legacy-scribe");
    expect(depWarnings[0]).toContain("transcription.engine: http");
    expect(depWarnings[0]).toContain("attachment.transcribed");
  });
});
