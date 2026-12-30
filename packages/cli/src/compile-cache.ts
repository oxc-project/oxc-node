// Keeps the code that V8 compiled for the files of an app, with the compile cache of Node.js, so
// that the next start does not compile them again. Node.js checks an entry against the content of
// its file.

/**
 * When to write what is compiled by then, in milliseconds. Node.js writes at the end of a process,
 * but not when a signal ends it, which is how most servers end.
 */
const WRITE_AFTER_MS = [1_000, 10_000];

/**
 * Turns the cache on for the app that starts with `file`, an absolute path. Does nothing where
 * there is no `node_modules` to keep it in, or where it does not help: a CI job starts without a
 * cache, and to fill one costs time. In coverage, a function from the cache has less detail.
 *
 * Returns the folder of the cache if this turned it on.
 */
export function useCompileCache(
  file: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (
    env.NODE_COMPILE_CACHE ||
    env.NODE_DISABLE_COMPILE_CACHE ||
    env.NODE_V8_COVERAGE ||
    !["", "0", "false"].includes(env.CI ?? "")
  ) {
    return;
  }
  const { existsSync } = process.getBuiltinModule("node:fs");
  const { join } = process.getBuiltinModule("node:path");
  // Node.js never removes an entry. So each month has a folder of its own, and the first start in
  // a month removes the others.
  const month = new Date().toISOString().slice(0, 7);
  let months: string;
  let isFirst: boolean;
  try {
    const modules = nodeModulesFor(file);
    if (modules === undefined) {
      return;
    }
    months = join(modules, ".cache", "oxc-node");
    isFirst = !existsSync(join(months, month));
  } catch {
    // With `--permission`, a folder outside of `--allow-fs-read` throws. The app may not need it.
    return;
  }
  const { constants, enableCompileCache, flushCompileCache } =
    process.getBuiltinModule("node:module");
  // This does not throw when it cannot write there.
  const { status } = enableCompileCache(join(months, month));
  if (status !== constants.compileCacheStatus.ENABLED) {
    return;
  }
  if (isFirst) {
    removeOthers(months, month);
  }
  // `vpx` of Vite+ calls this in a `--require` preload. On Node.js 26, a timer that starts there costs
  // a small ES module 1 to 2 ms. A small app ends before this `setImmediate()` runs.
  setImmediate(() => {
    for (const ms of WRITE_AFTER_MS) {
      setTimeout(flushCompileCache, ms).unref();
    }
  }).unref();
  return months;
}

/** The nearest `node_modules` of the project of `file`: not one inside a package. */
function nodeModulesFor(file: string): string | undefined {
  const { existsSync } = process.getBuiltinModule("node:fs");
  const { dirname, join, sep } = process.getBuiltinModule("node:path");
  const inside = file.indexOf(`${sep}node_modules${sep}`);
  let folder = inside === -1 ? dirname(file) : file.slice(0, inside + 1);
  while (!existsSync(join(folder, "node_modules"))) {
    const parent = dirname(folder);
    if (parent === folder) {
      return undefined;
    }
    folder = parent;
  }
  return join(folder, "node_modules");
}

function removeOthers(folder: string, keep: string) {
  const { readdirSync, rmSync } = process.getBuiltinModule("node:fs");
  const { join } = process.getBuiltinModule("node:path");
  try {
    for (const name of readdirSync(folder)) {
      if (name !== keep) {
        rmSync(join(folder, name), { recursive: true, force: true });
      }
    }
  } catch {
    // Another process removes them too, or they belong to another user.
  }
}
