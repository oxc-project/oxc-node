import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compare } from "./compare.ts";

/**
 * The time to start TypeScript programs with oxc-node and with the type stripping of Node.js. It
 * fails when oxc-node is not faster, because the README says that it is.
 */

const RUNS = 20;

type ModuleType = "commonjs" | "module";

const PROGRAMS: { name: string; type: ModuleType; files: number }[] = [
  { name: "1 file, ES module", type: "module", files: 1 },
  { name: "1 file, CommonJS", type: "commonjs", files: 1 },
  { name: "200 files, ES modules", type: "module", files: 200 },
  { name: "200 files, CommonJS", type: "commonjs", files: 200 },
];

// Only syntax that Node.js can strip, and the options that its documentation recommends.
const STORE = readFileSync(new URL("./fixtures/store.ts", import.meta.url), "utf8");
const TSCONFIG = {
  compilerOptions: {
    noEmit: true,
    target: "esnext",
    module: "nodenext",
    rewriteRelativeImportExtensions: true,
    erasableSyntaxOnly: true,
    verbatimModuleSyntax: true,
  },
};

/** Each file loads the next four, down from `file-0.ts`, which prints how many files were loaded. */
function write(dir: string, type: ModuleType, files: number): void {
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type }));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(TSCONFIG));
  for (let index = 0; index < files; index++) {
    const children = [1, 2, 3, 4].map((n) => index * 4 + n).filter((child) => child < files);
    const lines = [
      ...children.map((child) =>
        type === "module"
          ? `import { files as files${child} } from "./file-${child}.ts";`
          : `const { files: files${child} }: { files: number } = require("./file-${child}.ts");`,
      ),
      STORE,
      `const files: number = ${["1", ...children.map((child) => `files${child}`)].join(" + ")};`,
      type === "module"
        ? "export { files, select, Store };"
        : "module.exports = { files, select, Store };",
    ];
    if (index === 0) lines.push("console.log(files);");
    writeFileSync(join(dir, `file-${index}.ts`), lines.join("\n"));
  }
}

const root = mkdtempSync(join(tmpdir(), "oxc-node-typescript-"));
const slower: string[] = [];
try {
  console.log(`### Node.js ${process.versions.node}\n`);
  console.log("| TypeScript program | node | oxc-node | Time saved |");
  console.log("| --- | ---: | ---: | ---: |");
  for (const { name, type, files } of PROGRAMS) {
    const cwd = join(root, `${type}-${files}`);
    write(cwd, type, files);
    const { node, oxc } = compare(cwd, "file-0.ts", String(files), RUNS);
    const saved = `${Math.round((1 - oxc / node) * 100)}%`;
    console.log(`| ${name} | ${node.toFixed(1)} ms | ${oxc.toFixed(1)} ms | ${saved} |`);
    if (oxc >= node) slower.push(name);
  }
  console.log();
} finally {
  rmSync(root, { force: true, recursive: true });
}

if (slower.length > 0) {
  console.error(
    `oxc-node is not faster than Node.js ${process.versions.node}: ${slower.join("; ")}`,
  );
  process.exitCode = 1;
}
