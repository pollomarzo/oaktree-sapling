/**
 * The Source view: the pull request's changed files as text diffs, the way GitHub shows them, with
 * the file list beside them. The rendered view shows what a change to `myst.yml` does to the
 * pages; this view shows the change itself.
 */
import { useEffect, useState } from 'react';
import { errorText } from '../../src/view.js';
import { MAX_PAGES, PER_PAGE, parsePatch, readChangedFiles, type ChangedFile } from './changes.js';
import type { GhGet } from './github.js';
import type { PrInfo } from './resolve.js';

/** The files read for each pull request, so switching views does not ask GitHub again. */
const read = new Map<string, Promise<ChangedFile[]>>();

const anchor = (path: string) => `file-${path.replace(/[^A-Za-z0-9_.-]/g, '-')}`;

const STATUS: Record<string, string> = {
  added: 'added',
  removed: 'deleted',
  renamed: 'renamed',
  copied: 'copied',
};

function FileDiff(props: { file: ChangedFile; pr: PrInfo }) {
  const { file, pr } = props;
  const url =
    file.blob_url ||
    `https://github.com/${pr.ref.owner}/${pr.ref.repo}/blob/${pr.headSha}/${file.filename}`;
  return (
    <section className="src-file" id={anchor(file.filename)}>
      <h2 className="src-file-head">
        <span className="src-counts">
          <span className="src-plus">+{file.additions}</span>{' '}
          <span className="src-minus">−{file.deletions}</span>
        </span>{' '}
        {file.previous_filename && <>{file.previous_filename} → </>}
        {file.filename}
        {STATUS[file.status] && <span className="src-status"> {STATUS[file.status]}</span>}
      </h2>
      {file.patch ? (
        <table className="src-hunks">
          <tbody>
            {parsePatch(file.patch).map((h, i) => [
              <tr key={`h${i}`} className="src-hunk">
                <td colSpan={3}>{h.header}</td>
              </tr>,
              ...h.lines.map((l, j) => (
                <tr key={`${i}-${j}`} className={`src-${l.kind}`}>
                  <td className="src-no">{l.old ?? ''}</td>
                  <td className="src-no">{l.new ?? ''}</td>
                  <td className="src-text">
                    {l.kind === 'add' ? '+' : l.kind === 'del' ? '-' : ' '}
                    {l.text}
                  </td>
                </tr>
              )),
            ])}
          </tbody>
        </table>
      ) : (
        <p className="src-none">
          {file.changes === 0 ? (
            'The content is unchanged.'
          ) : (
            <>
              Not shown (a binary file or a large diff). <a href={url}>See the file on GitHub</a>.
            </>
          )}
        </p>
      )}
    </section>
  );
}

export function SourceView(props: { pr: PrInfo; gh: GhGet }) {
  const { pr, gh } = props;
  const key = `${pr.ref.owner}/${pr.ref.repo}/${pr.ref.number}`;
  const [files, setFiles] = useState<ChangedFile[] | string | null>(null);
  useEffect(() => {
    if (!read.has(key)) read.set(key, readChangedFiles(gh, pr.ref));
    read.get(key)!.then(setFiles, (e) => {
      read.delete(key);
      setFiles(`Could not read the changed files from GitHub: ${errorText(e)}`);
    });
  }, [key]);
  if (files === null) return <p className="src-message">Reading the changed files…</p>;
  if (typeof files === 'string') return <p className="src-message src-error">{files}</p>;
  const capped = pr.changedFiles > files.length && files.length >= PER_PAGE * MAX_PAGES;
  return (
    <div className="src-view">
      <nav className="src-list" aria-label="Changed files">
        <p>
          {files.length} changed file{files.length === 1 ? '' : 's'}
          {capped && ` (the first ${files.length} of ${pr.changedFiles})`}
        </p>
        <ul>
          {files.map((f) => (
            <li key={f.filename}>
              <a href={`#${anchor(f.filename)}`}>{f.filename}</a>
            </li>
          ))}
        </ul>
      </nav>
      <div className="src-files">
        {files.map((f) => (
          <FileDiff key={f.filename} file={f} pr={pr} />
        ))}
      </div>
    </div>
  );
}
