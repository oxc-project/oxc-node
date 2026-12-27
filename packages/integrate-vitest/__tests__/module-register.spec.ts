import { spawnSync } from "node:child_process";
import { afterAll, describe, expect, test } from "vitest";

import { cleanEnv, project, removeProjects, SYNC_HOOKS } from "./helpers/watch.js";

/**
 * Hooks that a program registers with `module.register()` after `@oxc-node/core/register`.
 * Where that uses `module.registerHooks()`, Node.js would run oxc-node's hooks before them.
 */
afterAll(removeProjects);

const [MAJOR, MINOR] = process.versions.node.split(".", 2).map(Number);
const REQUIRES_ON_HOOK_THREAD =
  (MAJOR === 24 && MINOR >= 12) || (MAJOR === 25 && MINOR >= 2) || MAJOR > 25;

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
