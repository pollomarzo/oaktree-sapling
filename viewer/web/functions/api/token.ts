/**
 * `POST /api/token`: swaps the code that GitHub's sign-in returns for a token. GitHub's
 * `login/oauth/access_token` needs the client secret and sends no CORS headers, so the page
 * cannot ask it directly. This is the only code that sees `GITHUB_CLIENT_SECRET`, and it stores
 * and logs nothing. The proof key (PKCE) ties the code to the browser that started the sign-in.
 */

interface Context {
  request: Request;
  env: { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string };
}

const json = (body: unknown, status = 200): Response =>
  Response.json(body, { status, headers: { 'cache-control': 'no-store' } });

/** The shapes GitHub gives a code and RFC 7636 gives a verifier. */
export const CODE_RE = /^[A-Za-z0-9_-]{1,100}$/;
export const VERIFIER_RE = /^[A-Za-z0-9._~-]{43,128}$/;

export async function onRequest({ request, env }: Context): Promise<Response> {
  if (request.method !== 'POST') return json({ error: 'Use POST.' }, 405);
  const origin = new URL(request.url).origin;
  if (request.headers.get('origin') !== origin) {
    return json({ error: 'Cross-origin request refused.' }, 403);
  }
  if (!env.GITHUB_CLIENT_ID || !env.GITHUB_CLIENT_SECRET) {
    return json({ error: 'Sign-in is not configured on this deployment.' }, 503);
  }
  let body: { code?: unknown; code_verifier?: unknown } | null;
  try {
    body = await request.json();
  } catch {
    return json({ error: 'Bad request.' }, 400);
  }
  const code = body?.code;
  const verifier = body?.code_verifier;
  if (typeof code !== 'string' || !CODE_RE.test(code)) return json({ error: 'Bad code.' }, 400);
  if (typeof verifier !== 'string' || !VERIFIER_RE.test(verifier)) {
    return json({ error: 'Bad verifier.' }, 400);
  }
  const res = await fetch('https://github.com/login/oauth/access_token', {
    method: 'POST',
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      'user-agent': 'myst-diff',
    },
    body: JSON.stringify({
      client_id: env.GITHUB_CLIENT_ID,
      client_secret: env.GITHUB_CLIENT_SECRET,
      code,
      code_verifier: verifier,
      redirect_uri: `${origin}/auth/callback`,
    }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    access_token?: string;
    error?: string;
    error_description?: string;
  };
  if (!data.access_token) {
    return json(
      { error: data.error_description || data.error || `GitHub answered ${res.status}.` },
      400,
    );
  }
  return json({ access_token: data.access_token });
}
