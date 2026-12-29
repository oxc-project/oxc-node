import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import { EMULATED, MAJOR, project, removeProjects, startOxnode, stopAll } from "./helpers/watch.js";

/**
 * `oxnode --watch` is Node.js' own watch mode. It restarts on what the app
 * reports over IPC, and oxc-node adds the tsconfig files it read and the paths
 * a failed resolve looked for (issue #450). Node.js' watcher has no "ready"
 * line, so each edit is written again until the app shows it.
 */
afterEach(stopAll);
afterAll(removeProjects);

const ESM = JSON.stringify({ private: true, type: "module" });
const KEEP = "setInterval(() => {}, 1000);\n";
const paths = (dir: string) =>
  JSON.stringify({ compilerOptions: { paths: { "@lib/*": [`./${dir}/*`] } } });

// Each folder's value.ts exports its own name.
const values = Object.fromEntries(
  ["a", "b"].map((dir) => [`${dir}/value.ts`, `export const v: string = "${dir}";\n`]),
);
const ALIASED = `import { v } from "@lib/value";\nconsole.log("RUN", v, process.pid);\n${KEEP}`;

// One test at a time (Vitest 5 runs a file's tests in order; it has no `describe.sequential`).
describe.skipIf(EMULATED)("oxnode --watch", () => {
  test("a tsconfig paths edit restarts", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": paths("a"),
      "main.ts": ALIASED,
      ...values,
    });
    const o = startOxnode(["--watch", "main.ts"], root);
    await o.waitFor(/^RUN a \d+\n/m);
    await o.editUntil(join(root, "tsconfig.json"), () => paths("b"), /^RUN b \d+\n/m);
  });

  test("an edit to the config it extends restarts", async () => {
    const root = project({
      "package.json": ESM,
      "tsconfig.json": JSON.stringify({ extends: "./config/base.json" }),
      "config/base.json": paths("../a"),
      "main.ts": ALIASED,
      ...values,
    });
    const o = startOxnode(["--watch", "main.ts"], root);
    await o.waitFor(/^RUN a \d+\n/m);
    await o.editUntil(join(root, "config/base.json"), () => paths("../b"), /^RUN b \d+\n/m);
  });

  // Node.js 22 and 24 on Linux watch each reported file itself, which fails for
  // one that does not exist; Node.js 26 watches its folder there too.
  test.skipIf(process.platform === "linux" && MAJOR < 26)(
    "creating the x.ts that ./x.js looked for restarts",
    async () => {
      const root = project({
        "package.json": ESM,
        "main.ts": `const x = await import("./x.js").then((m) => m.v as string, () => "none");
console.log("RUN", x, process.pid);
${KEEP}`,
      });
      const o = startOxnode(["--watch", "main.ts"], root);
      await o.waitFor(/^RUN none \d+\n/m);
      await o.editUntil(
        join(root, "x.ts"),
        () => 'export const v: string = "found";\n',
        /^RUN found \d+\n/m,
      );
    },
  );

  // Node.js' watcher cannot use these first reports: it stops at a path in `watch:import` and at
  // a URL in `watch:require`. The report of the import that follows has to reach it.
  test.each([
    ["a path in watch:import", "process.send!({ 'watch:import': [import.meta.url, path] });"],
    ["a URL in watch:require", "process.send!({ 'watch:require': [url] });"],
    [
      "a path before the URL, through the sink",
      `import { watchSink } from "@oxc-node/core/watch-report";
watchSink()!({ "watch:import": [path.replace("dep", "other"), url] });`,
    ],
  ])("an edit to an import the app reported before as %s restarts", async (_, report) => {
    const root = project({
      "package.json": ESM,
      "main.mts": `import { fileURLToPath } from "node:url";
const url = new URL("./dep.mjs", import.meta.url).href;
const path = fileURLToPath(url);
${report}
const { v } = await import("./dep.mjs");
console.log("RUN", v, process.pid);
${KEEP}`,
      "dep.mjs": "export const v = 1;\n",
    });
    const o = startOxnode(["--watch", "main.mts"], root);
    await o.waitFor(/^RUN 1 \d+\n/m);
    await o.editUntil(join(root, "dep.mjs"), () => "export const v = 2;\n", /^RUN 2 \d+\n/m);
  });

  // As Vite's `loadConfigFromFile()` does. Each run deletes the bundle, which must not start another.
  // The two waits use up the default timeout of 5 s, which applies in a run from the repository root.
  test(
    "a worker that loads a Vite config does not restart without an edit",
    { timeout: 60_000 },
    async () => {
      const root = project({
        "package.json": ESM,
        "main.mts": `import { Worker } from "node:worker_threads";
new Worker(new URL("./worker.mts", import.meta.url));
${KEEP}`,
        "worker.mts": `import { rmSync, writeFileSync } from "node:fs";
import { v } from "./dep.mts";
const bundle = new URL(
  \`./vite.config.mts.timestamp-\${Date.now()}-\${Math.random().toString(16).slice(2)}.mjs\`,
  import.meta.url,
);
writeFileSync(bundle, "");
await import(bundle.href);
console.log("RUN", v);
// The watcher has read the reports by then.
setTimeout(() => rmSync(bundle), 300);
`,
        "dep.mts": "export const v: number = 1;\n",
      });
      const o = startOxnode(["--watch", "main.mts"], root);
      await o.waitFor(/^RUN 1\n/m);
      await o.editUntil(join(root, "dep.mts"), () => "export const v: number = 2;\n", /^RUN 2\n/m);
      // The events of the files written so far can still bring a restart.
      await setTimeout(2_000);
      const runs = o.runs().length;
      await setTimeout(3_000);
      expect(o.runs().length, o.output()).toBe(runs);
    },
  );

  // The first load reports a missing file. Node.js' watcher takes it only if the folder exists,
  // and on Linux before Node.js 26 the file itself.
  test.each([
    [
      "import()",
      "main.mts",
      "x.mjs",
      "export const v = ",
      (file: string) => `await import(${file})`,
    ],
    ["require()", "main.cts", "x.cjs", "exports.v = ", (file: string) => `require(${file})`],
  ])(
    "an edit to a file the app generates after %s missed it restarts",
    async (_, entry, name, code, load) => {
      const loaded = load(`"../gen/${name}"`);
      const fs = load('"node:fs"');
      const root = project({
        "package.json": ESM,
        [`app/${entry}`]: `const { mkdirSync, writeFileSync } = ${fs};
let v: number;
try {
  ({ v } = ${loaded});
} catch {
  // The watcher reads the report before the folder exists.
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);
  mkdirSync("../gen");
  writeFileSync("../gen/${name}", "${code}1;\\n");
  ({ v } = ${loaded});
}
console.log("RUN", v, process.pid);
${KEEP}`,
      });
      const o = startOxnode(["--watch", entry], join(root, "app"));
      await o.waitFor(/^RUN 1 \d+\n/m);
      await o.editUntil(join(root, "gen", name), () => `${code}2;\n`, /^RUN 2 \d+\n/m);
    },
  );
});
