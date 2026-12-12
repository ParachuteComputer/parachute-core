/**
 * Box live-query subscription adapter over `packages/vault/core/src/live/`
 * (T-700 Pass 2 PR K-4).
 *
 * Wires the process-wide `defaultHookRegistry` (with the box's one-macrotask
 * re-read for REST/MCP post-update tag writes, scope gap 7) and `vault.yaml`
 * `private_tags` resolution (`boxPrivateTagsHost`) into the shared,
 * `workerd`-safe {@link LiveHub} engine behind {@link LiveSink}.
 */

import type {
  AttachmentTranscribedEvent,
  HookEvent,
  NoteHookPayload,
} from "../core/src/hooks.ts";
import { defaultHookRegistry } from "../core/src/hooks.ts";
import type { LiveMatcher } from "../core/src/live-match.ts";
import {
  DEFAULT_MAX_BUFFERED_EVENTS,
  DEFAULT_MAX_SUBSCRIPTIONS_PER_VAULT,
  LiveHub,
  wsFrame,
  type LiveSink,
  type LiveSubscriptionHandle,
  type RegisterLiveSubscriptionArgs,
  type WsLike,
} from "../core/src/live/index.ts";
import type { Store } from "../core/src/types.ts";
import { boxPrivateTagsHost } from "./tag-scope.ts";
import { getVaultNameForStore } from "./vault-store.ts";

export {
  DEFAULT_MAX_SUBSCRIPTIONS_PER_VAULT,
  DEFAULT_MAX_BUFFERED_EVENTS,
  wsFrame,
  type LiveSink,
  type WsLike,
};

/**
 * Legacy `(event, data)` sink interface retained for existing box tests and
 * callers; new code (including `ws-server.ts`) talks directly to {@link LiveSink}.
 */
export interface SubscriptionSink {
  send(event: string, data: unknown): boolean;
  /** Close the underlying stream/socket (teardown). Idempotent. */
  close(code?: number, reason?: string): void;
}

/** WebSocket sink: renders `(event, data)` to a `{ type, ...data }` message and sends it on the socket. */
export class WsSink implements SubscriptionSink {
  constructor(private readonly ws: WsLike) {}
  send(event: string, data: unknown): boolean {
    return this.sendRaw(wsFrame(event, data));
  }
  sendRaw(frame: string): boolean {
    try {
      this.ws.send(frame);
      return true;
    } catch {
      return false;
    }
  }
  close(code = 1011, reason = "subscription closed"): void {
    try {
      this.ws.close(code, reason);
    } catch {
      /* already closing/closed */
    }
  }
  /** Expose this socket as a {@link LiveSink} without re-parsing JSON frames. */
  asLiveSink(): LiveSink {
    return {
      send: (frame: string) => this.sendRaw(frame),
      close: (code?: number, reason?: string) => this.close(code, reason),
    };
  }
}

function adaptSubscriptionSink(sink: SubscriptionSink): LiveSink {
  if (sink instanceof WsSink) return sink.asLiveSink();
  return {
    send(frame: string): boolean {
      const parsed = JSON.parse(frame) as Record<string, unknown>;
      const { type, ...rest } = parsed;
      return sink.send(String(type ?? ""), rest);
    },
    close(code?: number, reason?: string): void {
      sink.close(code, reason);
    },
  };
}

export type SubscriptionHandle = LiveSubscriptionHandle;

export class SubscriptionManager {
  private readonly hub: LiveHub;
  private hooksRegistered = false;
  private unregisters: Array<() => void> = [];
  private readonly resolveVault: (store: Store) => string | undefined;

  constructor(
    private readonly registry = defaultHookRegistry,
    opts: { maxPerVault?: number; resolveVault?: (store: Store) => string | undefined } = {},
  ) {
    this.hub = new LiveHub({ maxPerVault: opts.maxPerVault });
    this.resolveVault = opts.resolveVault ?? getVaultNameForStore;
  }

  /** Active subscription count for a vault (for the cap check + tests). */
  countForVault(vaultName: string): number {
    return this.hub.countForVault(vaultName);
  }

  /** The configured per-vault concurrent-subscription cap. */
  get maxSubscriptionsPerVault(): number {
    return this.hub.maxSubscriptionsPerVault;
  }

  /** True iff a new subscription on this vault would be under the cap. */
  hasCapacity(vaultName: string): boolean {
    return this.hub.hasCapacity(vaultName);
  }

  /** Total active subscriptions (tests / diagnostics). */
  get size(): number {
    return this.hub.size;
  }

  /** Register a subscription backed by a {@link LiveSink} directly (zero frame re-parse). */
  registerLive(args: RegisterLiveSubscriptionArgs): SubscriptionHandle | null {
    const countsTowardCap = args.countsTowardCap ?? true;
    if (countsTowardCap && !this.hub.hasCapacity(args.vaultName)) return null;
    this.ensureHooks();
    return this.hub.register(args);
  }

  /**
   * Register a subscription backed by the legacy {@link SubscriptionSink}
   * `(event, data)` shape. Delegates straight into {@link LiveHub}.
   */
  register(args: {
    vaultName: string;
    matcher: LiveMatcher;
    tagScopeAllowed: Set<string> | null;
    tagScopeRaw: string[] | null;
    sink: SubscriptionSink;
    heldIds?: Iterable<string>;
    maxBuffered?: number;
    lean?: boolean;
    tracksFlush?: boolean;
    countsTowardCap?: boolean;
    grant?: string | null;
    skillsPin?: string | null;
  }): SubscriptionHandle | null {
    return this.registerLive({
      ...args,
      sink: adaptSubscriptionSink(args.sink),
    });
  }

  /** A grant ended in a vault (`grants-api.ts`): every subscription under it closes now. */
  closeGrant(vaultName: string, grant: string): number {
    return this.hub.closeGrant(vaultName, grant);
  }

  /** Lazily register the broad post-commit hooks (once per manager). */
  private ensureHooks(): void {
    if (this.hooksRegistered) return;
    this.hooksRegistered = true;
    // Scope gap 7: wait one macrotask, then read the note again. A REST PATCH
    // or an MCP update-note applies `tags` add/remove AFTER the update that
    // fires this hook, so the hook's own read can see the tags from before.
    const onNoteEvent = (event: HookEvent) => async (payload: NoteHookPayload, store: Store) => {
      await new Promise<void>((resolve) => setImmediate(resolve));
      const fresh = event === "deleted" ? payload : ((await store.getNote(payload.id)) ?? payload);
      this.dispatch(event, fresh, store);
    };
    // NO `when` — a subscription must see all events to detect set-exit.
    this.unregisters.push(
      this.registry.onNote({ name: "live-subscribe:created", event: "created", handler: onNoteEvent("created") }),
      this.registry.onNote({ name: "live-subscribe:updated", event: "updated", handler: onNoteEvent("updated") }),
      this.registry.onNote({ name: "live-subscribe:deleted", event: "deleted", handler: onNoteEvent("deleted") }),
      this.registry.onAttachmentTranscribed({
        name: "live-subscribe:attachment.transcribed",
        handler: async (payload, store) => {
          await this.dispatchAttachmentTranscribed(payload, store);
        },
      }),
    );
  }

  private async dispatchAttachmentTranscribed(
    payload: AttachmentTranscribedEvent,
    store: Store,
  ): Promise<void> {
    const vaultName = this.resolveVault(store);
    if (!vaultName) return;
    await this.hub.dispatchAttachmentTranscribed(payload, store, {
      vaultName,
      privateTags: boxPrivateTagsHost(store),
    });
  }

  private dispatch(event: HookEvent, payload: NoteHookPayload, store: Store): void {
    const vaultName = this.resolveVault(store);
    if (!vaultName) return; // store not tracked → can't scope; drop safely
    this.hub.dispatchNoteEvent(event, payload, store, {
      vaultName,
      privateTags: boxPrivateTagsHost(store),
    });
  }

  /** Tear down all hooks + close all streams. For shutdown / tests. */
  shutdown(): void {
    for (const u of this.unregisters) u();
    this.unregisters = [];
    this.hooksRegistered = false;
    this.hub.closeAll();
  }
}

/** Process-wide manager — shared like `defaultHookRegistry`. */
export const subscriptionManager = new SubscriptionManager();
