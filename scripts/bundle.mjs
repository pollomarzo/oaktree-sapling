#!/usr/bin/env node
/**
 * Builds dist/cli.cjs from src/cli.ts, and the diff viewer that `oak deploy-preview` adds to a
 * preview from viewer/ into dist/diff-viewer/, each with a THIRD-PARTY-LICENSES.txt beside it.
 * `npm run bundle` runs it. OAK_VERSION sets the version the bundle reports; the release script
 * sets it to the tag.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { writeLicenses } from './bundle-licenses.mjs';

const engineDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const read = (path) => readFileSync(join(engineDir, path), 'utf8');

/** OAK_VERSION when set, else package.json's version plus `-unreleased+<commit>`. */
function version() {
  if (process.env.OAK_VERSION) return process.env.OAK_VERSION;
  let commit = 'nogit';
  try {
    commit = execFileSync('git', ['rev-parse', '--short', 'HEAD'], {
      cwd: engineDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {}
  return `${JSON.parse(read('package.json')).version}-unreleased+${commit}`;
}

// Minifying drops citeproc's license header; its copyright line stays at the top of the bundle.
const citeprocCopyright = read('node_modules/citeproc/LICENSE')
  .split('\n')
  .map((l) => l.trim())
  .find((l) => l.startsWith('Copyright'));
if (!citeprocCopyright) throw new Error('No copyright line in node_modules/citeproc/LICENSE');

const { metafile } = await build({
  entryPoints: [join(engineDir, 'src/cli.ts')],
  outfile: join(engineDir, 'dist/cli.cjs'),
  bundle: true,
  platform: 'node',
  format: 'cjs',
  minifyWhitespace: true,
  metafile: true,
  banner: {
    js: `/* Includes citeproc-js, ${citeprocCopyright}, used under the CPAL v1 or later (https://github.com/juris-m/citeproc-js). The licenses of all bundled packages are in THIRD-PARTY-LICENSES.txt. */`,
  },
  // @wordpress/wordcount is GPL; src/wordcount.ts replaces it in the BSD-3-Clause bundle.
  alias: { '@wordpress/wordcount': join(engineDir, 'src/wordcount.ts') },
  define: { OAK_VERSION: JSON.stringify(version()) },
  absWorkingDir: engineDir,
});
writeFileSync(join(engineDir, 'dist/meta.json'), JSON.stringify(metafile));
writeLicenses(metafile, engineDir, {
  outFile: 'dist/THIRD-PARTY-LICENSES.txt',
  bundle: 'dist/cli.cjs',
});

// The viewer is static files: `writeDiffViewer` in src/preview.ts copies the folder into the site.
const viewerOut = join(engineDir, 'dist/diff-viewer');
rmSync(viewerOut, { recursive: true, force: true });
mkdirSync(viewerOut, { recursive: true });
const viewer = await build({
  entryPoints: [join(engineDir, 'viewer/src/main.tsx')],
  outfile: join(viewerOut, 'main.js'),
  bundle: true,
  platform: 'browser',
  format: 'esm',
  jsx: 'automatic',
  minify: true,
  metafile: true,
  banner: { js: '/* The licenses of all bundled packages are in THIRD-PARTY-LICENSES.txt. */' },
  // highlight.js would add about 1 MB in a chunk per language; viewer/src/plain-code.tsx says why.
  alias: { 'react-syntax-highlighter': join(engineDir, 'viewer/src/plain-code.tsx') },
  define: { 'process.env.NODE_ENV': '"production"' },
  absWorkingDir: engineDir,
});
for (const file of ['index.html', 'diff.css']) {
  copyFileSync(join(engineDir, 'viewer', file), join(viewerOut, file));
}
writeLicenses(viewer.metafile, engineDir, {
  outFile: 'dist/diff-viewer/THIRD-PARTY-LICENSES.txt',
  bundle: 'main.js',
});
