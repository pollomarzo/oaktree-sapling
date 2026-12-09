/**
 * The diff website's Source view (viewer/web/src/changes.ts): parsing GitHub's unified diffs,
 * ordering the changed files, and reading the list page by page. GitHub is a fake.
 */
import { describe, it, expect } from 'vitest';
import {
  MAX_PAGES,
  PER_PAGE,
  fileRank,
  orderFiles,
  parsePatch,
  readChangedFiles,
} from '../viewer/web/src/changes.js';

describe('parsePatch', () => {
  it('numbers the lines of each hunk on both sides', () => {
    const patch = [
      '@@ -1,3 +1,3 @@ project:',
      ' version: 1',
      '-  title: Old',
      '+  title: New',
      ' site:',
      '@@ -10,2 +10,3 @@',
      ' a',
      '+b',
      ' c',
      '\\ No newline at end of file',
    ].join('\n');
    const [one, two] = parsePatch(patch);
    expect(one!.header).toBe('@@ -1,3 +1,3 @@ project:');
    expect(one!.lines).toEqual([
      { kind: 'ctx', text: 'version: 1', old: 1, new: 1 },
      { kind: 'del', text: '  title: Old', old: 2 },
      { kind: 'add', text: '  title: New', new: 2 },
      { kind: 'ctx', text: 'site:', old: 3, new: 3 },
    ]);
    expect(two!.lines.map((l) => [l.kind, l.old, l.new])).toEqual([
      ['ctx', 10, 10],
      ['add', undefined, 11],
      ['ctx', 11, 12],
      ['note', undefined, undefined],
    ]);
    expect(two!.lines[3]!.text).toBe('No newline at end of file');
  });

  it('reads a hunk of a new file, which has no line count', () => {
    const [h] = parsePatch('@@ -0,0 +1 @@\n+only');
    expect(h!.lines).toEqual([{ kind: 'add', text: 'only', new: 1 }]);
  });

  it('gives no hunks for an empty patch', () => {
    expect(parsePatch('')).toEqual([]);
  });
});

describe('orderFiles', () => {
  it('puts myst.yml first, then other configuration, then pages, then the rest', () => {
    const names = [
      'figures/map.png',
      'paper.md',
      'refs.bib',
      '.github/workflows/build.yml',
      'notebooks/fit.ipynb',
      'myst.yml',
      'chapters/myst.yml',
      'abstract.md',
    ];
    expect(orderFiles(names.map((filename) => ({ filename }))).map((f) => f.filename)).toEqual([
      'chapters/myst.yml',
      'myst.yml',
      '.github/workflows/build.yml',
      'abstract.md',
      'notebooks/fit.ipynb',
      'paper.md',
      'figures/map.png',
      'refs.bib',
    ]);
    expect([
      fileRank('myst.yml'),
      fileRank('package.json'),
      fileRank('a.tex'),
      fileRank('x'),
    ]).toEqual([0, 1, 2, 3]);
  });
});

describe('readChangedFiles', () => {
  const fakeGh = (total: number) => {
    const asked: string[] = [];
    const gh = async (path: string) => {
      asked.push(path);
      const page = Number(/[?&]page=(\d+)/.exec(path)![1]);
      const from = (page - 1) * PER_PAGE;
      return Array.from({ length: Math.max(0, Math.min(PER_PAGE, total - from)) }, (_, i) => ({
        filename: `p${String(from + i).padStart(4, '0')}.md`,
      }));
    };
    return { gh, asked };
  };
  const ref = { owner: 'o', repo: 'r', number: 5 };

  it('asks once when the first page is not full', async () => {
    const { gh, asked } = fakeGh(3);
    const files = await readChangedFiles(gh, { ...ref });
    expect(files).toHaveLength(3);
    expect(asked).toEqual(['/repos/o/r/pulls/5/files?per_page=100&page=1']);
  });

  it('reads further pages only while they are full, and stops at the cap', async () => {
    const two = fakeGh(PER_PAGE + 1);
    expect(await readChangedFiles(two.gh, ref)).toHaveLength(PER_PAGE + 1);
    expect(two.asked).toHaveLength(2);
    const many = fakeGh(PER_PAGE * MAX_PAGES + 50);
    expect(await readChangedFiles(many.gh, ref)).toHaveLength(PER_PAGE * MAX_PAGES);
    expect(many.asked).toHaveLength(MAX_PAGES);
  });
});
