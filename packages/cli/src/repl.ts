// Preload for the oxnode REPL (`--import ./repl.js`).
// Wraps the `eval` of the first `repl.start()` call (Node.js' own REPL) so TypeScript types are
// removed from each input, then puts the original `repl.start` back so a REPL started by user
// code stays as it is in Node.js.
import { transform } from "@oxc-node/core";
import repl from "node:repl";

// Every file that `transform` prints starts with this line, also when the input has none.
// The REPL runs sloppy mode, so the line goes unless the user wrote the directive.
// A hashbang stays at the start of the output, before the generated directive.
const USE_STRICT = /^(#![\S\s]*?\n)?"use strict";\n/;

// With `"module": "esnext"` (or `import { type T }`), Oxc appends `export {};` when every
// import or export in the input was type-only and erased. Node.js' REPL evaluates scripts, so
// a synthetic `export {};` throws `Unexpected token 'export'`.
const EMPTY_EXPORT = /(^|\n)export \{\};\n?$/;

// Keywords after which `/` starts a regex literal rather than division.
const REGEX_PREFIX_KEYWORDS = new Set([
  "await",
  "case",
  "default",
  "delete",
  "do",
  "else",
  "export",
  "in",
  "instanceof",
  "new",
  "of",
  "return",
  "throw",
  "typeof",
  "void",
  "yield",
]);

// Whether the input starts with a "use strict" directive of its own: the directive prologue is
// the string statements at the start, and the first of them that reads `use strict` counts.
// It reads the input once from the start, so the time grows with the length of the input.
function hasUseStrict(code: string): boolean {
  let i = skipHashbang(code);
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

// The index after a hashbang at the start of the input (after a byte order mark), or 0.
function skipHashbang(code: string): number {
  const start = code.charCodeAt(0) === 0xfeff ? 1 : 0;
  if (!code.startsWith("#!", start)) {
    return 0;
  }
  const end = code.indexOf("\n", start);
  return end < 0 ? code.length : end + 1;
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
  if (code[i] === "\n") {
    const next = skipTrivia(code, i);
    // `++` and `--` cannot follow a line break as postfix operators, so a semicolon is inserted
    // and the string is a statement of its own. `/` on the next line divides, unless it opens a comment.
    if (code.startsWith("++", next) || code.startsWith("--", next)) {
      return i + 1;
    }
    if (!"-+*/%.[(,?=<>&|^".includes(code[next] ?? "")) {
      return i + 1;
    }
  }
  return -1;
}

// Advance past a regex literal starting at `i` (the opening `/`), returning the index of its
// closing `/` (or the line break / end of input if unterminated).
function skipRegex(code: string, i: number): number {
  let inClass = false;
  for (i++; i < code.length; i++) {
    const c = code[i];
    if (c === "\\") {
      i++;
      if (i < code.length && (code[i] === "\n" || code[i] === "\r")) {
        break;
      }
      continue;
    }
    if (c === "\n" || c === "\r") {
      break;
    }
    if (c === "[") {
      inClass = true;
    } else if (c === "]") {
      inClass = false;
    } else if (c === "/" && !inClass) {
      break;
    }
  }
  return i;
}

// Whether the user wrote an empty `export {}` outside strings, templates, comments and regexes.
function hasEmptyExport(code: string): boolean {
  const braces: boolean[] = [];
  let template = false;
  let regexAllowed = true;
  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    if (template) {
      if (char === "\\") {
        i++;
      } else if (char === "`") {
        template = false;
        regexAllowed = false;
      } else if (char === "$" && code[i + 1] === "{") {
        braces.push(true);
        template = false;
        regexAllowed = true;
        i++;
      }
      continue;
    }
    if (/\s/.test(char)) {
      continue;
    }
    if (char === "`") {
      template = true;
    } else if (char === '"' || char === "'") {
      for (i++; i < code.length; i++) {
        if (code[i] === "\\") {
          i++;
          continue;
        }
        if (code[i] === char || code[i] === "\n") {
          break;
        }
      }
      regexAllowed = false;
    } else if (char === "/" && code[i + 1] === "/") {
      const end = code.indexOf("\n", i);
      if (end < 0) {
        break;
      }
      i = end;
    } else if (char === "/" && code[i + 1] === "*") {
      const end = code.indexOf("*/", i + 2);
      if (end < 0) {
        break;
      }
      i = end + 1;
    } else if (char === "/") {
      if (regexAllowed) {
        i = skipRegex(code, i);
        regexAllowed = false;
      } else {
        regexAllowed = true;
      }
    } else if (char === "{") {
      braces.push(false);
      regexAllowed = true;
    } else if (char === "}") {
      if (braces.pop()) {
        template = true;
      } else {
        regexAllowed = true;
      }
    } else if (char === ")" || char === "]") {
      regexAllowed = false;
    } else if (/[$\w]/.test(char)) {
      const start = i;
      while (i + 1 < code.length && /[$\w]/.test(code[i + 1])) {
        i++;
      }
      const word = code.slice(start, i + 1);
      if (word === "export") {
        const open = skipTrivia(code, i + 1);
        if (code[open] === "{") {
          const close = skipTrivia(code, open + 1);
          if (code[close] === "}") {
            return true;
          }
        }
      }
      regexAllowed = REGEX_PREFIX_KEYWORDS.has(word);
    } else {
      regexAllowed = true;
    }
  }
  return false;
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
      let out = transform("repl.ts", source).source();
      if (!hasUseStrict(source)) {
        out = out.replace(USE_STRICT, "$1");
      }
      if (!hasEmptyExport(source)) {
        out = out.replace(EMPTY_EXPORT, "$1");
      }
      return { code: out };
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
  if (/Unterminated|Unexpected token/.test(message) && endsInTemplateOrComment(code)) {
    return true;
  }
  // Oxc reports a plain `Unexpected token` at the end of an input that stops after an operator,
  // such as `const n: number = 1 +`, where the next line continues it. The same error at the end
  // comes from a token that cannot start anything, such as `@`, which Node.js rejects at once.
  return (
    message.includes("Unexpected token") && !/^\s*:\s*\^/m.test(message) && endsWithOperator(code)
  );
}

// Whether the input, without the white space and comments at its end, ends with an operator or an
// opening bracket that needs more input, as `1 +`, `x.`, `a ?` or `foo(` do.
function endsWithOperator(code: string): boolean {
  const end = code.replace(/(?:\s+|\/\/[^\n]*|\/\*[\s\S]*?\*\/)+$/, "");
  if (/(?:=>|\?\.|[+\-*%=<>!&|^~?,.([{])$/.test(end)) {
    // `++` and `--` after an operand are postfix and complete, as is a number such as `5.`.
    return !/(?:\+\+|--)$/.test(end) && !/\d\.$/.test(end);
  }
  return /(?:^|[^\w$])(?:instanceof|in|typeof|void|delete|new|throw|extends)$/.test(end);
}

// Whether the input ends inside a template literal, in the `${ }` of one, in a block comment,
// or in a string that is still open after a line-continuation backslash.
function endsInTemplateOrComment(code: string): boolean {
  // One entry for each `{` that is open: true when it is the `${` of a template literal.
  const braces: boolean[] = [];
  let template = false;
  let regexAllowed = true;
  for (let i = 0; i < code.length; i++) {
    const char = code[i];
    if (template) {
      if (char === "\\") {
        i++;
      } else if (char === "`") {
        template = false;
        regexAllowed = false;
      } else if (char === "$" && code[i + 1] === "{") {
        braces.push(true);
        template = false;
        regexAllowed = true;
        i++;
      }
    } else if (/\s/.test(char)) {
      continue;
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
      regexAllowed = false;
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
    } else if (char === "/") {
      if (regexAllowed) {
        i = skipRegex(code, i);
        regexAllowed = false;
      } else {
        regexAllowed = true;
      }
    } else if (char === "{") {
      braces.push(false);
      regexAllowed = true;
    } else if (char === "}") {
      if (braces.pop()) {
        template = true;
      } else {
        regexAllowed = true;
      }
    } else if (char === ")" || char === "]") {
      regexAllowed = false;
    } else if (/[$\w]/.test(char)) {
      const start = i;
      while (i + 1 < code.length && /[$\w]/.test(code[i + 1])) {
        i++;
      }
      regexAllowed = REGEX_PREFIX_KEYWORDS.has(code.slice(start, i + 1));
    } else {
      regexAllowed = true;
    }
  }
  return template || braces.includes(true);
}

const originalStart = repl.start;
repl.start = function start(...args) {
  repl.start = originalStart;
  const server = originalStart.apply(this, args);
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
};
