import { createRequire } from "node:module";

import { createTaggedHelpers, createThreadHooks } from "./loader.mjs";

/** @type {typeof import("./index.js")} */
const binding = createRequire(import.meta.url)("./index.js");

binding.initTracing();

// This module runs on `module.register()`'s worker thread and shares nothing with the main thread.
export const { initialize, load, resolve } = createThreadHooks({
  binding,
  helpers: createTaggedHelpers(binding),
});
