// Puts the files that `register.mjs` imports into `register.mjs` itself. Node.js starts a program a
// few milliseconds faster when the loader is one file.
//
// It replaces the file, as `reexport-oxc-runtime.mjs` replaces `package.json`. Only the published
// package and the tests in CI have the bundled file, so an edit of the loader needs no build. The
// file stays in this folder, because the loader looks next to itself for the binding, the helpers,
// and `hook-adapter.mjs`.
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { rolldown } from "rolldown";

const file = fileURLToPath(new URL("./register.mjs", import.meta.url));
const pirates = dirname(createRequire(import.meta.url).resolve("pirates/package.json"));
const license = await readFile(join(pirates, "LICENSE"), "utf8");

const bundle = await rolldown({ input: file, platform: "node" });
await bundle.write({
  file,
  format: "esm",
  // An error can show the names of the functions in its stack. Shorter ones start no faster.
  minify: false,
  comments: false,
  postBanner: `/*!\nThis file includes \`pirates\`:\n\n${license.trim()}\n*/`,
});
await bundle.close();
