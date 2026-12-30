import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { runsInProcess } from "../../cli/src/in-process.js";
import { SYNC_HOOKS } from "./helpers/watch.js";

/**
 * `oxnode app.ts` runs the app in its own process. An option of Node.js before the file makes it
 * start a second one, `node --import @oxc-node/core/register app.ts`, which is the reference here.
 */
const CLI = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const SECOND_PROCESS = "--no-deprecation";

const env = {
  ...process.env,
  NODE_OPTIONS: undefined,
  // With it, `oxnode` starts a second process.
  OXC_ASYNC_HOOKS: undefined,
  // CI sets `OXC_LOG` globally, and its log goes to stderr.
  OXC_LOG: undefined,
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "oxc-node-in-process-")));
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const apps: Record<string, string> = {
  "pid.ts": `enum Id { None = 0 }\nconsole.log(process.pid + Id.None);\n`,
  // What the app sees of how it was started.
  "main.ts": `import { createRequire } from "node:module";
import { sep } from "./dep";
enum Kind { App = "app" }
const later: string = await Promise.resolve("later");
const require = createRequire(import.meta.url);
console.log(JSON.stringify({
  kind: Kind.App, later, sep,
  argv: process.argv,
  execArgv: process.execArgv.filter((arg) => arg !== "${SECOND_PROCESS}"),
  main: (import.meta as { main?: boolean }).main,
  requireMain: require.main?.filename,
}));
`,
  "dep.ts": `export const sep: string = "|";\n`,
  "main.cts": `enum Kind { App = "app" }
console.log(Kind.App, require.main === module, module.id, module.filename, process.argv.slice(1));
`,
  "main.tsx": `const React = { createElement: (tag: string) => tag };\nconsole.log(<b />);\n`,
  "worker.ts": `import { isMainThread, Worker, workerData } from "node:worker_threads";
enum Depth { Last = 2 }
if (isMainThread) {
  console.log(Worker.name, Worker.length, new URL(import.meta.url).search);
  for (const [name, options] of Object.entries({
    plain: {},
    env: { env: { A: "1" } },
    execArgv: { execArgv: undefined },
  })) {
    const worker = new Worker(new URL(import.meta.url), { ...options, workerData: { name, depth: 1 } });
    await new Promise((resolve) => worker.once("exit", resolve));
  }
} else {
  console.log(workerData, process.execArgv.length > 0);
  if (workerData.depth < Depth.Last) {
    new Worker(new URL(import.meta.url), { workerData: { ...workerData, depth: workerData.depth + 1 } });
  }
}
`,
  "fork.ts": `import { fork } from "node:child_process";
import { fileURLToPath } from "node:url";
enum Role { Child = "child" }
if (process.argv[2] === Role.Child) {
  process.send!({ role: Role.Child });
} else {
  fork(fileURLToPath(import.meta.url), [Role.Child]).on("message", (m) => console.log(m));
}
`,
  "throws.ts": `interface Removed {
  lines: true;
}
enum Kind { Error = "it failed" }
throw new Error(Kind.Error);
`,
  "call-sites.ts": `import { getCallSites } from "node:util";
interface Removed {
  lines: true;
}
function here(...args: any[]) {
  return getCallSites(...args).map((site) => site.lineNumber);
}
console.log(here()[0], here(1), here({ sourceMap: true })[0], here(1, { sourceMap: true }));
try {
  here(201);
} catch (error) {
  console.log((error as NodeJS.ErrnoException).code);
}
`,
  "never.ts": `console.log("waits");\nawait new Promise(() => {});\n`,
  "syntax.ts": `const a: number = ;\n`,
  "exit-code.ts": `process.exitCode = 7;\n`,
  "folder/index.js": `console.log("folder", __filename);\n`,
  "a b#c?d%20.ts": `enum A { B = 1 }\nconsole.log(A.B, import.meta.url);\n`,
};
if (process.platform === "win32") {
  delete apps["a b#c?d%20.ts"];
}
const types = { "no type": {}, module: { type: "module" }, commonjs: { type: "commonjs" } };
for (const [type, fields] of Object.entries(types)) {
  mkdirSync(join(root, type, "folder"), { recursive: true });
  writeFileSync(join(root, type, "package.json"), JSON.stringify({ private: true, ...fields }));
  for (const [name, source] of Object.entries(apps)) {
    writeFileSync(join(root, type, name), source);
  }
}

function oxnode(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}, cli = CLI) {
  const { pid, status, signal, stdout, stderr } = spawnSync(process.execPath, [cli, ...args], {
    cwd: join(root, cwd),
    env: { ...env, ...extraEnv },
    encoding: "utf8",
  });
  return { pid, status, signal, stdout, stderr };
}

/**
 * What an app prints on stderr, without the process id in a warning (WASI has one), and without
 * the part of a stack in Node.js or a package, which can differ.
 */
const comparable = (stderr: string) =>
  stderr.replace(/^\(node:\d+\)/gm, "(node)").split(/^ {4}at .*(?:node:internal|node_modules)/m)[0];

describe.skipIf(!SYNC_HOOKS)("oxnode runs a file without a second process", () => {
  test("the app has the process id of oxnode", () => {
    const one = oxnode("module", ["pid.ts"]);
    expect(one.stdout, one.stderr).toBe(`${one.pid}\n`);
    const two = oxnode("module", [SECOND_PROCESS, "pid.ts"]);
    expect(two.stdout, two.stderr).toMatch(/^\d+\n$/);
    expect(two.stdout).not.toBe(`${two.pid}\n`);
  });

  describe.each(Object.keys(types))("package.json with %s", (type) => {
    test.each([...Object.keys(apps), "folder", "missing.ts", "dep"])("%s", (file) => {
      if (file === "pid.ts") {
        return;
      }
      const { pid: _one, ...one } = oxnode(type, [file, "a", "--b", "--help"]);
      const { pid: _two, ...two } = oxnode(type, [SECOND_PROCESS, file, "a", "--b", "--help"]);
      expect({ ...one, stderr: comparable(one.stderr) }).toEqual({
        ...two,
        stderr: comparable(two.stderr),
      });
    });
  });

  test("an uncaught error has the position in the source", () => {
    const { status, stderr } = oxnode("module", ["throws.ts"]);
    expect(status).toBe(1);
    // Node.js ends these lines with `\r\n` on Windows.
    expect(stderr).toMatch(/throws\.ts:5\r?\nthrow new Error\(Kind\.Error\);/);
    expect(stderr).toMatch(/Error: it failed\r?\n {4}at .*throws\.ts:5:7/);
  });

  test("node:test has the position of a test in the source", () => {
    const source = `import { test } from "node:test";
interface Removed {
  lines: true;
}
test("fails", () => { throw new Error("it failed"); });
`;
    writeFileSync(join(root, "module", "fails.spec.ts"), source);
    const { status, stdout } = oxnode("module", ["fails.spec.ts"]);
    expect(status).toBe(1);
    expect(stdout).toContain("fails.spec.ts:5:1");
  });

  test.each(["", "--conditions=other"])(
    "a worker has the options of the start after NODE_OPTIONS becomes %j",
    (changed) => {
      const dir = join(root, "module", "node_modules", "with-conditions");
      mkdirSync(dir, { recursive: true });
      const exports = {
        development: "./development.js",
        other: "./other.js",
        default: "./main.js",
      };
      writeFileSync(join(dir, "package.json"), JSON.stringify({ type: "module", exports }));
      for (const [name, file] of Object.entries(exports)) {
        writeFileSync(join(dir, file), `export default "${name}";\n`);
      }
      const evalCode = `const { execFileSync } = require("node:child_process");
const env = process.env.NODE_OPTIONS;
const show = "import('with-conditions').then((module) => console.log(module.default))";
const child = String(execFileSync(process.execPath, ["-e", show])).trim();
import("with-conditions").then((module) => console.log(module.default, env, "child:", child));`;
      writeFileSync(
        join(root, "module", "conditions.ts"),
        `import { isMainThread, SHARE_ENV, Worker, workerData } from "node:worker_threads";
import condition from "with-conditions";
enum Depth { Last = 2 }
const change = (value: string) => {
  if (value) process.env.NODE_OPTIONS = value;
  else delete process.env.NODE_OPTIONS;
};
const start = (options: object, code: string | URL = new URL(import.meta.url)) =>
  new Promise((resolve) => new Worker(code, options).once("exit", resolve));
if (isMainThread) {
  change(process.argv[2]);
  await start({});
  await start({ workerData: { depth: 1 } });
  // Its code runs before an --import. The process that it starts has the changed variable.
  await start({ eval: true }, ${JSON.stringify(evalCode)});
  await start({ env: SHARE_ENV, workerData: { depth: 1 } });
  // This one has the options in its own variables.
  if (process.argv[2]) await start({ env: process.env, workerData: "env" });
  console.log(condition, process.env.NODE_OPTIONS);
} else {
  const leaked = process.execArgv.includes("--require");
  console.log(condition, process.env.NODE_OPTIONS, workerData, leaked);
  if (workerData && workerData.depth < Depth.Last) {
    change("--no-warnings");
    await start({ workerData: { depth: workerData.depth + 1 } });
  }
}
`,
      );
      const NODE_OPTIONS = "--conditions=development";
      const one = oxnode("module", ["conditions.ts", changed], { NODE_OPTIONS });
      const two = oxnode("module", [SECOND_PROCESS, "conditions.ts", changed], { NODE_OPTIONS });
      expect(one.stdout, one.stderr).toBe(two.stdout);
      expect(one.stdout.match(/^development .*$/gm)).toHaveLength(7);
      expect(one.stdout).toContain(`child: ${changed ? "other" : "default"}\n`);
    },
  );

  test("--entry-url in NODE_OPTIONS keeps the query of the file", () => {
    writeFileSync(join(root, "module", "url.ts"), `console.log(import.meta.url as string);\n`);
    const { href } = pathToFileURL(join(root, "module", "url.ts"));
    // The option is for the path of oxnode too, and an absolute path of Windows is no URL.
    const cli = pathToFileURL(CLI).href;
    for (const file of ["./url.ts", href]) {
      const run = oxnode("module", [`${file}?mode=dev`], { NODE_OPTIONS: "--entry-url" }, cli);
      expect(run.stdout, run.stderr).toBe(`${href}?mode=dev\n`);
    }
  });

  // Node.js then does not know that `dist/index.js` is an ES module.
  test("the file runs when --permission hides the package.json of the CLI", () => {
    const repository = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
    const readable = [
      join(repository, "node_modules"),
      join(repository, "packages", "core"),
      join(repository, "packages", "cli", "dist"),
      join(repository, "packages", "cli", "node_modules"),
      join(root, "module"),
    ].map((path) => `"--allow-fs-read=${path.replaceAll("\\", "\\\\")}"`);
    // Without `--allow-child-process`, so that there is no second process.
    const allowed = ["--allow-addons", "--allow-wasi", "--allow-worker"];
    const NODE_OPTIONS = ["--permission", ...allowed, ...readable].join(" ");
    const { stdout, stderr } = oxnode("module", ["main.ts"], { NODE_OPTIONS });
    expect(stdout, stderr).toContain('"kind":"app"');
  });

  // Node.js lets a process read the file that it starts with.
  test("--permission needs no --allow-fs-read for the file", () => {
    const repository = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
    const readable = `"--allow-fs-read=${repository.replaceAll("\\", "\\\\")}"`;
    const allowed = ["--allow-addons", "--allow-child-process", "--allow-wasi", "--allow-worker"];
    const NODE_OPTIONS = ["--permission", ...allowed, readable].join(" ");
    const run = oxnode("module", ["exit-code.ts"], { NODE_OPTIONS });
    expect(run.status, run.stderr).toBe(7);
  });

  test("a preload in NODE_OPTIONS still runs before the file", () => {
    writeFileSync(join(root, "preload.cjs"), `console.log("preload", process.argv.length);\n`);
    const NODE_OPTIONS = `--require ${JSON.stringify(join(root, "preload.cjs"))}`;
    const { stdout, stderr } = oxnode("module", ["main.cts"], { NODE_OPTIONS });
    expect(stdout, stderr).toMatch(/^preload \d+\n[^]*app true /);
  });
});

describe.skipIf(!SYNC_HOOKS)("runMain", () => {
  test("an app can have more arguments than fit on the stack", () => {
    // Not from the command line, where the limit depends on the operating system.
    writeFileSync(
      join(root, "module", "count.js"),
      `import { argv } from "node:process";\nconsole.log(argv.length, argv[1], argv.at(-1));\n`,
    );
    const start = join(root, "module", "start.js");
    writeFileSync(
      start,
      `import { runMain } from ${JSON.stringify(new URL("../../cli/src/run-main.ts", import.meta.url).href)};
const args = Array.from({ length: 200_000 }, (_, index) => String(index));
await runMain(["count.js", ...args], {
  execArgv: [], load: async () => {}, entry: import.meta.filename, workerEnv: "",
});
`,
    );
    const { stdout, stderr } = oxnode("module", [], {}, start);
    expect(stdout, stderr).toBe(`200002 ${join(root, "module", "count.js")} 199999\n`);
  });
});

describe("runsInProcess", () => {
  const runs = (args: string[], options: Parameters<typeof runsInProcess>[1] = {}) =>
    runsInProcess(args, { env: {}, execArgv: [], pid: 2, version: "26.2.0", ...options });

  test.each([
    [["app.ts"]],
    [["./watch"]],
    [["src/app.ts", "--inspect", "--help"]],
    [["latest.ts"]],
    [["src/contest/app.ts"]],
  ])("%j", (args) => {
    expect(runs(args)).toBe(true);
  });

  test.each([
    [[]],
    [["-"]],
    [["--", "app.ts"]],
    [["--inspect", "app.ts"]],
    [["-e", "1"]],
    [["--help"]],
    [["watch", "app.ts"]],
    [["inspect", "app.ts"]],
    // `node:test` needs `--enable-source-maps` for the positions of the tests.
    [["app.test.ts"]],
    [["src/app.spec.tsx"]],
    [["app-test.mts"]],
    [["app_test.js"]],
    [["test-app.ts"]],
    [["test.ts"]],
    [["test/app.ts"]],
    [["src\\__tests__\\app.ts"]],
  ])("not %j", (args) => {
    expect(runs(args)).toBe(false);
  });

  test("needs the complete registerHooks()", () => {
    const versions = ["22.22.3", "24.11.1", "24.12.0", "26.0.0", "27.1.0"];
    const older = ["20.19.0", "22.15.0", "22.22.2", "23.11.0", "24.11.0", "25.9.0"];
    expect(versions.filter((version) => runs(["app.ts"], { version }))).toEqual(versions);
    expect(older.filter((version) => runs(["app.ts"], { version }))).toEqual([]);
    expect(runs(["app.ts"], { env: { OXC_ASYNC_HOOKS: "1" } })).toBe(false);
    expect(runs(["app.ts"], { env: { OXC_ASYNC_HOOKS: "0" } })).toBe(true);
  });

  test("not as the first process of a container, nor with options for oxnode itself", () => {
    expect(runs(["app.ts"], { pid: 1 })).toBe(false);
    expect(runs(["app.ts"], { execArgv: ["--no-warnings"] })).toBe(false);
  });

  test.each([
    ["--max-old-space-size=4096", true],
    ["--no-warnings --inspect=0", true],
    ["--conditions=require", true],
    ["--require ./a.cjs", false],
    ['"--import=./a b.mjs"', false],
    ["--no-warnings -r ./a.cjs", false],
    ["--experimental-loader=./a.mjs", false],
    ["--experimental_loader ./a.mjs", false],
    ["--inspect-brk", false],
    ["--watch-path=src", false],
    ["--preserve-symlinks-main", false],
    ["--entry-url", false],
    ["--no-entry-url", true],
  ])("NODE_OPTIONS=%s: %s", (NODE_OPTIONS, expected) => {
    expect(runs(["app.ts"], { env: { NODE_OPTIONS } })).toBe(expected);
  });
});
