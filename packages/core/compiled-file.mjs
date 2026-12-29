import { createRequire, Module, syncBuiltinESMExports } from "node:module";

// Faster than `import`: see `register.mjs`.
const require = createRequire(import.meta.url);
const { realpathSync, statSync } = require("node:fs");
const { fileURLToPath } = require("node:url");

// Node.js runs the CommonJS source of an asynchronous `load` hook outside its CommonJS loader,
// with a `require()` that has defects until 24.18 and 26.2: it runs the TypeScript text on the
// disk (nodejs/node#62920), until 24.12 and 25.2 it cannot link an ES module that has imports
// (nodejs/node#60380), and it fails for a JSON file that the CommonJS loader read first.
//
// Node.js uses this format for the CommonJS files that an ES module imports when a file requires
// that module. It reads the named exports from the source of the hook, and its CommonJS loader runs
// that source, as later releases do. The hooks of the program do not know the format, so they get
// "commonjs".
const RUN_BY_LOADER = "commonjs-sync";

// `COMPILED_BY_LOAD_HOOK` in `src/lib.rs`.
const COMPILED = "\n// Compiled by @oxc-node/core";

// The start of the line before it.
const SOURCE_MAP = "//# sourceMappingURL=data:";

// The end of a source with that format, which the CommonJS loader gives to the `require()` hook. A
// hook of the program can have removed `COMPILED`.
const COMPLETE = "\n// Ready to run: @oxc-node/core";

// Registered in place of each hook module of the program, with the URL of that module.
const ADAPTER = new URL("./hook-adapter.mjs", import.meta.url).href;

// The end of the parent URL in the request for a hook module.
const REGISTERS = "#@oxc-node/core:register";

/**
 * Whether a hook returned this code to run as it is.
 *
 * @param {string} code
 * @returns {boolean}
 */
export function isComplete(code) {
  return code.endsWith(COMPLETE);
}

/**
 * Whether the `load` hook of this package compiled this source from an ES module to CommonJS, as
 * `compiled_by_load_hook()` in `src/lib.rs` decides it. A hook of the program can have added code
 * at the end.
 *
 * @param {unknown} source
 * @returns {boolean}
 */
export function isCompiledToCommonJs(source) {
  if (typeof source !== "string") {
    return false;
  }
  const end = source.lastIndexOf(COMPILED);
  // A file of the program can contain the comment, but not after a source map.
  return end > 0 && source.startsWith(SOURCE_MAP, source.lastIndexOf("\n", end - 1) + 1);
}

// Node.js' default load step sets this property for a CommonJS file that no hook changed. The
// CommonJS loader then runs the source of the hook.
const MARK = { shouldBeReloadedByCJSLoader: true };

/**
 * Has the CommonJS loader run a file that the synchronous `load` hook of this package compiled, as
 * `withLoader` does for the asynchronous one.
 *
 * @template {{ format?: string | null, source?: unknown }} Result
 * @param {Result} result
 * @returns {Result}
 */
export function runWithCommonJsLoader(result) {
  return result.format === "commonjs" && isCompiledToCommonJs(result.source)
    ? Object.assign(result, MARK)
    : result;
}

/**
 * Marks a CommonJS source that the synchronous `load` hook of this package compiled, for a file
 * that the CommonJS loader runs. Its source is from a hook of the program: the `load` hook leaves
 * the file itself to the `require()` hook. That hook gets this source too, and to compile it again
 * would lose the source map.
 *
 * @template {{ format?: string | null, source?: unknown }} Result
 * @param {Result} result
 * @param {unknown} original the source before the `load` hook of this package
 * @returns {Result}
 */
export function keepCompiled(result, original) {
  const { format, source } = result;
  return format === "commonjs" &&
    typeof source === "string" &&
    source !== original &&
    source.startsWith(SOURCE_MAP, source.lastIndexOf("\n") + 1)
    ? { ...result, source: source + COMPILED }
    : result;
}

/**
 * @template {{ format?: string | null, source?: unknown }} Result
 * @param {string} url
 * @param {Result} result
 * @returns {Result}
 */
function runByLoader(url, result) {
  const { format, source } = result;
  if (format !== "commonjs" || source == null || !hasPath(url)) {
    return result;
  }
  const code =
    typeof source === "string"
      ? source
      : new TextDecoder().decode(/** @type {Uint8Array} */ (source));
  return { ...result, format: RUN_BY_LOADER, source: isComplete(code) ? code : code + COMPLETE };
}

/**
 * @param {string} url
 * @returns {boolean}
 */
function hasPath(url) {
  try {
    return url.startsWith("file:") && fileURLToPath(url) !== "";
  } catch {
    // A host in the URL, for example.
    return false;
  }
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isFile(path) {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Has the CommonJS loader keep the path of a file that it runs for an ES module. It resolves that
 * path again, and for a symbolic link, or a file that is not on the disk, it would not find the
 * module. Such a path is from a `resolve` hook or from `--preserve-symlinks-main`.
 *
 * @template {(request: string, parent: any, ...rest: any[]) => string} ResolveFilename
 * @param {ResolveFilename} resolveFilename Node.js' `Module._resolveFilename`
 * @returns {ResolveFilename}
 */
export function keepPath(resolveFilename) {
  return /** @type {ResolveFilename} */ (
    function (request, parent, ...rest) {
      /** @param {string} path */
      const find = (path) => Reflect.apply(resolveFilename, this, [path, parent, ...rest]);
      if (parent != null || Module._cache[request]?.loaded !== false) {
        return find(request);
      }
      if (!isFile(request)) {
        // The source is from a hook.
        return request;
      }
      const path = find(request);
      if (path === request) {
        return request;
      }
      // Node.js can return an earlier target of a link. Another path is from a patch of the program.
      const target = realpathSync(request);
      return path === target || find(target) === target ? request : path;
    }
  );
}

/**
 * The requests that `withLoader` handles, and whether this package compiled the file. Node.js
 * gives all hooks of a request the same `context`.
 *
 * @type {WeakMap<object, boolean>}
 */
const requests = new WeakMap();

/**
 * Has the CommonJS loader run the files that the `load` hook of this package compiles. The outermost
 * hook that this function returned changes the format, so the hooks that it calls get "commonjs".
 *
 * @param {import('node:module').LoadHook} load
 * @returns {import('node:module').LoadHook}
 */
export function withLoader(load) {
  return async (url, context, nextLoad) => {
    if (url.startsWith(ADAPTER)) {
      return nextLoad(url, context);
    }
    const outermost = !requests.has(context);
    if (outermost) {
      requests.set(context, false);
    }
    try {
      const result = await load(url, context, nextLoad);
      const source = result?.source;
      if (typeof source === "string" && source.endsWith(COMPILED)) {
        requests.set(context, true);
      }
      return outermost && result && requests.get(context) ? runByLoader(url, result) : result;
    } finally {
      if (outermost) {
        requests.delete(context);
      }
    }
  };
}

/**
 * The function to use in place of `module.register()`. Node.js then registers `hook-adapter.mjs`,
 * which wraps the hooks of the module that the program names.
 *
 * @param {typeof import('node:module').register} register
 * @returns {typeof import('node:module').register}
 */
export function adaptRegister(register) {
  return (specifier, parentURL, options) => {
    // As in Node.js: the program can have replaced the global `URL`.
    if (parentURL != null && typeof parentURL === "object" && !("href" in parentURL)) {
      options = parentURL;
      parentURL = options.parentURL;
    }
    return register(specifier, `${parentURL ?? "data:"}${REGISTERS}`, options);
  };
}

/**
 * What the `resolve` hooks returned for each hook module of the program.
 *
 * @type {Map<string, import('node:module').ResolveFnOutput>}
 */
const hookModules = new Map();

/**
 * Has `resolve` find the hook modules that `adaptRegister` asks for. The outermost hook is always
 * one that this function returned, so no hook of the program gets a request for `hook-adapter.mjs`.
 *
 * @param {import('node:module').ResolveHook} resolve
 * @returns {import('node:module').ResolveHook}
 */
export function adaptResolve(resolve) {
  return (specifier, context, nextResolve) => {
    const { parentURL } = context;
    if (parentURL?.endsWith(REGISTERS)) {
      return resolveHookModule(resolve, specifier, context, nextResolve);
    }
    if (parentURL?.startsWith(ADAPTER)) {
      const found =
        specifier === "./compiled-file.mjs"
          ? { url: import.meta.url, format: "module" }
          : hookModules.get(specifier);
      return found ? { ...found, shortCircuit: true } : nextResolve(specifier, context);
    }
    return resolve(specifier, context, nextResolve);
  };
}

/**
 * @param {import('node:module').ResolveHook} resolve
 * @param {Parameters<import('node:module').ResolveHook>} request
 */
async function resolveHookModule(resolve, ...[specifier, context, nextResolve]) {
  // A hook can call `nextResolve` without a context, and the next hook then gets this object.
  context.parentURL = context.parentURL?.slice(0, -REGISTERS.length);
  const found = await resolve(specifier, context, nextResolve);
  if (typeof found?.url !== "string") {
    return found;
  }
  hookModules.set(found.url, found);
  const url = new URL(ADAPTER);
  url.searchParams.set("hook", found.url);
  return { ...found, url: url.href, format: "module" };
}

/**
 * Adapts a synchronous `load` hook to the files that the CommonJS loader runs. The hook gets
 * "commonjs" as their format, and can return a new object without `MARK`, as the binding does.
 * Without `MARK`, Node.js runs the file outside the CommonJS loader, and makes an ES module job for
 * each file that it requires.
 *
 * @param {import('node:module').LoadHookSync} load
 * @returns {import('node:module').LoadHookSync}
 */
export function keepLoader(load) {
  return (url, context, nextLoad) => {
    let hidden = false;
    let marked = false;
    const result = load(url, context, (...args) => {
      const loaded = nextLoad(...args);
      marked ||= isMarked(loaded);
      if (loaded?.format !== RUN_BY_LOADER) {
        return loaded;
      }
      hidden = true;
      return { ...loaded, format: "commonjs" };
    });
    if (hidden && result) {
      return runByLoader(url, result);
    }
    return marked && result?.format === "commonjs" && !isMarked(result)
      ? { ...result, ...MARK }
      : result;
  };
}

/**
 * Whether the CommonJS loader runs the file, on the releases that need `MARK` for that.
 *
 * @param {unknown} result
 * @returns {boolean}
 */
export function isMarked(result) {
  return /** @type {typeof MARK | undefined} */ (result)?.shouldBeReloadedByCJSLoader === true;
}

/**
 * Node.js 24.8 to 24.13 and 25.0 to 25.6 give the path of a file to the `resolve` hooks again when
 * the CommonJS loader runs the file for an ES module. A hook of the program must not get the path
 * that it returned.
 *
 * @param {import('node:module').ResolveHookSync} resolve
 * @returns {import('node:module').ResolveHookSync}
 */
function resolveOnce(resolve) {
  return (specifier, context, nextResolve) =>
    context.parentURL === undefined && Module._cache[specifier]?.loaded === false
      ? nextResolve(specifier, context)
      : resolve(specifier, context, nextResolve);
}

/**
 * The hooks to give to `module.registerHooks()` in place of these hooks of the program.
 *
 * @param {import('node:module').RegisterHooksOptions} hooks
 * @returns {import('node:module').RegisterHooksOptions}
 */
export function adaptHooks({ load, resolve }) {
  return {
    load: typeof load === "function" ? keepLoader(load) : load,
    resolve: typeof resolve === "function" ? resolveOnce(resolve) : resolve,
  };
}

let installed = false;

/**
 * The thread of `module.register()` loads the hook modules of the program, and these can register
 * more hooks. It has no `require()` hook, and Node.js would strip the types of a compiled file.
 */
export function installOnHookThread() {
  if (installed) {
    return;
  }
  installed = true;
  Module._resolveFilename = keepPath(Module._resolveFilename);
  Module.register = adaptRegister(Module.register);
  syncBuiltinESMExports();
  const { _compile } = Module.prototype;
  // A `--require` preload, which Node.js runs on this thread too, can have frozen the prototype.
  Reflect.set(Module.prototype, "_compile", function (code, path, format) {
    return Reflect.apply(_compile, this, [code, path, isComplete(code) ? "commonjs" : format]);
  });
}
