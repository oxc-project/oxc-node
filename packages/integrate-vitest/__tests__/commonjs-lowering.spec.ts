import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { LOADS_ROUTES_ON_HOOK_THREAD, SYNC_HOOKS } from "./helpers/watch.js";

/**
 * In a `"type": "commonjs"` package whose tsconfig `module` emits CommonJS, a file with
 * ES module syntax is compiled to CommonJS, as `tsc` compiles it (#905). Its imports
 * become `require()` calls, which Node.js' CommonJS resolution and the
 * `Module._resolveFilename` patch in `register.mjs` resolve, instead of oxc-node's
 * own resolver that resolved them while the file ran as an ES module. Compiling it
 * must not change which file an import finds, or what a namespace import holds.
 */
const CORE = dirname(fileURLToPath(new URL("../../core/register.mjs", import.meta.url)));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

const COMMONJS = JSON.stringify({ name: "fx", private: true, type: "commonjs" });
const NODENEXT = { module: "nodenext" };
const [MAJOR, MINOR, PATCH] = process.versions.node.split(".", 3).map(Number);
// oxc-node compiles to CommonJS only where Node.js can `require()` an ES module from a
// file its module loader ran: 22.22.3, 24.8 and later. Elsewhere files stay ES modules.
const LOWERS =
  MAJOR === 22
    ? MINOR > 22 || (MINOR === 22 && PATCH >= 3)
    : MAJOR === 24
      ? MINOR >= 8
      : MAJOR >= 25;

// The releases where the CommonJS loader runs a compiled file that an ES module imports: see
// `compiled-file.mjs`. The hooks of `module.register()` do not get what the file requires there.
const RUN_BY_LOADER =
  LOWERS &&
  (MAJOR < 24 || (MAJOR === 24 && MINOR < 18) || MAJOR === 25 || (MAJOR === 26 && MINOR < 2));

function fixture(
  files: Record<string, string>,
  compilerOptions: Record<string, unknown> = NODENEXT,
): string {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-commonjs-lowering-"));
  roots.push(root);
  writeFileSync(join(root, "package.json"), COMMONJS);
  writeFileSync(join(root, "tsconfig.json"), JSON.stringify({ compilerOptions }));
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  mkdirSync(join(root, "node_modules", "@oxc-node"), { recursive: true });
  symlinkSync(
    CORE,
    join(root, "node_modules", "@oxc-node", "core"),
    // `junction` is the only link type Windows allows without elevated privileges.
    process.platform === "win32" ? "junction" : "dir",
  );
  return root;
}

function run(
  root: string,
  entry: string,
  nodeArgs: string[] = [],
  env: Record<string, string> = {},
  register = "@oxc-node/core/register",
): string {
  const result = spawnSync(process.execPath, [...nodeArgs, "--import", register, entry], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      OXC_ASYNC_HOOKS: undefined,
      OXC_LOG: undefined,
      OXC_TRANSFORM_ALL: undefined,
      TS_NODE_PROJECT: undefined,
      OXC_TSCONFIG_PATH: undefined,
      ...env,
    },
    timeout: 30_000,
  });
  const output = `${result.stdout}${result.stderr}`;
  expect(result.error, result.error?.message).toBeFalsy();
  expect(result.status, output).toBe(0);
  return output;
}

describe.skipIf(LOWERS)("a Node.js that cannot require() an ES module it loaded", () => {
  test("keeps ES modules, as before", () => {
    const root = fixture({
      "meta.ts": "export const url = import.meta.url.slice(-7);\n",
      "main.ts":
        'import { url } from "./meta";\n' +
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs", url);\n',
    });
    expect(run(root, "./main.ts")).toContain("format: module meta.ts\n");
  });
});

describe.skipIf(!LOWERS)("a file compiled to CommonJS that imports an ES module", () => {
  // The WASI binding (`NAPI_RS_FORCE_WASI`, the `test-wasi` CI job) loads through
  // `require()` of an ES module itself, so without it nothing loads.
  test.skipIf(process.env.NAPI_RS_FORCE_WASI === "true")(
    "stays an ES module where `require()` of an ES module is off",
    () => {
      const root = fixture({
        "lib.mts": 'export const m = "lib.mts";\n',
        "main.ts":
          'import { m } from "./lib.mjs";\n' +
          'console.log("format:", typeof require === "undefined" ? "module" : "commonjs", m);\n',
      });
      expect(run(root, "./main.ts", ["--no-experimental-require-module"])).toContain(
        "format: module lib.mts\n",
      );
    },
  );

  // As above. A Worker with the feature on loads the addon too, after which the main
  // thread, with it off, still keeps its files ES modules.
  test.skipIf(process.env.NAPI_RS_FORCE_WASI === "true")(
    "keeps that choice per thread, apart from a Worker's",
    () => {
      const root = fixture({
        "lib.mts": 'export const m = "lib.mts";\n',
        "main.ts":
          'import { m } from "./lib.mjs";\n' +
          'console.log("format:", typeof require === "undefined" ? "module" : "commonjs", m);\n',
        "run.mjs":
          'import { Worker } from "node:worker_threads";\n' +
          'const worker = new Worker("process.exit(0)", {\n' +
          "  eval: true,\n" +
          '  execArgv: ["--experimental-require-module", "--import", "@oxc-node/core/register"],\n' +
          "});\n" +
          'await new Promise((resolve) => worker.on("exit", resolve));\n' +
          'await import("./main.ts");\n',
      });
      expect(run(root, "./run.mjs", ["--no-experimental-require-module"])).toContain(
        "format: module lib.mts\n",
      );
    },
  );

  test("tells its namespace from a CommonJS module tagged as one", () => {
    // A real namespace is taken as is; a CommonJS function whose `Symbol.toStringTag` is
    // `"Module"` is still the default export, as under `tsc` with `esModuleInterop`.
    const root = fixture(
      {
        "lib.mts": 'export default "lib.mts default";\n',
        "tagged.cjs":
          'function f() {\n  return "called";\n}\nf[Symbol.toStringTag] = "Module";\nmodule.exports = f;\n',
        "tagged.d.cts": "declare const f: () => string;\nexport = f;\n",
        "main.ts":
          'import lib from "./lib.mjs";\nimport f from "./tagged.cjs";\n' +
          'console.log("result:", lib, f());\n',
      },
      { ...NODENEXT, esModuleInterop: true },
    );
    expect(run(root, "./main.ts")).toContain("result: lib.mts default called\n");
  });

  test("loads it", () => {
    const root = fixture({
      "meta.ts": "export const url = import.meta.url.slice(-7);\n",
      "main.ts":
        'import { url } from "./meta";\n' +
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs", url);\n',
    });
    expect(run(root, "./main.ts")).toContain("format: commonjs meta.ts\n");
  });

  // Node.js 22.22.3 and later, and 24.8 to 24.11, give source from a load hook a
  // `require()` that cannot link an ES module with imports.
  const ESM_WITH_IMPORTS = {
    "lib.mjs": 'import { dep } from "./dep.mjs";\nexport const lib = `lib ${dep}`;\n',
    "dep.mjs": 'export const dep = "dep";\n',
    "node_modules/esm-pkg/package.json": JSON.stringify({
      name: "esm-pkg",
      type: "module",
      exports: "./index.js",
    }),
    "node_modules/esm-pkg/index.js":
      'import { name } from "./lib/name.js";\nexport { name };\nexport default "default";\n',
    "node_modules/esm-pkg/lib/name.js": 'export const name = "esm-pkg";\n',
  };
  // For a test that compares all of the output: the WASI binding prints a warning.
  const NO_WARNINGS = ["--no-warnings"];

  test("loads one that has imports of its own", () => {
    const root = fixture({
      ...ESM_WITH_IMPORTS,
      "helper.ts":
        'import fallback, { name } from "esm-pkg";\n' +
        "export const helper = `${name} ${fallback}`;\n",
      "main.ts":
        'import { lib } from "./lib.mjs";\n' +
        'import { helper } from "./helper";\n' +
        'console.log("loaded:", lib, helper, require.main === module);\n',
    });
    expect(run(root, "./main.ts")).toContain("loaded: lib dep esm-pkg default true\n");
  });

  test("keeps its named exports for an ES module that imports it", () => {
    const root = fixture({
      ...ESM_WITH_IMPORTS,
      "compiled.ts":
        'import { lib } from "./lib.mjs";\n' +
        "export const value: string = lib;\n" +
        "export function twice(): string {\n  return value + value;\n}\n",
      "main.mts":
        'import { twice, value } from "./compiled.ts";\n' +
        'console.log("loaded:", value, twice());\n',
    });
    expect(run(root, "./main.mts")).toContain("loaded: lib dep lib deplib dep\n");
  });

  test.each(["./a.ts", "./main.mts"])("runs once in an import cycle from %s", (entry) => {
    const root = fixture({
      ...ESM_WITH_IMPORTS,
      "a.ts":
        'import { b } from "./b";\n' +
        'import { lib } from "./lib.mjs";\n' +
        'console.log("run a");\n' +
        "export function a(): string {\n  return lib;\n}\n" +
        "export const start = (): string => b();\n" +
        "setImmediate(() => console.log(`started: ${start()}`));\n",
      "b.ts":
        'import { a } from "./a";\n' +
        'import { name } from "esm-pkg";\n' +
        'console.log("run b");\n' +
        "export function b(): string {\n  return `${name} ${a()}`;\n}\n",
      "main.mts": 'import "./a.ts";\nimport "./b.ts";\n',
    });
    expect(run(root, entry, NO_WARNINGS)).toBe("run b\nrun a\nstarted: esm-pkg lib dep\n");
  });

  test("keeps its source positions for an ES module that imports it", () => {
    const root = fixture({
      ...ESM_WITH_IMPORTS,
      "compiled.ts":
        'import { lib } from "./lib.mjs";\n' +
        "type Options = { name: string };\n" +
        "export function where(o: Options, p: Record<string, number> = {}): string {\n" +
        "  const name: string = o.name; return `${lib} ${name} ${new Error(String(p)).stack}`;\n" +
        "}\n",
      "main.mts": 'import { where } from "./compiled.ts";\nconsole.log(where({ name: "at" }));\n',
    });
    const output = run(root, "./main.mts");
    expect(output).toContain("lib dep at Error");
    expect(output).toContain("compiled.ts:4:57)");
  });

  test("keeps the source position of an error that ends the program", () => {
    const root = fixture({
      "main.ts":
        "export function launch(config: string): void { throw new Error(config) }\nlaunch('failure');\n",
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register", "./main.ts"];
    const env = { ...process.env, NODE_OPTIONS: undefined };
    const { stderr } = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env });
    expect(stderr).toContain("main.ts:1:54)");
    expect(stderr).toContain("export function launch(config: string): void {");
  });

  describe("that a route which stays an ES module imports too", () => {
    const load = (loaders: string) =>
      `const routes = import.meta.glob("./routes/*.ts");\n${loaders}console.log("loaded");\n`;
    const files = {
      "parallel.mts": load("await Promise.all(Object.values(routes).map((load) => load()));\n"),
      "sequential.mts": load("for (const load of Object.values(routes)) {\n  await load();\n}\n"),
      "routes/a.ts":
        'import { connect } from "../lib.mjs";\n' +
        "export const route = new URL(connect(), import.meta.url).href;\n",
      "routes/b.ts": 'import { connect } from "../lib.mjs";\nexport const route = connect();\n',
      "lib.mjs": 'import { name } from "./sub.mjs";\nexport const connect = () => name;\n',
      "sub.mjs": 'export const name = "local";\n',
    };
    const GLOB = { OXC_IMPORT_GLOB: "1" };

    test("loads the routes one after the other", () => {
      expect(run(fixture(files), "./sequential.mts", [], GLOB)).toContain("loaded\n");
    });

    test.skipIf(!LOADS_ROUTES_ON_HOOK_THREAD)(
      "loads the routes in parallel with `OXC_ASYNC_HOOKS`",
      () => {
        const env = { ...GLOB, OXC_ASYNC_HOOKS: "1" };
        expect(run(fixture(files), "./parallel.mts", [], env)).toContain("loaded\n");
      },
    );

    // Node.js 26.14 can `require()` most ES modules that an `import()` still loads.
    test.skipIf(!SYNC_HOOKS)("loads the routes in parallel where Node.js can", () => {
      const root = fixture({
        ...files,
        "plain.mjs":
          'await Promise.all([import("./plain/a.mjs"), import("./plain/b.cjs")]);\n' +
          'console.log("loaded");\n',
        "plain/a.mjs": 'import { connect } from "../lib.mjs";\nexport const route = connect();\n',
        "plain/b.cjs": 'exports.route = require("../lib.mjs").connect();\n',
      });
      const result = (...args: string[]) => {
        const env = {
          ...process.env,
          ...GLOB,
          NODE_OPTIONS: undefined,
          OXC_ASYNC_HOOKS: undefined,
        };
        const child = spawnSync(process.execPath, args, { cwd: root, encoding: "utf8", env });
        return /^loaded$|ERR_\w+/m.exec(child.stdout + child.stderr)?.[0];
      };
      const plain = result("./plain.mjs");
      expect(["loaded", "ERR_REQUIRE_ESM_RACE_CONDITION", "ERR_INTERNAL_ASSERTION"]).toContain(
        plain,
      );
      expect(result("--import", "@oxc-node/core/register", "./parallel.mts")).toBe(plain);
    });
  });

  // Node.js gives what the load hooks returned to the `require()` of the first file.
  test.each<[string, string]>([
    ["", ""],
    [
      " with a hook of `module.register()` that appends code",
      'import { register } from "node:module";\nregister("./append.mjs", import.meta.url);\n',
    ],
    [
      " with a hook of `module.registerHooks()` that appends code",
      'import { registerHooks } from "node:module";\nimport { append } from "./append.mjs";\n' +
        "registerHooks({ load: (url, context, nextLoad) => append(url, nextLoad(url, context)) });\n",
    ],
  ])("keeps the source position in a file that a compiled file requires first%s", (_, hooks) => {
    const root = fixture({
      "append.mjs":
        'export const append = (url, result) =>\n  url.endsWith("/second.ts") && result.source\n' +
        "    ? { ...result, source: `${Buffer.from(result.source)}\\n;globalThis.loaded = 1;\\n` }\n    : result;\n" +
        "export const load = async (url, context, nextLoad) => append(url, await nextLoad(url, context));\n",
      "hooks.mjs": `import "@oxc-node/core/register";\n${hooks}`,
      "main.mts":
        'import "./first.ts";\nimport { stack } from "./second.ts";\nconsole.log(stack);\n',
      "first.ts": 'import { stack } from "./second";\nexport const first = stack;\n',
      "second.ts":
        'import { sep } from "node:path";\nexport let stack: string | undefined;\n' +
        "if (sep) {\n    stack = new Error(sep as string).stack;\n}\n",
    });
    expect(run(root, "./main.mts", [], {}, "./hooks.mjs")).toContain("second.ts:4:13)");
  });

  test.each<[string, string]>([
    [
      "module.register()",
      'import { register } from "node:module";\nregister("./rebuild.mjs", import.meta.url);\n',
    ],
    [
      "module.registerHooks()",
      'import { registerHooks } from "node:module";\nimport { rebuild } from "./rebuild.mjs";\n' +
        "registerHooks({ load: (url, context, nextLoad) => rebuild(nextLoad(url, context)) });\n",
    ],
  ])("requires a TypeScript file after a hook of `%s` rebuilt its result", (_, hooks) => {
    const root = fixture({
      "rebuild.mjs":
        "export const rebuild = ({ format, source }) => ({ format, source, shortCircuit: true });\n" +
        "export const load = async (url, context, nextLoad) => rebuild(await nextLoad(url, context));\n",
      "hooks.mjs": `import "@oxc-node/core/register";\n${hooks}`,
      "main.mts": 'import { value } from "./lib.ts";\nconsole.log(value);\n',
      "lib.ts": 'const dep = require("./dep.ts");\nexport const value: number = dep.value;\n',
      "dep.ts": "const value: number = 7;\nmodule.exports = { value };\n",
    });
    expect(run(root, "./main.mts", [], {}, "./hooks.mjs")).toContain("7\n");
  });

  test("runs again after it failed, as Node.js runs a CommonJS module", () => {
    const root = fixture({
      ...ESM_WITH_IMPORTS,
      "compiled.ts":
        'import { lib } from "./lib.mjs";\n' +
        "export const before = lib;\n" +
        'if (!process.env.READY) throw new Error("not ready");\n' +
        "export const after = lib;\n",
      "main.cts":
        'import("./compiled.ts").catch((error: Error) => {\n' +
        '  console.log("failed:", error.message);\n' +
        '  process.env.READY = "1";\n' +
        '  console.log("after:", require("./compiled").after);\n' +
        "});\n",
    });
    expect(run(root, "./main.cts", NO_WARNINGS)).toBe("failed: not ready\nafter: lib dep\n");
  });

  test("gives each file that imports it the same namespace", () => {
    const root = fixture({
      ...ESM_WITH_IMPORTS,
      "helper.ts": 'import * as pkg from "esm-pkg";\nexport const helper = pkg;\n',
      "main.ts":
        'import * as pkg from "esm-pkg";\n' +
        'import { helper } from "./helper";\n' +
        'console.log("same:", pkg === helper, pkg.default);\n',
    });
    expect(run(root, "./main.ts")).toContain("same: true default\n");
  });

  test.skipIf(RUN_BY_LOADER).each([
    ["without imports", "export const value = 'mock';"],
    ["with an import", "import { dep } from './dep.mjs'; export const value = `mock ${dep}`;"],
  ])("takes the source %s that an earlier `module.register()` hook returns", (_, source) => {
    const root = fixture({
      "value.mjs": 'import "./dep.mjs";\nexport const value = "disk";\n',
      "dep.mjs": 'export const dep = "dep";\n',
      "value.cjs": 'exports.value = "CommonJS";\n',
      "hook.mjs":
        "export async function load(url, context, nextLoad) {\n" +
        '  if (url.endsWith("/value.mjs")) {\n' +
        `    return { format: "module", source: ${JSON.stringify(source)}, shortCircuit: true };\n` +
        "  }\n" +
        "  return nextLoad(url, context);\n" +
        "}\n",
      "setup.mjs":
        'import { register } from "node:module";\nregister("./hook.mjs", import.meta.url);\n',
      "main.ts":
        'import { value } from "./value.mjs";\n' +
        'import * as commonjs from "./value.cjs";\n' +
        'console.log("values:", value, commonjs.value);\n',
    });
    expect(run(root, "./main.ts", ["--import", "./setup.mjs"])).toMatch(
      /^values: mock( dep)? CommonJS$/m,
    );
  });

  // As a mock or a cache buster does. The word "from" alone does not make it import.
  test.skipIf(RUN_BY_LOADER).each([
    ["without imports", ""],
    ["with an import", "import './child.mjs';"],
  ])("keeps the URL that a hook gives a module %s", (_, imports) => {
    const root = fixture({
      "dep.mjs": 'export const value = "disk";\n',
      "child.mjs": "globalThis.child = true;\n",
      "hook.mjs":
        "export async function resolve(specifier, context, nextResolve) {\n" +
        "  const resolved = await nextResolve(specifier, context);\n" +
        '  if (!specifier.endsWith("/dep.mjs")) return resolved;\n' +
        '  const importer = context.parentURL.endsWith("/main.ts") ? "main" : "helper";\n' +
        "  return { ...resolved, url: `${resolved.url}?for=${importer}` };\n" +
        "}\n" +
        "export async function load(url, context, nextLoad) {\n" +
        '  if (!url.includes("/dep.mjs?for=")) return nextLoad(url, context);\n' +
        "  const source =\n" +
        `    ${JSON.stringify(imports)} +\n` +
        '    "export const value = Array.from([import.meta.url.split(`/`).pop()]);" +\n' +
        '    "globalThis.runs = (globalThis.runs ?? 0) + 1;";\n' +
        '  return { format: "module", source, shortCircuit: true };\n' +
        "}\n",
      "setup.mjs":
        'import { register } from "node:module";\nregister("./hook.mjs", import.meta.url);\n',
      "helper.ts": 'import { value } from "./dep.mjs";\nexport const other = value;\n',
      "main.ts":
        'import { value } from "./dep.mjs";\n' +
        'import { other } from "./helper";\n' +
        'console.log("urls:", ...value, ...other);\n' +
        'import("./dep.mjs").then((dep) =>\n' +
        '  console.log("import():", dep.value === value, (globalThis as any).runs),\n' +
        ");\n",
    });
    const output = run(root, "./main.ts", ["--import", "./setup.mjs"]);
    expect(output).toContain("urls: dep.mjs?for=main dep.mjs?for=helper\n");
    expect(output).toContain("import(): true 2\n");
  });

  test("runs each file once with an earlier `module.register()` hook", () => {
    const files = ["lib.mjs", "dep.mjs", "leaf.mjs", "file.cjs", "pkg.js"];
    const ran = (file: string) => `(globalThis.runs ??= []).push("${file}");\n`;
    const root = fixture({
      "lib.mjs": `import { dep } from "./dep.mjs";\nexport const lib = dep;\n${ran("lib.mjs")}`,
      "dep.mjs": `export const dep = "dep";\n${ran("dep.mjs")}`,
      "leaf.mjs": `export const leaf = "leaf";\n${ran("leaf.mjs")}`,
      "file.cjs": `exports.file = "file";\n${ran("file.cjs")}`,
      "node_modules/pkg/package.json": '{ "name": "pkg", "main": "pkg.js" }',
      "node_modules/pkg/pkg.js": `exports.pkg = "pkg";\n${ran("pkg.js")}`,
      "hook.mjs":
        'import { appendFileSync } from "node:fs";\n' +
        "export async function load(url, context, nextLoad) {\n" +
        '  appendFileSync("events.log", `${url}\\n`);\n' +
        "  return nextLoad(url, context);\n" +
        "}\n",
      "setup.mjs":
        'import { register } from "node:module";\nregister("./hook.mjs", import.meta.url);\n',
      "main.ts":
        'import { lib } from "./lib.mjs";\n' +
        'import { leaf } from "./leaf.mjs";\n' +
        'import { file } from "./file.cjs";\n' +
        'import { pkg } from "pkg";\n' +
        'console.log("loaded:", lib, leaf, file, pkg);\n' +
        'console.log("ran:", (globalThis as any).runs.join(" "));\n',
    });
    const output = run(root, "./main.ts", ["--import", "./setup.mjs"]);
    expect(output).toContain("loaded: dep leaf file pkg\n");
    expect(output).toContain("ran: dep.mjs lib.mjs leaf.mjs file.cjs pkg.js\n");
    const loads = readFileSync(join(root, "events.log"), "utf8").split("\n");
    // The hook gets what an ES module imports, also below a file that a `require()` loads.
    expect(
      files.map((file) => [file, loads.filter((url) => url.endsWith(`/${file}`)).length]),
    ).toEqual(files.map((file) => [file, RUN_BY_LOADER && file !== "dep.mjs" ? 0 : 1]));
  });

  // Node.js has the CommonJS file linked before the compiled file asks for it, and runs it
  // in that `require()`.
  test("runs a CommonJS file that an ES module linked and that loads more files", () => {
    const root = fixture({
      "package.cjs": 'exports.value = "CommonJS";\n',
      "module.mjs": 'import pkg from "./package.cjs";\nexport const value = pkg.value;\n',
      "linked.cjs": 'exports.value = require("./module.mjs").value;\n',
      "compiled.ts": 'import { value } from "./linked.cjs";\nexport const compiled = value;\n',
      "main.mts":
        'import { compiled } from "./compiled.ts";\n' +
        'import { value } from "./linked.cjs";\n' +
        'console.log("values:", compiled, value);\n',
    });
    expect(run(root, "./main.mts")).toContain("values: CommonJS CommonJS\n");
  });

  // The CommonJS loader runs `inner.ts`, because it links the ES module.
  test("gets a JSON file that a compiled file below an ES module read first", () => {
    const root = fixture({
      "config.json": '{ "name": "config" }',
      "inner.ts": 'import config from "./config.json";\nexport const inner = config;\n',
      "lib.mjs": 'export { inner } from "./inner.ts";\n',
      "main.ts":
        'import { inner } from "./lib.mjs";\n' +
        'import config from "./config.json";\n' +
        'console.log("JSON:", config.name, config === inner);\n',
    });
    expect(run(root, "./main.ts")).toContain("JSON: config true\n");
  });

  test("gets the module that it asks for when a hook loads another one", () => {
    const root = fixture({
      "value.mjs": 'import { sep } from "node:path";\nexport const name = `value ${typeof sep}`;\n',
      "helper.mjs":
        'import { sep } from "node:path";\nexport const name = `helper ${typeof sep}`;\n',
      "setup.mjs":
        'import { createRequire, registerHooks } from "node:module";\n' +
        "const require = createRequire(import.meta.url);\n" +
        "let helper;\n" +
        "registerHooks({\n" +
        "  resolve(specifier, context, nextResolve) {\n" +
        '    if (specifier.endsWith("/value.mjs")) helper ??= require("./helper.mjs");\n' +
        "    return nextResolve(specifier, context);\n" +
        "  },\n" +
        "});\n" +
        'process.on("exit", () => console.log("helper:", helper.name));\n',
      "main.ts": 'import { name } from "./value.mjs";\nconsole.log("name:", name);\n',
    });
    const output = run(root, "./main.ts", ["--import", "./setup.mjs"]);
    expect(output).toContain("name: value string\nhelper: helper string\n");
  });

  // The process ends with a fatal error if the `require()` runs the module a second time.
  test("throws for a require() of an ES module that still runs", () => {
    const root = fixture({
      "registry.ts":
        'const load = () => require("./plugin.mjs");\n' +
        "export const add = () => {\n" +
        "  try {\n    load();\n  } catch (error) {\n" +
        "    return (error as { code: string }).code;\n  }\n};\n",
      "plugin.mjs": 'import { add } from "./registry.ts";\nexport const plugin = add();\n',
      "main.ts":
        'import { add } from "./registry";\n' +
        'import { plugin } from "./plugin.mjs";\n' +
        'console.log("plugin:", typeof add, plugin ?? "loaded");\n',
    });
    expect(run(root, "./main.ts")).toMatch(
      /plugin: function (?:ERR_REQUIRE_CYCLE_MODULE|loaded)\n/,
    );
  });

  test("leaves an ES module to Node.js if only its comments and strings have imports", () => {
    const root = fixture({
      "lib.mjs":
        '/**\n * import { lib } from "./lib.mjs";\n */\n' +
        "export const lib = \"import x from 'y'\";\n" +
        "globalThis.callback();\n",
      "main.ts":
        "export {};\n" +
        "(globalThis as any).callback = () => {\n" +
        "  try {\n" +
        '    console.log("running:", Object.keys(require("./lib.mjs")).join());\n' +
        '  } catch (error) {\n    console.log("running:", (error as { code: string }).code);\n  }\n' +
        "};\n" +
        'console.log("lib:", require("./lib.mjs").lib);\n',
    });
    const output = run(root, "./main.ts");
    expect(output).toMatch(/running: (?:lib|ERR_REQUIRE_CYCLE_MODULE)\n/);
    expect(output).toContain("lib: import x from 'y'\n");
  });

  // Node.js has `first.ts` linked before `second.ts` asks for it.
  test("gets a file that an `import()` in a linked file loads at the same time", () => {
    const root = fixture({
      "shared.ts": 'export const shared = "shared";\n',
      "first.ts": 'export const pending = import("./shared");\n',
      "second.ts":
        'import { pending } from "./first";\nimport { shared } from "./shared";\n' +
        "export { pending, shared };\n",
      "main.mts":
        'import { pending, shared } from "./second.ts";\nimport "./first.ts";\n' +
        'console.log("files:", shared, (await pending).shared);\n',
    });
    expect(run(root, "./main.mts")).toContain("files: shared shared\n");
  });

  test.skipIf(RUN_BY_LOADER).each<[string, Record<string, string>]>([
    [
      "",
      {
        "main.ts":
          'const { run } = require("./data.json");\nexport {};\nconsole.log("runs:", run);\n',
      },
    ],
    [
      " after a CommonJS file read it",
      {
        "setup.ts": 'module.exports = module.require("./data.json");\n',
        "main.ts":
          'import "./setup.ts";\nconst { run } = require("./data.json");\nexport {};\n' +
          'console.log("runs:", run);\n',
      },
    ],
  ])("runs a JSON file that a hook makes an ES module once%s", (_, files) => {
    const root = fixture({
      "data.json": '{ "exports": { "import": "./x.mjs" } }',
      "hook.mjs":
        "export async function load(url, context, nextLoad) {\n" +
        '  if (!url.endsWith("/data.json")) return nextLoad(url, context);\n' +
        "  const { source } = await nextLoad(url, context);\n" +
        "  const code =\n" +
        '    "export const run = (globalThis.runs = (globalThis.runs ?? 0) + 1);" +\n' +
        "    `\\nexport default ${source};`;\n" +
        '  return { format: "module", source: code, shortCircuit: true };\n' +
        "}\n",
      "setup.mjs":
        'import { register } from "node:module";\nregister("./hook.mjs", import.meta.url);\n',
      ...files,
    });
    expect(run(root, "./main.ts", ["--import", "./setup.mjs"])).toContain("runs: 1\n");
  });

  // The CommonJS loader runs the files below the ES module, and `index.ts` is unfinished then.
  test.each(["./main.ts", "./main.mts"])(
    "gives a file in an import cycle through an ES module its exports so far from %s",
    (entry) => {
      const root = fixture({
        "index.ts":
          'export { VERSION } from "./version";\nexport { run } from "./runner.mjs";\n' +
          "(globalThis as any).runs = ((globalThis as any).runs ?? 0) + 1;\n",
        "version.ts": 'export const VERSION = "1.0.0";\n',
        "runner.mjs": 'import { banner } from "./banner.ts";\nexport const run = () => banner();\n',
        "banner.ts":
          'import { VERSION } from "./index";\nexport const banner = () => `v${VERSION}`;\n',
        [entry]:
          'import { run } from "./index.ts";\n' +
          'console.log("banner:", run(), (globalThis as any).runs);\n',
      });
      expect(run(root, entry)).toContain("banner: v1.0.0 1\n");
    },
  );

  // Node.js has `shared.ts` linked for `main.mts` before the ES module runs.
  test("runs a file once that an ES module entry also imports", () => {
    const root = fixture({
      "shared.ts":
        'export { Base } from "./base";\nexport { create } from "./create";\n' +
        "(globalThis as any).runs = ((globalThis as any).runs ?? 0) + 1;\n",
      "base.ts": "export class Base {}\n",
      "create.ts": 'import { Base } from "./shared";\nexport const create = () => new Base();\n',
      "logger.mjs": 'import { create } from "./shared.ts";\nexport const logger = create();\n',
      "server.ts": 'import { logger } from "./logger.mjs";\nexport const server = logger;\n',
      "main.mts":
        'import { server } from "./server.ts";\nimport { Base } from "./shared.ts";\n' +
        'console.log("shared:", server instanceof Base, (globalThis as any).runs);\n',
    });
    expect(run(root, "./main.mts")).toContain("shared: true 1\n");
  });

  test("does not say that a file is loaded while it still runs", () => {
    const root = fixture({
      "state.ts":
        "export const isLoaded = () => module.loaded;\n" +
        'const { before } = require("./user");\n' +
        'console.log("loaded:", before, isLoaded());\n',
      "user.ts": 'import { isLoaded } from "./state";\nexport const before = isLoaded();\n',
      "main.ts":
        'import { isLoaded } from "./state.ts";\nconsole.log("loaded after:", isLoaded());\n',
    });
    expect(run(root, "./main.ts")).toContain("loaded: false false\nloaded after: true\n");
  });

  test("runs each file once in a cycle that a module of the entry also imports", () => {
    const root = fixture({
      "registry.ts":
        'import { plugin } from "./plugin.mts";\nconsole.log("run registry");\n' +
        'export function names(): string[] {\n  return ["registry", plugin()];\n}\n',
      "plugin.mts":
        'import { names } from "./registry.ts";\nconsole.log("run plugin");\n' +
        "export const plugin = () => `plugin of ${typeof names}`;\n",
      "app.ts":
        'import { names } from "./registry";\nconsole.log("run app");\n' +
        "export const app = () => names().join();\n",
      "main.mts":
        'import { app } from "./app.ts";\nimport { plugin } from "./plugin.mts";\n' +
        'console.log("main", app(), plugin());\n',
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe(
      "run plugin\nrun registry\nrun app\nmain registry,plugin of function plugin of function\n",
    );
  });

  test("does not keep the exports of a file that failed when it runs again", () => {
    const root = fixture({
      "db.ts":
        'import { sep } from "node:path";\nconst state = globalThis as any;\n' +
        "state.runs = (state.runs ?? 0) + 1;\nmodule.exports[`run${state.runs}`] = sep.length;\n" +
        'if (state.runs === 1) throw new Error("not ready");\n',
      "user.ts": 'import db = require("./db");\nexport { db };\n',
      "main.mts":
        'await import("./db.ts").catch((error) => console.log(error.message));\n' +
        'console.log(JSON.stringify((await import("./user.ts")).db));\n',
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe('not ready\n{"run2":1}\n');
  });

  // Each hook gets the function `change`, which returns a new source.
  describe.each([
    [
      "module.register()",
      'import { register } from "node:module";\nregister("./hook.mjs", import.meta.url);\n',
    ],
    [
      "module.registerHooks()",
      'import { registerHooks } from "node:module";\n' +
        'import { change } from "./change.mjs";\nregisterHooks({\n' +
        "  load: (url, context, nextLoad) => change(url, nextLoad(url, context)),\n});\n",
    ],
  ])("with a load hook of `%s`", (_, setup) => {
    test.each([
      [
        "adds code before and after",
        "`globalThis.log.push(1);${source}\\nexports.hidden = limit;`",
      ],
      ["puts it in a function", "`(function () {${source}\\nexports.hidden = limit;\\n})();`"],
      [
        "parses it",
        "(new Script(`(function () {${source}\\n})`), `${source}\\nexports.hidden = 5;`)",
      ],
      ["removes the comments", "`${source.replace(/^\\/\\/.*$/gm, '')}\\nexports.hidden = limit;`"],
    ])("that %s", (_, change) => {
      const root = fixture({
        "setup.mjs": setup,
        "hook.mjs":
          'import { change } from "./change.mjs";\n' +
          "export const load = async (url, context, nextLoad) =>\n" +
          "  change(url, await nextLoad(url, context));\n",
        "change.mjs":
          'import { Script } from "node:vm";\nexport function change(url, result) {\n' +
          '  if (!url.endsWith("/lib.ts") || result.format !== "commonjs") return result;\n' +
          "  const source = String(result.source);\n  new Script(source);\n" +
          `  return { ...result, source: ${change} };\n}\n`,
        "lib.ts":
          'import { sep } from "node:path";\nimport { dep } from "./dep.mts";\n' +
          "const limit: number = 5;\n(globalThis as any).log.push(sep.length);\n" +
          "export const total = dep + limit;\n",
        "dep.mts": 'export { dep } from "./value.mjs";\n',
        "value.mjs": "globalThis.log = [];\nexport const dep = 1;\n",
        "main.mts":
          'import "./dep.mts";\nconst { default: lib }: any = await import("./lib.ts");\n' +
          "console.log(lib.total, lib.hidden, (globalThis as any).log.length);\n",
      });
      const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
      const count = change.includes("push") ? 2 : 1;
      expect(run(root, "./main.mts", args, {}, "./setup.mjs")).toBe(`6 5 ${count}\n`);
    });
  });

  test("registers a hook that waits for a later message of the program", () => {
    const root = fixture({
      "setup.mjs":
        'import { register } from "node:module";\nimport { MessageChannel } from "node:worker_threads";\n' +
        "const { port1, port2 } = new MessageChannel();\n" +
        "const options = { parentURL: import.meta.url, data: port2, transferList: [port2] };\n" +
        'register("./hook.mjs", options);\nport1.postMessage("./lib.ts");\nport1.unref();\n',
      "hook.mjs":
        "let path;\nexport function initialize(port) {\n" +
        '  path = new Promise((resolve) => port.once("message", resolve));\n}\n' +
        "export const resolve = async (specifier, context, nextResolve) => {\n" +
        "  const lib = await path;\n" +
        '  return nextResolve(specifier === "lib" ? lib : specifier, context);\n};\n',
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts": 'import { lib } from "lib";\nconsole.log(lib);\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./setup.mjs")).toBe("lib\n");
  });

  test("gives the hooks of `module.register()` only what the program asks for", () => {
    const hook = (name: string, more: string) =>
      'import { writeSync } from "node:fs";\nimport { basename } from "node:path";\n' +
      `const log = (...args) => writeSync(1, "${name} " + args.join(" ") + "\\n");\n${more}` +
      "export async function resolve(specifier, context, nextResolve) {\n" +
      "  const { format, url } = await nextResolve(specifier);\n" +
      '  if (!url.startsWith("file:")) return { format, url };\n' +
      '  log("resolve", basename(specifier), "from", basename(context.parentURL ?? "none"));\n' +
      `  return { format, url: url + "?${name}" };\n}\n` +
      "export async function load(url, context, nextLoad) {\n" +
      "  const result = await nextLoad(url);\n" +
      '  if (url.startsWith("file:")) log("load", basename(url), result.format);\n' +
      "  return result;\n}\n";
    const root = fixture({
      "setup.mjs":
        'import { register } from "node:module";\nregister("./hooks/a.mjs", import.meta.url);\n' +
        'try {\n  register(new URL("./hooks/c.mjs", import.meta.url));\n} catch (error) {\n' +
        "  console.log(error.message);\n}\n",
      "hooks/a.mjs": hook(
        "a",
        'import { register } from "node:module";\nexport async function initialize() {\n' +
          "  const ready = new Promise((resolve) => (globalThis.ready = resolve));\n" +
          '  register("./b.mjs", import.meta.url);\n  await ready;\n}\n',
      ),
      "hooks/b.mjs": hook("b", "export const initialize = () => globalThis.ready();\n"),
      "hooks/c.mjs":
        'export const initialize = () => {\n  throw new Error("no options");\n};\n' +
        "export async function load(url, context, nextLoad) {\n" +
        "  const result = await nextLoad(url, context);\n" +
        '  return result.format === "commonjs"\n' +
        "    ? { ...result, source: `${result.source}\\nexports.changed = true;` }\n" +
        "    : result;\n}\n",
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts": 'import * as lib from "./lib.ts";\nconsole.log(lib.lib, (lib as any).changed);\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./setup.mjs").trim().split("\n")).toEqual([
      "a resolve b.mjs from a.mjs",
      "a load b.mjs?a module",
      "a resolve c.mjs from data:",
      "b resolve c.mjs from data:",
      "a load c.mjs?a?b module",
      "b load c.mjs?a?b module",
      "no options",
      "a resolve main.mts from none",
      "b resolve main.mts from none",
      "a load main.mts?a?b module",
      "b load main.mts?a?b module",
      "a resolve lib.ts from main.mts?a?b",
      "b resolve lib.ts from main.mts?a?b",
      "a load lib.ts?a?b commonjs",
      "b load lib.ts?a?b commonjs",
      "lib true",
    ]);
  });

  test("registers a hook after the program replaced `URL`", () => {
    const root = fixture({
      "setup.mjs":
        'import { register } from "node:module";\nimport { pathToFileURL } from "node:url";\n' +
        "globalThis.URL = class extends URL {};\n" +
        'register("./hook.mjs", pathToFileURL(import.meta.filename));\n',
      "hook.mjs":
        "export const resolve = (specifier, context, nextResolve) =>\n" +
        '  nextResolve(specifier === "lib" ? "./lib.ts" : specifier, context);\n',
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts": 'import { lib } from "lib";\nconsole.log(lib);\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./setup.mjs")).toBe("lib\n");
  });

  test("gives a hook `commonjs` after an earlier hook that adds a new query to each URL", () => {
    const register = (hook: string) =>
      `import { register } from "node:module";\nregister("${hook}", import.meta.url);\n`;
    const root = fixture({
      "early.mjs": register("./query.mjs"),
      "query.mjs":
        "let count = 0;\nexport async function resolve(specifier, context, nextResolve) {\n" +
        "  const result = await nextResolve(specifier, context);\n" +
        '  if (!result.url.startsWith("file:")) return result;\n' +
        "  return { ...result, url: `${result.url}?${count++}` };\n}\n",
      "setup.mjs": `import "@oxc-node/core/register";\n${register("./format.mjs")}`,
      "format.mjs":
        'import { writeSync } from "node:fs";\n' +
        "export async function load(url, context, nextLoad) {\n" +
        "  const result = await nextLoad(url, context);\n" +
        '  if (url.includes("/lib.ts")) writeSync(1, `${result.format}\\n`);\n  return result;\n}\n',
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts": 'import { lib } from "./lib.ts";\nconsole.log(lib);\n',
    });
    const args = ["--no-warnings", "--import", "./early.mjs"];
    expect(run(root, "./main.mts", args, {}, "./setup.mjs")).toBe("commonjs\nlib\n");
  });

  test("registers a hook after a second import of the loader with another query", () => {
    const register = (hook: string) =>
      `import { register } from "node:module";\nregister("${hook}", import.meta.url);\n`;
    const root = fixture({
      "setup.mjs": register("./query.mjs"),
      "query.mjs":
        "let count = 0;\nexport async function resolve(specifier, context, nextResolve) {\n" +
        "  const result = await nextResolve(specifier, context);\n" +
        '  if (!result.url.startsWith("file:")) return result;\n' +
        "  return { ...result, url: `${result.url}?${count++}` };\n}\n",
      "hook.mjs":
        "export const resolve = (specifier, context, nextResolve) =>\n" +
        '  nextResolve(specifier === "lib" ? "./lib.ts" : specifier, context);\n',
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts":
        `import "@oxc-node/core/register";\n${register("./hook.mjs")}` +
        'const { lib } = await import("lib");\nconsole.log(lib);\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./setup.mjs")).toBe("lib\n");
  });

  test("registers a hook from a folder with an apostrophe after a hook that returns only a source", () => {
    const register = (hook: string) =>
      `import { register } from "node:module";\nregister("${hook}", import.meta.url);\n`;
    const root = fixture({
      "early.mjs": register("./source.mjs"),
      "source.mjs":
        "export async function load(url, context, nextLoad) {\n" +
        "  const { format, source } = await nextLoad(url, context);\n  return { format, source };\n}\n",
      "setup.mjs": `import "@oxc-node/core/register";\n${register("./it's/hook.mjs")}`,
      "it's/hook.mjs":
        "export const resolve = (specifier, context, nextResolve) =>\n" +
        '  nextResolve(specifier === "lib" ? "./lib.ts" : specifier, context);\n',
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts": 'import { lib } from "lib";\nconsole.log(lib);\n',
    });
    const args = ["--no-warnings", "--import", "./early.mjs"];
    expect(run(root, "./main.mts", args, {}, "./setup.mjs")).toBe("lib\n");
  });

  test.each([
    ["a missing `.js` file beside a `.ts` file", "lib.js"],
    ["a folder whose `main` file is missing", "folder"],
  ])("runs the source of a hook for %s", (_, name) => {
    const root = fixture({
      "hooks.mjs":
        'import { registerHooks } from "node:module";\n' +
        `const { href } = new URL("${name}", import.meta.url);\nregisterHooks({\n` +
        "  resolve: (specifier, context, nextResolve) =>\n" +
        '    specifier === "lib"\n' +
        '      ? { url: href, format: "commonjs", shortCircuit: true }\n' +
        "      : nextResolve(specifier, context),\n" +
        "  load: (url, context, nextLoad) =>\n" +
        '    nextLoad(url === href ? new URL("lib.ts", import.meta.url).href : url, context),\n});\n',
      "folder/package.json": '{ "type": "commonjs", "main": "missing.js" }\n',
      "lib.ts": 'export const lib: string = "lib";\n',
      "main.mts": 'import { lib } from "lib";\nconsole.log(lib);\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./hooks.mjs")).toBe("lib\n");
  });

  test("runs the new file of a link that changed its target", () => {
    const root = fixture({
      "hooks.mjs":
        'import { registerHooks } from "node:module";\nregisterHooks({\n' +
        "  resolve: (specifier, context, nextResolve) =>\n" +
        '    specifier.startsWith("./link/")\n' +
        '      ? { url: new URL(specifier, context.parentURL).href, format: "commonjs", shortCircuit: true }\n' +
        "      : nextResolve(specifier, context),\n});\n",
      "one/lib.ts": 'export const lib: string = "one";\n',
      "two/lib.ts": 'export const lib: string = "two";\n',
      "main.mts":
        'import { rmSync, symlinkSync } from "node:fs";\nimport { createRequire } from "node:module";\n' +
        'import { join } from "node:path";\n' +
        "const { cache } = createRequire(import.meta.url);\n" +
        "for (const name of [`one`, `two`]) {\n" +
        "  const target = join(import.meta.dirname, name);\n" +
        '  const link = join(import.meta.dirname, "link");\n' +
        "  rmSync(link, { force: true, recursive: true });\n" +
        '  symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");\n' +
        "  console.log((await import(`./link/lib.ts?${name}`)).lib);\n" +
        '  delete cache[join(link, "lib.ts")];\n}\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./hooks.mjs")).toBe("one\ntwo\n");
  });

  test("runs the file that a preload finds with a patched `Module._findPath`", () => {
    const root = fixture({
      "preload.cjs":
        'const { Module } = require("node:module");\nconst { _findPath } = Module;\n' +
        "Module._findPath = (...args) => {\n  const path = _findPath(...args);\n" +
        '  return path && path.replace("config.js", "config.ts");\n};\n',
      "config.js": 'console.log("run config.js");\n',
      "config.ts": 'const name: string = "config.ts";\nconsole.log("run", name);\n',
      "main.mjs": 'import "./config.js";\n',
    });
    const args = ["--no-warnings", "--require", "./preload.cjs"];
    expect(run(root, "./main.mjs", args)).toBe("run config.ts\n");
  });

  test("keeps the error of a preload that hides a file from the CommonJS loader", () => {
    const root = fixture({
      "preload.cjs":
        'const { Module } = require("node:module");\nconst { _resolveFilename } = Module;\n' +
        "Module._resolveFilename = function (request, ...rest) {\n" +
        '  if (!request.includes("optional")) return _resolveFilename.call(this, request, ...rest);\n' +
        '  throw Object.assign(new Error("hidden"), { code: "MODULE_NOT_FOUND" });\n};\n',
      "optional.cjs": 'console.log("run optional.cjs");\n',
      "optional.ts": 'const name: string = "optional.ts";\nconsole.log("run", name);\n',
      "main.mts":
        'for (const path of ["./optional.cjs", "./optional.ts"]) {\n' +
        "  await import(path).catch((error) => console.log(error.message));\n}\n",
    });
    const args = ["--no-warnings", "--require", "./preload.cjs"];
    expect(run(root, "./main.mts", args)).toBe("hidden\nhidden\n");
  });

  test("runs an ES module after a preload that freezes `Module.prototype`", () => {
    const root = fixture({
      "preload.cjs": 'Object.freeze(require("node:module").prototype);\n',
      "main.mts": "const value: number = 1;\nconsole.log(value);\nexport {};\n",
    });
    const args = ["--no-warnings", "--require", "./preload.cjs"];
    expect(run(root, "./main.mts", args)).toBe("1\n");
  });

  test("runs a file that declares a name twice", () => {
    const root = fixture({
      "main.ts":
        'import { sep } from "node:path";\nvar first = sep.length;\nfunction first() {}\n' +
        "function second() {\n  return 1;\n}\nfunction second() {\n  return 2;\n}\n" +
        "console.log(first, second());\n",
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 2\n");
  });

  test("compiles a file that has the last line of a compiled file", () => {
    const root = fixture({
      "typed.ts":
        "const value: number = 1;\n// Compiled by @oxc-node/core\nmodule.exports = { value };\n",
      "main.ts":
        'import typed from "./typed";\nconst text: string = `\n// Compiled by @oxc-node/core\n`;\n' +
        "console.log((typed as any).value, text.length);\n",
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 31\n");
  });

  test.each([
    ["seals `Module`", 'Object.seal(require("node:module"));\n'],
    [
      "patches `Module._load`",
      'const Module = require("node:module");\nconst { _load } = Module;\n' +
        "Module._load = function (request) {\n" +
        '  if (request.endsWith(".mjs")) throw new Error(`no ES modules: ${request}`);\n' +
        "  return _load.apply(this, arguments);\n};\n",
    ],
    [
      "patches `Module.prototype._compile`",
      'const { prototype } = require("node:module");\nconst { _compile } = prototype;\n' +
        "prototype._compile = function (code, path, ...rest) {\n" +
        "  if (!path) throw new Error(`no path: ${code}`);\n" +
        "  return _compile.call(this, code, path, ...rest);\n};\n",
    ],
  ])("runs after a preload that %s", (_, preload) => {
    const root = fixture({
      "preload.cjs": preload,
      "lib.ts": "export const lib: number = 1;\n",
      "main.ts": 'import { lib } from "./lib";\nconsole.log(lib);\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings", "--require", "./preload.cjs"])).toBe("1\n");
  });

  test("runs a file again after an error in it", () => {
    const root = fixture({
      "flaky.ts":
        'import { dep } from "./lib.mjs";\nconst state = globalThis as any;\n' +
        "state.runs = (state.runs ?? 0) + 1;\n" +
        'if (state.runs === 1) throw new Error("first run");\nexport const runs = [dep, state.runs];\n',
      "lib.mjs": 'export { dep } from "./dep.mjs";\n',
      "dep.mjs": 'export const dep = "dep";\n',
      "main.ts":
        'import { createRequire } from "node:module";\n' +
        'try { require("./flaky"); } catch (error: any) { console.log(error.message); }\n' +
        'console.log("runs:", createRequire(__filename)("./flaky").runs.join());\n',
    });
    expect(run(root, "./main.ts")).toContain("first run\nruns: dep,2\n");
  });

  test("reads a CommonJS dependency after a test replaced `fs.readFileSync`", () => {
    const root = fixture({
      "config.ts":
        'import { readFileSync } from "node:fs";\n' +
        'export const text = () => readFileSync("config.txt", "utf8");\n',
      "node_modules/dep/index.js": 'exports.dep = "dep";\n',
      "app.ts": 'import { dep } from "dep";\nexport const app = `app ${dep}`;\n',
      "main.mjs":
        'import fs from "node:fs";\nconst { readFileSync } = fs;\n' +
        "fs.readFileSync = (path, ...rest) =>\n" +
        '  String(path).endsWith(".ts") ? readFileSync(path, ...rest) : "text";\nconst { text } = await import("./config.ts");\n' +
        "const replaced = text();\nfs.readFileSync = readFileSync;\n" +
        'const { app } = await import("./app.ts");\nconsole.log("read:", replaced, app);\n',
    });
    expect(run(root, "./main.mjs")).toContain("read: text app dep\n");
  });

  // The load hook leaves these to the CommonJS loader, so their type syntax is still there.
  test.each(["./main.ts", "./main.mts"])(
    "compiles a TypeScript file without ES module syntax from %s",
    (entry) => {
      const root = fixture({
        "setup.ts": '(globalThis as any).ready = "setup" as string;\n',
        "run.ts": "const run = (n: number): string => `run ${n}`;\nexport = run;\n",
        "legacy.cts":
          'import esm = require("./lib.mjs");\n' +
          "const text: string = esm.lib;\nexport = { text };\n",
        "lib.mjs": 'export { dep as lib } from "./dep.mjs";\n',
        "dep.mjs": 'export const dep = "dep";\n',
        "app.ts":
          'export const name = "app";\nimport "./setup";\nimport run from "./run";\n' +
          'import legacy from "./legacy.cjs";\n' +
          'console.log("files:", (globalThis as any).ready, run(1), legacy.text);\n',
        [entry]: 'import { name } from "./app.ts";\nconsole.log("name:", name);\n',
      });
      expect(run(root, entry)).toContain("files: setup run 1 dep\nname: app\n");
    },
  );

  test.skipIf(RUN_BY_LOADER)(
    "lets a hook replace a TypeScript file without ES module syntax",
    () => {
      const root = fixture({
        "hooks.mjs":
          'import { register } from "node:module";\nregister("./hooks-impl.mjs", import.meta.url);\n',
        "hooks-impl.mjs":
          'import { writeSync } from "node:fs";\n' +
          "export async function resolve(specifier, context, nextResolve) {\n" +
          "  const result = await nextResolve(specifier, context);\n" +
          "  return /\\/(?:db|mock)\\.ts$/.test(result.url)\n" +
          '    ? { ...result, url: result.url.replace("/db.ts", "/mock.ts") + "?v=1" }\n' +
          "    : result;\n}\n" +
          "export async function load(url, context, nextLoad) {\n" +
          '  if (url.includes("/mock.ts")) writeSync(1, "load mock\\n");\n' +
          "  return nextLoad(url, context);\n}\n",
        "db.ts": 'console.log("real");\nexport = { name: "real" as string };\n',
        "mock.ts": 'export = { name: "mock" as string };\n',
        "app.ts":
          'import db from "./db";\n' +
          'export const names = () => [db.name, require("./db").name, require("./db") === db];\n',
        "main.ts": 'import { names } from "./app.ts";\nconsole.log("names:", names().join());\n',
      });
      const output = run(root, "./main.ts", ["--import", "./hooks.mjs"]);
      expect(output).toContain("names: mock,mock,true\n");
      expect(output).not.toContain("real");
      expect(output.match(/load mock/g)).toHaveLength(1);
    },
  );

  test("runs the resolve hooks once for a TypeScript file without ES module syntax", () => {
    const root = fixture({
      "hooks.mjs":
        'import { registerHooks } from "node:module";\n' +
        "registerHooks({\n  resolve(specifier, context, nextResolve) {\n" +
        "    const result = nextResolve(specifier, context);\n" +
        '    return result.url.endsWith("/db.ts")\n' +
        '      ? { ...result, url: new URL("mocks/db.ts", result.url).href }\n' +
        "      : result;\n  },\n});\n",
      "db.ts": 'module.exports = { name: "real" };\n',
      "mocks/db.ts": 'module.exports = { name: "mock" };\n',
      "app.ts": 'import db from "./db";\nexport const name = db.name;\n',
      "main.ts": 'import { name } from "./app.ts";\nconsole.log("name:", name);\n',
    });
    expect(run(root, "./main.ts", ["--import", "./hooks.mjs"])).toContain("name: mock\n");
  });

  // These releases run the `resolve` hooks that they got before those of oxc-node twice.
  const RESOLVES_AGAIN = (MAJOR === 24 && MINOR < 14) || (MAJOR === 25 && MINOR < 7);
  const REGISTER = "@oxc-node/core/register";

  test.each([...(RESOLVES_AGAIN ? [] : [["./hooks.mjs", REGISTER]]), [REGISTER, "./hooks.mjs"]])(
    "resolves a file and what it requires once with %s before %s",
    (first, second) => {
      const root = fixture({
        "hooks.mjs":
          'import { registerHooks } from "node:module";\nimport { basename } from "node:path";\n' +
          "registerHooks({\n  resolve(specifier, context, nextResolve) {\n" +
          "    const result = nextResolve(specifier, context);\n" +
          "    if (!/\\/(?:db|dep)\\.ts$/.test(result.url)) return result;\n" +
          '    console.log("resolve", basename(result.url));\n' +
          '    return { ...result, url: result.url.replace(/\\/(?=\\w+\\.ts$)/, "/mocks/") };\n' +
          "  },\n});\n",
        "db.ts": 'export const name: string = "real";\n',
        "mocks/db.ts":
          'import { dep } from "../dep";\nexport const name: string = `mock ${dep}`;\n',
        "dep.ts": 'export const dep: string = "real";\n',
        "mocks/dep.ts": 'export const dep: string = "dep";\n',
        "main.mjs": 'import { name } from "./db.ts";\nconsole.log(name);\n',
      });
      expect(run(root, "./main.mjs", ["--no-warnings", "--import", first], {}, second)).toBe(
        "resolve db.ts\nresolve dep.ts\nmock dep\n",
      );
    },
  );

  test.each([
    ["a hook finds", ["--import", "./hooks.mjs"], "./main.mts"],
    ["Node.js starts", ["--preserve-symlinks-main"], "./link/lib.ts"],
  ])("runs a file that %s through a link", (_, args, entry) => {
    const root = fixture({
      "hooks.mjs":
        'import { registerHooks } from "node:module";\n' +
        "registerHooks({\n  resolve: (specifier, context, nextResolve) =>\n" +
        '    specifier === "linked"\n' +
        '      ? { url: new URL("link/lib.ts", import.meta.url).href, format: "commonjs", shortCircuit: true }\n' +
        "      : nextResolve(specifier, context),\n});\n",
      "real/lib.ts":
        'import { level } from "./level.cts";\nimport { dep } from "./dep.mts";\n' +
        "export const lib: number = level + dep;\nconsole.log(lib);\n",
      "real/level.cts": "enum Level {\n  Info = 1,\n}\nexports.level = Level.Info;\n",
      "real/dep.mts": 'export { dep } from "./value.mjs";\n',
      "real/value.mjs": "export const dep = 1;\n",
      "main.mts": 'import { lib } from "linked";\nconsole.log(lib);\n',
    });
    symlinkSync(
      join(root, "real"),
      join(root, "link"),
      process.platform === "win32" ? "junction" : "dir",
    );
    const output = run(root, entry, ["--no-warnings", ...args]);
    expect(output).toBe(entry === "./main.mts" ? "2\n2\n" : "2\n");
  });

  test("names the file in a syntax error that only V8 finds", () => {
    const root = fixture({
      "lib.ts":
        'import { sep } from "node:path";\nexport const lib: string = sep;\n' +
        "export class Lib {\n  read(): number {\n    return (this as any).#value;\n  }\n}\n",
      "main.mts":
        'await import("./lib.ts").catch((error) => {\n' +
        '  console.log(error.name, error.stack.split("\\n")[0].split(/[\\\\/]/).at(-1));\n});\n',
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toMatch(/^SyntaxError lib\.ts:\d+\n$/);
  });

  const LOG_LOADS = {
    "hooks.mjs":
      'import { register } from "node:module";\nregister("./hooks-impl.mjs", import.meta.url);\n',
    "hooks-impl.mjs":
      'import { writeSync } from "node:fs";\n' +
      "export async function load(url, context, nextLoad) {\n" +
      '  if (url.endsWith("/shared.ts")) writeSync(1, "load shared\\n");\n' +
      "  return nextLoad(url, context);\n}\n",
    "one.ts": 'export const one = () => require("./shared").runs;\n',
    "two.ts": 'export const two = () => require("./shared").runs;\n',
  };

  test("loads a TypeScript file without ES module syntax once for all importers", () => {
    const root = fixture({
      ...LOG_LOADS,
      "shared.ts":
        "globalThis.runs = (globalThis.runs ?? 0) + 1;\nmodule.exports = { runs: globalThis.runs };\n",
      "main.ts":
        'import { one } from "./one.ts";\nimport { two } from "./two.ts";\n' +
        'console.log("runs:", one(), two(), one());\n',
    });
    const output = run(root, "./main.ts", ["--import", "./hooks.mjs"]);
    expect(output).toContain("runs: 1 1 1\n");
    expect(output.match(/load shared/g) ?? []).toHaveLength(RUN_BY_LOADER ? 0 : 1);
  });

  test("reads a JSON file in a JavaScript file after such a file", () => {
    const root = fixture({
      "data.json": '{ "value": "data" }\n',
      "lazy.json": '{ "value": "lazy" }\n',
      "typed.ts":
        'const data: object = require("./data.json");\n' +
        'module.exports = { data, lazy: (): object => require("./lazy.json") };\n',
      "script.js":
        'module.exports = { data: require("./data.json"), lazy: require("./lazy.json") };\n',
      "main.ts":
        'import typed from "./typed.ts";\nconst lazy = (typed as any).lazy();\n' +
        'const script = require("./script.js");\n' +
        'console.log("json:", script.data.value, script.lazy.value);\n' +
        'console.log("same:", script.data === (typed as any).data, script.lazy === lazy);\n',
    });
    expect(run(root, "./main.ts")).toContain("json: data lazy\nsame: true true\n");
  });

  test("reads a JSON file of such a file that an ES module imports", () => {
    const root = fixture({
      "data.json": '{ "value": "data" }\n',
      "typed.ts": 'const data: object = require("./data.json");\nmodule.exports = { data };\n',
      "lib.mjs": 'export { default as data } from "./data.json" with { type: "json" };\n',
      "main.ts":
        'import typed from "./typed.ts";\nimport { data } from "./lib.mjs";\n' +
        'const own = require("./data.json");\n' +
        'console.log("same:", own.value, own === data, own === (typed as any).data);\n',
    });
    expect(run(root, "./main.ts")).toContain("same: data true true\n");
  });

  test.each([
    ["a file that is read again", "delete require.cache[file];\nrequire(file);\n"],
    ["a mock", "require.cache[file]!.exports = { value: 2 };\n"],
  ])("reads the new value of a JSON file after %s", (_, change) => {
    const root = fixture({
      "data.json": '{ "value": 1 }\n',
      "late.json": '{ "value": 1 }\n',
      "typed.ts":
        'const fs: typeof import("node:fs") = require("node:fs");\n' +
        "exports.value = (name: string): number => require(name).value;\n" +
        "exports.change = (name: string) => {\nconst file = require.resolve(name);\n" +
        `fs.writeFileSync(file, '{ "value": 2 }');\n${change}};\n`,
      "script.js": 'exports.value = () => require("./data.json").value;\n',
      "late.mts": 'export { default } from "./late.json" with { type: "json" };\n',
      "main.ts":
        'import { change, value } from "./typed";\nimport * as script from "./script.js";\n' +
        'const own = () => require("./data.json").value;\n' +
        'const values = () => [value("./data.json"), own(), script.value()].join(" ");\n' +
        'console.log("before:", values(), value("./late.json"));\n' +
        'change("./data.json");\nchange("./late.json");\nconsole.log("after:", values());\n' +
        'import("./late.mts").then((late: any) => console.log("late:", late.default.value));\n',
    });
    const args = ["--no-warnings"];
    expect(run(root, "./main.ts", args)).toBe("before: 1 1 1 1\nafter: 2 2 2\nlate: 2\n");
  });

  test("reads a JSON file with a handler that the program adds later", () => {
    const root = fixture({
      "typed.ts": "const value: number = 1;\nmodule.exports = { value };\n",
      "data.json": '{ "host": "$HOST" }\n',
      "script.js": 'exports.host = require("./data.json").host;\n',
      "main.ts":
        'import "./typed";\nimport { createRequire } from "node:module";\n' +
        'const load = createRequire(__filename);\nconst read = load.extensions[".json"]!;\n' +
        'load.extensions[".json"] = (module, file) => {\n  read(module, file);\n' +
        '  module.exports = { host: module.exports.host.replace("$HOST", "localhost") };\n};\n' +
        'const hosts = [load("./data.json"), require("./script.js"), require("./data.json")];\n' +
        'console.log(hosts.map(({ host }) => host).join(" "));\n',
    });
    const args = ["--no-warnings"];
    expect(run(root, "./main.ts", args)).toBe("localhost localhost localhost\n");
  });

  // Programs mark, compare and restore the handlers.
  test("does not change `require.extensions`", () => {
    const root = fixture({
      "typed.ts": 'const data: object = require("./data.json");\nmodule.exports = data;\n',
      "data.json": '{ "value": 1 }\n',
      "script.js": 'exports.value = require("./data.json").value;\n',
      "main.ts":
        'import { Module } from "node:module";\nconst { _extensions: extensions } = Module as any;\n' +
        "const before = { ...extensions };\nObject.freeze(extensions);\n" +
        'console.log(require("./typed").value, require("./script.js").value);\n' +
        "console.log(Object.keys(before).every((name) => extensions[name] === before[name]));\n",
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 1\ntrue\n");
  });

  test("shares a JSON file while a program replaces its handler", () => {
    const root = fixture({
      "typed.ts": 'const data: object = require("./data.json");\nmodule.exports = data;\n',
      "data.json": '{ "value": 1 }\n',
      "script.js": 'exports.read = () => require("./data.json");\n',
      "main.ts":
        'import { createRequire, Module } from "node:module";\nimport { read } from "./script.js";\n' +
        "const { cache } = createRequire(__filename);\n" +
        "const { _extensions: extensions, prototype } = Module as any;\n" +
        'const { ".json": original } = extensions;\nconst { load } = prototype;\nlet calls = 0;\n' +
        "for (const _ of [1, 2, 3]) {\n" +
        '  for (const name of ["./typed.ts", "./data.json"]) delete cache[require.resolve(name)];\n' +
        '  extensions[".json"] = function (...args: unknown[]) {\n' +
        "    calls += 1;\n    return original.apply(this, args);\n  };\n" +
        '  const same = require("./typed") === read();\n  extensions[".json"] = original;\n' +
        '  console.log(same, extensions[".json"] === original, prototype.load === load, calls);\n}\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe(
      "true true true 1\ntrue true true 2\ntrue true true 3\n",
    );
  });

  test("reads a JSON file for which a handler of the program reads other text", () => {
    const root = fixture({
      "config.json": '// A comment.\n{ "value": 1 }\n',
      "user.mts":
        'import config from "./config.json" with { type: "json" };\nexport const { value } = config;\n',
      "main.ts":
        'import { readFileSync } from "node:fs";\nimport { createRequire, Module } from "node:module";\n' +
        '(Module as any)._extensions[".json"] = (file: NodeModule, path: string) => {\n' +
        '  file.exports = JSON.parse(readFileSync(path, "utf8").replace(/^.*\\n/, ""));\n};\n' +
        'const { value } = createRequire(__filename)("./config.json");\n' +
        'import("./user.mts").then((user) => console.log(value, user.value));\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 1\n");
  });

  test("reads a JSON file that `createRequire()` read first", () => {
    const root = fixture({
      "data.json": '{ "value": 1 }\n',
      "script.js": 'exports.read = () => require("./data.json").value;\n',
      "main.ts":
        'import { createRequire } from "node:module";\nimport { read } from "./script.js";\n' +
        'const load = createRequire(__filename);\nconst data = load("./data.json");\n' +
        'const file = load.cache[load.resolve("./data.json")]!;\nconst values = [data.value, read()];\n' +
        'file.exports = { value: "mock" };\nvalues.push(read());\ndelete load.cache[file.filename];\n' +
        'values.push(read());\nconsole.log(values.join(" "));\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 1 mock 1\n");
  });

  test("reads a JSON file between two ES modules that import a name from it", () => {
    const importer = 'import { value } from "./data.json";\nexport { value };\n';
    const root = fixture({
      "data.json": '{ "value": 1 }\n',
      "first.mts": importer,
      "typed.ts": 'const data: object = require("./data.json");\nmodule.exports = data;\n',
      "second.mts": importer,
      "main.ts":
        'import * as first from "./first.mts";\nimport typed from "./typed";\n' +
        'import * as second from "./second.mts";\n' +
        "console.log(first.value, typed.value, second.value);\n",
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 1 1\n");
  });

  test("reads a JSON file that an ES module imports without a type", () => {
    const root = fixture({
      "list.json": "[1, 2]\n",
      "info.json": '{ "version": "1.2" }\n',
      "size.mts": 'import list from "./list.json";\nexport const size: number = list.length;\n',
      "typed.ts":
        'const list: number[] = require("./list.json");\n' +
        'const info: object = require("./info.json");\nmodule.exports = { first: list[0], info };\n',
      "sum.js": 'exports.sum = require("./list.json").reduce((a, b) => a + b);\n',
      "version.mjs": 'import { version } from "./info.json";\nexport { version };\n',
      "main.ts":
        'import { size } from "./size.mts";\nimport { first } from "./typed";\n' +
        'import { sum } from "./sum.js";\nimport { version } from "./version.mjs";\n' +
        "console.log(size, first, sum, version);\n",
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("2 1 3 1.2\n");
  });

  test("reads a JSON file for which a program gives another path", () => {
    const root = fixture({
      "data.json": '{ "value": 1 }\n',
      "src/other.json": "{}\n",
      "typed.ts": "const value: number = 1;\nmodule.exports = { value };\n",
      "script.js": 'exports.value = require("./data.json").value;\n',
      "main.ts":
        'import "./typed";\nimport { createRequire, Module } from "node:module";\n' +
        "const load = createRequire(__filename);\nconst loader = Module as any;\n" +
        "const resolve = loader._resolveFilename;\n" +
        "loader._resolveFilename = (name: string, ...args: unknown[]) =>\n" +
        '  name === "@/data.json" ? `${__dirname}/src/../data.json` : resolve(name, ...args);\n' +
        'const files = [load("@/data.json"), require("./script.js"), require("./data.json")];\n' +
        'console.log(files.map((file) => file?.value).join(" "));\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("1 1 1\n");
  });

  // Without `register.mjs`, the ordinary `require()` does not compile a file.
  test("loads files with only the hooks of `@oxc-node/core/esm`", () => {
    const root = fixture({
      "hooks.mjs":
        'import { register } from "node:module";\nregister("@oxc-node/core/esm", import.meta.url);\n',
      "lib.mjs": 'export const lib = "lib";\n',
      "compiled.ts": 'const name: string = "compiled";\nexport { name };\n',
      "main.ts":
        'import { lib } from "./lib.mjs";\nimport { name } from "./compiled.ts";\n' +
        "console.log(lib, name, typeof require);\n",
    });
    expect(run(root, "./main.ts", ["--no-warnings"], {}, "./hooks.mjs")).toBe(
      "lib compiled function\n",
    );
  });

  test("gives a file the ordinary `require()`", () => {
    const root = fixture({
      "other/value.js": 'exports.value = "other";\n',
      "data.json": "{}\n",
      "main.ts":
        'import { createRequire } from "node:module";\nimport "./data.json";\n' +
        "const ordinary = createRequire(__filename);\n" +
        "for (const name of Object.keys(ordinary) as (keyof NodeJS.Require)[]) {\n" +
        '  console.log(name, typeof ordinary[name] === "function" || require[name] === ordinary[name]);\n}\n' +
        "console.log(require.name, require.length, module.children.length);\n" +
        'console.log(require.resolve("./value", { paths: [`${__dirname}/other`] }).endsWith("value.js"));\n' +
        'console.log(require.resolve.paths("pkg")![0].endsWith("node_modules"));\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe(
      "resolve true\nmain true\nextensions true\ncache true\nrequire 1 1\ntrue\ntrue\n",
    );
  });

  // A plugin gets the exports of the file so far, as in a file that Node.js runs itself.
  test("runs a file once when a function that it calls requires it", () => {
    const root = fixture({
      "registry.ts":
        "export const plugins: string[] = [];\n" +
        'export const loadPlugins = () => {\n  for (const name of ["./a", "./b"]) require(name);\n};\n',
      "a.ts":
        'import { plugins } from "./registry";\nimport { version } from "./app";\nplugins.push(`a ${version}`);\n',
      "b.js":
        'const { plugins } = require("./registry");\nplugins.push(`b ${require("./app").version}`);\n',
      "app.ts":
        'import { loadPlugins, plugins } from "./registry";\nexport const version = "1.0";\n' +
        'console.log("run app");\nloadPlugins();\nconsole.log(plugins.join());\n',
      "main.mts": 'import { version } from "./app.ts";\nconsole.log("main", version);\n',
      // It has no `require()` of its own.
      "global.ts":
        'export const version = "1.0";\nconsole.log("run global");\n(globalThis as any).start();\n',
      "feature.ts": 'import { version } from "./global";\nconsole.log("feature", version);\n',
      "events.ts": '(globalThis as any).start = () => require("./feature");\nexport {};\n',
      "global.mts": 'import "./events.ts";\nimport "./global.ts";\n',
    });
    for (const entry of ["./app.ts", "./main.mts"]) {
      const main = entry === "./main.mts" ? "main 1.0\n" : "";
      expect(run(root, entry, ["--no-warnings"])).toBe(`run app\na 1.0,b 1.0\n${main}`);
    }
    expect(run(root, "./global.mts", ["--no-warnings"])).toBe("run global\nfeature 1.0\n");
  });

  // Another loader can run the source of the load hook with a `module` of its own.
  test("leaves the `require()` of another loader alone", () => {
    const root = fixture({
      "hooks.mjs":
        'import { register } from "node:module";\nimport "@oxc-node/core/register";\n' +
        'register("data:text/javascript," + encodeURIComponent(`\n' +
        "  export async function load(url, context, nextLoad) {\n" +
        "    const result = await nextLoad(url, context);\n" +
        '    if (!url.endsWith("/compiled.ts")) return result;\n' +
        "    const source = JSON.stringify(Buffer.from(result.source).toString());\n" +
        '    return { ...result, source: "exports.source = " + source };\n  }\n`));\n',
      "compiled.ts": 'import { value } from "./value";\nexport const own = value;\n',
      "main.mts":
        'import { source } from "./compiled.ts";\n' +
        "for (const module of [{ exports: {} }, { __proto__: null, exports: {} }] as any[]) {\n" +
        '  const require = () => ({ value: "mock" });\n' +
        '  new Function("module", "exports", "require", source)(module, module.exports, require);\n' +
        "  console.log(module.exports.own);\n}\n",
    });
    expect(run(root, "./main.mts", ["--no-warnings"], {}, "./hooks.mjs")).toBe("mock\nmock\n");
  });

  test("runs without `process.getBuiltinModule`", () => {
    const root = fixture({
      "preload.cjs": "delete process.getBuiltinModule;\n",
      "typed.ts": "const value: number = 1;\nmodule.exports = { value };\n",
      "main.ts": 'import { value } from "./typed";\nconsole.log(value);\n',
    });
    const args = ["--no-warnings", "--require", "./preload.cjs"];
    expect(run(root, "./main.ts", args)).toBe("1\n");
  });

  test("gives each file to a patched `Module.prototype._compile` once", () => {
    const root = fixture({
      // As a timer does. Node.js ignores what `_compile()` returns.
      "patch.cjs":
        'const { basename } = require("node:path");\nconst { prototype } = require("node:module");\n' +
        "const { _compile } = prototype;\nprototype._compile = function (code, path, ...rest) {\n" +
        "  _compile.call(this, code, path, ...rest);\n  console.log(`compiled ${basename(path)}`);\n};\n",
      "typed.ts": "const value: number = 1;\nmodule.exports = { value };\n",
      "main.mts": 'import { value } from "./lib.ts";\nconsole.log(value);\n',
      "lib.ts": 'export { value } from "./typed";\n',
    });
    const args = ["--no-warnings", "--import", "@oxc-node/core/register"];
    expect(run(root, "./main.mts", args, {}, "./patch.cjs")).toBe(
      "compiled typed.ts\ncompiled lib.ts\n1\n",
    );
  });

  test("compiles the hooks that a program registers", () => {
    const root = fixture({
      "typed.ts": 'const text: string = "hello";\nmodule.exports = { text };\n',
      // The compiled code is `list(a < b, c > (d + 1))`, a call with type arguments in TypeScript.
      "hooks.ts":
        'import { text } from "./typed.ts";\nimport { basename } from "node:path";\n' +
        "const list = (...values: boolean[]) => values;\nconst [a, b, c, d] = [1, 2, 9, 3];\n" +
        'if (list((a < b), (c > (d + 1))).includes(false)) throw new Error("wrong");\n' +
        "export const load = async (url: string, context: object, nextLoad: Function) =>\n" +
        '  basename(url) === "virtual.txt"\n' +
        '    ? { format: "module", source: `export default "${text}"`, shortCircuit: true }\n' +
        "    : nextLoad(url, context);\n",
      "virtual.txt": "",
      "main.mts":
        'import { register } from "node:module";\nregister("./hooks.ts", import.meta.url);\n' +
        'const url = new URL("./virtual.txt", import.meta.url).href;\n' +
        "console.log((await import(url)).default);\n",
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe("hello\n");
  });

  test("gives the error of a file that failed to each importer", () => {
    const root = fixture({
      "config.ts":
        'import { basename } from "node:path";\nexport const name: string = basename("a/config");\n' +
        'if (name) throw new Error("config failed");\nexport const last: number = 1;\n',
      "user.ts":
        'import { last, name } from "./config";\nconsole.log("run user", name, last);\nexport {};\n',
      "first.ts":
        'import { basename } from "node:path";\nexport const first = basename("a/first");\n' +
        "(async () => {\n  await null;\n" +
        '  try { console.log(require("./config")); } catch (error: any) { console.log(error.message); }\n})();\n',
      "graph.mts": 'import "./first.ts";\nimport "./config.ts";\n',
      "parallel.mts":
        'const files = await Promise.allSettled([import("./config.ts"), import("./user.ts")]);\n' +
        "for (const file of files) console.log((file as PromiseRejectedResult).reason?.message);\n",
      "main.mts":
        'await import("./graph.mts").catch((error) => console.log("graph:", error.message));\n',
    });
    expect(run(root, "./parallel.mts", ["--no-warnings"])).toBe("config failed\nconfig failed\n");
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe(
      "config failed\ngraph: config failed\n",
    );
  });

  // Node.js warns about a name that a running file does not export yet, with a prototype.
  test("does not warn about a missing name after a file in a cycle ran", () => {
    const root = fixture({
      "a.ts":
        'import { basename } from "node:path";\nmodule.exports = { name: basename("x/a") };\nrequire("./b");\n',
      "b.ts": 'import a from "./a";\nexport const name: string = (a as any).name;\n',
      "main.mts":
        'import a from "./a.ts";\n' +
        "console.log((a as any).name, (a as any).missing, Object.getPrototypeOf(a) === Object.prototype);\n",
    });
    const result = spawnSync(
      process.execPath,
      ["--import", "@oxc-node/core/register", "./main.mts"],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.stdout).toBe("a undefined true\n");
    expect(result.stderr).not.toContain("circular dependency");
  });

  // The prototype of the class is then a proxy, as the prototype with which Node.js warns.
  test("exports a class that extends the mock of a class", () => {
    const root = fixture({
      "base.ts": "export class Base {\n  value = 41;\n  static what = 1;\n}\n",
      "model.ts":
        'import { Base } from "./base";\nclass Model extends Base {\n  value = 42;\n}\nexport = Model;\n',
      "main.mts":
        'import { mock } from "node:test";\nimport base from "./base.ts";\nmock.method(base, "Base");\n' +
        'const { default: Model } = await import("./model.ts");\n' +
        "console.log(Model.what, new Model().value);\n",
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe("1 42\n");
  });

  test("resolves the file that `require()` loads in a `.js` file", () => {
    const root = fixture(
      {
        "lib.ts": 'export const lib: string = "ts";\n',
        "lib.js": 'exports.lib = "js";\n',
        "main.js":
          'import { lib } from "./lib";\nimport { basename } from "node:path";\n' +
          'console.log(lib, basename(require.resolve("./lib")));\n',
      },
      { ...NODENEXT, allowJs: true },
    );
    expect(run(root, "./main.js", ["--no-warnings"])).toBe("ts lib.ts\n");
  });

  test("adds no function and no branch to a coverage report", () => {
    const root = fixture({
      "zero.ts": "export const zero = 0;\n",
      "lib.ts":
        'import { zero } from "./zero";\nexport function add(a: number, b: number): number {\n  return a + b + zero;\n}\n',
      "main.test.ts":
        'import assert from "node:assert";\nimport test from "node:test";\n' +
        'test("adds", async () => {\n  const { add } = await import("./lib");\n  assert.equal(add(1, 2), 3);\n});\n',
    });
    const coverage = ["--experimental-test-coverage", "--test-coverage-include=lib.ts"];
    const output = run(root, "./main.test.ts", [
      "--test",
      ...coverage,
      "--test-reporter=lcov",
      "--test-coverage-branches=100",
    ]);
    expect(output.match(/^(?:FNF|BRF|BRH):.*$/gm)).toEqual(["FNF:1", "BRF:2", "BRH:2"]);
  });

  test("shows a function that no test calls in a coverage report", () => {
    const root = fixture({
      "lib.ts":
        "export function add(a: number, b: number): number {\n  return a + b;\n}\n" +
        "export function divide(a: number, b: number): number {\n  if (b === 0) {\n" +
        '    throw new Error("division by zero");\n  }\n  return a / b;\n}\n' +
        "export function double(a: number): number {\n  const twice = a * 2;\n  return twice;\n}\n",
      "main.test.mts":
        'import assert from "node:assert";\nimport test from "node:test";\nimport { add } from "./lib.ts";\n' +
        'test("adds", () => assert.equal(add(1, 2), 3));\n',
    });
    const coverage = ["--experimental-test-coverage", "--test-coverage-include=lib.ts"];
    const args = ["--test", ...coverage, "--test-reporter=lcov"];
    const output = run(root, "./main.test.mts", args);
    expect(output.match(/^FN[FH]:.*$/gm)).toEqual(["FNF:3", "FNH:1"]);
  });

  test("loads such a file again after an error and after a delete", () => {
    const root = fixture({
      "one.ts": LOG_LOADS["one.ts"],
      "two.ts": LOG_LOADS["two.ts"],
      "shared.ts":
        "globalThis.runs = (globalThis.runs ?? 0) + 1;\n" +
        'if (globalThis.runs === 1) throw new Error("first run");\n' +
        "module.exports = { runs: globalThis.runs };\n",
      "main.ts":
        'import Module from "node:module";\nimport { one } from "./one.ts";\nimport { two } from "./two.ts";\n' +
        "try { one(); } catch (error: any) { console.log(error.message); }\n" +
        'console.log("after the error:", two(), one());\n' +
        'delete (Module as any)._cache[require.resolve("./shared.ts")];\n' +
        'console.log("after the delete:", one(), two());\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe(
      "first run\nafter the error: 2 2\nafter the delete: 3 3\n",
    );
  });

  test("runs a synchronous load hook once for a TypeScript file without ES module syntax", () => {
    const root = fixture({
      "hooks.cjs":
        'require("node:module").registerHooks({\n  load(url, context, nextLoad) {\n' +
        '    if (/\\/(?:shared|dep)\\.c?ts$/.test(url)) console.log("load", url.split("/").pop());\n' +
        "    return nextLoad(url, context);\n  },\n});\n",
      "dep.cts": 'const dep: string = "dep";\nmodule.exports = { dep };\n',
      "shared.ts":
        'const { dep } = require("./dep.cts");\nconst name: string = `shared ${dep}`;\nmodule.exports = { name };\n',
      "app.ts": 'import shared from "./shared";\nexport const app = (shared as any).name;\n',
      "main.ts": 'import "./hooks.cjs";\nimport { app } from "./app";\nconsole.log("app:", app);\n',
    });
    expect(run(root, "./main.ts")).toContain("load shared.ts\nload dep.cts\napp: shared dep\n");
  });

  // Node.js 24.8 to 24.11.0 and 25.0 reject a CommonJS file with such a hook.
  const REJECTS_COMMONJS =
    (MAJOR === 24 && (MINOR < 11 || (MINOR === 11 && PATCH === 0))) ||
    (MAJOR === 25 && MINOR === 0);
  test.skipIf(REJECTS_COMMONJS)("keeps such a file for a later `import()`", () => {
    const root = fixture({
      "shared.ts":
        'const name: string = "shared";\nconsole.log("run shared");\nmodule.exports = { name };\n',
      "main.ts":
        'import { registerHooks } from "node:module";\nimport shared from "./shared";\n' +
        "const hook = registerHooks({ load: (url, context, nextLoad) => nextLoad(url, context) });\n" +
        'import("./shared.ts")\n' +
        '  .then((ns: any) => console.log("same:", ns.default === shared, ns.name))\n' +
        "  .finally(() => hook.deregister());\n",
    });
    expect(run(root, "./main.ts")).toContain("run shared\nsame: true shared\n");
  });

  test("lets a patched `Module._resolveFilename` load a file for the importer", () => {
    const root = fixture({
      "patch.cjs":
        'const Module = require("node:module");\nconst { _resolveFilename } = Module;\n' +
        "Module._resolveFilename = function (request, parent, ...rest) {\n" +
        '  const id = request.startsWith("~") ? parent.require("./alias.ts")[request] : request;\n' +
        "  return _resolveFilename.call(this, id, parent, ...rest);\n};\n",
      "alias.ts": 'module.exports = { "~one": "./one.ts", "~two": "./two.mjs" };\n',
      "one.ts": 'export const one = "one";\n',
      "two.mjs": 'export { two } from "./dep.mjs";\n',
      "dep.mjs": 'export const two = "two";\n',
      "app.ts":
        'import alias from "./alias.ts";\nimport { one } from "~one";\nimport { two } from "~two";\n' +
        "export const app = [Object.keys(alias).length, one, two].join();\n",
      "main.ts": 'import { app } from "./app.ts";\nconsole.log("app:", app);\n',
    });
    expect(run(root, "./main.ts", ["--require", "./patch.cjs"])).toContain("app: 2,one,two\n");
  });

  test("gives a patched `Module._load` the modules that it asks for", () => {
    const root = fixture({
      "patch.cjs":
        'const Module = require("node:module");\nconst { _load } = Module;\n' +
        "Module._load = function (request, parent, ...rest) {\n" +
        '  if (request.endsWith("shared.ts")) parent?.require("./package.json");\n' +
        "  return _load.call(this, request, parent, ...rest);\n};\n",
      "shared.ts": 'const name: string = "shared";\nmodule.exports = { name };\n',
      "app.ts":
        'import shared from "./shared";\n' +
        'export const app = [(shared as any).name, module.require("./package.json").name].join();\n',
      "main.ts": 'import { app } from "./app.ts";\nconsole.log("app:", app);\n',
    });
    expect(run(root, "./main.ts", ["--require", "./patch.cjs"])).toContain("app: shared,fx\n");
  });

  test("reads a file that replaces `fs.readFileSync` before it runs", () => {
    const root = fixture({
      "setup.ts":
        'const fs = require("node:fs");\nconst original: any = fs.readFileSync;\n' +
        "exports.restore = () => {\n  fs.readFileSync = original;\n};\n" +
        'fs.readFileSync = () => "mock";\n',
      "main.ts":
        'import setup from "./setup";\n(setup as any).restore();\n' +
        'import("./setup.ts").then((ns: any) => {\n' +
        '  console.log("same:", ns.default === setup, typeof ns.restore);\n});\n',
    });
    expect(run(root, "./main.ts")).toContain("same: true function\n");
  });

  test("does not call the traps of a proxy in `module.exports`", () => {
    const main = 'import app from "./app";\nconsole.log("name:", (app as any).name);\n';
    const root = fixture({
      "app.ts":
        'import { sep } from "node:path";\nlet client: any;\n' +
        'const load = () => (client ??= require("./client.cjs"));\n' +
        "module.exports = new Proxy({ sep }, {\n  get: (_, key) => load()[key],\n" +
        "  getPrototypeOf: () => Object.getPrototypeOf(load()),\n});\n",
      "client.cjs": 'console.log("run client");\nexports.name = "client";\n',
      "main.ts": main,
      "main.mts": main.replace("./app", "./app.ts").replace("\n", '\nconsole.log("start");\n'),
    });
    expect(run(root, "./main.ts")).toContain("name: client\n");
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe("start\nrun client\nname: client\n");
  });

  test("does not call a getter for `module.exports`", () => {
    const root = fixture({
      "app.ts":
        'import { join } from "node:path";\nlet client: any;\n' +
        'Object.defineProperty(module, "exports", {\n' +
        '  get: () => (client ??= require(join(__dirname, "client.cjs"))),\n});\n',
      "client.cjs": 'exports.name = "client";\n',
      "main.ts": 'import app from "./app";\nconsole.log("name:", (app as any).name);\n',
    });
    expect(run(root, "./main.ts")).toContain("name: client\n");
  });

  test("leaves the prototype of `module.exports` alone in an import cycle", () => {
    const root = fixture({
      "app.ts":
        'import { sep } from "node:path";\nmodule.exports = { name: `app${sep.length}` };\n' +
        'module.exports.legacy = require("./legacy.cjs").text;\n',
      "legacy.cts":
        'import app = require("./app");\nconst text: string = `legacy ${app.name}`;\nexport = { text };\n',
      "main.ts":
        'import app from "./app";\n' +
        'console.log("plain:", Object.getPrototypeOf(app) === Object.prototype, JSON.stringify(app));\n',
    });
    // Some Node.js releases run `app.ts` twice here, so its `legacy` differs.
    expect(run(root, "./main.ts")).toContain('plain: true {"name":"app1"');
  });

  test("runs a JavaScript file once in a cycle through a file without ES module syntax", () => {
    const root = fixture({
      "registry.js":
        'console.log("run registry");\nexports.name = "registry";\n' +
        'exports.plugins = require("./plugins").plugins;\n',
      "plugins.ts": 'import json from "./json";\nexport const plugins = [json.of];\n',
      "json.ts": 'module.exports = { of: `json ${require("./registry.js").name}` };\n',
      "main.ts":
        'import registry from "./registry.js";\n' +
        'import("./registry.js").then((ns) => {\n' +
        '  console.log("same:", ns.default === registry, JSON.stringify(registry));\n' +
        '  console.log("plain:", Object.getPrototypeOf(registry) === Object.prototype);\n});\n',
    });
    const output = run(root, "./main.ts");
    expect(output.match(/run registry/g)).toHaveLength(1);
    expect(output).toContain(
      'same: true {"name":"registry","plugins":["json registry"]}\nplain: true\n',
    );
  });

  test.each([
    ["", ""],
    [
      " with an accessor for `Error.prepareStackTrace`",
      "let next = Error.prepareStackTrace;\nconst record = (error, sites) => next(error, sites);\n" +
        'Object.defineProperty(Error, "prepareStackTrace", {\n' +
        "  configurable: true,\n  get: () => record,\n  set(value) { next = value; },\n});\n",
    ],
    [" with another `Error`", "globalThis.Error = class extends Error {};\n"],
    [" with a frozen `Error`", "Object.freeze(Error);\n"],
  ])("runs a JavaScript file once in a cycle of many files%s", (_, preload) => {
    const files: Record<string, string> = {
      "preload.cjs": preload,
      "registry.js":
        'console.log("run registry");\nexports.name = "registry";\n' +
        'exports.plugin = require("./file-0").value;\n',
      "plugin.ts": 'import value from "./name";\nexport { value };\n',
      "name.ts": 'module.exports = `plugin of ${require("./registry.js").name}`;\n',
      "main.ts":
        'import { plugin } from "./registry.js";\n' +
        'console.log("main:", plugin, new Error("boom").stack!.split("\\n")[0]);\n',
    };
    // Each of them adds five functions to the call stack.
    for (let index = 0; index < 60; index++) {
      const next = index === 59 ? "./plugin" : `./file-${index + 1}`;
      files[`file-${index}.js`] = `exports.value = require("${next}").value;\n`;
    }
    const args = ["--no-warnings", "--require", "./preload.cjs"];
    expect(run(fixture(files), "./main.ts", args)).toBe(
      "run registry\nmain: plugin of registry Error: boom\n",
    );
  });

  test("runs a file once in a cycle that an ES module imports", () => {
    const root = fixture({
      "registry.ts":
        'export * as plugins from "./plugin.cts";\nconsole.log("run registry");\n' +
        'export const name = "registry";\n',
      "plugin.cts": 'exports.plugin = require("./name.cts");\n',
      "name.cts": 'module.exports = `name: ${require("./registry").name}`;\n',
      // Node.js links `plugin.cts` for this module, before `registry.ts` requires it.
      "main.mts":
        'import { plugins } from "./registry.ts";\nimport { plugin } from "./plugin.cts";\n' +
        "console.log(plugins.plugin === plugin, plugin);\n",
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe("run registry\ntrue name: undefined\n");
  });

  test("compiles a TypeScript file below a module that an ES module linked", () => {
    const root = fixture({
      "settings.ts": "const limit: number = 5;\nmodule.exports = { limit };\n",
      "b.ts": 'import { limit } from "./settings";\nexport const b: string = "b" + limit;\n',
      "a.ts": 'import { b } from "./b";\nexport const a: string = "a" + b;\n',
      // Node.js links `b.ts` for this module, before `a.ts` requires it.
      "main.mts": 'import { a } from "./a.ts";\nimport { b } from "./b.ts";\nconsole.log(a, b);\n',
    });
    expect(run(root, "./main.mts", ["--no-warnings"])).toBe("ab5 b5\n");
  });

  test.each([
    [
      "a `resolve` hook",
      // The thread of the hooks runs a preload too.
      'const { isMainThread } = require("node:worker_threads");\n' +
        'if (isMainThread) require("node:module").registerHooks({\n' +
        "  resolve(specifier, context, nextResolve) {\n" +
        '    if (!specifier.endsWith("/virtual.js")) return nextResolve(specifier, context);\n' +
        '    const { file, url } = require("./alias.js");\n' +
        '    return nextResolve(context.conditions.includes("import") ? url : file, context);\n  },\n' +
        "});\n",
    ],
    [
      "`Module._resolveFilename`",
      'const { Module } = require("node:module");\nconst resolve = Module._resolveFilename;\n' +
        'globalThis.virtual = "~/virtual.js";\nModule._resolveFilename = (name, ...args) =>\n' +
        '  resolve(name === "~/virtual.js" ? require("./alias.js").file : name, ...args);\n',
    ],
    [
      "`Module._load`",
      'const { Module } = require("node:module");\nconst load = Module._load;\n' +
        "Module._load = (name, ...args) =>\n" +
        '  load(name === "./loaded" && globalThis.mocked ? require("./alias.js").file : name, ...args);\n',
    ],
  ])("runs a file once that %s requires for a request of the file", (_, preload) => {
    const files = {
      "alias.js":
        'const { pathToFileURL } = require("node:url");\nconst { file } = require("./config.ts");\n' +
        "module.exports = { file, url: pathToFileURL(file).href };\n",
      "virtual.js": "",
      "target.js": 'exports.value = "target";\n',
      "loaded.ts": 'const value: string = "loaded";\nmodule.exports = { value };\n',
      "config.ts":
        'console.log("run config");\nexport const file: string = require.resolve("./target.js");\n' +
        'export const url = require("node:url").pathToFileURL(file).href;\n' +
        "(globalThis as any).mocked = true;\n" +
        'const names: string[] = [(globalThis as any).virtual ?? "./virtual.js", "./loaded"];\n' +
        "export const values = names.map((name) => require(name).value);\n",
      "main.ts":
        'import "./loaded";\nimport { values } from "./config";\nconsole.log(values.join(" "));\n',
    };
    const args = ["--no-warnings", "--require", "./preload.cjs"];
    const result = /^run config\n(?:target loaded| target)\n$/;
    expect(run(fixture({ ...files, "preload.cjs": preload }), "./main.ts", args)).toMatch(result);
    // Another file got the exports of `config.ts` before, and no new file asks for them.
    const cycle = fixture({
      ...files,
      "preload.cjs": preload.replace("./alias.js", "./config.ts"),
      "partner.ts": 'import { file } from "./config";\nexport const getFile = () => file;\n',
      "config.ts": `import "./partner";\n${files["config.ts"]}`,
    });
    expect(run(cycle, "./main.ts", args)).toMatch(result);
  });

  test("does not give the exports of a file that failed to a later request", () => {
    const root = fixture({
      "report.ts": 'module.exports = `version ${require("./plugin").version}`;\n',
      "plugins.ts": "export const plugins: { report(): string }[] = [];\n",
      "plugin.ts":
        'import { plugins } from "./plugins";\n' +
        'plugins.push({ report: () => require("./report") });\n' +
        'if (plugins.length === 1) throw new Error("no key");\nexport const version = "1.0";\n',
      "main.ts":
        'import { plugins } from "./plugins";\n' +
        'try { require("./plugin"); } catch (error: any) { console.log("first:", error.message); }\n' +
        'try { console.log("later:", plugins[0].report()); }\n' +
        'catch (error: any) { console.log("later:", error.message); }\n',
    });
    // Node.js releases with a fixed `require()` run the file again.
    expect(run(root, "./main.ts", ["--no-warnings"])).toMatch(
      /^first: no key\nlater: (?:no key|version 1\.0)\n$/,
    );
  });

  test("loads a file without ES module syntax in a file that declares global names", () => {
    const root = fixture({
      "plain.ts": "const value: number = 1;\nmodule.exports = { value };\n",
      "main.ts":
        'import plain from "./plain";\nclass Set {}\nclass Error {}\nconst Infinity = 2;\n' +
        'console.log("main:", plain.value, new Set() instanceof Set, new Error() instanceof Error, Infinity);\n',
    });
    expect(run(root, "./main.ts", ["--no-warnings"])).toBe("main: 1 true true 2\n");
  });

  test("reports a cycle of ES modules to the file that closes it", () => {
    const root = fixture({
      "app.ts": 'import { lib } from "./lib.mjs";\nexport const app = `app ${lib}`;\n',
      "lib.mjs": 'import "./legacy.cjs";\nexport const lib = "lib";\n',
      "legacy.cjs":
        'try { require("./lib.mjs"); } catch (error) { console.log("caught:", error.code); }\n',
      "main.mts":
        'import { app } from "./app.ts";\nimport { lib } from "./lib.mjs";\n' +
        'console.log("main:", app, lib);\n',
    });
    expect(run(root, "./main.mts")).toContain(
      "caught: ERR_REQUIRE_CYCLE_MODULE\nmain: app lib lib\n",
    );
  });

  test("loads files while a test replaces `process`", () => {
    const root = fixture({
      "platform.ts": 'export const windows = process.platform === "win32";\n',
      "dep.mjs": 'export const dep = "dep";\n',
      "lib.mjs": 'import { dep } from "./dep.mjs";\nexport const lib = `lib ${dep}`;\n',
      "main.ts":
        "const original = globalThis.process;\n" +
        'globalThis.process = { env: {}, platform: "win32", cwd: () => "/" } as any;\n' +
        'const { windows } = require("./platform");\n' +
        'const { lib } = require("./lib.mjs");\n' +
        "globalThis.process = original;\n" +
        'console.log("files:", windows, lib);\nexport {};\n',
    });
    expect(run(root, "./main.ts")).toContain("files: true lib dep\n");
  });

  test("stays CommonJS with its own `globalThis`", () => {
    const root = fixture({
      "dep.mjs": 'export const dep = "dep";\n',
      "lib.mjs": 'import { dep } from "./dep.mjs";\nexport const lib = `lib ${dep}`;\n',
      "main.ts":
        'import { lib } from "./lib.mjs";\nconst globalThis = global as any;\n' +
        'console.log("global:", typeof __dirname, typeof globalThis.setTimeout, lib);\n',
    });
    expect(run(root, "./main.ts")).toContain("global: string function lib dep\n");
  });

  test.skipIf(RUN_BY_LOADER)("gets the JSON that a hook gives for a URL with a query", () => {
    const root = fixture({
      "config.json": '{ "name": "disk" }',
      "preload.cjs": 'require("./config.json");\n',
      "hook.mjs":
        "export async function resolve(specifier, context, nextResolve) {\n" +
        "  const resolved = await nextResolve(specifier, context);\n" +
        '  if (!specifier.endsWith("/config.json")) return resolved;\n' +
        "  return { ...resolved, url: `${resolved.url}?mock` };\n" +
        "}\n" +
        "export async function load(url, context, nextLoad) {\n" +
        '  if (!url.endsWith("/config.json?mock")) return nextLoad(url, context);\n' +
        '  return { format: "json", source: `{ "name": "mock" }`, shortCircuit: true };\n' +
        "}\n",
      "setup.mjs":
        'import { register } from "node:module";\nregister("./hook.mjs", import.meta.url);\n',
      "main.ts": 'import config from "./config.json";\nconsole.log("JSON:", config.name);\n',
    });
    const args = ["--require", "./preload.cjs", "--import", "./setup.mjs"];
    expect(run(root, "./main.ts", args)).toContain("JSON: mock\n");
  });

  test("gets the modules that a patched `Module._resolveFilename` in the file asks for", () => {
    const root = fixture({
      "dep.mjs": 'export const dep = "dep";\n',
      "lib.mjs": 'import { dep } from "./dep.mjs";\nexport const lib = `lib ${dep}`;\n',
      "aliases.mjs": 'export const aliases = { "~lib": "./lib.mjs" };\n',
      "main.ts":
        'import Module from "node:module";\n' +
        "const { _resolveFilename } = Module as any;\n" +
        "(Module as any)._resolveFilename = function (id: string, ...rest: unknown[]) {\n" +
        '  const alias = id.startsWith("~") ? require("./aliases.mjs").aliases[id] : id;\n' +
        "  return _resolveFilename.call(this, alias, ...rest);\n" +
        "};\n" +
        'console.log("alias:", require("~lib").lib);\n',
    });
    expect(run(root, "./main.ts")).toContain("alias: lib dep\n");
  });

  // The extension alone makes it an ES module.
  test.each(["./main.ts", "./main.cts"])("runs one without module syntax once from %s", (entry) => {
    const load =
      'import("./setup.mjs").then(() => console.log("runs:", (globalThis as any).runs));\n';
    const root = fixture({
      "setup.mjs": "globalThis.runs = (globalThis.runs ?? 0) + 1;\n",
      "main.ts": `import "./setup.mjs";\n${load}`,
      "main.cts": `require("./setup.mjs");\n${load}`,
    });
    expect(run(root, entry)).toContain("runs: 1\n");
  });

  // The package of the link has no `"type": "module"`, but the package of the file has.
  test.each(["./main.mts", "./main.cts"])("runs a linked file once from %s", (entry) => {
    const root = fixture({
      "shared/package.json": '{ "type": "module" }',
      "shared/src/setup.ts": "(globalThis as any).runs = ((globalThis as any).runs ?? 0) + 1;\n",
      "app/package.json": "{}",
      "main.mts":
        'import "./app/shared/setup.ts";\nconsole.log("runs:", (globalThis as any).runs);\n',
      "main.cts":
        'require("./app/shared/setup.ts");\n' +
        'import("./app/shared/setup.ts").then(() => console.log("runs:", (globalThis as any).runs));\n',
    });
    symlinkSync(join(root, "shared/src"), join(root, "app/shared"), "junction");
    expect(run(root, entry)).toContain("runs: 1\n");
  });

  // The flags keep the path of the link, and with it the package.
  test.skipIf(process.platform === "win32").each([
    ["--preserve-symlinks", "./app/main.ts"],
    ["--preserve-symlinks-main", "./app/link.ts"],
  ])("runs a linked file in the format of the link with `%s`", (flag, entry) => {
    const root = fixture({
      "shared/package.json": '{ "type": "module" }',
      "shared/src/setup.ts": 'const name: string = "setup";\nconsole.log("ran", name);\n',
      "app/package.json": "{}",
      "app/main.ts": 'import "./link.ts";\n',
    });
    symlinkSync("../shared/src/setup.ts", join(root, "app/link.ts"));
    // Not through the link of the fixture, from where the WASI binding cannot be found.
    const register = pathToFileURL(join(CORE, "register.mjs")).href;
    expect(run(root, entry, [flag], {}, register)).toContain("ran setup\n");
  });

  // Node.js takes the format of such a file from the nearest `package.json`.
  test("keeps the CommonJS files of an ES module package when it compiles dependencies", () => {
    const root = fixture({
      "node_modules/dual/package.json": '{ "type": "module" }',
      "node_modules/dual/cjs/package.json": "{}",
      "node_modules/dual/cjs/setup.js": "globalThis.runs = (globalThis.runs ?? 0) + 1;\n",
      "main.cts":
        'import("dual/cjs/setup.js").then(() => {\n' +
        '  require("dual/cjs/setup.js");\n' +
        '  console.log("runs:", (globalThis as any).runs);\n' +
        "});\n",
    });
    expect(run(root, "./main.cts", undefined, { OXC_TRANSFORM_ALL: "1" })).toContain("runs: 1\n");
  });

  test("takes the format of a compiled dependency from that file, not from a `.ts` beside it", () => {
    const root = fixture({
      "node_modules/dual/package.json": '{ "type": "module" }',
      "node_modules/dual/cjs/package.json": '{ "type": "commonjs" }',
      "node_modules/dual/cjs/setup.jsx": 'console.log("ran setup");\n',
      "node_modules/dual/cjs/setup.ts": 'throw new Error("the other file");\n',
      "main.mts": 'import "./node_modules/dual/cjs/setup.jsx";\n',
    });
    expect(run(root, "./main.mts", undefined, { OXC_TRANSFORM_ALL: "1" })).toContain("ran setup\n");
  });

  test.each([
    ["legacy.es6", 'exports.name = "legacy";\n'],
    ["legacy.js", 'if (false) {\n  function exports() {}\n}\nexports.name = "legacy";\n'],
  ])("keeps `exports` in %s of an ES module package", (file, legacy) => {
    const root = fixture({
      "esm/package.json": '{ "type": "module" }',
      [`esm/${file}`]: legacy,
      "main.cts": `console.log("name:", require("./esm/${file}").name);\n`,
    });
    expect(run(root, "./main.cts")).toContain("name: legacy\n");
  });

  test("keeps the top-level `this` in the decorator of a parameter", () => {
    const root = fixture(
      {
        "esm/package.json": '{ "type": "module" }',
        "esm/legacy.ts":
          'const inject = (target: any) => () => {\n  target.name = "legacy";\n};\n' +
          "class Service {\n  constructor(@inject(this) value: unknown) {}\n}\n",
        "main.cts": 'console.log("name:", require("./esm/legacy").name);\n',
      },
      { ...NODENEXT, experimentalDecorators: true },
    );
    expect(run(root, "./main.cts")).toContain("name: legacy\n");
  });

  // `import()` runs these files as ES modules, so `require()` has to do the same.
  describe.each([
    ["the package", "esm/package.json", '{ "type": "module" }'],
    ["the tsconfig", "esm/tsconfig.json", '{ "compilerOptions": { "module": "esnext" } }'],
  ])("a TypeScript file that %s makes an ES module", (_, config, source) => {
    const setup = "(globalThis as any).runs = ((globalThis as any).runs ?? 0) + 1;\n";
    const report = 'console.log("runs:", (globalThis as any).runs);\n';

    test.each(["./main.ts", "./main.cts"])("runs once without module syntax from %s", (entry) => {
      const root = fixture({
        [config]: source,
        "esm/setup.ts": setup,
        "main.ts": `import "./esm/setup";\nimport("./esm/setup.ts").then(() => ${report.trim().slice(0, -1)});\n`,
        "main.cts": `require("./esm/setup");\nimport("./esm/setup.ts").then(() => ${report.trim().slice(0, -1)});\n`,
      });
      expect(run(root, entry)).toContain("runs: 1\n");
    });

    test("runs once when `--import` loads it before the program", () => {
      const root = fixture({
        [config]: source,
        "esm/setup.ts": setup,
        "main.ts": `import "./esm/setup";\n${report}`,
      });
      // The loader comes first, as in `node --import @oxc-node/core/register --import ./setup.ts`.
      const args = ["--import", "@oxc-node/core/register", "--import", "./esm/setup.ts"];
      expect(run(root, "./main.ts", args)).toContain("runs: 1\n");
    });

    test("gets its helpers with `import`", () => {
      const root = fixture({
        [config]: source,
        "esm/setup.ts":
          "const seen = (value: any, context: any) => {\n" +
          "  (globalThis as any).seen = context.name;\n" +
          "};\n" +
          "@seen\nclass Setup {}\n",
        "main.ts": 'import "./esm/setup";\nconsole.log("decorated:", (globalThis as any).seen);\n',
      });
      expect(run(root, "./main.ts")).toContain("decorated: Setup\n");
    });

    test.each([
      ["module.exports", 'module.exports = { name: "legacy" };\n'],
      ["export =", 'const legacy = { name: "legacy" };\nexport = legacy;\n'],
      ["a `var` of the same name", 'var exports = exports || {};\nexports.name = "legacy";\n'],
      [
        "a `declare` in a namespace",
        'namespace Legacy {\n  declare const exports: any;\n  exports.name = "legacy";\n}\n',
      ],
      ["this", '(function (this: any) {\n  this.name = "legacy";\n}).call(this);\n'],
      [
        "this in a computed key",
        'class Legacy {\n  static [((this as any).name = "legacy")] = 1;\n}\n',
      ],
    ])("stays CommonJS for `require()` when it uses %s", (_name, legacy) => {
      const root = fixture({
        [config]: source,
        "esm/legacy.ts": legacy,
        "main.cts": 'console.log("name:", require("./esm/legacy").name);\n',
      });
      expect(run(root, "./main.cts")).toContain("name: legacy\n");
    });

    test.each([
      ["require", "require"],
      ["a declared `require`", "require", "declare const require: any;\n"],
      ["__filename", "__filename"],
      ["__dirname", "__dirname"],
      ["arguments", "arguments"],
      ["eval", 'eval("require")'],
    ])(
      "keeps the variables of CommonJS for a file that reads %s",
      (_name, variable, declared = "") => {
        const root = fixture({
          [config]: source,
          "esm/legacy.ts": `${declared}(globalThis as any).read = typeof ${variable};\n(globalThis as any).value = ${variable};\n`,
          "main.cts": 'require("./esm/legacy");\nconsole.log("read:", (globalThis as any).read);\n',
        });
        expect(run(root, "./main.cts")).toMatch(/read: (function|string|object)\n/);
      },
    );

    test("runs once when it names a variable of CommonJS only in a type", () => {
      const root = fixture({
        [config]: source,
        "esm/setup.ts": `declare const module: any;\ntype Load = typeof require;\ntype Root = typeof this;\n${setup}`,
        "main.cts": `require("./esm/setup");\nimport("./esm/setup.ts").then(() => ${report.trim().slice(0, -1)});\n`,
      });
      expect(run(root, "./main.cts")).toContain("runs: 1\n");
    });
  });

  test.each([
    ["an export", 'export const value = await Promise.resolve("ready");\n'],
    ["an import", 'import { dep } from "./dep.mjs";\nglobalThis.value = await dep;\n'],
    ["`import.meta`", "globalThis.value = await Promise.resolve(import.meta.url && 'ready');\n"],
  ])("reports top-level await in a TypeScript file with %s", (_, source) => {
    const main =
      "try {\n" +
      '  require("./async.ts");\n' +
      "} catch (error: any) {\n" +
      '  import("./async.ts").then((m) =>\n' +
      "    console.log(error.code, m.value ?? (globalThis as any).value),\n" +
      "  );\n" +
      "}\n";
    const root = fixture({
      "async.ts": source,
      "dep.mjs": 'export const dep = Promise.resolve("ready");\n',
      "main.ts": `export {};\n${main}`,
      "main.cts": main,
    });
    for (const entry of ["./main.ts", "./main.cts"]) {
      expect(run(root, entry)).toContain("ERR_REQUIRE_ASYNC_MODULE ready\n");
    }
  });
});

describe.skipIf(!LOWERS)("an ES module compiled to CommonJS", () => {
  test("resolves an import through a tsconfig `paths` alias", () => {
    // As an ES module, the import went through oxc-node's resolver, which applies the
    // tsconfig's `paths`. `require("@lib/value")` must find the same file.
    const root = fixture(
      {
        "lib/value.ts": "export const value: number = 42;\n",
        "main.ts": 'import { value } from "@lib/value";\nconsole.log("value:", value);\n',
      },
      { ...NODENEXT, paths: { "@lib/*": ["./lib/*"] } },
    );
    expect(run(root, "./main.ts")).toContain("value: 42");
  });

  test("resolves an import through a tsconfig `paths` alias ahead of an installed package", () => {
    // oxc-node's resolver, `tsc` and tsx all try `paths` before `node_modules`.
    const root = fixture(
      {
        "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", main: "index.js" }),
        "node_modules/pkg/index.js": 'exports.from = "package";\n',
        "shim/pkg.ts": 'export const from: string = "alias";\n',
        "main.ts": 'import { from } from "pkg";\nconsole.log("from:", from);\n',
      },
      { ...NODENEXT, paths: { pkg: ["./shim/pkg.ts"] } },
    );
    expect(run(root, "./main.ts")).toContain("from: alias");
  });

  test("resolves an extensionless import to `config.ts` beside `config.json`", () => {
    // Node.js' CommonJS resolution tries `.json` before the extensions oxc-node
    // registers. oxc-node's resolver tries TypeScript first, and so does what `tsc`
    // emits: `config.js`, which Node.js tries before `config.json`.
    const root = fixture({
      "config.ts": 'export const source: string = "ts";\n',
      "config.json": JSON.stringify({ source: "json" }),
      "main.ts": 'import { source } from "./config";\nconsole.log("source:", source);\n',
    });
    expect(run(root, "./main.ts")).toContain("source: ts");
  });

  test.each([
    ["`./component.js` to `component.jsx`", "component.jsx", "./component.js"],
    ["`./component.jsx` to `component.js`", "component.js", "./component.jsx"],
  ])("resolves %s when only it exists", (_what, file, specifier) => {
    // oxc-node's resolver maps `.js` to `.ts`, `.tsx`, `.js` and `.jsx`, and `.jsx`
    // to `.tsx`, `.ts`, `.jsx` and `.js` (#840).
    const root = fixture(
      {
        [file]: 'export const name = "component";\n',
        "main.ts": `import { name } from ${JSON.stringify(specifier)};\nconsole.log("name:", name);\n`,
      },
      { ...NODENEXT, allowJs: true },
    );
    expect(run(root, "./main.ts")).toContain("name: component");
  });

  test("resolves `./component.js` to `component.js` beside `component.jsx`", () => {
    // `.jsx` is a fallback for a missing `.js` file, not a source that wins over it.
    const root = fixture(
      {
        "component.js": 'exports.name = "js";\n',
        "component.jsx": 'export const name = "jsx";\n',
        "main.ts": 'import { name } from "./component.js";\nconsole.log("name:", name);\n',
      },
      { ...NODENEXT, allowJs: true },
    );
    expect(run(root, "./main.ts")).toContain("name: js");
  });

  test("keeps a CommonJS module's non-enumerable exports in a namespace import", () => {
    // `cjs-module-lexer` detects `Object.defineProperty(exports, "value", { value })`,
    // so an ES module's namespace import has `value`, enumerable or not. `tsc`'s
    // `__importStar` copies every own property name too.
    const root = fixture({
      "legacy.cjs": [
        'Object.defineProperty(exports, "value", { value: 42 });',
        "exports.visible = 1;",
      ].join("\n"),
      "main.ts": [
        'import * as legacy from "./legacy.cjs";',
        'console.log("value:", legacy.value, "visible:", legacy.visible);',
      ].join("\n"),
    });
    expect(run(root, "./main.ts")).toContain("value: 42 visible: 1");
  });
});

describe.skipIf(!LOWERS)("a TypeScript file in a CommonJS package", () => {
  test("resolves a `require()` through a tsconfig `paths` alias", () => {
    // `require()` and an import compiled to it cannot be told apart, and `tsc` resolves
    // `import x = require()` through `paths` too.
    const root = fixture(
      {
        "lib/value.ts": "export const value: number = 42;\n",
        "main.ts": 'const { value } = require("@lib/value");\nconsole.log("value:", value);\n',
      },
      { ...NODENEXT, paths: { "@lib/*": ["./lib/*"] } },
    );
    expect(run(root, "./main.ts")).toContain("value: 42");
  });

  test.each([
    ["the path `require.resolve()` returns", 'require.resolve("pkg")'],
    ["a relative path into `node_modules`", '"./node_modules/pkg/lib.js"'],
  ])("runs a package's compiled file when it requires %s", (_what, request) => {
    // A package that ships `lib.ts` beside its compiled `lib.js` runs `lib.js`, as the
    // ES module resolver keeps it. Node.js refuses to strip the types of a `.ts` file
    // inside `node_modules` (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`).
    const root = fixture({
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", main: "lib.js" }),
      "node_modules/pkg/lib.js": 'exports.from = "js";\n',
      "node_modules/pkg/lib.ts": 'export const from: string = "ts";\n',
      "main.ts": `const lib = require(${request});\nconsole.log("from:", lib.from);\n`,
    });
    expect(run(root, "./main.ts")).toContain("from: js");
  });

  test.each([
    ["a package `imports` entry", "#value", { imports: { "#value": "./value.js" } }],
    ["a self-reference through `exports`", "fx/value", { exports: { "./value": "./value.js" } }],
  ])("resolves %s that names compiled output to its source", (_what, specifier, fields) => {
    // Node.js maps the request to `./value.js` and stops there; the ES module resolver
    // tried `value.ts` after mapping it.
    const root = fixture({
      "package.json": JSON.stringify({ ...JSON.parse(COMMONJS), ...fields }),
      "value.ts": 'export const value: string = "ts";\n',
      "main.ts": `import { value } from ${JSON.stringify(specifier)};\nconsole.log("value:", value);\n`,
    });
    expect(run(root, "./main.ts")).toContain("value: ts");
  });

  test.each([
    ["a package `imports` entry", "#value", { imports: { "#value": "./value.js" } }],
    ["a self-reference through `exports`", "fx/value", { exports: { "./value": "./value.js" } }],
  ])("resolves %s to its source before compiled output beside it", (_what, specifier, fields) => {
    // The ES module resolver tried `value.ts` before `value.js` after mapping it.
    const root = fixture({
      "package.json": JSON.stringify({ ...JSON.parse(COMMONJS), ...fields }),
      "value.js": 'exports.value = "js";\n',
      "value.ts": 'export const value: string = "ts";\n',
      "main.ts": `import { value } from ${JSON.stringify(specifier)};\nconsole.log("value:", value);\n`,
    });
    expect(run(root, "./main.ts")).toContain("value: ts");
  });

  test("resolves a directory's `main` to its source before the directory's index", () => {
    // Node.js finds `main` missing and falls back to `index.js`; the ES module resolver
    // tried `src/main.ts` for it first.
    const root = fixture({
      "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src/main.js" }),
      "lib/src/main.ts": 'export const where: string = "src/main.ts";\n',
      "lib/index.js": 'exports.where = "index.js";\n',
      "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toContain("where: src/main.ts");
  });

  test("resolves a directory import to `index.ts` beside `index.json`", () => {
    // Node.js tries `index.json` before the extensions oxc-node registers.
    const root = fixture({
      "barrel/index.ts": 'export const where: string = "index.ts";\n',
      "barrel/index.json": JSON.stringify({ where: "index.json" }),
      "main.ts": 'import { where } from "./barrel";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toContain("where: index.ts");
  });

  test("keeps a directory's `main` when it names the index file", () => {
    // `index.cjs` is the entry `main` names, not a fallback; `.cjs` aliases only `.cts`.
    const root = fixture({
      "lib/package.json": JSON.stringify({ main: "./index.cjs" }),
      "lib/index.cjs": 'exports.where = "index.cjs";\n',
      "lib/index.ts": 'export const where: string = "index.ts";\n',
      "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toMatch(/^where: index\.cjs$/m);
  });

  test("resolves a directory's extensionless `main` in the ES module resolver's order", () => {
    // Node.js completes `./src/entry` with `.json` before the extensions oxc-node
    // registers; the ES module resolver found `entry.ts` first.
    const root = fixture({
      "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src/entry" }),
      "lib/src/entry.ts": 'export const where: string = "entry.ts";\n',
      "lib/src/entry.json": JSON.stringify({ where: "entry.json" }),
      "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toMatch(/^where: entry\.ts$/m);
  });

  test("resolves a directory-valued `main` to its index in the ES module resolver's order", () => {
    const root = fixture({
      "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src" }),
      "lib/src/index.ts": 'export const where: string = "src/index.ts";\n',
      "lib/src/index.json": JSON.stringify({ where: "src/index.json" }),
      "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toMatch(/^where: src\/index\.ts$/m);
  });

  test("resolves a symlinked directory's index in the ES module resolver's order", () => {
    // Node.js follows `alias` to `real` before it picks `index.json`.
    const root = fixture({
      "real/index.ts": 'export const where: string = "index.ts";\n',
      "real/index.json": JSON.stringify({ where: "index.json" }),
      "main.ts": 'import { where } from "./alias";\nconsole.log("where:", where);\n',
    });
    // `junction` is the only link type Windows allows without elevated privileges.
    symlinkSync(
      join(root, "real"),
      join(root, "alias"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(run(root, "./main.ts")).toMatch(/^where: index\.ts$/m);
  });

  test("keeps `./foo/` on the directory, not a `foo.ts` beside it", () => {
    // A trailing slash names the directory only, for Node.js and `tsc` alike.
    const root = fixture({
      "foo.ts": 'export const where: string = "foo.ts";\n',
      "foo.js": 'exports.where = "foo.js";\n',
      "foo/index.js": 'exports.where = "foo/index.js";\n',
      "main.ts": 'import { where } from "./foo/";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toMatch(/^where: foo\/index\.js$/m);
  });

  test("falls back to the referenced project's `baseUrl` when an alias's files are missing", () => {
    // An explicitly named tsconfig maps the aliases of the project it references that
    // holds the file, and so takes that project's `baseUrl` too.
    const root = fixture({
      "tsconfig.json": JSON.stringify({
        compilerOptions: NODENEXT,
        files: [],
        references: [{ path: "./app" }],
      }),
      "app/tsconfig.json": JSON.stringify({
        compilerOptions: {
          ...NODENEXT,
          composite: true,
          baseUrl: ".",
          paths: { "lib/*": ["./missing/*"] },
        },
      }),
      "app/lib/value.ts": 'export const where: string = "app/lib/value.ts";\n',
      "app/main.ts": 'import { where } from "lib/value";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./app/main.ts", [], { OXC_TSCONFIG_PATH: "tsconfig.json" })).toMatch(
      /^where: app\/lib\/value\.ts$/m,
    );
  });

  test.each([
    ["a file with a dot in its name", "./src/entry.prod", "src/entry.prod"],
    ["a directory with a dot in its name", "./src.v1", "src.v1/index"],
  ])(
    "resolves a directory's `main` naming %s in the ES module resolver's order",
    (_what, main, stem) => {
      const root = fixture({
        "lib/package.json": JSON.stringify({ type: "commonjs", main }),
        [`lib/${stem}.ts`]: `export const where: string = "${stem}.ts";\n`,
        [`lib/${stem}.json`]: JSON.stringify({ where: `${stem}.json` }),
        "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
      });
      expect(run(root, "./main.ts")).toContain(`where: ${stem}.ts\n`);
    },
  );

  test("leaves require.resolve() with `paths` to Node.js, which searches there", () => {
    const root = fixture(
      {
        "dep.js": 'exports.where = "local dep.js";\n',
        "dep.ts": 'export const where: string = "local dep.ts";\n',
        "other/dep.js": 'exports.where = "other dep.js";\n',
        "only.ts": "export {};\n",
        "empty/.keep": "",
        "src/x.ts": "export {};\n",
        "other/node_modules/@lib/x/package.json": JSON.stringify({ main: "index.js" }),
        "other/node_modules/@lib/x/index.js": 'exports.where = "other @lib/x";\n',
        "main.cts": [
          'const other = __dirname + "/other";',
          "const where = (request: string, paths: string[]) => {",
          "  try {",
          "    return require(require.resolve(request, { paths })).where;",
          "  } catch (error) {",
          "    return (error as { code?: string }).code;",
          "  }",
          "};",
          'console.log("where:", where("./dep.js", [other]));',
          // No source beside the caller when Node.js searched elsewhere.
          'console.log("missing:", where("./only.js", []), where("./only.js", [__dirname + "/empty"]));',
          // No tsconfig alias before the directories it names.
          'console.log("bare:", where("@lib/x", [other]));',
          "export {};",
          "",
        ].join("\n"),
      },
      { ...NODENEXT, paths: { "@lib/*": ["./src/*"] } },
    );
    expect(run(root, "./main.cts")).toContain(
      "where: other dep.js\nmissing: MODULE_NOT_FOUND MODULE_NOT_FOUND\nbare: other @lib/x\n",
    );
  });

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source beside a directory's `main` that is a symlink",
    () => {
      const root = fixture({
        "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src/entry.js" }),
        "lib/dist/real.js": 'exports.where = "dist/real.js";\n',
        "lib/src/entry.ts": 'export const where: string = "src/entry.ts";\n',
        "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("..", "dist", "real.js"), join(root, "lib", "src", "entry.js"));
      expect(run(root, "./main.ts")).toContain("where: src/entry.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source beside a directory's index file that is a symlink",
    () => {
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        "lib/index.ts": 'export const where: string = "lib/index.ts";\n',
        "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("..", "build", "real.js"), join(root, "lib", "index.js"));
      expect(run(root, "./main.ts")).toContain("where: lib/index.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source for `./dep` whose `dep.js` links to another extension",
    () => {
      const root = fixture({
        "build/real.cjs": 'exports.where = "build/real.cjs";\n',
        "dep.ts": 'export const where: string = "dep.ts";\n',
        "main.ts": 'import { where } from "./dep";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("build", "real.cjs"), join(root, "dep.js"));
      expect(run(root, "./main.ts")).toContain("where: dep.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "keeps the output a `#` name links to when no source sits beside that name",
    () => {
      // The ES module resolver cannot read `./dep#x.js`; the source beside the link's
      // target is not the one the request names.
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        "build/real.ts": 'export const where: string = "build/real.ts";\n',
        "main.ts":
          '// @ts-nocheck\nimport { where } from "./dep#x.js";\n' +
          'import { where as bare } from "./bin#x";\nconsole.log("where:", where, bare);\n',
      });
      symlinkSync(join("build", "real.js"), join(root, "dep#x.js"));
      // An extensionless name is the file Node.js tries first.
      symlinkSync(join("build", "real.js"), join(root, "bin#x"));
      expect(run(root, "./main.ts")).toContain("where: build/real.js build/real.js\n");
    },
  );

  test("resolves an extensionless entry compiled to CommonJS TypeScript first", () => {
    const root = fixture({
      "tsconfig.cjs.json": JSON.stringify({ compilerOptions: { module: "commonjs" } }),
      "dep.js": 'exports.where = "stale dep.js";\n',
      "dep.ts": 'export const where: string = "dep.ts";\n',
      "bin/run": 'import { where } from "../dep";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./bin/run", [], { OXC_TSCONFIG_PATH: "./tsconfig.cjs.json" })).toContain(
      "where: dep.ts\n",
    );
  });

  test("finds the source `./foo.js` names before a `foo.js` directory", () => {
    const root = fixture({
      "foo.js/index.js": 'exports.where = "foo.js/index.js";\n',
      "foo.ts": 'export const where: string = "foo.ts";\n',
      "main.ts":
        'import { where } from "./foo.js";\n' +
        'import { where as directory } from "./foo.js/";\n' +
        'console.log("where:", where, directory);\n',
    });
    expect(run(root, "./main.ts")).toContain("where: foo.ts foo.js/index.js\n");
  });

  test("finds the source `./dep.js` names before a `dep.js.json` Node.js completes it with", () => {
    const root = fixture(
      {
        "dep.js.json": JSON.stringify({ where: "dep.js.json" }),
        "dep.ts": 'export const where: string = "dep.ts";\n',
        "jsx.js.json": JSON.stringify({ where: "jsx.js.json" }),
        "jsx.jsx": 'export const where = "jsx.jsx";\n',
        "main.ts":
          'import { where } from "./dep.js";\n' +
          'import { where as jsx } from "./jsx.js";\n' +
          'console.log("where:", where, jsx);\n',
      },
      { ...NODENEXT, allowJs: true },
    );
    expect(run(root, "./main.ts")).toContain("where: dep.ts jsx.jsx\n");
  });

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds a local source before the output it stands for links into node_modules",
    () => {
      const root = fixture({
        "node_modules/pkg/dep.js": 'exports.where = "node_modules/pkg/dep.js";\n',
        "dep.ts": 'export const where: string = "dep.ts";\n',
        "main.ts": 'import { where } from "./dep.js";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("node_modules", "pkg", "dep.js"), join(root, "dep.js"));
      expect(run(root, "./main.ts")).toContain("where: dep.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "resolves a JavaScript file compiled to CommonJS as the ES module resolver did",
    () => {
      const root = fixture(
        {
          "build/real.js": 'exports.where = "build/real.js";\n',
          "lib/index.ts": 'export const where: string = "lib/index.ts";\n',
          "main.js": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
        },
        { ...NODENEXT, allowJs: true },
      );
      symlinkSync(join("..", "build", "real.js"), join(root, "lib", "index.js"));
      expect(run(root, "./main.js")).toContain("where: lib/index.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "keeps a directory's explicit `main` that an unused index links to",
    () => {
      const root = fixture({
        "lib/package.json": JSON.stringify({ type: "commonjs", main: "./index.cjs" }),
        "lib/index.cjs": 'exports.where = "index.cjs";\n',
        "lib/index.ts": 'export const where: string = "index.ts";\n',
        "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
      });
      symlinkSync("index.cjs", join(root, "lib", "index.js"));
      expect(run(root, "./main.ts")).toContain("where: index.cjs\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source of an extensionless `main` Node.js completed through a symlink",
    () => {
      const root = fixture({
        "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src/entry" }),
        "lib/dist/real.js": 'exports.where = "dist/real.js";\n',
        "lib/src/entry.ts": 'export const where: string = "src/entry.ts";\n',
        "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("..", "dist", "real.js"), join(root, "lib", "src", "entry.js"));
      expect(run(root, "./main.ts")).toContain("where: src/entry.ts\n");
    },
  );

  test("orders the index of a directory `main` that is a symlink", () => {
    const root = fixture({
      "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src" }),
      "lib/real/index.json": JSON.stringify({ where: "real/index.json" }),
      "lib/real/index.ts": 'export const where: string = "real/index.ts";\n',
      "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
    });
    symlinkSync(
      "real",
      join(root, "lib", "src"),
      // `junction` is the only link type Windows allows without elevated privileges.
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(run(root, "./main.ts")).toContain("where: real/index.ts\n");
  });

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds a missing `main`'s source before the source beside a symlinked index",
    () => {
      const root = fixture({
        "lib/package.json": JSON.stringify({ type: "commonjs", main: "./src/main.js" }),
        "lib/src/main.ts": 'export const where: string = "lib/src/main.ts";\n',
        "lib/index.ts": 'export const where: string = "lib/index.ts";\n',
        "build/real.js": 'exports.where = "build/real.js";\n',
        "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("..", "build", "real.js"), join(root, "lib", "index.js"));
      expect(run(root, "./main.ts")).toContain("where: lib/src/main.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source beside a package `imports` target that is a symlink",
    () => {
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        // The target has a source of its own, which the mapped name comes before.
        "build/real.ts": 'export const where: string = "build/real.ts";\n',
        "dep.ts": 'export const where: string = "dep.ts";\n',
        "main.ts": 'import { where } from "#dep";\nconsole.log("where:", where);\n',
      });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ ...JSON.parse(COMMONJS), imports: { "#dep": "./dep.js" } }),
      );
      symlinkSync(join("build", "real.js"), join(root, "dep.js"));
      expect(run(root, "./main.ts")).toContain("where: dep.ts\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "keeps a package `imports` target that is a symlink when no source is beside it",
    () => {
      // The ES module resolver tries sources beside `dep.js` only, then follows the link.
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        "build/real.ts": 'export const where: string = "build/real.ts";\n',
        "main.ts": 'import { where } from "#dep";\nconsole.log("where:", where);\n',
      });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ ...JSON.parse(COMMONJS), imports: { "#dep": "./dep.js" } }),
      );
      symlinkSync(join("build", "real.js"), join(root, "dep.js"));
      expect(run(root, "./main.ts")).toContain("where: build/real.js\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds a symlinked source beside a symlinked package `imports` target",
    () => {
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        "shared/source.ts": 'export const where: string = "shared/source.ts";\n',
        "main.ts":
          'import { where } from "#dep";\n' +
          'import { where as relative } from "./dep.js";\n' +
          'console.log("where:", where, relative);\n',
      });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ ...JSON.parse(COMMONJS), imports: { "#dep": "./dep.js" } }),
      );
      symlinkSync(join("build", "real.js"), join(root, "dep.js"));
      symlinkSync(join("shared", "source.ts"), join(root, "dep.ts"));
      expect(run(root, "./main.ts")).toContain("where: shared/source.ts shared/source.ts\n");
    },
  );

  // Windows needs a junction for the workspace link, which `fixture` does not make.
  test.skipIf(process.platform === "win32")(
    "finds a linked workspace package's `main` source before the index Node.js falls back to",
    () => {
      const root = fixture({
        "packages/pkg/package.json": JSON.stringify({
          name: "pkg",
          type: "commonjs",
          main: "./src/main.js",
        }),
        "packages/pkg/index.js": 'exports.where = "index.js";\n',
        "packages/pkg/src/main.ts": 'export const where: string = "src/main.ts";\n',
        "main.ts": 'import { where } from "pkg";\nconsole.log("where:", where);\n',
      });
      symlinkSync(join("..", "packages", "pkg"), join(root, "node_modules", "pkg"), "dir");
      expect(run(root, "./main.ts")).toContain("where: src/main.ts\n");
    },
  );

  // Windows needs a junction for the workspace link, which `fixture` does not make.
  test.skipIf(process.platform === "win32")(
    "finds a workspace package's source from a compiled JavaScript file, not a hand-written one",
    () => {
      const root = fixture(
        {
          "packages/pkg/package.json": JSON.stringify({
            name: "pkg",
            type: "commonjs",
            main: "./src/main",
          }),
          "packages/pkg/src/main.js": 'exports.where = "src/main.js";\n',
          "packages/pkg/src/main.ts": 'export const where: string = "src/main.ts";\n',
          "main.js":
            'import { where } from "pkg";\n' +
            'console.log("where:", where, require("./lib/plain.js"));\n',
          // Another directory: Node.js caches a resolution by its parent's directory.
          "lib/plain.js": 'module.exports = require("pkg").where;\n',
        },
        { ...NODENEXT, allowJs: true },
      );
      symlinkSync(join("..", "packages", "pkg"), join(root, "node_modules", "pkg"), "dir");
      expect(run(root, "./main.js")).toContain("where: src/main.ts src/main.js\n");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source beside a symlink `--conditions` maps a package `imports` entry to",
    () => {
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        "prod.js": 'exports.where = "prod.js";\n',
        "dev.ts": 'export const where: string = "dev.ts";\n',
        "main.ts": 'import { where } from "#dep";\nconsole.log("where:", where);\n',
      });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({
          ...JSON.parse(COMMONJS),
          imports: { "#dep": { development: "./dev.js", default: "./prod.js" } },
        }),
      );
      symlinkSync(join("build", "real.js"), join(root, "dev.js"));
      expect(run(root, "./main.ts", ["--conditions=development"])).toContain("where: dev.ts\n");
      expect(run(root, "./main.ts", [], { NODE_OPTIONS: "-C development" })).toContain(
        "where: dev.ts\n",
      );
    },
  );

  // Windows lets only elevated processes create file symlinks. `require()` takes the
  // `module-sync` branch where it can load an ES module.
  test.skipIf(
    process.platform === "win32" ||
      !(process.features as { require_module?: boolean }).require_module,
  )("finds the source beside a symlink the `module-sync` condition maps to", () => {
    const root = fixture({
      "build/real.js": 'exports.where = "build/real.js";\n',
      "other.js": 'exports.where = "other.js";\n',
      "sync.ts": 'export const where: string = "sync.ts";\n',
      "main.ts": 'import { where } from "#dep";\nconsole.log("where:", where);\n',
    });
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({
        ...JSON.parse(COMMONJS),
        imports: { "#dep": { "module-sync": "./sync.js", default: "./other.js" } },
      }),
    );
    symlinkSync(join("build", "real.js"), join(root, "sync.js"));
    expect(run(root, "./main.ts")).toContain("where: sync.ts\n");
  });

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source beside a package `imports` target that links into `node_modules`",
    () => {
      const root = fixture({
        "node_modules/pkg/dep.js": 'exports.where = "pkg/dep.js";\n',
        "dep.ts": 'export const where: string = "dep.ts";\n',
        "main.ts":
          'import { where } from "#dep";\n' +
          'import { where as relative } from "./dep.js";\n' +
          'console.log("where:", where, relative);\n',
      });
      writeFileSync(
        join(root, "package.json"),
        JSON.stringify({ ...JSON.parse(COMMONJS), imports: { "#dep": "./dep.js" } }),
      );
      symlinkSync(join("node_modules", "pkg", "dep.js"), join(root, "dep.js"));
      expect(run(root, "./main.ts")).toContain("where: dep.ts dep.ts\n");
    },
  );

  test("resolves `.` as the directory only, never a file beside it", () => {
    const root = fixture({
      "proj/main.ts": 'import { where } from ".";\nconsole.log("where:", where);\n',
      "proj/index.js": 'exports.where = "proj/index.js";\n',
      "proj.js": 'exports.where = "proj.js";\n',
      "proj.ts": 'export const where: string = "proj.ts";\n',
    });
    expect(run(root, "./proj/main.ts")).toContain("where: proj/index.js\n");
  });

  test("keeps a directory's `main` whose name starts with the request's, as the ES module resolver does", () => {
    const root = fixture({
      "lib/package.json": JSON.stringify({ main: "./src/lib.cjs" }),
      "lib/src/lib.cjs": 'exports.where = "lib.cjs";\n',
      "lib/src/lib.ts": 'export const where: string = "lib.ts";\n',
      "main.ts": 'import { where } from "./lib";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toContain("where: lib.cjs\n");
  });

  test("keeps `#` in a require()'s file name, as Node.js does", () => {
    // `dep.js#missing` names a file that is not there, not `dep.js` with a fragment.
    const root = fixture({
      "dep.js": 'exports.where = "dep.js";\n',
      "main.cts":
        'try { console.log("where:", require("./dep.js#missing").where); }\n' +
        'catch (error) { console.log("code:", (error as { code?: string }).code); }\n',
    });
    expect(run(root, "./main.cts")).toMatch(/^code: MODULE_NOT_FOUND$/m);
  });

  // Windows reads `\` as a separator, as the ES module resolver does everywhere.
  test.skipIf(process.platform === "win32")(
    "keeps `\\` in a require()'s file name, as Node.js does outside Windows",
    () => {
      const root = fixture({
        "dir\\dep.js": 'exports.where = "dir\\\\dep.js";\n',
        "dir\\dep.ts": 'export const where: string = "dir\\\\dep.ts";\n',
        "dir/dep.ts": 'export const where: string = "dir/dep.ts";\n',
        "main.ts":
          'const { where } = require("./dir\\\\dep.js") as { where: string };\n' +
          'console.log("where:", where);\nexport {};\n',
      });
      expect(run(root, "./main.ts")).toContain("where: dir\\dep.ts\n");
    },
  );

  test("finds a package's source by its output's name, as the ES module resolver does", () => {
    // `pkg` ships `feature.ts` only, which `OXC_TRANSFORM_ALL` compiles: to CommonJS, with
    // the tsconfig named, which Node.js 22.18 can `require()` from a compiled file.
    const root = fixture({
      "node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        version: "1.0.0",
        type: "commonjs",
      }),
      "node_modules/pkg/feature.ts": 'export const feature: string = "pkg/feature.ts";\n',
      "main.ts": 'import { feature } from "pkg/feature.js";\nconsole.log("feature:", feature);\n',
    });
    const env = {
      OXC_TRANSFORM_ALL: "typescript",
      OXC_TSCONFIG_PATH: join(root, "tsconfig.json"),
    };
    expect(run(root, "./main.ts", [], env)).toContain("feature: pkg/feature.ts\n");
  });

  test("finds a package's `.js` file by a `.jsx` name, as the ES module resolver does", () => {
    const root = fixture({
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", version: "1.0.0" }),
      "node_modules/pkg/feature.js": 'exports.feature = "pkg/feature.js";\n',
      "main.ts": 'import { feature } from "pkg/feature.jsx";\nconsole.log("feature:", feature);\n',
    });
    expect(run(root, "./main.ts")).toContain("feature: pkg/feature.js\n");
  });

  test("finds a package's index source before the `index.json` Node.js finds", () => {
    // The package has no `main`; the ES module resolver tries `index.ts` before JSON.
    const root = fixture({
      "node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        version: "1.0.0",
        type: "commonjs",
      }),
      "node_modules/pkg/index.ts": 'export const where: string = "index.ts";\n',
      "node_modules/pkg/index.json": '{ "where": "index.json" }\n',
      "main.ts": 'import { where } from "pkg";\nconsole.log("where:", where);\n',
    });
    const env = {
      OXC_TRANSFORM_ALL: "typescript",
      OXC_TSCONFIG_PATH: join(root, "tsconfig.json"),
    };
    expect(run(root, "./main.ts", [], env)).toContain("where: index.ts\n");
  });

  test("finds a package's `index.mjs` before the `index.json` Node.js finds", () => {
    const root = fixture({
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", version: "1.0.0" }),
      "node_modules/pkg/index.mjs": 'export const where = "index.mjs";\n',
      "node_modules/pkg/index.json": '{ "where": "index.json" }\n',
      "main.ts": 'import { where } from "pkg";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts")).toContain("where: index.mjs\n");
  });

  test("resolves a compiled dependency's relative import in the package order", () => {
    // `a` compiles to CommonJS with the tsconfig named; `./config` is `config.ts` for it,
    // before the `config.json` Node.js finds, as it was as an ES module.
    const root = fixture(
      {
        "node_modules/a/package.json": JSON.stringify({
          name: "a",
          version: "1.0.0",
          type: "commonjs",
          main: "main.ts",
        }),
        "node_modules/a/main.ts":
          'import { where } from "./config";\nexport const fromA = where;\n',
        "node_modules/a/config.ts": 'export const where: string = "config.ts";\n',
        "node_modules/a/config.json": '{ "where": "config.json" }\n',
        "main.ts": 'import { fromA } from "a";\nconsole.log("where:", fromA);\n',
      },
      { ...NODENEXT, resolveJsonModule: true },
    );
    const env = {
      OXC_TRANSFORM_ALL: "typescript",
      OXC_TSCONFIG_PATH: join(root, "tsconfig.json"),
    };
    expect(run(root, "./main.ts", [], env)).toContain("where: config.ts\n");
  });

  test("resolves a compiled dependency's bare import in the package order", () => {
    // `b` has no `main`; `index.ts` comes before the `index.json` Node.js finds.
    const root = fixture(
      {
        "node_modules/a/package.json": JSON.stringify({
          name: "a",
          version: "1.0.0",
          type: "commonjs",
          main: "main.ts",
        }),
        "node_modules/a/main.ts": 'import { where } from "b";\nexport const fromA = where;\n',
        "node_modules/b/package.json": JSON.stringify({
          name: "b",
          version: "1.0.0",
          type: "commonjs",
        }),
        "node_modules/b/index.ts": 'export const where: string = "b/index.ts";\n',
        "node_modules/b/index.json": '{ "where": "b/index.json" }\n',
        "main.ts": 'import { fromA } from "a";\nconsole.log("where:", fromA);\n',
      },
      { ...NODENEXT, resolveJsonModule: true },
    );
    const env = {
      OXC_TRANSFORM_ALL: "typescript",
      OXC_TSCONFIG_PATH: join(root, "tsconfig.json"),
    };
    expect(run(root, "./main.ts", [], env)).toContain("where: b/index.ts\n");
  });

  test("resolves a lowered JavaScript dependency's bare import in the package order", () => {
    // `a/main.js` is compiled from an ES module; `a/built.js` is `tsc` output oxc-node
    // leaves alone without `OXC_TRANSFORM_ALL`, and keeps Node.js' answer.
    const root = fixture(
      {
        "node_modules/a/package.json": JSON.stringify({
          name: "a",
          version: "1.0.0",
          type: "commonjs",
          main: "main.js",
        }),
        "node_modules/a/main.js": 'import { where } from "b";\nexport const fromA = where;\n',
        "node_modules/a/built.js":
          '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n' +
          'exports.fromBuilt = require("b").where;\n',
        "node_modules/b/package.json": JSON.stringify({
          name: "b",
          version: "1.0.0",
          type: "commonjs",
        }),
        "node_modules/b/index.ts": 'export const where: string = "b/index.ts";\n',
        "node_modules/b/index.json": '{ "where": "b/index.json" }\n',
        "main.ts": 'import { fromA } from "a";\nconsole.log("where:", fromA);\n',
        "built.ts": 'import { fromBuilt } from "a/built.js";\nconsole.log("built:", fromBuilt);\n',
      },
      { ...NODENEXT, allowJs: true, resolveJsonModule: true },
    );
    const tsconfig = { OXC_TSCONFIG_PATH: join(root, "tsconfig.json") };
    expect(run(root, "./main.ts", [], { ...tsconfig, OXC_TRANSFORM_ALL: "1" })).toContain(
      "where: b/index.ts\n",
    );
    expect(run(root, "./built.ts", [], tsconfig)).toContain("built: b/index.json\n");
  });

  test("resolves a lowered JavaScript dependency's relative import as an ES module", () => {
    // `./config` finds `config.ts` before `config.json`, and `./lib` the compiled `lib.js`
    // before `lib.ts`; `tsc` output oxc-node leaves alone keeps Node.js' `config.json`.
    const root = fixture(
      {
        "node_modules/a/package.json": JSON.stringify({
          name: "a",
          version: "1.0.0",
          type: "commonjs",
          main: "main.js",
        }),
        "node_modules/a/main.js":
          'import { where } from "./config";\nimport { lib } from "./lib";\n' +
          "export const fromA = `${where} ${lib}`;\n",
        "node_modules/a/built.js":
          '"use strict";\nObject.defineProperty(exports, "__esModule", { value: true });\n' +
          'exports.fromBuilt = require("./config").where;\n',
        "node_modules/a/config.ts": 'export const where: string = "a/config.ts";\n',
        "node_modules/a/config.json": '{ "where": "a/config.json" }\n',
        "node_modules/a/lib.js": 'export const lib = "a/lib.js";\n',
        "node_modules/a/lib.ts": 'export const lib: string = "a/lib.ts";\n',
        "main.ts": 'import { fromA } from "a";\nconsole.log("where:", fromA);\n',
        "built.ts": 'import { fromBuilt } from "a/built.js";\nconsole.log("built:", fromBuilt);\n',
      },
      { ...NODENEXT, allowJs: true, resolveJsonModule: true },
    );
    const tsconfig = { OXC_TSCONFIG_PATH: join(root, "tsconfig.json") };
    expect(run(root, "./main.ts", [], { ...tsconfig, OXC_TRANSFORM_ALL: "1" })).toContain(
      "where: a/config.ts a/lib.js\n",
    );
    expect(run(root, "./built.ts", [], tsconfig)).toContain("built: a/config.json\n");
  });

  test("resolves a lowered extensionless dependency entry's relative import as an ES module", () => {
    // `bin/run` is a package's entry without an extension; `../config` finds
    // `config.mjs` before the `config.json` Node.js finds.
    const root = fixture(
      {
        "node_modules/a/package.json": JSON.stringify({
          name: "a",
          version: "1.0.0",
          type: "commonjs",
        }),
        "node_modules/a/bin/run":
          'import { where } from "../config";\nconsole.log("where:", typeof require, where);\n',
        "node_modules/a/config.mjs": 'export const where = "a/config.mjs";\n',
        "node_modules/a/config.json": '{ "where": "a/config.json" }\n',
      },
      { ...NODENEXT, allowJs: true, resolveJsonModule: true },
    );
    const env = { OXC_TRANSFORM_ALL: "1", OXC_TSCONFIG_PATH: join(root, "tsconfig.json") };
    expect(run(root, "./node_modules/a/bin/run", [], env)).toContain(
      "where: function a/config.mjs\n",
    );
  });

  test("maps a request with the conditions of Node.js' configuration file", () => {
    // `#dep` takes its `development` branch, as the ES module resolver does, not the
    // `prod.ts` source of its default branch. Conditions in `NODE_OPTIONS` replace the
    // file's, as they do for Node.js.
    const root = fixture({
      "package.json": JSON.stringify({
        type: "commonjs",
        imports: {
          "#dep": { development: "./dev.js", staging: "./staging.js", default: "./prod.js" },
        },
      }),
      "node.config.json": JSON.stringify({ nodeOptions: { conditions: ["development"] } }),
      // Node.js reads a file that starts with a byte order mark too.
      "bom.config.json": `\uFEFF${JSON.stringify({ nodeOptions: { conditions: ["development"] } })}`,
      "dev.js": 'exports.where = "dev.js";\n',
      "staging.js": 'exports.where = "staging.js";\n',
      "prod.ts": 'export const where: string = "prod.ts";\n',
      "main.ts": '// @ts-nocheck\nimport { where } from "#dep";\nconsole.log("where:", where);\n',
    });
    for (const args of [
      ["--experimental-config-file=node.config.json"],
      ["--experimental-config-file=bom.config.json"],
      ["--experimental-default-config-file"],
    ]) {
      expect(run(root, "./main.ts", args), args[0]).toContain("where: dev.js\n");
    }
    expect(
      run(root, "./main.ts", ["--experimental-config-file=node.config.json"], {
        NODE_OPTIONS: "--conditions=staging",
      }),
    ).toContain("where: staging.js\n");
  });

  test("takes a configuration file's conditions only where Node.js does", () => {
    // Every branch exists, so conditions Node.js did not take would pick another file.
    const root = fixture({
      "package.json": JSON.stringify({
        type: "commonjs",
        imports: {
          "#dep": { development: "./dev.js", production: "./prod.js", default: "./def.js" },
        },
      }),
      "dev.config.json": JSON.stringify({ nodeOptions: { conditions: ["development"] } }),
      "node.config.json": JSON.stringify({ nodeOptions: { conditions: ["production"] } }),
      "app.env": "NODE_OPTIONS=--no-warnings\n",
      "dev.js": 'exports.where = "dev.js";\n',
      "prod.js": 'exports.where = "prod.js";\n',
      "def.js": 'exports.where = "def.js";\n',
      "main.ts": '// @ts-nocheck\nimport { where } from "#dep";\nconsole.log("where:", where);\n',
    });
    // `NODE_OPTIONS`, set at all, keeps Node.js from taking the file's options.
    expect(
      run(root, "./main.ts", ["--experimental-config-file=dev.config.json"], {
        NODE_OPTIONS: "--no-warnings",
      }),
    ).toContain("where: def.js\n");
    // Set by an `--env-file`, it does not: Node.js reads that file after the other.
    expect(
      run(root, "./main.ts", ["--experimental-config-file=dev.config.json", "--env-file=app.env"]),
    ).toContain("where: dev.js\n");
    // Given both, Node.js 24.19 and 26.1 and later take the flag that comes last, earlier
    // versions the named file.
    const laterWins = MAJOR === 24 ? MINOR >= 19 : MAJOR === 26 ? MINOR >= 1 : MAJOR > 26;
    expect(
      run(root, "./main.ts", [
        "--experimental-config-file=dev.config.json",
        "--experimental-default-config-file",
      ]),
    ).toContain(laterWins ? "where: prod.js\n" : "where: dev.js\n");
    expect(
      run(root, "./main.ts", [
        "--experimental-default-config-file",
        "--experimental-config-file=dev.config.json",
      ]),
    ).toContain("where: dev.js\n");
  });

  // With native addons off only the WASI binding loads (`NAPI_RS_FORCE_WASI`, the
  // `test-wasi` CI job).
  test.skipIf(process.env.NAPI_RS_FORCE_WASI !== "true")(
    "maps a request without `node-addons` where Node.js has addons off",
    () => {
      // `--no-addons`, its `--no_addons` spelling, and a configuration file's `addons`
      // where the running version reads it: `#dep` takes the branch Node.js takes.
      const root = fixture({
        "package.json": JSON.stringify({
          type: "commonjs",
          imports: { "#dep": { "node-addons": "./addon.js", default: "./fallback.js" } },
        }),
        "no-addons.json": JSON.stringify({ nodeOptions: { addons: false } }),
        "addon.js": 'exports.where = "addon.js";\n',
        "fallback.js": 'exports.where = "fallback.js";\n',
        "node.cjs": 'console.log("where:", require("#dep").where);\n',
        "main.ts": '// @ts-nocheck\nimport { where } from "#dep";\nconsole.log("where:", where);\n',
      });
      for (const args of [
        ["--no-addons"],
        ["--no_addons"],
        ["--experimental-config-file=no-addons.json"],
      ]) {
        const node = spawnSync(process.execPath, [...args, "node.cjs"], {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, NODE_OPTIONS: undefined },
        }).stdout;
        expect(node, args[0]).toMatch(/^where: /);
        expect(run(root, "./main.ts", args), args[0]).toContain(node);
      }
    },
  );

  test("loads a module with thousands of exports", () => {
    // `tsc` clears exports in chains of 50; one chain of all of them nests too deep.
    const exports = Array.from(
      { length: 5000 },
      (_, index) => `export const v${index} = ${index};\n`,
    );
    const root = fixture({
      "big.ts": exports.join(""),
      "main.ts": 'import { v4999 } from "./big";\nconsole.log("last:", typeof require, v4999);\n',
    });
    expect(run(root, "./main.ts")).toContain("last: function 4999\n");
  });

  test("maps a request with the conditions a resolve hook passes on", () => {
    // Node.js maps `#dep` to `dev.js` with the hook's `development` condition; the ES
    // module resolver maps it the same way, not to the default branch's `prod.ts`.
    const root = fixture({
      "package.json": JSON.stringify({
        type: "commonjs",
        imports: { "#dep": { development: "./dev.js", default: "./prod.js" } },
      }),
      "hook.mjs":
        'import { registerHooks } from "node:module";\n' +
        "registerHooks({\n" +
        "  resolve: (specifier, context, next) =>\n" +
        '    next(specifier, specifier === "#dep"\n' +
        '      ? { ...context, conditions: [...context.conditions, "development"] }\n' +
        "      : context),\n" +
        "});\n",
      "dev.js": 'exports.where = "dev.js";\n',
      "prod.ts": 'export const where: string = "prod.ts";\n',
      "main.ts": '// @ts-nocheck\nimport { where } from "#dep";\nconsole.log("where:", where);\n',
    });
    expect(run(root, "./main.ts", ["--import", "./hook.mjs"])).toContain("where: dev.js\n");
  });

  test("a path request into a package takes the ES module resolver's answer", () => {
    // `pkg` has no `main`: the ES module resolver finds `index.mjs`, Node.js `index.json`.
    // A package's compiled `lib.js` stays before its `lib.ts`, as it does for both.
    const root = fixture(
      {
        "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", version: "1.0.0" }),
        "node_modules/pkg/index.mjs": 'export const where = "pkg/index.mjs";\n',
        "node_modules/pkg/index.json": '{ "where": "pkg/index.json" }\n',
        "node_modules/pkg/lib.js": 'exports.where = "pkg/lib.js";\n',
        "node_modules/pkg/lib.ts": 'export const where = "pkg/lib.ts";\n',
        "main.ts":
          '// @ts-nocheck\nimport { where } from "./node_modules/pkg";\n' +
          'import { where as lib } from "./node_modules/pkg/lib";\n' +
          'console.log("where:", where, lib);\n',
      },
      { ...NODENEXT, allowJs: true, resolveJsonModule: true },
    );
    expect(run(root, "./main.ts")).toContain("where: pkg/index.mjs pkg/lib.js\n");
  });

  test("finds a package's source by its output's name from a compiled dependency", () => {
    // With the tsconfig named, `OXC_TRANSFORM_ALL` compiles `a` to CommonJS too.
    const root = fixture({
      "node_modules/a/package.json": JSON.stringify({
        name: "a",
        version: "1.0.0",
        type: "commonjs",
        main: "index.ts",
      }),
      "node_modules/a/index.ts":
        'import { feature } from "b/feature.js";\nexport const fromA = feature;\n',
      "node_modules/b/package.json": JSON.stringify({
        name: "b",
        version: "1.0.0",
        type: "commonjs",
      }),
      "node_modules/b/feature.ts": 'export const feature: string = "b/feature.ts";\n',
      "main.ts": 'import { fromA } from "a";\nconsole.log("feature:", fromA);\n',
    });
    const env = {
      OXC_TRANSFORM_ALL: "typescript",
      OXC_TSCONFIG_PATH: join(root, "tsconfig.json"),
    };
    expect(run(root, "./main.ts", [], env)).toContain("feature: b/feature.ts\n");
  });

  test("finds a missing output's source itself, not a file Node.js completes it to", () => {
    // Node.js would complete `./dep.ts` to `dep.ts.json`; `tsc` takes `dep.tsx`.
    const root = fixture(
      {
        "dep.tsx": 'export const where: string = "dep.tsx";\n',
        "dep.ts.json": '{ "where": "dep.ts.json" }\n',
        "main.ts": 'import { where } from "./dep.js";\nconsole.log("where:", where);\n',
      },
      { ...NODENEXT, jsx: "react-jsx" },
    );
    expect(run(root, "./main.ts")).toContain("where: dep.tsx\n");
  });

  test("keeps a file an ES module when a later assignment names a pattern's binding", () => {
    // `a` keeps the name the assignment gives it. An ES module importer, as Node.js 22.18
    // cannot `require()` this ES module from a file compiled to CommonJS.
    const root = fixture({
      "mod.ts":
        "export let [a = 1, b = a]: unknown[] = [];\na = () => 42;\nexport const seen = b;\n",
      "main.mts":
        'import { seen, a } from "./mod.js";\n' +
        'console.log("result:", seen, (a as { name: string }).name);\n',
    });
    expect(run(root, "./main.mts")).toContain("result: 1 a\n");
  });

  test("resolves an extensionless import in the ES module resolver's order", () => {
    // Node.js tries the registered extensions in its own order and finds `dep.jsx`;
    // the ES module resolver found `dep.ts` first.
    const root = fixture(
      {
        "dep.ts": 'export const where: string = "dep.ts";\n',
        "dep.tsx": 'export const where: string = "dep.tsx";\n',
        "dep.jsx": 'export const where = "dep.jsx";\n',
        "main.ts": 'import { where } from "./dep";\nconsole.log("where:", where);\n',
      },
      { ...NODENEXT, allowJs: true, jsx: "react-jsx" },
    );
    expect(run(root, "./main.ts")).toMatch(/^where: dep\.ts$/m);
  });

  test("publishes a `var` a block sets before its own declaration", () => {
    // `self.x` reads the export while the module runs: `1`, as under `tsc`.
    const root = fixture({
      "mod.ts":
        'import * as self from "./mod";\n' +
        "if (true) {\n  var x = 1;\n}\n" +
        "export { x };\n" +
        "export const seen = (self as { x?: number }).x;\n" +
        "var x: number;\n",
      "main.ts": 'import { seen } from "./mod";\nconsole.log("seen:", seen);\n',
    });
    expect(run(root, "./main.ts")).toContain("seen: 1\n");
  });

  test("publishes a `var` its own initializer sets", () => {
    // `self.x` reads the export while `x`'s initializer runs: `1`, as under `tsc`.
    const root = fixture({
      "mod.ts":
        'import * as self from "./mod";\n' +
        "export var x: number = ((x = 1), (self as { x?: number }).x as number);\n" +
        "export { x as alias };\n",
      "main.ts": 'import { x, alias } from "./mod";\nconsole.log("x:", x, alias);\n',
    });
    expect(run(root, "./main.ts")).toContain("x: 1 1\n");
  });

  test("calls a parenthesized export without a receiver, and keeps assigned names", () => {
    const root = fixture({
      "mod.ts":
        "function impl(this: unknown) {\n  return this === undefined;\n}\n" +
        "let f = impl;\nexport { f };\nf = impl;\nexport const seen = (f)();\n" +
        "let Handler: unknown;\nHandler = class {};\nexport { Handler };\n" +
        "export const name = (Handler as { name: string }).name;\n",
      "main.ts": 'import { seen, name } from "./mod";\nconsole.log("result:", seen, name);\n',
    });
    expect(run(root, "./main.ts")).toContain("result: true Handler\n");
  });

  test("resolves a package `imports` entry with the active conditions", () => {
    // Node.js picks `./dev.js` under `--conditions=development`, so its source is
    // `dev.ts`, not the `default` target's.
    const root = fixture({
      "package.json": JSON.stringify({
        ...JSON.parse(COMMONJS),
        imports: { "#value": { development: "./dev.js", default: "./prod.js" } },
      }),
      "dev.ts": 'export const value: string = "dev";\n',
      "prod.ts": 'export const value: string = "prod";\n',
      "main.ts": 'import { value } from "#value";\nconsole.log("value:", value);\n',
    });
    expect(run(root, "./main.ts")).toContain("value: prod");
    expect(run(root, "./main.ts", ["--conditions=development"])).toContain("value: dev");
  });

  test("resolves a compiled JavaScript file's extensionless import TypeScript first", () => {
    // As an ES module, `main.js` found `dep.ts` before `dep.js` beside it.
    const root = fixture(
      {
        "dep.js": 'exports.name = "js";\n',
        "dep.ts": 'export const name: string = "ts";\n',
        "main.js": 'import { name } from "./dep";\nconsole.log("name:", name);\n',
      },
      { ...NODENEXT, allowJs: true },
    );
    expect(run(root, "./main.js")).toContain("name: ts");
  });

  test("keeps a hand-written CommonJS file's extensionless require() on Node.js' order", () => {
    const root = fixture(
      {
        "dep.js": 'exports.name = "js";\n',
        "dep.ts": 'export const name: string = "ts";\n',
        "main.js": 'console.log("name:", require("./dep").name);\n',
      },
      { ...NODENEXT, allowJs: true },
    );
    expect(run(root, "./main.js")).toContain("name: js");
  });

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "loads a symlinked source once, whichever name reaches it",
    () => {
      const root = fixture({
        "real.ts": "export const object = {};\n",
        "alias.js": "exports.object = {};\n",
        "main.ts":
          'import { object as viaAlias } from "./alias.js";\n' +
          'import { object as viaReal } from "./real.ts";\n' +
          'console.log("same:", viaAlias === viaReal);\n',
      });
      symlinkSync("real.ts", join(root, "alias.ts"));
      expect(run(root, "./main.ts")).toContain("same: true");
    },
  );

  // Windows lets only elevated processes create file symlinks.
  test.skipIf(process.platform === "win32")(
    "finds the source beside a symlinked output, not beside its target",
    () => {
      const root = fixture({
        "build/real.js": 'exports.where = "build/real.js";\n',
        "alias.ts": 'export const where: string = "alias.ts";\n',
        "main.ts":
          'import { where } from "./alias.js";\n' +
          'import { where as extensionless } from "./alias";\n' +
          'console.log("where:", where, extensionless);\n',
      });
      symlinkSync(join("build", "real.js"), join(root, "alias.js"));
      expect(run(root, "./main.ts")).toContain("where: alias.ts alias.ts");
    },
  );
});
