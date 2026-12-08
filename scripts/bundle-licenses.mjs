/**
 * Writes a THIRD-PARTY-LICENSES.txt beside a bundle: the license of every npm package esbuild put
 * into it, so the copyright and license texts travel with the bundle. scripts/bundle.mjs calls
 * {@link writeLicenses} with each build's metafile, for dist/cli.cjs and for the diff viewer in
 * dist/diff-viewer/. Fails when a package has neither a license file nor a `license` field in its
 * package.json.
 */
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The `license` field as text; older packages use an object or a `licenses` array. */
function licenseField(pkg) {
  const one = (l) => (typeof l === 'string' ? l : l?.type);
  if (pkg.license) return one(pkg.license);
  if (Array.isArray(pkg.licenses)) return pkg.licenses.map(one).filter(Boolean).join(' OR ');
  return undefined;
}

/** Where the package's source is, from its `repository` field, as a URL where it can be one. */
function sourceField(pkg) {
  const repo = typeof pkg.repository === 'string' ? pkg.repository : pkg.repository?.url;
  if (!repo) return undefined;
  const url = repo
    .replace(/^git\+/, '')
    .replace(/^(?:git|ssh):\/\/(?:git@)?/, 'https://')
    .replace(/^git@([^:]+):/, 'https://$1/')
    .replace(/^(?:github:)?([\w.-]+\/[\w.-]+)$/, 'https://github.com/$1')
    .replace(/\.git$/, '');
  return pkg.repository?.directory ? `${url} (${pkg.repository.directory})` : url;
}

// The `License:` line for packages whose package.json `license` field is wrong.
const LICENSE_FIXES = {
  // Its LICENSE offers the CPAL v1 or later, or the AGPL v3 or later; oak takes the CPAL.
  citeproc: 'CPAL-1.0-or-later OR AGPL-3.0-or-later, used under the CPAL',
};

/**
 * Takes each metafile input under node_modules/ and copies its package's LICENSE, LICENCE,
 * COPYING and NOTICE files, with a source link from its `repository` field, to
 * `<engineDir>/<outFile>`. `bundle` names the bundled file in the header.
 */
export function writeLicenses(metafile, engineDir, { outFile, bundle }) {
  // The package dir is the path up to the last node_modules/ segment plus the package name.
  const pkgDirs = new Set();
  for (const input of Object.keys(metafile.inputs)) {
    const m = input.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//);
    if (m && !input.startsWith('(disabled):')) pkgDirs.add(m[1]);
  }

  const entries = new Map();
  const noFile = [];
  const noInfo = [];
  for (const dir of pkgDirs) {
    const abs = join(engineDir, dir);
    const pkg = JSON.parse(readFileSync(join(abs, 'package.json'), 'utf8'));
    const id = `${pkg.name}@${pkg.version}`;
    if (entries.has(id)) continue;
    const files = readdirSync(abs)
      .filter((f) => /^(licen[cs]e|copying|notice)([.-]|$)/i.test(f))
      .sort();
    const license = LICENSE_FIXES[pkg.name] ?? licenseField(pkg);
    if (files.length === 0) (license ? noFile : noInfo).push(id);
    const texts = files.map((f) => readFileSync(join(abs, f), 'utf8').trim());
    entries.set(id, { license: license ?? 'unknown', source: sourceField(pkg), texts });
  }

  if (noInfo.length > 0) {
    throw new Error(`No license file or license field: ${noInfo.join(', ')}`);
  }

  const sorted = [...entries].sort(([a], [b]) => a.localeCompare(b));
  const rule = '-'.repeat(80);
  const body = sorted
    .map(([id, { license, source, texts }]) =>
      [
        rule,
        id,
        `License: ${license}`,
        ...(source ? [`Source: ${source}`] : []),
        '',
        texts.length > 0 ? texts.join('\n\n') : '(The package ships no license file.)',
      ].join('\n'),
    )
    .join('\n\n');
  writeFileSync(
    join(engineDir, outFile),
    `Third-party npm packages bundled into ${bundle}, each with its version, license and source.\n\n${body}\n`,
  );

  console.error(`Wrote ${sorted.length} package licenses to ${outFile}`);
  if (noFile.length > 0) {
    console.error(`No license file, license field only: ${noFile.join(', ')}`);
  }
}
