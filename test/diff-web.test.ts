/**
 * The diff website (viewer/web/): reading a pull request address, finding the preview and the
 * published site from GitHub's API, the browser's fallback to the proxy, and what the proxy
 * fetches. GitHub, the sites and Cloudflare are fakes.
 */
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import { STICKY_PREVIEW, artifactComment, previewComment } from '../src/preview.js';
import { stickyMarker } from '../src/messages.js';
import {
  OAK_PREVIEW_MARKER,
  RateLimitError,
  baseCandidates,
  githubApi,
  linksIn,
  oakPreview,
  otherCandidates,
  parsePrInput,
  prParam,
  siteRootOf,
  type GhGet,
} from '../viewer/web/src/github.js';
import {
  deployedSites,
  prContext,
  readPr,
  resolveSides,
  type SideSource,
} from '../viewer/web/src/resolve.js';
import { proxiedFetch } from '../viewer/web/src/fetch.js';
import {
  MAX_BYTES,
  checkTarget,
  hostAllowed,
  parseExtraHosts,
  proxyFetch,
  readCapped,
  typeAllowed,
} from '../viewer/web/src/proxy-rules.js';
import { onRequest, onRequestGet } from '../viewer/web/functions/proxy.js';
import type { Side } from '../viewer/src/side.js';

describe('parsePrInput', () => {
  it('reads a pull request URL, with or without the scheme or a trailing path', () => {
    const want = { owner: 'pollomarzo', repo: 'oak-tutorial-paper', number: 7 };
    for (const s of [
      'https://github.com/pollomarzo/oak-tutorial-paper/pull/7',
      'github.com/pollomarzo/oak-tutorial-paper/pull/7/files',
      ' https://www.github.com/pollomarzo/oak-tutorial-paper/pull/7#issuecomment-1 ',
      'pollomarzo/oak-tutorial-paper#7',
      'pollomarzo/oak-tutorial-paper/7',
    ]) {
      expect(parsePrInput(s), s).toEqual(want);
    }
    expect(prParam(want)).toBe('pollomarzo/oak-tutorial-paper/7');
  });

  it('refuses anything else', () => {
    for (const s of [
      '',
      'https://github.com/o/r/issues/7',
      'https://gitlab.com/o/r/pull/7',
      'https://github.com/o/r/pull/x',
      'o/r',
    ]) {
      expect(parsePrInput(s), s).toBeNull();
    }
  });
});

describe("oak's preview comment", () => {
  const comment = (body: string, at = '2026-12-01T10:00:00Z') => ({ body, updated_at: at });

  it('has the marker that oak writes', () => {
    expect(OAK_PREVIEW_MARKER).toBe(stickyMarker(STICKY_PREVIEW));
  });

  it('gives the preview address, not the diff page', () => {
    const body = previewComment(
      'https://d592ff00.x.pages.dev',
      'https://d592ff00.x.pages.dev/_diff/',
    );
    expect(oakPreview([comment('unrelated https://a.pages.dev'), comment(body)])).toEqual({
      kind: 'site',
      url: 'https://d592ff00.x.pages.dev/',
      at: '2026-12-01T10:00:00Z',
    });
  });

  it('says when the preview is only a downloadable artifact', () => {
    const body = artifactComment('https://github.com/o/r/actions/runs/1', 'no secrets');
    expect(oakPreview([comment(body)]).kind).toBe('artifact');
  });

  it('is none without oak', () => {
    expect(oakPreview([comment('looks good')]).kind).toBe('none');
  });
});

describe('finding addresses', () => {
  it('reads links out of markdown and trims trailing punctuation', () => {
    expect(linksIn('see [x](https://a.pages.dev/p/). and <https://b.netlify.app>, ok')).toEqual([
      'https://a.pages.dev/p/',
      'https://b.netlify.app',
    ]);
  });

  it('takes the site root a link points into', () => {
    expect(siteRootOf('https://o.github.io/r/pr/42/paper.pdf?x=1#y')).toBe(
      'https://o.github.io/r/pr/42/',
    );
    expect(siteRootOf('https://p--1.org.readthedocs.build/en/1')).toBe(
      'https://p--1.org.readthedocs.build/en/1/',
    );
  });

  it('puts deployments first, then statuses, then comment links, each newest first', () => {
    const got = otherCandidates({
      deployments: [
        {
          environment: 'old',
          status: {
            state: 'success',
            environment_url: 'https://old.pages.dev',
            created_at: '2026-01-01',
          },
        },
        {
          environment: 'new',
          status: {
            state: 'success',
            environment_url: 'https://new.pages.dev',
            created_at: '2026-02-01',
          },
        },
        {
          environment: 'failed',
          status: { state: 'failure', environment_url: 'https://x.pages.dev' },
        },
      ],
      statuses: [
        {
          state: 'success',
          context: 'docs',
          target_url: 'https://p--7.org.readthedocs.build/en/7/',
          created_at: '2026-01-05',
        },
        { state: 'success', context: 'ci', target_url: 'https://github.com/o/r/actions/runs/1' },
      ],
      comments: [
        {
          body: 'preview at https://new.pages.dev and https://c.netlify.app',
          created_at: '2026-03-01',
        },
      ],
    });
    expect(got.map((c) => c.url)).toEqual([
      'https://new.pages.dev/',
      'https://old.pages.dev/',
      'https://p--7.org.readthedocs.build/en/7/',
      'https://c.netlify.app/',
    ]);
  });

  it('tries the homepage, then the GitHub Pages address', () => {
    expect(
      baseCandidates({ owner: 'Pollo', name: 'paper', homepage: 'https://journal.org/paper' }),
    ).toEqual(['https://journal.org/paper/', 'https://pollo.github.io/paper/']);
    expect(baseCandidates({ owner: 'o', name: 'o.github.io', homepage: '' })).toEqual([
      'https://o.github.io/',
    ]);
  });
});

/* --------------------------------------------------------------------------
 * Resolving a pull request
 * ------------------------------------------------------------------------ */

const config = { myst: '1.10.1', projects: [{ index: 'index', pages: [] }] };

/** A fetch that serves `config.json` at each of `sites`, and 404 elsewhere. */
function sitesFetch(sites: string[]) {
  return async (url: string) =>
    sites.some((s) => url === `${s}config.json`)
      ? Response.json(config)
      : new Response('not found', { status: 404 });
}

/** A fake GitHub API over `routes`, counting the calls. */
function fakeGh(routes: Record<string, unknown>): GhGet & { calls: string[] } {
  const calls: string[] = [];
  const gh = async (path: string) => {
    calls.push(path);
    return path in routes ? routes[path] : null;
  };
  return Object.assign(gh, { calls });
}

const P = '/repos/o/paper';
const prRoutes = (comments: unknown[], extra: Record<string, unknown> = {}) => ({
  [`${P}/pulls/7`]: {
    title: 'Edit',
    html_url: 'https://github.com/o/paper/pull/7',
    head: { sha: 'abc' },
    base: { ref: 'main' },
  },
  [P]: { homepage: null, default_branch: 'main' },
  [`${P}/issues/7/comments?per_page=100`]: comments,
  ...extra,
});

async function contextWith(routes: Record<string, unknown>, sites: string[]) {
  const gh = fakeGh(routes);
  const pr = await readPr({ owner: 'o', repo: 'paper', number: 7 }, gh);
  return { ctx: prContext(pr!, gh, sitesFetch(sites)), calls: gh.calls };
}

/** Both sides from deployed sites alone. */
async function deployedWith(routes: Record<string, unknown>, sites: string[]) {
  const { ctx, calls } = await contextWith(routes, sites);
  const [head, base] = await Promise.all([deployedSites.head(ctx), deployedSites.base(ctx)]);
  return { head, base, calls };
}

describe('deployedSites', () => {
  it("takes the head from oak's comment and the base from GitHub Pages", async () => {
    const body = previewComment('https://d592ff00.x.pages.dev');
    const r = await deployedWith(prRoutes([{ body }]), [
      'https://d592ff00.x.pages.dev/',
      'https://o.github.io/paper/',
    ]);
    expect(r.head).toMatchObject({ ok: true, via: "oak's preview comment" });
    expect(r.base).toMatchObject({ ok: true, via: 'GitHub Pages' });
    if (r.head.ok) expect(r.head.side.label).toBe('pull request #7: https://d592ff00.x.pages.dev/');
    // The pull request, the repository and the comments: no deployment is read.
    expect(r.calls).toHaveLength(3);
  });

  it('falls back to a deployment of the head commit', async () => {
    const routes = prRoutes([], {
      [`${P}/deployments?sha=abc&per_page=3`]: [{ id: 1, environment: 'preview' }],
      [`${P}/deployments/1/statuses?per_page=1`]: [
        { state: 'success', environment_url: 'https://pr-7.x.netlify.app' },
      ],
    });
    const r = await deployedWith(routes, [
      'https://pr-7.x.netlify.app/',
      'https://o.github.io/paper/',
    ]);
    expect(r.head).toMatchObject({ ok: true, via: 'the deployment to preview' });
  });

  it('says when the preview is only an artifact', async () => {
    const body = artifactComment('https://github.com/o/paper/actions/runs/1', 'no secrets');
    const r = await deployedWith(prRoutes([{ body }]), ['https://o.github.io/paper/']);
    expect(r.head).toMatchObject({
      ok: false,
      problem: expect.stringContaining('downloadable artifact'),
    });
  });

  it('names the addresses that serve no MyST site', async () => {
    const r = await deployedWith(prRoutes([{ body: 'see https://broken.pages.dev' }]), []);
    expect(r.head).toMatchObject({
      ok: false,
      problem: expect.stringContaining('https://broken.pages.dev/'),
    });
    expect(r.base).toMatchObject({
      ok: false,
      problem: expect.stringContaining('https://o.github.io/paper/'),
    });
  });

  it('says when nothing was found', async () => {
    const r = await deployedWith(prRoutes([]), []);
    expect(r.head).toMatchObject({
      ok: false,
      problem: expect.stringContaining('Found no preview'),
    });
  });
});

describe('readPr', () => {
  it('reads the head commit from its fork and the base commit', async () => {
    const routes = prRoutes([]);
    routes[`${P}/pulls/7`] = {
      ...(routes[`${P}/pulls/7`] as object),
      head: { sha: 'abc', repo: { full_name: 'fork/paper-fork' } },
      base: { ref: 'main', sha: 'def', repo: { full_name: 'o/paper' } },
    };
    const { ctx } = await contextWith(routes, []);
    expect(ctx.pr.head).toEqual({ owner: 'fork', repo: 'paper-fork', sha: 'abc' });
    expect(ctx.pr.base).toEqual({ owner: 'o', repo: 'paper', sha: 'def' });
  });

  it('has no head repository when the fork was deleted', async () => {
    const { ctx } = await contextWith(prRoutes([]), []);
    expect(ctx.pr.head).toBeNull();
  });
});

describe('resolveSides', () => {
  const side = (label: string) =>
    ({ label, site: { root: new URL(`https://${label.replace(/ /g, '-')}.example/`) } }) as Side;
  const ok = (label: string) => async () => ({ ok: true as const, side: side(label), via: label });
  const no = (problem: string) => async () => ({ ok: false as const, problem });
  const source = (
    kind: SideSource['kind'],
    head: SideSource['head'],
    base: SideSource['base'],
  ): SideSource => ({ kind, head, base });

  it('takes both sides from the first source that finds both', async () => {
    const { ctx } = await contextWith(prRoutes([]), []);
    const later = vi.fn(ok('later'));
    const r = await resolveSides(ctx, [
      source('site', ok('preview'), ok('published')),
      source('source', later, later),
    ]);
    expect(r).toMatchObject({ ok: true, kind: 'site', passed: [] });
    if (r.ok) expect([r.head.side.label, r.base.side.label]).toEqual(['preview', 'published']);
    expect(later).not.toHaveBeenCalled();
  });

  it('never mixes sources: a missing preview renders both sides from source', async () => {
    const { ctx } = await contextWith(prRoutes([]), []);
    const r = await resolveSides(ctx, [
      source('site', no('No preview.'), ok('published')),
      source('source', ok('head from source'), ok('base from source')),
    ]);
    expect(r).toMatchObject({ ok: true, kind: 'source', passed: ['No preview.'] });
    if (r.ok) expect(r.base.side.label).toBe('base from source');
  });

  it("gives every source's reasons and what the first found", async () => {
    const { ctx } = await contextWith(prRoutes([]), []);
    const published = async () => ({
      ok: true as const,
      side: { label: 'p', site: { root: new URL('https://o.github.io/paper/') } } as Side,
      via: 'GitHub Pages',
    });
    const r = await resolveSides(ctx, [
      source('site', no('No preview.'), published),
      source('source', no('No myst.yml.'), no('No myst.yml either.')),
    ]);
    expect(r).toEqual({
      ok: false,
      problems: ['No preview.', 'No myst.yml.', 'No myst.yml either.'],
      found: { base: 'https://o.github.io/paper/' },
    });
  });
});

describe('githubApi', () => {
  it('reports the rate limit with its reset time', async () => {
    const gh = githubApi(
      async () =>
        new Response('{}', {
          status: 403,
          headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1800000000' },
        }),
    );
    const err = await gh('/repos/o/r').catch((e) => e);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.reset).toEqual(new Date(1800000000 * 1000));
  });

  it('reads a 404 as null', async () => {
    expect(await githubApi(async () => new Response('', { status: 404 }))('/repos/o/r')).toBeNull();
  });
});

describe('proxiedFetch', () => {
  beforeEach(() => vi.stubGlobal('location', new URL('https://diff.example/')));
  afterEach(() => vi.unstubAllGlobals());

  it('fetches directly, and through the proxy for an origin that refused', async () => {
    const seen: string[] = [];
    const f = proxiedFetch('/proxy', async (input) => {
      const url = String(input);
      seen.push(url);
      if (url.startsWith('https://nocors.pages.dev')) throw new TypeError('Failed to fetch');
      return new Response('ok');
    });
    await f('https://o.github.io/r/config.json');
    await f('https://nocors.pages.dev/config.json');
    await f('https://nocors.pages.dev/index.json');
    expect(seen).toEqual([
      'https://o.github.io/r/config.json',
      'https://nocors.pages.dev/config.json',
      '/proxy?url=https%3A%2F%2Fnocors.pages.dev%2Fconfig.json',
      // Known to refuse: straight to the proxy.
      '/proxy?url=https%3A%2F%2Fnocors.pages.dev%2Findex.json',
    ]);
  });
});

/* --------------------------------------------------------------------------
 * The proxy
 * ------------------------------------------------------------------------ */

describe('checkTarget', () => {
  it('allows the files of a site on a preview or Pages host', () => {
    for (const u of [
      'https://abc.x.pages.dev/config.json',
      'https://o.github.io/r/build/map-1.png',
      'https://pr-7--site.netlify.app/',
      'https://p--7.org.readthedocs.build/en/7/index.json',
      'https://o.github.io/r/build/_assets/app-X.css',
    ]) {
      expect(checkTarget(u), u).toMatchObject({ ok: true });
    }
  });

  it('refuses other hosts, schemes, credentials, ports and file types', () => {
    const cases: [string | null, number][] = [
      [null, 400],
      ['not a url', 400],
      ['http://o.github.io/r/config.json', 400],
      ['https://user:pw@o.github.io/r/config.json', 400],
      ['https://o.github.io:8443/r/config.json', 400],
      ['https://example.org/config.json', 403],
      ['https://pages.dev/config.json', 403],
      ['https://github.io.evil.example/config.json', 403],
      ['https://o.github.io/r/app.js', 403],
      ['https://o.github.io/r/download.pdf', 403],
    ];
    for (const [u, status] of cases)
      expect(checkTarget(u), String(u)).toMatchObject({ ok: false, status });
  });

  it('allows the custom domains in EXTRA_ALLOWED_HOSTS', () => {
    const extra = parseExtraHosts(' journal.org, *.papers.example ');
    expect(extra).toEqual(['journal.org', '*.papers.example']);
    expect(hostAllowed('journal.org', extra)).toBe(true);
    expect(hostAllowed('a.papers.example', extra)).toBe(true);
    expect(hostAllowed('sub.journal.org', extra)).toBe(false);
    expect(checkTarget('https://journal.org/paper/config.json', extra)).toMatchObject({ ok: true });
  });

  it('allows the media types of a MyST site only', () => {
    for (const t of [
      'application/json; charset=utf-8',
      'text/html',
      'text/css',
      'image/svg+xml',
      'font/woff2',
    ]) {
      expect(typeAllowed(t), t).toBe(true);
    }
    for (const t of [null, '', 'application/javascript', 'text/javascript', 'application/pdf']) {
      expect(typeAllowed(t), String(t)).toBe(false);
    }
  });
});

describe('proxyFetch', () => {
  const upstream = (routes: Record<string, () => Response>) => {
    const inits: RequestInit[] = [];
    const f = (async (input: string | URL | Request, init?: RequestInit) => {
      inits.push(init ?? {});
      const make = routes[String(input)];
      return make ? make() : new Response('nope', { status: 404 });
    }) as typeof fetch;
    return { f, inits };
  };
  const json = () => new Response('{"a":1}', { headers: { 'content-type': 'application/json' } });

  it('returns the file with CORS and sandbox headers, sending no cookies', async () => {
    const { f, inits } = upstream({ 'https://a.pages.dev/config.json': json });
    const r = await proxyFetch(new URL('https://a.pages.dev/config.json'), [], f);
    expect(r.status).toBe(200);
    expect(await r.text()).toBe('{"a":1}');
    expect(r.headers.get('access-control-allow-origin')).toBe('*');
    expect(r.headers.get('content-security-policy')).toContain('sandbox');
    expect(inits[0]).toMatchObject({
      method: 'GET',
      redirect: 'manual',
      headers: { accept: '*/*' },
    });
    expect(inits[0]!.credentials).toBeUndefined();
  });

  it('follows a redirect to an allowed host only', async () => {
    const to = (location: string) => () =>
      new Response(null, { status: 302, headers: { location } });
    const ok = upstream({
      'https://a.pages.dev/x/': to('https://b.pages.dev/x/'),
      'https://b.pages.dev/x/': json,
    });
    expect((await proxyFetch(new URL('https://a.pages.dev/x/'), [], ok.f)).status).toBe(200);
    const bad = upstream({ 'https://a.pages.dev/x/': to('https://internal.example/x/') });
    const r = await proxyFetch(new URL('https://a.pages.dev/x/'), [], bad.f);
    expect(r.status).toBe(403);
    expect(await r.text()).toContain('redirect refused');
  });

  it('passes a 404 on, and refuses scripts and oversized files', async () => {
    const { f } = upstream({
      'https://a.pages.dev/app.css': () =>
        new Response('x', { headers: { 'content-type': 'application/javascript' } }),
      'https://a.pages.dev/big.json': () =>
        new Response('x', {
          headers: { 'content-type': 'application/json', 'content-length': String(MAX_BYTES + 1) },
        }),
    });
    expect((await proxyFetch(new URL('https://a.pages.dev/missing.json'), [], f)).status).toBe(404);
    expect((await proxyFetch(new URL('https://a.pages.dev/app.css'), [], f)).status).toBe(415);
    expect((await proxyFetch(new URL('https://a.pages.dev/big.json'), [], f)).status).toBe(413);
  });

  it('stops reading a body past the cap', async () => {
    const body = new Response(new Uint8Array(10)).body;
    expect(await readCapped(body, 5)).toBeNull();
    expect((await readCapped(new Response(new Uint8Array(4)).body, 5))!.byteLength).toBe(4);
  });
});

describe('the proxy function', () => {
  afterEach(() => vi.unstubAllGlobals());
  const context = (url: string) => ({
    request: new Request(url),
    env: {},
    waitUntil: () => {},
  });

  it('refuses a target outside the rules before fetching anything', async () => {
    const spy = vi.fn();
    vi.stubGlobal('fetch', spy);
    const r = await onRequestGet(
      context('https://diff.example/proxy?url=https://example.org/config.json'),
    );
    expect(r.status).toBe(403);
    expect(spy).not.toHaveBeenCalled();
  });

  it('answers GET only', () => {
    expect(onRequest().status).toBe(405);
  });

  it('serves a repeated request from the cache', async () => {
    const stored = new Map<string, Response>();
    vi.stubGlobal('caches', {
      default: {
        match: async (r: Request) => stored.get(r.url)?.clone(),
        put: async (r: Request, res: Response) => void stored.set(r.url, res),
      },
    });
    const upstream = vi.fn(
      async () => new Response('{}', { headers: { 'content-type': 'application/json' } }),
    );
    vi.stubGlobal('fetch', upstream);
    const waits: Promise<unknown>[] = [];
    const ctx = () => ({
      ...context('https://diff.example/proxy?url=https://a.pages.dev/config.json'),
      waitUntil: (p: Promise<unknown>) => void waits.push(p),
    });
    expect((await onRequestGet(ctx())).status).toBe(200);
    await Promise.all(waits);
    expect((await onRequestGet(ctx())).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(1);
  });
});
