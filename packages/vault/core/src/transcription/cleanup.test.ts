import { describe, expect, test } from "bun:test";
import {
  cleanupTranscript,
  resolveCleanupEndpointUrl,
} from "./cleanup.ts";

describe("resolveCleanupEndpointUrl", () => {
  test("normalizes bare host, /v1 base, and full completions URL", () => {
    expect(resolveCleanupEndpointUrl(undefined)).toBeUndefined();
    expect(resolveCleanupEndpointUrl("   ")).toBeUndefined();
    expect(resolveCleanupEndpointUrl("http://127.0.0.1:11434")).toBe(
      "http://127.0.0.1:11434/v1/chat/completions",
    );
    expect(resolveCleanupEndpointUrl("https://api.openai.com/v1/")).toBe(
      "https://api.openai.com/v1/chat/completions",
    );
    expect(resolveCleanupEndpointUrl("https://api.groq.com/openai/v1")).toBe(
      "https://api.groq.com/openai/v1/chat/completions",
    );
    expect(resolveCleanupEndpointUrl("http://localhost:8080/v1/chat/completions")).toBe(
      "http://localhost:8080/v1/chat/completions",
    );
  });
});

describe("cleanupTranscript", () => {
  test("returns raw unchanged with cleaned=false when endpoint URL is unset", async () => {
    let called = false;
    const res = await cleanupTranscript("um hello world", {
      fetchImpl: (async () => {
        called = true;
        throw new Error("should not fetch");
      }) as typeof fetch,
    });
    expect(called).toBe(false);
    expect(res.text).toBe("um hello world");
    expect(res.raw).toBe("um hello world");
    expect(res.cleaned).toBe(false);
    expect(res.fallbackReason).toBe("disabled");
  });

  test("runs chat completions and returns cleaned text when faithfulness guard passes", async () => {
    let seenUrl = "";
    let seenAuth: string | null = null;
    let seenBody: any = null;

    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seenUrl = String(input);
      seenAuth = new Headers(init?.headers).get("Authorization");
      seenBody = JSON.parse(String(init?.body));
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: "I think we should ship it today." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }) as typeof fetch;

    const res = await cleanupTranscript("um i think uh we should ship it today", {
      url: "https://llm.example.test/v1",
      token: "sk-test-token",
      model: "gpt-4o-mini",
      fetchImpl,
    });

    expect(seenUrl).toBe("https://llm.example.test/v1/chat/completions");
    expect(seenAuth).toBe("Bearer sk-test-token");
    expect(seenBody.model).toBe("gpt-4o-mini");
    expect(seenBody.temperature).toBe(0);
    expect(seenBody.messages).toHaveLength(2);
    expect(seenBody.messages[1]).toEqual({
      role: "user",
      content: "um i think uh we should ship it today",
    });

    expect(res.cleaned).toBe(true);
    expect(res.text).toBe("I think we should ship it today.");
    expect(res.raw).toBe("um i think uh we should ship it today");
    expect(res.faithfulness?.ok).toBe(true);
    expect(res.faithfulness?.removedFillers).toEqual(["um", "uh"]);
  });

  test("falls back to raw with cleaned=false when faithfulness guard rejects hallucinated/altered output", async () => {
    const warnings: unknown[] = [];
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: "I think we should launch the rocket today." } }],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      )) as typeof fetch;

    const raw = "i think we should ship the build today";
    const res = await cleanupTranscript(raw, {
      url: "http://127.0.0.1:11434",
      fetchImpl,
      logger: { warn: (...args) => warnings.push(args) },
    });

    expect(res.cleaned).toBe(false);
    expect(res.text).toBe(raw);
    expect(res.raw).toBe(raw);
    expect(res.fallbackReason).toBe("faithfulness_rejected");
    expect(res.faithfulness?.ok).toBe(false);
    expect(res.faithfulness?.reason).toBe("word_altered");
    expect(warnings.length).toBe(1);
  });

  test("falls back to raw on HTTP 5xx, network error, or malformed response without throwing", async () => {
    const raw = "hello world";

    const httpErr = await cleanupTranscript(raw, {
      url: "http://127.0.0.1:11434",
      fetchImpl: (async () => new Response("upstream down", { status: 503 })) as typeof fetch,
      logger: { warn: () => {} },
    });
    expect(httpErr).toMatchObject({ text: raw, raw, cleaned: false, fallbackReason: "http_error" });

    const netErr = await cleanupTranscript(raw, {
      url: "http://127.0.0.1:11434",
      fetchImpl: (async () => {
        throw new Error("ECONNREFUSED");
      }) as typeof fetch,
      logger: { warn: () => {} },
    });
    expect(netErr).toMatchObject({ text: raw, raw, cleaned: false, fallbackReason: "network_error" });

    const badJson = await cleanupTranscript(raw, {
      url: "http://127.0.0.1:11434",
      fetchImpl: (async () => new Response("not json", { status: 200 })) as typeof fetch,
      logger: { warn: () => {} },
    });
    expect(badJson).toMatchObject({ text: raw, raw, cleaned: false, fallbackReason: "invalid_response" });

    const missingChoices = await cleanupTranscript(raw, {
      url: "http://127.0.0.1:11434",
      fetchImpl: (async () =>
        new Response(JSON.stringify({ choices: [] }), { status: 200 })) as typeof fetch,
      logger: { warn: () => {} },
    });
    expect(missingChoices).toMatchObject({
      text: raw,
      raw,
      cleaned: false,
      fallbackReason: "invalid_response",
    });
  });

  test("a caller's abort ends a slow cleanup request at once and falls back to raw", async () => {
    const stop = new AbortController();
    const started = Date.now();
    const pending = cleanupTranscript("um hello world", {
      url: "http://127.0.0.1:9",
      timeoutMs: 60_000,
      signal: stop.signal,
      fetchImpl: ((_url: string, init: RequestInit) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("aborted")));
        })) as unknown as typeof fetch,
    });
    setTimeout(() => stop.abort(), 20);
    const res = await pending;
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res.cleaned).toBe(false);
    expect(res.text).toBe("um hello world");
    expect(res.fallbackReason).toBe("network_error");
  });
});
