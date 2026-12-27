import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * `@oxc-node/core/register` can be loaded with `require()` (issue #946), like the
 * `importer`, `signal-ack` and `watch-report` entries. `register.mjs` has no
 * top-level await, so Node.js runs it through `require(esm)`, and it installs the
 * CommonJS hook for the files required after it.
 */

const CORE = dirname(fileURLToPath(new URL("../../core/register.mjs", import.meta.url)));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture(entry: string): string {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-register-require-"));
  roots.push(root);
  const files: Record<string, string> = {
    "package.json": JSON.stringify({ name: "fx", private: true, type: "commonjs" }),
    // An enum needs a transform: Node.js's own type stripping rejects it.
    "lib.ts": "enum Answer {\n  Value = 42,\n}\nmodule.exports = { answer: Answer.Value };\n",
    "main.cjs": entry,
  };
  for (const [name, contents] of Object.entries(files)) {
    writeFileSync(join(root, name), contents);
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

function run(root: string) {
  return spawnSync(process.execPath, ["main.cjs"], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      OXC_LOG: undefined,
      TS_NODE_PROJECT: undefined,
      OXC_TSCONFIG_PATH: undefined,
    },
    timeout: 30_000,
  });
}

const [major, minor] = process.versions.node.split(".", 2).map(Number);
// `require(esm)` without a flag: Node.js 20.19+ and 22.12+.
const requireEsm = major > 22 || (major === 22 && minor >= 12) || (major === 20 && minor >= 19);

describe.runIf(requireEsm)("require('@oxc-node/core/register')", () => {
  test.each(["@oxc-node/core/register", "@oxc-node/core/register.mjs"])(
    "require(%j) registers the hook for later requires",
    (specifier) => {
      const root = fixture(
        `require(${JSON.stringify(specifier)});\n` +
          'console.log("answer:", require("./lib.ts").answer);\n',
      );
      const result = run(root);
      const output = `${result.stdout}${result.stderr}`;
      expect(result.error, result.error?.message).toBeFalsy();
      expect(output).not.toContain("ERR_PACKAGE_PATH_NOT_EXPORTED");
      expect(result.status, output).toBe(0);
      expect(result.stdout).toContain("answer: 42");
    },
  );

  // An object with a finalizer can crash a worker thread that ends (nodejs/node#68402).
  test("the hook gets its results as plain objects", () => {
    const root = fixture(`const { OxcTransformer } = require("@oxc-node/core");
const results = [];
const { constructor, ...methods } = Object.getOwnPropertyDescriptors(OxcTransformer.prototype);
for (const [name, { value: method }] of Object.entries(methods)) {
  OxcTransformer.prototype[name] = function (...args) {
    const result = method.apply(this, args);
    results.push(result);
    return result;
  };
}
require("@oxc-node/core/register");
require("./lib.ts");
console.log(results.map((result) => Object.getPrototypeOf(result) === Object.prototype));
`);
    const result = run(root);
    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    expect(result.stdout.trim()).toBe("[ true ]");
  });
});
