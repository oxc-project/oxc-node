import { createRequire, Module } from "node:module";
import { fileURLToPath } from "node:url";
import { types } from "node:util";

// The key that `ORDINARY_REQUIRE` in `src/lib.rs` reads.
const COMPILED_FILE = Symbol.for("@oxc-node/core:compiledFile");

/**
 * Installs the functions that a file calls first and last when the `load` hook compiled it to
 * CommonJS and the hooks run on the thread of `module.register()`. A loader calls this on each
 * thread that runs such files. On the thread of the program, it also has to compile the files that
 * `require()` loads. Without this, a file keeps the `require()` of Node.js, which gets those files
 * from the hooks.
 */
export function installCompiledFile() {
  // Read before a program can replace it.
  const { _compile: compile } = Module.prototype;
  const warningPrototype = readWarningPrototype();

  /**
   * Gives the file the ordinary `require()`, which Node.js makes for each code that a module
   * compiles.
   *
   * Node.js marks a file that its ES module loader runs, and the CommonJS loader runs a file with
   * the mark again. Without the mark, it gives the `exports` of the file so far.
   *
   * @param {any} module
   * @returns {{ require: NodeJS.Require } | undefined}
   */
  function start(module) {
    const mark = findMark(module);
    if (mark && module[mark]) {
      module[mark] = null;
    }
    return compile.call(module, "return { require };", "");
  }

  /**
   * Does what Node.js does after a file that the CommonJS loader ran, also when the file threw:
   * the next request has to run it again.
   *
   * @param {any} module
   */
  function end(module) {
    const mark = findMark(module);
    if (mark && module[mark] === null) {
      module[mark] = true;
    }
    // Not `module.exports`: a file can put a getter or a proxy there, which must not run yet.
    const exports = Object.getOwnPropertyDescriptor(module, "exports")?.value;
    if (
      exports != null &&
      !types.isProxy(exports) &&
      Object.getPrototypeOf(exports) === warningPrototype
    ) {
      Reflect.setPrototypeOf(exports, Object.prototype);
    }
  }

  Object.defineProperty(Module, COMPILED_FILE, { configurable: true, value: { start, end } });
}

/** @param {any} module */
function findMark(module) {
  return Object.getOwnPropertySymbols(module).find(
    (key) => key.description === "kIsCachedByESMLoader",
  );
}

/**
 * The prototype that Node.js gives to the `exports` of a running file when another file requires
 * it: a proxy that warns about each name that is not there yet.
 */
function readWarningPrototype() {
  const require = createRequire(import.meta.url);
  const filename = require.resolve(fileURLToPath(import.meta.url));
  const cached = Module._cache[filename];
  // A module that is in the cache and not loaded is a running file.
  Module._cache[filename] = new Module(filename);
  try {
    return Object.getPrototypeOf(require(filename));
  } finally {
    if (cached) {
      Module._cache[filename] = cached;
    } else {
      delete Module._cache[filename];
    }
  }
}
