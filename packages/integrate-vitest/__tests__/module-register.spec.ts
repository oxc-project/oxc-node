import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, test } from "vitest";

import {
  cleanEnv,
  project,
  removeProjects,
  REQUIRES_ON_HOOK_THREAD,
  SYNC_HOOKS,
} from "./helpers/watch.js";

/**
 * Hooks that a program registers with `module.register()` after `@oxc-node/core/register`.
 * Where that uses `module.registerHooks()`, Node.js would run oxc-node's hooks before them.
 */
afterAll(removeProjects);

const REGISTER = ["--no-warnings", "--import", "@oxc-node/core/register"];

function run(root: string, args: string[], env: Record<string, string> = {}): string {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    env: { ...cleanEnv(), ...env },
    encoding: "utf8",
    timeout: 60_000,
  });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout;
}

const MOCK = {
  "package.json": JSON.stringify({ type: "module" }),
  "node_modules/client/package.json": JSON.stringify({ type: "module", exports: "./index.js" }),
  "node_modules/client/index.js": 'export const name = "client";\n',
  "mock.ts": 'export const name: string = "mock";\n',
  "hooks.js":
    "export const resolve = (specifier, context, nextResolve) =>\n" +
    '  nextResolve(specifier === "client" ? "./mock.ts" : specifier, context);\n',
  "use.ts": 'import { name } from "client";\nconsole.log(name as string);\n',
};
const REGISTER_HOOKS =
  'import { register } from "node:module";\nregister("./hooks.js", import.meta.url);\n';

describe("a `resolve` hook of `module.register()` gets the specifier of the program", () => {
  test.each<[string, Record<string, string>, string[]]>([
    ["from a preload", { "preload.js": REGISTER_HOOKS }, ["--import", "./preload.js", "./use.ts"]],
    [
      "from the program",
      { "main.ts": `${REGISTER_HOOKS}await import("./use.ts");\n` },
      ["./main.ts"],
    ],
    [
      "from a CommonJS file",
      {
        "main.cts":
          'const { register } = require("node:module");\n' +
          'register("./hooks.js", require("node:url").pathToFileURL(__filename));\n' +
          'void import("./use.ts");\n',
      },
      ["./main.cts"],
    ],
    [
      "from a worker thread",
      {
        "main.ts":
          'import { Worker } from "node:worker_threads";\nnew Worker(new URL("./worker.ts", import.meta.url));\n',
        "worker.ts": `${REGISTER_HOOKS}await import("./use.ts");\n`,
      },
      ["./main.ts"],
    ],
  ])("%s", (_, files, args) => {
    expect(run(project({ ...MOCK, ...files }), [...REGISTER, ...args])).toBe("mock\n");
  });
});

describe("`module.register()` without the URL of its caller", () => {
  test.each([
    ["the URL of the hook", 'new URL("./hooks.js", import.meta.url)', MOCK["hooks.js"]],
    ["the URL as a string", 'import.meta.resolve("./hooks.js")', MOCK["hooks.js"]],
    [
      "the URL of a TypeScript hook",
      'new URL("./hooks.ts", import.meta.url)',
      'import type { ResolveHook } from "node:module";\n' +
        "export const resolve: ResolveHook = (specifier, context, nextResolve) =>\n" +
        '  nextResolve(specifier === "client" ? "./mock.ts" : specifier, context);\n',
    ],
  ])("takes %s", (_, url, hook) => {
    const root = project({
      ...MOCK,
      "hooks.ts": hook,
      "preload.js": `import { register } from "node:module";\nregister(${url});\n`,
    });
    expect(run(root, [...REGISTER, "--import", "./preload.js", "./use.ts"])).toBe("mock\n");
  });

  // oxc-node then loads the file without a request to resolve one before it.
  test("takes a `data:` URL whose hook answers the first import", () => {
    const root = project({
      ...MOCK,
      "main.js":
        'import { register } from "node:module";\n' +
        'const url = JSON.stringify(new URL("./mock.ts", import.meta.url));\n' +
        "const hook = `export const resolve = (specifier, context, nextResolve) =>\n" +
        '  specifier === "client"\n' +
        '    ? { url: ${url}, format: "module", shortCircuit: true }\n' +
        "    : nextResolve(specifier, context);`;\n" +
        "register(`data:text/javascript,${encodeURIComponent(hook)}`);\n" +
        'console.log((await import("client")).name);\n',
    });
    expect(run(root, [...REGISTER, "./main.js"])).toBe("mock\n");
  });
});

test("a failed `import()` keeps its error with a hook that the program registered first", () => {
  const root = project({
    ...MOCK,
    "hooks.js":
      "export const resolve = (specifier, context, nextResolve) => {\n" +
      '  if (specifier === "denied") {\n' +
      '    throw Object.assign(new RangeError("denied"), { code: "MY_CODE" });\n' +
      "  }\n  return nextResolve(specifier, context);\n};\n",
    "preload.js": REGISTER_HOOKS,
    "main.js":
      'for (const name of ["missing", "denied"]) {\n' +
      "  await import(name).catch((error) => console.log(error.name, error.code));\n}\n",
  });
  expect(run(root, ["--no-warnings", "--import", "./preload.js", ...REGISTER, "./main.js"])).toBe(
    "Error ERR_MODULE_NOT_FOUND\nRangeError MY_CODE\n",
  );
});

// The WASI binding needs worker threads. Elsewhere, oxc-node itself needs the thread.
test.skipIf(!SYNC_HOOKS || process.env.NAPI_RS_FORCE_WASI === "true")(
  "oxc-node stays registered when Node.js cannot start the thread of `module.register()`",
  () => {
    const root = project({
      ...MOCK,
      "main.js":
        'import { register } from "node:module";\n' +
        'try {\n  register("./hooks.js", import.meta.url);\n} catch (error) {\n' +
        '  console.log(error.code);\n}\nawait import("./use.ts");\n',
      "use.ts": 'enum Level {\n  Low = 1,\n}\nconsole.log("level", Level.Low);\n',
    });
    const args = ["--permission", "--allow-fs-read=*", "--allow-addons", ...REGISTER, "./main.js"];
    expect(run(root, args)).toBe("ERR_ACCESS_DENIED\nlevel 1\n");
  },
);

describe("a CommonJS program that loads oxc-node after `node:module`", () => {
  const bootstrap = (before: string, after: string) =>
    project({
      ...MOCK,
      "bootstrap.cjs":
        `const { pathToFileURL } = require("node:url");\n${before}` +
        `require("@oxc-node/core/register");\n${after}` +
        'register("./hooks.js", pathToFileURL(__filename));\nvoid import("./use.ts");\n',
    });
  const READ = 'const { register } = require("node:module");\n';
  const ARGS = ["--no-warnings", "./bootstrap.cjs"];

  test("reads `register` after that", () => {
    expect(run(bootstrap("", READ), ARGS)).toBe("mock\n");
  });

  test("reads `register` before that, and sets `OXC_ASYNC_HOOKS`", () => {
    expect(run(bootstrap(READ, ""), ARGS, { OXC_ASYNC_HOOKS: "1" })).toBe("mock\n");
    const set = 'process.env.OXC_ASYNC_HOOKS = "true";\n';
    expect(run(bootstrap(READ + set, ""), ARGS)).toBe("mock\n");
  });

  test.skipIf(!SYNC_HOOKS).each(["", "0", "false"])("keeps the hooks with %j", (value) => {
    expect(run(bootstrap(READ, ""), ARGS, { OXC_ASYNC_HOOKS: value })).toBe("client\n");
  });
});

// Elsewhere, Node.js cannot `require()` the loader on the thread of the hooks.
describe.skipIf(!REQUIRES_ON_HOOK_THREAD)("a `--require` preload, which also runs there", () => {
  const files = {
    ...MOCK,
    "register.cjs":
      'const { pathToFileURL } = require("node:url");\n' +
      'require("node:module").register("./hooks.js", pathToFileURL(__filename));\n',
    "worker.ts":
      'import { Worker } from "node:worker_threads";\nnew Worker(new URL("./use.ts", import.meta.url));\n',
  };
  const OXC_NODE = ["--no-warnings", "--require", "@oxc-node/core/register"];
  const HOOKS = ["--require", "./register.cjs"];

  test.each<[string, string[], Record<string, string>, string]>([
    ["only oxc-node", [...OXC_NODE, "./use.ts"], {}, "client\n"],
    [
      "only oxc-node, asynchronous",
      [...OXC_NODE, "./use.ts"],
      { OXC_ASYNC_HOOKS: "1" },
      "client\n",
    ],
    ["oxc-node, then a hook", [...OXC_NODE, ...HOOKS, "./use.ts"], {}, "mock\n"],
    ["oxc-node in a worker thread", [...OXC_NODE, "./worker.ts"], {}, "client\n"],
    [
      "oxc-node in a worker thread, asynchronous",
      [...OXC_NODE, "./worker.ts"],
      { OXC_ASYNC_HOOKS: "1" },
      "client\n",
    ],
    ["both in a worker thread", [...OXC_NODE, ...HOOKS, "./worker.ts"], {}, "mock\n"],
  ])("%s", (_, args, env, output) => {
    expect(run(project(files), args, env)).toBe(output);
  });
});

test("the hooks of `module.register()` run in the order in which the program registers them", () => {
  const hook = (name: string) =>
    "export const resolve = (specifier, context, nextResolve) =>\n" +
    `  nextResolve(specifier.replace("./hooks", "./hooks-${name}"), context);\n`;
  const root = project({
    "package.json": JSON.stringify({ type: "module" }),
    "first.js": hook("first"),
    "second.js": hook("second"),
    // Node.js calls the last hook first.
    "hooks-first-second.ts": 'console.log("first, second" as string);\n',
    "main.ts":
      'import { register } from "node:module";\nregister("./first.js", import.meta.url);\n' +
      'register("./second.js", import.meta.url);\nawait import("./hooks.js" as string);\n',
  });
  expect(run(root, [...REGISTER, "./main.ts"])).toBe("first, second\n");
});

test("TypeScript hooks of `module.register()` use the config of the thread that registers them", () => {
  const paths = (name: string) =>
    JSON.stringify({ compilerOptions: { paths: { "@value": [`./${name}.ts`] } } });
  const root = project({
    "package.json": JSON.stringify({ type: "module" }),
    "tsconfig.json": paths("discovered"),
    "app.json": paths("app"),
    "later.json": paths("later"),
    "discovered.ts": 'export const value: string = "discovered";\n',
    "app.ts": 'export const value: string = "app";\n',
    "later.ts": 'export const value: string = "later";\n',
    "hooks.ts":
      'import type { LoadHook } from "node:module";\nimport { value } from "@value";\n' +
      "export const load: LoadHook = async (url, context, nextLoad) =>\n" +
      '  url.endsWith("/virtual.js")\n' +
      '    ? { format: "module", source: `export default "${value}"`, shortCircuit: true }\n' +
      "    : nextLoad(url, context);\n",
    "virtual.js": "",
    "preload.js":
      'import { setTsconfigPath } from "@oxc-node/core";\nsetTsconfigPath("./app.json");\n' +
      'await import("@oxc-node/core/register");\n',
    "main.ts":
      'import { register } from "node:module";\nimport { setTsconfigPath } from "@oxc-node/core";\n' +
      'process.env.TS_NODE_PROJECT = "./later.json";\nregister("./hooks.ts", import.meta.url);\n' +
      'try {\n  setTsconfigPath("./later.json");\n} catch {\n  console.log("too late");\n}\n' +
      'const { default: hook } = await import("./virtual.js" as string);\n' +
      'console.log(hook, (await import("@value" as string)).value);\n',
  });
  expect(run(root, ["--no-warnings", "--import", "./preload.js", "./main.ts"])).toBe(
    "too late\napp app\n",
  );
});

test("`mock.module()` of `node:test` mocks a TypeScript file and a built-in module", () => {
  const root = project({
    "package.json": JSON.stringify({ type: "module" }),
    "value.ts": 'export const value: string = "real";\n',
    "main.ts":
      'import { mock } from "node:test";\n' +
      'mock.module("./value.ts", { namedExports: { value: "mock" } });\n' +
      'mock.module("node:os", { namedExports: { hostname: () => "mock-host" } });\n' +
      'const { value } = await import("./value.ts");\n' +
      'const { hostname } = await import("node:os");\n' +
      "console.log(value, hostname());\n",
  });
  const args = [...REGISTER, "--experimental-test-module-mocks", "./main.ts"];
  expect(run(root, args)).toBe("mock mock-host\n");
});

// On Node.js 22, the hooks of `mock.module()` run after those of `module.registerHooks()`, and tell
// the mocks of a file apart by the URL that they resolve it to.
test("`mock.module()` of `node:test` applies to one test only", () => {
  const mocks =
    'test("mock", async (t) => {\n' +
    '  t.mock.module("./value.ts", { namedExports: { value: "mock" } });\n  await print();\n});\n';
  const root = project({
    "package.json": JSON.stringify({ type: "module" }),
    "value.ts": 'export const value: string = "real";\n',
    "main.ts":
      'import { test } from "node:test";\n' +
      'const print = async () => console.log("value:", (await import("./value.ts")).value);\n' +
      `test("real", print);\n${mocks}test("real again", print);\n${mocks}`,
  });
  const args = [...REGISTER, "--experimental-test-module-mocks", "./main.ts"];
  expect(run(root, args).match(/(?<=value: )\w+/g)).toEqual(["real", "mock", "real", "mock"]);
});
