import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { HAS_PTY, runInPty } from "./helpers/pty.js";

/**
 * `oxnode` with no args and a terminal preloads `dist/repl.js` with `--import` into Node.js' own
 * REPL so TypeScript types are removed from each input (issue #931). These tests run Node.js with
 * `--import dist/repl.js --interactive` so piped stdin runs the same REPL.
 */
// File URLs: on Windows `--import` reads an absolute path such as `D:\\...` as a URL scheme.
const register = pathToFileURL(
  fileURLToPath(new URL("../../core/register.mjs", import.meta.url)),
).href;
const repl = pathToFileURL(fileURLToPath(new URL("../../cli/dist/repl.js", import.meta.url))).href;
const replArgs = ["--import", repl, "--interactive"];

function run(
  input: string,
  args: string[] = replArgs,
  env: Record<string, string> = {},
  cwd?: string,
): { stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", register, ...args], {
    input,
    cwd,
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

test("a regex literal with a quote before an open template can span lines", () => {
  for (const prefix of [
    "const r: RegExp = /'/;",
    'const r: RegExp = /"/;',
    "const r: RegExp = /[/']/;",
    "const d: number = 10 / 2;",
  ]) {
    const { stdout, stderr } = run(
      [`${prefix} const s: string = \`hello`, "world`", "s", ""].join("\n"),
    );
    expect(stderr, prefix).toBe("");
    expect(stdout, prefix).toContain("'hello\\nworld'");
    expect(stdout, prefix).not.toContain("SyntaxError");
  }
});

test('import type works with "module": "esnext" tsconfig', () => {
  const dir = mkdtempSync(join(tmpdir(), "oxc-node-repl-esnext-"));
  try {
    writeFileSync(
      join(dir, "tsconfig.json"),
      JSON.stringify({ compilerOptions: { module: "esnext" } }),
    );
    const { stdout, stderr } = run(
      [
        "import type { Foo } from './foo'",
        "import { type Baz } from './baz'",
        "export type Qux = number",
        "import type { Bar } from './bar'; const x: number = 41",
        "x + 1",
        "",
      ].join("\n"),
      replArgs,
      {},
      dir,
    );
    expect(stderr).toBe("");
    expect(stdout).toContain("42");
    expect(stdout).not.toContain("SyntaxError");

    // An explicit `export {}` written by the user still reports a SyntaxError, as in Node.js.
    const explicit = run("export {}\n", replArgs, {}, dir);
    expect(explicit.stdout + explicit.stderr).toContain("SyntaxError");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("process.on('uncaughtException', ...) works as in Node's own REPL", () => {
  const { stdout, stderr } = run("process.on('uncaughtException', () => {})\n1 + 1\n");
  expect(stderr).toBe("");
  expect(stdout).toContain("2");
  expect(stdout).not.toContain("ERR_INVALID_REPL_INPUT");
});

test("NODE_NO_READLINE=1 is honored", () => {
  const { stdout, stderr } = run("const n: number = 41\nn + 1\n", replArgs, {
    NODE_NO_READLINE: "1",
  });
  expect(stderr).toBe("");
  expect(stdout).toContain("42");
  expect(stdout).not.toContain("SyntaxError");
});

test("repl.start is restored after the first call", () => {
  const { stdout, stderr } = run(
    [
      "const { PassThrough } = require('node:stream')",
      "const input = new PassThrough()",
      "const output = new PassThrough()",
      "let out = ''",
      "output.on('data', (c) => { out += c })",
      "const inner = require('node:repl').start({ input, output, terminal: false })",
      "input.end('const typed: number = 1\\n')",
      "inner.close()",
      "out",
      "",
    ].join("\n"),
  );
  expect(stderr).toBe("");
  expect(stdout).toContain("SyntaxError");
});

test("NODE_REPL_MODE=strict starts a strict REPL, as in `node`", () => {
  const plain = run("replModeLeak = 1\n", ["--interactive"], { NODE_REPL_MODE: "strict" });
  expect(plain.stdout + plain.stderr).toContain("ReferenceError: replModeLeak is not defined");
  const { stdout, stderr } = run("replModeLeak = 1\n", replArgs, { NODE_REPL_MODE: "strict" });
  expect(stdout + stderr).toContain("ReferenceError: replModeLeak is not defined");
  // Without it, or with `sloppy`, the REPL stays sloppy mode.
  for (const mode of [undefined, "sloppy"]) {
    const sloppy = run("replModeLeak2 = 1\n", replArgs, mode ? { NODE_REPL_MODE: mode } : {});
    expect(sloppy.stdout).toContain("1");
    expect(sloppy.stdout).not.toContain("ReferenceError");
  }
});

test("the REPL stays sloppy mode and still reports a plain syntax error", () => {
  const { stdout } = run("undeclared = 5\nconst = 1\n");
  expect(stdout).toContain("5");
  expect(stdout).toMatch(/SyntaxError/);
});

test("a hashbang does not turn on strict mode, but a directive after it stays", () => {
  // `.load` reads a whole script as one input. Oxc keeps the hashbang and writes its own
  // `"use strict"` after it, so the hashbang must be skipped both when looking for the directive
  // and when removing the generated one.
  const dir = mkdtempSync(join(tmpdir(), "oxc-node-repl-hashbang-"));
  try {
    const sloppy = join(dir, "sloppy.js");
    writeFileSync(sloppy, "#!/usr/bin/env node\nreplLeak = 1\n");
    const plain = run(`.load ${sloppy}\n`, ["--interactive"]);
    expect(plain.stdout + plain.stderr).toContain("1");
    expect(plain.stdout + plain.stderr).not.toContain("ReferenceError");
    const loaded = run(`.load ${sloppy}\n`);
    expect(loaded.stdout + loaded.stderr).toContain("1");
    expect(loaded.stdout + loaded.stderr).not.toContain("ReferenceError");

    const strict = join(dir, "strict.js");
    writeFileSync(strict, '#!/usr/bin/env node\n"use strict"\nreplLeak = 1\n');
    const kept = run(`.load ${strict}\n`);
    expect(kept.stdout + kept.stderr).toContain("ReferenceError: replLeak is not defined");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test('a "use strict" divided by the next line is not a directive', () => {
  // `"use strict"\n/ 2` is a division, so the string is not a directive and the input is sloppy.
  const dir = mkdtempSync(join(tmpdir(), "oxc-node-repl-division-"));
  try {
    const file = join(dir, "division.js");
    writeFileSync(file, '"use strict"\n/ 2; replLeak = 1\n');
    const plain = run(`.load ${file}\n`, ["--interactive"]);
    expect(plain.stdout + plain.stderr).toContain("1");
    expect(plain.stdout + plain.stderr).not.toContain("ReferenceError");
    const loaded = run(`.load ${file}\n`);
    expect(loaded.stdout + loaded.stderr).toContain("1");
    expect(loaded.stdout + loaded.stderr).not.toContain("ReferenceError");
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test('a "use strict" followed by ++ or -- on the next line stays a directive', () => {
  // `++` and `--` cannot continue the line before, so a semicolon is inserted and the string is
  // a directive: the undeclared assignment is an error, as in Node.js.
  const dir = mkdtempSync(join(tmpdir(), "oxc-node-repl-update-"));
  try {
    for (const update of ["++", "--"]) {
      const file = join(dir, "update.js");
      writeFileSync(file, `"use strict"\n${update}globalThis.counter; replLeak = 1\n`);
      const plain = run(`.load ${file}\n`, ["--interactive"]);
      expect(plain.stdout + plain.stderr, update).toContain(
        "ReferenceError: replLeak is not defined",
      );
      const loaded = run(`.load ${file}\n`);
      expect(loaded.stdout + loaded.stderr, update).toContain(
        "ReferenceError: replLeak is not defined",
      );
    }
  } finally {
    rmSync(dir, { force: true, recursive: true });
  }
});

test("a typed declaration that stops after an operator can span lines", () => {
  // Oxc reports a plain `Unexpected token` at the end of `const n: number = 1 +`. The next line
  // continues it, as it does for the untyped `const n = 1 +`.
  const { stdout, stderr } = run(["const n: number = 1 +", "2", "n", ""].join("\n"));
  expect(stdout + stderr).not.toContain("Missing initializer");
  expect(stderr).toBe("");
  expect(stdout).toContain("3");
});

test("an invalid token at the end of a typed declaration is still an error", () => {
  // `@` gets the same `Unexpected token` at the end of the input, but Node.js rejects it at once,
  // so it must not ask for another line.
  const plain = run("const x = @\n1 + 1\n", ["--interactive"]);
  expect(plain.stdout + plain.stderr).toContain("SyntaxError: Invalid or unexpected token");
  expect(plain.stdout).toContain("2");
  const { stdout, stderr } = run("const x: number = @\n1 + 1\n");
  expect(stdout + stderr).toContain("SyntaxError");
  expect(stdout).toContain("2");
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
