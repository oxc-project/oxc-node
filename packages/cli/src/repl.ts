// The oxnode REPL: Node.js' own REPL, with the TypeScript types removed from each input first.
// `oxnode` with no args and a terminal on stdin runs this file (`src/index.ts`).
import { transform } from "@oxc-node/core";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import repl from "node:repl";

// Every file that `transform` prints starts with this line. The REPL runs sloppy mode.
const USE_STRICT = /^"use strict";\n/;

type Input = { code: string } | { incomplete: true };

/**
 * Removes the types from one REPL input. An input that oxc cannot parse goes on as it is, so
 * Node.js reports the error. An input that stops before its end, such as
 * `function f(a: number) {`, asks for more lines.
 */
export function stripTypes(code: string): Input {
  // Node.js reads `{ a: 1 }` as an object, not as a block. `transform` would print a block.
  const asObject = /^\s*\{/.test(code) && !/;\s*$/.test(code);
  try {
    const out = transform("repl.ts", asObject ? `(${code.trim()})` : code);
    return { code: out.source().replace(USE_STRICT, "") };
  } catch (error) {
    // Node.js cannot tell that such an input is unfinished, as it fails on the first type.
    if (error instanceof Error && error.message.includes("but found `EOF`")) {
      return { incomplete: true };
    }
    return { code };
  }
}

export function startRepl(): repl.REPLServer {
  // The options that `node` itself starts its REPL with: Ctrl+C ends a loop, not the REPL.
  const server = repl.start({ useGlobal: true, breakEvalOnSigint: true });
  const nodeEval = server.eval;
  // `eval` is read-only in the types. The REPL reads it for each input.
  (server as { eval: repl.REPLEval }).eval = (code, context, filename, callback) => {
    const input = stripTypes(code);
    if ("incomplete" in input) {
      callback(new repl.Recoverable(new SyntaxError("Unexpected end of input")), undefined);
      return;
    }
    nodeEval.call(server, input.code, context, filename, callback);
  };
  return server;
}

const replServer = startRepl();
if (replServer.terminal) {
  // The history file of `node`. An empty NODE_REPL_HISTORY turns the history off.
  const file = process.env.NODE_REPL_HISTORY ?? join(homedir(), ".node_repl_history");
  if (file !== "") {
    replServer.setupHistory(file, () => {});
  }
}
