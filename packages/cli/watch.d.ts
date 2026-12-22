// The types of `@oxc-node/cli/watch`. The source imports the options and the report from here;
// `runWatch` is in src/watch/command.ts.

export interface WatchOptions {
  /**
   * The Node.js flags that load the app's hooks, put before the user's Node.js options:
   * `node <loaderArgs> <node options> <entry> <script args>`.
   * Default: `["--enable-source-maps", "--import", "@oxc-node/core/register" as a URL]`.
   */
  loaderArgs?: string[];
  /**
   * Folders of the loader's own files, which show up in the module graph but are never
   * watched. Each folder's real path counts too. Default: the folder of
   * `@oxc-node/core/register` when `loaderArgs` is not given, else none.
   */
  ignoreDirs?: string[];
  /**
   * The command as the user types it, in errors, the usage line and `--help`. Its first
   * word tags the log lines. Default: `"oxnode watch"`.
   */
  name?: string;
  /**
   * Builds the test for one entry of a `watch:glob` report: `matches(file)`, whether a file
   * counts for it, and optionally `mayEnter(dir)`, whether the walk enters a folder. Each gets an
   * absolute path with `/` on every platform, its case kept. Default: an `include` pattern
   * matches the file and no `exclude` pattern matches it or a folder it is in, by
   * `path.matchesGlob`; without `mayEnter`, the walk skips `node_modules`, and folders that
   * start with `.` unless `dot` is set, but not a folder that an `include` pattern names before
   * its first glob character.
   */
  globMatcher?: (glob: WatchGlob) => {
    matches(file: string): boolean;
    mayEnter?(dir: string): boolean;
  };
}

/** One entry of a `watch:glob` report, with its paths resolved. */
export interface WatchGlob {
  /** Folders to walk. `depth` counts levels below `base` (1: the files in it); absent, no limit. */
  roots: { base: string; depth?: number }[];
  /** Absolute patterns with `/`. */
  include: string[];
  /** The same for what does not count: one that matches a folder excludes everything in it. */
  exclude?: string[];
  /** Match files whose name starts with `.`, and walk such folders. */
  dot?: boolean;
  nocase?: boolean;
  /** The files that existed when the app listed them. Absent, what the first walk finds. */
  files?: string[];
  /** In place of `files`, for a list too long to send: `digestOf` it, from `@oxc-node/core/watch-report`. */
  filesDigest?: string;
}

/**
 * Run the watcher until it stops, and resolve with the exit code. Until then it owns
 * SIGINT, SIGTERM and SIGHUP, stdin (for Return) and the process's IPC channel.
 */
export declare function runWatch(argv: string[], options?: WatchOptions): Promise<number>;
