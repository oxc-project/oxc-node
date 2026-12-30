import { describe, expect, test } from "vitest";

import { step, type Effect, type Event, type State } from "../../cli/src/watch/machine.js";

const cfg = { killSignal: "SIGTERM", killTimeout: 5000, clear: true, enter: true };

/** Feeds events in order and returns the final state plus every effect. */
function run(events: Event[], from: State = { k: "idle" }, c = cfg) {
  let state = from;
  const effects: Effect[] = [];
  for (const ev of events) {
    const r = step(state, ev, c);
    state = r.state;
    effects.push(...r.effects);
  }
  return { state, effects };
}

const running = (): State => ({ k: "running" });
const stopping = (after: "restart" | "exit", firstSigAt?: number): State => ({
  k: "stopping",
  after,
  ...(firstSigAt === undefined ? {} : { firstSig: "SIGINT" as const, firstSigAt }),
});
const count = (effects: Effect[], e: Effect["e"]) => effects.filter((x) => x.e === e).length;

describe("step", () => {
  test("start spawns once and says it is watching", () => {
    expect(step({ k: "idle" }, { t: "start" }, cfg)).toEqual({
      state: { k: "running" },
      effects: [{ e: "log", msg: "watching for changes (Enter to rerun)" }, { e: "spawn" }],
    });
    expect(step({ k: "idle" }, { t: "start" }, { ...cfg, enter: false }).effects[0]).toEqual({
      e: "log",
      msg: "watching for changes",
    });
  });

  test("idle + trigger: clear, reason, spawn", () => {
    expect(run([{ t: "enter" }])).toEqual({
      state: { k: "running" },
      effects: [{ e: "clearScreen" }, { e: "log", msg: "Enter, rerunning" }, { e: "spawn" }],
    });
    expect(run([{ t: "enter" }], { k: "idle" }, { ...cfg, clear: false }).effects).toEqual([
      { e: "log", msg: "Enter, rerunning" },
      { e: "spawn" },
    ]);
  });

  test("running + trigger: clear, reason, kill, kill timer", () => {
    const r = run([{ t: "change", path: "./a.ts", now: 0 }, { t: "debounceFired" }], running());
    expect(r.state).toEqual(stopping("restart"));
    expect(r.effects).toEqual([
      { e: "startTimer", id: "debounce", ms: 100 },
      { e: "clearScreen" },
      { e: "log", msg: "change in ./a.ts, restarting" },
      { e: "kill", sig: "SIGTERM" },
      { e: "startTimer", id: "kill", ms: 5000 },
    ]);
  });

  test("running + trigger with killTimeout 0 kills the tree at once", () => {
    const r = run([{ t: "enter" }], running(), { ...cfg, killTimeout: 0 });
    expect(r.state).toEqual({ k: "stopping", after: "restart" });
    expect(r.effects.slice(-1)).toEqual([{ e: "killTree" }]);
    expect(count(r.effects, "kill")).toBe(0);
  });

  test("running + childExit: idle, with the reason", () => {
    expect(run([{ t: "childExit", code: 0, signal: null }], running()).effects).toEqual([
      { e: "log", msg: "completed — waiting for changes (Enter to rerun)" },
    ]);
    expect(run([{ t: "childExit", code: 1, signal: null }], running())).toEqual({
      state: { k: "idle", debounce: undefined },
      effects: [{ e: "log", msg: "exited with code 1 — waiting for changes (Enter to rerun)" }],
    });
    expect(run([{ t: "childExit", code: null, signal: "SIGSEGV" }], running()).effects).toEqual([
      { e: "log", msg: "killed by SIGSEGV — waiting for changes (Enter to rerun)" },
    ]);
  });

  test("crash, then a fix reruns from idle", () => {
    const r = run([
      { t: "start" },
      { t: "childExit", code: 1, signal: null },
      { t: "change", path: "./a.ts", now: 1000 },
      { t: "debounceFired" },
    ]);
    expect(r.state).toEqual({ k: "running" });
    expect(r.effects.slice(-3)).toEqual([
      { e: "clearScreen" },
      { e: "log", msg: "change in ./a.ts, rerunning" },
      { e: "spawn" },
    ]);
  });

  test("debounce merges changes and names the first", () => {
    const r = run(
      [
        { t: "change", path: "./a.ts", now: 0 },
        { t: "change", path: "./b.ts", now: 30 },
        { t: "change", path: "./a.ts", now: 60 },
        { t: "change", path: "./c.ts", now: 90 },
        { t: "debounceFired" },
      ],
      running(),
    );
    expect(r.effects.filter((e) => e.e === "startTimer" && e.id === "debounce")).toHaveLength(4);
    expect(r.effects).toContainEqual({ e: "log", msg: "change in ./a.ts (+2 more), restarting" });
  });

  test("debounce is capped at 500 ms after the first change", () => {
    const events: Event[] = [];
    for (let now = 0; now <= 480; now += 40) events.push({ t: "change", path: "./a.ts", now });
    const timers = run(events, running()).effects.flatMap((e) =>
      e.e === "startTimer" && e.id === "debounce" ? [e.ms] : [],
    );
    expect(timers[0]).toBe(100);
    // At 400 ms the next timer is the time left until 500 ms.
    expect(timers.at(-3)).toBe(100); // now = 400
    expect(timers.at(-2)).toBe(60); // now = 440
    expect(timers.at(-1)).toBe(20); // now = 480
  });

  test("a change undone before the debounce ends does not restart", () => {
    let there = false;
    const still = () => !there;
    const gone: Event = { t: "change", path: "./a.ts", now: 0, still };
    for (const from of [running(), { k: "idle" }] as State[]) {
      there = false;
      const waiting = run([gone, { ...gone, now: 30 }], from);
      there = true;
      const r = run([{ t: "debounceFired" }], waiting.state);
      expect(r).toEqual({ state: from, effects: [] });
      // The next change starts a wait of its own.
      there = false;
      expect(run([{ ...gone, now: 9000 }], r.state).effects).toEqual([
        { e: "startTimer", id: "debounce", ms: 100 },
      ]);
    }
  });

  test("the debounce drops only what was undone, and names what is left", () => {
    const change = (path: string, still?: boolean): Event => ({
      t: "change",
      path,
      now: 0,
      ...(still === undefined ? {} : { still: () => still }),
    });
    const restarts = (...events: Event[]) =>
      run([...events, { t: "debounceFired" }], running()).effects.flatMap((e) =>
        e.e === "log" ? [e.msg] : [],
      );
    expect(restarts(change("./a.ts", false), change("./b.ts", true), change("./c.ts"))).toEqual([
      "change in ./b.ts (+1 more), restarting",
    ]);
    // Two changes can share a path, as one name stands for all links to a file: one that holds is
    // enough, whichever came first.
    for (const holds of [
      [true, false],
      [false, true],
    ]) {
      expect(restarts(...holds.map((still) => change("./a.ts", still)))).toEqual([
        "change in ./a.ts, restarting",
      ]);
    }
    expect(restarts(change("./a.ts", false), change("./a.ts", false))).toEqual([]);
    // An edit of a loaded file is not undone by what happens to the file before or after it.
    for (const events of [
      [change("./a.ts"), change("./a.ts", false)],
      [change("./a.ts", false), change("./a.ts")],
      [change("./a.ts", false), change("./a.ts"), change("./a.ts", false)],
    ]) {
      expect(restarts(...events)).toEqual(["change in ./a.ts, restarting"]);
    }
  });

  test("a debounce that ends while files still come and go waits on, up to the cap", () => {
    const still = () => true;
    const gone = (path: string, now: number, holds = still): Event => ({
      t: "change",
      path,
      now,
      still: holds,
    });
    const timer = (ms: number): Effect => ({ e: "startTimer", id: "debounce", ms });
    // A look when the debounce ends reports what it finds, which starts the timer again.
    const look = (now: number): Event[] => [
      gone(`./${now}.ts`, now),
      { t: "debounceFired", movedAt: now },
    ];
    const r = run([gone("./a.ts", 0), ...look(100), ...look(600), ...look(4920)], running());
    expect(r.effects).toEqual([timer(100), timer(100), timer(100), timer(80)]);
    expect(r.state.k).toBe("running");
    // Quiet at last, or at the cap: what is still wrong restarts.
    const restarted = { e: "log", msg: "change in ./a.ts (+3 more), restarting" };
    expect(run([{ t: "debounceFired" }], r.state).effects).toContainEqual(restarted);
    const cap = run([gone("./100.ts", 5000), { t: "debounceFired", movedAt: 5000 }], r.state);
    expect(cap.effects).toContainEqual(restarted);
    expect(cap.effects).toContainEqual({ e: "clearTimer", id: "debounce" });

    // An edit of a loaded file does not wait for them.
    const edit: Event = { t: "change", path: "./b.ts", now: 0 };
    expect(run([edit, ...look(100)], running()).state).toEqual(stopping("restart"));
    // Nor is there anything to wait for once the files are as listed.
    const undone = [0, 100].map((now) => gone("./a.ts", now, () => false));
    const none = run([...undone, { t: "debounceFired", movedAt: 100 }]);
    expect(none.state).toEqual({ k: "idle" });
    expect(none.effects).toEqual([timer(100), timer(100), { e: "clearTimer", id: "debounce" }]);
  });

  test("an edit made while files come and go restarts 500 ms later at most", () => {
    const events: Event[] = [];
    for (let now = 0; now <= 1480; now += 40) {
      events.push({ t: "change", path: "./a.ts", now, still: () => true });
      if (now === 1000) events.push({ t: "change", path: "./b.ts", now });
    }
    const timers = run(events, running()).effects.flatMap((e) =>
      e.e === "startTimer" && e.id === "debounce" ? [e.ms] : [],
    );
    // Until 1400 ms there is time for a whole wait. The edit was at 1000 ms.
    expect(timers.slice(0, -2)).toEqual(timers.slice(0, -2).map(() => 100));
    expect(timers.slice(-2)).toEqual([60, 20]);
  });

  test("an edit late in the wait for files that come and go does not extend it past 5 s", () => {
    const still = () => true;
    const waiting = run([{ t: "change", path: "./a.ts", now: 0, still }], running());
    const edit: Event = { t: "change", path: "./b.ts", now: 4950 };
    expect(run([edit], waiting.state).effects).toEqual([
      { e: "startTimer", id: "debounce", ms: 50 },
    ]);
  });

  test("a change takes no longer the more changes wait already", () => {
    const still = () => true;
    const half = 50_000;
    const start = performance.now();
    let state = running();
    for (let i = 0; i < 2 * half; i++) {
      // Files of a glob, then edits of loaded files.
      const change: Event = { t: "change", path: `./${i}.ts`, now: 0 };
      state = step(state, i < half ? { ...change, still } : change, cfg).state;
    }
    const { effects } = step(state, { t: "debounceFired" }, cfg);
    // About 1 s under QEMU and far less elsewhere, but many seconds when each change copies or
    // scans those before it.
    expect(performance.now() - start).toBeLessThan(6000);
    expect(effects).toContainEqual({
      e: "log",
      msg: `change in ./0.ts (+${2 * half - 1} more), restarting`,
    });
  });

  test("a stale debounceFired does nothing", () => {
    expect(run([{ t: "debounceFired" }], running())).toEqual({ state: running(), effects: [] });
  });

  test("Enter skips the debounce", () => {
    const r = run([{ t: "change", path: "./a.ts", now: 0 }, { t: "enter" }], running());
    expect(r.effects).toEqual([
      { e: "startTimer", id: "debounce", ms: 100 },
      { e: "clearTimer", id: "debounce" },
      { e: "clearScreen" },
      { e: "log", msg: "Enter, restarting" },
      { e: "kill", sig: "SIGTERM" },
      { e: "startTimer", id: "kill", ms: 5000 },
    ]);
  });

  test("3 changes while stopping give 1 spawn and no second clear", () => {
    const r = run(
      [
        { t: "change", path: "./a.ts", now: 200 },
        { t: "change", path: "./b.ts", now: 210 },
        { t: "change", path: "./c.ts", now: 220 },
        { t: "childExit", code: null, signal: "SIGTERM" },
      ],
      stopping("restart"),
    );
    expect(r.state).toEqual({ k: "running" });
    expect(r.effects).toEqual([{ e: "clearTimer", id: "kill" }, { e: "spawn" }]);
  });

  test("stopping(restart) + change does nothing: the restart loads it anyway", () => {
    expect(run([{ t: "change", path: "./a.ts", now: 0 }], stopping("restart"))).toEqual({
      state: stopping("restart"),
      effects: [],
    });
  });

  test("Enter while stopping force kills", () => {
    for (const after of ["restart", "exit"] as const) {
      const r = run([{ t: "enter" }], stopping(after, after === "exit" ? 0 : undefined));
      expect(r.state).toMatchObject({ k: "stopping", after });
      expect(r.effects).toEqual([{ e: "log", msg: "force killing" }, { e: "killTree" }]);
    }
  });

  test("the kill timeout force kills", () => {
    const r = run([{ t: "killTimeout" }], stopping("restart"));
    expect(r.state).toEqual(stopping("restart"));
    expect(r.effects).toEqual([
      { e: "log", msg: "still running after 5s, force killing" },
      { e: "killTree" },
    ]);
    expect(
      run([{ t: "killTimeout" }], stopping("restart"), { ...cfg, killTimeout: 300 }).effects[0],
    ).toEqual({ e: "log", msg: "still running after 300ms, force killing" });
  });

  test("a stale kill timeout does nothing", () => {
    expect(run([{ t: "killTimeout" }], running()).effects).toEqual([]);
    expect(run([{ t: "killTimeout" }], { k: "idle" }).effects).toEqual([]);
  });

  test("running + signal: forward it and start the kill timer", () => {
    const r = run([{ t: "signal", sig: "SIGINT", now: 1000 }], running());
    expect(r.state).toEqual({
      k: "stopping",
      after: "exit",
      firstSig: "SIGINT",
      firstSigAt: 1000,
    });
    expect(r.effects).toEqual([
      { e: "clearTimer", id: "debounce" },
      { e: "forwardSignal", sig: "SIGINT" },
      { e: "startTimer", id: "kill", ms: 5000 },
    ]);
  });

  test("stopping(restart) + signal becomes stopping(exit)", () => {
    const r = run([{ t: "signal", sig: "SIGTERM", now: 7 }], stopping("restart"));
    expect(r.state).toMatchObject({ after: "exit", firstSig: "SIGTERM", firstSigAt: 7 });
    expect(r.effects).toEqual([{ e: "forwardSignal", sig: "SIGTERM" }]);
  });

  test("running + signal with killTimeout 0 kills the tree at once", () => {
    const r = run([{ t: "signal", sig: "SIGINT", now: 1000 }], running(), {
      ...cfg,
      killTimeout: 0,
    });
    expect(r.state).toMatchObject({ k: "stopping", after: "exit" });
    expect(r.effects).toEqual([{ e: "clearTimer", id: "debounce" }, { e: "killTree" }]);
  });

  test("npm's duplicate SIGINT within 500 ms is ignored", () => {
    const r = run(
      [
        { t: "signal", sig: "SIGINT", now: 1000 },
        { t: "signal", sig: "SIGINT", now: 1003 },
      ],
      running(),
    );
    expect(count(r.effects, "forwardSignal")).toBe(1);
    expect(count(r.effects, "killTree")).toBe(0);
  });

  test("a second press more than 500 ms later kills the tree", () => {
    const r = run(
      [
        { t: "signal", sig: "SIGINT", now: 1000 },
        { t: "signal", sig: "SIGINT", now: 1600 },
      ],
      running(),
    );
    expect(r.state).toMatchObject({ k: "stopping", after: "exit" });
    expect(r.effects.slice(-2)).toEqual([{ e: "log", msg: "force killing" }, { e: "killTree" }]);
  });

  test("a different signal is still forwarded", () => {
    const r = run(
      [
        { t: "signal", sig: "SIGINT", now: 1000 },
        { t: "signal", sig: "SIGTERM", now: 1100 },
      ],
      running(),
    );
    expect(r.effects.filter((e) => e.e === "forwardSignal")).toEqual([
      { e: "forwardSignal", sig: "SIGINT" },
      { e: "forwardSignal", sig: "SIGTERM" },
    ]);
  });

  test("exit codes after a user stop", () => {
    expect(run([{ t: "childExit", code: 7, signal: null }], stopping("exit", 0))).toEqual({
      state: { k: "done" },
      effects: [
        { e: "clearTimer", id: "kill" },
        { e: "exit", code: 7 },
      ],
    });
    // Killed by the signal: 0, as tsx and Node.js do, so npm prints no error.
    expect(
      run([{ t: "childExit", code: null, signal: "SIGINT" }], stopping("exit", 0)).effects,
    ).toContainEqual({
      e: "exit",
      code: 0,
    });
  });

  test("idle + signal exits 0", () => {
    expect(run([{ t: "signal", sig: "SIGINT", now: 0 }])).toEqual({
      state: { k: "done" },
      effects: [{ e: "exit", code: 0 }],
    });
  });

  test("a spawn error exits 1 from any state", () => {
    for (const from of [{ k: "idle" }, running(), stopping("restart")] as State[]) {
      const r = run([{ t: "spawnError", err: "spawn ENOENT" }], from);
      expect(r.state).toEqual({ k: "done" });
      expect(r.effects.slice(-2)).toEqual([
        { e: "log", msg: "cannot start: spawn ENOENT" },
        { e: "exit", code: 1 },
      ]);
    }
  });

  test("done ignores everything", () => {
    for (const ev of [
      { t: "start" },
      { t: "enter" },
      { t: "signal", sig: "SIGINT", now: 0 },
      { t: "childExit", code: 0, signal: null },
    ] as Event[]) {
      expect(step({ k: "done" }, ev, cfg)).toEqual({ state: { k: "done" }, effects: [] });
    }
  });
});
