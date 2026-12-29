import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { compare } from "./compare.ts";

/**
 * The time to start a project of plain JavaScript files, with and without oxc-node. To compare
 * two builds of oxc-node, run it with each.
 */

const MODULES = 40;
const RUNS = 25;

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

const root = mkdtempSync(join(tmpdir(), "oxc-node-startup-"));
try {
  const table: Record<string, Record<string, string>> = {};
  for (const type of ["commonjs", "module"] as const) {
    const cwd = write(root, type);
    const { node, hook, oxnode, cached } = compare(cwd, "main.js", String(MODULES), RUNS);
    table[type] = {
      "node (ms)": node.toFixed(1),
      "oxc-node (ms)": hook.toFixed(1),
      "oxnode (ms)": oxnode.toFixed(1),
      "oxnode, cached (ms)": cached.toFixed(1),
    };
  }
  console.table(table);
} finally {
  rmSync(root, { force: true, recursive: true });
}
