/**
 * Compares two builds of a MyST page. The top-level blocks of each side are aligned in order,
 * and the blocks of each matched pair are diffed word by word; the result is the two block lists
 * with `diff-*` classes added, for myst-to-react to render. Pure: no DOM and no fetch.
 */
import { diffArrays } from 'diff';

/** An mdast node as myst writes it to a page's JSON. */
export interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  identifier?: string;
  label?: string;
  [key: string]: any;
}

export type Status = 'eq' | 'ins' | 'del' | 'mod' | 'minor';

/* --------------------------------------------------------------------------
 * Atoms: the units a block is compared in
 * ------------------------------------------------------------------------ */

/**
 * `key` aligns atoms across the two sides. Aligned atoms whose `major` differs are a change;
 * those whose `minor` alone differs are a minor change, such as a renumbered cross-reference.
 */
interface Atom {
  key: string;
  major: string;
  minor: string;
}

const TOKEN = /\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu;
const SPACE = /^\s+$/;

/** Words, runs of whitespace and single punctuation marks, in order. */
export const tokenize = (s: string): string[] => s.match(TOKEN) ?? [];

export function plainText(n: MdNode): string {
  if (typeof n.value === 'string' && !n.children) return n.value;
  return (n.children ?? []).map(plainText).join('');
}

const stripHtml = (h: string): string =>
  h
    .replace(/<[^>]+>/g, '')
    .replace(/\s+/g, ' ')
    .trim();

/** The image's source path. The URL is no use: myst names the copy after a hash of the file's
 *  path, modification time and size, so it changes on every checkout; an address on
 *  raw.githubusercontent.com names the commit. */
export const imageName = (n: MdNode): string =>
  n.urlSource ??
  String(n.url ?? '')
    .replace(/^https:\/\/raw\.githubusercontent\.com\/[^/]+\/[^/]+\/[^/]+\//, '')
    .replace(/-[0-9a-f]{32}(\.\w+)$/, '$1');

/**
 * The names of the images that are compared by name, not by bytes: those with no `digest` on
 * either side, because `hashImages` could not fetch them.
 */
type Undigested = Set<string>;

/** The atom for a node compared whole, or null for a node whose text is tokenized. */
function atomFor(n: MdNode, undigested: Undigested = new Set()): Atom | null {
  switch (n.type) {
    case 'inlineMath':
      return { key: `im:${n.value}`, major: n.value ?? '', minor: '' };
    case 'cite':
      // The identifier is the DOI for a DOI citation, so renaming the BibTeX key is no change.
      // The enumerator shows only with numbered references and is left out.
      return { key: `ci:${n.identifier ?? n.url ?? n.label}`, major: plainText(n), minor: '' };
    case 'crossReference':
    case 'captionNumber':
      return {
        key: `xr:${n.identifier ?? n.label}`,
        major: '',
        minor: `${n.enumerator}|${plainText(n)}`,
      };
    case 'image': {
      // `digest` is the SHA-256 of the image's bytes, set by `hashImages` in load.ts. All images
      // share a key, so a block whose image was replaced is one changed block.
      const name = imageName(n);
      return { key: 'img', major: undigested.has(name) ? name : (n.digest ?? name), minor: '' };
    }
    case 'iframe':
      return { key: `if:${n.src}`, major: '', minor: '' };
    case 'math':
      return {
        key: `m:${n.identifier ?? ''}`,
        major: n.value ?? '',
        minor: `${n.enumerator ?? ''}`,
      };
    case 'inlineCode':
    case 'code':
      return { key: `c:${n.value}`, major: n.value ?? '', minor: '' };
    case 'bibEntry':
      return { key: `bib:${n.identifier}`, major: stripHtml(n.html ?? ''), minor: '' };
    case 'footnoteReference':
      return { key: `fn:${n.identifier}`, major: '', minor: `${n.enumerator}` };
  }
  if (!n.children && typeof n.value !== 'string') {
    return { key: n.type, major: JSON.stringify(stable(n)), minor: '' };
  }
  return null;
}

/** `n` with keys sorted and myst's per-build keys (`key`, `position`) left out. */
function stable(n: unknown): unknown {
  if (Array.isArray(n)) return n.map(stable);
  if (n && typeof n === 'object') {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(n).sort()) {
      if (k === 'key' || k === 'position' || k === 'digest') continue;
      out[k] = stable((n as Record<string, unknown>)[k]);
    }
    return out;
  }
  return n;
}

const isText = (n: MdNode): boolean => typeof n.value === 'string' && !n.children;

function atomsOf(n: MdNode, undigested: Undigested, out: Atom[] = []): Atom[] {
  const atom = atomFor(n, undigested);
  if (atom) out.push(atom);
  else if (isText(n)) for (const t of tokenize(n.value!)) out.push({ key: t, major: t, minor: '' });
  else for (const c of n.children ?? []) atomsOf(c, undigested, out);
  return out;
}

function undigestedImages(blocks: MdNode[], out: Undigested): Undigested {
  const visit = (n: MdNode) => {
    if (n.type === 'image' && !n.digest) out.add(imageName(n));
    n.children?.forEach(visit);
  };
  blocks.forEach(visit);
  return out;
}

/* --------------------------------------------------------------------------
 * Comparing two blocks
 * ------------------------------------------------------------------------ */

interface BlockCmp {
  /** Dice similarity of the aligned atoms, whitespace left out: 1 is identical. */
  sim: number;
  statusA: Status[];
  statusB: Status[];
  changed: boolean;
  minorOnly: boolean;
}

const UNRELATED: BlockCmp = { sim: 0, statusA: [], statusB: [], changed: true, minorOnly: false };

function compareAtoms(a: Atom[], b: Atom[]): BlockCmp {
  const statusA: Status[] = [];
  const statusB: Status[] = [];
  let i = 0;
  let j = 0;
  let same = 0;
  let major = false;
  let minor = false;
  const weight = (x: Atom) => (SPACE.test(x.key) ? 0 : 1);
  const parts = diffArrays(
    a.map((x) => x.key),
    b.map((x) => x.key),
  );
  for (const p of parts) {
    for (let k = 0; k < p.count; k++) {
      if (p.added) {
        statusB[j++] = 'ins';
        major = true;
      } else if (p.removed) {
        statusA[i++] = 'del';
        major = true;
      } else {
        const x = a[i]!;
        const y = b[j]!;
        const s: Status = x.major !== y.major ? 'mod' : x.minor !== y.minor ? 'minor' : 'eq';
        // An atom whose content changed, such as an image with new bytes, is half the same.
        if (s === 'mod') major = true;
        same += s === 'mod' ? weight(x) / 2 : weight(x);
        if (s === 'minor') minor = true;
        statusA[i++] = s;
        statusB[j++] = s;
      }
    }
  }
  const total = [...a, ...b].reduce((t, x) => t + weight(x), 0);
  const sim = total === 0 ? 1 : (2 * same) / total;
  return { sim, statusA, statusB, changed: major || minor, minorOnly: !major && minor };
}

/**
 * `n` rebuilt with each changed atom wrapped in a `diff-<status>` span, reading statuses from
 * `status` in the order {@link atomsOf} produced them.
 */
function rebuild(n: MdNode, status: Status[], cursor: { i: number }): MdNode[] {
  if (atomFor(n)) {
    const s = status[cursor.i++];
    if (s === 'eq') return [n];
    // A class on the cite itself keeps cites adjacent, so the theme still separates a group.
    if (n.type === 'cite')
      return [{ ...n, class: [n.class, `diff-${s}`].filter(Boolean).join(' ') }];
    return [{ type: 'span', class: `diff-${s}`, children: [n] }];
  }
  if (isText(n)) {
    const out: MdNode[] = [];
    let run = '';
    let runStatus: Status | undefined;
    const flush = () => {
      if (!run) return;
      const text = { type: 'text', value: run };
      out.push(
        runStatus === 'eq' ? text : { type: 'span', class: `diff-${runStatus}`, children: [text] },
      );
      run = '';
    };
    const tokens = tokenize(n.value!);
    const own = status.slice(cursor.i, cursor.i + tokens.length);
    cursor.i += tokens.length;
    // A space between two changed words joins them, so a changed phrase is one mark.
    for (let k = 1; k < tokens.length - 1; k++) {
      if (SPACE.test(tokens[k]!) && own[k - 1] !== 'eq' && own[k - 1] === own[k + 1])
        own[k] = own[k - 1]!;
    }
    for (const [k, t] of tokens.entries()) {
      const s = own[k];
      if (s !== runStatus) {
        flush();
        runStatus = s;
      }
      run += t;
    }
    flush();
    return out.length === 1 && out[0]!.type === 'text' ? [n] : out;
  }
  if (!n.children) return [n];
  return [{ ...n, children: n.children.flatMap((c) => rebuild(c, status, cursor)) }];
}

/* --------------------------------------------------------------------------
 * Aligning the blocks of the two sides
 * ------------------------------------------------------------------------ */

export type Op =
  | { kind: 'match'; a: number; b: number; status: Status }
  | { kind: 'del'; a: number; movedTo?: number; silent?: boolean }
  | { kind: 'ins'; b: number; movedFrom?: number; silent?: boolean };

export interface DiffResult {
  /** The alignment, in document order. */
  ops: Op[];
  /** The base's blocks, each wrapped in a `div` with id `dl-a-<index>` and its status class. */
  a: MdNode[];
  /** The head's blocks, wrapped the same way with id `dl-b-<index>`. */
  b: MdNode[];
  counts: { ins: number; del: number; mod: number; minor: number; moved: number };
}

/** Below this similarity two blocks are unrelated. */
const MATCH_THRESHOLD = 0.4;
/** A deleted and an inserted block this similar are one block that moved. */
const MOVE_THRESHOLD = 0.7;

const blockKind = (n: MdNode): string => `${n.type}${n.kind ? ':' + n.kind : ''}`;
const blockId = (n: MdNode): string | undefined => n.identifier ?? n.label;

function bagOf(atoms: Atom[]): Map<string, number> {
  const bag = new Map<string, number>();
  for (const a of atoms) if (!SPACE.test(a.key)) bag.set(a.key, (bag.get(a.key) ?? 0) + 1);
  return bag;
}

function dice(x: Map<string, number>, y: Map<string, number>): number {
  let common = 0;
  let total = 0;
  for (const v of x.values()) total += v;
  for (const v of y.values()) total += v;
  for (const [k, v] of x) common += Math.min(v, y.get(k) ?? 0);
  return total === 0 ? 1 : (2 * common) / total;
}

/**
 * Aligns `base` against `head`: an ordered alignment that maximizes the summed similarity of
 * matched blocks of the same kind. A deleted and an inserted block that are near-identical are
 * marked as moved. Blocks with the same label (an equation, a figure) always match.
 */
export function diffBlocks(base: MdNode[], head: MdNode[]): DiffResult {
  const undigested = undigestedImages(head, undigestedImages(base, new Set()));
  const atomsA = base.map((n) => atomsOf(n, undigested));
  const atomsB = head.map((n) => atomsOf(n, undigested));
  const bagsA = atomsA.map(bagOf);
  const bagsB = atomsB.map(bagOf);
  const cache = new Map<string, BlockCmp>();
  const cmp = (i: number, j: number): BlockCmp => {
    const k = `${i},${j}`;
    let c = cache.get(k);
    if (!c) {
      const id = blockId(base[i]!);
      const sameId = !!id && id === blockId(head[j]!);
      // The bag-of-atoms similarity bounds the aligned one, and is much cheaper.
      c =
        !sameId && dice(bagsA[i]!, bagsB[j]!) < MATCH_THRESHOLD
          ? UNRELATED
          : compareAtoms(atomsA[i]!, atomsB[j]!);
      if (sameId) c = { ...c, sim: Math.max(c.sim, 0.95) };
      cache.set(k, c);
    }
    return c;
  };
  const score = (i: number, j: number): number => {
    if (blockKind(base[i]!) !== blockKind(head[j]!)) return -1;
    const s = cmp(i, j).sim;
    return s >= MATCH_THRESHOLD ? s : -1;
  };

  const n = base.length;
  const m = head.length;
  const dp = Array.from({ length: n + 1 }, () => new Float64Array(m + 1));
  for (let i = 1; i <= n; i++)
    for (let j = 1; j <= m; j++) {
      let best = Math.max(dp[i - 1]![j]!, dp[i]![j - 1]!);
      const s = score(i - 1, j - 1);
      if (s > 0) best = Math.max(best, dp[i - 1]![j - 1]! + s);
      dp[i]![j] = best;
    }
  const reversed: Op[] = [];
  let i = n;
  let j = m;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0) {
      const s = score(i - 1, j - 1);
      if (s > 0 && Math.abs(dp[i]![j]! - (dp[i - 1]![j - 1]! + s)) < 1e-9) {
        reversed.push({ kind: 'match', a: --i, b: --j, status: 'eq' });
        continue;
      }
    }
    if (i > 0 && (j === 0 || dp[i - 1]![j]! >= dp[i]![j - 1]!))
      reversed.push({ kind: 'del', a: --i });
    else reversed.push({ kind: 'ins', b: --j });
  }
  const ops = reversed.reverse();

  const inserted = ops.filter((o): o is Extract<Op, { kind: 'ins' }> => o.kind === 'ins');
  for (const d of ops) {
    if (d.kind !== 'del') continue;
    let best: Extract<Op, { kind: 'ins' }> | undefined;
    let bestSim = MOVE_THRESHOLD;
    for (const s of inserted) {
      if (s.movedFrom !== undefined || blockKind(base[d.a]!) !== blockKind(head[s.b]!)) continue;
      const sim = cmp(d.a, s.b).sim;
      if (sim >= bestSim) {
        bestSim = sim;
        best = s;
      }
    }
    if (best) {
      d.movedTo = best.b;
      best.movedFrom = d.a;
    }
  }

  const outA = [...base];
  const outB = [...head];
  const counts = { ins: 0, del: 0, mod: 0, minor: 0, moved: 0 };
  const wrap = (node: MdNode, side: 'a' | 'b', idx: number, cls: string): MdNode => ({
    type: 'div',
    class: `diff-block ${cls}`.trim(),
    html_id: `dl-${side}-${idx}`,
    children: [node],
  });
  const annotatePair = (ia: number, jb: number, extra: string): BlockCmp => {
    const c = cmp(ia, jb);
    let na = base[ia]!;
    let nb = head[jb]!;
    let cls = extra;
    if (c.changed) {
      cls = `${c.minorOnly ? 'diff-minor' : 'diff-mod'} ${extra}`;
      // A display equation or a bibliography entry is marked whole.
      if (na.type !== 'math' && na.type !== 'bibEntry') {
        na = rebuild(na, c.statusA, { i: 0 })[0]!;
        nb = rebuild(nb, c.statusB, { i: 0 })[0]!;
      }
    }
    outA[ia] = wrap(na, 'a', ia, cls);
    outB[jb] = wrap(nb, 'b', jb, cls);
    return c;
  };
  for (const o of ops) {
    if (o.kind === 'match') {
      const c = annotatePair(o.a, o.b, '');
      o.status = c.changed ? (c.minorOnly ? 'minor' : 'mod') : 'eq';
      if (o.status === 'mod' || o.status === 'minor') counts[o.status]++;
    } else if (o.kind === 'del' && o.movedTo !== undefined) {
      const to = o.movedTo;
      if (base[o.a]!.type === 'bibEntry' && !cmp(o.a, to).changed) {
        // The bibliography is in order of first citation, so a reordered entry is no change.
        outA[o.a] = wrap(base[o.a]!, 'a', o.a, '');
        outB[to] = wrap(head[to]!, 'b', to, '');
        o.silent = true;
        const twin = ops.find((x) => x.kind === 'ins' && x.b === to);
        if (twin && twin.kind === 'ins') twin.silent = true;
        continue;
      }
      annotatePair(o.a, to, 'diff-moved');
      counts.moved++;
    } else if (o.kind === 'del') {
      outA[o.a] = wrap(base[o.a]!, 'a', o.a, 'diff-del');
      counts.del++;
    } else if (o.movedFrom === undefined) {
      outB[o.b] = wrap(head[o.b]!, 'b', o.b, 'diff-ins');
      counts.ins++;
    }
  }
  return { ops, a: outA, b: outB, counts };
}

/** The ops a reader steps through: every change, with a moved block counted once. */
export function changeOps(ops: Op[]): Op[] {
  return ops.filter((o) =>
    o.kind === 'match'
      ? o.status !== 'eq'
      : o.kind === 'del'
        ? !o.silent
        : !o.silent && o.movedFrom === undefined,
  );
}
