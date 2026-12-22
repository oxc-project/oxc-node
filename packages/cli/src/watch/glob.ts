import { readdirSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { digestOf } from "@oxc-node/core/watch-report";

import type { GlobWatch } from "./dirs.js";
import type { WatchGlob, WatchOptions } from "../../watch.d.ts";

// "oxc": reported by oxc-node (a tsconfig, a missing file), not by Node.js. Like "graph",
// it counts for one run.
export type Source = "graph" | "oxc" | "walk" | "literal";
export type Verdict = "watch" | "exclude" | "default-ignore";

export interface Matcher {
  /** exclude > include match > default ignores > graph. Walked files must match an include. */
  classify(absPath: string, source: Source): Verdict;
  /** Folders to walk for `--include` globs and literal folders. `depth` counts path parts below `base`. */
  roots(): { base: string; depth: number }[];
  /** `--include` patterns naming one file, which may not exist yet. */
  literals(): string[];
  /** Whether a walk skips a folder below one of its roots. */
  pruneDir(absDir: string): boolean;
  /** Whether `--exclude` covers a file: `classify` says `"exclude"` for it, whatever the source. */
  excludes(absPath: string): boolean;
  /** Whether `--exclude` covers a folder and everything in it: the part of `pruneDir` that globs reported by the app obey too. */
  excludesDir(absDir: string): boolean;
}

/** What the embedder's `globMatcher` returns for one `watch:glob` entry. */
export type GlobTest = ReturnType<NonNullable<WatchOptions["globMatcher"]>>;

/** `path.posix.matchesGlob`, which Node.js 22.5 added; `what` names the globs that need it. */
function nodeMatchesGlob(what: string): (p: string, g: string) => boolean {
  const matchesGlob = path.posix.matchesGlob as ((p: string, g: string) => boolean) | undefined;
  if (typeof matchesGlob !== "function") {
    throw new Error(`${what} need Node.js 22.5 or later (path.matchesGlob)`);
  }
  return matchesGlob;
}

// `@ + !` mean something only before `(`: scoped packages and `(group)` folders are literal.
const GLOB_CHARS = /[*?[\]{}]|[+@!]\(/;

const MAX_EXPANSIONS = 64;

/**
 * `a/{b,c/d}/e` → `a/b/e`, `a/c/d/e`. Groups without a comma (`{1..3}`) stay. Too many
 * alternatives: the pattern as it is. `\\` escapes, except on Windows, where it is a separator.
 */
export function expandBraces(pattern: string, win: boolean): string[] {
  let depth = 0;
  let start = -1;
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === "\\" && !win) {
      i++;
    } else if (c === "{") {
      if (depth++ === 0) start = i;
    } else if (c === "}" && depth > 0 && --depth === 0) {
      const alts = splitTop(pattern.slice(start + 1, i), win);
      if (alts.length < 2) continue;
      const [pre, post] = [pattern.slice(0, start), pattern.slice(i + 1)];
      const out: string[] = [];
      for (const alt of alts) {
        for (const one of expandBraces(pre + alt + post, win)) {
          out.push(one);
          if (out.length > MAX_EXPANSIONS) return [pattern];
        }
      }
      return out;
    }
  }
  return [pattern];
}

// Split a group's body at its own commas, not those of groups inside it.
function splitTop(body: string, win: boolean): string[] {
  const out: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === "\\" && !win) i++;
    else if (c === "{") depth++;
    else if (c === "}" && depth > 0) depth--;
    else if (c === "," && depth === 0) {
      out.push(body.slice(from, i));
      from = i + 1;
    }
  }
  out.push(body.slice(from));
  return out;
}

export const isDirOnDisk = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const isFileOnDisk = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

export function realOf(p: string): string | undefined {
  try {
    return realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/**
 * Whether a link to a folder, in a folder `level` levels below its root, leads back to a folder it
 * is in: a walk that enters it would not end.
 */
export function leadsBack(link: string, level: number): boolean {
  const real = realOf(link);
  if (real === undefined) return true;
  let dir = link;
  for (let l = level; l >= 0; l--) {
    dir = path.dirname(dir);
    if (realOf(dir) === real) return true;
  }
  return false;
}

export function makeMatcher(opts: {
  cwd: string;
  include: string[];
  exclude: string[];
  platform: NodeJS.Platform;
  /** Folders whose files are never graph files (oxc-node itself). */
  ignoreDirs?: string[];
  isDir?: (absPath: string) => boolean;
}): Matcher {
  const win = opts.platform === "win32";
  const native = win ? path.win32 : path.posix;
  // A glob ending in `/` names folders: `src/*/` is everything below them, as `src/*/**`.
  const dirGlob = (p: string) =>
    GLOB_CHARS.test(p) && (win ? /[\\/]$/ : /\/$/).test(p) ? `${p}**` : p;
  const include = opts.include.map(dirGlob);
  const exclude = opts.exclude.map(dirGlob);
  const isDir = opts.isDir ?? isDirOnDisk;
  // Globs use `/`. Only Windows turns `\` into `/`: elsewhere it is a glob escape.
  // Windows paths are case-insensitive, and `matchesGlob` is not.
  const norm = (p: string) => (win ? p.replaceAll("\\", "/").toLowerCase() : p);
  const cwd = norm(opts.cwd);
  // On Windows `/x` is on cwd's drive: `C:/x`.
  const drive = win ? native.resolve(opts.cwd, "/").replace(/[\\/]$/, "") : "";
  // `C:src` is relative to the current folder on C:.
  const rooted = (pattern: string) =>
    !win
      ? pattern
      : /^[\\/](?![\\/])/.test(pattern)
        ? drive + pattern
        : /^[A-Za-z]:(?![\\/])/.test(pattern)
          ? native.resolve(opts.cwd, pattern)
          : pattern;
  // Without a trailing `/`, so `--exclude dist/` matches `dist/a.js`; a root keeps its own.
  // On Windows, resolved as a Windows path: a posix join turns a UNC `//server` into `/server`.
  const absolute = (pattern: string) => {
    const abs = win
      ? norm(native.resolve(opts.cwd, rooted(pattern)))
      : path.posix.isAbsolute(pattern)
        ? pattern
        : path.posix.join(cwd, pattern);
    return /^([a-z]:)?\/+$/i.test(abs) ? abs : abs.replace(/\/+$/, "");
  };

  const globs = [...include, ...exclude].filter((p) => GLOB_CHARS.test(p));
  const matchesGlob = globs.length ? nodeMatchesGlob("--include and --exclude globs") : undefined;

  // A literal matches itself and everything below it. A root (`/`, `c:/`) already ends in `/`.
  const literal = (lit: string) => {
    const below = lit.endsWith("/") ? lit : `${lit}/`;
    return (n: string) => n === lit || n.startsWith(below);
  };
  // A relative glob is matched against the path relative to cwd, so `[ ] { }` in cwd stay literal.
  const glob = (pattern: string) => {
    if (native.isAbsolute(rooted(pattern))) {
      const g = norm(rooted(pattern));
      return (n: string) => matchesGlob!(n, g);
    }
    const g = path.posix.normalize(norm(pattern));
    return (n: string) => matchesGlob!(path.posix.relative(cwd, n), g);
  };

  const excludes = exclude.map((p) => (GLOB_CHARS.test(p) ? glob(p) : literal(absolute(p))));
  const treeExcludes = exclude.filter((p) => /[\\/]\*\*$/.test(p)).map(glob);
  const includes: ((n: string) => boolean)[] = [];
  // The parts of each include glob below its base, to tell when one names a folder that walks
  // skip by default: `packages/**/node_modules/pkg/**`, `**/.storybook/*.ts`. Each holds only
  // below its own base, so `src/**/*.ts` next to it still skips `src/node_modules`.
  const named: { base: string; parts: string[] }[] = [];
  const roots: { base: string; depth: number }[] = [];
  const literals: string[] = [];
  for (const pattern of include) {
    if (!GLOB_CHARS.test(pattern)) {
      const abs = native.resolve(opts.cwd, pattern);
      if (isDir(abs)) {
        includes.push(literal(norm(abs)));
        roots.push({ base: abs, depth: Infinity });
      } else {
        // A file, or nothing yet: it may also come (back) as a folder, walked once it does.
        includes.push(literal(norm(abs)));
        literals.push(abs);
        roots.push({ base: abs, depth: Infinity });
      }
      continue;
    }
    includes.push(glob(pattern));
    // `{src/**,node_modules/**}/*.ts`: a group can hold `/`, so expand groups before splitting.
    for (const one of expandBraces(pattern, win)) {
      const parts = one.split(win ? /[\\/]/ : "/");
      let baseLen = 0;
      while (baseLen < parts.length - 1 && !GLOB_CHARS.test(parts[baseLen])) baseLen++;
      const rest = parts.slice(baseLen);
      // `/*.json` and `C:/*.json` start at the root, not at cwd.
      const fixed = baseLen === 0 ? "." : parts.slice(0, baseLen).join("/") || "/";
      const base = native.resolve(opts.cwd, /^[A-Za-z]:$/.test(fixed) ? `${fixed}/` : fixed);
      named.push({ base: norm(base), parts: rest.map(norm) });
      roots.push({ base, depth: rest.includes("**") ? Infinity : rest.length });
    }
  }

  const ignoreDirs = (opts.ignoreDirs ?? []).map(norm);
  const excluded = (n: string) => excludes.some((m) => m(n));
  // `**/dist/**` matches what is inside dist, not dist itself. Only such a `/**` exclude
  // speaks for every child: `dir/!(keep)` leaves `dir/keep`.
  const excludesDir = (n: string) => excluded(n) || treeExcludes.some((m) => m(`${n}/__probe__`));

  return {
    classify(absPath, source) {
      const n = norm(absPath);
      if (excluded(n)) return "exclude";
      if (includes.some((m) => m(n))) return "watch";
      if (source === "literal") return "watch";
      if (source === "walk") return "default-ignore";
      // A tsconfig can `extends` one from a package.
      const inNodeModules = source !== "oxc" && n.split("/").includes("node_modules");
      if (inNodeModules || ignoreDirs.some((d) => literal(d)(n))) {
        return "default-ignore";
      }
      return "watch";
    },
    roots: () => roots,
    literals: () => literals,
    pruneDir(absDir) {
      const n = norm(absDir);
      const name = path.posix.basename(n);
      // Whether the folders from the base down to this one fit the include's parts in order, with
      // this one named by a part. A part names it when it matches it but not just any name:
      // `.storybook`, `{node_modules,src}`, `@(node_modules|src)` do; `*` and `**` never walk
      // into every node_modules.
      const fits = (dirs: string[], parts: string[], i = 0, j = 0): boolean => {
        if (i === dirs.length) return true;
        const part = parts[j];
        // The last part is for files, unless it is `**`.
        if (part === undefined || (j === parts.length - 1 && part !== "**")) return false;
        const last = i === dirs.length - 1;
        if (part === "**") {
          return fits(dirs, parts, i, j + 1) || (!last && fits(dirs, parts, i + 1, j));
        }
        const ok = GLOB_CHARS.test(part)
          ? matchesGlob!(dirs[i], part) && !(last && matchesGlob!("oxnode-any-name", part))
          : part === dirs[i];
        return ok && fits(dirs, parts, i + 1, j + 1);
      };
      const skipped =
        (name === "node_modules" || name.startsWith(".")) &&
        !named.some(
          (include) =>
            // A folder in the fixed part (`node_modules/pkg/**`) is named by it.
            n === include.base ||
            (n.startsWith(include.base.endsWith("/") ? include.base : `${include.base}/`) &&
              fits(n.slice(include.base.replace(/\/$/, "").length + 1).split("/"), include.parts)),
        );
      return skipped || excludesDir(n);
    },
    excludes: (absPath) => excluded(norm(absPath)),
    excludesDir: (absDir) => excludesDir(norm(absDir)),
  };
}

// The folder an absolute pattern starts in: what is before its first glob character, unescaped.
function literalDir(glob: string): string {
  const head = glob.match(/^(?:\\.|[^\\*?[\]{}])*/)![0];
  return head.slice(0, head.lastIndexOf("/")).replace(/\\(.)/g, "$1");
}

/**
 * The `mayEnter` of a glob whose matcher has none: not `node_modules`, nor, without `dot`, a
 * folder whose name starts with `.`, unless an `include` pattern starts in or below it.
 */
function defaultMayEnter(glob: WatchGlob, win: boolean): (dir: string) => boolean {
  const norm = (p: string) => (win ? p.toLowerCase() : p);
  const starts = glob.include.map((g) => `${norm(literalDir(g))}/`);
  return (absDir) => {
    const dir = norm(absDir);
    const name = path.posix.basename(dir);
    if (name !== "node_modules" && (glob.dot || !name.startsWith("."))) return true;
    return starts.some((start) => start.startsWith(`${dir}/`));
  };
}

/**
 * The default test for a glob the app reported, when the embedder gives no `globMatcher`: a
 * file counts when an `include` pattern matches it and no `exclude` pattern matches it or a
 * folder it is in, by `path.matchesGlob`. `dot` and `nocase` do not change it. It has no
 * `mayEnter`, so {@link defaultMayEnter} picks the folders.
 */
export function defaultGlobMatcher(glob: { include: string[]; exclude?: string[] }): GlobTest {
  const matchesGlob = nodeMatchesGlob("globs");
  const { include, exclude = [] } = glob;
  const excludes = exclude.flatMap((g) => [g, `${g}/**`]);
  return {
    matches: (file) =>
      include.some((g) => matchesGlob(file, g)) && !excludes.some((g) => matchesGlob(file, g)),
  };
}

/** The files below `roots` that match, in linked folders too: what an app's glob finds now. */
function listFiles(
  roots: GlobWatch["roots"],
  matches: (file: string) => boolean,
  mayEnter: (dir: string) => boolean,
): string[] {
  const found: string[] = [];
  const walk = (dir: string, level: number, depth: number) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const link = e.isSymbolicLink();
      if (link ? isDirOnDisk(full) : e.isDirectory()) {
        if (level + 1 >= depth || !mayEnter(full) || (link && leadsBack(full, level))) continue;
        walk(full, level + 1, depth);
      } else if ((link ? isFileOnDisk(full) : e.isFile()) && matches(full)) {
        found.push(full);
      }
    }
  };
  for (const { base, depth } of roots) walk(base, 0, depth);
  return found;
}

/**
 * The watch of one entry of a `watch:glob` report, by `test`, what the embedder's `globMatcher`
 * returned for it. `--exclude` holds for every file and folder, the files the app listed too,
 * and the walk skips `.git`, as Vite's watcher does. Beyond that, `mayEnter` decides which
 * folders the walk enters, the rule the app's files were listed with; without it,
 * {@link defaultMayEnter} does.
 */
export function globWatch(
  glob: WatchGlob,
  test: GlobTest,
  matcher: Pick<Matcher, "excludes" | "excludesDir">,
  platform: NodeJS.Platform,
): GlobWatch {
  const win = platform === "win32";
  const slash = (p: string) => (win ? p.replaceAll("\\", "/") : p);
  const isGit = win ? /\/\.git$/i : /\/\.git$/;
  const mayEnter = test.mayEnter?.bind(test) ?? defaultMayEnter(glob, win);
  // The embedder's code: what it throws for does not count.
  const ask = (rule: (p: string) => boolean, p: string) => {
    try {
      return rule(p);
    } catch {
      return false;
    }
  };
  const roots = glob.roots.map((r) => ({ base: r.base, depth: r.depth ?? Infinity }));
  const { files, filesDigest: digest } = glob;
  return {
    roots,
    files,
    digested:
      files === undefined && digest !== undefined
        ? {
            key: JSON.stringify([glob.roots, glob.include, glob.exclude, digest]),
            find: () => {
              // As the app found them: `--exclude` and `.git` are the watcher's own rules.
              const now = listFiles(
                roots,
                (file) => ask((p) => test.matches(p), slash(file)),
                (dir) => ask(mayEnter, slash(dir)),
              );
              return digestOf(now) === digest ? now : undefined;
            },
          }
        : undefined,
    // `--exclude` second: its globs cost more than the embedder's matcher.
    counts: (file) => ask((p) => test.matches(p), slash(file)) && !matcher.excludes(file),
    prune: (absDir) => {
      const dir = slash(absDir);
      return isGit.test(dir) || matcher.excludesDir(absDir) || !ask(mayEnter, dir);
    },
  };
}
