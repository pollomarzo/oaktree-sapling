/**
 * The rendered diff page that `oak deploy-preview` adds to a pull request's preview at `_diff/`.
 * It shows the default branch's published site (the base) beside the preview (the head), both
 * rendered with myst-to-react, with the changes marked and the two panes scrolled together.
 */
import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { createRoot } from 'react-dom/client';
import {
  ThemeProvider,
  Theme,
  SiteProvider,
  BaseUrlProvider,
  ArticleProvider,
  mergeRenderers,
} from '@myst-theme/providers';
import { DEFAULT_RENDERERS, MyST } from 'myst-to-react';
import { changeOps, diffBlocks, type DiffResult, type MdNode } from './diff.js';
import { loadPage, readBaseRoot, readSite, siteStylesheets, type Page, type Site } from './load.js';
import { contentTop, REF_LINE, useScrollSync } from './scroll.js';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; detail?: string }
  | {
      phase: 'ready';
      base: Site;
      head: Site;
      slug: string;
      basePage: Page | null;
      headPage: Page;
      diff: DiffResult;
    };

const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

const renderers = mergeRenderers([
  DEFAULT_RENDERERS,
  {
    bibEntry: ({ node }: { node: MdNode }) => (
      <div className="diff-bib text-sm" dangerouslySetInnerHTML={{ __html: node.html }} />
    ),
  },
]);

function addStylesheets(hrefs: string[]): void {
  const own = document.head.querySelector('link[data-diff]');
  for (const href of hrefs) {
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    document.head.insertBefore(link, own);
  }
}

/** The slug of the same page on `site`: each site has its own index page. */
const slugOn = (site: Site, from: Site, slug: string): string =>
  slug === from.pages[0]?.slug ? site.pages[0]!.slug : slug;

async function loadDiff(base: Site, head: Site, slug: string): Promise<State> {
  const [headPage, basePage] = await Promise.all([
    loadPage(head, slug),
    loadPage(base, slugOn(base, head, slug)),
  ]);
  if (!headPage) return { phase: 'error', message: `This preview has no page "${slug}".` };
  const diff = diffBlocks(basePage?.blocks ?? [], headPage.blocks);
  return { phase: 'ready', base, head, slug, basePage, headPage, diff };
}

function Pane(props: {
  page: Page | null;
  blocks: MdNode[];
  label: string;
  paneRef: Ref<HTMLDivElement>;
  site: Site;
}) {
  const { page, blocks, label, paneRef, site } = props;
  return (
    <div className="pane" ref={paneRef}>
      <div className="pane-label">{label}</div>
      <SiteProvider config={site.config}>
        <ArticleProvider
          kind={page?.json.kind}
          references={{ ...page?.json.references, article: page?.json.mdast }}
          frontmatter={page?.json.frontmatter}
        >
          <article className="article content diff-article">
            {page ? <MyST ast={blocks} /> : <p className="diff-note">This page is new.</p>}
          </article>
        </ArticleProvider>
      </SiteProvider>
    </div>
  );
}

function App() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const [current, setCurrent] = useState(-1);
  const paneA = useRef<HTMLDivElement>(null);
  const paneB = useRef<HTMLDivElement>(null);

  useEffect(() => {
    (async () => {
      const viewer = new URL(location.href);
      const headRoot = new URL('../', viewer);
      let head: Site;
      try {
        head = await readSite(headRoot);
      } catch (e) {
        return setState({
          phase: 'error',
          message: 'Could not read this preview.',
          detail: errorText(e),
        });
      }
      let base: Site;
      try {
        base = await readSite(await readBaseRoot(viewer));
      } catch (e) {
        return setState({
          phase: 'error',
          message:
            'Could not load the published site of the main branch to compare with. The paper may not be on GitHub Pages yet: this page shows the changes once it is.',
          detail: errorText(e),
        });
      }
      addStylesheets(await siteStylesheets(headRoot).catch(() => []));
      const asked = viewer.searchParams.get('page');
      const slug = head.pages.some((p) => p.slug === asked) ? asked! : head.pages[0]!.slug;
      setState(await loadDiff(base, head, slug));
    })().catch((e) =>
      setState({
        phase: 'error',
        message: 'Could not compare the two sites.',
        detail: errorText(e),
      }),
    );
  }, []);

  const ready = state.phase === 'ready' ? state : null;
  const { driver, sync } = useScrollSync(paneA, paneB, ready?.diff.ops ?? null);
  const changes = useMemo(() => changeOps(ready?.diff.ops ?? []), [ready]);

  const pickPage = (slug: string) => {
    if (!ready) return;
    const url = new URL(location.href);
    url.searchParams.set('page', slug);
    history.replaceState(null, '', url);
    setCurrent(-1);
    setState({ phase: 'loading' });
    loadDiff(ready.base, ready.head, slug).then(setState, (e) =>
      setState({
        phase: 'error',
        message: 'Could not compare the two sites.',
        detail: errorText(e),
      }),
    );
  };

  const step = (by: number) => {
    if (!changes.length) return;
    const k = (current + by + changes.length) % changes.length;
    setCurrent(k);
    const o = changes[k]!;
    const [side, idx] = o.kind === 'del' ? (['a', o.a] as const) : (['b', o.b] as const);
    const pane = side === 'a' ? paneA.current : paneB.current;
    const el = document.getElementById(`dl-${side}-${idx}`);
    if (!pane || !el) return;
    for (const e of document.querySelectorAll('.diff-current')) e.classList.remove('diff-current');
    el.classList.add('diff-current');
    const partner =
      o.kind === 'match'
        ? `dl-a-${o.a}`
        : o.kind === 'del' && o.movedTo !== undefined
          ? `dl-b-${o.movedTo}`
          : null;
    if (partner) document.getElementById(partner)?.classList.add('diff-current');
    driver.current = side;
    pane.scrollTop = contentTop(pane, el) - pane.clientHeight * REF_LINE;
    sync.current();
  };

  if (state.phase === 'loading')
    return <div className="diff-message">Loading the two versions…</div>;
  if (state.phase === 'error') {
    return (
      <div className="diff-message diff-error">
        <p>{state.message}</p>
        {state.detail && <p className="diff-detail">{state.detail}</p>}
      </div>
    );
  }
  const { base, head, slug, basePage, headPage, diff } = state;
  const c = diff.counts;
  const mystDiffers = base.mystVersion && head.mystVersion && base.mystVersion !== head.mystVersion;
  return (
    <div className="diff-app">
      <div className="diff-bar">
        {head.pages.length > 1 && (
          <select aria-label="Page" value={slug} onChange={(e) => pickPage(e.target.value)}>
            {head.pages.map((p) => (
              <option key={p.slug} value={p.slug}>
                {p.title}
              </option>
            ))}
          </select>
        )}
        <span className="chip chip-ins">{c.ins} inserted</span>
        <span className="chip chip-del">{c.del} deleted</span>
        <span className="chip chip-mod">{c.mod} changed</span>
        <span className="chip chip-minor">{c.minor} renumbered</span>
        <span className="chip chip-moved">{c.moved} moved</span>
        <span className="spacer" />
        <button onClick={() => step(-1)}>Previous change</button>
        <span className="chip-note">
          {current + 1}/{changes.length}
        </span>
        <button onClick={() => step(1)}>Next change</button>
      </div>
      {mystDiffers && (
        <div className="diff-banner">
          The two versions were built with different mystmd versions (main: {base.mystVersion}, this
          pull request: {head.mystVersion}), so some of the differences shown may come from mystmd,
          not from the paper.
        </div>
      )}
      <ThemeProvider theme={Theme.light} setTheme={() => {}} renderers={renderers} staticBuild>
        <BaseUrlProvider baseurl="">
          <div className="diff-panes">
            <Pane
              page={basePage}
              blocks={diff.a}
              site={base}
              paneRef={paneA}
              label={`main: ${base.root.href}`}
            />
            <Pane
              page={headPage}
              blocks={diff.b}
              site={head}
              paneRef={paneB}
              label="this pull request"
            />
          </div>
        </BaseUrlProvider>
      </ThemeProvider>
    </div>
  );
}

createRoot(document.getElementById('root')!).render(<App />);
