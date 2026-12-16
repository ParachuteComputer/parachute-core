// Surface F: files. An app uploads a file, attaches it to a note, and gets the same bytes back; an AI app does the
// same with a ticket it can hand to a shell. Bytes are compared exactly.
import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { accountToken, door, enc, fp, lacks, mcp, mediaType, refusal, rest, runId, safeFetch, shape, token, vaultUrl, type Reply } from "./_door.ts";

const api = rest("write");
const reader = rest("read");
const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
// A real PNG header and random bytes after it: binary that a text decoder would corrupt.
const png = () => new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...randomBytes(4096)]);

async function upload(bytes: Uint8Array, name: string, type: string) {
  const form = new FormData();
  form.set("file", new File([bytes as unknown as BlobPart], name, { type }));
  return api.call("POST", "/api/storage/upload", form);
}

describe("files", () => {
  test("upload, attach to a note, read back the same bytes", async () => {
    const bytes = png();
    const up = await upload(bytes, "map.png", "image/png");
    expect(up.status, up.text.slice(0, 200)).toBe(201);
    expect(up.body.size).toBe(bytes.length);
    fp("files/upload.reply.shape", shape(up.body));
    fp("files/upload.path.form", String(up.body.path).replace(/\d{4}-\d{2}-\d{2}/, "<date>").replace(/[0-9a-f-]{8,}/gi, "<id>"));

    const note = await api.post("/notes", { content: "has a file", path: `${runId("files")}/n` });
    const att = await api.post(`/notes/${note.body.id}/attachments`, { path: up.body.path, mimeType: "image/png" });
    expect(att.status, JSON.stringify(att.body)).toBe(201);
    fp("files/attach.reply.shape", shape(att.body));
    const listed = await reader.get(`/notes/${note.body.id}/attachments`);
    expect(listed.status).toBe(200);
    fp("files/attachments.list.shape", shape(listed.body));
    const withFiles = await reader.get(`/notes/${note.body.id}?include_attachments=true`);
    expect(JSON.stringify(withFiles.body.attachments)).toContain(up.body.path);

    const got = await safeFetch(`${vaultUrl()}/api/storage/${up.body.path}`, { headers: { authorization: `Bearer ${await token("read")}` } });
    expect(got.status).toBe(200);
    expect(sha256(new Uint8Array(await got.arrayBuffer()))).toBe(sha256(bytes));
    fp("files/download.headers", { type: mediaType(got.headers), nosniff: got.headers.get("x-content-type-options"), disposition: (got.headers.get("content-disposition") ?? "").split(";")[0] || null });

    const part = await safeFetch(`${vaultUrl()}/api/storage/${up.body.path}`, { headers: { authorization: `Bearer ${await token("read")}`, range: "bytes=0-7" } });
    fp("files/download.range", { status: part.status, bytes: (await part.arrayBuffer()).byteLength });

    const attId = (Array.isArray(listed.body) ? listed.body : listed.body.attachments)[0].id;
    const det = await api.del(`/notes/${note.body.id}/attachments/${attId}`);
    expect(det.status).toBeLessThan(300);
    fp("files/detach.reply", { status: det.status, shape: shape(det.body) });
  });

  // T-700: the name a file was uploaded under is kept for display, never as a path: its last segment, cleaned. An
  // original_name that isn't a string is refused, and nothing is attached.
  test("an attachment keeps the name it came with, cut to its last segment; a name that isn't a string is refused", async () => {
    const up = await upload(png(), "budget.png", "image/png");
    expect(up.status, up.text.slice(0, 200)).toBe(201);
    const note = await api.post("/notes", { content: "has a named file", path: `${runId("files")}/named` });
    const att = await api.post(`/notes/${note.body.id}/attachments`, { path: up.body.path, mimeType: "image/png", original_name: "../private/Budget 2026.png" });
    expect(att.status, JSON.stringify(att.body)).toBe(201);
    expect(att.body.metadata?.original_name).toBe("Budget 2026.png");
    const withFiles = await reader.get(`/notes/${note.body.id}?include_attachments=true`);
    expect(withFiles.body.attachments.map((a: { metadata?: { original_name?: string } }) => a.metadata?.original_name)).toEqual(["Budget 2026.png"]);
    const bad = await api.post(`/notes/${note.body.id}/attachments`, { path: up.body.path, mimeType: "image/png", original_name: 42 });
    expect(bad.status, JSON.stringify(bad.body)).toBe(400);
    expect(bad.body).toMatchObject({ error_type: "invalid_request", field: "original_name" });
    expect((await reader.get(`/notes/${note.body.id}/attachments`)).body).toHaveLength(1);
  });

  // T-592 S5-1: shipped Parachute Apps attach with a `metadata` object beside the documented keys (their outbox, their
  // applets' vault, the applet kit on the web). A door that refuses it parks every upload those Apps queued for good.
  // The same body on the record door, where 0.9 has one; there the record word `fields` names the same object.
  test("the attach body a shipped Parachute App sends is taken, metadata and all", async () => {
    const is09 = door().release.startsWith("0.9");
    for (const base of is09 ? ["/notes", "/records"] : ["/notes"]) {
      const note = await api.post("/notes", { content: "an app's sketch", path: `${runId("files")}/app${base.slice(1)}` });
      const pic = await upload(png(), "Owl sketch.png", "image/png");
      const att = await api.post(`${base}/${note.body.id}/attachments`, {
        path: pic.body.path,
        mimeType: "image/png",
        original_name: "Owl sketch.png",
        metadata: { name: "Owl sketch.png", width: 640, height: 480 },
      });
      expect({ base, status: att.status, error: att.body?.error_type ?? null }).toEqual({ base, status: 201, error: null });
      const sound = await upload(new Uint8Array(randomBytes(256)), "voice.m4a", "audio/mp4");
      expect(sound.status, sound.text.slice(0, 200)).toBe(201);
      const part = await api.post(`${base}/${note.body.id}/attachments`, {
        path: sound.body.path,
        mimeType: "audio/mp4",
        transcribe: false,
        segment_index: 0,
        metadata: { name: "voice.m4a", seconds: 12 },
      });
      expect({ base, status: part.status, error: part.body?.error_type ?? null }).toEqual({ base, status: 201, error: null });
      const listed = await reader.get(`/notes/${note.body.id}/attachments`);
      expect((Array.isArray(listed.body) ? listed.body : listed.body.attachments).map((a: { path: string }) => a.path).sort()).toEqual([pic.body.path, sound.body.path].sort());
      if (base === "/records") {
        const viaFields = await api.post(`/records/${note.body.id}/attachments`, { path: pic.body.path, mimeType: "image/png", fields: { name: "Owl sketch.png" } });
        expect({ status: viaFields.status, error: viaFields.body?.error_type ?? null }).toEqual({ status: 201, error: null });
      }
    }
  });

  test("a file that could run in a browser is refused; no credential, no file", async () => {
    const svg = await upload(new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'/>"), "x.svg", "image/svg+xml");
    expect(svg.status).toBe(400);
    fp("files/refusal.svg", refusal(svg));
    const html = await upload(new TextEncoder().encode("<html></html>"), "x.html", "text/html");
    expect(html.status).toBe(400);
    const txt = await upload(new TextEncoder().encode("plain text"), "x.txt", "text/plain");
    fp("files/upload.txt", { status: txt.status });
    const md = await upload(new TextEncoder().encode("# md"), "x.md", "text/markdown");
    fp("files/upload.md", { status: md.status });
    const pdf = await upload(new TextEncoder().encode("%PDF-1.4\n%made up\n"), "x.pdf", "application/pdf");
    fp("files/upload.pdf", { status: pdf.status });

    const up = await upload(png(), "y.png", "image/png");
    const anon = await safeFetch(`${vaultUrl()}/api/storage/${up.body.path}`);
    expect(anon.status).toBe(401);
    const missing = await reader.call("GET", `/api/storage/2001-01-01/${runId("no")}.png`);
    expect(missing.status).toBe(404);
    fp("files/refusal.no-such-file", refusal(missing));
    const readerUp = await rest("read").call("POST", "/api/storage/upload", (() => { const f = new FormData(); f.set("file", new File([png() as unknown as BlobPart], "z.png", { type: "image/png" })); return f; })());
    expect(readerUp.status).toBe(403);
  });

  test("an AI app moves a file with tickets: no credential on the upload or the download itself", async () => {
    const c = await mcp("write");
    try {
      const names = (await c.tools()).map((t) => t.name);
      // T-700 K-8: request-attachment-upload is attachment-url's old name: not listed, still callable. Prism's
      // allowlist names request-attachment-download, which stays listed until Prism names attachment-url.
      expect(names).toContain("attachment-url");
      expect(names).not.toContain("request-attachment-upload");
      expect(names).toContain("request-attachment-download");
      const bytes = png();
      const note = await api.post("/notes", { content: "ticketed", path: `${runId("files")}/t` });
      const ticket = await c.call("request-attachment-upload", { note: note.body.id, filename: "ticket.png", mime_type: "image/png", size_bytes: bytes.length });
      fp("files/ticket.upload.result.shape", shape(ticket));
      const url = String(Object.values(ticket).find((v) => typeof v === "string" && /\/tickets\//.test(v)) ?? "");
      expect(url, JSON.stringify(ticket).slice(0, 300)).toContain("/tickets/");
      expect(new URL(url).origin).toBe(door().vaultOrigin);
      const put = await safeFetch(url, { method: ticket.method ?? "PUT", headers: { "content-type": "image/png" }, body: bytes });
      expect(put.status, (await put.clone().text()).slice(0, 200)).toBeLessThan(300);
      fp("files/ticket.upload.spend.shape", shape(await put.json().catch(() => null)));
      const again = await safeFetch(url, { method: ticket.method ?? "PUT", headers: { "content-type": "image/png" }, body: bytes });
      expect(again.status).toBe(404);

      // The model's own way to look at a file: an image comes back as a real image block, text as a window.
      expect(names).toContain("read-attachment");
      const attId = (await reader.get(`/notes/${note.body.id}/attachments`)).body;
      const first = (Array.isArray(attId) ? attId : attId.attachments)[0].id;
      const seen: any = await c.client.callTool({ name: "read-attachment", arguments: { attachment_id: first } });
      fp("files/read-attachment.image", { isError: seen.isError ?? false, blocks: (seen.content ?? []).map((b: any) => b.type), mime: (seen.content ?? []).find((b: any) => b.type === "image")?.mimeType ?? null });
      const image = (seen.content ?? []).find((b: any) => b.type === "image");
      expect(image, JSON.stringify(seen).slice(0, 300)).toBeTruthy();
      expect(sha256(new Uint8Array(Buffer.from(image.data, "base64")))).toBe(sha256(bytes));

      const text = new TextEncoder().encode("line one\nline two\n".repeat(50));
      const tnote = await api.post("/notes", { content: "has text", path: `${runId("files")}/txt` });
      const tup = await upload(text, "notes.txt", "text/plain");
      if (tup.status === 201) {
        const tatt = await api.post(`/notes/${tnote.body.id}/attachments`, { path: tup.body.path, mimeType: "text/plain" });
        const window: any = await c.call("read-attachment", { attachment_id: tatt.body.id, content_offset: 0, content_length: 64 });
        fp("files/read-attachment.text", shape(window));
        expect(String(window.content)).toStartWith("line one");
        // A text window's JSON has a top-level `content` key, which ChatGPT reads as `{}`: it also goes out as
        // structuredContent, the same object (T-456, suites/door/nudge.test.ts). The image reply above carries none (a
        // client that prefers structuredContent would drop the picture); its row has no `content` key today, so this
        // checks the reply, not mcp-result.ts's image guard.
        const raw: any = await c.client.callTool({ name: "read-attachment", arguments: { attachment_id: tatt.body.id, content_offset: 0, content_length: 64 } });
        expect(raw.structuredContent).toEqual(JSON.parse(raw.content[0].text));
        expect(seen.structuredContent).toBeUndefined();
        fp("files/read-attachment.structured", { text: raw.structuredContent !== undefined, image: seen.structuredContent !== undefined });
      }

      const listed = await reader.get(`/notes/${note.body.id}/attachments`);
      const atts = Array.isArray(listed.body) ? listed.body : listed.body.attachments;
      expect(atts.length).toBe(1);
      const down = await c.call("request-attachment-download", { attachment_id: atts[0].id });
      fp("files/ticket.download.result.shape", shape(down));
      const durl = String(Object.values(down).find((v) => typeof v === "string" && /\/tickets\//.test(v)) ?? "");
      const got = await safeFetch(durl);
      expect(got.status).toBe(200);
      expect(sha256(new Uint8Array(await got.arrayBuffer()))).toBe(sha256(bytes));
    } finally {
      await c.close();
    }
  });

  // T-476: an AI whose runtime can't reach the ticket URL (Claude's code sandbox) sends a small file in the call
  // itself, as the MCP file-transfer extension's FileInput. The bytes are checked against their size and SHA-256
  // before anything is stored, so a file copied wrong never lands.
  test.skipIf(lacks("add-attachment"))("an AI stores a small file in the call: checked, then the same bytes come back", async () => {
    const c = await mcp("write");
    try {
      const tools = await c.tools();
      const tool: any = tools.find((t) => t.name === "add-attachment");
      expect(tool, tools.map((t) => t.name).join(",")).toBeTruthy();
      expect(tool.inputSchema.required).toEqual(["record", "file"]);
      // A client that didn't declare the extension sees a FileInput it can fill itself, unmarked.
      expect(tool.inputSchema.properties.file["x-mcp-file"]).toBeUndefined();
      fp("files/add-attachment.schema", tool.inputSchema);
      fp("files/add-attachment.annotations", tool.annotations ?? null);
      expect((await mcp("read").then(async (r) => { try { return (await r.tools()).map((t) => t.name); } finally { await r.close(); } }))).not.toContain("add-attachment");

      const bytes = png();
      const digest = { algorithm: "sha-256", value: createHash("sha256").update(bytes).digest("base64url") };
      const file = { id: "f1", name: "inline.png", mimeType: "image/png", size: bytes.length, digest, data: Buffer.from(bytes).toString("base64") };
      const note = await api.post("/notes", { content: "a file in the call", path: `${runId("files")}/inline` });
      const raw = async (args: Record<string, unknown>) => {
        const r: any = await c.client.callTool({ name: "add-attachment", arguments: args }).catch((e: any) => ({ thrown: { code: e.code, message: String(e.message), data: e.data ?? null } }));
        return r;
      };
      // one way to refuse: an isError result, its error_type and field in structuredContent (a JSON-RPC error would show as thrown)
      const refused = (r: any) => (r.thrown ? { code: r.thrown.code, type: r.thrown.data?.error_type ?? null, field: r.thrown.data?.field ?? null } : { isError: r.isError ?? false, type: r.structuredContent?.error_type ?? null, field: r.structuredContent?.field ?? null });

      // Copied wrong (one base64 character), the wrong size, over the cap, a record that isn't there: refused.
      const typo = file.data.slice(0, 50) + (file.data[50] === "A" ? "B" : "A") + file.data.slice(51);
      const wrong = await raw({ record: note.body.id, file: { ...file, data: typo } });
      fp("files/add-attachment.refusal.digest", refused(wrong));
      expect(JSON.stringify(wrong)).toContain("digest_mismatch");
      const short = await raw({ record: note.body.id, file: { ...file, size: bytes.length + 1 } });
      fp("files/add-attachment.refusal.size", refused(short));
      expect(JSON.stringify(short)).toContain("size_mismatch");
      const big = new Uint8Array(randomBytes(1024 * 1024));
      const over = await raw({ record: note.body.id, file: { ...file, size: big.length, data: Buffer.from(big).toString("base64") } });
      fp("files/add-attachment.refusal.too-large", refused(over));
      expect(JSON.stringify(over)).toContain("inline_too_large");
      const nowhere = await raw({ record: `${runId("files")}/no-such-record`, file });
      fp("files/add-attachment.refusal.no-record", refused(nowhere));
      expect(JSON.stringify(nowhere)).toContain("not_found");
      const listedBefore = await reader.get(`/notes/${note.body.id}/attachments`);
      expect((Array.isArray(listedBefore.body) ? listedBefore.body : listedBefore.body.attachments).length).toBe(0);

      const stored = await c.call("add-attachment", { record: note.body.id, file });
      fp("files/add-attachment.result.shape", shape(stored));
      expect(stored.record).toBe(note.body.id);
      expect(stored.attachment.size).toBe(bytes.length);
      const listed = await reader.get(`/notes/${note.body.id}/attachments`);
      expect((Array.isArray(listed.body) ? listed.body : listed.body.attachments).map((a: any) => a.id)).toEqual([stored.attachment.id]);
      const seen: any = await c.client.callTool({ name: "read-attachment", arguments: { attachment_id: stored.attachment.id } });
      const image = (seen.content ?? []).find((b: any) => b.type === "image");
      expect(image?.mimeType).toBe("image/png");
      expect(sha256(new Uint8Array(Buffer.from(image.data, "base64")))).toBe(sha256(bytes));
    } finally {
      await c.close();
    }
  });

  test.skipIf(door().release !== "0.9.1")(
    "a tag-scoped key cannot attach to an out-of-scope note, steal an out-of-scope file, or escape assets",
    async () => {
      const r = runId("attscope");
      const allowedTag = `open-${r}`;
      const secretTag = `secret-${r}`;
      const admin = rest("admin");
      expect((await admin.put(`/tags/${enc(allowedTag)}`, { description: "in-scope type" })).status).toBeLessThan(300);
      expect((await admin.put(`/tags/${enc(secretTag)}`, { description: "out-of-scope type" })).status).toBeLessThan(300);

      // Mint a write key restricted to `allowedTag`.
      const keyName = `att-${r}`;
      const keyRes = await safeFetch(`${door().issuer}/account/keys`, {
        method: "POST",
        headers: { authorization: `Bearer ${await accountToken()}`, "content-type": "application/json" },
        body: JSON.stringify({ name: keyName, vault: door().vault, can: "write", types: [allowedTag] }),
      });
      expect(keyRes.status, (await keyRes.clone().text()).slice(0, 200)).toBe(201);
      const scopedToken = ((await keyRes.json()) as { token: string }).token;

      async function asScoped(method: string, path: string, body?: unknown): Promise<Reply> {
        const isRaw = body instanceof FormData || body instanceof Uint8Array || typeof body === "string";
        const res = await safeFetch(`${vaultUrl()}${path}`, {
          method,
          headers: {
            authorization: `Bearer ${scopedToken}`,
            ...(body === undefined || isRaw ? {} : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : isRaw ? (body as any) : JSON.stringify(body),
        });
        const text = await res.text();
        let parsed: any = text;
        try {
          parsed = text ? JSON.parse(text) : null;
        } catch {}
        return { status: res.status, body: parsed, headers: res.headers, text };
      }

      // Owner creates an in-scope note, an out-of-scope note, and attaches a secret file to the out-of-scope note.
      const inNote = await api.post("/notes", { content: "visible", path: `${r}/in`, tags: [allowedTag] });
      const outNote = await api.post("/notes", { content: "hidden", path: `${r}/out`, tags: [secretTag] });
      expect(inNote.status).toBe(201);
      expect(outNote.status).toBe(201);

      const secretBytes = png();
      const secretUp = await upload(secretBytes, "secret.png", "image/png");
      expect(secretUp.status).toBe(201);
      expect((await api.post(`/notes/${outNote.body.id}/attachments`, { path: secretUp.body.path, mimeType: "image/png" })).status).toBe(201);

      // Scoped key uploads its own fresh file.
      const ownBytes = png();
      const ownForm = new FormData();
      ownForm.set("file", new File([ownBytes as unknown as BlobPart], "own.png", { type: "image/png" }));
      const ownUp = await asScoped("POST", "/api/storage/upload", ownForm);
      expect(ownUp.status, ownUp.text.slice(0, 200)).toBe(201);

      // 1. Scoped key cannot attach a file to an out-of-scope note (404, reveals nothing).
      const onOutNote = await asScoped("POST", `/api/notes/${outNote.body.id}/attachments`, {
        path: ownUp.body.path,
        mimeType: "image/png",
      });
      expect(onOutNote.status).toBe(404);
      expect(onOutNote.body?.error_type).toBe("not_found");
      fp("files/refusal.attach-out-of-scope-note", refusal(onOutNote));

      // 2. Scoped key cannot steal an out-of-scope note's storage path by attaching it to its own note (T-684 0.1).
      const stealPath = await asScoped("POST", `/api/notes/${inNote.body.id}/attachments`, {
        path: secretUp.body.path,
        mimeType: "image/png",
      });
      expect(stealPath.status).toBe(404);
      expect(stealPath.body?.error_type).toBe("not_found");
      expect(stealPath.body?.field).toBe("path");
      fp("files/refusal.attach-out-of-scope-path", refusal(stealPath));

      // Confirm the secret file remains unreadable to the scoped key and unattached to the in-scope note.
      const readSecret = await safeFetch(`${vaultUrl()}/api/storage/${secretUp.body.path}`, {
        headers: { authorization: `Bearer ${scopedToken}` },
      });
      expect(readSecret.status).toBe(404);
      const inAttsBefore = await reader.get(`/notes/${inNote.body.id}/attachments`);
      expect((Array.isArray(inAttsBefore.body) ? inAttsBefore.body : inAttsBefore.body.attachments).length).toBe(0);

      // 3. Path traversal escaping the assets folder is refused (T-684 0.5).
      const badPath = await asScoped("POST", `/api/notes/${inNote.body.id}/attachments`, {
        path: "../escape.png",
        mimeType: "image/png",
      });
      expect(badPath.status).toBe(400);
      expect(badPath.body?.error_type).toBe("invalid_path");
      fp("files/refusal.attach-invalid-path", refusal(badPath));

      // 4. Positive control: the scoped key CAN attach its own fresh upload to its in-scope note.
      const ownAtt = await asScoped("POST", `/api/notes/${inNote.body.id}/attachments`, {
        path: ownUp.body.path,
        mimeType: "image/png",
      });
      expect(ownAtt.status, ownAtt.text.slice(0, 200)).toBe(201);
      const gotOwn = await safeFetch(`${vaultUrl()}/api/storage/${ownUp.body.path}`, {
        headers: { authorization: `Bearer ${scopedToken}` },
      });
      expect(gotOwn.status).toBe(200);
      expect(sha256(new Uint8Array(await gotOwn.arrayBuffer()))).toBe(sha256(ownBytes));
    },
  );
});
