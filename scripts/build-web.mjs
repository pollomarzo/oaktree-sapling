#!/usr/bin/env node
/**
 * Builds the diff website (viewer/web/) into viewer/web/dist/, the folder that Cloudflare Pages
 * serves; viewer/web/functions/ holds its proxy. `npm run build:web` runs it. The website is not
 * part of oak's package or releases.
 *
 * A page rendered from source has no site to take its stylesheet from, so the build copies the
 * book theme's stylesheet from oak's pinned myst-theme release to `theme.css`. The download is
 * kept in node_modules/.cache/ for later builds.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import AdmZip from 'adm-zip';
import { buildViewer } from './viewer-build.mjs';

/** `themeZipUrl()` in src/assets.ts; test/diff-web.test.ts checks that they match. */
export const THEME_ZIP =
  'https://github.com/jupyter-book/myst-theme/releases/download/myst-to-react%401.4.1/book-theme.zip';

const engineDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = 'viewer/web/dist';

/** The book theme's compiled stylesheet (`public/build/_assets/app-<hash>.css` in the zip). */
async function themeCss() {
  const cache = join(
    engineDir,
    'node_modules/.cache/myst-diff',
    `${encodeURIComponent(THEME_ZIP)}.css`,
  );
  if (existsSync(cache)) return readFileSync(cache);
  const r = await fetch(THEME_ZIP);
  if (!r.ok) throw new Error(`${THEME_ZIP}: HTTP ${r.status}`);
  const zip = new AdmZip(Buffer.from(await r.arrayBuffer()));
  const entry = zip
    .getEntries()
    .find((e) => /public\/build\/_assets\/app-[A-Z0-9]+\.css$/.test(e.entryName));
  if (!entry) throw new Error(`${THEME_ZIP} has no public/build/_assets/app-*.css`);
  mkdirSync(dirname(cache), { recursive: true });
  writeFileSync(cache, entry.getData());
  return entry.getData();
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const metafile = await buildViewer(engineDir, {
    entry: 'viewer/web/src/main.tsx',
    outDir,
    files: ['viewer/web/index.html', 'viewer/diff.css', 'viewer/web/web.css'],
  });
  writeFileSync(join(engineDir, outDir, 'theme.css'), await themeCss());
  // GitHub returns from signing in to /auth/callback, which Pages serves from auth/callback.html.
  mkdirSync(join(engineDir, outDir, 'auth'), { recursive: true });
  copyFileSync(
    join(engineDir, 'viewer/web/auth/callback.html'),
    join(engineDir, outDir, 'auth/callback.html'),
  );
  for (const [file, { bytes }] of Object.entries(metafile.outputs)) {
    if (file.endsWith('.js')) console.log(`${file}: ${(bytes / 1024).toFixed(0)} KiB`);
  }
}
