import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  type FSWatcher,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { GlobMatcher } from "@oxc-node/core";
import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";

import { DirWatcher, type DirWatcherOptions, type GlobWatch } from "../../cli/src/watch/dirs.js";
import { globWatch, makeMatcher } from "../../cli/src/watch/glob.js";
import {
  descendants,
  parseProcStat,
  parsePs,
  signalAll,
  stillRunning,
  subtree,
} from "../../cli/src/watch/kill-tree.js";
import { DEFAULT_NAMES, help, namesFor, usage } from "../../cli/src/watch/help.js";
import { createLog } from "../../cli/src/watch/log.js";
import { fromOxcNode, parseWatchGlobs, parseWatchMessage } from "../../cli/src/watch/messages.js";
import type { WatchGlob } from "../../cli/watch.d.ts";

const abs = (p: string) => resolve(p);

describe("parseWatchMessage", () => {
  test("not a watch message", () => {
    expect(parseWatchMessage(null)).toBe(null);
    expect(parseWatchMessage("watch:import")).toBe(null);
    expect(parseWatchMessage({ type: "ready" })).toBe(null);
    expect(parseWatchMessage(42)).toBe(null);
  });

  test("what oxc-node reports carries its own key", () => {
    expect(fromOxcNode({ "watch:import": ["file:///x.json"], "oxc-node": true })).toBe(true);
    expect(fromOxcNode({ "watch:import": ["file:///x.json"] })).toBe(false);
    expect(fromOxcNode({ "watch:import": ["file:///x.json"], "oxc-node": "yes" })).toBe(false);
    expect(fromOxcNode(null)).toBe(false);
  });

  test("watch:import file URLs", () => {
    const file = abs("/proj/src/a b#c.ts");
    expect(parseWatchMessage({ "watch:import": [pathToFileURL(file).href] })).toEqual([file]);
  });

  test("watch:require paths, nulls for builtins, and file URLs from an async load hook", () => {
    const a = abs("/proj/a.cts");
    const b = abs("/proj/b.cts");
    expect(parseWatchMessage({ "watch:require": [a, null, pathToFileURL(b).href] })).toEqual([
      a,
      b,
    ]);
  });

  test("one bad entry does not drop the rest", () => {
    const a = abs("/proj/a.ts");
    expect(
      parseWatchMessage({
        "watch:import": [
          "file://host-only-on-windows/x",
          "node:fs",
          "data:text/javascript,1",
          "",
          5,
          "rel/x.ts",
          a,
        ],
      }),
    ).toEqual(process.platform === "win32" ? [expect.any(String), a] : [a]);
  });

  test("a value that is not an array", () => {
    expect(parseWatchMessage({ "watch:import": "file:///x.ts" })).toEqual([]);
    expect(parseWatchMessage({ "watch:require": { 0: "/x" } })).toEqual([]);
  });

  test("both keys in one message", () => {
    const a = abs("/proj/a.cts");
    const b = abs("/proj/b.ts");
    expect(
      parseWatchMessage({ "watch:require": [a], "watch:import": [pathToFileURL(b).href] }),
    ).toEqual([a, b]);
  });
});

const temps: string[] = [];
afterAll(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), "oxc-node-dirwatcher-")));
  temps.push(d);
  return d;
};

describe("parseWatchGlobs", () => {
  const base = abs("/proj/src/routes");
  const glob = { roots: [{ base, depth: 1 }], include: ["/proj/src/routes/*.ts"] };

  test("not a glob message", () => {
    expect(parseWatchGlobs(null)).toBe(null);
    expect(parseWatchGlobs({ "watch:import": ["file:///x.ts"] })).toBe(null);
    expect(parseWatchGlobs({ "watch:glob": "x" })).toEqual([]);
    // Not a watch:import message either: the watcher keeps it to itself.
    expect(parseWatchMessage({ "watch:glob": [glob] })).toBe(null);
  });

  test("roots and files as file URLs or absolute paths, and every field", () => {
    const file = abs("/proj/src/routes/a b.ts");
    expect(
      parseWatchGlobs({
        "watch:glob": [
          {
            roots: [{ base: pathToFileURL(base).href }, { base, depth: 2 }],
            include: ["/proj/src/routes/**/*.ts"],
            exclude: ["/proj/src/routes/*.test.ts"],
            dot: true,
            nocase: false,
            files: [pathToFileURL(file).href, "rel.ts", base],
          },
        ],
      }),
    ).toEqual([
      {
        roots: [{ base }, { base, depth: 2 }],
        include: ["/proj/src/routes/**/*.ts"],
        exclude: ["/proj/src/routes/*.test.ts"],
        dot: true,
        nocase: false,
        files: [file, base],
      },
    ]);
  });

  test("a bad entry is dropped alone", () => {
    const bad = [
      null,
      { ...glob, roots: [] },
      { ...glob, roots: [{ base: "rel" }] },
      { ...glob, roots: [{ base, depth: 0 }] },
      { ...glob, roots: [{ base, depth: 1.5 }] },
      { ...glob, include: [] },
      { ...glob, include: "/proj/*.ts" },
      { ...glob, exclude: [1] },
      { ...glob, files: "x" },
      { ...glob, dot: "yes" },
      { ...glob, nocase: 1 },
    ];
    expect(parseWatchGlobs({ "watch:glob": [...bad, glob] })).toEqual([glob]);
  });

  test("a report in a file: read once and removed, but no file of another name", () => {
    const root = temp();
    const ours = join(root, "oxnode-globs-0a-1b.json");
    writeFileSync(ours, JSON.stringify([null, glob]));
    expect(parseWatchGlobs({ "watch:glob": ours })).toEqual([glob]);
    expect(existsSync(ours)).toBe(false);
    expect(parseWatchGlobs({ "watch:glob": ours })).toEqual([]);
    writeFileSync(ours, "[");
    expect(parseWatchGlobs({ "watch:glob": ours })).toEqual([]);
    expect(existsSync(ours)).toBe(false);
    const other = join(root, "routes.json");
    writeFileSync(other, JSON.stringify([glob]));
    expect(parseWatchGlobs({ "watch:glob": other })).toEqual([]);
    expect(existsSync(other)).toBe(true);
  });
});

describe("kill tree parsers", () => {
  test("/proc/<pid>/stat, with spaces and ) in the name", () => {
    expect(parseProcStat("1234 (node) S 1000 1234 1234 0 -1 4194560 2000 0 0 0")).toEqual({
      pid: 1234,
      ppid: 1000,
    });
    expect(parseProcStat("77 (my (weird) app) R 76 77 77 34816 77 4194304")).toEqual({
      pid: 77,
      ppid: 76,
    });
    expect(parseProcStat("garbage")).toBe(null);
  });

  test("ps -A -o pid=,ppid=", () => {
    const text = "    1     0\n  412     1\n 9001   412\n\n 9002  9001\nbad line\n";
    expect(parsePs(text)).toEqual([
      { pid: 1, ppid: 0 },
      { pid: 412, ppid: 1 },
      { pid: 9001, ppid: 412 },
      { pid: 9002, ppid: 9001 },
    ]);
  });

  test("descendants, parents first", () => {
    const table = [
      { pid: 1, ppid: 0 },
      { pid: 10, ppid: 1 },
      { pid: 11, ppid: 10 },
      { pid: 12, ppid: 10 },
      { pid: 13, ppid: 11 },
      { pid: 20, ppid: 1 },
    ];
    expect(descendants(table, 10)).toEqual([11, 12, 13]);
    expect(descendants(table, 13)).toEqual([]);
    expect(descendants(table, 99)).toEqual([]);
    // A loop in a bad snapshot ends.
    expect(descendants([...table, { pid: 10, ppid: 13 }], 10)).toEqual([11, 12, 13]);
    expect(subtree(table, 10).map((r) => r.pid)).toEqual([11, 12, 13]);
  });

  test("/proc/<pid>/stat: the state and the start time", () => {
    const line =
      "1234 (node) S 1000 1234 1234 0 -1 4194560 2000 0 0 0 10 5 0 0 20 0 11 0 987654 1 2";
    expect(parseProcStat(line)).toEqual({ pid: 1234, ppid: 1000, start: "987654" });
    const zombie = "9 (x) Z 1 9 9 0 -1 0 0 0 0 0 0 0 0 0 20 0 1 0 555 0 0";
    expect(parseProcStat(zombie)).toEqual({ pid: 9, ppid: 1, zombie: true, start: "555" });
    expect(parseProcStat(zombie.replace(" Z ", " X "))?.zombie).toBe(true);
    // The state comes after the last `)`.
    expect(parseProcStat("5 (a) Z (b) S 4 5 5")?.zombie).toBe(undefined);
  });

  test("ps -A -o pid=,ppid=,stat=,lstart=", () => {
    const text =
      "  350     1 Ss   Thu Oct  1 11:22:51 2026    \n28750 28748 ZN   Thu Oct 22 11:30:59 2026\nbad\n";
    expect(parsePs(text)).toEqual([
      { pid: 350, ppid: 1, start: "Thu Oct  1 11:22:51 2026" },
      { pid: 28750, ppid: 28748, zombie: true, start: "Thu Oct 22 11:30:59 2026" },
    ]);
  });

  test("stillRunning drops what is gone and adds what the rest started since", () => {
    const table = [
      { pid: 1, ppid: 0 },
      { pid: 11, ppid: 1, start: "a" },
      { pid: 12, ppid: 1, start: "x" },
      { pid: 13, ppid: 1, start: "c", zombie: true },
      { pid: 14, ppid: 11, start: "d" },
      { pid: 15, ppid: 1, start: "e" },
      { pid: 16, ppid: 14, start: "f" },
    ];
    const rows = [
      { pid: 11, ppid: 10, start: "a" },
      // Another process now has this PID.
      { pid: 12, ppid: 10, start: "b" },
      { pid: 13, ppid: 10, start: "c" },
      { pid: 14, ppid: 11, start: "d" },
    ];
    // 15 is not below any of them: it is not ours.
    expect(stillRunning(rows, table).map((r) => r.pid)).toEqual([11, 14, 16]);
    expect(stillRunning(rows, [])).toEqual([]);
  });

  test("signalAll keeps only the processes it reached", () => {
    const gone = spawnSync(process.execPath, ["-e", ""]).pid!;
    const rows = [
      { pid: process.pid, ppid: 0 },
      { pid: gone, ppid: 0 },
    ];
    expect(signalAll(rows, 0).map((r) => r.pid)).toEqual([process.pid]);
  });
});

describe("DirWatcher", () => {
  // The pause after a look is 50 times as long as the look took. On a busy machine one look can take
  // 400 ms, and the next would come after 20 s: later than `until` waits. So no look takes time here.
  beforeAll(() => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    return () => now.mockRestore();
  });

  // As long as the e2e helper waits: FSEvents can take seconds on a slow CI machine.
  const until = async (cond: () => boolean, what: string, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!cond()) {
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  const start = (extra: Partial<DirWatcherOptions> = {}) => {
    const changes: string[] = [];
    const debug: string[] = [];
    const stills = new Map<string, (() => boolean) | undefined>();
    // Whether the last change to a file still holds; `undefined` for one that holds for good.
    const still = (p: string) => stills.get(p)?.();
    const w = new DirWatcher({
      poll: false,
      platform: process.platform,
      matcher: { classify: () => "watch", pruneDir: () => false },
      onChange: (p, holds) => {
        changes.push(p);
        stills.set(p, holds);
      },
      debug: (l) => debug.push(l),
      warn: () => {},
      // With a fake watch, what a test sees comes from the events it sends.
      lookEvery: extra.watch ? 0 : undefined,
      ...extra,
    });
    return { w, changes, debug, still };
  };

  /** Stands in for `fs.watch`: events come only from the test, as from inotify. */
  const fakeWatch = () => {
    const opened: { dir: string; emit: (name: string | null) => void; closed: boolean }[] = [];
    // `onOpen` runs before the watch exists: what it does, no event reports.
    let onOpen: ((dir: string) => void) | undefined;
    const watch = ((dir: string, listener: (type: string, name: string | null) => void) => {
      onOpen?.(dir);
      const h = Object.assign(new EventEmitter(), {
        close: () => {
          entry.closed = true;
        },
      });
      const entry = {
        dir,
        emit: (name: string | null) => listener("rename", name),
        closed: false,
      };
      opened.push(entry);
      return h as unknown as FSWatcher;
    }) as unknown as DirWatcherOptions["watch"];
    const open = (dir: string) => opened.filter((h) => h.dir === dir && !h.closed);
    const setOnOpen = (f: typeof onOpen) => {
      onOpen = f;
    };
    return { watch, opened, open, setOnOpen };
  };

  test("removing a folder is a change for the files in it", async () => {
    const root = temp();
    const files = [0, 1, 2].map((i) => join(root, `cfg${i}`, "a.ts"));
    for (const f of files) {
      mkdirSync(join(f, ".."));
      writeFileSync(f, "1");
    }
    const { w, changes, debug } = start();
    try {
      for (const f of files) w.add(f);
      await until(() => files.every((f) => debug.includes(`ready ${join(f, "..")}`)), "ready");
      // Let FSEvents settle: then macOS reports the removal only for the folder itself.
      await new Promise((r) => setTimeout(r, 500));
      for (const f of files) {
        rmSync(join(f, ".."), { recursive: true });
        await until(() => changes.includes(f), `a change for ${f}`);
      }
    } finally {
      w.close();
    }
  });

  test("Linux: a folder replaced in place gets a new watch", async () => {
    const root = temp();
    const gen = join(root, "gen");
    const file = join(gen, "x.ts");
    mkdirSync(gen);
    writeFileSync(file, "1");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.add(file);
      await until(() => fake.open(gen).length === 1, "the first watch");
      const [first] = fake.open(gen);
      rmSync(gen, { recursive: true });
      mkdirSync(gen);
      writeFileSync(file, "22");
      // inotify watches the inode: the old watch only sees its own deletion, named after it.
      first.emit("gen");
      await until(() => changes.includes(file), "a change");
      await until(() => fake.open(gen).length === 1, "a new watch");
      expect(first.closed).toBe(true);
      expect(fake.open(gen)[0]).not.toBe(first);
      // The new watch is live.
      writeFileSync(file, "333");
      fake.open(gen)[0].emit("x.ts");
      expect(changes.filter((c) => c === file)).toHaveLength(2);
    } finally {
      w.close();
    }
  });

  test.each(["linux", "win32"] as const)(
    "%s: a folder replaced while a process is in it gets a new watch",
    async (platform) => {
      const root = temp();
      const gen = join(root, "gen");
      const file = join(gen, "x.ts");
      mkdirSync(gen);
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform, watch: fake.watch });
      const open = () => fake.opened.filter((h) => !h.closed);
      try {
        w.add(file);
        await until(() => open().length === 1, "the first watch");
        const [first] = open();
        rmSync(gen, { recursive: true });
        mkdirSync(gen);
        writeFileSync(file, "22");
        // Only the file's removal: inotify holds back the event for the folder itself while a
        // shell is `cd`'d into it, and on ext4 the new folder may get the old inode number.
        first.emit("x.ts");
        await until(() => changes.includes(file), "a change");
        await until(() => open().length === 1 && open()[0] !== first, "a new watch");
        expect(first.closed).toBe(true);
        writeFileSync(file, "333");
        open()[0].emit("x.ts");
        expect(changes.filter((c) => c === file)).toHaveLength(2);
      } finally {
        w.close();
      }
    },
  );

  test("macOS: a change lost while FSEvents restarts is found by a later look", async () => {
    const root = temp();
    const [a, b] = ["cfg0", "cfg1"].map((d) => join(root, d, "a.ts"));
    for (const f of [a, b]) {
      mkdirSync(join(f, ".."));
      writeFileSync(f, "1");
    }
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "darwin", watch: fake.watch });
    try {
      w.add(a);
      w.add(b);
      await until(() => fake.open(join(b, "..")).length === 1, "the first watches");
      rmSync(join(a, ".."), { recursive: true });
      fake.open(join(a, ".."))[0].emit("cfg0");
      // The watch moves to the parent, which restarts libuv's one FSEvents stream.
      await until(() => fake.open(root).length === 1, "the parent's watch");
      // Removed meanwhile: the old stream is gone and the new one starts after it.
      rmSync(join(b, ".."), { recursive: true });
      await until(() => changes.includes(b), "a change for the second folder");
    } finally {
      w.close();
    }
  });

  test("macOS: changes that no event reports are found by a later look", async () => {
    const root = temp();
    const [file, src] = [join(root, "main.ts"), join(root, "src")];
    writeFileSync(file, "1");
    mkdirSync(src);
    const fake = fakeWatch();
    // The default interval, which `start` turns off for a fake watch.
    const { w, changes } = start({
      platform: "darwin",
      watch: fake.watch,
      lookEvery: undefined,
    });
    try {
      w.add(file);
      w.addRoot(src, Infinity);
      await until(() => fake.open(root).length + fake.open(src).length === 2, "the watches");
      // Past the look that follows each open. From here on macOS drops every event, as it may when
      // it is busy: libuv ignores its notice that it did.
      await new Promise((r) => setTimeout(r, 400));
      const added = join(src, "new", "a.ts");
      writeFileSync(file, "22");
      mkdirSync(join(added, ".."));
      writeFileSync(added, "1");
      await until(() => changes.length === 2, "both changes");
      expect(changes).toEqual([file, added]);
      // And the next ones, also in the folder made since.
      rmSync(added);
      await until(() => changes.length === 3, "the removal");
      expect(changes[2]).toBe(added);
    } finally {
      w.close();
    }
  });

  test("macOS: looks that find no change open no watch and report nothing", async () => {
    const root = temp();
    const [file, src] = [join(root, "main.ts"), join(root, "src")];
    writeFileSync(file, "1");
    mkdirSync(src);
    writeFileSync(join(src, "a.ts"), "1");
    const fake = fakeWatch();
    const { w, changes, debug } = start({ platform: "darwin", watch: fake.watch, lookEvery: 10 });
    const look = vi.spyOn(w, "look");
    try {
      w.add(file);
      w.add(join(root, "missing", "b.ts"));
      w.addRoot(src, Infinity);
      // On Windows more than these two: a folder with an 8.3 name is watched under its long one too.
      await until(() => fake.open(root).length + fake.open(src).length === 2, "the watches");
      const [opened, before] = [fake.opened.length, debug.length];
      await until(() => look.mock.calls.length >= 10, "ten looks");
      expect(changes).toEqual([]);
      expect(fake.opened).toHaveLength(opened);
      expect(fake.opened.filter((h) => h.closed)).toEqual([]);
      expect(debug.slice(before)).toEqual([]);
      w.close();
      const looks = look.mock.calls.length;
      await new Promise((r) => setTimeout(r, 100));
      expect(look.mock.calls).toHaveLength(looks);
    } finally {
      w.close();
    }
  });

  /** On macOS, with a look every 10 ms: `looks` waits for two that start after it. */
  const looking = () => {
    const fake = fakeWatch();
    const s = start({ platform: "darwin", watch: fake.watch, lookEvery: 10 });
    const look = vi.spyOn(s.w, "look");
    const looks = async () => {
      const n = look.mock.calls.length + 2;
      await until(() => look.mock.calls.length >= n, "two looks");
    };
    return { ...s, fake, looks };
  };

  // A hard link moves the ctime of the file it leads to, and nothing else of it.
  test("macOS: a look does not take a new hard link to a file for an edit", async () => {
    const root = temp();
    const file = join(root, "lib.ts");
    writeFileSync(file, "1");
    const { w, changes, looks } = looking();
    try {
      w.add(file);
      await looks();
      linkSync(file, join(root, "linked.ts"));
      await looks();
      unlinkSync(join(root, "linked.ts"));
      await looks();
      expect(changes).toEqual([]);
      writeFileSync(file, "22");
      await until(() => changes.length > 0, "the edit");
      await looks();
      expect(changes).toEqual([file]);
    } finally {
      w.close();
    }
  });

  test("macOS: an edit that keeps the size and mtime counts when its event comes after a look", async () => {
    const root = temp();
    const file = join(root, "lib.ts");
    writeFileSync(file, "1");
    utimesSync(file, 1_700_000_000.5, 1_700_000_000.5);
    const { w, changes, fake, looks } = looking();
    try {
      w.add(file);
      await looks();
      writeFileSync(file, "2");
      utimesSync(file, 1_700_000_000.5, 1_700_000_000.5);
      await looks();
      expect(changes).toEqual([]);
      fake.open(root)[0].emit("lib.ts");
      expect(changes).toEqual([file]);
    } finally {
      w.close();
    }
  });

  test("a folder that could not be watched is tried again in the next run", async () => {
    const root = temp();
    const file = join(root, "a.ts");
    writeFileSync(file, "1");
    const fake = fakeWatch();
    let tries = 0;
    let free = false;
    fake.setOnOpen(() => {
      tries++;
      if (!free) throw Object.assign(new Error("too many watches"), { code: "EMFILE" });
    });
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      // The entry point: it stays when a run is dropped.
      w.add(file);
      await until(() => tries === 1, "the first try");
      free = true;
      // Once per run: the same error would come for every file of the folder.
      w.add(join(root, "b.ts"), true);
      await new Promise((r) => setTimeout(r, 50));
      expect(tries).toBe(1);
      w.dropRun();
      await until(() => fake.open(root).length === 1, "a watch in the next run");
      writeFileSync(file, "12");
      fake.open(root)[0].emit("a.ts");
      expect(changes).toEqual([file]);
    } finally {
      w.close();
    }
  });

  test("a run that links a file it loads before it reports the file is not started again", async () => {
    const root = temp();
    const file = join(root, "lib.ts");
    writeFileSync(file, "1");
    const { w, changes, looks } = looking();
    try {
      w.add(file, true);
      await looks();
      w.dropRun();
      linkSync(file, join(root, "linked.ts"));
      w.add(file, true);
      await looks();
      expect(changes).toEqual([]);
    } finally {
      w.close();
    }
  });

  test("a hard link made before a restart is no change when its event comes after it", async () => {
    const root = temp();
    const file = join(root, "lib.ts");
    writeFileSync(file, "1");
    const { w, changes, fake, looks } = looking();
    try {
      // The entry point: it stays when a run is dropped.
      w.add(file);
      await looks();
      linkSync(file, join(root, "linked.ts"));
      w.dropRun();
      fake.open(root)[0].emit("lib.ts");
      expect(changes).toEqual([]);
    } finally {
      w.close();
    }
  });

  // `--env-file=/dev/null`: a write by any process moves the mtime of a device on macOS. A pipe
  // stands in for it here, as its mtime can be set.
  test.runIf(process.platform !== "win32")(
    "macOS: a look does not take a new mtime of a device or a pipe for an edit",
    async () => {
      const root = temp();
      const pipe = join(root, "pipe");
      expect(spawnSync("mkfifo", [pipe]).status).toBe(0);
      const { w, changes, looks } = looking();
      try {
        w.add(pipe);
        await looks();
        utimesSync(pipe, 1_700_000_000.5, 1_700_000_000.5);
        await looks();
        expect(changes).toEqual([]);
        // Gone, and back as a file.
        rmSync(pipe);
        await until(() => changes.length === 1, "the removal");
        writeFileSync(pipe, "1");
        await until(() => changes.length === 2, "the file");
        writeFileSync(pipe, "22");
        await until(() => changes.length === 3, "the edit");
        await looks();
        expect(changes).toEqual([pipe, pipe, pipe]);
      } finally {
        w.close();
      }
    },
  );

  /** An edit that keeps the size and the mtime, so only the ctime moves. */
  const keepEdit = async (file: string, body: string) => {
    // Some file systems have a ctime that moves only every few ms.
    await new Promise((r) => setTimeout(r, 15));
    writeFileSync(file, body);
    utimesSync(file, 1_700_000_000.5, 1_700_000_000.5);
  };

  // The stat through the new link is the file's own, but for the ctime.
  test.skipIf(process.platform === "win32")(
    "a file moved away before its watch opens, with a link to it left in its place, is a change",
    async () => {
      const root = temp();
      const [file, dir] = [join(root, "x.ts"), join(root, "d")];
      const target = join(dir, "y.ts");
      mkdirSync(dir);
      writeFileSync(file, "1");
      await new Promise((r) => setTimeout(r, 15));
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(file);
        renameSync(file, target);
        symlinkSync(target, file);
        await until(() => fake.open(dir).length === 1, "the target's watch");
        expect(changes).toEqual([file]);
        writeFileSync(target, "22");
        fake.open(dir)[0].emit("y.ts");
        expect(changes).toEqual([file, file]);
      } finally {
        w.close();
      }
    },
  );

  // Polling has no event that could still name the file.
  test("--poll: an edit that keeps the size and mtime counts before the first poll", async () => {
    const root = temp();
    const [main, dep] = [join(root, "main.ts"), join(root, "dep.ts")];
    await keepEdit(main, "1");
    await keepEdit(dep, "1");
    const { w, changes } = start({ poll: 5_000 });
    try {
      w.add(main);
      await keepEdit(main, "2");
      w.look();
      expect(changes).toEqual([main]);
      w.add(dep, true);
      w.dropRun();
      await keepEdit(dep, "2");
      w.add(dep, true);
      await new Promise((r) => setTimeout(r, 0));
      expect(changes).toEqual([main, dep]);
      // Taken in: no change again.
      w.look();
      expect(changes).toEqual([main, dep]);
    } finally {
      w.close();
    }
  });

  test("two roots on one folder: the deeper walk wins", async () => {
    const root = temp();
    const src = join(root, "src");
    mkdirSync(join(src, "deep"), { recursive: true });
    writeFileSync(join(src, "a.ts"), "1");
    writeFileSync(join(src, "deep", "b.json"), "1");
    const { w, debug } = start({ watch: fakeWatch().watch });
    try {
      // `--include 'src/*.ts' --include 'src/**/*.json'`
      w.addRoot(src, 1);
      w.addRoot(src, Infinity);
      await until(() => debug.includes(`watch ${join(src, "deep", "b.json")}`), "the nested file");
      expect(debug).toContain(`watch ${join(src, "a.ts")}`);
    } finally {
      w.close();
    }
  });

  test("Linux: a walked --include folder replaced in place is walked again", async () => {
    const root = temp();
    const conf = join(root, "conf");
    mkdirSync(conf);
    writeFileSync(join(conf, "a.json"), "1");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.addRoot(conf, Infinity);
      await until(() => fake.open(conf).length === 1, "the first watch");
      const [first] = fake.open(conf);
      rmSync(conf, { recursive: true });
      mkdirSync(conf);
      writeFileSync(join(conf, "b.json"), "1");
      first.emit("conf");
      await until(() => changes.includes(join(conf, "b.json")), "the new file");
      expect(changes).toContain(join(conf, "a.json"));
    } finally {
      w.close();
    }
  });

  test("an event with no file name looks for new files in a walked folder", async () => {
    const root = temp();
    const conf = join(root, "conf");
    mkdirSync(conf);
    writeFileSync(join(conf, "a.json"), "1");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.addRoot(conf, Infinity);
      await until(() => fake.open(conf).length === 1, "the watch");
      writeFileSync(join(conf, "b.json"), "1");
      fake.open(conf)[0].emit(null);
      expect(changes).toEqual([join(conf, "b.json")]);
    } finally {
      w.close();
    }
  });

  test("a change made before the first watch opens is not lost", async () => {
    const root = temp();
    const [src, conf] = [join(root, "src"), join(root, "conf")];
    mkdirSync(src);
    mkdirSync(conf);
    const file = join(src, "a.ts");
    writeFileSync(file, "1");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.add(file);
      w.addRoot(conf, Infinity);
      // After the stat of the file and the walk of the folder, before their watches.
      fake.setOnOpen((dir) => {
        if (dir === src) writeFileSync(file, "22");
        if (dir === conf) writeFileSync(join(conf, "new.json"), "1");
      });
      await until(() => fake.open(src).length === 1 && fake.open(conf).length === 1, "watches");
      expect(changes.sort()).toEqual([file, join(conf, "new.json")].sort());
    } finally {
      w.close();
    }
  });

  test.skipIf(process.platform === "win32")(
    "a link in a walked folder pointed at a new target watches that target",
    async () => {
      const root = temp();
      const [config, shared] = [join(root, "config"), join(root, "shared")];
      mkdirSync(config);
      mkdirSync(shared);
      writeFileSync(join(shared, "a.json"), "1");
      writeFileSync(join(shared, "b.json"), "1");
      const link = join(config, "current.json");
      symlinkSync("../shared/a.json", link);
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.addRoot(config, Infinity);
        await until(() => fake.open(config).length === 1, "the folder's watch");
        await until(() => fake.open(shared).length === 1, "the target's watch");
        rmSync(link);
        symlinkSync("../shared/b.json", link);
        fake.open(config)[0].emit("current.json");
        expect(changes).toEqual([link]);
        writeFileSync(join(shared, "b.json"), "22");
        fake.open(shared)[0].emit("b.json");
        expect(changes).toEqual([link, link]);
        // The old target is no longer the link's.
        writeFileSync(join(shared, "a.json"), "22");
        fake.open(shared)[0].emit("a.json");
        expect(changes).toEqual([link, link]);
        // Removed: its last target goes too.
        rmSync(link);
        fake.open(config)[0].emit("current.json");
        expect(changes).toEqual([link, link, link]);
        writeFileSync(join(shared, "b.json"), "333");
        fake.open(shared)[0]?.emit("b.json");
        expect(changes).toEqual([link, link, link]);
      } finally {
        w.close();
      }
    },
  );

  test("a change to a file that is not a link opens no second watch", async () => {
    const root = temp();
    const real = join(root, "real");
    mkdirSync(real);
    // A second spelling of the folder, as Windows' 8.3 names give.
    const alias = join(root, "alias");
    symlinkSync(real, alias, process.platform === "win32" ? "junction" : "dir");
    const file = join(alias, "x.ts");
    writeFileSync(file, "1");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.add(file);
      await until(() => fake.open(alias).length === 1, "the watch");
      writeFileSync(file, "22");
      fake.open(alias)[0].emit("x.ts");
      expect(changes).toEqual([file]);
      await new Promise((r) => setTimeout(r, 100));
      expect(fake.opened.filter((h) => !h.closed).map((h) => h.dir)).toEqual([alias]);
    } finally {
      w.close();
    }
  });

  test("a file added to a root right after addRoot, before any watch, is a change", async () => {
    const root = temp();
    const conf = join(root, "conf");
    const later = join(root, "later");
    mkdirSync(conf);
    writeFileSync(join(conf, "a.json"), "1");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.addRoot(conf, Infinity);
      w.addRoot(later, Infinity);
      // The app has started; its watches are not open yet.
      writeFileSync(join(conf, "b.json"), "1");
      mkdirSync(later);
      writeFileSync(join(later, "c.json"), "1");
      await until(() => fake.open(conf).length === 1 && fake.open(later).length === 1, "watches");
      expect(changes.sort()).toEqual([join(conf, "b.json"), join(later, "c.json")].sort());
    } finally {
      w.close();
    }
  });

  test("a look while a folder of a root is a file does not lose the folder made there again", async () => {
    const root = temp();
    const [dir, file] = [join(root, "a"), join(root, "a", "new.ts")];
    mkdirSync(dir);
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.addRoot(root, Infinity);
      await until(() => fake.open(dir).length === 1, "a watch");
      rmSync(dir, { recursive: true });
      writeFileSync(dir, "1");
      w.look();
      rmSync(dir);
      mkdirSync(dir);
      writeFileSync(file, "1");
      fake.open(root)[0].emit("a");
      await until(() => changes.includes(file), "the new file");
    } finally {
      w.close();
    }
  });

  test("a linked folder made after the start is not entered, as at the start", async () => {
    const root = temp();
    const [conf, outside] = [join(root, "conf"), join(root, "outside")];
    mkdirSync(conf);
    mkdirSync(outside);
    writeFileSync(join(outside, "x.json"), "1");
    const fake = fakeWatch();
    const { w, changes, debug } = start({ platform: "linux", watch: fake.watch });
    try {
      w.addRoot(conf, Infinity);
      await until(() => fake.open(conf).length === 1, "the watch");
      symlinkSync(outside, join(conf, "link"), process.platform === "win32" ? "junction" : "dir");
      fake.open(conf)[0].emit("link");
      await new Promise((r) => setTimeout(r, 100));
      expect(changes).toEqual([]);
      expect(debug.filter((l) => l.includes("x.json"))).toEqual([]);
    } finally {
      w.close();
    }
  });

  test("a folder made where a file was wanted is no change by itself", async () => {
    const root = temp();
    const gen = join(root, "generated");
    const fake = fakeWatch();
    const { w, changes } = start({ platform: "linux", watch: fake.watch });
    try {
      w.add(gen);
      await until(() => fake.open(root).length === 1, "the watch");
      mkdirSync(join(gen, "tmp"), { recursive: true });
      fake.open(root)[0].emit("generated");
      expect(changes).toEqual([]);
    } finally {
      w.close();
    }
  });

  test("a whole-second timestamp counts as a change only after an event", async () => {
    const root = temp();
    const file = join(root, "a.ts");
    writeFileSync(file, "1");
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    const fake = fakeWatch();
    // macOS: also looks at every file again once its FSEvents stream restarts.
    const { w, changes } = start({ platform: "darwin", watch: fake.watch });
    try {
      w.add(file);
      await until(() => fake.open(root).length === 1, "the watch");
      await new Promise((r) => setTimeout(r, 400));
      expect(changes).toEqual([]);
      // A same-size edit within the same second looks the same.
      fake.open(root)[0].emit("a.ts");
      expect(changes).toEqual([file]);
    } finally {
      w.close();
    }
  });

  test.skipIf(process.platform === "win32")(
    "--poll: a link pointed at a new target stops watching the old one",
    async () => {
      const root = temp();
      const [config, shared] = [join(root, "config"), join(root, "shared")];
      mkdirSync(config);
      mkdirSync(shared);
      const [a, b] = [join(shared, "a.json"), join(shared, "b.json")];
      writeFileSync(a, "1");
      writeFileSync(b, "1");
      const link = join(config, "current.json");
      symlinkSync("../shared/a.json", link);
      const { w, changes, debug } = start({ poll: 20 });
      try {
        w.addRoot(config, Infinity);
        expect(debug).toContain(`watch ${a}`);
        rmSync(link);
        symlinkSync("../shared/b.json", link);
        await until(() => debug.includes(`watch ${b}`), "the new target");
        const seen = changes.length;
        writeFileSync(a, "22");
        await new Promise((r) => setTimeout(r, 300));
        expect(changes).toHaveLength(seen);
        writeFileSync(b, "22");
        await until(() => changes.length > seen, "a change in the new target");
        expect(changes.at(-1)).toBe(link);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a target two links point to stays watched until both are gone",
    async () => {
      const root = temp();
      const [config, shared] = [join(root, "config"), join(root, "shared")];
      mkdirSync(config);
      mkdirSync(shared);
      const target = join(shared, "a.json");
      writeFileSync(target, "1");
      const [one, two] = ["one.json", "two.json"].map((n) => join(config, n));
      symlinkSync("../shared/a.json", one);
      symlinkSync("../shared/a.json", two);
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      const edit = (body: string) => {
        writeFileSync(target, body);
        fake.open(shared)[0]?.emit("a.json");
      };
      try {
        w.addRoot(config, Infinity);
        await until(() => fake.open(shared).length === 1, "the target's watch");
        rmSync(one);
        fake.open(config)[0].emit("one.json");
        expect(changes).toEqual([one]);
        edit("22");
        expect(changes).toEqual([one, two]);
        rmSync(two);
        fake.open(config)[0].emit("two.json");
        edit("333");
        expect(changes).toEqual([one, two, two]);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link in the middle of a chain pointed elsewhere moves the watch",
    async () => {
      const root = temp();
      const [config, shared, other] = ["config", "shared", "other"].map((d) => join(root, d));
      for (const d of [config, shared, other]) mkdirSync(d);
      const [a, b] = [join(shared, "a.json"), join(other, "b.json")];
      writeFileSync(a, "1");
      writeFileSync(b, "1");
      const alias = join(shared, "alias.json");
      symlinkSync("a.json", alias);
      const link = join(config, "current.json");
      symlinkSync("../shared/alias.json", link);
      const fake = fakeWatch();
      const { w, changes, debug } = start({ platform: "linux", watch: fake.watch });
      try {
        w.addRoot(config, Infinity);
        expect(debug).toContain(`watch ${alias}`);
        await until(() => fake.open(shared).length === 1, "the chain's watch");
        rmSync(alias);
        symlinkSync("../other/b.json", alias);
        fake.open(shared)[0].emit("alias.json");
        expect(changes).toEqual([link]);
        await until(() => fake.open(other).length === 1, "the new target's watch");
        writeFileSync(a, "22");
        fake.open(shared)[0].emit("a.json");
        expect(changes).toEqual([link]);
        writeFileSync(b, "22");
        fake.open(other)[0].emit("b.json");
        expect(changes).toEqual([link, link]);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link in a chain wanted itself follows its target when the chain goes",
    async () => {
      const root = temp();
      const [config, shared, real] = ["config", "shared", "real"].map((d) => join(root, d));
      for (const d of [config, shared, real]) mkdirSync(d);
      const target = join(real, "a.json");
      writeFileSync(target, "1");
      const alias = join(shared, "alias.json");
      symlinkSync("../real/a.json", alias);
      const current = join(config, "current.json");
      symlinkSync("../shared/alias.json", current);
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(current);
        w.add(alias);
        await until(() => fake.open(real).length === 1, "the target's watch");
        rmSync(current);
        fake.open(config)[0].emit("current.json");
        expect(changes).toEqual([current]);
        writeFileSync(target, "22");
        fake.open(real)[0]?.emit("a.json");
        expect(changes).toEqual([current, alias]);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a run's target dropped through its link still counts a change before the next run",
    async () => {
      const root = temp();
      const [links, real] = ["links", "real"].map((d) => join(root, d));
      for (const d of [links, real]) mkdirSync(d);
      const target = join(real, "a.json");
      writeFileSync(target, "1");
      const link = join(links, "a.json");
      symlinkSync("../real/a.json", link);
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(target, true);
        w.add(link, true);
        w.dropRun();
        writeFileSync(target, "22");
        w.add(target, true);
        await until(() => changes.length > 0, "the change made between runs");
        expect(changes).toEqual([target]);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link in a chain replaced by a file lets the old target go",
    async () => {
      const root = temp();
      const [config, shared, real] = ["config", "shared", "real"].map((d) => join(root, d));
      for (const d of [config, shared, real]) mkdirSync(d);
      const target = join(real, "a.json");
      writeFileSync(target, "1");
      const alias = join(shared, "alias.json");
      symlinkSync("../real/a.json", alias);
      const current = join(config, "current.json");
      symlinkSync("../shared/alias.json", current);
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(current);
        await until(() => fake.open(real).length === 1, "the target's watch");
        const [targetWatch] = fake.open(real);
        rmSync(alias);
        fake.open(shared)[0].emit("alias.json");
        writeFileSync(alias, "{}");
        fake.open(shared)[0].emit("alias.json");
        const seen = changes.length;
        writeFileSync(target, "22");
        targetWatch.emit("a.json");
        expect(changes).toHaveLength(seen);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link pointed at another hard link of its target restarts and follows it",
    async () => {
      const root = temp();
      const [config, real] = [join(root, "config"), join(root, "real")];
      mkdirSync(config);
      mkdirSync(real);
      const [a, b] = [join(real, "a.json"), join(real, "b.json")];
      writeFileSync(a, "1");
      linkSync(a, b);
      const link = join(config, "current.json");
      symlinkSync("../real/a.json", link);
      const fake = fakeWatch();
      const { w, changes, debug } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(link);
        await until(() => fake.open(real).length === 1, "the target's watch");
        rmSync(link);
        symlinkSync("../real/b.json", link);
        fake.open(config)[0].emit("current.json");
        expect(changes).toEqual([link]);
        expect(debug).toContain(`watch ${b}`);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link in a chain pointed at another hard link of the target restarts and follows it",
    async () => {
      const root = temp();
      const [config, shared, real] = ["config", "shared", "real"].map((d) => join(root, d));
      for (const d of [config, shared, real]) mkdirSync(d);
      const [a, b] = [join(real, "a.json"), join(real, "b.json")];
      writeFileSync(a, "1");
      linkSync(a, b);
      const alias = join(shared, "alias.json");
      symlinkSync("../real/a.json", alias);
      const current = join(config, "current.json");
      symlinkSync("../shared/alias.json", current);
      const fake = fakeWatch();
      const { w, changes, debug } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(current);
        await until(() => fake.open(real).length === 1, "the target's watch");
        rmSync(alias);
        symlinkSync("../real/b.json", alias);
        fake.open(shared)[0].emit("alias.json");
        expect(changes).toHaveLength(1);
        expect(debug).toContain(`watch ${b}`);
      } finally {
        w.close();
      }
    },
  );

  test.skipIf(process.platform === "win32")(
    "a link removed after its target was deleted lets the old target go",
    async () => {
      const root = temp();
      const [config, shared] = [join(root, "config"), join(root, "shared")];
      mkdirSync(config);
      mkdirSync(shared);
      const target = join(shared, "a.json");
      writeFileSync(target, "1");
      const link = join(config, "current.json");
      symlinkSync("../shared/a.json", link);
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.addRoot(config, Infinity);
        await until(() => fake.open(shared).length === 1, "the target's watch");
        rmSync(target);
        fake.open(shared)[0].emit("a.json");
        expect(changes).toEqual([link]);
        // Still there, the broken link keeps its target: recreating it is a change.
        writeFileSync(target, "2");
        fake.open(shared)[0].emit("a.json");
        expect(changes).toEqual([link, link]);
        rmSync(target);
        fake.open(shared)[0].emit("a.json");
        // Now the link goes too; it stats as missing before and after.
        rmSync(link);
        fake.open(config)[0].emit("current.json");
        const seen = changes.length;
        writeFileSync(target, "3");
        fake.open(shared)[0]?.emit("a.json");
        expect(changes).toHaveLength(seen);
      } finally {
        w.close();
      }
    },
  );

  test.each(["win32", "darwin"] as const)(
    "%s: a folder swapped by rename is a change, found by its inode",
    async (platform) => {
      const root = temp();
      const gen = join(root, "gen");
      const file = join(gen, "x.ts");
      mkdirSync(gen);
      writeFileSync(file, "1");
      const fake = fakeWatch();
      // Not Linux: there the event for the folder itself drops the watch.
      const { w, changes } = start({ platform, watch: fake.watch });
      try {
        w.add(file);
        await until(() => fake.open(gen).length === 1, "the first watch");
        const [first] = fake.open(gen);
        // An event named after the folder, with the folder unchanged, keeps the watch.
        first.emit("gen");
        await new Promise((r) => setTimeout(r, 100));
        expect(fake.open(gen)).toEqual([first]);

        mkdirSync(join(root, "gen.tmp"));
        writeFileSync(join(root, "gen.tmp", "x.ts"), "22");
        rmSync(gen, { recursive: true });
        renameSync(join(root, "gen.tmp"), gen);
        first.emit("gen");
        await until(() => changes.includes(file), "a change");
        if (platform === "darwin") {
          // FSEvents watches the path: the watch sees the new folder, and stays.
          await new Promise((r) => setTimeout(r, 100));
          expect(first.closed).toBe(false);
          expect(fake.opened).toHaveLength(1);
          writeFileSync(file, "333");
          first.emit("x.ts");
          expect(changes.filter((c) => c === file)).toHaveLength(2);
        } else {
          expect(first.closed).toBe(true);
          await until(() => fake.open(gen).length === 1, "a new watch");
        }
      } finally {
        w.close();
      }
    },
  );

  describe("macOS: a folder's watch follows its path (libuv#5283)", () => {
    // Each open or close of a watch rebuilds libuv's one FSEvents stream, and leaks memory for
    // every folder watched: replacing folders must open and close nothing.
    test("a folder replaced by rm -rf and mkdir keeps its watch", async () => {
      const root = temp();
      const gen = join(root, "gen");
      const file = join(gen, "x.ts");
      mkdirSync(gen);
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch });
      try {
        w.add(file);
        await until(() => fake.open(gen).length === 1, "the first watch");
        const [first] = fake.open(gen);
        rmSync(gen, { recursive: true });
        mkdirSync(gen);
        writeFileSync(file, "22");
        first.emit("x.ts");
        await until(() => changes.includes(file), "a change");
        await new Promise((r) => setTimeout(r, 100));
        expect(fake.opened).toHaveLength(1);
        expect(first.closed).toBe(false);
      } finally {
        w.close();
      }
    });

    test("a folder missing for a moment keeps its watch, and its parent's goes once it is back", async () => {
      const root = temp();
      const gen = join(root, "gen");
      const file = join(gen, "x.ts");
      mkdirSync(gen);
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch, linger: 5_000 });
      try {
        w.add(file);
        await until(() => fake.open(gen).length === 1, "the first watch");
        const [first] = fake.open(gen);
        rmSync(gen, { recursive: true });
        first.emit("gen");
        await until(() => changes.includes(file), "the removal");
        // The parent sees the folder come back, renamed into place too.
        await until(() => fake.open(root).length === 1, "the parent's watch");
        expect(first.closed).toBe(false);
        mkdirSync(gen);
        writeFileSync(file, "22");
        fake.open(root)[0].emit("gen");
        await until(() => changes.filter((c) => c === file).length === 2, "the file back");
        await until(() => fake.open(root).length === 0, "the parent's watch closed");
        expect(fake.open(gen)).toEqual([first]);
        writeFileSync(file, "333");
        first.emit("x.ts");
        expect(changes.filter((c) => c === file)).toHaveLength(3);
      } finally {
        w.close();
      }
    });

    test("a folder missing for longer than the linger time loses its watch", async () => {
      // A tool that makes and deletes folders with new names must not keep a watch for each.
      const root = temp();
      const gen = join(root, "gen");
      const file = join(gen, "x.ts");
      mkdirSync(gen);
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch, linger: 300 });
      try {
        w.add(file);
        await until(() => fake.open(gen).length === 1, "the first watch");
        const [first] = fake.open(gen);
        rmSync(gen, { recursive: true });
        first.emit("gen");
        await until(() => changes.includes(file), "the removal");
        await until(() => first.closed, "the watch closed");
        expect(fake.open(root)).toHaveLength(1);
        expect(changes).toEqual([file]);
      } finally {
        w.close();
      }
    });

    test("a folder gone with its parent, with no event of its own, is a change", async () => {
      // `mv src src.old`: FSEvents names `src` in the root's watch, and nothing in src/a's.
      const root = temp();
      const file = join(root, "src", "a", "x.ts");
      mkdirSync(join(file, ".."), { recursive: true });
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch });
      try {
        w.add(join(root, "main.ts"));
        w.add(file);
        await until(() => fake.open(join(file, "..")).length === 1, "the first watches");
        // Past the look at every file that follows each open.
        await new Promise((r) => setTimeout(r, 400));
        renameSync(join(root, "src"), join(root, "src.old"));
        fake.open(root)[0].emit("src");
        await until(() => changes.includes(file), "the removal");
      } finally {
        w.close();
      }
    });

    test("removing a walked folder reports the files in its subfolders", async () => {
      // `rm -rf src/a`: FSEvents names `a` in src/a's watch, and nothing in src/a/sub's.
      const root = temp();
      const src = join(root, "src");
      const [c, n] = [join(src, "c.ts"), join(src, "a", "sub", "n.ts")];
      mkdirSync(join(n, ".."), { recursive: true });
      writeFileSync(c, "1");
      writeFileSync(n, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch });
      try {
        w.addRoot(src, Infinity);
        await until(() => fake.open(join(n, "..")).length === 1, "the first watches");
        // Past the look at every file that follows each open.
        await new Promise((r) => setTimeout(r, 400));
        rmSync(join(src, "a"), { recursive: true });
        fake.open(join(src, "a"))[0].emit("a");
        await until(() => changes.includes(n), "the removal");
      } finally {
        w.close();
      }
    });

    test("a nested folder renamed into place with its parent is looked at again", async () => {
      // `mv gen gen.old; mv gen.tmp gen`: FSEvents names `gen` in gen's watch, and nothing in
      // gen/sub's, whose folder is new too. The sync that event starts finds it new.
      const root = temp();
      const gen = join(root, "gen");
      const [x, y] = [join(gen, "x.ts"), join(gen, "sub", "y.ts")];
      mkdirSync(join(gen, "sub"), { recursive: true });
      writeFileSync(x, "1");
      writeFileSync(y, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch });
      try {
        w.add(x);
        w.add(y);
        await until(() => fake.open(join(gen, "sub")).length === 1, "the first watches");
        const opened = fake.opened.length;
        const tmp = join(root, "gen.tmp");
        mkdirSync(join(tmp, "sub"), { recursive: true });
        writeFileSync(join(tmp, "x.ts"), "1");
        writeFileSync(join(tmp, "sub", "y.ts"), "22");
        renameSync(gen, join(root, "gen.old"));
        renameSync(tmp, gen);
        fake.open(gen)[0].emit("gen");
        await until(() => changes.includes(y), "a change in the nested folder");
        await new Promise((r) => setTimeout(r, 100));
        expect(fake.opened).toHaveLength(opened);
      } finally {
        w.close();
      }
    });

    test("a watch no longer needed lingers, serves again, and closes once unneeded long enough", async () => {
      const root = temp();
      const [a, b] = ["a", "b"].map((d) => join(root, d, "x.ts"));
      for (const f of [a, b]) {
        mkdirSync(join(f, ".."));
        writeFileSync(f, "1");
      }
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "darwin", watch: fake.watch, linger: 300 });
      try {
        w.add(a);
        w.add(b, true);
        await until(() => fake.open(join(b, "..")).length === 1, "the first watches");
        const [first] = fake.open(join(b, ".."));
        // Two runs that do not report b, as runs that fail early do, and one that does.
        w.dropRun();
        w.dropRun();
        await new Promise((r) => setTimeout(r, 100));
        expect(first.closed).toBe(false);
        w.add(b, true);
        await new Promise((r) => setTimeout(r, 100));
        expect(fake.opened).toHaveLength(2);
        writeFileSync(b, "22");
        first.emit("x.ts");
        expect(changes).toEqual([b]);
        // Unneeded for good: it closes once the time has passed.
        w.dropRun();
        w.dropRun();
        await until(() => first.closed, "the watch closed");
        expect(fake.open(join(a, ".."))).toHaveLength(1);
      } finally {
        w.close();
      }
    });

    // Windows lets only elevated processes create links to folders.
    test.skipIf(process.platform === "win32")(
      "a folder reached through a link pointed elsewhere gets a new watch",
      async () => {
        const root = temp();
        for (const d of ["one", "two"]) {
          mkdirSync(join(root, d));
          writeFileSync(join(root, d, "x.ts"), d);
        }
        const gen = join(root, "gen");
        symlinkSync("one", gen);
        const file = join(gen, "x.ts");
        const fake = fakeWatch();
        const { w, changes } = start({ platform: "darwin", watch: fake.watch });
        try {
          w.add(file);
          await until(() => fake.open(gen).length === 1, "the first watch");
          const [first] = fake.open(gen);
          rmSync(gen);
          symlinkSync("two", gen);
          first.emit("gen");
          await until(() => changes.includes(file), "a change");
          // FSEvents watches the real path it was opened on, `one`.
          await until(() => first.closed && fake.open(gen).length === 1, "a new watch");
        } finally {
          w.close();
        }
      },
    );

    test.skipIf(process.platform === "win32")(
      "a folder moved away, then linked back from its new place, gets a new watch",
      async () => {
        const root = temp();
        const gen = join(root, "gen");
        const file = join(gen, "x.ts");
        mkdirSync(gen);
        writeFileSync(file, "1");
        const fake = fakeWatch();
        const { w, changes } = start({ platform: "darwin", watch: fake.watch });
        try {
          w.add(file);
          await until(() => fake.open(gen).length === 1, "the first watch");
          const [first] = fake.open(gen);
          renameSync(gen, join(root, "gen.real"));
          first.emit("gen");
          await until(() => changes.includes(file), "the removal");
          await until(() => fake.open(root).length === 1, "the parent's watch");
          // The same folder as before, but FSEvents watches the old path.
          symlinkSync("gen.real", gen);
          fake.open(root)[0].emit("gen");
          await until(() => first.closed && fake.open(gen).length === 1, "a new watch");
        } finally {
          w.close();
        }
      },
    );

    test.runIf(process.platform === "darwin")(
      "folders replaced again and again open no new watch, and every change is seen",
      async () => {
        const root = temp();
        // Not more: `close` closes the watches one by one, and each waits for macOS to start a new
        // stream for the rest. That takes 0.3 s and more when macOS is busy.
        const files = Array.from({ length: 10 }, (_, i) => join(root, `m${i}`, "index.ts"));
        for (const f of files) {
          mkdirSync(join(f, ".."));
          writeFileSync(f, "0");
        }
        const { w, changes, debug } = start({ platform: "darwin" });
        try {
          for (const f of files) w.add(f);
          await until(() => files.every((f) => debug.includes(`ready ${join(f, "..")}`)), "ready");
          await new Promise((r) => setTimeout(r, 500));
          const ready = () => debug.filter((l) => l.startsWith("ready ")).length;
          const before = ready();
          for (let round = 1; round <= 3; round++) {
            changes.length = 0;
            for (const f of files) {
              const dir = join(f, "..");
              renameSync(dir, `${dir}.old`);
              mkdirSync(dir);
              writeFileSync(f, String(round));
              rmSync(`${dir}.old`, { recursive: true });
            }
            await until(() => files.every((f) => changes.includes(f)), `round ${round}`);
          }
          // Missing folders may watch their parent for a moment: that one opens, no other.
          expect(debug.filter((l) => l.startsWith("ready ") && l !== `ready ${root}`)).toHaveLength(
            before,
          );
          expect(ready() - before).toBeLessThanOrEqual(3);
        } finally {
          w.close();
        }
      },
    );
  });

  describe("addGlob", () => {
    // `*.ts` anywhere below the roots; the walk skips node_modules.
    const globOf = (root: string, extra: Partial<GlobWatch> = {}): GlobWatch => ({
      roots: [{ base: root, depth: Infinity }],
      counts: (file) => file.endsWith(".ts"),
      prune: (dir) => basename(dir) === "node_modules",
      ...extra,
    });
    // `#fireOnce` reports on a microtask.
    const settle = () => new Promise((r) => setImmediate(r));
    const linux = (extra: Partial<DirWatcherOptions> = {}) => {
      const fake = fakeWatch();
      const started = start({ platform: "linux", watch: fake.watch, ...extra });
      const emit = (dir: string, name: string) => fake.open(dir)[0]?.emit(name);
      const ready = (dir: string) =>
        until(() => fake.open(dir).length === 1, `the watch of ${dir}`);
      return { ...started, fake, emit, ready };
    };

    test("a file that appears and counts is a change, and so is one that goes; an edit is not", async () => {
      const root = temp();
      const [a, b, md] = ["a.ts", "b.ts", "b.md"].map((n) => join(root, n));
      writeFileSync(a, "1");
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a] }));
        await ready(root);
        writeFileSync(a, "2");
        emit(root, "a.ts");
        writeFileSync(md, "1");
        emit(root, "b.md");
        expect(changes).toEqual([]);
        writeFileSync(b, "1");
        emit(root, "b.ts");
        expect(changes).toEqual([b]);
        rmSync(a);
        emit(root, "a.ts");
        expect(changes).toEqual([b, a]);
        // Back again: it appears.
        writeFileSync(a, "3");
        emit(root, "a.ts");
        expect(changes).toEqual([b, a, a]);
      } finally {
        w.close();
      }
    });

    test("a new folder is walked to the root's depth, and pruned folders are not", async () => {
      const root = temp();
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { roots: [{ base: root, depth: 2 }] }));
        await ready(root);
        mkdirSync(join(root, "sub", "deep"), { recursive: true });
        writeFileSync(join(root, "sub", "c.ts"), "1");
        writeFileSync(join(root, "sub", "deep", "d.ts"), "1");
        mkdirSync(join(root, "node_modules"));
        writeFileSync(join(root, "node_modules", "e.ts"), "1");
        emit(root, "sub");
        emit(root, "node_modules");
        // `sub/deep` is a third level.
        expect(changes).toEqual([join(root, "sub", "c.ts")]);
        await ready(join(root, "sub"));
        writeFileSync(join(root, "sub", "f.ts"), "1");
        emit(join(root, "sub"), "f.ts");
        expect(changes).toEqual([join(root, "sub", "c.ts"), join(root, "sub", "f.ts")]);
      } finally {
        w.close();
      }
    });

    test("a listed file already gone, or an unlisted one found, is a change at once", async () => {
      const root = temp();
      const [a, gone, fresh] = ["a.ts", "gone.ts", "fresh.ts"].map((n) => join(root, n));
      writeFileSync(a, "1");
      writeFileSync(fresh, "1");
      const { w, changes } = linux();
      try {
        w.addGlob(globOf(root, { files: [a, gone] }));
        await settle();
        expect(changes.sort()).toEqual([fresh, gone].sort());
        // Without a list, what the first walk finds is no change.
        const other = temp();
        writeFileSync(join(other, "x.ts"), "1");
        w.addGlob(globOf(other));
        await settle();
        expect(changes).toHaveLength(2);
      } finally {
        w.close();
      }
    });

    test("what was found at once for the run before is not found again", async () => {
      const root = temp();
      const fresh = join(root, "fresh.ts");
      writeFileSync(fresh, "1");
      const { w, changes, debug } = linux();
      try {
        w.addGlob(globOf(root, { files: [] }));
        await settle();
        expect(changes).toEqual([fresh]);
        // The app's list still lacks it: a second restart would not help.
        w.dropRun();
        w.addGlob(globOf(root, { files: [] }));
        await settle();
        expect(changes).toEqual([fresh]);
        expect(debug).toContain(`skip ${fresh} (found for the run before)`);
      } finally {
        w.close();
      }
    });

    test("two files that never agree with the list restart once each, not in turn", async () => {
      const root = temp();
      const [x, y] = [join(root, "x.ts"), join(root, "y.ts")];
      writeFileSync(x, "1");
      const { w, changes } = linux();
      try {
        for (let run = 1; run <= 6; run++) {
          // y.ts is found one run later than x.ts, and the app never lists either.
          if (run === 2) writeFileSync(y, "1");
          w.addGlob(globOf(root, { files: [] }));
          await settle();
          w.dropRun();
        }
        expect(changes).toEqual([x, y]);
      } finally {
        w.close();
      }
    });

    test("a file found new at once, then gone at the next report, is a change both times", async () => {
      const root = temp();
      const fresh = join(root, "fresh.ts");
      writeFileSync(fresh, "1");
      const { w, changes } = linux();
      try {
        w.addGlob(globOf(root, { files: [] }));
        await settle();
        expect(changes).toEqual([fresh]);
        // Removed after the next run listed it, before its report arrived.
        w.dropRun();
        rmSync(fresh);
        w.addGlob(globOf(root, { files: [fresh] }));
        await settle();
        expect(changes).toEqual([fresh, fresh]);
      } finally {
        w.close();
      }
    });

    test("a change holds while the file's presence differs from the app's list", async () => {
      const root = temp();
      const [a, b, gone] = ["a.ts", "b.ts", "gone.ts"].map((n) => join(root, n));
      writeFileSync(a, "1");
      const { w, changes, still, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a, gone] }));
        await ready(root);
        // Found gone at the report.
        expect(changes).toEqual([gone]);
        expect(still(gone)).toBe(true);
        writeFileSync(gone, "1");
        expect(still(gone)).toBe(false);

        // Listed: removed, then written again. The disk counts, not the last event.
        rmSync(a);
        emit(root, "a.ts");
        expect(changes).toEqual([gone, a]);
        expect(still(a)).toBe(true);
        writeFileSync(a, "2");
        expect(still(a)).toBe(false);
        emit(root, "a.ts");
        expect(still(a)).toBe(false);

        // Not listed: made, then removed.
        writeFileSync(b, "1");
        emit(root, "b.ts");
        expect(changes).toEqual([gone, a, a, b]);
        expect(still(b)).toBe(true);
        rmSync(b);
        expect(still(b)).toBe(false);
        emit(root, "b.ts");
        expect(still(b)).toBe(false);
      } finally {
        w.close();
      }
    });

    test("without a list, the first walk is the list", async () => {
      const root = temp();
      const [a, b] = [join(root, "a.ts"), join(root, "b.ts")];
      writeFileSync(a, "1");
      const { w, changes, still, emit, ready } = linux();
      try {
        w.addGlob(globOf(root));
        await ready(root);
        rmSync(a);
        emit(root, "a.ts");
        expect(still(a)).toBe(true);
        writeFileSync(a, "2");
        expect(still(a)).toBe(false);
        writeFileSync(b, "1");
        emit(root, "b.ts");
        expect(still(b)).toBe(true);
        expect(changes).toEqual([a, b]);
      } finally {
        w.close();
      }
    });

    test("--exclude leaves out a file the app listed, and one made since", async () => {
      const root = temp();
      const [a, ignored, late] = ["a.ts", "ignored.ts", "ignored-late.ts"].map((n) =>
        join(root, n),
      );
      for (const file of [a, ignored, late]) writeFileSync(file, "1");
      const include = [`${root.replaceAll("\\", "/")}/*.ts`];
      const glob = { roots: [{ base: root }], include, files: [a, ignored] };
      const exclude = [join(root, "ignored*.ts")];
      const matcher = makeMatcher({ cwd: root, include: [], exclude, platform: process.platform });
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globWatch(glob, new GlobMatcher(include), matcher, process.platform));
        await ready(root);
        rmSync(ignored);
        emit(root, "ignored.ts");
        expect(changes).toEqual([]);
      } finally {
        w.close();
      }
    });

    test("a file made after one glob's list and before the next one's still counts for the first", async () => {
      const root = temp();
      const b = join(root, "b.ts");
      const { w, changes, still, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [] }));
        await ready(root);
        writeFileSync(b, "1");
        emit(root, "b.ts");
        w.addGlob(globOf(root, { files: [b] }));
        expect(changes).toEqual([b]);
        expect(still(b)).toBe(true);
        // Gone again, it is as the first list says, but the second module still names it.
        rmSync(b);
        emit(root, "b.ts");
        expect(still(b)).toBe(true);
      } finally {
        w.close();
      }
    });

    test("a file two lists disagree about is a change, also when no event showed it between them", async () => {
      const root = temp();
      const [a, b] = [join(root, "a.ts"), join(root, "b.ts")];
      writeFileSync(a, "1");
      const { w, changes, still, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a] }));
        await ready(root);
        // Made, and listed by the next module before its event arrives.
        writeFileSync(b, "1");
        w.addGlob(globOf(root, { files: [a, b] }));
        await settle();
        emit(root, "b.ts");
        expect(changes).toEqual([b]);
        expect(still(b)).toBe(true);
        // Gone and back before an event, with a module that looked in between.
        w.addGlob(globOf(root, { files: [b] }));
        await settle();
        expect(changes).toContain(a);
        expect(still(a)).toBe(true);
      } finally {
        w.close();
      }
    });

    test("a look reports what came or went with no event yet, once", async () => {
      const root = temp();
      const [a, b, c] = ["a.ts", "b.ts", "c.ts"].map((n) => join(root, n));
      for (const file of [a, b]) writeFileSync(file, "1");
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a, b] }));
        await ready(root);
        w.look();
        expect(changes).toEqual([]);
        rmSync(a);
        writeFileSync(b, "22");
        writeFileSync(c, "1");
        w.look();
        expect(changes.sort()).toEqual([a, c]);
        for (const name of ["a.ts", "b.ts", "c.ts"]) emit(root, name);
        w.look();
        expect(changes).toHaveLength(2);
      } finally {
        w.close();
      }
    });

    test("a change to a file the app loaded holds for good, with a glob for it too", async () => {
      const root = temp();
      const a = join(root, "a.ts");
      writeFileSync(a, "1");
      const { w, changes, still, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a] }));
        w.add(a, true);
        await ready(root);
        rmSync(a);
        emit(root, "a.ts");
        writeFileSync(a, "22");
        expect(changes).toEqual([a]);
        expect(still(a)).toBe(undefined);
      } finally {
        w.close();
      }
    });

    test("a file written again and only then loaded is no change", async () => {
      const root = temp();
      const a = join(root, "a.ts");
      writeFileSync(a, "1");
      const { w, still, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a] }));
        await ready(root);
        rmSync(a);
        emit(root, "a.ts");
        writeFileSync(a, "1");
        w.add(a, true);
        expect(still(a)).toBe(false);
      } finally {
        w.close();
      }
    });

    test("macOS: a file that appears while FSEvents restarts is found by a later look", async () => {
      const root = temp();
      const { w, changes, fake, emit, ready } = linux({ platform: "darwin" });
      try {
        w.addGlob(globOf(root, { files: [] }));
        await ready(root);
        // Let the look after the first watch pass.
        await new Promise((r) => setTimeout(r, 400));
        const sub = join(root, "sub");
        mkdirSync(sub);
        emit(root, "sub");
        // The new folder's watch restarts libuv's one FSEvents stream: no event for this file.
        await until(() => fake.open(sub).length === 1, "the new folder's watch");
        const b = join(root, "b.ts");
        writeFileSync(b, "1");
        await until(() => changes.length > 0, "the new file", 3000);
        expect(changes).toEqual([b]);
      } finally {
        w.close();
      }
    });

    test("a root that does not exist yet is walked when it appears, and its files are changes", async () => {
      const root = temp();
      const base = join(root, "routes");
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { roots: [{ base, depth: 1 }], files: [] }));
        await ready(root);
        mkdirSync(base);
        writeFileSync(join(base, "a.ts"), "1");
        emit(root, "routes");
        await until(() => changes.length === 1, "the new root's file");
        expect(changes).toEqual([join(base, "a.ts")]);
      } finally {
        w.close();
      }
    });

    test("dropRun forgets the glob, and an edit between runs is no change", async () => {
      const root = temp();
      const [a, b] = [join(root, "a.ts"), join(root, "b.ts")];
      writeFileSync(a, "1");
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [a] }));
        await ready(root);
        w.dropRun();
        writeFileSync(b, "1");
        emit(root, "b.ts");
        writeFileSync(a, "22");
        // The next run imports a.ts: it read the edit.
        w.add(a, true);
        await settle();
        expect(changes).toEqual([]);
      } finally {
        w.close();
      }
    });

    test("a file the run also imports keeps that: an edit is a change", async () => {
      const root = temp();
      const [a, b] = [join(root, "a.ts"), join(root, "b.ts")];
      writeFileSync(a, "1");
      writeFileSync(b, "1");
      const { w, changes, emit, ready } = linux();
      try {
        w.add(a, true);
        w.addGlob(globOf(root, { files: [a, b] }));
        // Reported by the run after the glob.
        w.add(b, true);
        await ready(root);
        writeFileSync(a, "22");
        emit(root, "a.ts");
        writeFileSync(b, "22");
        emit(root, "b.ts");
        expect(changes).toEqual([a, b]);
      } finally {
        w.close();
      }
    });

    test("--poll: a new file is found by the next walk, and an edit is no change", async () => {
      const root = temp();
      const [a, b] = [join(root, "a.ts"), join(root, "b.ts")];
      writeFileSync(a, "1");
      const { w, changes } = start({ poll: 10 });
      try {
        w.addGlob(globOf(root, { files: [a] }));
        writeFileSync(a, "22");
        writeFileSync(b, "1");
        await until(() => changes.includes(b), "the new file");
        await new Promise((r) => setTimeout(r, 300));
        expect(changes).toEqual([b]);
      } finally {
        w.close();
      }
    });

    test("--poll: a look opens no watch", async () => {
      const root = temp();
      mkdirSync(join(root, "sub"));
      const fake = fakeWatch();
      const { w, changes } = start({ poll: 1000, watch: fake.watch });
      try {
        w.addGlob(globOf(root, { files: [] }));
        const b = join(root, "b.ts");
        writeFileSync(b, "1");
        w.look();
        expect(changes).toEqual([b]);
        // As long as a sync, which opens the watches, would take.
        await new Promise((r) => setTimeout(r, 100));
        expect(fake.opened).toEqual([]);
      } finally {
        w.close();
      }
    });

    const linkDir = (target: string, link: string) =>
      symlinkSync(target, link, process.platform === "win32" ? "junction" : "dir");

    // The transform lists the files of a linked folder under the link's path.
    test("a linked folder is walked, at the first report and when the link is made", async () => {
      const root = temp();
      const [routes, shared, other] = ["routes", "shared", "other"].map((n) => join(root, n));
      for (const dir of [routes, shared, join(other, "deep")]) mkdirSync(dir, { recursive: true });
      const linked = join(routes, "linked");
      writeFileSync(join(shared, "start.ts"), "1");
      linkDir(shared, linked);
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(routes, { files: [join(linked, "start.ts")] }));
        await ready(routes);
        await ready(linked);
        expect(changes).toEqual([]);
        writeFileSync(join(shared, "b.ts"), "1");
        emit(linked, "b.ts");
        expect(changes).toEqual([join(linked, "b.ts")]);
        rmSync(join(shared, "start.ts"));
        emit(linked, "start.ts");
        expect(changes).toEqual([join(linked, "b.ts"), join(linked, "start.ts")]);

        // A new link is walked at once, to any depth.
        writeFileSync(join(other, "deep", "c.ts"), "1");
        const late = join(routes, "late");
        linkDir(other, late);
        emit(routes, "late");
        expect(changes.slice(2)).toEqual([join(late, "deep", "c.ts")]);
        await ready(join(late, "deep"));
        writeFileSync(join(other, "deep", "d.ts"), "1");
        emit(join(late, "deep"), "d.ts");
        expect(changes.slice(3)).toEqual([join(late, "deep", "d.ts")]);
        // Removed, the link takes its files along.
        unlinkSync(late);
        emit(routes, "late");
        await until(() => changes.length === 6, "the files of the removed link");
        expect(changes.slice(4).sort()).toEqual(
          [join(late, "deep", "c.ts"), join(late, "deep", "d.ts")].sort(),
        );
      } finally {
        w.close();
      }
    });

    test("a link back into its own branch is not entered, and --include still enters no link", async () => {
      const root = temp();
      const routes = join(root, "routes");
      const deep = join(routes, "deep");
      mkdirSync(deep, { recursive: true });
      writeFileSync(join(deep, "a.ts"), "1");
      linkDir(routes, join(deep, "up"));
      const { w, changes, emit, ready, debug } = linux();
      try {
        w.addRoot(routes, Infinity);
        w.addGlob(globOf(routes, { files: [join(deep, "a.ts")] }));
        await ready(deep);
        // Made later, to the folder it is in and to the root.
        linkDir(deep, join(deep, "self"));
        emit(deep, "self");
        linkDir(routes, join(routes, "again"));
        emit(routes, "again");
        await new Promise((r) => setTimeout(r, 100));
        expect(changes).toEqual([]);
        // Only `a.ts`, by the end of its path: the random name of the temp folder may hold `up` too,
        // and Windows watches the file under its 8.3 name and its long one.
        const watched = debug.filter((l) => l.startsWith("watch "));
        expect(watched).not.toEqual([]);
        expect(watched.filter((l) => !l.endsWith(join("routes", "deep", "a.ts")))).toEqual([]);
      } finally {
        w.close();
      }
    });

    test.skipIf(process.platform === "win32")(
      "a linked file's change holds while its target is not as the app listed it",
      async () => {
        const root = temp();
        const [routes, shared] = [join(root, "routes"), join(root, "shared")];
        mkdirSync(routes);
        mkdirSync(shared);
        const [target, alias] = [join(shared, "start.ts"), join(routes, "alias.ts")];
        writeFileSync(target, "1");
        symlinkSync("../shared/start.ts", alias);
        const { w, changes, still, emit, ready } = linux();
        try {
          w.addGlob(globOf(routes, { files: [alias] }));
          await ready(shared);
          rmSync(target);
          emit(shared, "start.ts");
          expect(changes).toEqual([alias]);
          expect(still(alias)).toBe(true);
          writeFileSync(target, "2");
          expect(still(alias)).toBe(false);
        } finally {
          w.close();
        }
      },
    );

    test("--poll: a file in a linked folder is found by the next walk", async () => {
      const root = temp();
      const [routes, shared] = [join(root, "routes"), join(root, "shared")];
      mkdirSync(routes);
      mkdirSync(shared);
      linkDir(shared, join(routes, "linked"));
      const { w, changes } = start({ poll: 10 });
      try {
        w.addGlob(globOf(routes, { files: [] }));
        writeFileSync(join(shared, "b.ts"), "1");
        await until(() => changes.length > 0, "the new file");
        expect(changes).toEqual([join(routes, "linked", "b.ts")]);
      } finally {
        w.close();
      }
    });

    // The transform lists a link to a file, and no broken link.
    test.skipIf(process.platform === "win32")(
      "the target of a linked file counts when it goes and when it is back; an edit does not",
      async () => {
        const root = temp();
        const [routes, shared] = [join(root, "routes"), join(root, "shared")];
        mkdirSync(routes);
        mkdirSync(shared);
        const [alias, target] = [join(routes, "alias.ts"), join(shared, "start.ts")];
        writeFileSync(target, "1");
        symlinkSync("../shared/start.ts", alias);
        const { w, changes, emit, ready } = linux();
        try {
          w.addGlob(globOf(routes, { files: [alias] }));
          await ready(shared);
          writeFileSync(target, "22");
          emit(shared, "start.ts");
          expect(changes).toEqual([]);
          rmSync(target);
          emit(shared, "start.ts");
          expect(changes).toEqual([alias]);
          writeFileSync(target, "1");
          emit(shared, "start.ts");
          expect(changes).toEqual([alias, alias]);
          rmSync(target);
          emit(shared, "start.ts");
          expect(changes).toHaveLength(3);

          // The next run lists no broken link, and its target may come back.
          w.dropRun();
          w.addGlob(globOf(routes, { files: [] }));
          await settle();
          expect(changes).toHaveLength(3);
          writeFileSync(target, "1");
          emit(shared, "start.ts");
          expect(changes.slice(3)).toEqual([alias]);

          // Loaded, its edits count, also after the glob is reported.
          w.dropRun();
          w.addGlob(globOf(routes, { files: [alias] }));
          w.add(target, true);
          writeFileSync(target, "333");
          emit(shared, "start.ts");
          expect(changes.slice(4)).toEqual([target]);
          // No more in a run that does not load it, between the runs either.
          w.dropRun();
          w.addGlob(globOf(routes, { files: [alias] }));
          writeFileSync(target, "4444");
          emit(shared, "start.ts");
          w.dropRun();
          writeFileSync(target, "55555");
          w.addGlob(globOf(routes, { files: [alias] }));
          await settle();
          expect(changes).toHaveLength(5);
        } finally {
          w.close();
        }
      },
    );

    // The walk looks at the link, then at its target: another process can act in between.
    for (const back of [true, false]) {
      test.skipIf(process.platform === "win32")(
        `a linked file whose target ${back ? "comes back" : "goes"} during the walk counts once`,
        async () => {
          const root = temp();
          const [routes, shared] = [join(root, "routes"), join(root, "shared")];
          mkdirSync(routes);
          mkdirSync(shared);
          const [alias, target] = [join(routes, "alias.ts"), join(shared, "start.ts")];
          symlinkSync("../shared/start.ts", alias);
          if (!back) writeFileSync(target, "1");
          let during: (() => void) | undefined;
          const { w, changes, emit, ready } = linux({
            debug: (line) => {
              if (line !== `watch ${alias}`) return;
              during?.();
              during = undefined;
            },
          });
          try {
            const glob = globOf(routes, { files: back ? [] : [alias] });
            w.addGlob(glob);
            await ready(shared);
            // The next run: its folders are watched already, so no new watch looks again.
            w.dropRun();
            during = () => (back ? writeFileSync(target, "1") : rmSync(target));
            w.addGlob(glob);
            expect(during).toBeUndefined();
            emit(shared, "start.ts");
            await settle();
            expect(changes).toEqual([alias]);
            // From then on as before.
            if (back) rmSync(target);
            else writeFileSync(target, "1");
            emit(shared, "start.ts");
            expect(changes).toEqual([alias, alias]);
          } finally {
            w.close();
          }
        },
      );
    }

    // Broken, it may lead to a folder: so it is a root too, until a file is there.
    test.skipIf(process.platform === "win32")(
      "a link whose target comes back as a file gets no folder watch, and one as a folder does",
      async () => {
        const root = temp();
        const [routes, shared] = [join(root, "routes"), join(root, "shared")];
        mkdirSync(routes);
        mkdirSync(shared);
        const [alias, target] = [join(routes, "alias.ts"), join(shared, "start.ts")];
        symlinkSync("../shared/start.ts", alias);
        const { w, changes, fake, emit, ready } = linux();
        try {
          w.addGlob(globOf(routes, { files: [] }));
          await ready(shared);
          writeFileSync(target, "1");
          emit(shared, "start.ts");
          expect(changes).toEqual([alias]);
          writeFileSync(join(routes, "b.ts"), "1");
          emit(routes, "b.ts");
          emit(routes, "gone.ts");
          const synced = () => new Promise((r) => setTimeout(r, 100));
          await synced();
          expect(fake.open(alias)).toEqual([]);
          rmSync(target);
          emit(shared, "start.ts");
          await synced();
          mkdirSync(target);
          writeFileSync(join(target, "c.ts"), "1");
          emit(shared, "start.ts");
          await until(() => changes.includes(join(alias, "c.ts")), "the file in the folder");
          await ready(alias);
        } finally {
          w.close();
        }
      },
    );

    test.skipIf(process.platform === "win32")(
      "a linked file pointed elsewhere follows its new target, through other links too",
      async () => {
        const root = temp();
        const [routes, shared, other] = ["routes", "shared", "other"].map((n) => join(root, n));
        for (const dir of [routes, shared, other]) mkdirSync(dir);
        const [alias, hop] = [join(routes, "alias.ts"), join(shared, "hop.ts")];
        const [one, two] = [join(shared, "one.ts"), join(other, "two.ts")];
        writeFileSync(one, "1");
        writeFileSync(two, "1");
        symlinkSync("one.ts", hop);
        symlinkSync("../shared/hop.ts", alias);
        const { w, changes, emit, ready } = linux();
        try {
          w.addGlob(globOf(routes, { files: [alias] }));
          await ready(shared);
          // The link in the middle: the file is still there.
          rmSync(hop);
          symlinkSync("../other/two.ts", hop);
          emit(shared, "hop.ts");
          await ready(other);
          expect(changes).toEqual([]);
          rmSync(one);
          emit(shared, "one.ts");
          expect(changes).toEqual([]);
          rmSync(two);
          emit(other, "two.ts");
          expect(changes).toEqual([alias]);
          // Broken, it follows the link too.
          rmSync(hop);
          symlinkSync("missing.ts", hop);
          emit(shared, "hop.ts");
          expect(changes).toEqual([alias]);
          writeFileSync(join(shared, "missing.ts"), "1");
          emit(shared, "missing.ts");
          expect(changes).toEqual([alias, alias]);
        } finally {
          w.close();
        }
      },
    );

    // The run may have read the file before the edit, as for one that no glob matches.
    test("an edit between the runs to a file that both load counts, also when its glob is reported first", async () => {
      const root = temp();
      const [routes, shared] = [join(root, "routes"), join(root, "shared")];
      mkdirSync(routes);
      mkdirSync(shared);
      const [a, b] = [join(routes, "a.ts"), join(shared, "b.ts")];
      writeFileSync(a, "1");
      writeFileSync(b, "1");
      const files = [a];
      if (process.platform !== "win32") {
        files.push(join(routes, "alias.ts"));
        symlinkSync("../shared/b.ts", files[1]);
      }
      const { w, changes, ready } = linux();
      const report = () => {
        w.addGlob(globOf(routes, { files }));
        w.add(a, true);
        w.add(b, true);
      };
      try {
        report();
        await ready(shared);
        w.dropRun();
        report();
        await settle();
        expect(changes).toEqual([]);
        w.dropRun();
        writeFileSync(a, "22");
        writeFileSync(b, "22");
        report();
        await settle();
        expect(changes.sort()).toEqual([a, b].sort());
      } finally {
        w.close();
      }
    });

    test("an edit between the runs that keeps the size and mtime counts, with an event while only a glob has the file", async () => {
      const root = temp();
      const [routes, shared] = [join(root, "routes"), join(root, "shared")];
      mkdirSync(routes);
      mkdirSync(shared);
      const files = ["a.ts", "b.ts", "c.ts"].map((n) => join(routes, n));
      for (const file of files) await keepEdit(file, "1");
      const [a, b, c] = files;
      let loaded = files;
      if (process.platform !== "win32") {
        // The run loads b.ts through a link that the glob does not have, and c.ts through one it has.
        loaded = [a, join(shared, "b.ts"), join(routes, "link.ts")];
        symlinkSync("../routes/b.ts", loaded[1]);
        symlinkSync("c.ts", loaded[2]);
      }
      const { w, changes, emit, ready } = linux();
      const glob = () => w.addGlob(globOf(routes, { files: [...new Set([...files, loaded[2]])] }));
      const imports = () => {
        for (const file of loaded) w.add(file, true);
      };
      try {
        glob();
        imports();
        await ready(routes);
        for (const [file, body] of [
          [a, "2"],
          [b, "3"],
          [c, "4"],
        ]) {
          w.dropRun();
          glob();
          await keepEdit(file, body);
          emit(routes, basename(file));
          expect(changes).toEqual([]);
          imports();
          await settle();
          expect(changes.splice(0)).toEqual([file]);
        }
      } finally {
        w.close();
      }
    });

    test.skipIf(process.platform === "win32")("broken links that lead to each other", async () => {
      const root = temp();
      symlinkSync("b/x", join(root, "a"));
      symlinkSync("a/y", join(root, "b"));
      symlinkSync("self.ts", join(root, "self.ts"));
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(root, { files: [] }));
        w.addGlob(globOf(join(root, "a"), { files: [] }));
        await ready(root);
        writeFileSync(join(root, "c.ts"), "1");
        emit(root, "c.ts");
        expect(changes).toEqual([join(root, "c.ts")]);
      } finally {
        w.close();
      }
    });

    test("a linked folder whose target is missing is walked once it is back", async () => {
      const root = temp();
      const [routes, dist] = [join(root, "routes"), join(root, "dist")];
      mkdirSync(routes);
      mkdirSync(join(dist, "gen"), { recursive: true });
      // One below the root, and one that is a root itself.
      linkDir(join(dist, "gen"), join(routes, "linked"));
      linkDir(join(dist, "base"), join(root, "base"));
      rmSync(dist, { recursive: true });
      const { w, changes, emit, ready } = linux();
      try {
        w.addGlob(globOf(routes, { files: [] }));
        w.addGlob(globOf(join(root, "base"), { files: [] }));
        await ready(root);
        for (const name of ["gen", "base"]) {
          mkdirSync(join(dist, name), { recursive: true });
          writeFileSync(join(dist, name, "a.ts"), "1");
        }
        emit(root, "dist");
        await until(() => changes.length === 2, "the files of both");
        expect(changes.sort()).toEqual([
          join(root, "base", "a.ts"),
          join(routes, "linked", "a.ts"),
        ]);
        await ready(join(routes, "linked"));
        writeFileSync(join(dist, "gen", "b.ts"), "1");
        emit(join(routes, "linked"), "b.ts");
        expect(changes.slice(2)).toEqual([join(routes, "linked", "b.ts")]);
      } finally {
        w.close();
      }
    });

    // `--include config/*.json` follows a link to a file; a glob must not turn that off.
    test.skipIf(process.platform === "win32")(
      "the target of an --include link keeps its edits, whether the glob matches it or not",
      async () => {
        const root = temp();
        const [config, shared] = [join(root, "config"), join(root, "shared")];
        mkdirSync(config);
        mkdirSync(shared);
        const [json, ts] = [join(shared, "config.json"), join(shared, "config.ts")];
        writeFileSync(json, "1");
        writeFileSync(ts, "1");
        const [current, code] = [join(config, "current.json"), join(config, "code.json")];
        symlinkSync("../shared/config.json", current);
        symlinkSync("../shared/config.ts", code);
        for (const files of [undefined, [ts]]) {
          const { w, changes, emit, ready } = linux();
          try {
            w.addRoot(config, Infinity);
            w.addGlob(globOf(shared, { files }));
            await ready(shared);
            // `*.ts` does not match it.
            writeFileSync(json, "22");
            emit(shared, "config.json");
            expect(changes).toEqual([current]);
            // It matches this one, which the link wants too.
            writeFileSync(ts, "22");
            emit(shared, "config.ts");
            expect(changes).toEqual([current, code]);
            // Without the link, only the glob wants it: an edit is no change any more.
            rmSync(code);
            emit(config, "code.json");
            expect(changes).toEqual([current, code, code]);
            writeFileSync(ts, "333");
            emit(shared, "config.ts");
            expect(changes).toHaveLength(3);
            rmSync(ts);
            emit(shared, "config.ts");
            expect(changes.slice(3)).toEqual([ts]);
          } finally {
            w.close();
            writeFileSync(json, "1");
            writeFileSync(ts, "1");
            rmSync(code, { force: true });
            symlinkSync("../shared/config.ts", code);
          }
        }
      },
    );

    // `oxnode watch` builds each glob's watch from the binding's `GlobMatcher`, whose `mayEnter`
    // is the folder rule the transform listed the files with.
    test("with the binding's mayEnter: a dot folder that a pattern names after a wildcard, and node_modules with exhaustive", async () => {
      const root = temp();
      const [r, n] = [join(root, "r"), join(root, "n")];
      const x = join(r, "a", ".config", "x.ts");
      const y = join(n, "node_modules", "y.ts");
      for (const file of [x, y]) {
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "1");
      }
      const slashed = (p: string) => p.replaceAll("\\", "/");
      const globs: WatchGlob[] = [
        { roots: [{ base: r, depth: 3 }], include: [`${slashed(r)}/*/.config/*.ts`], files: [x] },
        { roots: [{ base: n }], include: [`${slashed(n)}/**/*.ts`], dot: true, files: [y] },
      ];
      const matcher = makeMatcher({
        cwd: root,
        include: [],
        exclude: [],
        platform: process.platform,
      });
      const { w, changes, emit, ready } = linux();
      try {
        for (const glob of globs) {
          const binding = new GlobMatcher(glob.include, glob.exclude, glob.dot, glob.nocase);
          w.addGlob(globWatch(glob, binding, matcher, process.platform));
        }
        // Both folders are walked: the default rule skips them.
        await ready(join(r, "a", ".config"));
        await ready(join(n, "node_modules"));
        expect(changes).toEqual([]);
        const fresh = join(r, "b", ".config", "new.ts");
        mkdirSync(join(fresh, ".."), { recursive: true });
        writeFileSync(fresh, "1");
        writeFileSync(join(r, "b", ".config.ts"), "1");
        emit(r, "b");
        expect(changes).toEqual([fresh]);
        const z = join(n, "node_modules", "z.ts");
        writeFileSync(z, "1");
        emit(join(n, "node_modules"), "z.ts");
        expect(changes).toEqual([fresh, z]);
        // The listed file in node_modules is watched too: it counts for the glob.
        rmSync(y);
        emit(join(n, "node_modules"), "y.ts");
        expect(changes).toEqual([fresh, z, y]);
      } finally {
        w.close();
      }
    });
  });

  describe("dropRun", () => {
    test("a deleted file oxc-node reported stays for the next run, until it is back", async () => {
      const root = temp();
      const [tsconfig, never, old] = ["tsconfig.json", "never.ts", "old.ts"].map((n) =>
        join(root, n),
      );
      writeFileSync(tsconfig, "{}");
      writeFileSync(old, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      const emit = (name: string) => fake.open(root)[0]?.emit(name);
      try {
        w.add(tsconfig, true, true);
        // A path a failed resolve looked for: never there, so it goes with the run.
        w.add(never, true, true);
        // An import: a run that still imports it reports it again, so it goes with the run.
        w.add(old, true);
        await until(() => fake.open(root).length === 1, "the folder's watch");
        rmSync(tsconfig);
        emit("tsconfig.json");
        rmSync(old);
        emit("old.ts");
        expect(changes).toEqual([tsconfig, old]);
        // The new run does not report it: discovery only looks for it.
        w.dropRun();
        writeFileSync(tsconfig, "{}");
        emit("tsconfig.json");
        expect(changes).toEqual([tsconfig, old, tsconfig]);
        writeFileSync(never, "1");
        emit("never.ts");
        writeFileSync(old, "2");
        emit("old.ts");
        expect(changes).toEqual([tsconfig, old, tsconfig]);
        // Back, and not reported again: the run after drops it.
        w.dropRun();
        writeFileSync(tsconfig, "{ }");
        emit("tsconfig.json");
        expect(changes).toEqual([tsconfig, old, tsconfig]);
      } finally {
        w.close();
      }
    });

    test("a file changed between the drop and the new run's report is a change", async () => {
      const root = temp();
      const [dep, same] = [join(root, "dep.ts"), join(root, "same.ts")];
      writeFileSync(dep, "1");
      writeFileSync(same, "1");
      const { w, changes } = start({ platform: "linux", watch: fakeWatch().watch });
      try {
        w.add(dep, true);
        w.add(same, true);
        w.dropRun();
        // The new run read dep.ts, then it changed, then the run reported it.
        writeFileSync(dep, "22");
        w.add(dep, true);
        w.add(same, true);
        await new Promise((r) => setTimeout(r, 0));
        expect(changes).toEqual([dep]);
        // Only once: a later run starts from what it saw.
        w.dropRun();
        w.add(dep, true);
        await new Promise((r) => setTimeout(r, 0));
        expect(changes).toEqual([dep]);
      } finally {
        w.close();
      }
    });

    test.each([
      ["an imported", true],
      ["a given", false],
    ])("an edit to %s file before the drop is no change after it", async (_, run) => {
      const root = temp();
      const file = join(root, "a.ts");
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(file, run);
        await until(() => fake.open(root).length === 1, "the watch");
        writeFileSync(file, "22");
        // The next run starts after this and reads the edit. The event comes later.
        w.dropRun();
        if (run) w.add(file, true);
        fake.open(root)[0].emit("a.ts");
        await new Promise((r) => setTimeout(r, 0));
        expect(changes).toEqual([]);
        writeFileSync(file, "333");
        fake.open(root)[0].emit("a.ts");
        expect(changes).toEqual([file]);
      } finally {
        w.close();
      }
    });

    test("a tsconfig.json deleted before the drop is a change once it is back", async () => {
      const root = temp();
      const tsconfig = join(root, "tsconfig.json");
      writeFileSync(tsconfig, "{}");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(tsconfig, true, true);
        await until(() => fake.open(root).length === 1, "the watch");
        rmSync(tsconfig);
        // The next run does not find it, so it does not report it.
        w.dropRun();
        fake.open(root)[0].emit("tsconfig.json");
        expect(changes).toEqual([]);
        writeFileSync(tsconfig, "{}");
        fake.open(root)[0].emit("tsconfig.json");
        expect(changes).toEqual([tsconfig]);
      } finally {
        w.close();
      }
    });

    test.skipIf(process.platform === "win32")(
      "the target of a link that took a given file's place before the drop is watched",
      async () => {
        const root = temp();
        const [config, shared] = [join(root, "config"), join(root, "shared")];
        mkdirSync(config);
        mkdirSync(shared);
        const [file, target] = [join(config, "a.json"), join(shared, "b.json")];
        writeFileSync(file, "1");
        writeFileSync(target, "22");
        const fake = fakeWatch();
        const { w, changes } = start({ platform: "linux", watch: fake.watch });
        try {
          w.add(file);
          await until(() => fake.open(config).length === 1, "the watch");
          rmSync(file);
          symlinkSync("../shared/b.json", file);
          w.dropRun();
          fake.open(config)[0].emit("a.json");
          expect(changes).toEqual([]);
          await until(() => fake.open(shared).length === 1, "the target's watch");
          writeFileSync(target, "333");
          fake.open(shared)[0].emit("b.json");
          expect(changes).toEqual([file]);
        } finally {
          w.close();
        }
      },
    );

    test("drops a file only the imports wanted, and the watch on its folder a run later", async () => {
      const root = temp();
      const [gen, src] = [join(root, "gen"), join(root, "src")];
      mkdirSync(gen);
      mkdirSync(src);
      const [dep, main] = [join(gen, "dep.ts"), join(src, "main.ts")];
      writeFileSync(dep, "1");
      writeFileSync(main, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(main);
        w.add(dep, true);
        await until(() => fake.open(gen).length === 1 && fake.open(src).length === 1, "watches");
        const [old] = fake.open(gen);
        w.dropRun();
        writeFileSync(dep, "22");
        old.emit("dep.ts");
        await new Promise((r) => setTimeout(r, 100));
        // Kept for the next run, which likely imports it again.
        expect(old.closed).toBe(false);
        w.dropRun();
        await until(() => old.closed, "the folder's watch to close");
        expect(fake.open(src)).toHaveLength(1);
        writeFileSync(main, "22");
        fake.open(src)[0].emit("main.ts");
        expect(changes).toEqual([main]);
      } finally {
        w.close();
      }
    });

    test.each([
      ["given only", [false]],
      ["given, then imported", [false, true]],
      ["imported, then given", [true, false]],
    ] as const)("keeps a file %s", async (_, runs) => {
      const root = temp();
      const file = join(root, "a.ts");
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        for (const run of runs) w.add(file, run);
        await until(() => fake.open(root).length === 1, "the watch");
        w.dropRun();
        await new Promise((r) => setTimeout(r, 100));
        writeFileSync(file, "22");
        fake.open(root)[0].emit("a.ts");
        expect(changes).toEqual([file]);
      } finally {
        w.close();
      }
    });

    test("keeps a walked file the imports also wanted", async () => {
      const root = temp();
      const conf = join(root, "conf");
      mkdirSync(conf);
      const file = join(conf, "a.json");
      writeFileSync(file, "1");
      const fake = fakeWatch();
      const { w, changes, debug } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(file, true);
        w.addRoot(conf, Infinity);
        await until(() => fake.open(conf).length === 1, "the watch");
        w.dropRun();
        await new Promise((r) => setTimeout(r, 100));
        writeFileSync(file, "22");
        fake.open(conf)[0].emit("a.json");
        expect(changes).toEqual([file]);
        // Kept, not dropped and found again by the walk.
        expect(debug.filter((l) => l === `watch ${file}`)).toHaveLength(1);
      } finally {
        w.close();
      }
    });

    test.skipIf(process.platform === "win32")(
      "keeps the target of a walked link, also when the imports wanted it",
      async () => {
        const root = temp();
        const [config, shared] = [join(root, "config"), join(root, "shared")];
        mkdirSync(config);
        mkdirSync(shared);
        const target = join(shared, "a.json");
        writeFileSync(target, "1");
        const link = join(config, "current.json");
        symlinkSync("../shared/a.json", link);
        const fake = fakeWatch();
        const { w, changes } = start({ platform: "linux", watch: fake.watch });
        try {
          w.addRoot(config, Infinity);
          w.add(target, true);
          await until(() => fake.open(shared).length === 1, "the target's watch");
          w.dropRun();
          await new Promise((r) => setTimeout(r, 100));
          writeFileSync(target, "22");
          fake.open(shared)[0].emit("a.json");
          // Under the link again, as before the imports wanted it.
          expect(changes).toEqual([link]);
        } finally {
          w.close();
        }
      },
    );

    test.skipIf(process.platform === "win32")(
      "a given link drops its old target when it points elsewhere",
      async () => {
        const root = temp();
        const [config, shared] = [join(root, "config"), join(root, "shared")];
        mkdirSync(config);
        mkdirSync(shared);
        const [a, b] = [join(shared, "a.json"), join(shared, "b.json")];
        writeFileSync(a, "1");
        writeFileSync(b, "1");
        const link = join(config, "current.json");
        symlinkSync("../shared/a.json", link);
        const fake = fakeWatch();
        const { w, changes, debug } = start({ platform: "linux", watch: fake.watch });
        try {
          w.add(link);
          expect(debug).toContain(`watch ${a}`);
          await until(() => fake.open(shared).length === 1, "the target's watch");
          rmSync(link);
          symlinkSync("../shared/b.json", link);
          fake.open(config)[0].emit("current.json");
          expect(changes).toEqual([link]);
          writeFileSync(a, "22");
          fake.open(shared)[0].emit("a.json");
          expect(changes).toEqual([link]);
          writeFileSync(b, "22");
          fake.open(shared)[0].emit("b.json");
          expect(changes).toEqual([link, link]);
        } finally {
          w.close();
        }
      },
    );

    test("Linux: deleting the folder of a file the next run imports again is a change", async () => {
      const root = temp();
      const [cfg, src] = [join(root, "cfg"), join(root, "src")];
      mkdirSync(cfg);
      mkdirSync(src);
      const [opt, main] = [join(cfg, "opt.ts"), join(src, "main.ts")];
      writeFileSync(opt, "1");
      writeFileSync(main, "1");
      const fake = fakeWatch();
      const { w, changes } = start({ platform: "linux", watch: fake.watch });
      try {
        w.add(main);
        w.add(opt, true);
        await until(() => fake.open(cfg).length === 1, "the folder's watch");
        w.dropRun();
        // The next run starts, then reports the file.
        await new Promise((r) => setTimeout(r, 60));
        w.add(opt, true);
        rmSync(cfg, { recursive: true });
        for (const h of fake.open(cfg)) h.emit("opt.ts");
        await new Promise((r) => setTimeout(r, 100));
        expect(changes).toEqual([opt]);
      } finally {
        w.close();
      }
    });

    test.skipIf(process.platform === "win32")(
      "macOS: an edit to a link's target, then a rerun, is one change",
      async () => {
        const root = temp();
        const [config, shared, lib] = ["config", "shared", "lib"].map((d) => join(root, d));
        for (const d of [config, shared, lib]) mkdirSync(d);
        const target = join(shared, "a.json");
        writeFileSync(target, "1");
        const link = join(config, "current.json");
        symlinkSync("../shared/a.json", link);
        const dep = join(lib, "dep.ts");
        writeFileSync(dep, "1");
        const fake = fakeWatch();
        const { w, changes } = start({ platform: "darwin", watch: fake.watch });
        try {
          w.add(link);
          w.add(dep, true);
          await until(
            () => fake.open(shared).length === 1 && fake.open(lib).length === 1,
            "watches",
          );
          await new Promise((r) => setTimeout(r, 400));
          writeFileSync(target, "22");
          fake.open(shared)[0].emit("a.json");
          expect(changes).toEqual([link]);
          w.dropRun();
          await new Promise((r) => setTimeout(r, 60));
          w.add(dep, true);
          // Past the look at every file that follows a restart of the FSEvents stream.
          await new Promise((r) => setTimeout(r, 400));
          expect(changes).toEqual([link]);
        } finally {
          w.close();
        }
      },
    );

    test.skipIf(process.platform === "win32")(
      "macOS: an edit to a link's target is not seen again when a new watch opens",
      async () => {
        const root = temp();
        const [config, shared, later] = ["config", "shared", "later"].map((d) => join(root, d));
        for (const d of [config, shared, later]) mkdirSync(d);
        const target = join(shared, "a.json");
        writeFileSync(target, "1");
        const link = join(config, "current.json");
        symlinkSync("../shared/a.json", link);
        const fake = fakeWatch();
        const { w, changes } = start({ platform: "darwin", watch: fake.watch });
        try {
          w.add(link);
          await until(() => fake.open(shared).length === 1, "the target's watch");
          await new Promise((r) => setTimeout(r, 400));
          writeFileSync(target, "22");
          fake.open(shared)[0].emit("a.json");
          expect(changes).toEqual([link]);
          w.add(join(later, "b.ts"));
          await until(() => fake.open(later).length === 1, "the new watch");
          await new Promise((r) => setTimeout(r, 400));
          expect(changes).toEqual([link]);
        } finally {
          w.close();
        }
      },
    );

    test("--poll: a dropped file is no longer polled", async () => {
      const root = temp();
      const [dep, main] = [join(root, "dep.ts"), join(root, "main.ts")];
      writeFileSync(dep, "1");
      writeFileSync(main, "1");
      const { w, changes } = start({ poll: 20 });
      try {
        w.add(main);
        w.add(dep, true);
        writeFileSync(dep, "22");
        await until(() => changes.includes(dep), "a change while it is polled");
        w.dropRun();
        writeFileSync(dep, "333");
        await new Promise((r) => setTimeout(r, 300));
        writeFileSync(main, "22");
        await until(() => changes.includes(main), "a change in the kept file");
        expect(changes).toEqual([dep, main]);
      } finally {
        w.close();
      }
    });
  });
});

describe("names for a tool that embeds the watcher (issue #871)", () => {
  test("oxnode's own", () => {
    expect(namesFor()).toBe(DEFAULT_NAMES);
    expect(namesFor("oxnode watch")).toBe(DEFAULT_NAMES);
    expect(usage()).toBe(
      "Usage: oxnode watch [options] [node options] [--] <entry> [script args...]",
    );
    expect(help()).toMatch(/^Usage: oxnode watch /);
    expect(
      help().endsWith("\n\n`oxnode --watch <entry>` still runs Node.js' own watch mode.\n"),
    ).toBe(true);
  });

  test("the help says what a glob call watches", () => {
    const text = help().replace(/\s+/g, " ");
    expect(text).toContain("node_modules is not watched unless --include or a glob call names it.");
    expect(text).toMatch(/Watched: [^.]*files an import\.meta\.glob call matches/);
  });

  test("another tool's", () => {
    const vpx = namesFor("vpx watch");
    expect(vpx).toEqual({ name: "vpx watch", label: "vpx", nodeWatch: null });
    const text = help(vpx);
    expect(text).toMatch(/^Usage: vpx watch \[options\]/);
    expect(text.match(/^ {2}vpx watch /gm)).toHaveLength(3);
    expect(text).not.toMatch(/oxnode watch|oxnode --watch|own watch mode/);
    expect(text.endsWith("--clear-screen=false ./src/index.ts\n")).toBe(true);
  });

  test("the log tag", () => {
    const tty = process.stdout.isTTY;
    process.stdout.isTTY = false;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    let lines: unknown[];
    try {
      createLog("vpx")("hi");
    } finally {
      lines = write.mock.calls.map((call) => call[0]);
      write.mockRestore();
      process.stdout.isTTY = tty;
    }
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\d\d:\d\d:\d\d \[vpx\] hi\n$/);
  });
});
