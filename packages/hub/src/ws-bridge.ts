/**
 * Bun-native WebSocket upgrade bridge (H1, surface-runtime design §"Hub work
 * items").
 *
 * The hub's HTTP proxy is fetch-based, and WebSocket upgrades don't traverse
 * fetch — so until now the route table simply couldn't forward them (the
 * hub-server docstring acknowledged it). This module is the transport half of
 * the fix: when `hub-server.ts` accepts an upgrade for a service mount whose
 * module DECLARES the capability (`websocket: true` on its services.json row
 * or module.json — deny-by-default), it calls `server.upgrade(req, { data })`
 * with a {@link WsBridgeData} payload, and these handlers pipe frames
 * bidirectionally between the client socket and a Bun WebSocket client
 * connected to the upstream daemon (same path, loopback).
 *
 * Scope discipline: this is TRANSPORT, not features —
 *
 *   - The upstream connect carries the substrate trust headers (H2:
 *     X-Parachute-Layer / X-Parachute-Client-IP) plus the client's own
 *     headers (cookie, authorization) so the module authenticates the
 *     connection itself; the hub adds no WS-level auth of its own beyond the
 *     route gates that ran BEFORE the upgrade (publicExposure cloak,
 *     audience gate).
 *   - Subprotocol negotiation (`Sec-WebSocket-Protocol`) is NOT forwarded in
 *     v1 — none of the in-design consumers (y-websocket / Hocuspocus manual
 *     pumping) require it; forwarding it correctly needs a negotiation
 *     round-trip the first real consumer can motivate.
 *   - Backpressure is a blunt cap, not flow control: when either side's
 *     buffered amount exceeds {@link DEFAULT_MAX_BUFFERED_BYTES}, the bridge
 *     closes BOTH sides (1011). A slow consumer should reconnect rather than
 *     let the hub buffer unboundedly.
 *   - Admission control is upstream of this module (hub#649): the gate in
 *     `maybeUpgradeWebSocket` enforces per-client-IP + total connection caps
 *     (defaults 32 / 512, env-overridable via PARACHUTE_WS_MAX_PER_IP /
 *     PARACHUTE_WS_MAX_TOTAL — see `ws-connection-caps.ts`) BEFORE
 *     `server.upgrade()`. The bridge's part of the contract is release: the
 *     `close` handler below is the single funnel every accepted socket
 *     passes through, so it invokes {@link WsBridgeData.releaseCap} first
 *     thing — whatever the teardown reason — and the counters churn back to
 *     zero with the sockets.
 *
 * Lifecycle: either side closing tears down the other (close code + reason
 * propagated where the RFC 6455 rules allow), and an upstream connect failure
 * closes the client with 1011. The bridge holds no per-connection state
 * outside `ws.data`, so a dropped socket leaks nothing.
 */

import { randomBytes } from "node:crypto";
import http from "node:http";
import https from "node:https";
import type { ServerWebSocket, WebSocketHandler } from "bun";

/**
 * Default cap on either side's buffered (un-flushed) bytes before the bridge
 * gives up and closes both sockets. 8 MiB comfortably covers CRDT sync bursts
 * (a full Yjs document state vector is typically KBs) while bounding what a
 * slow or stalled consumer can pin in hub memory per connection.
 */
export const DEFAULT_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/**
 * An upstream WebSocket already opened by `dialUpstreamForUpgrade` before the
 * hub upgraded the client socket (P1-6). Buffers any early frames/close/error
 * emitted between upstream `open` and `ws-bridge`'s `open(ws)` attaching so
 * nothing can slip through the handoff window.
 */
export interface PreconnectedUpstream {
  socket: WebSocket;
  earlyMessages: (string | ArrayBuffer)[];
  earlyClose: { code: number; reason: string } | null;
  earlyError: boolean;
  detach(): void;
}

/** Result of dialing the upstream before calling `server.upgrade()`. */
export type UpstreamUpgradeAttempt =
  | { kind: "open"; preconnected: PreconnectedUpstream }
  | { kind: "refused"; response: Response }
  | { kind: "connect_error" };

const DEFAULT_UPSTREAM_DIAL_TIMEOUT_MS = 5_000;
const MAX_REFUSAL_BODY_BYTES = 1024 * 1024;
const REFUSAL_HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

function probeUpstreamUpgradeRefusal(
  upstreamUrl: string,
  upstreamHeaders: Record<string, string>,
  fallbackStatus: number,
  timeoutMs: number,
): Promise<Response> {
  return new Promise<Response>((resolve) => {
    const parsed = new URL(upstreamUrl);
    const req = (parsed.protocol === "wss:" ? https : http).request({
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === "wss:" ? 443 : 80),
      path: `${parsed.pathname}${parsed.search}`,
      method: "GET",
      headers: {
        ...upstreamHeaders,
        connection: "Upgrade",
        upgrade: "websocket",
        "sec-websocket-version": "13",
        "sec-websocket-key": randomBytes(16).toString("base64"),
      },
      timeout: timeoutMs,
    });
    let settled = false;
    const finish = (res: Response) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    req.on("response", (res) => {
      const status = res.statusCode ?? fallbackStatus;
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        if (total >= MAX_REFUSAL_BODY_BYTES) return;
        const take = chunk.subarray(0, MAX_REFUSAL_BODY_BYTES - total);
        chunks.push(take);
        total += take.length;
      });
      res.on("end", () => {
        const headers = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (val === undefined) continue;
          if (REFUSAL_HOP_BY_HOP_HEADERS.has(key.toLowerCase())) continue;
          if (Array.isArray(val)) {
            for (const v of val) headers.append(key, v);
          } else {
            headers.set(key, val);
          }
        }
        headers.delete("content-length");
        finish(new Response(Buffer.concat(chunks), { status, headers }));
      });
      res.on("error", () => finish(new Response(null, { status })));
    });
    req.on("upgrade", (_res, socket) => {
      socket.destroy();
      finish(new Response(null, { status: fallbackStatus }));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(new Response(null, { status: fallbackStatus }));
    });
    req.on("error", () => finish(new Response(null, { status: fallbackStatus })));
    req.end();
  });
}

/**
 * Dial the upstream WebSocket BEFORE upgrading the client socket so that an
 * HTTP 4xx/5xx refusal from the upstream (for example the vault's `400
 * invalid_query` on `snapshot=bogus`, `401`, `403`, `404`, `503`) is returned
 * directly to the client with its exact HTTP status, headers, and body instead
 * of upgrading to `101` and immediately closing with `1011 upstream error`.
 */
export function dialUpstreamForUpgrade(
  upstreamUrl: string,
  upstreamHeaders: Record<string, string>,
  opts: { timeoutMs?: number } = {},
): Promise<UpstreamUpgradeAttempt> {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_UPSTREAM_DIAL_TIMEOUT_MS;
  return new Promise<UpstreamUpgradeAttempt>((resolve) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(upstreamUrl, { headers: upstreamHeaders } as unknown as string[]);
    } catch {
      resolve({ kind: "connect_error" });
      return;
    }
    socket.binaryType = "arraybuffer";

    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupHandshake();
      closeQuietly(() => socket.close(1000, ""));
      resolve({ kind: "connect_error" });
    }, timeoutMs);
    (timer as { unref?: () => void }).unref?.();

    const onOpen = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupHandshake();

      const earlyMessages: (string | ArrayBuffer)[] = [];
      const preconnected: PreconnectedUpstream = {
        socket,
        earlyMessages,
        earlyClose: null,
        earlyError: false,
        detach() {
          socket.removeEventListener("message", onEarlyMessage);
          socket.removeEventListener("close", onEarlyClose);
          socket.removeEventListener("error", onEarlyError);
        },
      };
      const onEarlyMessage = (ev: MessageEvent) => {
        earlyMessages.push(ev.data as string | ArrayBuffer);
      };
      const onEarlyClose = (ev: CloseEvent) => {
        preconnected.earlyClose = { code: ev.code, reason: ev.reason };
      };
      const onEarlyError = () => {
        preconnected.earlyError = true;
      };
      socket.addEventListener("message", onEarlyMessage);
      socket.addEventListener("close", onEarlyClose);
      socket.addEventListener("error", onEarlyError);

      resolve({ kind: "open", preconnected });
    };

    const onError = (ev: Event) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupHandshake();
      const rawMessage = (ev as unknown as { message?: unknown }).message;
      const message = typeof rawMessage === "string" ? rawMessage : "";
      const m = /Expected 101 status code:\s*(\d{3})/.exec(message);
      const status = m ? Number(m[1]) : 0;
      if (status >= 400 && status < 600) {
        void probeUpstreamUpgradeRefusal(upstreamUrl, upstreamHeaders, status, timeoutMs).then(
          (response) => resolve({ kind: "refused", response }),
        );
        return;
      }
      resolve({ kind: "connect_error" });
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupHandshake();
      resolve({ kind: "connect_error" });
    };

    const cleanupHandshake = () => {
      socket.removeEventListener("open", onOpen);
      socket.removeEventListener("error", onError);
      socket.removeEventListener("close", onClose);
    };

    socket.addEventListener("open", onOpen);
    socket.addEventListener("error", onError);
    socket.addEventListener("close", onClose);
  });
}

/**
 * Per-connection payload attached at `server.upgrade(req, { data })` time by
 * the hub's dispatch (which already ran the route gates). Everything the
 * bridge needs to dial the upstream — it never re-derives routing or trust.
 */
export interface WsBridgeData {
  /** Absolute ws:// URL of the upstream daemon (same path + query, loopback). */
  upstreamUrl: string;
  /**
   * Headers presented on the upstream connect: the client's own headers
   * (minus hop-by-hop + WS handshake headers, which the Bun client re-mints)
   * plus the H2 substrate trust stamps.
   */
  upstreamHeaders: Record<string, string>;
  /**
   * Releases this connection's slot in the connection-cap accounting
   * (hub#649) — attached by the acquire site in `maybeUpgradeWebSocket`,
   * invoked by the `close` handler. Self-disarming (safe to call more than
   * once). Optional so handler-level unit tests that fake `ws.data` don't
   * have to care about caps.
   */
  releaseCap?: () => void;
  /**
   * Pre-connected upstream WebSocket opened before `server.upgrade()` (P1-6).
   * Consumed once by `open(ws)` so the bridge avoids opening a second upstream
   * connection on the happy path.
   */
  preconnectedUpstream?: PreconnectedUpstream;
  /** Internal bridge state — attached by `open()`, owned by this module. */
  _bridge?: BridgeState;
}

interface BridgeState {
  upstream: WebSocket;
  /** Client frames received while the upstream is still CONNECTING. */
  pending: (string | Uint8Array)[];
  pendingBytes: number;
  /** Set once either side initiated teardown — makes close idempotent. */
  closed: boolean;
}

export interface WsBridgeOptions {
  /** Override the buffered-bytes cap (tests use a tiny value). */
  maxBufferedBytes?: number;
  /** Test seam for the upstream WebSocket constructor. */
  connectUpstream?: (url: string, headers: Record<string, string>) => WebSocket;
  logger?: Pick<Console, "warn">;
}

/**
 * RFC 6455: only codes 1000–4999 may be sent on the wire, and 1004/1005/1006/
 * 1015 are reserved (never sent). A close event surfacing one of those (e.g.
 * 1006 abnormal closure) is re-mapped to a no-code close, which the peer
 * observes as 1005.
 */
function sendableCloseCode(code: number | undefined): number | undefined {
  if (code === undefined) return undefined;
  if (code < 1000 || code > 4999) return undefined;
  if (code === 1004 || code === 1005 || code === 1006 || code === 1015) return undefined;
  return code;
}

/** Close reasons are capped at 123 bytes on the wire (RFC 6455 §5.5.1). */
function trimReason(reason: string | undefined): string {
  if (!reason) return "";
  // Trim by UTF-8 byte length, not string length.
  let out = reason;
  while (Buffer.byteLength(out, "utf8") > 123) out = out.slice(0, -1);
  return out;
}

function closeQuietly(close: () => void): void {
  try {
    close();
  } catch {
    // Already closed / closing — teardown is best-effort by design.
  }
}

/** Tear down both sides exactly once. */
function closeBoth(
  ws: ServerWebSocket<WsBridgeData>,
  state: BridgeState,
  code: number,
  reason: string,
): void {
  if (state.closed) return;
  state.closed = true;
  closeQuietly(() => state.upstream.close(sendableCloseCode(code), trimReason(reason)));
  closeQuietly(() => ws.close(sendableCloseCode(code), trimReason(reason)));
}

function frameBytes(frame: string | Uint8Array | ArrayBuffer): number {
  if (typeof frame === "string") return Buffer.byteLength(frame, "utf8");
  return frame instanceof ArrayBuffer ? frame.byteLength : frame.byteLength;
}

/**
 * Build the Bun.serve `websocket` handler set implementing the bridge. One
 * handler object serves every bridged connection; per-connection state lives
 * on `ws.data`.
 */
export function createWsBridgeHandlers(opts: WsBridgeOptions = {}): WebSocketHandler<WsBridgeData> {
  const cap = opts.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
  const logger = opts.logger ?? console;
  const connect =
    opts.connectUpstream ??
    ((url: string, headers: Record<string, string>) =>
      // Bun's WebSocket client accepts custom headers (a Bun extension over
      // the WHATWG constructor) — this is what carries the H2 trust stamps +
      // the client's cookies/authorization to the upstream daemon.
      new WebSocket(url, { headers } as unknown as string[]));

  return {
    open(ws) {
      const pre = ws.data.preconnectedUpstream;
      ws.data.preconnectedUpstream = undefined;
      let upstream: WebSocket;
      if (pre) {
        pre.detach();
        upstream = pre.socket;
      } else {
        try {
          upstream = connect(ws.data.upstreamUrl, ws.data.upstreamHeaders);
        } catch (err) {
          logger.warn(
            `[ws-bridge] upstream connect threw for ${ws.data.upstreamUrl}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
          closeQuietly(() => ws.close(1011, "upstream connect failed"));
          return;
        }
        upstream.binaryType = "arraybuffer";
      }
      const state: BridgeState = { upstream, pending: [], pendingBytes: 0, closed: false };
      ws.data._bridge = state;

      upstream.addEventListener("open", () => {
        if (state.closed) {
          closeQuietly(() => upstream.close(1000, ""));
          return;
        }
        for (const frame of state.pending) upstream.send(frame);
        state.pending = [];
        state.pendingBytes = 0;
      });

      upstream.addEventListener("message", (ev: MessageEvent) => {
        if (state.closed) return;
        const data = ev.data as string | ArrayBuffer;
        ws.send(typeof data === "string" ? data : new Uint8Array(data));
        // Backpressure: the client isn't draining what the upstream sends.
        if (ws.getBufferedAmount() > cap) {
          closeBoth(ws, state, 1011, "bridge backpressure cap exceeded");
        }
      });

      upstream.addEventListener("close", (ev: CloseEvent) => {
        if (state.closed) return;
        state.closed = true;
        closeQuietly(() => ws.close(sendableCloseCode(ev.code), trimReason(ev.reason)));
      });

      upstream.addEventListener("error", () => {
        // A connect refusal (upstream not listening) surfaces here before
        // any close event. Tear down the client; the close listener above is
        // a no-op afterwards thanks to the `closed` latch.
        closeBoth(ws, state, 1011, "upstream error");
      });

      if (pre) {
        for (const data of pre.earlyMessages) {
          if (state.closed) break;
          ws.send(typeof data === "string" ? data : new Uint8Array(data));
          if (ws.getBufferedAmount() > cap) {
            closeBoth(ws, state, 1011, "bridge backpressure cap exceeded");
            break;
          }
        }
        if (!state.closed) {
          if (pre.earlyError) {
            closeBoth(ws, state, 1011, "upstream error");
          } else if (pre.earlyClose) {
            state.closed = true;
            closeQuietly(() =>
              ws.close(
                sendableCloseCode(pre.earlyClose!.code),
                trimReason(pre.earlyClose!.reason),
              ),
            );
          }
        }
      }
    },

    message(ws, message) {
      const state = ws.data._bridge;
      if (!state || state.closed) return;
      const frame: string | Uint8Array =
        typeof message === "string" ? message : new Uint8Array(message);
      const { upstream } = state;
      if (upstream.readyState === WebSocket.OPEN) {
        upstream.send(frame);
        // Backpressure: the upstream isn't draining what the client sends.
        if (upstream.bufferedAmount > cap) {
          closeBoth(ws, state, 1011, "bridge backpressure cap exceeded");
        }
      } else if (upstream.readyState === WebSocket.CONNECTING) {
        state.pending.push(frame);
        state.pendingBytes += frameBytes(frame);
        if (state.pendingBytes > cap) {
          closeBoth(ws, state, 1011, "bridge backpressure cap exceeded");
        }
      }
      // CLOSING / CLOSED: drop the frame — teardown is already in flight.
    },

    close(ws, code, reason) {
      // Connection-cap release FIRST (hub#649) — before the bridge-state
      // early-returns, because this callback fires even for sockets whose
      // upstream connect threw in open() (no `_bridge` attached) and is the
      // one teardown funnel every accepted socket passes through. The
      // closure latches, so re-entry is harmless.
      ws.data.releaseCap?.();
      // A socket that closed before open() took its pre-dialed upstream: close that one too, or the vault keeps an
      // idle subscribe socket holding one of its slots.
      const pre = ws.data.preconnectedUpstream;
      if (pre) {
        ws.data.preconnectedUpstream = undefined;
        pre.detach();
        closeQuietly(() => pre.socket.close(1000, ""));
      }
      // Client → upstream close propagation. Bun 1.3.13 delivered the
      // close CODE but an empty `reason` on this callback; Bun 1.4
      // forwards the reason. The bridge already passes both through.
      // Upstream → client (the close listener in open()) has always
      // carried both.
      const state = ws.data._bridge;
      if (!state || state.closed) return;
      state.closed = true;
      closeQuietly(() => state.upstream.close(sendableCloseCode(code), trimReason(reason)));
    },
  };
}
