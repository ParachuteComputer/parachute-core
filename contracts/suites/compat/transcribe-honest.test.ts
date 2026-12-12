// T-701 (B12): Capture and Uni's intake importer send `transcribe: true` with every recording. A vault that says it
// can't transcribe (no engine, or a broken one) must answer that at once, on the attachment and in the note, rather
// than leave "Transcript pending" forever. Box only: the candidate here runs with no transcription engine, so it is
// the "can't" side; `transcription.enabled` in vault info is read first so the rule holds on any box.
import { expect, test } from "bun:test";
import { mcp, pass, rest, runId, safeFetch, services } from "../lib.ts";

const s = services();
const memo = new Uint8Array(64);

async function upload(token: string): Promise<string> {
  const form = new FormData();
  form.append("file", new File([memo], "memo.webm", { type: "audio/webm" }));
  const up = await safeFetch(`${s.vaultViaHub}/api/storage/upload`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: form });
  expect(up.status).toBeLessThan(300);
  return (await up.json()).path;
}

test("asked to transcribe, a vault that can't says so at once: no recording is left pending (REST attach and ticket)", async () => {
  const token = await pass({ level: "write" });
  const api = rest(s.vaultViaHub, token);
  const can = (await api.get("/vault")).body?.transcription?.enabled === true;

  const check = async (noteId: string, how: string) => {
    const l = await api.get(`/notes/${noteId}/attachments`);
    const [att] = (Array.isArray(l.body) ? l.body : l.body.attachments) as any[];
    const meta = att?.metadata ?? {};
    if (can) {
      expect(["pending", "processing", "done", "failed"], `${how}: ${JSON.stringify(meta)}`).toContain(meta.transcribe_status);
      return;
    }
    expect(meta.transcribe_status, `${how}: ${JSON.stringify(meta)}`).toBe("failed");
    expect(["missing_provider", "engine_broken"], how).toContain(meta.transcribe_error_code);
    expect(String(meta.transcribe_error ?? ""), how).not.toBe("");
    expect((await api.get(`/notes/${noteId}`)).body?.content ?? "", how).not.toContain("_Transcript pending._");
    // T-701 P1-9: asking again doesn't pretend. A retry the engine can't run is refused, not "202 queued".
    const retry = await api.post(`/notes/${noteId}/retry-transcription`, {});
    expect(retry.status, `${how} retry: ${JSON.stringify(retry.body)}`).toBe(409);
    expect(["missing_provider", "engine_broken"], `${how} retry`).toContain(retry.body?.code);
    const after = await api.get(`/notes/${noteId}/attachments`);
    const [again] = (Array.isArray(after.body) ? after.body : after.body.attachments) as any[];
    expect(again?.metadata?.transcribe_status, `${how} retry`).toBe("failed");
  };

  const note = await api.post("/notes", { content: "_Transcript pending._", path: `${runId("transcribe")}/memo` });
  const att = await api.post(`/notes/${note.body.id}/attachments`, { path: await upload(token), mimeType: "audio/webm", transcribe: true });
  expect(att.status, JSON.stringify(att.body)).toBe(201);
  await check(note.body.id, "REST attach");

  const c = await mcp(`${s.vaultViaHub}/mcp`, token);
  try {
    const tnote = await api.post("/notes", { content: "_Transcript pending._", path: `${runId("transcribe")}/memo-ticket` });
    const ticket: any = await c.call("request-attachment-upload", { note: tnote.body.id, filename: "memo.webm", mime_type: "audio/webm", size_bytes: memo.length, transcribe: true });
    const url = String(Object.values(ticket).find((v) => typeof v === "string" && /\/tickets\//.test(v)) ?? "");
    expect(url, JSON.stringify(ticket).slice(0, 300)).toContain("/tickets/");
    const put = await safeFetch(url, { method: ticket.method ?? "PUT", headers: { "content-type": "audio/webm" }, body: memo });
    expect(put.status, (await put.clone().text()).slice(0, 200)).toBeLessThan(300);
    await check(tnote.body.id, "ticket upload");
  } finally {
    await c.close();
  }
});
