import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, expect, test } from "vitest";

/**
 * `@oxc-node/core/importer` (issue #173) is checked against the jiti v2 behaviour it
 * copies: the parity checks run from an ES module host and from a CommonJS host, each
 * under plain `node`, and every graded check has to pass. The probes cover what the
 * checks do not — stack lines, `require()` of ES modules, cycles, memory and leaks.
 */
const FIXTURE = fileURLToPath(new URL("fixtures/importer", import.meta.url));
// Through the package's `exports`, as a tool would load it; a CommonJS host gets the same
// file through require(esm).
const IMPORTER = createRequire(import.meta.url).resolve("@oxc-node/core/importer");
// The parity checks, `info-*` rows aside.
const GRADED_CHECKS = 64;

let root: string;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "oxc-node-importer-"));
  cpSync(FIXTURE, root, { recursive: true });
  // Kept as `deps` in the repository, where `node_modules` is ignored.
  renameSync(join(root, "project", "deps"), join(root, "project", "node_modules"));
});

afterAll(() => {
  rmSync(root, { force: true, recursive: true });
});

interface Row {
  check: string;
  ok: boolean;
  detail: string;
}

function run(script: string, ...flags: string[]): Row[] {
  const result = spawnSync(process.execPath, [...flags, join(root, script), IMPORTER], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined, OXC_LOG: undefined },
    timeout: 50_000,
  });
  expect(result.error, result.error?.message).toBeFalsy();
  expect(result.status, result.stderr).toBe(0);
  return result.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Row);
}

function failures(rows: Row[]): string[] {
  return rows
    .filter((row) => !row.ok && !row.check.startsWith("info-"))
    .map((row) => `${row.check}: ${row.detail}`);
}

test.each(["host.mjs", "host.cjs"])("every jiti parity check passes from %s", (host) => {
  const rows = run(host);
  expect(failures(rows)).toEqual([]);
  expect(rows.filter((row) => !row.check.startsWith("info-"))).toHaveLength(GRADED_CHECKS);
});

test("the importer probes pass", () => {
  const rows = run("probes.mjs", "--expose-gc");
  expect(failures(rows)).toEqual([]);
  expect(rows.map((row) => row.check)).toEqual([
    "stack-line-after-import",
    "stack-mapped-escaping-import",
    "cts-requires-esm-ts",
    "cts-requires-esm-graph",
    "require-tla-is-async-module-error",
    "require-cached-tla-is-async-module-error",
    "require-cached-native-tla-is-async-module-error",
    "default-and-namespace-import",
    "require-evaluating-tla-is-async-module-error",
    "require-resolve-paths",
    "esmodule-commonjs-interop",
    "commonjs-variables-in-es-module",
    "commonjs-hidden-named-export",
    "data-url",
    "cycle",
    "parallel-cycle",
    "live-binding",
    "export-star",
    "export-star-ambiguous",
    "import-meta-resolve-missing",
    "directory-parent-paths",
    "package-path-not-exported",
    "package-path-exported-for-require-only",
    "package-import-not-defined",
    "new-Function-import",
    "lazy-import-after-return",
    "failed-module-retried",
    "hashbang",
    "memory-module-cache-false",
    "memory-module-cache-false-new-files",
    "memory-failed-new-files",
    "memory-failed-caught-new-files",
    "no-leak",
  ]);
});

// The importer runs the load hook's transform, so `OXC_IMPORT_GLOB` turns the expansion on
// here too; the module runner then turns the generated imports into its own calls.
test("import.meta.glob, lazy and eager", () => {
  const files: Record<string, string> = {
    "glob/package.json": JSON.stringify({ private: true }),
    "glob/main.ts": [
      'export const lazy = import.meta.glob("./routes/*.ts", { import: "name" });',
      'export const eager = import.meta.glob("./routes/*.ts", { eager: true });',
      "",
    ].join("\n"),
    "glob/routes/a.ts": 'export const name: string = "a";\n',
    "glob/routes/b.ts": 'export const name: string = "b";\n',
    "glob/host.mjs": [
      `import { createImporter } from ${JSON.stringify(pathToFileURL(IMPORTER).href)};`,
      'const { lazy, eager } = await createImporter(import.meta.url).import("./main.ts");',
      "const names = await Promise.all(Object.values(lazy).map((load) => load()));",
      "const modules = Object.entries(eager).map(([key, module]) => [key, module.name]);",
      "console.log(JSON.stringify({ keys: Object.keys(lazy), names, modules }));",
      "",
    ].join("\n"),
  };
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), contents);
  }
  const result = spawnSync(process.execPath, [join(root, "glob/host.mjs")], {
    cwd: join(root, "glob"),
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined, OXC_LOG: undefined, OXC_IMPORT_GLOB: "1" },
    timeout: 50_000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    keys: ["./routes/a.ts", "./routes/b.ts"],
    names: ["a", "b"],
    modules: [
      ["./routes/a.ts", "a"],
      ["./routes/b.ts", "b"],
    ],
  });
});

// `moduleCache: false` runs the files again, but tsconfig discovery is kept for the
// lifetime of the thread's loader context, for a folder first seen after the change too.
test("a removed tsconfig applies until a new Worker looks again", () => {
  const tsconfig = JSON.stringify({
    compilerOptions: { paths: { "@lib/x.ts": ["./src/value.ts"] } },
    include: ["src"],
  });
  const config = 'import value from "@lib/x.ts";\nexport default value as string;\n';
  const files: Record<string, string> = {
    "removed/package.json": JSON.stringify({ type: "module" }),
    "removed/tsconfig.json": tsconfig,
    "removed/src/value.ts": 'export default "workspace";\n',
    "removed/pkg/tsconfig.json": tsconfig,
    "removed/pkg/src/value.ts": 'export default "package";\n',
    "removed/pkg/scripts/a/config.ts": config,
    "removed/pkg/scripts/b/config.ts": config,
    "removed/host.mjs": `import { once } from "node:events";
import { rmSync } from "node:fs";
import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { createImporter } from ${JSON.stringify(pathToFileURL(IMPORTER).href)};
const load = (folder) => {
  const url = new URL(\`pkg/scripts/\${folder}/config.ts\`, import.meta.url);
  return createImporter(url, { moduleCache: false }).import(url, { default: true });
};
if (isMainThread) {
  const before = await load("a");
  rmSync(new URL("pkg/tsconfig.json", import.meta.url));
  const after = [await load("a"), await load("b")];
  const [worker] = await once(new Worker(new URL(import.meta.url)), "message");
  console.log(JSON.stringify({ before, after, worker }));
} else {
  parentPort.postMessage([await load("a"), await load("b")]);
}
`,
  };
  for (const [name, contents] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), contents);
  }
  const result = spawnSync(process.execPath, [join(root, "removed/host.mjs")], {
    cwd: join(root, "removed"),
    encoding: "utf8",
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      OXC_LOG: undefined,
      TS_NODE_PROJECT: undefined,
      OXC_TSCONFIG_PATH: undefined,
    },
    timeout: 50_000,
  });
  expect(result.status, result.stderr).toBe(0);
  expect(JSON.parse(result.stdout)).toEqual({
    before: "package",
    after: ["package", "package"],
    worker: ["workspace", "workspace"],
  });
});
