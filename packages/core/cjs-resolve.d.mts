import type { TakeWatchDependencies, WatchSink } from "./watch-report.mjs";

/** The caller's binding, such as `import * as binding from "@oxc-node/core"`. */
export interface CjsResolveBinding {
  createResolve: (
    options: { getCurrentDirectory: () => string },
    specifier: string,
    context: {
      conditions: string[];
      importAttributes: Record<string, string>;
      parentURL: string;
    },
    nextResolve: (url: string) => { url: string },
  ) => unknown;
  /** Finds the same files as `createResolve` in less time, and is called in its place. */
  resolveForRequire?: (
    cwd: string,
    parent: string,
    specifier: string,
    conditions: string[],
  ) => string | null;
  /**
   * As `resolveForRequire`, but `null` for a file that is not there anymore. With it and
   * `wrapsNode`, one call finds a file that is required by a relative path.
   */
  findForRequire?: (
    cwd: string,
    parent: string,
    specifier: string,
    conditions: string[],
  ) => string | null;
  /** Resolves a runtime helper the compiled code requires, and returns `undefined` for others. */
  resolveHelper?: (...args: Parameters<ResolveFilename>) => string | undefined;
  takeWatchDependencies: TakeWatchDependencies;
  transformsDep: (path: string) => boolean;
  tsconfigPathCandidates: (cwd: string, parent: string, specifier: string) => string[];
  /**
   * Where to report what a resolve read or looked for, such as this thread's `watchSink()`.
   * The binding records it only after `enableWatchReport()`.
   */
  watch?: WatchSink | null;
  /**
   * Whether `resolveFilename` is Node.js' own function, which no other code has replaced. It is
   * then not called for a file that the binding finds, which is faster.
   */
  wrapsNode?: boolean;
}

/** Node.js' `Module._resolveFilename`. */
export type ResolveFilename = (
  this: unknown,
  request: string,
  parent: unknown,
  isMain: boolean,
  options?: unknown,
) => string;

/**
 * A `Module._resolveFilename` that finds what an ES module compiled to CommonJS imported:
 * tsconfig `paths` and `baseUrl`, `./lib.js` that names `lib.ts`, and a TypeScript source
 * before the compiled output beside it. `resolveFilename` is the one it replaces, and
 * resolves everything else. The caller installs it, and compiles the files it finds.
 */
export declare function createResolveFilename(
  resolveFilename: ResolveFilename,
  binding: CjsResolveBinding,
): ResolveFilename;
