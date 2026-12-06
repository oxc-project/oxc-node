import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { HAS_PTY, runInPty } from "./helpers/pty.js";

/**
 * `oxnode` with no args and a terminal runs `dist/repl.js`, Node.js' own REPL with the types
 * removed from each input (issue #931). These tests run that file with piped input, which
 * is a REPL as well: Node.js treats piped stdin as a script only when no REPL is asked for.
 */
// A file URL: on Windows `--import` reads an absolute path such as `D:\\...` as a URL scheme.
const register = pathToFileURL(
  fileURLToPath(new URL("../../core/register.mjs", import.meta.url)),
).href;
const repl = fileURLToPath(new URL("../../cli/dist/repl.js", import.meta.url));

function run(
  input: string,
  args: string[] = [repl],
  env: Record<string, string> = {},
): { stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", register, ...args], {
    input,
    encoding: "utf8",
    // A hang is a failure of the test, not of the run.
    timeout: 30_000,
    env: {
      ...process.env,
      NODE_OPTIONS: undefined,
      OXC_LOG: undefined,
      NODE_REPL_MODE: undefined,
      NODE_DISABLE_COLORS: "1",
      ...env,
    },
  });
  expect(result.error, result.error?.message).toBeFalsy();
  return { stdout: result.stdout, stderr: stripNodeWarnings(result.stderr) };
}

// The `test-wasi` job loads the WASI binding, so every subprocess prints Node.js'
// `ExperimentalWarning: WASI is an experimental feature`. Keep every other line.
function stripNodeWarnings(stderr: string): string {
  return stderr
    .split("\n")
    .filter(
      (line) =>
        !line.includes("ExperimentalWarning") && !line.includes("Use `node --trace-warnings"),
    )
    .join("\n")
    .trim();
}

test("the REPL of plain Node.js cannot read a type annotation", () => {
  // This is what `oxnode` printed before: the control for the tests below.
  const { stdout, stderr } = run("const answer: number = 42\n", ["--interactive"]);
  expect(stdout + stderr).toContain("SyntaxError");
});

test("a type annotation is removed", () => {
  const { stdout, stderr } = run("const answer: number = 42\nanswer + 1\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("43");
  expect(stdout).not.toContain("SyntaxError");
});

test("an interface, an enum, an assertion and a generic call are read", () => {
  const { stdout, stderr } = run(
    [
      "interface Point { x: number; y: number }",
      "const p: Point = { x: 1, y: 2 }",
      "enum Color { Red, Green }",
      "const id = <T>(v: T): T => v",
      "id<string>('a' as string) + Color.Green + p.y",
      "",
    ].join("\n"),
  );
  expect(stderr).toBe("");
  expect(stdout).toContain("'a12'");
  expect(stdout).not.toContain("SyntaxError");
});

test("an object literal is an object, not a block", () => {
  const { stdout } = run("{ x: 1 }\n");
  expect(stdout).toContain("{ x: 1 }");
});

test("a function with types can span lines", () => {
  const { stdout, stderr } = run(
    ["function twice(n: number): number {", "  return n * 2", "}", "twice(21)", ""].join("\n"),
  );
  expect(stderr).toBe("");
  expect(stdout).toContain("42");
  expect(stdout).not.toContain("SyntaxError");
});

test("many comments before the input do not slow the REPL down", () => {
  // The check for a "use strict" directive reads the comments that come first. It must read them
  // once: 28 adjacent comments took seconds, and more of them would hang the REPL.
  for (const comments of ["/**/".repeat(40), "// note\n".repeat(200), "/* a */ ".repeat(500)]) {
    const start = performance.now();
    const { stdout, stderr } = run(`${comments}1 + 1\n`);
    expect(performance.now() - start).toBeLessThan(10_000);
    expect(stderr).toBe("");
    expect(stdout).toContain("2");
  }
  // The directive after many comments is still found.
  const start = performance.now();
  const { stdout, stderr } = run(`${"/**/".repeat(40)}"use strict"; replLeak = 1\n`);
  expect(performance.now() - start).toBeLessThan(10_000);
  expect(stdout + stderr).toContain("ReferenceError: replLeak is not defined");
});

test("a block that starts with a brace and has types runs as a block", () => {
  // `{ ... }` is first read as an object, which cannot hold a statement. The block is then read as it is.
  const { stdout, stderr } = run("{ const n: number = 1; console.log(n) }\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("1");
  expect(stdout).not.toContain("SyntaxError");
});

test('a "use strict" that the user wrote stays', () => {
  // Node.js runs the input in strict mode, so the undeclared name is an error and not a global.
  for (const directive of [`"use strict"`, `'use strict'`, `"use asm"; "use strict"`]) {
    const input = `${directive}; replLeak = 1\n`;
    const plain = run(input, ["--interactive"]);
    expect(plain.stdout + plain.stderr).toContain("ReferenceError: replLeak is not defined");
    const { stdout, stderr } = run(input);
    expect(stdout + stderr, directive).toContain("ReferenceError: replLeak is not defined");
  }
  // The directive is for that input only: the next one is sloppy mode again.
  const { stdout } = run(`"use strict"; var a: number = 1\nreplLeak = 2\n`);
  expect(stdout).toContain("2");
  expect(stdout).not.toContain("ReferenceError");
});

test("a typed template literal can span lines", () => {
  const { stdout, stderr } = run("const message: string = `hello\nworld`\nmessage\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("'hello\\nworld'");
  expect(stdout).not.toContain("SyntaxError");
});

test("a template literal with an open `${` can span lines", () => {
  const { stdout, stderr } = run("const n: number = 1\nconst t: string = `a${\nn + 1}b`\nt\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("'a2b'");
  expect(stdout).not.toContain("SyntaxError");
});

test("a block comment after a typed declaration can span lines", () => {
  const { stdout, stderr } = run("const a: number = 7 /* the first line\n and the last */\na\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("7");
  expect(stdout).not.toContain("SyntaxError");
});

test("an unterminated quote is still an error, as it is in Node.js", () => {
  // A quote that ends in the middle of a line is an error. A backslash at the end of the line
  // is a continuation, and is covered below.
  const { stdout } = run("const s: string = 'abc\n");
  expect(stdout).toContain("SyntaxError");
});

test("a typed string can continue after a line-ending backslash", () => {
  // Node.js reads a \\ at the end of a line as a continuation, so the next line closes the string.
  const plain = run("const s = 'hello\\\nworld'\ns\n", ["--interactive"]);
  expect(plain.stdout + plain.stderr).toContain("'helloworld'");
  expect(plain.stdout + plain.stderr).not.toContain("SyntaxError");
  const { stdout, stderr } = run("const s: string = 'hello\\\nworld'\ns\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("'helloworld'");
  expect(stdout).not.toContain("SyntaxError");
});

test("NODE_REPL_MODE=strict starts a strict REPL, as in `node`", () => {
  const plain = run("replModeLeak = 1\n", ["--interactive"], { NODE_REPL_MODE: "strict" });
  expect(plain.stdout + plain.stderr).toContain("ReferenceError: replModeLeak is not defined");
  const { stdout, stderr } = run("replModeLeak = 1\n", [repl], { NODE_REPL_MODE: "strict" });
  expect(stdout + stderr).toContain("ReferenceError: replModeLeak is not defined");
  // Without it, or with `sloppy`, the REPL stays sloppy mode.
  for (const mode of [undefined, "sloppy"]) {
    const sloppy = run("replModeLeak2 = 1\n", [repl], mode ? { NODE_REPL_MODE: mode } : {});
    expect(sloppy.stdout).toContain("1");
    expect(sloppy.stdout).not.toContain("ReferenceError");
  }
});

test("the REPL stays sloppy mode and still reports a plain syntax error", () => {
  const { stdout } = run("undeclared = 5\nconst = 1\n");
  expect(stdout).toContain("5");
  expect(stdout).toMatch(/SyntaxError/);
});

describe.skipIf(!HAS_PTY)("in a terminal", () => {
  const home = mkdtempSync(join(tmpdir(), "oxc-node-repl-"));
  afterAll(() => rmSync(home, { force: true, recursive: true }));
  const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));

  function oxnode(steps: Parameters<typeof runInPty>[1], env: Record<string, string> = {}) {
    return runInPty([process.execPath, cli], steps, {
      cwd: home,
      env: {
        ...process.env,
        NODE_OPTIONS: undefined,
        OXC_LOG: undefined,
        NO_COLOR: "1",
        // Not the history file of the person who runs the tests.
        NODE_REPL_HISTORY: "",
        HOME: home,
        // oxnode runs `node` from PATH: make it the one running the tests.
        PATH: `${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
        ...env,
      },
    });
  }

  test("`oxnode` with no args reads TypeScript", async () => {
    const run = await oxnode([
      { wait: "> ", send: "const n: number = 41\r" },
      { wait: "> ", send: "n + 1\r" },
      { wait: "42", send: ".exit\r" },
    ]);
    expect(run, run.out).toMatchObject({ code: 0, signal: null, done: 3 });
    expect(run.out).not.toContain("SyntaxError");
  });

  test("the history file keeps as many entries as `node` keeps", async () => {
    // The REPL module keeps 30 entries unless told otherwise, and `node` keeps 1000. The file is
    // shared with `node`, so keeping 30 would cut it down each time `oxnode` starts.
    const file = join(home, "history");
    const saved = Array.from({ length: 80 }, (_, i) => `saved${i}`);
    writeFileSync(file, saved.join("\n") + "\n");
    const run = await oxnode(
      [
        { wait: "> ", send: "1 + 1\r" },
        { wait: "2", send: ".exit\r" },
      ],
      {
        NODE_REPL_HISTORY: file,
      },
    );
    expect(run, run.out).toMatchObject({ code: 0, signal: null, done: 2 });
    const kept = readFileSync(file, "utf8").split("\n").filter(Boolean);
    expect(kept).toEqual(expect.arrayContaining(saved));
    expect(kept).toContain("1 + 1");
  });

  test("`.exit` ends oxnode while a timer is still active", async () => {
    // `node` exits the process when its REPL closes, so an open handle does not keep it running.
    const run = await oxnode([
      { wait: "> ", send: "const t: NodeJS.Timeout = setInterval(() => {}, 1000)\r" },
      { wait: "> ", send: ".exit\r" },
    ]);
    expect(run, run.out).toMatchObject({ code: 0, signal: null, done: 2, timedOut: false });
  });
});
