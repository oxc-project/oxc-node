import fs from "node:fs";
import { Module } from "node:module";
import querystring from "node:querystring";
import url from "node:url";
import util from "node:util";
import vm from "node:vm";

import { getLinkingRequire } from "./index.js";

// Not `process.getBuiltinModule`, which an earlier preload can remove.
const builtins = {
  "node:fs": fs,
  "node:querystring": querystring,
  "node:url": url,
  "node:util": util,
  "node:vm": vm,
};

/**
 * Put the function that a file compiled to CommonJS calls with its `require()` on `Module`,
 * for the files that this thread runs. Does nothing where Node.js needs no such function.
 *
 * @returns {boolean} Whether this thread has the function. `false` too if an earlier preload
 *   made `Module` read-only.
 */
export function installLinkingRequire() {
  const script = getLinkingRequire();
  if (script) {
    vm.runInThisContext(script, { filename: "@oxc-node/core/linking_require.js" })(
      Module,
      (id) => builtins[id],
    );
  }
  return "__oxcNodeRequire" in Module;
}
