/**
 * Builds a page of the diff viewer (viewer/) into a folder of static files: `main.js`, the
 * chunks it loads on demand, the files named in `files`, and a THIRD-PARTY-LICENSES.txt.
 * scripts/bundle.mjs builds oak's `_diff/` page with it, and scripts/build-web.mjs the diff
 * website.
 */
import { copyFileSync, mkdirSync, rmSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { build } from 'esbuild';
import { writeLicenses } from './bundle-licenses.mjs';

/**
 * Empties `outDir`, bundles `entry` into `<outDir>/main.js` (a dynamic `import()` becomes a
 * chunk in `<outDir>/chunks/`), and copies `files` (paths relative to `engineDir`) beside it.
 * All paths are relative to `engineDir`. Returns esbuild's metafile.
 */
export async function buildViewer(engineDir, { entry, outDir, files }) {
  const out = join(engineDir, outDir);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  const { metafile } = await build({
    entryPoints: { main: join(engineDir, entry) },
    outdir: out,
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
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
  for (const file of files) copyFileSync(join(engineDir, file), join(out, basename(file)));
  writeLicenses(metafile, engineDir, {
    outFile: relative(engineDir, join(out, 'THIRD-PARTY-LICENSES.txt')),
    bundle: Object.keys(metafile.outputs).some((o) => o.includes('/chunks/'))
      ? 'main.js and its chunks'
      : 'main.js',
  });
  return metafile;
}
