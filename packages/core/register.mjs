import * as NodeModule from "node:module";

import { createResolveFilename } from "./cjs-resolve.mjs";
import { adaptHooks, adaptRegister, isComplete, keepPath } from "./compiled-file.mjs";
import { installSignalAck } from "./signal-ack.mjs";
import { createRelay, flush, reportLoads, watchSink, withFlush } from "./watch-report.mjs";

// `require()` is faster than `import` for a built-in module and for a CommonJS file: Node.js makes
// an ES module of each one that is imported, and reads the names that the file exports for that.
const require = NodeModule.createRequire(import.meta.url);
const { pathToFileURL } = require("node:url");
const util = require("node:util");
const workerThreads = require("node:worker_threads");
const { addHook } = require("pirates");
/** @type {typeof import("./index.js")} */
const {
  OxcTransformer,
  createLastResolve,
  createResolve,
  enableWatchReport,
  freezeTsconfig,
  freezeTransformDeps,
  getImportGlob,
  helperTag,
  initTracing,
  isFirstPreload,
  load: oxcLoad,
  takeWatchDependencies,
  takeWatchGlobs,
  transformsDep,
  tsconfigPathCandidates,
} = require("./index.js");

// A no-op unless oxnode set OXNODE_SIGNAL_ACK for this process.
if (workerThreads.isMainThread) {
  installSignalAck();
}

// Where to report the files a watch parent should restart on, or `null` when
// nobody is watching. Turned on before the first transform or resolve, which
// is when tsconfig files are read.
const watch = watchSink();
if (watch) {
  enableWatchReport();
}

// Destructure from NodeModule namespace to support older Node.js versions
const { Module, register, registerHooks, setSourceMapsSupport, syncBuiltinESMExports } = NodeModule;

const DEFAULT_EXTENSIONS = new Set([
  ".js",
  ".jsx",
  ".ts",
  ".tsx",
  ".mjs",
  ".mts",
  ".cjs",
  ".cts",
  ".es6",
  ".es",
]);

// The transformer emits `@oxc-node/core/helpers/<name>` specifiers for its runtime
// helpers. They are versioned with this package and must resolve against the copy
// whose transformer emitted them — a user file is not expected to have
// `@oxc-node/core` in scope at all (global install, `node --import`). Two copies can
// also be registered in one process (`NODE_OPTIONS` preloading one while a global
// `oxnode` adds another), so each copy tags the module name it passes to the
// transformer and registers a resolver for that tag: a tagged specifier only ever
// resolves against the copy that emitted it.
//
// The tag is a hash of the copy's folder, so `esm.mjs` on the hook thread computes the
// same one. A file can be transformed on one thread and have its helpers resolved on the
// other: one the hooks compile to CommonJS `require()`s them on this thread, and an ES
// module this thread transforms for `require()` has its imports resolved by the hooks.
const HELPER_SPECIFIER_PREFIX = "@oxc-node/core/helpers/";
const HELPER_TAGGED_PREFIX = "@oxc-node/core@";
const HELPER_TAG = helperTag(new URL(".", import.meta.url).href);
const HELPER_MODULE_NAME = `${HELPER_TAGGED_PREFIX}${HELPER_TAG}`;

// Each copy's resolver lives in a realm-wide registry keyed by its tag. Tagged
// specifiers take exactly their owner's resolver; untagged ones — emitted by older
// published copies that know nothing of tagging — try every registered resolver,
// newest registration first.
const HELPER_RESOLVERS = Symbol.for("@oxc-node/core:helperResolvers");
const helperResolvers = (globalThis[HELPER_RESOLVERS] ??= {});
// Many files import the same few helpers: look each one up once.
const helperPaths = new Map();
helperResolvers[HELPER_TAG] = (subpath) => {
  let path = helperPaths.get(subpath);
  if (path === undefined) {
    path = require.resolve(`@oxc-node/core/${subpath}`);
    helperPaths.set(subpath, path);
  }
  return path;
};

function isHelperSpecifier(specifier) {
  return (
    specifier.startsWith(HELPER_SPECIFIER_PREFIX) || specifier.startsWith(HELPER_TAGGED_PREFIX)
  );
}

function resolveHelperPath(specifier) {
  if (specifier.startsWith(HELPER_TAGGED_PREFIX)) {
    const helperIndex = specifier.indexOf("/helpers/");
    if (helperIndex === -1) {
      return undefined;
    }
    const tag = specifier.slice(HELPER_TAGGED_PREFIX.length, helperIndex);
    const subpath = specifier.slice(helperIndex + 1); // "helpers/<name>"
    // Not `helperResolvers[tag]`: a tag such as `constructor` names an inherited function.
    return Object.hasOwn(helperResolvers, tag) ? helperResolvers[tag](subpath) : undefined;
  }
  const subpath = specifier.slice("@oxc-node/core/".length); // "helpers/<name>"
  const resolvers = Object.values(helperResolvers).reverse();
  for (const resolve of resolvers) {
    try {
      return resolve(subpath);
    } catch {
      // That copy does not export this helper; the next one might.
    }
  }
  return undefined;
}

// `require()` never reaches `module.register()`'s hooks, and `registerHooks()`
// forwards it to Node.js' own CommonJS resolution, which funnels through
// `Module._resolveFilename` — patching it is the one mechanism that covers every
// supported runtime.
const resolveFilename = Module._resolveFilename;
// Resolving a helper re-enters `Module._resolveFilename`, so an in-flight flag lets
// that inner call fall through to the original resolver. The flag is shared
// process-wide via `Symbol.for`: with several copies registered, each one wraps the
// previous function, and the inner call has to pass them all.
const HELPER_RESOLVING = Symbol.for("@oxc-node/core:resolvingHelper");
function resolveHelperRequest(request, parent, isMain, options) {
  if (!globalThis[HELPER_RESOLVING] && isHelperSpecifier(request)) {
    if (request.startsWith(HELPER_TAGGED_PREFIX)) {
      globalThis[HELPER_RESOLVING] = true;
      try {
        const resolved = resolveHelperPath(request);
        if (resolved !== undefined) {
          return resolved;
        }
        // The tagged copy is not registered here — fall through to Node.js' own
        // resolution so the request fails (or succeeds) as it would have before
        // the patch.
      } finally {
        globalThis[HELPER_RESOLVING] = false;
      }
    } else {
      // An untagged specifier was emitted by an older copy, which cannot be named,
      // or by the public `transform` API running inside a user project — so the
      // project-scoped resolution a `require` would normally do goes first, and
      // registered copies supply it only when the project itself cannot.
      try {
        return resolveFilename.call(this, request, parent, isMain, options);
      } catch (error) {
        globalThis[HELPER_RESOLVING] = true;
        try {
          const resolved = resolveHelperPath(request);
          if (resolved !== undefined) {
            return resolved;
          }
        } finally {
          globalThis[HELPER_RESOLVING] = false;
        }
        throw error;
      }
    }
  }
  return undefined;
}
// Node.js runs the hooks from the last one registered to the first, and then its own resolution.
// No hook is older than these when this module is the first preload, so none has to see the file
// that oxc-node found, and `resolveFilename` is Node.js' own function. A worker can run preloads of
// its parent that `isFirstPreload` does not see. The bare name can be another copy.
const runsLast =
  workerThreads.isMainThread &&
  Object.keys(helperResolvers).length === 1 &&
  isFirstPreload([import.meta.url, "@oxc-node/core/register"]);

Module._resolveFilename = createResolveFilename(resolveFilename, {
  createResolve,
  resolveHelper: resolveHelperRequest,
  takeWatchDependencies,
  transformsDep,
  tsconfigPathCandidates,
  watch,
  wrapsNode: runsLast,
});

if (typeof setSourceMapsSupport === "function") {
  setSourceMapsSupport(true, { nodeModules: true, generatedCode: true });
} else if (typeof process.setSourceMapsEnabled === "function") {
  process.setSourceMapsEnabled(true);
}

const transformer = new OxcTransformer(process.cwd(), HELPER_MODULE_NAME);
const SOURCEMAP_PREFIX = "\n//# sourceMappingURL=";
const SOURCEMAP_MIME = "data:application/json;charset=utf-8;base64,";

const NODE_MODULES_REGEX = /^(?:.*[\\/])?node_modules(?:[\\/].*)?$/;

// The first line of the binding's error for `require()` of an ES module with
// top-level await, which it words as Node.js does (`REQUIRE_ASYNC_MODULE_MESSAGE`).
const REQUIRE_ASYNC_MODULE_MESSAGE =
  "require() cannot be used on an ESM graph with top-level await. Use import() instead.";

// Marks the `.cjs` handler of each copy of the loader, for the copies registered after it.
const CJS_HANDLER = Symbol.for("@oxc-node/core:cjsHandler");
const earlierCjsHandler = Module._extensions[".cjs"];

addHook(
  (code, filename) => {
    if (isComplete(code)) {
      return code;
    }
    let output;
    try {
      output = transformer.transformForRequire(filename, code);
    } catch (error) {
      // Node.js' own `require(esm)` reports this as `ERR_REQUIRE_ASYNC_MODULE`, which
      // code catches to fall back to `import()` (issue #842); the binding's errors can
      // only carry its `GenericFailure` status.
      if (error instanceof Error && error.message.startsWith(REQUIRE_ASYNC_MODULE_MESSAGE)) {
        error.code = "ERR_REQUIRE_ASYNC_MODULE";
      }
      throw error;
    } finally {
      // A transform reads the tsconfig of the file it compiles.
      if (watch) {
        flush(watch, takeWatchDependencies, takeWatchGlobs);
      }
    }
    let transformed = output.code;
    const sourceMap = output.map;

    if (sourceMap) {
      const inlineMap = Buffer.from(sourceMap, "utf8").toString("base64");
      transformed += SOURCEMAP_PREFIX + SOURCEMAP_MIME + inlineMap;
    }

    return transformed;
  },
  {
    ext: Array.from(DEFAULT_EXTENSIONS),
    // Whether a `require()`d dependency gets transformed is asked of the
    // binding, which keeps `OXC_TRANSFORM_ALL`'s grammar — absent, empty, "0"
    // and "false" mean none, "typescript" only the `.ts`/`.mts`/`.cts`/`.tsx`
    // family — in one place, and reads the mode at require time so a
    // `setTransformDeps()` call made after this module loaded still applies,
    // up to the first transform or resolve like everywhere else. The matcher
    // covers `node_modules` itself, so the built-in ignore stays off.
    ignoreNodeModules: false,
    matcher: (filename) => !NODE_MODULES_REGEX.test(filename) || transformsDep(filename),
  },
);

/**
 * Hides the handler that `pirates` added for `.cjs` from Node.js, and from nothing else.
 *
 * To link `import { value } from "./lib.cjs"`, Node.js reads the names `lib.cjs` exports. It
 * follows `module.exports = require("./impl.cjs")` only to a file the `.js` handler loads: a
 * `.js` file, or one whose extension has no handler. A `.cjs` file still gets transformed,
 * because `pirates` hooks the `.js` handler too.
 *
 * Other code needs the key and a function under it. Node.js and tsconfig-paths complete
 * `require("./impl")` with the keys of `Module._extensions`, in their order. proxyquire wraps
 * each handler and calls the one it found. The handler it sets is one Node.js must call.
 *
 * The TypeScript and JSX handlers are not hidden, so Node.js does not follow a re-export of such
 * a file.
 */
function hideCjsHandler() {
  let handler = Module._extensions[".cjs"];
  handler[CJS_HANDLER] = true;
  Object.defineProperty(Module._extensions, ".cjs", {
    configurable: true,
    enumerable: true,
    get() {
      return handler?.[CJS_HANDLER] && util.getCallSites(2)[1]?.scriptName.startsWith("node:")
        ? undefined
        : handler;
    },
    set(value) {
      handler = value;
    },
  });
}

// Node.js versions without `getCallSites` follow a re-export of each `.cjs` file. A handler that
// an earlier preload added stays visible: `pirates` wrapped it, and the one for `.js` does not
// call it.
if (util.getCallSites && (!earlierCjsHandler || earlierCjsHandler[CJS_HANDLER])) {
  hideCjsHandler();
}

/**
 * Whether this request comes from `require()`.
 *
 * `module.register()` never showed `require()` to the hooks; `module.registerHooks()`
 * does. Those requests stay on Node.js' own CommonJS resolution and the `pirates` hook
 * above — exactly where they were before. Node.js resolves them correctly on its own:
 * the `pirates` hook registers the TypeScript extensions in `Module._extensions`, which
 * is what lets its CommonJS resolver complete `require('./foo')` to `./foo.ts`.
 *
 * The discriminator is `importAttributes`, the field that decides whether the native
 * hooks can run at all: `createResolve` and `load` both take it as a required property
 * and reject a context without it. A CommonJS context never carries it, an ESM context
 * always does — even when empty, or null from `mock.module()` of `node:test` on older
 * releases. `conditions` cannot be used for this: `--conditions`
 * appends its values to *every* request, so `--conditions=require` would send imports
 * down the CommonJS path (`ERR_MODULE_NOT_FOUND` for an extensionless specifier) and
 * `--conditions=import` would send `require()` down the ESM one.
 *
 * @param {{ importAttributes?: Record<string, string> | null } | undefined} context
 * @returns {boolean}
 */
function isCommonJsRequire(context) {
  return context?.importAttributes === undefined;
}

/**
 * Calls the binding with a hook that it can call, and throws what the hook threw. The binding
 * throws a new error with only the message, under WASI always, and elsewhere for an error that
 * Node.js brought from the thread of `module.register()`.
 *
 * @template {(...args: any[]) => any} Next
 * @template Result
 * @param {Next} next
 * @param {(next: Next) => Result} call
 * @returns {Result}
 */
function callBinding(next, call) {
  let failed = false;
  let thrown;
  const keepError = (...args) => {
    try {
      return next(...args);
    } catch (error) {
      failed = true;
      thrown = error;
      throw error;
    }
  };
  try {
    return call(/** @type {Next} */ (keepError));
  } catch (error) {
    throw failed ? thrown : error;
  }
}

const oxcResolve = runsLast ? createLastResolve : createResolve;

/**
 * @type {import('node:module').ResolveHook}
 */
function resolve(specifier, context, nextResolve) {
  if (isCommonJsRequire(context)) {
    // CommonJS requests stay on Node.js' own resolution, where the
    // `Module._resolveFilename` patch above claims the helper specifiers.
    return nextResolve(specifier, context);
  }
  if (specifier.startsWith(HELPER_TAGGED_PREFIX)) {
    // The resolver table runs Node.js' own `createRequire` lookups, never the hook
    // chain, so an earlier-registered copy's resolve hook cannot re-claim a specifier.
    // The resolved URL is still passed down the chain so format detection and any
    // other hooks run on it; a specifier forwarded as-is is exactly what let an inner
    // hook rewrite `parentURL` to its own module.
    const resolved = resolveHelperPath(specifier);
    if (resolved !== undefined) {
      return nextResolve(pathToFileURL(resolved).href, context);
    }
    // The tagged copy is not registered here — let the specifier fail (or resolve)
    // the way it would have before the patch.
    return nextResolve(specifier, context);
  }
  if (specifier.startsWith(HELPER_SPECIFIER_PREFIX)) {
    // An untagged specifier was emitted by an older copy — an inner hook in this chain
    // may be that very copy and will resolve it to itself — or by the public
    // `transform` API inside a user project, whose own resolution goes first too.
    try {
      return nextResolve(specifier, context);
    } catch (error) {
      const resolved = resolveHelperPath(specifier);
      if (resolved !== undefined) {
        return nextResolve(pathToFileURL(resolved).href, context);
      }
      throw error;
    }
  }
  return callBinding(nextResolve, (next) =>
    oxcResolve(
      {
        getCurrentDirectory: () => process.cwd(),
      },
      specifier,
      context,
      next,
    ),
  );
}

/**
 * @type {import('node:module').LoadHook}
 */
function load(url, context, nextLoad) {
  if (isCommonJsRequire(context)) {
    return nextLoad(url, context);
  }
  // `module.registerHooks()`'s synchronous default load reads every file it is asked
  // about — CommonJS included, where `module.register()`'s asynchronous one returns a
  // null source. `oxcLoad` discards a `commonjs` result's source only when it is the
  // file itself: the `pirates` hook compiles it when the CommonJS machinery reads the
  // file, so transforming it here would run the transform twice (issue #820). A source
  // that is not the file came from another hook and is kept — for a `data:` or custom
  // scheme there is no file to defer to.
  const result = callBinding(nextLoad, (next) => oxcLoad(url, context, next, HELPER_MODULE_NAME));
  // A CommonJS result carrying no source of its own is left to the CommonJS machinery,
  // which compiles it through the `pirates` hook above and its accurate inline source
  // map. Returning transformed source here instead costs stack trace precision: a throw
  // in a `.cts` entry gets reported at the transformed position rather than the original
  // one. Asking `oxcLoad` first is what keeps a CommonJS-reported file that actually
  // contains ESM syntax running as an ES module, and what keeps source another hook
  // supplied — which the CommonJS machinery cannot re-read — from being discarded.
  // `commonjs-typescript` — Node.js' own format for a `.ts` file it strips types from —
  // is not deferred, because that translator needs the source and rejects `null`; it is
  // passed through untouched so Node.js reports its own error
  // (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`) for a `.ts` dependency instead of one
  // blaming the hook.
  if (result.format === "commonjs" && result.source == null) {
    // A null source is what `module.register()`'s asynchronous default load returned for
    // every CommonJS module, and it is the one shape that keeps `require()` inside such a
    // module working on every runtime: a source-bearing result made Node.js short-circuit
    // it incorrectly until https://github.com/nodejs/node/pull/62920.
    return { format: result.format, source: null, responseURL: result.responseURL ?? url };
  }
  return result;
}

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
 * - Until https://github.com/nodejs/node/pull/62920 `require()` inside an imported
 *   CommonJS module short-circuited incorrectly whenever a synchronous load hook handed
 *   back source for it, so a `.ts` entry point in a CommonJS package could not
 *   `require()` its own files. Fixed in v24.18.0 and v26.2.0, and never in a 22.x or 25.x
 *   release. The `load` hook above only defers a CommonJS result when its source is the
 *   file itself. When another hook, or a fileless URL, supplies the source, it is
 *   transformed and returned, so this defect can still reach it. The releases with the
 *   fix are therefore the floor: there the synchronous hooks are complete regardless of
 *   what a hook returns.
 *
 * Every other release keeps `module.register()`, deprecation warning included.
 *
 * @returns {boolean}
 */
function canRegisterSyncHooks() {
  if (typeof registerHooks !== "function") {
    return false;
  }
  const [major, minor] = process.versions.node.split(".", 2).map(Number);
  return major > 26 || (major === 26 && minor >= 2) || (major === 24 && minor >= 18);
}

// `OXC_ASYNC_HOOKS` keeps the `require()` that Node.js gives a compiled file where it has none of
// the defects that `compiled-file.mjs` names.
const usesLoader = !canRegisterSyncHooks();

/**
 * Registers the hooks on the thread of `module.register()`.
 */
function registerOnHookThread() {
  // The hook thread has its own loader context, both natively and under WASI.
  // Freeze the effective settings here so a later setter cannot make CommonJS
  // and ESM use different configs. Send explicit discovery too: the hook thread's
  // environment can be an older snapshot than the registering worker's.
  // That thread has no `process.send`, so its watch reports use `watchPort`.
  const watchPort = watch ? createRelay(watch, takeWatchDependencies, takeWatchGlobs) : undefined;
  register("@oxc-node/core/esm", {
    parentURL: import.meta.url,
    data: {
      tsconfig: freezeTsconfig(process.cwd()),
      transformDeps: freezeTransformDeps(),
      // No deadline: the switch as it is now, on the thread that registers.
      importGlob: getImportGlob(),
      runsLast,
      usesLoader,
      watchPort,
    },
    transferList: watchPort ? [watchPort] : [],
  });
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
  initTracing();
  // A hook records what it read or looked for, and then reports it. Only a load expands
  // globs.
  let hooks = registerHooks(
    watch
      ? {
          load: withFlush(reportLoads(load, watch), watch, takeWatchDependencies, takeWatchGlobs),
          resolve: withFlush(resolve, watch, takeWatchDependencies),
        }
      : { load, resolve },
  );
  // Node.js runs these hooks before all hooks of `module.register()`. One that the program
  // registers there would get the URL that `resolve` found in place of the specifier, and
  // nothing would compile it if it is a TypeScript file. So the first call moves these hooks
  // to that thread, where they are registered before the hook of the program. A program that
  // read `register` earlier calls the function of Node.js: it needs `OXC_ASYNC_HOOKS`.
  Module.register = (...args) => {
    if (hooks) {
      // First, because it throws when Node.js cannot start that thread.
      registerOnHookThread();
      hooks.deregister();
      hooks = undefined;
    }
    return register(...args);
  };
  syncBuiltinESMExports();
} else {
  registerOnHookThread();
  if (usesLoader) {
    Module._resolveFilename = keepPath(Module._resolveFilename);
    // The hooks that the program registers must not get the format that `compiled-file.mjs`
    // gives a compiled file. A program that read these functions earlier calls those of Node.js,
    // and its hooks get that format.
    Module.register = adaptRegister(register);
    if (registerHooks) {
      Module.registerHooks = (hooks) => registerHooks(adaptHooks(hooks));
    }
    syncBuiltinESMExports();
  }
}
