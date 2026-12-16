/**
 * T-701 Slice C6 end-to-end integration tests:
 *   1. `transcription.diarize` hint on attach, ticket upload, inline attach, and vault config
 *      (`transcribe_diarize: "wanted"` on incapable engines; `diarize: true` + speaker turns on capable engines).
 *   2. Timed segments stored as `<audio path>.transcript.json` (`role: "transcript-segments"`),
 *      hidden by default across REST & MCP, returned with `?include=derived`, and exported/deleted with the note.
 *   3. `attachment.transcribed` event delivered over BOTH live WebSocket subscriptions (scope-checked!)
 *      AND box webhook triggers on BOTH `done` and `failed`.
 *   4. `PUT /api/notes/:id/attachments/:attachmentId/transcript` (and `/api/records/...`) write-back route
 *      with validation, duplicate-row cleanup, note-body enrichment, `"wanted"` → `"done"` transition,
 *      event emission, and full write + tag-scope + skill-standing enforcement.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Server } from "bun";
import { HookRegistry, type AttachmentTranscribedEvent } from "../core/src/hooks.ts";
import { SqliteStore } from "../core/src/store.ts";
import { exportVaultToDir } from "../core/src/portable-md.ts";
import {
  TranscriptionError,
  type TranscribeInput,
  type TranscriptionProvider,
} from "../core/src/transcription/provider.ts";
import { HttpTranscriptionProvider } from "./transcription/providers/http.ts";
import { startTranscriptionWorker, type TranscriptionWorker } from "./transcription-worker.ts";
import { assetsDir, readVaultConfig, writeVaultConfig, type VaultConfig } from "./config.ts";
import { clearVaultStoreCache, getVaultStore } from "./vault-store.ts";
import { route } from "./routing.ts";
const handleRoute = (req: Request) => route(req, new URL(req.url).pathname);
import { handleVault } from "./routes.ts";
import { generateScopedMcpTools } from "./mcp-tools.ts";
import {
  handleTicketSpend,
  resetSharedAttachmentTicketProviderForTests,
} from "./attachment-tickets.ts";
import { createSubscribeWsBinding, type SubscribeWsData } from "./ws-server.ts";
import { SubscriptionManager } from "./subscriptions.ts";
import { registerTriggers } from "./triggers.ts";
import { clearLiveTriggers } from "./triggers-api.ts";
import {
  setTranscriptionReadiness,
  setTranscriptionWorker,
} from "./transcription-registry.ts";
import { defaultHookRegistry } from "../core/src/hooks.ts";
import type { AuthResult } from "./auth.ts";

const OWNER = { skillAuthority: "caller-may" as const };
const VAULT = "c6vault";
const ADMIN_TOKEN = "c6-admin-token";

let tmpHome: string;
let prevHome: string | undefined;
let prevAuthToken: string | undefined;
let prevEngine: string | undefined;
let prevUrl: string | undefined;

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

function writeAudioFile(assetsRoot: string, relPath: string, bytes = "fake-audio-bytes"): string {
  const full = join(assetsRoot, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, bytes);
  return full;
}

function adminAuth(): AuthResult {
  return {
    permission: "full",
    scopes: [`vault:${VAULT}:read`, `vault:${VAULT}:write`, `vault:${VAULT}:admin`],
    legacyDerived: false,
    scoped_tags: null,
    vault_name: null,
    caller_jti: null,
    actor: "admin",
    via: "operator",
  };
}

function scopedWriteAuth(tags: string[]): AuthResult {
  return {
    permission: "full",
    scopes: [`vault:${VAULT}:read`, `vault:${VAULT}:write`],
    legacyDerived: false,
    scoped_tags: tags,
    vault_name: VAULT,
    caller_jti: null,
    actor: "agent",
    via: "api",
  };
}

function readOnlyAuth(): AuthResult {
  return {
    permission: "read",
    scopes: [`vault:${VAULT}:read`],
    legacyDerived: false,
    scoped_tags: null,
    vault_name: VAULT,
    caller_jti: null,
    actor: "reader",
    via: "api",
  };
}

function authedReq(path: string, init: RequestInit = {}): Request {
  const headers = new Headers(init.headers);
  if (!headers.has("authorization")) {
    headers.set("authorization", `Bearer ${ADMIN_TOKEN}`);
  }
  return new Request(`http://127.0.0.1:1940/vault/${VAULT}${path}`, { ...init, headers });
}

beforeEach(() => {
  tmpHome = join(tmpdir(), `vault-c6-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(join(tmpHome, "vault", "data"), { recursive: true });
  prevHome = process.env.PARACHUTE_HOME;
  prevAuthToken = process.env.VAULT_AUTH_TOKEN;
  prevEngine = process.env.TRANSCRIPTION_ENGINE;
  prevUrl = process.env.TRANSCRIPTION_URL;
  process.env.PARACHUTE_HOME = tmpHome;
  process.env.VAULT_AUTH_TOKEN = ADMIN_TOKEN;
  clearVaultStoreCache();
  clearLiveTriggers();
  resetSharedAttachmentTicketProviderForTests();
  setTranscriptionWorker(null);
  setTranscriptionReadiness(null);
});

afterEach(() => {
  setTranscriptionWorker(null);
  setTranscriptionReadiness(null);
  clearLiveTriggers();
  resetSharedAttachmentTicketProviderForTests();
  clearVaultStoreCache();
  if (prevHome === undefined) delete process.env.PARACHUTE_HOME;
  else process.env.PARACHUTE_HOME = prevHome;
  if (prevAuthToken === undefined) delete process.env.VAULT_AUTH_TOKEN;
  else process.env.VAULT_AUTH_TOKEN = prevAuthToken;
  if (prevEngine === undefined) delete process.env.TRANSCRIPTION_ENGINE;
  else process.env.TRANSCRIPTION_ENGINE = prevEngine;
  if (prevUrl === undefined) delete process.env.TRANSCRIPTION_URL;
  else process.env.TRANSCRIPTION_URL = prevUrl;
  if (existsSync(tmpHome)) rmSync(tmpHome, { recursive: true, force: true });
});

describe("T-701 C6 §4.1: transcription.diarize hint & vault setting", () => {
  test("local engine with diarize:true transcribes plainly and records transcribe_diarize='wanted'", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("_Transcript pending._", {
      path: "memos/local-diarize",
      tags: ["voice"],
      metadata: { transcribe_stub: true },
    });
    const relPath = "2026-12-12/local-memo.m4a";
    writeAudioFile(assetsRoot, relPath);

    // Attach via REST with transcription: { diarize: true } while a worker is registered.
    const seenInputs: TranscribeInput[] = [];
    const localProvider: TranscriptionProvider = {
      name: "local",
      model: "parakeet-tdt-0.6b-v3-q4_k",
      supportsDiarize: false,
      available: async () => ({ ok: true }),
      transcribe: async (input) => {
        seenInputs.push(input);
        return { text: "Hello from local engine." };
      },
    };
    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      provider: localProvider,
      pollIntervalMs: 60_000,
    });
    setTranscriptionWorker(worker, "local");
    try {
      const attachRes = await handleRoute(
        authedReq(`/api/notes/${note.id}/attachments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: relPath,
            mimeType: "audio/mp4",
            transcribe: true,
            transcription: { diarize: true },
          }),
        }),
      );
      expect(attachRes.status).toBe(201);
      const createdAtt = (await attachRes.json()) as { id: string; metadata?: Record<string, unknown> };
      expect(createdAtt.metadata?.transcribe_diarize).toBe("wanted");

      await worker.tick();

      // Local engine did NOT receive diarize: true, transcribed plainly, and kept "wanted".
      expect(seenInputs).toHaveLength(1);
      expect(seenInputs[0]!.diarize).toBeUndefined();

      const updatedAtt = await store.getAttachment(createdAtt.id);
      expect(updatedAtt?.metadata?.transcribe_status).toBe("done");
      expect(updatedAtt?.metadata?.transcript).toBe("Hello from local engine.");
      expect(updatedAtt?.metadata?.transcribe_diarize).toBe("wanted");

      const updatedNote = await store.getNote(note.id);
      expect(updatedNote?.content).toBe("Hello from local engine.");
    } finally {
      await worker.stop();
    }
  });

  test("http engine with http_extensions:true receives diarize=true, stores segments, and formats speaker turns", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("![[meeting.m4a]]\n\n_Transcript pending._", {
      path: "memos/http-diarize",
      tags: ["voice"],
      metadata: { transcribe_stub: true },
    });
    const relPath = "2026-12-12/meeting.m4a";
    writeAudioFile(assetsRoot, relPath);

    let receivedDiarizeField: FormDataEntryValue | null = null;
    const httpProvider = new HttpTranscriptionProvider({
      url: "http://asr.test",
      httpExtensions: true,
      fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
        const form = init?.body as FormData;
        receivedDiarizeField = form.get("diarize");
        return Response.json({
          text: "Morning Alice. Ready to start? Yes let us go.",
          duration: 18.4,
          language: "en",
          model: "whisper-large-v3",
          speakers: ["Bob", "Alice"],
          segments: [
            { start: 0, end: 4.5, text: "Morning Alice.", speaker: "Bob" },
            { start: 4.5, end: 9.0, text: "Ready to start?", speaker: "Bob" },
            { start: 9.2, end: 18.4, text: "Yes let us go.", speaker: "Alice" },
          ],
        });
      }) as typeof fetch,
    });
    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      provider: httpProvider,
      pollIntervalMs: 60_000,
    });
    setTranscriptionWorker(worker, "http");
    try {
      // Also exercise the /api/records/:id/attachments twin!
      const attachRes = await handleRoute(
        authedReq(`/api/records/${note.id}/attachments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            path: relPath,
            mimeType: "audio/mp4",
            transcribe: true,
            transcription: { diarize: true },
          }),
        }),
      );
      expect(attachRes.status).toBe(201);
      const createdAtt = (await attachRes.json()) as { id: string };

      await worker.tick();

      expect(receivedDiarizeField).toBe("true");

      // Note body has one paragraph per speaker turn, preserving the embed.
      const updatedNote = await store.getNote(note.id);
      expect(updatedNote?.content).toBe(
        "![[meeting.m4a]]\n\n**Bob:** Morning Alice. Ready to start?\n\n**Alice:** Yes let us go.",
      );

      // Audio attachment carries raw words, diarize="done", and compact transcript_segments pointer.
      const audioAtt = await store.getAttachment(createdAtt.id);
      expect(audioAtt?.metadata?.transcribe_status).toBe("done");
      expect(audioAtt?.metadata?.transcribe_diarize).toBe("done");
      expect(audioAtt?.metadata?.transcript).toBe("Morning Alice. Ready to start? Yes let us go.");
      expect(audioAtt?.metadata?.transcript_segments).toEqual({
        path: `${relPath}.transcript.json`,
        count: 3,
        speakers: ["Bob", "Alice"],
      });

      // Derived segments file exists on disk with exact §4.2 schema.
      const segDiskPath = join(assetsRoot, `${relPath}.transcript.json`);
      expect(existsSync(segDiskPath)).toBe(true);
      const segJson = JSON.parse(readFileSync(segDiskPath, "utf8"));
      expect(segJson).toEqual({
        version: 1,
        engine: "http",
        model: "whisper-large-v3",
        text: "Morning Alice. Ready to start? Yes let us go.",
        duration: 18.4,
        language: "en",
        speakers: ["Bob", "Alice"],
        segments: [
          { start: 0, end: 4.5, text: "Morning Alice.", speaker: "Bob" },
          { start: 4.5, end: 9.0, text: "Ready to start?", speaker: "Bob" },
          { start: 9.2, end: 18.4, text: "Yes let us go.", speaker: "Alice" },
        ],
      });
    } finally {
      await worker.stop();
    }
  });

  test("an engine that ignores diarize=true leaves transcribe_diarize 'wanted', not 'done'", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("![[plain.m4a]]", { path: "memos/http-no-speakers" });
    const relPath = "2026-12-12/plain.m4a";
    writeAudioFile(assetsRoot, relPath);
    const httpProvider = new HttpTranscriptionProvider({
      url: "http://asr.test",
      httpExtensions: true,
      fetchImpl: (async () =>
        Response.json({ text: "Just words.", segments: [{ start: 0, end: 2, text: "Just words." }] })) as unknown as typeof fetch,
    });
    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      provider: httpProvider,
      pollIntervalMs: 60_000,
    });
    setTranscriptionWorker(worker, "http");
    try {
      const res = await handleRoute(
        authedReq(`/api/notes/${note.id}/attachments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: relPath, mimeType: "audio/mp4", transcribe: true, transcription: { diarize: true } }),
        }),
      );
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      await worker.tick();
      const meta = (await store.getAttachment(id))?.metadata ?? {};
      expect(meta.transcribe_status).toBe("done");
      expect(meta.transcribe_diarize).toBe("wanted");
      expect(meta.transcript_segments).toEqual({ path: `${relPath}.transcript.json`, count: 1, speakers: [] });
    } finally {
      await worker.stop();
    }
  });

  test("speakers nobody asked for keep an explicit diarize:false as 'off'", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("![[unasked.m4a]]", { path: "memos/http-unasked" });
    const relPath = "2026-12-12/unasked.m4a";
    writeAudioFile(assetsRoot, relPath);
    const httpProvider = new HttpTranscriptionProvider({
      url: "http://asr.test",
      httpExtensions: true,
      fetchImpl: (async () =>
        Response.json({ text: "Just words.", segments: [{ start: 0, end: 2, text: "Just words.", speaker: "SPEAKER_00" }] })) as unknown as typeof fetch,
    });
    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      provider: httpProvider,
      pollIntervalMs: 60_000,
    });
    setTranscriptionWorker(worker, "http");
    try {
      const res = await handleRoute(
        authedReq(`/api/notes/${note.id}/attachments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: relPath, mimeType: "audio/mp4", transcribe: true, transcription: { diarize: false } }),
        }),
      );
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      await worker.tick();
      const meta = (await store.getAttachment(id))?.metadata ?? {};
      expect(meta.transcribe_status).toBe("done");
      expect(meta.transcribe_diarize).toBe("off");
      expect((await store.getNote(note.id))?.content).toBe("![[unasked.m4a]]\n\nJust words.");
      expect(meta.transcript_segments).toEqual({ path: `${relPath}.transcript.json`, count: 1, speakers: ["SPEAKER_00"] });
    } finally {
      await worker.stop();
    }
  });

  test("a per-upload diarize:'auto' diarizes on a capable engine even with the vault at false", async () => {
    const { vaultConfig, store, assetsRoot } = setupVault();
    writeVaultConfig({ ...vaultConfig, transcription: { diarize: false } });
    let sentDiarize: FormDataEntryValue | null = null;
    const note = await store.createNote("![[auto.m4a]]", { path: "memos/http-auto" });
    const relPath = "2026-12-12/auto.m4a";
    writeAudioFile(assetsRoot, relPath);
    const httpProvider = new HttpTranscriptionProvider({
      url: "http://asr.test",
      httpExtensions: true,
      fetchImpl: (async (_u: unknown, init?: RequestInit) => {
        sentDiarize = (init?.body as FormData).get("diarize");
        return Response.json({ text: "Just words.", segments: [{ start: 0, end: 2, text: "Just words.", speaker: "SPEAKER_00" }] });
      }) as unknown as typeof fetch,
    });
    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      getTranscriptionDiarize: (v) => readVaultConfig(v)?.transcription?.diarize,
      resolveAssetsDir: () => assetsRoot,
      provider: httpProvider,
      pollIntervalMs: 60_000,
    });
    setTranscriptionWorker(worker, "http");
    try {
      const res = await handleRoute(
        authedReq(`/api/notes/${note.id}/attachments`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: relPath, mimeType: "audio/mp4", transcribe: true, transcription: { diarize: "auto" } }),
        }),
      );
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      await worker.tick();
      const meta = (await store.getAttachment(id))?.metadata ?? {};
      expect(meta.transcribe_status).toBe("done");
      expect(meta.transcribe_diarize).toBe("done");
      expect(sentDiarize).toBe("true");
      expect(meta.transcript_segments).toEqual({ path: `${relPath}.transcript.json`, count: 1, speakers: ["SPEAKER_00"] });
    } finally {
      await worker.stop();
    }
  });

  test("vault setting transcription.diarize persists in vault.yaml & PATCH /api/vault, overridden by request diarize:false", async () => {
    const { vaultConfig, store, assetsRoot } = setupVault();

    // Unset by default: GET /api/vault omits config.transcription (keeps box golden clean).
    const beforeRes = await handleVault(
      new Request(`http://127.0.0.1/vault/${VAULT}/api/vault`),
      store,
      vaultConfig,
      () => writeVaultConfig(vaultConfig),
    );
    const before = (await beforeRes.json()) as { config: Record<string, unknown> };
    expect("transcription" in before.config).toBe(false);

    // PATCH config.transcription.diarize = true
    const patchRes = await handleVault(
      new Request(`http://127.0.0.1/vault/${VAULT}/api/vault`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { transcription: { diarize: true } } }),
      }),
      store,
      vaultConfig,
      () => writeVaultConfig(vaultConfig),
    );
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { config: { transcription?: { diarize?: unknown } } };
    expect(patched.config.transcription).toEqual({ diarize: true });

    // Round-trip through vault.yaml
    expect(readVaultConfig(VAULT)?.transcription?.diarize).toBe(true);

    // Invalid value → 400
    const badPatch = await handleVault(
      new Request(`http://127.0.0.1/vault/${VAULT}/api/vault`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ config: { transcription: { diarize: "yes" } } }),
      }),
      store,
      vaultConfig,
      () => writeVaultConfig(vaultConfig),
    );
    expect(badPatch.status).toBe(400);

    // Worker honors vault default (true → "wanted" on local), while explicit diarize:false stays "off".
    const note = await store.createNote("Memo", { path: "memos/vault-default" });
    writeAudioFile(assetsRoot, "2026-12-12/a.m4a");
    writeAudioFile(assetsRoot, "2026-12-12/b.m4a");
    const attDefault = await store.addAttachment(
      note.id,
      "2026-12-12/a.m4a",
      "audio/mp4",
      { transcribe_status: "pending", transcribe_origin: "legacy" },
      OWNER,
    );
    const attOptOut = await store.addAttachment(
      note.id,
      "2026-12-12/b.m4a",
      "audio/mp4",
      { transcribe_status: "pending", transcribe_origin: "legacy", transcribe_diarize: "off" },
      OWNER,
    );

    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      getTranscriptionDiarize: (v) => readVaultConfig(v)?.transcription?.diarize,
      provider: {
        name: "local",
        supportsDiarize: false,
        available: async () => ({ ok: true }),
        transcribe: async () => ({ text: "plain" }),
      },
      pollIntervalMs: 60_000,
    });
    try {
      await worker.tick();
      expect((await store.getAttachment(attDefault.id))?.metadata?.transcribe_diarize).toBe("wanted");
      expect((await store.getAttachment(attOptOut.id))?.metadata?.transcribe_diarize).toBe("off");
    } finally {
      await worker.stop();
    }
  });

  test("upload-ticket creation and inline add-attachment accept transcription.diarize and reject bad hints", async () => {
    const { store } = setupVault();
    const note = await store.createNote("Ticket target", { path: "memos/tickets" });
    const dummyWorker: TranscriptionWorker = {
      stop: async () => {},
      tick: async () => 0,
      kick: async () => {},
    };
    setTranscriptionWorker(dummyWorker, "local");

    const tools = generateScopedMcpTools(VAULT, adminAuth(), { urlBase: `http://127.0.0.1/vault/${VAULT}` });
    const uploadTool = tools.find((t) => t.name === "request-attachment-upload")!;
    const inlineTool = tools.find((t) => t.name === "add-attachment")!;

    // 1. Upload ticket with transcription: { diarize: true }
    const minted = (await uploadTool.execute({
      note: note.id,
      filename: "clip.m4a",
      mime_type: "audio/mp4",
      size_bytes: 16,
      transcribe: true,
      transcription: { diarize: true },
    })) as { url: string };
    const ticketId = minted.url.split("/").pop()!;
    const spendRes = await handleTicketSpend(
      new Request(minted.url, { method: "PUT", body: Buffer.from("0123456789abcdef") }),
      ticketId,
      VAULT,
      store,
    );
    expect(spendRes.status).toBe(201);
    const ticketAtt = (await spendRes.json()) as { metadata?: Record<string, unknown> };
    expect(ticketAtt.metadata?.transcribe_diarize).toBe("wanted");

    // 2. Inline add-attachment with transcription: { diarize: true }
    const raw = Buffer.from("inline-audio-bytes");
    const sha = createHash("sha256").update(raw).digest("hex");
    const inlineRes = (await inlineTool.execute({
      record: note.id,
      transcribe: true,
      transcription: { diarize: true },
      file: {
        id: "f1",
        name: "inline.m4a",
        mimeType: "audio/mp4",
        size: raw.length,
        digest: { algorithm: "sha-256", value: sha },
        data: raw.toString("base64"),
      },
    })) as { attachment: { id: string } };
    const inlineAtt = await store.getAttachment(inlineRes.attachment.id);
    expect(inlineAtt?.metadata?.transcribe_diarize).toBe("wanted");

    // 3. Invalid transcription.diarize on REST attach returns 400
    const badRes = await handleRoute(
      authedReq(`/api/notes/${note.id}/attachments`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          path: "2026-12-12/x.m4a",
          mimeType: "audio/mp4",
          transcription: { diarize: "invalid" },
        }),
      }),
    );
    expect(badRes.status).toBe(400);
  });
});

describe("T-701 C6 §4.2: derived segments attachment hiding, ?include=derived, export & delete", () => {
  test("derived attachment is hidden by default across REST & MCP, returned with ?include=derived, and exported/deleted cleanly", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("Voice capture", { path: "memos/derived-test", tags: ["voice"] });
    const audioRel = "2026-12-12/derived-audio.m4a";
    const audioFull = writeAudioFile(assetsRoot, audioRel);
    const audioAtt = await store.addAttachment(
      note.id,
      audioRel,
      "audio/mp4",
      { transcribe_status: "pending", transcribe_origin: "legacy" },
      OWNER,
    );

    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      provider: {
        name: "http",
        supportsDiarize: true,
        available: async () => ({ ok: true }),
        transcribe: async () => ({
          text: "Hi there.",
          duration: 3.0,
          segments: [{ start: 0, end: 3.0, text: "Hi there." }],
        }),
      },
      pollIntervalMs: 60_000,
    });
    try {
      await worker.tick();
    } finally {
      await worker.stop();
    }

    const segRel = `${audioRel}.transcript.json`;
    const segFull = join(assetsRoot, segRel);
    expect(existsSync(segFull)).toBe(true);

    // 1. Default GET /api/notes/:id/attachments hides derived row
    const listDefault = (await (await handleRoute(authedReq(`/api/notes/${note.id}/attachments`))).json()) as Array<{
      id: string;
      path: string;
    }>;
    expect(listDefault.map((a) => a.path)).toEqual([audioRel]);

    // 2. GET /api/notes/:id/attachments?include=derived returns both audio + derived segments row
    const listDerived = (await (
      await handleRoute(authedReq(`/api/notes/${note.id}/attachments?include=derived`))
    ).json()) as Array<{ id: string; path: string; metadata?: Record<string, unknown> }>;
    expect(listDerived.map((a) => a.path)).toEqual([audioRel, segRel]);
    const derivedRow = listDerived.find((a) => a.path === segRel)!;
    expect(derivedRow.metadata?.role).toBe("transcript-segments");
    expect(derivedRow.metadata?.transcript_of).toBe(audioAtt.id);

    // 3. GET /api/notes/:id?include_attachments=true hides derived; ?include_attachments=true&include=derived includes it
    const noteDefault = (await (
      await handleRoute(authedReq(`/api/notes/${note.id}?include_attachments=true`))
    ).json()) as { attachments: Array<{ path: string }> };
    expect(noteDefault.attachments.map((a) => a.path)).toEqual([audioRel]);

    const noteWithDerived = (await (
      await handleRoute(authedReq(`/api/notes/${note.id}?include_attachments=true&include=derived`))
    ).json()) as { attachments: Array<{ path: string }> };
    expect(noteWithDerived.attachments.map((a) => a.path)).toEqual([audioRel, segRel]);

    // 4. GET /api/notes?include_attachments=true hides derived
    const listNotesDefault = (await (
      await handleRoute(authedReq(`/api/notes?include_attachments=true`))
    ).json()) as Array<{ attachments: Array<{ path: string }> }>;
    expect(listNotesDefault[0]!.attachments.map((a) => a.path)).toEqual([audioRel]);

    // 5. MCP query-notes (single + list) hides derived attachments by default
    const tools = generateScopedMcpTools(VAULT, adminAuth());
    const queryNotes = tools.find((t) => t.name === "query-notes")!;
    const mcpSingle = (await queryNotes.execute({ id: note.id, include_attachments: true })) as {
      attachments: Array<{ path: string }>;
    };
    expect(mcpSingle.attachments.map((a) => a.path)).toEqual([audioRel]);
    const mcpList = (await queryNotes.execute({ tag: "voice", include_attachments: true })) as Array<{
      attachments: Array<{ path: string }>;
    }>;
    expect(mcpList[0]!.attachments.map((a) => a.path)).toEqual([audioRel]);

    // 6. Portable export still includes derived attachment + its JSON bytes automatically
    const exportDir = join(tmpHome, "export-out");
    await exportVaultToDir(store, { outDir: exportDir, assetsDir: assetsRoot });
    const exportedMd = readFileSync(join(exportDir, "memos", "derived-test.md"), "utf8");
    expect(exportedMd).toContain(audioRel);
    expect(exportedMd).toContain(segRel);
    const exportedSegFile = join(exportDir, ".parachute", "attachments", derivedRow.id, "derived-audio.m4a.transcript.json");
    expect(existsSync(exportedSegFile)).toBe(true);

    // 7. Deleting the note removes BOTH attachment rows and unlinks BOTH files on disk
    await store.deleteNote(note.id);
    expect(await store.getAttachments(note.id)).toEqual([]);
    expect(existsSync(audioFull)).toBe(false);
    expect(existsSync(segFull)).toBe(false);
  });
});

describe("T-701 C6 §4.3: attachment.transcribed delivery over WebSocket & webhook triggers", () => {
  test("delivers attachment.transcribed on done and failed over live WS (respecting scope) and webhook trigger", async () => {
    const { store, assetsRoot } = setupVault();
    const workNote = await store.createNote("Work memo", { path: "memos/work-ev", tags: ["work"] });
    const secretNote = await store.createNote("Private memo", { path: "memos/secret-ev", tags: ["personal"] });

    writeAudioFile(assetsRoot, "2026-12-12/work-ok.m4a");
    writeAudioFile(assetsRoot, "2026-12-12/work-fail.m4a");
    writeAudioFile(assetsRoot, "2026-12-12/secret-ok.m4a");

    // 1. Set up a local webhook receiver and register an attachment.transcribed trigger via /api/triggers!
    const webhookBodies: Array<Record<string, unknown>> = [];
    const webhookServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      async fetch(req) {
        webhookBodies.push((await req.json()) as Record<string, unknown>);
        return Response.json({});
      },
    });

    // 2. Set up a real WS server backed by SubscriptionManager on defaultHookRegistry!
    const manager = new SubscriptionManager(defaultHookRegistry);
    const binding = createSubscribeWsBinding({
      manager,
      authenticate: async (req) => {
        const tok = req.headers.get("authorization")?.replace(/^Bearer\s+/i, "") ?? "";
        if (tok === "tok-admin") return adminAuth();
        if (tok === "tok-work") return scopedWriteAuth(["work"]);
        return { error: Response.json({ error: "unauthorized" }, { status: 401 }) };
      },
      revalidateMs: 0,
    });
    const wsServer: Server<SubscribeWsData> = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, server) {
        const path = new URL(req.url).pathname;
        const v = binding.tryUpgrade(req, server, path);
        if (v.kind === "upgraded") return undefined;
        if (v.kind === "response") return v.response;
        return new Response("not found", { status: 404 });
      },
      websocket: binding.handlers,
    });

    const openSocket = async (token: string): Promise<{ ws: WebSocket; frames: Array<Record<string, unknown>> }> => {
      const frames: Array<Record<string, unknown>> = [];
      const ws = new WebSocket(`ws://127.0.0.1:${wsServer.port}/vault/${VAULT}/api/subscribe`);
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => {
          ws.send(JSON.stringify({ type: "auth", token }));
        };
        ws.onmessage = (ev) => {
          const parsed = JSON.parse(String(ev.data)) as Record<string, unknown>;
          frames.push(parsed);
          if (parsed.type === "snapshot" && parsed.done === true) resolve();
        };
        ws.onerror = (err) => reject(err);
      });
      return { ws, frames };
    };

    const adminSock = await openSocket("tok-admin");
    const workSock = await openSocket("tok-work");

    // Register trigger via HTTP POST /api/triggers with events: ["attachment.transcribed"]
    const trigRes = await handleRoute(
      authedReq(`/api/triggers`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: "on-transcribed",
          events: ["attachment.transcribed"],
          when: { tags: ["work"] },
          action: { webhook: `http://127.0.0.1:${webhookServer.port}/hook` },
        }),
      }),
    );
    expect(trigRes.status).toBe(200);

    const attWorkOk = await store.addAttachment(
      workNote.id,
      "2026-12-12/work-ok.m4a",
      "audio/mp4",
      { transcribe_status: "pending", transcribe_origin: "legacy", transcribe_diarize: "wanted" },
      OWNER,
    );
    const attWorkFail = await store.addAttachment(
      workNote.id,
      "2026-12-12/work-fail.m4a",
      "audio/mp4",
      { transcribe_status: "pending", transcribe_origin: "legacy" },
      OWNER,
    );
    const attSecretOk = await store.addAttachment(
      secretNote.id,
      "2026-12-12/secret-ok.m4a",
      "audio/mp4",
      { transcribe_status: "pending", transcribe_origin: "legacy" },
      OWNER,
    );

    const worker = startTranscriptionWorker({
      vaultList: () => [VAULT],
      getStore: () => store,
      resolveAssetsDir: () => assetsRoot,
      provider: {
        name: "local",
        supportsDiarize: false,
        available: async () => ({ ok: true }),
        transcribe: async (input) => {
          if (input.filename === "work-fail.m4a") {
            throw new TranscriptionError("bad audio", { code: "bad_audio", retriable: false });
          }
          return { text: "transcribed text", audioSeconds: 12.5 };
        },
      },
      pollIntervalMs: 60_000,
    });

    try {
      await worker.tick();
      // Wait for hook microtasks + async webhook HTTP + WS frames to flush.
      await new Promise((r) => setTimeout(r, 150));
      await defaultHookRegistry.drain();
      await new Promise((r) => setTimeout(r, 50));

      const adminEvents = adminSock.frames.filter((f) => f.type === "attachment.transcribed");
      const workEvents = workSock.frames.filter((f) => f.type === "attachment.transcribed");

      // Admin sees all 3 events (work done, work failed, secret done).
      expect(adminEvents).toHaveLength(3);
      const okEvent = adminEvents.find((e) => e.attachment_id === attWorkOk.id)!;
      expect(okEvent).toEqual({
        type: "attachment.transcribed",
        vault: VAULT,
        note_id: workNote.id,
        note_path: "memos/work-ev",
        attachment_id: attWorkOk.id,
        path: "2026-12-12/work-ok.m4a",
        mime_type: "audio/mp4",
        status: "done",
        transcribe_diarize: "wanted",
        audio_seconds: 12.5,
        source: "worker",
      });

      const failEvent = adminEvents.find((e) => e.attachment_id === attWorkFail.id)!;
      expect(failEvent).toMatchObject({
        type: "attachment.transcribed",
        vault: VAULT,
        note_id: workNote.id,
        attachment_id: attWorkFail.id,
        status: "failed",
        audio_seconds: null,
      });

      // Work-scoped socket receives ONLY work events — NEVER the personal note's event!
      expect(workEvents.map((e) => e.attachment_id).sort()).toEqual([attWorkOk.id, attWorkFail.id].sort());
      expect(workEvents.some((e) => e.attachment_id === attSecretOk.id)).toBe(false);

      // Webhook trigger (when: { tags: ["work"] }) fired for BOTH work done and work failed, NOT personal!
      expect(webhookBodies).toHaveLength(2);
      expect(webhookBodies.map((b) => b.status).sort()).toEqual(["done", "failed"]);
      const hookOk = webhookBodies.find((b) => b.attachment_id === attWorkOk.id)!;
      expect(hookOk).toMatchObject({
        trigger: "on-transcribed",
        event: "attachment.transcribed",
        vault: VAULT,
        note_id: workNote.id,
        note_path: "memos/work-ev",
        attachment_id: attWorkOk.id,
        path: "2026-12-12/work-ok.m4a",
        mime_type: "audio/mp4",
        status: "done",
        transcribe_diarize: "wanted",
        audio_seconds: 12.5,
      });

      // A write-back's own event reaches live subscribers but not the trigger (no enricher loop).
      const wb = await handleRoute(
        authedReq(`/api/notes/${workNote.id}/attachments/${attWorkOk.id}/transcript`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ text: "Enriched words." }),
        }),
      );
      expect(wb.status).toBe(200);
      await new Promise((r) => setTimeout(r, 100));
      await defaultHookRegistry.drain();
      expect(webhookBodies).toHaveLength(2);
      expect(
        adminSock.frames.some((f) => f.type === "attachment.transcribed" && f.source === "writeback"),
      ).toBe(true);
    } finally {
      adminSock.ws.close();
      workSock.ws.close();
      await worker.stop();
      manager.shutdown();
      wsServer.stop(true);
      webhookServer.stop(true);
    }
  });
});

describe("T-701 C6 §4.3: PUT /api/notes/:id/attachments/:attachmentId/transcript write-back route", () => {
  test("updates segments, transcript, note body, clears 'wanted' to 'done', replaces duplicates cleanly, and emits event", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("![[memo.m4a]]\n\nPlain local transcript.", {
      path: "memos/enrich-me",
      tags: ["work"],
    });
    const audioRel = "2026-12-12/memo.m4a";
    writeAudioFile(assetsRoot, audioRel);
    const att = await store.addAttachment(
      note.id,
      audioRel,
      "audio/mp4",
      {
        transcribe_status: "done",
        transcribe_engine: "local",
        transcribe_diarize: "wanted",
        transcript: "Plain local transcript.",
      },
      OWNER,
    );

    const emitted: AttachmentTranscribedEvent[] = [];
    const unsub = defaultHookRegistry.onAttachmentTranscribed({
      name: "test-writeback-listener",
      handler: (ev) => {
        emitted.push(ev);
      },
    });

    try {
      // First write-back via /api/notes/:id/attachments/:attachmentId/transcript
      const res1 = await handleRoute(
        authedReq(`/api/notes/${note.id}/attachments/${att.id}/transcript`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            text: "Hello Bob. Hi Alice.",
            duration: 9.5,
            language: "en",
            engine: "pyannote-enricher",
            model: "diarize-v3",
            speakers: ["Alice", "Bob"],
            segments: [
              { start: 0, end: 4.5, text: "Hello Bob.", speaker: "Alice" },
              { start: 5.0, end: 9.5, text: "Hi Alice.", speaker: "Bob" },
            ],
          }),
        }),
      );
      expect(res1.status).toBe(200);
      const updated = (await res1.json()) as { metadata: Record<string, unknown> };
      expect(updated.metadata.transcribe_status).toBe("done");
      expect(updated.metadata.transcribe_diarize).toBe("done");
      expect(updated.metadata.transcribe_engine).toBe("pyannote-enricher");
      expect(updated.metadata.transcribe_model).toBe("diarize-v3");
      expect(updated.metadata.transcript).toBe("Hello Bob. Hi Alice.");
      expect(updated.metadata.transcript_segments).toEqual({
        path: `${audioRel}.transcript.json`,
        count: 2,
        speakers: ["Alice", "Bob"],
      });

      // Plain local transcript replaced in place with speaker turns, embed preserved!
      const updatedNote = await store.getNote(note.id);
      expect(updatedNote?.content).toBe("![[memo.m4a]]\n\n**Alice:** Hello Bob.\n\n**Bob:** Hi Alice.");

      // Second write-back via /api/records/:id/attachments/:attachmentId/transcript replaces cleanly (no duplicate rows!)
      const res2 = await handleRoute(
        authedReq(`/api/records/${note.id}/attachments/${att.id}/transcript`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            segments: [
              { start: 0, end: 4.5, text: "Hello Robert.", speaker: "Alice" },
              { start: 5.0, end: 9.5, text: "Hi Alice.", speaker: "Robert" },
            ],
            engine: "pyannote-enricher",
            model: "diarize-v3.1",
          }),
        }),
      );
      expect(res2.status).toBe(200);

      // Exactly 2 rows total on the note: audio + 1 derived segments row (no duplicates!).
      const allAtts = await store.getAttachments(note.id);
      expect(allAtts).toHaveLength(2);
      const derivedAtt = allAtts.find((a) => a.metadata?.role === "transcript-segments")!;
      expect(derivedAtt.path).toBe(`${audioRel}.transcript.json`);
      const onDisk = JSON.parse(readFileSync(join(assetsRoot, derivedAtt.path), "utf8"));
      expect(onDisk.model).toBe("diarize-v3.1");
      expect(onDisk.speakers).toEqual(["Alice", "Robert"]);

      // The second write-back replaces the first run's speaker turns in the body: one copy, not two.
      expect((await store.getNote(note.id))?.content).toBe(
        "![[memo.m4a]]\n\n**Alice:** Hello Robert.\n\n**Robert:** Hi Alice.",
      );

      await new Promise((r) => setTimeout(r, 30));
      await defaultHookRegistry.drain();
      expect(emitted).toHaveLength(2);
      expect(emitted[0]).toMatchObject({
        vault: VAULT,
        note_id: note.id,
        attachment_id: att.id,
        status: "done",
        transcribe_diarize: "done",
        audio_seconds: 9.5,
        source: "writeback",
      });

      // Deleting the audio attachment deletes the segments row made from it (and its file).
      const del = await handleRoute(
        authedReq(`/api/notes/${note.id}/attachments/${att.id}`, { method: "DELETE" }),
      );
      expect(del.status).toBe(204);
      expect(await store.getAttachments(note.id)).toHaveLength(0);
      await new Promise((r) => setTimeout(r, 30));
      expect(existsSync(join(assetsRoot, `${audioRel}.transcript.json`))).toBe(false);
    } finally {
      unsub();
    }
  });

  test("answers 409 while pending; a text-only write-back drops the earlier segments", async () => {
    const { store, assetsRoot } = setupVault();
    const note = await store.createNote("![[m.m4a]]\n\nOld words.", { path: "memos/text-only" });
    const audioRel = "2026-12-12/m.m4a";
    writeAudioFile(assetsRoot, audioRel);
    const att = await store.addAttachment(note.id, audioRel, "audio/mp4", { transcribe_status: "pending" }, OWNER);
    const put = (body: unknown) =>
      handleRoute(
        authedReq(`/api/notes/${note.id}/attachments/${att.id}/transcript`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    const pending = await put({ text: "Too early." });
    expect(pending.status).toBe(409);
    expect(((await pending.json()) as { error_type: string }).error_type).toBe("transcription_pending");

    await store.setAttachmentMetadata(att.id, { transcribe_status: "done", transcript: "Old words." }, OWNER);
    expect((await put({ segments: [{ start: 0, end: 1, text: "Old words.", speaker: "Ann" }] })).status).toBe(200);
    expect((await store.getAttachments(note.id)).some((a) => a.metadata?.role === "transcript-segments")).toBe(true);

    const res = await put({ text: "Corrected words." });
    expect(res.status).toBe(200);
    const meta = ((await res.json()) as { metadata: Record<string, unknown> }).metadata;
    expect(meta.transcript).toBe("Corrected words.");
    expect(meta.transcript_segments).toBeUndefined();
    expect((await store.getAttachments(note.id)).map((a) => a.id)).toEqual([att.id]);
    expect((await store.getNote(note.id))?.content).toBe("![[m.m4a]]\n\nCorrected words.");
  });

  test("segments-only write-back fills the failure marker; replace matches whole paragraphs only", async () => {
    const { store, assetsRoot } = setupVault();
    writeAudioFile(assetsRoot, "2026-12-12/f.m4a");
    writeAudioFile(assetsRoot, "2026-12-12/y.m4a");
    const failed = await store.createNote("![[f.m4a]]\n\n_Transcription unavailable._", { path: "memos/failed" });
    const attF = await store.addAttachment(failed.id, "2026-12-12/f.m4a", "audio/mp4", { transcribe_status: "failed" }, OWNER);
    const yes = await store.createNote("![[y.m4a]]\n\nYes.\n\nThen I wrote Yes.", { path: "memos/yes" });
    const attY = await store.addAttachment(yes.id, "2026-12-12/y.m4a", "audio/mp4", { transcribe_status: "done", transcript: "Yes." }, OWNER);
    const put = (noteId: string, attId: string, body: unknown) =>
      handleRoute(
        authedReq(`/api/notes/${noteId}/attachments/${attId}/transcript`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    expect((await put(failed.id, attF.id, { segments: [{ start: 0, end: 1, text: "hello" }] })).status).toBe(200);
    expect((await store.getNote(failed.id))?.content).toBe("![[f.m4a]]\n\nhello");
    expect((await put(yes.id, attY.id, { text: "Yes, sure." })).status).toBe(200);
    expect((await store.getNote(yes.id))?.content).toBe("![[y.m4a]]\n\nYes, sure.\n\nThen I wrote Yes.");

    // CRLF bodies still match; a diarize:false row keeps a plain body and stays "off".
    writeAudioFile(assetsRoot, "2026-12-12/c.m4a");
    const crlf = await store.createNote("![[c.m4a]]\r\n\r\nOld words.\r\n", { path: "memos/crlf" });
    const attC = await store.addAttachment(crlf.id, "2026-12-12/c.m4a", "audio/mp4", { transcribe_status: "done", transcript: "Old words.", transcribe_diarize: "off" }, OWNER);
    const res = await put(crlf.id, attC.id, { segments: [{ start: 0, end: 1, text: "New words.", speaker: "SPEAKER_00" }] });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { metadata: Record<string, unknown> }).metadata.transcribe_diarize).toBe("off");
    expect((await store.getNote(crlf.id))?.content).toBe("![[c.m4a]]\r\n\r\nNew words.\r\n");
  });

  test("a write-back that names no engine records 'external', not the earlier run's engine (R3-P2-08); it replaces a partial run's kept words whole (R3-P2-05)", async () => {
    const { store, assetsRoot } = setupVault();
    writeAudioFile(assetsRoot, "2026-12-12/e.m4a");
    const kept = "First words.\n\n_Transcription incomplete: earlier words kept; retry to finish._";
    const note = await store.createNote(`![[e.m4a]]\n\n${kept}`, { path: "memos/engine" });
    const att = await store.addAttachment(note.id, "2026-12-12/e.m4a", "audio/mp4", {
      transcribe_status: "failed", transcribe_partial: true, transcript: "First words.", transcribe_engine: "http", transcribe_partial_body: "First words.",
    }, OWNER);
    const res = await handleRoute(
      authedReq(`/api/notes/${note.id}/attachments/${att.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "First words. And the rest." }),
      }),
    );
    expect(res.status).toBe(200);
    const meta = ((await res.json()) as { metadata: Record<string, unknown> }).metadata;
    expect(meta.transcribe_engine).toBe("external");
    expect(meta.transcribe_partial_body).toBeUndefined();
    expect((await store.getNote(note.id))?.content).toBe("![[e.m4a]]\n\nFirst words. And the rest.");
  });

  test("refuses non-recordings and empty text; a shared audio file gets its own segments path; delete spares client rows", async () => {
    const { store, assetsRoot } = setupVault();
    const noteA = await store.createNote("A", { path: "memos/shared-a" });
    const noteB = await store.createNote("B", { path: "memos/shared-b" });
    const rel = "2026-12-12/shared.m4a";
    writeAudioFile(assetsRoot, rel);
    const done = { transcribe_status: "done" };
    const attA = await store.addAttachment(noteA.id, rel, "audio/mp4", done, OWNER);
    const attB = await store.addAttachment(noteB.id, rel, "audio/mp4", done, OWNER);
    writeFileSync(join(assetsRoot, "2026-12-12/pic.png"), "png");
    const pic = await store.addAttachment(noteA.id, "2026-12-12/pic.png", "image/png", {}, OWNER);
    const put = (noteId: string, attId: string, body: unknown) =>
      handleRoute(
        authedReq(`/api/notes/${noteId}/attachments/${attId}/transcript`, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );

    expect((await put(noteA.id, pic.id, { text: "hi" })).status).toBe(400);
    expect((await put(noteA.id, attA.id, { text: "  " })).status).toBe(400);

    const seg = (speaker: string) => ({ segments: [{ start: 0, end: 1, text: "Hi.", speaker }] });
    expect((await put(noteA.id, attA.id, seg("Ann"))).status).toBe(200);
    expect((await put(noteB.id, attB.id, seg("Bea"))).status).toBe(200);
    const aSeg = (await store.getAttachments(noteA.id)).find((r) => r.metadata?.role === "transcript-segments")!;
    const bSeg = (await store.getAttachments(noteB.id)).find((r) => r.metadata?.role === "transcript-segments")!;
    expect(aSeg.path).toBe(`${rel}.transcript.json`);
    expect(bSeg.path).toBe(`${rel}.${attB.id}.transcript.json`);
    expect(aSeg.metadata?.transcript_of).toBe(attA.id);
    expect(JSON.parse(readFileSync(join(assetsRoot, aSeg.path), "utf8")).speakers).toEqual(["Ann"]);
    expect(JSON.parse(readFileSync(join(assetsRoot, bSeg.path), "utf8")).speakers).toEqual(["Bea"]);

    // A client's own row that happens to carry `transcript_of` survives deleting the audio.
    writeFileSync(join(assetsRoot, "2026-12-12/notes.pdf"), "pdf");
    const clientRow = await store.addAttachment(noteA.id, "2026-12-12/notes.pdf", "application/pdf", { transcript_of: attA.id }, OWNER);
    await store.deleteAttachment(noteA.id, attA.id, OWNER);
    expect((await store.getAttachments(noteA.id)).map((r) => r.id).sort()).toEqual([pic.id, clientRow.id].sort());
  });

  test("PATCH /api/vault transcription.diarize: null clears the vault setting", async () => {
    const { vaultConfig, store } = setupVault();
    const patch = (config: unknown) =>
      handleVault(
        new Request(`http://127.0.0.1/vault/${VAULT}/api/vault`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ config }),
        }),
        store,
        vaultConfig,
        () => writeVaultConfig(vaultConfig),
      );
    expect((await patch({ transcription: { diarize: "auto" } })).status).toBe(200);
    expect(readVaultConfig(VAULT)?.transcription?.diarize).toBe("auto");
    const cleared = await patch({ transcription: { diarize: null } });
    expect(cleared.status).toBe(200);
    expect(readVaultConfig(VAULT)?.transcription).toBeUndefined();
  });

  test("enforces validation (400), unknown note/attachment (404), write scope (403), and tag-scope isolation", async () => {
    const { store, assetsRoot } = setupVault();
    const workNote = await store.createNote("Work", { path: "memos/scope-work", tags: ["work"] });
    const privNote = await store.createNote("Private", { path: "memos/scope-priv", tags: ["personal"] });
    writeAudioFile(assetsRoot, "2026-12-12/w.m4a");
    writeAudioFile(assetsRoot, "2026-12-12/p.m4a");
    const workAtt = await store.addAttachment(workNote.id, "2026-12-12/w.m4a", "audio/mp4", {}, OWNER);
    const privAtt = await store.addAttachment(privNote.id, "2026-12-12/p.m4a", "audio/mp4", {}, OWNER);

    // 400 on invalid body
    const badBody = await handleRoute(
      authedReq(`/api/notes/${workNote.id}/attachments/${workAtt.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ duration: -5 }),
      }),
    );
    expect(badBody.status).toBe(400);

    // 404 on unknown note
    const badNote = await handleRoute(
      authedReq(`/api/notes/nonexistent/attachments/${workAtt.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      }),
    );
    expect(badNote.status).toBe(404);

    // 404 on attachment belonging to a different note
    const crossAtt = await handleRoute(
      authedReq(`/api/notes/${workNote.id}/attachments/${privAtt.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hi" }),
      }),
    );
    expect(crossAtt.status).toBe(404);

    // 403 on read-only API key (legacy key with scope: "read")
    const { generateApiKey, hashKey } = await import("./config.ts");
    const { fullKey: readKey, keyId } = generateApiKey();
    const cfg = readVaultConfig(VAULT)!;
    cfg.api_keys.push({
      id: keyId,
      label: "reader",
      scope: "read",
      key_hash: hashKey(readKey),
      created_at: new Date().toISOString(),
    });
    writeVaultConfig(cfg);

    const readRes = await handleRoute(
      new Request(`http://127.0.0.1:1940/vault/${VAULT}/api/notes/${workNote.id}/attachments/${workAtt.id}/transcript`, {
        method: "PUT",
        headers: {
          authorization: `Bearer ${readKey}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ text: "should be refused" }),
      }),
    );
    expect(readRes.status).toBe(403);

    // 403 when non-admin write token tries to write transcript onto a skill note
    const skillNote = await store.createNote("# Skill", {
      path: "skills/demo",
      tags: ["parachute/skill"],
      metadata: { description: "demo skill" },
      skillAuthority: "caller-may",
    });
    writeAudioFile(assetsRoot, "2026-12-12/sk.m4a");
    const skillAtt = await store.addAttachment(skillNote.id, "2026-12-12/sk.m4a", "audio/mp4", {}, OWNER);
    const { handleNotes } = await import("./routes.ts");
    const skillRefusal = await handleNotes(
      new Request(`http://127.0.0.1/notes/${skillNote.id}/attachments/${skillAtt.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "hijack" }),
      }),
      store,
      `/${skillNote.id}/attachments/${skillAtt.id}/transcript`,
      VAULT,
      { allowed: null, raw: null },
      { actor: "writer", via: "api", maySkills: false },
    );
    expect(skillRefusal.status).toBe(403);

    // Tag-scoped write token cannot write transcript to an out-of-scope note (404 no-oracle, unmutated)
    const outOfScopeRes = await handleNotes(
      new Request(`http://127.0.0.1/notes/${privNote.id}/attachments/${privAtt.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "leaked" }),
      }),
      store,
      `/${privNote.id}/attachments/${privAtt.id}/transcript`,
      VAULT,
      { allowed: new Set(["work"]), raw: ["work"] },
      { actor: "scoped", via: "api", maySkills: false },
    );
    expect(outOfScopeRes.status).toBe(404);
    expect((await store.getAttachment(privAtt.id))?.metadata?.transcript).toBeUndefined();

    // Tag-scoped write token CAN write transcript to an in-scope note
    const inScopeRes = await handleNotes(
      new Request(`http://127.0.0.1/notes/${workNote.id}/attachments/${workAtt.id}/transcript`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "in scope ok" }),
      }),
      store,
      `/${workNote.id}/attachments/${workAtt.id}/transcript`,
      VAULT,
      { allowed: new Set(["work"]), raw: ["work"] },
      { actor: "scoped", via: "api", maySkills: false },
    );
    expect(inScopeRes.status).toBe(200);
    expect((await store.getAttachment(workAtt.id))?.metadata?.transcript).toBe("in scope ok");
  });
});
