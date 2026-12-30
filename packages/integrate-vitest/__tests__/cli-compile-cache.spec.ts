import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeEach, describe, expect, test } from "vitest";

import { startOxnode, stopAll, SYNC_HOOKS } from "./helpers/watch.js";

/** `oxnode app.ts` keeps the compiled code of an app in its `node_modules/.cache/oxc-node`. */
const CLI = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
const REPOSITORY = realpathSync(fileURLToPath(new URL("../../..", import.meta.url)));
const MONTH = new Date().toISOString().slice(0, 7);

const env = {
  ...process.env,
  CI: undefined,
  NODE_COMPILE_CACHE: undefined,
  NODE_DISABLE_COMPILE_CACHE: undefined,
  // The WASI binding prints one.
  NODE_NO_WARNINGS: "1",
  NODE_OPTIONS: undefined,
  NODE_V8_COVERAGE: undefined,
  // With it, `oxnode` starts a second process.
  OXC_ASYNC_HOOKS: undefined,
  // CI sets `OXC_LOG` globally, and its log goes to stderr.
  OXC_LOG: undefined,
  // The one of a task that runs these tests.
  VP_RUN_NODE_CLIENT_PATH: undefined,
};

const root = realpathSync(mkdtempSync(join(tmpdir(), "oxc-node-compile-cache-")));
const project = join(root, "project");
const cache = join(project, "node_modules", ".cache", "oxc-node");
const months = () => (existsSync(cache) ? readdirSync(cache) : []);
const entries = () =>
  months().flatMap((month) =>
    readdirSync(join(cache, month), { recursive: true, withFileTypes: true }).filter((entry) =>
      entry.isFile(),
    ),
  );

/** `NODE_OPTIONS` takes a backslash in quotes as an escape. */
const escaped = (path: string) => path.replaceAll("\\", "\\\\");

const value = (text: string) => `export const value: string = ${JSON.stringify(text)};\n`;

beforeEach(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  mkdirSync(join(project, "src"), { recursive: true });
  mkdirSync(join(project, "node_modules", "tool"), { recursive: true });
  const files = {
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "src/app.ts": `import { value } from "./dep";\nconsole.log(value);\n`,
    "src/dep.ts": value("first"),
    "src/throws.ts": `interface Removed {\n  lines: true;\n}\nthrow new Error("it failed");\n`,
    // It ends when its stdin does: Ctrl+C can end the test runner before `afterEach`.
    "src/server.ts": `console.log("READY");\nprocess.stdin.resume();\n`,
    "node_modules/tool/package.json": JSON.stringify({ name: "tool", type: "module" }),
    "node_modules/tool/cli.js": `console.log("tool");\n`,
  };
  for (const [name, source] of Object.entries(files)) {
    writeFileSync(join(project, name), source);
  }
});
// Also after a failed test, whose server would run on.
afterEach(stopAll);
afterAll(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function oxnode(args: string[], extraEnv: NodeJS.ProcessEnv = {}) {
  const options = { cwd: root, env: { ...env, ...extraEnv }, encoding: "utf8" } as const;
  return spawnSync(process.execPath, [CLI, ...args], options);
}

const APP = join("project", "src", "app.ts");

describe.skipIf(!SYNC_HOOKS)("the compile cache of oxnode", () => {
  test("the second run takes the code from node_modules/.cache", () => {
    const debug = { NODE_DEBUG_NATIVE: "COMPILE_CACHE" };
    // Node.js logs it on stderr, in some releases on stdout.
    const accepted = ({ stdout, stderr }: { stdout: string; stderr: string }) =>
      `${stdout}${stderr}`.split("\n").filter((line) => /dep\.ts.*accepted/.test(line)).length;
    const first = oxnode([APP], debug);
    expect(first.stdout, first.stderr).toContain("first\n");
    expect(accepted(first)).toBe(0);
    expect(months()).toEqual([MONTH]);
    const second = oxnode([APP], debug);
    expect(second.stdout, second.stderr).toContain("first\n");
    expect(accepted(second)).toBeGreaterThan(0);
  });

  test("an edited file runs as it is now, and adds no entry", () => {
    expect(oxnode([APP]).stdout).toBe("first\n");
    const count = entries().length;
    writeFileSync(join(project, "src", "dep.ts"), value("other"));
    expect(oxnode([APP]).stdout).toBe("other\n");
    expect(entries()).toHaveLength(count);
  });

  test("an uncaught error looks the same with and without the cache", () => {
    const [first, second] = [1, 2].map(() => oxnode([join("project", "src", "throws.ts")]));
    expect(entries().length).toBeGreaterThan(0);
    expect(first.stderr).toMatch(/Error: it failed\r?\n {4}at .*throws\.ts:4:7/);
    expect(second.stderr).toBe(first.stderr);
  });

  test.skipIf(process.platform === "win32")("a server that a signal ends has one too", async () => {
    const server = startOxnode([join("project", "src", "server.ts")], root, { debug: false, env });
    await server.waitFor(/^READY$/m);
    expect(entries()).toEqual([]);
    await expect.poll(() => entries().length, { timeout: 20_000 }).toBeGreaterThan(0);
    server.child.kill("SIGTERM");
    expect(await server.exited).toEqual({ code: null, signal: "SIGTERM" });
  });

  test("the first run of a month removes the months before", () => {
    mkdirSync(join(cache, "2001-01", "v22"), { recursive: true });
    writeFileSync(join(cache, "2001-01", "v22", "entry"), "");
    expect(oxnode([APP]).stdout).toBe("first\n");
    expect(months()).toEqual([MONTH]);
  });

  test("with NODE_DISABLE_COMPILE_CACHE nothing is removed", () => {
    mkdirSync(join(cache, "2001-01"), { recursive: true });
    expect(oxnode([APP], { NODE_DISABLE_COMPILE_CACHE: "1" }).stdout).toBe("first\n");
    expect(months()).toEqual(["2001-01"]);
  });

  test("a file in a package uses the node_modules that has the package", () => {
    mkdirSync(join(project, "node_modules", "tool", "node_modules"));
    expect(oxnode([join("project", "node_modules", "tool", "cli.js")]).stdout).toBe("tool\n");
    expect(months()).toEqual([MONTH]);
    expect(readdirSync(join(project, "node_modules", "tool", "node_modules"))).toEqual([]);
  });

  test("without a node_modules there is none", () => {
    writeFileSync(join(root, "alone.ts"), `console.log("alone" as string);\n`);
    expect(oxnode(["alone.ts"]).stdout).toBe("alone\n");
    expect(readdirSync(root).sort()).toEqual(["alone.ts", "project"]);
  });

  test("a .cache that is no folder does not stop the app", () => {
    writeFileSync(join(project, "node_modules", ".cache"), "");
    expect(oxnode([APP])).toMatchObject({ status: 0, stdout: "first\n", stderr: "" });
  });

  describe("with --permission", () => {
    // With `--allow-child-process`, there would be a second process and no cache.
    const NODE_OPTIONS = (...folders: string[]) =>
      ["--permission", "--allow-addons", "--allow-wasi", "--allow-worker"]
        .concat([REPOSITORY, ...folders].map((dir) => `"--allow-fs-read=${escaped(dir)}"`))
        .join(" ");

    test.each([undefined, "1"])(
      "the app runs when the folder above it is not readable (NODE_DISABLE_COMPILE_CACHE=%s)",
      (NODE_DISABLE_COMPILE_CACHE) => {
        const alone = join(root, "alone");
        mkdirSync(alone);
        writeFileSync(join(alone, "package.json"), JSON.stringify({ type: "module" }));
        writeFileSync(join(alone, "app.ts"), `console.log("alone" as string);\n`);
        const options = { NODE_OPTIONS: NODE_OPTIONS(alone), NODE_DISABLE_COMPILE_CACHE };
        const { stdout, stderr } = oxnode([join("alone", "app.ts")], options);
        expect(stdout, stderr).toBe("alone\n");
      },
    );

    test("the app runs when the cache is not readable, or not writable", () => {
      const src = oxnode([APP], { NODE_OPTIONS: NODE_OPTIONS(join(project, "src")) });
      expect(src.stdout, src.stderr).toBe("first\n");
      const all = oxnode([APP], { NODE_OPTIONS: NODE_OPTIONS(project) });
      expect(all.stdout, all.stderr).toBe("first\n");
      expect(entries()).toEqual([]);
    });
  });

  test("a cached task of `vp run` ignores it", () => {
    // `vp run` gives a tool the path of its client, which talks to it.
    const client = join(root, "client.cjs");
    const log = (name: string) => `${name}: (path) => console.log("${name}", path)`;
    writeFileSync(
      client,
      `exports.load = () => ({ ${log("ignoreInput")}, ${log("ignoreOutput")} });\n`,
    );
    const { stdout, stderr } = oxnode([APP], { VP_RUN_NODE_CLIENT_PATH: client });
    expect(stdout, stderr).toBe(`ignoreInput ${cache}\nignoreOutput ${cache}\nfirst\n`);
  });

  test("the processes that the app starts do not get it", () => {
    writeFileSync(
      join(project, "src", "parent.ts"),
      `import { fork } from "node:child_process";
import { getCompileCacheDir } from "node:module";
import { fileURLToPath } from "node:url";
if (process.argv[2]) console.log("child", getCompileCacheDir());
else {
  console.log("app", typeof getCompileCacheDir());
  fork(fileURLToPath(import.meta.url), ["child"]);
}
`,
    );
    const { stdout } = oxnode([join("project", "src", "parent.ts")]);
    expect(stdout).toBe("app string\nchild undefined\n");
  });

  test.each([
    ["CI", "true"],
    ["NODE_DISABLE_COMPILE_CACHE", "1"],
    ["NODE_COMPILE_CACHE", join(root, "elsewhere")],
    ["NODE_V8_COVERAGE", join(root, "coverage")],
  ])("not with %s", (name, setting) => {
    expect(oxnode([APP], { [name]: setting }).stdout).toBe("first\n");
    expect(existsSync(join(project, "node_modules", ".cache"))).toBe(false);
  });
});
