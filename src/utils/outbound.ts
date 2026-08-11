import { lookup } from 'node:dns/promises';
import { isIP } from 'net';
import { isPrivateIp } from './validation.js';

interface CacheEntry {
  allowed: boolean;
  expires: number;
}

const TTL_MS = 60_000;
const cache = new Map<string, CacheEntry>();

function isPrivateAddress(address: string): boolean {
  // dns lookup returns "127.0.0.1" / "::1" / "::ffff:x.x.x.x" — reuse the literal check
  return isPrivateIp(address);
}

/**
 * Reject base URLs that resolve to private / link-local / cloud-metadata
 * addresses, even when the literal is hidden behind a DNS name (SSRF guard).
 * Returns an error message, or null when the URL is allowed.
 */
export async function assertUrlAllowed(baseUrl: string): Promise<string | null> {
  if (!baseUrl.trim()) return null; // no client-supplied URL → server default provider (trusted config)

  let hostname: string;
  try {
    hostname = new URL(baseUrl).hostname;
  } catch {
    return 'baseUrl 无效';
  }

  // WHATWG URL keeps IPv6 brackets on hostname ("[::1]"). Strip them so
  // literals are recognized below; otherwise "[::1]" would be treated as a
  // hostname and rejected as "域名解析失败" even though the sync layer already
  // allows loopback IPv6.
  const normalized = hostname.replace(/^\[(.*)\]$/, '$1');
  // IP literals: vet directly (defense-in-depth — the sync layer already
  // rejects private literals, but never pass one through if it slipped). No
  // DNS lookup is needed for literals.
  if (isIP(normalized) !== 0) {
    return isPrivateIp(normalized) ? 'baseUrl 指向不允许的地址' : null;
  }

   const cached = cache.get(normalized);
   if (cached && cached.expires > Date.now() && !cached.allowed) {
     return `baseUrl 指向不允许的地址（${normalized}）`;
   }

  let allowed = true;
  let reason = '';
  try {
    const addresses = await lookup(normalized, { all: true });
    if (addresses.some((entry) => isPrivateAddress(entry.address))) {
      allowed = false;
      reason = 'baseUrl 指向不允许的地址';
    }
  } catch {
    allowed = false;
    reason = 'baseUrl 域名解析失败';
  }

   if (!allowed) {
     cache.set(normalized, { allowed, expires: Date.now() + TTL_MS });
   }
   return allowed ? null : reason;
}
