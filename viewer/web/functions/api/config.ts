/**
 * `GET /api/config`: the OAuth App's client ID, which is public by design, or null when the
 * deployment has no sign-in. The page shows "Sign-in not configured" for null.
 */

interface Context {
  env: { GITHUB_CLIENT_ID?: string; GITHUB_CLIENT_SECRET?: string };
}

export function onRequestGet({ env }: Context): Response {
  const configured = !!(env.GITHUB_CLIENT_ID && env.GITHUB_CLIENT_SECRET);
  return Response.json(
    { clientId: configured ? env.GITHUB_CLIENT_ID : null },
    { headers: { 'cache-control': 'no-store' } },
  );
}
