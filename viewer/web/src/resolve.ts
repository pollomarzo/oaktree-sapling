/**
 * Finds the two sides of a pull request: the head (the pull request's version) and the base (the
 * published site). Each way of finding them is a {@link SideSource}, tried in order, so another
 * source can be added after {@link deployedSites}.
 */
import type { Fetch } from '../../src/load.js';
import { siteSide, type Side } from '../../src/side.js';
import {
  baseCandidates,
  oakPreview,
  otherCandidates,
  type Candidate,
  type Comment,
  type DeploymentWithStatus,
  type GhGet,
  type PrRef,
} from './github.js';

export interface PrInfo {
  ref: PrRef;
  title: string;
  url: string;
  headSha: string;
  baseRef: string;
  homepage: string | null;
}

export interface PrContext {
  pr: PrInfo;
  gh: GhGet;
  fetchFn: Fetch;
  /** The pull request's comments, read once. */
  comments(): Promise<Comment[]>;
}

export type SideResult = { ok: true; side: Side; via: string } | { ok: false; problem: string };

/** One way to find the sides of a pull request. */
export interface SideSource {
  head(ctx: PrContext): Promise<SideResult>;
  base(ctx: PrContext): Promise<SideResult>;
}

/** Reads the pull request and its repository; null when either does not exist. */
export async function readPr(ref: PrRef, gh: GhGet): Promise<PrInfo | null> {
  const repoPath = `/repos/${ref.owner}/${ref.repo}`;
  const [pr, repo] = await Promise.all([gh(`${repoPath}/pulls/${ref.number}`), gh(repoPath)]);
  if (!pr || !repo) return null;
  return {
    ref,
    title: String(pr.title ?? ''),
    url: String(pr.html_url ?? ''),
    headSha: String(pr.head?.sha ?? ''),
    baseRef: String(pr.base?.ref ?? repo.default_branch ?? 'main'),
    homepage: typeof repo.homepage === 'string' ? repo.homepage : null,
  };
}

export function prContext(pr: PrInfo, gh: GhGet, fetchFn: Fetch): PrContext {
  let comments: Promise<Comment[]> | undefined;
  return {
    pr,
    gh,
    fetchFn,
    comments: () =>
      (comments ??= gh(
        `/repos/${pr.ref.owner}/${pr.ref.repo}/issues/${pr.ref.number}/comments?per_page=100`,
      ).then((c) => (Array.isArray(c) ? c : []))),
  };
}

/** The first of `urls` that serves a MyST site, as a side labelled by `label`. */
async function firstSite(
  urls: { url: string; via: string }[],
  label: (url: string) => string,
  fetchFn: Fetch,
): Promise<{ side: Side; via: string } | null> {
  for (const { url, via } of urls) {
    try {
      return { side: await siteSide(label(url), new URL(url), fetchFn), via };
    } catch {
      // Not a MyST site, or not reachable: try the next.
    }
  }
  return null;
}

/** The head commit's deployments, each with its newest status; at most three are read. */
async function deployments(ctx: PrContext): Promise<DeploymentWithStatus[]> {
  const { owner, repo } = ctx.pr.ref;
  const list = await ctx.gh(`/repos/${owner}/${repo}/deployments?sha=${ctx.pr.headSha}&per_page=3`);
  if (!Array.isArray(list)) return [];
  return Promise.all(
    list.slice(0, 3).map(async (d: any) => {
      const statuses = await ctx.gh(
        `/repos/${owner}/${repo}/deployments/${d.id}/statuses?per_page=1`,
      );
      return { ...d, status: Array.isArray(statuses) ? statuses[0] : undefined };
    }),
  );
}

/** Sites deployed somewhere that serves MyST's JSON: a preview host for the head, the repository's
 *  homepage or GitHub Pages site for the base. */
export const deployedSites: SideSource = {
  async head(ctx) {
    const { owner, repo, number } = ctx.pr.ref;
    const label = (url: string) => `pull request #${number}: ${url}`;
    const comments = await ctx.comments();
    const oak = oakPreview(comments);
    const tried: string[] = [];
    if (oak.kind === 'site') {
      const found = await firstSite(
        [{ url: oak.url, via: "oak's preview comment" }],
        label,
        ctx.fetchFn,
      );
      if (found) return { ok: true, ...found };
      tried.push(oak.url);
    }
    const statuses = await ctx.gh(
      `/repos/${owner}/${repo}/commits/${ctx.pr.headSha}/statuses?per_page=100`,
    );
    const others: Candidate[] = otherCandidates({
      deployments: await deployments(ctx),
      statuses: Array.isArray(statuses) ? statuses : [],
      comments,
    }).filter((c) => !tried.includes(c.url));
    const found = await firstSite(others.slice(0, 5), label, ctx.fetchFn);
    if (found) return { ok: true, ...found };
    tried.push(...others.slice(0, 5).map((c) => c.url));
    if (tried.length) {
      return {
        ok: false,
        problem: `None of the preview addresses found serve a MyST site: ${tried.join(', ')}.`,
      };
    }
    if (oak.kind === 'artifact') {
      return {
        ok: false,
        problem:
          "This pull request's preview is only a downloadable artifact: oak attaches the built site to the Build paper run when the journal has no Cloudflare preview.",
      };
    }
    return {
      ok: false,
      problem:
        'Found no preview of this pull request: no oak preview comment, deployment or preview link in its comments.',
    };
  },

  async base(ctx) {
    const { owner, repo } = ctx.pr.ref;
    const urls = baseCandidates({ owner, name: repo, homepage: ctx.pr.homepage });
    const found = await firstSite(
      urls.map((url) => ({
        url,
        via: url === urls[urls.length - 1] ? 'GitHub Pages' : "the repository's homepage",
      })),
      (url) => `${ctx.pr.baseRef}: ${url}`,
      ctx.fetchFn,
    );
    if (found) return { ok: true, ...found };
    return {
      ok: false,
      problem: `Found no published MyST site of ${owner}/${repo}; tried ${urls.join(' and ')}.`,
    };
  },
};

/** Each side from the first source that finds it, else every source's reason. */
export async function resolveSides(
  ctx: PrContext,
  sources: SideSource[] = [deployedSites],
): Promise<{ head: SideResult; base: SideResult }> {
  const first = async (which: 'head' | 'base'): Promise<SideResult> => {
    const problems: string[] = [];
    for (const source of sources) {
      const r = await source[which](ctx);
      if (r.ok) return r;
      problems.push(r.problem);
    }
    return { ok: false, problem: problems.join(' ') };
  };
  const [head, base] = await Promise.all([first('head'), first('base')]);
  return { head, base };
}
