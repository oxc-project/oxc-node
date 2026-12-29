#!/usr/bin/env node

import { runInProcess, runsInProcess } from "./in-process.js";

const args = process.argv.slice(2);
if (runsInProcess(args)) {
  await runInProcess(args[0]);
} else {
  // Everything else needs a second Node.js process, or no Node.js process at all (`--help`).
  await import("./cli.js");
}
