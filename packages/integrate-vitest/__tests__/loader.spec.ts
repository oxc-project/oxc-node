import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, test } from "vitest";

import { cleanEnv, project, removeProjects } from "./helpers/watch.js";

/**
 * A loader of another package, built on `loader.mjs`, as Vite+ has one. Its binding lacks
 * `createLastResolve()`, its helpers have another name, and it uses `module.registerHooks()` on
 * older releases than `@oxc-node/core/register` does. There, the CommonJS loader has to run the
 * files that oxc-node compiles to CommonJS.
 */
afterAll(removeProjects);

const [MAJOR, MINOR, PATCH] = process.versions.node.split(".", 3).map(Number);
const RUNS_IN_THREAD =
  MAJOR === 22
    ? MINOR > 22 || (MINOR === 22 && PATCH >= 3)
    : MAJOR === 24
      ? MINOR > 11 || (MINOR === 11 && PATCH >= 1)
      : MAJOR >= 26;

const CORE = new URL("../../core/", import.meta.url).href;

const LOADER = {
  "loader/options.mjs": `import { createRequire } from "node:module";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(${JSON.stringify(`${CORE}register.mjs`)});
const { createLastResolve, ...binding } = require("./index.js");
const HELPERS = "@custom/loader/helpers/";
const helper = (name) => "@oxc-node/core/helpers/" + name.slice(HELPERS.length);

export const options = {
  addHook: require("pirates").addHook,
  binding,
  helpers: {
    moduleName: "@custom/loader",
    resolveImport: (specifier, context, nextResolve) =>
      specifier.startsWith(HELPERS)
        ? nextResolve(helper(specifier), { ...context, parentURL: import.meta.url })
        : undefined,
    createRequireResolver: (resolveFilename) => (request, parent, isMain) =>
      request.startsWith(HELPERS)
        ? resolveFilename(helper(request), parent, isMain, {
            paths: [dirname(fileURLToPath(import.meta.url))],
          })
        : undefined,
  },
  hookModule: { specifier: new URL("./hooks.mjs", import.meta.url).href },
};
`,
  "loader/hooks.mjs": `import { createThreadHooks } from ${JSON.stringify(`${CORE}loader.mjs`)};
import { options } from "./options.mjs";

export const { initialize, load, resolve } = createThreadHooks(options);
`,
  "loader/register.mjs": `import { installRequire, registerInThread } from ${JSON.stringify(`${CORE}loader.mjs`)};
import { options } from "./options.mjs";

installRequire(options);
registerInThread(options);
`,
};

function run(files: Record<string, string>, args: string[]): string {
  const result = spawnSync(process.execPath, ["--no-warnings", ...args], {
    cwd: project({ ...LOADER, ...files }),
    env: cleanEnv(),
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout;
}

const DECORATED = (name: string) =>
  "const tag = (target: any) => { target.tagged = true; };\n" +
  `@tag\nexport class ${name} { static tagged: boolean; }\n`;

describe.runIf(RUNS_IN_THREAD)("a loader with its own binding and helpers", () => {
  const FILES = {
    "package.json": JSON.stringify({ private: true, type: "commonjs" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "commonjs", experimentalDecorators: true },
    }),
    "lib.ts":
      'import { name } from "./esm.mjs";\nimport { kind } from "./types.js";\n' +
      `${DECORATED("Lib")}export const lib = [name, kind, Lib.tagged].join();\n`,
    "types.ts": 'const kind: string = "types.ts";\nexports.kind = kind;\n',
    "esm.mjs": 'import { sep } from "node:path";\nexport const name = sep && "esm.mjs";\n',
  };

  test("runs a compiled file that an ES module imports", () => {
    const main =
      'import { lib } from "./lib.ts";\n' +
      `${DECORATED("Main")}console.log(lib, Main.tagged, import.meta.filename.slice(-8));\n`;
    expect(
      run({ ...FILES, "main.mts": main }, ["--import", "./loader/register.mjs", "./main.mts"]),
    ).toBe("esm.mjs,types.ts,true true main.mts\n");
  });

  test("moves its hooks when the program calls `module.register()`", () => {
    const main =
      'import Module from "node:module";\n' +
      // A program can keep `register`: the second call must also go to the function that hides the
      // format of a compiled file.
      "const { register, registerHooks } = Module;\n" +
      "const formats = new Set();\n" +
      "registerHooks({\n" +
      "  load(url, context, nextLoad) {\n" +
      "    const result = nextLoad(url, context);\n" +
      '    if (url.endsWith("/lib.ts")) formats.add(result.format);\n' +
      "    return result;\n" +
      "  },\n" +
      "});\n" +
      'register("./hooks.ts", import.meta.url);\n' +
      'register("./formats.ts", import.meta.url);\n' +
      'const { lib } = await import("client");\n' +
      "console.log(lib, [...formats].join());\n";
    const hooks =
      "export const resolve = (specifier: string, context: object, nextResolve: Function) =>\n" +
      '  nextResolve(specifier === "client" ? "./lib.ts" : specifier, context);\n';
    const formats =
      "export async function load(url: string, context: object, nextLoad: Function) {\n" +
      "  const result = await nextLoad(url, context);\n" +
      '  if (!["commonjs", "module"].includes(result.format)) throw new Error(result.format);\n' +
      "  return result;\n" +
      "}\n";
    expect(
      run(
        {
          ...FILES,
          "node_modules/client/package.json": JSON.stringify({ exports: "./index.js" }),
          "node_modules/client/index.js": 'exports.lib = "client";\n',
          "main.mts": main,
          "hooks.ts": hooks,
          "formats.ts": formats,
        },
        ["--import", "./loader/register.mjs", "./main.mts"],
      ),
    ).toBe("esm.mjs,types.ts,true commonjs\n");
  });
});

test("an import of `loader.mjs` changes nothing", () => {
  const check = `import { createRequire, Module } from "node:module";
const { cache } = createRequire(import.meta.url);
const state = () => [
  Module._resolveFilename, Module.register, Module.registerHooks, Module.prototype.load,
  ...Object.entries(Object.getOwnPropertyDescriptors(Module._extensions)).flatMap(([key, { value }]) => [key, value]),
  ...Reflect.ownKeys(globalThis), ...process.eventNames(), ...Object.keys(cache),
];
const before = state();
await import(${JSON.stringify(`${CORE}loader.mjs`)});
const after = state();
console.log(before.length === after.length && before.every((value, index) => value === after[index]));
`;
  expect(run({ "check.mjs": check }, ["./check.mjs"])).toBe("true\n");
});
