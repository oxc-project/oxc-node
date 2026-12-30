// Runs a file as the main module of a process that is already running, as if Node.js had started it.
// `oxnode` does this, and `vpx` of Vite+, which bundles this file.
import type { WorkerOptions } from "node:worker_threads";

/**
 * Whether Node.js has the complete `module.registerHooks()`. Without it, the hooks run on their own
 * thread, which has to exist before the main module loads. `register.mjs` of `@oxc-node/core`
 * explains the versions.
 */
function hasSyncHooks(version: string): boolean {
  const [major, minor, patch] = version.split(".", 3).map((part) => Number.parseInt(part, 10));
  const since = (fixedMinor: number, fixedPatch: number) =>
    minor > fixedMinor || (minor === fixedMinor && patch >= fixedPatch);
  return major >= 26 || (major === 24 && since(11, 1)) || (major === 22 && since(22, 3));
}

/**
 * Options in `NODE_OPTIONS` that need Node.js to start the file itself: they load code before
 * the tool, or treat the main module in a way of their own.
 */
const NEEDS_OWN_PROCESS =
  /(?:^|[\s"])(?:-r|--(?:require|import|(?:experimental-)?loader|watch(?:-.*)?|entry-url|inspect-(?:brk|wait)|preserve-symlinks-main|experimental-test-module-mocks))(?=[\s"=]|$)/;

/** What `canRunMain` looks at. The default is this process. */
export interface ProcessState {
  env?: NodeJS.ProcessEnv;
  execArgv?: string[];
  permission?: Pick<NodeJS.ProcessPermission, "has">;
  pid?: number;
  version?: string;
}

/** Whether `runMain` can do in this process what a new Node.js process would do. */
export function canRunMain({
  env = process.env,
  execArgv = process.execArgv,
  permission = process.permission,
  pid = process.pid,
  version = process.versions.node,
}: ProcessState = {}): boolean {
  return (
    // A process with this id ignores a signal that it does not listen for, so `docker stop` would
    // have to wait for its timeout. A tool with this id has to start the app in a second process.
    pid !== 1 &&
    // With `--permission`, Node.js always lets a process read the file that it starts with. That has
    // to be the file of the app. Without `--allow-child-process`, there can be no second process.
    !permission?.has("child") &&
    execArgv.length === 0 &&
    !NEEDS_OWN_PROCESS.test((env.NODE_OPTIONS ?? "").replaceAll("_", "-")) &&
    ["", "0", "false"].includes(env.OXC_ASYNC_HOOKS ?? "") &&
    hasSyncHooks(version)
  );
}

/** How an app gets its hooks. */
export interface Loader {
  /** The options of Node.js that load the hooks, for the processes and workers of the app. */
  execArgv: string[];
  /** Loads the hooks into this process. It gets the path of the app. */
  load(main: string): Promise<void>;
  /**
   * The real path of a file that is an ES module by its name or its `package.json`. The app takes
   * its place, so it does not run.
   */
  entry: string;
  /** The path of `worker-env.cjs`. */
  workerEnv: string;
}

/**
 * Runs `file` with `args` as the main module of this process, with the hooks of `loader`. Only
 * where `canRunMain` allows it.
 */
export async function runMain([file, ...args]: string[], loader: Loader): Promise<void> {
  // Faster than `import`: Node.js makes an ES module of each built-in module that is imported.
  const NodeModule = process.getBuiltinModule("node:module");
  const { resolve: resolvePath } = process.getBuiltinModule("node:path");
  const { pathToFileURL } = process.getBuiltinModule("node:url");
  const { realpathSync } = process.getBuiltinModule("node:fs");

  // As if Node.js had started the file. `child_process.fork()` and `cluster` start their processes
  // with `execArgv`.
  process.execArgv = [...loader.execArgv];
  const main = resolvePath(file);
  // One by one, because a call with thousands of arguments (`splice(…, ...args)`) can overflow the
  // stack.
  const { argv } = process;
  argv.length = args.length + 2;
  argv[1] = main;
  for (const [index, arg] of args.entries()) {
    argv[index + 2] = arg;
  }
  // `resolveMainPath()` of Node.js, which runs before the loader adds its extensions.
  const found = (NodeModule.Module as unknown as ModuleInternals)._findPath(main, null, true);
  const mainURL = pathToFileURL(found ? realpathSync(found) : main).href;

  passHooksToWorkers(loader);
  // The hooks update the exports of the built-in modules that were just changed.
  await loader.load(main);

  // Node.js runs a file as an ES module, or not, by its format when `--import` is on the command
  // line. Without it, `runMain()` leaves a file to the CommonJS loader when the `package.json` has
  // no `"type"`, and that loader refuses top-level `await`. So it gets the path of an ES module, and
  // the hook puts the file in its place.
  const entryURL = pathToFileURL(loader.entry).href;
  const hook = NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== entryURL) {
        return nextResolve(specifier, context);
      }
      hook.deregister();
      return nextResolve(mainURL, context);
    },
  });
  NodeModule.runMain(loader.entry);
}

interface ModuleInternals {
  _findPath(request: string, paths: string[] | null, isMain: boolean): string | false;
}

/** The variables that hold options of Node.js, which it reads again for a worker with `execArgv`. */
const OPTION_VARIABLES = [
  "NODE_OPTIONS",
  "NODE_PENDING_DEPRECATION",
  "NODE_PRESERVE_SYMLINKS",
  "NODE_PRESERVE_SYMLINKS_MAIN",
  "NODE_REDIRECT_WARNINGS",
];

type Variables = [name: string, value: string | undefined][];

const optionVariables = (): Variables => OPTION_VARIABLES.map((name) => [name, process.env[name]]);

function setVariables(variables: Variables) {
  for (const [name, value] of variables) {
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
}

/**
 * Makes a worker load the hooks. It inherits the options of the command line, `--import` among
 * them, and this process has none. So it gets them as its `execArgv`.
 *
 * A worker without `execArgv` and `env` has the options that this process started with. With
 * `execArgv`, Node.js reads them from the environment as it is now. So if the app has changed it,
 * the variables of the start are back while Node.js reads them, and `worker-env.cjs` corrects the
 * copy of the worker before the code of the app runs.
 */
function passHooksToWorkers({ execArgv, workerEnv }: Loader) {
  const workerThreads = process.getBuiltinModule("node:worker_threads");
  const { setEnvironmentData, SHARE_ENV, Worker } = workerThreads;
  const atStart = optionVariables();
  workerThreads.Worker = class extends Worker {
    static {
      Object.defineProperty(this, "name", { value: "Worker" });
    }
    constructor(filename: string | URL, options: WorkerOptions = {}) {
      const env = options?.env;
      const now = optionVariables();
      const hasChanged =
        options?.execArgv == null &&
        (env == null || env === SHARE_ENV) &&
        now.some(([, value], index) => value !== atStart[index][1]);
      // With `SHARE_ENV`, there is no copy.
      const hasCopy = hasChanged && env !== SHARE_ENV;
      const preload = hasCopy ? ["--require", workerEnv] : [];
      if (hasChanged) {
        setVariables(atStart);
      }
      if (hasCopy) {
        setEnvironmentData(workerEnv, now);
      }
      try {
        super(
          filename,
          options?.execArgv == null ? { ...options, execArgv: [...preload, ...execArgv] } : options,
        );
      } finally {
        if (hasChanged) {
          setVariables(now);
        }
        if (hasCopy) {
          setEnvironmentData(workerEnv, undefined);
        }
      }
    }
  };
}
