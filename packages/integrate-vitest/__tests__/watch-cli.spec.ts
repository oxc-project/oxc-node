import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, test } from "vitest";

import {
  atomicWrite,
  CLI,
  cleanEnv,
  createAnew,
  EMULATED,
  isGone,
  overwrite,
  POSIX,
  project,
  reason,
  removeProjects,
  startOxnode,
  type Oxnode,
  stopAll,
  write,
} from "./helpers/watch.js";

/**
 * `oxnode watch` runs the app, watches every file it uses (as reported over
 * IPC, plus tsconfig files, missing files, --include and --env-file) and runs
 * it again when one changes (issue #450). The apps print `RUN <value> <pid>`;
 * the tests wait for the OXNODE_WATCH_DEBUG lines before they edit anything.
 *
 * A check that something does NOT restart edits a sentinel file afterwards:
 * the next restart must name the sentinel, and be the very next run.
 */
afterEach(stopAll);
afterAll(removeProjects);

const ESM = JSON.stringify({ private: true, type: "module" });
const KEEP = "setInterval(() => {}, 1000);\n";
const value = (v: string) => `export const v: string = ${JSON.stringify(v)};\n`;
const sentinel = (s: string) => `export const s: string = ${JSON.stringify(s)};\n`;
/** Prints the value of ./dep.ts and stays alive, as a server does. */
const MAIN = `import { v } from "./dep.js";\nconsole.log("RUN", v, process.pid);\n${KEEP}`;
const runLine = (v: string) => new RegExp(`^RUN ${v} \\d+\\n`, "m");
const count = (text: string, re: RegExp) => text.match(new RegExp(re, "g"))?.length ?? 0;

/** A port no one listens on now. */
const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const server = createServer().listen(0, () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
    server.on("error", reject);
  });

/**
 * An app that starts a server in a normal subprocess, as `<v> <port>` (issue #875). The
 * server prints `GC listening <v> <pid>`, and on SIGTERM cleans up for 200 ms, or with
 * `ignore`, prints `GC ignored <v>` and keeps running.
 */
const serverApp = (port: number, mode: "clean" | "ignore") => ({
  "package.json": ESM,
  "main.ts": `import { spawn } from "node:child_process";
import { v } from "./dep.js";
spawn(process.execPath, ["gc.mjs", v, "${port}", "${mode}"], { stdio: "inherit" });
console.log("RUN", v, process.pid);
`,
  "gc.mjs": `import { createServer } from "node:net";
const [v, port, mode] = process.argv.slice(2);
process.on("SIGTERM", () => {
  if (mode === "ignore") return console.log("GC ignored", v);
  setTimeout(() => { console.log("GC cleaned", v); process.exit(0); }, 200);
});
createServer()
  .listen(Number(port), () => console.log("GC listening", v, process.pid))
  .on("error", (e) => { console.log("GC error", v, e.code); process.exit(1); });
`,
  "dep.ts": value("v1"),
});

const cli = (args: string[], cwd: string) =>
  spawnSync(process.execPath, [CLI, ...args], { cwd, env: cleanEnv(), encoding: "utf8" });

describe("the command line", () => {
  test("oxnode watch --help exits 0", () => {
    const r = cli(["watch", "--help"], project({}));
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("Usage: oxnode watch");
  });

  test("oxnode watch with no entry exits 1", () => {
    const r = cli(["watch"], project({}));
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("missing <entry>");
  });

  test("oxnode --help lists watch", () => {
    const r = cli(["--help"], project({}));
    expect(r.status, r.stderr).toBe(0);
    // Listed by the binary's path, then the command.
    expect(r.stdout).toMatch(
      / watch \.\.\.\n\s+Run a script and run it again when a file it uses changes/,
    );
  });
});

// One test at a time (Vitest 5 runs a file's tests in order; it has no `describe.sequential`).
describe.skipIf(EMULATED)("restarts", () => {
  test("an ES module dependency edit", async () => {
    const root = project({ "package.json": ESM, "main.ts": MAIN, "dep.ts": value("v1") });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), runLine("v2"));
    expect(o.stdout()).toMatch(reason("dep.ts"));
  });

  test("a CommonJS .cts dependency edit", async () => {
    const root = project({
      "main.cts": `const { v } = require("./dep.cts");\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "dep.cts": 'const v: string = "v1";\nmodule.exports = { v };\n',
    });
    const o = startOxnode(["watch", "main.cts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.cts"));
    await o.editUntil(
      join(root, "dep.cts"),
      () => 'const v: string = "v2";\nmodule.exports = { v };\n',
      runLine("v2"),
    );
  });

  test("a save that writes a temp file and renames it over the original", async () => {
    const root = project({ "package.json": ESM, "main.ts": MAIN, "dep.ts": value("v1") });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), runLine("v2"), atomicWrite);
    // And again: the watch survives the file being replaced.
    await o.editUntil(join(root, "dep.ts"), () => value("v3"), runLine("v3"), atomicWrite);
  });

  test("a crash waits for a fix, then runs", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": MAIN,
      "dep.ts": `throw new Error("boom");\n${value("never")}`,
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(/\[oxnode\] exited with code 1 — waiting for changes/);
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("fixed"), runLine("fixed"));
    expect(o.stdout()).toMatch(reason("dep.ts", "rerunning"));
  });

  const inWorker = (name: string) =>
    `import { Worker } from "node:worker_threads";\nnew Worker(new URL("./${name}", import.meta.url));\n`;
  test.each([
    ["a worker imports", "main.ts", "dep.ts", { "main.ts": inWorker("app.mts") }],
    ["a worker requires", "main.ts", "dep.cts", { "main.ts": inWorker("app.cts") }],
    [
      "a require()d ES module imports",
      "main.cts",
      "dep.ts",
      { "main.cts": 'require("./app.mts");\n' } as Record<string, string>,
    ],
  ])(
    "a syntax error in a file that %s waits for a fix, then runs",
    async (_, entry, dep, files) => {
      const root = project({
        "package.json": ESM,
        "app.mts": 'import { v } from "./dep.ts";\nconsole.log("RUN", v, process.pid);\n',
        "app.cts": 'const { v } = require("./dep.cts");\nconsole.log("RUN", v, process.pid);\n',
        ...files,
        [dep]: "const v: = 1;\n",
      });
      const o = startOxnode(["watch", entry], root);
      await o.waitFor(/\[oxnode\] exited with code 1 — waiting for changes/);
      await o.watched(join(root, dep));
      const fixed = dep === "dep.ts" ? value("fixed") : 'exports.v = "fixed" as string;\n';
      await o.editUntil(join(root, dep), () => fixed, runLine("fixed"));
      expect(o.stdout()).toMatch(reason(dep, "rerunning"));
    },
  );

  test("creating a missing import, also in a folder that does not exist yet", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `const load = (p: string) => import(p).then((m) => m.v as string, () => "none");
console.log("RUN", await load("./later.js"), await load("./gen/deep/x.js"), process.pid);
${KEEP}`,
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("none none"));
    await o.watched(join(root, "later.ts"));
    await o.editUntil(join(root, "later.ts"), () => value("later"), runLine("later none"));
    await o.watched(join(root, "gen/deep/x.ts"));
    await o.editUntil(join(root, "gen/deep/x.ts"), () => value("x"), runLine("later x"));
  });

  test("creating a missing index file an import compiled to CommonJS names", async () => {
    // `require("./barrel")` from a file compiled to CommonJS reports `barrel/index.ts`
    // too, as the import did when the file ran as an ES module (#905).
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext" } }),
      "main.ts": `import { v } from "./barrel";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "barrel/other.ts": value("other"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(/\[oxnode\] exited with code 1 — waiting for changes/);
    await o.watched(join(root, "barrel/index.ts"));
    await o.editUntil(join(root, "barrel/index.ts"), () => value("made"), runLine("made"));
  });

  test.runIf(POSIX)("creating a missing index file a `//` path in require() names", async () => {
    const root = project({
      "package.json": JSON.stringify({ private: true, type: "commonjs" }),
      "main.cjs": `console.log("RUN", require("/" + __dirname + "/barrel").v, process.pid);\n${KEEP}`,
      "barrel/other.ts": value("other"),
    });
    const o = startOxnode(["watch", "main.cjs"], root);
    await o.waitFor(/\[oxnode\] exited with code 1 — waiting for changes/);
    await o.watched(join(root, "barrel/index.ts"));
    await o.editUntil(join(root, "barrel/index.ts"), () => value("made"), runLine("made"));
  });

  test("tsconfig.json and the config it extends", async () => {
    const paths = (dir: string) => ({ paths: { "@lib/*": [`./${dir}/*`] } });
    const root = project({
      "package.json": ESM,
      "tsconfig.json": JSON.stringify({ extends: "./base.json" }),
      "base.json": JSON.stringify({ compilerOptions: paths("a") }),
      "main.ts": `import { v } from "@lib/value";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "a/value.ts": value("a"),
      "b/value.ts": value("b"),
      "c/value.ts": value("c"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("a"));
    await o.watched(join(root, "base.json"));
    await o.editUntil(
      join(root, "base.json"),
      () => JSON.stringify({ compilerOptions: paths("b") }),
      runLine("b"),
    );
    await o.watched(join(root, "tsconfig.json"));
    await o.editUntil(
      join(root, "tsconfig.json"),
      () => JSON.stringify({ extends: "./base.json", compilerOptions: paths("c") }),
      runLine("c"),
    );
  });

  test("a deleted tsconfig.json that comes back", async () => {
    const paths = (dir: string) =>
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": [`./${dir}/*`] } } });
    const root = project({
      "package.json": ESM,
      "tsconfig.json": paths("a"),
      "main.ts": `let v = "none";\ntry { ({ v } = await import("@lib/value")); } catch {}\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "a/value.ts": value("a"),
      "b/value.ts": value("b"),
    });
    const tsconfig = join(root, "tsconfig.json");
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("a"));
    await o.watched(tsconfig);
    const from = o.mark();
    rmSync(tsconfig);
    await o.waitFor(runLine("none"), 20_000, from);
    // The run without it only looked for it, and reported nothing.
    await o.editUntil(tsconfig, () => paths("b"), runLine("b"));
  });

  test("a tsconfig extended from a package in node_modules", async () => {
    const paths = (dir: string) =>
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": [`../../${dir}/*`] } } });
    const shared = "node_modules/shared-config/tsconfig.json";
    const root = project({
      "package.json": ESM,
      "tsconfig.json": JSON.stringify({ extends: "shared-config/tsconfig.json" }),
      "node_modules/shared-config/package.json": JSON.stringify({ name: "shared-config" }),
      [shared]: paths("a"),
      "main.ts": `import { v } from "@lib/value";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "a/value.ts": value("a"),
      "b/value.ts": value("b"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("a"));
    await o.watched(join(root, shared));
    await o.editUntil(join(root, shared), () => paths("b"), runLine("b"));
  });

  test("a package file imported as JSON first and used as a tsconfig later", async () => {
    const paths = (dir: string) =>
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": [`../../${dir}/*`] } } });
    const shared = "node_modules/shared-config/tsconfig.json";
    const root = project({
      "package.json": ESM,
      "node_modules/shared-config/package.json": JSON.stringify({ name: "shared-config" }),
      [shared]: paths("a"),
      // Node.js reports the JSON import first, and it is not watched under node_modules.
      "main.mjs": `import "shared-config/tsconfig.json" with { type: "json" };\nawait import("./sub/main.ts");\n`,
      "sub/tsconfig.json": JSON.stringify({ extends: "shared-config/tsconfig.json" }),
      "sub/main.ts": `import { v } from "@lib/value";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "a/value.ts": value("a"),
      "b/value.ts": value("b"),
    });
    const o = startOxnode(["watch", "main.mjs"], root);
    await o.waitFor(runLine("a"));
    await o.watched(join(root, shared));
    await o.editUntil(join(root, shared), () => paths("b"), runLine("b"));
  });

  test("the config named by --tsconfig", async () => {
    const paths = (dir: string) =>
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": [`./${dir}/*`] } } });
    const root = project({
      "package.json": ESM,
      // Found by discovery, and not used: --tsconfig names another.
      "tsconfig.json": paths("a"),
      "custom.json": paths("b"),
      "main.ts": `import { v } from "@lib/value";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "a/value.ts": value("a"),
      "b/value.ts": value("b"),
      "c/value.ts": value("c"),
    });
    const o = startOxnode(["watch", "--tsconfig", "custom.json", "main.ts"], root);
    await o.waitFor(runLine("b"));
    await o.watched(join(root, "custom.json"));
    await o.editUntil(join(root, "custom.json"), () => paths("c"), runLine("c"));
  });

  test("--tsconfig over a config an --env-file names (issue #876)", async () => {
    const paths = (dir: string) =>
      JSON.stringify({ compilerOptions: { paths: { "@lib/*": [`./${dir}/*`] } } });
    const root = project({
      "package.json": ESM,
      "cli.json": paths("a"),
      "ts-node.json": paths("b"),
      "oxc.json": paths("c"),
      ".env": "TS_NODE_PROJECT=ts-node.json\nOXC_TSCONFIG_PATH=oxc.json\n",
      "main.ts": `import { v } from "@lib/value";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
      "a/value.ts": value("a"),
      "b/value.ts": value("b"),
      "c/value.ts": value("c"),
    });
    const o = startOxnode(["watch", "--tsconfig", "cli.json", "--env-file=.env", "main.ts"], root);
    await o.waitFor(runLine("a"));
  });

  test("--include: a file the app only reads, and one created later", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { readdirSync, readFileSync } from "node:fs";
const files = readdirSync("data").sort().map((f) => f + "=" + readFileSync("data/" + f, "utf8").trim());
console.log("RUN", files.join(","), process.pid);
${KEEP}`,
      "data/a.json": "1",
    });
    const o = startOxnode(["watch", "--include", "data/*.json", "main.ts"], root);
    await o.waitFor(runLine("a.json=1"));
    await o.watched(join(root, "data/a.json"));
    await o.editUntil(join(root, "data/a.json"), () => "2", runLine("a.json=2"));
    await o.editUntil(join(root, "data/b.json"), () => "1", runLine("a.json=2,b.json=1"));
  });

  // 144 alternatives, walked from two folders.
  for (const poll of [[], ["--poll=100"]]) {
    test(`--include: many brace alternatives and a deep file${poll.length ? ", with --poll" : ""}`, async () => {
      const file = "apps/shop/src/features/cart/locales/en/home.json";
      const root = project({
        "package.json": ESM,
        "main.ts": `import { readFileSync } from "node:fs";
console.log("RUN", readFileSync(${JSON.stringify(file)}, "utf8").trim(), process.pid);
${KEEP}`,
        [file]: "1",
      });
      const include =
        "{apps/**,packages/**}/locales/{en,fr,de,es,it,nl,pt,ja,zh}/{common,home,auth,errors,settings,profile,cart,checkout}.json";
      const o = startOxnode(["watch", ...poll, "--include", include, "main.ts"], root);
      await o.waitFor(runLine("1"));
      await o.watched(join(root, file), { poll: poll.length > 0 });
      await o.editUntil(join(root, file), () => "2", runLine("2"));
    });
  }

  // Node.js would expand them for minutes.
  test("a glob with too many brace alternatives exits 1", () => {
    const glob = Array(40).fill("{a,b}").join("/");
    for (const flag of ["--include", "--exclude"]) {
      const r = cli(["watch", flag, glob, "main.ts"], project({ "main.ts": "" }));
      expect(r.status).toBe(1);
      expect(r.stderr).toContain("more than 4096 patterns");
    }
  });

  // Windows needs elevated rights for a file symlink.
  test.skipIf(!POSIX)("--include: a linked file restarts when its target changes", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { readFileSync } from "node:fs";
console.log("RUN", readFileSync("config/current.json", "utf8").trim(), process.pid);
${KEEP}`,
      "shared/config.json": "1",
    });
    mkdirSync(join(root, "config"));
    symlinkSync("../shared/config.json", join(root, "config/current.json"));
    const o = startOxnode(["watch", "--include", "config/*.json", "main.ts"], root);
    await o.waitFor(runLine("1"));
    await o.watched(join(root, "shared/config.json"));
    await o.editUntil(join(root, "shared/config.json"), () => "2", runLine("2"));
    expect(o.stdout()).toMatch(reason("config/current.json"));
  });

  test("--exclude: an edit to an excluded dependency does not restart", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { v } from "./dep.js";\nimport { s } from "./sentinel.js";
console.log("RUN", v, s, process.pid);\n${KEEP}`,
      "dep.ts": value("v1"),
      "sentinel.ts": sentinel("s1"),
    });
    const o = startOxnode(["watch", "--exclude", "dep.ts", "main.ts"], root);
    await o.waitFor(runLine("v1 s1"));
    await o.waitDebug(new RegExp(`^skip ${escapeRe(join(root, "dep.ts"))} \\(exclude\\)$`, "m"));
    await o.watched(join(root, "sentinel.ts"));
    const from = o.mark();
    const before = o.runs().length;
    write(join(root, "dep.ts"), value("v2"));
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("v2 s2"));
    expect(o.runs()[before]).toMatch(/^v2 s2 /);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("sentinel.ts"));
  });

  test("node_modules is not watched unless --include names it", async () => {
    const files = {
      "package.json": ESM,
      "node_modules/pkg/package.json": JSON.stringify({ name: "pkg", type: "module" }),
      "node_modules/pkg/index.js": 'export const p = "p1";\n',
      "main.ts": `import { p } from "pkg";\nimport { s } from "./sentinel.js";
console.log("RUN", p, s, process.pid);\n${KEEP}`,
      "sentinel.ts": sentinel("s1"),
    };
    const pkg = (root: string) => join(root, "node_modules/pkg/index.js");

    const root = project(files);
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("p1 s1"));
    await o.waitDebug(new RegExp(`^skip ${escapeRe(pkg(root))} \\(default\\)$`, "m"));
    await o.watched(join(root, "sentinel.ts"));
    const from = o.mark();
    const before = o.runs().length;
    write(pkg(root), 'export const p = "p2";\n');
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("p2 s2"));
    expect(o.runs()[before]).toMatch(/^p2 s2 /);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("sentinel.ts"));

    const optIn = project(files);
    const o2 = startOxnode(["watch", "--include", "node_modules/pkg/**", "main.ts"], optIn);
    await o2.waitFor(runLine("p1 s1"));
    await o2.watched(pkg(optIn));
    await o2.editUntil(pkg(optIn), () => 'export const p = "p2";\n', runLine("p2 s1"));
  });

  test("--preserve-symlinks: a linked workspace package is watched by its real path", async () => {
    const root = project({
      "package.json": ESM,
      "packages/pkg/package.json": JSON.stringify({ name: "pkg", type: "module" }),
      "packages/pkg/index.js": 'export const p = "p1";\n',
      "main.ts": `import { p } from "pkg";\nconsole.log("RUN", p, process.pid);\n${KEEP}`,
    });
    // The link path is under node_modules, and so ignored; its real path is not.
    symlinkSync(
      join(root, "packages/pkg"),
      join(root, "node_modules/pkg"),
      POSIX ? "dir" : "junction",
    );
    const real = join(root, "packages/pkg/index.js");
    const o = startOxnode(["watch", "--preserve-symlinks", "main.ts"], root);
    await o.waitFor(runLine("p1"));
    await o.watched(real);
    await o.editUntil(real, () => 'export const p = "p2";\n', runLine("p2"));
  });

  // Both spellings of the file are watched, and one save fires for each. Windows CI
  // hits the same through its 8.3 temp path (`RUNNER~1`).
  test("--preserve-symlinks: a file reached through a link is one change", async () => {
    const root = project({
      "package.json": ESM,
      "real/dep.ts": value("v1"),
      "main.ts": `import { v } from "./linked/dep.js";\nconsole.log("RUN", v, process.pid);\n${KEEP}`,
    });
    symlinkSync(join(root, "real"), join(root, "linked"), POSIX ? "dir" : "junction");
    const o = startOxnode(["watch", "--preserve-symlinks", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "real/dep.ts"));
    await o.editUntil(join(root, "real/dep.ts"), () => value("v2"), runLine("v2"));
    expect(o.stdout()).toMatch(reason("linked/dep.ts"));
  });

  test("five writes within 20 ms restart once", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { v } from "./dep.js";\nimport { s } from "./sentinel.js";
console.log("RUN", v, s, process.pid);\n${KEEP}`,
      "dep.ts": value("v0"),
      "sentinel.ts": sentinel("s1"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("v0 s1"));
    await o.watched(join(root, "dep.ts"));
    await o.watched(join(root, "sentinel.ts"));
    // First show that the folder watch is live, so no write below is lost.
    await o.editUntil(join(root, "dep.ts"), () => value("b0"), runLine("b0 s1"));
    await reported(o, join(root, "dep.ts"));
    const from = o.mark();
    const before = o.runs().length;
    // Back to back: a timer between writes can stall past the debounce on a busy CI machine.
    overwrite(join(root, "dep.ts"), ...[1, 2, 3, 4, 5].map((i) => value(`b${i}`)));
    await o.waitFor(runLine("b5 s1"), 20_000, from);
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("b5 s2"), overwrite);
    expect(
      o
        .runs()
        .slice(before, before + 2)
        .map((r) => r.split(" ", 2).join(" ")),
    ).toEqual(["b5 s1", "b5 s2"]);
    // Up to the sentinel's run: on a slow machine editUntil may write it again after that.
    const text = o.stdout().slice(from);
    const upTo = text.slice(0, text.search(runLine("b5 s2")));
    expect(count(upTo, /\[oxnode\] change in /), text).toBe(2);
    expect(firstReason(text)).toMatch(reason("dep.ts"));
  });

  test("a file the app no longer imports does not restart", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { v } from "./dep.js";\nimport { s } from "./sentinel.js";
console.log("RUN", v, s, process.pid);\n${KEEP}`,
      "dep.ts": value("v1"),
      "sentinel.ts": sentinel("s1"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("v1 s1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(
      join(root, "main.ts"),
      () =>
        `import { s } from "./sentinel.js";\nconsole.log("RUN", "none", s, process.pid);\n${KEEP}`,
      runLine("none s1"),
    );
    const from = o.mark();
    const before = o.runs().length;
    write(join(root, "dep.ts"), value("v2"));
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("none s2"));
    expect(o.runs()[before]).toMatch(/^none s2 /);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("sentinel.ts"));
  });

  test("an --include file the app no longer imports still restarts", async () => {
    const root = project({ "package.json": ESM, "main.ts": MAIN, "dep.ts": value("v1") });
    const o = startOxnode(["watch", "--include", "dep.ts", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(
      join(root, "main.ts"),
      () => `console.log("RUN", "none", process.pid);\n${KEEP}`,
      runLine("none"),
    );
    const from = o.mark();
    await o.editUntil(join(root, "dep.ts"), (i) => value(`v${i + 2}`), reason("dep.ts"));
    await o.waitFor(runLine("none"), 20_000, from);
  });

  test("an edit to the entry, with Node.js flags before it and script args after it", async () => {
    const entry = (label: string) => `import which from "cond";
console.log("RUN", ${JSON.stringify(label)}, which, JSON.stringify(process.argv.slice(2)), process.pid);
${KEEP}`;
    const root = project({
      "package.json": ESM,
      "node_modules/cond/package.json": JSON.stringify({
        name: "cond",
        type: "module",
        exports: { custom: "./custom.js", default: "./default.js" },
      }),
      "node_modules/cond/custom.js": 'export default "custom";\n',
      "node_modules/cond/default.js": 'export default "default";\n',
      "main.ts": entry("one"),
    });
    // Watch flags after the entry belong to the script.
    const script = ["--include", "x", "--kill-timeout", "1"];
    const o = startOxnode(["watch", "--conditions", "custom", "main.ts", ...script], root);
    const args = JSON.stringify(script).replace(/[[\]]/g, "\\$&");
    await o.waitFor(new RegExp(`^RUN one custom ${args} \\d+\\n`, "m"));
    await o.watched(join(root, "main.ts"));
    await o.editUntil(
      join(root, "main.ts"),
      () => entry("two"),
      new RegExp(`^RUN two custom ${args} \\d+\\n`, "m"),
    );
    expect(o.stdout()).toMatch(reason("main.ts"));
  });

  test("an --env-file edit", async () => {
    const root = project({
      "package.json": ESM,
      ".env": "GREETING=one\n",
      "main.ts": `console.log("RUN", process.env.GREETING, process.pid);\n${KEEP}`,
    });
    const o = startOxnode(["watch", "--env-file=.env", "main.ts"], root);
    await o.waitFor(runLine("one"));
    await o.watched(join(root, ".env"));
    await o.editUntil(join(root, ".env"), () => "GREETING=two\n", runLine("two"));
  });

  // macOS looks at every file again every 2 s. The app prints `SETTLED` once it has run through
  // two of these looks, which one that is restarted by them never does.
  const SETTLED = 'setTimeout(() => console.log("SETTLED"), 5_000);\n';
  test.runIf(process.platform === "darwin")(
    "macOS: writes to /dev/null as the env file do not restart the app",
    async () => {
      const root = project({
        "package.json": ESM,
        // Any process on the machine may write to it: that moves its mtime.
        "main.ts": `import { writeFileSync } from "node:fs";
import { s } from "./sentinel.js";
setInterval(() => writeFileSync("/dev/null", "x"), 100);
console.log("RUN", s, process.pid);
${SETTLED}`,
        "sentinel.ts": sentinel("s1"),
      });
      const o = startOxnode(["watch", "--env-file=/dev/null", "main.ts"], root);
      await o.waitFor(/^SETTLED\n/m);
      await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("s2"));
      expect(o.stdout()).toMatch(reason("sentinel.ts"));
      expect(o.runs()).toHaveLength(2);
    },
  );

  test.runIf(process.platform === "darwin")(
    "macOS: an app that hard-links a file it loads at each start does not restart itself",
    async () => {
      const root = project({
        "package.json": ESM,
        "main.ts": `import { linkSync, mkdirSync, rmSync } from "node:fs";
import { s } from "./sentinel.js";
mkdirSync("out", { recursive: true });
rmSync("out/sentinel.ts", { force: true });
linkSync("sentinel.ts", "out/sentinel.ts");
console.log("RUN", s, process.pid);
${SETTLED}${KEEP}`,
        "sentinel.ts": sentinel("s1"),
      });
      const o = startOxnode(["watch", "main.ts"], root);
      await o.waitFor(/^SETTLED\n/m);
      await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("s2"));
      expect(o.runs()).toHaveLength(2);
    },
  );

  test("a Node.js config file edit, and one that fixes a missing file", async () => {
    const root = project({
      "package.json": ESM,
      "cfg.json": JSON.stringify({ $schema: "one" }),
      "main.ts": `import { readFileSync } from "node:fs";
console.log("RUN", JSON.parse(readFileSync("cfg.json", "utf8")).$schema, process.pid);
${KEEP}`,
    });
    const cfg = join(root, "cfg.json");
    // Present at the start: Node.js 22 and 24 read the flag after the script too, so a
    // missing one stops oxnode itself.
    const o = startOxnode(["watch", "--experimental-config-file=cfg.json", "main.ts"], root);
    await o.waitFor(runLine("one"));
    await o.watched(cfg);
    await o.editUntil(cfg, () => JSON.stringify({ $schema: "two" }), runLine("two"));
    // Gone: the next run fails, and creating it again starts the app.
    rmSync(cfg);
    await o.waitDebug(/Cannot read configuration from cfg\.json/);
    await o.editUntil(cfg, () => JSON.stringify({ $schema: "three" }), runLine("three"));
  });

  test("an edit to a file a worker imports", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { Worker } from "node:worker_threads";
// Node.js 24+ also hands its own watch reports from the worker to this listener.
new Worker(new URL("./worker.ts", import.meta.url)).on("message", (v) => {
  if (typeof v === "string") console.log("RUN", v, process.pid);
});
${KEEP}`,
      "worker.ts": `import { parentPort } from "node:worker_threads";
import { v } from "./dep.js";
parentPort!.postMessage(v);
`,
      "dep.ts": value("v1"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), runLine("v2"));
  });

  test("deleting a dependency reruns, and creating it again reruns", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `const v = await import("./opt.js").then((m) => m.v as string, () => "gone");
console.log("RUN", v, process.pid);
${KEEP}`,
      "opt.ts": value("here"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("here"));
    await o.watched(join(root, "opt.ts"));
    // First show that the folder watch is live: a delete cannot be written again.
    await o.editUntil(join(root, "opt.ts"), () => value("live"), runLine("live"));
    await reported(o, join(root, "opt.ts"));
    const from = o.mark();
    rmSync(join(root, "opt.ts"));
    await o.waitFor(runLine("gone"), 20_000, from);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("opt.ts"));
    await o.editUntil(join(root, "opt.ts"), () => value("back"), runLine("back"));
  });

  test("deleting the folder of a dependency reruns", async () => {
    // The entry is in src, so nothing watches the folder that holds cfg.
    const root = project({
      "package.json": ESM,
      "src/main.ts": `const v = await import("../cfg/opt.js").then((m) => m.v as string, () => "gone");
console.log("RUN", v, process.pid);
${KEEP}`,
      "cfg/opt.ts": value("here"),
    });
    const o = startOxnode(["watch", "src/main.ts"], root);
    await o.waitFor(runLine("here"));
    await o.watched(join(root, "cfg/opt.ts"));
    await o.editUntil(join(root, "cfg/opt.ts"), () => value("live"), runLine("live"));
    await reported(o, join(root, "cfg/opt.ts"));
    const from = o.mark();
    // macOS reports this as one event for the folder, and none for the file in it.
    rmSync(join(root, "cfg"), { recursive: true });
    await o.waitFor(runLine("gone"), 20_000, from);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("cfg/opt.ts"));
    await o.editUntil(join(root, "cfg/opt.ts"), () => value("back"), runLine("back"));
  });

  test("a dependency's folder replaced by rm -rf + mkdir, or by a rename, stays watched", async () => {
    const root = project({
      "package.json": ESM,
      "src/main.ts": `const v = await import("../gen/x.js").then((m) => m.v as string, () => "gone");
console.log("RUN", v, process.pid);
${KEEP}`,
      "gen/x.ts": value("v1"),
    });
    const gen = join(root, "gen");
    const file = join(gen, "x.ts");
    // On Linux inotify watches the folder's inode, so the old watch sees nothing after this.
    const recreate = (f: string, contents: string) => {
      rmSync(gen, { recursive: true, force: true });
      mkdirSync(gen);
      writeFileSync(f, contents);
    };
    const swap = (_: string, contents: string) => {
      const temp = join(root, "gen.tmp");
      rmSync(temp, { recursive: true, force: true });
      mkdirSync(temp);
      writeFileSync(join(temp, "x.ts"), contents);
      rmSync(gen, { recursive: true, force: true });
      renameSync(temp, gen);
    };
    const o = startOxnode(["watch", "src/main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(file);
    await o.editUntil(file, () => value("v2"), runLine("v2"), recreate);
    await o.editUntil(file, () => value("v3"), runLine("v3"));
    await o.editUntil(file, () => value("v4"), runLine("v4"), swap);
    await o.editUntil(file, () => value("v5"), runLine("v5"));
  });

  test("--poll", async () => {
    const root = project({ "package.json": ESM, "main.ts": MAIN, "dep.ts": value("v1") });
    const o = startOxnode(["watch", "--poll=100", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"), { poll: true });
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), runLine("v2"));
  });
});

// `import.meta.glob` under `OXC_IMPORT_GLOB`: the binding reports each call it expanded, and
// the watcher matches files with the binding's `GlobMatcher`, as the transform listed them.
describe.skipIf(EMULATED)("import.meta.glob", () => {
  test("a matching file added, renamed or removed restarts; another file, or an edit of one the app did not load, does not", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { s } from "./sentinel.js";
const routes = Object.keys(import.meta.glob("./routes/*.ts")).join(",") || "none";
console.log("RUN", routes, s, process.pid);
${KEEP}`,
      "routes/a.ts": value("a"),
      "sentinel.ts": sentinel("s1"),
    });
    const routes = join(root, "routes");
    const o = startOxnode(["watch", "main.ts"], root, { env: { OXC_IMPORT_GLOB: "1" } });
    await o.waitFor(runLine("./routes/a.ts s1"));
    await o.waitDebug(new RegExp(`^ready ${escapeRe(routes)}$`, "m"));
    await reported(o, routes, "glob");
    await reported(o, join(root, "sentinel.ts"));

    // Neither a new file the glob does not match nor an edit of a.ts, which the app
    // never imports, restarts it: the next restart is the sentinel's.
    let from = o.mark();
    let before = o.runs().length;
    write(join(routes, "notes.md"), "notes\n");
    write(join(routes, "a.ts"), value("a2"));
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("./routes/a.ts s2"));
    expect(o.runs()[before]).toMatch(/^\.\/routes\/a\.ts s2 /);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("sentinel.ts"));

    // Each try creates the file anew: an edit would not restart the app.
    await reported(o, routes, "glob");
    const b = join(routes, "b.ts");
    await o.editUntil(b, () => value("b"), runLine("./routes/a.ts,./routes/b.ts s2"), createAnew);
    expect(o.stdout()).toMatch(reason("routes/b.ts"));

    await reported(o, routes, "glob");
    from = o.mark();
    before = o.runs().length;
    renameSync(b, join(routes, "c.ts"));
    await o.waitFor(runLine("./routes/a.ts,./routes/c.ts s2"), 20_000, from);
    // A rename is one restart.
    expect(o.runs().length).toBe(before + 1);

    await reported(o, routes, "glob");
    from = o.mark();
    rmSync(join(routes, "c.ts"));
    await o.waitFor(runLine("./routes/a.ts s2"), 20_000, from);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("routes/c.ts"));
  });

  // On a slow machine the script can pause for longer than the 100 ms the watcher waits for the next
  // change, and is then restarted halfway. The retry hides no regression: a watcher that counts
  // files removed and put back as a change fails every try.
  test("a script that empties and refills a folder it globs runs once", { retry: 2 }, async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { readdirSync, rmSync, writeFileSync } from "node:fs";
import { s } from "./sentinel.js";
const routes = Object.keys(import.meta.glob("./routes/*.ts")).length;
const files = readdirSync("routes").map((name) => "routes/" + name);
for (const file of files) rmSync(file);
for (const file of files) writeFileSync(file, "export {};\\n");
console.log("RUN", routes, s, process.pid);
${KEEP}`,
      // Enough for macOS to show some of them gone, in a report that needs no file.
      ...Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`routes/r${i}.ts`, ""])),
      "sentinel.ts": sentinel("s1"),
    });
    const o = startOxnode(["watch", "main.ts"], root, { env: { OXC_IMPORT_GLOB: "1" } });
    await o.waitFor(runLine("200 s1"));
    for (const next of ["s2", "s3", "s4"]) {
      await reported(o, join(root, "routes"), "glob");
      await reported(o, join(root, "sentinel.ts"));
      const from = o.mark();
      await o.editUntil(join(root, "sentinel.ts"), () => sentinel(next), runLine(`200 ${next}`));
      expect(firstReason(o.stdout().slice(from)), o.output()).toMatch(reason("sentinel.ts"));
    }
    expect(o.runs(), o.output()).toHaveLength(4);
  });

  // The test does the work of the script: a script cannot tell of the pause it is stopped in.
  test("a globbed folder that takes 1 s to be emptied and refilled restarts nothing", async ({
    skip,
  }) => {
    const pauses: number[] = [];
    for (let attempt = 0; attempt < 5; attempt++) {
      const names = Array.from({ length: 20 }, (_, i) => `routes/r${i}.ts`);
      const root = project({
        "package.json": ESM,
        "main.ts": `import { s } from "./sentinel.js";
const routes = Object.keys(import.meta.glob("./routes/*.ts")).length;
console.log("RUN", routes, s, process.pid);
${KEEP}`,
        ...Object.fromEntries(names.map((name) => [name, ""])),
        "sentinel.ts": sentinel("s1"),
      });
      const o = startOxnode(["watch", "main.ts"], root, { env: { OXC_IMPORT_GLOB: "1" } });
      await o.waitFor(runLine("20 s1"));
      await o.waitDebug(new RegExp(`^ready ${escapeRe(join(root, "routes"))}$`, "m"));
      await reported(o, join(root, "sentinel.ts"));
      const files = names.map((name) => join(root, name));
      const pause = paced([
        ...files.map((file) => () => rmSync(file)),
        ...files.map((file) => () => writeFileSync(file, "")),
      ]);
      pauses.push(pause);
      // The watcher waits on for as long as no pause reaches 100 ms: this machine was too slow.
      if (pause > 80) continue;
      await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("20 s2"));
      const seen = `longest pause ${pause} ms\n${o.output()}`;
      expect(firstReason(o.stdout()), seen).toMatch(reason("sentinel.ts"));
      expect(o.runs(), seen).toHaveLength(2);
      return;
    }
    // The reporter names no skipped test: a CI machine that always skips this one should show.
    console.warn(`skipped, too slow a machine: paused for up to ${pauses.join(", ")} ms`);
    skip("too slow a machine");
  });

  // Above 32 KB the report goes through a file: 350 names of 100 characters.
  const LONG = Object.fromEntries(
    Array.from({ length: 350 }, (_, i) => [`routes/${"r".repeat(100)}${i}.ts`, ""]),
  );
  for (const [what, act, after] of [
    ["adds", 'writeFileSync("routes/extra.ts", "");', 351],
    ["removes", 'rmSync("routes/extra.ts");', 350],
  ] as const) {
    test(`a script that ${what} a file right after a long list was reported runs again`, async () => {
      const root = project({
        "package.json": ESM,
        "main.ts": `import { existsSync, rmSync, writeFileSync } from "node:fs";
const routes = Object.keys(import.meta.glob("./routes/*.ts")).length;
if (!existsSync("done")) {
  writeFileSync("done", "");
  ${act}
}
console.log("RUN", routes, process.pid);
${KEEP}`,
        ...LONG,
        ...(what === "removes" ? { "routes/extra.ts": "" } : {}),
      });
      const o = startOxnode(["watch", "main.ts"], root, { env: { OXC_IMPORT_GLOB: "1" } });
      await o.waitFor(runLine(String(after)));
      expect(o.runs()).toHaveLength(2);
    });
  }

  // Both globs are in one report, and both lose a file; only one gets it back.
  for (const [first, second] of [
    ["ts", "js"],
    ["js", "ts"],
  ]) {
    test(`two long lists of one folder, *.${first} and *.${second}: the file that stays away counts`, async () => {
      const root = project({
        "package.json": ESM,
        "main.ts": `import { existsSync, rmSync, writeFileSync } from "node:fs";
const first = Object.keys(import.meta.glob("./routes/*.${first}")).length;
const second = Object.keys(import.meta.glob("./routes/*.${second}")).length;
const step = existsSync("done") ? "" : process.env.STEP!;
if (step) {
  writeFileSync("done", "");
  for (const name of ["routes/extra.ts", "routes/extra.js"]) rmSync(name);
  setTimeout(() => {
    writeFileSync("routes/extra.js", "");
    if (step === "both") writeFileSync("routes/extra.ts", "");
  }, 60);
}
console.log("RUN", first + second, process.pid);
setTimeout(() => console.log("STILL HERE"), 1500);
${KEEP}`,
        ...LONG,
        "routes/extra.ts": "",
        "routes/extra.js": "",
      });
      const env = { OXC_IMPORT_GLOB: "1" };
      const both = startOxnode(["watch", "main.ts"], root, { env: { ...env, STEP: "both" } });
      await both.waitFor(/^STILL HERE$/m);
      expect(both.stdout()).not.toMatch(/change in/);
      rmSync(join(root, "done"));
      const one = startOxnode(["watch", "main.ts"], root, { env: { ...env, STEP: "one" } });
      await one.waitFor(runLine("351"));
      expect(firstReason(one.stdout())).toMatch(reason("routes/extra.ts"));
      expect(one.runs()).toHaveLength(2);
    });
  }

  test("--exclude holds for a long list too: such a file is no change, there before or not", async () => {
    const temp = project({});
    const root = project({
      "package.json": ESM,
      "main.ts": `import { existsSync, writeFileSync } from "node:fs";
const routes = Object.keys(import.meta.glob("./routes/*.ts")).length;
if (!existsSync("routes/ignored.ts")) writeFileSync("routes/ignored.ts", "");
console.log("RUN", routes, process.pid);
setTimeout(() => console.log("STILL HERE"), 1500);
${KEEP}`,
      ...LONG,
      "routes/ignored-too.ts": "",
    });
    const o = startOxnode(["watch", "--exclude", "routes/ignored*.ts", "main.ts"], root, {
      env: { OXC_IMPORT_GLOB: "1", TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    await o.waitFor(/^STILL HERE$/m);
    expect(o.stdout()).not.toMatch(/change in/);
    writeFileSync(join(root, "routes/watched.ts"), "");
    await o.waitFor(runLine("353"));
    expect(firstReason(o.stdout())).toMatch(reason("routes/watched.ts"));
    // The watcher removes the file of each report once it has read it.
    await reported(o, join(root, "routes"), "glob");
    expect(readdirSync(temp).filter((name) => name.endsWith(".json"))).toEqual([]);
  });

  test("a long list restarts too when it does not go through a file, as with an older @oxc-node/core", async () => {
    const root = project({
      "package.json": ESM,
      "older.mjs": "delete process.env.OXNODE_REPORT_FILES;\n",
      "main.ts": `const routes = Object.keys(import.meta.glob("./routes/*.ts")).length;
console.log("RUN", routes, process.pid);
${KEEP}`,
      ...LONG,
    });
    const NODE_OPTIONS = `--import=${pathToFileURL(join(root, "older.mjs")).href}`;
    const o = startOxnode(["watch", "main.ts"], root, {
      env: { OXC_IMPORT_GLOB: "1", NODE_OPTIONS },
    });
    await o.waitFor(runLine("350"));
    await reported(o, join(root, "routes"), "glob");
    writeFileSync(join(root, "routes/new.ts"), "");
    await o.waitFor(runLine("351"));
    expect(firstReason(o.stdout())).toMatch(reason("routes/new.ts"));
  });

  test("oxnode --watch leaves no report of a long list behind: Node.js' watcher does not read them", async () => {
    const temp = project({});
    const root = project({
      "package.json": ESM,
      "main.ts": `import { s } from "./sentinel.js";
const routes = Object.keys(import.meta.glob("./routes/*.ts")).length;
console.log("RUN", routes, s, process.pid);
${KEEP}`,
      "sentinel.ts": sentinel("s1"),
      ...LONG,
    });
    const o = startOxnode(["--watch", "main.ts"], root, {
      env: { OXC_IMPORT_GLOB: "1", TMPDIR: temp, TEMP: temp, TMP: temp },
    });
    await o.waitFor(runLine("350 s1"));
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("350 s2"));
    expect(readdirSync(temp).filter((name) => name.endsWith(".json"))).toEqual([]);
  });

  test("two modules that report the same glob with other files restart, whatever is there in the end", async () => {
    const root = project({
      "package.json": ESM,
      // Sends its own reports, for the time between them.
      "main.ts": `import { existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
const base = join(import.meta.dirname, "routes");
const file = join(base, "b.ts");
const report = (files: string[]) =>
  process.send!({
    "watch:glob": [
      { roots: [{ base, depth: 1 }], include: [base.replaceAll("\\\\", "/") + "/*.ts"], files },
    ],
  });
console.log("RUN", "up", process.pid);
report([]);
if (!existsSync("done")) {
  writeFileSync("done", "");
  setTimeout(() => {
    writeFileSync(file, "");
    setTimeout(() => {
      report([file]);
      rmSync(file);
    }, 60);
  }, 1000);
}
${KEEP}`,
      "routes/notes.md": "",
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(/^RUN up \d+\n[\s\S]*^RUN up \d+\n/m);
    expect(o.stdout()).toMatch(reason("routes/b.ts"));
  });

  // The watcher waits while files come and go, with no pause of 100 ms, for 5 s at most. A slow
  // --poll stands in for events that come late, as they do for thousands of files on macOS.
  test("a globbed folder that takes a while to be written again restarts nothing on the way", async ({
    skip,
  }) => {
    for (let attempt = 0; attempt < 5; attempt++) {
      const root = project({
        "package.json": ESM,
        "main.ts": `import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { s } from "./sentinel.js";
const base = join(import.meta.dirname, "routes");
const files = readdirSync(base).map((name) => join(base, name));
console.log("RUN", files.length, s, process.pid);
const again = existsSync("again");
writeFileSync("again", "");
const at = Date.now();
if (!again) rmSync(join(base, "a.ts"));
process.send!({
  "watch:glob": [
    { roots: [{ base, depth: 1 }], include: [base.replaceAll("\\\\", "/") + "/*.ts"], files },
  ],
});
console.log("GONE", at);
${KEEP}`,
        ...Object.fromEntries(["a", "b", "c", "d", "e"].map((name) => [`routes/${name}.ts`, ""])),
        "sentinel.ts": sentinel("s1"),
      });
      const o = startOxnode(["watch", "--poll=500", "main.ts"], root);
      const times = [Number((await o.waitFor(/^GONE (\d+)$/m))[1])];
      const next = (act: (file: string) => void, name: string) => {
        while (Date.now() < times[0] + 25 * times.length);
        act(join(root, "routes", `${name}.ts`));
        times.push(Date.now());
      };
      // Back in the order they went, all of them gone in between: no two looks at the folder find
      // the same files gone, however late the watcher looks.
      for (const name of ["b", "c", "d", "e"]) next((file) => rmSync(file), name);
      for (const name of ["a", "b", "c", "d", "e"]) next((file) => writeFileSync(file, ""), name);
      const pause = Math.max(...times.slice(1).map((time, i) => time - times[i]));
      // This machine was too slow just now for what the watcher promises.
      if (pause > 80) continue;
      await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("5 s2"));
      const line = times.map((time) => time - times[0]).join(", ");
      expect(firstReason(o.stdout()), `at ${line} ms`).toMatch(reason("sentinel.ts"));
      expect(o.runs()).toHaveLength(2);
      return;
    }
    skip("too slow a machine");
  });

  for (const args of [[], ["--poll=20"]]) {
    test(`a file added to a linked folder restarts${args.length ? ", with --poll" : ""}`, async () => {
      const root = project({
        "package.json": ESM,
        "main.ts": `const routes = Object.keys(import.meta.glob("./routes/**/*.ts")).join(",");
console.log("RUN", routes, process.pid);
${KEEP}`,
        "routes/a.ts": value("a"),
        "shared/start.ts": value("start"),
      });
      const linked = join(root, "routes", "linked");
      symlinkSync(join(root, "shared"), linked, POSIX ? "dir" : "junction");
      const o = startOxnode(["watch", ...args, "main.ts"], root, { env: { OXC_IMPORT_GLOB: "1" } });
      const listed = "./routes/a.ts,./routes/linked/start.ts";
      await o.waitFor(runLine(listed));
      if (args.length === 0) await o.waitDebug(new RegExp(`^ready ${escapeRe(linked)}$`, "m"));
      await reported(o, join(root, "routes"), "glob");
      await o.editUntil(
        join(root, "shared", "z.ts"),
        () => value("z"),
        runLine(`${listed},./routes/linked/z.ts`),
        createAnew,
      );
      expect(o.stdout()).toMatch(reason("routes/linked/z.ts"));
    });
  }

  // Windows needs elevated rights for a file symlink.
  for (const args of [[], ["--poll=20"]]) {
    test.skipIf(!POSIX)(
      `the target of a linked file removed or made again restarts${args.length ? ", with --poll" : ""}`,
      async () => {
        const root = project({
          "package.json": ESM,
          "main.ts": `const routes = Object.keys(import.meta.glob("./routes/**/*.ts")).join(",");
console.log("RUN", routes, process.pid);
${KEEP}`,
          "routes/a.ts": value("a"),
          "shared/start.ts": value("start"),
        });
        const [routes, shared] = [join(root, "routes"), join(root, "shared")];
        symlinkSync("../shared/start.ts", join(routes, "alias.ts"));
        const o = startOxnode(["watch", ...args, "main.ts"], root, {
          env: { OXC_IMPORT_GLOB: "1" },
        });
        const both = "./routes/a.ts,./routes/alias.ts";
        await o.waitFor(runLine(both));
        if (args.length === 0) await o.waitDebug(new RegExp(`^ready ${escapeRe(shared)}$`, "m"));
        await reported(o, routes, "glob");
        let from = o.mark();
        rmSync(join(shared, "start.ts"));
        await o.waitFor(runLine("./routes/a.ts"), 20_000, from);
        expect(firstReason(o.stdout().slice(from))).toMatch(reason("routes/alias.ts"));
        await reported(o, routes, "glob");
        from = o.mark();
        write(join(shared, "start.ts"), value("back"));
        await o.waitFor(runLine(both), 20_000, from);
        expect(firstReason(o.stdout().slice(from))).toMatch(reason("routes/alias.ts"));
      },
    );
  }

  test("a file that two spellings of a folder name is listed and watched once", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `const glob = import.meta.glob(["./routes/*.ts", "./ROUTES/*.ts"], { caseSensitive: false });
console.log("RUN", Object.keys(glob).join(","), process.pid);
${KEEP}`,
      "routes/a.ts": value("a"),
    });
    const o = startOxnode(["watch", "main.ts"], root, { env: { OXC_IMPORT_GLOB: "1" } });
    await o.waitFor(runLine("./routes/a.ts"));
    await o.waitDebug(new RegExp(`^ready ${escapeRe(join(root, "routes"))}$`, "m"));
    await reported(o, root, "glob");
    const b = join(root, "routes", "b.ts");
    await o.editUntil(b, () => value("b"), runLine("./routes/a.ts,./routes/b.ts"), createAnew);
    expect(o.runs()[0]).toMatch(/^\.\/routes\/a\.ts /);
    expect(firstReason(o.stdout())).toMatch(reason("routes/b.ts"));
  });
});

describe.skipIf(EMULATED)("the terminal", () => {
  test("--rerun-on-enter: a bare Return on a pipe reruns, other text does not", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { s } from "./sentinel.js";\nconsole.log("RUN", s, process.pid);\n${KEEP}`,
      "sentinel.ts": sentinel("s1"),
    });
    const o = startOxnode(["watch", "--rerun-on-enter", "main.ts"], root);
    await o.waitFor(runLine("s1"));
    await o.watched(join(root, "sentinel.ts"));
    const from = o.mark();
    const before = o.runs().length;
    o.child.stdin!.write("abc\n");
    await o.editUntil(join(root, "sentinel.ts"), () => sentinel("s2"), runLine("s2"));
    expect(o.runs()[before]).toMatch(/^s2 /);
    expect(firstReason(o.stdout().slice(from))).toMatch(reason("sentinel.ts"));
    const afterSentinel = o.mark();
    const runs = o.runs().length;
    o.child.stdin!.write("\n");
    await o.waitFor(/\[oxnode\] Enter, restarting\n/, 20_000, afterSentinel);
    await o.waitFor(runLine("s2"), 20_000, afterSentinel);
    expect(o.runs()).toHaveLength(runs + 1);
  });

  test("piped stdin reaches the app, and oxnode does not read it", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `process.stdin.setEncoding("utf8").on("data", (d) => console.log("IN", JSON.stringify(d)));
console.log("RUN", "ready", process.pid);
`,
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("ready"));
    o.child.stdin!.write("hello\n");
    await o.waitFor(/^IN "hello\\n"\n/m);
    // A bare Return also goes to the app: oxnode reads a pipe only with --rerun-on-enter.
    o.child.stdin!.write("\n");
    await o.waitFor(/^IN "\\n"\n/m);
    expect(o.stdout()).not.toContain("Enter");
    expect(o.runs()).toHaveLength(1);
  });

  test("no screen clear when stdout is a pipe, even with --clear-screen", async () => {
    const root = project({ "package.json": ESM, "main.ts": MAIN, "dep.ts": value("v1") });
    const o = startOxnode(["watch", "--clear-screen=true", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), runLine("v2"));
    expect(o.stdout()).not.toContain("\x1Bc");
  });
});

// Windows has no graceful stop: oxnode ends the app's tree at once.
describe.skipIf(EMULATED || !POSIX)("stopping the app", () => {
  test("a restart lets the app's SIGTERM handler finish first", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { v } from "./dep.js";
process.on("SIGTERM", () => setTimeout(() => { console.log("cleaned", v); process.exit(0); }, 200));
console.log("RUN", v, process.pid);
${KEEP}`,
      "dep.ts": value("v1"),
    });
    const o = startOxnode(["watch", "main.ts"], root);
    await o.waitFor(runLine("v1"));
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), runLine("v2"));
    expect(o.stdout()).toMatch(/^cleaned v1\n[\s\S]*^RUN v2 /m);
    expect(o.stdout()).not.toContain("force killing");
  });

  test("--kill-timeout=300 force kills an app that ignores SIGTERM, and its child", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `import { spawn } from "node:child_process";
import { v } from "./dep.js";
process.on("SIGTERM", () => console.log("ignored", v));
const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
console.log("RUN", v, process.pid, grandchild.pid);
${KEEP}`,
      "dep.ts": value("v1"),
    });
    const o = startOxnode(["watch", "--kill-timeout=300", "main.ts"], root);
    const [, app, grandchild] = await o.waitFor(/^RUN v1 (\d+) (\d+)\n/m);
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), /^RUN v2 \d+ \d+\n/m);
    expect(o.stdout()).toContain("ignored v1");
    expect(o.stdout()).toContain("[oxnode] still running after 300ms, force killing");
    expect(await isGone(Number(app)), "the app").toBe(true);
    expect(await isGone(Number(grandchild)), "the app's child").toBe(true);
  });

  test("a restart stops what the app started, and waits for it (issue #875)", async () => {
    const root = project(serverApp(await freePort(), "clean"));
    const o = startOxnode(["watch", "main.ts"], root);
    const [, gc] = await o.waitFor(/^GC listening v1 (\d+)\n/m);
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), /^GC listening v2 \d+\n/m);
    expect(o.stdout()).toMatch(/^GC cleaned v1\n[\s\S]*^RUN v2 /m);
    expect(o.stdout()).not.toContain("EADDRINUSE");
    expect(o.stdout()).not.toContain("force killing");
    expect(await isGone(Number(gc)), "the app's server").toBe(true);
  });

  test("--kill-timeout=300 force kills what the app left running", async () => {
    const root = project(serverApp(await freePort(), "ignore"));
    const o = startOxnode(["watch", "--kill-timeout=300", "main.ts"], root);
    const [, gc] = await o.waitFor(/^GC listening v1 (\d+)\n/m);
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), /^GC listening v2 \d+\n/m);
    // The app and oxnode write to stdout separately, so these two lines arrive in either
    // order; each comes before the restart.
    expect(o.stdout()).toMatch(/^GC ignored v1\n[\s\S]*^RUN v2 /m);
    expect(o.stdout()).toMatch(
      /\[oxnode\] still running after 300ms, force killing\n[\s\S]*^RUN v2 /m,
    );
    expect(count(o.stdout(), /force killing/)).toBe(1);
    expect(await isGone(Number(gc)), "the app's server").toBe(true);
  });

  test("SIGTERM to oxnode while it waits for what the app left still ends it", async () => {
    const root = project(serverApp(await freePort(), "ignore"));
    const o = startOxnode(["watch", "--kill-timeout=1000", "main.ts"], root);
    const [, gc] = await o.waitFor(/^GC listening v1 (\d+)\n/m);
    await o.watched(join(root, "dep.ts"));
    await o.editUntil(join(root, "dep.ts"), () => value("v2"), /^GC ignored v1\n/m);
    process.kill(o.child.pid!, "SIGTERM");
    expect(await o.exited).toEqual({ code: 0, signal: null });
    expect(o.stdout()).toContain("[oxnode] still running after 1s, force killing");
    expect(o.stdout()).not.toContain("RUN v2");
    expect(await isGone(Number(gc)), "the app's server").toBe(true);
  });

  test("SIGTERM to oxnode reaches the app, and oxnode exits with its code", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `process.on("SIGTERM", () => { console.log("GOT SIGTERM"); setTimeout(() => process.exit(3), 100); });
console.log("RUN", "up", process.pid);
${KEEP}`,
    });
    const o = startOxnode(["watch", "main.ts"], root);
    const [, app] = await o.waitFor(/^RUN up (\d+)\n/m);
    process.kill(o.child.pid!, "SIGTERM");
    expect(await o.exited).toEqual({ code: 3, signal: null });
    expect(count(o.stdout(), /GOT SIGTERM/)).toBe(1);
    expect(await isGone(Number(app)), "the app").toBe(true);
    expect(await isGone(o.child.pid!), "oxnode").toBe(true);
  });

  test("SIGINT to oxnode reaches the app before --kill-timeout ends", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `process.on("SIGINT", () => { console.log("GOT SIGINT"); process.exit(7); });
console.log("RUN", "up", process.pid);
${KEEP}`,
    });
    // Shorter than oxnode waits by default for the app to say that it got the signal too.
    const o = startOxnode(["watch", "--kill-timeout=240", "main.ts"], root);
    const [, app] = await o.waitFor(/^RUN up (\d+)\n/m);
    process.kill(o.child.pid!, "SIGINT");
    expect(await o.exited).toEqual({ code: 7, signal: null });
    expect(count(o.stdout(), /GOT SIGINT/)).toBe(1);
    expect(o.stdout()).not.toContain("force killing");
    expect(await isGone(Number(app)), "the app").toBe(true);
  });

  // The app has no SIGINT handler: if it got the signal first, its server would lose its parent
  // before oxnode looks for what the app started.
  test.each([
    [0, "SIGINT"],
    [0, "SIGTERM"],
    [20, "SIGINT"],
  ] as const)(
    "--kill-timeout=%i: %s to oxnode also ends what the app started",
    async (timeout, signal) => {
      const root = project(serverApp(await freePort(), "ignore"));
      const o = startOxnode(["watch", `--kill-timeout=${timeout}`, "main.ts"], root);
      const [, gc] = await o.waitFor(/^GC listening v1 (\d+)\n/m);
      process.kill(o.child.pid!, signal);
      expect(await o.exited).toEqual({ code: 0, signal: null });
      expect(await isGone(Number(gc)), "the app's server").toBe(true);
    },
  );

  test("Ctrl+C: the app gets one SIGINT, and oxnode exits 0", async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `process.on("SIGINT", () => { console.log("GOT SIGINT"); setTimeout(() => process.exit(0), 300); });
console.log("RUN", "up", process.pid);
${KEEP}`,
    });
    const o = startOxnode(["watch", "main.ts"], root);
    const [, app] = await o.waitFor(/^RUN up (\d+)\n/m);
    process.kill(-o.child.pid!, "SIGINT");
    expect(await o.exited).toEqual({ code: 0, signal: null });
    expect(count(o.stdout(), /GOT SIGINT/)).toBe(1);
    expect(await isGone(Number(app)), "the app").toBe(true);
  });

  // The app signals the group itself, so that it is busy for a known time after the signal. The
  // retry is for a slow machine, where the app answers after the 50 ms that oxnode waits. It hides
  // no regression: a shorter wait fails each time.
  test("Ctrl+C: a busy app gets one SIGINT with a short --kill-timeout", { retry: 3 }, async () => {
    const root = project({
      "package.json": ESM,
      "main.ts": `let n = 0;
process.on("SIGINT", () => {
  console.log("GOT SIGINT", ++n);
  setTimeout(() => { console.log("total", n); process.exit(7); }, 20);
});
${KEEP}
setTimeout(() => {
  process.kill(-process.ppid, "SIGINT");
  const end = performance.now() + 38;
  while (performance.now() < end) {}
}, 100);
`,
    });
    const o = startOxnode(["watch", "--kill-timeout=100", "main.ts"], root);
    expect(await o.exited).toEqual({ code: 7, signal: null });
    expect(o.stdout()).toContain("total 1");
    expect(o.stdout()).not.toContain("force killing");
  });
});

function escapeRe(text: string) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Waits until the last run has reported `path` again: before each run oxnode drops what the run
 * before imported, and each report logs `watch <file>` anew, or `glob <root>` for a glob.
 */
function reported(o: Oxnode, path: string, what: "watch" | "glob" = "watch") {
  const line = `^${what} ${escapeRe(path)}$`;
  return o.waitDebug(new RegExp(`(?:${line}[\\s\\S]*?){${o.runs().length}}`, "m"));
}

/**
 * Runs the steps 25 ms apart, and returns the longest pause there can have been between two: from
 * before one to after the next, as the machine may stall on either side of a step. In a busy loop,
 * as a timer can fire more than 100 ms late on a CI machine.
 */
function paced(steps: (() => void)[]): number {
  const start = Date.now();
  let before = start;
  let longest = 0;
  steps.forEach((step, i) => {
    while (Date.now() < start + 25 * i);
    const from = before;
    before = Date.now();
    step();
    longest = Math.max(longest, Date.now() - from);
  });
  return longest;
}

/** The first restart or rerun reason in `text`, with its line end. */
function firstReason(text: string): string {
  return text.match(/\[oxnode\] (?:change in .+|Enter), (?:restarting|rerunning)\n/)?.[0] ?? "";
}
