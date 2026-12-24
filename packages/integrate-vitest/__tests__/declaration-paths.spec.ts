import { spawnSync } from "node:child_process";
import { afterAll, expect, test } from "vitest";

import { cleanEnv, project, removeProjects } from "./helpers/watch.js";

afterAll(removeProjects);

const run = (root: string, entry: string) => {
  const r = spawnSync(process.execPath, ["--import", "@oxc-node/core/register", entry], {
    cwd: root,
    env: cleanEnv(),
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
          paths: Object.fromEntries(names.map((name) => [name, ["./types/api.d.ts"]])),
        },
      }),
      "types/api.d.ts": "export interface User {\n  id: number;\n}\n",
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
