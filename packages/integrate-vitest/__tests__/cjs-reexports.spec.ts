import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

import { cleanEnv, MAJOR, POSIX, project, removeProjects } from "./helpers/watch.js";

/**
 * To link `import { value } from "./lib.cjs"`, Node.js reads the names `lib.cjs` exports. It
 * follows `module.exports = require("./impl.cjs")` only while `Module._extensions` has no
 * handler for `.cjs`, and `pirates` added one, so the import failed: "does not provide an export
 * named 'value'". `register.mjs` removes that handler, and the one for `.js` loads the file.
 */
afterAll(removeProjects);

const REGISTER = ["--import", "@oxc-node/core/register"];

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

describe("`.cjs` files without a handler of their own", () => {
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

  // Node.js looks for the entry point after a `--require`, with `Module._findPath` alone. Before
  // 26.2 this fails for each entry point: the hooks run on a thread of their own there.
  test.skipIf(MAJOR < 26)("can be the entry point without their extension", () => {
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

  // Tools read the keys to find out if they must register a loader: webpack-cli 6 stops with an
  // error for a `webpack.config.cts` when `.cts` is not there.
  test("has the TypeScript and JSX extensions, and no `.cjs`", () => {
    const root = project({
      ...FILES,
      "main.js": [
        'const before = Object.keys(require.extensions).join(" ");',
        'require("./dep");',
        "try {",
        '  require("./missing");',
        "} catch {}",
        'console.log(before === Object.keys(require.extensions).join(" "), before);',
        "",
      ].join("\n"),
    });
    expect(run(root, [...REGISTER, "./main.js"])).toBe(
      "true .js .json .node .jsx .ts .tsx .mjs .mts .cts .es6 .es\n",
    );
  });

  test("keeps the `.cjs` handler that an earlier preload added", () => {
    const args = ["--require", "./handler.cjs", ...REGISTER, "./main.js"];
    expect(run(project(FILES), args)).toBe("handled handled\n");
  });

  test("keeps the `.cjs` handler that a later file adds", () => {
    const root = project({ ...FILES, "main.js": `require("./handler.cjs");\n${FILES["main.js"]}` });
    expect(run(root, [...REGISTER, "./main.js"])).toBe("handled handled\n");
  });
});
