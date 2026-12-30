// Runs a file in the process of oxnode. A second Node.js process costs more than the start of
// oxc-node and a small program together, so `oxnode app.ts` does without one where it can do what
// `node --enable-source-maps --import @oxc-node/core/register app.ts` does.
import type * as util from "node:util";

import { ignoreInput, ignoreOutput } from "@voidzero-dev/vite-task-client";

import { useCompileCache } from "./compile-cache.js";
import { canRunMain, type ProcessState, runMain } from "./run-main.js";

/**
 * The names of a test file. `node:test` reports where a test is through the source map only when
 * Node.js started with `--enable-source-maps`.
 */
const TEST_FILE =
  /(?:^|[\\/])(?:tests?|__tests__)[\\/]|(?:^|[\\/._-])(?:test|spec)(?:-[^\\/]*)?(?:\.[^\\/]*)?$/;

/**
 * Whether oxnode runs `args`, what follows it on the command line, in its own process.
 */
export function runsInProcess(args: string[], options: ProcessState = {}): boolean {
  const [file] = args;
  return (
    // No file is the REPL. An option before the file is one of Node.js, or `--help`.
    Boolean(file) &&
    !file.startsWith("-") &&
    file !== "watch" &&
    // The debugger of Node.js: `node inspect app.ts`.
    file !== "inspect" &&
    !TEST_FILE.test(file) &&
    canRunMain(options)
  );
}

/**
 * Runs `file`, with the rest of the command line as its arguments, as the main module of this
 * process, with the hooks and the source maps of oxc-node. Only for a `file` that `runsInProcess`
 * accepts.
 */
export async function runInProcess([file, ...args]: string[]): Promise<void> {
  // Faster than `import`: Node.js makes an ES module of each built-in module that is imported.
  const { fileURLToPath } = process.getBuiltinModule("node:url");
  const { realpathSync } = process.getBuiltinModule("node:fs");
  const register = import.meta.resolve("@oxc-node/core/register");
  mapCallSites();
  if (process.env.npm_lifecycle_event !== undefined && process.platform !== "win32") {
    dropForwardedInterrupt();
  }
  await runMain([file, ...args], {
    execArgv: ["--enable-source-maps", "--import", register],
    // Its name ends with `.mjs`.
    entry: realpathSync(fileURLToPath(register)),
    workerEnv: fileURLToPath(new URL("../worker-env.cjs", import.meta.url)),
    async load(main) {
      // Before `register`, so that the cache has the files of the loader too.
      const cache = useCompileCache(main);
      if (cache !== undefined) {
        // For `vp run`, which runs a cached task again when a file that the task read is gone.
        // These files do not change what the app does. Without `vp run`, this does nothing.
        ignoreInput(cache);
        ignoreOutput(cache);
      }
      await import(register);
    },
  });
}

/** `util.getCallSites()` maps positions by default only with `--enable-source-maps`. */
function mapCallSites() {
  const util = process.getBuiltinModule("node:util");
  const original = util.getCallSites;
  function getCallSites(
    count: number | util.GetCallSitesOptions = 10,
    options?: util.GetCallSitesOptions,
  ) {
    if (typeof count !== "number") {
      [count, options] = [10, count];
    }
    // One frame more, which is the one of this function. Node.js accepts 1 to 200.
    const frames = count >= 1 && count < 200 ? count + 1 : count;
    return original(frames, { ...options, sourceMap: options?.sourceMap ?? true }).slice(1);
  }
  util.getCallSites = getCallSites;
}

/** How long after a SIGINT the next one counts as the same Ctrl+C. */
const FORWARDED_WITHIN_MS = 200;

/**
 * Drops the second SIGINT of a Ctrl+C under `npm run`: the terminal sends one to all processes, and
 * npm sends its own to the process it started. The app would run its listener twice, or end in the
 * middle of the cleanup that a `process.once()` listener started.
 */
function dropForwardedInterrupt() {
  const emit = process.emit.bind(process) as (...args: any[]) => boolean;
  const kill = process.kill.bind(process);
  let timer: NodeJS.Timeout | undefined;
  // Without a listener, Node.js lets the next SIGINT end the process. So this one takes the place
  // of the last listener of the app.
  const hold = () => {};
  const release = () => {
    clearTimeout(timer);
    timer = undefined;
    process.removeListener("SIGINT", hold);
  };
  process.emit = (...args: any[]) => {
    if (args[0] === "SIGINT") {
      if (timer) {
        return true;
      }
      timer = setTimeout(release, FORWARDED_WITHIN_MS).unref();
    }
    return emit(...args);
  };

  // The app does not see `hold`: libraries in the signal-exit style raise the signal again when
  // theirs is the only listener, or when none is left.
  const listeners = process.listeners.bind(process);
  const rawListeners = process.rawListeners.bind(process);
  const listenerCount = process.listenerCount.bind(process);
  const visible = (list: Function[]) => list.filter((listener) => listener !== hold);
  process.listeners = ((event: "SIGINT") => visible(listeners(event))) as typeof listeners;
  process.rawListeners = ((event: "SIGINT") => visible(rawListeners(event))) as typeof listeners;
  // Node.js counts them too when one is removed, and stops listening for the signal at none. Its
  // `removeListener` listener is between these two, and has to count `hold`.
  let isRemoving = false;
  process.prependListener("removeListener", (event) => {
    isRemoving = event === "SIGINT";
    if (isRemoving && timer && listenerCount("SIGINT") === 0) {
      process.on("SIGINT", hold);
    }
  });
  process.on("removeListener", () => {
    isRemoving = false;
  });
  process.listenerCount = (event: string | symbol, ...rest: any[]) =>
    event === "SIGINT" && rest.length === 0 && !isRemoving
      ? visible(rawListeners(event)).length
      : listenerCount(event, ...rest);

  // An app that has cleaned up ends itself with the signal it got.
  process.kill = (pid, signal) => {
    if (timer && pid === process.pid) {
      release();
    }
    return kill(pid, signal);
  };
}
