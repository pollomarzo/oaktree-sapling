/**
 * Paths and addresses of a repository's files at one commit, and the rules mystmd uses to turn
 * them into pages. The slug, title and order rules are ported from myst-cli 1.12
 * (`utils/fileInfo.js`, `project/fromTOC.js`, `project/fromPath.js`), which runs only in Node.
 */

/** A repository at one commit. */
export interface RepoAt {
  owner: string;
  repo: string;
  sha: string;
}

/** The address of `path` at `at` on raw.githubusercontent.com, which allows CORS and is not
 *  counted against the GitHub API's rate limit. */
export function rawUrl(at: RepoAt, path: string): string {
  const file = path.split('/').map(encodeURIComponent).join('/');
  return `https://raw.githubusercontent.com/${at.owner}/${at.repo}/${at.sha}/${file}`;
}

export const dirname = (path: string): string =>
  path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';

export const basename = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** The extension of `path` with its dot, lower case; `.myst.json` counts as one. */
export function extname(path: string): string {
  const name = basename(path).toLowerCase();
  if (name.endsWith('.myst.json')) return '.myst.json';
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : '';
}

/**
 * `target` relative to the file `from`, as a path from the repository root. A target that starts
 * with `/` is from the root. Null when it leaves the repository or is an address.
 */
export function resolvePath(from: string, target: string): string | null {
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return null;
  const parts = target.startsWith('/') ? [] : dirname(from).split('/').filter(Boolean);
  for (const part of target.split(/[?#]/)[0]!.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return null;
      parts.pop();
    } else parts.push(part);
  }
  return parts.join('/');
}

/** The page extensions mystmd reads. */
export const PAGE_EXTENSIONS = ['.md', '.ipynb', '.tex', '.myst.json'];

/** Whether mystmd skips this file or folder: hidden, `_build` or `node_modules`. */
export function ignoredPath(path: string): boolean {
  return path.split('/').some((p) => p.startsWith('.') || p === '_build' || p === 'node_modules');
}

/** A glob (`*`, `**`, `?`) as a regular expression over paths from the root. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  const g = glob.replace(/^\.\//, '');
  for (let i = 0; i < g.length; i++) {
    const c = g[i]!;
    if (c === '*' && g[i + 1] === '*') {
      re += g[i + 2] === '/' ? '(?:.*/)?' : '.*';
      i += g[i + 2] === '/' ? 2 : 1;
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${re}$`);
}

function input2name(input: string, allowed: RegExp, join: string): string {
  let name = `¶${input}`
    .toLowerCase()
    .split('')
    .map((char) => (allowed.test(char) ? char : '¶'))
    .join('')
    .split('')
    .reduce((p, n) => (p.charAt(p.length - 1) === '¶' && n === '¶' ? p : p + n))
    .slice(1)
    .replace(/¶/g, join);
  name = name.replace(new RegExp(`${join}+`, 'g'), join);
  if (name.charAt(0) === join) name = name.slice(1);
  if (name.charAt(name.length - 1) === join) name = name.slice(0, name.length - 1);
  return name;
}

function removeLeadingEnumeration(s: string): string {
  if (/^([12][0-9]{3})([^0-9])?/.test(s) || /^([0-9]{5})/.test(s)) return s;
  return s.replace(/^([0-9_.-]+)/, '') || s;
}

/** The file name without its extension, as myst-cli's `parseFilePath` gives it. */
const fileStem = (path: string): string => {
  const name = basename(path);
  const ext = extname(path);
  return ext ? name.slice(0, name.length - ext.length) : name;
};

/** myst-cli's `createSlug`. */
export const createSlug = (s: string): string =>
  input2name(removeLeadingEnumeration(s).replace(/&/g, '¶and¶'), /^[a-z0-9-]/, '-').slice(0, 50);

/** myst-cli's `fileTitle`: a title from a file name. */
export function fileTitle(path: string): string {
  return removeLeadingEnumeration(fileStem(path))
    .split(/([A-Z][a-z0-9]+)|_|-/)
    .filter((e) => e)
    .join(' ')
    .trim()
    .replace(/\w\S*/g, (w) => w.replace(/^\w/, (c) => c.toUpperCase()));
}

/** A unique slug for `path`, counting slugs in `seen` as myst-cli's `fileInfo` does. */
export function pageSlug(path: string, seen: Record<string, number>): string {
  const slug = createSlug(fileStem(path));
  if (seen[slug]) {
    seen[slug] += 1;
    return `${slug}-${seen[slug] - 1}`;
  }
  seen[slug] = 1;
  return slug;
}

export const DEFAULT_INDEX_FILENAMES = ['index', 'readme', 'main'];
const INDEX_WITH_EXT = ['.md', '.ipynb', '.myst.json'].flatMap((ext) =>
  DEFAULT_INDEX_FILENAMES.map((f) => `${f}${ext}`),
);

const compareText = (a: string, b: string) =>
  a.localeCompare(b, undefined, { numeric: true, ignorePunctuation: true });

/** myst-cli's `comparePaths`: index files first within a folder, then by name. */
export function comparePaths(a: string, b: string): number {
  if (dirname(a) !== dirname(b)) return compareText(a, b);
  const aIndex = INDEX_WITH_EXT.includes(basename(a));
  const bIndex = INDEX_WITH_EXT.includes(basename(b));
  if (aIndex !== bIndex) return aIndex ? -1 : 1;
  return compareText(basename(a), basename(b));
}
