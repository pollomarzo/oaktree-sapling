/**
 * Citations from source: `.bib` files parsed by citation-js-utils, the library mystmd uses, and
 * DOIs looked up on doi.org from the browser as mystmd does from Node. The cite transform is
 * ported from myst-cli 1.12 (`transforms/citations.js`, `transforms/dois.js`).
 */
import {
  getCitationRenderers,
  InlineCite,
  parseBibTeX,
  parseCSLJSON,
  type CitationRenderer,
} from 'citation-js-utils';
import { doi } from 'doi-utils';
import type { GenericNode, GenericParent, References } from 'myst-common';
import { isRecognizedDoi } from 'myst-transforms';
import { selectAll } from 'unist-util-select';

export type Renderer = CitationRenderer;

/** The citations of BibTeX `text`; none when it does not parse. */
export function bibRenderers(text: string): Renderer {
  try {
    return getCitationRenderers(parseBibTeX(text));
  } catch {
    return {};
  }
}

/** Fetches a DOI's metadata with an `Accept` header: `bibtex` or `csl`. */
export type DoiFetch = (url: string, accept: 'bibtex' | 'csl') => Promise<Response>;

const ACCEPT = {
  bibtex: 'application/x-bibtex',
  csl: 'application/vnd.citationstyles.csl+json',
} as const;

/**
 * doi.org straight from the browser (it and the registries it redirects to send CORS headers),
 * else through the website's proxy, which forwards only these two `Accept` values.
 */
export function doiFetch(proxy = '/proxy', fetchFn: typeof fetch = fetch): DoiFetch {
  return async (url, accept) => {
    try {
      return await fetchFn(url, { headers: { accept: ACCEPT[accept] }, credentials: 'omit' });
    } catch {
      return fetchFn(`${proxy}?url=${encodeURIComponent(url)}&accept=${accept}`);
    }
  };
}

/** Looks DOIs up once per page load, as myst-cli's cache does per build. */
export class DoiLookup {
  private cache = new Map<string, Promise<Renderer[string] | null>>();
  constructor(private fetchDoi: DoiFetch) {}

  /** The citation of `doiString`; null when doi.org has none or cannot be reached. */
  get(doiString: string): Promise<Renderer[string] | null> {
    const normalized = doi.normalize(doiString)?.toLowerCase();
    const url = doi.buildUrl(doiString);
    if (!normalized || !url || !doi.validate(doiString)) return Promise.resolve(null);
    let found = this.cache.get(normalized);
    if (!found) {
      found = this.resolve(url).catch(() => null);
      this.cache.set(normalized, found);
    }
    return found;
  }

  private async resolve(url: string): Promise<Renderer[string] | null> {
    let data: ReturnType<typeof parseBibTeX> | undefined;
    const bib = await this.fetchDoi(url, 'bibtex').catch(() => null);
    if (bib?.ok) data = parseBibTeX(await bib.text());
    if (!data?.length) {
      const csl = await this.fetchDoi(url, 'csl').catch(() => null);
      if (csl?.ok) data = parseCSLJSON([await csl.json()]);
    }
    if (!data?.length) return null;
    const renderer = getCitationRenderers(data);
    return Object.values(renderer)[0] ?? null;
  }
}

/**
 * Turns DOI citations (`[@10.1000/x]`) and DOI links into citations of their looked-up metadata,
 * preferring a `.bib` entry with the same DOI. Returns the citations found this way, and the
 * DOIs that could not be looked up.
 */
export async function linkDois(
  mdast: GenericParent,
  bib: Renderer,
  lookup: DoiLookup,
): Promise<{ renderer: Renderer; unresolved: string[] }> {
  const renderer: Renderer = {};
  const unresolved: string[] = [];
  const byDoi = new Map<string, string>();
  for (const [label, r] of Object.entries(bib)) {
    const d = doi.normalize(r.getDOI())?.toLowerCase();
    if (d) byDoi.set(d, label);
  }
  const find = async (value: string): Promise<string | null> => {
    const normalized = doi.normalize(value)?.toLowerCase();
    if (!normalized) return null;
    const local = byDoi.get(normalized);
    if (local) return local;
    const cite = await lookup.get(value);
    if (!cite) {
      unresolved.push(normalized);
      return null;
    }
    const label = cite.getLabel();
    renderer[label] = cite;
    return label;
  };
  const isDoi = (s: unknown) => typeof s === 'string' && isRecognizedDoi(s);
  const links = (selectAll('link', mdast) as GenericNode[]).filter((n) => isDoi(n.url));
  const cites = (selectAll('cite', mdast) as GenericNode[]).filter(
    (n) => isDoi(n.label) && !bib[n.label!],
  );
  await Promise.all([
    ...links.map(async (node) => {
      const label = await find(node.url as string);
      if (!label) return;
      const text = (node.children ?? []).map((c: GenericNode) => c.value ?? '').join('');
      Object.assign(node, { type: 'cite', kind: 'narrative', label, identifier: node.url });
      if (isDoi(text)) node.children = [];
    }),
    ...cites.map(async (node) => {
      const label = await find(node.label!);
      if (label) {
        node.label = label;
        return;
      }
      // Unresolved: a link to the DOI that shows it, where a build would have the citation.
      const normalized = doi.normalize(node.label!) ?? node.label!;
      for (const key of Object.keys(node)) if (key !== 'position') delete node[key];
      Object.assign(node, {
        type: 'link',
        url: doi.buildUrl(normalized) ?? `https://doi.org/${normalized}`,
        children: [{ type: 'text', value: `doi:${normalized}` }],
      });
    }),
  ]);
  return { renderer, unresolved: [...new Set(unresolved)] };
}

/**
 * Renders each `cite` node from `renderer` and lists the cited works in `references`, in order of
 * first citation; a citation that is not found keeps `error` set, as mystmd leaves it.
 */
export function transformCitations(
  mdast: GenericParent,
  renderer: Renderer,
  references: References,
): void {
  references.cite ??= { order: [], data: {} };
  const cite = references.cite;
  for (const node of selectAll('cite', mdast) as GenericNode[]) {
    const label = node.label ?? '';
    const render = renderer[label];
    if (!render) {
      node.error = 'not found';
      continue;
    }
    try {
      if (!node.children?.length) {
        node.children = render.inline(node.kind === 'narrative' ? InlineCite.t : InlineCite.p, {
          prefix: node.prefix,
          suffix: node.suffix,
          partial: node.partial,
        });
      }
    } catch {
      node.error = 'rendering error';
      continue;
    }
    delete node.error;
    if (!cite.data[label]) {
      cite.order.push(label);
      cite.data[label] = {
        label,
        enumerator: `${cite.order.length}`,
        doi: render.getDOI(),
        html: render.render(),
        url: render.getURL(),
      };
    }
    node.enumerator = cite.data[label]!.enumerator;
  }
}
