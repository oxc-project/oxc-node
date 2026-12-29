import { spawn, spawnSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { MessagePort } from "node:worker_threads";
import {
  createRelay,
  flush,
  reportLoads,
  watchSink,
  withFlush,
  type WatchGlob,
  type WatchGlobMessage,
  type WatchMessage,
} from "@oxc-node/core/watch-report";
import { afterAll, describe, expect, test } from "vitest";

import { cleanEnv } from "./helpers/watch.js";

/**
 * Watch mode (`node --watch`, `oxnode watch`) restarts on what the child reports
 * over IPC. Node.js reports the modules it loads; oxc-node adds the tsconfig
 * files it read and the paths a failed resolve looked for, so editing a config
 * or creating the `./x.ts` a `./x.js` import wants restarts too (issue #450).
 * These run the child the way a watch parent does and record what it sends.
 */
const CORE = dirname(fileURLToPath(new URL("../../core/register.mjs", import.meta.url)));
// By its real path, as in preserve-symlinks.spec.ts: the binding package (the
// WASI one in CI) is found from there.
const REGISTER = ["--import", pathToFileURL(join(CORE, "register.mjs")).href];

const ENV = cleanEnv();

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});

function project(files: Record<string, string>): string {
  // The real path, since Node.js reports real paths (macOS keeps tmp under a link).
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oxc-node-watch-report-")));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return root;
}

interface Spied {
  messages: unknown[];
  /** Every reported path inside the project, relative and with `/`. */
  paths: string[];
  stdout: string;
  stderr: string;
  code: number | null;
}

/** Run `args` the way a watch parent does and collect what the child sends. */
function spy(
  root: string,
  args: string[],
  env: Record<string, string | undefined> = { WATCH_REPORT_DEPENDENCIES: "1" },
): Promise<Spied> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: root,
      env: { ...ENV, ...env },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const messages: unknown[] = [];
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk) => (stdout += chunk));
    child.stderr!.on("data", (chunk) => (stderr += chunk));
    child.on("message", (message) => messages.push(message));
    child.on("error", reject);
    const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ messages, paths: inside(root, messages), stdout, stderr, code });
    });
  });
}

function inside(root: string, messages: unknown[]): string[] {
  const paths = new Set<string>();
  for (const message of messages) {
    for (const key of ["watch:import", "watch:require"]) {
      const list = (message as Record<string, unknown>)?.[key];
      if (!Array.isArray(list)) {
        continue;
      }
      for (const entry of list) {
        if (typeof entry !== "string") {
          continue;
        }
        const path = entry.startsWith("file:") ? fileURLToPath(entry) : entry;
        if (path.startsWith(root + sep)) {
          paths.add(relative(root, path).split(sep).join("/"));
        }
      }
    }
  }
  return [...paths].sort();
}

const ESM = JSON.stringify({ private: true, type: "module" });

test("files loaded before and after the program calls `module.register()`", async () => {
  const root = project({
    "package.json": ESM,
    "tsconfig.json": "{}",
    "hooks.js": "export const load = (url, context, nextLoad) => nextLoad(url, context);\n",
    "before.ts": 'export const before: string = "before";\n',
    "after.ts": 'export const after: string = "after";\n',
    "main.ts":
      'import { register } from "node:module";\nimport { before } from "./before.ts";\n' +
      'register("./hooks.js", import.meta.url);\n' +
      'const { after } = await import("./after.ts");\nconsole.log(before, after);\n' +
      'await import("./missing.js" as string).catch(() => console.log("missing"));\n',
  });
  const { paths, stdout, stderr, code } = await spy(root, [...REGISTER, "./main.ts"]);
  expect(code, stderr).toBe(0);
  expect(stdout).toBe("before after\nmissing\n");
  expect(paths).toEqual(
    expect.arrayContaining(["tsconfig.json", "main.ts", "before.ts", "after.ts", "missing.ts"]),
  );
});

describe("tsconfig files", () => {
  test("a discovered config, a two-level extends chain and a package extends", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": JSON.stringify({ extends: ["./cfg/base.json", "shared/tsconfig.json"] }),
      "cfg/base.json": JSON.stringify({ extends: "./deeper.json" }),
      "cfg/deeper.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "node_modules/shared/package.json": JSON.stringify({ name: "shared" }),
      "node_modules/shared/tsconfig.json": JSON.stringify({ compilerOptions: {} }),
      "main.ts": 'const ok: string = "ok";\nconsole.log(ok);\n',
    });
    const { paths, stdout, code } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code).toBe(0);
    expect(stdout).toBe("ok\n");
    expect(paths).toEqual(
      expect.arrayContaining([
        "tsconfig.json",
        "cfg/base.json",
        "cfg/deeper.json",
        "node_modules/shared/tsconfig.json",
      ]),
    );
  });

  test("an explicit config is reported with its chain, not the discovered one", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": JSON.stringify({ extends: "./found-base.json" }),
      "found-base.json": "{}",
      "custom/tsconfig.custom.json": JSON.stringify({ extends: "./custom-base.json" }),
      "custom/custom-base.json": "{}",
      "other.json": "{}",
      "main.ts": 'const ok: string = "ok";\nconsole.log(ok);\n',
    });
    const watching = { WATCH_REPORT_DEPENDENCIES: "1" };
    const explicit = await spy(root, [...REGISTER, "./main.ts"], {
      ...watching,
      OXC_TSCONFIG_PATH: "custom/tsconfig.custom.json",
    });
    expect(explicit.code).toBe(0);
    expect(explicit.paths).toEqual([
      "custom/custom-base.json",
      "custom/tsconfig.custom.json",
      "main.ts",
    ]);

    // `TS_NODE_PROJECT` wins over `OXC_TSCONFIG_PATH`.
    const tsNode = await spy(root, [...REGISTER, "./main.ts"], {
      ...watching,
      OXC_TSCONFIG_PATH: "custom/tsconfig.custom.json",
      TS_NODE_PROJECT: "other.json",
    });
    expect(tsNode.paths).toEqual(["main.ts", "other.json"]);

    // `setTsconfigPath()` from a preload, ahead of the register.
    writeFileSync(
      join(root, "preload.mjs"),
      `import { setTsconfigPath } from ${JSON.stringify(pathToFileURL(join(CORE, "index.js")).href)};\n` +
        'setTsconfigPath("other.json");\n',
    );
    const api = await spy(root, ["--import", "./preload.mjs", ...REGISTER, "./main.ts"], {
      ...watching,
      OXC_TSCONFIG_PATH: "custom/tsconfig.custom.json",
    });
    expect(api.code, api.stderr).toBe(0);
    expect(api.paths).toEqual(["main.ts", "other.json", "preload.mjs"]);
  });

  test("a nested config with its root base, and a config found through references", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.base.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "packages/app/tsconfig.json": JSON.stringify({ extends: "../../tsconfig.base.json" }),
      "packages/app/main.ts": 'import "../solution/src/lib.ts";\nconsole.log("app");\n',
      "packages/solution/tsconfig.json": JSON.stringify({
        files: [],
        references: [{ path: "./tsconfig.lib.json" }],
      }),
      "packages/solution/tsconfig.lib.json": JSON.stringify({ include: ["src"] }),
      "packages/solution/src/lib.ts": 'export const lib: string = "lib";\n',
    });
    const { paths, code, stderr } = await spy(root, [...REGISTER, "./packages/app/main.ts"]);
    expect(code, stderr).toBe(0);
    expect(paths).toEqual(
      expect.arrayContaining([
        "packages/app/tsconfig.json",
        "tsconfig.base.json",
        "packages/solution/tsconfig.json",
        "packages/solution/tsconfig.lib.json",
      ]),
    );
  });

  test("a .cts entry reports the tsconfig its transform read", async () => {
    const root = project({
      "package.json": JSON.stringify({ private: true }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { strict: true } }),
      "main.cts": 'const ok: string = "ok";\nconsole.log(ok);\n',
    });
    const { messages, paths, stdout, code } = await spy(root, [...REGISTER, "./main.cts"]);
    expect(code).toBe(0);
    expect(stdout).toBe("ok\n");
    expect(paths).toContain("tsconfig.json");
    // Tagged, so `oxnode watch` tells it from what Node.js reports.
    const url = pathToFileURL(join(root, "tsconfig.json")).href;
    expect(messages).toContainEqual({ "watch:import": [url], "oxc-node": true });
  });
});

describe("createImporter()", () => {
  // It transforms files itself, outside the load hook that sends the reports.
  test("the globs and the tsconfig of each file it runs are reported while the process runs", async () => {
    const importer = pathToFileURL(join(CORE, "importer.mjs")).href;
    const index = pathToFileURL(join(CORE, "index.js")).href;
    const root = project({
      "package.json": ESM,
      "cfg/tsconfig.json": "{}",
      "cfg/config.ts":
        'export default Object.keys(import.meta.glob("./routes/*.ts")) as string[];\n',
      "cfg/routes/a.ts": "export {};\n",
      "main.mjs": [
        `import { createImporter } from ${JSON.stringify(importer)};`,
        `import { takeWatchGlobs } from ${JSON.stringify(index)};`,
        "const importer = createImporter(import.meta.url, { moduleCache: false });",
        "for (let i = 0; i < 3; i++) {",
        '  console.log(await importer.import("./cfg/config.ts", { default: true }));',
        "}",
        "console.log(takeWatchGlobs().length);",
        "",
      ].join("\n"),
    });
    // With the register hooks, and alone.
    for (const args of [REGISTER, []]) {
      const { messages, paths, stdout, stderr, code } = await spy(root, [...args, "./main.mjs"], {
        WATCH_REPORT_DEPENDENCIES: "1",
        OXC_IMPORT_GLOB: "1",
      });
      expect(code, stderr).toBe(0);
      expect(stdout).toBe("[ './routes/a.ts' ]\n".repeat(3) + "0\n");
      const globs = messages.flatMap(
        (message) => (message as { "watch:glob"?: { files: string[] }[] })["watch:glob"] ?? [],
      );
      expect(globs).toHaveLength(3);
      expect(globs[0].files).toEqual([join(root, "cfg/routes/a.ts").replaceAll(sep, "/")]);
      expect(paths).toContain("cfg/tsconfig.json");
    }
  });
});

// Checked by `pnpm lint`, which type-checks: a sink for `watch:import` messages alone is
// enough without `takeGlobs`, and not with it.
export function sinkTypes(sink: (message: WatchMessage) => void, port: MessagePort) {
  const take = () => ["file:///app/config.json"];
  const takeGlobs = (): WatchGlob[] => [];
  const both = (message: WatchMessage | WatchGlobMessage) => port.postMessage(message);
  const hook = (url: string) => url.length;
  flush(sink, take);
  createRelay(sink, take).close();
  withFlush(hook, sink, take)("x").toFixed();
  reportLoads(hook, sink)("x").toFixed();
  flush(both, take, takeGlobs);
  createRelay(both, take, takeGlobs).close();
  withFlush(hook, both, take, takeGlobs)("x").toFixed();
  // What `watchSink()` returns takes both.
  const own = watchSink();
  if (own) {
    flush(own, take);
    flush(own, take, takeGlobs);
  }
  // @ts-expect-error: this sink takes no `watch:glob` message.
  flush(sink, take, takeGlobs);
  // @ts-expect-error: nor here.
  createRelay(sink, take, takeGlobs);
  // @ts-expect-error: nor here.
  withFlush(hook, sink, take, takeGlobs);
}

describe("paths a failed resolve looked for", () => {
  test("TypeScript candidates, a directory index and a paths alias target", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { paths: { "@alias/*": ["./aliased/*"] } },
      }),
      "dir/other.ts": "export {};\n",
      "main.ts": [
        'for (const specifier of ["./later.js", "./later.mjs", "./later.cjs", "./dir", "@alias/missing"]) {',
        "  try {",
        "    await import(specifier);",
        "  } catch {}",
        "}",
        'console.log("done");',
        "",
      ].join("\n"),
    });
    const { paths, stdout, code } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code).toBe(0);
    expect(stdout).toBe("done\n");
    expect(paths).toEqual(
      expect.arrayContaining([
        "later.ts",
        "later.tsx",
        "later.mts",
        "later.cts",
        "dir/index.ts",
        "aliased/missing.ts",
      ]),
    );
  });

  // Each of them would replace the code of the package.
  test.each(["main.mts", "main.cts", "main.cjs"])(
    "%s: the code an alias can have besides its type declarations",
    async (entry) => {
      const root = project({
        "package.json": ESM,
        "tsconfig.json": JSON.stringify({
          compilerOptions: {
            module: "nodenext",
            allowJs: true,
            baseUrl: "./src",
            paths: { typed: ["../types/typed.d.ts", "../lib/typed.ts"] },
          },
        }),
        "types/typed.d.ts": "export {};\n",
        "lib/other.ts": "export {};\n",
        "src/other.ts": "export {};\n",
        "node_modules/typed/index.js": 'console.log("installed");\n',
        [entry]: entry.endsWith(".mts") ? 'import "typed";\n' : 'require("typed");\n',
      });
      const { paths, stdout, code } = await spy(root, [...REGISTER, `./${entry}`]);
      expect(code).toBe(0);
      expect(stdout).toBe("installed\n");
      expect(paths).toEqual(expect.arrayContaining(["lib/typed.ts", "src/typed.ts"]));
      expect(paths).not.toContain("types/typed.d.ts");
    },
  );

  const COMMONJS = JSON.stringify({ private: true, type: "commonjs" });
  const LIB = "export const v: number = 1;\n";

  // Node.js' CommonJS resolution tries `lib.js` with each extension, and reports all of them.
  test.each([
    // The source comes first for a TypeScript file, with `lib.js` beside it or not.
    ["main.ts", 'import { v } from "./lib.js";\nconsole.log(v);\n', "lib.ts", []],
    ["main.cts", 'console.log(require("./lib.js").v);\n', "lib.ts", []],
    ["main.cts", 'console.log(require("@/lib.js").v);\n', "lib.ts", []],
    // `lib.js` would come before the file that stands in for it.
    ["main.cts", 'console.log(require("./lib.js").v);\n', "lib.jsx", ["lib.js"]],
    ["main.cjs", 'console.log(require("./lib.js").v);\n', "lib.ts", ["lib.js"]],
    [
      "main.cts",
      'console.log(require(require.resolve("./lib.js", { paths: ["."] })).v);\n',
      "lib.ts",
      ["lib.js"],
    ],
  ])(
    "%s with %j finds %s: the missing files reported are %j",
    async (entry, code, lib, missing) => {
      const root = project({
        "package.json": COMMONJS,
        "tsconfig.json": JSON.stringify({
          compilerOptions: { module: "nodenext", paths: { "@/*": ["./*"] } },
        }),
        [entry]: code,
        [lib]: lib === "lib.jsx" ? LIB.replace(": number", "") : LIB,
      });
      const { paths, stdout, code: exit, stderr } = await spy(root, [...REGISTER, `./${entry}`]);
      expect(exit, stderr).toBe(0);
      expect(stdout).toBe("1\n");
      expect(paths).toEqual([...missing, lib, entry, "tsconfig.json"].sort());
    },
  );

  test("a file missing for require(), and the target an alias tries before the one it finds", async () => {
    const root = project({
      "package.json": COMMONJS,
      "tsconfig.json": JSON.stringify({
        compilerOptions: { module: "nodenext", paths: { "@/*": ["./gen/*", "./src/*"] } },
      }),
      "main.cts": 'console.log(require("@/lib.js").v);\nrequire("./later.js");\n',
      "gen/other.ts": LIB,
      "src/lib.ts": LIB,
    });
    const { paths, stdout, code, stderr } = await spy(root, [...REGISTER, "./main.cts"]);
    expect(code).toBe(1);
    expect(stderr).toContain("MODULE_NOT_FOUND");
    expect(stdout).toBe("1\n");
    expect(paths).toEqual(
      expect.arrayContaining(["gen/lib.js", "gen/lib.ts", "src/lib.ts", "later.js", "later.ts"]),
    );
    expect(paths).not.toContain("src/lib.js");
  });

  test("a missing JSON module imported with an import attribute", async () => {
    // Plain Node.js reports both. Under the hooks, data.json used to be lost:
    // a request with import attributes returned before the candidates were sent.
    const root = project({
      "package.json": ESM,
      "main.ts": [
        "try {",
        '  await import("./data.json", { with: { type: "json" } });',
        "} catch {}",
        "try {",
        '  await import("./other.json");',
        "} catch {}",
        'console.log("done");',
        "",
      ].join("\n"),
    });
    const { paths, stdout, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("done\n");
    expect(paths).toEqual(expect.arrayContaining(["data.json", "other.json"]));
  });

  test("a miss right before process.exit() is still reported", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": 'try {\n  await import("./gone.js");\n} catch {}\nprocess.exit(0);\n',
    });
    const { paths, code } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code).toBe(0);
    expect(paths).toContain("gone.ts");
  });

  test("a miss that fails the entry is still reported", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": 'import "./missing.js";\n',
    });
    const { paths, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code).toBe(1);
    expect(stderr).toContain("ERR_MODULE_NOT_FOUND");
    expect(paths).toContain("missing.ts");
  });

  test("never package.json or node_modules, and one absolute file: URL per message", async () => {
    const root = project({
      "package.json": ESM,
      "src/package.json": ESM,
      "src/main.ts": [
        'for (const specifier of ["./nope.js", "missing-package", "missing-package/sub.js"]) {',
        "  try {",
        "    await import(specifier);",
        "  } catch {}",
        "}",
        "",
      ].join("\n"),
    });
    const { messages, paths, code } = await spy(root, [...REGISTER, "./src/main.ts"]);
    expect(code).toBe(0);
    expect(paths).toContain("src/nope.ts");
    expect(paths.filter((path) => path.endsWith("package.json"))).toEqual([]);
    expect(paths.filter((path) => path.split("/").includes("node_modules"))).toEqual([]);
    for (const message of messages) {
      const urls = (message as Record<string, unknown>)["watch:import"];
      if (urls === undefined) {
        continue;
      }
      expect(urls).toHaveLength(1);
      const [url] = urls as string[];
      if (url.startsWith("file:") && fileURLToPath(url).startsWith(root)) {
        expect(url.startsWith("file:///")).toBe(true);
        expect(isAbsolute(fileURLToPath(url))).toBe(true);
      }
    }
  });

  test("a worker's miss reaches the main thread, never the app's worker.on('message')", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import { Worker } from "node:worker_threads";',
        'const worker = new Worker(new URL("./worker.ts", import.meta.url));',
        'worker.on("message", (message) => console.log("app got " + JSON.stringify(message)));',
        'await new Promise((resolve) => worker.on("exit", resolve));',
        // The reports travel on a channel of their own; give it a turn after the exit.
        "await new Promise((resolve) => setTimeout(resolve, 200));",
        "",
      ].join("\n"),
      "worker.ts": [
        'import { parentPort } from "node:worker_threads";',
        "try {",
        '  await import("./from-worker.js");',
        "} catch {}",
        'parentPort!.postMessage({ hello: "app" });',
        "",
      ].join("\n"),
    });
    const { paths, stdout, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(0);
    expect(paths).toContain("from-worker.ts");
    expect(paths).toContain("worker.ts");
    const appGot = stdout.split("\n").filter((line) => line.startsWith("app got "));
    expect(appGot).toContain('app got {"hello":"app"}');
    // Whatever Node.js itself relays, nothing of oxc-node's reaches the app.
    expect(appGot.filter((line) => line.includes("from-worker.ts"))).toEqual([]);
  });
});

describe("files Node.js reports late or not at all", () => {
  // Without nodejs/node#61232 Node.js reports a file only once it loaded and compiled. From a
  // worker thread it reports nothing before 24.16.0 and 26.1.0, and since then in messages that
  // an error in the worker can outrun.
  const IMPORT_TS = 'import { v } from "./dep.ts";\nconsole.log(v);\n';
  const IMPORT_JSON = 'import v from "./dep.json" with { type: "json" };\nconsole.log(v);\n';
  const WORKER = [
    'import { Worker } from "node:worker_threads";',
    'const worker = new Worker(new URL("./app.mts", import.meta.url));',
    "",
  ].join("\n");

  for (const [dep, contents, app] of [
    ["dep.ts", "export const v: string = ;\n", IMPORT_TS],
    // Node.js parses JSON after the load hook returned it.
    ["dep.json", "{", IMPORT_JSON],
  ]) {
    test.each([
      ["the entry imports", "app.mts", {}],
      ["a worker imports", "main.mts", { "main.mts": WORKER }],
      [
        "a require()d ES module imports",
        "main.cts",
        { "main.cts": 'require("./app.mts");\n' } as Record<string, string>,
      ],
    ])(`a broken ${dep} that %s, in a process that ends at once`, async (_, entry, files) => {
      const root = project({ "package.json": ESM, "app.mts": app, [dep]: contents, ...files });
      const { paths, code, stderr } = await spy(root, [...REGISTER, `./${entry}`]);
      expect(code, stderr).toBe(1);
      expect(paths).toEqual([...new Set(["app.mts", entry, dep])].sort());
    });
  }

  test("broken files in a process that goes on", async () => {
    const root = project({
      "package.json": ESM,
      "main.mts": [
        'import { createRequire } from "node:module";',
        'import { Worker } from "node:worker_threads";',
        'await import("./imported.ts").catch(() => {});',
        'try { createRequire(import.meta.url)("./app.mts"); } catch {}',
        'const worker = new Worker(new URL("./worker.mts", import.meta.url));',
        'await new Promise((resolve) => worker.on("error", resolve));',
        "await new Promise((resolve) => setTimeout(resolve, 200));",
        'console.log("done");',
        "",
      ].join("\n"),
      "app.mts": 'import "./required.ts";\n',
      "worker.mts": 'import "./threaded.ts";\n',
      "imported.ts": "const v: = 1;\n",
      "required.ts": "const v: = 1;\n",
      "threaded.ts": "const v: = 1;\n",
    });
    const { paths, stdout, code, stderr } = await spy(root, [...REGISTER, "./main.mts"]);
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("done\n");
    expect(paths).toEqual(
      expect.arrayContaining(["imported.ts", "required.ts", "threaded.ts", "worker.mts"]),
    );
  });

  // To link the import, Node.js reads the names these files export, and then loads each of them
  // without a report.
  test.each([
    ["the main thread", "app.mts", {}],
    ["a worker", "main.mts", { "main.mts": WORKER }],
  ])("a CommonJS file that another one re-exports, in %s", async (_, entry, files) => {
    const root = project({
      "package.json": ESM,
      "app.mts": 'import { a, b } from "./lib.cjs";\nconsole.log(a, b);\n',
      "lib.cjs": 'module.exports = { ...require("./a.cjs"), ...require("./b/index.js") };\n',
      "a.cjs": 'exports.a = "a";\n',
      "b/package.json": "{}",
      "b/index.js": 'exports.b = "b";\n',
      ...files,
    });
    const { paths, code, stderr, stdout } = await spy(root, [...REGISTER, `./${entry}`]);
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("a b\n");
    expect(paths).toEqual(
      [...new Set(["a.cjs", "app.mts", "b/index.js", "lib.cjs", entry])].sort(),
    );
  });

  test("what a worker imports and requires, and a worker it starts", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import { Worker } from "node:worker_threads";',
        'new Worker(new URL("./worker.ts", import.meta.url));',
        "",
      ].join("\n"),
      "worker.ts": 'import "./dep.ts";\nimport "./lib.cts";\nimport "./nested.ts";\n',
      "nested.ts": [
        'import { Worker } from "node:worker_threads";',
        'new Worker(new URL("./inner.ts", import.meta.url));',
        "",
      ].join("\n"),
      "inner.ts": "export {};\n",
      "dep.ts": "export {};\n",
      "lib.cts": 'require("./lib-dep.cts");\nrequire("./lib-data.json");\n',
      "lib-dep.cts": "const v: string = 'v';\n",
      "lib-data.json": "{}",
    });
    const { paths, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(0);
    expect(paths).toEqual([
      "dep.ts",
      "inner.ts",
      "lib-data.json",
      "lib-dep.cts",
      "lib.cts",
      "main.ts",
      "nested.ts",
      "worker.ts",
    ]);
  });

  // No `load` hook of `module.registerHooks()` gets a native addon. This one fails to load, as the
  // reports come before that.
  test.each([
    ["the main thread", "app.mts", {}],
    ["a worker", "main.mts", { "main.mts": WORKER }],
  ])("a native addon that %s requires", async (_, entry, files) => {
    const root = project({
      "package.json": ESM,
      "app.mts": 'import "./lib.cts";\n',
      "lib.cts": 'try {\n  require("./addon.node");\n} catch {}\nrequire("./data.json");\n',
      "addon.node": "",
      "data.json": "{}",
      ...files,
    });
    const { paths, code, stderr } = await spy(root, [...REGISTER, `./${entry}`]);
    expect(code, stderr).toBe(0);
    expect(paths).toEqual(
      [...new Set(["addon.node", "app.mts", "data.json", "lib.cts", entry])].sort(),
    );
  });

  test("what a worker loaded while the main thread was blocked until its exit", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import { Worker } from "node:worker_threads";',
        "const done = new Int32Array(new SharedArrayBuffer(4));",
        'new Worker(new URL("./worker.ts", import.meta.url), { workerData: done });',
        "Atomics.wait(done, 0, 0, 20_000);",
        "process.exit(done[0]);",
        "",
      ].join("\n"),
      "worker.ts": [
        'import { workerData } from "node:worker_threads";',
        'await import("./gone.js").catch(() => {});',
        // A turn for its hooks thread's reports.
        "setTimeout(() => {",
        "  Atomics.store(workerData, 0, 7);",
        "  Atomics.notify(workerData, 0);",
        "}, 200);",
        "",
      ].join("\n"),
    });
    const { paths, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(7);
    expect(paths).toContain("gone.ts");
  });

  // What does not fit in the pipe waits for the event loop, which a script that throws at the start
  // never reaches. The 13 paths Node.js tries for each `./x.js` filled it after 48 files on macOS.
  test("the last of many files, with a syntax error, while the parent is busy", async () => {
    const names = Array.from({ length: 80 }, (_, i) => `mod${i}`);
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext" } }),
      "main.cts": ["exit", ...names].map((name) => `require("./${name}.js");\n`).join(""),
      "exit.ts": [
        'import { writeFileSync } from "node:fs";',
        'process.on("exit", () => writeFileSync("exited", ""));',
        "",
      ].join("\n"),
      ...Object.fromEntries(names.map((name) => [`${name}.ts`, "export const v: number = 1;\n"])),
      "mod79.ts": "export const v: number = ;\n",
    });
    const run = spy(root, [...REGISTER, "./main.cts"]);
    // Nothing reads the pipe until the process is done.
    const cell = new Int32Array(new SharedArrayBuffer(4));
    for (let ms = 0; ms < 20_000 && !existsSync(join(root, "exited")); ms += 10) {
      Atomics.wait(cell, 0, 0, 10);
    }
    const { paths, code, stderr } = await run;
    expect(code, stderr).toBe(1);
    expect(paths).toEqual(expect.arrayContaining(names.map((name) => `${name}.ts`)));
  });

  // The pipe to the parent holds about 600 reports on macOS, if the parent does not read them
  // before the process ends: a second one for each file would halve that.
  const reportsOnce = async (register: string[]) => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import { createRequire } from "node:module";',
        'import { Worker } from "node:worker_threads";',
        'import "./a.ts";',
        'import "./data.json" with { type: "json" };',
        "const require = createRequire(import.meta.url);",
        'require("./required.mts");',
        'require("./required.cts");',
        'await import("./later.ts");',
        'const worker = new Worker(new URL("./worker.ts", import.meta.url));',
        'await new Promise((resolve) => worker.on("exit", resolve));',
        // The other threads' reports arrive while the process runs.
        "await new Promise((resolve) => setTimeout(resolve, 200));",
        "",
      ].join("\n"),
      "a.ts": 'import "./b.ts";\n',
      "b.ts": "export {};\n",
      "data.json": "{}",
      "required.mts": 'import "./b.ts";\nimport "./c.ts";\n',
      "c.ts": "export {};\n",
      "required.cts": "exports.v = 1;\n",
      "later.ts": "export {};\n",
      "worker.ts": 'import "./a.ts";\nimport "./w.ts";\nimport "./worker-lib.cts";\n',
      "w.ts": "export {};\n",
      "worker-lib.cts": 'require("./required.cts");\nrequire("./worker-dep.cts");\n',
      "worker-dep.cts": "exports.v = 1;\n",
    });
    const { messages, code, stderr } = await spy(root, [...register, "./main.ts"]);
    expect(code, stderr).toBe(0);
    const reported = messages.flatMap((message) => inside(root, [message])).sort();
    expect(reported).toEqual([
      "a.ts",
      "b.ts",
      "c.ts",
      "data.json",
      "later.ts",
      "main.ts",
      "required.cts",
      "required.mts",
      "w.ts",
      "worker-dep.cts",
      "worker-lib.cts",
      "worker.ts",
    ]);
  };

  test("each file is reported once, whichever threads load it", () => reportsOnce(REGISTER));

  // `NODE_OPTIONS` can preload one copy while a global `oxnode` adds another. A copy finds only
  // a binding in its own folder, which the WASI job does not have.
  test.skipIf(!readdirSync(CORE).some((name) => name.endsWith(".node")))(
    "each file is reported once with two copies of the loader",
    async () => {
      const copy = join(project({}), "core");
      // The links pnpm makes for the package's own dependencies are relative.
      cpSync(CORE, copy, { recursive: true, dereference: true });
      const second = pathToFileURL(join(copy, "register.mjs")).href;
      await reportsOnce([...REGISTER, "--import", second]);
    },
  );

  // Node.js 24 reports what a file compiled to CommonJS requires as a URL in `watch:require`, where
  // its own watcher takes only a path.
  test("what an import compiled to CommonJS loads is reported once, as Node.js' watcher reads it", async () => {
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext" } }),
      "main.ts": 'import "./dep.js";\n',
      "dep.ts": "export {};\n",
    });
    const { messages, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(0);
    const dep = join(root, "dep.ts");
    const reports = messages.filter((message) => inside(root, [message]).includes("dep.ts"));
    expect(reports).toHaveLength(1);
    expect([
      { "watch:require": [dep] },
      { "watch:import": [pathToFileURL(dep).href] },
    ]).toContainEqual(reports[0]);
  });

  // Some Node.js releases (22.24, 24.22) send `[undefined]` for each file that `require()` has not
  // loaded yet. On Linux a short message takes as much room in the pipe as a path does.
  test("a report without a file is not sent", async () => {
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "main.cts": 'require("./a.ts");\nrequire("./b.ts");\n',
      "a.ts": "export const v: number = 1;\n",
      "b.ts": "export const v: number = 2;\n",
    });
    const { messages, code, stderr } = await spy(root, [...REGISTER, "./main.cts"]);
    expect(code, stderr).toBe(0);
    // The loader itself starts before it can drop any.
    const main = messages.findIndex((message) => inside(root, [message]).includes("main.cts"));
    const reports = messages.slice(main);
    expect(inside(root, reports)).toEqual(["a.ts", "b.ts", "main.cts"]);
    expect(reports).not.toContainEqual({ "watch:require": [null] });
  });

  // Newer Node.js releases report a built-in for each module that imports it.
  test("a built-in is reported once at most, whatever the number of its importers", async () => {
    const names = ["a", "b", "c"];
    const root = project({
      "package.json": ESM,
      "main.mjs": names.map((name) => `import "./${name}.mjs";\n`).join(""),
      ...Object.fromEntries(names.map((name) => [`${name}.mjs`, 'import "node:zlib";\n'])),
    });
    const { messages, code, stderr } = await spy(root, [...REGISTER, "./main.mjs"]);
    expect(code, stderr).toBe(0);
    const reports = messages.filter((message) => JSON.stringify(message).includes("node:zlib"));
    expect(reports.length).toBeLessThanOrEqual(1);
  });

  test("a report with more than files sent before reaches the parent as it is", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import { readFileSync } from "node:fs";',
        'for (const report of JSON.parse(readFileSync("reports.json", "utf8"))) process.send!(report);',
        "",
      ].join("\n"),
    });
    // Node.js reported the entry before it runs.
    const known = [pathToFileURL(join(root, "main.ts")).href];
    const fresh = (name: string) => [join(root, name)];
    const glob = { roots: [{ base: join(root, "routes") }], include: ["/app/routes/*.ts"] };
    const reports = [
      { "watch:import": known, "watch:require": fresh("a.json") },
      { "watch:import": [], "watch:require": fresh("b.json") },
      { "watch:import": fresh("c.json"), "watch:require": known },
      { "watch:import": known, "watch:glob": [glob] },
      { "watch:import": known, app: "data" },
      { "watch:import": [...known, ...fresh("d.json")] },
    ];
    writeFileSync(join(root, "reports.json"), JSON.stringify(reports));
    const { messages, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(0);
    expect(messages).toEqual(expect.arrayContaining(reports));
  });

  test("the sink sends each file of a list once, as a URL in a report of its own", async () => {
    const root = project({
      "package.json": ESM,
      "a.json": "{}",
      "b.json": "{}",
      "c.json": "{}",
      "main.mjs": [
        'import { resolve } from "node:path";',
        `import { watchSink } from ${JSON.stringify(pathToFileURL(join(CORE, "watch-report.mjs")).href)};`,
        "const url = (name) => new URL(name, import.meta.url).href;",
        "const sink = watchSink();",
        'sink({ "watch:import": [url("a.json")] });',
        'sink({ "watch:import": [url("a.json"), url("b.json"), resolve("c.json")] });',
        'sink({ "watch:import": [url("c.json"), url("b.json")] });',
        "",
      ].join("\n"),
    });
    const { messages, code, stderr } = await spy(root, ["./main.mjs"]);
    expect(code, stderr).toBe(0);
    const reports = ["a.json", "b.json", "c.json"].map((name) => ({
      "watch:import": [pathToFileURL(join(root, name)).href],
    }));
    expect(messages.filter((message) => JSON.stringify(message).includes(".json"))).toEqual(
      reports,
    );
  });

  // Vite bundles a config, imports the bundle and deletes it. A watcher that has the bundle takes
  // the deletion for an edit, on every run (voidzero-dev/vite-plus#4130).
  test.each([
    ["the main thread", "load.mjs", {}],
    ["a worker", "main.mjs", { "main.mjs": WORKER.replace("app.mts", "load.mjs") }],
  ])("a config bundle Vite imports in %s is not reported", async (_, entry, files) => {
    const stamp = "timestamp-1766650000000";
    const root = project({
      "package.json": ESM,
      "load.mjs": [
        'import { mkdirSync, rmSync, writeFileSync } from "node:fs";',
        'mkdirSync("node_modules/.vite-temp", { recursive: true });',
        "for (const [file, source] of [",
        `  ["vite.config.mts.${stamp}-1a2b3c4d5e6f.mjs", 'import "./dep.mjs";'],`,
        `  ["node_modules/.vite-temp/vite.config.ts.${stamp}-6f5e4d3c2b1a.mjs", ""],`,
        // Files of the app.
        `  ["${stamp}-1a2b.mjs", ""],`,
        `  ["data.${stamp}.mjs", ""],`,
        `  ["data.${stamp}-1a2b.js", ""],`,
        "]) {",
        "  writeFileSync(file, source);",
        "  await import(new URL(file, import.meta.url).href);",
        "  rmSync(file);",
        "}",
        "",
      ].join("\n"),
      "dep.mjs": "",
      ...files,
    });
    const { paths, code, stderr } = await spy(root, [...REGISTER, `./${entry}`]);
    expect(code, stderr).toBe(0);
    expect(paths).toEqual(
      [
        ...new Set([entry, "load.mjs"]),
        "dep.mjs",
        `${stamp}-1a2b.mjs`,
        `data.${stamp}.mjs`,
        `data.${stamp}-1a2b.js`,
      ].sort(),
    );
  });

  test("the app's own process.send() works as before", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        "const error = await new Promise((resolve) => {",
        '  const more = process.send!({ hello: "app" }, undefined, undefined, resolve);',
        '  if (typeof more !== "boolean") throw new Error(String(more));',
        "});",
        'process.send!("twice");',
        'process.send!("twice");',
        "console.log(error);",
        "",
      ].join("\n"),
    });
    const { messages, stdout, code, stderr } = await spy(root, [...REGISTER, "./main.ts"]);
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("null\n");
    const own = messages.filter((m) => typeof m === "string" || "hello" in (m as object));
    expect(own).toEqual([{ hello: "app" }, "twice", "twice"]);
  });
});

describe("glob reports", () => {
  // A loader that expands globs sends them through the same sink. They load no binding.
  const WATCH_REPORT = pathToFileURL(join(CORE, "watch-report.mjs")).href;
  const GLOB = {
    roots: [{ base: "/app/src/routes", depth: 1 }],
    include: ["/app/src/routes/*.ts"],
  };
  // `file:///app` has no drive, so Windows cannot turn it into a path.
  const APP = pathToFileURL(resolve("/app")).href;
  const url = (name: string) => `${APP}/${name}`;

  test("the main thread, a worker and a relay pass each one on, and do not drop a repeat", async () => {
    // One that exists: the sink drops a repeat of it.
    const file = pathToFileURL(join(CORE, "package.json")).href;
    const root = project({
      "main.mjs": [
        'import { Worker } from "node:worker_threads";',
        `import { createRelay, watchSink } from ${JSON.stringify(WATCH_REPORT)};`,
        "const sink = watchSink();",
        `const glob = ${JSON.stringify(GLOB)};`,
        'sink({ "watch:glob": [glob] });',
        'sink({ "watch:glob": [{ ...glob, files: ["/app/src/routes/a.ts"] }] });',
        'sink({ "watch:glob": [glob] });',
        `sink({ "watch:import": [${JSON.stringify(file)}] });`,
        `sink({ "watch:import": [${JSON.stringify(file)}] });`,
        'const worker = new Worker(new URL("./worker.mjs", import.meta.url));',
        'await new Promise((resolve) => worker.on("exit", resolve));',
        // The reports travel on a channel of their own; give it a turn after the exit.
        "await new Promise((resolve) => setTimeout(resolve, 200));",
        "const port = createRelay(sink, () => []);",
        'port.postMessage({ "watch:glob": [{ ...glob, include: ["/app/src/relay/*.ts"] }] });',
        "",
      ].join("\n"),
      "worker.mjs": [
        `import { watchSink } from ${JSON.stringify(WATCH_REPORT)};`,
        `const glob = ${JSON.stringify(GLOB)};`,
        'watchSink()({ "watch:glob": [{ ...glob, include: ["/app/src/worker/*.ts"] }] });',
        "",
      ].join("\n"),
    });
    const { messages, code, stderr } = await spy(root, ["./main.mjs"]);
    expect(code, stderr).toBe(0);
    // Node.js reports the modules it loads too.
    const sent = messages.filter((m) => {
      const record = m as Record<string, unknown[]>;
      return "watch:glob" in record || record["watch:import"]?.[0] === file;
    });
    expect(sent).toEqual([
      { "watch:glob": [GLOB] },
      { "watch:glob": [{ ...GLOB, files: ["/app/src/routes/a.ts"] }] },
      { "watch:glob": [GLOB] },
      { "watch:import": [file] },
      { "watch:glob": [{ ...GLOB, include: ["/app/src/worker/*.ts"] }] },
      { "watch:glob": [{ ...GLOB, include: ["/app/src/relay/*.ts"] }] },
    ]);
  });

  test("flush sends what takeGlobs returns, from the main thread, a worker and a relay", async () => {
    const glob = (name: string) => ({ ...GLOB, include: [`/app/src/${name}/*.ts`] });
    const root = project({
      "main.mjs": [
        'import { Worker } from "node:worker_threads";',
        `import { createRelay, flush, watchSink, withFlush } from ${JSON.stringify(WATCH_REPORT)};`,
        "const sink = watchSink();",
        `const GLOB = ${JSON.stringify(GLOB)};`,
        "const glob = (name) => ({ ...GLOB, include: [`/app/src/${name}/*.ts`] });",
        `flush(sink, () => [${JSON.stringify(url("a.ts"))}], () => [glob("main"), glob("main2")]);`,
        // Nothing to send: no message, and no `takeGlobs` at all is fine too.
        "flush(sink, () => [], () => []);",
        `flush(sink, () => [${JSON.stringify(url("b.ts"))}]);`,
        'withFlush(() => {}, sink, () => [], () => [glob("hook")])();',
        'const worker = new Worker(new URL("./worker.mjs", import.meta.url));',
        'await new Promise((resolve) => worker.on("exit", resolve));',
        "await new Promise((resolve) => setTimeout(resolve, 200));",
        // Drained when the process ends.
        'createRelay(sink, () => [], () => [glob("relay")]);',
        "",
      ].join("\n"),
      "worker.mjs": [
        `import { flush, watchSink } from ${JSON.stringify(WATCH_REPORT)};`,
        `const GLOB = ${JSON.stringify(GLOB)};`,
        "const glob = (name) => ({ ...GLOB, include: [`/app/src/${name}/*.ts`] });",
        'flush(watchSink(), () => [], () => [glob("worker")]);',
        "",
      ].join("\n"),
    });
    const { messages, code, stderr } = await spy(root, ["./main.mjs"]);
    expect(code, stderr).toBe(0);
    const sent = messages.filter((m) => {
      const record = m as Record<string, unknown[]>;
      return (
        "watch:glob" in record || record["watch:import"]?.[0]?.toString().startsWith(`${APP}/`)
      );
    });
    expect(sent).toEqual([
      { "watch:import": [url("a.ts")], "oxc-node": true },
      { "watch:glob": [glob("main"), glob("main2")], "oxc-node": true },
      { "watch:import": [url("b.ts")], "oxc-node": true },
      { "watch:glob": [glob("hook")], "oxc-node": true },
      { "watch:glob": [glob("worker")], "oxc-node": true },
      { "watch:glob": [glob("relay")], "oxc-node": true },
    ]);
  });

  test("the binding reports the import.meta.glob calls it expanded, in the main thread and a worker", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import { Worker } from "node:worker_threads";',
        "console.log(Object.keys(import.meta.glob('./routes/*.ts')));",
        'const worker = new Worker(new URL("./worker.ts", import.meta.url));',
        'await new Promise((resolve) => worker.on("exit", resolve));',
        "await new Promise((resolve) => setTimeout(resolve, 200));",
        "",
      ].join("\n"),
      "worker.ts":
        "console.log(Object.keys(import.meta.glob(['./jobs/**/*.ts', '!**/*.test.ts'], { exhaustive: true })));\n",
      "routes/a.ts": "export {};\n",
      "jobs/deep/b.ts": "export {};\n",
      "jobs/deep/b.test.ts": "export {};\n",
    });
    const { messages, stdout, code, stderr } = await spy(root, [...REGISTER, "./main.ts"], {
      WATCH_REPORT_DEPENDENCIES: "1",
      OXC_IMPORT_GLOB: "1",
    });
    expect(code, stderr).toBe(0);
    expect(stdout).toBe("[ './routes/a.ts' ]\n[ './jobs/deep/b.ts' ]\n");
    const slashed = root.replaceAll("\\", "/");
    const globs = messages
      .filter((m) => "watch:glob" in (m as object))
      .flatMap((m) => {
        expect(m).toMatchObject({ "oxc-node": true });
        return (m as { "watch:glob": unknown[] })["watch:glob"];
      });
    // The fields that are not set are not sent at all: the watcher would drop a `null`.
    expect(globs).toEqual([
      {
        roots: [{ base: `${slashed}/routes`, depth: 1 }],
        include: [`${slashed}/routes/*.ts`],
        files: [`${slashed}/routes/a.ts`],
      },
      {
        roots: [{ base: `${slashed}/jobs` }],
        include: [`${slashed}/jobs/**/*.ts`],
        exclude: [`${slashed}/jobs/**/*.test.ts`],
        dot: true,
        files: [`${slashed}/jobs/deep/b.ts`],
      },
    ]);
  });

  // The pipe takes about 64 KB on macOS before the event loop has to turn, and a script that
  // throws at the start never lets it.
  test("a long list goes through a file, so that a script that throws at the start loses no report", async () => {
    const routes = Array.from({ length: 1500 }, (_, i) => `routes/${"r".repeat(110)}${i}.ts`);
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import "./dep.ts";',
        'console.log(Object.keys(import.meta.glob("./routes/*.ts")).length);',
        "",
      ].join("\n"),
      "dep.ts": 'throw new Error("boom");\n',
      ...Object.fromEntries(routes.map((name) => [name, "export {};\n"])),
    });
    const run = async (temp: string) => {
      const env = { TMPDIR: temp, TEMP: temp, TMP: temp };
      const r = await spy(root, [...REGISTER, "./main.ts"], {
        WATCH_REPORT_DEPENDENCIES: "1",
        // This process takes report files.
        OXNODE_REPORT_FILES: String(process.pid),
        OXC_IMPORT_GLOB: "1",
        ...env,
      });
      expect(r.code, r.stderr).toBe(1);
      expect(r.stderr).toContain("boom");
      return r;
    };
    const temp = project({});
    const { messages, paths } = await run(temp);
    const [name, ...others] = readdirSync(temp).filter((n) => n.startsWith("oxnode-globs-"));
    expect(others).toEqual([]);
    const file = join(temp, name);
    expect(messages.filter((m) => "watch:glob" in (m as object))).toEqual([
      { "watch:glob": file, "oxc-node": true },
    ]);
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const [glob, ...rest] = JSON.parse(readFileSync(file, "utf8"));
    expect(rest).toEqual([]);
    const base = `${root.replaceAll("\\", "/")}/routes`;
    expect({ ...glob, files: glob.files.sort() }).toEqual({
      roots: [{ base, depth: 1 }],
      include: [`${base}/*.ts`],
      files: routes.map((n) => `${root.replaceAll("\\", "/")}/${n}`).sort(),
    });
    // Node.js reports it after the glob: without it, the fix of the script restarts nothing.
    expect(paths).toContain("dep.ts");
    // With nowhere to write the file, the script still runs as it would without a watcher.
    await run(join(temp, "missing"));
  });

  // An older `oxnode watch`, `node --watch`, or an app that forks another: none of them would read
  // the file, or remove it.
  test("a long list is sent as it is to a parent that does not say it takes files", async () => {
    const routes = Array.from({ length: 350 }, (_, i) => `routes/${"r".repeat(100)}${i}.ts`);
    const temp = project({});
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'console.log(Object.keys(import.meta.glob("./routes/*.ts")).length);',
        // Time for the pipe to take it all.
        "await new Promise((resolve) => setTimeout(resolve, 300));",
        "",
      ].join("\n"),
      ...Object.fromEntries(routes.map((name) => [name, ""])),
    });
    // The variable of the watcher the app runs under reaches what the app starts, too.
    for (const pid of [undefined, "", "1", String(process.ppid)]) {
      const { messages, stdout, stderr } = await spy(root, [...REGISTER, "./main.ts"], {
        WATCH_REPORT_DEPENDENCIES: "1",
        OXNODE_REPORT_FILES: pid,
        OXC_IMPORT_GLOB: "1",
        TMPDIR: temp,
        TEMP: temp,
        TMP: temp,
      });
      expect(stdout, stderr).toBe("350\n");
      const globs = messages.flatMap((m) => (m as Partial<WatchGlobMessage>)["watch:glob"] ?? []);
      expect(globs.map((glob) => glob.files?.length)).toEqual([350]);
      expect(readdirSync(temp).filter((n) => n.startsWith("oxnode-globs-"))).toEqual([]);
    }
  });
});

describe("the binding's watch exports", () => {
  // The binding glue is edited by hand, not regenerated; keep every entry and
  // its types in step.
  test.each([
    ["index.js", "module.exports.NAME = nativeBinding.NAME"],
    ["index.d.ts", "export declare function NAME(", "export declare class NAME {"],
    ["oxc-node.wasi.cjs", "module.exports.NAME = __napiModule.exports.NAME"],
    ["oxc-node.wasi.d.cts", "export declare function NAME(", "export declare class NAME {"],
    ["oxc-node.wasi-browser.js", "export const NAME = __napiModule.exports.NAME"],
  ])("%s", (file, pattern, classPattern = pattern) => {
    const source = readFileSync(join(CORE, file), "utf8");
    for (const name of [
      "enableWatchReport",
      "takeWatchDependencies",
      "takeWatchGlobs",
      "setImportGlob",
      "getImportGlob",
    ]) {
      expect(source).toContain(pattern.replaceAll("NAME", name));
    }
    expect(source).toContain(classPattern.replaceAll("NAME", "GlobMatcher"));
  });
});

describe("when nobody is watching", () => {
  test("no WATCH_REPORT_DEPENDENCIES: no messages", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": "{}",
      "main.ts": 'try {\n  await import("./later.js");\n} catch {}\nconsole.log("ok");\n',
    });
    const { messages, stdout, code } = await spy(root, [...REGISTER, "./main.ts"], {});
    expect(code).toBe(0);
    expect(stdout).toBe("ok\n");
    expect(messages).toEqual([]);
  });

  test("WATCH_REPORT_DEPENDENCIES without an IPC channel runs as usual", () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": "{}",
      "main.ts": 'try {\n  await import("./later.js");\n} catch {}\nconsole.log("ok");\n',
    });
    const result = spawnSync(process.execPath, [...REGISTER, "./main.ts"], {
      cwd: root,
      encoding: "utf8",
      env: { ...ENV, WATCH_REPORT_DEPENDENCIES: "1" },
      timeout: 30_000,
    });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("ok\n");
  });
});
