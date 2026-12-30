// The loader without its registration: `register.mjs` and `esm.mjs` register it with the binding of
// this package. An import of this file registers nothing and loads no binding, so a loader with a
// binding of its own can bundle it, to CommonJS too. `loader.d.mts` describes the interface. It is
// not public: it has no entry in the `exports` of `package.json`.
import * as NodeModule from "node:module";

import { createResolveFilename } from "./cjs-resolve.mjs";
import {
  adaptHooks,
  adaptRegister,
  adaptResolve,
  installOnHookThread,
  isComplete,
  isMarked,
  keepCompiled,
  keepLoader,
  keepPath,
  runWithCommonJsLoader,
  withLoader,
} from "./compiled-file.mjs";
import {
  createRelay,
  flush,
  reportLoads,
  reportRequires,
  watchSink,
  withFlush,
} from "./watch-report.mjs";

export { isCompiledToCommonJs, runWithCommonJsLoader } from "./compiled-file.mjs";

// Faster than `import`: see `register.mjs`. Node.js before 20.16 and 22.3 has no
// `getBuiltinModule`, and a copy of this file bundled to CommonJS has no `import.meta.url`.
const builtin =
  process.getBuiltinModule?.bind(process) ?? NodeModule.createRequire(import.meta.url);
const fs = builtin("node:fs");
const { fileURLToPath, pathToFileURL } = builtin("node:url");
const { extname } = builtin("node:path");
const util = builtin("node:util");
const workerThreads = builtin("node:worker_threads");

// Destructure from NodeModule namespace to support older Node.js versions
const { Module, register, registerHooks, setSourceMapsSupport, syncBuiltinESMExports } = NodeModule;

const EXTENSIONS = [".js", ".jsx", ".ts", ".tsx", ".mjs", ".mts", ".cjs", ".cts", ".es6", ".es"];

const SOURCEMAP_PREFIX = "\n//# sourceMappingURL=";
const SOURCEMAP_MIME = "data:application/json;charset=utf-8;base64,";

const NODE_MODULES_REGEX = /^(?:.*[\\/])?node_modules(?:[\\/].*)?$/;

const RESOLVE_OPTIONS = {
  getCurrentDirectory: () => process.cwd(),
};

/**
 * Whether Node.js runs the CommonJS source that a `load` hook returns without a defect.
 *
 * Until https://github.com/nodejs/node/pull/62920 `require()` inside an imported CommonJS module
 * short-circuited incorrectly whenever a synchronous load hook handed back source for it, so a
 * `.ts` entry point in a CommonJS package could not `require()` its own files. Fixed in v24.18.0
 * and v26.2.0, and never in a 22.x or 25.x release. `compiled-file.mjs` names the defects of an
 * asynchronous hook, which the same releases fix.
 *
 * @param {string} [version]
 * @returns {boolean}
 */
export function runsCommonJsSource(version = process.versions.node) {
  const [major, minor] = version.split(".", 2).map(Number);
  return major > 26 || (major === 26 && minor >= 2) || (major === 24 && minor >= 18);
}

// Whether the CommonJS loader has to run the files that the `load` hook compiles. On the other
// releases, they keep the `require()` that Node.js gives them, with `registerOffThread()` too.
const usesLoader = typeof registerHooks !== "function" || !runsCommonJsSource();

// The transformer emits `@oxc-node/core/helpers/<name>` specifiers for its runtime
// helpers. They are versioned with this package and must resolve against the copy
// whose transformer emitted them — a user file is not expected to have
// `@oxc-node/core` in scope at all (global install, `node --import`). Two copies can
// also be registered in one process (`NODE_OPTIONS` preloading one while a global
// `oxnode` adds another), so each copy tags the module name it passes to the
// transformer and registers a resolver for that tag: a tagged specifier only ever
// resolves against the copy that emitted it.
const HELPER_SPECIFIER_PREFIX = "@oxc-node/core/helpers/";
const HELPER_TAGGED_PREFIX = "@oxc-node/core@";

// Each copy's resolver lives in a realm-wide registry keyed by its tag. Tagged
// specifiers take exactly their owner's resolver; untagged ones — emitted by older
// published copies that know nothing of tagging — try every registered resolver,
// newest registration first.
const HELPER_RESOLVERS = Symbol.for("@oxc-node/core:helperResolvers");

// Resolving a helper re-enters `Module._resolveFilename`, so an in-flight flag lets
// that inner call fall through to the original resolver. The flag is shared
// process-wide via `Symbol.for`: with several copies registered, each one wraps the
// previous function, and the inner call has to pass them all.
const HELPER_RESOLVING = Symbol.for("@oxc-node/core:resolvingHelper");

/**
 * The helpers of this package, for the binding of this package.
 *
 * The tag is a hash of the copy's folder, so the hook thread computes the same one. A file can be
 * transformed on one thread and have its helpers resolved on the other: one the hooks compile to
 * CommonJS `require()`s them on the thread of the program, and an ES module that thread transforms
 * for `require()` has its imports resolved by the hooks.
 *
 * @param {Pick<typeof import("./index.js"), "helperTag">} binding
 * @returns {import("./loader.mjs").TaggedHelpers}
 */
export function createTaggedHelpers({ helperTag }) {
  const require = NodeModule.createRequire(import.meta.url);
  const tag = helperTag(new URL(".", import.meta.url).href);
  const helperResolvers = (globalThis[HELPER_RESOLVERS] ??= {});
  // Many files import the same few helpers: look each one up once.
  const helperPaths = new Map();
  helperResolvers[tag] = (subpath) => {
    let path = helperPaths.get(subpath);
    if (path === undefined) {
      path = require.resolve(`@oxc-node/core/${subpath}`);
      helperPaths.set(subpath, path);
    }
    return path;
  };
  return {
    moduleName: `${HELPER_TAGGED_PREFIX}${tag}`,
    resolveImport: resolveHelperImport,
    createRequireResolver: createHelperRequireResolver,
    isOnlyCopy: () => Object.keys(helperResolvers).length === 1,
  };
}

function isHelperSpecifier(specifier) {
  return (
    specifier.startsWith(HELPER_SPECIFIER_PREFIX) || specifier.startsWith(HELPER_TAGGED_PREFIX)
  );
}

function resolveHelperPath(specifier) {
  const helperResolvers = globalThis[HELPER_RESOLVERS];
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

/**
 * @type {import("./loader.mjs").LoaderHelpers["createRequireResolver"]}
 */
function createHelperRequireResolver(resolveFilename) {
  return function resolveHelperRequest(request, parent, isMain, options) {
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
  };
}

/**
 * @type {import("./loader.mjs").LoaderHelpers["resolveImport"]}
 */
function resolveHelperImport(specifier, context, nextResolve) {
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
    const fallback = (error) => {
      const resolved = resolveHelperPath(specifier);
      if (resolved !== undefined) {
        return nextResolve(pathToFileURL(resolved).href, context);
      }
      throw error;
    };
    try {
      const result = nextResolve(specifier, context);
      // `module.register()` hooks are asynchronous, so the fallback waits on a
      // rejected promise instead of a thrown error.
      return result && typeof result.then === "function" ? result.then((r) => r, fallback) : result;
    } catch (error) {
      return fallback(error);
    }
  }
  return undefined;
}

// The first line of the binding's error for `require()` of an ES module with
// top-level await, which it words as Node.js does (`REQUIRE_ASYNC_MODULE_MESSAGE`).
const REQUIRE_ASYNC_MODULE_MESSAGE =
  "require() cannot be used on an ESM graph with top-level await. Use import() instead.";

/**
 * Node.js' own `require(esm)` reports this as `ERR_REQUIRE_ASYNC_MODULE`, which
 * code catches to fall back to `import()` (issue #842); the binding's errors can
 * only carry its `GenericFailure` status.
 *
 * @template T
 * @param {T} error
 * @returns {T}
 */
export function withRequireAsyncModuleCode(error) {
  if (error instanceof Error && error.message.startsWith(REQUIRE_ASYNC_MODULE_MESSAGE)) {
    error.code = "ERR_REQUIRE_ASYNC_MODULE";
  }
  return error;
}

/**
 * Returns the compiled code of a file that `require()` loads, or `undefined` for one that Node.js
 * has to read. `installRequire()` sets it, for the `load` hook of `registerInThread()`.
 *
 * @type {((url: string, context: { format?: string | null }) => string | undefined) | undefined}
 */
let loadRequired;

/**
 * @type {typeof import("./loader.mjs").installRequire}
 */
export function installRequire({ addHook, binding, helpers, runsLast = false }) {
  const { takeWatchDependencies, takeWatchGlobs, transformsDep } = binding;
  // Where to report the files a watch parent should restart on, or `null` when
  // nobody is watching. Turned on before the first transform or resolve, which
  // is when tsconfig files are read.
  const watch = watchSink();
  if (watch) {
    binding.enableWatchReport();
  }

  // `require()` never reaches `module.register()`'s hooks, and `registerHooks()`
  // forwards it to Node.js' own CommonJS resolution, which funnels through
  // `Module._resolveFilename` — patching it is the one mechanism that covers every
  // supported runtime.
  const resolveFilename = Module._resolveFilename;
  Module._resolveFilename = createResolveFilename(resolveFilename, {
    createResolve: binding.createResolve,
    findForRequire: binding.findForRequire,
    resolveForRequire: binding.resolveForRequire,
    resolveHelper: helpers.createRequireResolver(resolveFilename),
    takeWatchDependencies,
    transformsDep,
    tsconfigPathCandidates: binding.tsconfigPathCandidates,
    watch,
    wrapsNode: runsLast,
  });

  if (typeof setSourceMapsSupport === "function") {
    setSourceMapsSupport(true, { nodeModules: true, generatedCode: true });
  } else if (typeof process.setSourceMapsEnabled === "function") {
    process.setSourceMapsEnabled(true);
  }

  const transformer = new binding.OxcTransformer(process.cwd(), helpers.moduleName);
  const earlierCjsHandler = Module._extensions[".cjs"];

  // What `loadRequired` returned last. Node.js gives it to the hook here next.
  /** @type {string | undefined} */
  let compiled;
  // Why that file does not compile.
  /** @type {Error | undefined} */
  let failure;

  addHook(
    (code, filename) => {
      if (code === compiled) {
        compiled = undefined;
        if (failure) {
          const error = failure;
          failure = undefined;
          // Between the `load` hook and the `require()` call are more frames than a stack has by
          // default. From here, the stack has the call.
          Error.captureStackTrace(error);
          throw error;
        }
        return code;
      }
      if (isComplete(code)) {
        return code;
      }
      let output;
      try {
        output = transformer.transformForRequire(filename, code);
      } catch (error) {
        throw withRequireAsyncModuleCode(error);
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
      ext: EXTENSIONS,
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

  if (runsLast && transformer.loadForRequire) {
    const handlers = { ...Module._extensions };
    loadRequired = (url, { format }) => {
      if (!isPlainRequire(url, format) || !canReadInRust(url)) {
        return undefined;
      }
      const filename = fileURLToPath(url);
      const extension = extname(filename);
      // A program can replace or remove the handler that calls the hook above.
      if (Module._extensions[extension] !== handlers[extension]) {
        return undefined;
      }
      failure = undefined;
      try {
        compiled = transformer.loadForRequire(filename) ?? undefined;
      } catch (error) {
        // The hook above throws it, in place of this code.
        failure = withRequireAsyncModuleCode(error);
        compiled = `throw new Error(${JSON.stringify(failure.message)});`;
      }
      return compiled;
    };
  }

  hideCjsHandler(Module, earlierCjsHandler);

  // The thread of `module.register()` gets this from `installOnHookThread()`.
  if (usesLoader && !workerThreads.isInternalThread) {
    adaptProgram();
  }
}

/**
 * Prepares this thread for files that the CommonJS loader runs for the `load` hook. The hooks that
 * the program registers must not get the format that `compiled-file.mjs` gives such a file. A
 * program that read `registerHooks` earlier calls the function of Node.js, and its hooks get that
 * format.
 */
function adaptProgram() {
  Module._resolveFilename = keepPath(Module._resolveFilename);
  if (registerHooks) {
    Module.registerHooks = (hooks) => registerHooks(adaptHooks(hooks));
    syncBuiltinESMExports();
  }
}

// Marks the `.cjs` handler of each copy of the loader, for the copies registered after it.
const CJS_HANDLER = Symbol.for("@oxc-node/core:cjsHandler");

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
 *
 * Node.js versions without `getCallSites` follow a re-export of each `.cjs` file. A handler that
 * an earlier preload added (`earlier`) stays visible: `pirates` wrapped it, and the one for `.js`
 * does not call it.
 *
 * @type {typeof import("./loader.mjs").hideCjsHandler}
 */
export function hideCjsHandler({ _extensions: extensions }, earlier) {
  let handler = extensions[".cjs"];
  if (!util.getCallSites || !handler || (earlier && !earlier[CJS_HANDLER])) {
    return;
  }
  handler[CJS_HANDLER] = true;
  Object.defineProperty(extensions, ".cjs", {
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

const REQUIRED_SOURCE = /\.(?:[cm]?ts|tsx|jsx)$/;

/**
 * Whether Node.js would only read this file for `require()`, and the hook of `installRequire()`
 * always compiles it. `format` is what Node.js knows from the extension and the `package.json`.
 * With `commonjs`, Node.js can also look for the names that the source exports.
 *
 * @param {string} url
 * @param {string | null | undefined} format
 * @returns {boolean}
 */
function isPlainRequire(url, format) {
  return (
    (format == null || format === "commonjs-typescript" || format === "typescript") &&
    REQUIRED_SOURCE.test(url) &&
    !url.includes("/node_modules/")
  );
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

/**
 * Whether Node.js' default load would do no more than read the file of this ES module. It also
 * checks import attributes. A file of a package mostly stays as it is, which `load` decides.
 *
 * @param {string} url
 * @param {{ format?: string | null, importAttributes: object, source?: unknown }} context
 * @returns {boolean}
 */
function isPlainModule(url, context) {
  return (
    context.format === "module" &&
    context.source == null &&
    url.startsWith("file:") &&
    !url.includes("/node_modules/") &&
    Object.keys(context.importAttributes ?? {}).length === 0
  );
}

// Node.js reads a module with `fs.readFileSync()`, which calls the next two. `mock-fs` replaces
// functions below `fs`, and the last one here for as long as its files are in use. With `runsLast`,
// these are Node.js' own functions: no other preload has run yet.
const { readFileSync, openSync, readSync, createWriteStream } = fs;
// An escaped slash or backslash, and a `%` that starts no escape.
const REFUSED_ESCAPE = /%(?:2f|5c|(?![\da-f]{2}))/i;

/**
 * Whether Rust finds in the file what `fs.readFileSync()` returns. A program can replace the
 * functions of `fs`, `--permission` only guards Node.js' own, and Node.js refuses some escapes.
 *
 * @param {string} url
 * @returns {boolean}
 */
function canReadInRust(url) {
  return (
    fs.readFileSync === readFileSync &&
    fs.openSync === openSync &&
    fs.readSync === readSync &&
    fs.createWriteStream === createWriteStream &&
    !process.permission &&
    url.startsWith("file:///") &&
    !REFUSED_ESCAPE.test(url)
  );
}

/**
 * The hooks for `module.registerHooks()`.
 *
 * @param {import("./loader.mjs").LoaderOptions} options
 * @returns {{ load: import("node:module").LoadHookSync, resolve: import("node:module").ResolveHookSync }}
 */
function createSyncHooks({ binding, helpers, runsLast = false }) {
  const { load: oxcLoad, loadModule } = binding;
  const oxcResolve = runsLast ? binding.createLastResolve : binding.createResolve;

  function resolve(specifier, context, nextResolve) {
    if (isCommonJsRequire(context)) {
      // CommonJS requests stay on Node.js' own resolution, where the
      // `Module._resolveFilename` patch above claims the helper specifiers.
      return nextResolve(specifier, context);
    }
    return (
      helpers.resolveImport(specifier, context, nextResolve) ??
      callBinding(nextResolve, (next) => oxcResolve(RESOLVE_OPTIONS, specifier, context, next))
    );
  }

  function load(url, context, nextLoad) {
    if (isCommonJsRequire(context)) {
      const source = loadRequired?.(url, context);
      return source === undefined
        ? nextLoad(url, context)
        : { format: context.format, source, shortCircuit: true };
    }
    if (runsLast && loadModule && isPlainModule(url, context) && canReadInRust(url)) {
      const source = loadModule(url, helpers.moduleName);
      if (source !== null) {
        return { format: "module", source, responseURL: url, shortCircuit: true };
      }
    }
    // `module.registerHooks()`'s synchronous default load reads every file it is asked
    // about — CommonJS included, where `module.register()`'s asynchronous one returns a
    // null source. `oxcLoad` discards a `commonjs` result's source only when it is the
    // file itself: the `pirates` hook compiles it when the CommonJS machinery reads the
    // file, so transforming it here would run the transform twice (issue #820). A source
    // that is not the file came from another hook and is kept — for a `data:` or custom
    // scheme there is no file to defer to.
    /** @type {import("node:module").LoadFnOutput | undefined} */
    let loaded;
    const result = callBinding(nextLoad, (next) =>
      oxcLoad(url, context, (...args) => (loaded = next(...args)), helpers.moduleName),
    );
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
    const compiled =
      usesLoader && !isMarked(loaded) ? result : keepCompiled(result, loaded?.source);
    return usesLoader ? runWithCommonJsLoader(compiled) : compiled;
  }

  return { load: usesLoader ? keepLoader(load) : load, resolve };
}

/**
 * Registers the hooks on the thread of `module.register()`.
 *
 * @param {import("./loader.mjs").LoaderOptions} options
 * @returns {typeof import("node:module").register} the function for the program to call
 */
function startHookThread({ binding, hookModule, runsLast = false }) {
  // The hook thread has its own loader context, both natively and under WASI.
  // Freeze the effective settings here so a later setter cannot make CommonJS
  // and ESM use different configs. Send explicit discovery too: the hook thread's
  // environment can be an older snapshot than the registering worker's.
  // That thread has no `process.send`, so its watch reports use `watchPort`.
  const watch = watchSink();
  const watchPort = watch
    ? createRelay(watch, binding.takeWatchDependencies, binding.takeWatchGlobs)
    : undefined;
  register(hookModule.specifier, {
    parentURL: hookModule.parentURL,
    data: {
      tsconfig: binding.freezeTsconfig(process.cwd()),
      transformDeps: binding.freezeTransformDeps(),
      // No deadline: the switch as it is now, on the thread that registers.
      importGlob: binding.getImportGlob(),
      runsLast,
      usesLoader,
      watchPort,
    },
    transferList: watchPort ? [watchPort] : [],
  });
  // As for `registerHooks` in `adaptProgram()`.
  return usesLoader ? adaptRegister(register) : register;
}

/**
 * @type {typeof import("./loader.mjs").registerInThread}
 */
export function registerInThread(options) {
  const { takeWatchDependencies, takeWatchGlobs } = options.binding;
  const { load, resolve } = createSyncHooks(options);
  const watch = watchSink();
  if (watch && !workerThreads.isMainThread) {
    // No `load` hook gets a native addon, and Node.js reports it only on the main thread.
    reportRequires(watch);
  }
  // A hook records what it read or looked for, and then reports it. Only a load expands
  // globs.
  const hooks = registerHooks(
    watch
      ? {
          load: withFlush(reportLoads(load, watch), watch, takeWatchDependencies, takeWatchGlobs),
          resolve: withFlush(resolve, watch, takeWatchDependencies),
        }
      : { load, resolve },
  );
  if (workerThreads.isInternalThread) {
    loadRequired = undefined;
    if (usesLoader) {
      adaptProgram();
    }
    // A hook module of the program that registers more hooks is on their thread already.
    return;
  }
  if (loadRequired) {
    // A `load` hook of the program gets the source of a file that `require()` loads.
    const { registerHooks: registerProgramHooks } = Module;
    Module.registerHooks = (programHooks) => {
      if (programHooks?.load) {
        loadRequired = undefined;
      }
      return registerProgramHooks(programHooks);
    };
  }
  // Node.js runs these hooks before all hooks of `module.register()`. One that the program
  // registers there would get the URL that `resolve` found in place of the specifier, and
  // nothing would compile it if it is a TypeScript file. So the first call moves these hooks
  // to that thread, where they are registered before the hook of the program. A program that
  // read `register` earlier calls the function of Node.js: it needs `registerOffThread()`.
  if (register) {
    /** @type {typeof register | undefined} */
    let registerHook;
    Module.register = (...args) => {
      if (!registerHook) {
        // First, because it throws when Node.js cannot start that thread.
        registerHook = startHookThread(options);
        hooks.deregister();
      }
      return registerHook(...args);
    };
  }
  syncBuiltinESMExports();
}

/**
 * @type {typeof import("./loader.mjs").registerOffThread}
 */
export function registerOffThread(options) {
  const registerHook = startHookThread(options);
  if (registerHook !== register) {
    Module.register = registerHook;
    syncBuiltinESMExports();
  }
}

/**
 * @type {typeof import("./loader.mjs").createThreadHooks}
 */
export function createThreadHooks({ binding, helpers }) {
  const { load: oxcLoad, takeWatchDependencies, takeWatchGlobs } = binding;

  if (!workerThreads.isMainThread) {
    const mc = new workerThreads.MessageChannel();
    mc.port1.ref();
  }

  // `initialize` changes it when no hook is older than these.
  let oxcResolve = binding.createResolve;
  /** Whether the CommonJS loader runs the files that `load` compiles. */
  let runsByLoader = false;
  /**
   * Under watch mode, the hooks wrapped to report, through the port that `startHookThread`
   * sent, what each call read or looked for.
   */
  let watchHooks = null;

  /** @type {import('node:module').ResolveHook} */
  const resolve = (specifier, context, nextResolve) =>
    helpers.resolveImport(specifier, context, nextResolve) ??
    oxcResolve(RESOLVE_OPTIONS, specifier, context, nextResolve);

  /** @type {import('node:module').LoadHook} */
  const compile = (url, context, nextLoad) => oxcLoad(url, context, nextLoad, helpers.moduleName);
  const compileForLoader = withLoader(compile);
  /** @type {import('node:module').LoadHook} */
  const load = (url, context, nextLoad) =>
    (runsByLoader ? compileForLoader : compile)(url, context, nextLoad);

  return {
    /**
     * Receives the `data` that `startHookThread` passes to `module.register()`. Absent when
     * the module is registered some other way.
     *
     * Native threads and WASI copies have separate loader contexts. Apply the
     * registering thread's frozen selection, including discovery without falling
     * back to a parent worker's environment.
     *
     * The watch port is taken first, on every binding: a native one shares its queue
     * with the main thread but still needs someone to drain it after these hooks run.
     */
    initialize(data) {
      const port = data?.watchPort;
      if (port) {
        port.unref();
        const sink = (message) => port.postMessage(message);
        // Only a load expands globs.
        watchHooks = {
          resolve: withFlush(resolve, sink, takeWatchDependencies),
          load: withFlush(reportLoads(load, sink), sink, takeWatchDependencies, takeWatchGlobs),
        };
        // A WASI copy has a recorder of its own; on native this repeats the main thread.
        binding.enableWatchReport();
      }
      if (data?.tsconfig) {
        binding.initializeLoader(data.tsconfig.path, data.tsconfig.source);
      } else if (data?.tsconfigPath != null) {
        // Retain the old initialization shape for callers that register these hooks.
        binding.setTsconfigPath(data.tsconfigPath);
      }
      if (data?.transformDeps != null) {
        binding.setTransformDeps(data.transformDeps);
      }
      // `import.meta.glob` expansion, as the registering thread has it, whatever this
      // thread's `OXC_IMPORT_GLOB` says.
      if (typeof data?.importGlob === "boolean") {
        binding.setImportGlob(data.importGlob);
      }
      if (data?.runsLast) {
        oxcResolve = binding.createLastResolve;
      }
      if (data?.usesLoader) {
        runsByLoader = true;
        installOnHookThread();
      }
    },
    resolve: adaptResolve((specifier, context, nextResolve) =>
      (watchHooks?.resolve ?? resolve)(specifier, context, nextResolve),
    ),
    load: (url, context, nextLoad) => (watchHooks?.load ?? load)(url, context, nextLoad),
  };
}
