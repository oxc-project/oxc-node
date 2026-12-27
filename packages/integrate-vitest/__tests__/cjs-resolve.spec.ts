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
const WRAPS_NODE = LOADER.replace(", binding);", ", { ...binding, wrapsNode: true });");

test.skipIf(!LOWERS).each([
  ["./lib.js", "", LOADER, {}],
  ["@/lib.js", "", LOADER, { "src/lib.js": 'exports.from = "stale lib.js";\n' }],
  ["./lib.js", " with `wrapsNode`", WRAPS_NODE, {}],
  [
    "@/lib.js",
    " with `wrapsNode`",
    WRAPS_NODE,
    { "src/lib.js": 'exports.from = "stale lib.js";\n' },
  ],
])("a custom loader resolves %s to lib.ts%s", (specifier, _, loader, output) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "commonjs" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "nodenext", paths: { "@/*": ["./src/*"] } },
    }),
    "loader.mjs": loader,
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

// The other preload can have patched `Module._resolveFilename`, so Node.js looks first then.
test.each([
  ["", []],
  [" after another preload", ["--import", "./other.mjs"]],
])("require() of a missing output file follows `moduleSuffixes`%s", (_, preload) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "commonjs" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "commonjs", moduleSuffixes: [".ios", ""] },
    }),
    "other.mjs": "",
    "main.cts": 'console.log(require("./lib.js").from);\n',
    "lib.ts": 'exports.from = "lib.ts" as string;\n',
    "lib.ios.ts": 'exports.from = "lib.ios.ts" as string;\n',
  });
  const r = spawnSync(
    process.execPath,
    [...preload, "--import", "@oxc-node/core/register", "main.cts"],
    { cwd: root, env: cleanEnv(), encoding: "utf8" },
  );
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout.trim()).toBe("lib.ios.ts");
});

// `"*"` matches the path that `"@/*"` maps to as well, and TypeScript does not map it again.
test.each([
  ["", []],
  [" after another preload", ["--import", "./other.mjs"]],
])("require() maps a request through one tsconfig alias only%s", (_, preload) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "commonjs" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "commonjs",
        moduleSuffixes: [".ios", ""],
        paths: {
          "@/*": ["./src/*"],
          "~/*": ["./none/*", "./src/*"],
          "*": ["./src/shim.ts"],
        },
      },
    }),
    "other.mjs": "",
    "main.cts": `
      const from = (request: string) => require(request).from;
      console.log(JSON.stringify({
        missing: from("@/missing.js"),
        stale: from("@/stale.js"),
        bare: from("@/missing"),
        folder: from("@/folder"),
        output: from("@/output.js"),
        suffixed: from("@/suffixed.js"),
        second: from("~/missing.js"),
        other: from("other"),
        absolute: from(__dirname + "/src/missing.js"),
      }));
    `,
    "src/missing.ts": 'exports.from = "missing.ts" as string;\n',
    "src/stale.ts": 'exports.from = "stale.ts" as string;\n',
    "src/stale.js": 'exports.from = "stale.js";\n',
    "src/folder/index.ts": 'exports.from = "folder/index.ts" as string;\n',
    "src/output.js": 'exports.from = "output.js";\n',
    "src/suffixed.ts": 'exports.from = "suffixed.ts" as string;\n',
    "src/suffixed.ios.ts": 'exports.from = "suffixed.ios.ts" as string;\n',
    "src/shim.ts": 'exports.from = "shim.ts" as string;\n',
  });
  const r = spawnSync(
    process.execPath,
    [...preload, "--import", "@oxc-node/core/register", "main.cts"],
    { cwd: root, env: cleanEnv(), encoding: "utf8" },
  );
  expect(r.status, r.stderr).toBe(0);
  expect(JSON.parse(r.stdout)).toEqual({
    missing: "missing.ts",
    stale: "stale.ts",
    bare: "missing.ts",
    folder: "folder/index.ts",
    output: "output.js",
    suffixed: "suffixed.ios.ts",
    second: "missing.ts",
    other: "shim.ts",
    absolute: "missing.ts",
  });
});

test.each([
  ["", {}, []],
  [" after another preload", {}, ["--import", "./other.mjs"]],
  [" beside a catch-all alias", { "*": ["./src/shim.ts"] }, []],
  [
    " beside a catch-all alias after another preload",
    { "*": ["./src/shim.ts"] },
    ["--import", "./other.mjs"],
  ],
])(
  "an alias to the directory of the importer finds a file of that name first%s",
  (_, paths, preload) => {
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { module: "commonjs", paths: { "@/*": ["./src/*"], ...paths } },
      }),
      "other.mjs": "",
      "src/foo/main.cts": 'console.log(require("@/foo").from, require("@/foo/").from);\n',
      "src/foo.ts": 'exports.from = "foo.ts" as string;\n',
      "src/foo/index.ts": 'exports.from = "foo/index.ts" as string;\n',
      "src/shim.ts": 'exports.from = "shim.ts" as string;\n',
    });
    const r = spawnSync(
      process.execPath,
      [...preload, "--import", "@oxc-node/core/register", "src/foo/main.cts"],
      { cwd: root, env: cleanEnv(), encoding: "utf8" },
    );
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout.trim()).toBe("foo.ts foo/index.ts");
  },
);
