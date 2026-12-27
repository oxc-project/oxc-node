import { adaptResolve, withLoader } from "./compiled-file.mjs";

// Node.js registers this module in place of a hook module of the program: see `adaptRegister`. The
// hooks of the program then never get the format that `withLoader` gives a compiled file.
const hooks = await import(new URL(import.meta.url).searchParams.get("hook"));

export const { initialize } = hooks;
export const load = hooks.load && withLoader(hooks.load);
export const resolve = hooks.resolve && adaptResolve(hooks.resolve);
