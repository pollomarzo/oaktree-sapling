/**
 * The pull request's changed files as GitHub lists them, for the Source view: reading the list,
 * ordering it so the configuration comes first, and parsing each file's unified diff (its
 * `patch`) into lines. A change to `myst.yml` shows in the rendered view only through what it
 * does to the pages, so the Source view puts it at the top.
 */
import type { GhGet, PrRef } from './github.js';

/** A changed file, with the fields of `GET /repos/{o}/{r}/pulls/{n}/files` that are used. */
export interface ChangedFile {
  filename: string;
  status: string;
  additions: number;
  deletions: number;
  changes: number;
  /** The unified diff; GitHub leaves it out for a binary file or a large diff. */
  patch?: string;
  previous_filename?: string;
  blob_url?: string;
}

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'note';
  text: string;
  /** The line's number in the base file (`del`, `ctx`) and in the head file (`add`, `ctx`). */
  old?: number;
  new?: number;
}

export interface Hunk {
  /** The `@@ -a,b +c,d @@ context` line. */
  header: string;
  lines: DiffLine[];
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/** The hunks of a unified diff. Lines before the first `@@` are ignored. */
export function parsePatch(patch: string): Hunk[] {
  const hunks: Hunk[] = [];
  let hunk: Hunk | undefined;
  let oldNo = 0;
  let newNo = 0;
  for (const line of patch.split('\n')) {
    const m = HUNK.exec(line);
    if (m) {
      hunk = { header: line, lines: [] };
      hunks.push(hunk);
      oldNo = Number(m[1]);
      newNo = Number(m[2]);
      continue;
    }
    if (!hunk) continue;
    const text = line.slice(1);
    if (line.startsWith('+')) hunk.lines.push({ kind: 'add', text, new: newNo++ });
    else if (line.startsWith('-')) hunk.lines.push({ kind: 'del', text, old: oldNo++ });
    else if (line.startsWith('\\')) hunk.lines.push({ kind: 'note', text: line.slice(2) });
    else if (line.startsWith(' '))
      hunk.lines.push({ kind: 'ctx', text, old: oldNo++, new: newNo++ });
  }
  return hunks;
}

const CONFIG = /\.(ya?ml|toml|json|cfg|ini)$/i;
const PAGE = /\.(md|markdown|myst|ipynb|tex)$/i;

/** 0 for `myst.yml`, 1 for other configuration, 2 for pages, 3 for everything else. */
export function fileRank(path: string): number {
  const name = path.split('/').pop() ?? path;
  if (name === 'myst.yml') return 0;
  if (CONFIG.test(name)) return 1;
  if (PAGE.test(name)) return 2;
  return 3;
}

/** The files with `myst.yml` first, then other configuration, then pages, then the rest; by path
 *  within each group. */
export function orderFiles<F extends { filename: string }>(files: F[]): F[] {
  return [...files].sort(
    (a, b) =>
      fileRank(a.filename) - fileRank(b.filename) ||
      (a.filename < b.filename ? -1 : a.filename > b.filename ? 1 : 0),
  );
}

/** GitHub's page size for the list, and the most pages read. */
export const PER_PAGE = 100;
export const MAX_PAGES = 3;

/** The pull request's changed files, ordered by {@link orderFiles}. A further page is read only
 *  when the last one was full, and at most {@link MAX_PAGES} are read. */
export async function readChangedFiles(gh: GhGet, ref: PrRef): Promise<ChangedFile[]> {
  const files: ChangedFile[] = [];
  for (let page = 1; page <= MAX_PAGES; page++) {
    const list = await gh(
      `/repos/${ref.owner}/${ref.repo}/pulls/${ref.number}/files?per_page=${PER_PAGE}&page=${page}`,
    );
    if (!Array.isArray(list)) break;
    files.push(...list);
    if (list.length < PER_PAGE) break;
  }
  return orderFiles(files);
}
