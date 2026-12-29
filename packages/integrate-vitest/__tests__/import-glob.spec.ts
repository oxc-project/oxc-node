import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * `import.meta.glob`, expanded by the transform as Vite expands it, once
 * `OXC_IMPORT_GLOB` turns it on. Each case runs a script under the register
 * hooks: the in-thread hooks on the releases that `SYNC_HOOKS` names, the `module.register()`
 * thread on the other releases, and the `pirates` hook for `require()`.
 */
const CORE = dirname(fileURLToPath(new URL("../../core/register.mjs", import.meta.url)));
// By its real path, as in watch-report.spec.ts: the binding package is found from there.
const REGISTER = ["--import", pathToFileURL(join(CORE, "register.mjs")).href];

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true, maxRetries: 10, retryDelay: 100 });
  }
});

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oxc-node-import-glob-")));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  return root;
}

function run(root: string, entry: string, env: Record<string, string | undefined> = {}) {
  const result = spawnSync(process.execPath, [...REGISTER, entry], {
    cwd: root,
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      OXC_LOG: undefined,
      WATCH_REPORT_DEPENDENCIES: undefined,
      OXC_IMPORT_GLOB: "1",
      ...env,
    },
    timeout: 30_000,
  });
  expect(result.error, result.error?.message).toBeFalsy();
  // Node.js ends the lines of an uncaught error with CRLF on Windows.
  return { ...result, stderr: result.stderr.replaceAll("\r\n", "\n") };
}

const ESM = JSON.stringify({ private: true, type: "module" });
const UNTYPED = JSON.stringify({ private: true });
// The script from Vite+ issue #3525.
const SERVER =
  "const routes = import.meta.glob('./routes/*.ts');\nconsole.log(Object.keys(routes));\n";
const HEALTH = 'export const name: string = "health";\n';

describe("the script from the issue", () => {
  test("as an ES module entry", () => {
    const root = project({
      "package.json": ESM,
      "src/server.ts": SERVER,
      "src/routes/health.ts": HEALTH,
    });
    const result = run(root, "./src/server.ts");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("[ './routes/health.ts' ]\n");
  });

  test("in a package without type", () => {
    const root = project({
      "package.json": UNTYPED,
      "src/server.ts": SERVER,
      "src/routes/health.ts": HEALTH,
    });
    const result = run(root, "./src/server.ts");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("[ './routes/health.ts' ]\n");
  });

  test("through require(), where the output alone decides the format", () => {
    const root = project({
      "package.json": UNTYPED,
      "main.cjs": 'require("./src/server.ts");\n',
      "src/server.ts": SERVER,
      "src/routes/health.ts": HEALTH,
    });
    const result = run(root, "./main.cjs");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("[ './routes/health.ts' ]\n");
  });

  test("off without OXC_IMPORT_GLOB, as in Node.js", () => {
    const root = project({
      "package.json": ESM,
      "src/server.ts": SERVER,
      "src/routes/health.ts": HEALTH,
    });
    for (const value of [undefined, "", "0", "false"]) {
      const result = run(root, "./src/server.ts", { OXC_IMPORT_GLOB: value });
      expect(result.status, String(value)).toBe(1);
      expect(result.stderr).toContain("TypeError: (intermediate value).glob is not a function");
    }
  });

  test("on for a file that loads after the program sets OXC_IMPORT_GLOB", () => {
    const root = project({
      "package.json": UNTYPED,
      "main.cjs": [
        "const load = (file) => {",
        "  try {",
        '    return Object.keys(require(file).routes).join() || "none";',
        "  } catch {",
        '    return "off";',
        "  }",
        "};",
        'const seen = [load("./before.ts")];',
        'process.env.OXC_IMPORT_GLOB = "1";',
        'seen.push(load("./set.ts"));',
        "delete process.env.OXC_IMPORT_GLOB;",
        'seen.push(load("./deleted.ts"));',
        'console.log(seen.join(" "));',
      ].join("\n"),
      ...Object.fromEntries(
        ["before", "set", "deleted"].map((name) => [
          `${name}.ts`,
          'export const routes = import.meta.glob("./routes/*.ts");\n',
        ]),
      ),
      "routes/health.ts": HEALTH,
    });
    const result = run(root, "./main.cjs", { OXC_IMPORT_GLOB: undefined });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("off ./routes/health.ts off\n");
  });
});

describe("the forms", () => {
  test("eager modules run before the importer's own imports", () => {
    const root = project({
      "package.json": ESM,
      "main.ts": [
        'import "./instrument.ts";',
        "const routes = import.meta.glob<{ name: string }>('./routes/*.ts', { eager: true });",
        'const names = import.meta.glob("./routes/*.ts", { eager: true, import: "name" });',
        'console.log("main", Object.keys(routes), Object.values(names));',
        "",
      ].join("\n"),
      "instrument.ts": 'console.log("instrument");\n',
      "routes/a.ts": 'console.log("route a");\nexport const name: string = "a";\n',
      "routes/b.ts": 'console.log("route b");\nexport const name: string = "b";\n',
    });
    const result = run(root, "./main.ts");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "route a\nroute b\ninstrument\nmain [ './routes/a.ts', './routes/b.ts' ] [ 'a', 'b' ]\n",
    );
  });

  test("lazy imports, base, a negative pattern, and Object.values()", () => {
    const root = project({
      "package.json": ESM,
      "main.mts": [
        "const lazy = import.meta.glob(['./**/*.ts', '!**/*.test.ts'], {",
        "  base: './src/routes',",
        "  import: 'name',",
        "});",
        "console.log(Object.keys(lazy), await lazy['./deep/b.ts']());",
        "const values = Object.values(import.meta.glob('./src/routes/*.ts'));",
        "console.log(values.length, (await values[0]()).name);",
        "",
      ].join("\n"),
      "src/routes/a.ts": 'export const name: string = "a";\n',
      "src/routes/a.test.ts": 'export const name: string = "test";\n',
      "src/routes/deep/b.ts": 'export const name: string = "b";\n',
    });
    const result = run(root, "./main.mts");
    expect(result.status, result.stderr).toBe(0);
    // `a.test.ts` sorts before `a.ts`.
    expect(result.stdout).toBe("[ './a.ts', './deep/b.ts' ] b\n2 test\n");
  });

  // A specifier is a URL: without encoding, `#part.ts` would be a fragment, and `%20` would
  // load `name part.ts`. The keys stay the file names.
  test("a file name with URL characters loads its own file, eager and lazy", () => {
    const root = project({
      "package.json": ESM,
      "routes/name#part.ts": 'export default "hash";\n',
      "routes/name%20part.ts": 'export default "percent";\n',
      "routes/name part.ts": 'export default "space";\n',
      "routes/né.ts": 'export default "accent";\n',
      "eager.ts":
        "const m = import.meta.glob('./routes/*.ts', { import: 'default', eager: true });\n" +
        "console.log(JSON.stringify(m));\n",
      "lazy.ts": [
        "const m = import.meta.glob('./routes/*.ts', { import: 'default' });",
        "const out: Record<string, unknown> = {};",
        "for (const [key, load] of Object.entries(m)) out[key] = await load();",
        "console.log(JSON.stringify(out));",
        "",
      ].join("\n"),
    });
    const expected = JSON.stringify({
      "./routes/name part.ts": "space",
      "./routes/name#part.ts": "hash",
      "./routes/name%20part.ts": "percent",
      "./routes/né.ts": "accent",
    });
    for (const entry of ["./eager.ts", "./lazy.ts"]) {
      const result = run(root, entry);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim(), entry).toBe(expected);
    }
  });
});

describe("a worker with an `env` of its own", () => {
  // Issue #1009. The `env` option replaces the parent's variables, it does not add to them.
  test.each([
    ["on in the worker only", undefined, "1", "./routes/health.ts"],
    ["on in the parent only", "1", undefined, "TypeError"],
  ])("follows its own `OXC_IMPORT_GLOB`: %s", (_name, parent, worker, expected) => {
    const root = project({
      "package.json": ESM,
      "routes/health.ts": HEALTH,
      "main.mjs": [
        'import { Worker } from "node:worker_threads";',
        `const own = ${JSON.stringify({ OXC_IMPORT_GLOB: worker })};`,
        "const { OXC_IMPORT_GLOB, ...env } = process.env;",
        'new Worker(new URL("./worker.mjs", import.meta.url), { env: { ...env, ...own } });',
      ].join("\n"),
      "worker.mjs": [
        "try {",
        '  console.log(Object.keys(import.meta.glob("./routes/*.ts")).join());',
        "} catch (error) {",
        "  console.log(error.name);",
        "}",
      ].join("\n"),
    });
    const result = run(root, "./main.mjs", { OXC_IMPORT_GLOB: parent });
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(expected);
  });
});

describe("a match loads its own file", () => {
  // The resolver tries `x.ts` for a handwritten `./x.js`.
  test("with a TypeScript file of the same name beside it, eager and lazy", () => {
    const root = project({
      "package.json": ESM,
      "routes/hello.js": 'export default "js";\n',
      "routes/hello.ts": 'export default "ts" as string;\n',
      "routes/view.jsx": 'export default "jsx";\n',
      "routes/view.tsx": 'export default "tsx" as string;\n',
      "routes/mod.mjs": 'export default "mjs";\n',
      "routes/mod.mts": 'export default "mts" as string;\n',
      "routes/common.cjs": 'module.exports = "cjs";\n',
      "routes/common.cts": 'export = "cts" as string;\n',
      "main.ts": [
        'import handwritten from "./routes/hello.js";',
        'const eager = import.meta.glob("./routes/*", { eager: true, import: "default" });',
        'const lazy = import.meta.glob("./routes/*", { import: "default" });',
        "const loaded: Record<string, unknown> = {};",
        "for (const [key, load] of Object.entries(lazy)) loaded[key] = await load();",
        "console.log(JSON.stringify({ handwritten, eager, loaded }));",
        "",
      ].join("\n"),
    });
    const result = run(root, "./main.ts");
    expect(result.status, result.stderr).toBe(0);
    const modules = {
      "./routes/common.cjs": "cjs",
      "./routes/common.cts": "cts",
      "./routes/hello.js": "js",
      "./routes/hello.ts": "ts",
      "./routes/mod.mjs": "mjs",
      "./routes/mod.mts": "mts",
      "./routes/view.jsx": "jsx",
      "./routes/view.tsx": "tsx",
    };
    expect(JSON.parse(result.stdout)).toEqual({
      handwritten: "ts",
      eager: modules,
      loaded: modules,
    });
  });

  test("in createImporter()", () => {
    const root = project({
      "package.json": ESM,
      "cfg/hello.js": 'export default "js";\n',
      "cfg/hello.ts": 'export default "ts" as string;\n',
      "cfg/config.ts": [
        'import handwritten from "./hello.js";',
        'const eager = import.meta.glob("./hello.js", { eager: true, import: "default" });',
        'const lazy = import.meta.glob("./hello.js", { import: "default" });',
        'export default [handwritten, eager["./hello.js"], await lazy["./hello.js"]()];',
        "",
      ].join("\n"),
      "main.mjs": [
        `import { createImporter } from ${JSON.stringify(pathToFileURL(join(CORE, "importer.mjs")).href)};`,
        "const importer = createImporter(import.meta.url);",
        'console.log(await importer.import("./cfg/config.ts", { default: true }));',
        "",
      ].join("\n"),
    });
    const result = run(root, "./main.mjs");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("[ 'ts', 'js', 'js' ]\n");
  });

  // A build in place writes `hello.ts` next to a `hello.js` the map lists already.
  test("with a TypeScript file made beside it after the map", () => {
    const root = project({
      "package.json": ESM,
      "routes/hello.js": 'export default "js";\n',
      "routes/view.jsx": 'export default "jsx";\n',
      "routes/mod.mjs": 'export default "mjs";\n',
      "routes/common.cjs": 'module.exports = "cjs";\n',
      "main.ts": [
        'import { writeFileSync } from "node:fs";',
        'const lazy = import.meta.glob("./routes/*.{js,jsx,mjs,cjs}", { import: "default" });',
        'for (const name of ["hello.ts", "view.tsx", "mod.mts"]) {',
        '  writeFileSync(new URL(`./routes/${name}`, import.meta.url), `export default "${name}";`);',
        "}",
        'writeFileSync(new URL("./routes/common.cts", import.meta.url), `export = "common.cts";`);',
        "const loaded = await Promise.all(Object.values(lazy).map((load) => load()));",
        "console.log(Object.keys(lazy).join(), loaded.join());",
        "",
      ].join("\n"),
    });
    const result = run(root, "./main.ts");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe(
      "./routes/common.cjs,./routes/hello.js,./routes/mod.mjs,./routes/view.jsx cjs,js,mjs,jsx\n",
    );
  });

  test("not the importer, and once for the URL that Node.js gives the file", () => {
    const root = project({
      "package.json": ESM,
      "main.js": 'export default "js";\nexport const url = import.meta.url;\n',
      "main.ts": [
        'const eager = import.meta.glob("./*.js", { eager: true });',
        "const module = eager['./main.js'] as { default: string; url: string };",
        "console.log(module.default, module.url.endsWith('/main.js'));",
        "export default 1 as number;",
        "",
      ].join("\n"),
    });
    const result = run(root, "./main.ts");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("js true\n");
  });
});

describe("OxcTransformer", () => {
  // WASI has no working directory to resolve a relative one against.
  test.skipIf(process.env.NAPI_RS_FORCE_WASI === "true")(
    "a relative working directory, with both transforms",
    () => {
      const root = project({
        "package.json": ESM,
        "app/routes/a.ts": HEALTH,
        "run.mjs": [
          `import { OxcTransformer } from ${JSON.stringify(pathToFileURL(join(CORE, "index.js")).href)};`,
          "const source = 'export const routes = import.meta.glob(\"./routes/*.ts\");';",
          "for (const cwd of ['app', './app', process.cwd() + '/app']) {",
          "  const transformer = new OxcTransformer(cwd);",
          "  const sync = transformer.transform('main.ts', source).source();",
          "  const async = (await transformer.transformAsync('main.ts', source)).source();",
          "  console.log(sync.includes('./routes/a.ts'), async === sync);",
          "}",
          "",
        ].join("\n"),
      });
      const result = spawnSync(process.execPath, ["run.mjs"], {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, NODE_OPTIONS: undefined, OXC_LOG: undefined, OXC_IMPORT_GLOB: "1" },
        timeout: 30_000,
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toBe("true true\n".repeat(3));
    },
  );
});

describe("a call that cannot expand", () => {
  // The pattern needs a project root and `?raw` an import query, which oxc-node lacks.
  const RAW = "import.meta.glob('/migrations/*.sql', { query: '?raw', eager: true })";

  test("throws where it runs, at its place in the source", () => {
    const root = project({
      "package.json": ESM,
      "server.ts": [
        "interface Route {}",
        'const pattern = "./routes/*.ts";',
        "function load() {",
        "  return import.meta.glob<Route>(pattern);",
        "}",
        'console.log("before");',
        "load();",
        "",
      ].join("\n"),
    });
    const result = run(root, "./server.ts");
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("before\n");
    expect(result.stderr).toContain(
      "TypeError: Invalid glob import syntax: Could only use literals\n",
    );
    expect(result.stderr).toContain(
      "  return import.meta.glob<Route>(pattern);\n                     ^\n",
    );
    // The function that throws, and `load`, which calls it.
    expect(result.stderr).toMatch(/server\.ts:4:22\)\n +at load \(.*server\.ts:4:25\)\n/);
  });

  // It keeps the lines of the source in place instead of a map.
  test("in createImporter(), at the line of a call over several lines", () => {
    const root = project({
      "package.json": ESM,
      "config.ts": [
        "interface Route {}",
        "export default function load(pattern: string) {",
        "  return import.meta.glob<Route>(",
        "    pattern,",
        "    { eager: true },",
        "  );",
        "}",
        "",
      ].join("\n"),
      "main.mjs": [
        `import { createImporter } from ${JSON.stringify(pathToFileURL(join(CORE, "importer.mjs")).href)};`,
        "const importer = createImporter(import.meta.url);",
        'const load = await importer.import("./config.ts", { default: true });',
        "try {",
        '  load("./routes/*.ts");',
        "} catch (error) {",
        "  console.log(error.stack.match(/config\\.ts:\\d+/g).join());",
        "}",
        "",
      ].join("\n"),
    });
    const result = run(root, "./main.mjs");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("config.ts:3,config.ts:3\n");
  });

  // A module that Vite and Node.js both load tests for `import.meta.glob`, calls it only in the
  // function that the Vite side uses, or catches the error.
  test("leaves a file working that does not need its result", () => {
    const root = project({
      "package.json": ESM,
      "main.cjs": 'require("./db.ts");\n',
      "db.ts": `import { readdirSync } from "node:fs";
const read = (): string[] => readdirSync(new URL("./migrations/", import.meta.url));
const guarded = typeof import.meta.glob === "function" ? Object.keys(${RAW}) : read();
export const load = () => Object.keys(${RAW});
let caught: string[];
try {
  caught = Object.keys(${RAW});
} catch {
  caught = read();
}
const routes = import.meta.glob("./routes/*.ts");
console.log(guarded, caught, Object.keys(routes));
`,
      "migrations/001.sql": "select 1;\n",
      "routes/a.ts": HEALTH,
    });
    for (const entry of ["./db.ts", "./main.cjs"]) {
      const result = run(root, entry);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout, entry).toBe("[ '001.sql' ] [ '001.sql' ] [ './routes/a.ts' ]\n");
    }
  });
});

describe("errors", () => {
  test("a .cts file keeps its error", () => {
    const root = project({
      "package.json": UNTYPED,
      "main.cts": "const routes = import.meta.glob('./routes/*.ts');\nmodule.exports = routes;\n",
      "routes/a.ts": HEALTH,
    });
    const result = run(root, "./main.cts");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      "a `.cts` file is CommonJS, but this one uses ES module syntax (`import`, `export` or `import.meta`)",
    );
  });
});
