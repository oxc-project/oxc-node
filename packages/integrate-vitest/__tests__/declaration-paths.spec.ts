import { spawnSync } from "node:child_process";
import { afterAll, expect, test } from "vitest";

import { cleanEnv, project, removeProjects } from "./helpers/watch.js";

afterAll(removeProjects);

const run = (root: string, entry: string, env: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync(process.execPath, ["--import", "@oxc-node/core/register", entry], {
    cwd: root,
    env: cleanEnv(env),
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};

const DECLARATION = "export declare const from: string;\n";
const ENTRIES = ["main.mts", "main.cts", "main.cjs"];

/** The code of an entry that prints `<request>: <from>` for each request. */
const printFrom = (entry: string, requests: string[]) =>
  requests
    .map((request, index) =>
      /[.]c[jt]s$/.test(entry)
        ? `console.log("${request}:", require("${request}").from);\n`
        : `import * as m${index} from "${request}";\nconsole.log("${request}:", m${index}.from);\n`,
    )
    .join("");

// `paths` maps a package without its own types to declarations written for it. `tsc`
// reads them, and the program still loads the package.
test.each([
  ["main.mts", "module"],
  ["main.ts", "module"],
  ["main.ts", "commonjs"],
  ["main.cts", "commonjs"],
  ["main.cjs", "commonjs"],
])(
  '%s in a "type": "%s" package loads a package that `paths` maps to a .d.ts file',
  (entry, type) => {
    const names = ["untyped", "short", "sources"];
    const root = project({
      "package.json": JSON.stringify({ private: true, type }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          paths: {
            untyped: ["./types/untyped.d.ts"],
            // Without its extension, the target reaches `short.d.ts`.
            short: ["./types/short.d"],
            sources: ["./types/untyped.d.ts"],
          },
        },
      }),
      "types/untyped.d.ts": DECLARATION,
      "types/short.d.ts": DECLARATION,
      // Its compiled file runs, not the source beside it.
      "node_modules/sources/package.json": JSON.stringify({ name: "sources", main: "index" }),
      "node_modules/sources/index.ts": 'export const from: string = "source";\n',
      "node_modules/sources/index.js": 'exports.from = "compiled";\n',
      "node_modules/untyped/package.json": JSON.stringify({ name: "untyped", main: "index.js" }),
      "node_modules/untyped/index.js": 'exports.from = "untyped";\n',
      "node_modules/short/package.json": JSON.stringify({ name: "short", main: "index.js" }),
      "node_modules/short/index.js": 'exports.from = "short";\n',
      [entry]: names
        .map((name, index) =>
          entry.startsWith("main.c")
            ? `console.log(require("${name}").from);\n`
            : `import * as m${index} from "${name}";\nconsole.log(m${index}.from);\n`,
        )
        .join(""),
    });
    expect(run(root, entry).split("\n")).toEqual(["untyped", "short", "compiled"]);
  },
);

// `export *` stays in the compiled code, so shared types are loaded too. So are the types of
// a stylesheet, which only a bundler can load.
test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s loads an alias that has only types",
  (entry) => {
    const packages = ["api-types", "@app/types", "untyped/types", "untyped/style.css"];
    // The last two are the project's own, through `paths` and through `baseUrl`.
    const names = [...packages, "styles/theme.css", "src/theme.css"];
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          baseUrl: ".",
          paths: {
            ...Object.fromEntries(names.map((name) => [name, ["./types/api.d.ts"]])),
            "styles/theme.css": ["./types/api.d.ts", "./src/theme.css"],
          },
        },
      }),
      "types/api.d.ts": "export interface User {\n  id: number;\n}\n",
      "src/theme.css": ".title { color: red }\n",
      "node_modules/@app/types/package.json": JSON.stringify({
        name: "@app/types",
        exports: { ".": { types: "./index.d.ts" } },
      }),
      "node_modules/@app/types/index.d.ts": DECLARATION,
      "node_modules/untyped/package.json": JSON.stringify({
        name: "untyped",
        exports: { ".": "./index.js", "./style.css": "./style.css" },
      }),
      "node_modules/untyped/index.js": 'exports.from = "untyped";\n',
      "node_modules/untyped/style.css": "a { color: red }\n",
      [entry]: `${names.map((name) => (entry.endsWith(".mts") ? `export * from "${name}";\n` : `require("${name}");\n`)).join("")}console.log("ok");\n`,
    });
    expect(run(root, entry)).toBe("ok");
  },
);

test.each(["main.mts", "main.cts"])(
  "%s still applies `customConditions` to the package",
  (entry) => {
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          customConditions: ["@app/source"],
          paths: { untyped: ["./types/untyped.d.ts"] },
        },
      }),
      "types/untyped.d.ts": DECLARATION,
      "node_modules/untyped/package.json": JSON.stringify({
        name: "untyped",
        exports: { "@app/source": "./source.js", default: "./index.js" },
      }),
      "node_modules/untyped/source.js": 'exports.from = "source";\n',
      "node_modules/untyped/index.js": 'exports.from = "default";\n',
      [entry]: entry.endsWith(".cts")
        ? 'console.log(require("untyped").from);\n'
        : 'import * as untyped from "untyped";\nconsole.log(untyped.from);\n',
    });
    expect(run(root, entry)).toBe("source");
  },
);

// A declaration file has no code, so a request is resolved as if it were missing: the
// implementation can be the project's own (issue #1017).
test.each([
  ["main.mts", "module"],
  ["main.ts", "commonjs"],
  ["main.cts", "commonjs"],
  ["main.cjs", "commonjs"],
])(
  '%s in a "type": "%s" package loads the code `paths` or `baseUrl` has besides a .d.ts file',
  (entry, type) => {
    const types = "../types/api.d.ts";
    const paths = {
      second: [types, "./second.ts"],
      // Without its extension, and by the name of its output.
      extensionless: [types, "./second"],
      output: [types, "./second.js"],
      "wild/*": ["../types/*.d.ts", "./*"],
      later: [types, "../types/other.d.ts", "./missing.ts", "./style.css", "./second.ts"],
      data: [types, "./data.json"],
      "base-url": [types],
      "paths-first": [types, "./second.ts"],
      installed: [types, "./missing.ts"],
    };
    const names = Object.keys(paths).map((name) => name.replace("*", "api"));
    const root = project({
      "package.json": JSON.stringify({ private: true, type }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { module: "nodenext", allowJs: true, baseUrl: "./lib", paths },
      }),
      "types/api.d.ts": DECLARATION,
      "types/other.d.ts": DECLARATION,
      "lib/second.ts": 'export const from: string = "second";\n',
      "lib/api.ts": 'export const from: string = "api";\n',
      "lib/data.json": JSON.stringify({ from: "data" }),
      "lib/style.css": ".title { color: red }\n",
      "lib/base-url.ts": 'export const from: string = "baseUrl";\n',
      "lib/paths-first.ts": 'export const from: string = "baseUrl";\n',
      ...Object.fromEntries(
        names.map((name) => [
          `node_modules/${name}${name.includes("/") ? "" : "/index"}.js`,
          'exports.from = "installed";\n',
        ]),
      ),
      [entry]: printFrom(entry, names),
    });
    expect(run(root, entry).split("\n")).toEqual([
      "second: second",
      "extensionless: second",
      "output: second",
      "wild/api: api",
      "later: second",
      "data: data",
      "base-url: baseUrl",
      "paths-first: second",
      "installed: installed",
    ]);
  },
);

test("an import with a query or a fragment loads the code besides a .d.ts file too", () => {
  const code = 'export const from: string = import.meta.url.replace(/.*[/]/, "");\n';
  const files = {
    "exact?v=1": "api.ts?v=1",
    "exact#x": "api.ts#x",
    "wild/api?v=1": "api.ts?v=1",
    // Here the `#` is part of the name.
    "wild/named#x": "named%23x.ts",
    "base-url?v=1": "base-url.ts?v=1",
  };
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        baseUrl: "./lib",
        paths: {
          exact: ["../types/api.d.ts", "./api.ts"],
          "wild/*": ["../types/*.d.ts", "./*"],
          "base-url": ["../types/api.d.ts"],
        },
      },
    }),
    "types/api.d.ts": DECLARATION,
    "types/named#x.d.ts": DECLARATION,
    "lib/api.ts": code,
    "lib/named#x.ts": code,
    "lib/base-url.ts": code,
    "main.mts": printFrom("main.mts", Object.keys(files)),
  });
  expect(run(root, "main.mts").split("\n")).toEqual(
    Object.entries(files).map(([request, file]) => `${request}: ${file}`),
  );
});

// Its source only runs when the loader compiles dependencies.
test.each(
  ENTRIES.flatMap((entry) => [
    [entry, "0", "index.js"],
    [entry, "typescript", "index.ts"],
  ]),
)(
  "%s with OXC_TRANSFORM_ALL=%s loads %s of a package whose source is an alias target",
  (entry, transformAll, expected) => {
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          paths: { untyped: ["./types/api.d.ts", "./node_modules/untyped/src/index.ts"] },
        },
      }),
      "types/api.d.ts": DECLARATION,
      "node_modules/untyped/package.json": JSON.stringify({ name: "untyped", main: "index.js" }),
      "node_modules/untyped/index.js": 'exports.from = "index.js";\n',
      "node_modules/untyped/src/index.ts": 'export const from: string = "index.ts";\n',
      [entry]: printFrom(entry, ["untyped"]),
    });
    expect(run(root, entry, { OXC_TRANSFORM_ALL: transformAll })).toBe(`untyped: ${expected}`);
  },
);

// The rules are the ones of every alias, whatever they are, with the .d.ts file left out.
test.each(ENTRIES)("%s: a .d.ts target changes nothing about what an alias loads", (entry) => {
  const extension = entry.slice("main".length);
  const names = ["wrapped", "folder", "tool", "es6", "api/typed", "api/code"];
  if (entry === "main.mts") {
    // A `require()` throws for it.
    names.push("malformed");
  }
  const load = (types: string[]) => {
    const compilerOptions = { module: "nodenext", allowJs: true, composite: true };
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          paths: {
            wrapped: [...types, `./wrapped${extension}`],
            folder: [...types, "./node_modules/folder"],
            tool: [...types, "./lib/tool"],
            es6: [...types, "./lib/code.es6"],
            malformed: [...types, "./malformed"],
          },
        },
        files: [],
        references: [{ path: "./api" }, { path: "./tools" }],
      }),
      "api/tsconfig.json": JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          baseUrl: "..",
          paths: { "api/typed": [...types, "./shared.ts"], "api/code": types },
        },
      }),
      "tools/tsconfig.json": JSON.stringify({ compilerOptions }),
      "types/api.d.ts": DECLARATION,
      "lib/tool": 'export const from = "tool";\n',
      "lib/code.es6": 'export const from = "es6";\n',
      "malformed/package.json": "{",
      "malformed/index.js": 'export const from = "malformed";\n',
      "shared.ts": 'export const from: string = "shared";\n',
      "api/code.ts": 'export const from: string = "api";\n',
      // It has the name of the package it is written for.
      [`wrapped${extension}`]: entry.endsWith(".mts")
        ? 'import * as wrapped from "wrapped";\nexport const from = `of itself: ${!("default" in wrapped)}`;\n'
        : 'exports.from = `of itself: ${!("from" in require("wrapped"))}`;\n',
      ...Object.fromEntries(
        names.flatMap((name) => [
          [`node_modules/${name}/package.json`, JSON.stringify({ exports: "./main.js" })],
          [`node_modules/${name}/main.js`, 'exports.from = "installed";\n'],
          [`node_modules/${name}/index.js`, 'exports.from = "index";\n'],
        ]),
      ),
      [`tools/${entry}`]: printFrom(entry, names),
    });
    return run(root, `tools/${entry}`, { OXC_TSCONFIG_PATH: "tsconfig.json" });
  };
  expect(load(["./types/api.d.ts"])).toBe(load(["./types/missing.ts"]));
});
