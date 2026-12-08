/**
 * Turns a project's MyST source into the page JSON a MyST build writes, in the browser. The
 * parser options and the order of transforms follow myst-cli 1.12 (`process/myst.js`,
 * `process/mdast.js`, `process/site.js`), keeping the steps that need no Node, no kernel and no
 * plugins. myst-theme's `myst-demo` package runs a shorter version of the same pipeline.
 */
import type { GenericNode, GenericParent, References } from 'myst-common';
import { buttonRole } from 'myst-ext-button';
import { cardDirective } from 'myst-ext-card';
import { exerciseDirectives } from 'myst-ext-exercise';
import { gridDirectives } from 'myst-ext-grid';
import { proofDirective } from 'myst-ext-proof';
import { tabDirectives } from 'myst-ext-tabs';
import {
  fillPageFrontmatter,
  validatePageFrontmatter,
  type PageFrontmatter,
} from 'myst-frontmatter';
import { mystParse } from 'myst-parser';
import {
  abbreviationPlugin,
  basicTransformationsPlugin,
  codePlugin,
  DOITransformer,
  enumerateTargetsTransform,
  footnotesPlugin,
  getFrontmatter,
  GithubTransformer,
  glossaryPlugin,
  htmlPlugin,
  includeDirectiveTransform,
  indexIdentifierPlugin,
  inlineMathSimplificationPlugin,
  keysTransform,
  linksTransform,
  mathPlugin,
  MultiPageReferenceResolver,
  reconstructHtmlPlugin,
  ReferenceState,
  resolveLinksAndCitationsTransform,
  resolveReferencesTransform,
  RORTransformer,
  RRIDTransformer,
  WikiTransformer,
} from 'myst-transforms';
import { unified } from 'unified';
import { selectAll } from 'unist-util-select';
import { VFile } from 'vfile';
import {
  bibRenderers,
  linkDois,
  transformCitations,
  type DoiLookup,
  type Renderer,
} from './citations.js';
import { extname, rawUrl, resolvePath, type RepoAt } from './paths.js';
import type { SourceIO, SourcePage, SourceProject } from './project.js';

/** The page JSON of a MyST build, as far as the viewer reads it. */
export interface PageJson {
  kind: string;
  slug: string;
  sha256: string;
  frontmatter: PageFrontmatter;
  mdast: GenericParent;
  references: References;
}

export interface Rendered {
  pages: Map<string, PageJson>;
  /** What could not be done, for the banner: missing files, unresolved DOIs. */
  problems: string[];
}

const validation = (property: string) => ({ property, messages: {} });

/** myst-cli's parser options (`getMystParserOptions`), without plugins. */
function parseMyst(content: string, opts?: { ignoreFrontmatter?: boolean }): GenericParent {
  return mystParse(content, {
    markdownit: { linkify: true },
    directives: [
      cardDirective,
      ...gridDirectives,
      proofDirective,
      ...exerciseDirectives,
      ...tabDirectives,
    ],
    roles: [buttonRole],
    extensions: { frontmatter: !opts?.ignoreFrontmatter, math: true },
    vfile: new VFile(),
  }) as GenericParent;
}

const cellSource = (s: unknown): string => (Array.isArray(s) ? s.join('') : String(s ?? ''));

const MAX_OUTPUT_CHARS = 4000;

/**
 * A notebook's stored outputs as nodes the viewer can show: images as images, text as code.
 * Interactive outputs (HTML, widgets) are left out; nothing is run.
 */
function outputNodes(outputs: any[]): GenericNode[] {
  const nodes: GenericNode[] = [];
  for (const out of outputs ?? []) {
    const data = out.data ?? {};
    const image = ['image/png', 'image/jpeg', 'image/gif'].find((t) => data[t]);
    if (image) {
      nodes.push({ type: 'image', url: `data:${image};base64,${cellSource(data[image]).trim()}` });
      continue;
    }
    if (data['image/svg+xml']) {
      const svg = cellSource(data['image/svg+xml']);
      nodes.push({ type: 'image', url: `data:image/svg+xml,${encodeURIComponent(svg)}` });
      continue;
    }
    const text =
      out.output_type === 'stream'
        ? cellSource(out.text)
        : out.output_type === 'error'
          ? `${out.ename}: ${out.evalue}`
          : data['text/plain'] != null
            ? cellSource(data['text/plain'])
            : '';
    if (text) nodes.push({ type: 'code', lang: '', value: text.slice(0, MAX_OUTPUT_CHARS) });
  }
  return nodes;
}

/** myst-cli's `processNotebookFull`, with stored outputs shown by {@link outputNodes}. */
function parseNotebook(content: string): { mdast: GenericParent; frontmatter: PageFrontmatter } {
  const nb = JSON.parse(content);
  const language = nb.metadata?.kernelspec?.language ?? 'python';
  const frontmatter = validatePageFrontmatter(
    Object.fromEntries(
      Object.entries(nb.metadata ?? {}).filter(([k]) => !['kernelspec', 'widgets'].includes(k)),
    ),
    validation('frontmatter'),
  );
  const cells: any[] = nb.cells ?? [];
  const end = cells.length > 1 && cells[cells.length - 1].source.length === 0 ? -1 : cells.length;
  const children: GenericNode[] = [];
  cells.slice(0, end).forEach((cell, index) => {
    const source = cellSource(cell.source);
    const data = JSON.parse(JSON.stringify(cell.metadata ?? {}));
    if (cell.cell_type === 'markdown') {
      const md = parseMyst(source, { ignoreFrontmatter: index > 0 });
      if (index === 0 && source.startsWith('---\n')) children.push(...md.children);
      else children.push({ type: 'block', data, children: md.children });
    } else if (cell.cell_type === 'code') {
      const code = { type: 'code', lang: language, executable: true, value: source };
      children.push({ type: 'block', data, children: [code, ...outputNodes(cell.outputs)] });
    } else if (cell.cell_type === 'raw') {
      children.push({ type: 'block', data, children: [{ type: 'code', lang: '', value: source }] });
    }
  });
  return { mdast: { type: 'root', children }, frontmatter };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Image addresses relative to `file` become raw.githubusercontent.com addresses at the commit,
 *  so the viewer can show them and hash their bytes. `urlSource` keeps the path in the
 *  repository, which is the same at both commits, as a build keeps the path as written. */
function rewriteImages(tree: GenericParent, at: RepoAt, file: string): void {
  for (const node of selectAll('image', tree) as GenericNode[]) {
    if (!node.url || /^(https?:|data:)/.test(node.url)) continue;
    const path = resolvePath(file, node.url);
    if (!path) continue;
    node.urlSource = path;
    node.url = rawUrl(at, path);
  }
}

interface Loaded {
  page: SourcePage;
  kind: string;
  mdast: GenericParent;
  frontmatter: PageFrontmatter;
  identifiers: string[];
  references: References;
  sha256: string;
}

/**
 * Renders every page of `project`. Pages are rendered together because numbering and cross
 * references run across pages, as in a build.
 */
export async function renderProject(
  project: SourceProject,
  at: RepoAt,
  io: SourceIO,
  lookup: DoiLookup,
): Promise<Rendered> {
  const problems = new Set<string>();
  const bibTexts = await Promise.all(project.bibliography.map((b) => io.file(b)));
  const bib: Renderer = {};
  project.bibliography.forEach((path, i) => {
    const text = bibTexts[i];
    if (text == null) problems.add(`the bibliography ${path} was not found`);
    else Object.assign(bib, bibRenderers(text));
  });

  const loaded = (
    await Promise.all(
      project.pages.map(async (page) => {
        const text = await io.file(page.file);
        if (text == null) {
          problems.add(`the page ${page.file} was not found`);
          return null;
        }
        return loadPage(page, text, project, at, io, bib, lookup, problems);
      }),
    )
  ).filter((p): p is Loaded => !!p);

  // Numbering runs across pages (`selectPageReferenceStates`), then references resolve against
  // every page (`postProcessMdast`).
  let previousCounts: ReferenceState['targetCounts'] | undefined;
  const states = loaded.map((p) => {
    const state = new ReferenceState(p.page.file, {
      frontmatter: p.frontmatter,
      identifiers: p.identifiers,
      previousCounts,
      vfile: new VFile(),
      url: `/${p.page.slug}`,
      dataUrl: `/${p.page.slug}.json`,
    });
    state.title = p.frontmatter.title;
    if (!p.frontmatter.enumerator) p.frontmatter.enumerator = state.enumerator;
    enumerateTargetsTransform(p.mdast, { state });
    previousCounts = state.targetCounts;
    return state;
  });
  const pages = new Map<string, PageJson>();
  for (const p of loaded) {
    const vfile = new VFile();
    const state = new MultiPageReferenceResolver(states, p.page.file, vfile);
    const transformers = [
      new WikiTransformer(),
      new GithubTransformer(),
      new RRIDTransformer(),
      new RORTransformer(),
      new DOITransformer(),
    ];
    for (const tree of [p.mdast, ...partTrees(p.frontmatter)]) {
      resolveLinksAndCitationsTransform(tree, { state, transformers });
      linksTransform(tree, vfile, { transformers, selector: 'link,card,linkBlock' });
      resolveReferencesTransform(tree, vfile, { state, transformers });
      keysTransform(tree);
    }
    pages.set(p.page.slug, {
      kind: p.kind,
      slug: p.page.slug,
      sha256: p.sha256,
      frontmatter: p.frontmatter,
      mdast: p.mdast,
      references: p.references,
    });
  }
  return { pages, problems: [...problems] };
}

/** The trees of the frontmatter parts (the abstract and others), as a build writes them. */
const partTrees = (frontmatter: PageFrontmatter): GenericParent[] =>
  Object.values((frontmatter as any).parts ?? {}).map((p: any) => p.mdast as GenericParent);

/** Parses one page and runs the per-page transforms of myst-cli's `transformMdast`. */
async function loadPage(
  page: SourcePage,
  text: string,
  project: SourceProject,
  at: RepoAt,
  io: SourceIO,
  bib: Renderer,
  lookup: DoiLookup,
  problems: Set<string>,
): Promise<Loaded> {
  const vfile = new VFile();
  const notebook = extname(page.file) === '.ipynb';
  let mdast: GenericParent;
  let preFrontmatter: PageFrontmatter = {};
  if (notebook) ({ mdast, frontmatter: preFrontmatter } = parseNotebook(text));
  else mdast = parseMyst(text);
  const { frontmatter: raw, identifiers } = getFrontmatter(vfile, mdast, {
    propagateTargets: true,
    preFrontmatter,
  });
  const pageFrontmatter = validatePageFrontmatter(raw, validation('frontmatter'));
  const frontmatter = fillPageFrontmatter(pageFrontmatter, project.config, validation('project'));
  if (page.level > 1) {
    frontmatter.numbering ??= {};
    frontmatter.numbering.title ??= {};
    frontmatter.numbering.title.offset ??= page.level - 1;
  }

  // Parts (the abstract and others) are parsed as their own trees, as mystmd does.
  const parts: Record<string, { mdast: GenericParent }> = {};
  for (const [name, value] of Object.entries((frontmatter as any).parts ?? {})) {
    let contents = value as string[];
    const partFile = contents.length === 1 && /\.md$/.test(contents[0]!.trim());
    if (partFile) {
      const path = resolvePath(page.file, contents[0]!.trim());
      const loaded = path ? await io.file(path) : null;
      if (loaded == null) problems.add(`the ${name} file ${contents[0]} was not found`);
      contents = loaded == null ? [] : [loaded];
    }
    const children = contents.flatMap((c) => {
      const tree = parseMyst(c);
      if (partFile) getFrontmatter(new VFile(), tree, {});
      return tree.children;
    });
    parts[name] = {
      mdast: { type: 'root', children: [{ type: 'block', data: { part: name }, children }] },
    };
  }
  (frontmatter as any).parts = parts;

  const missing = (file: string) => problems.add(`the included file ${file} was not found`);
  await includeDirectiveTransform(mdast, frontmatter, vfile, {
    resolveFile: (includeFile, sourceFile) => resolvePath(sourceFile, includeFile) ?? undefined,
    loadFile: async (file) => (await io.file(file)) ?? (missing(file), undefined),
    parseContent: (_file, content) => {
      const tree = parseMyst(content);
      const { frontmatter: fm } = getFrontmatter(new VFile(), tree, {});
      return { mdast: tree, frontmatter: validatePageFrontmatter(fm, validation('include')) };
    },
    sourceFile: page.file,
    sourcePath: '',
  });

  const references: References = { cite: { order: [], data: {} } };
  const trees = [mdast, ...Object.values(parts).map((p) => p.mdast)];
  const doiRenderer: Renderer = {};
  for (const tree of trees) {
    await unified()
      .use(reconstructHtmlPlugin)
      .use(htmlPlugin)
      .use(basicTransformationsPlugin, {
        parser: (content: string) => parseMyst(content),
        firstDepth: 1 + (frontmatter.content_includes_title ? 0 : 1),
      })
      .use(inlineMathSimplificationPlugin, { replaceSymbol: false })
      .use(mathPlugin, { macros: frontmatter.math })
      .use(glossaryPlugin)
      .use(abbreviationPlugin, { abbreviations: frontmatter.abbreviations })
      .use(indexIdentifierPlugin)
      .run(tree as any, vfile);
    const { renderer, unresolved } = await linkDois(tree, bib, lookup);
    Object.assign(doiRenderer, renderer);
    for (const d of unresolved) problems.add(`doi:${d} could not be looked up`);
  }
  for (const tree of trees) {
    transformCitations(tree, { ...bib, ...doiRenderer }, references);
    await unified()
      .use(codePlugin, { lang: (frontmatter as any).kernelspec?.language })
      .use(footnotesPlugin)
      .run(tree as any, vfile);
    rewriteImages(tree, at, page.file);
  }
  return {
    page,
    kind: notebook ? 'Notebook' : 'Article',
    mdast,
    frontmatter,
    identifiers,
    references,
    sha256: await sha256Hex(text),
  };
}
