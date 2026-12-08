/**
 * Reads a MyST project from its source: `myst.yml` (with its `extends`), then the pages, from the
 * `toc` or, without one, from the files as mystmd finds them. Validation is myst-config's and
 * myst-toc's, the same code mystmd runs.
 */
import { parse as parseYaml } from 'yaml';
import { validateProjectConfig, type ProjectConfig } from 'myst-config';
import { fillProjectFrontmatter } from 'myst-frontmatter';
import { validateTOC, type Entry } from 'myst-toc';
import {
  comparePaths,
  DEFAULT_INDEX_FILENAMES,
  dirname,
  extname,
  fileTitle,
  globToRegExp,
  ignoredPath,
  pageSlug,
  resolvePath,
} from './paths.js';

/** How the project's files are read. */
export interface SourceIO {
  /** A file of the repository at the commit, by its path from the root; null when missing. */
  file(path: string): Promise<string | null>;
  /** A file at an https address, for `extends`; null when it cannot be read. */
  remote(url: string): Promise<string | null>;
  /** Every file of the repository at the commit. */
  listFiles(): Promise<string[]>;
}

export interface SourcePage {
  file: string;
  slug: string;
  title: string;
  level: number;
}

export interface SourceProject {
  /** The validated `project` of `myst.yml`, its `extends` filled in. */
  config: ProjectConfig;
  /** The index page first. */
  pages: SourcePage[];
  /** The `.bib` files, by path from the root. */
  bibliography: string[];
  /** What mystmd would do that rendering from source does not. */
  skipped: string[];
}

const CONFIG = 'myst.yml';

interface SourcePageLevel {
  file: string;
  level: number;
}
const MAX_EXTENDS = 5;

const validationOpts = (property: string) => ({ property, messages: {} });

async function readConfig(
  io: SourceIO,
  where: { path?: string; url?: string },
  stack: string[],
): Promise<ProjectConfig | undefined> {
  const key = where.url ?? where.path!;
  const text = where.url ? await io.remote(where.url) : await io.file(where.path!);
  if (text == null) {
    if (!stack.length) return undefined;
    throw new Error(`could not read ${key}, which ${stack[stack.length - 1]} extends`);
  }
  // YAML 1.1, as js-yaml in mystmd reads it (dates, yes and no).
  const raw = (parseYaml(text, { version: '1.1' }) ?? {}) as Record<string, any>;
  let project: ProjectConfig | undefined;
  const ext = raw.extends ?? raw.extend;
  const list: string[] = ext == null ? [] : Array.isArray(ext) ? ext : [ext];
  if (stack.length + 1 > MAX_EXTENDS && list.length) throw new Error(`${key}: extends too deep`);
  for (const item of list.filter((e) => typeof e === 'string')) {
    const next = /^https:\/\//.test(item)
      ? { url: item }
      : where.url
        ? { url: new URL(item, where.url).href }
        : { path: resolvePath(where.path!, item) ?? item };
    if (stack.includes(next.url ?? next.path!)) continue;
    const extProject = await readConfig(io, next, [...stack, key]);
    if (extProject) {
      project = project
        ? fillProjectFrontmatter(extProject, project, validationOpts('extends'))
        : extProject;
    }
  }
  if (raw.project) {
    const own = validateProjectConfig(raw.project, validationOpts('project'));
    project = fillProjectFrontmatter(own, project ?? {}, validationOpts('project'));
  }
  return project;
}

/** The pages named in a `toc`, the first one the index. */
async function pagesFromToc(toc: Entry[], io: SourceIO): Promise<SourcePageLevel[]> {
  const out: SourcePageLevel[] = [];
  let files: string[] | undefined;
  const walk = async (entries: Entry[], level: number) => {
    for (const entry of entries) {
      if ('file' in entry) out.push({ file: resolvePath(CONFIG, entry.file) ?? entry.file, level });
      else if ('pattern' in entry) {
        files ??= await io.listFiles();
        const re = globToRegExp(entry.pattern);
        const matched = files.filter((f) => re.test(f) && pageFile(f)).sort(comparePaths);
        if (entry.sort === 'descending') matched.reverse();
        out.push(...matched.map((file) => ({ file, level })));
      }
      if ('children' in entry && entry.children) await walk(entry.children, level + 1);
    }
  };
  await walk(toc, 1);
  return out;
}

const pageFile = (f: string) => ['.md', '.ipynb'].includes(extname(f));

/**
 * The pages mystmd finds without a `toc`: page files outside hidden folders, `_build`,
 * `node_modules`, `exclude` and folders with their own `myst.yml`; each folder's files before its
 * subfolders; the index is index, readme or main, else the first markdown file.
 */
export function pagesFromFiles(files: string[], exclude: string[] = []): SourcePageLevel[] {
  const excluded = exclude.map(globToRegExp);
  const nested = files.filter((f) => f.endsWith(`/${CONFIG}`)).map((f) => `${dirname(f)}/`);
  const pages = files.filter(
    (f) =>
      pageFile(f) &&
      !ignoredPath(f) &&
      !excluded.some((re) => re.test(f)) &&
      !nested.some((d) => f.startsWith(d)),
  );
  const order = (dir: string, level: number): SourcePageLevel[] => {
    const here = pages.filter((f) => dirname(f) === dir).sort(comparePaths);
    const subdirs = [
      ...new Set(
        pages
          .filter((f) => (dir ? f.startsWith(`${dir}/`) : true) && dirname(f) !== dir)
          .map((f) => f.slice(dir ? dir.length + 1 : 0).split('/')[0]!),
      ),
    ]
      .map((d) => (dir ? `${dir}/${d}` : d))
      .sort(comparePaths);
    return [
      ...here.map((file) => ({ file, level })),
      ...subdirs.flatMap((d) => order(d, Math.min(level + 1, 6))),
    ];
  };
  const all = order('', 1);
  const top = all.filter((p) => !p.file.includes('/')).map((p) => p.file);
  const index =
    DEFAULT_INDEX_FILENAMES.map((n) => top.find((f) => f.toLowerCase() === `${n}.md`)).find(
      Boolean,
    ) ??
    DEFAULT_INDEX_FILENAMES.map((n) => top.find((f) => f.toLowerCase() === `${n}.ipynb`)).find(
      Boolean,
    ) ??
    all.find((p) => extname(p.file) === '.md')?.file ??
    all[0]?.file;
  if (!index) return [];
  return [
    { file: index, level: 1 },
    ...all.filter((p) => p.file !== index).map((p) => ({ ...p, level: Math.max(p.level, 1) })),
  ];
}

/** What a MyST build of this project does that rendering from source does not. */
function skippedFor(config: ProjectConfig): string[] {
  const skipped: string[] = [];
  const plugins = (config.plugins ?? []).map((p) => p.path.split('/').pop());
  if (plugins.length) skipped.push(`plugins in myst.yml were not run (${plugins.join(', ')})`);
  if ((config as any).options?.['oaktree-sapling']) {
    skipped.push("oak's journal settings and plugins were not added");
  }
  if (config.exports?.length) skipped.push('exports (PDF, Word and others) were not built');
  return skipped;
}

/** Reads the project at the root of the repository. Throws when there is no `myst.yml`. */
export async function readProject(io: SourceIO): Promise<SourceProject> {
  const config = await readConfig(io, { path: CONFIG }, []);
  if (!config) throw new Error(`no ${CONFIG} at the root of the repository`);
  const toc = config.toc ? validateTOC(config.toc, validationOpts('toc')) : undefined;
  let bibliography = (config.bibliography ?? []).map((b) => resolvePath(CONFIG, b) ?? b);
  let listed: SourcePageLevel[];
  if (toc?.length) listed = await pagesFromToc(toc, io);
  else {
    const files = await io.listFiles();
    listed = pagesFromFiles(files, config.exclude);
    if (!config.bibliography) {
      bibliography = files.filter((f) => extname(f) === '.bib' && !ignoredPath(f));
    }
  }
  const skipped = skippedFor(config);
  const others = listed.filter((p) => !pageFile(p.file));
  if (others.length) skipped.push(`pages that are not markdown or notebooks were left out`);
  const seen: Record<string, number> = {};
  const pages = listed.filter((p) => pageFile(p.file));
  if (!pages.length) throw new Error('the project has no markdown or notebook pages');
  return {
    config,
    pages: pages.map((p, i) => ({
      file: p.file,
      level: p.level,
      slug: pageSlug(p.file, seen),
      title: i === 0 && config.title ? config.title : fileTitle(p.file),
    })),
    bibliography,
    skipped,
  };
}
