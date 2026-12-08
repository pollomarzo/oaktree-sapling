/**
 * The website's fetch: straight to the site, else through the website's proxy
 * (functions/proxy.ts) when the site sends no CORS headers. A failed direct fetch marks the
 * origin, so later requests to it go through the proxy at once.
 */
import type { Fetch } from '../../src/load.js';

/** A fetch that falls back to `proxy` per origin. `fetchFn` is a parameter for the tests. */
export function proxiedFetch(
  proxy = '/proxy',
  fetchFn: typeof fetch = (input, init) => fetch(input, init),
): Fetch & { proxied: Set<string> } {
  const proxied = new Set<string>();
  const viaProxy = (url: string) => fetchFn(`${proxy}?url=${encodeURIComponent(url)}`);
  const f = async (url: string): Promise<Response> => {
    const { origin } = new URL(url, location.href);
    if (origin === location.origin) return fetchFn(url);
    if (proxied.has(origin)) return viaProxy(url);
    try {
      return await fetchFn(url, { credentials: 'omit' });
    } catch {
      // A CORS refusal and a network error look the same here; the proxy tells them apart.
      proxied.add(origin);
      return viaProxy(url);
    }
  };
  return Object.assign(f, { proxied });
}
