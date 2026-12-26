import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * On POSIX, Node.js reads the import specifier `//host/x.ts` as `file://host/x.ts` and rejects
 * every host but `localhost`. oxc-node loaded the local file `/host/x.ts` instead (issue #1008).
 * On Windows such a specifier is a UNC path, which `unc-paths.spec.ts` covers.
 */
const REGISTER = new URL("../../core/register.mjs", import.meta.url).href;
const IMPORTER = new URL("../../core/importer.mjs", import.meta.url).href;

const ENV = {
  ...process.env,
  NODE_OPTIONS: undefined,
  OXC_LOG: undefined,
  TS_NODE_PROJECT: undefined,
  OXC_TSCONFIG_PATH: undefined,
};

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function project(files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "oxc-node-network-")));
  roots.push(root);
  const all = { "package.json": '{ "type": "module" }', "target.mjs": 'export default "ok";\n' };
  for (const [name, source] of Object.entries({ ...all, ...files })) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source);
  }
  return root;
}

/** What `load(specifier)` gives for each specifier: the default export or the error's code. */
function results(root: string, load: string, specifiers: string[], flags: string[] = []) {
  writeFileSync(
    join(root, "main.mjs"),
    `${load}
const results = [];
for (const specifier of ${JSON.stringify(specifiers)}) {
  results.push(await load(specifier).then((module) => module.default, (error) => error.code));
}
console.log(JSON.stringify(results));
`,
  );
  const run = spawnSync(process.execPath, [...flags, "./main.mjs"], {
    cwd: root,
    encoding: "utf8",
    env: ENV,
  });
  expect(run.status, run.stderr).toBe(0);
  return JSON.parse(run.stdout) as string[];
}

const IMPORT = "const load = (specifier) => import(specifier);";

describe.skipIf(process.platform === "win32")("a specifier that starts with //", () => {
  test("is a URL with a host, as in Node.js", () => {
    const root = project({ "tsconfig.json": '{ "compilerOptions": { "allowJs": true } }' });
    const specifiers = [
      `/${root}/target.mjs`,
      `/\\${root.slice(1)}/target.mjs`,
      `//..${root}/target.mjs`,
      `file:/${root}/target.mjs`,
      `///${root.slice(1)}/target.mjs`,
      `//localhost${root}/target.mjs?v=1#a`,
      `file://localhost${root}/target.mjs`,
    ];
    const host = "ERR_INVALID_FILE_URL_HOST";
    const expected = [host, host, host, host, "ok", "ok", "ok"];
    expect(results(root, IMPORT, specifiers)).toEqual(expected);
    expect(results(root, IMPORT, specifiers, ["--import", REGISTER])).toEqual(expected);
  });

  test("can be a tsconfig alias", () => {
    const root = project({
      "tsconfig.json":
        '{ "compilerOptions": { "allowJs": true, "paths": { "//*": ["./src/*"] } } }',
      "src/lib.ts": 'const text: string = "aliased";\nexport default text;\n',
    });
    expect(results(root, IMPORT, ["//lib"], ["--import", REGISTER])).toEqual(["aliased"]);
  });

  test("is a path for require()", () => {
    // Node.js itself does not find these: it adds no `.mjs` and no `.ts`.
    const root = project({
      "tsconfig.json":
        '{ "compilerOptions": { "allowJs": true, "paths": { "@/*": ["./src/*"] } } }',
      "folder/index.ts": 'exports.default = "index" as string;\n',
    });
    const load = `import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const load = async (specifier) => require(specifier);`;
    const specifiers = [
      `/${root}/target`,
      `///${root.slice(1)}/folder`,
      `/${root}/folder`,
      `//localhost${root}/target`,
    ];
    expect(results(root, load, specifiers, ["--import", REGISTER])).toEqual([
      "ok",
      "index",
      "index",
      "MODULE_NOT_FOUND",
    ]);
  });

  test("is a path for the importer, as in jiti", () => {
    const root = project({});
    const load = (parent: string) =>
      `import { createImporter } from ${JSON.stringify(IMPORTER)};
const load = (specifier) => createImporter(${JSON.stringify(parent)}).import(specifier);`;
    const url = pathToFileURL(join(root, "main.mjs")).href;
    const specifiers = [`/${root}/target.mjs`, "//missing.mjs", `//localhost${root}/target.mjs`];
    const missing = "ERR_MODULE_NOT_FOUND";
    expect(results(root, load(url), specifiers)).toEqual(["ok", missing, missing]);
    const localhost = url.replace("file://", "file://localhost");
    expect(results(root, load(localhost), ["./target.mjs"])).toEqual(["ok"]);
  });
});
