/**
 * Resolve-and-pin for push endpoints (T-668 Phase 2.3). A push endpoint is a URL a device hands the hub; the hub
 * POSTs to it. Without a guard that is a server-side request forgery: a "device" whose endpoint names a loopback or
 * private address has the hub call into its own network.
 *
 * So, before an endpoint is stored and again before every push: resolve its host name, refuse it when ANY address is
 * loopback, private, link-local, CGNAT, unique-local, multicast or otherwise not on the public internet, and then
 * connect to the address just checked (never re-resolve: a DNS answer that changes between check and connect is the
 * rebinding attack). TLS still verifies the certificate against the host name (`tls.serverName`), and no redirect is
 * followed.
 *
 * The one way past the address check is the owner's list of trusted push hosts (`PARACHUTE_TRUSTED_PUSH_HOSTS`,
 * comma-separated host names; parachute.yaml `push.trusted_hosts`), for a push server on the owner's own network,
 * such as a self-hosted ntfy on a tailnet. Exact host names only, no wildcards.
 */
import { lookup } from "node:dns/promises";
import { BlockList, isIP } from "node:net";

export type Resolver = (host: string) => Promise<{ address: string; family: number }[]>;

/** DNS, given at most 5 seconds: a resolver that hangs must not hold a delivery. */
const systemResolver: Resolver = async (host) => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      lookup(host, { all: true, verbatim: true }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("dns timeout")), 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
};

/** The owner's trusted push hosts, lowercased. */
export function trustedPushHosts(env: NodeJS.ProcessEnv = process.env): Set<string> {
  const raw = env.PARACHUTE_TRUSTED_PUSH_HOSTS ?? "";
  return new Set(
    raw
      .split(",")
      .map((h) => h.trim().toLowerCase().replace(/\.$/, ""))
      .filter((h) => h.length > 0),
  );
}

/** Every range that is not the public internet. An IPv4 range also catches its IPv4-mapped IPv6 form (::ffff:a.b.c.d). */
const BLOCKED = (() => {
  const b = new BlockList();
  for (const [net, bits] of [
    ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
    ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
    ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
  ] as const) b.addSubnet(net, bits, "ipv4");
  for (const [net, bits] of [
    ["::", 128], ["::1", 128], ["::", 96] /* IPv4-compatible */, ["64:ff9b::", 96] /* NAT64 */, ["64:ff9b:1::", 48],
    ["100::", 64], ["2001:db8::", 32], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
  ] as const) b.addSubnet(net, bits, "ipv6");
  return b;
})();

/** Whether `ip` is an address on the public internet (not loopback, private, link-local, CGNAT, ULA, …). */
export function isPublicAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (fam === 0) return false;
  return !BLOCKED.check(ip.replace(/%.*$/, ""), fam === 6 ? "ipv6" : "ipv4");
}

export interface PinnedTarget {
  url: URL;
  /** The host name as written (lowercased), for the Host header and the TLS server name. */
  host: string;
  /** The address checked, which the connection goes to. */
  address: string;
  family: 4 | 6;
}

export type PinResult = { ok: true; target: PinnedTarget } | { ok: false; code: "invalid_endpoint" | "endpoint_unresolvable" | "endpoint_private"; message: string };

/**
 * Check an endpoint URL and resolve it to one address to connect to. Every address the name resolves to must be
 * public, unless the host is one the owner trusts.
 */
export async function resolvePushEndpoint(
  endpoint: string,
  opts: { resolve?: Resolver; trusted?: Set<string> } = {},
): Promise<PinResult> {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, code: "invalid_endpoint", message: "endpoint is not a URL" };
  }
  if (url.protocol !== "https:") return { ok: false, code: "invalid_endpoint", message: "endpoint must be https" };
  if (url.username || url.password) return { ok: false, code: "invalid_endpoint", message: "endpoint may not carry credentials" };
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  const trusted = (opts.trusted ?? trustedPushHosts()).has(host);
  let addrs: { address: string; family: number }[];
  if (isIP(host)) {
    addrs = [{ address: host, family: isIP(host) }];
  } else {
    try {
      addrs = await (opts.resolve ?? systemResolver)(host);
    } catch {
      return { ok: false, code: "endpoint_unresolvable", message: `endpoint host ${host} does not resolve` };
    }
  }
  if (addrs.length === 0) return { ok: false, code: "endpoint_unresolvable", message: `endpoint host ${host} does not resolve` };
  if (!trusted && addrs.some((a) => !isPublicAddress(a.address))) {
    return {
      ok: false,
      code: "endpoint_private",
      message: `endpoint host ${host} resolves to a private or local address; the hub's owner can trust it with PARACHUTE_TRUSTED_PUSH_HOSTS`,
    };
  }
  // IPv4 first: a box without an IPv6 route can still reach a push service that lists IPv6 first.
  const first = addrs.find((a) => isIP(a.address) === 4) ?? addrs[0]!;
  return { ok: true, target: { url, host, address: first.address, family: first.family === 6 ? 6 : 4 } };
}

/**
 * POST to a pinned target: the connection goes to the checked address, the Host header and TLS server name are the
 * endpoint's own, and a redirect is returned as is (never followed). `fetchImpl` is for tests.
 */
export async function pinnedPost(
  target: PinnedTarget,
  init: { headers: Record<string, string>; body: Uint8Array; timeoutMs?: number },
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const u = target.url;
  const addr = target.family === 6 ? `[${target.address}]` : target.address;
  const pinned = `https://${addr}${u.port ? `:${u.port}` : ""}${u.pathname}${u.search}`;
  return fetchImpl(pinned, {
    method: "POST",
    headers: { ...init.headers, host: u.host },
    body: init.body as unknown as RequestInit["body"],
    redirect: "manual",
    signal: AbortSignal.timeout(init.timeoutMs ?? 10_000),
    // Bun: verify the certificate against the endpoint's host name, not the address dialed.
    tls: isIP(target.host) ? undefined : { serverName: target.host },
  } as RequestInit);
}
