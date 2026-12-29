import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/** The arguments of Node.js before the file. */
const COMMANDS = {
  node: [],
  // The hook, `node --import @oxc-node/core/register`.
  hook: ["--import", import.meta.resolve("@oxc-node/core/register")],
  // What the `oxnode` command runs.
  oxnode: [fileURLToPath(import.meta.resolve("@oxc-node/cli/dist/index.js"))],
};

type Command = keyof typeof COMMANDS;

const NAMES = Object.keys(COMMANDS) as Command[];

function start(cwd: string, args: string[], output: string): number {
  const begin = performance.now();
  const { status, stdout, stderr } = spawnSync(process.execPath, args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, NODE_COMPILE_CACHE: undefined, NODE_OPTIONS: undefined },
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
 * the hook of oxc-node, and with `oxnode`. They take turns, so a change in the load of the machine
 * affects all of them.
 */
export function compare(
  cwd: string,
  entry: string,
  output: string,
  runs: number,
): Record<Command, number> {
  const times: Record<Command, number[]> = { node: [], hook: [], oxnode: [] };
  // The first run only fills the file cache.
  for (let run = 0; run <= runs; run++) {
    for (const name of NAMES) {
      const time = start(cwd, [...COMMANDS[name], entry], output);
      if (run > 0) times[name].push(time);
    }
  }
  return { node: median(times.node), hook: median(times.hook), oxnode: median(times.oxnode) };
}
