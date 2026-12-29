import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { compare } from "./compare.ts";

/**
 * The time to start TypeScript programs with the type stripping of Node.js, with the hook of
 * oxc-node, and with `oxnode`, without and with its compile cache. It fails when one of the last
 * three is not faster than Node.js, because the README says that they are.
 */

const RUNS = 20;

type ModuleType = "commonjs" | "module";

interface Program {
  name: string;
  type: ModuleType;
  files: number;
  /** A package that the first file imports. */
  imports?: string;
}

const PROGRAMS: Program[] = [
  { name: "1 file, ES module", type: "module", files: 1 },
  { name: "1 file, CommonJS", type: "commonjs", files: 1 },
  { name: "200 files, ES modules", type: "module", files: 200 },
  { name: "200 files, CommonJS", type: "commonjs", files: 200 },
  // More than 100 JavaScript files, which have no types to strip.
  { name: "1 file that imports Express", type: "module", files: 1, imports: "express" },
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
function write(dir: string, { type, files, imports }: Program): void {
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type }));
  writeFileSync(join(dir, "tsconfig.json"), JSON.stringify(TSCONFIG));
  for (let index = 0; index < files; index++) {
    const children = [1, 2, 3, 4].map((n) => index * 4 + n).filter((child) => child < files);
    const lines = [
      ...(index === 0 && imports ? [`import "${imports}";`] : []),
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
  console.log(
    "| TypeScript program | node | node --import @oxc-node/core/register | oxnode | oxnode, later starts |",
  );
  console.log("| --- | ---: | ---: | ---: | ---: |");
  symlinkSync(
    fileURLToPath(new URL("./node_modules", import.meta.url)),
    join(root, "node_modules"),
    // `junction` is the only link type Windows allows without elevated privileges.
    process.platform === "win32" ? "junction" : "dir",
  );
  for (const [index, program] of PROGRAMS.entries()) {
    const { name, files } = program;
    const cwd = join(root, `program-${index}`);
    write(cwd, program);
    const { node, hook, oxnode, cached } = compare(cwd, "file-0.ts", String(files), RUNS);
    const cell = (time: number) =>
      `${time.toFixed(1)} ms (${Math.round((1 - time / node) * 100)}% less)`;
    console.log(
      `| ${name} | ${node.toFixed(1)} ms | ${cell(hook)} | ${cell(oxnode)} | ${cell(cached)} |`,
    );
    if (hook >= node) slower.push(`${name}, with the hook`);
    if (oxnode >= node) slower.push(`${name}, with oxnode`);
    if (cached >= node) slower.push(`${name}, with oxnode and its cache`);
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
