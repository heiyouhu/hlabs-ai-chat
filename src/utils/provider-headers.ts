/**
 * Provider-scoped extra request headers (`HLABS_PROVIDER_HEADERS`).
 *
 * Some OpenAI-compatible gateways require their own routing header on every
 * call — opencode.ai's "Go" endpoint answers `400 MissingSessionID` unless
 * `x-opencode-session` is present. The per-request credentials flow has no
 * place for such headers, and putting them in the browser provider config
 * would leak across clients, so the operator configures a host → headers map
 * in the server environment (mirroring `HLABS_DSH_LLM_HEADERS` for the
 * embedded harness).
 *
 * The map is a JSON object: `{"opencode.ai":{"x-opencode-session":"<uuid>"}}`.
 * Matching is by exact hostname; invalid entries are ignored.
 */

const HEADER_NAME_RE = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;
const MAX_HEADERS_PER_HOST = 20;

export type ProviderHeaderMap = Record<string, Record<string, string>>;

/** Optional diagnostics sink: called once per dropped entry (never throws). */
export type HeaderWarn = (message: string) => void;

/**
 * Parse the `HLABS_PROVIDER_HEADERS` map.
 *
 * Malformed input is dropped rather than fatal, but it is never dropped
 * *silently*: a JSON typo here means a gateway that requires its routing header
 * answers 400 on every single chat call, with nothing in the log to explain why.
 * Pass `onWarn` to surface what was discarded (config.ts wires it to the logger).
 */
export function parseProviderHeaders(raw: string, onWarn?: HeaderWarn): ProviderHeaderMap {
  const warn: HeaderWarn = typeof onWarn === 'function' ? onWarn : () => undefined;
  const trimmed = (raw || '').trim();
  if (!trimmed) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (err) {
    warn(
      `HLABS_PROVIDER_HEADERS is not valid JSON (${err instanceof Error ? err.message : String(err)}); ignoring all provider headers`
    );
    return {};
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    warn('HLABS_PROVIDER_HEADERS must be a JSON object of { host: { header: value } }');
    return {};
  }
  const result: ProviderHeaderMap = {};
  for (const [hostRaw, headersRaw] of Object.entries(parsed as Record<string, unknown>)) {
    const host = hostRaw.trim().toLowerCase().replace(/\.$/, '');
    if (!host || host.length > 255 || /[\s,;]/.test(host)) {
      warn(`HLABS_PROVIDER_HEADERS: ignoring invalid host key ${JSON.stringify(hostRaw)}`);
      continue;
    }
    if (!headersRaw || typeof headersRaw !== 'object' || Array.isArray(headersRaw)) {
      warn(`HLABS_PROVIDER_HEADERS: ignoring ${host} — value must be an object of headers`);
      continue;
    }
    const headers: Record<string, string> = {};
    for (const [nameRaw, value] of Object.entries(headersRaw as Record<string, unknown>)) {
      const name = nameRaw.trim();
      if (!name || !HEADER_NAME_RE.test(name)) {
        warn(`HLABS_PROVIDER_HEADERS: ignoring invalid header name ${JSON.stringify(nameRaw)}`);
        continue;
      }
      if (typeof value !== 'string' || /[\r\n]/.test(value)) {
        warn(`HLABS_PROVIDER_HEADERS: ignoring ${host} header ${name} — value must be a string`);
        continue;
      }
      if (Object.keys(headers).length >= MAX_HEADERS_PER_HOST) {
        warn(
          `HLABS_PROVIDER_HEADERS: ${host} exceeds ${MAX_HEADERS_PER_HOST} headers; rest dropped`
        );
        break;
      }
      headers[name] = value;
    }
    if (Object.keys(headers).length > 0) result[host] = headers;
    else warn(`HLABS_PROVIDER_HEADERS: ${host} has no usable headers and was dropped`);
  }
  return result;
}

/** Extra headers configured for the URL's exact hostname (case-insensitive). */
export function providerHeadersForUrl(
  map: ProviderHeaderMap,
  rawUrl: string
): Record<string, string> {
  if (!map || Object.keys(map).length === 0) return {};
  let host: string;
  try {
    host = new URL(rawUrl).hostname.toLowerCase().replace(/\.$/, '');
  } catch {
    return {};
  }
  return map[host] ? { ...map[host] } : {};
}
