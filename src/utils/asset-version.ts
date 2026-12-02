import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { log } from './logger.js';

/**
 * Content-hash asset versioning.
 *
 * index.html references local assets as `<path>?v=<number>`. Hand-bumping
 * those numbers on every change is easy to forget and has shipped stale UI.
 * Instead, the server rewrites each `?v=` at boot to a short hash of the
 * file's contents: unchanged files keep their cache across restarts, and
 * hashed URLs can safely be served with `Cache-Control: immutable`.
 */

/** Rendered app shell plus the version values currently considered valid. */
export interface AssetVersionIndex {
  indexHtml: string;
  versions: Map<string, string>;
}

/** Local asset references of the form `href|src="/path?=<digits>"`. */
const VERSIONED_ASSET = /((?:href|src)=")(\/[^"?]+)(\?v=\d+)(")/g;

const HASH_LENGTH = 10;

export function buildAssetVersions(publicDir: string): AssetVersionIndex {
  const versions = new Map<string, string>();
  const indexHtml = readFileSync(path.join(publicDir, 'index.html'), 'utf8').replace(
    VERSIONED_ASSET,
    (_match, prefix: string, url: string, _oldVersion: string, suffix: string) => {
      let version: string;
      try {
        const content = readFileSync(path.join(publicDir, url.slice(1)));
        version = createHash('sha1').update(content).digest('hex').slice(0, HASH_LENGTH);
      } catch {
        // Referenced file missing from public/ — keep a stable placeholder so
        // the URL stays cacheable; the static layer will 404 the request.
        // Log it: that means index.html ships a broken <script>/<link>, and a
        // silent placeholder hash makes it look like a caching problem rather
        // than a missing file.
        log.warn(
          `[assets] index.html references ${url} but it is missing from public/ — it will 404`
        );
        version = '0'.repeat(HASH_LENGTH);
      }
      versions.set(url, version);
      return `${prefix}${url}?v=${version}${suffix}`;
    }
  );
  return { indexHtml, versions };
}

/** Async twin of buildAssetVersions — reads every asset without blocking the
 *  event loop, for the request-path TTL rebuild (stale-while-revalidate). */
export async function buildAssetVersionsAsync(publicDir: string): Promise<AssetVersionIndex> {
  const { readFile } = await import('node:fs/promises');
  const raw = await readFile(path.join(publicDir, 'index.html'), 'utf8');
  const targets: Array<{ url: string; prefix: string; suffix: string }> = [];
  for (const match of raw.matchAll(VERSIONED_ASSET)) {
    targets.push({ url: match[2], prefix: match[1], suffix: match[4] });
  }
  const versions = new Map<string, string>();
  await Promise.all(
    targets.map(async ({ url }) => {
      let version: string;
      try {
        const content = await readFile(path.join(publicDir, url.slice(1)));
        version = createHash('sha1').update(content).digest('hex').slice(0, HASH_LENGTH);
      } catch {
        version = '0'.repeat(HASH_LENGTH);
      }
      versions.set(url, version);
    })
  );
  const indexHtml = raw.replace(
    VERSIONED_ASSET,
    (_match, prefix: string, url: string, _oldVersion: string, suffix: string) =>
      `${prefix}${url}?v=${versions.get(url) ?? '0'.repeat(HASH_LENGTH)}${suffix}`
  );
  return { indexHtml, versions };
}

/**
 * Whether a request asks for an asset under its current content-hash
 * version — safe to cache immutably for the life of this process.
 */
export function isImmutableAssetRequest(
  urlPath: string,
  queryV: unknown,
  versions: Map<string, string>
): boolean {
  return typeof queryV === 'string' && versions.get(urlPath) === queryV;
}
