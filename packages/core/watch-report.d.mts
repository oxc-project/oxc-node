import type { MessagePort } from "node:worker_threads";

/** A report of files the watch parent should restart on. */
export interface WatchMessage {
  "watch:import": string[];
  /** Set on what the loader reports itself: a tsconfig it read, a path a failed resolve tried. */
  "oxc-node"?: true;
}

/** A glob the app expanded: the watcher restarts when a file that counts for it appears or disappears. */
export interface WatchGlob {
  /**
   * Folders to walk, as absolute paths or `file:` URLs. `depth` counts levels below `base`
   * (1: the files in it); absent, no limit.
   */
  roots: { base: string; depth?: number }[];
  /** Absolute patterns with `/`, for the watcher's `globMatcher`. */
  include: string[];
  /** The same for what does not count: one that matches a folder excludes everything in it. */
  exclude?: string[];
  /** Match files whose name starts with `.`, and walk such folders. */
  dot?: boolean;
  nocase?: boolean;
  /**
   * The files that existed when the app listed them, as absolute paths or `file:` URLs. Absent,
   * the watcher takes what its first walk finds.
   */
  files?: string[];
}

/** A report of the globs the app expanded. */
export interface WatchGlobMessage {
  "watch:glob": WatchGlob[];
  "oxc-node"?: true;
}

/** Takes the reports of files. */
export type WatchSink = (message: WatchMessage) => void;

/** Takes the reports of globs too, as a caller that passes `takeGlobs` needs. */
export type WatchGlobSink = (message: WatchMessage | WatchGlobMessage) => void;

/** The binding's `takeWatchDependencies`: the URLs recorded since the last call. */
export type TakeWatchDependencies = () => string[];

/** The binding's `takeWatchGlobs`: the `import.meta.glob` calls expanded since the last call. */
export type TakeWatchGlobs = () => WatchGlob[];

/**
 * Where this thread sends its reports, or `null` when nobody is watching
 * (`WATCH_REPORT_DEPENDENCIES` is unset, or the main thread has no IPC channel).
 * Each thread has one, which all copies of this package share: a second call returns the same.
 */
export declare function watchSink(): WatchGlobSink | null;

/**
 * Send what the binding recorded, one URL per message, marked `"oxc-node": true`, and then
 * what `takeGlobs` returns, in one `watch:glob` message when it is not empty.
 */
export declare function flush(sink: WatchSink, take: TakeWatchDependencies): void;
export declare function flush(
  sink: WatchGlobSink,
  take: TakeWatchDependencies,
  takeGlobs?: TakeWatchGlobs,
): void;

/** `fn`, flushing after each call whether it returns, throws or returns a promise. */
export declare function withFlush<F extends (...args: any[]) => any>(
  fn: F,
  sink: WatchSink,
  take: TakeWatchDependencies,
): F;
export declare function withFlush<F extends (...args: any[]) => any>(
  fn: F,
  sink: WatchGlobSink,
  take: TakeWatchDependencies,
  takeGlobs?: TakeWatchGlobs,
): F;

/**
 * `load`, a load hook, reporting each file to `sink` before it loads. Node.js can miss a file
 * that fails to load, and one that a worker thread loads.
 */
export declare function reportLoads<F extends (url: string, ...args: any[]) => any>(
  load: F,
  sink: WatchSink,
): F;

/**
 * Reports each file that this thread `require()`s to `sink`. The `load` hook of
 * `module.registerHooks()` does not get a native addon, and Node.js does not report one that a
 * worker thread loads.
 */
export declare function reportRequires(sink: WatchSink): void;

/**
 * For `module.register()`: a port to pass to the hooks thread, whose reports the
 * calling thread forwards to `sink`. It also drains `take` and `takeGlobs` before the
 * process ends, and reports the files the calling thread `require()`s, which the hooks do
 * not see.
 */
export declare function createRelay(sink: WatchSink, take: TakeWatchDependencies): MessagePort;
export declare function createRelay(
  sink: WatchGlobSink,
  take: TakeWatchDependencies,
  takeGlobs?: TakeWatchGlobs,
): MessagePort;
