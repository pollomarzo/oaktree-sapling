/**
 * The diff page that `oak deploy-preview` adds to a pull request's preview at `_diff/`. It
 * compares the default branch's published site, named in `_diff/base.json`, with the preview
 * that serves the page.
 */
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { readBaseRoot } from './load.js';
import { siteSide, type Side } from './side.js';
import { DiffView, errorText, Message } from './view.js';

type State =
  | { phase: 'loading' }
  | { phase: 'error'; message: string; detail: string }
  | { phase: 'ready'; base: Side; head: Side };

function App() {
  const [state, setState] = useState<State>({ phase: 'loading' });
  const viewer = new URL(location.href);

  useEffect(() => {
    (async () => {
      let head: Side;
      try {
        head = await siteSide('this pull request', new URL('../', viewer));
      } catch (e) {
        return setState({
          phase: 'error',
          message: 'Could not read this preview.',
          detail: errorText(e),
        });
      }
      try {
        const root = await readBaseRoot(viewer);
        setState({ phase: 'ready', base: await siteSide(`main: ${root.href}`, root), head });
      } catch (e) {
        setState({
          phase: 'error',
          message:
            'Could not load the published site of the main branch to compare with. The paper may not be on GitHub Pages yet: this page shows the changes once it is.',
          detail: errorText(e),
        });
      }
    })();
  }, []);

  if (state.phase === 'loading') return <Message>Loading the two versions…</Message>;
  if (state.phase === 'error') {
    return (
      <Message error detail={state.detail}>
        <p>{state.message}</p>
      </Message>
    );
  }
  const onSlug = (slug: string) => {
    const url = new URL(location.href);
    url.searchParams.set('page', slug);
    history.replaceState(null, '', url);
  };
  return (
    <DiffView
      base={state.base}
      head={state.head}
      slug={viewer.searchParams.get('page')}
      onSlug={onSlug}
    />
  );
}

createRoot(document.getElementById('root')!).render(<App />);
