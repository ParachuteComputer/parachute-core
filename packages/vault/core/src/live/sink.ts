/**
 * Minimal, transport-agnostic sink for serialized live-subscription frames
 * (T-700 Pass 2 PR K-4).
 *
 * Both the self-hosted box (Bun `ServerWebSocket`) and Parachute Cloud
 * (Cloudflare Durable Object Hibernatable WebSocket) implement {@link LiveSink}
 * so snapshot framing and fan-out logic run from one shared, `workerd`-safe
 * engine under `packages/vault/core/src/live/`.
 */

export interface LiveSink {
  /**
   * Deliver one serialized JSON text frame (e.g. `{ type: "upsert", note }` or
   * `{ type: "snapshot", notes, done }`). Returning `false` (or throwing)
   * signals the underlying socket is dead so the hub drops the subscription.
   */
  send(frame: string): boolean | void;

  /** Close the underlying socket/stream. Must be idempotent. */
  close(code?: number, reason?: string): void;
}

/**
 * WebSocket message formatter: `{ type: <event>, ...data }` — the event name
 * becomes the `type` discriminator and the inner payload (`note` / `id` /
 * `notes` / `attachment.transcribed` fields) serializes as-is. The ONE place
 * WS bytes are formatted across both doors.
 */
export function wsFrame(event: string, data: unknown): string {
  const body = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : {};
  return JSON.stringify({ type: event, ...body });
}

/** Minimal structural shape of a WebSocket (Bun `ServerWebSocket`, DO `WebSocket`, or test double). */
export interface WsLike {
  send(data: string): unknown;
  close(code?: number, reason?: string): unknown;
}

/**
 * Wrap any {@link WsLike} WebSocket as a {@link LiveSink}.
 * Sends pre-formatted frames safely (returning `false` on send failure) and
 * closes with `1011 "subscription closed"` when no explicit code is supplied.
 */
export function createWsLiveSink(ws: WsLike): LiveSink {
  return {
    send(frame: string): boolean {
      try {
        ws.send(frame);
        return true;
      } catch {
        return false;
      }
    },
    close(code = 1011, reason = "subscription closed"): void {
      try {
        ws.close(code, reason);
      } catch {
        /* already closing/closed */
      }
    },
  };
}

/** Deliver a serialized frame to a {@link LiveSink}; returns `false` if the sink returned `false` or threw. */
export function sendLiveFrame(sink: LiveSink, frame: string): boolean {
  try {
    return sink.send(frame) !== false;
  } catch {
    return false;
  }
}

/** Close a {@link LiveSink}, swallowing errors if it is already torn down. */
export function closeLiveSink(sink: LiveSink, code?: number, reason?: string): void {
  try {
    sink.close(code, reason);
  } catch {
    /* sink may already be torn down */
  }
}
