import { spawnSync } from "node:child_process";
import { afterAll, expect, test } from "vitest";

import { cleanEnv, project, removeProjects } from "./helpers/watch.js";

afterAll(removeProjects);

const [MAJOR, MINOR, PATCH] = process.versions.node.split(".", 3).map(Number);
// Elsewhere `src/app.ts` stays an ES module: see `LOWERS` in `commonjs-lowering.spec.ts`.
const LOWERS =
  MAJOR === 22
    ? MINOR > 22 || (MINOR === 22 && PATCH >= 3)
    : MAJOR === 24
      ? MINOR >= 8
      : MAJOR >= 25;

const LOADER = `import { readFileSync } from "node:fs";
import { Module } from "node:module";

import * as binding from "@oxc-node/core";
import { createResolveFilename } from "@oxc-node/core/cjs-resolve";

const transformer = new binding.OxcTransformer(process.cwd());
Module._extensions[".ts"] = (module, filename) =>
  module._compile(transformer.transform(filename, readFileSync(filename)).source(), filename);
Module._resolveFilename = createResolveFilename(Module._resolveFilename, binding);
`;

test.skipIf(!LOWERS).each([
  ["./lib.js", {}],
  ["@/lib.js", { "src/lib.js": 'exports.from = "stale lib.js";\n' }],
])("a custom loader resolves %s to lib.ts", (specifier, output) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "commonjs" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "nodenext", paths: { "@/*": ["./src/*"] } },
    }),
    "loader.mjs": LOADER,
    "main.cjs": 'require("./src/app.ts");\n',
    "src/app.ts": `import { from } from ${JSON.stringify(specifier)};\nconsole.log(from);\n`,
    "src/lib.ts": 'export const from: string = "lib.ts";\n',
    ...output,
  });
  const r = spawnSync(process.execPath, ["--import", "./loader.mjs", "main.cjs"], {
    cwd: root,
    env: cleanEnv(),
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe("lib.ts");
});
