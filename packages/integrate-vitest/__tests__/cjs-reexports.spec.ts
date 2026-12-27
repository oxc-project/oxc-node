import { spawnSync } from "node:child_process";
import { cpSync, readdirSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import {
  cleanEnv,
  POSIX,
  project,
  removeProjects,
  REQUIRES_ON_HOOK_THREAD,
} from "./helpers/watch.js";

/**
 * To link `import { value } from "./lib.cjs"`, Node.js reads the names `lib.cjs` exports. It
 * follows `module.exports = require("./impl.cjs")` only while it finds no handler for `.cjs` in
 * `Module._extensions`, and `pirates` added one, so the import failed: "does not provide an
 * export named 'value'". `register.mjs` hides that handler from Node.js, and the one for `.js`
 * loads the file.
 */
afterAll(removeProjects);

const REGISTER = ["--import", "@oxc-node/core/register"];
const CORE = dirname(fileURLToPath(new URL("../../core/register.mjs", import.meta.url)));

function run(root: string, args: string[]): string {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: cleanEnv(),
    timeout: 30_000,
  });
  expect(result.error, result.error?.message).toBeFalsy();
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return result.stdout;
}

describe("an ES module imports a name that a CommonJS module re-exports from a `.cjs` file", () => {
  const FILES = {
    "package.json": "{}",
    "lib.cjs": 'module.exports = require("./impl.cjs");\n',
    "impl.cjs": 'exports.value = "impl";\n',
    "node_modules/dep/package.json": JSON.stringify({ name: "dep", main: "./index.cjs" }),
    "node_modules/dep/index.cjs": 'module.exports = require("./lib/impl.cjs");\n',
    "node_modules/dep/lib/impl.cjs": 'exports.packaged = "dep";\n',
    "main.mjs":
      'import { packaged } from "dep";\nimport { value } from "./lib.cjs";\n' +
      "console.log(value, packaged);\n",
    "main.ts":
      'import { packaged } from "dep";\nimport { value } from "./lib.cjs";\n' +
      "const values: string[] = [value, packaged];\nconsole.log(...values);\n",
  };

  test.each(["./main.mjs", "./main.ts"])("%s, from the project and from a package", (entry) => {
    expect(run(project(FILES), [...REGISTER, entry])).toBe("impl dep\n");
  });

  test("through more than one file, without the extension", () => {
    const root = project({
      ...FILES,
      "lib.cjs": 'module.exports = { ...require("./outer") };\n',
      "outer.cjs": 'module.exports = require("./impl");\n',
    });
    expect(run(root, [...REGISTER, "./main.mjs"])).toBe("impl dep\n");
  });

  test("through `export *` in a TypeScript file compiled to CommonJS", () => {
    const root = project({
      "package.json": JSON.stringify({ type: "commonjs" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext" } }),
      "barrel.ts": 'export * from "./common.cjs";\nexport * from "./script.js";\n',
      "common.cjs": 'exports.common = "common.cjs";\n',
      "script.js": 'exports.script = "script.js";\n',
      "main.mts": 'import { common, script } from "./barrel.ts";\nconsole.log(common, script);\n',
    });
    expect(run(root, [...REGISTER, "./main.mts"])).toBe("common.cjs script.js\n");
  });
});

describe("`.cjs` files that the `.js` handler loads", () => {
  // Node.js cannot parse a decorator.
  const DECORATED =
    "const tag = (value, context) => class extends value { static tag = context.name; };\n" +
    "@tag\nclass Service {}\nexports.tag = Service.tag;\n";

  test("are transformed", () => {
    const root = project({
      "package.json": "{}",
      "lib.cjs": 'module.exports = require("./service.cjs");\n',
      "service.cjs": DECORATED,
      "required.cjs": DECORATED.replaceAll("Service", "Required"),
      "main.mjs":
        'import { createRequire } from "node:module";\nimport { tag } from "./lib.cjs";\n' +
        'console.log(tag, createRequire(import.meta.url)("./required.cjs").tag);\n',
    });
    expect(run(root, [...REGISTER, "./main.mjs"])).toBe("Service Required\n");
  });

  test("are found without their extension, in the order as before", () => {
    const root = project({
      "package.json": "{}",
      "only.cjs": 'module.exports = "only.cjs";\n',
      "dir/index.cjs": 'module.exports = "dir/index.cjs";\n',
      "before-cts.cjs": "",
      "before-cts.cts": "",
      "after-mts.cjs": "",
      "after-mts.mts": "",
      "main.cjs":
        'const { basename } = require("node:path");\n' +
        'console.log(require("./only"), require("./dir"));\n' +
        'console.log(...["./before-cts", "./after-mts"].map((n) => basename(require.resolve(n))));\n',
    });
    expect(run(root, [...REGISTER, "./main.cjs"])).toBe(
      "only.cjs dir/index.cjs\nbefore-cts.cjs after-mts.mts\n",
    );
  });

  // Node.js looks for the entry point after a `--require`, with `Module._findPath` alone. Older
  // releases cannot `require()` the loader on the thread of the hooks.
  test.skipIf(!REQUIRES_ON_HOOK_THREAD)("can be the entry point without their extension", () => {
    const root = project({ "package.json": "{}", "main.cjs": 'console.log("main.cjs");\n' });
    expect(run(root, ["--require", "@oxc-node/core/register", "./main"])).toBe("main.cjs\n");
  });

  // Windows lets only elevated processes create file symlinks. The ES module resolver, which
  // is asked first, cannot read a `#` in a name.
  test.skipIf(!POSIX)("have the source beside a symlink found", () => {
    const root = project({
      "package.json": "{}",
      "build/real.js": 'module.exports = "build/real.js";\n',
      "dep#x.cts": 'module.exports = "dep#x.cts" as string;\n',
      "dir#x/index.cts": 'module.exports = "dir#x/index.cts" as string;\n',
      "main.cts": 'console.log(require("./dep#x"), require("./dir#x"));\n',
    });
    symlinkSync(join("build", "real.js"), join(root, "dep#x.cjs"));
    symlinkSync(join("..", "build", "real.js"), join(root, "dir#x", "index.cjs"));
    expect(run(root, [...REGISTER, "./main.cts"])).toBe("dep#x.cts dir#x/index.cts\n");
  });
});

describe("`Module._extensions`", () => {
  // Only for `dep.cjs`: the WASI binding is a `.cjs` file, which this handler loads too.
  const HANDLER = [
    'const { _extensions } = require("node:module");',
    'const js = _extensions[".js"];',
    '_extensions[".cjs"] = (module, filename) => {',
    '  if (filename.endsWith("dep.cjs")) module.exports = "handled";',
    "  else js(module, filename);",
    "};",
    "",
  ].join("\n");
  const FILES = {
    "package.json": "{}",
    "handler.cjs": HANDLER,
    "dep.cjs": 'module.exports = "dep";\n',
    "main.js": 'console.log(require("./dep.cjs"), require("./dep"));\n',
  };

  // Tools read the keys: tsconfig-paths and require-dir to find files, webpack-cli 6 to find out
  // if it must register a loader.
  test("has a function for each extension, in the order as before", () => {
    const root = project({
      ...FILES,
      "main.js":
        "const { extensions } = require;\n" +
        'console.log(Object.keys(extensions).join(" "));\n' +
        'console.log(Object.values(extensions).every((handler) => typeof handler === "function"));\n',
    });
    expect(run(root, [...REGISTER, "./main.js"])).toBe(
      ".js .json .node .jsx .ts .tsx .mjs .mts .cjs .cts .es6 .es\ntrue\n",
    );
  });

  // As proxyquire does.
  test("lets a tool wrap each handler and put it back", () => {
    const root = project({
      ...FILES,
      "impl.cjs": 'exports.value = "impl";\n',
      "lib.cjs": 'module.exports = require("./impl.cjs");\n',
      "named.mjs": 'export { value } from "./lib.cjs";\n',
      "main.cjs": [
        "const { extensions } = require;",
        "const originals = { ...extensions };",
        "const loaded = [];",
        "for (const [extension, original] of Object.entries(originals)) {",
        "  extensions[extension] = (module, filename) => {",
        "    loaded.push(extension);",
        "    original(module, filename);",
        "  };",
        "}",
        'console.log(require("./dep.cjs"), ...loaded);',
        "Object.assign(extensions, originals);",
        'import("./named.mjs").then(({ value }) => console.log(value));',
        "",
      ].join("\n"),
    });
    expect(run(root, [...REGISTER, "./main.cjs"])).toBe("dep .cjs\nimpl\n");
  });

  test("keeps the `.cjs` handler that an earlier preload added", () => {
    const args = ["--require", "./handler.cjs", ...REGISTER, "./main.js"];
    expect(run(project(FILES), args)).toBe("handled handled\n");
  });

  test("keeps the `.cjs` handler that a later file adds", () => {
    const root = project({ ...FILES, "main.js": `require("./handler.cjs");\n${FILES["main.js"]}` });
    expect(run(root, [...REGISTER, "./main.js"])).toBe("handled handled\n");
  });

  // `NODE_OPTIONS` can preload one copy and a global `oxnode` another. A copy of the folder has
  // no WASI binding: that needs packages of the workspace.
  test.skipIf(!readdirSync(CORE).some((name) => name.endsWith(".node")))(
    "keeps the order and the re-exported names with two copies of the loader",
    () => {
      const root = project({
        "package.json": "{}",
        "util.cjs": 'exports.value = "util.cjs";\n',
        "util.cts": 'exports.value = "util.cts";\n',
        "lib.cjs": 'module.exports = require("./util");\n',
        "main.mjs": 'import { value } from "./lib.cjs";\nconsole.log(value);\n',
      });
      const copy = join(root, "copy");
      cpSync(CORE, copy, { recursive: true, dereference: true });
      const second = pathToFileURL(join(copy, "register.mjs")).href;
      expect(run(root, [...REGISTER, "--import", second, "./main.mjs"])).toBe("util.cjs\n");
    },
  );
});
