/**
 * The strings oak prints for people, grouped by the command that prints them.
 *
 * Fixed strings are consts, parameterised ones functions. Keep the `${…}` holes and the
 * `oak <command>:` prefixes, which say which command spoke; some tests assert on fragments. Nothing
 * here does work beyond choosing a phrasing. A link is `docsUrl(DOCS.<topic>)`, never a URL, and
 * only where the page says more than a sentence can. If you're adding or changing a message, you
 * may want to read "In oak's output" in WRITING.md first, for how it should read.
 *
 * The rules:
 *   {COMPLETE-PLAN} Every default or resolved value is declared in the plan before the confirm
 *     prompt.
 *   {NO-JARGON} No design-doc jargon ([S#]/[R#], "frozen shim", "build_type=workflow",
 *     "instance"). Enforced by a lint in messages.test.ts.
 *   {PROSE-TO-STDERR} Prose goes to stderr. stdout gets only the JSON of `--json` and the
 *     text of `--help` and `--version`.
 *   {ERROR-NAMES-FIX} An error names the file and the fix, and shows no stack trace.
 *
 * Printed text outside this file, which ships as files or runs inside GitHub Actions, where it
 * cannot import this module:
 *
 *   templates/paper/README.md ............... what an author reads first in their repo
 *   templates/paper/myst.yml ................ the commented starter config (CHANGE-ME lines)
 *   templates/paper/index.md ................ the starter manuscript
 *   templates/paper/CODEOWNERS .............. its header comment
 *   templates/paper/.github/workflows/*.yml . job names and `::error::` annotations (build-paper,
 *                                             deploy-preview, check-paper, post-checks, reserve-doi,
 *                                             deposit-version: the names show in the Actions tab)
 *   templates/paper/.github/actions/engine/action.yml
 *                                             the `::error::` lines for a bad pin, printed before
 *                                             any oak is fetched
 *   templates/journal/README.md ............. what a journal editor reads first
 *   templates/journal/journal.yml ........... the journal's settings and their comments
 *   templates/journal/brand/brand.yml ....... the branding settings and their comments
 *   templates/journal/editions/edition.yml .. the edition template
 *   templates/journal/registry/papers.yml ... the paper list's header comment
 *   templates/site/myst.yml ................. the journal website's config comments
 *   templates/site/pages/index.md ........... the journal website's landing page
 *   templates/site/.github/workflows/site.yml the website job and its failure annotation
 *   plugins/gallery.mjs ..................... the paper-cards directive's messages
 *   templates/typst/*.typ ................... the PDF's fixed wording (headers, footers)
 *   ci/run.sh ............................... the launchers' own echoes
 *
 * Log lines stay beside the code that prints them:
 *   src/conformance.ts . the progress and result lines of `oak conformance`, the maintainers'
 *                        release test.
 *   src/zenodo.ts ...... the `[prepare]` and `[upload]` progress lines, and the Zenodo API's own
 *                        error bodies, echoed as they are.
 *
 * The editorial checks' own messages come from `@curvenote/check-implementations`, and those of
 * a journal's check files from the files.
 */

import { DOCS_BASE } from './assets.js';
import { DOCS, docsUrl } from './docs-links.js';
import type { JournalCache } from './gh.js';
import type { HandoffVerb, PinnedEngine, PinSource } from './pinned.js';
import type { BuildState } from './release.js';

// ── Output helpers ──

/** An age for a person: minutes under an hour, hours under two days, then days. */
export function age(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  if (minutes < 1) return 'less than a minute';
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours} h`;
  return `${Math.floor(hours / 24)} days`;
}

/** Are we inside a GitHub Actions run? Annotations mean something only there. */
export function inCI(): boolean {
  return Boolean(process.env.GITHUB_ACTIONS ?? process.env.CI);
}

/**
 * A warning or error line. `::warning::…` becomes an annotation in a workflow log and is noise in
 * a terminal, so it is added only in CI. There a message is escaped as GitHub specifies, since the
 * runner reads a line after a raw CR or LF as a new workflow command.
 */
export function annotate(kind: 'notice' | 'warning' | 'error', message: string): string {
  if (!inCI()) return kind === 'warning' ? `warning: ${message}` : message;
  const escaped = message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  return `::${kind}::${escaped}`;
}

/**
 * An error written for whoever ran the command. `main()` prints it as a sentence, with no stack
 * trace, and exits 2. Anything else reaching the top level is a bug in oak and gets its stack.
 */
export class UserError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'UserError';
  }
}

/**
 * A one-line summary of a thrown error, to put in a message. A zod error's `message` is JSON
 * starting with `[`, so its first issue is named instead; any other error gives its first
 * non-empty line.
 */
export function firstLine(e: unknown): string {
  const issues = (e as { issues?: Array<{ path?: unknown[]; message?: string }> })?.issues;
  const first = Array.isArray(issues) ? issues[0] : undefined;
  if (first) {
    const where = (first.path ?? []).join('.');
    return where ? `${where}: ${first.message}` : (first.message ?? 'invalid');
  }
  const line = String((e as Error)?.message ?? e)
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  return line ?? 'unreadable';
}

// ── oak --help ──
export const usage = (): string =>
  `oak: a mystmd-based engine for running a small journal. It sets up the journal\n` +
  `(its branding, editions and list of papers) and the repos its papers are in, then\n` +
  `builds, checks, previews and publishes each paper with the journal's settings. It\n` +
  `drives git and gh (the GitHub CLI) under the hood; anything that changes a repo\n` +
  `prints a plan and asks before it does it.\n` +
  `\n` +
  `Starting from nothing? Create the journal, then a repo per paper:\n` +
  `  oak bootstrap journal --repo <owner/name> --name "My Journal" --edition 2026\n` +
  `  oak bootstrap paper   --repo <owner/name> --journal <owner/journal-repo> --edition 2026\n` +
  `\n` +
  `Setting up repos\n` +
  `  oak bootstrap journal --repo <owner/name> [--name <name>] [--edition <id>]\n` +
  `                        [--engine-repo <owner/name>] [--engine-version <tag>] [--owner <@user|@org/team>]\n` +
  `                        [--no-require-checks] [--no-site] [--co-located] [--yes]\n` +
  `                    a public repo with the journal's settings, branding, website and\n` +
  `                    list of published papers; each paper is in a repo of its own that\n` +
  `                    points back at it\n` +
  `      --co-located  not ready: one repo for the journal and its papers, with no journal\n` +
  `                    website; for now, with a single paper\n` +
  `  oak bootstrap paper   --repo <owner/name> --journal <owner/journal-repo> --edition <id>\n` +
  `                        [--from <author-url> [--source-ref <ref>]]\n` +
  `                        [--engine-repo <owner/name>] [--engine-version <tag>] [--owner <@user|@org/team>]\n` +
  `                        [--private] [--no-require-checks] [--yes]\n` +
  `                        [--zenodo-token <token>] [--zenodo-token-sandbox <token>]\n` +
  `                        [--cf-token <token>] [--cf-account <id>]\n` +
  `      --journal     the journal repo this paper belongs to ('.' only if the journal\n` +
  `                    settings are in this same repo); --edition names one of its editions\n` +
  `      --zenodo-token, --zenodo-token-sandbox, --cf-token, --cf-account\n` +
  `                    the Zenodo and Cloudflare secrets to set on the repo; journal --co-located\n` +
  `                    takes them too. See ${docsUrl(DOCS.bootstrap)}\n` +
  `  Both bootstrap subcommands: --engine-version naming another oak version runs that version's\n` +
  `  bootstrap, fetched once into ~/.cache/oak.\n` +
  `  oak upgrade (--repo <owner/name> | --paper <dir>) [--to <tag>] [--files-only] [--yes]\n` +
  `                    move a paper repo to a newer engine version, as a pull request\n` +
  `\n` +
  `Working on a paper\n` +
  `  oak validate [--paper <dir>] [--journal <dir> | --no-journal] [--typst-template <dir>] [--strict] [--report <path>]\n` +
  `                    run the journal's checks over a manuscript and report what fails\n` +
  `  oak build   [--paper <dir>] [--journal <dir> | --no-journal] [--base-url <url>] [--no-site-template]\n` +
  `              [--exports-only | --no-exports] [--typst-template <dir>]\n` +
  `              [--port <n>] [--server-port <n>] [--keep-host]\n` +
  `                    build the paper's website + PDF into _build/\n` +
  `  oak start   [--paper <dir>] [--journal <dir> | --no-journal] [--typst-template <dir>] [--port <n>] [--server-port <n>]\n` +
  `                    run mystmd's live preview of the paper, with the journal's settings\n` +
  `                    and branding applied (the same config its CI builds). Reloads as you\n` +
  `                    edit; Ctrl-C stops it. Run in the journal repo, it previews the\n` +
  `                    journal website instead.\n` +
  `  validate, build, start and the release subcommands run the oak version the paper's pins.yml\n` +
  `  pins, fetched once into ~/.cache/oak.\n` +
  `  OAK_USE_RUNNING=1 runs this oak instead of fetching, for developing oak itself.\n` +
  `\n` +
  `Publishing a paper (from a terminal, gh logged in)\n` +
  `  oak release [--repo <owner/repo>] <vX.Y.Z> [--sandbox] [--yes] [--publish-without-review]\n` +
  `              [--journal <dir> | --no-journal] [--site-url <url>]\n` +
  `                    publish a version: reserve and merge the DOI if needed, tag, wait for the\n` +
  `                    Deposit version build, fill the Zenodo draft with it, attach the files to\n` +
  `                    the tag's GitHub release, comment on the commit. Rerun it to continue.\n` +
  `  oak release status [--repo <owner/repo>] [--sandbox] [--site-url <url>] [--journal <dir> | --no-journal]\n` +
  `                    the deposit's state on Zenodo\n` +
  `  oak clean [--cache] [--yes]\n` +
  `                    remove the folders oak release left in the temporary folder; --cache also removes\n` +
  `                    the pinned oak versions in ~/.cache/oak\n` +
  `  Its subcommands, which the Reserve DOI and Deposit version workflows run:\n` +
  `  oak release reserve-doi [--sandbox] [--repo <owner/repo>] [--site-url <url>] [--journal <dir> | --no-journal]\n` +
  `                    reserve the DOI on Zenodo and open the pull request writing it into myst.yml\n` +
  `  oak release deposit --tag <vX.Y.Z> [--paper <dir>] [--use-local-build] [--publish-without-review]\n` +
  `                      [--token <token>] [--site-url <url>] [--bundle-out <dir>]\n` +
  `                    deposit the tag's build, in a clone at the tag; --use-local-build deposits its _build\n` +
  `  The Zenodo token comes from ZENODO_TOKEN, ZENODO_TOKEN_SANDBOX for the sandbox, or --token.\n` +
  `\n` +
  `Run by the workflows (rarely typed by hand)\n` +
  `  oak post-checks --report <path> --repo <owner/repo> --sha <headsha> --base <branch>\n` +
  `                  --verified-head <headsha>\n` +
  `  oak deploy-preview <site> [--verified-head <headsha>] [--journal <dir> | --no-journal] [--repo <owner/repo>]\n` +
  `  oak conformance reset   --repo <owner/name>\n` +
  `  oak conformance run   --repo <owner/name> --tag <vX.Y.Z> [--fork-repo <owner/name>]\n` +
  `                        [--run-id <id>] [--record <path>]\n` +
  `\n` +
  `Any command\n` +
  `  --help      print this text; --version prints oak's version\n` +
  `  --json      print the full machine-readable result on stdout instead of a summary\n` +
  `  --verbose   show the raw git/gh commands' output (shown on failure either way)\n`;

const seeHelp = `run oak --help, or see the docs at ${DOCS_BASE} for usage`;

/** `near` is the closest command, when one is close enough to suggest. */
export const unknownCommand = (verb: string, near: string | null): string =>
  `oak: unknown command '${verb}'${near ? `; did you mean '${near}'?` : ''}\n${seeHelp}`;

export const flagNeedsValue = (name: string): string =>
  `--${name} needs a value. It was passed with none, which usually means an empty shell ` +
  `variable: quote it, or drop the flag to use the default. A value cannot start with a dash.`;

export const flagTakesNoValue = (name: string): string => `--${name} takes no value.`;

export const version = (v: string): string => `oak ${v}`;

/** An argument that `oak <verb>` does not read; `near` is the closest flag it does, if any. */
export const unknownArg = (verb: string, arg: string, near: string | null): string =>
  `oak ${verb} does not take ${arg.startsWith('-') ? `the flag ${arg}` : `'${arg}'`}` +
  `${near ? `; did you mean ${near}?` : '.'}\n${seeHelp}`;

/** `--execute`, which myst takes and oak does not. */
export const noExecute = (verb: string): string =>
  `oak ${verb} does not run notebooks. Run them yourself first and save their outputs; ` +
  `oak ${verb} then uses the saved outputs.`;

export const flagNeedsPort = (name: string, got: string): string =>
  `--${name} needs a port number, not '${got}'.`;

/** A YAML file the parser reports an error in (yaml-io.ts `parseYaml`). `why` is the parser's
 *  first line, which gives the line and column. */
export const yamlInvalid = (file: string, why: string, duplicateKey: boolean): string =>
  `${file} is not valid YAML: ${why}. ` +
  (duplicateKey
    ? 'A key can appear only once in the same block; keep one of them.'
    : 'Fix that line and run again.');

/** A YAML file with a `---` (or `...`) line that starts a second document (yaml-io.ts
 *  `parseYaml`). */
export const yamlMultipleDocs = (file: string, line: number, marker: string): string =>
  `${file} has more than one YAML document: the ${marker} at line ${line} splits it. Keep ` +
  `one document: delete that line, and merge what follows into the rest.`;

/** A YAML value with `: ` in it, read as a second key (yaml-io.ts `parseYaml`). */
export const yamlColonInValue = (file: string, line: number): string =>
  `${file} is not valid YAML: the value at line ${line} has a colon and a space, which YAML ` +
  `reads as a new key. Put the whole value in quotes, like title: "Tides: a study".`;

/** A YAML line where a key is expected but none is written (yaml-io.ts `parseYaml`). */
export const yamlNotKeyValue = (file: string, line: number): string =>
  `${file} is not valid YAML: line ${line} should be a key, a colon and a space, then the ` +
  `value (id: my-paper). Fix that line and run again.`;

/** journal.yml parses but a setting has the wrong shape (yaml-io.ts `readJournalConfig`). */
export const journalInvalid = (file: string, why: string): string =>
  `${file} has a setting oak cannot read (${why}). Fix it in the journal repo and run again.`;

// ── The confirm prompt ──

export const prompt = {
  proceed: 'Proceed? [y/N] ',

  /** `yesAccepts` is false for the questions --yes does not answer. */
  nonTty: (yesAccepts: boolean): string =>
    'aborted: stdin is not a TTY, so the plan above could not be confirmed interactively. ' +
    'Nothing was created or changed. ' +
    (yesAccepts
      ? 'Re-run with --yes to accept the plan unattended.'
      : 'This question is asked even with --yes: run oak in a terminal and answer it.'),

  declined: (answer: string, yesAccepts: boolean): string =>
    `aborted: the plan above was not confirmed (` +
    `${answer ? `answered "${answer}"` : 'no answer; the default is No'}). ` +
    `Nothing was created or changed. Re-run and answer "y"${yesAccepts ? ', or pass --yes' : ''}.`,

  /** The `reason` field of an aborted result, for `--json`. */
  abortedNothingCreated: 'the plan above was not confirmed; nothing was created or changed',
  abortedNoPr:
    'the plan above was not confirmed; nothing was changed and no pull request was opened',
};

// ── oak bootstrap ──

/**
 * The plan's opening block: every value the run will use, one row per flag, with `(default)`
 * on the ones no flag set. Most end up in files that are awkward to change later, so
 * `Proceed? [y/N]` covers them all.
 */
export const declared = {
  journalRepoCoLocated: '. (this repo itself)',
  journalRepo: (repo: string): string => `${repo}: the journal this paper belongs to`,

  journalNameGiven: (name: string): string => name,
  journalNameDefault: (name: string): string =>
    `${name} (default): a placeholder in journal.yml, brand/brand.yml and the edition file`,

  editionGiven: (edition: string): string => edition,
  editionDefault: (edition: string): string =>
    `${edition} (default): written as editions/${edition}.yml; papers name this id`,

  engineVersionGiven: (tag: string): string => tag,
  engineVersionGivenOther: (tag: string, running: string): string =>
    `${tag}: the files come from the running oak (${running})`,
  engineVersionDefault: (tag: string): string => `${tag} (default): the version of the running oak`,
  newerRelease: (running: string, newer: string): string =>
    `  ! ${newer} is newer than this oak (${running}), so this repo is pinned to v${running}. ` +
    `To pin ${newer}, run this again with \`npx oaktree-sapling@latest\` or after ` +
    `\`npm install -g oaktree-sapling\`.`,

  engineRepoGiven: (repo: string): string => repo,
  engineRepoDefault: (repo: string): string =>
    `${repo} (default): where the workflows fetch the engine from`,

  ownerGiven: (owner: string): string =>
    `${owner}: written into CODEOWNERS, so this is who must approve changes`,
  ownerDefault: (owner: string): string =>
    `${owner} (default): your own GitHub login; written into CODEOWNERS, so this ` +
    `is who must approve changes`,

  /** Row labels, in the order they print: the flag that sets each value. */
  labels: {
    journalRepo: '--journal',
    journalName: '--name',
    edition: '--edition',
    engineVersion: '--engine-version',
    engineRepo: '--engine-repo',
    owner: '--owner',
  },
};

export const bootstrap = {
  /** `git ls-remote` found no such tag in the engine repository. */
  noEngineTag: (engineRepo: string, tag: string): string =>
    `oak bootstrap: ${engineRepo} has no tag ${tag}, so there is no commit to pin. Name a ` +
    `release with --engine-version.`,

  // refusals, before anything is created
  journalRequired:
    'oak bootstrap paper: pass --journal <owner/journal-repo>, the journal this paper ' +
    'belongs to (`--journal .` for a repo with its own journal.yml). ' +
    docsUrl(DOCS.paperJournalLink),

  editionRequired: (journal: string): string =>
    'oak bootstrap paper: pass --edition <id>, the journal edition this paper appears in: ' +
    'the name of a file under editions/ in ' +
    (journal === '.' ? 'this repo' : `https://github.com/${journal}`) +
    ', without .yml. ' +
    docsUrl(DOCS.fileEditions),

  noSiteNeedsExternal:
    '--no-site does not apply with --co-located: a co-located journal never gets a ' +
    'website (an index over many papers in one repo is separate, unbuilt work).',

  ghMissing:
    'oak bootstrap: the GitHub CLI (gh) is not on PATH. Install it, run `gh auth login`, ' +
    'then re-run this command; everything it does on GitHub goes through gh.',
  ghNotAuthed:
    'oak bootstrap: gh is installed but no account is logged in. Run `gh auth login` and ' +
    're-run this command; it creates and configures GitHub repos through that login.',

  // the plan
  paperPlanHeader: (mode: 'ingest' | 'bare', repo: string): string =>
    `bootstrap paper (${mode === 'ingest' ? "importing an author's repo" : 'new, empty paper'}): ${repo}`,
  journalPlanHeader: (external: boolean, repo: string): string =>
    `bootstrap journal (${external ? 'its own repo; papers in other repos' : 'journal and paper in one repo'}): ${repo}`,

  planRepoExists: '  ✓ repo exists',
  planCreateRepo: (isPrivate: boolean): string =>
    `  ○ create repo (${isPrivate ? 'private' : 'public'})`,
  planCreateJournalRepo: (external: boolean): string =>
    `  ○ create repo (public${external ? ', and it must stay so: paper builds read it without a token' : ''})`,
  planPrivate:
    "  ! on GitHub's free plan a private repo cannot have repo rulesets or Pages, so those " +
    'steps will fail late in this run (403), after the repo and its content are already in ' +
    'place. Create the repo public, or confirm your GitHub plan covers private repos, before ' +
    'proceeding.',

  planMainSeeded: '  ✓ main exists',
  planSeedPaper:
    '  ○ commit to main: the starter manuscript and the GitHub Actions workflows that build and check it',
  planSeedJournal: (withSite: boolean): string =>
    `  ○ commit to main: the journal's settings, branding and paper list${withSite ? ', plus the journal website' : ''} (${docsUrl(DOCS.files)})`,
  planSeedCoLocated:
    "  ○ commit to main: the journal's settings, a starter paper and the workflows that build and check it",

  /** A rerun that changes an answer does not commit to main again, so it would succeed
   *  while changing nothing. */
  planAlreadySeededPaper: (journalRepo: string): string =>
    `  ! main already exists; this run will NOT rewrite the workflows or` +
    ` .github/actions/engine/pins.yml, so the journal repo and engine version an earlier` +
    ` bootstrap wrote stay as they are (this run would have set journal_repo:` +
    ` ${journalRepo}). To change them, run \`oak upgrade\` or edit` +
    ` .github/actions/engine/pins.yml in a pull request.`,
  planAlreadySeededJournal:
    '  ! main already exists; this run will NOT rewrite the files there, so a changed' +
    ' --name/--edition/--engine-version will not reach them. Edit the repo directly.',

  planReviewBranchExists: '  ✓ review branch exists',
  planReviewBranch: (from: string, ref: string): string =>
    `  ○ copy the author's files from ${from}@${ref} onto a "review" branch`,
  ingestBadUrl: (url: string): string =>
    `oak bootstrap: --from must be a GitHub repo URL (https://github.com/owner/repo or ` +
    `git@github.com:owner/repo), got: ${url}. A URL with a username or password is refused ` +
    `too, because --from is copied into a public commit message and pull request.`,
  ingestBadRef: (ref: string): string =>
    `oak bootstrap: --source-ref must be a branch, tag or commit name, got: ${ref}. git reads a ` +
    `leading dash as an option, so a ref like --upload-pack=... would run a command here.`,
  planReviewPrExists: '  ✓ review → main PR open',
  planReviewPr: '  ○ open the review → main pull request',

  planProvisioning:
    '  ○ repo settings: branch and tag rules, GitHub Pages, Zenodo environments, Actions ' +
    'permissions, issue labels',
  planSecrets: (names: string): string =>
    `  ○ secrets: ${names || 'none given; you get a list of what to set by hand'}`,
  planPages: (siteUrl: string): string =>
    `  ○ turn on GitHub Pages for the journal website (${siteUrl}) and link it from the repo page`,
  planNoSite: '  ○ no journal website (--no-site)',

  // the issue labels that oak creates, shown in the repo's labels list
  labelZenodoFailed: 'A Zenodo publish run failed and needs editor attention',

  // the repo descriptions, shown on GitHub
  descriptionPaper: 'A paper, created by `oak bootstrap paper`',
  descriptionJournal:
    'Journal settings, branding and paper list, created by `oak bootstrap journal`',
  descriptionCoLocated:
    'Journal and paper in one repo, created by `oak bootstrap journal --co-located`',

  // the running log
  logCreated: (repo: string): string => `  ✓ created ${repo}`,
  logCreatedPublic: (repo: string): string => `  ✓ created ${repo} (public)`,
  logMadePublic:
    '  ✓ made the repo public (paper builds read these settings from here with no token)',
  logSeeded: '  ✓ committed to main',
  /** A repo that already existed may have another default branch. */
  logDefaultBranch: (from: string): string => `  ✓ default branch switched from ${from} to main`,
  logReviewBranch:
    "  ✓ built the review branch: the author's files, with this repo's own workflows and settings restored over them",
  logPrOpened: (url: string): string => `  ✓ opened PR ${url}`,
  logTeamGranted: (team: string): string => `  ✓ ${team} team granted write`,
  logRulesetExists: (name: string): string => `  ✓ branch rule '${name}' already exists`,
  logRulesetCreated: (name: string): string =>
    `  ✓ created branch rule '${name}': changes to main need a pull request approved by a code owner`,
  logTagRuleExists: (name: string): string => `  ✓ tag rule '${name}' already exists`,
  logTagRuleCreated: (name: string): string =>
    `  ✓ created tag rule '${name}': only editors can create the v* tags that publish a version`,
  logPagesExists: '  ✓ GitHub Pages already enabled',
  logPagesEnabled: '  ✓ GitHub Pages enabled (published by a workflow)',
  logHomepageExists: (url: string): string => `  ✓ repo website link already set (${url})`,
  logHomepageSet: (url: string): string =>
    `  ✓ repo website link set to ${url} (shown under About on the repo page)`,
  logActionsPrsExists: '  ✓ Actions may already open pull requests',
  logActionsPrsAllowed:
    '  ✓ Actions allowed to open pull requests (the DOI write-back is one of them)',
  logZenodoEnvExists:
    "  ✓ the 'zenodo-publish' environment already restricts its secrets to v* tags",
  logZenodoEnvCreated:
    "  ✓ created the 'zenodo-publish' environment: only v* tags may use its secrets",
  logMainEnvExists: (env: string): string =>
    `  ✓ the '${env}' environment already restricts its secrets to main`,
  logMainEnvCreated: (env: string): string =>
    `  ✓ created the '${env}' environment: only main may use its secrets`,
  logSecretSet: (name: string, env: string): string => `  ✓ secret ${name} set on '${env}'`,
  logRepoSecretDeleted: (name: string): string =>
    `  ✓ deleted the repository secret ${name}; it is set on its environments now`,
  logSiteAdded: (siteUrl: string): string => `  ✓ journal website added: ${siteUrl}`,
  logStepFailed: (step: string, why: string): string => `  ✗ ${step} failed: ${why}`,
  logRunbookLine: (line: string): string => `  → ${line}`,
  logPartial: (steps: string): string =>
    `  ! this run is incomplete; failed steps: ${steps}. What to do about each is in the ` +
    'runbook above.',

  // the commit that puts the starter files on main
  seedCommitMessage: 'Initial files from oak bootstrap',

  // the pull request that `--from` opens
  ingestCommitMessage: (from: string): string =>
    `Submission from ${from}\n\nOriginal repo: ${from}`,
  ingestPrTitle: (owner: string): string => `Submission: ${owner}`,
  ingestPrBody: (from: string): string =>
    `Original repo: ${from}\n\n---\n\n*Opened by \`oak bootstrap paper --from\`.*`,

  // the runbook (what to do once the command has finished)
  runbookSecrets: (repo: string, missing: string): string =>
    `Set the remaining secrets on their environments at https://github.com/${repo}/settings/environments : ` +
    missing +
    '. Until they are set, CI deposits nothing to Zenodo (ZENODO_TOKEN*) and live ' +
    'pull-request previews (CLOUDFLARE_*) are skipped; everything else works, and a preview ' +
    'falls back to a downloadable copy of the built site. The Zenodo tokens are optional: ' +
    'Zenodo ignores token scopes, so a journal can keep them off GitHub and deposit from an ' +
    `editor's computer. ${docsUrl(DOCS.publishFromTerminal)}`,

  runbookRepoSecrets: (repo: string, names: string): string =>
    `${names} is still a repository secret on ${repo}, which a workflow on any branch can read. ` +
    `Re-run with its value: it lands on its environments and the re-run deletes this copy.`,

  runbookStepFailed: (repo: string, step: string, why: string): string =>
    `The '${step}' step failed (${why}); ${repo} keeps everything else this run set. Fix the ` +
    `cause and re-run the same command: steps that already succeeded are skipped.`,

  runbookFillPaper: (repo: string): string =>
    `Next: in a pull request to https://github.com/${repo}, fill in myst.yml: project.id ` +
    `(unique in the journal, in the shape its id_pattern asks for), the title and the authors. ` +
    `Until the id is set the Journal checks fail and GitHub Pages is not deployed.`,

  actionsPrsOrgBlocked: (org: string): string =>
    `the organisation ${org} does not let GitHub Actions open pull requests; an owner of ${org} ` +
    `turns on "Allow GitHub Actions to create and approve pull requests" at ` +
    `https://github.com/organizations/${org}/settings/actions`,

  runbookForkApproval:
    `Until someone has had a pull request merged, GitHub asks an editor to approve the workflow ` +
    `runs of each push to their pull requests from a fork: one click in the repo's Actions tab. ` +
    `Members of the repo's organisation are not asked. There is no way to switch this off.`,

  // Authors work from a fork, so oak invites no one.
  runbookAuthorAccess: (repo: string): string =>
    `Authors work from a fork of ${repo}; there is nothing to set up. To give an author push ` +
    `access instead: gh api -X PUT repos/${repo}/collaborators/<github-user> -f permission=push ` +
    `(they can then push branches here; main still needs a pull request and only editors can ` +
    `create v* tags).`,

  runbookStartHere: `Next: clone the repo and edit journal.yml and brand/. See ${docsUrl(DOCS.journalStart)}`,

  runbookSite: (siteUrl: string): string =>
    `The website goes live at ${siteUrl} a few minutes after the first "Journal site" run ` +
    'finishes (Actions tab).',
};

// ── oak upgrade ──

export const upgrade = {
  missingTarget: 'oak upgrade: pass --paper <dir> or --repo <owner/name>',

  notAPaperRepo: (pinsRel: string): string => `no engine_repo in ${pinsRel}. Is this a paper repo?`,

  upToDate: (target: string, engineRepo: string, targetGiven: boolean): string =>
    `up to date at ${target}${targetGiven ? '' : ` (the newest release of ${engineRepo}; no --to given)`}; no pull request.`,

  pinAhead: (pin: string, target: string, engineRepo: string): string =>
    `kept ${pin}: it is newer than ${target} (the newest release of ${engineRepo}); no pull ` +
    `request. Pass --to <tag> to move it.`,

  badTarget: (target: string, engineRepo: string, targetGiven: boolean): string =>
    `oak upgrade: ${targetGiven ? '--to' : `the newest release of ${engineRepo}`} is ` +
    `${JSON.stringify(target.slice(0, 60))}, not a release tag like v1.2.3 or v1.2.3-dev.4; ` +
    `nothing was changed.`,

  /** GitHub answered 404 for `releases/latest`. */
  noStableRelease: (engineRepo: string): string =>
    `oak upgrade: GitHub found no stable release on ${engineRepo} (or no such repo visible to ` +
    `gh); nothing was changed. Pass --to <tag> to name one; pre-releases are excluded from ` +
    `"latest" on purpose, since a dev tag can be deleted.`,

  releaseLookupFailed: (engineRepo: string, why: string): string =>
    `oak upgrade: could not look up the newest release of ${engineRepo} (${why}); nothing was ` +
    `changed. Check the network and \`gh auth status\`, or pass --to <tag>.`,

  /** The newest release's `conformance.json` does not say `ok`. */
  latestNotPassed: (engineRepo: string, tag: string, status: string): string =>
    `${engineRepo}'s newest release ${tag} has conformance ${JSON.stringify(status.slice(0, 40))}, ` +
    `not ok, so oak upgrade does not pick it; nothing was changed. Pass --to <tag> to name a ` +
    `release.`,

  /** `--files-only` would keep a pin that the engine action refuses. */
  badPin: (pin: string, commit: string): string =>
    `oak upgrade: pins.yml pins ${JSON.stringify(pin.slice(0, 60))} at commit ` +
    `${JSON.stringify(commit.slice(0, 60))}, not a release tag like v1.2.3 with its full commit ` +
    `hash, and --files-only leaves it; nothing was changed. Run it without --files-only, which ` +
    `writes both.`,

  /** The target's minimum is not an engine version. */
  badMinimum: (min: string, target: string): string =>
    `oak upgrade: launchers-metadata.yml at ${target} names min_engine_version ${JSON.stringify(min.slice(0, 60))}, ` +
    `which this oak cannot compare with a version; nothing was changed. Pass --to <tag> naming ` +
    `a newer release.`,

  /** The pin this run leaves is older than the workflows it leaves need. */
  belowMinimum: (pin: string, min: string, filesOnly: boolean): string =>
    `oak upgrade: the workflows need engine ${min} or newer, and this run would leave ` +
    `pins.yml at ${pin}; nothing was changed. ` +
    (filesOnly
      ? `Run it without --files-only, which moves the version too.`
      : `Pass --to <tag> naming ${min} or newer.`),

  planHeader: (repoRoot: string, target: string): string => `upgrade ${repoRoot} → ${target}`,
  planTarget: (target: string, engineRepo: string, targetGiven: boolean): string =>
    `  engine version : ${target}${
      targetGiven
        ? ' (--to)'
        : `: the newest release of ${engineRepo} right now, no --to given (pass --to <tag> to pick one)`
    }`,
  planBumpVersion: (from: string, target: string): string =>
    `  ○ set the engine version and its commit in pins.yml: ${from || '(unset)'} → ${target}`,
  planCommitMoved: (target: string, from: string, to: string): string =>
    `  ⚠ ${target} now points at commit ${to.slice(0, 12)}, not ${from.slice(0, 12)} as pinned: ` +
    `the tag moved. Pin the new commit only if you know why it moved.`,
  planResync: (count: number, target: string, files: string): string =>
    `  ○ restore ${count} engine-managed file(s) that no longer match the ${target} template: ${files}`,
  planFilesMatch: (target: string): string =>
    `  ✓ the engine-managed files already match ${target}`,
  planAsPr:
    '  ○ all of the above goes up as a pull request for you to review; nothing is pushed to main',

  logPrOpened: (url: string): string => `opened upgrade PR ${url}`,
  logPrUpdated: (url: string): string => `updated upgrade PR ${url}`,
  logPrCurrent: (url: string): string => `upgrade PR ${url} already has these changes`,

  prTitle: (target: string): string => `Upgrade engine to ${target}`,
  prBodyHeader: (target: string): string => `Moves this repo to engine \`${target}\`.`,
  prBodyVersion: (target: string, commit: string): string =>
    `- sets \`engine_version\` → \`${target}\` and \`engine_commit\` → \`${commit}\` in ` +
    `\`.github/actions/engine/pins.yml\``,
  prBodyFiles: (target: string): string =>
    `- restores these engine-managed files to their ${target} version (a code owner must approve changes under \`.github/\`):`,
  planExtraFiles: (extra: string[]): string =>
    `  ! ${extra.length} file(s) under .github/ that this engine version does not ship: ` +
    `${extra.join(', ')}. Left alone. If one is a workflow a past engine shipped and has ` +
    `since retired, it is still running: delete it by hand.`,

  prBodyExtra: (target: string): string =>
    `Not touched, but worth a look: these live under \`.github/\` and are not part of ${target}. ` +
    `A retired engine workflow left here keeps running.`,

  prBodyFooter: '_Opened by `oak upgrade`. Review the preview build before merging._',
};

// ── oak clean ──

/** A size for a person, in kB, MB or GB. */
export function bytes(n: number): string {
  if (n < 1e6) return `${Math.ceil(n / 1e3)} kB`;
  if (n < 1e9) return `${(n / 1e6).toFixed(1)} MB`;
  return `${(n / 1e9).toFixed(1)} GB`;
}

export const clean = {
  noClones: (dir: string): string => `oak clean: no clones kept by oak release in ${dir}`,
  cacheKept: (dir: string, n: number): string =>
    `oak clean: ${dir} uses ${bytes(n)} for pinned oak versions; --cache removes it`,
  planHeader: 'oak clean will remove:',
  planClone: (path: string, n: number): string => `  ${path}: ${bytes(n)}`,
  planCache: (dir: string, n: number): string =>
    `  ${dir}: the pinned oak versions, ${bytes(n)}; the next command fetches them again (--cache)`,
  done: (clones: number, cache: boolean, n: number): string =>
    `oak clean: removed ${clones} ${clones === 1 ? 'clone' : 'clones'}` +
    `${cache ? ' and the pinned oak versions' : ''}, ${bytes(n)}`,
};

// ── oak build, oak start ──

/** The commands that find a journal repo the way `oak build` does. */
export type JournalVerb =
  | 'build'
  | 'start'
  | 'validate'
  | 'release reserve-doi'
  | 'release deposit'
  | 'release status'
  | 'deploy-preview';

/** What `--no-journal` gives each command, for {@link build.noJournal}. */
const WITHOUT_JOURNAL: Record<JournalVerb, string> = {
  build: 'an unbranded build',
  start: 'an unbranded preview',
  validate: 'a bare, engine-only check',
  'release reserve-doi': "a DOI reserved without the journal's Zenodo settings",
  'release deposit': "a deposit without the journal's Zenodo settings",
  'release status': "the deposit metadata without the journal's Zenodo settings",
  'deploy-preview': "a preview without the journal's settings",
};

/** A template URL that myst cannot fetch, and what to write (`unfetchableTemplateUrl` in
 *  compose.ts). */
function templateUnfetchable(value: string, fix: string | undefined): string {
  return (
    `typst template "${value}" cannot be fetched: myst downloads a template URL only when it ` +
    `ends in .zip or .git (a .git URL at its main branch). Use ` +
    `${fix ?? "a commit's zip, https://github.com/<owner>/<repo>/archive/<sha>.zip"}`
  );
}

export const build = {
  done: (id: string): string => `oak build: done (id=${id})`,
  placeholder:
    'oak build: project.id in myst.yml is still the template placeholder; GitHub Pages is not ' +
    'deployed until it is set',
  finishFailed: (why: string): string =>
    `oak build: the site was built, but preparing it for upload failed (${why})`,
  /** Exports that myst did not write (`runBuild`). `reason` is myst's first error, which may belong
   *  to another export. */
  exportFailed: (
    missing: Array<{ id?: string; format: string; output: string }>,
    reason: string | undefined,
  ): string => {
    const which = missing.length
      ? missing.map((e) => `the ${e.format} export${e.id ? ` "${e.id}"` : ''} (${e.output})`)
      : ['an export'];
    return (
      `oak build: myst could not write ${which.join(', ')}.\n` +
      (reason ? `myst's error: ${reason}` : 'myst reported no error; see its log above.')
    );
  },
  /** The chosen typst template is a URL that myst cannot fetch (`runBuild`). */
  templateUnfetchable: (value: string, fix: string | undefined): string =>
    `oak build: the ${templateUnfetchable(value, fix)}`,
  /** oak's install lacks `templates/typst`, which every release and npm package ships. */
  noEngineTypstTemplate: (dir: string): string =>
    `oak build: oak's typst template is missing (${dir}). Reinstall oak, or run it from a full ` +
    `checkout.`,

  /** `oak build` in the journal repo, whose myst.yml is the website (cli.ts `isJournalRepo`). */
  inJournalRepo: (root: string): string =>
    `oak build: ${root} is the journal repo, not a paper. Its journal.yml has the journal's ` +
    `settings and its myst.yml is the journal website; there is no manuscript here to build.\n` +
    `Every push to main runs the "Journal site" workflow, which builds the website and ` +
    `publishes it to GitHub Pages. To look at it before you push, run \`npm install\` once in ` +
    `this repo and then \`oak start\`.\n` +
    `To build a paper, run oak build inside that paper's checkout, or pass ` +
    `--paper <path to the paper>.\n` +
    `What this repo is for: ${docsUrl(DOCS.journalStart)}`,

  /** The paper's `project.options.oaktree-sapling.edition` is missing. */
  missingEdition: (mystPath: string): string =>
    `oak: ${mystPath} has no edition. Add the \`edition:\` line back under ` +
    `\`project.options.oaktree-sapling\` (\`oak bootstrap paper\` writes it when it creates a ` +
    `paper).\nIt names which of the journal's editions this paper appears in; the ids are the ` +
    `filenames under editions/ in the journal repo.`,

  /** No `pins.yml`, or no `engine_version` in it. */
  missingEngineVersion: (paperRoot: string): string =>
    `oak: no engine version for the paper at ${paperRoot}: .github/actions/engine/pins.yml is ` +
    `missing or has no \`engine_version:\`. \`oak bootstrap paper\` writes it with ` +
    `\`engine_commit:\`, and \`oak upgrade\` changes both.`,

  badEngineVersion: (got: string, pinsPath: string): string =>
    `engine_version is ${JSON.stringify(got.slice(0, 60))} in ${pinsPath}. Pin a release tag ` +
    `like v1.2.3 or v1.2.3-dev.4, as the paper's CI does; \`oak upgrade\` sets one.`,

  badEdition: (got: string, mystPath: string): string =>
    `project.options.oaktree-sapling.edition is ${JSON.stringify(got.slice(0, 40))} in ${mystPath}. ` +
    `It names a file (editions/<edition>.yml), so it must be a plain name: letters, digits, . _ -`,
  /** No journal repo found: pins.yml names none (`journal_repo: .` or absent, which means the
   *  same) and no journal.yml sits beside the paper. */
  noJournal: (verb: JournalVerb, paperRoot: string): string =>
    `oak ${verb}: no journal repo found. .github/actions/engine/pins.yml names none ` +
    `(\`journal_repo: "."\` means the journal.yml sits in this repo), and there is no ` +
    `journal.yml at ${paperRoot}.\n` +
    `Set journal_repo in pins.yml to the journal's owner/repo (\`oak bootstrap paper ` +
    `--journal\` writes it), or pass --journal <path to a clone of the journal> or ` +
    `--no-journal for ` +
    `${WITHOUT_JOURNAL[verb]}. ` +
    `See ${docsUrl(DOCS.paperJournalLink)}`,

  /** Where a local run without `--journal` got the journal settings ({@link JournalCache}). */
  journalCache: (verb: JournalVerb, journalRepo: string, cache: JournalCache): string => {
    const head = `oak ${verb}: `;
    switch (cache.state) {
      case 'cloned':
        return (
          `${head}using the journal settings from ${journalRepo} (journal_repo in pins.yml), cloned ` +
          `to ${cache.root}. Pass --journal <path> to use a local clone.`
        );
      case 'updated':
        return `${head}using the journal settings from ${journalRepo}, updated just now in ${cache.root}.`;
      case 'reused':
        return (
          `${head}reusing the journal settings from ${journalRepo} fetched ${age(cache.ageMs)} ago ` +
          `(${cache.root}); delete that folder to fetch them now.`
        );
      case 'stale':
        return (
          `${head}could not update the journal settings from ${journalRepo} (${cache.why}); using ` +
          `the copy fetched ${age(cache.ageMs)} ago in ${cache.root}.`
        );
    }
  },

  journalNotFound: (verb: JournalVerb, path: string): string =>
    `oak ${verb}: --journal ${path} has no journal.yml. Pass the folder of a clone of the journal.`,

  journalCloneFailed: (verb: JournalVerb, journalRepo: string, why: string): string =>
    `oak ${verb}: could not clone the journal ${journalRepo} named in .github/actions/engine/pins.yml ` +
    `(${why}). Pass --journal <path to a clone of the journal>, or --no-journal to go ` +
    `without its settings. See ${docsUrl(DOCS.paperPreviewLocally)}`,

  preflightFailed: (findings: string): string =>
    `oak build: pre-flight validation failed:\n${findings}`,

  /** The edition that the paper declares differs from the merged config's: an extended layer
   *  overrides `project.options`. */
  coordinateMismatch: (edition: string, resolvedEdition: string): string =>
    `options.oaktree-sapling mismatch: the paper's myst.yml has {edition:${edition}} but the ` +
    `merged config has {edition:${resolvedEdition}}. ` +
    `An extended config is likely overriding project.options.`,

  coordinateMissingFromResolved:
    'project.options["oaktree-sapling"] missing from the resolved myst config',

  // compose's warnings, printed by build, start and validate
  noJournalWarning:
    "--no-journal: built without the journal's settings, so the edition and the branding " +
    "(logo, watermark) are left out; the paper's CI builds with them.",
  noTypstExport:
    'no typst export in the resolved config, so no PDF is built and there is nothing to ' +
    'deposit on Zenodo.',
  /** The label of the PDF download on the paper's website. */
  pdfDownloadTitle: 'PDF export',

  /** The header comment of myst.oak.yml; each line follows a `#`. */
  derivedBanner:
    ' Written by `oak build`, `oak validate` and `oak start`: do not edit or commit it.\n' +
    ' It is your myst.yml combined with the engine, edition and brand settings.\n' +
    ' Rewritten on every run; safe to delete.',
};

/** zod's messages for the values oak reads from myst.yml, journal.yml and pins.yml (schema.ts). */
export const schema = {
  editionId: 'must be a plain name (letters, digits, . _ -)',
  paperLinkOption:
    'must be a myst.yml option name: lowercase letters, digits and _, starting with a letter',
  paperLinkRelation:
    'must be a DataCite relation as Zenodo spells it, such as isSupplementedBy. See ' +
    docsUrl(DOCS.fileJournalYml),
};

export const start = {
  composed: (root: string, journalRoot: string | null, hasPdf: boolean): string =>
    `oak start: previewing ${root} with ${journalRoot ? `the journal settings in ${journalRoot}` : 'no journal settings (--no-journal): unbranded, engine defaults only'}.\n` +
    `This is the same config the paper's CI builds; myst reads myst.oak.yml, composed just now ` +
    `from your myst.yml. Edit myst.yml as usual; oak rewrites myst.oak.yml when you save it.\n` +
    (hasPdf
      ? `The PDF download serves the PDF from the last \`oak build\`; run it again to update it.\n`
      : `The preview has no PDF download until \`oak build\` makes the PDF.\n`) +
    `Press Ctrl-C to stop.`,

  journalSite: (root: string): string =>
    `oak start: ${root} is the journal repo, so this is a plain myst preview of the journal ` +
    `website; nothing to compose, no engine settings involved.\n` +
    `If the paper gallery is missing, run \`npm install\` in this repo first: the gallery plugin ` +
    `needs it.\n` +
    `Press Ctrl-C to stop.`,

  /** A journal website with a package.json and no node_modules: the gallery plugin's imports
   *  would fail to resolve. */
  siteNotInstalled: (root: string): string =>
    `oak start: ${root} has a package.json but no node_modules, so the paper gallery cannot ` +
    `load. Run \`npm install\` in this repo once, then \`oak start\` again.`,

  recomposed: 'oak start: myst.yml changed; recomposed, the preview will reload.',

  pdfAdded: 'oak start: the PDF is built; the preview now offers it for download.',

  pdfGone: 'oak start: the PDF was deleted; the preview offers no download until `oak build` runs.',

  recomposeFailed: (message: string): string =>
    `oak start: myst.yml changed but could not be composed, so the preview is still showing the ` +
    `previous version: ${message}`,
};

/** `oak build`, `validate`, `start` and `release` handing the command to the oak version that
 *  the paper pins, and `oak bootstrap` to the one that `--engine-version` names. */
export const pinned = {
  running: (
    verb: HandoffVerb,
    pin: PinnedEngine,
    source: PinSource,
    dir: string,
    current: string,
  ): string =>
    `oak ${verb}: running oak ${pin.version} from ${pin.engineRepo}, the version ` +
    `${source.kind === 'paper' ? 'pins.yml pins' : '--engine-version names'} (${dir}). Set ` +
    `OAK_USE_RUNNING=1 to run this oak (${current}).`,

  downloading: (verb: HandoffVerb, pin: PinnedEngine, dir: string): string =>
    `oak ${verb}: downloading oak ${pin.version} from ${pin.engineRepo} into ${dir}.`,

  otherRepo: (
    verb: HandoffVerb,
    pin: PinnedEngine,
    source: PinSource,
    defaultRepo: string,
  ): string =>
    `oak ${verb}: this runs oak ${pin.version} from ${pin.engineRepo} ` +
    `(${source.kind === 'paper' ? 'engine_repo in pins.yml' : '--engine-repo'}), not from ` +
    `${defaultRepo}. Fetching it runs that repository's code on this machine.`,

  badVersion: (verb: HandoffVerb, got: string, where: string): string =>
    `oak ${verb}: the oak version in ${where} is ${JSON.stringify(got.slice(0, 60))}; pin a ` +
    `release tag like v1.2.3 or v1.2.3-dev.4.`,

  badCommit: (verb: HandoffVerb, got: string, pinsPath: string): string =>
    `oak ${verb}: engine_commit in ${pinsPath} is ${JSON.stringify(got.slice(0, 60))}, not a ` +
    `full commit hash. Run oak upgrade, which writes the version and its commit together.`,

  commitMismatch: (verb: HandoffVerb, pin: PinnedEngine, head: string, dir: string): string =>
    `oak ${verb}: ${pin.engineRepo} ${pin.version} is commit ${head.slice(0, 12)} in ${dir}, and ` +
    `pins.yml pins ${String(pin.commit).slice(0, 12)}: the tag moved after the pin was written, ` +
    `or the cached copy is out of date. Delete ${dir} and run again; if it still differs, tell ` +
    `the journal's editors.`,

  belowReleaseMin: (verb: HandoffVerb, got: string, min: string): string =>
    `oak ${verb}: pins.yml pins oak ${got}, and oak ${verb} needs ${min} or later, since older ` +
    `ones can build the paper beside the Zenodo token. Run oak upgrade on the paper repo, ` +
    `merge its pull request, and push a new tag.`,

  badRepo: (verb: HandoffVerb, got: string, source: PinSource): string =>
    `oak ${verb}: ${
      source.kind === 'paper' ? `engine_repo in ${source.pinsPath ?? 'pins.yml'}` : '--engine-repo'
    } must be owner/name, not ${JSON.stringify(got.slice(0, 60))}.`,

  fetchFailed: (verb: HandoffVerb, pin: PinnedEngine, source: PinSource, why: string): string =>
    `oak ${verb}: could not fetch oak ${pin.version} from ${pin.engineRepo} (${why}). Check ` +
    `${source.kind === 'paper' ? 'engine_version in pins.yml' : '--engine-version'}, or set ` +
    `OAK_USE_RUNNING=1 to run this oak.`,

  noBuild: (verb: HandoffVerb, pin: PinnedEngine, source: PinSource, dir: string): string =>
    `oak ${verb}: ${pin.engineRepo} ${pin.version} has no build (no dist/cli.cjs in ${dir}); ` +
    `${source.kind === 'paper' ? 'pin a release tag in pins.yml' : 'name a release tag'}.`,
};

// ── oak validate ──

export const validate = {
  /** `oak validate` in the journal repo, as {@link build.inJournalRepo}. */
  inJournalRepo: (root: string): string =>
    `oak validate: ${root} is the journal repo, not a paper; journal.yml has the journal's ` +
    `settings, and there is no manuscript here to check. The journal's settings are checked by ` +
    `each paper's own build, which reads them.\n` +
    `Run oak validate inside a paper's checkout, or pass --paper <path to the paper>.`,

  verdict: (pass: boolean, counts: string[]): string =>
    `oak validate: ${pass ? 'PASS' : 'FAIL'}${counts.length ? ' (' + counts.join(', ') + ')' : ''}`,

  // layout / identity
  missingFile: (file: string): string => `missing required file "${file}" at the paper root`,
  strayMystYml: (path: string): string =>
    `extra myst.yml at "${path}": a paper repo has one, at its root`,
  idMissing: 'project.id is missing',

  // brand
  brandNoFavicon:
    'brand declares no favicon, so browser tabs show a default icon; set ' +
    '`favicon` in brand.yml (' +
    docsUrl(DOCS.branding) +
    ')',
  brandFaviconUnresolved: (favicon: string): string =>
    `brand favicon "${favicon}" does not resolve to a file`,
  brandNoWatermark:
    'brand declares no watermark image (project.options.logo in brand.yml): the PDF renders ' +
    'without one (' +
    docsUrl(DOCS.pdfLogo) +
    ')',
  brandWatermarkIsUrl: (logo: string): string =>
    `brand watermark "${logo}" is a URL: the PDF renderer cannot fetch it, so it must be a file committed in the journal repo`,
  brandWatermarkUnresolved: (logo: string): string =>
    `brand typst watermark "${logo}" does not resolve to a file`,

  // how the run happened: notes, which never fail the check
  noteUncomposed:
    "checked the paper's own myst.yml ONLY: the journal's settings were not available to this " +
    'run, so whatever the journal, its edition or its branding add (the cover image, the PDF ' +
    'export) was not checked here.',

  // the paper's id (checked against the journal's policy)
  journalMissing: (journalRoot: string): string =>
    `no journal.yml in ${journalRoot}, so the journal's own rules (the paper id policy and the ` +
    `editorial checks) could not be loaded and nothing was enforced. Point --journal at the ` +
    `journal repo, or pass --no-journal to validate the paper on its own.`,
  idNoPattern:
    "journal.yml sets no id_pattern, so paper ids are checked only against the engine's own " +
    "template placeholder; set one to enforce the journal's own id convention: " +
    docsUrl(DOCS.idPattern),
  idPlaceholder: (id: string): string =>
    `paper id "${id}" is the template placeholder; every paper needs a fresh unique id: ` +
    `${docsUrl(DOCS.idPattern)}`,
  idNotFileName: (id: string): string =>
    `paper id ${JSON.stringify(id.slice(0, 60))} names the paper's PDF, so it may use only ` +
    `letters, digits, ".", "_" and "-", starting with a letter or digit: ${docsUrl(DOCS.idPattern)}`,
  idPatternMismatch: (id: string, pattern: string): string =>
    `paper id "${id}" does not match the journal id pattern /${pattern}/: ` +
    `${docsUrl(DOCS.idPattern)}`,
  idRegistryUnavailable: (id: string): string =>
    `no paper list (registry/papers.yml in the journal repo), so paper id "${id}" was not ` +
    `checked against the journal's other papers`,
  idMaybeOwnEntry: (id: string, repo: string): string =>
    `paper id "${id}" is registered to ${repo}, and oak cannot tell which repo this paper is, ` +
    `so it may be this paper's own entry; pass --repo <owner/name> to check`,
  idTaken: (id: string, repo: string): string => `paper id "${id}" already registered to ${repo}`,
  idRegistryMismatch: (registeredId: string, id: string): string =>
    `registry/papers.yml lists this repository as paper "${registeredId}", but myst.yml has ` +
    `project.id "${id}"; change one so they match`,
  registryNotList:
    'registry/papers.yml is not a list of entries, so paper ids were not checked against it: ' +
    docsUrl(DOCS.fileRegistry),
  registryLocationSkipped: (label: string, hint?: string): string =>
    `registry/papers.yml entry "${label}" has a location oak cannot read, so the id checks ` +
    `skipped it; ` +
    (hint
      ? `write "location: ${hint}"`
      : 'write "owner/name" for a GitHub repository or "./path" for a folder in the journal ' +
        'repository'),
  registryEntrySkipped: (label: string): string =>
    `registry/papers.yml entry "${label}" is not a valid entry, so the id checks skipped it: ` +
    docsUrl(DOCS.fileRegistry),

  // thumbnail / typst template hygiene
  thumbnailUnresolved: (thumbnail: string): string =>
    `thumbnail "${thumbnail}" does not resolve to a file under the paper root; the ` +
    `paper will ship with NO thumbnail (a declared thumbnail disables myst's ` +
    `first-image fallback) and its gallery card renders blank`,
  journalStampSet:
    `myst.yml sets project.options.oaktree-sapling.journal, which oak writes itself when it ` +
    `builds. Remove it from myst.yml.`,
  templateOverride: (authorTemplate: string, journalTemplate?: string): string =>
    `this paper declares its own typst template ("${authorTemplate}"), overriding ` +
    (journalTemplate ? `the journal's ("${journalTemplate}").` : "oaktree-sapling's."),
  templateFloating: (layer: string, value: string): string =>
    `${layer} typst template "${value}" is not pinned, so the file it points to can change ` +
    `without this value changing. Prefer a commit's or a release's .zip URL, or a local path. ` +
    `(Published PDFs stay reproducible: the deposit archives the template used.)`,
  templateUnfetchable: (layer: string, value: string, fix: string | undefined): string =>
    `${layer} ${templateUnfetchable(value, fix)}`,
  templateNameAmbiguous: (journalTemplate: string): string =>
    `journal.yml typst_template "${journalTemplate}" is being used as a myst template ` +
    `NAME, but "${journalTemplate}" also exists in the journal repo. If you meant the ` +
    `directory, write "./${journalTemplate}"; only ./ and ../ values are treated as paths. ` +
    `See ${docsUrl(DOCS.typstTemplate)}`,

  // the deposit folder
  depositCollision: (names: string[], reserved: string[]): string =>
    `deposit/ has ${names.map((n) => `"${n}"`).join(', ')}, which the engine writes into ` +
    `every deposit itself; the release would refuse to publish. Rename them: ` +
    `${reserved.join(', ')} are the engine's.`,

  // the extends layers must not declare the same key
  layerExtendsUnreadable: (refs: string): string =>
    `extends layers point at ${refs}, which cannot be read from this checkout, so the keys ` +
    'they declare could not be checked for clashes; extend a local path, or move those keys ' +
    'into the layer itself.',
  layersOverlap: (clashes: string): string =>
    `extends layers declare overlapping keys: ${clashes}; move each key to one layer.`,

  // a run that could not compose
  composeFailed: (failure: string): string =>
    `myst.oak.yml could not be composed: ${failure.replace(/\.$/, '')}. The other checks run ` +
    `once myst.oak.yml can be composed.`,

  editorialLoadFailed: (message: string): string =>
    `could not load the paper project for editorial checks: ${message}`,
  needsBuildArtifacts: 'requires build artifacts; run `oak build` first',
};

// ── Pull request comments and the Check Run ──

/** The hidden first line of a comment oak edits in place. `realGhPr.sticky` (gh.ts) finds the
 *  comment by it, so it must not change. */
export function stickyMarker(header: string): string {
  return `<!-- oak-sticky: ${header} -->`;
}

export const pr = {
  previewDeployed: (url: string, diffUrl?: string): string =>
    [
      '**Preview deployed** 🚀',
      '',
      `${url}`,
      '',
      ...(diffUrl
        ? [`Changes compared with the published paper, side by side: ${diffUrl}`, '']
        : []),
      '_Updated on every push to this pull request._',
    ].join('\n'),

  previewArtifact: (runUrl: string, reason: string): string =>
    [
      '**Preview build ready** 📦',
      '',
      'No Cloudflare preview is configured, so the built site is attached to its "Build paper" run as',
      `the **paper-build** artifact; open the run and scroll to **Artifacts**: ${runUrl}`,
      '',
      `_(${reason}.)_`,
    ].join('\n'),

  checksHeadline: (pass: boolean, title: string): string =>
    `### ${pass ? '✅' : '❌'} ${pass ? 'Journal checks passed' : 'Journal checks failed'}: ${title}`,
  checksFooter: `[What these checks are](${docsUrl(DOCS.checks)}) · _Updated on every push to this pull request._`,
  checkRunTitle: (passed: number, failed: number, warnings: number): string =>
    `${passed} passed, ${failed} failed` +
    (warnings ? `, ${warnings} warning${warnings === 1 ? '' : 's'}` : ''),
  checkRunTitleGatedTouched: (title: string): string => `⚠️ CI workflows modified: ${title}`,
  checkRunTitleGatedUnlisted: (title: string): string =>
    `⚠️ CI workflows may be modified: ${title}`,
  unknownCheckId: (id: string): string =>
    id.endsWith('.mjs')
      ? `unknown check id "${id}"; a check file's path starts with ./, as in ` +
        `"./${id.replace(/^\/+/, '')}": ` +
        `${docsUrl(DOCS.checksJournal)}`
      : `unknown check id "${id}"; the ids journal.yml can list, and how to change the set: ` +
        `${docsUrl(DOCS.checksChanging)}`,
  checkThrew: (message: string): string =>
    `the check stopped with an error: ${message.replace(/\.$/, '')}. See ` +
    `${docsUrl(DOCS.checksChanging)}`,
  checkTimedOut: (seconds: number): string =>
    `the check did not finish within ${seconds} seconds, so oak stopped waiting for it. See ` +
    `${docsUrl(DOCS.checksJournal)}`,
  checkOptionsIgnored: (problems: string[]): string =>
    `the check ran without some of its options: ${problems.join('; ')}. Fix them in ` +
    `journal.yml: ${docsUrl(DOCS.checksChanging)}`,
  checkOptionsInvalid: (problems: string[]): string =>
    `the check's options are wrong: ${problems.join('; ')}. Fix them in journal.yml: ` +
    `${docsUrl(DOCS.checksChanging)}`,

  // the journal's check files; the row already names the file
  checkFileOutside:
    `the check file is outside the journal repository; write a path that starts with ./ and ` +
    `stays inside it: ${docsUrl(DOCS.checksJournal)}`,
  checkFileNotMjs:
    `a check file ends in .mjs; rename it and its entry in journal.yml: ` +
    `${docsUrl(DOCS.checksJournal)}`,
  checkFileMissing: (path: string): string =>
    `no check file at ${path}; add it to the journal repository or fix the path in journal.yml: ` +
    `${docsUrl(DOCS.checksJournal)}`,
  checkFileImportFailed: (message: string): string =>
    `the check file did not load: ${message.replace(/\.$/, '')}. See ${docsUrl(DOCS.checksJournal)}`,
  checkFileNoValidate:
    `the check file has no default export with a validate function; export ` +
    `\`default { validate(paper, options) { ... } }\`: ${docsUrl(DOCS.checksJournal)}`,
  checkFileThrew: (message: string): string =>
    `the check stopped with an error: ${message.replace(/\.$/, '')}. See ` +
    `${docsUrl(DOCS.checksJournal)}`,
  checkFilePaperUnreadable: (message: string): string =>
    `the journal's check could not run: ${message.replace(/\.$/, '')}. ` +
    `Your paper is not the cause; raise this with the journal's editors`,
  checkFileBadResult: (field: string, problem: string): string =>
    `the check returned a result oak cannot read${field ? ` (at ${field})` : ''}: ` +
    `${problem.replace(/\.$/, '')}. ` +
    `See ${docsUrl(DOCS.checksJournal)}`,
  checkTableHeader: '| Check | Status | Detail |\n| --- | --- | --- |',
  checkTableRow: (id: string, status: string, optional: boolean, detail: string): string =>
    `| ${id} | ${status}${optional ? ' (optional)' : ''} | ${detail} |`,
  checkRunNote: (note: string): string => `> ⚠️ ${note}`,
  gatedMore: (n: number): string => `, +${n} more`,

  /** A pull request that edits the files the checks run from. A warning, never a failure:
   *  upgrade pull requests edit them too. */
  gatedWarning: (shown: string, more: string): string =>
    `> ⚠️ **This pull request changes the files that run the checks** (${shown}${more}). ` +
    `The results below come from its own copy of them, so they may not be the journal's ` +
    `checks. Unless this is an oak upgrade, an editor should read those changes before ` +
    `trusting the report.`,
  /** A pull request whose changed files GitHub did not list in full, so gated ones may hide. */
  gatedWarningUnlisted: (paths: string[]): string =>
    `> ⚠️ **GitHub did not list every file this pull request changes**, so it may change the ` +
    `files that run the checks (${paths.join(', ')}). An editor should read its changes to ` +
    `those files before trusting the report.`,
};

// ── oak release, oak deploy-preview, oak post-checks, oak conformance ──

export const workflow = {
  // release reserve-doi and status
  badRepoName: (source: string, got: string): string =>
    `${source} takes a GitHub repo as owner/name, not ${JSON.stringify(got.slice(0, 60))}.`,

  /** `why` is the reading error, which names journal.yml (yaml-io.ts `readJournalConfig`). */
  previewBadJournal: (why: string): string =>
    `${why} Until then the preview falls back to an artifact link; nothing else in this run ` +
    `depends on it`,

  postChecksBadReport: (path: string): string =>
    `${path} is not a checks report (no checkRun.conclusion). It comes from the ` +
    `pull_request job's artifact, which is truncated, corrupt or hostile; nothing was posted.`,

  previewBadPrNumber: (got: string): string =>
    `.pr-number is not a pull request number (${JSON.stringify(got.slice(0, 40))}). It ` +
    `comes from the build artifact, which is corrupt or hostile.`,
  badPaperDir: (got: string): string =>
    `the paper folder ${JSON.stringify(got.slice(0, 60))} is not a folder below the repo root ` +
    `(letters, digits, . _ - and /, no part starting with a dot). If it came from a build ` +
    `artifact, the artifact is corrupt or hostile.`,
  paperDirMismatch: (artifact: string, flagged: string): string =>
    `the build artifact names the paper ${artifact} but --paper is ${flagged}; refusing to ` +
    `post for either. Check the paper-dir the workflow passes.`,

  // the check on a pull request before a workflow posts to it
  prCheckNoRepo: (pr: string): string =>
    `cannot check pull request #${pr}: no repo. Pass --repo <owner/name> or set GITHUB_REPOSITORY.`,
  prCheckNoHead: (pr: string): string =>
    `cannot check pull request #${pr}: no commit to compare its head with. Pass ` +
    `--verified-head <sha> (a workflow_run run reads it from the event).`,
  prHeadMismatch: (pr: string, actual: string, built: string): string =>
    `pull request #${pr} heads at ${actual}, not at ${built}, the commit this run built; ` +
    `refusing to post. A newer push gets its own run.`,

  /** `verb` is `release` or one of its subcommands, such as `release deposit`. */
  noZenodoToken: (verb: string, sandbox: boolean): string =>
    sandbox
      ? `oak ${verb}: the sandbox needs ZENODO_TOKEN_SANDBOX or --token. A sandbox run never ` +
        'falls back to the production token.'
      : `oak ${verb}: no token. Set ZENODO_TOKEN or pass --token.`,
  depositNoRepo: 'oak release reserve-doi: pass --repo owner/repo (or set GITHUB_REPOSITORY)',
  depositBadGithubUrl: (mystPath: string, got: string): string =>
    `project.github in ${mystPath} is not a github.com repo URL ` +
    `(${JSON.stringify(got.slice(0, 80))}). Set it to https://github.com/<owner>/<repo>.`,
  depositNeedsNewVersion: (recordUrl: string): string =>
    `no unsubmitted Zenodo draft for this concept DOI. Open the record, click New version, ` +
    `then re-run the failed Deposit version job or run oak release again: ${recordUrl}`,
  depositNeedsNewVersionAnnotation: (recordUrl: string | undefined): string =>
    `::error title=Zenodo: editor must click 'New version'::No unsubmitted draft for this ` +
    `concept. Record: ${recordUrl ?? '(unavailable)'}`,
  depositTemplateBadName: (template: string): string =>
    `the build's myst.oak.yml names the typst template "${template}", which is neither a ` +
    `template directory nor a registry name (a name has no empty or ".." part and does not ` +
    `start with /), so the deposit does not archive it. Name a template directory, a URL, or ` +
    `a registry name in myst.yml and build again.`,
  depositTemplateMissing: (template: string, dir: string): string =>
    `typst template "${template}" resolves to ${dir}, which does not exist. The deposit ` +
    `archives the template the PDF was rendered with, since no other file contains it. Run the ` +
    `build in this working tree before depositing.`,
  depositTemplateElsewhere: (path: string): string =>
    `the build recorded the typst template at ${path}, which is not on this computer and not ` +
    `inside the build's engine or repository, so the deposit cannot archive it. Point myst.yml ` +
    `at a template inside the paper repo, a URL, or a registry name, and build again.`,
  depositNameCollision: (names: string[], reserved: readonly string[]): string =>
    `deposit/ has files named like the ones oak adds: ${names.join(', ')}. Rename them; oak ` +
    `adds ${reserved.join(', ')}.`,
  depositEngineNotReleased: (missing: string[]): string =>
    `engine.zip has no ${missing.join(', ')}, so the deposit could not render its own PDF ` +
    `again. This oak is not a released engine: deposit with a release tag.`,
  prepareDoiSet: (doi: string): string =>
    `project.doi is already ${doi}; oak release reserve-doi reserves a paper's first DOI only. A new ` +
    `version starts with New version on its Zenodo record.`,
  prepareNoDowngrade: (doi: string): string =>
    `project.doi is the production DOI ${doi}; refusing to replace it with a sandbox one.`,
  prepareDepositPublished: (conceptDoi: string): string =>
    `Zenodo already has a published deposit for this paper, with the concept DOI ` +
    `${conceptDoi}, so no new DOI was reserved. Copy that DOI into project.doi in myst.yml.`,
  /** The template's placeholder ORCID, left out of the deposit (zenodo.ts `buildMetadata`). */
  orcidPlaceholder: (name: string, orcid: string): string =>
    `the ORCID of ${name} (${orcid}) is the template's placeholder, so the deposit leaves it ` +
    `out. Fix it in myst.yml.`,
  /** `why` is mystmd's own message, which names the author. */
  orcidInvalid: (why: string): string =>
    `${why}. The deposit leaves this ORCID out. Fix it in myst.yml.`,
  /** A journal.yml `paper_links` entry whose paper option is not a web address. */
  paperLinkSkipped: (option: string, value: unknown): string => {
    const shown = typeof value === 'string' ? value : (JSON.stringify(value) ?? String(value));
    return (
      `project.options.${option} in myst.yml is not an http(s) address ` +
      `(${JSON.stringify(shown.slice(0, 80))}), so the deposit description leaves out ` +
      `that link. Fix it in myst.yml.`
    );
  },
  depositEditionMissing: (edition: string, path: string): string =>
    `myst.yml names the edition "${edition}", and the journal has no ${path}. Fix the edition ` +
    `in myst.yml.`,
  zenodoCommunityMissing: (slug: string): string =>
    `Zenodo has no community "${slug}", which journal.yml names as zenodo.community. Fix the ` +
    `name there; it is the last part of the community's address on Zenodo.`,
  zenodoCommunityLaterVersion: (slug: string): string =>
    `the record is not in the Zenodo community "${slug}", and Zenodo reviews a first version ` +
    `only. An editor can submit the published record to it on Zenodo.`,
  zenodoCommunitySkipped: (slug: string): string =>
    `--publish-without-review: the Zenodo community "${slug}" does not review this version. ` +
    `An editor can submit the record to it on Zenodo.`,
  depositReviewSubmitted:
    'the draft is submitted to a Zenodo community for review. Cancel that request on Zenodo, ' +
    'then run --publish-without-review again.',
  depositLicenceMissing:
    'the paper has no license. Set one, such as CC-BY-4.0, in myst.yml or the edition.',
  depositLicenceUnknown: (name: string | undefined): string =>
    `the paper's license "${name ?? ''}" is not a licence Zenodo knows. Set it to an SPDX id, ` +
    `such as CC-BY-4.0, in myst.yml or the edition.`,

  // oak release status, in its --json result
  statusNoDoi: 'no DOI in myst.yml yet: run oak release reserve-doi and merge its pull request',
  statusNoRecord: 'no Zenodo record matches the DOI',
  statusDoiIsProduction: (doi: string): string => `${doi} is a production DOI; drop --sandbox`,
  statusDoiIsSandbox: (doi: string): string => `${doi} is a sandbox DOI; add --sandbox`,
  uploadNoDoi:
    'project.doi missing; run oak release reserve-doi and merge its pull request before tagging.',
  uploadWrongEnvironment: (doiIsSandbox: boolean): string =>
    `project.doi is a ${doiIsSandbox ? 'sandbox' : 'production'} DOI, but this run talks to ` +
    `${doiIsSandbox ? 'production Zenodo' : 'the Zenodo sandbox'}.`,
  uploadBadTag: (tag: string): string =>
    `the tag must be a paper version like v1.2.3, not ${JSON.stringify(tag.slice(0, 40))}.`,
  uploadNoPdf: (pdf: string): string => `PDF not found: ${pdf}`,
  uploadNoId:
    "project.id missing from myst.yml; add the paper's id there, since the deposited PDF is named after it.",
  uploadNoGithub:
    'project.github missing from myst.yml. oak release reserve-doi writes it beside project.doi, ' +
    'as https://github.com/<owner>/<repo>; put it back.',
  uploadNoBuildContent:
    'no myst build output under _build/site/content, so the deposit description would have ' +
    'no abstract and overwrite one that does. Build this working tree before depositing.',
  uploadNoRecord: (doi: string): string =>
    `no Zenodo record matches ${doi}. Check that the token belongs to the account that owns it, ` +
    `and that the record was not deleted.`,
  uploadConceptMismatch: (doi: string, found: string): string =>
    `myst.yml names the concept DOI ${doi}, but the Zenodo record found for it belongs to ` +
    `${found}. Set project.doi in myst.yml to ${found}.`,
  uploadNoBucket:
    'the Zenodo draft came back with no file bucket URL, which its API always returns; Zenodo ' +
    'may have changed its API.',
  /** `repo` is GITHUB_REPOSITORY. */
  depositNoTokenInCi: (repo: string | undefined, sandbox: boolean): string =>
    `oak release reserve-doi: the zenodo-prepare environment has no ` +
    `${sandbox ? 'ZENODO_TOKEN_SANDBOX' : 'ZENODO_TOKEN'}. Set it there, or publish from your ` +
    `computer with oak release --repo ${repo ?? '<owner/repo>'} <vX.Y.Z>` +
    `${sandbox ? ' --sandbox' : ''}, which reserves the DOI too. ${docsUrl(DOCS.publishFromTerminal)}`,
  depositDoiPrNoGh: (conceptDoi: string): string =>
    `oak release reserve-doi: gh is not logged in, so no pull request was opened. myst.yml now has ` +
    `${conceptDoi}; commit it and open the pull request yourself.`,
  depositDoiPrOpened: (url: string): string => `oak release reserve-doi: opened DOI PR ${url}`,
  depositDoiPrStatusFailed: (message: string): string =>
    `oak release reserve-doi: could not mark the DOI PR's Journal checks as skipped (${message}). Does ` +
    `reserve-doi.yml grant statuses: write? Close and reopen the pull request to run them.`,
  depositDoiPrFailed: (message: string): string =>
    `oak release reserve-doi: DOI PR not opened (${message})`,

  // journal.zip: the journal commit the build recorded in myst.oak.yml
  depositJournalUnstamped:
    `myst.oak.yml does not say which journal commit the PDF was built from, so the deposit ` +
    `cannot archive it. Build this working tree with oak before depositing.`,
  depositJournalUncommitted:
    `the PDF was built from journal files that are not a commit of their own repo (local ` +
    `changes, a folder inside a larger repo, or not a git checkout), so the deposit cannot ` +
    `archive them. Build again from a clean clone of the journal repo.`,
  depositJournalNotGiven: (at: string): string =>
    `the PDF was built from the journal at ${at}. Pass --journal <a clone of that repo> so ` +
    `the deposit can archive it.`,
  depositJournalOtherRepo: (built: string, given: string): string =>
    `the PDF was built from the journal ${built}, but --journal is a clone of ${given}. Pass a ` +
    `clone of ${built}.`,
  depositJournalUnfetchable: (at: string, why: string): string =>
    `the journal commit the PDF was built from (${at}) could not be fetched (${why}). Re-run ` +
    `the whole workflow, so the build and the deposit read the same journal commit.`,

  /** The DOI pull request that `gh.openDoiPr` opens. GitHub starts no checks on a pull request
   *  that a workflow opens, so in Actions the body says why. */
  doiPrTitle: 'Reserve Zenodo DOI',
  doiCommitMessage: (conceptDoi: string): string => `chore: reserve Zenodo DOI ${conceptDoi}`,
  doiPrChecksSkipped:
    'Journal checks skipped: an automated change that writes only the reserved DOI',
  doiPrBody: (conceptDoi: string, byWorkflow: boolean): string =>
    [
      `Writes the reserved concept DOI \`${conceptDoi}\` into \`myst.yml\`. Merge before tagging.`,
      ...(byWorkflow
        ? [
            '',
            '<details>',
            '<summary>Why are the checks not running?</summary>',
            '',
            'GitHub starts no checks on a pull request that a workflow opens. This one changes only ' +
              'the DOI in `myst.yml`, so the workflow skipped the Journal checks, and the other ' +
              'checks are not needed to merge. If the Journal checks are missing, close and ' +
              'reopen this pull request to run them.',
            '',
            '</details>',
          ]
        : []),
    ].join('\n'),

  // release deposit
  releaseNoTag: 'oak release deposit: --tag vX.Y.Z is required',
  releaseBadTag: (tag: string): string =>
    `oak release deposit: --tag must be a paper version like v1.2.3, not ${JSON.stringify(tag.slice(0, 40))}.`,
  /** `verb` is `release deposit`. */
  noDoi: (verb: string): string =>
    `oak ${verb}: project.doi missing; run oak release reserve-doi and merge its pull request first.`,
  notZenodoDoi: (doi: string): string =>
    `project.doi ${doi} is not a Zenodo DOI; write it as 10.5281/zenodo.<id>, or ` +
    `10.5072/zenodo.<id> from the sandbox`,
  doiNotZenodo: (verb: string, doi: string): string => `oak ${verb}: ${workflow.notZenodoDoi(doi)}`,
  releaseNoPdf: 'oak release deposit: no PDF under _build/exports (did the typst export run?)',
  releasePostStepsFailed: (message: string): string =>
    `oak release deposit: uploading to the GitHub release or commenting failed (${message})`,
  releaseNoGh: (tag: string, dir: string): string =>
    `oak release deposit: gh is not logged in, so the files were not attached to the GitHub release ` +
    `and the commit got no comment. Run gh auth login, then gh release upload ${tag} ${dir}/*.`,
  releaseCommitComment: (url: string, published: boolean): string =>
    published ? `Zenodo record published: ${url}` : `Zenodo draft populated: ${url}`,
  releaseFailureIssue: (tag: string): string => `Zenodo publish failed for ${tag}`,
  /** The notes of the GitHub release that the deposit files are attached to. */
  releaseNotes: 'The files deposited on Zenodo for this version.',
  releaseFailureIssueFailed: (message: string): string =>
    `oak release deposit: the deposit failed, and opening the issue that says so failed too (${message})`,
  releaseNoTokenReason: 'no Zenodo token on GitHub',
  /** `repo` is GITHUB_REPOSITORY. */
  releaseNoTokenInCi: (repo: string | undefined, tag: string, sandbox: boolean): string =>
    `oak release deposit: the zenodo-publish environment has no ` +
    `${sandbox ? 'ZENODO_TOKEN_SANDBOX' : 'ZENODO_TOKEN'}, so this run deposits nothing. To ` +
    `deposit this build, run oak release --repo ${repo ?? '<owner/repo>'} ${tag} on your ` +
    `computer. ${docsUrl(DOCS.publishFromTerminal)}`,

  // release deposit: where the build comes from
  releaseNoOrigin: (paperRoot: string): string =>
    `oak release deposit: ${paperRoot} has no GitHub origin remote, so its Deposit version run cannot ` +
    `be found. Run it in a clone of the paper repo.`,
  releaseNoTagHere: (tag: string): string =>
    `oak release deposit: this clone has no tag ${tag}. Run git fetch --tags, then git checkout ${tag}.`,
  releaseNotAtTag: (tag: string, head: string): string =>
    `oak release deposit: HEAD is ${head.slice(0, 12)}, not ${tag}; the deposit archives HEAD. Run ` +
    `git checkout ${tag} first.`,
  releaseTrackedChanges: (tag: string): string =>
    `oak release deposit: this clone has changes to tracked files, and the deposit reads myst.yml from ` +
    `the working tree. Commit or discard them, so it matches ${tag}.`,
  releaseNoRun: (tag: string, repo: string): string =>
    `oak release deposit: no Deposit version run built ${tag} on ${repo}. Push the tag, or open the ` +
    `Actions tab to see why none started.`,
  releaseRunPending: (url: string): string =>
    `oak release deposit: the Deposit version run is still building; run this again once it finishes: ${url}`,
  /** `verb` is `release` or `release deposit`. */
  releaseRunFailed: (verb: string, url: string, conclusion: string): string =>
    `oak ${verb}: the Deposit version build ${conclusion === 'failure' ? 'failed' : `ended ${conclusion}`}, ` +
    `so there is nothing to deposit. Fix it and push a new tag: ${url}`,
  releaseCiFailed: (why: string): string =>
    `oak release deposit: could not get the build from GitHub (${why}). Check that gh is logged in ` +
    `with access to the repo.`,
  /** `verb` is `release` or `release deposit`. */
  releaseNoBuildJob: (verb: string, url: string, job: string): string =>
    `oak ${verb}: the Deposit version run has no ${job} job, so there is no build to deposit. ` +
    `Check that the paper's deposit-version.yml matches the engine's: ${url}`,
  releaseIncompleteBuild: (url: string, missing: string[]): string =>
    `oak release deposit: the build from the Deposit version run lacks ${missing.join(', ')}, so it ` +
    `cannot be deposited as it is. Check the run's build job and the paths its upload step ` +
    `lists: ${url}`,
  releaseFetched: (url: string): string => `oak release deposit: using the build from ${url}`,
  releaseNoBuild:
    `oak release deposit: --use-local-build deposits the build under _build. The provenance records this ` +
    `computer's platform and the typst on PATH as the build's. Build with oak build in a shell ` +
    `without the Zenodo token, since the build runs the paper's code. ` +
    docsUrl(DOCS.publishOwnBuild),
  releaseStaleBuild: (tag: string, files: string[]): string =>
    `oak release deposit: ${files.slice(0, 3).join(', ')}${files.length > 3 ? ` and ${files.length - 3} more` : ''} ` +
    `${files.length === 1 ? 'is' : 'are'} older than ${tag}'s commit, so ` +
    `${files.length === 1 ? 'it comes' : 'they come'} from an earlier build. Delete _build, ` +
    `run oak build at ${tag} in a shell without the Zenodo token, then run this again.`,

  // oak release from the terminal (release.ts `runRelease`)
  releaseNoTagList: (repo: string, tags: string[]): string =>
    `oak release: name the version to publish, as in oak release v1.2.3. ` +
    (tags.length
      ? `Tags on ${repo}: ${tags.slice(-20).join(', ')}${tags.length > 20 ? ` (the last 20 of ${tags.length})` : ''}.`
      : `${repo} has no v* tags yet.`),
  releaseNoRepo:
    'oak release: pass --repo owner/name, or run it in a clone of the paper repo, whose origin ' +
    'names the repo.',
  releaseStatusNeedsGh:
    'oak release status: --repo clones the repo with gh, which is not logged in; run gh auth ' +
    'login, or run it in a clone of the paper repo without --repo.',
  releaseStatusRepoAndPaper:
    'oak release status: --repo reads a clone of the repo, so it takes no --paper or --myst.',
  releaseNeedsGh:
    'oak release: gh is not logged in. oak release pushes, merges and tags on GitHub as you; ' +
    'run gh auth login, then run this again.',
  releaseUnknownWord: (word: string): string =>
    `oak release: ${JSON.stringify(word.slice(0, 40))} is neither a version like v1.2.3 nor a ` +
    `subcommand of oak release (reserve-doi, deposit, status).\n${seeHelp}`,
  releaseInActions:
    'oak release: publishing a version runs from the terminal; in GitHub Actions the workflows ' +
    'run its subcommands, oak release reserve-doi and oak release deposit.',
  releaseFlowInActions: (min: string): string =>
    `oak release: in GitHub Actions, oak release runs only its subcommands; this workflow predates oak ` +
    `${min}. Run oak upgrade on the paper repo and merge its pull request.`,
  releaseLocalBuildOnFlow:
    'oak release: --use-local-build is for oak release deposit alone, which never tags or merges: ' +
    'run oak release deposit --use-local-build --tag <vX.Y.Z> in a clone at the tag.',
  releaseTagOnFlow:
    'oak release: name the version as an argument, as in oak release v1.2.3. --tag belongs to ' +
    'oak release deposit alone.',
  releaseLocalBuildWithRepo:
    'oak release deposit: --use-local-build deposits this clone, at the tag, with its own _build, so it ' +
    'takes no --repo. Run it in the clone, or drop --use-local-build to deposit the CI build.',
  releaseCloneKept: (repo: string, dir: string): string =>
    `oak's temporary clone of ${repo} is kept at ${dir} to look into; delete it with oak clean`,
  releaseClonesRemoved: (dirs: string[]): string =>
    `✓ removed the ${dirs.length === 1 ? 'clone' : 'clones'} an earlier run kept: ${dirs.join(', ')}`,
  /** `tag` is the tag that was read, or null for the default branch. */
  releaseNotPaper: (repo: string, tag: string | null): string =>
    `oak release: ${repo} is not an oak paper repo: ` +
    `${tag ? `at ${tag}` : 'on the default branch'} it has no myst.yml, or no ` +
    `.github/actions/engine/pins.yml naming an oak version (engine_version). Check --repo, or pass --repo ` +
    `<owner>/<paper-repo> to publish from any folder: oak clones it into a temporary folder.`,
  releaseTagNoDoi: (tag: string, repo: string): string =>
    `oak release: ${tag} on ${repo} has no Zenodo DOI in its myst.yml, so it was tagged before ` +
    `the DOI pull request was merged. Delete the tag (editors can) or pick another version.`,
  releaseSandboxWithProdDoi: (doi: string): string =>
    `oak release: --sandbox, but myst.yml has the production DOI ${doi}, and a paper never ` +
    `moves back to the sandbox. Drop --sandbox.`,
  releaseNoRecord: (doi: string): string => `oak release: ${workflow.uploadNoRecord(doi)}`,
  releaseNeedsNewVersion: (tag: string, recordUrl: string | null): string =>
    `oak release: the newest version on Zenodo is published, so there is no draft for ${tag}, ` +
    `and nothing was changed. Open the record, click New version, then run this again: ` +
    `${recordUrl ?? '(record URL unavailable)'}`,
  releaseZenodoFailed: (why: string): string =>
    `oak release: reading the deposit on Zenodo failed (${why}). Nothing was changed; run this ` +
    `again.`,
  releaseGitHubFailed: (why: string): string =>
    `oak release: a GitHub call failed (${why}). Check that gh is logged in with access to the ` +
    `repo, then run this again; it continues where it stopped.`,

  releasePlanHeader: (repo: string): string => `oak release will, on ${repo}:`,
  releasePlanReserve: (sandbox: boolean, replace: boolean): string =>
    `  reserve a DOI on Zenodo (${sandbox ? 'sandbox' : 'production'}) and ` +
    (replace
      ? "replace the open DOI pull request's commit with one writing it to myst.yml"
      : 'open a pull request writing it to myst.yml'),
  releasePlanMerge: '  mark its Journal checks as skipped and merge it',
  releasePlanTagMerge: (tag: string): string => `  tag ${tag} at the merge commit`,
  releasePlanTagAt: (tag: string, sha: string, subject: string): string =>
    `  tag ${tag} at ${sha.slice(0, 7)} ${JSON.stringify(subject.slice(0, 72))}, the head of the default branch`,
  releasePlanDeposit: (tag: string, sandbox: boolean, publish: boolean): string =>
    `  deposit the Deposit version build of ${tag} into the Zenodo ` +
    `${sandbox ? 'sandbox ' : ''}draft, ` +
    (publish ? 'and publish it (--publish-without-review)' : 'for you to publish there'),
  releasePlanWait: (tag: string, minutes: number): string =>
    `  wait for the Deposit version run to build ${tag} (usually a few minutes; oak waits up to ${minutes} minutes)`,
  releasePlanAttach: (tag: string): string =>
    `  attach the deposit files to the ${tag} release and comment on the tagged commit`,

  releaseTagExists: (tag: string, sha: string): string =>
    `✓ ${tag} is already tagged at ${sha.slice(0, 7)}`,
  releaseAlreadyDeposited: (tag: string): string =>
    `✓ ${tag} is already deposited: its GitHub release has the deposit files`,
  releaseDepositedByCi: (tag: string, url: string): string =>
    `✓ the Deposit version run deposited ${tag} and attached the files to its release: ${url}`,
  releaseNextByCi: [
    "Next: check the draft on Zenodo, then click Publish; the Deposit version run's comment on " +
      'the tagged commit links to it.',
  ],
  releaseReserving: 'Zenodo: reserving the DOI',
  releaseReserved: (doi: unknown): string => `✓ reserved the DOI ${String(doi)}`,
  releaseDepositing: 'Zenodo: depositing into the draft',
  releaseDeposited: (tag: string, id: unknown, published: boolean): string =>
    published ? `✓ deposited and published ${tag}` : `✓ deposited ${tag} into draft ${String(id)}`,
  releaseWasPublished: (tag: string): string =>
    `✓ ${tag} is already published on Zenodo; its files are on the record`,
  releaseAttached: (tag: string): string => `✓ attached the deposit files to the ${tag} release`,
  releaseNotAttached: (tag: string, withOutput: boolean): string =>
    `! oak release deposit did not attach the files to the ${tag} release` +
    (withOutput ? '; its output:' : ''),
  /** `why` is the subcommand's own message, when its result has one. */
  releaseSubcommandFailed: (name: string, why: string | null): string =>
    `✗ ${name} failed${why ? `: ${why}` : ''}`,
  releaseNoResult: 'it exited 0 but printed no result',
  releaseEngineDeclined: 'the pinned oak was not downloaded',
  releaseNextDraft: (url: string): string[] => [
    'Next: check the draft on Zenodo, then click Publish:',
    `  ${url}`,
  ],
  releaseNextPublished: (url: string): string[] => ['Done: published on Zenodo:', `  ${url}`],
  /** `oak release status`'s summary of zenodo.ts `cmdStatus`'s result; --json has the rest. */
  releaseStatusLines: (r: Record<string, unknown>): string[] => {
    const warning = typeof r.warning === 'string' ? [r.warning] : [];
    const doi = typeof r.concept_doi === 'string' ? r.concept_doi : '';
    if (!doi) {
      return ['no DOI in myst.yml yet: run oak release, or merge the open DOI pull request'];
    }
    const where = `DOI ${doi}${doi.startsWith('10.5072/') ? ' (sandbox)' : ''}`;
    if (r.latest_deposition_id === undefined) return [...warning, `${where}: no record on Zenodo`];
    const published = r.published_url
      ? `  published: v${String(r.published_version)}: ${String(r.published_url)}`
      : '  published: nothing yet';
    const version = r.latest_version ? `: v${String(r.latest_version)}` : ' (no version yet)';
    const draft = r.submitted
      ? []
      : [`  draft ${String(r.latest_deposition_id)}${version}: ${String(r.draft_url)}`];
    return [...warning, where, published, ...draft];
  },

  releaseDoiNotPushed:
    'oak release: oak release reserve-doi did not push the zenodo-doi branch, so there is no DOI ' +
    'commit to merge. See its output above, then run this again.',
  releaseNoDoiPr: (repo: string): string =>
    `oak release: oak release reserve-doi pushed zenodo-doi, but ${repo} has no open pull request ` +
    `from it. See its output above, then run this again.`,
  releaseMergeRefused: (url: string, why: string): string =>
    `oak release: GitHub refused to merge the DOI pull request (${why}). If someone pushed to ` +
    `zenodo-doi after oak, running this again pushes a new DOI commit and merges that. ${url}`,
  releaseMerged: (url: string, sha: string): string =>
    `✓ merged the DOI pull request as ${sha.slice(0, 7)}: ${url}`,
  releaseMainMoved: (sha: string, commits: string[]): string =>
    `! the default branch moved after the merge. The tag goes on the merge commit ` +
    `${sha.slice(0, 7)}, which has the DOI; these commits are not in this release:\n` +
    commits.map((c) => `  ${c}`).join('\n'),
  releaseTagged: (tag: string, sha: string): string => `✓ tagged ${tag} at ${sha.slice(0, 7)}`,
  releaseTagAppeared: (tag: string, repo: string): string =>
    `oak release: ${tag} was created on ${repo} while this ran, so oak left it as it is. Check ` +
    `who made it; running this again deposits it, if its myst.yml has the DOI.`,
  releaseTagFailed: (tag: string, repo: string, why: string): string =>
    `oak release: GitHub did not create ${tag} (${why}). Only editors can create v* tags on ` +
    `${repo}; once that is fixed, run this again.`,

  releaseWaitRun: 'Deposit version run: waiting to start',
  releaseNoRunStarted: (tag: string, repo: string): string =>
    `✗ no Deposit version run started for ${tag}; check Actions is enabled on ${repo}`,
  /** The Deposit version run's state while it runs. */
  releaseBuildState: (state: BuildState): string =>
    state.phase === 'building'
      ? `Deposit version run: build job ${state.status.replace('_', ' ')}`
      : state.phase === 'publishing'
        ? `Deposit version run: publish job ${state.status.replace('_', ' ')}`
        : 'Deposit version run: queued',
  releaseRunStarted: (url: string): string => `✓ the Deposit version run started: ${url}`,
  releaseBuilt: (tag: string): string => `✓ the Deposit version run built ${tag}`,
  releaseBuildTimeout: (url: string, minutes: number): string =>
    `✗ the Deposit version run has not finished after ${minutes} minutes: ${url}`,
  releaseStopped: '✗ stopped',
  releaseNextRerun: (rerun: string, repo: string, dir: string | null): string[] => [
    'Next: rerun the same command to continue:',
    `  ${rerun}`,
    ...(dir ? [workflow.releaseCloneKept(repo, dir)] : []),
  ],

  // preview
  previewProviderIsNot: (provider: string): string => `preview.provider is '${provider}'`,
  previewNoCloudflareSecrets: 'Cloudflare secrets are not configured',
  previewNoProjectName: 'preview.cf_project_name is unset in journal.yml',
  previewNoPrNumberReason: 'no .pr-number in artifact',
  previewCloudflareFailedReason: (message: string): string => `cloudflare-failed: ${message}`,
  cloudflareDegraded: (message: string): string =>
    `deploy-preview: Cloudflare deploy failed, linking the build artifact instead (${message})`,
  cloudflareDegradedReason: (message: string): string => `Cloudflare deploy failed: ${message}`,
  noPrNumber: 'deploy-preview: no .pr-number in artifact; nothing to preview.',
  previewStripped: (names: string[]): string =>
    `deploy-preview: removed Cloudflare Pages control files before serving (${names.join(', ')}).`,
  diffViewerNoBase: "the published site's address needs the repository (pass --repo)",
  diffViewerNotBuilt: (dir: string): string => `no built diff viewer in ${dir}`,
  diffViewerSkipped: (why: string): string =>
    `deploy-preview: the preview has no diff page: ${why}.`,

  // post-checks
  postChecksArgs:
    'oak post-checks: --report <path>, --repo <owner/repo>, --sha <headsha>, --base <branch> ' +
    'and --verified-head <headsha> are required',
  postChecksNoReport: (path: string): string => `oak post-checks: report file not found: ${path}`,
  postChecksCheckRunFailed: (message: string): string =>
    `post-checks: Check Run not posted (${message})`,
  postChecksCommentFailed: (message: string): string =>
    `post-checks: comment not posted (${message})`,

  // validate's own failure report (what post-checks posts when the run could not happen)
  validateCouldNotRun: 'oak validate could not run',
  validateCrashed: 'oak validate crashed',
  validateCrashLine: (details: string): string => `oak validate: ${details}`,
  validateReportNotWritten: (path: string): string =>
    `oak validate: could not write the report to ${path}`,

  // bootstrap / conformance argument errors
  bootstrapNoRepo: 'oak bootstrap: --repo <owner/name> is required',
  bootstrapBadEngineVersion: (got: string): string =>
    `oak bootstrap: --engine-version must be a release tag like v1.2.0 or v1.2.0-dev.4, got: ${got}`,
  /** A dev tag can be deleted, which breaks the repos pinned to it, so it is pinned only when
   *  named. */
  bootstrapUnreleased: (running: string): string =>
    `oak bootstrap: the running oak (${running}) is not a stable release, so there is no ` +
    'default to pin. Pass --engine-version <tag> to name one (v1.2.0, or a pre-release like ' +
    'v1.2.0-dev.4); the files still come from the running oak.',
  bootstrapUsage: 'oak bootstrap: usage: oak bootstrap <paper|journal> --repo <owner/name> [...]',
  bootstrapSecretsNeedPaper:
    'oak bootstrap journal: the secret flags (--zenodo-token, ' +
    '--zenodo-token-sandbox, --cf-token, --cf-account) set nothing here; this repo has ' +
    "the journal's settings and runs no publishing, so it takes no secrets. The tokens are " +
    'set per paper repo: `oak bootstrap paper` accepts the same flags, or set them in the ' +
    "paper repo's environment settings.",
  conformanceResetArgs: 'oak conformance reset: --repo <owner/name> is required',
  conformanceNoFork:
    'oak conformance run: the fork preview is one of the paths a release must pass, so it needs ' +
    'the fork: pass --fork-repo <owner/name> or set CONFORMANCE_FORK_REPO, and set ' +
    'CONFORMANCE_FORK_PAT to a token for it.',
  conformanceRunArgs: 'oak conformance run: --repo <owner/name> and --tag <vX.Y.Z> are required',
  conformanceUsage:
    'oak conformance: usage:\n' +
    '  oak conformance reset --repo <owner/name>\n' +
    '  oak conformance run   --repo <owner/name> --tag <vX.Y.Z> [--run-id <id>] [--fork-repo <owner/name>] [--record <path>]',

  /** Printed while a git/gh call is in flight, then erased; see gh.ts `showWorking`. */
  working: (what: string): string => `  … ${what}`,

  /** Thrown by `realGhPr.sticky` (gh.ts) when it cannot tell which repo to post to. */
  noOriginRepo: (repoRoot: string): string =>
    `no github.com origin remote in ${repoRoot}, so there is no repo to post to`,
  /** The DOI pull request must change one file against the default branch. */
  doiPrDiverged: (head: string, base: string): string =>
    `${head} has commits that are not on ${base}, so the DOI pull request would change more ` +
    `than myst.yml. Run oak release reserve-doi on ${base}.`,
  // the wrangler deploy (gh.ts)
  wranglerNoUrl: 'wrangler did not report a *.pages.dev deployment URL',
  /** No detail from wrangler: this reaches a public pull request comment, and wrangler's output
   *  names the account id. The details stay in the workflow log, where Actions redacts
   *  secrets. */
  wranglerFailed: 'wrangler could not deploy the preview; see the workflow log for its output',
};

/** The commits and pull requests that `oak conformance run` makes on the test repo (gh.ts). */
export const conformance = {
  previewCommit: (marker: string): string => `conformance preview probe ${marker}`,
  previewPrTitle: (marker: string): string => `conformance preview ${marker}`,
  previewPrBody: 'Opened and closed by `oak conformance run` to test the pull request preview.',
  forkPreviewCommit: (marker: string, tag: string): string =>
    `conformance fork preview ${marker} (pin engine ${tag})`,
  forkPreviewPrTitle: (marker: string): string => `conformance fork preview ${marker}`,
  forkPreviewPrBody:
    'Opened and closed by `oak conformance run` to test the preview of a pull request from a fork.',
  /** The commit message and the title of the failing-checks pull request. */
  failingChecks: (marker: string): string => `conformance failing checks ${marker}`,
  failingChecksPrBody:
    'Opened and closed by `oak conformance run` to test journal checks that fail.',
};

/** The fixed labels in a Zenodo record's description (zenodo.ts `buildMetadata`). */
export const zenodoRecord = {
  website: 'Project Website',
  repository: 'Repository',
  venue: 'Venue',
  funding: 'Funding',
};

/** A bug in oak: say so, then show the stack. */
export const engineCrash = (stack: string): string =>
  `oak: unexpected error. This is a bug in oak, not something you did ` +
  `wrong; the details below are what to report.\n${stack}`;
