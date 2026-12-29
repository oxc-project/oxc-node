import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * The `format` the resolve hook reports decides whether Node.js runs the file as an
 * ES module or as CommonJS. oxc_resolver only consults the nearest `package.json`
 * `"type"` for `.js` and `.ts`, so `.jsx`, `.tsx`, `.es`, `.es6` and extensionless
 * files arrived with no module type and fell through to `"commonjs"` — in a
 * `"type": "module"` package they ran with `require`/`module` in scope, and a
 * transform that emits `require(".../jsx-runtime")` bypassed the resolve hook
 * entirely, so tsconfig `paths` never applied (issue #797).
 */

const REGISTER = fileURLToPath(new URL("../../core/register.mjs", import.meta.url));
const CORE = dirname(REGISTER);

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-format-"));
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

function run(
  root: string,
  entry: string,
  extraEnv: Record<string, string> = {},
  register = "@oxc-node/core/register",
): string {
  const result = spawnSync(
    process.execPath,
    // A bare specifier resolves through the symlinked node_modules on every
    // platform, Windows included — an absolute path would not parse as a URL.
    ["--import", register, entry],
    {
      cwd: root,
      encoding: "utf8",
      env: {
        ...process.env,
        NODE_OPTIONS: undefined,
        OXC_LOG: undefined,
        TS_NODE_PROJECT: undefined,
        OXC_TSCONFIG_PATH: undefined,
        ...extraEnv,
      },
      timeout: 30_000,
    },
  );
  const output = `${result.stdout}${result.stderr}`;
  expect(result.error, result.error?.message).toBeFalsy();
  expect(result.status, output).toBe(0);
  return output;
}

function emitResolve(root: string, specifier: string): { format: string | null | undefined } {
  // `createResolve` runs the same format decision the resolve hook reports; the
  // subprocess shares the fixture's node_modules symlink through its cwd.
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `import { createResolve } from "@oxc-node/core";
const out = await createResolve({}, "${specifier}", { conditions: ["node", "import"], importAttributes: {} }, (s, c) => ({ url: s, format: c?.format }));
console.log(JSON.stringify({ format: out.format }));`,
    ],
    {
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
    },
  );
  expect(result.error, result.error?.message).toBeFalsy();
  // stderr can carry platform noise such as Node's WASI ExperimentalWarning;
  // only a nonzero exit or unreadable output means the resolve failed.
  expect(result.status, `resolve subprocess failed for ${specifier}: ${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout);
}

// The format a file ran as, plus the globals that prove it: `require` and `module`
// only exist in a CommonJS scope, and `typeof` does not throw on the missing binding.
const probe = (name: string) =>
  `console.log("${name}:", typeof require === "undefined" ? "module" : "commonjs", typeof require, typeof module);`;

const TYPE_MODULE = JSON.stringify({ name: "fx", private: true, type: "module" });

describe("resolved module format (issue #797)", () => {
  test(".tsx and .jsx in a type:module package run as ES modules", () => {
    const root = fixture({
      "package.json": TYPE_MODULE,
      // No module syntax anywhere: nothing in the source can rescue the format.
      "a.ts": `${probe("a.ts")}\n`,
      "b.tsx": `${probe("b.tsx")}\n`,
      "c.jsx": `${probe("c.jsx")}\n`,
      "entry.ts": [
        'await import("./a.ts");',
        'await import("./b.tsx");',
        'await import("./c.jsx");',
      ].join("\n"),
    });
    const output = run(root, "./entry.ts");
    // `a.ts` is the unaffected control: oxc_resolver already maps it via the
    // package `type`. `.tsx` and `.jsx` are the ones that used to run as CommonJS.
    expect(output).toContain("a.ts: module undefined undefined");
    expect(output).toContain("b.tsx: module undefined undefined");
    expect(output).toContain("c.jsx: module undefined undefined");
  });

  test.each(["./entry.tsx", "./entry.jsx"])(
    "a %s entry point in a type:module package runs as an ES module",
    (entry) => {
      // No parent URL, so the resolve hook uses `resolver.resolve` rather than
      // `resolve_with_context` — a different path to the same format decision.
      const root = fixture({
        "package.json": TYPE_MODULE,
        [entry.slice(2)]: `${probe(entry)}\n`,
      });
      expect(run(root, entry)).toContain(`${entry}: module undefined undefined`);
    },
  );

  test(".tsx and .jsx in a type:commonjs package still run as CommonJS", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "commonjs" }),
      "dep.tsx": `${probe("dep.tsx")}\nexports.dep = true;\n`,
      // Not `dep.jsx`: `./dep.jsx` resolves to `dep.tsx` first, as tsc resolves it.
      "other.jsx": `${probe("other.jsx")}\nexports.dep = true;\n`,
      "entry.ts": [
        'await import("./dep.tsx");',
        'await import("./other.jsx");',
        // Top-level await is module syntax, so the entry itself runs as an ES
        // module — the CommonJS assertions belong to the two deps above.
        'console.log("entry:", typeof module !== "undefined" ? typeof module.exports : "n/a");',
      ].join("\n"),
    });
    const output = run(root, "./entry.ts");
    expect(output).toContain("dep.tsx: commonjs function object");
    expect(output).toContain("other.jsx: commonjs function object");
    expect(output).toContain("entry: n/a");
  });

  test("a package.json without a type field keeps CommonJS", () => {
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      "entry.tsx": `${probe("entry")}\n`,
    });
    expect(run(root, "./entry.tsx")).toContain("entry: commonjs function object");
  });

  test("a tsconfig module:commonjs cannot demote a type:module .tsx file", () => {
    // `compilerOptions.module` only ever promotes toward ESM — for `.ts` it is a
    // hint for files Node.js cannot classify, and the package `type` stays
    // authoritative. `.tsx` now follows the same precedence.
    const root = fixture({
      "package.json": TYPE_MODULE,
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "CommonJS" } }),
      "entry.tsx": `${probe("entry")}\n`,
    });
    expect(run(root, "./entry.tsx")).toContain("entry: module undefined undefined");
  });

  test("the automatic jsx runtime resolves through tsconfig paths", () => {
    // Reported as CommonJS, the transform emitted `require("my-jsx/jsx-runtime")`,
    // which bypasses the resolve hook and its `paths` — MODULE_NOT_FOUND. As an
    // ES module it emits an `import`, which this resolver completes.
    const root = fixture({
      "package.json": TYPE_MODULE,
      "tsconfig.json": JSON.stringify({
        compilerOptions: {
          jsx: "react-jsx",
          jsxImportSource: "my-jsx",
          paths: { "my-jsx/jsx-runtime": ["./jsx-runtime.ts"] },
          target: "ES2022",
        },
        include: ["entry.tsx", "jsx-runtime.ts"],
      }),
      "jsx-runtime.ts": [
        'export const Fragment = "fragment";',
        "export function jsx(type: any, _props: any) {",
        '  console.log("CUSTOM-RUNTIME:", type);',
        "  return null;",
        "}",
        "export const jsxs = jsx;",
      ].join("\n"),
      "entry.tsx": "console.log(<div />);\n",
    });
    expect(run(root, "./entry.tsx")).toContain("CUSTOM-RUNTIME: div");
  });

  test.each(["./dep.es", "./dep.es6"])(
    "an unclassified %s file follows the package type",
    (dep) => {
      // `register.mjs` treats `.es`/`.es6` as source extensions, but ESM_FILE_FORMAT
      // does not classify them: Node.js runs them as the package type, so the
      // fallback decides. In `type: module` they are ES modules — code relying on
      // the old CommonJS default here was already broken under plain Node.js.
      const typeModule = fixture({
        "package.json": TYPE_MODULE,
        [dep.slice(2)]: `${probe(dep)}\n`,
        "entry.ts": `await import("${dep}");\n`,
      });
      expect(run(typeModule, "./entry.ts")).toContain(`${dep}: module undefined undefined`);

      const commonjs = fixture({
        "package.json": JSON.stringify({ name: "fx", private: true, type: "commonjs" }),
        [dep.slice(2)]: `${probe(dep)}\n`,
        "entry.ts": `await import("${dep}");\n`,
      });
      expect(run(commonjs, "./entry.ts")).toContain(`${dep}: commonjs function object`);
    },
  );

  test("an extensionless resolved file follows the package type", () => {
    // `./dep` resolves to the extensionless `dep` file; Node's ESM_FILE_FORMAT
    // answers it with the package type, the same fallback `.jsx`/`.tsx` use.
    const typeModule = fixture({
      "package.json": TYPE_MODULE,
      dep: `${probe("dep")}\n`,
      "entry.ts": 'await import("./dep");\n',
    });
    expect(run(typeModule, "./entry.ts")).toContain("dep: module undefined undefined");

    const commonjs = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true, type: "commonjs" }),
      dep: `${probe("dep")}\n`,
      "entry.ts": 'await import("./dep");\n',
    });
    expect(run(commonjs, "./entry.ts")).toContain("dep: commonjs function object");
  });

  test("an extensionless file with ESM syntax in a package without a type field runs as an ES module", () => {
    // The fallback reports "commonjs", so it is the load hook's ESM-syntax check —
    // not the format — that runs this file: as an entry point the CommonJS compile
    // was a self-cycle (ERR_REQUIRE_CYCLE_MODULE), and a named import found no
    // CommonJS exports (issue #828). The extensionless test above has no module
    // syntax, so it cannot catch a regression here.
    const root = fixture({
      "package.json": JSON.stringify({ name: "fx", private: true }),
      dep: 'export const dep = "dep-ok";\n',
      entry: [
        'import { dep } from "./dep";',
        `${probe("entry")}`,
        'console.log("dep:", dep);',
      ].join("\n"),
    });
    const output = run(root, "./entry");
    expect(output).toContain("entry: module undefined undefined");
    expect(output).toContain("dep: dep-ok");
  });

  test.each(["./asset.txt", "./asset.wasm"])(
    "%s keeps its prior classification even in a type:module package",
    (dep) => {
      // The package-type fallback covers only the source extensions the loader
      // registers plus extensionless files. A `.wasm` carries a non-JS module type
      // and an unknown textual extension is not a source file at all, so neither
      // may be reported "module". Depending on the build the hook either reports
      // "commonjs" or defers (format undefined) — both keep Node.js' own error
      // path instead of feeding a non-source file through the transformer.
      const root = fixture({
        "package.json": TYPE_MODULE,
        [dep.slice(2)]: "not javascript\n",
        "entry.ts": `await import("${dep}");\n`,
      });
      expect([undefined, null, "commonjs"]).toContain(emitResolve(root, dep).format);
    },
  );

  test("OXC_TRANSFORM_ALL runs a .tsx dependency in a type:module node_modules package as ESM", () => {
    // The resolve hook normally defers `node_modules` paths to Node.js' own
    // format lookup, so a `.tsx` dependency died with ERR_UNKNOWN_FILE_EXTENSION
    // before `load` could transform it. With OXC_TRANSFORM_ALL set the hook
    // answers the format, the dep transforms, and it runs as an ES module.
    const root = fixture({
      "package.json": TYPE_MODULE,
      "entry.ts": `await import("dep/index.tsx");\n`,
      "node_modules/dep/package.json":
        '{ "name": "dep", "type": "module", "main": "./index.tsx" }\n',
      "node_modules/dep/index.tsx": `${probe("dep/index.tsx")}\n`,
    });
    expect(run(root, "./entry.ts", { OXC_TRANSFORM_ALL: "1" })).toContain(
      "dep/index.tsx: module undefined undefined",
    );
  });

  test("OXC_TRANSFORM_ALL=typescript runs a .ts dependency in a type:module node_modules package as ESM", () => {
    // A `.ts` dependency used to keep the deferred format even under
    // `OXC_TRANSFORM_ALL`, so Node.js' module-typescript translator rejected
    // it with ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING before `load` could
    // transform it. The `typescript` mode answers the format for the
    // TypeScript family only.
    const root = fixture({
      "package.json": TYPE_MODULE,
      "entry.ts": `await import("dep/index.ts");\n`,
      "node_modules/dep/package.json":
        '{ "name": "dep", "type": "module", "main": "./index.ts" }\n',
      "node_modules/dep/index.ts": `${probe("dep/index.ts")}\nexport {};\n`,
    });
    expect(run(root, "./entry.ts", { OXC_TRANSFORM_ALL: "typescript" })).toContain(
      "dep/index.ts: module undefined undefined",
    );
  });
});

/**
 * Under `node16`, `node18` and `nodenext`, `tsc` emits each `.ts` file in the format
 * its `package.json` `"type"` gives it. The resolve hook reported every `.ts` and
 * `.tsx` file as an ES module under those settings instead, so a CommonJS file that
 * Node.js loads through the module hooks — the entry point, or a file an ES module
 * imports — ran without `require` or `module`. A file with module syntax still runs
 * as an ES module: the load hook finds its syntax, as it does without a tsconfig.
 * `node20` was already right; it is listed so every `node*` setting is pinned to the
 * same result.
 */
describe("tsconfig node* module settings leave the format to the package (issue #907)", () => {
  const COMMONJS = JSON.stringify({ name: "fx", private: true, type: "commonjs" });
  const UNTYPED = JSON.stringify({ name: "fx", private: true });
  const tsconfig = (module: string) => JSON.stringify({ compilerOptions: { module } });

  test.each(["node16", "node18", "node20", "nodenext"])(
    "`module: %s`: a .ts or .tsx file without module syntax in a type:commonjs package runs as CommonJS",
    (module) => {
      const root = fixture({
        "package.json": COMMONJS,
        "tsconfig.json": tsconfig(module),
        "entry.ts": `${probe("entry.ts")}\n`,
        "dep.tsx": `${probe("dep.tsx")}\n`,
        "loader.mts": 'await import("./dep.tsx");\n',
      });
      expect(run(root, "./entry.ts")).toContain("entry.ts: commonjs function object");
      expect(run(root, "./loader.mts")).toContain("dep.tsx: commonjs function object");
    },
  );

  test("a .ts file without module syntax in a package without a type is CommonJS", () => {
    const root = fixture({
      "package.json": UNTYPED,
      "tsconfig.json": tsconfig("nodenext"),
      "entry.ts": `${probe("entry.ts")}\n`,
    });
    expect(run(root, "./entry.ts")).toContain("entry.ts: commonjs function object");
  });

  test("`import x = require()` and `export =` in a type:commonjs package run as CommonJS", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "tsconfig.json": tsconfig("nodenext"),
      "entry.ts": [
        'import os = require("node:os");',
        probe("entry.ts"),
        'console.log("os:", typeof os.platform);',
        "export = {};",
        "",
      ].join("\n"),
    });
    const output = run(root, "./entry.ts");
    expect(output).toContain("entry.ts: commonjs function object");
    expect(output).toContain("os: function");
  });

  test("a .ts file with module syntax in a package without a type still runs as an ES module", () => {
    const root = fixture({
      "package.json": UNTYPED,
      "tsconfig.json": tsconfig("nodenext"),
      "entry.ts": `${probe("entry.ts")}\nexport const ok = true;\n`,
    });
    expect(run(root, "./entry.ts")).toContain("entry.ts: module undefined undefined");
  });

  test("an ES `module` setting still makes a .ts file an ES module", () => {
    const root = fixture({
      "package.json": COMMONJS,
      "tsconfig.json": tsconfig("esnext"),
      "entry.ts": `${probe("entry.ts")}\n`,
    });
    expect(run(root, "./entry.ts")).toContain("entry.ts: module undefined undefined");
  });
});

describe("a symbolic link to a file of another package", () => {
  const RUNS_AS = {
    commonjs: "linked: commonjs function object",
    module: "linked: module undefined undefined",
  };
  const linked = (project: keyof typeof RUNS_AS, target: keyof typeof RUNS_AS, file: string) =>
    fixture({
      "package.json": JSON.stringify({ private: true, type: project }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { paths: { "@/*": ["./*"] } } }),
      "other/package.json": JSON.stringify({ private: true, type: target }),
      [`other/src/${file}`]: `${probe("linked")}\n`,
      "relative.mts": `await import("./${file}");\n`,
      "directory.mts": `await import("./linked/${file}");\n`,
      "alias.mts": `await import("@/${file}");\n`,
    });

  describe.each([
    ["module", "commonjs"],
    ["commonjs", "module"],
  ] as const)("from a type:%s project to a type:%s package", (project, target) => {
    // Windows needs a privilege to create a link to a file.
    test
      .skipIf(process.platform === "win32")
      .each(["dep.js", "dep.ts", "dep.tsx", "dep.jsx", "dep"])(
      "%s runs as its own package says",
      (file) => {
        const root = linked(project, target, file);
        symlinkSync(join("other", "src", file), join(root, file));
        for (const entry of ["./relative.mts", "./alias.mts", `./${file}`]) {
          expect.soft(run(root, entry), entry).toContain(RUNS_AS[target]);
        }
      },
    );

    test.each(["dep.js", "dep.ts", "dep.tsx"])("%s in a linked directory does too", (file) => {
      const root = linked(project, target, file);
      // `junction` is the only link type that Windows allows without a privilege.
      const type = process.platform === "win32" ? "junction" : "dir";
      symlinkSync(join(root, "other", "src"), join(root, "linked"), type);
      expect(run(root, "./directory.mts")).toContain(RUNS_AS[target]);
    });
  });

  // It keeps the path of the link, and with it the package.
  test.skipIf(process.platform === "win32")("`--preserve-symlinks` keeps the package", () => {
    const root = linked("module", "commonjs", "dep.js");
    symlinkSync(join("other", "src", "dep.js"), join(root, "dep.js"));
    const env = { NODE_OPTIONS: "--preserve-symlinks" };
    // Not through the link of the fixture, from where the WASI binding cannot be found.
    const register = pathToFileURL(REGISTER).href;
    expect(run(root, "./relative.mts", env, register)).toContain(RUNS_AS.module);
  });
});
