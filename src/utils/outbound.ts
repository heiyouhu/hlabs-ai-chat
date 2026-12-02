import { lookup } from 'node:dns/promises';
import type { LookupAddress } from 'node:dns';
import { isIP } from 'net';
import { Agent, fetch as undiciFetch, type Dispatcher } from 'undici';
import { config } from '../config.js';
import { isPrivateIp } from './validation.js';

interface CacheEntry {
  allowed: boolean;
  expires: number;
}

const TTL_MS = 60_000;
const CACHE_MAX = 512;
/** DNS resolution deadline — a stalled resolver must not hang the request. */
const DNS_LOOKUP_TIMEOUT_MS = 5_000;
const cache = new Map<string, CacheEntry>();
const inflightLookup = new Map<string, Promise<GateRun>>();

/** Shared result of one DNS vetting run (inflight-deduped per hostname). */
interface GateRun {
  error: 'baseUrl 域名解析失败' | 'baseUrl 指向不允许的地址' | null;
  addresses: string[] | null;
}

/** Injectable resolver (test hook) — null means "use the real lookup". */
let lookupOverride: ((hostname: string) => Promise<string[] | null>) | null = null;

/** Test override for the operator's trusted-provider list (see `isTrustedHost`). */
let trustedHostsOverride: Set<string> | null = null;

function normalizeHost(host: string): string {
  return host.trim().toLowerCase().replace(/\.$/, '');
}

/**
 * Hosts the operator declared trusted (`HLABS_TRUSTED_PROVIDER_HOSTS`): the DNS
 * vetting below is skipped for them.
 *
 * Exists because a local proxy in fake-IP mode (Clash / Surge / mihomo) answers
 * every query with an address from 198.18.0.0/15, which the checks reject — so
 * the app answered its own configured provider with `baseUrl 指向不允许的地址`
 * and no turn could start. In that setup the resolved address is not the
 * destination (the proxy is), which makes resolve-then-block meaningless for
 * that host and only that host.
 *
 * Deliberately a per-host opt-in rather than a blanket "also allow reserved
 * ranges": the default posture is unchanged, and naming a host is the operator
 * stating that they configured this provider themselves.
 */
function isTrustedHost(hostname: string): boolean {
  const hosts = trustedHostsOverride ?? config.trustedProviderHosts;
  return hosts.has(normalizeHost(hostname));
}

function pruneCache(now = Date.now()): void {
  for (const [key, entry] of cache) {
    if (entry.expires <= now) cache.delete(key);
  }
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function isPrivateAddress(address: string): boolean {
  // dns lookup returns "127.0.0.1" / "::1" / "::ffff:x.x.x.x" — reuse the literal check
  return isPrivateIp(address);
}

/** A resolved address on the loopback range (127/8, ::1, v4-mapped 127/8). */
function isLoopbackAddress(address: string): boolean {
  const value = address.toLowerCase();
  if (/^127(\.\d{1,3}){3}$/.test(value)) return true;
  if (value === '::1') return true;
  if (value.startsWith('::ffff:')) return /^127(\.\d{1,3}){3}$/.test(value.slice(7));
  return false;
}

/** The one legitimate way a provider URL resolves to loopback: a localhost-family
 *  name (local Ollama/LM Studio), the same rule the Host guard uses. */
function isLocalhostName(hostname: string): boolean {
  return /^localhost\.?$/.test(hostname) || /\.localhost\.?$/.test(hostname);
}

/**
 * Resolve a hostname with a deadline. Resolves to null on failure or timeout —
 * both mean "cannot vouch for this host".
 */
function lookupAddresses(hostname: string): Promise<string[] | null> {
  if (lookupOverride) return lookupOverride(hostname);
  const query = lookup(hostname, { all: true }).then(
    (entries) => entries.map((entry) => entry.address),
    () => null
  );
  const timeout = new Promise<null>((resolve) => {
    const timer = setTimeout(() => resolve(null), DNS_LOOKUP_TIMEOUT_MS);
    timer.unref();
  });
  return Promise.race([query, timeout]);
}

// ── DNS pinning (SSRF TOCTOU depth) ───────────────────────────────────────
// The gate vets a hostname's addresses at check time; the actual fetch would
// re-resolve DNS, so a rebinding resolver could still land the connection on
// a private address. Pinned fetches go through one shared dispatcher whose
// DNS layer only ever returns addresses this process has vetted.

interface VettedEntry {
  addresses: string[];
  expires: number;
}

const VETTED_MAX = 512;
const vetted = new Map<string, VettedEntry>();
let pinnedAgent: Agent | null = null;

function pruneVetted(now = Date.now()): void {
  for (const [key, entry] of vetted) {
    if (entry.expires <= now) vetted.delete(key);
  }
  while (vetted.size > VETTED_MAX) {
    const oldest = vetted.keys().next().value;
    if (oldest === undefined) break;
    vetted.delete(oldest);
  }
}

type LookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | LookupAddress[],
  family?: number
) => void;

/**
 * Fail-closed DNS for pinned fetches: no vetted entry (or an expired one)
 * means the request did not go through the gate right before dialing —
 * refuse to resolve rather than falling back to the OS resolver.
 */
export function pinnedLookup(
  hostname: string,
  options: { all?: boolean },
  callback: LookupCallback
): void {
  const entry = vetted.get(hostname);
  if (!entry || entry.expires <= Date.now()) {
    const err: NodeJS.ErrnoException = new Error(`no vetted DNS entry for ${hostname}`);
    err.code = 'ENOTFOUND';
    // address is ignored when err is set, but LookupFunction requires it.
    callback(err, options?.all ? [] : '');
    return;
  }
  const list = entry.addresses.map((address) => ({
    address,
    family: address.includes(':') ? 6 : 4,
  }));
  if (options?.all) {
    callback(null, list);
    return;
  }
  callback(null, list[0].address, list[0].family);
}

function getPinnedAgent(): Agent {
  if (!pinnedAgent) {
    pinnedAgent = new Agent({
      connect: { lookup: pinnedLookup },
      keepAliveTimeout: 30_000,
    });
  }
  return pinnedAgent;
}

export interface UrlGateResult {
  error: string | null;
  /** Dispatcher pinning DNS to the vetted addresses (hostnames only; IP
   *  literals and empty baseUrl fetch without pinning). */
  dispatcher: Dispatcher | undefined;
}

/** Node's own fetch, captured before anything can replace it. */
const nodeGlobalFetch = globalThis.fetch;

/**
 * Fetch that carries a DNS-pinned dispatcher, routing it through the same
 * `undici` build that minted the Agent.
 *
 * `assertUrlAllowedWithPin` builds its Agent from the npm `undici` package, but
 * the global `fetch` is Node's own vendored undici and refuses a **per-request**
 * dispatcher from another copy with `UND_ERR_INVALID_ARG`. (The global
 * `setGlobalDispatcher` path is symbol-shared and does interoperate — which is
 * how this stayed hidden.) Without this helper every pinned outbound request —
 * chat, title, memory, embeddings, the model catalog and the Code-mode model
 * sync — failed at the transport layer as a bare "fetch failed", and the mocked
 * test doubles never touch real transport.
 *
 * A replaced `globalThis.fetch` wins: that replacement is the transport this
 * process intends to use (test doubles, instrumentation) and needs no pinning.
 * Requests without a dispatcher always keep the global fetch.
 */
export function outboundFetch(
  url: string,
  init: RequestInit & { dispatcher?: Dispatcher }
): Promise<Response> {
  if (!init.dispatcher) return fetch(url, init);
  // One explicit signature: the two implementations declare incompatible (but
  // structurally equivalent) RequestInit types, and only this shape passes here.
  const transport = (globalThis.fetch === nodeGlobalFetch
    ? undiciFetch
    : globalThis.fetch) as unknown as (u: string, i: RequestInit) => Promise<Response>;
  return transport(url, init);
}

/**
 * Reject base URLs that resolve to private / link-local / cloud-metadata
 * addresses, even when the literal is hidden behind a DNS name (SSRF guard),
 * and return a DNS-pinned dispatcher for the follow-up fetch.
 *
 * Only DENY results are cached (an "allowed" verdict must never become an
 * allow-pass for a later request — addresses are re-vetted and re-pinned
 * per request instead). Fetches that pass the dispatcher skip the OS
 * resolver entirely, closing the check-vs-connect TOCTOU documented in
 * README for unpinned callers.
 */
export async function assertUrlAllowedWithPin(baseUrl: string): Promise<UrlGateResult> {
  if (!baseUrl.trim()) return { error: null, dispatcher: undefined }; // server default provider (trusted config)

  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    return { error: 'baseUrl 无效', dispatcher: undefined };
  }

  // WHATWG URL keeps IPv6 brackets on hostname ("[::1]"). Strip them so
  // literals are recognized below; otherwise "[::1]" would be treated as a
  // hostname and rejected as "域名解析失败" even though the sync layer already
  // allows loopback IPv6.
  const normalized = hostname.replace(/^\[(.*)\]$/, '$1');
  // Operator-trusted provider hosts bypass the vetting below (`isTrustedHost`).
  // Checked before the literal branch: a trusted host is a name, and skipping
  // here must not hand a literal a free pass.
  if (isIP(normalized) === 0 && isTrustedHost(normalized)) {
    return { error: null, dispatcher: undefined };
  }
  // IP literals: vet directly (defense-in-depth — the sync layer already
  // rejects private literals, but never pass one through if it slipped). No
  // DNS lookup — and no pinning — is needed for literals.
  if (isIP(normalized) !== 0) {
    return {
      error: isPrivateIp(normalized) ? 'baseUrl 指向不允许的地址' : null,
      dispatcher: undefined,
    };
  }

  const cached = cache.get(normalized);
  if (cached && cached.expires > Date.now() && !cached.allowed) {
    return { error: `baseUrl 指向不允许的地址（${normalized}）`, dispatcher: undefined };
  }

  const inflight = inflightLookup.get(normalized);
  const pending =
    inflight ??
    (() => {
      const run = (async () => {
        const addresses = await lookupAddresses(normalized);
        if (addresses === null || addresses.length === 0) {
          return { error: 'baseUrl 域名解析失败' as const, addresses: null };
        }
        // The 127.0.0.1 exemption inside isPrivateIp exists for the literal
        // branch above (a hand-configured local Ollama). Applied to DNS
        // answers it let any public-looking hostname that resolves to
        // loopback straight through the gate — so a resolved loopback address
        // is rejected unless the NAME itself is a localhost-family name.
        const loopbackAllowed = isLocalhostName(normalized);
        if (
          addresses.some(
            (entry) => (!loopbackAllowed && isLoopbackAddress(entry)) || isPrivateAddress(entry)
          )
        ) {
          return { error: 'baseUrl 指向不允许的地址' as const, addresses: null };
        }
        return { error: null, addresses };
      })();
      inflightLookup.set(normalized, run);
      void run.finally(() => {
        if (inflightLookup.get(normalized) === run) inflightLookup.delete(normalized);
      });
      return run;
    })();

  const result = await pending;
  if (result.error) {
    pruneCache();
    cache.set(normalized, { allowed: false, expires: Date.now() + TTL_MS });
    return { error: result.error, dispatcher: undefined };
  }
  const now = Date.now();
  pruneVetted(now);
  vetted.set(normalized, { addresses: result.addresses ?? [], expires: now + TTL_MS });
  return { error: null, dispatcher: getPinnedAgent() };
}

/** Gate-only wrapper for callers that fetch without the pinned dispatcher. */
export async function assertUrlAllowed(baseUrl: string): Promise<string | null> {
  return (await assertUrlAllowedWithPin(baseUrl)).error;
}

export const _test = {
  cacheSize: () => cache.size,
  prune: pruneCache,
  max: CACHE_MAX,
  clear: () => {
    cache.clear();
  },
  /** Replace DNS resolution (hermetic tests); null restores the real lookup. */
  setLookup(fn: ((hostname: string) => Promise<string[] | null>) | null): void {
    lookupOverride = fn;
  },
  /** Replace the trusted-provider list (hermetic tests); null restores config. */
  setTrustedHosts(hosts: string[] | null): void {
    trustedHostsOverride = hosts === null ? null : new Set(hosts.map(normalizeHost));
  },
  vettedSize: () => vetted.size,
  clearVetted: () => {
    vetted.clear();
  },
  pinnedLookup,
};
