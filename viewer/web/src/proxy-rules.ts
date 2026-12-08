/**
 * What the website's proxy (functions/proxy.ts) fetches. It exists for hosts that send no CORS
 * headers, so it fetches only over https, and only two kinds of file: the files a MyST site is
 * made of, from preview and Pages hosts; and a DOI's citation metadata, from doi.org and the
 * registries it redirects to. Pure, so the tests run without Cloudflare.
 */

/** Hosts that serve previews and published sites; a subdomain of one is allowed. */
export const PREVIEW_HOST_SUFFIXES = [
  'pages.dev',
  'github.io',
  'netlify.app',
  'readthedocs.build',
  'readthedocs.io',
];

/** doi.org and the registries its content negotiation redirects to; exact host names. */
export const DOI_HOSTS = [
  'doi.org',
  'api.crossref.org',
  'data.crossref.org',
  'data.crosscite.org',
  'api.datacite.org',
];

/** The `?accept=` values of a DOI lookup and the `Accept` header each sends; a response must be
 *  of the same type. */
export const DOI_ACCEPT: Record<string, string> = {
  bibtex: 'application/x-bibtex',
  csl: 'application/vnd.citationstyles.csl+json',
};

export const MAX_BYTES = 20 * 1024 * 1024;
export const TIMEOUT_MS = 10_000;
export const MAX_REDIRECTS = 3;
export const CACHE_SECONDS = 300;

/** The files of a MyST site: its JSON, HTML, CSS, images and fonts. */
const EXTENSION = /\.(json|html?|css|png|jpe?g|gif|svg|webp|avif|ico|woff2?|ttf|otf)$/i;

/** The media types allowed in a response; octet-stream for fonts and images some hosts send so. */
const MEDIA_TYPES = [
  'application/json',
  'text/html',
  'text/css',
  'image/',
  'font/',
  'application/font-woff',
  'application/x-font-woff',
  'application/x-font-ttf',
  'application/vnd.ms-fontobject',
  'application/octet-stream',
];

/** `EXTRA_ALLOWED_HOSTS`: host names separated by commas or spaces; `*.example.org` allows its
 *  subdomains. */
export function parseExtraHosts(value: string | undefined): string[] {
  return (value ?? '')
    .split(/[\s,]+/)
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean);
}

export function hostAllowed(host: string, extra: string[] = []): boolean {
  const h = host.toLowerCase();
  if (PREVIEW_HOST_SUFFIXES.some((s) => h.endsWith(`.${s}`))) return true;
  return extra.some((e) => (e.startsWith('*.') ? h.endsWith(e.slice(1)) : h === e));
}

export type Target =
  { ok: true; url: URL; accept?: string } | { ok: false; status: number; reason: string };

/**
 * Checks the URL the proxy was asked for: https, no credentials or port, and either a DOI host
 * with an `accept` of {@link DOI_ACCEPT}, or an allowed site host and a path that is a folder or
 * a file of an allowed type.
 */
export function checkTarget(
  raw: string | null,
  extra: string[] = [],
  accept: string | null = null,
): Target {
  if (!raw) return { ok: false, status: 400, reason: 'missing ?url=' };
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, status: 400, reason: 'not a URL' };
  }
  if (url.protocol !== 'https:') return { ok: false, status: 400, reason: 'https only' };
  if (url.username || url.password || url.port) {
    return { ok: false, status: 400, reason: 'no credentials or port' };
  }
  url.hash = '';
  if (DOI_HOSTS.includes(url.hostname.toLowerCase())) {
    if (!accept || !DOI_ACCEPT[accept]) {
      return { ok: false, status: 400, reason: 'a DOI lookup needs accept=bibtex or accept=csl' };
    }
    return { ok: true, url, accept };
  }
  if (accept) return { ok: false, status: 403, reason: `not a DOI host: ${url.hostname}` };
  if (!hostAllowed(url.hostname, extra)) {
    return { ok: false, status: 403, reason: `host not allowed: ${url.hostname}` };
  }
  if (!url.pathname.endsWith('/') && !EXTENSION.test(url.pathname)) {
    return { ok: false, status: 403, reason: 'file type not allowed' };
  }
  return { ok: true, url };
}

/** Whether a response's `content-type` is one a MyST site needs or, for a DOI lookup with
 *  `accept`, the type asked for. */
export function typeAllowed(contentType: string | null, accept?: string): boolean {
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (accept) return type === DOI_ACCEPT[accept];
  return !!type && MEDIA_TYPES.some((t) => (t.endsWith('/') ? type.startsWith(t) : type === t));
}

/**
 * The headers of a proxied response. The sandbox policy and `nosniff` stop a proxied page or SVG
 * from running as this site, since the proxy serves it from the website's own origin.
 */
export function proxyHeaders(contentType: string): Headers {
  return new Headers({
    'content-type': contentType,
    'access-control-allow-origin': '*',
    'cache-control': `public, max-age=${CACHE_SECONDS}`,
    'content-security-policy': "default-src 'none'; sandbox",
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  });
}

/** The body, or null when it is longer than `max` bytes. */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<ArrayBuffer | null> {
  if (!body) return new ArrayBuffer(0);
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(new ArrayBuffer(size));
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out.buffer;
}

const REDIRECT = new Set([301, 302, 303, 307, 308]);

/**
 * Fetches `target` as the proxy does: GET with no cookies or credentials, redirects followed only
 * to allowed targets, a timeout, and the body capped at {@link MAX_BYTES}. `accept` is a DOI
 * lookup's {@link DOI_ACCEPT} key. `fetchFn` is the runtime's fetch, a parameter for the tests.
 */
export async function proxyFetch(
  target: URL,
  extra: string[],
  fetchFn: typeof fetch = fetch,
  accept?: string,
): Promise<Response> {
  let url = target;
  for (let hop = 0; ; hop++) {
    let r: Response;
    try {
      r = await fetchFn(url.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { accept: accept ? DOI_ACCEPT[accept]! : '*/*' },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      return text(504, `fetch failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (REDIRECT.has(r.status)) {
      const location = r.headers.get('location');
      if (!location || hop >= MAX_REDIRECTS) return text(502, 'too many redirects');
      const next = checkTarget(new URL(location, url).href, extra, accept ?? null);
      if (!next.ok) return text(next.status, `redirect refused: ${next.reason}`);
      url = next.url;
      continue;
    }
    if (!r.ok) return text(r.status === 404 ? 404 : 502, `upstream answered ${r.status}`);
    const type = r.headers.get('content-type');
    if (!typeAllowed(type, accept)) return text(415, `content type not allowed: ${type}`);
    if (Number(r.headers.get('content-length') ?? 0) > MAX_BYTES) return text(413, 'too large');
    const body = await readCapped(r.body, MAX_BYTES);
    if (!body) return text(413, 'too large');
    return new Response(body, { status: 200, headers: proxyHeaders(type!) });
  }
}

/** A plain-text error, readable from any origin. */
export function text(status: number, message: string): Response {
  return new Response(message + '\n', {
    status,
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'access-control-allow-origin': '*',
      'x-content-type-options': 'nosniff',
    },
  });
}
