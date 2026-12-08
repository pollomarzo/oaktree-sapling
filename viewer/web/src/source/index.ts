/**
 * The sides of a pull request rendered from its MyST source in the browser, for pull requests
 * with no preview site. resolve.ts loads this module only when it is needed, so comparing
 * deployed sites does not download the parser.
 */
import { hashImages, pageBlocks, type Fetch, type Site } from '../../../src/load.js';
import type { Side } from '../../../src/side.js';
import type { GhGet } from '../github.js';
import type { PrContext, SideResult } from '../resolve.js';
import { doiFetch, DoiLookup } from './citations.js';
import { extname, rawUrl, type RepoAt } from './paths.js';
import { readProject, type SourceIO } from './project.js';
import { renderProject } from './render.js';

/** The theme's stylesheets: the book-theme CSS that `npm run build:web` copies beside the page
 *  from oak's pinned myst-theme release, and the KaTeX CSS the theme links. */
const STYLESHEETS = ['theme.css', 'https://cdn.jsdelivr.net/npm/katex@0.15.2/dist/katex.min.css'];

/** DOI lookups are shared by both sides and kept for the page's life. */
const lookup = new DoiLookup(doiFetch());

/** Reads files of `at` from raw.githubusercontent.com, each once, and lists them with the git
 *  trees API (one call, made only when the project has no `toc`). */
export function repoIO(at: RepoAt, gh: GhGet, fetchFn: Fetch): SourceIO {
  const files = new Map<string, Promise<string | null>>();
  let listing: Promise<string[]> | undefined;
  const text = async (url: string) => {
    const r = await fetchFn(url);
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.text();
  };
  return {
    file(path) {
      let found = files.get(path);
      if (!found) files.set(path, (found = text(rawUrl(at, path))));
      return found;
    },
    remote: (url) => text(url).catch(() => null),
    listFiles: () =>
      (listing ??= gh(`/repos/${at.owner}/${at.repo}/git/trees/${at.sha}?recursive=1`).then(
        (tree) =>
          (tree?.tree ?? [])
            .filter((e: any) => e.type === 'blob' && typeof e.path === 'string')
            .map((e: any) => e.path as string),
      )),
  };
}

/** One side rendered from the source of `at`. Throws when the project cannot be read. */
export async function sourceSide(
  label: string,
  at: RepoAt,
  io: SourceIO,
  fetchFn: Fetch,
): Promise<{ side: Side; notes: string[] }> {
  const project = await readProject(io);
  const rendered = await renderProject(project, at, io, lookup);
  // Page titles as a build lists them: the page's own title, the project's for the index.
  const titled = project.pages.map((p, i) => ({
    ...p,
    title:
      (i === 0 && project.config.title) || rendered.pages.get(p.slug)?.frontmatter.title || p.title,
  }));
  const [index, ...rest] = titled;
  const root = new URL(rawUrl(at, ''));
  const site: Site = {
    root,
    config: {
      projects: [
        {
          ...projectMetadata(project.config),
          index: index!.slug,
          pages: rest.map((p) => ({ slug: p.slug, title: p.title, level: p.level })),
        },
      ],
    },
    pages: titled.map((p) => ({ slug: p.slug, title: p.title })),
  };
  const notes = [...project.skipped, ...rendered.problems];
  if (project.pages.some((p) => extname(p.file) === '.ipynb')) {
    notes.push('notebooks show their stored outputs; nothing was run');
  }
  const side: Side = {
    label,
    site,
    async loadPage(slug) {
      const json = rendered.pages.get(slug);
      if (!json) return null;
      const project = slug === index!.slug ? site.config.projects[0] : undefined;
      const blocks = pageBlocks(structuredClone(json), project);
      await hashImages(blocks, root, fetchFn);
      return { json, blocks };
    },
    pageHash: async (slug) => rendered.pages.get(slug)?.sha256,
    stylesheets: async () => STYLESHEETS.map((s) => new URL(s, document.baseURI).href),
  };
  return { side, notes };
}

const short = (sha: string) => sha.slice(0, 7);

/** The project fields that a build writes to `config.json` and a reader sees. */
const projectMetadata = (config: Record<string, any>) =>
  Object.fromEntries(
    ['title', 'short_title', 'subtitle', 'description', 'venue', 'keywords', 'date', 'doi']
      .filter((k) => config[k] != null)
      .map((k) => [k, config[k]]),
  );

async function sideResult(
  ctx: PrContext,
  at: RepoAt | null,
  label: string,
  what: string,
): Promise<SideResult> {
  if (!at) return { ok: false, problem: "The pull request's repository is no longer on GitHub." };
  try {
    const io = repoIO(at, ctx.gh, ctx.fetchFn);
    const { side, notes } = await sourceSide(label, at, io, ctx.fetchFn);
    return { ok: true, side, via: 'its source', notes };
  } catch (e) {
    const reason = e instanceof Error ? e.message : String(e);
    return {
      ok: false,
      problem: `Could not render the ${what} from source (${at.owner}/${at.repo} at ${short(at.sha)}): ${reason}.`,
    };
  }
}

export const sourceHead = (ctx: PrContext): Promise<SideResult> =>
  sideResult(
    ctx,
    ctx.pr.head,
    `pull request #${ctx.pr.ref.number} at ${short(ctx.pr.head?.sha ?? '')}, from source`,
    'pull request',
  );

export const sourceBase = (ctx: PrContext): Promise<SideResult> =>
  sideResult(
    ctx,
    ctx.pr.base,
    `${ctx.pr.baseRef} at ${short(ctx.pr.base.sha)}, from source`,
    'base',
  );
