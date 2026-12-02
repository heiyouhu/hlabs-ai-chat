/**
 * Credential redaction — the single source of truth.
 *
 * The same upstream error text leaves the process two ways: into the log
 * (utils/logger.ts) and out to the browser (utils/abort.ts). Each way used to
 * keep its own pattern list and they drifted: `api_key=QUJDREVG+/w==` was masked
 * in the log but reached the browser as `***+/w==`, while `?key=`, `password=`,
 * `proxy-authorization:` and `cookie:` leaked to the browser in full. One list
 * consumed by both directions is what makes "masked in the log" and "masked in
 * the response" the same statement.
 *
 * Two families of shapes:
 *  1. Well-known literal prefixes (sk-…, tvly-…, ghp_…) — matched anywhere.
 *  2. `name<sep>value` pairs — the name may be a suffix (apiKey2), a header name
 *     (Authorization/Cookie) or a query parameter (…?key=). The value class is
 *     `[^\s"',;&]+` so it survives values containing `+`, `/`, `=` and `.`
 *     (JWTs, base64, signed URLs) instead of stopping at the first punctuation
 *     character and leaving the tail in the output.
 *
 * The reachable trigger for the browser direction is the server-side fallback
 * key (providers/credentials.ts: a request without `baseUrl` uses the .env
 * provider key), which an upstream gateway can echo back in an error body or in
 * the request URL it rejected — Google-style `?key=AIza…` and self-hosted
 * one-api/LiteLLM gateways both do.
 */
export const SECRET_PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{8,}/g,
  /tvly-[A-Za-z0-9_-]{8,}/gi,
  /deepseek-[A-Za-z0-9_-]{8,}/gi,
  /ghp_[A-Za-z0-9]{8,}/g,
  /github_pat_[A-Za-z0-9_]{8,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /xox[bpasr]-[A-Za-z0-9-]{10,}/g,
  /glpat-[A-Za-z0-9_-]{8,}/g,
  /sk_live_[A-Za-z0-9]{8,}/g,
  // Google API keys: `AIza` + 35 chars published, 34 in the shorter form
  // gateways quote, so the tail is open-ended from the shorter one. The `AIza`
  // prefix carries the specificity — the tail length does not need to.
  /AIza[0-9A-Za-z_-]{34,}/g,
  // A bare 48-hex run is the shape of HLabs' own agent token
  // (agent-auth.ts: randomBytes(24).toString('hex')), which reaches upstream
  // proxies in headers and URLs and can come back with no label to match on.
  // The `\b` anchors keep it off longer digests: a SHA-256/SHA-384 hex digest
  // is 64/96 chars, so no 48-char window inside one can match, and a checksum
  // or git object id is never redacted.
  /\b[0-9a-fA-F]{48}\b/g,
  // Authorization / proxy-authorization with any scheme (Bearer, Basic, Token…).
  /\b(authorization|proxy-authorization)\b["']?\s*[:=]\s*["']?[A-Za-z][A-Za-z0-9._~+/-]*\s+[^\s"',;]+/gi,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // Credential-ish names, including suffixed variants (apiKey2, accessToken).
  /\b(api[_-]?key|apikey|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret|secret|password|passwd|pwd|token|session[_-]?id|cookie|signature|sig)\w*["']?\s*[:=]\s*["']?[^\s"',;&]{6,}/gi,
  // Query parameters: ?key=… &token=… &api_key=… No minimum length here: short
  // query keys are common, and the `?`/`&` anchor is what keeps the bare `key`
  // name out of prose and log text.
  /[?&](api[_-]?key|key|token|access[_-]?token|secret|password|sig|signature)=[^\s"'&]+/gi,
  /\bx-api-key["']?\s*[:=]\s*["']?[^\s"',;]+/gi,
];

function mask(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, '***');
  }
  return out;
}

/** Log direction: mask a line about to be written. */
export function redactLogLine(line: string): string {
  return mask(line);
}

/** Browser direction: mask at most `max` chars of an upstream error body. */
export function sanitizeErrorMessage(raw: string, max = 500): string {
  return mask(raw.slice(0, max));
}
