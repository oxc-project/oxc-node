import { spawnSync } from "node:child_process";
import { symlinkSync } from "node:fs";
import { join } from "node:path";
import { afterAll, expect, test } from "vitest";

import { cleanEnv, project, removeProjects } from "./helpers/watch.js";

afterAll(removeProjects);

const run = (root: string, entry: string, env: NodeJS.ProcessEnv = {}) => {
  const r = spawnSync(process.execPath, ["--import", "@oxc-node/core/register", entry], {
    cwd: root,
    env: { ...cleanEnv(), ...env },
    encoding: "utf8",
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
};

const DECLARATION = "export declare const from: string;\n";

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

// The implementation can be the project's own (issue #1017). `installed` prints when a
// package of the same name runs instead.
test.each([
  ["main.mts", "module"],
  ["main.ts", "commonjs"],
  ["main.cts", "commonjs"],
  ["main.cjs", "commonjs"],
])(
  '%s in a "type": "%s" package loads the code `paths` or `baseUrl` finds after a .d.ts file',
  (entry, type) => {
    const types = "../types/api.d.ts";
    const paths = {
      second: [types, "./second.ts"],
      // Without its extension, and by the name of its output.
      extensionless: [types, "./second"],
      output: [types, "./second.js"],
      "wild/*": ["../types/*.d.ts", "./*"],
      // Only the first target with code counts.
      later: [types, "../types/other.d.ts", "./missing.ts", "./style.css", "./second.ts"],
      data: [types, "./data.json"],
      "base-url": [types],
      "paths-first": [types, "./second.ts"],
      // It runs what it compiled, as a package that is imported by its name does.
      vendored: [types, "../node_modules/compiled/index"],
      // The loader does not compile the source of a dependency.
      "vendored-source": [types, "../node_modules/compiled/index.ts", "./second.ts"],
      "no-code": [types, "./missing.ts", "./style.css"],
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
      "lib/base-url.ts": 'export const from: string = "baseUrl";\n',
      "lib/paths-first.ts": 'export const from: string = "baseUrl";\n',
      "lib/data.json": JSON.stringify({ from: "data" }),
      "lib/style.css": "a { color: red }\n",
      ...Object.fromEntries(
        names.flatMap((name) => [
          [`node_modules/${name}/package.json`, JSON.stringify({ name, main: "index.js" })],
          [
            `node_modules/${name}/index.js`,
            `console.log("installed ${name}");\nexports.from = "installed";\n`,
          ],
        ]),
      ),
      "node_modules/compiled/package.json": JSON.stringify({ name: "compiled" }),
      "node_modules/compiled/index.ts": 'export const from: string = "source";\n',
      "node_modules/compiled/index.js": 'exports.from = "compiled";\n',
      [entry]: names
        .map((name, index) =>
          entry.startsWith("main.c")
            ? `console.log("${name}:", require("${name}").from);\n`
            : `import * as m${index} from "${name}";\nconsole.log("${name}:", m${index}.from);\n`,
        )
        .join(""),
    });
    // CI also runs the tests with `OXC_TRANSFORM_ALL`, which compiles dependencies.
    expect(run(root, entry, { OXC_TRANSFORM_ALL: "0" }).split("\n").sort()).toEqual(
      [
        "second: second",
        "extensionless: second",
        "output: second",
        "wild/api: api",
        "later: second",
        "data: data",
        "base-url: baseUrl",
        "paths-first: second",
        "vendored: compiled",
        "vendored-source: second",
        "installed no-code",
        "no-code: installed",
      ].sort(),
    );
  },
);

test("an import with a query or a fragment loads the code too", () => {
  const names = [
    "exact?v=1",
    "exact#x",
    "wild/api?v=1",
    "wild/api#x",
    "wild/named#x",
    "base-url?v=1",
  ];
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
    // Here the `#` is part of the name.
    "types/named#x.d.ts": DECLARATION,
    "lib/api.ts": "export const from: string = import.meta.url;\n",
    "lib/named.ts": "export const from: string = import.meta.url;\n",
    "lib/named#x.ts": "export const from: string = import.meta.url;\n",
    "lib/base-url.ts": "export const from: string = import.meta.url;\n",
    "main.mts": names
      .map(
        (name, index) =>
          `import * as m${index} from "${name}";\nconsole.log(m${index}.from.replace(/.*[/]/, ""));\n`,
      )
      .join(""),
  });
  expect(run(root, "main.mts").split("\n")).toEqual([
    "api.ts?v=1",
    "api.ts#x",
    "api.ts?v=1",
    "api.ts#x",
    "named%23x.ts",
    "base-url.ts?v=1",
  ]);
});

// The aliases of an explicitly named tsconfig apply to the files of the projects it
// references. A project's own alias comes first, but its `baseUrl` alone does not.
test.each(["main.mts", "main.cts"])("%s of a referenced project loads the code too", (entry) => {
  const types = "./types/api.d.ts";
  const compilerOptions = { module: "nodenext", composite: true };
  const names = ["shared", "own"];
  const main = names
    .map((name, index) =>
      entry.endsWith(".cts")
        ? `console.log(require("${name}").from);\n`
        : `import * as m${index} from "${name}";\nconsole.log(m${index}.from);\n`,
    )
    .join("");
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        paths: { shared: [types, "./lib/shared.ts"], own: [types, "./lib/shared.ts"] },
      },
      files: [],
      references: [{ path: "./app" }],
    }),
    "app/tsconfig.json": JSON.stringify({
      compilerOptions: { ...compilerOptions, baseUrl: "./src" },
      references: [{ path: "./nested" }],
    }),
    "app/nested/tsconfig.json": JSON.stringify({
      compilerOptions: { ...compilerOptions, paths: { own: [`../../${types}`, "./own.ts"] } },
    }),
    "types/api.d.ts": DECLARATION,
    "lib/shared.ts": 'export const from: string = "shared";\n',
    "app/nested/own.ts": 'export const from: string = "own";\n',
    [`app/${entry}`]: main,
    [`app/nested/${entry}`]: main,
  });
  const env = { OXC_TSCONFIG_PATH: "tsconfig.json" };
  expect(run(root, `app/${entry}`, env).split("\n")).toEqual(["shared", "shared"]);
  expect(run(root, `app/nested/${entry}`, env).split("\n")).toEqual(["shared", "own"]);
});

// Each project has its own `baseUrl`, and the one of the project that has the alias counts.
test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s of a referenced project looks in the `baseUrl` of the project that has the alias",
  (entry) => {
    const compilerOptions = { module: "nodenext", allowJs: true, composite: true, baseUrl: "." };
    const types = ["./types/api.d.ts"];
    const own = { own: types, "own/*": types, "#own": types, extensionless: ["./types/api.d"] };
    const names = ["own", "own/sub", "#own", "extensionless", "root", "nested", "package", "other"];
    const main = names
      .map((name, index) =>
        entry.endsWith(".mts")
          ? `import * as m${index} from "${name}";\nconsole.log("${name}:", m${index}.from);\n`
          : `console.log("${name}:", require("${name}").from);\n`,
      )
      .join("");
    const files = (project: string, missing: string[]) =>
      Object.fromEntries([
        ...names
          .filter((name) => !missing.includes(name))
          .map((name) => [
            join(project, `${name}.ts`),
            `export const from: string = "${project}";\n`,
          ]),
        [join(project, "types/api.d.ts"), DECLARATION],
      ]);
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          ...compilerOptions,
          paths: { root: types, nested: types, other: types },
        },
        files: [],
        // The first one is in the importer's directory too, and has none of the aliases.
        references: [{ path: "./app/tsconfig.node.json" }, { path: "./app" }],
      }),
      "app/tsconfig.node.json": JSON.stringify({ compilerOptions, include: ["*.config.ts"] }),
      "app/tsconfig.json": JSON.stringify({
        compilerOptions: { ...compilerOptions, paths: { ...own, package: types } },
        references: [{ path: "./nested" }],
      }),
      "app/nested/tsconfig.json": JSON.stringify({
        compilerOptions: { ...compilerOptions, paths: { nested: types } },
      }),
      ...files(".", ["other"]),
      ...files("app", ["package"]),
      ...files("app/nested", []),
      ...Object.fromEntries(
        names.map((name) => [
          `node_modules/${name === "own/sub" ? name : `${name}/index`}.js`,
          'exports.from = "installed";\n',
        ]),
      ),
      [`app/${entry}`]: main,
      [`app/nested/${entry}`]: main,
    });
    const env = { OXC_TSCONFIG_PATH: "tsconfig.json" };
    const expected = (nested: string) => [
      ...Object.keys(own).map((name) => `${name.replace("*", "sub")}: app`),
      // A `require()` has always tried the `baseUrl` of the first project whose directory the
      // importer is in, and what it finds there still comes first.
      `root: ${entry === "main.mts" ? "." : "app"}`,
      `nested: ${entry === "main.mts" ? nested : "app"}`,
      // Not from the root's `baseUrl`, nor from the one of the project inside `app`.
      "package: installed",
      `other: ${entry === "main.mts" ? "installed" : "app"}`,
    ];
    expect(run(root, `app/${entry}`, env).split("\n")).toEqual(expected("."));
    expect(run(root, `app/nested/${entry}`, env).split("\n")).toEqual(expected("app/nested"));
  },
);

test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s of a project that is referenced indirectly loads the code its own alias names",
  (entry) => {
    const compilerOptions = { module: "nodenext", allowJs: true, composite: true };
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { ...compilerOptions, baseUrl: ".", paths: { api: ["./types/api.d.ts"] } },
        files: [],
        references: [{ path: "./lib" }],
      }),
      "lib/tsconfig.json": JSON.stringify({ compilerOptions, references: [{ path: "../app" }] }),
      "app/tsconfig.json": JSON.stringify({
        compilerOptions: { ...compilerOptions, paths: { api: ["./src/api.ts"] } },
      }),
      "types/api.d.ts": DECLARATION,
      "api.ts": 'export const from: string = "root";\n',
      "app/src/api.ts": 'export const from: string = "app";\n',
      [`app/${entry}`]: entry.endsWith(".mts")
        ? 'import * as api from "api";\nconsole.log(api.from);\n'
        : 'console.log(require("api").from);\n',
    });
    expect(run(root, `app/${entry}`, { OXC_TSCONFIG_PATH: "tsconfig.json" })).toBe("app");
  },
);

// `paths` apply to the files in their `baseUrl`, but a `require()` has always used the ones of
// the first project whose directory the importer is in.
test.each(["main.cts", "main.cjs"])(
  "%s outside the `baseUrl` of its project keeps the project's aliases",
  (entry) => {
    const compilerOptions = { module: "nodenext", allowJs: true, composite: true };
    const [code, types, missing] = ["./api.ts", "./types.d.ts", "./missing.ts"];
    // What each alias of the project, and then of the root, leads to.
    const aliases: Record<string, [own?: string[], root?: string[], from?: string]> = {
      "@app/types": [[types], undefined, "types"],
      "@app/source": [[code, types], undefined, "app"],
      "@app/after": [[types, code], undefined, "app"],
      "@app/root-missing": [[types], [missing], "types"],
      "@app/root-types": [[code], [types, code], "app"],
      "@app/root-code": [[code, types], [code], "app"],
      "@app/missing-types": [["./missing.d.ts", code], [code], "app"],
      // The root's alias is the one that an `import` uses.
      "@app/both": [[types, code], [types, code], "root"],
      "@app/both-folder": [["./folder", code], [types, code], "root"],
      "@app/only-root": [[missing], [types, code], "root"],
      // The root has a file for this one in its `baseUrl`, but no alias.
      "root-base-url": [[types, code], undefined, "app"],
      // For a JavaScript file, an installed package comes before the root's aliases.
      installed: [undefined, [types, code], entry === "main.cjs" ? "installed" : "root"],
    };
    const paths = (index: 0 | 1) =>
      Object.fromEntries(Object.entries(aliases).map(([name, targets]) => [name, targets[index]]));
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: { ...compilerOptions, baseUrl: ".", paths: paths(1) },
        files: [],
        references: [{ path: "./app" }],
      }),
      "app/tsconfig.json": JSON.stringify({
        compilerOptions: { ...compilerOptions, baseUrl: "./src", paths: paths(0) },
      }),
      "api.ts": 'export const from: string = "root";\n',
      "root-base-url.ts": 'export const from: string = "baseUrl";\n',
      "types.d.ts": DECLARATION,
      "app/src/api.ts": 'export const from: string = "app";\n',
      "app/src/types.d.ts": DECLARATION,
      "app/src/folder/package.json": JSON.stringify({ main: "./index.d.ts" }),
      "app/src/folder/index.d.ts": DECLARATION,
      "node_modules/installed/index.js": 'exports.from = "installed";\n',
      [`app/test/${entry}`]: Object.keys(aliases)
        .map((name) => `console.log("${name}:", require("${name}").from ?? "types");\n`)
        .join(""),
    });
    const env = { OXC_TSCONFIG_PATH: "tsconfig.json" };
    expect(run(root, `app/test/${entry}`, env).split("\n")).toEqual(
      Object.entries(aliases).map(([name, [, , from]]) => `${name}: ${from}`),
    );
  },
);

test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s looks in a `baseUrl` that the project inherits",
  (entry) => {
    const names = ["shared", "installed"];
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.base.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          baseUrl: ".",
          paths: Object.fromEntries(names.map((name) => [name, ["./types/api.d.ts"]])),
        },
      }),
      "app/tsconfig.json": JSON.stringify({ extends: "../tsconfig.base.json" }),
      "types/api.d.ts": DECLARATION,
      "shared.ts": 'export const from: string = "shared";\n',
      // Beside the config that inherits the `baseUrl`, so not in it.
      "app/shared.ts": 'export const from: string = "app";\n',
      "app/installed.ts": 'export const from: string = "app";\n',
      "node_modules/installed/index.js": 'exports.from = "installed";\n',
      [`app/${entry}`]: names
        .map((name, index) =>
          entry.endsWith(".mts")
            ? `import * as m${index} from "${name}";\nconsole.log(m${index}.from);\n`
            : `console.log(require("${name}").from);\n`,
        )
        .join(""),
    });
    expect(run(root, `app/${entry}`).split("\n")).toEqual(["shared", "installed"]);
  },
);

test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s loads a package by its `exports` when an alias names its folder too",
  (entry) => {
    const names = ["untyped", "suffixed", "folder"];
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          moduleSuffixes: [".native", ""],
          paths: {
            folder: ["./types/folder", "./node_modules/folder"],
            "*": ["./types/*.d.ts", "./node_modules/*"],
          },
        },
      }),
      "types/untyped.d.ts": DECLARATION,
      "types/suffixed.native.d.ts": DECLARATION,
      "types/folder/package.json": JSON.stringify({ main: "./index.d.ts" }),
      "types/folder/index.d.ts": DECLARATION,
      ...Object.fromEntries(
        names.flatMap((name) => [
          [
            `node_modules/${name}/package.json`,
            JSON.stringify({
              name,
              main: "./main.js",
              exports: { import: "./import.mjs", require: "./require.js" },
            }),
          ],
          [`node_modules/${name}/main.js`, 'exports.from = "main";\n'],
          [`node_modules/${name}/import.mjs`, 'export const from = "import";\n'],
          [`node_modules/${name}/require.js`, 'exports.from = "require";\n'],
        ]),
      ),
      [entry]: names
        .map((name, index) =>
          entry.endsWith(".mts")
            ? `import * as m${index} from "${name}";\nconsole.log("${name}:", m${index}.from);\n`
            : `console.log("${name}:", require("${name}").from);\n`,
        )
        .join(""),
    });
    const from = entry.endsWith(".mts") ? "import" : "require";
    expect(run(root, entry).split("\n")).toEqual(names.map((name) => `${name}: ${from}`));
  },
);

test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s finds a package where its folder is among the targets",
  (entry) => {
    const wrapper = entry.replace("main", "wrapped");
    const names = [
      "config",
      "shimmed",
      "partial/hidden",
      "linked",
      "wrapped",
      "deep/parser",
      "first",
      "dual",
    ];
    const files = (name: string, main?: string, path = ".") => ({
      [`${name}/package.json`]: JSON.stringify({
        name: name.replace("node_modules/", ""),
        main,
        exports: { [path]: { import: "./import.mjs", require: "./require.js" } },
      }),
      [`${name}/main.js`]: 'exports.from = "main";\n',
      [`${name}/import.mjs`]: 'export const from = "package";\n',
      [`${name}/require.js`]: 'exports.from = "package";\n',
    });
    const load = (request: string, index: number) =>
      entry.endsWith(".mts")
        ? `import * as m${index} from "${request}";\nconst from${index} = m${index}.from;\n`
        : `const from${index} = require("${request}").from;\n`;
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          baseUrl: ".",
          paths: {
            // Before the `baseUrl`, which has a folder of the same name.
            config: ["./types/api.d.ts", "./node_modules/config"],
            shimmed: ["./types/api.d.ts", "./node_modules/shimmed", "./shim.cjs"],
            // Not in the package's `exports`, so only the target leads to it.
            "partial/hidden": ["./types/api.d.ts", "./node_modules/partial/hidden"],
            // The `baseUrl` has the folder that `node_modules` links to.
            linked: ["./types/api.d.ts"],
            // The file that loads the package cannot be what it asks for.
            wrapped: ["./types/api.d.ts", `./${wrapper}`],
            // Only the package's `exports` name this one.
            "deep/parser": ["./types/api.d.ts", "./node_modules/deep/parser"],
            // The folder alone leads to no file, or to declarations.
            first: ["./node_modules/first", "./types/api.d.ts"],
            dual: ["./node_modules/dual"],
          },
        },
      }),
      "types/api.d.ts": DECLARATION,
      "config/index.ts": 'export const from: string = "local";\n',
      "deep/parser.ts": 'export const from: string = "local";\n',
      "first.ts": 'export const from: string = "local";\n',
      "dual.ts": 'export const from: string = "local";\n',
      "shim.cjs": 'exports.from = "shim";\n',
      [wrapper]: entry.endsWith(".mts")
        ? 'export * from "wrapped";\n'
        : 'exports.from = require("wrapped").from;\n',
      ...files("node_modules/config", "./main.js"),
      ...files("node_modules/shimmed", "./main.js"),
      ...files("node_modules/partial", "./main.js"),
      ...files("node_modules/wrapped", "./main.js"),
      ...files("node_modules/deep", undefined, "./parser"),
      ...files("node_modules/first"),
      ...files("node_modules/dual", "./index.d.ts"),
      "node_modules/dual/index.d.ts": DECLARATION,
      ...files("linked", "./main.js"),
      "node_modules/partial/hidden.js": 'exports.from = "hidden";\n',
      [entry]: names
        .map((name, index) => {
          const request = name === "wrapped" ? `./${wrapper}` : name;
          return `${load(request, index)}console.log("${name}:", from${index});\n`;
        })
        .join(""),
    });
    symlinkSync(
      join(root, "linked"),
      join(root, "node_modules", "linked"),
      process.platform === "win32" ? "junction" : "dir",
    );
    expect(run(root, entry).split("\n")).toEqual([
      "config: package",
      "shimmed: package",
      "partial/hidden: hidden",
      "linked: package",
      "wrapped: package",
      "deep/parser: package",
      "first: package",
      "dual: package",
    ]);
  },
);

// Node.js remembers what a `require()` led to for every file of the folder.
test.each([
  ["main.mts", ["wrapped", "./wrapped.mts"]],
  ["main.cts", ["wrapped", "./wrapped.cts"]],
  ["main.cjs", ["wrapped", "./wrapped.cjs"]],
  ["main.mts", ["./wrapped.mts", "wrapped"]],
  ["main.cts", ["./wrapped.cts", "wrapped"]],
  ["main.cjs", ["./wrapped.cjs", "wrapped"]],
])("%s loads a file that wraps the package it is named after: %j", (entry, requests) => {
  const wrapper = entry.replace("main", "wrapped");
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        allowJs: true,
        paths: { wrapped: ["./types/api.d.ts", `./${wrapper}`] },
      },
    }),
    "types/api.d.ts": "export declare function greet(name: string): string;\n",
    "node_modules/wrapped/package.json": JSON.stringify({ name: "wrapped", main: "index.js" }),
    "node_modules/wrapped/index.js": "exports.greet = (name) => `hello ${name}`;\n",
    [wrapper]: entry.endsWith(".mts")
      ? 'import { greet as original } from "wrapped";\nexport const greet = (name: string) => original(`dear ${name}`);\n'
      : 'const original = require("wrapped");\nexports.greet = (name) => original.greet(`dear ${name}`);\n',
    [entry]: requests
      .map((request, index) =>
        entry.endsWith(".mts")
          ? `import * as m${index} from "${request}";\nconsole.log(m${index}.greet("reader"));\n`
          : `console.log(require("${request}").greet("reader"));\n`,
      )
      .join(""),
  });
  expect(run(root, entry).split("\n")).toEqual(["hello dear reader", "hello dear reader"]);
});

// The wrapper's own code can be the next target, in the same folder.
test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s gets the wrapper each time when a target after it has the code",
  (entry) => {
    const extension = entry.slice("main".length);
    const from = (file: string, value: string) =>
      extension === ".mts"
        ? { [file + extension]: `export const from: string = ${value};\n` }
        : { [file + extension]: `exports.from = ${value};\n` };
    const wrapper = Object.values(from("wrapped", "`wrapped ${original.from}`"))[0];
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          paths: {
            wrapped: ["./types/api.d.ts", `./wrapped${extension}`, `./impl${extension}`],
          },
        },
      }),
      "types/api.d.ts": DECLARATION,
      ...from("impl", '"code"'),
      [`wrapped${extension}`]:
        extension === ".mts"
          ? `import * as original from "wrapped";\n${wrapper}`
          : `const original = require("wrapped");\n${wrapper}`,
      [entry]:
        extension === ".mts"
          ? 'for (let i = 0; i < 2; i++) console.log((await import("wrapped")).from);\n'
          : 'for (let i = 0; i < 2; i++) console.log(require("wrapped").from);\n',
    });
    expect(run(root, entry).split("\n")).toEqual(["wrapped code", "wrapped code"]);
  },
);

test.each([
  ["virtual:config", '(await import("virtual:config")).default.from'],
  ["local", 'createRequire(import.meta.url)("local").from'],
])("a synchronous hook still supplies %s next to such a file", (request, load) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        paths: { local: ["./types/api.d.ts", "./local.cts"] },
      },
    }),
    "types/api.d.ts": DECLARATION,
    "local.cts": 'exports.from = "local";\n',
    "main.mts": `import { createRequire, registerHooks } from "node:module";
createRequire(import.meta.url).resolve("local");
const url = new URL("./generated.cjs", import.meta.url).href;
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "${request}"
      ? { url, format: "commonjs", shortCircuit: true }
      : next(specifier, context),
  load: (loaded, context, next) =>
    loaded === url
      ? { format: "commonjs", source: 'exports.from = "hook";', shortCircuit: true }
      : next(loaded, context),
});
console.log(${load});
`,
  });
  expect(run(root, "main.mts")).toBe("hook");
});

test.each(["main.cts", "main.cjs"])("%s keeps its folder while it loads such a file", (entry) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        allowJs: true,
        paths: { config: ["./types/api.d.ts", "./config.cts"] },
      },
    }),
    "types/api.d.ts": DECLARATION,
    "config.cts": "exports.from = require.main.path === __dirname;\n",
    [entry]: `const file = require.resolve("config");
console.log(require("config").from);
delete require.cache[file];
console.log(require("config").from, module.path === __dirname);
`,
  });
  expect(run(root, entry).split("\n")).toEqual(["true", "true true"]);
});

// Only what comes before the package changes: which file of which package loads does not.
test.each(["main.mts", "main.cts", "main.cjs"])("%s loads the package it did before", (entry) => {
  const names = ["installed", "#imports", "workspace"];
  const types = ["./types/api.d.ts"];
  const root = project({
    "package.json": JSON.stringify({
      private: true,
      type: "module",
      imports: { "#imports": ["installed", "./fallback.cjs"] },
    }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        allowJs: true,
        paths: Object.fromEntries(names.map((name) => [name, types])),
      },
    }),
    "types/api.d.ts": DECLARATION,
    "fallback.cjs": 'exports.from = "fallback";\n',
    "node_modules/installed/package.json": JSON.stringify({ name: "installed" }),
    "node_modules/installed/index.js": 'exports.from = "installed";\n',
    // pnpm's `node_modules/.bin` scripts set `NODE_PATH` to a folder of other versions.
    "hoisted/installed/index.js": 'exports.from = "hoisted";\n',
    "hoisted/workspace/index.js": 'exports.from = "hoisted";\n',
    // Compiled in place, and linked into `node_modules`.
    "packages/workspace/package.json": JSON.stringify({ name: "workspace", main: "./index" }),
    "packages/workspace/index.ts": 'export const from: string = "source";\n',
    "packages/workspace/index.js": 'exports.from = "compiled";\n',
    [entry]: names
      .map((name, index) =>
        entry.endsWith(".mts")
          ? `import * as m${index} from "${name}";\nconsole.log(m${index}.from);\n`
          : `console.log(require("${name}").from);\n`,
      )
      .join(""),
  });
  symlinkSync(
    join(root, "packages", "workspace"),
    join(root, "node_modules", "workspace"),
    // The only link type Windows allows without elevated privileges.
    process.platform === "win32" ? "junction" : "dir",
  );
  expect(run(root, entry, { NODE_PATH: join(root, "hoisted") }).split("\n")).toEqual([
    "installed",
    "installed",
    // Node.js picks the file for a JavaScript file that calls `require()`.
    entry === "main.cjs" ? "compiled" : "source",
  ]);
});

// The project's aliases are not a dependency's.
test("a dependency keeps the package that has only types", () => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: { module: "nodenext", baseUrl: "./lib", paths: { "*": ["./*"] } },
    }),
    "lib/typed.ts": 'console.log("project");\n',
    "node_modules/typed/package.json": JSON.stringify({ name: "typed", main: "index.d.ts" }),
    "node_modules/typed/index.d.ts": DECLARATION,
    "node_modules/dep/package.json": JSON.stringify({ name: "dep", type: "module" }),
    "node_modules/dep/index.js": 'export * from "typed";\nexport const from = "dep";\n',
    "main.mts": 'import * as dep from "dep/index.js";\nconsole.log(dep.from);\n',
  });
  const env = { OXC_TSCONFIG_PATH: "tsconfig.json", OXC_TRANSFORM_ALL: "1" };
  expect(run(root, "main.mts", env)).toBe("dep");
});

// Not every Node.js version can `import` an addon of a package.
test.each(["main.mts", "main.cts", "main.cjs"])("%s finds a project's own addon", (entry) => {
  const root = project({
    "package.json": JSON.stringify({ private: true, type: "module" }),
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "nodenext",
        allowJs: true,
        paths: {
          addon: ["./types/api.d.ts", "./build/addon.node"],
          installed: ["./types/api.d.ts"],
        },
      },
    }),
    "types/api.d.ts": DECLARATION,
    "build/addon.node": "",
    "node_modules/installed/package.json": JSON.stringify({ name: "installed", main: "a.node" }),
    "node_modules/installed/a.node": "",
    [entry]: ["addon", "installed"]
      .map((name) =>
        entry.endsWith(".mts")
          ? `console.log(import.meta.resolve("${name}"));\n`
          : `console.log(require.resolve("${name}"));\n`,
      )
      .join(""),
  });
  expect(run(root, entry).replaceAll("\\", "/").split("\n")).toEqual([
    expect.stringMatching(/[/]build[/]addon[.]node$/),
    expect.stringMatching(/[/]types[/]api[.]d[.]ts$/),
  ]);
});

test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s goes on after a target with a package.json that does not parse",
  (entry) => {
    const names = ["untyped", "next", "base-url"];
    const types = "../types/api.d.ts";
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          baseUrl: "./lib",
          paths: {
            untyped: [types, "../broken"],
            next: [types, "../broken", "./code.ts"],
            "base-url": [types, "../broken"],
          },
        },
      }),
      "types/api.d.ts": DECLARATION,
      "broken/package.json": "{",
      "lib/untyped/package.json": "{",
      "lib/code.ts": 'export const from: string = "next";\n',
      "lib/base-url.ts": 'export const from: string = "baseUrl";\n',
      ...Object.fromEntries(
        names.flatMap((name) => [
          [`node_modules/${name}/package.json`, JSON.stringify({ name, main: "index.js" })],
          [`node_modules/${name}/index.js`, 'exports.from = "installed";\n'],
        ]),
      ),
      [entry]: names
        .map((name, index) =>
          entry.endsWith(".mts")
            ? `import * as m${index} from "${name}";\nconsole.log(m${index}.from);\n`
            : `console.log(require("${name}").from);\n`,
        )
        .join(""),
    });
    expect(run(root, entry).split("\n")).toEqual(["installed", "next", "baseUrl"]);
  },
);

// `export *` stays in the compiled code, so shared types are loaded too. So are the types of
// a stylesheet, which only a bundler can load.
test.each(["main.mts", "main.cts", "main.cjs"])(
  "%s loads an alias that has only types",
  (entry) => {
    const names = ["api-types", "@app/types", "untyped/types", "untyped/style.css"];
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "module" }),
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          module: "nodenext",
          allowJs: true,
          paths: Object.fromEntries(
            names.map((name) => [
              name,
              ["./types/api.d.ts", "./types/other.d.ts", "./missing.ts", "./style.css"],
            ]),
          ),
        },
      }),
      "types/api.d.ts": "export interface User {\n  id: number;\n}\n",
      "types/other.d.ts": DECLARATION,
      "style.css": "a { color: red }\n",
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
