// Preloaded in a worker of an app that `oxnode` runs in its own process, when the app has changed
// the variables that Node.js reads options from. `passHooksToWorkers()` in `src/in-process.ts`
// explains why. A `--require`, because the code of a worker with `eval` runs before an `--import`.
const { getEnvironmentData, setEnvironmentData } = require("node:worker_threads");

// The app does not see this preload.
if (process.execArgv[1] === __filename) {
  process.execArgv = process.execArgv.slice(2);
}

// A worker of this worker inherits the preload, but not the data: its environment is right.
const variables = getEnvironmentData(__filename);
setEnvironmentData(__filename, undefined);
for (const [name, value] of variables ?? []) {
  if (value === undefined) {
    delete process.env[name];
  } else {
    process.env[name] = value;
  }
}
