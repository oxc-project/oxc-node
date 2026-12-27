import { Module } from "node:module";
import { fileURLToPath } from "node:url";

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

// The end of a source with that format, which the CommonJS loader gives to the `require()` hook. A
// hook of the program can have removed `COMPILED`.
const COMPLETE = "\n// Ready to run: @oxc-node/core";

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
 * @template {{ format?: string | null, source?: unknown }} Result
 * @param {string} url
 * @param {Result} result
 * @returns {Result}
 */
function runByLoader(url, result) {
  const { format, source } = result;
  if (format !== "commonjs" || source == null || !isLoaderPath(url)) {
    return result;
  }
  const code =
    typeof source === "string"
      ? source
      : new TextDecoder().decode(/** @type {Uint8Array} */ (source));
  return { ...result, format: RUN_BY_LOADER, source: isComplete(code) ? code : code + COMPLETE };
}

/**
 * Whether the CommonJS loader finds the module of this URL. It resolves the path again, and for a
 * symbolic link from a `resolve` hook it would load another module.
 *
 * @param {string} url
 * @returns {boolean}
 */
function isLoaderPath(url) {
  if (!url.startsWith("file:")) {
    return false;
  }
  const path = fileURLToPath(url);
  try {
    return Module._resolveFilename(path) === path;
  } catch {
    return false;
  }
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
    const outermost = !requests.has(context);
    if (outermost) {
      requests.set(context, false);
    }
    try {
      const result = await load(url, context, nextLoad);
      const { source } = result;
      if (typeof source === "string" && source.endsWith(COMPILED)) {
        requests.set(context, true);
      }
      return outermost && requests.get(context) ? runByLoader(url, result) : result;
    } finally {
      if (outermost) {
        requests.delete(context);
      }
    }
  };
}

/**
 * Hides the format from a synchronous `load` hook of the program.
 *
 * @param {import('node:module').LoadHookSync} load
 * @returns {import('node:module').LoadHookSync}
 */
function hideFormat(load) {
  return (url, context, nextLoad) => {
    let hidden = false;
    const result = load(url, context, (...args) => {
      const loaded = nextLoad(...args);
      if (loaded?.format !== RUN_BY_LOADER) {
        return loaded;
      }
      hidden = true;
      return { ...loaded, format: "commonjs" };
    });
    return hidden && result ? runByLoader(url, result) : result;
  };
}

/**
 * Until 24.14 and 25.7, Node.js resolves the path of a file again when its CommonJS loader runs the
 * file for an ES module. A `resolve` hook of the program must not get the path that it returned.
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
 * The hooks to register for these synchronous hooks of the program.
 *
 * @param {import('node:module').RegisterHooksOptions} hooks
 * @returns {import('node:module').RegisterHooksOptions}
 */
export function adaptHooks({ load, resolve }) {
  return {
    load: typeof load === "function" ? hideFormat(load) : load,
    resolve: typeof resolve === "function" ? resolveOnce(resolve) : resolve,
  };
}

let installed = false;

/**
 * The thread of `module.register()` runs the hooks of the program. It has no `require()` hook, and
 * Node.js would strip the types of a compiled file.
 */
export function installOnHookThread() {
  if (installed) {
    return;
  }
  installed = true;
  const { _compile } = Module.prototype;
  Module.prototype._compile = function (code, path, format) {
    return Reflect.apply(_compile, this, [code, path, isComplete(code) ? "commonjs" : format]);
  };
}
