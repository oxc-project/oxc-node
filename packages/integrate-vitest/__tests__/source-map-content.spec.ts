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

const sourcesContent = (name: string, flags: string[] = [], env?: Record<string, string>) => {
  const result = run([...flags, "--import", REGISTER, "./read.mjs", name], env);
  expect(result.status, result.stderr).toBe(0);
  return JSON.parse(result.stdout) as string[];
};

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
  test.skipIf(process.platform === "win32" && name.endsWith(".cts"))("has no source", () => {
    expect(sourcesContent(name)).toEqual([]);
  });

  test("has the source for a debugger", () => {
    expect(sourcesContent(name, ["--inspect=0"])).toEqual([THROWS]);
    expect(sourcesContent(name, [], { NODE_OPTIONS: "--inspect=0" })).toEqual([THROWS]);
  });

  test("has the source for coverage", () => {
    const env = { NODE_V8_COVERAGE: join(root, "coverage") };
    expect(sourcesContent(name, [], env)).toEqual([THROWS]);
  });
});
