import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * A `.ts` or `.js` file inside a `"type": "commonjs"` package is reported as
 * `format: "commonjs"`, but oxc-node has no ESM-to-CommonJS downlevel: the module
 * transform only rewrites TypeScript's `import =` / `export =`. A file that actually
 * contains ESM syntax therefore reaches Node.js with its `import` / `export`
 * declarations intact, and Node.js cannot run it as CommonJS:
 *
 * - as an entry point, compilation detects ESM and retries through `require(esm)`,
 *   which is a self-cycle: `ERR_REQUIRE_CYCLE_MODULE`;
 * - as an imported module, `cjs-module-lexer` sees no CommonJS exports, so every
 *   named import fails with `does not provide an export named ...`.
 *
 * Node.js already runs such files as ES modules when they are `require()`d (the
 * retry succeeds when nothing cycles), so the loader says "module" outright for a
 * file that parses as one — same outcome, without detouring through the retry.
 */
const CORE = dirname(fileURLToPath(new URL("../../core/register.mjs", import.meta.url)));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-cjs-esm-"));
  roots.push(root);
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

function run(root: string, entry: string): string {
  const result = spawnSync(
    process.execPath,
    // A bare specifier resolves through the symlinked node_modules on every
    // platform, Windows included — an absolute path would not parse as a URL.
    ["--import", "@oxc-node/core/register", entry],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: undefined,
        OXC_LOG: undefined,
        TS_NODE_PROJECT: undefined,
        OXC_TSCONFIG_PATH: undefined,
      },
      timeout: 30_000,
    },
  );
  const output = `${result.stdout}${result.stderr}`;
  expect(result.error, result.error?.message).toBeFalsy();
  expect(result.status, output).toBe(0);
  return output;
}

const COMMONJS = JSON.stringify({ name: "fx", private: true, type: "commonjs" });

describe("a CommonJS package", () => {
  test("an extensionless entry point with ESM syntax runs as an ES module (#828)", () => {
    // Same treatment as the .ts/.js tests in this block: the file is reported
    // "commonjs" and syntax-detection flips it. Plain Node.js is inconsistent
    // here (a `require()` of the file succeeds on v24 but the file fails to
    // parse on v26); the loader follows its .js precedent instead.
    const root = fixture({
      "package.json": COMMONJS,
      "bin/tool": [
        'import { basename } from "node:path";',
        'console.log("tool:", typeof require === "undefined" ? "module" : "commonjs", basename(import.meta.filename));',
      ].join("\n"),
    });
    expect(run(root, "./bin/tool")).toContain("tool: module tool");
  });

  test("an entry point with ESM syntax runs as an ES module", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "entry.ts": [
        'import { readFileSync } from "node:fs";',
        "export {};",
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs");',
        'console.log("fs:", typeof readFileSync);',
      ].join("\n"),
    });
    const output = run(root, "./entry.ts");
    expect(output).toContain("format: module");
    expect(output).toContain("fs: function");
  });

  test("an imported module keeps its named exports", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "cjs/package.json": COMMONJS,
      // Reported as CommonJS, but nothing downlevels the `export`, so a CommonJS
      // reading of it has no named exports at all.
      "cjs/dep.ts": 'export const dep = "dep-ok";\n',
      "entry.ts": ['import { dep } from "./cjs/dep.ts";', 'console.log("dep:", dep);'].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("dep: dep-ok");
  });

  test("top-level await in an ESM-syntax file runs", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "entry.ts": [
        'import { setTimeout } from "node:timers/promises";',
        "await setTimeout(1);",
        'console.log("tla: ok");',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("tla: ok");
  });

  test("top-level await without any import/export is still module syntax", () => {
    // Node.js's own detection counts top-level await as module syntax; the file only
    // parses as a module, so it must flip rather than hit the CommonJS machinery, which
    // rejects it (`await is only valid in async functions ...`).
    const root = fixture({
      "package.json": COMMONJS,
      "entry.ts": [
        "await new Promise(resolve => setTimeout(resolve, 1));",
        'console.log("tla-only: ok");',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("tla-only: ok");
  });

  test("top-level `for await` is module syntax too", () => {
    // The unambiguous parse cannot resolve this one to a module on its own — the
    // module-mode retry is what catches it.
    const root = fixture({
      "package.json": COMMONJS,
      "entry.ts": [
        "for await (const value of [1, 2]) {",
        '  console.log("for-await:", value);',
        "}",
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("for-await: 2");
  });

  test("an imported top-level-await module without import/export runs", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "cjs/package.json": COMMONJS,
      "cjs/dep.ts": [
        "await new Promise(resolve => setTimeout(resolve, 1));",
        'globalThis.__tlaDep = "tla-dep-ok";',
      ].join("\n"),
      "entry.ts": [
        'await import("./cjs/dep.ts");',
        'console.log("tla-dep:", (globalThis as Record<string, any>).__tlaDep);',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("tla-dep: tla-dep-ok");
  });

  test("a .js file with ESM syntax runs as an ES module", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "entry.js": [
        'import { readFileSync } from "node:fs";',
        'console.log("js format:", typeof require === "undefined" ? "module" : "commonjs");',
        'console.log("fs:", typeof readFileSync);',
      ].join("\n"),
    });
    const output = run(root, "./entry.js");
    expect(output).toContain("js format: module");
    expect(output).toContain("fs: function");
  });

  test("a file without module syntax still runs as CommonJS", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "entry.ts": [
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs");',
        'console.log("exports:", typeof module !== "undefined" ? typeof module.exports : "n/a");',
      ].join("\n"),
    });
    const output = run(root, "./entry.ts");
    expect(output).toContain("format: commonjs");
    expect(output).toContain("exports: object");
  });

  test("`export =` still compiles to module.exports", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "legacy.ts": "const x = 42;\nexport = x;\n",
      // No ESM syntax anywhere, so both files stay CommonJS end to end.
      "entry.ts": ['const x = require("./legacy.ts");', 'console.log("export=:", x);'].join("\n"),
      // `export =` is TypeScript's CommonJS construct, not ESM syntax: imported through
      // the ESM loader it must stay CommonJS and arrive through the default interop.
      "consumer.mts": ['import x from "./legacy.ts";', 'console.log("export= esm:", x);'].join(
        "\n",
      ),
    });
    expect(run(root, "./entry.ts")).toContain("export=: 42");
    expect(run(root, "./consumer.mts")).toContain("export= esm: 42");
  });

  test("an import with a query string is still recognised", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "dep.ts": 'export const dep = "query-ok";\n',
      "entry.ts": ['import { dep } from "./dep.ts?v=1";', 'console.log("query:", dep);'].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("query: query-ok");
  });

  test("a file whose only module syntax is import.meta runs as an ES module", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "entry.js": 'console.log("meta:", import.meta.url.startsWith("file:"));\n',
    });
    expect(run(root, "./entry.js")).toContain("meta: true");
  });

  test.each([
    ["an entry point", "./types-only.ts"],
    ["an import", "./entry.mts"],
    ["require()", "./main.cjs"],
  ])("a file whose only module syntax is type-only stays CommonJS as %s", (_path, entry) => {
    // Type erasure leaves no module syntax behind, so Node.js' type stripping runs such a
    // file as CommonJS. oxc resolves it to a module, and compiled as one it would get an
    // empty `export {}` that would make Node.js run it without `require` or `module`.
    const root = fixture({
      "package.json": COMMONJS,
      "types.ts": "export type Count = number;\n",
      "types-only.ts": [
        'import type { Count } from "./types";',
        "type Doubled = Count;",
        "export type { Doubled };",
        'export type { Count as Total } from "./types";',
        'export type * from "./types";',
        "export type Tripled = Count;",
        "export interface Box {",
        "  count: Count;",
        "}",
        "export default interface Shape {",
        "  sides: number;",
        "}",
        "export declare const declared: number;",
        "export declare function measure(box: Box): Count;",
        "export declare class Holder {",
        "  value: Count;",
        "}",
        "export declare enum Mode {",
        "  On,",
        "}",
        "export declare namespace Shapes {",
        "  const corners: number;",
        "}",
        'const os = require("node:os");',
        "const box: Box = { count: 2 };",
        'console.log("ts format:", typeof module === "undefined" ? "module" : "commonjs", typeof os.platform);',
        "module.exports = box;",
      ].join("\n"),
      "entry.mts": 'import box from "./types-only.ts";\nconsole.log("count:", box.count);\n',
      "main.cjs": 'console.log("count:", require("./types-only.ts").count);\n',
    });
    const output = run(root, entry);
    expect(output).toContain("ts format: commonjs function");
    if (entry !== "./types-only.ts") {
      expect(output).toContain("count: 2");
    }
  });

  test("a file whose only module syntax is type-only is CommonJS in a package without a type", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "entry.ts": [
        'const os = require("node:os");',
        "export type Platform = string;",
        "const platform: Platform = os.platform();",
        'console.log("format:", typeof module === "undefined" ? "module" : "commonjs", typeof platform);',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("format: commonjs string");
  });

  test("a type-only import beside `export =` stays CommonJS", () => {
    // The type-only import used to make the file an ES module, where `export =` is a
    // transform error (TS1203).
    const root = fixture({
      "package.json": COMMONJS,
      "types.ts": "export type Count = number;\n",
      "counter.ts": [
        'import type { Count } from "./types";',
        "const count: Count = 2;",
        "export = { count };",
      ].join("\n"),
      "main.cjs": 'console.log("count:", require("./counter.ts").count);\n',
    });
    expect(run(root, "./main.cjs")).toContain("count: 2");
  });

  test.each([
    ["an inline `type` specifier", 'import { type Count as Total } from "./types";'],
    ["a value export", "export const one = 1;"],
    ["`import.meta`", "const url: string = import.meta.url;"],
    ["top-level await", "await Promise.resolve();"],
    ["an enum", "export enum Mode { On }"],
    ["a class", "export class Holder {}"],
    ["a function", "export function measure(): number { return 1; }"],
    ["a namespace with a value", "export namespace Shapes { export const corners = 4; }"],
  ])("a type-only import beside %s still runs as an ES module", (_what, line) => {
    // Each of these is module syntax that type erasure leaves behind: an inline `type`
    // specifier leaves `import {} from "./types"`, and an exported enum, class, function
    // or namespace with a value is code unless it is `declare`d.
    const root = fixture({
      "package.json": COMMONJS,
      "types.ts": "export type Count = number;\n",
      "entry.ts": [
        'import type { Count } from "./types";',
        line,
        "const n: Count = 1;",
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs", n);',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("format: module 1");
  });

  test.each([
    ["`const __dirname`", 'const __dirname = "/x";', "module"],
    ["`class module`", "class module {}", "module"],
    ["a destructured `require`", "const { a: require } = { a: 1 };", "module"],
    ["`var exports`", "var exports = 1;", "commonjs"],
  ])("a type-only file that redeclares %s runs as Node.js runs it", (_what, line, format) => {
    // Run as CommonJS, a `let`/`const`/`class` binding of a name the wrapper binds is a
    // redeclaration error, so Node.js' syntax detection runs the file as an ES module.
    // `var` may redeclare it, so that file stays CommonJS.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "entry.ts": [
        "export type Count = number;",
        line,
        'console.log("format:", typeof require === "function" ? "commonjs" : "module");',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain(`format: ${format}`);
  });

  test.each([
    ["a `.mts` file", COMMONJS, "types-only.mts"],
    [
      "a `.ts` file in a module package",
      JSON.stringify({ name: "fx", private: true, type: "module" }),
      "types-only.ts",
    ],
  ])("%s whose only module syntax is type-only stays an ES module", (_what, pkg, file) => {
    // The `pirates` hook compiles every `require()`d file without saying whether it is an
    // ES module, but Node.js runs these as ES modules however they are loaded. Compiled
    // as CommonJS for `require()`, the file would run a second time when imported.
    const root = fixture({
      "package.json": pkg,
      [file]: [
        "export type Count = number;",
        "globalThis.runs = (globalThis.runs ?? 0) + 1;",
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs");',
      ].join("\n"),
      "main.cjs": `require("./${file}");\nimport("./${file}").then(() => console.log("runs:", globalThis.runs));\n`,
    });
    const output = run(root, "./main.cjs");
    expect(output).toContain("format: module");
    expect(output).not.toContain("format: commonjs");
    expect(output).toContain("runs: 1");
  });

  test("a type-only file stays an ES module when require()d under an ES tsconfig `module`", () => {
    // The resolve hook reports a `.ts` file as an ES module under `module: esnext`, so
    // `require()` must not compile it as CommonJS, or the file would run twice.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "esnext" } }),
      "types-only.ts": [
        "export type Count = number;",
        "globalThis.runs = (globalThis.runs ?? 0) + 1;",
        'console.log("format:", typeof require === "undefined" ? "module" : "commonjs");',
      ].join("\n"),
      "main.cjs":
        'require("./types-only.ts");\nimport("./types-only.ts").then(() => console.log("runs:", globalThis.runs));\n',
    });
    const output = run(root, "./main.cjs");
    expect(output).not.toContain("format: commonjs");
    expect(output).toContain("runs: 1");
  });

  test.each([
    ["stays an ES module", "", "format: module"],
    [
      "beside `import x = require()` stays CommonJS",
      'import os = require("node:os");\nos.type();',
      "format: commonjs",
    ],
  ])("a require()d file whose import is erased %s", (_what, line, expected) => {
    // Without the import, the code has no module syntax left. `import` runs the first file
    // as an ES module, so `require()` has to as well. The second one needs the wrapper.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "entry.ts": [
        'import { type Stats } from "node:fs";',
        line,
        'console.log("format:", typeof require === "function" ? "commonjs" : "module");',
      ].join("\n"),
      "main.cjs": 'require("./entry.ts");\n',
    });
    expect(run(root, "./main.cjs")).toContain(expected);
  });

  test.each([
    ["beside top-level await runs as an ES module", "await Promise.resolve();", "format: module"],
    ["beside `require` stays CommonJS", 'require("node:os");', "format: commonjs"],
  ])("a type-only file with an `import C = N.C` alias %s", (_what, line, expected) => {
    // An alias compiles to a plain binding, not to `require()`, so unlike
    // `import x = require()` it does not hold the file to CommonJS.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "entry.ts": [
        'import type { Stats } from "node:fs";',
        "namespace Shapes {",
        "  export class Box {}",
        "}",
        "import Box = Shapes.Box;",
        line,
        'console.log("format:", typeof require === "function" ? "commonjs" : "module", typeof Box);',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain(`${expected} function`);
  });

  test("the importer runs a type-only file as CommonJS with its helpers under an ES tsconfig `module`", () => {
    // The importer decides from syntax and `package.json` alone, whatever the tsconfig
    // says, so the helper the decorator needs must be `require()`d, not imported.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { module: "esnext", experimentalDecorators: true },
      }),
      "types-only.ts": [
        'import type { Stats } from "node:fs";',
        "function noop(_target: object, _key: string) {}",
        "class Box {",
        "  @noop count = 1;",
        "}",
        "module.exports = { count: new Box().count };",
      ].join("\n"),
      "main.mjs": [
        'import { createImporter } from "@oxc-node/core/importer";',
        'const box = await createImporter(import.meta.url).import("./types-only.ts", { default: true });',
        'console.log("count:", box.count);',
      ].join("\n"),
    });
    expect(run(root, "./main.mjs")).toContain("count: 1");
  });

  test.each([
    ["alone stays CommonJS", "", "format: commonjs"],
    ["beside top-level await runs as an ES module", "await Promise.resolve();", "format: module"],
  ])("`import type X = require()` %s", (_what, line, expected) => {
    // `import type X = require()` is erased with the types, so it is no CommonJS
    // construct, and top-level await still makes the file an ES module.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "entry.ts": [
        'import type FS = require("node:fs");',
        line,
        'console.log("format:", typeof require === "function" ? "commonjs" : "module");',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain(expected);
  });

  test.each([
    ["a.ts", 'import type { X } from "./x";\nmodule.exports = 1;\n', false],
    ["b.ts", 'import { type X } from "./x";\nmodule.exports = 1;\n', true],
    ["c.mts", 'import type { X } from "./x";\nconsole.log(1);\n', true],
  ])(
    "`transform()` of %s keeps `export {}` only when Node.js runs it as an ES module",
    (file, source, keeps) => {
      // The public API compiles a file whose only module syntax is type-only as CommonJS
      // too, unless Node.js runs it as an ES module whatever its syntax.
      const root = fixture({
        "package.json": JSON.stringify({ name: "fx", private: true }),
        [file]: source,
        "dump.mjs": [
          'import { readFileSync } from "node:fs";',
          'import { transform } from "@oxc-node/core";',
          `const file = ${JSON.stringify(file)};`,
          'console.log(transform(file, readFileSync(file, "utf8")).source());',
        ].join("\n"),
      });
      expect(/export\s*\{\s*\}/.test(run(root, "./dump.mjs"))).toBe(keeps);
    },
  );

  test("`require()` completes an extensionless TypeScript specifier", () => {
    // `module.registerHooks()` routes `require()` through the resolve hook, where
    // `nextResolve` is Node.js' CommonJS resolver — and that resolver only completes
    // `./dep` to `./dep.ts`, or `./sub` to `./sub/index.ts`, for extensions present in
    // `Module._extensions`. The `pirates` hook is what puts them there, so dropping it
    // makes both requires below fail with MODULE_NOT_FOUND, which nothing else here
    // would catch.
    const root = fixture({
      "package.json": COMMONJS,
      // Type annotations, so the files cannot run at all unless they were transformed.
      "dep.ts": 'const value: string = "dep-ok";\nexports.dep = value;\n',
      "sub/index.ts": 'const value: string = "sub-ok";\nexports.sub = value;\n',
      "entry.ts": [
        'const { dep } = require("./dep");',
        'const { sub } = require("./sub");',
        'console.log("require:", dep, sub);',
      ].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("require: dep-ok sub-ok");
  });

  test("an extensionless entry point with ESM syntax runs as an ES module (#828)", () => {
    // No "type" field at all, so the resolve hook reports "commonjs" and Node.js
    // compiled the file as CommonJS — its detection then retried the entry through
    // `require(esm)`, a self-cycle: ERR_REQUIRE_CYCLE_MODULE.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "bin/tool": [
        'import { basename } from "node:path";',
        'console.log("tool:", typeof require === "undefined" ? "module" : "commonjs", basename(import.meta.filename));',
      ].join("\n"),
    });
    expect(run(root, "./bin/tool")).toContain("tool: module tool");
  });

  test("an imported extensionless module keeps its named exports (#828)", () => {
    // Reported as "commonjs", the `export` survived into a CommonJS file, where
    // `cjs-module-lexer` finds no named exports for the import to bind.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "bin/dep": 'export const dep = "dep-ok";\n',
      "entry.ts": ['import { dep } from "./bin/dep";', 'console.log("dep:", dep);'].join("\n"),
    });
    expect(run(root, "./entry.ts")).toContain("dep: dep-ok");
  });
});

/**
 * tsc (`module: nodenext`) and tsx compile a `.cts` file's `import`/`export` to CommonJS,
 * but oxc has no ESM-to-CommonJS transform. Before #811 such a file failed differently on
 * every load path: `ERR_REQUIRE_CYCLE_MODULE` as an entry point, no named exports when
 * imported, and `require is not defined in ES module scope` from the injected helpers
 * when `require()`d. Every path now reports one error that says what to do instead.
 */
describe("a .cts file with module syntax (#811)", () => {
  const CTS_ERROR = "a `.cts` file is CommonJS, but this one uses ES module syntax";
  // With no tsconfig the class field is lowered through a runtime helper, which is what
  // broke `require()`: the helper was `require()`d inside an ES module.
  const BOTH = [
    "class Counter {",
    "  count = 1;",
    "}",
    "export function describe(): number {",
    "  return new Counter().count;",
    "}",
  ].join("\n");

  function runFailing(root: string, entry: string): string {
    const result = spawnSync(process.execPath, ["--import", "@oxc-node/core/register", entry], {
      cwd: root,
      encoding: "utf8",
      env: { ...process.env, NODE_OPTIONS: undefined, OXC_LOG: undefined },
      timeout: 30_000,
    });
    const output = `${result.stdout}${result.stderr}`;
    expect(result.error, result.error?.message).toBeFalsy();
    expect(result.status, output).not.toBe(0);
    return output;
  }

  test.each([
    ["module", "an entry point", "./both.cts"],
    ["module", "an import", "./import.ts"],
    ["module", "createRequire() from an ES module", "./require.ts"],
    ["commonjs", "an entry point", "./both.cts"],
    ["commonjs", "an import", "./import.mts"],
    ["commonjs", "require() from a CommonJS file", "./main.cjs"],
  ])("is rejected with one error in a %s package through %s", (type, _path, entry) => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type }),
      "both.cts": BOTH,
      "import.ts": 'import { describe } from "./both.cts";\nconsole.log("result:", describe());\n',
      "import.mts": 'import { describe } from "./both.cts";\nconsole.log("result:", describe());\n',
      "require.ts": [
        'import { createRequire } from "node:module";',
        'const { describe } = createRequire(import.meta.url)("./both.cts");',
        'console.log("result:", describe());',
      ].join("\n"),
      "main.cjs": 'console.log("result:", require("./both.cts").describe());\n',
    });
    const output = runFailing(root, entry);
    expect(output).toContain(CTS_ERROR);
    expect(output).not.toContain("result:");
  });

  test("a file whose only module syntax is import.meta gets the same error", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "entry.cts": 'console.log("meta:", import.meta.url);\n',
    });
    expect(runFailing(root, "./entry.cts")).toContain(CTS_ERROR);
  });

  test("CommonJS syntax still runs as CommonJS", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "legacy.cts": [
        "class Counter {",
        "  count = 1;",
        "}",
        'import fs = require("node:fs");',
        'console.log("cts format:", typeof require === "undefined" ? "module" : "commonjs");',
        "export = { count: new Counter().count, fs: typeof fs.readFileSync };",
      ].join("\n"),
      "entry.ts": [
        'import legacy from "./legacy.cts";',
        'console.log("legacy:", legacy.count, legacy.fs);',
      ].join("\n"),
    });
    const output = run(root, "./entry.ts");
    expect(output).toContain("cts format: commonjs");
    expect(output).toContain("legacy: 1 function");
  });

  test.each([
    ["an entry point", "./types-only.cts"],
    ["an import", "./entry.mts"],
    ["require()", "./main.cjs"],
  ])(
    "type-only imports and exports are erased and the file stays CommonJS as %s",
    (_path, entry) => {
      // TypeScript allows type-only module syntax in a CommonJS file. The transform used to
      // replace it with an empty `export {}`, which made Node.js run the file as an ES
      // module, without `module` or `require`.
      const root = fixture({
        "package.json": COMMONJS,
        "types.ts": "export type Count = number;\n",
        "types-only.cts": [
          'import type { Count } from "./types";',
          "export type Doubled = Count;",
          "export interface Box {",
          "  count: Count;",
          "}",
          "const box: Box = { count: 2 };",
          'console.log("cts format:", typeof require === "undefined" ? "module" : "commonjs");',
          "module.exports = box;",
        ].join("\n"),
        "entry.mts": 'import box from "./types-only.cts";\nconsole.log("count:", box.count);\n',
        "main.cjs": 'console.log("count:", require("./types-only.cts").count);\n',
      });
      const output = run(root, entry);
      expect(output).toContain("cts format: commonjs");
      if (entry !== "./types-only.cts") {
        expect(output).toContain("count: 2");
      }
    },
  );
});
