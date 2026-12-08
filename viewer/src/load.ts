/**
 * Reads the two MyST sites the viewer compares: the pull request's preview, which serves the
 * viewer at `_diff/`, and the default branch's GitHub Pages site, named in `_diff/base.json`.
 * `fetch` is a parameter, so the tests run offline.
 */
import type { MdNode } from './diff.js';

export type Fetch = (url: string) => Promise<Response>;

/** What oak writes to `_diff/base.json` (`writeDiffViewer` in src/preview.ts). */
export interface BaseFile {
  base: string;
}

export interface SitePage {
  slug: string;
  title: string;
}

export interface Site {
  root: URL;
  /** The site's `config.json`. */
  config: any;
  /** The mystmd version that built the site. */
  mystVersion?: string;
  /** The project's pages, the index page first. */
  pages: SitePage[];
}

export interface Page {
  /** The page's JSON as myst wrote it. */
  json: any;
  /** The blocks the diff compares, frontmatter and references included. */
  blocks: MdNode[];
}

async function getJson(url: URL, fetchFn: Fetch): Promise<any> {
  let r: Response;
  try {
    r = await fetchFn(url.href);
  } catch (e) {
    throw new Error(`${url.href}: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!r.ok) throw new Error(`${url.href}: HTTP ${r.status}`);
  return r.json();
}

/** Reads `config.json` at `root`. Throws when it cannot be fetched or parsed. */
export async function readSite(root: URL, fetchFn: Fetch = fetch): Promise<Site> {
  const config = await getJson(new URL('config.json', root), fetchFn);
  const project = config?.projects?.[0] ?? {};
  const pages: SitePage[] = [
    { slug: project.index ?? 'index', title: project.title ?? 'Main page' },
  ];
  for (const p of project.pages ?? []) {
    if (typeof p?.slug === 'string') pages.push({ slug: p.slug, title: p.title ?? p.slug });
  }
  return {
    root,
    config,
    mystVersion: typeof config?.myst === 'string' ? config.myst : undefined,
    pages,
  };
}

/** The URL of the JSON of page `slug`. */
export const pageJsonUrl = (site: Site, slug: string): URL => new URL(`${slug}.json`, site.root);

/**
 * An asset URL from a page's JSON, made absolute. A site built for GitHub Pages writes its base
 * path into the URL (`/<repo>/build/x.png`), and a preview, built for the domain root, does not.
 */
export function resolveAsset(url: string, siteRoot: URL): string {
  if (!url || /^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  if (url.startsWith('/')) {
    if (url.startsWith(siteRoot.pathname)) return new URL(url, siteRoot.origin).href;
    return new URL(url.slice(1), siteRoot).href;
  }
  return new URL(url, siteRoot).href;
}

const heading = (identifier: string, depth: number, text: string): MdNode => ({
  type: 'heading',
  depth,
  identifier,
  children: [{ type: 'text', value: text }],
});

const partHeading = (part: string): MdNode =>
  heading(`__part-${part}`, 2, part.charAt(0).toUpperCase() + part.slice(1));

/**
 * The top-level blocks of `nodes`, with myst's `block` wrappers opened. A block that is a part
 * (`+++ {"part": "abstract"}`) gets a heading with the part's name, where the theme shows a box.
 */
const topLevel = (nodes: MdNode[] = []): MdNode[] =>
  nodes.flatMap((b) => {
    if (b.type !== 'block') return [b];
    const part = b.data?.part;
    return typeof part === 'string'
      ? [partHeading(part), ...(b.children ?? [])]
      : (b.children ?? []);
  });

/**
 * The blocks of a page, in reading order: the title, the authors, the abstract, the body and
 * the references. The theme renders the title and authors from the frontmatter, and the abstract
 * from the frontmatter or from a part in the body, so they are made into blocks here to be
 * compared like the body.
 */
export function pageBlocks(json: any): MdNode[] {
  const blocks: MdNode[] = [];
  const fm = json?.frontmatter ?? {};
  if (typeof fm.title === 'string') blocks.push(heading('__title', 1, fm.title));
  const authors: string[] = (fm.authors ?? [])
    .map((a: any) => a?.name)
    .filter((n: unknown): n is string => typeof n === 'string');
  if (authors.length) {
    blocks.push({
      type: 'paragraph',
      identifier: '__authors',
      children: [{ type: 'text', value: authors.join(', ') }],
    });
  }
  const abstract = fm.parts?.abstract?.mdast;
  if (abstract) {
    blocks.push(partHeading('abstract'));
    blocks.push(...topLevel(abstract.children));
  }
  blocks.push(...topLevel(json?.mdast?.children));
  const cite = json?.references?.cite;
  if (cite?.order?.length) {
    blocks.push(heading('__references', 2, 'References'));
    for (const label of cite.order as string[]) {
      const d = cite.data?.[label] ?? {};
      // Keyed by DOI where there is one, so renaming the BibTeX key is no change.
      blocks.push({ type: 'bibEntry', identifier: d.doi ?? d.url ?? label, html: d.html ?? label });
    }
  }
  return blocks;
}

function walk(n: MdNode, f: (n: MdNode) => void): void {
  f(n);
  for (const c of n.children ?? []) walk(c, f);
}

async function sha256(url: string, fetchFn: Fetch): Promise<string | undefined> {
  try {
    const r = await fetchFn(url);
    if (!r.ok) return undefined;
    const buf = await crypto.subtle.digest('SHA-256', await r.arrayBuffer());
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  } catch {
    return undefined;
  }
}

/**
 * Makes the URL of every image in `blocks` absolute, and sets its `digest` to the SHA-256 of
 * its bytes, which the diff compares. An image that cannot be fetched gets no digest.
 */
export async function hashImages(blocks: MdNode[], siteRoot: URL, fetchFn: Fetch = fetch) {
  const images: MdNode[] = [];
  for (const b of blocks) walk(b, (n) => n.type === 'image' && images.push(n));
  await Promise.all(
    images.map(async (n) => {
      n.url = resolveAsset(n.url, siteRoot);
      if (n.urlOptimized) n.urlOptimized = resolveAsset(n.urlOptimized, siteRoot);
      n.digest = await sha256(n.url, fetchFn);
    }),
  );
}

/** Reads page `slug` of `site`; null when the site has no such page. */
export async function loadPage(
  site: Site,
  slug: string,
  fetchFn: Fetch = fetch,
): Promise<Page | null> {
  const url = pageJsonUrl(site, slug);
  const r = await fetchFn(url.href);
  if (r.status === 404) return null;
  if (!r.ok) throw new Error(`${url.href}: HTTP ${r.status}`);
  const json = await r.json();
  const blocks = pageBlocks(json);
  await hashImages(blocks, site.root, fetchFn);
  return { json, blocks };
}

/**
 * The stylesheets that the site's `index.html` links, which include the theme's Tailwind build
 * (`build/_assets/app-<hash>.css`). Thebe, Font Awesome and the matplotlib widget are left out.
 */
export async function siteStylesheets(root: URL, fetchFn: Fetch = fetch): Promise<string[]> {
  const r = await fetchFn(new URL('index.html', root).href);
  if (!r.ok) return [new URL('myst-theme.css', root).href];
  const doc = new DOMParser().parseFromString(await r.text(), 'text/html');
  return [...doc.querySelectorAll('link[rel=stylesheet]')]
    .map((l) => l.getAttribute('href') ?? '')
    .filter((href) => href && !/thebe|font-awesome|mpl_widget/.test(href))
    .map((href) => resolveAsset(href, root));
}

/** The base site's root, from `base.json` beside the viewer. */
export async function readBaseRoot(viewerUrl: URL, fetchFn: Fetch = fetch): Promise<URL> {
  const file = (await getJson(new URL('base.json', viewerUrl), fetchFn)) as Partial<BaseFile>;
  if (typeof file.base !== 'string') throw new Error('base.json names no base site');
  return new URL(file.base.endsWith('/') ? file.base : `${file.base}/`);
}
