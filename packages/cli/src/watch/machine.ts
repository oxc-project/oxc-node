/**
 * The restart lifecycle of `oxnode watch`, as a pure reducer. The caller runs the effects
 * (spawn, kill, timers, output) and feeds back what happens as events.
 */

interface Change {
  path: string;
  /** Whether the change still holds, for one that can be undone. Absent, it holds for good. */
  still?: () => boolean;
  /** The one before it. A linked list: adding to it copies nothing, however many changes wait. */
  prev?: Change;
}

interface Debounce {
  /** When it ends at the latest. */
  until: number;
  /** Whether one of the changes cannot be undone. Kept here, so that no change scans the others. */
  lasting: boolean;
  /** The newest change. */
  last: Change;
}

export type State =
  | { k: "idle"; debounce?: Debounce }
  | { k: "running"; debounce?: Debounce }
  | {
      k: "stopping";
      after: "restart" | "exit";
      firstSig?: NodeJS.Signals;
      firstSigAt?: number;
    }
  | { k: "done" };

export type Event =
  | { t: "start" }
  /** `still`: whether a change that can be undone still holds; without it, it does. */
  | { t: "change"; path: string; now: number; still?: () => boolean }
  /** `movedAt`: when, if a look just now reported changes that no event had yet. */
  | { t: "debounceFired"; movedAt?: number }
  | { t: "enter" }
  /** The app exited. After a rerun stopped it, what it had started is gone too: command.ts waits for that. */
  | { t: "childExit"; code: number | null; signal: string | null }
  | { t: "killTimeout" }
  | { t: "signal"; sig: NodeJS.Signals; now: number }
  | { t: "spawnError"; err: string };

export type Effect =
  | { e: "spawn" }
  | { e: "kill"; sig: string }
  | { e: "killTree" }
  | { e: "clearScreen" }
  | { e: "log"; msg: string }
  | { e: "startTimer"; id: "debounce" | "kill"; ms: number }
  | { e: "clearTimer"; id: "debounce" | "kill" }
  | { e: "forwardSignal"; sig: NodeJS.Signals }
  | { e: "exit"; code: number };

export interface MachineConfig {
  killSignal: string;
  killTimeout: number;
  clear: boolean;
  /** Whether Return reruns, for the hint in the messages. */
  enter?: boolean;
}

export const DEBOUNCE_MS = 100;
/** The debounce ends this long after the first change that cannot be undone, at the latest. */
export const DEBOUNCE_CAP_MS = 500;
/**
 * The limit while every change can be undone, from the first one: a script may take seconds to
 * empty and refill a folder. It is finite, so that an app that never stops doing so still restarts.
 */
export const DEBOUNCE_UNDO_CAP_MS = 5000;
/** A second SIGINT counts as a second press only after this long; sooner, it is npm forwarding. */
export const SECOND_PRESS_MS = 500;

const ms = (n: number) => (n >= 1000 && n % 1000 === 0 ? `${n / 1000}s` : `${n}ms`);

function exitReason(code: number | null, signal: string | null): string {
  if (signal) return `killed by ${signal}`;
  return code ? `exited with code ${code}` : "completed";
}

function trigger(
  s: State,
  reason: string,
  cfg: MachineConfig,
): { state: State; effects: Effect[] } {
  const clear: Effect[] = cfg.clear ? [{ e: "clearScreen" }] : [];
  if (s.k === "idle") {
    return {
      state: { k: "running" },
      effects: [...clear, { e: "log", msg: `${reason}, rerunning` }, { e: "spawn" }],
    };
  }
  // running
  const effects: Effect[] = [...clear, { e: "log", msg: `${reason}, restarting` }];
  if (cfg.killTimeout === 0) {
    effects.push({ e: "killTree" });
  } else {
    effects.push(
      { e: "kill", sig: cfg.killSignal },
      { e: "startTimer", id: "kill", ms: cfg.killTimeout },
    );
  }
  return { state: { k: "stopping", after: "restart" }, effects };
}

/** Whether the debounce waits only for changes that can be undone, so that a look before it ends helps. */
export function mayBeUndone(s: State): boolean {
  return "debounce" in s && s.debounce !== undefined && !s.debounce.lasting;
}

export function step(s: State, ev: Event, cfg: MachineConfig): { state: State; effects: Effect[] } {
  const same = { state: s, effects: [] as Effect[] };
  const hint = cfg.enter ? " (Enter to rerun)" : "";
  if (s.k === "done") return same;

  if (ev.t === "spawnError") {
    return {
      state: { k: "done" },
      effects: [
        { e: "clearTimer", id: "kill" },
        { e: "log", msg: `cannot start: ${ev.err}` },
        { e: "exit", code: 1 },
      ],
    };
  }

  switch (s.k) {
    case "idle":
    case "running":
      switch (ev.t) {
        case "start":
          if (s.k !== "idle") return same;
          return {
            state: { k: "running" },
            effects: [{ e: "log", msg: `watching for changes${hint}` }, { e: "spawn" }],
          };
        case "change": {
          const { path, still, now } = ev;
          const db = s.debounce ?? { until: now + DEBOUNCE_UNDO_CAP_MS, lasting: false };
          // Only the first change that cannot be undone brings the end closer: neither it nor more
          // of them may extend the wait.
          const first = !still && !db.lasting;
          const until = first ? Math.min(db.until, now + DEBOUNCE_CAP_MS) : db.until;
          const left = Math.max(0, until - now);
          const last: Change = { path, still, prev: s.debounce?.last };
          return {
            state: { ...s, debounce: { until, lasting: db.lasting || !still, last } },
            effects: [{ e: "startTimer", id: "debounce", ms: Math.min(DEBOUNCE_MS, left) }],
          };
        }
        case "debounceFired": {
          const db = s.debounce;
          if (!db) return same;
          const changes: Change[] = [];
          for (let c: Change | undefined = db.last; c; c = c.prev) changes.push(c);
          // A script that empties a folder it lists and fills it again changes nothing. Of the
          // changes under one path, one that holds is enough: two links to a file share a path.
          const holds = new Map<string, boolean>();
          // Oldest first: the message names the first path that holds.
          for (const { path, still } of changes.reverse()) {
            holds.set(path, holds.get(path) || (still?.() ?? true));
          }
          const left = [...holds.keys()].filter((path) => holds.get(path));
          const { movedAt } = ev;
          const stop: Effect[] = movedAt === undefined ? [] : [{ e: "clearTimer", id: "debounce" }];
          if (left.length === 0) return { state: { ...s, debounce: undefined }, effects: stop };
          // It may be at it still: wait on, or it would be stopped with the folder half empty. The
          // changes just reported started the timer again.
          const early = movedAt !== undefined && movedAt < db.until;
          if (early && mayBeUndone(s)) return same;
          const more = left.length > 1 ? ` (+${left.length - 1} more)` : "";
          const r = trigger(s, `change in ${left[0]}${more}`, cfg);
          return { ...r, effects: [...stop, ...r.effects] };
        }
        case "enter": {
          const r = trigger(s, "Enter", cfg);
          return s.debounce
            ? { ...r, effects: [{ e: "clearTimer", id: "debounce" }, ...r.effects] }
            : r;
        }
        case "childExit": {
          if (s.k !== "running") return same;
          const lastExit = exitReason(ev.code, ev.signal);
          return {
            state: { k: "idle", debounce: s.debounce },
            effects: [{ e: "log", msg: `${lastExit} — waiting for changes${hint}` }],
          };
        }
        case "signal": {
          if (s.k === "idle") return { state: { k: "done" }, effects: [{ e: "exit", code: 0 }] };
          // An app that gets the signal first can exit before `killTree` finds what it started.
          const stop: Effect[] =
            cfg.killTimeout === 0
              ? [{ e: "killTree" }]
              : [
                  { e: "forwardSignal", sig: ev.sig },
                  { e: "startTimer", id: "kill", ms: cfg.killTimeout },
                ];
          return {
            state: { k: "stopping", after: "exit", firstSig: ev.sig, firstSigAt: ev.now },
            effects: [{ e: "clearTimer", id: "debounce" }, ...stop],
          };
        }
        default:
          return same;
      }

    case "stopping":
      switch (ev.t) {
        case "change":
          // Merged: the next run loads the new files anyway.
          return same;
        case "enter":
          return { state: s, effects: [{ e: "log", msg: "force killing" }, { e: "killTree" }] };
        case "killTimeout":
          return {
            state: s,
            effects: [
              { e: "log", msg: `still running after ${ms(cfg.killTimeout)}, force killing` },
              { e: "killTree" },
            ],
          };
        case "childExit":
          if (s.after === "restart") {
            return {
              state: { k: "running" },
              effects: [{ e: "clearTimer", id: "kill" }, { e: "spawn" }],
            };
          }
          return {
            state: { k: "done" },
            effects: [
              { e: "clearTimer", id: "kill" },
              { e: "exit", code: ev.code ?? 0 },
            ],
          };
        case "signal": {
          if (s.after === "restart") {
            return {
              state: { ...s, after: "exit", firstSig: ev.sig, firstSigAt: ev.now },
              effects: [{ e: "forwardSignal", sig: ev.sig }],
            };
          }
          const since = ev.now - (s.firstSigAt ?? ev.now);
          if (ev.sig === "SIGINT" && since > SECOND_PRESS_MS) {
            return { state: s, effects: [{ e: "log", msg: "force killing" }, { e: "killTree" }] };
          }
          // The same signal again within the window is npm forwarding what the group already got.
          if (ev.sig === s.firstSig && since <= SECOND_PRESS_MS) return same;
          return { state: s, effects: [{ e: "forwardSignal", sig: ev.sig }] };
        }
        default:
          return same;
      }
  }
}
