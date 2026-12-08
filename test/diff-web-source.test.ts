/**
 * The diff website's rendering from source (viewer/web/src/source/): repository paths and
 * addresses, reading `myst.yml` and its pages, citations, and the page JSON it renders. The
 * repository and doi.org are fakes.
 */
import { describe, it, expect } from 'vitest';
import { themeZipUrl } from '../src/assets.js';
import { THEME_ZIP } from '../scripts/build-web.mjs';
import { pageBlocks } from '../viewer/src/load.js';
import { bibRenderers, doiFetch, DoiLookup } from '../viewer/web/src/source/citations.js';
import {
  comparePaths,
  createSlug,
  fileTitle,
  globToRegExp,
  pageSlug,
  rawUrl,
  resolvePath,
} from '../viewer/web/src/source/paths.js';
import { pagesFromFiles, readProject, type SourceIO } from '../viewer/web/src/source/project.js';
import { renderProject } from '../viewer/web/src/source/render.js';
import { checkTarget, proxyFetch, typeAllowed } from '../viewer/web/src/proxy-rules.js';

const at = { owner: 'o', repo: 'paper', sha: 'abc123' };

/** A repository of `files`, counting the listings. */
function fakeRepo(files: Record<string, string>, remote: Record<string, string> = {}) {
  const io: SourceIO & { listings: number } = {
    listings: 0,
    file: async (path) => files[path] ?? null,
    remote: async (url) => remote[url] ?? null,
    listFiles: async () => {
      io.listings += 1;
      return Object.keys(files);
    },
  };
  return io;
}

describe('repository paths', () => {
  it('addresses a file at a commit on raw.githubusercontent.com', () => {
    expect(rawUrl(at, 'figures/map 1.png')).toBe(
      'https://raw.githubusercontent.com/o/paper/abc123/figures/map%201.png',
    );
  });

  it('resolves a path from a file, and refuses one that leaves the repository', () => {
    expect(resolvePath('chapters/intro.md', '../figures/a.png')).toBe('figures/a.png');
    expect(resolvePath('chapters/intro.md', './parts/b.md')).toBe('chapters/parts/b.md');
    expect(resolvePath('chapters/intro.md', '/bib.bib')).toBe('bib.bib');
    expect(resolvePath('intro.md', '../outside.md')).toBeNull();
    expect(resolvePath('intro.md', 'https://example.org/a.png')).toBeNull();
  });

  it("makes slugs and titles as myst-cli's fileInfo does", () => {
    expect(createSlug('01-Introduction & Methods')).toBe('introduction-and-methods');
    expect(createSlug('2024-results')).toBe('2024-results');
    expect(fileTitle('chapters/02_data-sources.md')).toBe('Data Sources');
    const seen = {};
    expect(['a/intro.md', 'b/intro.md', 'notebook.ipynb'].map((f) => pageSlug(f, seen))).toEqual([
      'intro',
      'intro-1',
      'notebook',
    ]);
  });

  it('puts index files first within a folder', () => {
    expect(['b.md', 'index.md', 'a.md', 'x/index.md'].sort(comparePaths)).toEqual([
      'index.md',
      'a.md',
      'b.md',
      'x/index.md',
    ]);
  });

  it('matches globs', () => {
    expect(globToRegExp('chapters/*.md').test('chapters/a.md')).toBe(true);
    expect(globToRegExp('chapters/*.md').test('chapters/x/a.md')).toBe(false);
    expect(globToRegExp('**/draft*.md').test('x/y/draft-2.md')).toBe(true);
    expect(globToRegExp('**/draft*.md').test('draft.md')).toBe(true);
  });
});

describe('readProject', () => {
  it('takes the pages from the toc, without listing the files', async () => {
    const io = fakeRepo({
      'myst.yml': `version: 1
project:
  title: Land cover
  bibliography: [refs/main.bib]
  toc:
    - file: paper.md
    - title: Appendices
      children:
        - file: appendix/a.md
    - pattern: extra/*.md
`,
    });
    io.listFiles = async () => ['extra/b.md', 'extra/a.md', 'extra/fig.png'];
    const p = await readProject(io);
    expect(p.pages.map((x) => [x.file, x.slug, x.level])).toEqual([
      ['paper.md', 'paper', 1],
      ['appendix/a.md', 'a', 2],
      ['extra/a.md', 'a-1', 1],
      ['extra/b.md', 'b', 1],
    ]);
    expect(p.pages[0]!.title).toBe('Land cover');
    expect(p.bibliography).toEqual(['refs/main.bib']);
  });

  it('finds the pages as mystmd does without a toc', async () => {
    const io = fakeRepo({
      'myst.yml': 'version: 1\nproject:\n  exclude: [drafts/**]\n',
      'README.md': '# Read me',
      'index.md': '# Paper',
      'methods.md': '',
      'drafts/old.md': '',
      '_build/html/x.md': '',
      '.github/PULL_REQUEST_TEMPLATE.md': '',
      'sub/myst.yml': 'version: 1',
      'sub/other.md': '',
      'notebooks/run.ipynb': '{}',
      'refs.bib': '',
    });
    const p = await readProject(io);
    expect(p.pages.map((x) => x.file)).toEqual([
      'index.md',
      'methods.md',
      'README.md',
      'notebooks/run.ipynb',
    ]);
    expect(p.bibliography).toEqual(['refs.bib']);
    expect(io.listings).toBe(1);
  });

  it('picks readme as the index when there is no index file', () => {
    expect(pagesFromFiles(['b.md', 'README.md', 'a.md']).map((p) => p.file)).toEqual([
      'README.md',
      'a.md',
      'b.md',
    ]);
  });

  it('follows extends, local and remote, the project keeping its own values', async () => {
    const io = fakeRepo(
      {
        'myst.yml': `version: 1
extends:
  - https://raw.githubusercontent.com/j/journal/main/journal.yml
  - shared.yml
project:
  title: Mine
  toc: [{file: index.md}]
`,
        'shared.yml': 'version: 1\nproject:\n  keywords: [shared]\n',
      },
      {
        'https://raw.githubusercontent.com/j/journal/main/journal.yml':
          'version: 1\nproject:\n  title: Journal\n  venue: {title: Field Notes}\n',
      },
    );
    const p = await readProject(io);
    expect(p.config.title).toBe('Mine');
    expect(p.config.keywords).toEqual(['shared']);
    expect(p.config.venue).toEqual({ title: 'Field Notes' });
  });

  it('lists what a build would do that rendering from source does not', async () => {
    const io = fakeRepo({
      'myst.yml': `version: 1
project:
  plugins: [https://example.org/gallery.mjs]
  options:
    oaktree-sapling: {version: v0.3.0}
  toc: [{file: index.md}]
`,
    });
    const p = await readProject(io);
    expect(p.skipped).toEqual([
      'plugins in myst.yml were not run (gallery.mjs)',
      "oak's journal settings and plugins were not added",
    ]);
  });

  it('needs a myst.yml', async () => {
    await expect(readProject(fakeRepo({ 'index.md': '' }))).rejects.toThrow(/no myst.yml/);
  });
});

const BIB = `@article{luyssaert2014,
  author = {Luyssaert, Sebastiaan and Jammet, Mathilde},
  title = {Land management and land-cover change},
  journal = {Nature Climate Change},
  year = {2014},
  doi = {10.1038/nclimate2196}
}`;

const DOI_BIB = `@article{Smith_2020, title={A remote paper}, author={Smith, Jo}, year={2020},
  journal={Remote}, doi={10.5555/remote}}`;

/** doi.org as a fake: one DOI resolves, the rest are 404. */
function fakeDoi() {
  const calls: string[] = [];
  const lookup = new DoiLookup(async (url, accept) => {
    calls.push(`${accept} ${url}`);
    return url.endsWith('10.5555/remote') && accept === 'bibtex'
      ? new Response(DOI_BIB, { headers: { 'content-type': 'application/x-bibtex' } })
      : new Response('not found', { status: 404 });
  });
  return { lookup, calls };
}

const textOf = (node: any): string =>
  node.value ?? (node.children ?? []).map((c: any) => textOf(c)).join('');

describe('renderProject', () => {
  const files = {
    'myst.yml': `version: 1
project:
  title: Land cover
  authors: [{name: Ada Fixture}]
  bibliography: [refs.bib]
  toc:
    - file: index.md
    - file: chapters/methods.md
`,
    'refs.bib': BIB,
    'index.md': `---
abstract: Land changes [@luyssaert2014].
---

# Land cover

## Introduction

As shown by [@luyssaert2014] and [@10.5555/remote], land changes; see [](#fig-map).

:::{figure} figures/map.png
:label: fig-map
A map.
:::

\`\`\`{include} parts/extra.md
\`\`\`

A missing one [@10.5555/missing].
`,
    // As in mystmd, an image in an included file is relative to the page that includes it.
    'parts/extra.md': 'Included text with ![](figures/inc.png).',
    'chapters/methods.md': `# Methods

:::{figure} ../figures/b.png
:label: fig-b
Second.
:::

See [](#fig-map) and [](#fig-b).
`,
  };

  it('renders each page as the page JSON of a build', async () => {
    const { lookup, calls } = fakeDoi();
    const project = await readProject(fakeRepo(files));
    const r = await renderProject(project, at, fakeRepo(files), lookup);
    expect([...r.pages.keys()]).toEqual(['index', 'methods']);

    const index = r.pages.get('index')!;
    expect(index.frontmatter.title).toBe('Land cover');
    expect(index.frontmatter.authors?.map((a) => a.name)).toEqual(['Ada Fixture']);
    expect(index.sha256).toMatch(/^[0-9a-f]{64}$/);
    // The abstract is a part, as mystmd writes it, and its citation is rendered.
    const abstract = (index.frontmatter as any).parts.abstract.mdast;
    expect(abstract.children[0]).toMatchObject({ type: 'block', data: { part: 'abstract' } });
    expect(textOf(abstract)).toContain('Luyssaert');

    // Citations from the .bib file and from doi.org; the reference list is in citation order.
    expect(index.references.cite?.order).toEqual(['luyssaert2014', 'Smith_2020']);
    expect(index.references.cite?.data.luyssaert2014?.doi).toBe('10.1038/nclimate2196');
    const text = textOf(index.mdast);
    expect(text).toContain('Luyssaert');
    expect(text).toContain('Smith');
    expect(text).toContain('Included text');
    expect(r.problems).toEqual(['doi:10.5555/missing could not be looked up']);
    expect(calls.filter((c) => c.includes('missing'))).toHaveLength(2);
    // The citation that was not found shows its DOI, linked.
    expect(text).toContain('A missing one doi:10.5555/missing.');

    // Images point at the commit, relative to the page.
    const blocks = pageBlocks(index);
    const urls: string[] = [];
    const walk = (n: any) => {
      if (n.type === 'image') urls.push(n.url, n.urlSource);
      (n.children ?? []).forEach(walk);
    };
    blocks.forEach(walk);
    // urlSource is the path in the repository, the same at every commit, which the diff compares.
    expect(urls).toEqual([
      rawUrl(at, 'figures/map.png'),
      'figures/map.png',
      rawUrl(at, 'figures/inc.png'),
      'figures/inc.png',
    ]);
  });

  it('numbers figures per page and resolves references to other pages', async () => {
    const project = await readProject(fakeRepo(files));
    const r = await renderProject(project, at, fakeRepo(files), fakeDoi().lookup);
    const methods = r.pages.get('methods')!.mdast;
    // mystmd puts a no-break space in "Figure 1".
    expect(textOf(methods)).toContain('See Figure\u00a01 and Figure\u00a01.');
    const refs: any[] = [];
    const walk = (n: any) => {
      if (n.type === 'crossReference') refs.push(n);
      (n.children ?? []).forEach(walk);
    };
    walk(methods);
    expect(refs.map((n) => [n.identifier, n.remote ?? false, n.url])).toEqual([
      ['fig-map', true, '/index'],
      ['fig-b', false, undefined],
    ]);
  });

  it("shows a notebook's stored outputs and runs nothing", async () => {
    const nb = {
      metadata: { kernelspec: { language: 'python' } },
      cells: [
        { cell_type: 'markdown', metadata: {}, source: ['# Results\n', 'Text.'] },
        {
          cell_type: 'code',
          metadata: {},
          source: 'print(1)',
          outputs: [
            { output_type: 'stream', text: ['1\n'] },
            { output_type: 'display_data', data: { 'image/png': 'iVBORw0K' } },
          ],
        },
      ],
    };
    const repo = {
      'myst.yml': 'version: 1\nproject:\n  toc: [{file: run.ipynb}]\n',
      'run.ipynb': JSON.stringify(nb),
    };
    const project = await readProject(fakeRepo(repo));
    const r = await renderProject(project, at, fakeRepo(repo), fakeDoi().lookup);
    const page = r.pages.get('run')!;
    expect(page.kind).toBe('Notebook');
    const nodes: any[] = [];
    const walk = (n: any) => {
      nodes.push(n);
      (n.children ?? []).forEach(walk);
    };
    walk(page.mdast);
    expect(nodes.filter((n) => n.type === 'code').map((n) => n.value)).toEqual(['print(1)', '1\n']);
    expect(nodes.find((n) => n.type === 'image')?.url).toBe('data:image/png;base64,iVBORw0K');
  });
});

describe('citations', () => {
  it('parses BibTeX with citation-js, and ignores a file that does not parse', () => {
    const r = bibRenderers(BIB);
    expect(Object.keys(r)).toEqual(['luyssaert2014']);
    expect(r.luyssaert2014!.getDOI()).toBe('10.1038/nclimate2196');
    expect(bibRenderers('@article{broken,')).toEqual({});
  });

  it('looks a DOI up once, as BibTeX then CSL-JSON', async () => {
    const { lookup, calls } = fakeDoi();
    await Promise.all([lookup.get('10.5555/remote'), lookup.get('doi:10.5555/REMOTE')]);
    expect(calls).toEqual(['bibtex https://doi.org/10.5555/remote']);
    expect(await lookup.get('10.5555/none')).toBeNull();
    expect(calls.slice(1)).toEqual([
      'bibtex https://doi.org/10.5555/none',
      'csl https://doi.org/10.5555/none',
    ]);
  });

  it('asks doi.org directly, and the proxy when the browser refuses', async () => {
    const seen: string[] = [];
    const f = doiFetch('/proxy', async (input, init) => {
      const url = String(input);
      seen.push(`${url} ${new Headers(init?.headers).get('accept') ?? ''}`.trim());
      if (url.startsWith('https://')) throw new TypeError('Failed to fetch');
      return new Response('@article{x}');
    });
    await f('https://doi.org/10.1/x', 'bibtex');
    expect(seen).toEqual([
      'https://doi.org/10.1/x application/x-bibtex',
      '/proxy?url=https%3A%2F%2Fdoi.org%2F10.1%2Fx&accept=bibtex',
    ]);
  });
});

describe('the proxy for DOI lookups', () => {
  it('allows doi.org and its registries with a known accept, at any path', () => {
    expect(checkTarget('https://doi.org/10.1038/nclimate2196', [], 'bibtex')).toMatchObject({
      ok: true,
      accept: 'bibtex',
    });
    expect(checkTarget('https://api.crossref.org/v1/works/x/transform', [], 'csl')).toMatchObject({
      ok: true,
    });
    expect(checkTarget('https://doi.org/10.1/x', [])).toMatchObject({ ok: false, status: 400 });
    expect(checkTarget('https://doi.org/10.1/x', [], 'html')).toMatchObject({ ok: false });
    for (const site of ['https://example.org/x', 'https://a.pages.dev/config.json']) {
      expect(checkTarget(site, [], 'bibtex')).toMatchObject({ ok: false, status: 403 });
    }
  });

  it('accepts only the type asked for', () => {
    expect(typeAllowed('application/x-bibtex; charset=utf-8', 'bibtex')).toBe(true);
    expect(typeAllowed('text/html', 'bibtex')).toBe(false);
    expect(typeAllowed('application/json', 'csl')).toBe(false);
  });

  it('sends the Accept header and follows redirects only to the registries', async () => {
    const sent: string[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      sent.push(`${url} ${new Headers(init?.headers).get('accept')}`);
      if (url.startsWith('https://doi.org/10.1/x')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://api.crossref.org/v1/works/10.1%2Fx/transform' },
        });
      }
      if (url.startsWith('https://doi.org/10.1/y')) {
        return new Response(null, {
          status: 302,
          headers: { location: 'https://publisher.example.org/article' },
        });
      }
      return new Response('@article{x}', { headers: { 'content-type': 'application/x-bibtex' } });
    }) as typeof fetch;
    const ok = await proxyFetch(new URL('https://doi.org/10.1/x'), [], fetchFn, 'bibtex');
    expect(ok.status).toBe(200);
    expect(sent).toEqual([
      'https://doi.org/10.1/x application/x-bibtex',
      'https://api.crossref.org/v1/works/10.1%2Fx/transform application/x-bibtex',
    ]);
    const refused = await proxyFetch(new URL('https://doi.org/10.1/y'), [], fetchFn, 'bibtex');
    expect(refused.status).toBe(403);
  });
});

describe('the website build', () => {
  it("takes the theme's stylesheet from the release oak pins", () => {
    expect(THEME_ZIP).toBe(themeZipUrl());
  });
});
