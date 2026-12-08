#!/usr/bin/env node
/**
 * The `oak` entry point, bundled to dist/cli.cjs at each release; CI calls it through ci/run.sh.
 * The myst side is imported only by the verbs that build, so other verbs start fast.
 */
import { dirname, join, resolve } from 'node:path';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
  mkdtempSync,
  watchFile,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import type { ComposeInput } from './compose.js';
import type { MaterializeInput, StartOpts } from './materialize.js';
import type { JournalStamp } from './schema.js';
import type { ZenodoApi } from './zenodo.js';
import type { ReleaseOutcome, SubcommandRun } from './release.js';
import type { HandoffContext, HandoffDeps, HandoffVerb, PaperVerb } from './pinned.js';
import { diffViewerDir } from './assets.js';
import * as msg from './messages.js';
import { annotate, inCI, UserError } from './messages.js';
import { readDoc } from './yaml-io.js';
import { nearest, parse, peek, type Args } from './args.js';

// oak only runs as the CJS bundle (ci/run.sh and local runs both call dist/cli.cjs), so
// `__dirname` is the bundle's directory; @types/node declares it for tsc.
declare const __dirname: string;

type Verb =
  | 'build'
  | 'start'
  | 'validate'
  | 'post-checks'
  | 'deploy-preview'
  | 'release'
  | 'clean'
  | 'bootstrap'
  | 'upgrade'
  | 'conformance';

/** oak's root, the directory containing paper-base.yml: the parent of `__dirname`, else
 *  `__dirname` itself. Found by probing. */
function engineRoot(): string {
  for (const up of ['..', '.']) {
    const cand = resolve(__dirname, up);
    if (existsSync(join(cand, 'paper-base.yml'))) return cand;
  }
  return resolve(__dirname, '..');
}

/**
 * Asset overrides from the flags. `--typst-template` beats every other template; the
 * checkout's own `templates/typst` is the default, which a journal's or author's template
 * outranks [R76]. `--no-site-template` uses myst's default theme.
 *
 * Shared by `oak build` and `oak validate` so both write the same `myst.oak.yml` [R82], which
 * `readStampedTemplate` (zenodo.ts) reads as what was rendered.
 */
function assetOverridesFrom(a: {
  'typst-template'?: string;
  'no-site-template'?: boolean;
}): ComposeInput['assetOverrides'] {
  const typstTemplate = a['typst-template'];
  return {
    ...(typstTemplate ? { typstTemplate: resolve(typstTemplate) } : {}),
    ...(a['no-site-template'] ? { siteTemplate: null as string | null } : {}),
  };
}

/** The journal repo a verb composes from, and how the derived config records it. */
type ResolvedJournal = { root: string | null; stamp: JournalStamp | undefined };

/**
 * The journal repo whose settings a command reads, the first of:
 *
 * - none, with `--no-journal`;
 * - the folder `--journal` names;
 * - a cached clone of the `journal_repo` that pins.yml names;
 * - this repo, when `journal_repo` is `.` or unset and a `journal.yml` is beside the paper.
 *
 * pins.yml comes before that `journal.yml` because only an editor can change pins.yml. Every
 * command that reads journal settings calls this, in CI too, where `ci/run.sh` passes no
 * `--journal`.
 *
 * Returns a root, with the {@link JournalStamp} the derived config records for it, or an error
 * string, and never exits, so `oak validate` can report the error.
 */
async function resolveJournalRoot(
  a: { journal?: string; 'no-journal'?: boolean },
  paperRoot: string,
  verb: msg.JournalVerb,
): Promise<ResolvedJournal | { error: string }> {
  if (a['no-journal']) return { root: null, stamp: undefined };
  const explicit = a.journal;
  // Refused, since the error below would ask for the flag that was just passed.
  if (explicit === '') throw new UserError(msg.flagNeedsValue('journal'));
  const { cachedJournal, journalStamp } = await import('./gh.js');
  const found = (root: string) => ({ root, stamp: journalStamp(root, paperRoot) });
  if (explicit) {
    const root = resolve(explicit);
    if (!existsSync(join(root, 'journal.yml')))
      return { error: msg.build.journalNotFound(verb, explicit) };
    return found(root);
  }
  let journalRepo: string | undefined;
  try {
    journalRepo = (await import('./pinned.js')).readPinsValue(paperRoot, 'journal_repo').value;
  } catch (err) {
    // A pins.yml with a YAML error (`readDoc`) is returned, so `oak validate` reports it and
    // deploy-preview falls back to the artifact link.
    if (!(err instanceof UserError)) throw err;
    return { error: err.message };
  }
  if (!journalRepo || journalRepo === '.') {
    if (existsSync(join(paperRoot, 'journal.yml'))) return found(paperRoot);
    return { error: msg.build.noJournal(verb, paperRoot) };
  }
  try {
    const cache = cachedJournal(journalRepo, paperRoot);
    const line = msg.build.journalCache(verb, journalRepo, cache);
    // The release subcommands name the journal clone only with --verbose, or when it is stale.
    const quiet = verb.startsWith('release') && cache.state !== 'stale' && !process.env.OAK_VERBOSE;
    if (!quiet) {
      process.stderr.write((cache.state === 'stale' ? annotate('warning', line) : line) + '\n');
    }
    return found(cache.root);
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    return { error: msg.build.journalCloneFailed(verb, journalRepo, why) };
  }
}

/**
 * Whether this directory is a journal repo. Decided by the edition key: a journal's
 * `myst.yml` is its website and has no `project.options.oaktree-sapling`, while a repo
 * that is both journal and paper has one. A `--no-site` journal has no myst.yml at all. An
 * unparseable myst.yml returns false and fails later with its own error.
 */
function isJournalRepo(root: string): boolean {
  if (!existsSync(join(root, 'journal.yml'))) return false;
  const mystPath = join(root, 'myst.yml');
  if (!existsSync(mystPath)) return true;
  try {
    const v = readDoc(mystPath).getIn(['project', 'options', 'oaktree-sapling', 'edition']);
    return !(typeof v === 'string' && v);
  } catch {
    return false;
  }
}

/** Everything `materializeDerived` needs but the myst side, shared by build and start so a
 *  preview composes from the same inputs as the build. */
function materializeInputFrom(
  a: { 'base-url'?: string } & Parameters<typeof assetOverridesFrom>[0],
  paperRoot: string,
  journal: ResolvedJournal,
): Omit<MaterializeInput, 'edge'> {
  return {
    paperRoot,
    engineRoot: engineRoot(),
    journalRoot: journal.root,
    journalStamp: journal.stamp,
    baseUrl: a['base-url'] ?? '',
    assetOverrides: assetOverridesFrom(a),
  };
}

/** Runs the two-pass build for a paper. Returns the paper root, whose `_build/exports` then
 *  contains the PDF that a deposit archives. */
async function buildPaper(a: Args<'build'>): Promise<{ paperRoot: string; resolvedId?: string }> {
  const paperRoot = resolve(a.paper ?? '.');
  const site = { ...portsFrom(a), ...(a['keep-host'] ? { keepHost: true } : {}) };
  if (isJournalRepo(paperRoot)) {
    process.stderr.write(annotate('error', msg.build.inJournalRepo(paperRoot)) + '\n');
    process.exit(2);
  }
  const resolved = await resolveJournalRoot(a, paperRoot, 'build');
  if ('error' in resolved) {
    process.stderr.write(resolved.error + '\n');
    process.exit(2);
  }

  const { runBuild } = await import('./build.js');
  const { createMystEdge } = await import('./myst.js');
  const res = await runBuild({
    ...materializeInputFrom(a, paperRoot, resolved),
    buildOpts: a['exports-only']
      ? { exportsOnly: true }
      : a['no-exports']
        ? { all: false, html: true, ...site }
        : { all: true, html: true, ...site },
    edge: createMystEdge(),
  });
  for (const w of res.warnings) process.stderr.write(annotate('warning', w) + '\n');
  return { paperRoot, resolvedId: res.resolvedProject.id };
}

/** `oak build`: builds a paper ({@link buildPaper}), then {@link finishSite}. Documented at
 *  DOCS.build. */
async function cmdBuild(argv: string[]): Promise<number> {
  const a = parse('build', argv).values;
  const paperRoot = resolve(a.paper ?? '.');
  const { ENGINE_ID_SENTINEL } = await import('./schema.js');
  const artifact = await import('./artifact.js');
  const placeholder = readProjectIdQuietly(paperRoot) === ENGINE_ID_SENTINEL;
  if (placeholder && inCI()) process.stderr.write(annotate('notice', msg.build.placeholder) + '\n');
  // myst's HTML build ends the process with exit(0), so the site is finished on exit.
  process.once('exit', (code) => {
    if (code === 0) finishSite(paperRoot, placeholder, artifact);
  });
  const { resolvedId } = await buildPaper(a);
  process.stderr.write(msg.build.done(resolvedId ?? '?') + '\n');
  return 0;
}

/**
 * The build's last steps, run synchronously from the exit handler: drops symlinks from the site
 * (upload-artifact follows them and would publish a runner file); on a `pull_request` run, writes
 * the pull request number and the paper folder for Stage 2 (artifact.ts); and records the
 * result.
 */
function finishSite(
  paperRoot: string,
  placeholder: boolean,
  artifact: typeof import('./artifact.js'),
): void {
  try {
    const html = join(paperRoot, '_build', 'html');
    if (existsSync(html)) {
      dropSymlinks(html);
      artifact.writeStage1Files(html, artifact.SITE_FILES, paperRoot, process.cwd(), process.env);
    }
    recordResult({ status: 'ok', placeholder });
  } catch (e) {
    process.stderr.write(annotate('error', msg.build.finishFailed(String(e))) + '\n');
    process.exitCode = 1;
  }
}

/** Deletes every symlink under `dir`, without following any. */
function dropSymlinks(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) rmSync(p);
    else if (st.isDirectory()) dropSymlinks(p);
  }
}

/** `project.id` from the author's myst.yml, or null. Never throws: the build reports a broken
 *  myst.yml itself. */
function readProjectIdQuietly(paperRoot: string): string | null {
  try {
    const v = readDoc(join(paperRoot, 'myst.yml')).getIn(['project', 'id']);
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/** The app and content server ports. Unset, myst picks free ones, which builds started
 *  together can race for. */
function portsFrom(a: { port?: string; 'server-port'?: string }): {
  port?: number;
  serverPort?: number;
} {
  const num = (name: 'port' | 'server-port') => {
    const raw = a[name];
    if (raw === undefined) return undefined;
    const n = Number(raw);
    if (raw.trim() === '' || !Number.isInteger(n) || n < 0)
      throw new UserError(msg.flagNeedsPort(name, raw));
    return n;
  };
  const port = num('port');
  const serverPort = num('server-port');
  return {
    ...(port !== undefined ? { port } : {}),
    ...(serverPort !== undefined ? { serverPort } : {}),
  };
}

/** The `myst start` flags that `oak start` passes through, under myst's names. */
function startOptsFrom(a: Args<'start'>): StartOpts {
  const template = a.template;
  const baseurl = a['base-url'];
  return {
    ...portsFrom(a),
    ...(a.headless ? { headless: true } : {}),
    ...(a['keep-host'] ? { keepHost: true } : {}),
    ...(template ? { template } : {}),
    ...(baseurl ? { baseurl } : {}),
  };
}

/**
 * `oak start`: composes, then runs myst's dev server, the one `myst start` runs. Never returns:
 * `startServer` resolves once the server is up, and returning from `main()` would exit under
 * it. Ctrl-C ends it. Documented at DOCS.start.
 */
async function cmdStart(argv: string[]): Promise<number> {
  const a = parse('start', argv).values;
  const paperRoot = resolve(a.paper ?? '.');
  const startOpts = startOptsFrom(a);
  const journalSite = isJournalRepo(paperRoot);
  const { createMystEdge } = await import('./myst.js');
  const edge = createMystEdge();

  // A journal repo's myst.yml is its website, a plain myst project: `oak build` refuses it
  // ({@link isJournalRepo}), but here myst serves it as it is, as the site workflow builds it.
  if (journalSite) {
    if (
      existsSync(join(paperRoot, 'package.json')) &&
      !existsSync(join(paperRoot, 'node_modules'))
    ) {
      process.stderr.write(annotate('error', msg.start.siteNotInstalled(paperRoot)) + '\n');
      return 2;
    }
    process.stderr.write(msg.start.journalSite(paperRoot) + '\n');
    await edge.start(paperRoot, startOpts);
    return await never();
  }

  const resolved = await resolveJournalRoot(a, paperRoot, 'start');
  if ('error' in resolved) {
    process.stderr.write(resolved.error + '\n');
    return 2;
  }
  const { TYPST_OUTPUT } = await import('./compose.js');
  const pdfPath = join(paperRoot, TYPST_OUTPUT);
  // myst start builds no PDF, so the download is offered only once `oak build` has made one.
  const inputNow = () => ({
    ...materializeInputFrom(a, paperRoot, resolved),
    pdfDownload: existsSync(pdfPath),
    edge,
  });

  const { runStart } = await import('./build.js');
  const { materializeDerived } = await import('./materialize.js');
  process.stderr.write(msg.start.composed(paperRoot, resolved.root, existsSync(pdfPath)) + '\n');
  const first = await runStart({ ...inputNow(), startOpts });
  for (const w of first.warnings) process.stderr.write(annotate('warning', w) + '\n');

  // myst watches the derived config, so an edit to the author's `myst.yml`, or a PDF appearing,
  // would show nothing until the next `oak start`. Recomposing rewrites `myst.oak.yml`, and
  // myst's own watcher reloads it.
  const recompose = (done: string) =>
    materializeDerived(inputNow()).then(
      () => process.stderr.write(done + '\n'),
      // A half-edited config is normal while typing: say what is stale and keep serving.
      (e) =>
        process.stderr.write(msg.start.recomposeFailed(String((e as Error)?.message ?? e)) + '\n'),
    );
  watchFile(join(paperRoot, 'myst.yml'), { interval: 500 }, (curr, prev) => {
    if (curr.mtimeMs !== prev.mtimeMs) void recompose(msg.start.recomposed);
  });
  // A missing file stats as mtime 0, so this fires when the PDF appears or is deleted.
  watchFile(pdfPath, { interval: 1000 }, (curr, prev) => {
    if ((curr.mtimeMs === 0) !== (prev.mtimeMs === 0)) {
      void recompose(curr.mtimeMs === 0 ? msg.start.pdfGone : msg.start.pdfAdded);
    }
  });
  return await never();
}

/** Keeps the process alive for the running server: never resolves, so `main()` never exits. */
function never(): Promise<number> {
  return new Promise<number>(() => {});
}

/** myst.yml path from --myst, or <--paper|.>/myst.yml. */
function mystPathOf(a: { myst?: string; paper?: string }): string {
  return resolve(a.myst ?? join(a.paper ?? '.', 'myst.yml'));
}

/** Keys the human summary leaves out: narrated already (`runbook`, printed line by line with
 *  `→`), or a markdown document for the pull request (`checkRun`). */
const SUMMARY_SKIP = new Set(['runbook', 'checkRun']);

/** A result object for a human, one `key: value` line per field: string arrays as bullets,
 *  nested objects as `k=v`, empty values left out. */
function summarize(result: Record<string, unknown>): string[] {
  // A refusal prints its message, which names the verb and the fix.
  if (result.status === 'error') {
    const text = result.error ?? result.message;
    if (typeof text === 'string') return [text];
  }
  // An abort was explained at the prompt.
  if (result.status === 'aborted') return [];
  const lines: string[] = [];
  for (const [key, value] of Object.entries(result)) {
    if (SUMMARY_SKIP.has(key) || value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      if (!value.length) continue;
      if (value.every((v) => typeof v === 'string')) {
        lines.push(`${key}:`);
        for (const v of value) lines.push(`  - ${v}`);
      } else lines.push(`${key}: ${value.length}`);
    } else if (typeof value === 'object') {
      const inner = Object.entries(value as Record<string, unknown>)
        .map(([k, v]) => `${k}=${v}`)
        .join(', ');
      if (inner) lines.push(`${key}: ${inner}`);
    } else lines.push(`${key}: ${value}`);
  }
  return lines;
}

/**
 * The human output for verbs that narrate each step as it happens (`bootstrap`, `upgrade`): the
 * result recaps lines already on screen, so it ends with one line naming what to open.
 */
function narrated(result: Record<string, unknown>): string[] {
  const special = summarize(result);
  if (result.status !== 'ok') return special;
  const what = result.repo ?? result.target ?? '';
  const links = [result.pr, result.site_url].filter(
    (v): v is string => typeof v === 'string' && !!v,
  );
  return [`done: ${what}${links.length ? `; ${links.join('  ')}` : ''}`];
}

/**
 * Writes the result to `OAK_RESULT_FILE`, which ci/run.sh sets and copies into the engine
 * action's `result` output. One line of JSON, since `$GITHUB_OUTPUT` is line-oriented.
 */
function recordResult(result: Record<string, unknown>): void {
  const f = process.env.OAK_RESULT_FILE;
  if (f) writeFileSync(f, JSON.stringify(result));
}

/**
 * Prints a verb's result, and records it ({@link recordResult}). The JSON is opt-in (`--json`):
 * it repeats the prose the verb already printed. Prose goes to stderr, so stdout is only JSON.
 */
function emit(
  a: { json?: boolean },
  result: Record<string, unknown>,
  human?: (r: Record<string, unknown>) => string[],
): void {
  recordResult(result);
  if (a.json) {
    process.stdout.write(JSON.stringify(result, null, 2) + '\n');
    return;
  }
  for (const line of (human ?? summarize)(result)) process.stderr.write(line + '\n');
}

/** The subcommands of `oak release`, which the paper's workflows run and the pinned oak runs. */
const RELEASE_SUBCOMMANDS = ['reserve-doi', 'deposit', 'status'] as const;

/** Whether `oak release <argv>` runs one of {@link RELEASE_SUBCOMMANDS}. */
function isReleaseSubcommand(argv: string[]): boolean {
  const first = peek(argv).firstWord;
  return first !== null && (RELEASE_SUBCOMMANDS as readonly string[]).includes(first.value);
}

/**
 * `oak release`: {@link cmdReleaseVersion} with a version or no word, else the subcommand its first
 * word names, with that word left out of its arguments. Documented at DOCS.release.
 */
async function cmdRelease(argv: string[]): Promise<number> {
  const first = peek(argv).firstWord;
  const rest = first ? argv.filter((_, i) => i !== first.index) : argv;
  if (first?.value === 'reserve-doi') return cmdReleaseReserveDoi(rest);
  if (first?.value === 'deposit') return cmdReleaseDeposit(rest);
  if (first?.value === 'status') return cmdReleaseStatus(rest);
  return cmdReleaseVersion(argv);
}

/** The Zenodo token for the sandbox or production: `--token`, else the environment's. A
 *  sandbox run never uses the production one. */
function zenodoToken(a: { token?: string }, sandbox: boolean): string | undefined {
  return a.token ?? (sandbox ? process.env.ZENODO_TOKEN_SANDBOX : process.env.ZENODO_TOKEN);
}

/** Whether the committed DOI is a sandbox one, or the refusal for `oak <verb>`. The DOI picks
 *  the environment, so a tag cannot reach the wrong one. */
async function sandboxFromDoi(
  mystPath: string,
  verb: string,
): Promise<{ sandbox: boolean } | { error: string }> {
  const doi = readDoc(mystPath).getIn(['project', 'doi']);
  if (typeof doi !== 'string' || !doi) return { error: msg.workflow.noDoi(verb) };
  const parsed = (await import('./schema.js')).parseZenodoDoi(doi);
  if (!parsed) return { error: msg.workflow.doiNotZenodo(verb, doi) };
  return { sandbox: parsed.sandbox };
}

/** The Zenodo API and the journal root for `oak release reserve-doi` and `status`, or the exit
 *  code after printing why not. */
async function zenodoSetup(
  a: Args<'release status' | 'release reserve-doi'>,
  verb: 'release reserve-doi' | 'release status',
): Promise<{ api: ZenodoApi; mystPath: string; journalRoot: string | null } | number> {
  const z = await import('./zenodo.js');
  const mystPath = mystPathOf(a);
  const sandbox = a.sandbox === true;
  const token = zenodoToken(a, sandbox);
  if (!token) {
    const why =
      process.env.GITHUB_ACTIONS && verb === 'release reserve-doi'
        ? msg.workflow.depositNoTokenInCi(process.env.GITHUB_REPOSITORY, sandbox)
        : msg.workflow.noZenodoToken(verb, sandbox);
    process.stderr.write(why + '\n');
    return 2;
  }
  const journal = await resolveJournalRoot(a, dirname(mystPath), verb);
  if ('error' in journal) {
    process.stderr.write(journal.error + '\n');
    return 2;
  }
  const api = new z.ZenodoApi(z.createFetchTransport(), sandbox, token);
  return { api, mystPath, journalRoot: journal.root };
}

/** `oak release reserve-doi`: reserves the DOI and opens the DOI pull request. Documented at
 *  DOCS.releaseReserveDoi. */
async function cmdReleaseReserveDoi(argv: string[]): Promise<number> {
  const a = parse('release reserve-doi', argv).values;
  const setup = await zenodoSetup(a, 'release reserve-doi');
  if (typeof setup === 'number') return setup;
  const { api, mystPath, journalRoot } = setup;
  const z = await import('./zenodo.js');
  const gh = await import('./gh.js');
  const repo = gh.currentRepo(a.repo, dirname(mystPath));
  if (!repo) {
    process.stderr.write(msg.workflow.depositNoRepo + '\n');
    return 2;
  }
  const siteUrl = a['site-url'] ?? process.env.SITE_URL;
  const out = await z.cmdPrepare({ mystPath, repo, siteUrl, api, journalRoot });
  // Open the DOI pull request for the myst.yml write. Without a gh login the write is
  // left for the editor to commit.
  if (out.exitCode === 0 && !gh.ghLoggedIn()) {
    process.stderr.write(
      annotate('warning', msg.workflow.depositDoiPrNoGh(String(out.result.concept_doi))) + '\n',
    );
  } else if (out.exitCode === 0) {
    try {
      const { url, sha } = gh.openDoiPr(resolve(mystPath, '..'), {
        conceptDoi: String(out.result.concept_doi),
      });
      process.stderr.write(msg.workflow.depositDoiPrOpened(url) + '\n');
      if (process.env.GITHUB_ACTIONS) {
        try {
          gh.markDoiPrChecksSkipped(repo, sha);
        } catch (e) {
          const why = (e as Error).message;
          process.stderr.write(
            annotate('warning', msg.workflow.depositDoiPrStatusFailed(why)) + '\n',
          );
        }
      }
    } catch (e) {
      process.stderr.write(
        annotate('warning', msg.workflow.depositDoiPrFailed((e as Error).message)) + '\n',
      );
    }
  }
  emit(a, out.result);
  return out.exitCode;
}

/** `oak release status --repo <owner/name>`: `oak release status` in a clone of the repo in a
 *  temporary folder, removed after. */
async function releaseStatusOfRepo(repo: string, argv: string[]): Promise<number> {
  // The one word is `status`, which `main` found.
  const a = parse('release status', argv, 1).values;
  if (a.paper !== undefined || a.myst !== undefined) {
    throw new UserError(msg.workflow.releaseStatusRepoAndPaper);
  }
  const gh = await import('./gh.js');
  const name = gh.currentRepo(repo)!;
  // The refusals `oak release status` would make after the clone, made before it.
  const sandbox = a.sandbox === true;
  if (!zenodoToken(a, sandbox)) {
    throw new UserError(msg.workflow.noZenodoToken('release status', sandbox));
  }
  if (!gh.ghLoggedIn()) throw new UserError(msg.workflow.releaseStatusNeedsGh);
  let dir: string;
  try {
    dir = gh.realReleaseSource.clone(name, 'status');
  } catch (e) {
    throw new UserError(msg.workflow.releaseGitHubFailed(msg.firstLine(e)));
  }
  const rest = argv.filter(
    (x, i) => x !== '--repo' && argv[i - 1] !== '--repo' && !x.startsWith('--repo='),
  );
  const remove = () => rmSync(dir, { recursive: true, force: true });
  // Ctrl-C removes the clone, then ends oak as it would with no listener.
  const onInterrupt = () => {
    remove();
    process.kill(process.pid, 'SIGINT');
  };
  process.once('SIGINT', onInterrupt);
  try {
    return await main(['release', ...rest, '--paper', dir]);
  } finally {
    process.off('SIGINT', onInterrupt);
    remove();
  }
}

/** `oak release status`: the deposit's state on Zenodo. Documented at DOCS.releaseStatus. */
async function cmdReleaseStatus(argv: string[]): Promise<number> {
  const a = parse('release status', argv).values;
  const setup = await zenodoSetup(a, 'release status');
  if (typeof setup === 'number') return setup;
  const z = await import('./zenodo.js');
  const siteUrl = a['site-url'] ?? process.env.SITE_URL;
  const out = await z.cmdStatus({ ...setup, siteUrl });
  emit(a, out.result, msg.workflow.releaseStatusLines);
  return out.exitCode;
}

function findExportedPdf(paperRoot: string): string | null {
  const dir = join(paperRoot, '_build', 'exports');
  if (!existsSync(dir)) return null;
  const hit = readdirSync(dir, { recursive: true }).find((f) => String(f).endsWith('.pdf'));
  return hit ? join(dir, String(hit)) : null;
}

/** The version of the `typst` on PATH, or null when none runs. The pinned oak puts its
 *  release's typst first on PATH, for this run as for the editor's `oak build`. */
async function typstOnPath(): Promise<string | null> {
  const { parseTypstVersion } = await import('./release.js');
  try {
    return parseTypstVersion(execFileSync('typst', ['--version'], { encoding: 'utf8' }));
  } catch {
    return null;
  }
}

/** `linux-x86_64` and the like, as the deposit provenance names a platform. */
function platformName(): string {
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
  return `${process.platform}-${arch}`;
}

/**
 * `oak release deposit --tag vX`: deposits the tag's build, attaches the bundle to the tag's
 * release, and comments on the commit. Documented at DOCS.releaseDeposit.
 */
async function cmdReleaseDeposit(argv: string[]): Promise<number> {
  const a = parse('release deposit', argv).values;
  const useLocalBuild = a['use-local-build'];
  const inActions = Boolean(process.env.GITHUB_ACTIONS);
  if (useLocalBuild && a.repo !== undefined) {
    process.stderr.write(msg.workflow.releaseLocalBuildWithRepo + '\n');
    return 2;
  }
  const tag = a.tag;
  if (!tag) {
    process.stderr.write(msg.workflow.releaseNoTag + '\n');
    return 2;
  }
  // The tag reaches git as a ref.
  const { PAPER_VERSION_TAG } = await import('./schema.js');
  if (!PAPER_VERSION_TAG.test(tag)) {
    process.stderr.write(msg.workflow.releaseBadTag(tag) + '\n');
    return 2;
  }
  const z = await import('./zenodo.js');
  const gh = await import('./gh.js');
  const release = await import('./release.js');

  const paperRoot = resolve(a.paper ?? '.');
  const mystPath = mystPathOf(a);
  const env = await sandboxFromDoi(mystPath, 'release deposit');
  if ('error' in env) {
    process.stderr.write(env.error + '\n');
    return 2;
  }
  const { sandbox } = env;
  const token = zenodoToken(a, sandbox);
  // The CI token is optional: a journal without one deposits from the terminal, so its run ends
  // with a notice saying how.
  if (!token && inActions) {
    process.stderr.write(
      annotate(
        'notice',
        msg.workflow.releaseNoTokenInCi(process.env.GITHUB_REPOSITORY, tag, sandbox),
      ) + '\n',
    );
    emit(a, { status: 'ok', deposit: 'skipped', reason: msg.workflow.releaseNoTokenReason });
    return 0;
  }
  if (!token) {
    process.stderr.write(msg.workflow.noZenodoToken('release deposit', sandbox) + '\n');
    return 2;
  }
  // The deposit archives this journal and reads its `zenodo:`.
  const journal = await resolveJournalRoot(a, paperRoot, 'release deposit');
  if ('error' in journal) {
    process.stderr.write(journal.error + '\n');
    return 2;
  }
  // `source.zip` and the provenance are HEAD's, and the metadata the working tree's myst.yml.
  const sha = inActions ? null : release.assertAtTag(paperRoot, tag, gh.realCiBuildSource);

  // In Actions, `_build` contains the build job's artifact.
  let builtAt: string | null | undefined;
  let builtHere: { platform: string; typstVersion: string | null } | undefined;
  if (!inActions && useLocalBuild) {
    // Locally with --use-local-build: the editor's own `oak build`, run apart from the token.
    process.stderr.write(annotate('warning', msg.workflow.releaseNoBuild) + '\n');
    builtHere = { platform: platformName(), typstVersion: await typstOnPath() };
  } else if (!inActions) {
    // Locally: the build of the tag's Deposit version run, checked against the clone.
    const ci = release.fetchCiBuild(paperRoot, tag, sha!, gh.realCiBuildSource);
    builtAt = ci.builtAt;
    process.stderr.write(msg.workflow.releaseFetched(ci.run.url) + '\n');
  }

  const pdf = findExportedPdf(paperRoot);
  if (!pdf) {
    process.stderr.write(msg.workflow.releaseNoPdf + '\n');
    return 2;
  }
  if (!inActions && useLocalBuild) {
    release.assertBuiltAfter(paperRoot, pdf, gh.realCiBuildSource.commitTime(paperRoot, sha!), tag);
  }

  const api = new z.ZenodoApi(z.createFetchTransport(), sandbox, token);
  const bundleOut = resolve(a['bundle-out'] ?? join('_build', 'bundle'));
  const publish = a['publish-without-review'] === true;
  const out = await z.cmdUpload({
    mystPath,
    pdf,
    tag,
    siteUrl: a['site-url'] ?? process.env.SITE_URL,
    bundleOut,
    api,
    git: gh.realGitContext,
    journalRoot: journal.root,
    engineRoot: engineRoot(),
    publish,
    ...builtHere,
    ...(builtAt !== undefined ? { builtAt } : {}),
  });
  // On success the lines below say what happened; the fields are in --json.
  emit(a, out.result, (r) => (r.status === 'ok' ? [] : summarize(r)));
  if (out.exitCode !== 0) {
    // In CI nobody watches the run, so the editors get an issue.
    if (inActions && gh.ghLoggedIn()) {
      try {
        gh.openFailureIssue(
          paperRoot,
          msg.workflow.releaseFailureIssue(tag),
          String(out.result.message ?? 'unknown error'),
        );
      } catch (e) {
        process.stderr.write(
          annotate('warning', msg.workflow.releaseFailureIssueFailed((e as Error).message)) + '\n',
        );
      }
    }
    return out.exitCode;
  }

  // Published by an earlier run, so no bundle was made here; the files are on the record.
  const already = out.result.already_published === true;
  const published = already || out.result.published === true;
  const url = String(out.result.record_url ?? out.result.draft_url ?? out.result.version_doi);
  const { waitIndicator } = await import('./progress.js');
  const progress = waitIndicator(process.stderr, process.env);
  const json = a.json;
  const step = (line: string) => {
    if (!json) progress.log(line);
  };
  step(
    already
      ? msg.workflow.releaseWasPublished(tag)
      : msg.workflow.releaseDeposited(tag, out.result.deposition_id, published),
  );
  if (!gh.ghLoggedIn()) {
    if (!already) {
      process.stderr.write(annotate('warning', msg.workflow.releaseNoGh(tag, bundleOut)) + '\n');
    }
  } else {
    try {
      if (!already) {
        const files = readdirSync(bundleOut).map((f) => join(bundleOut, f));
        gh.uploadReleaseAsset(paperRoot, tag, files);
        step(msg.workflow.releaseAttached(tag));
      }
      const head = sha ?? (await gh.realGitContext.headSha(paperRoot));
      gh.postCommitComment(paperRoot, head, msg.workflow.releaseCommitComment(url, published));
    } catch (e) {
      process.stderr.write(
        annotate('warning', msg.workflow.releasePostStepsFailed((e as Error).message)) + '\n',
      );
    }
  }
  if (!json) {
    progress.next(
      published ? msg.workflow.releaseNextPublished(url) : msg.workflow.releaseNextDraft(url),
    );
  }
  return 0;
}

/** `arg` as one shell word: quoted when it holds anything but plain path and URL characters. */
function shellWord(arg: string): string {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replace(/'/g, `'\\''`)}'`;
}

/** Runs `node <cli> <args>` and collects its exit code, its stdout as JSON, and its stderr,
 *  which goes to this stderr live when `verbose`. */
function runChild(
  cli: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  verbose: boolean,
): Promise<SubcommandRun> {
  return new Promise((done) => {
    const child = spawn(process.execPath, [cli, ...args], {
      env,
      stdio: ['inherit', 'pipe', verbose ? 'inherit' : 'pipe'],
    });
    let out = '';
    let log = '';
    child.stdout!.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr?.on('data', (d: Buffer) => (log += d.toString()));
    child.on('error', (e) => done({ code: 1, result: null, log: `${e.message}\n` }));
    child.on('close', (code) => {
      let result: Record<string, unknown> | null = null;
      try {
        result = JSON.parse(out) as Record<string, unknown>;
      } catch {
        // A refusal before the result prints none.
      }
      done({ code: code ?? 1, result, log });
    });
  });
}

/** The flags `oak release` passes on to the subcommands it hands to the pinned oak. */
const RELEASE_SUBCOMMAND_FLAGS = ['token', 'site-url', 'journal'] as const;

/**
 * `oak release [--repo owner/paper] vX [--sandbox] [--yes] [--publish-without-review]` from the
 * terminal: `runRelease` (release.ts) in a temporary clone, with the editor's gh login, with the
 * Zenodo writes handed to the oak the paper pins. Documented at DOCS.release.
 */
async function cmdReleaseVersion(argv: string[]): Promise<number> {
  const gh = await import('./gh.js');
  const release = await import('./release.js');
  const z = await import('./zenodo.js');
  const pinned = await import('./pinned.js');
  const { removeKeptClones } = await import('./clean.js');
  // Checked first, from the arguments alone.
  const { PAPER_VERSION_TAG } = await import('./schema.js');
  const early = peek(argv);
  const word = early.firstWord?.value;
  if (word !== undefined && !PAPER_VERSION_TAG.test(word)) {
    process.stderr.write(msg.workflow.releaseUnknownWord(word) + '\n');
    return 2;
  }
  // The workflows run only the subcommands; an older deposit-version.yml runs `release --tag`.
  if (process.env.GITHUB_ACTIONS) {
    const why =
      early.flags.tag !== undefined
        ? msg.workflow.releaseFlowInActions(pinned.RELEASE_MIN_VERSION)
        : msg.workflow.releaseInActions;
    process.stderr.write(why + '\n');
    return 2;
  }
  const a = parse('release', argv, 1).values;
  if (a['use-local-build']) {
    process.stderr.write(msg.workflow.releaseLocalBuildOnFlow + '\n');
    return 2;
  }
  if (a.tag !== undefined) {
    process.stderr.write(msg.workflow.releaseTagOnFlow + '\n');
    return 2;
  }
  if (!gh.ghLoggedIn()) {
    process.stderr.write(msg.workflow.releaseNeedsGh + '\n');
    return 2;
  }
  const repo = gh.currentRepo(a.repo, '.');
  if (!repo) {
    process.stderr.write(msg.workflow.releaseNoRepo + '\n');
    return 2;
  }
  const tag = word;
  if (!tag) {
    process.stderr.write(
      msg.workflow.releaseNoTagList(repo, gh.realReleaseSource.vTags(repo)) + '\n',
    );
    return 2;
  }
  const sandbox = a.sandbox === true;
  const publish = a['publish-without-review'] === true;
  const passOn = RELEASE_SUBCOMMAND_FLAGS.flatMap((name) => {
    const value = a[name];
    if (value === undefined) return [];
    return [`--${name}`, name === 'journal' ? resolve(value) : value];
  }).concat(a['no-journal'] ? ['--no-journal'] : []);
  // The token is printed as a placeholder for the editor to fill in.
  const rerun = [
    'oak release --repo',
    repo,
    tag,
    ...(sandbox ? ['--sandbox'] : []),
    ...(publish ? ['--publish-without-review'] : []),
    ...(a.yes ? ['--yes'] : []),
    ...passOn.map((arg, i) => (passOn[i - 1] === '--token' ? '<token>' : shellWord(arg))),
  ].join(' ');
  const verbose = a.verbose === true;
  const { waitIndicator } = await import('./progress.js');
  const progress = waitIndicator(process.stderr, process.env);
  /** Runs the child, with the spinner unless its output shows live (--verbose). */
  const child = (cli: string, args: string[], env: NodeJS.ProcessEnv) => {
    const run = runChild(cli, args, env, verbose);
    return verbose ? run : progress.during(run);
  };
  /** Runs `oak release <args> --json` with the oak the clone pins, or with this oak when that is
   *  the same version, as a child process: oak prints the result itself, from the child's JSON. */
  const runSubcommand = async (args: string[], clone: string): Promise<SubcommandRun> => {
    const childArgs = [...args, '--json'];
    const ctx = await handoffContext('release', childArgs);
    const deps = await handoffDeps();
    let run: SubcommandRun | null = null;
    const code = await pinned.handOff(
      { ...ctx, paperRoot: clone },
      {
        ...deps,
        spawn: async (cli, a, env) => (run = await child(cli, a, env)).code,
        log: progress.log,
        logRunning: verbose ? progress.log : () => {},
      },
    );
    if (code === null) {
      const env = { ...process.env, [pinned.USE_RUNNING_ENV]: '1' };
      return child(process.argv[1]!, ['release', ...childArgs], env);
    }
    // No run: the editor declined to download the pinned oak.
    return (
      run ?? {
        code,
        result: { status: 'error', message: msg.workflow.releaseEngineDeclined },
        log: '',
      }
    );
  };

  let cloneDir: string | null = null;
  const src = {
    ...gh.realReleaseSource,
    clone: (r: string, t: string) => (cloneDir = gh.realReleaseSource.clone(r, t)),
  };
  const onInterrupt = () => {
    progress.log(msg.workflow.releaseStopped);
    progress.next(msg.workflow.releaseNextRerun(rerun, repo, cloneDir));
    // No listener is left, so this ends oak as Ctrl-C would.
    process.kill(process.pid, 'SIGINT');
  };
  process.once('SIGINT', onInterrupt);
  let outcome: ReleaseOutcome;
  try {
    outcome = await release.runRelease(
      { repo, tag, sandbox, publish, rerun },
      {
        src,
        hasToken: (sb) => Boolean(zenodoToken(a, sb)),
        readDepositState: (doi, sb) =>
          z.readDepositState(
            new z.ZenodoApi(z.createFetchTransport(), sb, zenodoToken(a, sb)!),
            doi,
          ),
        checkPin: (version) => {
          if (!process.env[pinned.USE_RUNNING_ENV]) pinned.assertReleasePin('release', version);
        },
        reserveDoi: (clone, sb) =>
          runSubcommand(
            [
              'reserve-doi',
              '--myst',
              join(clone, 'myst.yml'),
              '--repo',
              repo,
              ...(sb ? ['--sandbox'] : []),
              ...passOn,
            ],
            clone,
          ),
        deposit: (clone) =>
          runSubcommand(
            [
              'deposit',
              '--tag',
              tag,
              '--paper',
              clone,
              '--bundle-out',
              join(clone, '_build', 'bundle'),
              ...(publish ? ['--publish-without-review'] : []),
              ...passOn,
            ],
            clone,
          ),
        confirm: makeConfirm(a),
        sleep: progress.sleep,
        log: progress.log,
        status: progress.status,
        next: progress.next,
        showLog: progress.raw,
        removeKeptClones: () => {
          const removed = removeKeptClones(tmpdir(), repo, tag, process.getuid?.());
          if (verbose && removed.length) progress.log(msg.workflow.releaseClonesRemoved(removed));
        },
      },
    );
  } finally {
    progress.clear();
    process.off('SIGINT', onInterrupt);
  }
  return outcome.code;
}

/** `oak clean [--cache] [--yes]`. Documented at DOCS.clean. */
async function cmdClean(argv: string[]): Promise<number> {
  const a = parse('clean', argv).values;
  const { cmdClean: clean } = await import('./clean.js');
  const { cacheHome } = await import('./pinned.js');
  const out = await clean(
    {
      dir: tmpdir(),
      cacheDir: join(cacheHome(process.env, homedir()), 'oak'),
      cache: a.cache === true,
    },
    {
      uid: process.getuid?.(),
      confirm: makeConfirm(a),
      log: (line) => process.stderr.write(line + '\n'),
    },
  );
  emit(a, out.result, () => []);
  return out.exitCode;
}

/** `oak deploy-preview <site> [--verified-head <sha>]`: deploys the build artifact to
 *  Cloudflare Pages, or falls back to a link to it, and posts the preview comment. */
async function cmdDeployPreview(argv: string[]): Promise<number> {
  const { values: a, positionals } = parse('deploy-preview', argv, 1);
  const preview = await import('./preview.js');
  const gh = await import('./gh.js');
  const { eventHeadSha } = await import('./artifact.js');
  const siteDir = resolve(positionals[0] ?? 'site');
  const paper = a.paper;
  const journal = await resolveJournalRoot(a, resolve(paper ?? '.'), 'deploy-preview');
  const journalRoot = 'error' in journal ? null : journal.root;
  const repo = gh.currentRepo(a.repo);
  // The address that the deposit's Project Website link uses.
  const { defaultSiteUrl } = await import('./zenodo.js');
  const out = await preview.cmdDeployPreview(
    {
      siteDir,
      repoRoot: resolve('.'),
      journalRoot: 'error' in journal ? { problem: journal.error } : journalRoot,
      repo,
      serverUrl: process.env.GITHUB_SERVER_URL ?? 'https://github.com',
      artifactRunId: process.env.PAPER_BUILD_RUN_ID,
      cf: {
        apiToken: process.env.CLOUDFLARE_API_TOKEN,
        accountId: process.env.CLOUDFLARE_ACCOUNT_ID,
      },
      verifiedHead: a['verified-head'] ?? eventHeadSha(process.env),
      paper,
      diffViewer: {
        dir: diffViewerDir(engineRoot()),
        baseUrl: defaultSiteUrl(repo, journalRoot),
      },
    },
    { deployer: gh.realPagesDeployer, gh: gh.realGhPr },
  );
  emit(a, out.result);
  return out.exitCode;
}

/** The paper's edition, or null. Never throws: `oak validate` reports a missing or malformed
 *  edition as a finding. */
function readEditionQuietly(paperRoot: string): string | null {
  try {
    const v = readDoc(join(paperRoot, 'myst.yml')).getIn([
      'project',
      'options',
      'oaktree-sapling',
      'edition',
    ]);
    return typeof v === 'string' && v ? v : null;
  } catch {
    return null;
  }
}

/**
 * Writes `--report` and, on a `pull_request` run, the pull request number and paper folder
 * beside it for post-checks (artifact.ts). Returns whether the report was written.
 */
async function writeReport(
  reportPath: string,
  paperRoot: string,
  report: Record<string, unknown>,
): Promise<boolean> {
  const artifact = await import('./artifact.js');
  const path = resolve(reportPath);
  try {
    writeFileSync(path, JSON.stringify(report, null, 2));
  } catch {
    return false;
  }
  artifact.writeStage1Files(
    dirname(path),
    artifact.CHECKS_FILES,
    paperRoot,
    process.cwd(),
    process.env,
  );
  return true;
}

/**
 * Writes a failing `--report` for a run that could not produce one, so even a usage error or an
 * unexpected throw leaves a readable report for post-checks to post [R137]. Returns the exit code:
 * 0 once a report is written, as with a failing result, else `fallback`.
 */
async function writeFailureReport(
  reportPath: string | undefined,
  paperRoot: string,
  title: string,
  message: string,
  fallback: number,
): Promise<number> {
  if (!reportPath) return fallback;
  const written = await writeReport(reportPath, paperRoot, {
    status: 'error',
    errors: [message],
    warnings: [],
    checks: [],
    notes: [],
    checkRun: {
      conclusion: 'failure',
      title,
      summary: `**${title}**\n\n${'```'}\n${message}\n${'```'}`,
      annotations: [],
    },
  });
  return written ? 0 : fallback;
}

/** The human output of a validate run: the result and every finding. post-checks reads the JSON
 *  from `--report <path>`. */
function validateSummary(out: {
  status: string;
  errors: Array<{ check: string; message: string }>;
  warnings: Array<{ check: string; message: string }>;
  checks: Array<{ id: string; status: string; message?: string; optional?: boolean }>;
  notes: string[];
  checkRun: { title: string };
}): string[] {
  // The Check Run's title, so the terminal and the pull request give the same counts.
  const lines = [msg.validate.verdict(out.status === 'ok', [out.checkRun.title])];
  for (const e of out.errors) lines.push(`  ✗ ${e.check}: ${e.message}`);
  for (const w of out.warnings) lines.push(`  ! ${w.check}: ${w.message}`);
  for (const c of out.checks) {
    if (String(c.status) === 'pass') continue;
    lines.push(`  ${c.optional ? '!' : '✗'} ${c.id}: ${c.message ?? String(c.status)}`);
  }
  for (const n of out.notes) lines.push(`  → ${n}`);
  return lines;
}

/** `oak validate`: oak's own checks and the journal's editorial checks, with
 *  `--report <path>` writing the JSON post-checks posts. With `--report` it exits 0 once a report
 *  is written, failing or not, since post-checks posts the result.
 *  Documented at DOCS.validate. */
async function cmdValidate(argv: string[]): Promise<number> {
  const a = parse('validate', argv).values;
  const paperRoot = resolve(a.paper ?? '.');
  const reportPath = a.report;
  // A journal repo has no version key, so validate stops with a sentence ({@link isJournalRepo},
  // as in `oak build`).
  if (isJournalRepo(paperRoot)) {
    const text = msg.validate.inJournalRepo(paperRoot);
    process.stderr.write(annotate('error', text) + '\n');
    return writeFailureReport(reportPath, paperRoot, msg.workflow.validateCouldNotRun, text, 2);
  }
  const resolved = await resolveJournalRoot(a, paperRoot, 'validate');
  if ('error' in resolved) {
    process.stderr.write(annotate('error', resolved.error) + '\n');
    return writeFailureReport(
      reportPath,
      paperRoot,
      msg.workflow.validateCouldNotRun,
      resolved.error,
      2,
    );
  }
  const journalRoot = resolved.root;
  const strict = a.strict;

  const gh = await import('./gh.js');
  let repo: string | null;
  try {
    repo = gh.currentRepo(a.repo, paperRoot);
  } catch (err) {
    if (!(err instanceof UserError)) throw err;
    return writeFailureReport(
      reportPath,
      paperRoot,
      msg.workflow.validateCouldNotRun,
      err.message,
      2,
    );
  }

  const { runValidate } = await import('./validate.js');
  const { createMystEdge } = await import('./myst.js');

  // myst-cli writes progress to stdout, through its logger and a raw `console.debug` in `new
  // Session()`, which would corrupt the JSON `emit()` writes there. Forward stdout to stderr
  // during the run, keeping myst's formatting, and restore it before emitting.
  const realStdoutWrite = process.stdout.write.bind(process.stdout);
  process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
  let out;
  try {
    out = await runValidate(
      {
        // The inputs `oak build` composes from, spread from the same builder so a field added for
        // build reaches validate too [R82]. The [R72] check also needs oak's checkout and the
        // edition; without both, validate reads the author's config and says so.
        ...materializeInputFrom(a, paperRoot, resolved),
        edge: createMystEdge(),
        edition: readEditionQuietly(paperRoot),
      },
      { strict, repo, pathBase: process.env.GITHUB_WORKSPACE ?? paperRoot },
    );
  } catch (err) {
    // runValidate catches the faults it can name, so anything here is oak's own; the report
    // stays readable.
    process.stdout.write = realStdoutWrite;
    // A UserError is a paper to fix: its sentence is reported, without a stack.
    const userFault = err instanceof UserError;
    const message = userFault ? (err as Error).message : String((err as Error)?.stack ?? err);
    process.stderr.write(
      annotate('error', userFault ? message : msg.workflow.validateCrashLine(message)) + '\n',
    );
    return await writeFailureReport(
      reportPath,
      paperRoot,
      userFault ? msg.workflow.validateCouldNotRun : msg.workflow.validateCrashed,
      message,
      userFault ? 2 : 1,
    );
  } finally {
    process.stdout.write = realStdoutWrite;
  }

  emit(
    a,
    {
      status: out.status,
      errors: out.errors,
      warnings: out.warnings,
      checks: out.checks,
      // Only an uncomposed run says so [R82]: the report is the one place a reader learns the
      // findings came from the author's config.
      ...(out.notes.length ? { notes: out.notes } : {}),
      checkRun: out.checkRun,
    },
    () => validateSummary(out),
  );

  // `--report <path>`: the full JSON, `checkRun` included, for post-checks, which posts the Check
  // Run and the sticky comment from the trusted `workflow_run` job.
  if (reportPath) {
    const written = await writeReport(reportPath, paperRoot, {
      status: out.status,
      errors: out.errors,
      warnings: out.warnings,
      checks: out.checks,
      notes: out.notes,
      checkRun: out.checkRun,
    });
    if (!written) throw new Error(msg.workflow.validateReportNotWritten(reportPath));
    return 0;
  }
  return out.exitCode;
}

/** `oak post-checks --report <path> --repo <o/r> --sha <headsha> --base <sha>
 *  --verified-head <sha>`: posts the report
 *  from the trusted `workflow_run` job (checks and pull-requests write). Never reruns validate or
 *  touches myst. The pull request is the `pr-number` beside the report, and is
 *  checked against `--verified-head` before anything is posted. Failing to post the Check Run
 *  fails the job; a failed comment only warns. Needs GH_TOKEN. Documented at DOCS.postChecks. */
async function cmdPostChecks(argv: string[]): Promise<number> {
  const a = parse('post-checks', argv).values;
  const reportPath = a.report;
  const gh = await import('./gh.js');
  const repo = gh.currentRepo(a.repo);
  const sha = a.sha;
  // The gated-files warning [R83]: --base and --verified-head come from the workflow_run event,
  // which GitHub sets and the fork's artifact cannot, so a pull request editing `.github/` or
  // `CODEOWNERS` is flagged even if the artifact lies.
  const base = a.base;
  const verifiedHead = a['verified-head'];
  if (!reportPath || !repo || !sha || !base || !verifiedHead) {
    process.stderr.write(msg.workflow.postChecksArgs + '\n');
    return 2;
  }
  if (!existsSync(reportPath)) {
    process.stderr.write(msg.workflow.postChecksNoReport(reportPath) + '\n');
    return 2;
  }
  // The report comes from the fork's code [R137], so it is untrusted input. A bad one gets a
  // sentence, not a stack.
  let report;
  try {
    report = JSON.parse(readFileSync(reportPath, 'utf8'));
  } catch {
    process.stderr.write(annotate('error', msg.workflow.postChecksBadReport(reportPath)) + '\n');
    return 1;
  }
  const cr = report?.checkRun;
  if (!cr || typeof cr.conclusion !== 'string') {
    process.stderr.write(annotate('error', msg.workflow.postChecksBadReport(reportPath)) + '\n');
    return 1;
  }

  const artifact = await import('./artifact.js');
  // The Stage 1 engine may write no `paper` file; a malformed one is refused here.
  const artifactDir = dirname(resolve(reportPath));
  const paper = artifact.resolvePaperDir(
    a.paper,
    artifact.readPaperDir(artifactDir, artifact.CHECKS_FILES.paper),
  );
  const pr = artifact.readPrNumber(artifactDir, artifact.CHECKS_FILES.pr) ?? undefined;
  if (pr) artifact.verifyPrHead(repo, pr, verifiedHead, (r, n) => gh.realGhPr.prHead(r, n));

  const { cmdPostChecks: run, gatedPathsTouched } = await import('./checks.js');
  const gatedTouched = gatedPathsTouched(gh.changedFiles(repo, base, verifiedHead));
  const out = run(
    { report, repo, sha, pr, gatedTouched },
    {
      checkRun: gh.realCheckRun,
      sticky: (root, prNum, header, body) => gh.realGhPr.sticky(root, prNum, header, body),
    },
  );
  emit(a, { ...out, pr: pr ?? null, paper });
  return out.checkRunPosted ? 0 : 1;
}

/** oak's own repo. */
const ENGINE_REPO_DEFAULT = 'Open-Scholar-Nexus/oaktree-sapling';

/** Prints the plan to stderr, then takes --yes (required without a TTY) or asks. */
function makeConfirm(
  a: { yes?: boolean },
  yesAccepts = true,
): (plan: string[]) => Promise<boolean> {
  return async (plan) => {
    for (const line of plan) process.stderr.write(line + '\n');
    if (yesAccepts && a.yes) {
      process.stderr.write('\n'); // between the plan and the progress lines
      return true;
    }
    if (!process.stdin.isTTY) {
      process.stderr.write(msg.prompt.nonTty(yesAccepts) + '\n');
      return false;
    }
    const { createInterface } = await import('node:readline/promises');
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    let ans: string;
    try {
      ans = (await rl.question(msg.prompt.proceed)).trim();
    } catch (e) {
      // Ctrl-C or Ctrl-D at the question: a no.
      if ((e as Error).name !== 'AbortError') throw e;
      process.stderr.write('\n' + msg.prompt.declined('', yesAccepts) + '\n');
      return false;
    } finally {
      rl.close();
    }
    if (/^y/i.test(ans)) {
      process.stderr.write('\n');
      return true;
    }
    // Every abort says why.
    process.stderr.write(msg.prompt.declined(ans, yesAccepts) + '\n');
    return false;
  };
}

function workdir(prefix: string): () => string {
  return () => mkdtempSync(join(tmpdir(), prefix));
}

function secretsFrom(a: Args<'bootstrap paper' | 'bootstrap journal'>) {
  return {
    zenodoToken: a['zenodo-token'] ?? process.env.ZENODO_TOKEN,
    zenodoTokenSandbox: a['zenodo-token-sandbox'] ?? process.env.ZENODO_TOKEN_SANDBOX,
    cfToken: a['cf-token'] ?? process.env.CLOUDFLARE_API_TOKEN,
    cfAccount: a['cf-account'] ?? process.env.CLOUDFLARE_ACCOUNT_ID,
  };
}

/** The secret flags, to tell a typed one from an environment value in a refusal. */
const SECRET_FLAGS = ['zenodo-token', 'zenodo-token-sandbox', 'cf-token', 'cf-account'] as const;

/** `oak bootstrap <paper|journal>`. Documented at DOCS.bootstrap. */
async function cmdBootstrap(argv: string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub !== 'paper' && sub !== 'journal') {
    process.stderr.write(msg.workflow.bootstrapUsage + '\n');
    return 2;
  }
  const pa = sub === 'paper' ? parse('bootstrap paper', rest).values : null;
  const ja = sub === 'journal' ? parse('bootstrap journal', rest).values : null;
  const a = (pa ?? ja)!;
  const gh = await import('./gh.js');
  const bootstrap = await import('./bootstrap.js');
  const paperTemplateRoot = bootstrap.paperTemplateRoot(engineRoot());
  const journalTemplateRoot = bootstrap.journalTemplateRoot(engineRoot());
  const siteTemplateRoot = bootstrap.siteTemplateRoot(engineRoot());
  const mystRange = bootstrap.engineMystRange(engineRoot());

  const repo = a.repo;
  if (!repo) {
    process.stderr.write(msg.workflow.bootstrapNoRepo + '\n');
    return 2;
  }
  gh.assertRepoName(repo, '--repo');
  const journal = pa?.journal;
  if (journal && journal !== '.') gh.assertRepoName(journal, '--journal');
  // Malformed arguments are refused before any gh call.
  const external = ja !== null && !ja['co-located'];
  if (sub === 'journal') {
    // A typed secret flag is refused with an external journal; environment values are allowed.
    if (external && SECRET_FLAGS.some((f) => a[f])) {
      process.stderr.write(msg.workflow.bootstrapSecretsNeedPaper + '\n');
      return 2;
    }
  }
  const { pinnedEngineVersion, newerRelease, npmLatest } = await import('./engine-version.js');
  const pinned = pinnedEngineVersion(a['engine-version'], OAK_VERSION);
  const engineRepo = a['engine-repo'] ?? ENGINE_REPO_DEFAULT;
  // A new repo's files come from the oak version it pins.
  const { runVersion } = await import('./pinned.js');
  const handed = await runVersion(
    { engineRepo, version: pinned.engineVersion },
    { kind: 'flag' },
    await handoffContext('bootstrap', argv),
    await handoffDeps(),
  );
  if (handed !== null) return handed;
  gh.assertRepoName(engineRepo, '--engine-repo');
  gh.assertGhReady();
  const { engineVersion } = pinned;
  const engineCommit = gh.remoteTagCommit(engineRepo, engineVersion);
  const resolved = {
    ...pinned.resolved,
    // The npm package is oaktree-sapling's own, so another --engine-repo gets no notice.
    ...(pinned.resolved.engineVersionFrom === 'running-oak' && engineRepo === ENGINE_REPO_DEFAULT
      ? { newerRelease: await newerRelease(OAK_VERSION, npmLatest) }
      : {}),
    engineRepoFrom: (a['engine-repo'] ? 'flag' : 'default') as 'flag' | 'default',
  };
  const deps = {
    prov: gh.realProvisioner,
    paperTemplateRoot,
    journalTemplateRoot,
    siteTemplateRoot,
    mystRange,
    log: (m: string) => process.stderr.write(m + '\n'),
    confirm: makeConfirm(a),
    workdir: workdir('oak-bootstrap-'),
  };

  if (pa) {
    const out = await bootstrap.cmdBootstrapPaper(
      {
        repo,
        from: pa.from,
        sourceRef: pa['source-ref'],
        journal,
        // No default: the edition must be one that the journal already has.
        edition: a.edition,
        engineVersion,
        engineCommit,
        engineRepo,
        owner: a.owner,
        authedUser: gh.authedUser(),
        private: pa.private === true,
        requireChecks: !a['no-require-checks'],
        secrets: secretsFrom(a),
        resolved,
      },
      deps,
    );
    emit(a, out.result, narrated);
    return out.exitCode;
  }

  if (ja) {
    const out = await bootstrap.cmdBootstrapJournal(
      {
        repo,
        tier: external ? 'external' : 'co-located',
        name: ja.name,
        // Defaulted, and shown in the plan: the new journal's edition file is named from this
        // value, so the two agree. The journal can rename it.
        edition: a.edition,
        engineVersion,
        engineCommit,
        engineRepo,
        owner: a.owner,
        authedUser: gh.authedUser(),
        requireChecks: !a['no-require-checks'],
        site: !ja['no-site'],
        secrets: secretsFrom(a),
        resolved,
      },
      deps,
    );
    emit(a, out.result, narrated);
    return out.exitCode;
  }

  return 2;
}

/** `oak upgrade`. Documented at DOCS.upgrade. */
async function cmdUpgrade(argv: string[]): Promise<number> {
  const a = parse('upgrade', argv).values;
  const gh = await import('./gh.js');
  const upgrade = await import('./upgrade.js');

  const paper = a.paper;
  const repo = a.repo;
  if (!paper && !repo) {
    process.stderr.write(msg.upgrade.missingTarget + '\n');
    return 2;
  }
  const repoRoot = paper ? resolve(paper) : gh.tempClone(gh.assertRepoName(repo!, '--repo'));

  const out = await upgrade.cmdUpgrade(
    { repoRoot, to: a.to, filesOnly: a['files-only'] },
    {
      resolveTarget: gh.latestEngineRelease,
      materializeTemplate: gh.materializeTemplate,
      pr: gh.realUpgradePr,
      log: (m) => process.stderr.write(m + '\n'),
      confirm: makeConfirm(a),
    },
  );
  emit(a, out.result, narrated);
  return out.exitCode;
}

/** `oak conformance <reset|run>`: tests a release on GitHub; `reset` removes what earlier
 *  runs left and is idempotent. Documented at DOCS.conformance. */
async function cmdConformance(argv: string[]): Promise<number> {
  const sub = argv[0];
  const rest = argv.slice(1);
  const gh = await import('./gh.js');
  const conformance = await import('./conformance.js');
  const deps = { gh: gh.realConformanceGh, log: (m: string) => process.stderr.write(m + '\n') };

  if (sub === 'reset') {
    const a = parse('conformance reset', rest).values;
    const repo = a.repo;
    if (!repo) {
      process.stderr.write(msg.workflow.conformanceResetArgs + '\n');
      return 2;
    }
    gh.assertRepoName(repo, '--repo');
    const out = await conformance.cmdConformanceReset({ repo }, deps);
    emit(a, out.result);
    return out.exitCode;
  }

  if (sub === 'run') {
    const a = parse('conformance run', rest).values;
    const repo = a.repo;
    const tag = a.tag;
    if (!repo || !tag) {
      process.stderr.write(msg.workflow.conformanceRunArgs + '\n');
      return 2;
    }
    const upgrade = await import('./upgrade.js');
    gh.assertRepoName(repo, '--repo');
    // The fork preview is one of the paths a release must pass, so both are required.
    const forkFlag = a['fork-repo'];
    const forkRepo = forkFlag ?? process.env.CONFORMANCE_FORK_REPO;
    const forkToken = process.env.CONFORMANCE_FORK_PAT;
    if (!forkRepo || !forkToken) {
      process.stderr.write(msg.workflow.conformanceNoFork + '\n');
      return 2;
    }
    gh.assertRepoName(forkRepo, forkFlag ? '--fork-repo' : 'CONFORMANCE_FORK_REPO');
    const out = await conformance.cmdConformanceRun(
      { repo, tag, runId: a['run-id'] },
      {
        ...deps,
        fork: { repo: forkRepo, token: forkToken },
        sleep: (ms) => new Promise<void>((r) => setTimeout(r, ms)),
        probe: async (url) => {
          try {
            return (await fetch(url)).status;
          } catch {
            return 0;
          }
        },
        // Installs the release on the test repo as a journal would: `oak upgrade` on a fresh
        // clone, in-process.
        installEngine: async (r, t) => {
          const up = await upgrade.cmdUpgrade(
            { repoRoot: gh.tempClone(r), to: t },
            {
              resolveTarget: gh.latestEngineRelease,
              materializeTemplate: gh.materializeTemplate,
              pr: gh.realUpgradePr,
              log: deps.log,
              confirm: async () => true,
            },
          );
          if (up.exitCode !== 0) throw new Error(`oak upgrade: ${String(up.result.message)}`);
          const prUrl = (up.result.pr as string | null) ?? null;
          return {
            upToDate: Boolean(up.result.up_to_date),
            prUrl,
            prNumber: prUrl ? Number(prUrl.split('/').pop()) : null,
          };
        },
      },
    );
    emit(a, out.result);
    // `--record` writes the result to a file, which the workflow uploads to the release. The file
    // is what machines read; stdout carries JSON only with `--json`.
    const record = a.record;
    if (record) writeFileSync(resolve(record), JSON.stringify(out.result, null, 2) + '\n');
    return out.exitCode;
  }

  process.stderr.write(msg.workflow.conformanceUsage + '\n');
  return 2;
}

const VERBS: Verb[] = [
  'build',
  'start',
  'validate',
  'post-checks',
  'deploy-preview',
  'release',
  'clean',
  'bootstrap',
  'upgrade',
  'conformance',
];

/** Set by the bundle: the release tag without its `v`, or `<package.json version>-unreleased+<sha>`
 *  in a bundle built outside a release. */
declare const OAK_VERSION: string;

/** What {@link handOff} and {@link runVersion} need to know about this oak. */
async function handoffContext(verb: HandoffVerb, argv: string[]): Promise<HandoffContext> {
  const { cacheHome } = await import('./pinned.js');
  return {
    verb,
    argv,
    running: `v${OAK_VERSION}`,
    defaultRepo: ENGINE_REPO_DEFAULT,
    env: process.env,
    cacheRoot: cacheHome(process.env, homedir()),
    runningIsCheckout: existsSync(join(engineRoot(), '.git')),
  };
}

async function handoffDeps(): Promise<HandoffDeps> {
  const { cloneEngineTag, headCommit } = await import('./gh.js');
  return {
    clone: cloneEngineTag,
    headCommit,
    typstRuns: (bin) => {
      try {
        execFileSync(join(bin, 'typst'), ['--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    },
    spawn: (cli, args, env) =>
      spawnSync(process.execPath, [cli, ...args], { stdio: 'inherit', env }).status ?? 1,
    // Running another repository's code is asked even with --yes.
    confirm: makeConfirm({}, false),
    log: (line) => process.stderr.write(line + '\n'),
  };
}

/** Hands a paper command to the oak version the paper pins ({@link handOff}), or returns null
 *  when this oak runs it. Documented at DOCS.pinnedVersion. */
async function runPinned(verb: PaperVerb, argv: string[]): Promise<number | null> {
  const { handOff } = await import('./pinned.js');
  const ctx = await handoffContext(verb, argv);
  const { flags } = peek(argv);
  // The `release` subcommands find the paper from `--myst` too.
  const paperRoot =
    verb === 'release'
      ? dirname(mystPathOf({ myst: flags.myst, paper: flags.paper }))
      : resolve(flags.paper ?? '.');
  return handOff({ ...ctx, paperRoot }, await handoffDeps());
}

/**
 * Whether `oak <verb> <args>` runs with the oak the paper pins ({@link runPinned}): `build`,
 * `validate`, `start` and the `release` subcommands. Other verbs run with this oak, and so does
 * `oak release vX`: with `--repo` the current directory may be another paper's clone, so it hands
 * only its subcommands over, from the clone it makes.
 */
function runsPinned(verb: Verb | undefined, args: string[]): verb is PaperVerb {
  if (verb === 'release') return isReleaseSubcommand(args);
  return verb === 'build' || verb === 'validate' || verb === 'start';
}

async function main(argv: string[]): Promise<number> {
  const verb = argv[0] as Verb | undefined;
  // One environment variable, read by gh.ts, so `--verbose` reaches the git and gh calls
  // without passing a parameter around, and survives the child process `oak release` starts.
  if (argv.includes('--verbose')) process.env.OAK_VERBOSE = '1';
  if (argv[0] === 'help' || argv.includes('--help') || argv.includes('-h')) {
    process.stdout.write(msg.usage());
    return 0;
  }
  if (argv[0] === '--version') {
    process.stdout.write(msg.version(OAK_VERSION) + '\n');
    return 0;
  }
  const args = argv.slice(1);
  // Before the hand-off, so the pinned oak is the one the cloned repo names.
  const seen = peek(args);
  const statusRepo =
    verb === 'release' && seen.firstWord?.value === 'status' ? seen.flags.repo : undefined;
  if (statusRepo !== undefined) return releaseStatusOfRepo(statusRepo, args);
  if (runsPinned(verb, args)) {
    const code = await runPinned(verb, args);
    if (code !== null) return code;
  }
  if (verb === 'build') return cmdBuild(argv.slice(1));
  if (verb === 'start') return cmdStart(argv.slice(1));
  if (verb === 'validate') return cmdValidate(argv.slice(1));
  if (verb === 'post-checks') return cmdPostChecks(argv.slice(1));
  if (verb === 'release') return cmdRelease(argv.slice(1));
  if (verb === 'clean') return cmdClean(argv.slice(1));
  if (verb === 'deploy-preview') return cmdDeployPreview(argv.slice(1));
  if (verb === 'bootstrap') return cmdBootstrap(argv.slice(1));
  if (verb === 'upgrade') return cmdUpgrade(argv.slice(1));
  if (verb === 'conformance') return cmdConformance(argv.slice(1));
  // An unknown command is a short error with a suggestion.
  if (verb) process.stderr.write(msg.unknownCommand(verb, nearest(verb, VERBS)) + '\n');
  else process.stderr.write(msg.usage());
  return 2;
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (err) => {
    // A UserError is written for whoever typed the command: one sentence naming the file and the
    // fix, exit 2, no stack. Anything else is a bug in oak, and the stack is what helps.
    if (err instanceof UserError) {
      process.stderr.write(annotate('error', err.message) + '\n');
      process.exit(2);
    }
    process.stderr.write(annotate('error', msg.engineCrash(String(err?.stack ?? err))) + '\n');
    process.exit(1);
  },
);
