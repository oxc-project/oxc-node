// Watch mode (`node --watch`, `oxnode watch`) restarts on the files the child
// reports over IPC as `{ "watch:import": [url] }`. Node.js reports the modules
// it loads, but can miss one that fails to load or that a worker thread loads.
// This reports those (`reportLoads`), and what only oxc-node knows: the tsconfig
// files it read and the paths a failed resolve looked for (issue #450). A loader
// that expands globs sends `{ "watch:glob": [...] }` through the same sink, for
// files that appear later.
//
// Public as `@oxc-node/core/watch-report`, for a loader of its own built on the
// binding (issue #871). It loads no binding: `take` is the caller's
// `takeWatchDependencies`, and `takeGlobs` its `takeWatchGlobs`. The protocol is
// in the README, "Embedding the watcher".
import { createRequire, Module } from "node:module";

// Faster than `import`, for which Node.js makes an ES module of each built-in module. Node.js
// before 20.16 and 22.3 has no `getBuiltinModule`, and a copy of this file bundled to CommonJS has
// no `import.meta.url`.
const builtin = process.getBuiltinModule?.bind(process) ?? createRequire(import.meta.url);
const { existsSync, rmSync, writeFileSync } = builtin("node:fs");
const { isAbsolute, resolve } = builtin("node:path");
const { fileURLToPath, pathToFileURL } = builtin("node:url");
const { isMainThread, MessageChannel, receiveMessageOnPort } = builtin("node:worker_threads");

const WATCH_CHANNEL = "@oxc-node/core:watch-deps";

// The pipe to the watch parent takes about 64 KB on macOS before the event loop
// has to turn. A script that throws or exits before that loses the rest of a
// longer message, and every report behind it.
const MAX_GLOB_BYTES = 32 * 1024;

// The end of the name Vite gives a bundled config, `vite.config.ts.timestamp-<ms>-<hex>.mjs`. It
// writes one next to the config or in `node_modules/.vite-temp`, imports it and deletes it. A
// watcher that has the file takes that for an edit, on every run.
const VITE_CONFIG_BUNDLE = /\.timestamp-\d{13}-[\da-f]*\.mjs$/;

// Copies of this file share it, also from different releases: Vite+ bundles its own. Version 1 is
// a function that takes the messages of the protocol, sends each file once and forwards what the
// workers report. Raise it when a copy could not use the sink of an older one, such as for a new
// kind of message, which that sink would drop.
const THREAD_SINK = Symbol.for("@oxc-node/core:watch-sink@1");

/**
 * Where this thread sends its reports, or `null` when nobody is watching. With
 * `null` nothing is wrapped, opened, listened to or left on `globalThis`. One per
 * thread, which the register hooks, the importer and other copies of the package
 * share: a second one on the main thread would forward each worker's report again.
 *
 * @returns {((message: { "watch:import": string[] } | { "watch:glob": object[] }) => void) | null}
 */
export function watchSink() {
  const shared = globalThis[THREAD_SINK];
  if (shared) {
    return shared;
  }
  const sink = openSink();
  if (sink) {
    Object.defineProperty(globalThis, THREAD_SINK, { value: sink, enumerable: false });
  }
  return sink;
}

/**
 * Writes `globs` as JSON to a file when they are too long for the pipe, and returns its path. The
 * parent reads and removes it.
 */
function toFile(globs) {
  const json = JSON.stringify(globs);
  if (Buffer.byteLength(json) <= MAX_GLOB_BYTES) {
    return undefined;
  }
  const { randomUUID } = builtin("node:crypto");
  const { tmpdir } = builtin("node:os");
  const file = resolve(tmpdir(), `oxnode-globs-${randomUUID()}.json`);
  try {
    writeFileSync(file, json, { flag: "wx", mode: 0o600 });
    return file;
  } catch {
    // No room for it, or no permission: sent as it is, it arrives once the script yields.
    drop(file);
    return undefined;
  }
}

function drop(file) {
  try {
    rmSync(file, { force: true });
  } catch {}
}

function isPath(entry) {
  return typeof entry === "string" && isAbsolute(entry);
}

/** An entry of `watch:import` or `watch:require`, which may be a path, as a URL. */
function toURL(entry) {
  return isPath(entry) ? pathToFileURL(entry).href : entry;
}

/**
 * Whether no report of `entry`, a path or a URL, has to go out: `seen` has it, or it is a config
 * Vite bundled. If not, adds it to `seen`, but a missing file only with `evenMissing`: Node.js'
 * watcher may not take that one, so once the app has made the file, its next report has to go out.
 */
function isNoNews(seen, entry, evenMissing = false) {
  try {
    const url = toURL(entry);
    if (seen.has(url) || VITE_CONFIG_BUNDLE.test(url)) {
      return true;
    }
    // No watcher takes a `node:fs`, so one report of it is enough.
    if (evenMissing || !url.startsWith("file:") || existsSync(fileURLToPath(url))) {
      seen.add(url);
    }
  } catch {
    // Not a string, or no path for this URL.
  }
  return false;
}

/** An entry of `watch:require`, as the path that Node.js' own watcher takes there. */
function toPath(entry) {
  try {
    return entry.startsWith("file:") ? fileURLToPath(entry) : entry;
  } catch {
    // Not a string, or no path for this URL.
    return entry;
  }
}

/**
 * Makes `process.send` note the files Node.js reports in `seen`, and drop a report that is no news:
 * the pipe holds about 600 reports on macOS until the parent reads them. Only a report of one
 * file and nothing else counts, in the form Node.js' own watcher takes: that one stops reading a
 * message at the first entry it cannot use. Node.js 24 itself sends a URL in `watch:require` for
 * what a file compiled to CommonJS requires: that goes out as a path. Some releases (22.24, 24.22)
 * send `[undefined]` for each file that `require()` has not loaded yet: that does not go out. Any
 * other call goes out as it is.
 */
function sendOnce(seen) {
  const send = process.send.bind(process);
  process.send = (...args) => {
    const [message] = args;
    const imports = message?.["watch:import"];
    const list = imports ?? message?.["watch:require"];
    if (
      args.length === 1 &&
      // Before `Object.keys`, which takes time on a large message of the app.
      Array.isArray(list) &&
      list.length === 1 &&
      Object.keys(message).length === 1
    ) {
      // Node.js' watcher takes URLs in `watch:import` and paths in `watch:require`.
      const entry = imports ? list[0] : toPath(list[0]);
      if (entry === undefined || (isPath(entry) === !imports && isNoNews(seen, entry))) {
        return true;
      }
      if (entry !== list[0]) {
        return send({ "watch:require": [entry] });
      }
    }
    return send(...args);
  };
}

function openSink() {
  if (!process.env.WATCH_REPORT_DEPENDENCIES) {
    return null;
  }
  if (isMainThread) {
    // `--watch-path` sets the variable without an IPC channel.
    if (typeof process.send !== "function") {
      return null;
    }
    // The watcher that takes files says so with its PID. Any other parent gets the list itself:
    // an older `oxnode watch`, Node.js' own watcher, or an app that runs under a watcher and
    // forks this process, which has its environment.
    const takesFiles = Number(process.env.OXNODE_REPORT_FILES) === process.ppid;
    const seen = new Set();
    // Apart from `seen`: a config in `node_modules` counts only when oxc-node reports it.
    const seenByOxcNode = new Set();
    sendOnce(seen);
    const send = (message) => {
      if (!process.connected) {
        return;
      }
      const globs = message?.["watch:glob"];
      const files = message?.["watch:import"];
      // The callbacks keep a failed send from becoming an 'error' event.
      try {
        if (Array.isArray(globs)) {
          // Never a repeat: the files it lists are those of this run.
          const file = takesFiles ? toFile(globs) : undefined;
          process.send(file ? { ...message, "watch:glob": file } : message, (error) => {
            if (error && file) drop(file);
          });
        } else if (Array.isArray(files)) {
          // oxc-node reports the paths a failed resolve tried, too. One report of each will do.
          const byOxcNode = message["oxc-node"] === true;
          const sent = byOxcNode ? seenByOxcNode : seen;
          for (const entry of files) {
            if (typeof entry === "string" && !isNoNews(sent, entry, byOxcNode)) {
              process.send({ ...message, "watch:import": [toURL(entry)] }, () => {});
            }
          }
        }
      } catch {
        // The parent went away; there is nobody left to tell.
      }
    };
    const channel = new BroadcastChannel(WATCH_CHANNEL);
    channel.onmessage = (event) => send(event.data);
    channel.unref();
    // A worker's error or a `process.exit()` can end the process before the next message event.
    const drain = () => {
      let received;
      while ((received = receiveMessageOnPort(channel))) {
        send(received.message);
      }
    };
    process.on("uncaughtExceptionMonitor", drain);
    process.on("exit", drain);
    return send;
  }
  // A user's worker thread. Its `parentPort` belongs to the app, and Node.js
  // 24+ hands a worker's watch messages to `worker.on('message')` as well, so
  // the reports go to the main thread over a channel of their own.
  const channel = new BroadcastChannel(WATCH_CHANNEL);
  channel.unref();
  return (message) => channel.postMessage(message);
}

/**
 * Send what the binding recorded, one URL per message: the watch parent reads a
 * whole array in one `try`, so one bad entry would drop the rest. `oxnode watch`
 * reads the `oxc-node` key to tell these from what Node.js reports (a tsconfig
 * in `node_modules` counts, an imported file there does not); Node.js ignores it.
 * Then the globs the transform expanded, in one `watch:glob` message: the watch
 * parent reads each of its entries on its own.
 *
 * @param {(message: { "watch:import": string[], "oxc-node": true } | { "watch:glob": object[], "oxc-node": true }) => void} sink
 * @param {() => string[]} take the binding's `takeWatchDependencies`
 * @param {() => object[]} [takeGlobs] the binding's `takeWatchGlobs`
 */
export function flush(sink, take, takeGlobs) {
  for (const url of take()) {
    sink({ "watch:import": [url], "oxc-node": true });
  }
  const globs = takeGlobs?.();
  if (Array.isArray(globs) && globs.length > 0) {
    sink({ "watch:glob": globs, "oxc-node": true });
  }
}

/**
 * `fn`, flushing after each call whether it returns, throws or returns a promise.
 * A failed resolve records its candidates and then throws, which is exactly the
 * case that has to be reported. `sink`, `take` and `takeGlobs` are as for `flush`.
 */
export function withFlush(fn, sink, take, takeGlobs) {
  return function (...args) {
    let result;
    try {
      result = fn.apply(this, args);
    } catch (error) {
      flush(sink, take, takeGlobs);
      throw error;
    }
    if (result && typeof result.then === "function") {
      return result.then(
        (value) => {
          flush(sink, take, takeGlobs);
          return value;
        },
        (error) => {
          flush(sink, take, takeGlobs);
          throw error;
        },
      );
    }
    flush(sink, take, takeGlobs);
    return result;
  };
}

/**
 * `load`, a load hook, reporting each file before it loads. Node.js reports a file only after
 * that before nodejs/node#61232, and V8 rejects some files once the hook returned, so a `catch`
 * here would miss them. From a worker thread it reports nothing before nodejs/node#62368, and
 * since then in messages an error in the worker can outrun. Not tagged `oxc-node`: these files
 * are imports like any other. `watchSink` sends each file once, whoever reports it first.
 */
export function reportLoads(load, sink) {
  return function (url, ...rest) {
    if (url.startsWith("file:")) {
      sink({ "watch:import": [url] });
    }
    return load.call(this, url, ...rest);
  };
}

let reportsRequires = false;

/**
 * The same for what this thread `require()`s, which `module.register()` hooks do not see, and the
 * hooks of `module.registerHooks()` not for a native addon. Node.js reports it on the main thread,
 * but not a file whose export names it read before it loaded the file, as it does for one that an
 * imported CommonJS file re-exports.
 */
export function reportRequires(sink) {
  if (reportsRequires) {
    return;
  }
  reportsRequires = true;
  const { load } = Module.prototype;
  Module.prototype.load = function (filename) {
    sink({ "watch:import": [pathToFileURL(filename).href] });
    return load.apply(this, arguments);
  };
}

/**
 * For `module.register()`: the hooks run on a thread of their own with no
 * `process.send`, so they post into the returned port and the thread that
 * registered them forwards to `sink`. `take` and `takeGlobs` are as for `flush`:
 * what this thread's binding recorded is drained here too, before the process ends.
 * The thread also reports the files it `require()`s.
 */
export function createRelay(sink, take, takeGlobs) {
  reportRequires(sink);
  const { port1, port2 } = new MessageChannel();
  // Delivers what a failed `import()` the app catches recorded.
  port1.on("message", sink);
  port1.unref();
  // A failed entry import or a `process.exit()` right away ends the process
  // before queued messages are delivered, so read them synchronously.
  const drain = () => {
    let received;
    while ((received = receiveMessageOnPort(port1))) {
      sink(received.message);
    }
    flush(sink, take, takeGlobs);
  };
  process.on("uncaughtExceptionMonitor", drain);
  process.on("exit", drain);
  return port2;
}
