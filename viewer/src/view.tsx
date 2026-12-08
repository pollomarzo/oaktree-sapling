/**
 * The side-by-side diff of two versions of a MyST site, rendered with myst-to-react, with the
 * changes marked and the two panes scrolled together. oak's `_diff/` page (main.tsx) and the
 * diff website (viewer/web/) both render it.
 */
import { useEffect, useMemo, useRef, useState, type ReactNode, type Ref } from 'react';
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
import { markChangedPages, pairPages, type Page, type PagePair } from './load.js';
import { contentTop, REF_LINE, useScrollSync } from './scroll.js';
import type { Side } from './side.js';

export const errorText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** A full-page message, such as an error with its detail. */
export function Message(props: { error?: boolean; children: ReactNode; detail?: string }) {
  return (
    <div className={props.error ? 'diff-message diff-error' : 'diff-message'}>
      {props.children}
      {props.detail && <p className="diff-detail">{props.detail}</p>}
    </div>
  );
}

const renderers = mergeRenderers([
  DEFAULT_RENDERERS,
  {
    bibEntry: ({ node }: { node: MdNode }) => (
      <div className="diff-bib text-sm" dangerouslySetInnerHTML={{ __html: node.html }} />
    ),
  },
]);

/** Links `hrefs` before the page's own stylesheet, once each. */
function addStylesheets(hrefs: string[]): void {
  const own = document.head.querySelector('link[data-diff]');
  for (const href of hrefs) {
    if (document.head.querySelector(`link[data-theme][href="${CSS.escape(href)}"]`)) continue;
    const link = document.createElement('link');
    link.rel = 'stylesheet';
    link.href = href;
    link.dataset.theme = '';
    document.head.insertBefore(link, own);
  }
}

const STATUS_NOTE: Record<PagePair['status'], string> = {
  same: '',
  changed: ' (changed)',
  added: ' (added)',
  removed: ' (removed)',
};

type Loaded =
  | { phase: 'loading' }
  | { phase: 'error'; detail: string }
  | {
      phase: 'ready';
      pair: PagePair;
      basePage: Page | null;
      headPage: Page | null;
      diff: DiffResult;
    };

async function loadPair(base: Side, head: Side, pair: PagePair): Promise<Loaded> {
  const [basePage, headPage] = await Promise.all([
    pair.baseSlug ? base.loadPage(pair.baseSlug) : null,
    pair.headSlug ? head.loadPage(pair.headSlug) : null,
  ]);
  const diff = diffBlocks(basePage?.blocks ?? [], headPage?.blocks ?? []);
  return { phase: 'ready', pair, basePage, headPage, diff };
}

function Pane(props: {
  side: Side;
  page: Page | null;
  blocks: MdNode[];
  missing: string;
  paneRef: Ref<HTMLDivElement>;
}) {
  const { side, page, blocks, missing, paneRef } = props;
  return (
    <div className="pane" ref={paneRef}>
      <div className="pane-label">{side.label}</div>
      <SiteProvider config={side.site.config}>
        <ArticleProvider
          kind={page?.json.kind}
          references={{ ...page?.json.references, article: page?.json.mdast }}
          frontmatter={page?.json.frontmatter}
        >
          <article className="article content diff-article">
            {page ? <MyST ast={blocks} /> : <p className="diff-note">{missing}</p>}
          </article>
        </ArticleProvider>
      </SiteProvider>
    </div>
  );
}

/**
 * The diff of `base` (left) and `head` (right). `slug` picks the page to start on; `onSlug` is
 * called when the reader picks another, so the caller can put it in the address.
 */
export function DiffView(props: {
  base: Side;
  head: Side;
  slug?: string | null;
  onSlug?: (slug: string) => void;
}) {
  const { base, head, onSlug } = props;
  const [pairs, setPairs] = useState(() => pairPages(base.site, head.site));
  const [key, setKey] = useState(() =>
    pairs.some((p) => p.key === props.slug) ? props.slug! : pairs[0]!.key,
  );
  const [loaded, setLoaded] = useState<Loaded>({ phase: 'loading' });
  const [current, setCurrent] = useState(-1);
  const paneA = useRef<HTMLDivElement>(null);
  const paneB = useRef<HTMLDivElement>(null);

  useEffect(() => {
    head.stylesheets().then(addStylesheets, () => {});
    if (pairs.length > 1) {
      markChangedPages(pairs, base.pageHash, head.pageHash).then(setPairs, () => {});
    }
  }, [base, head]);

  useEffect(() => {
    const pair = pairs.find((p) => p.key === key) ?? pairs[0]!;
    let live = true;
    setLoaded({ phase: 'loading' });
    setCurrent(-1);
    loadPair(base, head, pair).then(
      (l) => live && setLoaded(l),
      (e) => live && setLoaded({ phase: 'error', detail: errorText(e) }),
    );
    return () => {
      live = false;
    };
  }, [base, head, key]);

  const ready = loaded.phase === 'ready' ? loaded : null;
  const { driver, sync } = useScrollSync(paneA, paneB, ready?.diff.ops ?? null);
  const changes = useMemo(() => changeOps(ready?.diff.ops ?? []), [ready]);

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

  const pick = (k: string) => {
    setKey(k);
    onSlug?.(k);
  };
  const c = ready?.diff.counts;
  const bv = base.site.mystVersion;
  const hv = head.site.mystVersion;
  return (
    <div className="diff-app">
      <div className="diff-bar">
        {pairs.length > 1 && (
          <select aria-label="Page" value={key} onChange={(e) => pick(e.target.value)}>
            {pairs.map((p) => (
              <option key={p.key} value={p.key}>
                {p.title + STATUS_NOTE[p.status]}
              </option>
            ))}
          </select>
        )}
        {c && (
          <>
            <span className="chip chip-ins">{c.ins} inserted</span>
            <span className="chip chip-del">{c.del} deleted</span>
            <span className="chip chip-mod">{c.mod} changed</span>
            <span className="chip chip-minor">{c.minor} renumbered</span>
            <span className="chip chip-moved">{c.moved} moved</span>
          </>
        )}
        <span className="spacer" />
        <button onClick={() => step(-1)}>Previous change</button>
        <span className="chip-note">
          {current + 1}/{changes.length}
        </span>
        <button onClick={() => step(1)}>Next change</button>
      </div>
      {bv && hv && bv !== hv && (
        <div className="diff-banner">
          The two versions were built with different mystmd versions ({bv} on the left, {hv} on the
          right), so some of the differences shown may come from mystmd, not from the paper.
        </div>
      )}
      {loaded.phase === 'loading' && <Message>Loading the two versions…</Message>}
      {loaded.phase === 'error' && (
        <Message error detail={loaded.detail}>
          <p>Could not compare the two versions of this page.</p>
        </Message>
      )}
      {ready && (
        <ThemeProvider theme={Theme.light} setTheme={() => {}} renderers={renderers} staticBuild>
          <BaseUrlProvider baseurl="">
            <div className="diff-panes">
              <Pane
                side={base}
                page={ready.basePage}
                blocks={ready.diff.a}
                missing="This page is new."
                paneRef={paneA}
              />
              <Pane
                side={head}
                page={ready.headPage}
                blocks={ready.diff.b}
                missing="This page was removed."
                paneRef={paneB}
              />
            </div>
          </BaseUrlProvider>
        </ThemeProvider>
      )}
    </div>
  );
}
