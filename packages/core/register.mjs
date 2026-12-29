import * as NodeModule from "node:module";

// An import, so that `bundle.mjs` puts it into this file.
import { addHook } from "pirates";

import {
  createTaggedHelpers,
  installRequire,
  registerInThread,
  registerOffThread,
} from "./loader.mjs";
import { installSignalAck } from "./signal-ack.mjs";

// `require()` is faster than `import` for a built-in module and for a CommonJS file: Node.js makes
// an ES module of each one that is imported, and reads the names that the file exports for that.
const require = NodeModule.createRequire(import.meta.url);
const workerThreads = require("node:worker_threads");
/** @type {typeof import("./index.js")} */
const binding = require("./index.js");

// A no-op unless oxnode set OXNODE_SIGNAL_ACK for this process.
if (workerThreads.isMainThread) {
  installSignalAck();
}

const helpers = createTaggedHelpers(binding);

// Node.js runs the hooks from the last one registered to the first, and then its own resolution.
// No hook is older than these when this module is the first preload, so none has to see the file
// that oxc-node found, and `Module._resolveFilename` is Node.js' own function. A worker can run
// preloads of its parent that `isFirstPreload` does not see. The bare name can be another copy.
const runsLast =
  workerThreads.isMainThread &&
  helpers.isOnlyCopy() &&
  binding.isFirstPreload([import.meta.url, "@oxc-node/core/register"]);

/** @type {import("./loader.mjs").LoaderOptions} */
const loader = {
  addHook,
  binding,
  helpers,
  hookModule: { specifier: "@oxc-node/core/esm", parentURL: import.meta.url },
  runsLast,
};

installRequire(loader);

/**
 * Whether `module.registerHooks()` can be relied on for everything this loader does.
 *
 * `registerHooks` itself landed in v22.15.0 and v23.5.0, but two defects kept it from
 * being a drop-in replacement for longer:
 *
 * - Until https://github.com/nodejs/node/pull/59011 a synchronous resolve hook had its
 *   `conditions` overridden, which breaks CommonJS named-export detection for a package
 *   imported from ESM: `import { jsx } from 'react/jsx-runtime'` fails with "does not
 *   provide an export named 'jsx'". Fixed in v24.5.0 and v22.19.0.
 * - Until https://github.com/nodejs/node/pull/59929 a synchronous load hook could not
 *   return a null source for a CommonJS file, which leaves the file to the CommonJS
 *   loader. Fixed in v24.11.1 and v22.22.3.
 *
 * The defect that `runsCommonJsSource()` names is in more releases, but `loader.mjs` has the
 * CommonJS loader run the files that it compiles there.
 *
 * Every other release keeps `module.register()`, deprecation warning included.
 *
 * @param {string} [version]
 * @returns {boolean}
 */
function canRegisterSyncHooks(version = process.versions.node) {
  const [major, minor, patch] = version.split(".", 3).map((part) => Number.parseInt(part, 10));
  const since = (fixedMinor, fixedPatch) =>
    minor > fixedMinor || (minor === fixedMinor && patch >= fixedPatch);
  return major >= 26 || (major === 24 && since(11, 1)) || (major === 22 && since(22, 3));
}

// The values that turn `OXC_TRANSFORM_ALL` off do the same here.
const asyncHooks = !["", "0", "false"].includes(process.env.OXC_ASYNC_HOOKS ?? "");

// `module.register()` is deprecated — DEP0205, runtime-deprecated since v25.9.0 — and
// runs the hooks on a separate thread. Prefer the synchronous, in-thread
// `module.registerHooks()` on every runtime that implements it completely.
if (workerThreads.isInternalThread) {
  // Node.js runs the `--require` preloads again on the thread of `module.register()`. The
  // thread that started it registers the hooks, and to register them here ends the program.
} else if (!asyncHooks && canRegisterSyncHooks()) {
  binding.initTracing();
  registerInThread(loader);
} else {
  registerOffThread(loader);
}
