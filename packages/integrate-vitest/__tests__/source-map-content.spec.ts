import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, describe, expect, test } from "vitest";

/**
 * The source maps that the loader adds leave out the source of the file: Node.js reads the file
 * when it reports an error. A debugger and coverage tools get it in the map.
 */
const REGISTER = new URL("../../core/register.mjs", import.meta.url).href;

const LOADER = ["--import", REGISTER];

// Each thread has a WASI binding of its own. A worker does not know what the main thread found, so
// its maps have the source, and so do those of the thread of `module.register()`, which loads the
// ES modules in older versions of Node.js.
const WASI = process.env.NAPI_RS_FORCE_WASI === "true";

const root = mkdtempSync(join(tmpdir(), "oxc-node-map-content-"));
afterAll(() => rmSync(root, { force: true, recursive: true }));

const THROWS = 'const reason: string = "boom";\n\nthrow new Error(reason as string);\n';
const FILES: Record<string, string> = {
  "module.mts": THROWS,
  "commonjs.cts": THROWS,
  // Not a URL for the same file, as it is written.
  "a#b%20c/module.mts": THROWS,
  "read.mjs": [
    'import { createRequire, findSourceMap } from "node:module";',
    'import { fileURLToPath } from "node:url";',
    "const [name] = process.argv.slice(2);",
    "const url = new URL(name, import.meta.url).href;",
    'if (name.endsWith(".cts")) {',
    "  try { createRequire(import.meta.url)(name); } catch {}",
    "} else {",
    "  await import(url).catch(() => {});",
    "}",
    "const { payload } = findSourceMap(url) ?? findSourceMap(fileURLToPath(url));",
    "console.log(JSON.stringify(payload.sourcesContent ?? []));",
  ].join("\n"),
  // The worker gets the options of this thread if it has none of its own.
  "worker.mjs": [
    'import { Worker } from "node:worker_threads";',
    "const [name, ...execArgv] = process.argv.slice(2);",
    'new Worker(new URL("read.mjs", import.meta.url), {',
    "  argv: [name],",
    "  execArgv: execArgv.length > 0 ? execArgv : undefined,",
    "});",
  ].join("\n"),
  "open.cjs": 'require("node:inspector").open(0);\n',
  "inspect.json": JSON.stringify({ nodeOptions: { inspect: true, "inspect-port": 0 } }),
};
for (const [name, contents] of Object.entries(FILES)) {
  mkdirSync(dirname(join(root, name)), { recursive: true });
  writeFileSync(join(root, name), contents);
}

function run(args: string[], extraEnv: Record<string, string> = {}) {
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined, NODE_V8_COVERAGE: undefined, ...extraEnv },
    timeout: 30_000,
  });
  expect(result.error, result.error?.message).toBeFalsy();
  return result;
}

function read(args: string[], env?: Record<string, string>) {
  const result = run(args, env);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as string[];
}

// Older versions of Node.js have no such flag.
const CONFIG_FILE = "--experimental-config-file=inspect.json";
const readsConfigFile = run([CONFIG_FILE, "--eval", ""]).status === 0;

const sourcesContent = (name: string, flags: string[] = [], env?: Record<string, string>) =>
  read([...flags, ...LOADER, "./read.mjs", name], env);

test.each(["module.mts", "commonjs.cts", "a#b%20c/module.mts"])(
  "the report of an error in %s shows the line of the source",
  (name) => {
    const { status, stderr } = run(["--import", REGISTER, `./${name}`]);
    expect(status).toBe(1);
    expect(stderr).toContain("throw new Error(reason as string);");
    expect(stderr).toMatch(/module\.mts:3:7|commonjs\.cts:3:7/);
  },
);

describe.each(["./module.mts", "./commonjs.cts"])("the map of %s", (name) => {
  // The map of a file that `require()` loads has its path, and a Windows path is not a URL.
  const keepsSource = name.endsWith(".cts") ? process.platform === "win32" : WASI;
  test.skipIf(keepsSource)("has no source", () => {
    expect(sourcesContent(name)).toEqual([]);
    if (!WASI) {
      expect(read([...LOADER, "./worker.mjs", name])).toEqual([]);
      expect(read([...LOADER, "./worker.mjs", name, ...LOADER])).toEqual([]);
    }
  });

  test("has the source for a debugger", () => {
    expect(sourcesContent(name, ["--inspect=0"])).toEqual([THROWS]);
    expect(sourcesContent(name, [], { NODE_OPTIONS: "--inspect=0" })).toEqual([THROWS]);
    expect(sourcesContent(name, ["--require", "./open.cjs"])).toEqual([THROWS]);
  });

  test.skipIf(!readsConfigFile)("has the source for a debugger of a configuration file", () => {
    expect(sourcesContent(name, [CONFIG_FILE])).toEqual([THROWS]);
  });

  // Its own options do not tell that the debugger attaches to the worker too.
  test("has the source in a worker for a debugger of the main thread", () => {
    expect(read(["--inspect=0", "./worker.mjs", name, ...LOADER])).toEqual([THROWS]);
    expect(read(["--inspect=0", ...LOADER, "./worker.mjs", name, ...LOADER])).toEqual([THROWS]);
  });

  test("has the source for coverage", () => {
    const env = { NODE_V8_COVERAGE: join(root, "coverage") };
    expect(sourcesContent(name, [], env)).toEqual([THROWS]);
  });
});
