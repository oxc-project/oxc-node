import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { createLastResolve, createResolve } from "@oxc-node/core";

/**
 * The resolve hook used to pass every file it found to `nextResolve`, where Node.js resolved the
 * URL a second time. It now answers by itself when `nextResolve` is Node.js' own resolution. That
 * holds only when no hook is older than oxc-node's, and the answer has to be the one of Node.js.
 */

const CORE = fileURLToPath(new URL("../../core", import.meta.url));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "oxc-node-next-resolve-")));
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

const json = (value: unknown) => JSON.stringify(value);

describe("createLastResolve", () => {
  const root = fixture({
    "package.json": json({ private: true, type: "module" }),
    "main.ts": "",
    "dep.ts": "",
    "a b.ts": "",
    "data.json": "{}",
    "addon.node": "",
    "node_modules/esm/package.json": json({ type: "module", exports: "./index.js" }),
    "node_modules/esm/index.js": "",
    "node_modules/cjs/package.json": json({ type: "commonjs", main: "./index.js" }),
    "node_modules/cjs/index.js": "",
    "node_modules/typeless/package.json": json({ main: "./index.js" }),
    "node_modules/typeless/index.js": "",
    "node_modules/typeless/index.mjs": "",
    "node_modules/typeless/index.cjs": "",
    // The `type` nearest to the file counts, not the one of the package.
    "node_modules/dual/package.json": json({ type: "module" }),
    "node_modules/dual/cjs/package.json": json({ type: "commonjs" }),
    "node_modules/dual/cjs/index.js": "",
    // Node.js does not look above `node_modules` for a `type`.
    "node_modules/bare/index.js": "",
    "node_modules/bare/addon.node": "",
  });

  function resolve(
    specifier: string,
    {
      parent = "main.ts",
      hook = createLastResolve,
      attributes = {} as Record<string, string> | null,
    } = {},
  ) {
    const asked: string[] = [];
    const answer = hook(
      {},
      specifier,
      {
        conditions: ["node", "import"],
        importAttributes: attributes,
        parentURL: parent && pathToFileURL(join(root, parent)).href,
      } as Parameters<typeof createResolve>[2],
      (url) => {
        asked.push(url);
        return { url, format: "from Node.js" };
      },
    ) as { url: string; format?: string; shortCircuit?: boolean };
    return { asked, answer };
  }

  test.each([
    ["./dep.js", "dep.ts", "module"],
    ["./a%20b.ts", "a b.ts", "module"],
    ["esm", "node_modules/esm/index.js", "module"],
    ["cjs", "node_modules/cjs/index.js", "commonjs"],
    ["typeless/index.mjs", "node_modules/typeless/index.mjs", "module"],
    ["typeless/index.cjs", "node_modules/typeless/index.cjs", "commonjs"],
    ["dual/cjs/index.js", "node_modules/dual/cjs/index.js", "commonjs"],
    // Node.js reports no format before it has the source.
    ["typeless", "node_modules/typeless/index.js", undefined],
  ])("answers %s without Node.js", (specifier, file, format) => {
    const { asked, answer } = resolve(specifier);
    expect(asked).toEqual([]);
    expect(answer.url).toBe(pathToFileURL(join(root, file)).href);
    expect(answer.format).toBe(format);
    expect(answer.shortCircuit).toBe(true);
  });

  // Windows needs a privilege to create a link to a file.
  test.skipIf(process.platform === "win32").each([
    ["of the project", "linked.js", "node_modules/cjs/index.js", "commonjs"],
    ["of another package", "node_modules/cjs/linked.js", "node_modules/esm/index.js", "module"],
    [
      "of the same package",
      "node_modules/dual/linked.js",
      "node_modules/dual/cjs/index.js",
      "commonjs",
    ],
    [
      "of a package without a `type`",
      "node_modules/esm/typeless.js",
      "node_modules/typeless/index.js",
      undefined,
    ],
  ])(
    "takes the format of a file from its own package, not from a link %s",
    (_, link, file, format) => {
      symlinkSync(join(root, file), join(root, link));
      const { asked, answer } = resolve(`./${link}`);
      expect(asked).toEqual([]);
      expect(answer.url).toBe(pathToFileURL(join(root, file)).href);
      expect(answer.format).toBe(format);
    },
  );

  test.each([
    ["a query, which Node.js normalizes", "./dep.ts?a b"],
    ["a fragment", "./dep.ts#a"],
    ["an addon", "./addon.node"],
    ["an addon of a package", "bare/addon.node"],
    ["a package without a package.json", "bare/index.js"],
    ["a file that is missing", "./missing.js"],
    ["a built-in module", "node:fs"],
  ])("leaves %s to Node.js", (_, specifier) => {
    expect(resolve(specifier).asked).toHaveLength(1);
  });

  test("leaves the entry point and import attributes to Node.js", () => {
    const entry = pathToFileURL(join(root, "main.ts")).href;
    expect(resolve(entry, { parent: "" }).asked).toEqual([entry]);
    expect(resolve("./dep.js", { attributes: { type: "json" } }).asked).toHaveLength(1);
  });

  // `mock.module()` of `node:test` sends null on Node.js 20, 22 and 24 before 24.11.1.
  test.each([
    ["createLastResolve", createLastResolve],
    ["createResolve", createResolve],
  ])("%s takes null for no import attributes", (_, hook) => {
    for (const specifier of ["./dep.js", "./data.json", "./missing.js", "node:fs"]) {
      expect(resolve(specifier, { hook, attributes: null })).toEqual(resolve(specifier, { hook }));
    }
  });

  test("createResolve passes the file to `nextResolve`", () => {
    const url = pathToFileURL(join(root, "dep.ts")).href;
    expect(resolve("./dep.js", { hook: createResolve }).asked).toEqual([url]);
  });
});

describe("a hook that is older than oxc-node's", () => {
  // It replaces a file by the URL that oxc-node found.
  const HOOK =
    "export const resolve = (specifier, context, next) =>\n" +
    '  next(specifier.endsWith("/value.ts") ? specifier.replace("value.ts", "mock.ts") : specifier, context);\n';
  const REGISTER = 'register(new URL("./hook.mjs", import.meta.url));\n';

  const root = fixture({
    "package.json": json({ private: true, type: "module" }),
    "main.ts": 'import { value } from "./value.js";\nconsole.log("value:", value);\n',
    "value.ts": 'export const value: string = "real";\n',
    "mock.ts": 'export const value: string = "mock";\n',
    "hook.mjs": HOOK,
    "register.mjs": `import { register } from "node:module";\n${REGISTER}`,
    "register.cjs":
      'require("node:module").register("./hook.mjs", require("node:url").pathToFileURL(__filename));\n',
    // A program can also import oxc-node after its own hooks.
    "setup.mjs": `import { register } from "node:module";\n${REGISTER}await import("@oxc-node/core/register");\n`,
    "worker.mjs":
      'import { Worker } from "node:worker_threads";\n' +
      "delete process.env.NODE_OPTIONS;\n" +
      'new Worker(new URL("./main.ts", import.meta.url));\n',
    "sync.mjs": `import { registerHooks } from "node:module";\n${HOOK.replace("export ", "")}registerHooks({ resolve });\n`,
  });

  function run(args: string[], env: NodeJS.ProcessEnv = {}): string {
    const result = spawnSync(process.execPath, args, {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: undefined,
        OXC_LOG: undefined,
        TS_NODE_PROJECT: undefined,
        OXC_TSCONFIG_PATH: undefined,
        ...env,
      },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout;
  }

  const OXC = ["--import", "@oxc-node/core/register"];

  test("is not there: oxc-node finds the file", () => {
    expect(run([...OXC, "./main.ts"])).toBe("value: real\n");
  });

  test.each([
    ["an --import", ["--import", "./register.mjs", ...OXC], undefined],
    ["a --require", [...OXC, "--require", "./register.cjs"], undefined],
    ["a --loader", [...OXC, "--experimental-loader", "./hook.mjs"], undefined],
    ["NODE_OPTIONS", OXC, "--import ./register.mjs"],
    ["the module that imports oxc-node", ["--import", "./setup.mjs"], undefined],
  ])("gets the file from %s", (_, args, options) => {
    expect(run([...args, "./main.ts"], { NODE_OPTIONS: options })).toBe("value: mock\n");
  });

  // Elsewhere oxc-node's hooks run on another thread, after every hook of `registerHooks()`.
  const [major, minor] = process.versions.node.split(".", 2).map(Number);
  const inThread = major > 26 || (major === 26 && minor >= 2) || (major === 24 && minor >= 18);
  test.runIf(inThread)("gets the file with `registerHooks()`", () => {
    expect(run(["--import", "./sync.mjs", ...OXC, "./main.ts"])).toBe("value: mock\n");
  });

  test.runIf(inThread)("gets the file in a worker, which hides its preloads", () => {
    const NODE_OPTIONS = "--import ./sync.mjs";
    expect(run([...OXC, "./worker.mjs"], { NODE_OPTIONS })).toBe("value: mock\n");
  });
});
