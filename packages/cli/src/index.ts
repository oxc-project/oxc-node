#!/usr/bin/env node

import { createRequire } from "node:module";
import process from "node:process";

import { Builtins, Cli, Command, Option, Usage } from "clipanion";

import pkgJson from "../package.json" with { type: "json" };
import type { WatchGlob } from "../watch.d.ts";
import { runChild, usesNodeWatch } from "./run.js";
import { runWatch } from "./watch/command.js";

const [node, app, ...stdArgs] = process.argv;
const replPreload = new URL(`./repl.js`, import.meta.url).href;

/**
 * Matches the files of a `watch:glob` report, and the folders its walk enters, as
 * `import.meta.glob` listed them: the binding's matcher has both `matches` and `mayEnter`. The
 * binding loads here, so a run without globs never loads it.
 */
function globMatcher({ include, exclude, dot, nocase }: WatchGlob) {
  const { GlobMatcher }: typeof import("@oxc-node/core") = createRequire(import.meta.url)(
    "@oxc-node/core",
  );
  return new GlobMatcher(include, exclude, dot, nocase);
}

class MainCommand extends Command {
  static paths = [[]];

  static usage: Usage = {
    description: `Run a script with oxc transformer and oxc-resolver`,
    details: `oxnode is a CLI tool that runs a script with oxc transformer and oxc-resolver.
    The esm module is resolved by oxc-resolver and transformed by oxc transformer.
    The cjs module support will be added in the future.
    `,
    examples: [
      [`Run a script`, `oxnode ./src/index.ts`],
      [`repl`, `oxnode`],
      [`Watch mode`, `oxnode watch ./src/index.ts`],
    ],
  };

  help = Option.Boolean(`-h,--help`, false, {
    description: `Show help`,
  });

  nodeHelp = Option.Boolean(`--node-help`, false, {
    description: `Show Node.js help`,
  });

  args = Option.Proxy();

  async execute() {
    if (this.help) {
      this.context.stdout.write(this.cli.usage());
      return;
    }
    if (this.nodeHelp) {
      this.args.push(`--help`);
    }
    const register = import.meta.resolve("@oxc-node/core/register");
    // With no args and a terminal Node.js starts its own REPL; preload `repl.js` so it removes
    // types from each input. Without a terminal Node.js runs stdin as a script, as before.
    const preload = this.args.length === 0 && process.stdin.isTTY ? [`--import`, replPreload] : [];
    // oxnode exits from `runChild` the way the child did.
    return new Promise<never>(() => {
      runChild(
        process.execPath,
        [`--enable-source-maps`, `--import`, register, ...preload, ...this.args],
        {
          nodeWatch: usesNodeWatch(this.args),
        },
      );
    });
  }
}

class WatchCommand extends Command {
  static paths = [[`watch`]];

  static usage: Usage = {
    description: `Run a script and run it again when a file it uses changes`,
    details: `Run \`oxnode watch --help\` for the options.`,
    examples: [[`Watch mode`, `oxnode watch ./src/index.ts`]],
  };

  // Everything, `--help` included, goes to the watch parser.
  args = Option.Proxy();

  async execute() {
    return runWatch(this.args, { globMatcher });
  }
}

const cli = new Cli({
  binaryLabel: `oxnode`,
  binaryName: `${node} ${app}`,
  binaryVersion: pkgJson.version,
});

cli.register(MainCommand);
cli.register(WatchCommand);
cli.register(Builtins.HelpCommand);
cli.register(Builtins.VersionCommand);
void cli.runExit(stdArgs);
