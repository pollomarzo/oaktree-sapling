/**
 * Signing in with GitHub, which raises GitHub's limit from 60 to 5,000 requests an hour. Every
 * request the page makes reads public data, so the OAuth App asks for no scopes. The sign-in
 * uses GitHub's web flow with a proof key (PKCE) and a random `state`: the page sends the
 * browser to GitHub, GitHub sends it back to `/auth/callback` with a code, and
 * functions/api/token.ts swaps the code for a token. The token is kept in this browser's
 * localStorage and sent only to api.github.com.
 */

export const TOKEN_KEY = 'myst-diff.token';
/** The sign-in in progress: its state, verifier and the comparison to return to. */
export const PENDING_KEY = 'myst-diff.signin';

/** The path GitHub sends the browser back to; the OAuth App's callback address. */
export const CALLBACK_PATH = '/auth/callback';

/** Storage that never throws: a private window or blocked site data reads as empty. */
function storage(kind: 'local' | 'session') {
  const s = (): Storage | null => {
    try {
      return kind === 'local' ? localStorage : sessionStorage;
    } catch {
      return null;
    }
  };
  return {
    get: (k: string): string | null => {
      try {
        return s()?.getItem(k) ?? null;
      } catch {
        return null;
      }
    },
    set: (k: string, v: string): void => {
      try {
        s()?.setItem(k, v);
      } catch {
        // Not kept: the page works without signing in.
      }
    },
    del: (k: string): void => {
      try {
        s()?.removeItem(k);
      } catch {
        // Nothing to remove.
      }
    },
  };
}

const local = storage('local');
const session = storage('session');

export const storedToken = (): string | null => local.get(TOKEN_KEY);
export const forgetToken = (): void => local.del(TOKEN_KEY);

/** Base64url without padding (RFC 7636, appendix A). */
export function b64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

/** The S256 challenge of a PKCE verifier. */
export async function challengeOf(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return b64url(new Uint8Array(digest));
}

export interface Pending {
  state: string;
  verifier: string;
  /** The query of the comparison the reader was on, like `?pr=o/r/7`. */
  back: string;
}

/** A new random state and verifier (64 characters, inside RFC 7636's 43 to 128). */
export function newPending(back: string): Pending {
  const random = (n: number) => b64url(crypto.getRandomValues(new Uint8Array(n)));
  return { state: random(24), verifier: random(48), back: safeBack(back) };
}

/** `search` when it is a query string, else empty: the address after signing in is always this
 *  site's own page. */
export const safeBack = (search: string): string =>
  /^\?[^#\\]*$/.test(search) && !/[\r\n]/.test(search) ? search : '';

/** GitHub's sign-in address for `pending`, with no scopes. */
export function authorizeUrl(clientId: string, origin: string, state: string, challenge: string) {
  const q = new URLSearchParams({
    client_id: clientId,
    redirect_uri: `${origin}${CALLBACK_PATH}`,
    state,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    allow_signup: 'false',
  });
  return `https://github.com/login/oauth/authorize?${q}`;
}

/** Starts a sign-in: keeps the state, verifier and current comparison for this tab, then sends
 *  the browser to GitHub. */
export async function signIn(clientId: string): Promise<void> {
  const pending = newPending(location.search);
  session.set(PENDING_KEY, JSON.stringify(pending));
  const challenge = await challengeOf(pending.verifier);
  location.assign(authorizeUrl(clientId, location.origin, pending.state, challenge));
}

export type CallbackCheck =
  { ok: true; code: string; verifier: string } | { ok: false; problem: string };

/** Whether GitHub's answer (`params`) belongs to the sign-in this tab started (`pending`). */
export function checkCallback(params: URLSearchParams, pending: Pending | null): CallbackCheck {
  const error = params.get('error');
  if (error) return { ok: false, problem: params.get('error_description') || error };
  const state = params.get('state');
  if (!pending || !state || state !== pending.state) {
    return {
      ok: false,
      problem: 'the answer does not match a sign-in started in this tab. Sign in again.',
    };
  }
  const code = params.get('code');
  if (!code) return { ok: false, problem: 'GitHub sent no code.' };
  return { ok: true, code, verifier: pending.verifier };
}

/** Reads the pending sign-in once; it is removed so that its state cannot be used again. */
function takePending(): Pending | null {
  const raw = session.get(PENDING_KEY);
  session.del(PENDING_KEY);
  try {
    const p = JSON.parse(raw ?? 'null');
    return p && typeof p.state === 'string' && typeof p.verifier === 'string'
      ? { state: p.state, verifier: p.verifier, back: safeBack(String(p.back ?? '')) }
      : null;
  } catch {
    return null;
  }
}

/**
 * Finishes a sign-in on `/auth/callback`: checks the state, swaps the code for a token through
 * `/api/token`, keeps the token, and returns the address of the comparison to go back to. Throws
 * with the reason when the sign-in failed.
 */
export async function finishSignIn(): Promise<string> {
  const params = new URLSearchParams(location.search);
  history.replaceState(null, '', location.pathname);
  const pending = takePending();
  const home = `/${pending?.back ?? ''}`;
  const check = checkCallback(params, pending);
  if (!check.ok) throw Object.assign(new Error(check.problem), { home });
  const res = await fetch('/api/token', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: check.code, code_verifier: check.verifier }),
  });
  const data = (await res.json().catch(() => ({}))) as { access_token?: string; error?: string };
  if (!res.ok || !data.access_token) {
    throw Object.assign(new Error(data.error || `the server answered ${res.status}.`), { home });
  }
  local.set(TOKEN_KEY, data.access_token);
  return home;
}

/** The deployment's OAuth App client ID, or null when sign-in is not configured. */
export async function readClientId(): Promise<string | null> {
  try {
    const r = await fetch('/api/config');
    if (!r.ok) return null;
    const c = (await r.json()) as { clientId?: unknown };
    return typeof c.clientId === 'string' && c.clientId ? c.clientId : null;
  } catch {
    return null;
  }
}
