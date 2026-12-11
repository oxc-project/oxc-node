// The oxnode REPL: Node.js' own REPL, with the TypeScript types removed from each input first.
// `oxnode` with no args and a terminal on stdin runs this file (`src/index.ts`).
import { transform } from "@oxc-node/core";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import repl from "node:repl";

// Every file that `transform` prints starts with this line, also when the input has none.
// The REPL runs sloppy mode, so the line goes unless the user wrote the directive.
const USE_STRICT = /^"use strict";\n/;

// Whether the input starts with a "use strict" directive of its own: the directive prologue is
// the string statements at the start, and the first of them that reads `use strict` counts.
// It reads the input once from the start, so the time grows with the length of the input.
function hasUseStrict(code: string): boolean {
  let i = 0;
  for (;;) {
    i = skipTrivia(code, i);
    const quote = code[i];
    if (quote !== '"' && quote !== "'") {
      return false;
    }
    // A string with an escape or a line break is not the directive `use strict`.
    const end = code.indexOf(quote, i + 1);
    if (end < 0) {
      return false;
    }
    const value = code.slice(i + 1, end);
    if (value.includes("\\") || value.includes("\n")) {
      return false;
    }
    i = endOfStatement(code, end + 1);
    if (i < 0) {
      return false;
    }
    if (value === "use strict") {
      return true;
    }
  }
}

// The index after the white space and the comments that start at `i`.
function skipTrivia(code: string, i: number): number {
  while (i < code.length) {
    if (/\s/.test(code[i])) {
      i++;
    } else if (code.startsWith("//", i)) {
      const end = code.indexOf("\n", i);
      i = end < 0 ? code.length : end + 1;
    } else if (code.startsWith("/*", i)) {
      const end = code.indexOf("*/", i + 2);
      i = end < 0 ? code.length : end + 2;
    } else {
      break;
    }
  }
  return i;
}

// The index after a string statement that ends at `i`, or -1 when the string goes on as part of an
// expression, as in `"a" + b` or a call on the next line.
function endOfStatement(code: string, i: number): number {
  while (code[i] === " " || code[i] === "\t" || code[i] === "\r") {
    i++;
  }
  if (code[i] === ";") {
    return i + 1;
  }
  if (i >= code.length) {
    return i;
  }
  if (code[i] === "\n" && !"-+*%.[(,?=<>&|^".includes(code[skipTrivia(code, i)] ?? "")) {
    return i + 1;
  }
  return -1;
}

type Input = { code: string } | { incomplete: true };

/**
 * Removes the types from one REPL input. An input that oxc cannot parse goes on as it is, so
 * Node.js reports the error. An input that stops before its end, such as
 * `function f(a: number) {`, asks for more lines.
 */
export function stripTypes(code: string): Input {
  // Node.js reads `{ a: 1 }` as an object, not as a block. `transform` would print a block.
  const asObject = /^\s*\{/.test(code) && !/;\s*$/.test(code);
  // An object is read first. A pasted block such as `{ const n: number = 1 }` is not an object,
  // so it is read as it is next.
  const sources = asObject ? [`(${code.trim()})`, code] : [code];
  let failure: unknown;
  for (const source of sources) {
    try {
      const out = transform("repl.ts", source).source();
      return { code: hasUseStrict(source) ? out : out.replace(USE_STRICT, "") };
    } catch (error) {
      failure = error;
    }
  }
  // Node.js cannot tell that such an input is unfinished, as it fails on the first type.
  if (failure instanceof Error && isUnfinished(failure.message, code)) {
    return { incomplete: true };
  }
  return { code };
}

// An error at the end of the input, as `function f(a: number) {` has, or one from a template literal
// or a block comment that is still open, or a string that ends in a line-continuation backslash:
// the next line closes it. oxc reports these by their token, not by `EOF`, so the input itself
// says whether one is open. An unfinished quote that is not a continuation is an error, as in Node.js.
function isUnfinished(message: string, code: string): boolean {
  if (message.includes("but found `EOF`")) {
    return true;
  }
  return /Unterminated|Unexpected token/.test(message) && endsInTemplateOrComment(code);
}

// Whether the input ends inside a template literal, in the `${ }` of one, in a block comment,
// or in a string that is still open after a line-continuation backslash.
function endsInTemplateOrComment(code: string): boolean {
  // One entry for each `{` that is open: true when it is the `${` of a template literal.
  const braces: boolean[] = [];
  let template = false;
  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    if (template) {
      if (char === "\\") {
        i++;
      } else if (char === "`") {
        template = false;
      } else if (char === "$" && code[i + 1] === "{") {
        braces.push(true);
        template = false;
        i++;
      }
    } else if (char === "`") {
      template = true;
    } else if (char === '"' || char === "'") {
      // A quote ends at its own end or at the end of the line. A backslash at the end of
      // the line is a continuation, as in Node.js, so the string stays open.
      let continued = false;
      for (i++; i < code.length; i++) {
        if (code[i] === "\\") {
          i++;
          if (i >= code.length) {
            return true;
          }
          if (code[i] === "\r" && code[i + 1] === "\n") {
            i++;
          }
          if (code[i] === "\n" || code[i] === "\r") {
            continued = true;
          }
          continue;
        }
        if (code[i] === char) {
          break;
        }
        if (code[i] === "\n") {
          break;
        }
      }
      if (i >= code.length && continued) {
        return true;
      }
    } else if (char === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      if (end < 0) {
        break;
      }
      i = end;
    } else if (char === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) {
        return true;
      }
      i = end + 1;
    } else if (char === "{") {
      braces.push(false);
    } else if (char === "}" && braces.pop()) {
      template = true;
    }
  }
  return template || braces.includes(true);
}

/** The history size of `node`: NODE_REPL_HISTORY_SIZE, or 1000. The REPL module keeps 30. */
function historySize(): number {
  const size = Number(process.env.NODE_REPL_HISTORY_SIZE);
  return size > 0 ? size : 1000;
}

/** The mode that NODE_REPL_MODE asks for, as `node` reads it: `strict`, or sloppy mode. */
function replMode(): typeof repl.REPL_MODE_STRICT | typeof repl.REPL_MODE_SLOPPY {
  const mode = process.env.NODE_REPL_MODE?.trim().toLowerCase();
  return mode === "strict" ? repl.REPL_MODE_STRICT : repl.REPL_MODE_SLOPPY;
}

export function startRepl(): repl.REPLServer {
  // The options that `node` itself starts its REPL with: Ctrl+C ends a loop, not the REPL.
  // `historySize` goes on to the readline interface; the REPL types do not list it.
  const options: repl.ReplOptions & { historySize: number } = {
    useGlobal: true,
    breakEvalOnSigint: true,
    historySize: historySize(),
    replMode: replMode(),
  };
  const server = repl.start(options);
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
  // As `node` does, `.exit` and Ctrl+D end the process, even with a timer or a server still open,
  // once the history is written. `historyManager.isFlushing` is Node.js 24+, `_flushing` before.
  replServer.on("exit", () => {
    const state = replServer as { historyManager?: { isFlushing?: boolean }; _flushing?: boolean };
    if (state.historyManager?.isFlushing ?? state._flushing) {
      replServer.once("flushHistory", () => process.exit());
      return;
    }
    process.exit();
  });
}
