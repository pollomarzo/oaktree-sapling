/**
 * Keeps the two panes scrolled to the same place. The top and bottom edges of each matched
 * block pair are anchor points, and a scroll position between two anchors maps linearly, so a
 * block inserted on one side does not push the other side out of line.
 */
import { useEffect, useRef, type RefObject } from 'react';
import type { Op } from './diff.js';

/** The line, as a fraction of the pane's height from its top, that is kept in line. */
export const REF_LINE = 0.3;

type Side = 'a' | 'b';

/** `el`'s offset from the top of the scrolled content of `pane`. */
export function contentTop(pane: HTMLElement, el: HTMLElement): number {
  return el.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
}

/** Increasing [from, to] offset pairs: where each matched block starts and ends in both panes. */
function anchorPoints(
  from: HTMLElement,
  to: HTMLElement,
  ops: Op[],
  side: Side,
): [number, number][] {
  const other: Side = side === 'a' ? 'b' : 'a';
  const points: [number, number][] = [[0, 0]];
  for (const o of ops) {
    if (o.kind !== 'match') continue;
    const fe = document.getElementById(`dl-${side}-${o[side]}`);
    const te = document.getElementById(`dl-${other}-${o[other]}`);
    if (!fe || !te) continue;
    const f0 = contentTop(from, fe);
    const t0 = contentTop(to, te);
    for (const [f, t] of [
      [f0, t0],
      [f0 + fe.offsetHeight, t0 + te.offsetHeight],
    ] as const) {
      const last = points[points.length - 1]!;
      if (f > last[0] && t >= last[1]) points.push([f, t]);
    }
  }
  const last = points[points.length - 1]!;
  if (from.scrollHeight > last[0])
    points.push([from.scrollHeight, Math.max(to.scrollHeight, last[1])]);
  return points;
}

/** Piecewise-linear interpolation of `y` over `points`. */
export function interpolate(points: [number, number][], y: number): number {
  for (let k = 1; k < points.length; k++) {
    const [f0, t0] = points[k - 1]!;
    const [f1, t1] = points[k]!;
    if (y <= f1) return t0 + ((y - f0) / Math.max(1, f1 - f0)) * (t1 - t0);
  }
  return points[points.length - 1]![1];
}

/**
 * Scrolls the pane the reader is not using to follow the one they are. The pane the reader last
 * touched drives, so the scroll events that following causes are ignored.
 */
export function useScrollSync(
  paneA: RefObject<HTMLDivElement | null>,
  paneB: RefObject<HTMLDivElement | null>,
  ops: Op[] | null,
) {
  const driver = useRef<Side>('b');
  const sync = useRef<() => void>(() => {});
  useEffect(() => {
    const pa = paneA.current;
    const pb = paneB.current;
    if (!pa || !pb || !ops) return;
    let frame = 0;
    sync.current = () => {
      const [from, to] = driver.current === 'a' ? [pa, pb] : [pb, pa];
      const points = anchorPoints(from, to, ops, driver.current);
      const line = from.clientHeight * REF_LINE;
      to.scrollTop = interpolate(points, from.scrollTop + line) - line;
    };
    const schedule = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => sync.current());
    };
    const listeners: [HTMLElement, string, EventListener, boolean][] = [];
    const on = (el: HTMLElement, ev: string, f: EventListener, capture = false) => {
      el.addEventListener(ev, f, { passive: true, capture });
      listeners.push([el, ev, f, capture]);
    };
    for (const [pane, side] of [
      [pa, 'a'],
      [pb, 'b'],
    ] as const) {
      for (const ev of ['wheel', 'pointerdown', 'touchstart', 'keydown', 'mouseenter'])
        on(pane, ev, () => (driver.current = side));
      on(pane, 'scroll', () => driver.current === side && schedule());
      // An image that loads late moves everything below it.
      on(pane, 'load', schedule, true);
    }
    const resized = new ResizeObserver(schedule);
    for (const pane of [pa, pb]) {
      const article = pane.querySelector('article');
      if (article) resized.observe(article);
    }
    return () => {
      for (const [el, ev, f, capture] of listeners) el.removeEventListener(ev, f, capture);
      resized.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [ops]);
  return { driver, sync };
}
