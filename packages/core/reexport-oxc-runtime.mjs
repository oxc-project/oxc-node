import { copyFile, mkdir, readdir, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";

import oxcRuntimePackageJson from "@oxc-project/runtime/package.json" with { type: "json" };

import currentPackageJson from "./package.json" with { type: "json" };

const { resolve } = createRequire(import.meta.url);

const currentDir = join(resolve("."), "..");

const oxcRuntimeDir = join(resolve("@oxc-project/runtime/package.json"), "..");

const files = await readdir(oxcRuntimeDir, { recursive: true });

await mkdir(join(currentDir, "src", "helpers", "esm"), { recursive: true }).catch(() => {
  // ignore error
});

for (const file of files.filter((file) => file.endsWith(".js"))) {
  const filePath = join(oxcRuntimeDir, file);
  await copyFile(filePath, join(currentDir, file));
}

const packageJsonExports = {
  ".": {
    import: "./index.js",
    require: "./index.js",
    types: "./index.d.ts",
  },
  "./cjs-resolve": {
    types: "./cjs-resolve.d.mts",
    import: "./cjs-resolve.mjs",
    default: "./cjs-resolve.mjs",
  },
  "./esm": {
    import: "./esm.mjs",
  },
  "./esm.mjs": {
    import: "./esm.mjs",
  },
  "./importer": {
    types: "./importer.d.mts",
    import: "./importer.mjs",
    default: "./importer.mjs",
  },
  "./register": {
    import: "./register.mjs",
    // `default` for require(esm): `require("@oxc-node/core/register")` from CommonJS.
    default: "./register.mjs",
  },
  "./register.mjs": {
    import: "./register.mjs",
    default: "./register.mjs",
  },
  "./signal-ack": {
    types: "./signal-ack.d.mts",
    import: "./signal-ack.mjs",
    // `default` for require(esm): a loader's `--require` preload.
    default: "./signal-ack.mjs",
  },
  "./watch-report": {
    types: "./watch-report.d.mts",
    import: "./watch-report.mjs",
    default: "./watch-report.mjs",
  },
  ...oxcRuntimePackageJson.exports,
};

await writeFile(
  join(currentDir, "package.json"),
  JSON.stringify(
    {
      ...currentPackageJson,
      exports: packageJsonExports,
    },
    null,
    2,
  ),
);
