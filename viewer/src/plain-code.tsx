/**
 * Stands in for react-syntax-highlighter, which myst-to-react's code blocks use. The bundle
 * aliases the package to this file (scripts/bundle.mjs), so code shows unhighlighted and the
 * viewer ships without highlight.js and its per-language chunks.
 */
import type { CSSProperties, ReactNode } from 'react';

export function LightAsync(props: { children?: ReactNode; customStyle?: CSSProperties }) {
  return (
    <pre style={props.customStyle}>
      <code>{props.children}</code>
    </pre>
  );
}
