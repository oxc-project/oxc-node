import type {
  InitializeHook,
  LoadFnOutput,
  LoadHook,
  ResolveFnOutput,
  ResolveHook,
} from "node:module";
import type { MessagePort } from "node:worker_threads";

import type { addHook } from "pirates";

import type { CjsResolveBinding, ResolveFilename } from "./cjs-resolve.mjs";
import type { TakeWatchDependencies, TakeWatchGlobs } from "./watch-report.mjs";

/**
 * The functions of a binding that the loader calls. `index.js` has all of them. Another binding can
 * need an adapter, which can also check what `load` and `transformForRequire` return.
 */
export interface LoaderBinding {
  OxcTransformer: new (
    cwd: string,
    helperModuleName: string,
  ) => {
    /** `map` is a source map as JSON. Code that `load` compiled comes back as it is. */
    transformForRequire(path: string, source: string): { code: string; map?: string };
    /** Only for `runsLast`: the same code for a file, `null` if it cannot be read. */
    loadForRequire?(path: string): string | null;
  };
  createResolve: CreateResolve;
  /** Only for `runsLast`. */
  createLastResolve?: CreateResolve;
  findForRequire?: CjsResolveBinding["findForRequire"];
  resolveForRequire?: CjsResolveBinding["resolveForRequire"];
  load: (
    url: string,
    context: any,
    nextLoad: (url: string, context?: any) => any,
    helperModuleName: string,
  ) => any;
  /** Only for `runsLast`: `load` for the ES module in a file, `null` if it cannot be read. */
  loadModule?: (url: string, helperModuleName: string) => string | null;
  transformsDep: CjsResolveBinding["transformsDep"];
  tsconfigPathCandidates: CjsResolveBinding["tsconfigPathCandidates"];
  enableWatchReport: () => void;
  takeWatchDependencies: TakeWatchDependencies;
  takeWatchGlobs: TakeWatchGlobs;
  /** The settings of this thread, which `module.register()` sends to the thread of the hooks. */
  freezeTsconfig: (cwd: string) => { path?: string; source?: string };
  freezeTransformDeps: () => string;
  getImportGlob: () => boolean;
  /** The same settings, applied on the thread of the hooks. */
  initializeLoader: (path?: string, source?: string) => void;
  setTransformDeps: (mode?: string) => void;
  setImportGlob: (enabled: boolean) => void;
  /** Only for a caller that registers the hooks itself, with a `tsconfigPath`. */
  setTsconfigPath?: (path?: string) => void;
}

type CreateResolve = (
  options: { getCurrentDirectory: () => string },
  specifier: string,
  context: any,
  nextResolve: (specifier: string, context?: any) => any,
) => any;

/** The runtime helpers that compiled code loads. */
export interface LoaderHelpers {
  /** The module name that the binding puts before `/helpers/<name>`. */
  moduleName: string;
  /**
   * Resolves the `import` of a helper, and returns `undefined` for any other specifier. With
   * `module.register()`, `nextResolve` returns a promise, and the result can be one.
   */
  resolveImport<Context, Result extends ResolveFnOutput | Promise<ResolveFnOutput>>(
    specifier: string,
    context: Context,
    nextResolve: (specifier: string, context?: Context) => Result,
  ): Result | ResolveFnOutput | undefined;
  /** Makes the `resolveHelper` of `createResolveFilename()`, which replaces `resolveFilename`. */
  createRequireResolver(
    resolveFilename: ResolveFilename,
  ): NonNullable<CjsResolveBinding["resolveHelper"]>;
}

export interface LoaderOptions {
  /** Set its tsconfig, `setTransformDeps()` and `setImportGlob()` before `installRequire()`. */
  binding: LoaderBinding;
  helpers: LoaderHelpers;
  /** `addHook` of `pirates`, which a caller can bundle. */
  addHook: typeof addHook;
  /** What to give `module.register()`: a module that exports what `createThreadHooks()` returns. */
  hookModule: { specifier: string | URL; parentURL?: string };
  /**
   * Whether no other code registered hooks or replaced `Module._resolveFilename` before. Faster:
   * no hook then has to see the files that the binding finds. The default is `false`.
   */
  runsLast?: boolean;
}

/**
 * Has `require()` resolve and compile as `import` does, and turns on source maps and the reports of
 * watch mode. Call it first, on each thread that runs the preload.
 */
export declare function installRequire(options: LoaderOptions): void;

/**
 * Registers the hooks with `module.registerHooks()`. The first `module.register()` of the program
 * moves them to the thread of its hooks, as `registerOffThread()` registers them. Needs Node.js
 * 22.22.3, 24.11.1 or 26: see `canRegisterSyncHooks()` in `register.mjs`. On the thread of
 * `module.register()`, where Node.js runs the `--require` preloads again, it needs 24.12 or 26.
 */
export declare function registerInThread(options: LoaderOptions): void;

/**
 * Registers the hooks with `module.register()`, which Node.js 22 cannot run from a `--require`. It
 * shares no state with `installRequire()`, so another copy of this file can call it.
 */
export declare function registerOffThread(
  options: Pick<LoaderOptions, "binding" | "hookModule" | "runsLast">,
): void;

/** What `module.register()` sends to `initialize()`. */
export interface ThreadHooksData {
  tsconfig?: { path?: string; source?: string };
  /** The old shape of `tsconfig`. */
  tsconfigPath?: string | null;
  transformDeps?: string | null;
  importGlob?: boolean;
  runsLast?: boolean;
  usesLoader?: boolean;
  watchPort?: MessagePort;
}

/** The hooks for `module.register()`. Call it once, in the module that exports them. */
export declare function createThreadHooks(options: Pick<LoaderOptions, "binding" | "helpers">): {
  initialize: InitializeHook<ThreadHooksData | undefined>;
  load: LoadHook;
  resolve: ResolveHook;
};

/**
 * Whether Node.js runs the CommonJS source that a `load` hook returns without a defect (24.18 and
 * 26.2). On other releases, its CommonJS loader runs the files that the binding compiles.
 */
export declare function runsCommonJsSource(version?: string): boolean;

export interface TaggedHelpers extends LoaderHelpers {
  /** Whether no other copy of this package is registered on this thread. */
  isOnlyCopy(): boolean;
}

/** The helpers of `@oxc-node/core`. A binding of another package needs its own. */
export declare function createTaggedHelpers(binding: {
  helperTag(directory: string): string;
}): TaggedHelpers;

/** The part of Node.js' `Module` that has a handler for each extension. */
export interface CommonJsHandlers {
  _extensions: Partial<Record<string, (module: any, filename: string) => void>>;
}

/** Hides the `.cjs` handler of `pirates` from Node.js. `earlier` is the one before `pirates`. */
export declare function hideCjsHandler(
  module: CommonJsHandlers,
  earlier: CommonJsHandlers["_extensions"][string],
): void;

/** Whether the binding's `load` compiled this source from an ES module to CommonJS. */
export declare function isCompiledToCommonJs(source: unknown): boolean;

/** Has the CommonJS loader run the file, if `load` compiled it, for `module.registerHooks()`. */
export declare function runWithCommonJsLoader<
  Result extends Pick<LoadFnOutput, "format" | "source">,
>(result: Result): Result;

/** Gives the binding's error for `require()` with top-level await the code of Node.js. */
export declare function withRequireAsyncModuleCode<T>(error: T): T;
