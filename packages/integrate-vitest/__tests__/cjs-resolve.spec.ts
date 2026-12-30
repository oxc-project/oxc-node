import { spawnSync } from "node:child_process";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { createResolve, findForRequire, resolveForRequire } from "@oxc-node/core";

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
// A binding older than `resolveForRequire` and `findForRequire`.
const OLDER_BINDING = LOADER.replace(
  ", binding);",
  ", { ...binding, findForRequire: undefined, resolveForRequire: undefined, wrapsNode: true });",
);

test.skipIf(!LOWERS).each([
  ["./lib.js", "", LOADER, {}],
  ["@/lib.js", "", LOADER, { "src/lib.js": 'exports.from = "stale lib.js";\n' }],
  ["./lib.js", " with `wrapsNode`", WRAPS_NODE, {}],
  ["./lib.js", " without `resolveForRequire`", OLDER_BINDING, {}],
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

describe("resolveForRequire", () => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module", imports: { "#a": "./a.ts" } }),
    "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }),
    "main.ts": "",
    "a.ts": "",
    "a b.ts": "",
    "removed.ts": "",
    "folder/index.ts": "",
    "src/b.ts": "",
    "node_modules/dual/package.json": JSON.stringify({
      exports: { ".": { import: "./index.mjs", require: "./index.cjs" }, "./*": "./*" },
    }),
    "node_modules/dual/index.mjs": "",
    "node_modules/dual/index.cjs": "",
  });
  const parent = join(root, "main.ts");

  test.each([
    ["./a.js", "a.ts"],
    ["./a", "a.ts"],
    ["./a.ts?query#hash", "a.ts"],
    ["./a b", "a b.ts"],
    ["./folder", "folder/index.ts"],
    ["@/b.js", "src/b.ts"],
    ["#a", "a.ts"],
    ["dual", "node_modules/dual/index.cjs"],
    ["dual/index.mjs", "node_modules/dual/index.mjs"],
    [join(root, "a.js"), "a.ts"],
    [pathToFileURL(join(root, "a.js")).href, "a.ts"],
    ["./missing", null],
    ["dual/missing", null],
    ["missing", null],
    ["fs", null],
    ["node:fs", null],
    ["data:text/javascript,", null],
    ["https://example.com/a.js", null],
  ])("finds the file of createResolve for %s", (specifier, file) => {
    const conditions = ["node", "require"];
    const context = { conditions, importAttributes: {}, parentURL: pathToFileURL(parent).href };
    let url: string | undefined;
    try {
      ({ url } = createResolve({ getCurrentDirectory: () => root }, specifier, context, (url) => ({
        url,
      })) as { url: string });
    } catch {
      // Neither finds a file.
    }
    const path = resolveForRequire(root, parent, specifier, conditions);
    expect(path).toBe(file && join(root, file));
    expect(path).toBe(url?.startsWith("file:") ? fileURLToPath(url) : null);
    expect(findForRequire(root, parent, specifier, conditions)).toBe(path);
  });

  test("only `findForRequire` sees that a file is gone", () => {
    const conditions = ["node", "require"];
    const file = join(root, "removed.ts");
    expect(findForRequire(root, parent, "./removed", conditions)).toBe(file);
    rmSync(file);
    expect(resolveForRequire(root, parent, "./removed", conditions)).toBe(file);
    expect(findForRequire(root, parent, "./removed", conditions)).toBeNull();
  });
});

describe("the request of a TypeScript file with `wrapsNode`", () => {
  const files = {
    "package.json": JSON.stringify({ private: true, type: "commonjs" }),
    "src/main.ts": "",
    "src/main.js": "",
    "src/lib.ts": "",
    "src/lib.js": "",
    "src/a#b.ts": "",
    "src/data.json": "",
    "lib.ts": "",
    "node_modules/pkg/main.ts": "",
    "node_modules/pkg/lib.ts": "",
    "node_modules/pkg/lib.js": "",
  };
  const PROBE = `import fs from "node:fs";
import { Module } from "node:module";
import { join, relative, sep } from "node:path";
import * as binding from "@oxc-node/core";
import { createResolveFilename } from "@oxc-node/core/cjs-resolve";

const [parent, request, change] = process.argv.slice(2);
const calls = [];
const record = (name) => (...args) => {
  calls.push(name);
  return binding[name](...args);
};
const resolve = createResolveFilename(
  function (...args) {
    calls.push("Node.js");
    return Reflect.apply(Module._resolveFilename, this, args);
  },
  {
    ...binding,
    findForRequire: record("findForRequire"),
    resolveForRequire: record("resolveForRequire"),
    wrapsNode: true,
  },
);
const filename = join(process.cwd(), parent);
const find = (options) => {
  calls.length = 0;
  const path = resolve(request, { filename, id: filename, paths: [] }, false, options);
  console.log(relative(process.cwd(), path).split(sep).join("/"), calls.join());
};
if (change === "remove") {
  find();
  fs.rmSync(join(process.cwd(), "src/lib.ts"));
}
if (change === "mock-fs") fs.createWriteStream = () => {};
find(change === "paths" ? { paths: [process.cwd()] } : undefined);
`;

  test.each([
    ["src/main.ts", "./lib", "", "src/lib.ts findForRequire"],
    ["src/main.ts", "./lib.js", "", "src/lib.ts findForRequire"],
    ["src/main.ts", "../lib.ts", "", "lib.ts findForRequire"],
    // A `#` starts a fragment for the resolver of ES modules.
    ["src/main.ts", "./a#b.ts", "", "src/a#b.ts Node.js"],
    // JavaScript and packages get what they name first.
    ["src/main.js", "./lib", "", "src/lib.js Node.js"],
    ["node_modules/pkg/main.ts", "./lib", "", "node_modules/pkg/lib.js Node.js"],
    ["src/main.ts", "./lib.ts", "paths", "lib.ts Node.js"],
    // `mock-fs` has files that the binding does not see.
    ["src/main.ts", "./data.json", "mock-fs", "src/data.json resolveForRequire"],
  ])("%s requires %s %s", (parent, request, change, expected) => {
    expect(probe(parent, request, change)).toBe(expected);
  });

  test("finds another file when the one that it found is gone", () => {
    expect(probe("src/main.ts", "./lib", "remove")).toBe(
      "src/lib.ts findForRequire\nsrc/lib.js findForRequire,resolveForRequire,Node.js,resolveForRequire",
    );
  });

  function probe(...args: string[]): string {
    const root = project({ ...files, "probe.mjs": PROBE });
    const r = spawnSync(process.execPath, ["probe.mjs", ...args], {
      cwd: root,
      env: cleanEnv(),
      encoding: "utf8",
    });
    expect(r.status, r.stderr).toBe(0);
    return r.stdout.trim().replaceAll("\r\n", "\n");
  }
});
