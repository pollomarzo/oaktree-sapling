/**
 * Signing in on the diff website (viewer/web/): the PKCE and state helpers, the functions that
 * give the client ID and swap a code for a token, and the token on GitHub API calls. GitHub is a
 * fake.
 */
import { createHash } from 'node:crypto';
import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  authorizeUrl,
  b64url,
  challengeOf,
  checkCallback,
  newPending,
  safeBack,
} from '../viewer/web/src/auth.js';
import { githubApi } from '../viewer/web/src/github.js';
import { VERIFIER_RE, onRequest as token } from '../viewer/web/functions/api/token.js';
import { onRequestGet as config } from '../viewer/web/functions/api/config.js';

const ENV = { GITHUB_CLIENT_ID: 'Iv1.abc', GITHUB_CLIENT_SECRET: 'shh' };
const VERIFIER = 'dBjftJeZ4CVP-mJ92K9qkU72etxxmPIsH0pt1Ga4wNA';

describe('the PKCE and state helpers', () => {
  it('derives the S256 challenge: the base64url SHA-256 of the verifier', async () => {
    expect(await challengeOf(VERIFIER)).toBe(
      createHash('sha256').update(VERIFIER).digest('base64url'),
    );
    expect(await challengeOf(VERIFIER)).toBe('FutkunonEQnWn-qXLnC_DuOYhdzKzjkN5Ru7r-OXUQU');
    expect(b64url(new Uint8Array([251, 255, 191]))).toBe('-_-_');
  });

  it('makes a fresh state and a verifier that the token function accepts', () => {
    const a = newPending('?pr=o/r/7');
    const b = newPending('?pr=o/r/7');
    expect(a.state).not.toBe(b.state);
    expect(a.verifier).toMatch(VERIFIER_RE);
    expect(a.state.length).toBeGreaterThanOrEqual(32);
    expect(a.back).toBe('?pr=o/r/7');
  });

  it('returns only to a query on this site', () => {
    expect(safeBack('?pr=o%2Fr%2F7&from=source&page=intro')).toBe(
      '?pr=o%2Fr%2F7&from=source&page=intro',
    );
    expect(safeBack('')).toBe('');
    expect(safeBack('//evil.example/')).toBe('');
    expect(safeBack('https://evil.example/?pr=1')).toBe('');
    expect(safeBack('?a=1#x')).toBe('');
    expect(safeBack('?a=\\evil')).toBe('');
  });

  it("builds GitHub's sign-in address with no scopes", () => {
    const u = new URL(authorizeUrl('Iv1.abc', 'https://diff.pages.dev', 'st', 'ch'));
    expect(u.origin + u.pathname).toBe('https://github.com/login/oauth/authorize');
    expect(Object.fromEntries(u.searchParams)).toEqual({
      client_id: 'Iv1.abc',
      redirect_uri: 'https://diff.pages.dev/auth/callback',
      state: 'st',
      code_challenge: 'ch',
      code_challenge_method: 'S256',
      allow_signup: 'false',
    });
  });

  it("accepts GitHub's answer only for the state this tab stored", () => {
    const pending = { state: 'st', verifier: VERIFIER, back: '' };
    const q = (s: string) => new URLSearchParams(s);
    expect(checkCallback(q('code=abc&state=st'), pending)).toEqual({
      ok: true,
      code: 'abc',
      verifier: VERIFIER,
    });
    expect(checkCallback(q('code=abc&state=other'), pending).ok).toBe(false);
    expect(checkCallback(q('code=abc'), pending).ok).toBe(false);
    expect(checkCallback(q('code=abc&state=st'), null).ok).toBe(false);
    expect(checkCallback(q('state=st'), pending).ok).toBe(false);
    expect(
      checkCallback(q('error=access_denied&error_description=The+user+said+no'), pending),
    ).toEqual({ ok: false, problem: 'The user said no' });
  });
});

describe('the token function', () => {
  afterEach(() => vi.unstubAllGlobals());
  const post = (body: unknown, headers: Record<string, string> = {}) =>
    new Request('https://diff.pages.dev/api/token', {
      method: 'POST',
      headers: { origin: 'https://diff.pages.dev', 'content-type': 'application/json', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  const good = { code: 'abc123', code_verifier: VERIFIER };
  const status = async (request: Request, env: object = ENV) =>
    (await token({ request, env })).status;

  it('refuses before asking GitHub: wrong method, other origin, no app, bad input', async () => {
    const upstream = vi.fn();
    vi.stubGlobal('fetch', upstream);
    expect(await status(new Request('https://diff.pages.dev/api/token'))).toBe(405);
    expect(await status(post(good, { origin: 'https://evil.example' }))).toBe(403);
    expect(await status(new Request('https://diff.pages.dev/api/token', { method: 'POST' }))).toBe(
      403,
    );
    expect(await status(post(good), {})).toBe(503);
    expect(await status(post(good), { GITHUB_CLIENT_ID: 'x' })).toBe(503);
    expect(await status(post('not json'))).toBe(400);
    expect(await status(post(null))).toBe(400);
    expect(await status(post({ ...good, code: 'a b' }))).toBe(400);
    expect(await status(post({ ...good, code: 'x'.repeat(101) }))).toBe(400);
    expect(await status(post({ ...good, code: 7 }))).toBe(400);
    expect(await status(post({ ...good, code_verifier: 'short' }))).toBe(400);
    expect(await status(post({ ...good, code_verifier: `${VERIFIER}!` }))).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it('swaps a code for a token with the secret, the verifier and the callback address', async () => {
    const upstream = vi.fn(async () => Response.json({ access_token: 'gho_x', scope: '' }));
    vi.stubGlobal('fetch', upstream);
    const r = await token({ request: post(good), env: ENV });
    expect(r.status).toBe(200);
    expect(r.headers.get('cache-control')).toBe('no-store');
    expect(await r.json()).toEqual({ access_token: 'gho_x' });
    const [url, init] = upstream.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://github.com/login/oauth/access_token');
    expect(JSON.parse(String(init.body))).toEqual({
      client_id: 'Iv1.abc',
      client_secret: 'shh',
      code: 'abc123',
      code_verifier: VERIFIER,
      redirect_uri: 'https://diff.pages.dev/auth/callback',
    });
  });

  it("passes on GitHub's reason when it gives no token", async () => {
    vi.stubGlobal('fetch', async () =>
      Response.json({ error: 'bad_verification_code', error_description: 'The code is wrong.' }),
    );
    const r = await token({ request: post(good), env: ENV });
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: 'The code is wrong.' });
  });
});

describe('the config function', () => {
  it('gives the client ID only when both the ID and the secret are set', async () => {
    expect(await config({ env: ENV }).json()).toEqual({ clientId: 'Iv1.abc' });
    expect(await config({ env: { GITHUB_CLIENT_ID: 'Iv1.abc' } }).json()).toEqual({
      clientId: null,
    });
    expect(await config({ env: {} }).json()).toEqual({ clientId: null });
  });
});

describe('githubApi with a token', () => {
  const recorder = (statuses: number[]) => {
    const calls: { url: string; auth: string | null }[] = [];
    const f = async (url: RequestInfo | URL, init?: RequestInit) => {
      const auth = new Headers(init?.headers).get('authorization');
      calls.push({ url: String(url), auth });
      return Response.json({}, { status: statuses.shift() ?? 200 });
    };
    return { f: f as typeof fetch, calls };
  };

  it('sends the token to api.github.com as a bearer token, and nothing without one', async () => {
    const signed = recorder([]);
    await githubApi(signed.f, () => 'gho_x')('/repos/o/r');
    expect(signed.calls).toEqual([
      { url: 'https://api.github.com/repos/o/r', auth: 'Bearer gho_x' },
    ]);
    const anon = recorder([]);
    await githubApi(anon.f, () => null)('/repos/o/r');
    expect(anon.calls).toEqual([{ url: 'https://api.github.com/repos/o/r', auth: null }]);
  });

  it('forgets a refused token and asks again without it', async () => {
    const { f, calls } = recorder([401, 200]);
    const rejected = vi.fn();
    expect(await githubApi(f, () => 'gho_old', rejected)('/repos/o/r')).toEqual({});
    expect(rejected).toHaveBeenCalledOnce();
    expect(calls.map((c) => c.auth)).toEqual(['Bearer gho_old', null]);
  });
});
