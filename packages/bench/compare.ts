import { spawnSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const OXNODE = fileURLToPath(import.meta.resolve("@oxc-node/cli/dist/index.js"));

/** The arguments of Node.js before the file. */
const COMMANDS = {
  node: [],
  // The hook, `node --import @oxc-node/core/register`.
  hook: ["--import", import.meta.resolve("@oxc-node/core/register")],
  // What the `oxnode` command runs, without its compile cache, as in CI.
  oxnode: [OXNODE],
  // The same with the cache of an earlier start.
  cached: [OXNODE],
};

type Command = keyof typeof COMMANDS;

const NAMES = Object.keys(COMMANDS) as Command[];

function start(cwd: string, name: Command, entry: string, output: string): number {
  const begin = performance.now();
  const { status, stdout, stderr } = spawnSync(process.execPath, [...COMMANDS[name], entry], {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      // It turns the cache of `oxnode` off.
      CI: undefined,
      NODE_COMPILE_CACHE: undefined,
      NODE_DISABLE_COMPILE_CACHE: name === "cached" ? undefined : "1",
      NODE_OPTIONS: undefined,
    },
  });
  const time = performance.now() - begin;
  if (status !== 0 || stdout.trim() !== output) {
    throw new Error(`${cwd}: ${stdout}${stderr}`);
  }
  return time;
}

const median = (times: number[]) => [...times].sort((a, b) => a - b)[times.length >> 1]!;

/**
 * The median time in milliseconds to run `entry`, which prints `output`, with Node.js alone, with
 * the hook of oxc-node, and with `oxnode`, without and with its cache. They take turns, so a change
 * in the load of the machine affects all of them.
 */
export function compare(
  cwd: string,
  entry: string,
  output: string,
  runs: number,
): Record<Command, number> {
  // The cache of `oxnode` goes there.
  mkdirSync(join(cwd, "node_modules"));
  const times: Record<Command, number[]> = { node: [], hook: [], oxnode: [], cached: [] };
  // The first run only fills the caches.
  for (let run = 0; run <= runs; run++) {
    for (const name of NAMES) {
      const time = start(cwd, name, entry, output);
      if (run > 0) times[name].push(time);
    }
  }
  return {
    node: median(times.node),
    hook: median(times.hook),
    oxnode: median(times.oxnode),
    cached: median(times.cached),
  };
}
