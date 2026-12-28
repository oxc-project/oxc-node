import { spawnSync } from "node:child_process";

const REGISTER = import.meta.resolve("@oxc-node/core/register");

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
 * The median time in milliseconds to run `entry`, which prints `output`, with Node.js alone and
 * with oxc-node. The two take turns, so a change in the load of the machine affects both.
 */
export function compare(cwd: string, entry: string, output: string, runs: number) {
  const node: number[] = [];
  const oxc: number[] = [];
  // The first run only fills the file cache.
  for (let run = 0; run <= runs; run++) {
    const times = [
      start(cwd, [entry], output),
      start(cwd, ["--import", REGISTER, entry], output),
    ] as const;
    if (run > 0) {
      node.push(times[0]);
      oxc.push(times[1]);
    }
  }
  return { node: median(node), oxc: median(oxc) };
}
