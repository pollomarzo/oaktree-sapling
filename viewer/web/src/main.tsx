/**
 * The diff website: paste a GitHub pull request of a MyST paper and see its preview beside the
 * published site, or give the two sites' addresses. Without a preview, both versions are rendered
 * from source in the browser. The state is in the address (`?pr=`, `&from=source`, or `?base=`
 * and `?head=`, plus `?page=`), so a comparison can be shared as a link. Signing in with GitHub
 * (auth.ts) raises GitHub's limit on requests.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { siteSide, type Side } from '../../src/side.js';
import { DiffView, errorText, Message } from '../../src/view.js';
import {
  CALLBACK_PATH,
  finishSignIn,
  forgetToken,
  readClientId,
  signIn,
  storedToken,
} from './auth.js';
import { proxiedFetch } from './fetch.js';
import { githubApi, parsePrInput, prParam, RateLimitError, type PrRef } from './github.js';
import {
  prContext,
  readPr,
  renderedFromSource,
  resolveSides,
  type PrInfo,
  type SideSource,
} from './resolve.js';

const fetchFn = proxiedFetch();
const gh = githubApi(undefined, storedToken, forgetToken);

/** Whether this deployment can sign in (`clientId`), and who is signed in. */
interface Account {
  ready: boolean;
  clientId: string | null;
  login: string | null;
}

type State =
  | {
      phase: 'form';
      problems: string[];
      pr?: string;
      base?: string;
      head?: string;
      fromSource?: boolean;
      /** GitHub's limit is used up: the form suggests signing in. */
      rateLimited?: boolean;
    }
  | { phase: 'loading'; what: string }
  | {
      phase: 'ready';
      base: Side;
      head: Side;
      pr?: PrInfo;
      via?: { base: string; head: string };
      kind?: SideSource['kind'];
      /** Why the preview was not used, and what rendering from source left out. */
      passed?: string[];
      notes?: string[];
      forced?: boolean;
    };

function go(params: Record<string, string>): void {
  location.search = new URLSearchParams(params).toString();
}

function rateLimitText(e: RateLimitError): string {
  const when = e.reset
    ? ` It resets at ${e.reset.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.`
    : '';
  if (storedToken()) {
    return `GitHub's limit of 5,000 requests an hour for your account is used up.${when} You can still compare two sites by their addresses.`;
  }
  return `GitHub allows 60 requests an hour from one network without signing in, and they are used up.${when} You can still compare two sites by their addresses.`;
}

/** The notice at the top of every view. */
function Notice() {
  return (
    <div className="web-notice" role="note">
      this is an LLM-generated project to explore rendering rich diffs between myst-generated
      website, focused on{' '}
      <a href="https://github.com/Open-Scholar-Nexus/oaktree-sapling">oaktree-sapling</a> based
      ones. this code was not reviewed.
    </div>
  );
}

/** Sign in or out; "Sign-in not configured" when the deployment has no OAuth App. */
function AccountBox(props: { account: Account; onSignOut: () => void }) {
  const { ready, clientId, login } = props.account;
  if (!ready) return null;
  if (login) {
    return (
      <span className="web-account">
        <span className="web-via">{login}</span>{' '}
        <button type="button" onClick={props.onSignOut}>
          Sign out
        </button>
      </span>
    );
  }
  if (clientId) {
    return (
      <span className="web-account">
        <button type="button" onClick={() => void signIn(clientId)}>
          Sign in with GitHub
        </button>
      </span>
    );
  }
  return (
    <span
      className="web-account web-via"
      title="This deployment has no GitHub OAuth App; see the website's README."
    >
      Sign-in not configured
    </span>
  );
}

/** `/auth/callback`: finishes the sign-in, then returns to the comparison. */
function Callback() {
  const [failed, setFailed] = useState<{ problem: string; home: string } | null>(null);
  useEffect(() => {
    finishSignIn().then(
      (home) => location.replace(home),
      (e) => setFailed({ problem: errorText(e), home: (e as { home?: string }).home ?? '/' }),
    );
  }, []);
  if (!failed) return <Message>Signing in…</Message>;
  return (
    <Message error>
      Sign-in failed: {failed.problem} <a href={failed.home}>Back to the comparison</a>
    </Message>
  );
}

async function fromPr(ref: PrRef, forceSource: boolean): Promise<State> {
  const pr = await readPr(ref, gh);
  const name = `${ref.owner}/${ref.repo}#${ref.number}`;
  if (!pr)
    return {
      phase: 'form',
      problems: [`GitHub has no public pull request ${name}.`],
      pr: prParam(ref),
    };
  const ctx = prContext(pr, gh, fetchFn);
  const r = await resolveSides(ctx, forceSource ? [renderedFromSource] : undefined);
  if (r.ok) {
    return {
      phase: 'ready',
      base: r.base.side,
      head: r.head.side,
      pr,
      via: { base: r.base.via, head: r.head.via },
      kind: r.kind,
      passed: r.passed,
      notes: [...new Set([...(r.head.notes ?? []), ...(r.base.notes ?? [])])],
      forced: forceSource,
    };
  }
  return {
    phase: 'form',
    problems: r.problems,
    pr: prParam(ref),
    fromSource: forceSource,
    ...r.found,
  };
}

async function fromAddresses(baseUrl: string, headUrl: string): Promise<State> {
  const open = async (label: string, url: string) => {
    try {
      return await siteSide(
        `${label}: ${url}`,
        new URL(url.endsWith('/') ? url : `${url}/`),
        fetchFn,
      );
    } catch (e) {
      throw new Error(`The ${label} address does not serve a MyST site (${errorText(e)}).`);
    }
  };
  try {
    const [base, head] = await Promise.all([open('base', baseUrl), open('head', headUrl)]);
    return { phase: 'ready', base, head };
  } catch (e) {
    return { phase: 'form', problems: [errorText(e)], base: baseUrl, head: headUrl };
  }
}

function initialState(params: URLSearchParams): State {
  const pr = params.get('pr');
  const base = params.get('base');
  const head = params.get('head');
  if (pr) return { phase: 'loading', what: `Looking up ${pr} on GitHub…` };
  if (base && head) return { phase: 'loading', what: 'Reading the two sites…' };
  return { phase: 'form', problems: [] };
}

function Form(
  props: Extract<State, { phase: 'form' }> & { account: Account; onSignOut: () => void },
) {
  const [pr, setPr] = useState(
    props.pr ? `https://github.com/${props.pr.replace(/\/(\d+)$/, '/pull/$1')}` : '',
  );
  const [base, setBase] = useState(props.base ?? '');
  const [head, setHead] = useState(props.head ?? '');
  const [fromSource, setFromSource] = useState(!!props.fromSource);
  const [error, setError] = useState('');
  const manual = !!(props.base || props.head || props.problems.length);
  const submitPr = (e: FormEvent) => {
    e.preventDefault();
    const ref = parsePrInput(pr);
    if (ref) go({ pr: prParam(ref), ...(fromSource ? { from: 'source' } : {}) });
    else
      setError(
        'That is not a GitHub pull request address, like https://github.com/owner/repo/pull/12.',
      );
  };
  const submitSites = (e: FormEvent) => {
    e.preventDefault();
    if (base && head) go({ base, head });
    else setError('Give both addresses.');
  };
  return (
    <main className="web-landing">
      <div className="web-landing-account">
        <AccountBox account={props.account} onSignOut={props.onSignOut} />
      </div>
      <h1>See what a pull request changes in a MyST paper</h1>
      <p>
        Paste a pull request of a paper built with MyST. This page finds the pull request's preview
        and the published paper, and shows them side by side with the changes marked.
      </p>
      {props.problems.length > 0 && (
        <div className="web-problems" role="alert">
          {props.problems.map((p) => (
            <p key={p}>{p}</p>
          ))}
          {props.rateLimited && props.account.clientId && !props.account.login && (
            <p>
              Signing in raises the limit to 5,000 requests an hour.{' '}
              <button type="button" onClick={() => void signIn(props.account.clientId!)}>
                Sign in with GitHub
              </button>
            </p>
          )}
        </div>
      )}
      <form onSubmit={submitPr} className="web-row">
        <input
          aria-label="Pull request address"
          placeholder="https://github.com/owner/repo/pull/12"
          value={pr}
          onChange={(e) => setPr(e.target.value)}
        />
        <button type="submit">Compare</button>
      </form>
      <label className="web-check">
        <input
          type="checkbox"
          checked={fromSource}
          onChange={(e) => setFromSource(e.target.checked)}
        />
        Render both versions from source, even when the pull request has a preview
      </label>
      {error && <p className="web-error">{error}</p>}
      <details open={manual}>
        <summary>Compare two sites by address</summary>
        <form onSubmit={submitSites}>
          <label>
            Base (the published version)
            <input
              placeholder="https://owner.github.io/repo/"
              value={base}
              onChange={(e) => setBase(e.target.value)}
            />
          </label>
          <label>
            Head (the changed version)
            <input
              placeholder="https://preview.example.pages.dev/"
              value={head}
              onChange={(e) => setHead(e.target.value)}
            />
          </label>
          <button type="submit">Compare the sites</button>
        </form>
      </details>
    </main>
  );
}

/** Switches a pull request between its preview and rendering from source. */
function ModeLink(props: { pr: PrInfo; kind?: SideSource['kind']; forced?: boolean }) {
  const pr = prParam(props.pr.ref);
  if (props.kind === 'site') {
    return <a href={`?${new URLSearchParams({ pr, from: 'source' })}`}>Render from source</a>;
  }
  if (props.forced) return <a href={`?${new URLSearchParams({ pr })}`}>Use the preview</a>;
  return null;
}

function SourceBanner(props: { passed?: string[]; notes?: string[] }) {
  return (
    <div className="web-approx" role="note">
      <strong>Approximate: rendered from source in your browser, not the published build.</strong>
      {props.passed?.map((p) => (
        <span key={p}> {p}</span>
      ))}
      {!!props.notes?.length && <span> Not done here: {props.notes.join('; ')}.</span>}
    </div>
  );
}

function App() {
  const params = new URLSearchParams(location.search);
  const [state, setState] = useState<State>(() => initialState(params));
  const [account, setAccount] = useState<Account>({ ready: false, clientId: null, login: null });

  useEffect(() => {
    const read = async (): Promise<Account> => {
      const clientId = await readClientId();
      let login: string | null = null;
      if (storedToken()) {
        try {
          const user = await gh('/user');
          login = typeof user?.login === 'string' ? user.login : null;
        } catch {
          // Refused or unreachable: shown as signed out.
        }
      }
      return { ready: true, clientId, login };
    };
    read().then(setAccount);
  }, []);
  const onSignOut = () => {
    forgetToken();
    setAccount((a) => ({ ...a, login: null }));
  };

  useEffect(() => {
    if (state.phase !== 'loading') return;
    const pr = params.get('pr');
    const run = async (): Promise<State> => {
      if (pr) {
        const ref = parsePrInput(pr);
        if (!ref) return { phase: 'form', problems: [`"${pr}" is not a pull request.`] };
        return fromPr(ref, params.get('from') === 'source');
      }
      return fromAddresses(params.get('base')!, params.get('head')!);
    };
    run().then(setState, (e) =>
      setState({
        phase: 'form',
        problems: [
          e instanceof RateLimitError ? rateLimitText(e) : `Could not compare: ${errorText(e)}`,
        ],
        ...(pr ? { pr, fromSource: params.get('from') === 'source' } : {}),
        rateLimited: e instanceof RateLimitError,
      }),
    );
  }, []);

  if (state.phase === 'loading') {
    return (
      <>
        <Notice />
        <Message>{state.what}</Message>
      </>
    );
  }
  if (state.phase === 'form') {
    return (
      <>
        <Notice />
        <Form {...state} account={account} onSignOut={onSignOut} />
      </>
    );
  }
  const onSlug = (slug: string) => {
    const url = new URL(location.href);
    url.searchParams.set('page', slug);
    history.replaceState(null, '', url);
  };
  return (
    <div className="web-app">
      <Notice />
      <header className="web-header">
        <a href="./">New comparison</a>
        {state.pr && (
          <span>
            <a href={state.pr.url}>
              {state.pr.ref.owner}/{state.pr.ref.repo}#{state.pr.ref.number}
            </a>{' '}
            {state.pr.title}
          </span>
        )}
        {state.via && state.kind === 'site' && (
          <span className="web-via">
            preview from {state.via.head}, published site from {state.via.base}
          </span>
        )}
        {state.pr && <ModeLink pr={state.pr} kind={state.kind} forced={state.forced} />}
        {state.pr && (
          <a
            href={`https://github.com/${state.pr.ref.owner}/${state.pr.ref.repo}/pull/${state.pr.ref.number}/files`}
            target="_blank"
            rel="noreferrer"
          >
            Source changes on GitHub
          </a>
        )}
        <AccountBox account={account} onSignOut={onSignOut} />
      </header>
      {state.kind === 'source' && <SourceBanner passed={state.passed} notes={state.notes} />}
      <DiffView base={state.base} head={state.head} slug={params.get('page')} onSlug={onSlug} />
    </div>
  );
}

const onCallback = location.pathname === CALLBACK_PATH;
createRoot(document.getElementById('root')!).render(
  onCallback ? (
    <>
      <Notice />
      <Callback />
    </>
  ) : (
    <App />
  ),
);
