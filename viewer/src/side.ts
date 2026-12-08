/**
 * One side of a comparison: the site's pages and a way to read each one. The diff page uses only
 * this interface, so a side can come from a deployed site ({@link siteSide}) or from elsewhere.
 */
import {
  loadPage,
  pageHash,
  readSite,
  siteStylesheets,
  type Fetch,
  type Page,
  type Site,
} from './load.js';

export interface Side {
  /** What the pane's label shows. */
  label: string;
  /** The site's `config.json` and its pages. */
  site: Site;
  /** Reads page `slug`; null when this side has no such page. */
  loadPage(slug: string): Promise<Page | null>;
  /** A hash of page `slug`'s source, to mark changed pages in the page picker. */
  pageHash(slug: string): Promise<string | undefined>;
  /** The theme's stylesheets. The head side's are used for both panes. */
  stylesheets(): Promise<string[]>;
}

/** The side served by a deployed MyST site at `root`. Throws when `config.json` cannot be read. */
export async function siteSide(label: string, root: URL, fetchFn: Fetch = fetch): Promise<Side> {
  const site = await readSite(root, fetchFn);
  return {
    label,
    site,
    loadPage: (slug) => loadPage(site, slug, fetchFn),
    pageHash: (slug) => pageHash(site, slug, fetchFn),
    stylesheets: () => siteStylesheets(root, fetchFn),
  };
}
