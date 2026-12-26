import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The time to start a project of plain JavaScript files, with and without oxc-node. To compare
 * two builds of oxc-node, run it with each.
 */

const MODULES = 40;
const RUNS = 25;

const REGISTER = import.meta.resolve("@oxc-node/core/register");

/** Functions for one module, about 3 KB. */
function functions(prefix: string): string {
  return Array.from(
    { length: 6 },
    (_, index) => `
// Collect the entries of \`items\` that pass, keyed by id.
${prefix}function collect${index}(items, options = {}) {
  const { limit = ${index + 10}, filter = (item) => item != null } = options;
  const result = new Map();
  for (let index = 0; index < items.length && result.size < limit; index++) {
    const item = items[index];
    if (!filter(item)) continue;
    result.set(item.id ?? \`item-\${index}\`, { ...item, seen: result.has(item.id) });
  }
  return [...result.values()].map(({ seen, ...rest }) => (seen ? { ...rest, dup: true } : rest));
}
`,
  ).join("");
}

/** `main.js` loads `mod-0.js`, which loads `mod-1.js`, and so on. */
function write(root: string, type: "commonjs" | "module"): string {
  const dir = join(root, type);
  mkdirSync(dir);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ type }));
  const load = (index: number) =>
    type === "module"
      ? `import * as next from "./mod-${index}.js";\n`
      : `const next = require("./mod-${index}.js");\n`;
  for (let index = 0; index < MODULES; index++) {
    writeFileSync(
      join(dir, `mod-${index}.js`),
      (index + 1 < MODULES ? load(index + 1) : "const next = { depth: 0 };\n") +
        functions(type === "module" ? "export " : "") +
        (type === "module"
          ? "\nexport const depth = next.depth + 1;\n"
          : "\nmodule.exports = { collect0, depth: next.depth + 1 };\n"),
    );
  }
  writeFileSync(join(dir, "main.js"), `${load(0)}console.log(next.depth);\n`);
  return dir;
}

function start(cwd: string, args: string[]): number {
  const begin = performance.now();
  const { status, stdout, stderr } = spawnSync(process.execPath, [...args, "main.js"], {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined },
  });
  const time = performance.now() - begin;
  if (status !== 0 || stdout.trim() !== String(MODULES)) {
    throw new Error(`${cwd}: ${stdout}${stderr}`);
  }
  return time;
}

const median = (times: number[]) => [...times].sort((a, b) => a - b)[times.length >> 1]!;

const root = mkdtempSync(join(tmpdir(), "oxc-node-startup-"));
try {
  const table: Record<string, Record<string, string>> = {};
  for (const type of ["commonjs", "module"] as const) {
    const cwd = write(root, type);
    const node: number[] = [];
    const oxc: number[] = [];
    // The first run only fills the file cache.
    for (let run = 0; run <= RUNS; run++) {
      const times = [start(cwd, []), start(cwd, ["--import", REGISTER])] as const;
      if (run > 0) {
        node.push(times[0]);
        oxc.push(times[1]);
      }
    }
    table[type] = {
      "node (ms)": median(node).toFixed(1),
      "oxc-node (ms)": median(oxc).toFixed(1),
    };
  }
  console.table(table);
} finally {
  rmSync(root, { force: true, recursive: true });
}
