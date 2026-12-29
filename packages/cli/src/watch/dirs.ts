import {
  existsSync,
  lstatSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  statSync,
  unwatchFile,
  watch,
  watchFile,
  type BigIntStats,
  type FSWatcher,
} from "node:fs";
import path from "node:path";

import { isDirOnDisk as isDir, type Matcher } from "./glob.js";

type Sig = { ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint } | null;

function isLink(p: string): boolean {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
}

function sigFrom(s: BigIntStats): Sig {
  return { ino: s.ino, size: s.size, mtimeNs: s.mtimeNs, ctimeNs: s.ctimeNs };
}

function sigOf(p: string): Sig {
  try {
    const s = statSync(p, { bigint: true });
    // A folder where a file was wanted (a literal --include): its walk sees what is in it.
    if (s.isDirectory()) return null;
    // A write to a device or a pipe, by any process, moves its times or its size and is no edit:
    // only another file in its place is a change. Not 0 for a time, as that is a whole second.
    if (!s.isFile()) return { ino: s.ino, size: 0n, mtimeNs: -1n, ctimeNs: -1n };
    return sigFrom(s);
  } catch {
    return null;
  }
}

/** The stat of a file, through a link: `null` when it is no file, or gone. */
function fileSigOf(p: string): Sig {
  try {
    const s = statSync(p, { bigint: true });
    return s.isFile() ? sigFrom(s) : null;
  } catch {
    return null;
  }
}

/** The stat of a file a walk or an event came across, taken when an owner first asks for it. */
type FileSig = () => Sig;

function onceSig(take: FileSig): FileSig {
  let sig: Sig | undefined;
  return () => (sig === undefined ? (sig = take()) : sig);
}

/** The path a link holds, made absolute. */
function pointsTo(link: string): string {
  const target = readlinkSync(link);
  const dir = path.dirname(link);
  const near = path.resolve(dir, target);
  // In a linked folder, `..` is the parent of the folder it points to.
  const far = path.resolve(realOf(dir) ?? dir, target);
  const real = realOf(path.dirname(near));
  return real !== undefined && real === realOf(path.dirname(far)) ? near : far;
}

/**
 * Where a link leads: `a -> b -> c -> file` gives the links `b` and `c`, and the end, `file`,
 * which may be missing. No end for a loop, or for a path that is no link.
 */
function linkChain(p: string): { hops: string[]; end?: string } {
  const hops: string[] = [];
  let cur = p;
  for (let n = 0; n < 32; n++) {
    try {
      cur = pointsTo(cur);
    } catch {
      break;
    }
    if (!isLink(cur)) return { hops, end: cur };
    hops.push(cur);
  }
  return { hops };
}

/** The stat of a link itself: it changes when the link is removed or pointed elsewhere. */
function linkSigOf(p: string): Sig {
  try {
    return sigFrom(lstatSync(p, { bigint: true }));
  } catch {
    return null;
  }
}

/**
 * Whether a file changed, from its stat before and after. `event`: an event named it, rather
 * than a look made without one.
 */
export function changed(prev: Sig, next: Sig, event = true): boolean {
  if (!prev || !next) return prev !== next;
  if (prev.ino !== next.ino || prev.size !== next.size || prev.mtimeNs !== next.mtimeNs) {
    return true;
  }
  // A hard link made to the file moves only the ctime, and so does an edit that keeps the size and
  // the mtime. An event names the file for the edit, not for the link.
  if (prev.ctimeNs !== next.ctimeNs) return event;
  // Nothing moved: FSEvents replays old events. With whole-second timestamps, though,
  // a same-size edit within the second looks the same, so after an event it still counts.
  return event && next.mtimeNs % 1_000_000_000n === 0n;
}

/**
 * Whether anything of a stat moved, the ctime alone too: a link may be another one now. A new link
 * can have the inode number and the mtime of the old one.
 */
function statMoved(prev: Sig, next: Sig): boolean {
  return changed(prev, next, false) || prev?.ctimeNs !== next?.ctimeNs;
}

export interface DirWatcherOptions {
  poll: number | false;
  platform: NodeJS.Platform;
  matcher: Pick<Matcher, "classify" | "pruneDir">;
  /**
   * `still` comes with a change to a file only a glob wants: whether the app's list is still wrong
   * about the file, or about a link to it. Without it, the change holds for good.
   */
  onChange(path: string, still?: () => boolean): void;
  debug(line: string): void;
  warn(msg: string): void;
  /** `fs.watch`, replaced in tests. */
  watch?: typeof watch;
  /**
   * How long a watch no longer needed stays open, in ms, so that it serves again if its folder is
   * wanted again. On macOS a close costs what an open does: 60 s there, 0 elsewhere.
   */
  linger?: number;
  /**
   * macOS without `poll`: how long after one look at every file the next one starts, in ms, for
   * the changes no event reports. 0 for none. 2 s there, 0 elsewhere.
   */
  lookEvery?: number;
}

/**
 * A glob the app reported, watched until the next `dropRun`. Only presence counts: a file that
 * appears in its roots is a change, and so is one that disappears; an edit is not. A link to a
 * file is there while its target is.
 */
export interface GlobWatch {
  /** Folders to walk. `depth` counts levels below `base`: 1 is the files in it. */
  roots: { base: string; depth: number }[];
  /** The files that existed when the app listed them. Without them, what the first walk finds. */
  files?: string[];
  /** Whether a file counts for the glob. */
  counts(file: string): boolean;
  /** Whether the walk skips a folder. */
  prune(absDir: string): boolean;
}

/** A glob of the current run, with the list of the module that reported it. */
interface RunGlob {
  glob: GlobWatch;
  /** The keys of the files the app listed; without `glob.files`, of those the first walk finds. */
  list: Set<string>;
}

/**
 * Whether a file a walk finds is a change: no, yes, or `"once"`, once for each state over two
 * runs ({@link DirWatcher}'s `#fireOnce`).
 */
type Fire = boolean | "once";

/**
 * What walks a root: the `--include` roots share one owner, and each glob the current run
 * reported is one. Each owner has its own rules for the folders it enters and the files it keeps.
 */
interface Owner {
  /**
   * A glob of the current run: `dropRun` drops its roots and walks. Its walk enters linked
   * folders, as the transform that listed the files does; the `--include` one does not.
   */
  run: boolean;
  /** Whether the walk skips a folder below one of the roots. */
  prune(absDir: string): boolean;
  /** A file or a link the walk came across. `sig` takes its stat, through the link. */
  found(file: string, fire: Fire, sig: FileSig, link: boolean): void;
}

interface Root {
  owner: Owner;
  base: string;
  depth: number;
  missing: boolean;
}

interface Entry {
  path: string;
  /** The name a change is reported under: a link, for a link's target. */
  shown: string;
  sig: Sig;
  /**
   * Wanted itself: for the whole session, by the current run's imports, or only by a glob the
   * run reported. For a glob only its presence counts, and that of its target if it is a link.
   */
  own?: "static" | "run" | "glob";
  /** The key of the file a link points to. */
  target?: string;
  /** The keys of the links between a link and its target, watched too, as the target is. */
  hops?: string[];
  /** For a link with a target: the link's own stat when it was followed. */
  linkSig?: Sig;
  /** It was there and is gone. */
  gone?: boolean;
  /** Gone, it stays for the next run until it is back: a run that does not find it cannot say. */
  keepGone?: boolean;
  /** The keys of the links a target is watched for. */
  links?: Set<string>;
}

interface WalkedDir {
  dir: string;
  /** The owners that walked this folder, each at its own level. */
  walks: { owner: Owner; level: number; depth: number }[];
}

interface Handle {
  w: FSWatcher;
  dir: string;
  /** The folder's identity when the watch was opened: a new one means the folder was replaced. */
  id: string | undefined;
  /** macOS: the folder's real path then. FSEvents watches it, so only a new one needs a new watch. */
  real?: string;
  /** Since when it is no longer needed: it closes once `linger` has passed. */
  idle?: number;
}

// The inode and the birth time: ext4 gives a folder made right after `rm -rf` the old inode number.
function idOf(dir: string): string | undefined {
  try {
    const s = statSync(dir, { bigint: true });
    return `${s.ino}:${s.birthtimeNs}`;
  } catch {
    return undefined;
  }
}

function realOf(dir: string): string | undefined {
  try {
    return realpathSync.native(dir);
  } catch {
    return undefined;
  }
}

/**
 * One non-recursive `fs.watch` per folder that holds a wanted file. A file whose folder does
 * not exist yet is watched at the nearest existing ancestor, one level deeper as folders appear.
 * `--include` roots and the roots of the globs the app reports are walked, and new folders in
 * them are walked as they appear.
 *
 * On macOS a folder's watch stays while the folder is replaced, and for `linger` once it is
 * missing or no longer needed: libuv's FSEvents stream watches the path, not the folder. Each open or close rebuilds
 * that one stream for every watched folder, which leaks memory for each of them (libuv#5283,
 * nodejs/node#67293) and loses events meanwhile (libuv#3866). Only a new real path, a link on
 * the way pointed elsewhere, opens it again.
 *
 * macOS may also drop events when it is busy, and libuv ignores its notice to scan again. So a
 * look at every file repeats there, `lookEvery` after the last one.
 */
export class DirWatcher {
  #o: DirWatcherOptions;
  #win: boolean;
  #mac: boolean;
  #linger: number;
  #lookEvery: number;
  #files = new Map<string, Entry>();
  #byDir = new Map<string, Set<string>>();
  // The `--include` roots, then those of the globs the current run reported.
  #roots: Root[] = [];
  #walked = new Map<string, WalkedDir>();
  // The owner of the `--include` roots.
  #static: Owner = {
    run: false,
    prune: (dir) => this.#o.matcher.pruneDir(dir),
    found: (file, fire, sig) => this.#found(file, fire, sig),
  };
  // The files a glob report found changed at once, for this run and the one before: a run that
  // finds the same again must not restart forever.
  #fired = new Set<string>();
  #firedBefore = new Set<string>();
  // The globs the current run reported. Two may count a file and disagree about it, as each module
  // listed its own at another time: then one of them is wrong whether the file is there or not.
  #globs: RunGlob[] = [];
  // Which of them come to the files in a folder, asked once for each folder: thousands of files
  // may change in a few of them.
  #reached = new Map<string, RunGlob[]>();
  #handles = new Map<string, Handle>();
  // The first missing folder below each placeholder watch: an event for it means "look again".
  #awaited = new Set<string>();
  // The folders of the files the last `dropRun` dropped, still watched for one run: the next run
  // likely imports them again, and on macOS each close and open restarts the FSEvents stream.
  #dropped: string[] = [];
  // Their stats then, so a change made before the new run reports them again is not lost.
  #droppedSigs = new Map<string, Sig>();
  // Set while dropRun runs: the folders of what it removes, also of a target released through a
  // dropped link.
  #dropping: Set<string> | undefined;
  // The folders no watch could be opened for in this run.
  #failed = new Set<string>();
  #warned = new Set<string>();
  #syncTimer: NodeJS.Timeout | undefined;
  #lingerTimer: NodeJS.Timeout | undefined;
  #pollTimer: NodeJS.Timeout | undefined;
  #settleTimer: NodeJS.Timeout | undefined;
  #closed = false;

  constructor(o: DirWatcherOptions) {
    this.#o = o;
    this.#win = o.platform === "win32";
    this.#mac = o.platform === "darwin";
    this.#linger = o.linger ?? (this.#mac ? 60_000 : 0);
    this.#lookEvery = o.lookEvery ?? (this.#mac ? 2_000 : 0);
    if (o.poll !== false) {
      // Polling sees new files only by walking again.
      this.#pollTimer = setInterval(() => this.#rewalk(), o.poll * 10);
    }
  }

  #key(p: string): string {
    return this.#win ? p.toLowerCase() : p;
  }

  /**
   * Watch one file, which may not exist yet. `run`: only the current run's imports want it, so
   * `dropRun` drops it. `keepGone`: once deleted, it stays until it is back, for a file the next
   * run looks for but cannot report (a discovered tsconfig.json). A link's target is watched for
   * as long as the link points to it.
   */
  add(file: string, run = false, keepGone = false): void {
    const have = this.#files.get(this.#key(file));
    if (have) {
      // Wanted itself now, not only as a link's target or by a glob: kept whatever the links
      // do, and an edit is a change.
      const presence = this.#presenceOnly(have);
      if (have.own !== "static") have.own = run ? "run" : "static";
      have.shown = file;
      if (keepGone) have.keepGone = true;
      // A hop of another link's chain: its own target was that link's to watch.
      if (have.target === undefined && isLink(file)) this.#follow(have);
      if (presence) this.#sinceDrop(have);
      return;
    }
    if (this.#closed) return;
    const entry = this.#put(file, file, run ? "run" : "static");
    if (keepGone) entry.keepGone = true;
    if (!isLink(file)) return;
    this.#follow(entry);
    // Its target may have been there, wanted only by a glob until now.
    this.#sinceDrop(entry);
  }

  /**
   * Drop what only the last run's imports wanted: the next run reports its own. It starts after
   * this and reads what is on disk now, so a change made before is none, also if its event is late.
   */
  dropRun(): void {
    const dirs = new Set<string>();
    this.#dropping = dirs;
    // The stat of what goes below. An edit to a file only a glob wanted is no change, between
    // runs either.
    const sigs = new Map<string, Sig>();
    // Not the stats of the run before: a link followed again here may lead to one of its files.
    this.#droppedSigs.clear();
    for (const [k, f] of this.#files) {
      if (this.#presenceOnly(f)) continue;
      // As for an event, so that a move of the ctime alone is taken in too.
      this.#update(k, f, true);
      sigs.set(k, f.sig);
    }
    this.#globs = [];
    this.#reached.clear();
    for (const [k, f] of this.#files) {
      if (f.own !== "run" && f.own !== "glob") continue;
      // The next run may not report a file it did not find (a deleted tsconfig.json is looked for,
      // not read), so creating it again must still restart. A deleted import is reported again
      // by the failed resolve, while the app still imports it.
      if (f.gone && f.keepGone) continue;
      f.own = undefined;
      const [link] = f.links ?? [];
      if (link !== undefined) {
        f.shown = this.#files.get(link)?.path ?? f.shown;
        continue;
      }
      this.#remove(k);
    }
    for (const k of this.#files.keys()) sigs.delete(k);
    // The next run reports its globs again: their folders stay watched until then.
    for (const [k, w] of this.#walked) {
      const kept = w.walks.filter((walk) => !walk.owner.run);
      if (kept.length === w.walks.length) continue;
      dirs.add(w.dir);
      if (kept.length > 0) w.walks = kept;
      else this.#walked.delete(k);
    }
    this.#roots = this.#roots.filter((root) => !root.owner.run);
    this.#firedBefore = this.#fired;
    this.#fired = new Set();
    this.#dropping = undefined;
    this.#droppedSigs = sigs;
    // The folders dropped the time before may be unneeded now. One that could not be watched gets
    // another try: since then, the limit may have been raised, or other watches closed.
    const stale = this.#dropped.length > 0 || this.#failed.size > 0;
    this.#failed.clear();
    if (stale && this.#o.poll === false) this.#scheduleSync();
    this.#dropped = [...dirs];
  }

  // `edits`: an edit counts. `sig`: the file's stat, when the caller took it already.
  #put(file: string, shown: string, own: Entry["own"], edits = true, sig = sigOf(file)): Entry {
    const k = this.#key(file);
    const entry: Entry = { path: file, shown, sig, own };
    this.#files.set(k, entry);
    if (edits) this.#sinceDrop(entry);
    const dk = this.#key(path.dirname(file));
    const set = this.#byDir.get(dk);
    if (set) set.add(k);
    else this.#byDir.set(dk, new Set([k]));
    this.#o.debug(`watch ${file}`);
    if (this.#o.poll === false) {
      this.#scheduleSync();
      return entry;
    }
    // The same check as for an event, so a link's target is followed here too.
    watchFile(file, { interval: this.#o.poll, bigint: true }, () => {
      if (this.#files.has(k)) this.#check(k);
    });
    return entry;
  }

  // Dropped at the restart and changed since: the new run may have read it before the change.
  // Asked once its edits count: not while only a glob wants it. With those of a link, those of its
  // target and of the links on the way count too.
  #sinceDrop(link: Entry) {
    const keys = [this.#key(link.path), ...(link.hops ?? [])];
    if (link.target !== undefined) keys.push(link.target);
    for (const k of keys) {
      const before = this.#droppedSigs.get(k);
      const entry = this.#files.get(k);
      if (before === undefined || !entry) continue;
      this.#droppedSigs.delete(k);
      if (this.#moved(before, entry.sig, false)) {
        queueMicrotask(() => this.#closed || this.#o.onChange(entry.shown));
      } else {
        // Maybe its ctime moved: an event still to come tells whether that was an edit.
        entry.sig = before;
      }
    }
  }

  // Whether a file changed, as `changed` tells. With `poll` no event comes that could name a file
  // whose ctime moved alone, so that counts at once.
  #moved(prev: Sig, next: Sig, event: boolean): boolean {
    return changed(prev, next, event) || (this.#o.poll !== false && statMoved(prev, next));
  }

  /** Walk `base` to `depth` levels for files the matcher accepts, now and as they appear. */
  addRoot(base: string, depth: number): void {
    const root: Root = { owner: this.#static, base, depth, missing: false };
    this.#roots.push(root);
    // Now, before the app starts: what arrives from here on is a change, found when the watch opens.
    this.#walkRoot(root);
    if (this.#o.poll === false) this.#scheduleSync();
  }

  /**
   * Watch a glob the app reported, until `dropRun`. A file that appears in its roots and counts
   * is a change, and so is one of its files that disappears. An edit is not, unless the file is
   * wanted for itself too. `files` is what the app found: a listed file already gone, or a
   * counting file the first walk finds that is not listed, is a change at once.
   */
  addGlob(glob: GlobWatch): void {
    if (this.#closed) return;
    this.#o.debug(`glob ${glob.roots.map((r) => r.base).join(" ")}`);
    const { files = [] } = glob;
    const run: RunGlob = { glob, list: new Set(files.map((file) => this.#key(file))) };
    this.#globs.push(run);
    this.#reached.clear();
    for (const file of files) {
      const globs = this.#reaching(path.dirname(file));
      if (!globs.includes(run) || !glob.counts(file)) continue;
      const k = this.#key(file);
      const have = this.#files.get(k);
      // Wanted already, a file keeps that behavior. Only a link's target so far, it is the
      // glob's now too: an edit stays a change while a link that wants its edits is there
      // (see #presenceOnly).
      if (have) have.own ??= "glob";
      const entry = have ?? this.#put(file, file, "glob", false);
      const exists = (have ? sigOf(file) : entry.sig) !== null;
      // There, but not in the list of an earlier glob. Listed now, no event will report it.
      const late = () => entry.own === "glob" && globs.some((g) => this.#wrong(g, entry, exists));
      if (!exists || late()) this.#fireOnce(k, entry, exists);
    }
    const owner: Owner = {
      run: true,
      prune: (dir) => glob.prune(dir),
      found: (file, fire, sig, link) => this.#globFound(run, file, fire, sig, link),
    };
    for (const { base, depth } of glob.roots) {
      const root: Root = { owner, base, depth, missing: false };
      this.#roots.push(root);
      this.#walkRoot(root, glob.files !== undefined);
    }
    if (this.#o.poll === false) this.#scheduleSync();
  }

  // The globs of this run whose walk comes to the files in `dir`.
  #reaching(dir: string): RunGlob[] {
    let globs = this.#reached.get(dir);
    if (!globs) {
      globs = this.#globs.filter(({ glob }) => this.#reaches(glob, dir));
      this.#reached.set(dir, globs);
    }
    return globs;
  }

  // Whether the glob's walk comes to the files in `dir`: below one of its roots, within that
  // root's depth, in no folder the walk skips.
  #reaches(glob: GlobWatch, dir: string): boolean {
    return glob.roots.some(({ base, depth }) => {
      const rel = path.relative(base, dir);
      if (path.isAbsolute(rel)) return false;
      const parts = rel === "" ? [] : rel.split(/[\\/]/);
      if (parts[0] === ".." || parts.length >= depth) return false;
      let at = base;
      for (const part of parts) {
        at = path.join(at, part);
        if (glob.prune(at)) return false;
      }
      return true;
    });
  }

  // A file a glob's walk found.
  #globFound(run: RunGlob, file: string, fire: Fire, sig: FileSig, link: boolean) {
    const { glob, list } = run;
    const k = this.#key(file);
    const have = this.#files.get(k);
    if (have) {
      const unlisted = !list.has(k) && fire !== true;
      if ((have.own === undefined || unlisted) && glob.counts(file)) {
        have.own ??= "glob";
        if (unlisted && sig() !== null) {
          if (!glob.files) list.add(k);
          // Another glob has it, so no event will report it.
          else if (fire && have.own === "glob") this.#fireOnce(k, have, true);
        }
      }
      // The app's list does not say which files are links.
      if (link && have.own && have.target === undefined) this.#follow(have);
      return;
    }
    if (!glob.counts(file)) return;
    let next = sig();
    if (next === null) {
      if (!link) return;
      // A broken link is no file yet: its target may come back, or is back since that look. Else
      // it leads to a folder.
      if (existsSync(file) && (next = fileSigOf(file)) === null) return;
    }
    const entry = this.#put(file, file, "glob", false, next);
    if (!glob.files && !fire && next !== null) list.add(k);
    if (link) this.#follow(entry);
    if (next === null) return;
    if (fire === "once") this.#fireOnce(k, entry, true);
    else if (fire) this.#o.onChange(file, () => this.#differs(entry));
  }

  // A change found when a glob is reported. The run before found it too: then the app cannot
  // see it (its list and the glob disagree), and another restart would find it again.
  #fireOnce(k: string, entry: Entry, exists: boolean) {
    const { shown } = entry;
    // The state counts too: a file found new for one run and gone for the next changed twice.
    const key = `${exists ? "+" : "-"}${k}`;
    // Kept for this run either way: else two such changes would restart in turn.
    this.#fired.add(key);
    if (this.#firedBefore.has(key)) {
      this.#o.debug(`skip ${shown} (found for the run before)`);
      return;
    }
    queueMicrotask(() => this.#closed || this.#o.onChange(shown, () => this.#differs(entry)));
  }

  // Whether a list of the app is wrong about a file now. One that went and came back, or came and
  // went, is no change for an app that only lists it.
  #differs(entry: Entry): boolean {
    const exists = sigOf(entry.path) !== null;
    return this.#reaching(path.dirname(entry.path)).some((run) => this.#wrong(run, entry, exists));
  }

  // Whether the list of one glob is wrong about a file.
  #wrong({ glob, list }: RunGlob, entry: Entry, exists: boolean): boolean {
    if (list.has(this.#key(entry.path))) return !exists;
    return exists && glob.counts(entry.path);
  }

  /**
   * Look at every file again, and for new ones in the walked folders: a change that no event has
   * reported yet is reported now.
   */
  look(): void {
    if (this.#closed) return;
    if (this.#o.poll !== false) {
      this.#rewalk();
      return;
    }
    for (const k of this.#files.keys()) this.#check(k, false);
    // Not the roots again: that would forget a folder that is a file, or cannot be read, just now.
    // A copy, as a new folder is walked at once.
    for (const { dir } of Array.from(this.#walked.values())) this.#rescan(dir);
  }

  close(): void {
    this.#closed = true;
    clearTimeout(this.#syncTimer);
    clearTimeout(this.#lingerTimer);
    clearInterval(this.#pollTimer);
    clearTimeout(this.#settleTimer);
    for (const h of this.#handles.values()) h.w.close();
    this.#handles.clear();
    if (this.#o.poll !== false) {
      for (const f of this.#files.values()) unwatchFile(f.path);
    }
  }

  #scheduleSync() {
    // Batched: on macOS each new folder watch restarts libuv's single FSEvents stream.
    if (!this.#syncTimer && !this.#closed) {
      this.#syncTimer = setTimeout(() => this.#sync(), 20);
    }
  }

  // Files under a root that shows up later are new; at start they are not. `listed`: the first
  // walk of a glob that came with its files: what it finds is new since the app listed them.
  #walkRoot(root: Root, listed = false) {
    if (!isDir(root.base)) {
      root.missing = true;
      return false;
    }
    const fire: Fire = root.missing ? true : listed ? "once" : false;
    this.#walk(root.owner, root.base, 0, root.depth, fire);
    root.missing = false;
    return true;
  }

  #walk(owner: Owner, dir: string, level: number, depth: number, fire: Fire) {
    const k = this.#key(dir);
    const walked = this.#walked.get(k);
    const seen = walked?.walks.find((w) => w.owner === owner);
    // Roots can share folders (`src/*.ts` and `src/**/*.json`): the deeper walk wins.
    if (seen && seen.depth - seen.level >= depth - level) return;
    if (seen) Object.assign(seen, { level, depth });
    else if (walked) walked.walks.push({ owner, level, depth });
    else this.#walked.set(k, { dir, walks: [{ owner, level, depth }] });
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (this.#enters(owner, full, level, depth, e)) {
        this.#walk(owner, full, level + 1, depth, fire);
      } else if (e.isFile() || e.isSymbolicLink()) {
        // Its stat is taken when the owner wants the file.
        owner.found(full, fire, () => fileSigOf(full), e.isSymbolicLink());
      }
    }
  }

  // Whether a walk to `depth` goes into `full`, an entry of a folder `level` levels below its
  // root: a folder, or for a glob a link to one. Never a link back to a folder it is in, which
  // would make a loop.
  #enters(
    owner: Owner,
    full: string,
    level: number,
    depth: number,
    entry: { isDirectory(): boolean; isSymbolicLink(): boolean },
  ): boolean {
    const link = owner.run && entry.isSymbolicLink();
    if (!link && !entry.isDirectory()) return false;
    if (level + 1 >= depth || owner.prune(full)) return false;
    if (!link) return true;
    if (!existsSync(full)) {
      // Broken: its target may come back as a folder, so it is a root of its own, missing for now.
      if (!this.#roots.some((root) => root.owner === owner && root.base === full)) {
        this.#roots.push({ owner, base: full, depth: depth - level - 1, missing: true });
      }
      return false;
    }
    if (!isDir(full)) return false;
    const real = realOf(full);
    if (real === undefined) return false;
    let dir = full;
    for (let l = level; l >= 0; l--) {
      dir = path.dirname(dir);
      if (realOf(dir) === real) return false;
    }
    return true;
  }

  // A file an `--include` walk found.
  #found(file: string, fire: Fire, sig: FileSig) {
    const have = this.#files.get(this.#key(file));
    if (have?.own === "static") return;
    if (this.#o.matcher.classify(file, "walk") !== "watch") return;
    const next = sig();
    if (next === null) return;
    // Known from the imports or as a link's target: the walk keeps it now, and it is no change.
    if (have) {
      this.add(file);
      return;
    }
    if (this.#closed) return;
    this.#follow(this.#put(file, file, "static", true, next));
    if (fire) this.#o.onChange(file);
  }

  // An edit to a link's target elsewhere fires no event in the link's folder, so watch the target,
  // in place of the one it pointed to before. A missing one may come back.
  #follow(entry: Entry) {
    const chain = linkChain(entry.path);
    const real = realOf(entry.path) ?? chain.end;
    const next = real && this.#key(real) !== this.#key(entry.path) ? this.#key(real) : undefined;
    entry.linkSig = next ? linkSigOf(entry.path) : undefined;
    // Pointing a link in the middle of a chain elsewhere changes neither end: so watch those too.
    const hops = next ? chain.hops.filter((h) => this.#key(h) !== next) : [];
    const hopKeys = hops.map((h) => this.#key(h));
    if (next === entry.target && hopKeys.join("\0") === (entry.hops ?? []).join("\0")) return;
    const link = this.#key(entry.path);
    const edits = entry.own !== "glob";
    for (const k of entry.hops ?? []) this.#release(k, link);
    if (entry.target !== undefined) this.#release(entry.target, link);
    entry.target = next;
    entry.hops = hopKeys;
    if (real && next && !this.#closed) {
      const have = this.#files.get(next);
      const target = have ?? this.#put(real, entry.path, undefined, edits);
      (target.links ??= new Set()).add(link);
      // Gone or back between the look at the link and this first one at its target, whose stat
      // has the change already: no event will show it.
      if (!have && (entry.sig === null) !== (target.sig === null)) {
        entry.sig = target.sig;
        entry.gone = target.sig === null;
        const still = edits ? undefined : () => this.#differs(entry);
        queueMicrotask(() => this.#closed || this.#o.onChange(entry.shown, still));
      }
      hops.forEach((h, i) => {
        const hop = this.#files.get(hopKeys[i]) ?? this.#put(h, entry.path, undefined, edits);
        // A hop can point at another file with the same stat too: see #check.
        hop.linkSig ??= linkSigOf(h);
        (hop.links ??= new Set()).add(link);
      });
    }
  }

  // Dropped once neither it nor a link wants it; until then, reported under a link that still does.
  #release(k: string, link: string) {
    const target = this.#files.get(k);
    if (!target?.links) return;
    target.links.delete(link);
    if (target.own && target.own !== "glob") return;
    const [rest] = target.links;
    if (rest !== undefined) target.shown = this.#files.get(rest)?.path ?? target.shown;
    // A glob wants it still.
    else if (target.own) target.shown = target.path;
    else this.#remove(k);
  }

  #remove(k: string) {
    const entry = this.#files.get(k);
    if (!entry) return;
    this.#files.delete(k);
    this.#dropping?.add(path.dirname(entry.path));
    for (const h of entry.hops ?? []) this.#release(h, k);
    if (entry.target !== undefined) this.#release(entry.target, k);
    const dk = this.#key(path.dirname(entry.path));
    const set = this.#byDir.get(dk);
    set?.delete(k);
    if (set?.size === 0) this.#byDir.delete(dk);
    if (this.#o.poll !== false) unwatchFile(entry.path);
    else this.#scheduleSync();
  }

  #rewalk() {
    // `fs.watchFile` takes its first stat later, on another thread: a change made before that
    // fires nothing. So look again from time to time.
    for (const k of this.#files.keys()) this.#check(k, false);
    this.#walked.clear();
    for (const root of this.#roots) {
      // Known files are skipped, so only new ones count as changes.
      root.missing = true;
      this.#walkRoot(root);
    }
  }

  #sync() {
    this.#syncTimer = undefined;
    if (this.#closed) return;
    const exists = new Map<string, boolean>();
    const cachedExists = (d: string) => {
      let e = exists.get(d);
      if (e === undefined) exists.set(d, (e = existsSync(d)));
      return e;
    };
    const needed = new Map<string, string>();
    const awaited = new Set<string>();
    const ends = new Set<string>();
    const place = (dir: string) => {
      let d = dir;
      let below: string | undefined;
      while (!cachedExists(d)) {
        // A broken link: its target may come back, in another folder.
        const { end } = linkChain(d);
        if (end !== undefined && !ends.has(end)) {
          ends.add(end);
          place(end);
        }
        const up = path.dirname(d);
        if (up === d) return;
        below = d;
        d = up;
      }
      if (below) awaited.add(this.#key(below));
      needed.set(this.#key(d), d);
    };

    for (const [k, w] of this.#walked) {
      if (!existsSync(w.dir)) this.#walked.delete(k);
    }
    for (const root of this.#roots) {
      if (this.#walkRoot(root)) continue;
      if (!cachedExists(root.base)) {
        place(root.base);
        continue;
      }
      // A file is there: its folder sees what takes its place.
      awaited.add(this.#key(root.base));
      place(path.dirname(root.base));
    }
    for (const f of this.#files.values()) place(path.dirname(f.path));
    for (const d of this.#dropped) place(d);
    for (const [k, w] of this.#walked) needed.set(k, w.dir);
    this.#awaited = awaited;

    const now = Date.now();
    let lingers = Infinity;
    for (const [k, h] of this.#handles) {
      // A folder replaced by another (a rename over it) keeps the old watch on Linux and Windows.
      // On macOS the watch follows the path: one missing for now lingers, and an ancestor watch
      // sees the folder come back, renamed into place too, as it moves its watch.
      const state = this.#stateOf(h);
      if (state === "moved") {
        this.#drop(k, h);
        continue;
      }
      if (state === "gone") this.#gone(h);
      if (needed.has(k)) {
        h.idle = undefined;
        if (state === "replaced") this.#refresh(h);
      } else {
        // A run that fails early reports fewer files, and the next one reports them again: a
        // restart or a folder moved for a moment must not close and open its watches each time.
        h.idle ??= now;
        const left = h.idle + this.#linger - now;
        if (left <= 0) this.#drop(k, h);
        else lingers = Math.min(lingers, left);
      }
    }
    if (lingers !== Infinity) {
      clearTimeout(this.#lingerTimer);
      this.#lingerTimer = setTimeout(() => {
        this.#lingerTimer = undefined;
        this.#scheduleSync();
      }, lingers);
      this.#lingerTimer.unref?.();
    }
    const fresh: string[] = [];
    for (const [k, dir] of needed) {
      if (!this.#handles.has(k) && !this.#failed.has(k) && this.#open(k, dir)) fresh.push(dir);
    }
    // Files may have changed or arrived before the watch was open: after the stat or walk at
    // start, or while a folder was missing or replaced.
    for (const dir of fresh) {
      this.#checkDir(dir, false);
      this.#rescan(dir);
    }
  }

  /**
   * What became of a watch's folder: `moved` needs a new watch, `replaced` a new look at its
   * files. Linux and Windows watch the folder itself, so a new one is `moved` there. macOS watches
   * the path: a folder just found missing is `gone`, a new one there (or one back) is `replaced`,
   * and only a new real path is `moved`. The real path is looked up only when the folder is new,
   * so it costs a stat as before.
   */
  #stateOf(h: Handle): "moved" | "replaced" | "gone" | undefined {
    const id = idOf(h.dir);
    if (id === h.id) return undefined;
    if (!this.#mac) return "moved";
    if (id === undefined) return "gone";
    // Back after it was gone: maybe as a link to another folder, with the same identity.
    const real = realOf(h.dir);
    return real !== undefined && real !== h.real ? "moved" : "replaced";
  }

  // macOS: a folder replaced under its watch, by `rm -rf` and `mkdir` or a rename over it. The
  // watch reports the new folder's files from now on, but maybe not those already in it: a folder
  // renamed into place is named in an event for its parent only.
  #refresh(h: Handle) {
    h.id = idOf(h.dir);
    this.#o.debug(`replaced ${h.dir}`);
    this.#checkDir(h.dir, false);
    this.#rescan(h.dir);
  }

  // macOS: a folder found missing keeps its watch until it is back or `linger` has passed. Its
  // files are gone now, as the drop would see: FSEvents may name only the folder or an ancestor.
  #gone(h: Handle) {
    h.id = undefined;
    this.#o.debug(`gone ${h.dir}`);
    this.#checkDir(h.dir, false);
  }

  #drop(k: string, h: Handle) {
    h.w.close();
    this.#handles.delete(k);
    this.#restarted();
    // macOS may report a removed folder with one event for the folder and none for its files.
    this.#checkDir(h.dir, false);
  }

  // On macOS libuv has one FSEvents stream for all watches, made again from "now" on each open or
  // close: events not yet delivered (it waits up to 50 ms) or sent meanwhile are lost.
  // So look at every file again once the new stream runs, and for new ones in the walked folders.
  #restarted() {
    if (this.#mac) this.#lookIn(250);
  }

  // Look, and again after `lookEvery`: a busy macOS may drop events at any time. The pause is at
  // least 50 times as long as the look took, so that looks use at most 2% of the time in a big
  // project. At most a minute, as a Mac that sleeps during a look makes it seem hours long.
  #lookIn(ms: number) {
    if (this.#closed) return;
    clearTimeout(this.#settleTimer);
    this.#settleTimer = setTimeout(() => {
      this.#settleTimer = undefined;
      const start = performance.now();
      this.look();
      this.#scheduleSync();
      if (this.#lookEvery === 0) return;
      const pause = Math.min((performance.now() - start) * 50, 60_000);
      this.#lookIn(Math.max(this.#lookEvery, pause));
    }, ms);
  }

  // Look for new entries in a walked folder, for each owner that walked it.
  #rescan(dir: string) {
    const walked = this.#walked.get(this.#key(dir));
    if (!walked) return;
    let entries;
    try {
      entries = readdirSync(walked.dir);
    } catch {
      return;
    }
    for (const name of entries) this.#onWalkedEntry(walked, path.join(walked.dir, name));
  }

  #open(k: string, dir: string): boolean {
    try {
      const id = idOf(dir);
      const w = (this.#o.watch ?? watch)(dir, (_type, name) => this.#onEvent(dir, w, name));
      const h: Handle = { w, dir, id, real: this.#mac ? realOf(dir) : undefined };
      w.on("error", () => {
        // Usually the folder went away: watch its parent instead.
        if (this.#handles.get(k) === h) this.#drop(k, h);
        else w.close();
        this.#scheduleSync();
      });
      this.#handles.set(k, h);
      this.#restarted();
      this.#o.debug(`ready ${dir}`);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? String(error);
      if (code === "ENOENT") {
        this.#scheduleSync();
        return false;
      }
      this.#failed.add(k);
      if (!this.#warned.has(code)) {
        this.#warned.add(code);
        const hint =
          code === "ENOSPC" || code === "EMFILE"
            ? " — raise fs.inotify.max_user_watches, or use --poll"
            : "";
        this.#o.warn(`cannot watch ${dir}: ${code}${hint}`);
      }
      return false;
    }
  }

  #onEvent(dir: string, w: FSWatcher, name: string | null) {
    if (this.#closed) return;
    // The event type is ignored: macOS reports writes as `rename`.
    if (name === null) {
      // No name (allowed by Node): any file here may have changed, or a new one arrived.
      this.#checkDir(dir);
      this.#rescan(dir);
      this.#scheduleSync();
      return;
    }
    const full = path.join(dir, name);
    const k = this.#key(full);
    // Dropped at the restart and changed since: a change once the new run reports the file, also
    // if only its ctime moved. A glob of that run may have the file already.
    const before = this.#droppedSigs.get(k);
    if (before && statMoved(before, sigOf(full))) {
      this.#droppedSigs.set(k, { ...before, ino: -1n });
    }
    if (this.#files.has(k)) {
      this.#check(k);
    } else {
      const walked = this.#walked.get(this.#key(dir));
      if (walked) this.#onWalkedEntry(walked, full);
    }
    if (this.#awaited.has(k) || this.#handles.has(k) || this.#walked.has(k)) {
      this.#scheduleSync();
    }
    // An event named after the folder, and not for a child of that name, is for the folder itself:
    // it was removed, moved or replaced. The sync moves or reopens the watch.
    if (name === path.basename(dir) && !this.#files.has(k) && !existsSync(full)) {
      const dk = this.#key(dir);
      const h = this.#handles.get(dk);
      // inotify watches the inode, so the watch is dead even if a new folder (maybe with the
      // same inode number) is already there.
      if (h?.w === w && this.#o.platform === "linux") this.#drop(dk, h);
      this.#scheduleSync();
    }
    // After `rm -rf` and `mkdir`, the watch is on the old folder (Linux, Windows) and sees nothing
    // more. inotify reports the folder itself only once no process uses it (a shell `cd`'d into
    // it), and Windows names it by its full path. So compare the folder on any event, and again at
    // the sync when an entry went away: the folder may be going too.
    const dk = this.#key(dir);
    const h = this.#handles.get(dk);
    if (h?.w !== w) return;
    const state = this.#stateOf(h);
    if (state === "moved") {
      this.#drop(dk, h);
      this.#scheduleSync();
    } else if (state === "replaced") {
      this.#refresh(h);
      this.#scheduleSync();
    } else if (state === "gone") {
      this.#gone(h);
      this.#scheduleSync();
    } else if (!existsSync(full)) {
      this.#scheduleSync();
    }
  }

  // One `lstat` for every owner that walked the folder.
  #onWalkedEntry(walked: WalkedDir, full: string) {
    let st: BigIntStats;
    try {
      st = lstatSync(full, { bigint: true });
    } catch {
      return;
    }
    const link = st.isSymbolicLink();
    // A file's own stat is its `lstat`; a link's is its target's, taken once for every owner.
    const sig = link ? onceSig(() => fileSigOf(full)) : () => sigFrom(st);
    for (const { owner, level, depth } of walked.walks) {
      if (this.#enters(owner, full, level, depth, st)) {
        this.#walk(owner, full, level + 1, depth, true);
        this.#scheduleSync();
      } else if (link || st.isFile()) {
        owner.found(full, true, sig, link);
      }
    }
  }

  #checkDir(dir: string, event = true) {
    for (const k of this.#byDir.get(this.#key(dir)) ?? []) this.#check(k, event);
  }

  // Whether only globs want a file, itself or as the target of a link they list: one that appears
  // or disappears is a change, an edit is not.
  #presenceOnly(entry: Entry): boolean {
    if (entry.own && entry.own !== "glob") return false;
    for (const l of entry.links ?? []) {
      if (this.#files.get(l)?.own !== "glob") return false;
    }
    return true;
  }

  #checkPresence(entry: Entry, next: Sig) {
    const was = entry.sig !== null;
    const is = next !== null;
    // A link was pointed elsewhere, or is now where a file or nothing was, or the other way round.
    const moved =
      entry.linkSig !== undefined
        ? statMoved(entry.linkSig, linkSigOf(entry.path))
        : statMoved(entry.sig, next) || !is;
    const links = Array.from(entry.links ?? [], (l) => this.#files.get(l)!);
    entry.sig = next;
    if (was !== is) {
      entry.gone = was;
      // A link is there while its target is, and so are the links on the way: so a look at them
      // does not see this change again.
      for (const link of links) {
        link.sig = sigOf(link.path);
        for (const h of link.hops ?? []) {
          const hop = this.#files.get(h);
          if (hop && hop !== entry) hop.sig = sigOf(hop.path);
        }
      }
    }
    if (moved) {
      if (entry.linkSig !== undefined) entry.linkSig = linkSigOf(entry.path);
      // The links through it follow it again, which may drop this entry.
      for (const link of links) this.#follow(link);
      if (entry.own && (entry.target !== undefined || isLink(entry.path))) this.#follow(entry);
    }
    if (was === is) return;
    const wanted = entry.own ? [entry, ...links] : links;
    this.#o.onChange(entry.shown, () => wanted.some((e) => this.#differs(e)));
  }

  #check(k: string, event = true) {
    const entry = this.#files.get(k)!;
    if (this.#presenceOnly(entry)) this.#checkPresence(entry, sigOf(entry.path));
    else if (this.#update(k, entry, event)) this.#o.onChange(entry.shown);
  }

  // Take in what is on disk for a file whose edits count, and tell whether it changed. Without an
  // event, a ctime that moved alone is left for one that may still come.
  #update(k: string, entry: Entry, event: boolean): boolean {
    const next = sigOf(entry.path);
    // A link now, to where the file was moved or to a hard link of it: only the ctime tells.
    const linked =
      entry.linkSig === undefined && entry.sig?.ctimeNs !== next?.ctimeNs && isLink(entry.path);
    if (!linked && !this.#moved(entry.sig, next, event)) {
      // A link stats as its target, so look at the link itself: it may point at another file
      // with the same stat (a hard link of it), or, its target deleted, be gone or pointed at
      // another missing file. Either way its old target must not stay.
      if (entry.linkSig !== undefined && statMoved(entry.linkSig, linkSigOf(entry.path))) {
        let moved = false;
        const follow = (link: Entry) => {
          const before = link.target;
          this.#follow(link);
          // Node.js loads it from the new path now, and resolves its imports from there.
          if (next !== null && link.target !== before) moved = true;
        };
        if (entry.target !== undefined) follow(entry);
        else entry.linkSig = linkSigOf(entry.path);
        // A hop: the links through it follow it again. A copy, as following changes the set.
        for (const l of Array.from(entry.links ?? [])) {
          const through = this.#files.get(l);
          if (through?.hops?.includes(k)) follow(through);
        }
        return moved;
      }
      return false;
    }
    if (entry.sig && !next) entry.gone = true;
    else if (next) entry.gone = false;
    entry.sig = next;
    // A link's stat follows it: so a look without an event does not see this change again.
    for (const l of entry.links ?? []) {
      const link = this.#files.get(l);
      if (link) link.sig = sigOf(link.path);
    }
    // A link pointed somewhere else, or removed. Only a link: Windows gives other paths a second
    // spelling (8.3 names), which is the same file.
    if (entry.own && entry.own !== "glob" && (entry.target !== undefined || isLink(entry.path))) {
      this.#follow(entry);
    }
    // A link in the middle of a chain: the links through it follow it again, also when it is
    // now a file. Not while it is gone, so that it coming back still restarts. A copy, as
    // following takes a link out of the set and puts it back.
    if (entry.links) {
      const link = isLink(entry.path);
      for (const l of Array.from(entry.links)) {
        const through = this.#files.get(l);
        if (through && (link || (next && through.hops?.includes(k)))) this.#follow(through);
      }
    }
    return true;
  }
}
