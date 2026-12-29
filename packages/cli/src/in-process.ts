// Runs a file in the process of oxnode. A second Node.js process costs more than the start of
// oxc-node and a small program together, so `oxnode app.ts` does without one where it can do what
// `node --enable-source-maps --import @oxc-node/core/register app.ts` does.
import type * as util from "node:util";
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
 * oxnode, or treat the main module in a way of their own.
 */
const NEEDS_OWN_PROCESS =
  /(?:^|[\s"])(?:-r|--(?:require|import|(?:experimental-)?loader|watch(?:-.*)?|inspect-(?:brk|wait)|preserve-symlinks-main|experimental-test-module-mocks))(?=[\s"=]|$)/;

/**
 * The names of a test file. `node:test` reports where a test is through the source map only when
 * Node.js started with `--enable-source-maps`.
 */
const TEST_FILE =
  /(?:^|[\\/])(?:tests?|__tests__)[\\/]|(?:^|[\\/._-])(?:test|spec)(?:-[^\\/]*)?(?:\.[^\\/]*)?$/;

/**
 * Whether oxnode runs `args`, what follows it on the command line, in its own process.
 */
export function runsInProcess(
  args: string[],
  {
    env = process.env,
    execArgv = process.execArgv,
    pid = process.pid,
    version = process.versions.node,
  }: { env?: NodeJS.ProcessEnv; execArgv?: string[]; pid?: number; version?: string } = {},
): boolean {
  const [file] = args;
  return (
    // No file is the REPL. An option before the file is one of Node.js, or `--help`.
    Boolean(file) &&
    !file.startsWith("-") &&
    file !== "watch" &&
    // The debugger of Node.js: `node inspect app.ts`.
    file !== "inspect" &&
    !TEST_FILE.test(file) &&
    // A process with this id ignores a signal that it does not listen for, so `docker stop` would
    // have to wait for its timeout. oxnode as this process ends its child instead.
    pid !== 1 &&
    execArgv.length === 0 &&
    !NEEDS_OWN_PROCESS.test((env.NODE_OPTIONS ?? "").replaceAll("_", "-")) &&
    ["", "0", "false"].includes(env.OXC_ASYNC_HOOKS ?? "") &&
    hasSyncHooks(version)
  );
}

/**
 * Runs `file` as the main module of this process, with the hooks and the source maps of oxc-node.
 * Only for a `file` that `runsInProcess` accepts.
 */
export async function runInProcess(file: string): Promise<void> {
  // Faster than `import`: Node.js makes an ES module of each built-in module that is imported.
  const NodeModule = process.getBuiltinModule("node:module");
  const { resolve: resolvePath } = process.getBuiltinModule("node:path");
  const { fileURLToPath, pathToFileURL } = process.getBuiltinModule("node:url");
  const { realpathSync } = process.getBuiltinModule("node:fs");

  const register = import.meta.resolve("@oxc-node/core/register");
  // As if Node.js had started the file. `child_process.fork()` and `cluster` start their processes
  // with `execArgv`.
  const execArgv = ["--enable-source-maps", "--import", register];
  process.execArgv = [...execArgv];
  process.argv.splice(1, 1);
  const main = (process.argv[1] = resolvePath(file));
  // `resolveMainPath()` of Node.js, which runs before the loader adds its extensions.
  const found = (NodeModule.Module as unknown as ModuleInternals)._findPath(main, null, true);
  const mainURL = pathToFileURL(found ? realpathSync(found) : main).href;

  passHooksToWorkers(execArgv);
  mapCallSites();
  if (process.env.npm_lifecycle_event !== undefined && process.platform !== "win32") {
    dropForwardedInterrupt();
  }
  // `register` updates the exports of the built-in modules that were just changed.
  await import(register);

  // Node.js runs a file as an ES module, or not, by its format when `--import` is on the command
  // line. Without it, `runMain()` leaves a file to the CommonJS loader when the `package.json` has
  // no `"type"`, and that loader refuses top-level `await`. So it gets this module, which is an ES
  // module, and the hook puts the file in its place.
  const hook = NodeModule.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier !== import.meta.url) {
        return nextResolve(specifier, context);
      }
      hook.deregister();
      return nextResolve(mainURL, context);
    },
  });
  NodeModule.runMain(fileURLToPath(import.meta.url));
}

interface ModuleInternals {
  _findPath(request: string, paths: string[] | null, isMain: boolean): string | false;
}

/**
 * Makes a worker load the hooks. It inherits the options of the command line, `--import` among
 * them, and this process has none.
 */
function passHooksToWorkers(execArgv: string[]) {
  const workerThreads = process.getBuiltinModule("node:worker_threads");
  const { Worker } = workerThreads;
  workerThreads.Worker = class extends Worker {
    static {
      Object.defineProperty(this, "name", { value: "Worker" });
    }
    constructor(filename: string | URL, options: WorkerOptions = {}) {
      super(filename, options?.execArgv == null ? { ...options, execArgv } : options);
    }
  };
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
  // Without a listener, Node.js lets the next SIGINT end the process.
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
  // Only once the last listener of the app is gone: libraries count the listeners in theirs.
  process.on("removeListener", (event) => {
    if (timer && event === "SIGINT" && process.listenerCount("SIGINT") === 0) {
      process.on("SIGINT", hold);
    }
  });
  // An app that has cleaned up ends itself with the signal it got.
  process.kill = (pid, signal) => {
    if (timer && pid === process.pid) {
      release();
    }
    return kill(pid, signal);
  };
}
