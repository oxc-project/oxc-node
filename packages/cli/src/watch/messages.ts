import { readFileSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { basename, isAbsolute, resolve } from "node:path";

import type { WatchGlob } from "../../watch.d.ts";

/** Whether oxc-node sent this report: a tsconfig it read or a path a failed resolve tried. */
export function fromOxcNode(msg: unknown): boolean {
  return (
    typeof msg === "object" && msg !== null && (msg as Record<string, unknown>)["oxc-node"] === true
  );
}

/**
 * The paths in a `watch:require` / `watch:import` message, or null when it is not one.
 * Each entry is read on its own: Node.js drops the whole array when one entry is bad.
 */
export function parseWatchMessage(msg: unknown): string[] | null {
  if (typeof msg !== "object" || msg === null) return null;
  const record = msg as Record<string, unknown>;
  const lists = [record["watch:require"], record["watch:import"]];
  if (lists.every((list) => list === undefined)) return null;
  return lists.flatMap((list) => (Array.isArray(list) ? toPaths(list) : []));
}

/** The entries of `list` that are paths, as paths: a bad one is dropped alone. */
const toPaths = (list: unknown[]) => list.flatMap((entry) => toPath(entry) ?? []);

/** A `file:` URL or an absolute path, as a path; anything else, a bad URL too, `undefined`. */
function toPath(entry: unknown): string | undefined {
  if (typeof entry !== "string") return undefined;
  try {
    // `resolve` drops the `/` a folder's URL ends with.
    if (entry.startsWith("file:")) return resolve(fileURLToPath(entry));
  } catch {
    return undefined;
  }
  // `node:fs`, `data:…`; a single letter is a Windows drive.
  if (/^[a-z][a-z\d+.-]+:/i.test(entry) || !isAbsolute(entry)) return undefined;
  return resolve(entry);
}

const isStrings = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((s) => typeof s === "string");

const isDepth = (value: unknown): value is number | undefined =>
  value === undefined || (typeof value === "number" && Number.isInteger(value) && value > 0);

/**
 * What the file of a `watch:glob` message holds: `watchSink` writes one for a message too long for
 * the pipe. Read once, it is removed. A file of any other name is not ours to touch.
 */
function takeFile(file: string): unknown {
  if (!isAbsolute(file) || !/^oxnode-globs-[\w-]+\.json$/.test(basename(file))) return undefined;
  let list: unknown;
  try {
    list = JSON.parse(readFileSync(file, "utf8"));
  } catch {}
  try {
    rmSync(file, { force: true });
  } catch {}
  return list;
}

/**
 * The entries of a `watch:glob` message, or null when it is not one. Each entry is read on its
 * own, and a bad one is dropped. A bad path in `files` is dropped alone.
 */
export function parseWatchGlobs(msg: unknown): WatchGlob[] | null {
  if (typeof msg !== "object" || msg === null) return null;
  const sent = (msg as Record<string, unknown>)["watch:glob"];
  if (sent === undefined) return null;
  const list = typeof sent === "string" ? takeFile(sent) : sent;
  return Array.isArray(list) ? list.flatMap((entry) => parseGlob(entry) ?? []) : [];
}

function parseGlob(entry: unknown): WatchGlob | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const { roots, include, exclude, dot, nocase, files } = entry as Record<string, unknown>;
  if (!Array.isArray(roots) || roots.length === 0) return undefined;
  if (!isStrings(include) || include.length === 0) return undefined;
  if (exclude !== undefined && !isStrings(exclude)) return undefined;
  if (files !== undefined && !isStrings(files)) return undefined;
  if (dot !== undefined && typeof dot !== "boolean") return undefined;
  if (nocase !== undefined && typeof nocase !== "boolean") return undefined;
  const walked: WatchGlob["roots"] = [];
  for (const root of roots) {
    const { base, depth } = (root ?? {}) as Record<string, unknown>;
    const path = toPath(base);
    if (path === undefined || !isDepth(depth)) return undefined;
    walked.push({ base: path, depth });
  }
  return { roots: walked, include, exclude, dot, nocase, files: files && toPaths(files) };
}
