import { withLoader } from "./compiled-file.mjs";

/** `register.mjs` registers this after each hook of the program, which so gets "commonjs". */
export const load = withLoader((url, context, nextLoad) => nextLoad(url, context));
