import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

import { HAS_PTY, runInPty } from "./helpers/pty.js";

/**
 * `oxnode` with no args and a terminal runs `dist/repl.js`, Node.js' own REPL with the types
 * removed from each input (issue #931). These tests run that file with piped input, which
 * is a REPL as well: Node.js treats piped stdin as a script only when no REPL is asked for.
 */
const register = fileURLToPath(new URL("../../core/register.mjs", import.meta.url));
const repl = fileURLToPath(new URL("../../cli/dist/repl.js", import.meta.url));

function run(input: string, args: string[] = [repl]): { stdout: string; stderr: string } {
  const result = spawnSync(process.execPath, ["--import", register, ...args], {
    input,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined, OXC_LOG: undefined, NODE_DISABLE_COLORS: "1" },
  });
  expect(result.error, result.error?.message).toBeFalsy();
  return { stdout: result.stdout, stderr: result.stderr };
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

test("the REPL stays sloppy mode and still reports a plain syntax error", () => {
  const { stdout } = run("undeclared = 5\nconst = 1\n");
  expect(stdout).toContain("5");
  expect(stdout).toMatch(/SyntaxError/);
});

describe.skipIf(!HAS_PTY)("in a terminal", () => {
  const home = mkdtempSync(join(tmpdir(), "oxc-node-repl-"));
  afterAll(() => rmSync(home, { force: true, recursive: true }));

  test("`oxnode` with no args reads TypeScript", async () => {
    const cli = fileURLToPath(new URL("../../cli/dist/index.js", import.meta.url));
    const run = await runInPty(
      [process.execPath, cli],
      [
        { wait: "> ", send: "const n: number = 41\r" },
        { wait: "> ", send: "n + 1\r" },
        { wait: "42", send: ".exit\r" },
      ],
      {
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
        },
      },
    );
    expect(run, run.out).toMatchObject({ code: 0, signal: null, done: 3 });
    expect(run.out).not.toContain("SyntaxError");
  });
});
