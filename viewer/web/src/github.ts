/**
 * Reads a pull request from GitHub's REST API, unauthenticated, and finds the addresses of its
 * preview site and of the published site of its repository. The parsing is pure; the API calls
 * take the fetch as a parameter.
 */
import { PREVIEW_HOST_SUFFIXES } from './proxy-rules.js';

export interface PrRef {
  owner: string;
  repo: string;
  number: number;
}

const NAME = '[A-Za-z0-9_.-]+';

/** A pull request from its URL (`https://github.com/o/r/pull/7`, with or without the scheme or a
 *  trailing path), `o/r#7` or `o/r/7`; null for anything else. */
export function parsePrInput(input: string): PrRef | null {
  const s = input.trim();
  const m =
    new RegExp(
      `^(?:https?://)?(?:www\\.)?github\\.com/(${NAME})/(${NAME})/pull/(\\d+)(?:[/?#].*)?$`,
    ).exec(s) ?? new RegExp(`^(${NAME})/(${NAME})(?:#|/)(\\d+)$`).exec(s);
  if (!m) return null;
  return { owner: m[1]!, repo: m[2]!, number: Number(m[3]) };
}

/** The `?pr=` value for a pull request: `owner/repo/number`. */
export const prParam = (pr: PrRef): string => `${pr.owner}/${pr.repo}/${pr.number}`;

/* --------------------------------------------------------------------------
 * The GitHub API
 * ------------------------------------------------------------------------ */

/** GitHub refused because the unauthenticated limit (60 requests an hour) is used up. */
export class RateLimitError extends Error {
  constructor(readonly reset: Date | null) {
    super('GitHub API rate limit exceeded');
  }
}

export type GhGet = (path: string) => Promise<any>;

/**
 * A GET on api.github.com that returns the JSON, null on a 404, and throws a
 * {@link RateLimitError} when the limit is used up. It sends the signed-in reader's token, from
 * `token()`, as `Authorization: Bearer`, and only to api.github.com: never through the proxy.
 * When GitHub refuses the token (401), `rejected()` is called and the request is sent again
 * without it.
 */
export function githubApi(
  fetchFn: typeof fetch = (i, init) => fetch(i, init),
  token: () => string | null = () => null,
  rejected: () => void = () => {},
): GhGet {
  const get = (path: string, auth: string | null) =>
    fetchFn(`https://api.github.com${path}`, {
      headers: {
        accept: 'application/vnd.github+json',
        ...(auth ? { authorization: `Bearer ${auth}` } : {}),
      },
    });
  return async (path) => {
    const auth = token();
    let r = await get(path, auth);
    if (auth && r.status === 401) {
      rejected();
      r = await get(path, null);
    }
    if ((r.status === 403 || r.status === 429) && r.headers.get('x-ratelimit-remaining') === '0') {
      const reset = Number(r.headers.get('x-ratelimit-reset'));
      throw new RateLimitError(reset ? new Date(reset * 1000) : null);
    }
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`GitHub answered ${r.status} for ${path}`);
    return r.json();
  };
}

/* --------------------------------------------------------------------------
 * Finding addresses
 * ------------------------------------------------------------------------ */

/** The first line of oak's preview comment (`stickyMarker(STICKY_PREVIEW)` in src/). */
export const OAK_PREVIEW_MARKER = '<!-- oak-sticky: oak-preview -->';

const URL_IN_TEXT = /https?:\/\/[^\s)<>\]"'`]+/g;

/** The http(s) links in `text`, with trailing punctuation removed. */
export const linksIn = (text: string): string[] =>
  (text.match(URL_IN_TEXT) ?? []).map((u) => u.replace(/[.,;:!?]+$/, ''));

/** Whether `url` is on a host that serves previews or Pages sites. */
export function onPreviewHost(url: string): boolean {
  try {
    const host = new URL(url).hostname.toLowerCase();
    return PREVIEW_HOST_SUFFIXES.some((s) => host.endsWith(`.${s}`));
  } catch {
    return false;
  }
}

/** The site root a link points into: a file name (`x.pdf`, `index.html`), query and fragment
 *  are removed, and the path ends with `/`. */
export function siteRootOf(url: string): string {
  const u = new URL(url);
  u.search = '';
  u.hash = '';
  u.pathname = u.pathname.replace(/\/[^/]*\.[A-Za-z0-9]+$/, '/');
  if (!u.pathname.endsWith('/')) u.pathname += '/';
  return u.href;
}

export interface Comment {
  body?: string;
  created_at?: string;
  updated_at?: string;
}

export type OakComment =
  { kind: 'none' } | { kind: 'site'; url: string; at: string } | { kind: 'artifact'; at: string };

/** oak's preview comment on the pull request: the preview's address, or that the preview is a
 *  downloadable artifact (oak's fallback when the journal has no Cloudflare preview). */
export function oakPreview(comments: Comment[]): OakComment {
  const c = [...comments].reverse().find((x) => x.body?.trimStart().startsWith(OAK_PREVIEW_MARKER));
  if (!c?.body) return { kind: 'none' };
  const at = c.updated_at ?? c.created_at ?? '';
  const url = linksIn(c.body).find((u) => !/^https?:\/\/([^/]*\.)?github\.com\//.test(u));
  if (!url || /\*\*Preview build ready\*\*/.test(c.body)) return { kind: 'artifact', at };
  return { kind: 'site', url: siteRootOf(url.replace(/\/_diff\/?$/, '/')), at };
}

export interface Candidate {
  url: string;
  /** Where the address was found, for the reader. */
  via: string;
  at: string;
}

/** A deployment with its newest status, as `/deployments` and `/deployments/{id}/statuses`
 *  return them. */
export interface DeploymentWithStatus {
  created_at?: string;
  environment?: string;
  status?: { state?: string; environment_url?: string; target_url?: string; created_at?: string };
}

export interface CommitStatus {
  state?: string;
  context?: string;
  target_url?: string | null;
  created_at?: string;
}

/**
 * Preview addresses other than oak's comment, newest first within each kind: the head commit's
 * successful deployments, its commit statuses that link a preview host, then links to a preview
 * host in the pull request's comments.
 */
export function otherCandidates(input: {
  deployments: DeploymentWithStatus[];
  statuses: CommitStatus[];
  comments: Comment[];
}): Candidate[] {
  const newest = (a: Candidate, b: Candidate) => b.at.localeCompare(a.at);
  const deployments = input.deployments
    .filter((d) => d.status?.state === 'success')
    .map((d) => ({
      url: d.status?.environment_url || d.status?.target_url || '',
      via: `the deployment to ${d.environment ?? 'an environment'}`,
      at: d.status?.created_at ?? d.created_at ?? '',
    }))
    .filter((c) => /^https:\/\//.test(c.url))
    .sort(newest);
  const statuses = input.statuses
    .filter((s) => s.state === 'success' && s.target_url && onPreviewHost(s.target_url))
    .map((s) => ({
      url: s.target_url!,
      via: `the status ${s.context ?? ''}`.trim(),
      at: s.created_at ?? '',
    }))
    .sort(newest);
  const links = input.comments
    .flatMap((c) =>
      linksIn(c.body ?? '')
        .filter(onPreviewHost)
        .map((url) => ({
          url,
          via: 'a link in the comments',
          at: c.updated_at ?? c.created_at ?? '',
        })),
    )
    .sort(newest);
  const out = new Map<string, Candidate>();
  for (const c of [...deployments, ...statuses, ...links]) {
    const url = siteRootOf(c.url);
    if (!out.has(url)) out.set(url, { ...c, url });
  }
  return [...out.values()];
}

/** The published site's possible addresses, in order: the repository's homepage, then its
 *  GitHub Pages address. GitHub's `/pages` endpoint needs a token, so it is not asked. */
export function baseCandidates(repo: {
  owner: string;
  name: string;
  homepage?: string | null;
}): string[] {
  const out: string[] = [];
  if (repo.homepage && /^https?:\/\//.test(repo.homepage)) out.push(siteRootOf(repo.homepage));
  const host = `${repo.owner.toLowerCase()}.github.io`;
  out.push(repo.name.toLowerCase() === host ? `https://${host}/` : `https://${host}/${repo.name}/`);
  return [...new Set(out)];
}
