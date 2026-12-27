import { Module } from "node:module";

// Node.js runs the source that an asynchronous `load` hook returns outside its CommonJS loader,
// with a `require()` that has defects until 24.18 and 26.2: it runs the TypeScript text on the
// disk (nodejs/node#62920), until 24.12 and 25.2 it cannot link an ES module that has imports
// (nodejs/node#60380), and it fails for a JSON file that the CommonJS loader read first. The hook
// has to return the source, from which Node.js reads the named exports. So this code at the start
// of it has the CommonJS loader run the file, as later releases do. It comes before the
// directives, and the CommonJS loader never gets it (see `removeRunner`).
const RUN = Symbol.for("@oxc-node/core:runCompiledFile");
const START = `"use strict"; if (module.constructor?.[Symbol.for("${RUN.description}")]?.(require, module)) return; `;

// A coverage report or a debugger must not see the file twice, so this copy gets another name, and
// no source map.
const END = "\n//# sourceMappingURL=\n//# sourceURL=oxc-node:compiled-file";

// `COMPILED_BY_LOAD_HOOK` in `src/lib.rs`.
const COMPILED = "\n// Compiled by @oxc-node/core";

/**
 * Lets the files run that `addRunner` changes. Each thread that runs such files calls this.
 *
 * @returns {boolean} false if an earlier preload made `Module` read-only
 */
export function installRunner() {
  return Reflect.defineProperty(Module, RUN, { configurable: true, value: run });
}

/**
 * @param {any} require
 * @param {any} module
 * @returns {boolean} whether the file ran
 */
function run(require, module) {
  // Only the `require()` of the CommonJS loader has a `cache`: that loader runs the file now.
  if (require.cache) {
    return false;
  }
  const { filename } = module;
  if (!Object.hasOwn(module, "_compile")) {
    // The thread of `module.register()` has no `require()` hook to remove the start, and Node.js
    // would strip the types of this file.
    module._compile = (code, ...rest) => {
      delete module._compile;
      const compiled = removeRunner(code);
      return compiled === undefined
        ? module._compile(code, ...rest)
        : module._compile(compiled, filename);
    };
  }
  // Node.js has put the module in the cache with the source of the hook, which this then runs. If
  // the file runs already, in a cycle, this gives its exports so far.
  const exports = Module._load(filename, undefined, module === process.mainModule);
  // Another module took its place in the cache, for example after an error.
  if (Module._cache[filename] !== module) {
    module.exports = exports;
  }
  return true;
}

/**
 * @template {{ format?: string | null, source?: unknown }} T
 * @param {T} result what the `load` of the binding returned
 * @returns {T}
 */
export function addRunner(result) {
  const { format, source } = result;
  if (format !== "commonjs" || typeof source !== "string" || !source.endsWith(COMPILED)) {
    return result;
  }
  return { ...result, source: `${START}${source.startsWith("#!") ? "//" : ""}${source}${END}` };
}

/**
 * The file as it was before `addRunner`, which the CommonJS loader runs. A hook of the program can
 * have added code.
 *
 * @param {string} code
 * @returns {string | undefined} nothing for a file that has no such start
 */
export function removeRunner(code) {
  return code.includes(START) ? code.replace(START, "").replace(END, "") : undefined;
}
