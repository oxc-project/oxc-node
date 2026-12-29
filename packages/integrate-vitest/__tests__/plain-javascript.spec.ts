import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * JavaScript with nothing to transform runs from its own source, on every load path
 * (issue #1013). `Function.prototype.toString()` shows which source ran: printed code has
 * other spaces and quotes.
 */

const REGISTER = pathToFileURL(
  fileURLToPath(new URL("../../core/register.mjs", import.meta.url)),
).href;

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function run(files: Record<string, string>, entry: string): { code: string; stack: string } {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-plain-javascript-"));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  const result = spawnSync(process.execPath, ["--import", REGISTER, entry], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined },
    timeout: 30_000,
  });
  expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout) as { code: string; stack: string };
}

const FUNCTION = "function  fail( ) { /* kept */\n\n  return new Error('here').stack }";
const REPORT = "console.log(JSON.stringify({ code: fail.toString(), stack: fail() }));\n";

const CJS = `// A comment\n\nmodule.exports = { fail };\n${FUNCTION}\n`;
const ESM = `// A comment\n\nexport { fail };\n${FUNCTION}\n`;

const CASES: [string, Record<string, string>, string][] = [
  [
    "a required CommonJS file",
    { "package.json": "{}", "lib.js": CJS, "main.cjs": `const { fail } = require("./lib.js");\n` },
    "main.cjs",
  ],
  [
    "an imported CommonJS file",
    { "package.json": "{}", "lib.js": CJS, "main.mjs": `import { fail } from "./lib.js";\n` },
    "main.mjs",
  ],
  [
    "an ES module",
    {
      "package.json": `{ "type": "module" }`,
      "lib.js": ESM,
      "main.js": `import { fail } from "./lib.js";\nawait 0;\n`,
    },
    "main.js",
  ],
  [
    "an ES module in a package without a type",
    { "package.json": "{}", "lib.js": ESM, "main.mjs": `import { fail } from "./lib.js";\n` },
    "main.mjs",
  ],
];

describe("JavaScript with nothing to transform", () => {
  test.each(CASES)("%s runs from its own source", (_name, files, entry) => {
    const { code, stack } = run({ ...files, [entry]: files[entry]! + REPORT }, entry);
    expect(code).toBe(FUNCTION);
    expect(stack).toMatch(/lib\.js:6:10\)?$/m);
  });

  const map = {
    version: 3,
    sources: ["lib.ts"],
    names: [],
    mappings: "AAAA;AAAA;AAAA;AAAA;AAAA;AAAA",
  };
  const mapUrl = `data:application/json;base64,${Buffer.from(JSON.stringify(map)).toString("base64")}`;

  // The comments of a compiled file. Node.js would show `lib.ts` for each.
  describe.each([
    ["sourceMappingURL", mapUrl],
    ["sourceURL", "lib.ts"],
  ])("a file with a `%s` comment", (directive, value) => {
    test.each(CASES)("%s keeps its own name and positions", (_name, files, entry) => {
      const { stack } = run(
        {
          ...files,
          "lib.js": `${files["lib.js"]!}//# ${directive}=${value}\n`,
          [entry]: files[entry]! + REPORT,
        },
        entry,
      );
      expect(stack).toMatch(/lib\.js:6:10\)?$/m);
      expect(stack).not.toContain("lib.ts");
    });
  });
});
