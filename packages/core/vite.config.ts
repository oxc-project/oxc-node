import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";

import { defineConfig } from "vite-plus";

const pirates = dirname(createRequire(import.meta.url).resolve("pirates/package.json"));
const license = readFileSync(join(pirates, "LICENSE"), "utf8").trim();

export default defineConfig({
  // Puts the files that `register.mjs` imports into `register.mjs` itself. Node.js starts a program
  // a few milliseconds faster when the loader is one file.
  //
  // It replaces the file, as `reexport-oxc-runtime.mjs` replaces `package.json`. Only the published
  // package and the tests in CI have the bundled file, so an edit of the loader needs no build. The
  // file stays in this folder, because the loader looks next to itself for the binding, the
  // helpers, and `hook-adapter.mjs`.
  pack: {
    entry: "./register.mjs",
    outDir: ".",
    clean: false,
    dts: false,
    deps: { onlyBundle: ["pirates"] },
    banner: `/*!\nThis file includes \`pirates\`:\n\n${license}\n*/`,
    // No `minify`: an error can show the names of the functions in its stack, and shorter ones
    // start no faster.
    outputOptions: { comments: false },
  },
});
