import { spawn, type ChildProcess } from "node:child_process";

/**
 * A process group of its own does not get the Ctrl+C of the terminal, and the test runner can end
 * before `afterEach`. So this process reads the ids of the groups from a pipe, and ends those that
 * are left when the runner is gone and the pipe closes.
 */
const GUARD = `const groups = new Set();
require("node:readline")
  .createInterface({ input: process.stdin })
  .on("line", (line) => {
    const pid = Number(line.slice(1));
    if (line[0] === "+") groups.add(pid);
    else groups.delete(pid);
  })
  .on("close", () => {
    for (const pid of groups) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {}
    }
  });`;

let guard: ChildProcess | undefined;

/** Ends the process group `pid` with the test runner. POSIX only. */
export function trackGroup(pid: number): void {
  if (guard === undefined) {
    guard = spawn(process.execPath, ["-e", GUARD], {
      detached: true,
      env: {},
      stdio: ["pipe", "ignore", "ignore"],
    });
    guard.stdin!.on("error", () => {});
    guard.unref();
  }
  guard.stdin!.write(`+${pid}\n`);
}

/** Ends the process group `pid` now, also when only a part of it is left. */
export function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {}
  guard?.stdin!.write(`-${pid}\n`);
}
