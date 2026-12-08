/**
 * Reads the MyST sites that the viewer compares: their `config.json`, page JSON, images and
 * stylesheets. `fetch` is a parameter, so the tests run offline and the website can fall back to
 * its proxy.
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

export type PageStatus = 'same' | 'added' | 'removed' | 'changed';

/** One page of the comparison: its slug on each side that has it. */
export interface PagePair {
  /** The head's slug, else the base's. */
  key: string;
  title: string;
  baseSlug?: string;
  headSlug?: string;
  status: PageStatus;
}

/**
 * The pages of both sites, in the head's order, then the pages that only the base has. The two
 * index pages are one pair whatever their slugs.
 */
export function pairPages(base: Site, head: Site): PagePair[] {
  const [baseIndex, ...baseRest] = base.pages;
  const [headIndex, ...headRest] = head.pages;
  const pairs: PagePair[] = [
    {
      key: headIndex!.slug,
      title: headIndex!.title,
      baseSlug: baseIndex!.slug,
      headSlug: headIndex!.slug,
      status: 'same',
    },
  ];
  const inBase = new Set(baseRest.map((p) => p.slug));
  const inHead = new Set(headRest.map((p) => p.slug));
  for (const p of headRest) {
    const both = inBase.has(p.slug);
    pairs.push({
      key: p.slug,
      title: p.title,
      headSlug: p.slug,
      ...(both ? { baseSlug: p.slug } : {}),
      status: both ? 'same' : 'added',
    });
  }
  for (const p of baseRest) {
    if (!inHead.has(p.slug))
      pairs.push({ key: p.slug, title: p.title, baseSlug: p.slug, status: 'removed' });
  }
  return pairs;
}

/** The `sha256` that myst writes in the JSON of page `slug`, a hash of the page's source. */
export async function pageHash(site: Site, slug: string, fetchFn: Fetch = fetch) {
  const r = await fetchFn(pageJsonUrl(site, slug).href);
  const sha = r.ok ? (await r.json())?.sha256 : undefined;
  return typeof sha === 'string' ? sha : undefined;
}

type Hash = (slug: string) => Promise<string | undefined>;

/**
 * `pairs` with each page on both sides marked `changed` when its two hashes differ. It reads every
 * page of both sides, so above `limit` pages it returns `pairs` as they are.
 */
export async function markChangedPages(
  pairs: PagePair[],
  baseHash: Hash,
  headHash: Hash,
  limit = 40,
): Promise<PagePair[]> {
  if (pairs.length > limit) return pairs;
  return Promise.all(
    pairs.map(async (p) => {
      if (p.status !== 'same' || !p.baseSlug || !p.headSlug) return p;
      try {
        const [a, b] = await Promise.all([baseHash(p.baseSlug), headHash(p.headSlug)]);
        return a && b && a !== b ? { ...p, status: 'changed' as const } : p;
      } catch {
        return p;
      }
    }),
  );
}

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

const licenseText = (l: any): string | undefined =>
  typeof l === 'string'
    ? l
    : (l?.content?.id ?? l?.content?.name ?? l?.id ?? l?.code?.id ?? undefined);

/**
 * The metadata a reader sees around the title, as one line: the project's title and short title
 * (from `config.json`, given as `project` for the index page only, since `myst.yml` sets them
 * for the whole site), then the page's venue, subject, keywords, date, DOI and license. Null when
 * there is none.
 */
export function metadataBlock(fm: any, project?: any): MdNode | null {
  const str = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
  const items: [string, string | undefined][] = [
    ['Project title', str(project?.title)],
    ['Short title', str(project?.short_title)],
    ['Venue', str(fm.venue?.title) ?? str(fm.venue)],
    ['Subject', str(fm.subject)],
    ['Keywords', Array.isArray(fm.keywords) ? fm.keywords.join(', ') || undefined : undefined],
    ['Date', str(fm.date)],
    ['DOI', str(fm.doi)],
    ['License', licenseText(fm.license)],
  ];
  const line = items
    .filter((i): i is [string, string] => !!i[1])
    .map(([k, v]) => `${k}: ${v}`)
    .join(' · ');
  if (!line) return null;
  // A div, since myst-to-react drops the class of a paragraph.
  return {
    type: 'div',
    identifier: '__metadata',
    class: 'diff-metadata',
    children: [{ type: 'paragraph', children: [{ type: 'text', value: line }] }],
  };
}

/**
 * The blocks of a page, in reading order: the title, the authors, the metadata line, the
 * abstract, the body and the references. The theme renders the title, authors and metadata from
 * the frontmatter, and the abstract from the frontmatter or from a part in the body, so they are
 * made into blocks here to be compared like the body. `project` is the site's project, for the
 * index page.
 */
export function pageBlocks(json: any, project?: any): MdNode[] {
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
  const meta = metadataBlock(fm, project);
  if (meta) blocks.push(meta);
  const abstract = fm.parts?.abstract?.mdast;
  if (abstract) {
    // mystmd wraps a frontmatter abstract in a part block, which brings its own heading.
    const parts = topLevel(abstract.children);
    if (parts[0]?.identifier !== '__part-abstract') blocks.push(partHeading('abstract'));
    blocks.push(...parts);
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
  // Cloudflare Pages answers a missing file with the site's index.html and a 200.
  const html = r.headers.get('content-type')?.startsWith('text/html');
  if (r.status === 404 || (r.ok && html)) return null;
  if (!r.ok) throw new Error(`${url.href}: HTTP ${r.status}`);
  const json = await r.json();
  const blocks = pageBlocks(
    json,
    slug === site.pages[0]?.slug ? site.config?.projects?.[0] : undefined,
  );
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
