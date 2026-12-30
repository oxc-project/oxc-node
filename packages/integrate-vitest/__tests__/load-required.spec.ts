import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { OxcTransformer, setImportGlob } from "@oxc-node/core";

import { cleanEnv, project, removeProjects, SYNC_HOOKS } from "./helpers/watch.js";

/**
 * Node.js used to read each file that `require()` loads and give it to the hook of `pirates`, which
 * gave it to Rust. For a TypeScript file, Rust now reads the file itself, in one call. That holds
 * only when the hook gets just what the file has, and what a program sees has to stay the same.
 * `load-module.spec.ts` has the same tests for ES modules.
 */
afterAll(removeProjects);

const CORE = new URL("../../core/", import.meta.url);

describe("loadForRequire", () => {
  const FILES = {
    "enum.ts": "export enum Answer { Value = 42 }\n",
    "plain.js": "exports.value = 1;\n",
    "bom.ts": '\uFEFF#!/usr/bin/env node\nexport const value: string = "õ";\n',
    "a b#1.ts": "export const value: number = 1;\n",
    "compiled.ts":
      "exports.value = 1;\n//# sourceMappingURL=data:application/json,{}\n// Compiled by @oxc-node/core",
  };
  const root = project(FILES);
  const transformer = new OxcTransformer(root, "helpers");

  test.each(Object.keys(FILES))("returns the code of `transformForRequire` for %s", (name) => {
    const path = join(root, name);
    const { code, map } = transformer.transformForRequire(path, readFileSync(path, "utf8"));
    const inline = map
      ? `\n//# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(map).toString("base64")}`
      : "";
    expect(transformer.loadForRequire(path)).toBe(code + inline);
  });

  test("reads a relative path from the working directory of the transformer", () => {
    // From the one of this process, the path names the first file or none.
    const source = 'exports.files = import.meta.glob("./*.ts");\n';
    const cwd = project({
      "dep.ts": "exports.wrong = 1;\n",
      "app/dep.ts": source,
      "app/other.ts": "",
    });
    const relative = new OxcTransformer(join(cwd, "app"), "helpers");
    setImportGlob(true);
    const previous = process.cwd();
    process.chdir(cwd);
    try {
      const code = relative.loadForRequire("dep.ts");
      expect(code).toContain("./other.ts");
      expect(code).toContain(relative.transformForRequire("dep.ts", source).code);
    } finally {
      process.chdir(previous);
      setImportGlob(false);
    }
  });

  test("returns nothing for a file that it cannot read", () => {
    expect(transformer.loadForRequire(join(root, "none.ts"))).toBeNull();
  });
});

describe.runIf(SYNC_HOOKS)("the file that `require()` loads", () => {
  const LOADER = `import { createRequire } from "node:module";
import { createTaggedHelpers, installRequire, registerInThread } from ${JSON.stringify(new URL("loader.mjs", CORE).href)};

const require = createRequire(${JSON.stringify(new URL("register.mjs", CORE).href)});
const binding = require("./index.js");
const calls = [];
const record = (name, path) => {
  if (/dep[^\\\\/]*$/.test(path)) calls.push(name);
};
class Transformer extends binding.OxcTransformer {
  loadForRequire(path) {
    record("loadForRequire", path);
    return super.loadForRequire(path);
  }
  transformForRequire(path, source) {
    record("transformForRequire", path);
    return super.transformForRequire(path, source);
  }
}
const options = {
  addHook: require("pirates").addHook,
  binding: { ...binding, OxcTransformer: Transformer },
  helpers: createTaggedHelpers(binding),
  hookModule: { specifier: "@oxc-node/core/esm", parentURL: import.meta.url },
  runsLast: true,
};
installRequire(options);
registerInThread(options);
process.on("exit", () => console.log(calls.join()));
`;
  const REQUIRE = 'const { value } = require("./dep.ts");\nconsole.log(value);\n';
  const CATCH = 'try { require("./dep.ts"); } catch (error: any) { console.log(error.code); }\n';

  function run(
    main: string,
    files: Record<string, string> = { "dep.ts": 'export const value: string = "dep";\n' },
  ): string {
    const cwd = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "loader.mjs": LOADER,
      "main.ts": main,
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

  test.each(["dep.ts", "dep.cts", "dep.tsx", "dep.jsx", "dep õ 1.ts", "dep.test.ts"])(
    "takes one call: %s",
    (name) => {
      const files = { [name]: 'exports.value = "one";\n' };
      const main = `console.log(require(${JSON.stringify(`./${name}`)}).value);\n`;
      expect(run(main, files)).toBe("one\nloadForRequire\n");
    },
  );

  test("keeps its position in an error", () => {
    const files = {
      "dep.ts": 'interface Unused {\n  a: string;\n}\n\nexport const value = null!["x"];\n',
    };
    const main = `try { require("./dep.ts"); } catch (error: any) {
  console.log(/dep\\.ts:(\\d+)/.exec(error.stack)![1]);
}
`;
    expect(run(main, files)).toBe("5\nloadForRequire\n");
  });

  test.each([
    ["top-level await", "export const value: number = await 1;\n"],
    ["a syntax error", "export const = 1;\n"],
  ])("does not hide the `require()` call when it has %s", (_name, source) => {
    const main =
      "\n" +
      "try {\n" +
      '  require("./dep.ts");\n' +
      "} catch (error: any) {\n" +
      "  console.log(/main\\.ts:\\d+/.exec(error.stack)?.[0]);\n" +
      "}\n";
    expect(run(main, { "dep.ts": source })).toBe("main.ts:3\nloadForRequire\n");
  });

  test("is read once when it does not compile", () => {
    const main =
      'try { require("./dep.ts"); } catch (error: any) { console.log(error.message); }\n';
    const stdout = run(main, { "dep.ts": "export const = 1;\n" });
    expect(stdout).toContain("dep.ts");
    expect(stdout).toMatch(/\nloadForRequire\n$/);
  });

  test("keeps the error code for top-level await", () => {
    const files = { "dep.ts": "export const value: number = await 1;\n" };
    expect(run(CATCH, files)).toBe("ERR_REQUIRE_ASYNC_MODULE\nloadForRequire\n");
  });

  // Node.js can look for the names that a JavaScript file exports.
  test("goes to the hook of `pirates` if it is JavaScript", () => {
    const files = { "dep.js": 'exports.value = "js";\n' };
    expect(run('console.log(require("./dep.js").value);\n', files)).toBe(
      "js\ntransformForRequire\n",
    );
  });

  test("is what `fs` returns", () => {
    const main =
      'const fs = require("node:fs");\n' +
      "const { readFileSync } = fs;\n" +
      "fs.readFileSync = (path: any, options: any) =>\n" +
      '  String(path).endsWith("dep.ts") ? \'export const value: string = "mock";\' : readFileSync(path, options);\n';
    expect(run(main + REQUIRE)).toBe("mock\ntransformForRequire\n");
  });

  test("is read by Node.js while `mock-fs` is active", () => {
    const main = 'require("node:fs").createWriteStream = () => {};\n';
    expect(run(main + REQUIRE)).toBe("dep\ntransformForRequire\n");
  });

  test("is seen by a `load` hook of the program", () => {
    const main =
      'const { registerHooks } = require("node:module");\n' +
      "registerHooks({\n" +
      "  load(url: string, context: any, nextLoad: any) {\n" +
      "    const loaded = nextLoad(url, context);\n" +
      '    return url.endsWith("/dep.ts")\n' +
      "      ? { ...loaded, source: String(loaded.source).replace(': string = \"dep\"', ': string = \"hook\"') }\n" +
      "      : loaded;\n" +
      "  },\n" +
      "});\n";
    expect(run(main + REQUIRE)).toBe("hook\ntransformForRequire\n");
  });

  test("takes one call with a `resolve` hook of the program", () => {
    const main =
      'const { registerHooks } = require("node:module");\n' +
      "registerHooks({ resolve: (specifier: string, context: any, next: any) => next(specifier, context) });\n";
    expect(run(main + REQUIRE)).toBe("dep\nloadForRequire\n");
  });

  test("goes to a handler of the program", () => {
    // As the handlers of other compilers: it gets the source through the one before it.
    const main =
      'const handler = require.extensions[".ts"]!;\n' +
      'require.extensions[".ts"] = (module: any, filename: string) => {\n' +
      "  const compile = module._compile;\n" +
      "  module._compile = (source: string) => {\n" +
      "    module._compile = compile;\n" +
      "    module._compile(source.replace('\"dep\"', '\"handler\"'), filename);\n" +
      "  };\n" +
      "  handler(module, filename);\n" +
      "};\n";
    expect(run(main + REQUIRE)).toBe("handler\ntransformForRequire\n");
  });

  test("goes to the handler of JavaScript when the program removes the other one", () => {
    const main = 'delete require.extensions[".ts"];\n';
    expect(run(main + REQUIRE)).toBe("dep\ntransformForRequire\n");
  });

  // The WASI binding needs more permissions.
  test.skipIf(process.env.NAPI_RS_FORCE_WASI === "true")("is refused by --permission", () => {
    const cwd = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "main.ts": CATCH,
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
