import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * JSON modules go through oxc-node's own resolver, so tsconfig `paths`, package `exports`
 * and conditions apply to them like they do to every other specifier. The format is decided
 * from the resolved path afterwards: `json` when the caller wrote an import attribute, and
 * `module` otherwise so the load hook can synthesise a default export plus one named export
 * per key.
 */

const CORE = fileURLToPath(new URL("../../core", import.meta.url));

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-json-"));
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

/** Run the entry point and return the value it reported as `value: <value>`. */
function reported(root: string, entry: string): string {
  // A bare specifier, resolved from the fixture's node_modules: on Windows an absolute
  // path is rejected by the ESM loader unless it is a valid file:// URL.
  const result = spawnSync(process.execPath, ["--import", "@oxc-node/core/register", entry], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined },
    timeout: 30_000,
  });
  const output = `${result.stdout}${result.stderr}`;
  expect(result.error, result.error?.message).toBeFalsy();
  expect(result.status, output).toBe(0);
  const match = /^value: (.*)$/m.exec(output);
  expect(match, `expected the entry point to report a value in:\n${output}`).toBeTruthy();
  return match![1]!.trim();
}

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    target: "ES2022",
    module: "ESNext",
    baseUrl: ".",
    resolveJsonModule: true,
    paths: { "@data/*": ["./src/*"] },
  },
});

describe("JSON modules and tsconfig paths", () => {
  const aliased = (entry: string) =>
    fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "tsconfig.json": TSCONFIG,
      "src/data.json": JSON.stringify({ v: "aliased" }),
      "entry.ts": entry,
    });

  test("a paths alias resolves with an import attribute", () => {
    const root = aliased(
      [
        'import data from "@data/data.json" with { type: "json" };',
        'console.log("value:", data.v);',
      ].join("\n"),
    );
    expect(reported(root, "./entry.ts")).toBe("aliased");
  });

  test("a paths alias resolves without an import attribute", () => {
    const root = aliased(
      ['import data from "@data/data.json";', 'console.log("value:", data.v);'].join("\n"),
    );
    expect(reported(root, "./entry.ts")).toBe("aliased");
  });

  test("a paths alias keeps the synthesised named exports", () => {
    const root = aliased(
      ['import { v } from "@data/data.json";', 'console.log("value:", v);'].join("\n"),
    );
    expect(reported(root, "./entry.ts")).toBe("aliased");
  });

  test("a paths alias resolves through a dynamic import", () => {
    const root = aliased(
      [
        'const data = await import("@data/data.json");',
        'console.log("value:", data.default.v);',
      ].join("\n"),
    );
    expect(reported(root, "./entry.ts")).toBe("aliased");
  });

  test("an `exports` subpath resolves", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "tsconfig.json": TSCONFIG,
      "node_modules/pkg/package.json": JSON.stringify({
        name: "pkg",
        version: "1.0.0",
        exports: { "./config": "./cfg/real.json" },
      }),
      "node_modules/pkg/cfg/real.json": JSON.stringify({ v: "exported" }),
      "entry.ts": ['import data from "pkg/config";', 'console.log("value:", data.v);'].join("\n"),
    });
    expect(reported(root, "./entry.ts")).toBe("exported");
  });
});

describe("JSON modules keep working", () => {
  const relative = (entry: string, json = JSON.stringify({ v: "relative" })) =>
    fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "module" }),
      "tsconfig.json": TSCONFIG,
      "data.json": json,
      "entry.ts": entry,
    });

  test.each([
    ["a default import", 'import data from "./data.json";\nconsole.log("value:", data.v);'],
    ["a named import", 'import { v } from "./data.json";\nconsole.log("value:", v);'],
    [
      "an import attribute",
      'import data from "./data.json" with { type: "json" };\nconsole.log("value:", data.v);',
    ],
    [
      "a dynamic import",
      'const data = await import("./data.json");\nconsole.log("value:", data.default.v);',
    ],
    [
      "a query string",
      'const data = await import("./data.json?v=1");\nconsole.log("value:", data.default.v);',
    ],
    [
      "a fragment",
      'const data = await import("./data.json#frag");\nconsole.log("value:", data.default.v);',
    ],
  ])("%s", (_name, entry) => {
    expect(reported(relative(entry), "./entry.ts")).toBe("relative");
  });

  // An array or a scalar has no keys to turn into named exports.
  test.each([
    ["an array", '["one","two"]', "2"],
    ["a number", "42", "42"],
    ["a string", '"text"', "text"],
  ])("%s still has a default export", (_name, json, expected) => {
    const root = relative(
      [
        'import data from "./data.json";',
        'console.log("value:", Array.isArray(data) ? data.length : data);',
      ].join("\n"),
      json,
    );
    expect(reported(root, "./entry.ts")).toBe(expected);
  });

  // The old module failed to compile for json, eval, and arguments.
  // A key named $0 must still work when the generated local is also named $0.
  test.each(["json", "eval", "arguments", "$0"])("a key named `%s` has a named export", (key) => {
    const root = relative(
      [
        `import data, { ${key} as value } from "./data.json";`,
        `console.log("value:", value === "relative" && data.${key} === "relative");`,
      ].join("\n"),
      JSON.stringify({ [key]: "relative" }),
    );
    expect(reported(root, "./entry.ts")).toBe("true");
  });

  // In an object literal, `__proto__` sets the prototype instead (issue #1010).
  test.each([
    ["at the top level", '{"__proto__":null,"v":1}', "data"],
    ["in a nested object", '{"nested":{"__proto__":null}}', "data.nested"],
    ["in an array", '[{"__proto__":null}]', "data[0]"],
  ])("a `__proto__` key %s is a property", (_name, json, object) => {
    const root = relative(
      [
        'import data from "./data.json";',
        "const { getPrototypeOf, hasOwn, prototype } = Object;",
        `const object = ${object};`,
        'console.log("value:", hasOwn(object, "__proto__"), getPrototypeOf(object) === prototype);',
      ].join("\n"),
      json,
    );
    expect(reported(root, "./entry.ts")).toBe("true true");
  });

  test("a `__proto__` key has a named export", () => {
    const root = relative(
      'import { __proto__ as value } from "./data.json";\nconsole.log("value:", value);',
      '{"__proto__":"relative"}',
    );
    expect(reported(root, "./entry.ts")).toBe("relative");
  });

  // Every URL is its own module: a `?query` variant must not share state with another.
  test("an object keeps one module instance per URL", () => {
    const root = relative(
      [
        'const a = await import("./data.json?v=1");',
        'const b = await import("./data.json?v=2");',
        'a.default.v = "mutated";',
        'console.log("value:", b.default.v);',
      ].join("\n"),
    );
    expect(reported(root, "./entry.ts")).toBe("relative");
  });

  test("an array keeps one module instance per URL", () => {
    const root = relative(
      [
        'const a = await import("./data.json?v=1");',
        'const b = await import("./data.json?v=2");',
        'a.default.push("three");',
        'console.log("value:", a.default !== b.default && b.default.length === 2);',
      ].join("\n"),
      '["one","two"]',
    );
    expect(reported(root, "./entry.ts")).toBe("true");
  });
});
