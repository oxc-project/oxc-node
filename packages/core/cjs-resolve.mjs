// The CommonJS resolver, public as `@oxc-node/core/cjs-resolve` for a custom loader.
// Importing it loads no binding: the caller passes its own.
import * as NodeModule from "node:module";

import { flush } from "./watch-report.mjs";

// Faster than `import`: see `watch-report.mjs`.
const builtin =
  process.getBuiltinModule?.bind(process) ?? NodeModule.createRequire(import.meta.url);
const fs = builtin("node:fs");
const { createWriteStream, readFileSync, realpathSync, statSync } = fs;
const {
  basename,
  dirname,
  extname,
  isAbsolute,
  join,
  relative,
  resolve: resolvePath,
  sep,
} = builtin("node:path");
const { fileURLToPath, pathToFileURL } = builtin("node:url");
const { parseEnv } = builtin("node:util");

const { Module } = NodeModule;
// Older Node.js versions have no `isBuiltin`.
const isBuiltin =
  NodeModule.isBuiltin ??
  ((request) => NodeModule.builtinModules.includes(request.replace(/^node:/, "")));

/**
 * Wraps `resolveFilename`, Node.js' `Module._resolveFilename`, so that the `require()`
 * calls of an ES module compiled to CommonJS find what its imports named.
 *
 * @param {(request: string, parent: any, isMain: boolean, options?: any) => string} resolveFilename
 * @param {import("./cjs-resolve.mjs").CjsResolveBinding} binding
 */
export function createResolveFilename(resolveFilename, binding) {
  const {
    resolveHelper,
    takeWatchDependencies,
    transformsDep,
    tsconfigPathCandidates,
    watch,
    wrapsNode,
  } = binding;
  const startConditions = requireConditions();
  const findLocal = wrapsNode && !watch ? createLocalFinder(binding, startConditions) : undefined;
  return function oxcResolveFilename(request, parent, isMain, options) {
    const local = findLocal?.(request, parent, options);
    if (local !== undefined) {
      return local;
    }
    const helper = resolveHelper?.call(this, request, parent, isMain, options);
    if (helper !== undefined) {
      return helper;
    }
    // Node.js' CommonJS resolution knows nothing of tsconfig `paths` and `baseUrl`. The
    // ES module resolver, `tsc` and tsx try them before `node_modules`, so a bare
    // request does here too: an ES module compiled to CommonJS finds what it imported as
    // an ES module (#905). The rules for other requests apply to each file an alias maps to.
    // `require.resolve(request, { paths })` searches other directories, which the ES
    // module resolver has no notion of: what Node.js finds there is the answer, with no
    // tsconfig alias before it and no source beside the caller after it.
    const searchedElsewhere = Array.isArray(options?.paths);
    if (!searchedElsewhere && mapsThroughTsconfig(request, parent)) {
      const candidates = tsconfigPathCandidates(process.cwd(), parent.filename, request);
      // Finding the importer's tsconfig reads it. A resolve expands no glob.
      if (watch) {
        flush(watch, takeWatchDependencies);
      }
      // An alias can map a request to the type declarations written for it
      // (`"pkg": ["./types/pkg.d.ts"]`). They hold no code, so they count as missing, as does
      // every other file that cannot be loaded, unless nothing else is found either.
      let declarations;
      for (const candidate of candidates) {
        let mapped;
        try {
          mapped = resolveUnmapped.call(this, candidate, parent, isMain, options, true);
        } catch (error) {
          // The next candidate, then the request itself, may still resolve.
          if (error?.code !== "MODULE_NOT_FOUND") {
            throw error;
          }
          continue;
        }
        if (declarations !== undefined) {
          if (canLoad(mapped, transformsDep)) {
            return mapped;
          }
        } else if (!DECLARATION_FILE.test(mapped) || DECLARATION_FILE.test(request)) {
          return mapped;
        } else {
          declarations = mapped;
        }
      }
      if (declarations !== undefined) {
        try {
          const found = resolveUnmapped.call(this, request, parent, isMain, options);
          return canLoad(found, transformsDep) ? found : declarations;
        } catch {
          return declarations;
        }
      }
    }
    return resolveUnmapped.call(this, request, parent, isMain, options);
  };

  /**
   * Resolves a request that no tsconfig alias maps to a file.
   *
   * @this {unknown}
   * @param {string} request
   * @param {any} parent
   * @param {boolean} isMain
   * @param {any} [options]
   * @param {boolean} [aliased] whether `request` is a path that an alias maps to
   * @returns {string}
   */
  function resolveUnmapped(request, parent, isMain, options, aliased) {
    const find = () => resolveFile.call(this, request, parent, isMain, options, aliased);
    // For any other request, a file at each path Node.js tried may be the answer once it exists.
    if (!watch || sourcesFor(request, MISSING_OUTPUT_SOURCES).length === 0) {
      return find();
    }
    return holdMissing(
      find,
      (found) =>
        /\.(?:[cm]?ts|tsx)$/.test(found) &&
        !Array.isArray(options?.paths) &&
        resolvesSourceFirst(request, parent, transformsDep) &&
        // A package keeps its compiled output before the source.
        !inNodeModules(parent.filename),
    );
  }

  /**
   * @this {unknown}
   * @param {string} request
   * @param {any} parent
   * @param {boolean} isMain
   * @param {any} [options]
   * @param {boolean} [aliased]
   * @returns {string}
   */
  function resolveFile(request, parent, isMain, options, aliased) {
    const conditions = options?.conditions ?? startConditions;
    const searchedElsewhere = Array.isArray(options?.paths);
    const sourceFirst = !searchedElsewhere && resolvesSourceFirst(request, parent, transformsDep);
    const findNative = () =>
      aliased
        ? resolveAliased(request, parent.filename, conditions, binding)
        : resolveNative(request, parent.filename, conditions, binding);
    // The ES module resolver also maps an absolute path through `paths`, which comes last here.
    const nativeFirst = sourceFirst && (aliased || !isAbsolute(request));
    // A file that the ES module resolver finds is the answer below, whatever Node.js finds. Node.js
    // still looks first for a watcher, which it tells the files it misses, and a function that
    // other code put in its place gets every request.
    if (wrapsNode && !watch && nativeFirst) {
      const native = findNative();
      if (native !== undefined && isFile(native)) {
        return native;
      }
    }
    let resolved;
    try {
      resolved = resolveFilename.call(this, request, parent, isMain, options);
    } catch (error) {
      // A TypeScript file is imported by its output's name — `./lib.js` for `lib.ts`,
      // `./lib.mjs` for `lib.mts` — and an ES module compiled to CommonJS keeps that
      // name in its `require()`. Node.js' CommonJS resolution knows only the output, so
      // when it is missing the source is tried instead, as the ES module resolver does.
      if (error?.code === "MODULE_NOT_FOUND") {
        // The ES module resolver's own answer comes first, as below: it knows `moduleSuffixes`.
        if (nativeFirst) {
          const native = findNative();
          if (native !== undefined && isFile(native)) {
            return resolveFilename.call(this, native, parent, isMain, options);
          }
        }
        // Only the file itself: Node.js would complete `./dep.ts` to `dep.ts.json`, where
        // the ES module resolver goes on to `dep.tsx`.
        const base =
          typeof parent?.filename === "string" ? dirname(parent.filename) : process.cwd();
        for (const candidate of sourcesFor(request, MISSING_OUTPUT_SOURCES)) {
          if (!searchedElsewhere && !isFile(resolvePath(base, candidate))) {
            continue;
          }
          try {
            return resolveFilename.call(this, candidate, parent, isMain, options);
          } catch {
            // Not this one either; the original error is the one to report.
          }
        }
        const filename = parent?.filename;
        // A dependency compiled from an ES module (`OXC_TRANSFORM_ALL`) found it as one too.
        const dependency = typeof filename === "string" && inNodeModules(filename);
        if (
          !searchedElsewhere &&
          typeof filename === "string" &&
          (!dependency ||
            /** @type {{ __esModule?: unknown } | undefined} */ (parent?.exports)?.__esModule ===
              true) &&
          !isBuiltin(request)
        ) {
          const found = PATH_REQUEST.test(request)
            ? // The ES module resolver's other candidates — `index.ts` in a directory, say
              // — and its report of them to watch mode, so creating one restarts the app.
              findNative()
            : // A package `imports` entry (`#value`) or a self-reference through `exports`
              // names compiled output too. Node.js has mapped it, with every active
              // condition, and names the file it found missing.
              (sourcesFor(mappedFile(error, request), MISSING_OUTPUT_SOURCES)
                .filter(isFile)
                .map((candidate) => {
                  try {
                    return resolveFilename.call(this, candidate, parent, isMain, options);
                  } catch {
                    return undefined;
                  }
                })
                .find((resolved) => resolved !== undefined) ??
              // A package subpath Node.js names no file for (`pkg/feature.js` of a package
              // that ships `feature.ts`, `pkg/feature.jsx` of one that ships `feature.js`):
              // what the ES module resolver finds for it, as the file found it as one.
              resolveNative(request, filename, conditions, binding));
          if (found !== undefined) {
            return found;
          }
        }
      }
      throw error;
    }
    // A TypeScript importer resolves TypeScript first, as the ES module resolver does for
    // it (#840), where Node.js' CommonJS resolution finds another file first: the output
    // beside its source — compiled in place, or stale — that `./lib.js` and `./lib` both
    // name, or `config.json` beside `config.ts` for `./config`. A package's files stay
    // what it compiled, as they do for the ES module resolver. A JavaScript file compiled
    // from an ES module resolves an extensionless request the same way, as it did as an
    // ES module; one that names its file keeps it.
    // The output may be a symlink: Node.js has followed it, and the source sits beside
    // the name the request reaches, as the ES module resolver looks for it.
    let source;
    const fromEsm =
      !searchedElsewhere && !sourceFirst && compiledFromEsm(request, parent, transformsDep);
    // The ES module resolver's own answer, when it has one: the file this request found
    // as an ES module, symlinks, a directory's `main` and index, and its extension order
    // included. A local source comes first even when the output it stands for links into
    // `node_modules`; a package's own files stay what it compiled.
    const native = sourceFirst || fromEsm ? findNative() : undefined;
    if (searchedElsewhere) {
      // Nothing to probe beside the caller.
    } else if (native !== undefined && isFile(native)) {
      source = native;
    } else if (sourceFirst && !inNodeModules(resolved)) {
      // Without it — a file name with `#`, `?` or `%` it would read otherwise — its order
      // is rebuilt from what Node.js found. An extensionless request takes the ES module
      // resolver's extension order first; the aliases of the extension Node.js added come
      // after it. `./foo.js` finds `foo.ts` first, whatever Node.js completed it with: a
      // `foo.js/` directory, or a `foo.js.json` file.
      const named = requested(request, parent.filename, resolved);
      const file = !throughDirectory(request, parent.filename, resolved);
      source =
        (DIRECTORY_ONLY.test(request)
          ? undefined
          : explicitSource(resolvePath(dirname(parent.filename), request))) ??
        directoryLinkSource(request, parent.filename, resolved) ??
        directoryMainSource(request, parent.filename, resolved) ??
        directoryMainOrderSource(request, parent.filename, resolved) ??
        directoryIndexSource(request, parent.filename, resolved) ??
        (file ? extensionlessSource(request, named) : undefined) ??
        sourceBeside(named);
    } else if (fromEsm && !inNodeModules(resolved)) {
      const named = requested(request, parent.filename, resolved);
      const file = !throughDirectory(request, parent.filename, resolved);
      source =
        directoryMainSource(request, parent.filename, resolved) ??
        directoryMainOrderSource(request, parent.filename, resolved) ??
        directoryIndexSource(request, parent.filename, resolved) ??
        (file
          ? (extensionlessSource(request, named) ?? extensionlessSource(request, resolved))
          : undefined);
    } else if (mapsToProjectFile(request, parent, resolved, transformsDep)) {
      // A package `imports` entry or a self-reference that maps to compiled output beside
      // its source: the ES module resolver tried the source first after mapping.
      // Node.js names only the file a symlink there reaches; the ES module resolver maps
      // the request again and finds the source beside the name it maps to.
      // The ES module resolver maps it with Node.js' own conditions: what it finds stands
      // for what Node.js found — a source beside a symlink, a symlink itself, a package
      // `main` Node.js fell back from, or an index (`index.ts`, `index.mjs`) before the
      // `index.json` Node.js takes. In a package it keeps compiled JavaScript before its
      // source; when it keeps the very file Node.js found, nothing stood before it.
      const found = resolveNative(request, parent.filename, conditions, binding);
      source =
        found === resolved
          ? undefined
          : found !== undefined && isFile(found)
            ? found
            : inNodeModules(resolved)
              ? undefined
              : sourceBeside(resolved);
    }
    // Node.js' own resolution gives the source its real path, as it gave `resolved`, so a
    // symlinked source is one module whichever name reaches it.
    return source === undefined
      ? resolved
      : resolveFilename.call(this, source, parent, isMain, options);
  }
}

// A relative path that names the same file for the ES module resolver: see `resolveNative`.
const LOCAL_REQUEST = /^\.\.?\/[^#?%\\]*$/;

/**
 * Finds the file that a TypeScript file of the program requires by a relative path, in one call of
 * the binding. Most requests are of this kind, and `resolveFile` returns the same file for them,
 * after more steps. The function returns `undefined` when `resolveFile` has to look.
 *
 * @param {import("./cjs-resolve.mjs").CjsResolveBinding} binding
 * @param {Set<string>} startConditions
 * @returns {((request: string, parent: any, options?: any) => string | undefined) | undefined}
 */
function createLocalFinder({ findForRequire }, startConditions) {
  if (!findForRequire) {
    return undefined;
  }
  // Of the file that required last, as a file mostly requires several others.
  /** @type {string | undefined} */
  let filename;
  /** @type {string | undefined} */
  let importer;
  return (request, parent, options) => {
    if (
      !LOCAL_REQUEST.test(request) ||
      typeof parent?.filename !== "string" ||
      Array.isArray(options?.paths) ||
      // `mock-fs` puts its files below `fs`, where the binding does not see them. The sign is this
      // function. The binding is not bound by `--permission` either.
      fs.createWriteStream !== createWriteStream ||
      process.permission
    ) {
      return undefined;
    }
    if (parent.filename !== filename) {
      filename = parent.filename;
      importer =
        SOURCE_FILE.test(filename) && !inNodeModules(filename) ? resolvePath(filename) : undefined;
    }
    if (importer === undefined) {
      return undefined;
    }
    const conditions = [...(options?.conditions ?? startConditions)];
    try {
      const found = findForRequire(process.cwd(), importer, request, conditions);
      return found === null ? undefined : resolvePath(found);
    } catch {
      return undefined;
    }
  };
}

/**
 * Calls `find`, which looks for the file that a request for compiled output (`./lib.js`) names, and
 * holds back what Node.js tells a watcher meanwhile. Without a `lib.js`, that is a message of about
 * 1 KB with the 13 paths it tried, even if `find` goes on to `lib.ts`. Many of them fill the pipe
 * to the watcher, and a script that throws at the start loses every report behind them.
 *
 * If `find` finds nothing, the messages go out: a file at any of the paths may be the answer later.
 * If it finds a file, only the path of `lib.js` goes out, unless `comesFirst` says that the file
 * found comes before `lib.js`.
 *
 * @param {() => string} find
 * @param {(found: string) => boolean} comesFirst
 * @returns {string}
 */
function holdMissing(find, comesFirst) {
  const { send } = /** @type {{ send?: (...args: any[]) => boolean }} */ (process);
  // A worker thread has none, and Node.js reports no missing file there.
  if (typeof send !== "function") {
    return find();
  }
  /** @type {string[][]} */
  const held = [];
  process.send = (/** @type {any[]} */ ...args) => {
    const paths = args[0]?.["watch:require"];
    if (args.length > 1 || !Array.isArray(paths) || paths.length < 2) {
      return send.apply(process, args);
    }
    held.push(paths);
    return true;
  };
  /** @type {string | undefined} */
  let found;
  try {
    found = find();
    return found;
  } finally {
    process.send = send;
    for (const paths of held) {
      if (found === undefined || !comesFirst(found)) {
        send.call(process, { "watch:require": found === undefined ? paths : [paths[0]] });
      }
    }
  }
}

// The files the ES module resolver tries, for a TypeScript importer, ahead of the
// compiled output a request names (`source_order` in `src/lib.rs`).
const SOURCES_BEFORE_OUTPUT = {
  ".js": [".ts", ".tsx"],
  ".jsx": [".tsx", ".ts"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

// Every other file it tries for that request, which stand in for the output when it is
// missing: those, then `.jsx` for `./x.js` and `.js` for `./x.jsx`, which it tries
// after the named file.
const MISSING_OUTPUT_SOURCES = {
  ".js": [".ts", ".tsx", ".jsx"],
  ".jsx": [".tsx", ".ts", ".js"],
  ".mjs": [".mts"],
  ".cjs": [".cts"],
};

// The extensions the ES module resolver tries for an extensionless request from a
// TypeScript importer, in its order. Node.js' CommonJS resolution tries `.js`, `.json`
// and `.node` first, then the extensions the `pirates` hook registers.
const SOURCE_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mts",
  ".mjs",
  ".cts",
  ".cjs",
  ".json",
  ".node",
];

// The importers that resolve TypeScript first.
const SOURCE_FILE = /\.(?:[cm]?ts|tsx|jsx)$/;

// `.` and `..` themselves are relative too: `require("..")` names the parent directory.
const PATH_REQUEST = /^(?:\.{1,2}(?:[\\/]|$)|[\\/]|[a-zA-Z]:[\\/])/;

/** Type declarations only: `.d.ts`, `.d.mts`, `.d.cts`, or a form such as `.d.css.ts`. */
const DECLARATION_FILE = /[^/\\]\.d\.(?:[cm]?ts|[^/\\]*\.ts)$/;

/**
 * Whether the file is JavaScript, TypeScript, JSON or an addon that a `require()` can load
 * (`can_load` in `src/lib.rs`).
 *
 * @param {string} path
 * @param {(path: string) => boolean} transformsDep the binding's function
 */
function canLoad(path, transformsDep) {
  const extension = extname(path);
  if ([".ts", ".tsx", ".mts", ".cts", ".jsx", ".es", ".es6"].includes(extension)) {
    return !DECLARATION_FILE.test(path) && (!inNodeModules(path) || transformsDep(path));
  }
  // Without an extension it is JavaScript, such as a command's file.
  return ["", ".js", ".mjs", ".cjs", ".json", ".node"].includes(extension);
}

/**
 * The conditions Node.js resolves a `require()` with, for the ES module resolver to map
 * a request as Node.js did: its built-in ones, and what `--conditions` (`-C`) adds, from
 * `NODE_OPTIONS`, the command line or the `nodeOptions` of a configuration file
 * (`--experimental-config-file`, `--config-file`, `--experimental-default-config-file`).
 */
function requireConditions() {
  const environment = process.env.NODE_OPTIONS;
  const options = (environment ?? "").match(/(?:[^\s"]+|"[^"]*")+/g) ?? [];
  const args = [...options.map((option) => option.replaceAll('"', "")), ...process.execArgv];
  const conditions = ["node", "require"];
  /** @type {string[]} */
  const added = [];
  /** @type {string | undefined} */
  let explicitFile;
  let defaultFile = false;
  let defaultLast = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const match = /^(?:--conditions|-C)(?:=(.*))?$/.exec(arg);
    const config = /^--(?:experimental-)?config-file(?:=(.*))?$/.exec(arg);
    if (match) {
      const value = match[1] ?? args[++index];
      if (value) {
        added.push(value);
      }
    } else if (config) {
      explicitFile = config[1] ?? args[++index];
      defaultLast = false;
    } else if (arg === "--experimental-default-config-file") {
      defaultFile = true;
      defaultLast = true;
    }
  }
  // Given both, Node.js 24.19 and 26.1 and later take the flag that comes last; earlier
  // versions the named file.
  const [major, minor] = process.versions.node.split(".", 2).map(Number);
  const laterWins = major === 24 ? minor >= 19 : major === 26 ? minor >= 1 : major > 26;
  const configFile =
    explicitFile === undefined || (defaultFile && defaultLast && laterWins)
      ? defaultFile
        ? "node.config.json"
        : undefined
      : explicitFile;
  // Node.js has read it already. Its conditions add to the command line's; when
  // `NODE_OPTIONS` is set at all, even empty, Node.js takes none of its options. Set by
  // an `--env-file` only, it counts as unset: Node.js reads that file later.
  if (configFile && (environment === undefined || fromEnvFile(environment))) {
    let nodeOptions;
    try {
      // Node.js takes a file that starts with a byte order mark.
      const text = readFileSync(resolvePath(configFile), "utf8").replace(/^\uFEFF/, "");
      nodeOptions = JSON.parse(text)?.nodeOptions;
    } catch {
      // Node.js reports a configuration file it cannot read.
    }
    const value = nodeOptions?.conditions;
    for (const condition of typeof value === "string"
      ? [value]
      : Array.isArray(value)
        ? value
        : []) {
      if (typeof condition === "string" && condition) {
        added.push(condition);
      }
    }
  }
  // `node-addons` is active unless native addons are off — by `--no-addons`, its
  // `--no_addons` spelling, or a configuration file's `addons`, where the running
  // version reads it. Node.js refuses `process.dlopen()` then, before it looks for the
  // file, and so tells which applies.
  try {
    // A file that is not there: loading it fails either way.
    process.dlopen({ exports: {} }, join(dirname(fileURLToPath(import.meta.url)), ".no-addon"));
  } catch (error) {
    if (/** @type {{ code?: unknown }} */ (error).code !== "ERR_DLOPEN_DISABLED") {
      conditions.push("node-addons");
    }
  }
  // `require()` loads an ES module, and takes its `module-sync` branch.
  if (/** @type {{ require_module?: boolean }} */ (process.features).require_module) {
    conditions.push("module-sync");
  }
  return [...conditions, ...added];
}

/**
 * Whether `NODE_OPTIONS` holds what an `--env-file` (or `--env-file-if-exists`) of the
 * command line sets it to, rather than what the process started with: Node.js keeps a
 * variable the environment has.
 *
 * @param {string} value
 * @returns {boolean}
 */
function fromEnvFile(value) {
  const args = process.execArgv;
  for (let index = 0; index < args.length; index++) {
    const match = /^--env-file(?:-if-exists)?(?:=(.*))?$/.exec(args[index]);
    const file = match && (match[1] ?? args[++index]);
    if (file) {
      try {
        if (parseEnv(readFileSync(resolvePath(file), "utf8")).NODE_OPTIONS === value) {
          return true;
        }
      } catch {
        // A file Node.js could not read either.
      }
    }
  }
  return false;
}

/** A request that names a directory only: `./foo/`, `.`, `..`. */
const DIRECTORY_ONLY = /(?:[\\/]|(?:^|[\\/])\.\.?)$/;

/**
 * @param {string} path
 * @returns {boolean}
 */
function inNodeModules(path) {
  return /[\\/]node_modules[\\/]/.test(path);
}

/**
 * @param {string} path
 * @returns {boolean}
 */
function isFile(path) {
  return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
}

/**
 * Whether the importer's tsconfig may map `request`, as the ES module resolver decides:
 * a bare request that is not a built-in module, from a file outside `node_modules`.
 *
 * @param {string} request
 * @param {{ filename?: string | null } | null | undefined} parent
 * @returns {parent is { filename: string }}
 */
function mapsThroughTsconfig(request, parent) {
  const filename = parent?.filename;
  return (
    typeof filename === "string" &&
    !inNodeModules(filename) &&
    !PATH_REQUEST.test(request) &&
    !isBuiltin(request)
  );
}

/**
 * Whether `parent` resolves `request` TypeScript first, as the ES module resolver
 * decides: a relative or absolute request from a TypeScript or JSX file outside
 * `node_modules`. The entry point has no parent and runs the file it names (#878).
 *
 * @param {string} request
 * @param {{ filename?: string | null } | null | undefined} parent
 * @param {(path: string) => boolean} transformsDep the binding's function
 * @returns {boolean}
 */
function resolvesSourceFirst(request, parent, transformsDep) {
  const filename = parent?.filename;
  return (
    typeof filename === "string" &&
    SOURCE_FILE.test(filename) &&
    (!inNodeModules(filename) || compiledDependency(parent, transformsDep)) &&
    PATH_REQUEST.test(request)
  );
}

/**
 * Whether `parent` is a dependency's file oxc-node compiled to CommonJS from an ES
 * module (`OXC_TRANSFORM_ALL`): the ES module resolver's package order, which keeps
 * compiled JavaScript before its source, is what it found as an ES module. A package's
 * JavaScript counts only when `OXC_TRANSFORM_ALL` covers it: otherwise it is output
 * oxc-node leaves to Node.js.
 *
 * @param {{ filename?: string | null, exports?: unknown } | null | undefined} parent
 * @param {(path: string) => boolean} transformsDep the binding's function
 * @returns {boolean}
 */
function compiledDependency(parent, transformsDep) {
  const filename = parent?.filename;
  return (
    typeof filename === "string" &&
    inNodeModules(filename) &&
    // An extensionless entry (`bin/run`) is JavaScript too.
    (/\.(?:[cm]?ts|tsx|jsx?)$/.test(filename) || extname(filename) === "") &&
    /** @type {{ __esModule?: unknown } | undefined} */ (parent?.exports)?.__esModule === true &&
    transformsDep(filename)
  );
}

/**
 * The file a relative or absolute `request` from `filename` names before Node.js follows
 * a symlink to `resolved`: the request itself, or with the extension Node.js added to
 * it. `resolved` when the request reached it some other way, such as a directory.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {string}
 */
function requested(request, filename, resolved) {
  // `./foo/`, `.` and `..` name the directory only, never a `foo.js` beside it.
  if (DIRECTORY_ONLY.test(request)) {
    return resolved;
  }
  const path = resolvePath(dirname(filename), request);
  if (path === resolved) {
    return resolved;
  }
  if (extname(path) !== "" && isFile(path)) {
    return path;
  }
  // An extensionless file is what Node.js tries first: `./dep` that is itself a link.
  try {
    if (isFile(path) && realpathSync(path) === resolved) {
      return path;
    }
  } catch {
    // A dangling link; Node.js did not take it either.
  }
  const withExtension = path + extname(resolved);
  if (isFile(withExtension)) {
    return withExtension;
  }
  // A symlink Node.js followed: `./dep` found `dep.js`, linking to `build/real.cjs`. The
  // extension it added is the first, in its order, whose file reaches `resolved`.
  for (const extension of Object.keys(Module._extensions)) {
    const candidate = path + extension;
    try {
      if (isFile(candidate) && realpathSync(candidate) === resolved) {
        return candidate;
      }
    } catch {
      // A dangling link; Node.js did not take it either.
    }
  }
  return resolved;
}

/**
 * The source of a directory's `package.json` `main` when Node.js found that output
 * missing and fell back to the directory's `index` file, as it does for `./lib` with
 * `"main": "./src/main.js"` and only `src/main.ts`. The ES module resolver tried the
 * source of `main` before the index.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {string | undefined}
 */
function directoryMainSource(request, filename, resolved) {
  const directory = directoryNamed(request, filename, resolved);
  if (dirname(resolved) !== directory || !basename(resolved).startsWith("index.")) {
    return undefined;
  }
  const target = directoryMain(directory);
  return target === undefined || isFile(target)
    ? undefined
    : sourcesFor(target, MISSING_OUTPUT_SOURCES).find(isFile);
}

/**
 * The source beside a directory's `main` or index file that is a symlink Node.js
 * followed, as the ES module resolver looks beside the name the directory gives:
 * `"main": "./src/entry.js"` linking to `../dist/real.js` finds `src/entry.ts`, and
 * `index.js` linking to `../build/real.js` finds `index.ts`.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {string | undefined}
 */
function directoryLinkSource(request, filename, resolved) {
  const directory = resolvePath(dirname(filename), request);
  if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
    return undefined;
  }
  /** @param {string} file */
  const linked = (file) => {
    try {
      return file !== resolved && isFile(file) && realpathSync(file) === resolved;
    } catch {
      return false;
    }
  };
  const main = directoryMain(directory);
  if (main !== undefined && linked(main)) {
    return sourceBeside(main);
  }
  // The index Node.js took, in its extension order.
  const index = Object.keys(Module._extensions)
    .map((extension) => join(directory, `index${extension}`))
    .find(linked);
  if (index === undefined) {
    return undefined;
  }
  // Node.js fell back to it from a missing `main`, whose source comes first.
  const mainSource =
    main === undefined || isFile(main)
      ? undefined
      : sourcesFor(main, MISSING_OUTPUT_SOURCES).find(isFile);
  return mainSource ?? extensionlessSource("index", index) ?? sourceBeside(index);
}

/**
 * The directory a relative or absolute `request` from `filename` names, spelled as
 * `resolved` spells it: its real path when Node.js followed a symlink to reach
 * `resolved`, as it does unless `--preserve-symlinks` is set.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {string}
 */
function directoryNamed(request, filename, resolved) {
  const path = resolvePath(dirname(filename), request);
  if (resolved.startsWith(path + sep)) {
    return path;
  }
  try {
    const real = realpathSync(path);
    return resolved.startsWith(real + sep) ? real : path;
  } catch {
    // Not there at all; nothing below it was resolved either.
    return path;
  }
}

/**
 * Whether Node.js resolved `request` as a directory, to its `main` or index: no file
 * the request names with an extension added was there, since Node.js tries those
 * first. `./lib` reaching `lib/src/lib.cjs` named the directory, not `lib.cjs`.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {boolean}
 */
function throughDirectory(request, filename, resolved) {
  return resolved.startsWith(directoryNamed(request, filename, resolved) + sep);
}

/**
 * The file a directory's `package.json` names as its `main`, if it names one.
 *
 * @param {string} directory
 * @returns {string | undefined}
 */
function directoryMain(directory) {
  let main;
  try {
    main = JSON.parse(readFileSync(join(directory, "package.json"), "utf8")).main;
  } catch {
    // No `package.json` there, or one Node.js would have rejected already.
    return undefined;
  }
  return typeof main === "string" && main !== "" ? resolvePath(directory, main) : undefined;
}

/**
 * The index file the ES module resolver would find for a directory `request` that
 * Node.js resolved to an index with an extension it tries later — `index.json` beside
 * `index.ts`, say — when one exists.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {string | undefined}
 */
function directoryIndexSource(request, filename, resolved) {
  const directory = directoryNamed(request, filename, resolved);
  if (dirname(resolved) !== directory || !basename(resolved).startsWith("index.")) {
    return undefined;
  }
  // A `main` that names the index file Node.js found is that file, not a fallback.
  const main = directoryMain(directory);
  if (
    main !== undefined &&
    (main === resolved || (!isFile(main) && resolved.startsWith(`${main}.`)))
  ) {
    return undefined;
  }
  return extensionlessSource("index", join(directory, basename(resolved)));
}

/**
 * The file the ES module resolver would find for a directory whose `package.json` names
 * an extensionless `main` that Node.js completed with an extension it tries later —
 * `./src/entry` to `entry.json` beside `entry.ts`, say — when one exists.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string} resolved
 * @returns {string | undefined}
 */
function directoryMainOrderSource(request, filename, resolved) {
  const main = directoryMain(directoryNamed(request, filename, resolved));
  // A `main` that is a file is what Node.js loaded; one it completed is not, dots in
  // its name (`./src/entry.prod`) or not.
  if (main === undefined || isFile(main)) {
    return undefined;
  }
  if (resolved.startsWith(`${main}.`)) {
    return extensionlessSource(main, resolved);
  }
  // A `main` that names a directory, completed with that directory's index.
  return dirname(resolved) === main && basename(resolved).startsWith("index.")
    ? extensionlessSource("index", resolved)
    : undefined;
}

/**
 * Whether a bare `request` from a TypeScript or JSX `parent` outside `node_modules`, or
 * a JavaScript one compiled to CommonJS from an ES module, mapped to a file: through a
 * package's `imports`, `exports` or `main`.
 *
 * @param {string} request
 * @param {{ filename?: string | null, exports?: unknown } | null | undefined} parent
 * @param {string} resolved
 * @param {(path: string) => boolean} transformsDep the binding's function
 * @returns {boolean}
 */
function mapsToProjectFile(request, parent, resolved, transformsDep) {
  const filename = parent?.filename;
  return (
    typeof filename === "string" &&
    (SOURCE_FILE.test(filename) ||
      ((filename.endsWith(".js") || extname(filename) === "") &&
        /** @type {{ __esModule?: unknown } | undefined} */ (parent?.exports)?.__esModule ===
          true)) &&
    (!inNodeModules(filename) || compiledDependency(parent, transformsDep)) &&
    !PATH_REQUEST.test(request) &&
    !isBuiltin(request) &&
    isAbsolute(resolved)
  );
}

/**
 * Whether a JavaScript `parent` was compiled to CommonJS from an ES module, and asks for
 * a relative or absolute `request`. In `node_modules`, only one oxc-node compiled. Its first statement marks `exports` with
 * `__esModule`, before any `require()`, as `tsc`'s output does.
 *
 * @param {string} request
 * @param {{ filename?: string | null, exports?: unknown } | null | undefined} parent
 * @param {(path: string) => boolean} transformsDep the binding's function
 * @returns {boolean}
 */
function compiledFromEsm(request, parent, transformsDep) {
  const filename = parent?.filename;
  const exports = parent?.exports;
  return (
    typeof filename === "string" &&
    // An extensionless entry (`bin/run`) is JavaScript too.
    (filename.endsWith(".js") || extname(filename) === "") &&
    (!inNodeModules(filename) || compiledDependency(parent, transformsDep)) &&
    PATH_REQUEST.test(request) &&
    exports != null &&
    /** @type {{ __esModule?: unknown }} */ (exports).__esModule === true
  );
}

/**
 * The missing file Node.js mapped a bare `request` to through a package's `imports` or
 * `exports`, as its error names it, or `""`. A package that is not there at all is
 * named by the request itself.
 *
 * @param {{ message?: unknown }} error
 * @param {string} request
 * @returns {string}
 */
function mappedFile(error, request) {
  const mapped = /^Cannot find module '(.+)'/.exec(String(error.message))?.[1];
  return mapped !== undefined && mapped !== request && isAbsolute(mapped) ? mapped : "";
}

/**
 * The file the ES module resolver finds for a relative or absolute `request` from
 * `filename`, when Node.js' CommonJS resolution found none.
 *
 * It maps the request with the conditions Node.js resolved it with: those a
 * `module.registerHooks()` hook passed on, which Node.js hands `_resolveFilename` as
 * `options.conditions`, or the ones Node.js starts with.
 *
 * @param {string} request
 * @param {string} filename
 * @param {Iterable<string>} conditions
 * @param {import("./cjs-resolve.mjs").CjsResolveBinding} binding
 * @returns {string | undefined}
 */
function resolveNative(request, filename, conditions, binding) {
  // `#`, `?` and `%` are part of a CommonJS file name, but the ES module resolver reads
  // a fragment, a query or an escape there, and would find another file. A bare `#`
  // names a package `imports` entry. Outside Windows a `\` is part of a file name too, where
  // the ES module resolver reads a separator.
  if (
    (PATH_REQUEST.test(request) ? /[#?%]/.test(request) : /[?%]/.test(request)) ||
    (process.platform !== "win32" && request.includes("\\"))
  ) {
    return undefined;
  }
  const { takeWatchDependencies, watch } = binding;
  try {
    const found = findImport(request, filename, [...conditions], binding);
    // In an ES module, `//a/b` is a URL with the host `a`, and only an alias maps it to a file.
    // Here it is the path `/a/b`.
    if (found === undefined && process.platform !== "win32" && request.startsWith("//")) {
      return resolveNative(request.replace(/^\/+/, "/"), filename, conditions, binding);
    }
    return found;
  } catch {
    return undefined;
  } finally {
    // Resolving records the files it looked for, and the tsconfig it read; it expands no glob.
    if (watch) {
      flush(watch, takeWatchDependencies);
    }
  }
}

/**
 * The file that the binding finds for an import of `request` in `filename`.
 *
 * @param {string} request
 * @param {string} filename
 * @param {string[]} conditions
 * @param {import("./cjs-resolve.mjs").CjsResolveBinding} binding
 * @returns {string | undefined}
 */
function findImport(request, filename, conditions, { createResolve, resolveForRequire }) {
  if (resolveForRequire) {
    const parent = resolvePath(filename);
    const found = resolveForRequire(process.cwd(), parent, request, conditions);
    // The path can hold the `/` or the `..` of the request, and modules are kept by path.
    return found === null ? undefined : resolvePath(found);
  }
  const { url } = /** @type {{ url: string }} */ (
    createResolve(
      { getCurrentDirectory: () => process.cwd() },
      request,
      { conditions, importAttributes: {}, parentURL: pathToFileURL(filename).href },
      // Called with the file it found, or with the request itself.
      (url) => ({ url }),
    )
  );
  return typeof url === "string" && url.startsWith("file:") ? fileURLToPath(url) : undefined;
}

/**
 * The file the ES module resolver finds for `target`, a path that an alias in the tsconfig of
 * `filename` maps to.
 *
 * @param {string} target
 * @param {string} filename
 * @param {Iterable<string>} conditions
 * @param {import("./cjs-resolve.mjs").CjsResolveBinding} binding
 * @returns {string | undefined}
 */
function resolveAliased(target, filename, conditions, binding) {
  let request = target;
  // `"*"` or `"/*"` would map the path again. No alias maps a relative request. `baseUrl` maps
  // the path to itself.
  const mapsAgain = binding
    .tsconfigPathCandidates(process.cwd(), filename, target)
    .some((path) => resolvePath(path) !== resolvePath(target));
  if (mapsAgain) {
    const parent = relative(dirname(filename), dirname(target));
    // On another drive of Windows, no relative path leads to it.
    if (!isAbsolute(parent)) {
      // The name stays in the request: `./` for the directory of `filename` would find its index
      // before a file with the same name beside it.
      request = `./${join(parent, basename(target)).replaceAll(sep, "/")}`;
      if (DIRECTORY_ONLY.test(target)) {
        request += "/";
      }
    }
  }
  return resolveNative(request, filename, conditions, binding);
}

/**
 * The source an explicit request for compiled output names, as the ES module resolver
 * tries it before what Node.js completed the request with: beside the output, or in
 * its place when it is missing (`./dep.js` finds `dep.jsx` before `dep.js.json`).
 *
 * @param {string} path
 * @returns {string | undefined}
 */
function explicitSource(path) {
  return isFile(path) ? sourceBeside(path) : sourcesFor(path, MISSING_OUTPUT_SOURCES).find(isFile);
}

/**
 * The TypeScript file a resolved JavaScript file may be compiled from, when it exists.
 *
 * @param {string} filename
 * @returns {string | undefined}
 */
function sourceBeside(filename) {
  return sourcesFor(filename, SOURCES_BEFORE_OUTPUT).find(isFile);
}

/**
 * The file the ES module resolver would find for an extensionless `request` that
 * Node.js resolved to `filename` by adding an extension it tries later, when one exists.
 *
 * @param {string} request
 * @param {string} filename
 * @returns {string | undefined}
 */
function extensionlessSource(request, filename) {
  // A request that names its file's extension resolves to that very name.
  const name = basename(request);
  const file = basename(filename);
  if (!file.startsWith(`${name}.`)) {
    return undefined;
  }
  const added = file.slice(name.length);
  const stem = filename.slice(0, -added.length);
  // An extension the ES module resolver does not try (`.es6`, `.es`) keeps its file.
  const index = SOURCE_EXTENSIONS.indexOf(added);
  return index === -1
    ? undefined
    : SOURCE_EXTENSIONS.slice(0, index)
        .map((extension) => stem + extension)
        .find(isFile);
}

/**
 * The files a relative or absolute request for compiled output may name, from `table`.
 *
 * @param {string} request
 * @param {Record<string, string[]>} table
 * @returns {string[]}
 */
function sourcesFor(request, table) {
  if (!PATH_REQUEST.test(request)) {
    return [];
  }
  const extension = /\.[cm]?jsx?$/.exec(request)?.[0];
  const sources = extension && table[extension];
  return sources ? sources.map((source) => request.slice(0, -extension.length) + source) : [];
}
