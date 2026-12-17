// `@oxc-node/cli/watch`: the watcher alone, for a tool that runs it with its own loader.
// Importing it starts nothing.
export { runWatch } from "./command.js";
export type { WatchGlob, WatchOptions } from "../../watch.d.ts";
