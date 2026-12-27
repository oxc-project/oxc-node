import * as NodeModule from "node:module";

import {
  createTaggedHelpers,
  installRequire,
  registerInThread,
  registerOffThread,
  runsCommonJsSource,
} from "./loader.mjs";
import { installSignalAck } from "./signal-ack.mjs";

// `require()` is faster than `import` for a built-in module and for a CommonJS file: Node.js makes
// an ES module of each one that is imported, and reads the names that the file exports for that.
const require = NodeModule.createRequire(import.meta.url);
const workerThreads = require("node:worker_threads");
const { addHook } = require("pirates");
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
 * being a drop-in replacement for far longer, both verified against release binaries:
 *
 * - Until https://github.com/nodejs/node/pull/59011 a synchronous resolve hook had its
 *   `conditions` overridden, which breaks CommonJS named-export detection for a package
 *   imported from ESM: `import { jsx } from 'react/jsx-runtime'` fails with "does not
 *   provide an export named 'jsx'". Fixed in v24.5.0, backported to v22.19.0, and never
 *   backported to the end-of-life 23.x line.
 * - The one that `runsCommonJsSource()` names. The `load` hook only defers a CommonJS
 *   result when its source is the file itself. When another hook, or a fileless URL,
 *   supplies the source, it is transformed and returned, so this defect can still reach
 *   it. The releases with the fix are therefore the floor: there the synchronous hooks are
 *   complete regardless of what a hook returns.
 *
 * Every other release keeps `module.register()`, deprecation warning included.
 *
 * @returns {boolean}
 */
function canRegisterSyncHooks() {
  return typeof NodeModule.registerHooks === "function" && runsCommonJsSource();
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
