/**
 * The diff viewer's logic (viewer/src), on small mdast trees shaped like the JSON that mystmd
 * writes: block matching, the word diff, what counts as the same citation, cross-reference or
 * image, and reading a site. The page itself is checked in a browser, outside `npm test`.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { THEME_VERSION } from '../src/assets.js';
import { changeOps, diffBlocks, tokenize, type MdNode } from '../viewer/src/diff.js';
import {
  hashImages,
  loadPage,
  markChangedPages,
  pageBlocks,
  pairPages,
  readBaseRoot,
  readSite,
  resolveAsset,
  type Fetch,
  type Site,
} from '../viewer/src/load.js';

const text = (value: string): MdNode => ({ type: 'text', value });
const para = (...children: (string | MdNode)[]): MdNode => ({
  type: 'paragraph',
  children: children.map((c) => (typeof c === 'string' ? text(c) : c)),
});
/** A DOI citation as mystmd writes it: the identifier is the DOI, the label the BibTeX key. */
const cite = (doi: string, label: string, shown: string): MdNode => ({
  type: 'cite',
  kind: 'parenthetical',
  label,
  identifier: `doi:${doi}`,
  enumerator: '1',
  children: [text(shown)],
});
const xref = (id: string, enumerator: string): MdNode => ({
  type: 'crossReference',
  identifier: id,
  label: id,
  kind: 'equation',
  enumerator,
  children: [text(`(${enumerator})`)],
});
const image = (url: string, digest?: string): MdNode => ({
  type: 'image',
  url,
  urlSource: 'figures/map.png',
  ...(digest ? { digest } : {}),
});
const math = (value: string, label = 'eq:growth'): MdNode => ({
  type: 'math',
  value,
  label,
  identifier: label,
});

/** The classes of the spans the diff added inside a block, with their text. */
function marks(n: MdNode, out: string[] = []): string[] {
  if (n.type === 'span' && typeof n.class === 'string')
    out.push(`${n.class}:${(n.children ?? []).map((c) => c.value ?? c.type).join('')}`);
  else if (typeof n.class === 'string' && n.class.includes('diff-') && n.type !== 'div')
    out.push(`${n.class}:${n.type}`);
  for (const c of n.children ?? []) marks(c, out);
  return out;
}

const statuses = (base: MdNode[], head: MdNode[]) =>
  diffBlocks(base, head).ops.map((o) => (o.kind === 'match' ? o.status : o.kind));

describe('viewer pins', () => {
  it('renders with the myst-theme release that THEME_VERSION pins', () => {
    // A theme bump fails here until package.json moves the viewer's packages with it.
    const version = THEME_VERSION.split('@').pop();
    const dev = JSON.parse(readFileSync('package.json', 'utf8')).devDependencies;
    for (const name of ['myst-to-react', '@myst-theme/providers', '@myst-theme/common']) {
      expect(dev[name], name).toBe(version);
    }
  });
});

describe('tokenize', () => {
  it('splits words, spaces and punctuation, and loses nothing', () => {
    const s = 'Land-cover change, in 2014.';
    expect(tokenize(s)).toEqual([
      'Land',
      '-',
      'cover',
      ' ',
      'change',
      ',',
      ' ',
      'in',
      ' ',
      '2014',
      '.',
    ]);
    expect(tokenize(s).join('')).toBe(s);
  });
});

describe('diffBlocks', () => {
  it('matches identical pages with no change', () => {
    const page = [para('One.'), para('Two.')];
    const d = diffBlocks(page, page);
    expect(d.ops.map((o) => o.kind === 'match' && o.status)).toEqual(['eq', 'eq']);
    expect(changeOps(d.ops)).toEqual([]);
    expect(d.counts).toEqual({ ins: 0, del: 0, mod: 0, minor: 0, moved: 0 });
  });

  it('marks the changed words of an edited paragraph on both sides', () => {
    const d = diffBlocks(
      [para('This research highlights the significant influence of expansion.')],
      [para('This study demonstrates the strong influence of expansion.')],
    );
    expect(d.ops).toEqual([{ kind: 'match', a: 0, b: 0, status: 'mod' }]);
    expect(marks(d.a[0]!)).toEqual(['diff-del:research highlights', 'diff-del:significant']);
    expect(marks(d.b[0]!)).toEqual(['diff-ins:study demonstrates', 'diff-ins:strong']);
    expect(d.a[0]).toMatchObject({ type: 'div', class: 'diff-block diff-mod', html_id: 'dl-a-0' });
  });

  it('aligns around an inserted and a deleted paragraph', () => {
    const intro = para('Land use and land cover change is a driver of climate change.');
    const methods = para('We correlated the soy-planted area with albedo and temperature.');
    const results = para('Albedo rose with the planted area in every municipality.');
    const added = para('Population values follow an exponential growth model.');
    const d = diffBlocks([intro, methods, results], [intro, added, results]);
    expect(d.ops.map((o) => o.kind).sort()).toEqual(['del', 'ins', 'match', 'match']);
    expect(d.counts).toMatchObject({ ins: 1, del: 1, mod: 0 });
    expect(d.b[1]).toMatchObject({ class: 'diff-block diff-ins' });
    expect(d.a[1]).toMatchObject({ class: 'diff-block diff-del' });
  });

  it('marks a paragraph that moved, once', () => {
    const a = para('The first paragraph talks about land cover in Mato Grosso.');
    const b = para('The second paragraph is about albedo and surface temperature.');
    const c = para('The third paragraph discusses net primary productivity.');
    const d = diffBlocks([a, b, c], [b, c, a]);
    expect(d.counts.moved).toBe(1);
    expect(changeOps(d.ops)).toHaveLength(1);
  });

  it('keys a citation on its DOI, so a renamed BibTeX key is no change', () => {
    const base = [
      para(
        'Drivers of change ',
        cite('10.1038/nclimate2196', 'Luyssaert2014Land', 'Luyssaert et al., 2014'),
        '.',
      ),
    ];
    const head = [
      para(
        'Drivers of change ',
        cite('10.1038/nclimate2196', 'Luyssaert_2014', 'Luyssaert et al., 2014'),
        '.',
      ),
    ];
    expect(statuses(base, head)).toEqual(['eq']);
  });

  it('marks an added citation as inserted, on the cite itself', () => {
    const one = cite('10.1038/nclimate2196', 'L', 'Luyssaert et al., 2014');
    const two = cite('10.5194/esd-8-369-2017', 'P', 'Prestele et al., 2017');
    const d = diffBlocks(
      [para('Drivers of change (', one, ').')],
      [para('Drivers of change (', one, two, ').')],
    );
    expect(d.ops).toEqual([{ kind: 'match', a: 0, b: 0, status: 'mod' }]);
    // The class goes on the cite so that the theme still renders the cites as one group.
    expect(marks(d.b[0]!)).toEqual(['diff-ins:cite']);
  });

  it('calls a cross-reference whose number alone changed a minor change', () => {
    const base = [para('Population follows ', xref('eq:growth', '1'), '.')];
    const head = [para('Population follows ', xref('eq:growth', '2'), '.')];
    const d = diffBlocks(base, head);
    expect(d.ops).toEqual([{ kind: 'match', a: 0, b: 0, status: 'minor' }]);
    expect(d.counts).toMatchObject({ minor: 1, mod: 0 });
    expect(d.b[0]).toMatchObject({ class: 'diff-block diff-minor' });
    expect(marks(d.b[0]!)).toEqual(['diff-minor:crossReference']);
  });

  it('compares display math by its source, and matches it by label', () => {
    expect(statuses([math('P(t) = P_0 e^{r t}')], [math('P(t) = P_0 e^{r t}')])).toEqual(['eq']);
    expect(statuses([math('P(t) = P_0 e^{r t}')], [math('P(t) = P_0 e^{r (t - t_0)}')])).toEqual([
      'mod',
    ]);
  });

  it('compares images by the hash of their bytes, not their URL', () => {
    // mystmd names the copy after the file's path, modification time and size.
    const before = image('/build/map-be685ebf05cc93f4a2c15366d75f5b71.png', 'aaa');
    const sameBytes = image('/build/map-0123456789abcdef0123456789abcdef.png', 'aaa');
    const newBytes = image('/build/map-0123456789abcdef0123456789abcdef.png', 'bbb');
    const fig = (img: MdNode): MdNode => ({ type: 'container', kind: 'figure', children: [img] });
    expect(statuses([fig(before)], [fig(sameBytes)])).toEqual(['eq']);
    expect(statuses([fig(before)], [fig(newBytes)])).toEqual(['mod']);
  });

  // msa-em/um-methods#5: a badge with the same bytes at both commits was a delete and an insert,
  // because the atom was keyed by its raw.githubusercontent.com address, which names the commit.
  it('matches an image rendered from source at two commits by its bytes', () => {
    const raw = (sha: string, digest?: string): MdNode => ({
      type: 'image',
      url: `https://raw.githubusercontent.com/o/paper/${sha}/figures/badge.svg`,
      ...(digest ? { digest } : {}),
    });
    const badge = (img: MdNode): MdNode => para({ type: 'link', url: '/review', children: [img] });
    expect(statuses([badge(raw('aaa', 'd1'))], [badge(raw('bbb', 'd1'))])).toEqual(['eq']);
    // Hashing failed on one side: compared by the path in the repository, never by the address.
    expect(statuses([badge(raw('aaa', 'd1'))], [badge(raw('bbb'))])).toEqual(['eq']);
    expect(statuses([badge(raw('aaa'))], [badge(raw('bbb'))])).toEqual(['eq']);
  });

  it('matches two blocks that differ only in their image as one changed block', () => {
    const img = (name: string, digest: string): MdNode => ({
      type: 'image',
      url: `/build/${name}`,
      urlSource: `figures/${name}`,
      digest,
    });
    const d = diffBlocks([para(img('old.png', 'd1'))], [para(img('new.png', 'd2'))]);
    expect(d.ops.map((o) => (o.kind === 'match' ? o.status : o.kind))).toEqual(['mod']);
    expect(d.counts).toMatchObject({ mod: 1, ins: 0, del: 0 });
  });

  it('leaves out a reference that only moved in the bibliography', () => {
    const bib = (doi: string, html: string): MdNode => ({
      type: 'bibEntry',
      identifier: doi,
      html,
    });
    const x = bib('10.1/x', 'Xavier, A. (2020). A long title about land cover. Journal.');
    const y = bib('10.1/y', 'Young, B. (2021). Another title about albedo. Journal.');
    const d = diffBlocks([x, y], [y, x]);
    expect(changeOps(d.ops)).toEqual([]);
  });
});

/* --------------------------------------------------------------------------
 * Reading a site
 * ------------------------------------------------------------------------ */

/** A fetch over a map of URL to body; anything else is a 404. */
function fakeFetch(files: Record<string, string | Uint8Array | object>): Fetch {
  return async (url) => {
    const body = files[url];
    if (body === undefined) return new Response('not found', { status: 404 });
    if (typeof body === 'string' || body instanceof Uint8Array) return new Response(body);
    return Response.json(body);
  };
}

const pageJson = {
  kind: 'Article',
  frontmatter: {
    title: 'Land cover change',
    authors: [{ name: 'Ada Fixture' }, { name: 'Bo Fixture' }],
    parts: {
      abstract: {
        mdast: { type: 'root', children: [{ type: 'block', children: [para('In short.')] }] },
      },
    },
  },
  mdast: {
    type: 'root',
    children: [
      {
        type: 'block',
        children: [para('Body.'), image('/repo/build/map-be685ebf05cc93f4a2c15366d75f5b71.png')],
      },
    ],
  },
  references: {
    cite: {
      order: ['Luyssaert_2014'],
      data: { Luyssaert_2014: { doi: '10.1038/nclimate2196', html: 'Luyssaert, S. (2014).' } },
    },
  },
};

describe('pageBlocks', () => {
  it("shows the project's title and the page's metadata as one changed line", () => {
    const page = (keywords: string[]) => ({
      frontmatter: {
        title: 'Sulfur',
        keywords,
        venue: { title: 'EM' },
        license: { content: { id: 'CC-BY-4.0' } },
      },
    });
    const base = pageBlocks(page(['tem']), { title: 'Ultramicrotomy Methods' });
    const head = pageBlocks(page(['tem']), { title: 'Sulfur Embedding for Ultramicrotomy' });
    expect(base[1]).toMatchObject({ identifier: '__metadata' });
    expect(base[1]!.children![0]!.children![0]!.value).toBe(
      'Project title: Ultramicrotomy Methods · Venue: EM · Keywords: tem · License: CC-BY-4.0',
    );
    const d = diffBlocks(base, head);
    expect(d.counts).toMatchObject({ mod: 1, ins: 0, del: 0 });
    // Not on other pages: myst.yml sets the project title for the whole site.
    expect(pageBlocks(page([])).map((b) => b.identifier)).toEqual(['__title', '__metadata']);
  });

  it('puts the title, authors, abstract, body and references in reading order', () => {
    const blocks = pageBlocks(pageJson);
    expect(blocks.map((b) => b.identifier ?? b.type)).toEqual([
      '__title',
      '__authors',
      '__part-abstract',
      'paragraph',
      'paragraph',
      'image',
      '__references',
      '10.1038/nclimate2196',
    ]);
    expect(blocks[1]!.children).toEqual([text('Ada Fixture, Bo Fixture')]);
  });

  it('gives a frontmatter abstract that mystmd wrapped in a part one heading', () => {
    const abstract = { type: 'block', data: { part: 'abstract' }, children: [para('In short.')] };
    const json = {
      frontmatter: { parts: { abstract: { mdast: { type: 'root', children: [abstract] } } } },
    };
    const blocks = pageBlocks(json);
    expect(blocks.map((b) => b.identifier ?? b.type)).toEqual(['__part-abstract', 'paragraph']);
  });

  it('gives an abstract written in the body a heading', () => {
    const json = {
      mdast: {
        type: 'root',
        children: [
          { type: 'block', data: { part: 'abstract' }, children: [para('In short.')] },
          { type: 'block', children: [para('Body.')] },
        ],
      },
    };
    const blocks = pageBlocks(json);
    expect(blocks.map((b) => b.identifier ?? b.type)).toEqual([
      '__part-abstract',
      'paragraph',
      'paragraph',
    ]);
    expect(blocks[0]!.children).toEqual([text('Abstract')]);
  });

  it('marks a new author in the frontmatter', () => {
    const head = {
      ...pageJson,
      frontmatter: { ...pageJson.frontmatter, authors: [{ name: 'Ada Fixture' }] },
    };
    const d = diffBlocks(pageBlocks(pageJson), pageBlocks(head));
    const authors = d.ops.find((o) => o.kind === 'match' && o.a === 1);
    expect(authors).toMatchObject({ status: 'mod' });
  });
});

describe('resolveAsset', () => {
  it("keeps a GitHub Pages URL's base path", () => {
    const root = new URL('https://owner.github.io/repo/');
    expect(resolveAsset('/repo/build/x.png', root)).toBe(
      'https://owner.github.io/repo/build/x.png',
    );
  });
  it('puts a root-relative URL under the site root', () => {
    expect(resolveAsset('/build/x.png', new URL('https://pr-7.x.pages.dev/'))).toBe(
      'https://pr-7.x.pages.dev/build/x.png',
    );
    expect(resolveAsset('/build/x.png', new URL('http://localhost:8001/base/'))).toBe(
      'http://localhost:8001/base/build/x.png',
    );
  });
  it('leaves an absolute URL alone', () => {
    expect(resolveAsset('https://example.org/x.png', new URL('https://a.b/'))).toBe(
      'https://example.org/x.png',
    );
  });
});

describe('hashImages', () => {
  it("sets each image's digest to the SHA-256 of its bytes", async () => {
    const root = new URL('https://owner.github.io/repo/');
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const blocks = [image('/repo/build/a.png'), image('/repo/build/missing.png')];
    await hashImages(
      blocks,
      root,
      fakeFetch({ 'https://owner.github.io/repo/build/a.png': bytes }),
    );
    expect(blocks[0]!.url).toBe('https://owner.github.io/repo/build/a.png');
    expect(blocks[0]!.digest).toBe(createHash('sha256').update(bytes).digest('hex'));
    expect(blocks[1]!.digest).toBeUndefined();
  });
});

describe('readSite and loadPage', () => {
  const root = new URL('https://owner.github.io/repo/');
  const config = {
    myst: '1.8.1',
    projects: [
      { index: 'index', pages: [{ title: 'Part' }, { slug: 'methods', title: 'Methods' }] },
    ],
  };

  it('lists the index page first, then each page that has a slug', async () => {
    const site = await readSite(root, fakeFetch({ [`${root}config.json`]: config }));
    expect(site.mystVersion).toBe('1.8.1');
    expect(site.pages.map((p) => p.slug)).toEqual(['index', 'methods']);
  });

  it('throws when the site cannot be fetched', async () => {
    await expect(readSite(root, fakeFetch({}))).rejects.toThrow(/config\.json: HTTP 404/);
  });

  it('reads a page, and returns null for a page the site does not have', async () => {
    const fetchFn = fakeFetch({ [`${root}config.json`]: config, [`${root}index.json`]: pageJson });
    const site = await readSite(root, fetchFn);
    expect((await loadPage(site, 'index', fetchFn))!.blocks[0]!.identifier).toBe('__title');
    expect(await loadPage(site, 'methods', fetchFn)).toBeNull();
  });
});

describe('readBaseRoot', () => {
  it('reads the base site from base.json beside the viewer', async () => {
    const viewer = new URL('https://pr-7.x.pages.dev/_diff/');
    const fetchFn = fakeFetch({
      'https://pr-7.x.pages.dev/_diff/base.json': { base: 'https://owner.github.io/repo' },
    });
    expect((await readBaseRoot(viewer, fetchFn)).href).toBe('https://owner.github.io/repo/');
  });
});

describe('pairPages and markChangedPages', () => {
  const site = (index: string, ...slugs: string[]): Site => ({
    root: new URL('https://x.github.io/r/'),
    config: {},
    pages: [index, ...slugs].map((slug) => ({ slug, title: slug })),
  });

  it('pairs the index pages, and marks pages only one side has', () => {
    const pairs = pairPages(site('intro', 'methods', 'old'), site('index', 'methods', 'new'));
    expect(pairs.map((p) => [p.key, p.baseSlug, p.headSlug, p.status])).toEqual([
      ['index', 'intro', 'index', 'same'],
      ['methods', 'methods', 'methods', 'same'],
      ['new', undefined, 'new', 'added'],
      ['old', 'old', undefined, 'removed'],
    ]);
  });

  it('marks a page whose source hash differs as changed', async () => {
    const pairs = pairPages(site('index', 'a', 'b'), site('index', 'a', 'b'));
    const base = async (slug: string) => `h-${slug}`;
    const head = async (slug: string) => (slug === 'b' ? 'h-b2' : `h-${slug}`);
    const marked = await markChangedPages(pairs, base, head);
    expect(marked.map((p) => p.status)).toEqual(['same', 'same', 'changed']);
    expect(await markChangedPages(pairs, base, head, 2)).toBe(pairs);
  });
});
