import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { load, loadModule } from "@oxc-node/core";

import { cleanEnv, project, removeProjects, SYNC_HOOKS } from "./helpers/watch.js";

/**
 * The `load` hook used to have Node.js read each file, with a call from Rust back into JavaScript.
 * For an ES module it now reads the file first and calls Rust once. That holds only when Node.js
 * would do no more than read the file, and what a program sees has to stay the same.
 */
afterAll(removeProjects);

const CORE = new URL("../../core/", import.meta.url);

describe("loadModule", () => {
  const FILES = {
    "enum.ts": "export enum Answer { Value = 42 }\n",
    "plain.js": "export const value = 1;\n",
    "bom.ts": '\uFEFF#!/usr/bin/env node\nexport const value: string = "õ";\n',
    "a b#1.ts": "export const value: number = await 1;\n",
    "data.json": '{ "value": 1 }',
  };
  const root = project(FILES);

  test.each(Object.entries(FILES))("returns the code of `load` for %s", (name, text) => {
    const url = `${pathToFileURL(join(root, name)).href}?query#hash`;
    const loaded = load(
      url,
      { format: "module", importAttributes: {} },
      () => ({ format: "module", source: Buffer.from(text) }),
      "helpers",
    );
    for (const source of [text, Buffer.from(text)]) {
      expect(loaded).toEqual({
        format: "module",
        source: loadModule(url, source, "helpers"),
        responseURL: url,
      });
    }
  });
});

describe.runIf(SYNC_HOOKS)("the file of an ES module", () => {
  const LOADER = `import { createRequire } from "node:module";
import { createTaggedHelpers, installRequire, registerInThread } from ${JSON.stringify(new URL("loader.mjs", CORE).href)};

const require = createRequire(${JSON.stringify(new URL("register.mjs", CORE).href)});
const binding = require("./index.js");
const calls = [];
const record = (name) => (url, ...rest) => {
  if (url.includes("/dep.")) calls.push(name);
  return binding[name](url, ...rest);
};
const options = {
  addHook: require("pirates").addHook,
  binding: { ...binding, load: record("load"), loadModule: record("loadModule") },
  helpers: createTaggedHelpers(binding),
  hookModule: { specifier: "@oxc-node/core/esm", parentURL: import.meta.url },
  runsLast: true,
};
installRequire(options);
registerInThread(options);
process.on("exit", () => console.log(calls.join()));
`;

  function run(main: string, files: Record<string, string> = {}): string {
    const cwd = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "loader.mjs": LOADER,
      "main.ts": main,
      "dep.ts": 'export const value: string = "dep";\n',
      ...files,
    });
    const args = ["--no-warnings", "--import", "./loader.mjs", "./main.ts"];
    const result = spawnSync(process.execPath, args, {
      cwd,
      env: cleanEnv(),
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout.replaceAll("\r\n", "\n");
  }

  test("takes one call", () => {
    const main = 'import { value } from "./dep.ts";\nconsole.log(value);\n';
    expect(run(main)).toBe("dep\nloadModule\n");
  });

  test("goes to `load` when it does not compile", () => {
    const main = 'await import("./dep.ts").catch((error) => console.log(error.message));\n';
    const stdout = run(main, { "dep.ts": "export const = 1;\n" });
    expect(stdout).toContain("dep.ts");
    expect(stdout).toMatch(/\nloadModule,load\n$/);
  });

  test("goes to `load` when it cannot be read", () => {
    const main =
      'import { registerHooks } from "node:module";\n' +
      'const found = { url: import.meta.resolve("./dep.none"), format: "module" };\n' +
      "registerHooks({\n" +
      "  resolve: (specifier, context, nextResolve) =>\n" +
      '    specifier === "none" ? { ...found, shortCircuit: true } : nextResolve(specifier, context),\n' +
      "});\n" +
      'await import("none" as string).catch((error) => console.log(error.code));\n';
    expect(run(main)).toBe("ENOENT\nload\n");
  });

  // A test can replace the function, to import another source than the file has.
  test.each(["source", "Buffer.from(source)"])("is what `fs` returns: %s", (result) => {
    const main =
      'import fs from "node:fs";\n' +
      "const source = 'export const value: string = \"mock\";';\n" +
      "const { readFileSync } = fs;\n" +
      "(fs as any).readFileSync = (path: any, options: any) =>\n" +
      `  String(path).endsWith("/dep.ts") ? ${result} : readFileSync(path, options);\n` +
      'console.log((await import("./dep.ts")).value);\n';
    expect(run(main)).toBe("mock\nloadModule\n");
  });

  test("goes to Node.js with import attributes", () => {
    const main =
      'await import("./dep.js", { with: { type: "json" } }).catch((e) => console.log(e.code));\n';
    const stdout = run(main, { "dep.js": "export const value = 1;\n" });
    expect(stdout).toBe("ERR_IMPORT_ATTRIBUTE_TYPE_INCOMPATIBLE\nload\n");
  });

  test("is not read when a hook has the source", () => {
    const main =
      'import { registerHooks } from "node:module";\n' +
      "const source = 'export const value: string = \"hook\";';\n" +
      "registerHooks({\n" +
      "  load: (url, context, nextLoad) =>\n" +
      '    nextLoad(url, url.endsWith("/dep.ts") ? ({ ...context, source } as any) : context),\n' +
      "});\n" +
      'console.log((await import("./dep.ts")).value);\n';
    expect(run(main)).toBe("hook\nload\n");
  });

  test("goes to `load` in a package", () => {
    const files = {
      "node_modules/pkg/package.json": JSON.stringify({ type: "module", exports: "./dep.js" }),
      "node_modules/pkg/dep.js": 'export const value = "pkg";\n',
    };
    expect(run('import { value } from "pkg";\nconsole.log(value);\n', files)).toBe("pkg\nload\n");
  });

  // The WASI binding needs more permissions.
  test.skipIf(process.env.NAPI_RS_FORCE_WASI === "true")("is refused by --permission", () => {
    const cwd = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "main.ts": 'await import("./dep.ts").catch((error) => console.log(error.code));\n',
      "dep.ts": 'export const value: string = "dep";\n',
    });
    const repository = fileURLToPath(new URL("../../", CORE));
    const readable = [repository, join(cwd, "main.ts"), join(cwd, "package.json")];
    const args = [
      "--no-warnings",
      "--permission",
      "--allow-addons",
      ...readable.map((path) => `--allow-fs-read=${path}`),
      "--import",
      new URL("register.mjs", CORE).href,
      "./main.ts",
    ];
    const result = spawnSync(process.execPath, args, {
      cwd,
      env: cleanEnv(),
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(result.stdout, result.stderr).toBe("ERR_ACCESS_DENIED\n");
  });
});
