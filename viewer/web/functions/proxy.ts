/**
 * `/proxy?url=<https URL>`: a Cloudflare Pages Function that fetches a file of a preview site and
 * returns it with `access-control-allow-origin: *`, for preview hosts that send no CORS headers.
 * `&accept=bibtex` or `&accept=csl` looks up a DOI's citation the same way. The rules are in
 * src/proxy-rules.ts; responses are cached for a few minutes.
 */
import { checkTarget, parseExtraHosts, proxyFetch, text } from '../src/proxy-rules.js';

interface Context {
  request: Request;
  env: { EXTRA_ALLOWED_HOSTS?: string };
  waitUntil(promise: Promise<unknown>): void;
}

/** The Workers cache; `caches.default` exists only in the Workers runtime. */
const edgeCache = (): Cache | undefined =>
  (globalThis as unknown as { caches?: { default?: Cache } }).caches?.default;

export async function onRequestGet(context: Context): Promise<Response> {
  const extra = parseExtraHosts(context.env.EXTRA_ALLOWED_HOSTS);
  const params = new URL(context.request.url).searchParams;
  const target = checkTarget(params.get('url'), extra, params.get('accept'));
  if (!target.ok) return text(target.status, target.reason);
  const cache = edgeCache();
  const key = new Request(new URL(context.request.url).href);
  const hit = await cache?.match(key);
  if (hit) return hit;
  const response = await proxyFetch(target.url, extra, fetch, target.accept);
  if (cache && response.status === 200) context.waitUntil(cache.put(key, response.clone()));
  return response;
}

export function onRequest(): Response {
  return text(405, 'GET only');
}
