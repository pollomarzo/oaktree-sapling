/**
 * `oak conformance`, with a fake `ConformanceGh` (no gh or git). `reset` closes labelled pull
 * requests and deletes `cert-*` branches and `*-cert-*` tags, a second reset changes nothing,
 * and other refs are left alone. `run` is tested phase by phase.
 */
import { describe, it, expect } from 'vitest';
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseDocument } from 'yaml';
import {
  cmdConformanceReset,
  cmdConformanceRun,
  CONFORMANCE_LABEL,
  CERT_BRANCH_PREFIX,
  CERT_TAG_MARKER,
  CERT_DEPOSIT_TAG,
  FAILING_EDITION,
  type ConformanceGh,
  type ConformanceDeps,
  type WorkflowRun,
  type CheckRunRef,
  type CommitStatusRef,
} from '../src/conformance.js';
import { JOURNAL_BUNDLE_NAME, RESERVED_BUNDLE_NAMES } from '../src/zenodo.js';
import { checksComment, toCheckRun, CheckStatus } from '../src/checks.js';
import { validate as validateMsg, workflow } from '../src/messages.js';
import { UPGRADE_BRANCH_PREFIX } from '../src/upgrade.js';
import { pagesUrl } from '../src/schema.js';

const REPO = 'me/fixture-paper-repo';
const PAPER_ID = 'conformance-paper';
const PAPER_PDF = `${PAPER_ID}.pdf`;

/** An in-memory test repo: labelled pull requests, branches and tags. Behaves like the real
 *  one: listBranches filters by prefix, listTags by marker, and deletes skip what is gone. */
function fakeGh(init: {
  prs?: { number: number; headRef: string; label?: string }[];
  branches?: string[];
  tags?: string[];
}): ConformanceGh & { prs: typeof prs; branches: string[]; tags: string[] } {
  const prs = (init.prs ?? []).map((p) => ({ ...p, open: true }));
  let branches = [...(init.branches ?? [])];
  let tags = [...(init.tags ?? [])];
  return {
    prs,
    get branches() {
      return branches;
    },
    get tags() {
      return tags;
    },
    listOpenPrs(_repo, label) {
      return prs
        .filter((p) => p.open && p.label === label)
        .map((p) => ({ number: p.number, headRef: p.headRef }));
    },
    closePr(_repo, prNumber) {
      const pr = prs.find((p) => p.number === prNumber);
      if (pr) pr.open = false;
    },
    listBranches(_repo, prefix) {
      return branches.filter((b) => b.startsWith(prefix));
    },
    deleteBranch(_repo, branch) {
      branches = branches.filter((b) => b !== branch);
    },
    listTags(_repo, marker) {
      return tags.filter((t) => t.includes(marker));
    },
    deleteTag(_repo, tag) {
      tags = tags.filter((t) => t !== tag);
    },
    deleteRelease(_repo, tag) {
      // As `--cleanup-tag`: deleting the release also deletes the tag.
      tags = tags.filter((t) => t !== tag);
    },
  };
}

const silentDeps = (gh: ConformanceGh) => ({ gh, log: () => {} });

describe('cmdConformanceReset', () => {
  it('closes labelled pull requests, deletes cert-* branches and *-cert-* tags, and leaves the rest', async () => {
    const gh = fakeGh({
      prs: [
        { number: 1, headRef: `${CERT_BRANCH_PREFIX}101`, label: CONFORMANCE_LABEL },
        { number: 2, headRef: 'secondacct:conformance-fork', label: CONFORMANCE_LABEL }, // fork pull request, not a `cert-` branch
        { number: 3, headRef: 'feature/unrelated' }, // no label: an author's pull request, left open
      ],
      branches: [`${CERT_BRANCH_PREFIX}101`, `${CERT_BRANCH_PREFIX}102`, 'main', 'gh-pages'],
      tags: [`v0.0.0${CERT_TAG_MARKER}101`, 'v0.0.1', 'v0.0.2'],
    });

    const out = await cmdConformanceReset({ repo: REPO }, silentDeps(gh));

    expect(out.exitCode).toBe(0);
    expect(out.result).toMatchObject({
      status: 'ok',
      repo: REPO,
      closedPrs: [1, 2],
      deletedBranches: [`${CERT_BRANCH_PREFIX}101`, `${CERT_BRANCH_PREFIX}102`],
      deletedTags: [`v0.0.0${CERT_TAG_MARKER}101`],
      changed: 5,
    });

    // The author's pull request stays open; main, gh-pages and real release tags stay.
    expect(gh.prs.find((p) => p.number === 3)!.open).toBe(true);
    expect(gh.branches).toEqual(['main', 'gh-pages']);
    expect(gh.tags).toEqual(['v0.0.1', 'v0.0.2']);
  });

  it('a second reset changes nothing (changed: 0)', async () => {
    const gh = fakeGh({
      prs: [{ number: 1, headRef: `${CERT_BRANCH_PREFIX}101`, label: CONFORMANCE_LABEL }],
      branches: [`${CERT_BRANCH_PREFIX}101`],
      tags: [`v0.0.0${CERT_TAG_MARKER}101`],
    });

    const first = await cmdConformanceReset({ repo: REPO }, silentDeps(gh));
    expect(first.result.changed).toBe(3); // a pull request, a branch and a tag

    const second = await cmdConformanceReset({ repo: REPO }, silentDeps(gh));
    expect(second.result).toMatchObject({
      closedPrs: [],
      deletedBranches: [],
      deletedTags: [],
      changed: 0,
    });
  });

  it('removes a leftover deposit tag (no -cert- marker) and leaves real release tags', async () => {
    const gh = fakeGh({ tags: [CERT_DEPOSIT_TAG, 'v0.0.1', 'v0.0.2'] });
    const out = await cmdConformanceReset({ repo: REPO }, silentDeps(gh));
    expect(out.result).toMatchObject({ deletedTags: [CERT_DEPOSIT_TAG], changed: 1 });
    expect(gh.tags).toEqual(['v0.0.1', 'v0.0.2']);
  });

  it('reset on an already-clean repo changes nothing', async () => {
    const gh = fakeGh({ branches: ['main'], tags: ['v0.0.1'] });
    const out = await cmdConformanceReset({ repo: REPO }, silentDeps(gh));
    expect(out.result.changed).toBe(0);
    expect(gh.branches).toEqual(['main']);
    expect(gh.tags).toEqual(['v0.0.1']);
  });
});

/* --------------------------------------------------------------------------
 * cmdConformanceRun
 * ------------------------------------------------------------------------ */

const TAG = 'v0.0.0-dev.9';
// Both events, so the push to main and the pull request build each find a passing Build paper;
// Check paper so the fork phase finds a run to approve.
const SUCCESS_CI: WorkflowRun[] = [
  {
    id: 1,
    name: 'Build paper',
    status: 'completed',
    conclusion: 'success',
    url: 'run-url',
    event: 'push',
  },
  {
    id: 2,
    name: 'Build paper',
    status: 'completed',
    conclusion: 'success',
    url: 'pr-run-url',
    event: 'pull_request',
  },
  {
    id: 4,
    name: 'Check paper',
    status: 'completed',
    conclusion: 'success',
    url: 'check-run-url',
    event: 'pull_request',
  },
];
const PASSING_RUN = toCheckRun([
  { id: 'authors-exist', status: CheckStatus.pass, message: 'Found 1 authors' },
]);
const SUCCESS_CHECK: CheckRunRef[] = [{ name: 'Journal checks', ...PASSING_RUN }];
const SUCCESS_STATUS: CommitStatusRef[] = [{ context: 'Journal checks', state: 'success' }];
const PREVIEW_COMMENT =
  '<!-- oak-sticky: oak-preview -->\n**Preview deployed** 🚀\n\nhttps://cert-x.oaktree-sapling-test.pages.dev\n';
// A preview comment that fell back to an artifact link, so it has no URL to check.
const ARTIFACT_COMMENT =
  '<!-- oak-sticky: oak-preview -->\n**Preview build ready** 📦\nartifact link, no live preview';

// What post-checks posts on the failing-checks pull request (#41, head 'fail-head-sha').
const FAILING_RUN = toCheckRun([
  {
    id: 'compose',
    status: CheckStatus.fail,
    message: validateMsg.composeFailed(`Cannot find config file: editions/${FAILING_EDITION}.yml`),
  },
]);
const FAILING_CHECK: CheckRunRef[] = [{ name: 'Journal checks', ...FAILING_RUN }];
const FAILING_STATUS: CommitStatusRef[] = [{ context: 'Journal checks', state: 'failure' }];
const FAILING_COMMENT = checksComment({ checkRun: FAILING_RUN });
const PASSING_COMMENT = checksComment({ checkRun: PASSING_RUN });

const RELEASE_COMMENT = workflow.releaseCommitComment(
  'https://sandbox.zenodo.org/deposit/1',
  false,
);

/** Check Runs and statuses by commit: the failing-checks pull request's head fails, the rest
 *  pass. */
const defaultChecks = (sha: string): CheckRunRef[] =>
  sha === 'fail-head-sha' ? FAILING_CHECK : SUCCESS_CHECK;
const defaultStatuses = (sha: string): CommitStatusRef[] =>
  sha === 'fail-head-sha' ? FAILING_STATUS : SUCCESS_STATUS;

/** Comments by pull request: the same-repo preview (#21), the fork (#31) and the failing-checks
 *  one (#41). */
const defaultComments = (pr: number): string[] =>
  ({
    21: [PREVIEW_COMMENT],
    31: [PREVIEW_COMMENT, PASSING_COMMENT],
    41: [FAILING_COMMENT],
  })[pr] ?? [];

/** A fake `ConformanceGh` for `run`. The reset methods do nothing (the test repo starts clean);
 *  the others follow `over`. It records labels, merges, closes, tags, approvals, releases and the
 *  failing-checks pull request it opens.
 *  The publish run on the deposit tag ('main-sha') is `in_progress` on the first poll and
 *  `completed`/`success` after. */
function fakeCertGh(
  over: {
    workflowRuns?: (sha: string) => WorkflowRun[];
    checkRuns?: (sha: string) => CheckRunRef[];
    statuses?: (sha: string) => CommitStatusRef[];
    comments?: (pr: number) => string[];
    commitComments?: (sha: string) => string[];
    committedDoi?: () => string | null;
    committedPaperId?: () => string | null;
    committedEngineVersion?: () => string | null;
    committedJournalRepo?: () => string | null;
    releaseAssets?: (tag: string) => string[];
  } = {},
): ConformanceGh & {
  labeled: [number, string][];
  merged: number[];
  closed: number[];
  pushedTags: [string, string][];
  deletedReleases: string[];
  resetSweeps: number;
  sweptForkBranches: string[];
  openedForkPr: [string, string][];
  deletedForkBranches: string[];
  approvedRuns: number[];
  openedFailingPr: [string, string, string][];
} {
  const labeled: [number, string][] = [];
  const merged: number[] = [];
  const closed: number[] = [];
  const pushedTags: [string, string][] = [];
  const deletedReleases: string[] = [];
  const sweptForkBranches: string[] = [];
  const openedForkPr: [string, string][] = []; // [forkRepo, branch]
  const deletedForkBranches: string[] = [];
  const approvedRuns: number[] = [];
  const openedFailingPr: [string, string, string][] = []; // [branch, id, edition]
  let resetSweeps = 0; // reset() calls listOpenPrs first; counting calls shows cleanup ran
  let publishPolls = 0;
  const defaultWorkflowRuns = (sha: string): WorkflowRun[] => {
    const runs = [...SUCCESS_CI];
    if (sha === 'main-sha') {
      publishPolls += 1;
      runs.push({
        id: 3,
        name: 'Deposit version',
        event: 'push',
        url: 'publish-run-url',
        status: publishPolls === 1 ? 'in_progress' : 'completed',
        conclusion: publishPolls === 1 ? null : 'success',
      });
    }
    return runs;
  };
  return {
    labeled,
    merged,
    closed,
    pushedTags,
    deletedReleases,
    sweptForkBranches,
    openedForkPr,
    deletedForkBranches,
    approvedRuns,
    openedFailingPr,
    get resetSweeps() {
      return resetSweeps;
    },
    listOpenPrs: () => {
      resetSweeps += 1;
      return [];
    },
    closePr: (_r, n) => closed.push(n),
    listBranches: () => [],
    deleteBranch: () => {},
    listTags: () => [],
    deleteTag: () => {},
    labelPr: (_r, n, l) => labeled.push([n, l]),
    prHeadSha: () => 'pr-head-sha',
    mergePr: (_r, n) => {
      merged.push(n);
      return 'merge-sha';
    },
    workflowRunsForCommit: (_r, sha) => (over.workflowRuns ?? defaultWorkflowRuns)(sha),
    checkRunsForCommit: (_r, sha) => (over.checkRuns ?? defaultChecks)(sha),
    commitStatuses: (_r, sha) => (over.statuses ?? defaultStatuses)(sha),
    openPreviewPr: (_r, _b, _m) => ({ number: 21, headSha: 'preview-head-sha' }),
    listIssueComments: (_r, pr) => (over.comments ?? defaultComments)(pr),
    openFailingChecksPr: (_r, branch, _m, edition) => {
      openedFailingPr.push([branch, edition]);
      return { number: 41, headSha: 'fail-head-sha' };
    },
    commitComments: (_r, sha) =>
      (over.commitComments ?? ((s) => (s === 'main-sha' ? [RELEASE_COMMENT] : [])))(sha),
    committedDoi: () => (over.committedDoi ?? (() => '10.5072/zenodo.562233'))(),
    committedPaperId: () => (over.committedPaperId ?? (() => PAPER_ID))(),
    committedEngineVersion: () => (over.committedEngineVersion ?? (() => TAG))(),
    committedJournalRepo: () => (over.committedJournalRepo ?? (() => 'o/journal'))(),
    defaultBranchSha: () => 'main-sha',
    pushTag: (_r, tag, sha) => pushedTags.push([tag, sha]),
    releaseAssets: (_r, tag) =>
      (over.releaseAssets ?? (() => [PAPER_PDF, ...RESERVED_BUNDLE_NAMES, JOURNAL_BUNDLE_NAME]))(
        tag,
      ),
    deleteRelease: (_r, tag) => deletedReleases.push(tag),
    sweepForkBranches: (forkRepo, _tok, _prefix) => {
      sweptForkBranches.push(forkRepo);
      return [];
    },
    openForkPr: (_base, forkRepo, _tok, branch, _tag, _marker) => {
      openedForkPr.push([forkRepo, branch]);
      return { number: 31, headSha: 'fork-head-sha' };
    },
    deleteForkBranch: (_forkRepo, _tok, branch) => deletedForkBranches.push(branch),
    approveWorkflowRun: (_r, runId) => approvedRuns.push(runId),
  };
}

const FORK = { repo: 'second/fixture-paper-repo', token: 'fork-tok' };

const runDeps = (
  gh: ConformanceGh,
  over: Partial<Pick<ConformanceDeps, 'probe' | 'installEngine' | 'fork'>> = {},
): ConformanceDeps => ({
  gh,
  log: () => {},
  sleep: async () => {}, // no real waits in tests
  probe: over.probe ?? (async () => 200),
  installEngine:
    over.installEngine ??
    (async () => ({
      upToDate: false,
      prNumber: 7,
      prUrl: 'https://github.com/me/fixture-paper-repo/pull/7',
    })),
  fork: over.fork ?? FORK,
});

describe('cmdConformanceRun', () => {
  it('passes the push to main, the same-repo preview, the deposit, a pull request whose checks fail and the fork preview', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG, runId: '42' }, runDeps(gh));

    expect(out.exitCode).toBe(0);
    expect(out.result).toMatchObject({
      status: 'ok',
      paths: ['push-main', 'preview-same-repo', 'deposit', 'failing-checks', 'preview-fork'],
      tag: TAG,
      prNumber: 7,
      mergeSha: 'merge-sha',
      pagesUrl: pagesUrl(REPO),
      previewPr: 21,
      previewUrl: 'https://cert-x.oaktree-sapling-test.pages.dev',
      depositTag: CERT_DEPOSIT_TAG,
      releaseAssets: [PAPER_PDF, ...RESERVED_BUNDLE_NAMES, JOURNAL_BUNDLE_NAME],
      failingChecksPr: 41,
    });
    expect(gh.labeled).toEqual([
      [7, CONFORMANCE_LABEL],
      [21, CONFORMANCE_LABEL],
      [41, CONFORMANCE_LABEL],
      [31, CONFORMANCE_LABEL],
    ]);
    expect(gh.merged).toEqual([7]); // only the upgrade pull request is merged (the push to main)
    expect(gh.closed).toEqual([21, 41, 31]); // the preview, failing-checks and fork pull requests are closed, not merged
    expect(gh.pushedTags).toEqual([[CERT_DEPOSIT_TAG, 'main-sha']]); // the reserved deposit tag
    expect(gh.deletedReleases).toContain(CERT_DEPOSIT_TAG); // removed before the push and after success
    expect(gh.openedFailingPr).toEqual([[`${CERT_BRANCH_PREFIX}42-fail`, FAILING_EDITION]]);
    expect(out.result).not.toHaveProperty('skipped');
  });

  it('runs the fork preview with the fork token', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG, runId: '42' },
      runDeps(gh, { fork: FORK }),
    );

    expect(out.exitCode).toBe(0);
    expect(out.result).toMatchObject({
      status: 'ok',
      paths: ['push-main', 'preview-same-repo', 'deposit', 'failing-checks', 'preview-fork'],
      forkPr: 31,
      forkPreviewUrl: 'https://cert-x.oaktree-sapling-test.pages.dev',
    });
    expect(gh.sweptForkBranches).toEqual([FORK.repo]);
    expect(gh.openedForkPr).toEqual([[FORK.repo, `${CERT_BRANCH_PREFIX}42`]]);
    expect(gh.approvedRuns).toEqual([2, 4]); // the fork pull request's Build paper and Check paper runs (SUCCESS_CI)
    expect(gh.labeled).toContainEqual([31, CONFORMANCE_LABEL]);
    expect(gh.closed).toContain(31); // the fork pull request is closed on the test repo (main token)
    expect(gh.deletedForkBranches).toEqual([`${CERT_BRANCH_PREFIX}42`]);
  });

  it('fails at the fork preview when it fell back to an artifact link', async () => {
    // Only the fork pull request (#31) falls back; the same-repo preview (#21) passes first.
    const gh = fakeCertGh({
      comments: (pr) => (pr === 31 ? [ARTIFACT_COMMENT] : defaultComments(pr)),
    });
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG, runId: '42' },
      runDeps(gh, { fork: FORK }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'preview-fork' });
    expect(gh.closed).toContain(21); // the same-repo preview passed (closed) before the fork preview
  });

  it('fails at the fork preview when its Build paper fails', async () => {
    const gh = fakeCertGh({
      workflowRuns: (sha) => {
        if (sha === 'fork-head-sha') {
          return [
            {
              id: 5,
              name: 'Build paper',
              status: 'completed',
              conclusion: 'failure',
              url: 'bad-fork-run',
              event: 'pull_request',
            },
            {
              id: 6,
              name: 'Check paper',
              status: 'completed',
              conclusion: 'success',
              url: 'fork-check-run',
              event: 'pull_request',
            },
          ];
        }
        const runs: WorkflowRun[] = [...SUCCESS_CI];
        if (sha === 'main-sha') {
          runs.push({
            id: 3,
            name: 'Deposit version',
            event: 'push',
            url: 'publish-run-url',
            status: 'completed',
            conclusion: 'success',
          });
        }
        return runs;
      },
    });
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG, runId: '42' },
      runDeps(gh, { fork: FORK }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'preview-fork' });
    expect(out.result.failure).toContain('fork Build paper');
  });

  it('exits 4 (not-run) without merging when the test repo already pins the release', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, {
        installEngine: async () => ({ upToDate: true, prNumber: null, prUrl: null }),
      }),
    );
    expect(out.exitCode).toBe(4);
    expect(out.result).toMatchObject({ status: 'not-run', path: 'install' });
    expect(gh.merged).toEqual([]);
  });

  it('fails at install when the upgrade opens no pull request on a release the test repo does not pin', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, {
        installEngine: async () => ({ upToDate: false, prNumber: null, prUrl: null }),
      }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'install' });
    expect(gh.merged).toEqual([]);
  });

  it('fails at install when oak upgrade fails', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, {
        installEngine: async () => {
          throw new Error('oak upgrade: oak needs v0.3.0 or newer');
        },
      }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'install' });
    expect(out.result.failure).toContain('oak upgrade:');
  });

  it('fails when Build paper fails on main', async () => {
    const gh = fakeCertGh({
      workflowRuns: () => [
        {
          id: 9,
          name: 'Build paper',
          status: 'completed',
          conclusion: 'failure',
          url: 'bad-run',
          event: 'push',
        },
      ],
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'push-main' });
    expect(out.result.failure).toContain('Build paper');
  });

  it('fails when Pages does not serve 200, even if CI passed', async () => {
    const gh = fakeCertGh();
    // Only the /fixture-paper-repo/ Pages URL gives 404; the pages.dev preview gives 200.
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, { probe: async (url) => (url === pagesUrl(REPO) ? 404 : 200) }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'push-main' });
    expect(out.result.failure).toContain('404');
  });

  it('fails at the preview when the comment fell back to an artifact link (no pages.dev URL)', async () => {
    const gh = fakeCertGh({
      comments: (pr) => (pr === 21 ? [ARTIFACT_COMMENT] : defaultComments(pr)),
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'preview-same-repo' });
    expect(gh.merged).toEqual([7]); // the push to main happened; the preview is what failed
  });

  it('is inconclusive, not failed, when the preview URL keeps answering 5xx', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, { probe: async (url) => (url.includes('pages.dev') ? 503 : 200) }),
    );
    expect(out.exitCode).toBe(3); // inconclusive, not a failure; 3, not 2 [R111]
    expect(out.result).toMatchObject({ status: 'inconclusive', path: 'preview-same-repo' });
    expect(out.result.reason).toContain('503');
  });

  it('is inconclusive when a run never completes', async () => {
    const gh = fakeCertGh({
      workflowRuns: () => [
        {
          id: 9,
          name: 'Build paper',
          status: 'in_progress',
          conclusion: null,
          url: 'stuck',
          event: 'push',
        },
      ],
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(3);
    expect(out.result).toMatchObject({ status: 'inconclusive', path: 'push-main' });
    expect(out.result.reason).toContain('timed out');
  });

  it("a 403 refusing the request is oak's fault, and fails", async () => {
    // A missing scope or `permissions:` block answers 403, which is oak's fault, not a third
    // party's.
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, {
        installEngine: () => {
          throw new Error(
            'gh api failed (exit 1): gh: Resource not accessible by integration (HTTP 403)',
          );
        },
      }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed' });
  });

  it("a rate limit is still not oak's fault", async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, {
        installEngine: () => {
          throw new Error('gh api failed (exit 1): gh: API rate limit exceeded (HTTP 403)');
        },
      }),
    );
    expect(out.exitCode).toBe(3);
    expect(out.result).toMatchObject({ status: 'inconclusive' });
  });

  it('runs teardown (reset) on both success and failure', async () => {
    const ok = fakeCertGh();
    await cmdConformanceRun({ repo: REPO, tag: TAG, runId: '42' }, runDeps(ok));
    expect(ok.resetSweeps).toBeGreaterThanOrEqual(2); // a reset at the start and the cleanup at the end

    const bad = fakeCertGh({ committedDoi: () => null }); // fails at the deposit
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(bad));
    expect(out.result.status).toBe('failed');
    expect(bad.resetSweeps).toBeGreaterThanOrEqual(2); // cleanup still ran after the failure
  });

  it('fails at the deposit when the test repo has no committed sandbox DOI', async () => {
    const gh = fakeCertGh({ committedDoi: () => null });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(out.result.failure).toContain('sandbox DOI');
    expect(gh.merged).toEqual([7]); // the push to main and the preview passed; the deposit failed
    expect(gh.pushedTags).toEqual([]); // never tagged; the check before it failed
  });

  it('fails at the deposit when the committed DOI is production, not sandbox', async () => {
    const gh = fakeCertGh({ committedDoi: () => '10.5281/zenodo.999999' });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(gh.pushedTags).toEqual([]);
  });

  it('fails at the deposit when the GitHub release is missing a deposit file', async () => {
    const gh = fakeCertGh({
      releaseAssets: () => [PAPER_PDF, ...RESERVED_BUNDLE_NAMES.filter((n) => n !== 'engine.zip')],
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(out.result.failure).toContain('engine.zip');
    expect(gh.pushedTags).toHaveLength(1); // the tag was pushed before the failing asset check
    expect(gh.pushedTags[0]![1]).toBe('main-sha');
  });

  it('expects journal.zip when the test repo names a journal repo of its own', async () => {
    const gh = fakeCertGh({ releaseAssets: () => [PAPER_PDF, ...RESERVED_BUNDLE_NAMES] });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(out.result.failure).toContain(JOURNAL_BUNDLE_NAME);
  });

  it('expects no journal.zip when the test repo is its own journal', async () => {
    const gh = fakeCertGh({
      committedJournalRepo: () => '.',
      releaseAssets: () => [PAPER_PDF, ...RESERVED_BUNDLE_NAMES],
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(0);
  });

  it("fails at the deposit when the release's PDF is not named after the paper's id", async () => {
    const gh = fakeCertGh({
      releaseAssets: () => ['paper.pdf', ...RESERVED_BUNDLE_NAMES, JOURNAL_BUNDLE_NAME],
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(out.result.failure).toContain(PAPER_PDF);
  });

  it('fails on a result that never appeared, rather than blaming a slow third party', async () => {
    // An absent Check Run and a slow one are the same `null`; the runs having finished is what
    // tells them apart.
    const gh = fakeCertGh({ checkRuns: () => [] });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'push-main' });
    expect(String(out.result.failure)).toContain('never appeared');
  });

  it('still reports inconclusive while a run is unfinished', async () => {
    const gh = fakeCertGh({
      checkRuns: () => [],
      workflowRuns: () => SUCCESS_CI.map((r) => ({ ...r, status: 'in_progress' })),
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(3);
    expect(out.result).toMatchObject({ status: 'inconclusive' });
  });

  it('blames GitHub for a GitHub API fault, not oak', async () => {
    const gh = fakeCertGh();
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG },
      runDeps(gh, {
        installEngine: async () => {
          throw new Error('gh api failed (exit 1): gh: Bad gateway (HTTP 502)');
        },
      }),
    );
    expect(out.exitCode).toBe(3);
    expect(out.result).toMatchObject({ status: 'inconclusive' });
  });

  it('fails when the merged paper is not pinned to the version under test', async () => {
    const gh = fakeCertGh({ committedEngineVersion: () => 'v0.0.0-dev.8' });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'push-main' });
    expect(String(out.result.failure)).toContain('v0.0.0-dev.8');
  });

  it('fails at the deposit phase when the publish run concludes failure', async () => {
    const gh = fakeCertGh({
      workflowRuns: (sha) =>
        sha === 'main-sha'
          ? [
              {
                id: 3,
                name: 'Deposit version',
                status: 'completed',
                conclusion: 'failure',
                url: 'bad-publish',
                event: 'push',
              },
            ]
          : SUCCESS_CI,
    });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(out.result.failure).toContain('Deposit version');
    expect(gh.deletedReleases).toEqual([CERT_DEPOSIT_TAG]); // only the cleanup before the push ran
  });

  it('fails at the push to main when no Journal checks commit status is posted', async () => {
    const gh = fakeCertGh({ statuses: () => [] });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'push-main' });
    expect(String(out.result.failure)).toContain('commit status never appeared');
    expect(gh.merged).toEqual([]);
  });

  it('fails at the deposit when oak release deposit posted no commit comment', async () => {
    const gh = fakeCertGh({ commitComments: () => [] });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'deposit' });
    expect(String(out.result.failure)).toContain('commit comment');
  });

  it("fails when the failing-checks pull request's Check Run passes", async () => {
    const gh = fakeCertGh({ checkRuns: () => SUCCESS_CHECK });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'failing-checks' });
    expect(String(out.result.failure)).toContain('concluded success');
  });

  it("fails when the failing-checks pull request's commit status passes", async () => {
    const gh = fakeCertGh({ statuses: () => SUCCESS_STATUS });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'failing-checks' });
    expect(String(out.result.failure)).toContain('status is success, expected failure');
  });

  it("fails when the failing-checks pull request's comment reports no compose failure", async () => {
    const other = checksComment({
      checkRun: toCheckRun([{ id: 'authors-exist', status: CheckStatus.fail, message: 'none' }]),
    });
    const gh = fakeCertGh({ comments: (pr) => (pr === 41 ? [other] : defaultComments(pr)) });
    const out = await cmdConformanceRun({ repo: REPO, tag: TAG }, runDeps(gh));
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'failing-checks' });
    expect(String(out.result.failure)).toContain('no compose failure');
  });

  it('fails at the fork preview when post-checks posts no checks comment on the fork pull request', async () => {
    const gh = fakeCertGh({
      comments: (pr) => (pr === 31 ? [PREVIEW_COMMENT] : defaultComments(pr)),
    });
    const out = await cmdConformanceRun(
      { repo: REPO, tag: TAG, runId: '42' },
      runDeps(gh, { fork: FORK }),
    );
    expect(out.exitCode).toBe(1);
    expect(out.result).toMatchObject({ status: 'failed', path: 'preview-fork' });
    expect(String(out.result.failure)).toContain('fork PR #31 checks comment');
  });
});

describe('reset sweeps what the run creates', () => {
  it('deletes the upgrade branch too, not only cert-*', async () => {
    // The upgrade branch is named after the tag, so leaving it would block a second run of the
    // same tag.
    const branches = ['cert-123', 'oak/upgrade-v0.0.2', 'main'];
    const deleted: string[] = [];
    const out = await cmdConformanceReset(
      { repo: 'o/r' },
      {
        log: () => {},
        gh: {
          listOpenPrs: () => [],
          closePr: () => {},
          listBranches: (_r: string, prefix: string) =>
            branches.filter((b) => b.startsWith(prefix)),
          deleteBranch: (_r: string, b: string) => {
            deleted.push(b);
          },
          listTags: () => [],
          deleteTag: () => {},
          deleteRelease: () => {},
        } as unknown as Parameters<typeof cmdConformanceReset>[1]['gh'],
      },
    );
    expect(deleted).toContain('oak/upgrade-v0.0.2');
    expect(deleted).toContain('cert-123');
    expect(deleted).not.toContain('main');
    expect(out.exitCode).toBe(0);
  });

  it('uses the branch `oak upgrade` actually opens', () => {
    expect(UPGRADE_BRANCH_PREFIX).toBe('oak/upgrade-');
  });
});

describe("conformance's publish step", () => {
  /** Runs the step's script from the real workflow with a stub `gh`: `release view` answers
   *  `isDraft`, `release download` prints `record` (or fails when null), and `api` logs its
   *  arguments, which is the publish call. Returns what the stub was asked to publish. */
  function publish(isDraft: boolean, record: string | null) {
    const wf = parseDocument(
      readFileSync(join(import.meta.dirname, '..', '.github/workflows/conformance.yml'), 'utf8'),
    ).toJS() as { jobs: Record<string, { steps: Array<{ name?: string; run?: string }> }> };
    const script = Object.values(wf.jobs)
      .flatMap((j) => j.steps)
      .find((s) => s.name === 'Publish the release if it passed')?.run;
    expect(script, 'the publish step was renamed or removed').toBeTruthy();
    const dir = mkdtempSync(join(tmpdir(), 'oak-publish-'));
    const log = join(dir, 'api.log');
    writeFileSync(
      join(dir, 'gh'),
      '#!/bin/bash\ncase "$1 $2" in\n' +
        '  "release view") echo "{\\"isDraft\\":$GH_DRAFT,\\"databaseId\\":7}" ;;\n' +
        '  "release download") [ -n "$GH_RECORD" ] || exit 1; printf "%s" "$GH_RECORD" ;;\n' +
        '  api*) echo "$*" >> "$GH_LOG" ;;\n' +
        'esac\n',
    );
    chmodSync(join(dir, 'gh'), 0o755);
    const r = spawnSync('bash', ['-c', script!], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        GH_DRAFT: String(isDraft),
        GH_RECORD: record ?? '',
        GH_LOG: log,
        TAG: 'v1.2.0',
        GITHUB_REPOSITORY: 'o/engine',
      },
    });
    expect(r.status, r.stderr).toBe(0);
    return existsSync(log) ? readFileSync(log, 'utf8') : '';
  }

  it('publishes a draft whose attached result is ok, without making an older version latest', () => {
    const call = publish(true, '{"status":"ok"}');
    expect(call).toContain('-X PATCH repos/o/engine/releases/7');
    expect(call).toContain('draft=false');
    expect(call).toContain('make_latest=legacy');
  });

  it('keeps a draft whose result is not ok, or missing', () => {
    expect(publish(true, '{"status":"failed"}')).toBe('');
    expect(publish(true, null)).toBe('');
  });

  it('leaves a published release alone', () => {
    expect(publish(false, '{"status":"ok"}')).toBe('');
  });
});

/** The cut script and the conformance workflow have no other test [R111]. */
describe('the conformance workflow cannot pass without a result', () => {
  const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');

  it("does not use the CLI's usage exit code for a result", () => {
    // `run` with a missing --repo exits 2, the code for any UserError [R111].
    const wf = read('.github/workflows/conformance.yml');
    expect(wf).not.toContain('[ "$CODE" = "1" ] && exit 1 || exit 0');
    expect(wf, 'a missing record must redden the run').toContain('if [ ! -f conformance.json ]');
    expect(wf, 'only a real inconclusive verdict may stay green').toMatch(/^\s*3\)/m);
  });

  it('unstages the release files however the release script exits', () => {
    // Left staged, they would go into the next local commit.
    const cut = read('scripts/cut-engine-release.sh');
    const trap = cut.indexOf('trap ');
    const add = cut.indexOf('git add -f dist/cli.cjs');
    expect(trap, 'no trap; an interrupted cut leaves them staged').toBeGreaterThan(-1);
    expect(trap).toBeLessThan(add);
  });

  it('commits the bundled licenses with the bundle', () => {
    // The bundle's dependencies' licenses require their texts to travel with it.
    const cut = read('scripts/cut-engine-release.sh');
    expect(cut).toContain('git add -f dist/cli.cjs dist/THIRD-PARTY-LICENSES.txt');
  });

  it('commits the diff viewer, which deploy-preview copies from the checkout', () => {
    // The folder holds the viewer's own THIRD-PARTY-LICENSES.txt.
    const cut = read('scripts/cut-engine-release.sh');
    expect(cut).toMatch(/^git add -f .* dist\/diff-viewer /m);
  });

  it('does not leave a pushed tag without its release', () => {
    // A runnable engine is a release ([R57]); a bare tag also burns the version.
    const cut = read('scripts/cut-engine-release.sh');
    expect(cut).toMatch(/if ! gh release create/);
    expect(cut, 'the tag must be removed when the release does not follow').toContain(
      'git push origin --delete',
    );
  });

  it('cuts a draft and starts conformance on it', () => {
    // A published release refuses new files once immutable, so the result goes on a draft.
    const cut = read('scripts/cut-engine-release.sh');
    expect(cut).toMatch(/gh release create "\$version" .*--draft --verify-tag/);
    expect(cut).toContain('gh workflow run conformance.yml');
    const wf = read('.github/workflows/conformance.yml');
    expect(wf, 'the cut starts it; a run started otherwise cannot name its tag').not.toContain(
      'workflow_run',
    );
  });

  it('publishes to npm only a published release that passed, with the build committed at it', () => {
    const wf = read('.github/workflows/npm-publish.yml');
    expect(wf).toContain('--json isDraft');
    expect(wf).toContain('conformance.json');
    expect(wf).toContain('npm publish --tag latest --ignore-scripts');
    expect(wf, 'a rebuild would publish other bytes than the release').not.toMatch(/npm ci/);
  });

  it('checks the typst archive against typst.sha256 before unpacking it', () => {
    const lines = read('scripts/fetch-typst.sh')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'));
    const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
    expect(at('sha256sum -c')).toBeGreaterThan(-1);
    expect(at('sha256sum -c')).toBeLessThan(at('tar -xJf'));
    expect(read('typst.sha256').trim()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('typechecks before cutting', () => {
    // esbuild strips types, so `npm test` does not typecheck. Comments are removed first, so a
    // commented-out line does not count.
    const code = read('scripts/cut-engine-release.sh')
      .split('\n')
      .filter((l) => !l.trim().startsWith('#'))
      .join('\n');
    expect(code).toContain('npm run typecheck');
  });

  it('fails the fixture build when no PDF is produced', () => {
    // A build that passes without a PDF fails.
    const f = read('scripts/build-fixture.mjs');
    expect(f).toMatch(/if \(!pdf\)[\s\S]*process\.exit\(1\)/);
  });
});

describe('RELEASING.md matches the scripts it describes', () => {
  const read = (p: string) => readFileSync(join(import.meta.dirname, '..', p), 'utf8');

  it('prunes by tag, not by the listing’s first column', () => {
    // `gh release list`'s first column is the title, which only matches the tag while
    // releases are titled after their tags.
    const doc = read('RELEASING.md');
    expect(doc).toContain('--json tagName,isPrerelease');
    expect(doc).not.toContain('{print $1}');
  });

  it('fetches the pinned typst before the tests that use it', () => {
    // Comments are removed first, since they quote both commands.
    for (const [file, fetch] of [
      ['scripts/cut-engine-release.sh', 'scripts/fetch-typst.sh'],
      ['.github/workflows/test.yml', 'npm run fetch:typst'],
    ]) {
      const lines = read(file)
        .split('\n')
        .filter((l) => !l.trim().startsWith('#'));
      const at = (needle: string) => lines.findIndex((l) => l.includes(needle));
      expect(at(fetch), file).toBeGreaterThan(-1);
      expect(at(fetch), file).toBeLessThan(at('npm test'));
    }
  });
});
