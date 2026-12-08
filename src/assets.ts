/**
 * Assets matched to the oak version. compose adds them, so papers and journals never carry them
 * [design §6].
 */
import { join } from 'node:path';

/** The myst-theme release this oak version uses, pinned. The diff viewer (viewer/) renders with
 *  the npm packages of the same release, pinned in package.json; `viewer pins` in
 *  test/diff-viewer.test.ts fails until both move together. */
export const THEME_REPO = 'jupyter-book/myst-theme';
export const THEME_VERSION = 'myst-to-react@1.4.1';

/**
 * Where the docs are published. Everything else names a page in `docs-links.ts`. A printed or
 * seeded URL outlives the oak version that wrote it, so pages and their labels must keep
 * resolving. No trailing slash.
 */
export const DOCS_BASE = 'https://scholar.nexus/oaktree-sapling';

/** oak's own typst template, shipped in its checkout, its release tags and its npm package. */
export function engineTypstTemplate(engineRoot: string): string {
  return join(engineRoot, 'templates', 'typst');
}

/** The built diff viewer that `oak deploy-preview` copies into a preview, made by
 *  `npm run bundle` and committed at each release tag. */
export function diffViewerDir(engineRoot: string): string {
  return join(engineRoot, 'dist', 'diff-viewer');
}

/** The book-theme zip of the pinned release. */
export function themeZipUrl(
  themeRepo: string = THEME_REPO,
  themeVersion: string = THEME_VERSION,
): string {
  return `https://github.com/${themeRepo}/releases/download/${encodeURIComponent(themeVersion)}/book-theme.zip`;
}
