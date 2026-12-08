#!/usr/bin/env node
/**
 * Builds the diff website (viewer/web/) into viewer/web/dist/, the folder that Cloudflare Pages
 * serves; viewer/web/functions/ holds its proxy. `npm run build:web` runs it. The website is not
 * part of oak's package or releases.
 */
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildViewer } from './viewer-build.mjs';

const engineDir = resolve(dirname(fileURLToPath(import.meta.url)), '..');
await buildViewer(engineDir, {
  entry: 'viewer/web/src/main.tsx',
  outDir: 'viewer/web/dist',
  files: ['viewer/web/index.html', 'viewer/diff.css', 'viewer/web/web.css'],
});
