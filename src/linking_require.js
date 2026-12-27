// `LINKING_REQUIRE` runs this once, for all files that the load hook compiles to CommonJS
// where Node.js gives such a file a `require()` of its own (`REQUIRE_READS_DISK`). The function
// that it returns wraps that `require()` for one file.
//
// The `require()` runs the text on the disk of a file that the load hook leaves to the CommonJS
// loader, so the CommonJS loader gets the TypeScript ones. This is only for the requests of the
// file itself. Node.js still runs that text for a JavaScript file or an ES module that it loads
// and that requires a TypeScript one.
//
// On some of these releases it also cannot link an ES module that has imports (`cannotLink`),
// and it keeps a module that it failed to link, so nothing can load the module afterwards. There,
// a hook reads each ES module first, and stops the load of one that has a static import. The
// CommonJS loader can link: it runs an ES module whose only import is the stopped one, by its
// URL. This `require()` then finds it linked.
//
// This keeps the built-in modules that it needs, because the program can replace the globals.
// oxlint-disable-next-line no-unused-expressions -- `LINKING_REQUIRE` calls it
(Module, builtin, cannotLink) => {
  "use strict";

  const { registerHooks } = Module;
  if (!registerHooks) {
    // The program removed it.
    return (load) => load;
  }
  const { fileURLToPath: toPath } = builtin("node:url");
  const { getCallSites, TextDecoder, types } = builtin("node:util");
  const { escape } = builtin("node:querystring");
  const decoder = new TextDecoder();
  const { runInNewContext } = builtin("node:vm");
  // Not its `readFileSync`, which a test can replace for a time.
  const fs = builtin("node:fs");
  const { parse } = JSON;
  // The files that the load hook left to the CommonJS loader, by URL, and whether the `require()`
  // of a compiled file keeps them too.
  const allUncompiled = Object.create(null);
  // The URLs that a compiled file loaded in another way. Node.js does not run these again.
  const allLoaded = Object.create(null);
  // The last file that `loadNext` read, with its URL.
  let disk;
  // A function that gives the whole call stack, for `getFrames`.
  let getAllFrames;
  // The number of ES modules that run an import for this now.
  let running = 0;
  // The symbol with which Node.js marks a file that the CommonJS loader did not start.
  let unstarted;
  // The last value of each JSON file that the CommonJS loader read, by path.
  const allJson = Object.create(null);

  // Whether an ES module has the start and the end of a static import or a re-export. Text in
  // a comment can match too, which costs only the import by another module.
  const mayImport = (source) => {
    const code = typeof source === "string" ? source : decoder.decode(source ?? undefined);
    return (
      /(?:^|[\n\r\u2028\u2029;})]|\*\/)[^\S\n\r\u2028\u2029]*(?:import(?![\w$]|\s*[(.:=,)])|export\s*[{*/])/.test(
        code,
      ) && /\b(?:import|from)\s*["'/]/.test(code)
    );
  };

  // Other code can make requests too: a hook that loads a module to resolve another one, or a
  // patched `Module._resolveFilename` that calls `parent.require()`. The CommonJS loader has no
  // import attributes.
  const isFrom = ({ parentURL, importAttributes }, filename, commonjs = false) =>
    (importAttributes === undefined) === commonjs &&
    parentURL?.startsWith("file:") &&
    toPath(parentURL) === filename;

  const fromText = (source) => ({ format: "commonjs", source });
  const fromDisk = (path) => fromText(fs.readFileSync(path, "utf8"));

  // With a hook like these, Node.js 24.8 to 24.11.0 reject the null source that stands for a
  // CommonJS file on the disk.
  const loadNext = (url, context, nextLoad) => {
    try {
      return nextLoad(url, context);
    } catch (error) {
      if (
        error?.code !== "ERR_INVALID_RETURN_PROPERTY_VALUE" ||
        !error.message.endsWith('from the "load" hook but got null.') ||
        context.format === "module" ||
        !url.startsWith("file:")
      ) {
        throw error;
      }
      disk = { ...fromDisk(toPath(url)), url };
      return { format: disk.format, source: disk.source, shortCircuit: true };
    }
  };

  // With such a prototype, Node.js warns about a name that an unfinished file does not export
  // yet. It removes the proxy only from a file that the CommonJS loader started.
  const warns = (file) => {
    // Not `file.exports`, which can be a getter that calls the `require()` of the file.
    const exports = Object.getOwnPropertyDescriptor(file, "exports")?.value;
    return (
      Object(exports) === exports &&
      !types.isProxy(exports) &&
      Object.isExtensible(exports) &&
      types.isProxy(Object.getPrototypeOf(exports))
    );
  };

  // Marks an unfinished file as started, and returns a function that undoes this.
  const start = (file) => {
    const before = warns(file);
    file[unstarted] = false;
    return () => {
      file[unstarted] = true;
      if (!before && warns(file)) {
        Object.setPrototypeOf(file.exports, Object.prototype);
      }
    };
  };

  // Throws the `RangeError` of a full call stack now, and not from code that undoes a change.
  const needStack = (calls) => calls > 0 && needStack(calls - 1);

  // The functions on the call stack. `util.getCallSites()` gives no more than 200, and then the
  // `Error` of another context gives all of them. The program can change or freeze its own one.
  const getFrames = () => {
    const sites = getCallSites(200, { sourceMap: false });
    if (sites.length < 200) {
      return sites;
    }
    getAllFrames ??= runInNewContext(
      `Error.stackTraceLimit = 1 / 0;
      Error.prepareStackTrace = (_, sites) =>
        sites.map((site) => ({
          functionName: site.getFunctionName(),
          scriptName: site.getFileName(),
        }));
      () => new Error().stack;`,
    );
    return getAllFrames();
  };

  // Marks the files that wait for this request as started. Without it, the CommonJS loader runs
  // such a file again for a file below it that imports it back. It must do that for a file that
  // failed, so this looks for the function of Node.js that runs a file. The files can be
  // JavaScript, which does not have this script.
  const startCallers = () => {
    const undo = [];
    getFrames().forEach(({ functionName, scriptName }, index, frames) => {
      if (
        functionName !== "loadCJSModule" ||
        scriptName !== "node:internal/modules/esm/translators"
      ) {
        return;
      }
      // Node.js 24.15 and later name the script of a file by its URL.
      const name = frames[index - 1]?.scriptName;
      const file = Module._cache[name?.startsWith("file:") ? toPath(name) : name];
      if (file?.[unstarted] && !file.loaded) {
        undo.push(start(file));
      }
    });
    return () => undo.forEach((restore) => restore());
  };

  // Whether a request with this result runs no file. Only the loader of ES modules has import
  // attributes. It does not run a file of `allLoaded` again, even one that still runs, and it
  // does not look at `Module._cache`, where a program can put a mock.
  const isLoaded = ({ importAttributes }, { format, url }) => {
    if (url.startsWith("node:") || (importAttributes !== undefined && allLoaded[url])) {
      return true;
    }
    try {
      return (
        !/^module\b/.test(format) &&
        /^file:[^?#]+$/.test(url) &&
        Module._cache[toPath(url)]?.loaded === true
      );
    } catch {
      // A hook of the program can give a URL that is no path.
      return false;
    }
  };

  // Whether an accessor that calls this got its own call from this file of Node.js.
  const isCalledFrom = (file, name) => {
    const site = getCallSites(3, { sourceMap: false })[2];
    return (
      site?.scriptName === `node:internal/modules/${file}` &&
      (name === undefined || site.functionName === name)
    );
  };

  const isJson = (path) => {
    try {
      parse(fs.readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
      return true;
    } catch {
      return false;
    }
  };

  // The `require()` of a JavaScript file fails for a JSON file that the CommonJS loader read
  // first, because Node.js then does not keep the file for it. This hides the file from the
  // function of Node.js that looks for it.
  const keepJson = (file, path) => {
    const found = Object.getOwnPropertyDescriptor(Module._cache, path);
    if (found?.value !== file || !found.configurable) {
      return;
    }
    allJson[path] = file.exports;
    let entry = file;
    let hides;
    Object.defineProperty(Module._cache, path, {
      configurable: true,
      enumerable: true,
      get() {
        if (!isCalledFrom("esm/translators", "jsonStrategy")) {
          return entry;
        }
        // That function then parses the text of the file, which can have changed. A handler of
        // the program can also read a file that is not JSON.
        hides ??= isJson(path);
        return hides ? undefined : entry;
      },
      set(value) {
        if (!isCalledFrom("esm/translators", "jsonStrategy")) {
          entry = value;
          return;
        }
        // The program can read the file again or replace its `exports`.
        Object.defineProperty(value, "exports", {
          get() {
            const cached = Module._cache[path];
            return cached ? cached.exports : allJson[path];
          },
        });
      },
    });
  };

  // Calls `keepJson` for each JSON file that the CommonJS loader reads from now on. Programs mark,
  // compare and restore the handler, so only the CommonJS loader gets another one.
  const shareJson = () => {
    const found = Object.getOwnPropertyDescriptor(Module._extensions, ".json");
    if (typeof found?.value !== "function" || !found.configurable) {
      return;
    }
    let handler = found.value;
    const readShared = function (file, path) {
      const result = Reflect.apply(handler, this, arguments);
      keepJson(file, path);
      return result;
    };
    Object.defineProperty(Module._extensions, ".json", {
      configurable: true,
      enumerable: true,
      get: () =>
        typeof handler === "function" && isCalledFrom("cjs/loader") ? readShared : handler,
      set(value) {
        handler = value;
      },
    });
  };

  shareJson();

  return (load, module) => {
    if (load.cache) {
      // Another loader runs the file, with an ordinary `require()`.
      return load;
    }
    unstarted ??= Object.getOwnPropertySymbols(module).find(
      ({ description }) => description === "kIsCachedByESMLoader",
    );

    // The hooks for the request that is made now. A patched `Module._resolveFilename` can call
    // the `require()` of this file, whose request the hooks of the outer one must not take.
    let current;

    // Gives the next request from `filename` these results, in place of the other hooks. `loaded`
    // is a function, because a patched `Module._load` can answer without the file. It can also
    // make requests of its own first, so a request of the CommonJS loader has to be for `path`.
    const provide = (filename, resolved, loaded, path) => {
      const commonjs = path !== undefined;
      let provided = false;
      const hooks = registerHooks({
        resolve(specifier, context, nextResolve) {
          if (
            provided ||
            current !== hooks ||
            !isFrom(context, filename, commonjs) ||
            (commonjs && specifier !== path)
          ) {
            return nextResolve(specifier, context);
          }
          provided = true;
          if (loaded === undefined) {
            hooks.deregister();
          }
          return { ...resolved, shortCircuit: true };
        },
        load(url, context, nextLoad) {
          if (url !== resolved.url) {
            return loadNext(url, context, nextLoad);
          }
          hooks.deregister();
          // The CommonJS loader has formats of its own for a TypeScript file.
          const result = loaded();
          const format = commonjs ? context.format : result.format;
          return { ...result, format, shortCircuit: true };
        },
      });
      return hooks;
    };

    // Runs an ES module that imports the module with these results.
    const link = (resolved, loaded) => {
      const importer = new Module(`${module.filename}?import=${escape(resolved.url)}`);
      importer.filename = importer.id;
      const hooks = provide(importer.id, resolved, loaded);
      current = hooks;
      running += 1;
      try {
        importer._compile('import "linked";', importer.id, "module");
      } catch (error) {
        // `load` reports it with the name of the module.
        if (error?.code !== "ERR_REQUIRE_ASYNC_MODULE") {
          throw error;
        }
      } finally {
        running -= 1;
        hooks.deregister();
      }
    };

    const linkingRequire = (id) => {
      needStack(100);
      // The program can remove the handler and add it again.
      shareJson();
      const before = current;
      // The time to find the callers depends on the number of functions on the call stack, so
      // this waits for a request that can run a file. Other code can make that one: a hook or a
      // patched function of the CommonJS loader.
      let restore;
      const watcher = registerHooks({
        resolve(specifier, context, nextResolve) {
          const result = nextResolve(specifier, context);
          if (!restore && !isLoaded(context, result)) {
            watcher.deregister();
            restore = startCallers();
          }
          return result;
        },
      });
      try {
        // `load` ends the process for an ES module that the CommonJS loader linked and that
        // still runs. The CommonJS loader throws `ERR_REQUIRE_CYCLE_MODULE`.
        if (running > 0) {
          return module.require(id);
        }
        let resolved;
        let uncompiled;
        let cached;
        let loaded;
        // Apart from the `load` hook: with a `resolve` hook, an `import()` that `id` runs puts
        // an unfinished module where `load` finds it.
        const resolver = registerHooks({
          resolve(specifier, context, nextResolve) {
            if (current !== hooks || !isFrom(context, module.filename)) {
              return nextResolve(specifier, context);
            }
            resolver.deregister();
            resolved = nextResolve(specifier, context);
            // The CommonJS loader forgets a file that failed, and other code can delete one.
            uncompiled = allUncompiled[resolved.url];
            if (uncompiled?.linked || (uncompiled && Module._cache[toPath(resolved.url)])) {
              throw hooks;
            }
            uncompiled = undefined;
            return resolved;
          },
        });
        const hooks = registerHooks({
          load(url, context, nextLoad) {
            if (resolved === undefined) {
              return loadNext(url, context, nextLoad);
            }
            hooks.deregister();
            // The next hooks can change the context.
            const { importAttributes } = context;
            const result = loadNext(url, context, nextLoad);
            if (url !== resolved.url || importAttributes === undefined) {
              // Node.js had `id` linked already, and runs it now.
              return result;
            }
            if (importAttributes.type === "json") {
              // `load` fails for a JSON file that the CommonJS loader read before. It reads a
              // file again for a URL with a query or a hash.
              cached =
                result.format === "json" && /^file:[^?#]+$/.test(url)
                  ? Module._cache[toPath(url)]
                  : undefined;
              if (cached?.loaded) {
                throw hooks;
              }
            } else if (cannotLink && /^module\b/.test(result.format) && mayImport(result.source)) {
              loaded = () => result;
              throw hooks;
            } else if (
              result.format === "commonjs" &&
              (result.source == null || (disk?.url === url && disk.source === result.source)) &&
              /^file:[^?#]+\.(?:[cm]?ts|[jt]sx)(?:[?#]|$)/.test(url)
            ) {
              // The next hooks ran already, so the CommonJS loader gets the text from here. This
              // reads the file once, because the file can replace `fs.readFileSync`.
              let text = result.source == null ? undefined : fromText(result.source);
              loaded = () => (text ??= fromDisk(toPath(url)));
              uncompiled = allUncompiled[url] = { linked: false };
              throw hooks;
            }
            return result;
          },
        });
        current = hooks;
        try {
          const exports = load(id);
          if (resolved) {
            allLoaded[resolved.url] = true;
          }
          return exports;
        } catch (error) {
          if (error !== hooks) {
            throw error;
          }
        } finally {
          resolver.deregister();
          hooks.deregister();
        }
        if (uncompiled) {
          const path = toPath(resolved.url);
          let exports;
          // The resolve hooks of the program ran already. This is not `module.require()`, which the
          // program can replace with the `require()` of this file.
          current = provide(module.filename, { url: resolved.url }, loaded, path);
          try {
            exports = Module._load(path, module);
          } finally {
            current.deregister();
          }
          // An `import()` of the file finds what this `require()` keeps. Without it, Node.js 24.8
          // to 24.11.0 fail as above if the program has a `load` hook. A `node:` name does not go
          // through `Module._resolveFilename`, which the program can patch.
          if (!uncompiled.linked && Module._cache[path]?.loaded) {
            current = provide(module.filename, resolved, loaded ?? (() => fromDisk(path)));
            try {
              load(`node:${resolved.url}`);
              uncompiled.linked = true;
            } catch {
              // The file is no longer on the disk. It ran, so this is not an error.
            } finally {
              current.deregister();
            }
          }
          return exports;
        }
        if (loaded === undefined) {
          return cached.exports;
        }
        link(resolved, loaded);
        current = provide(module.filename, resolved);
        try {
          const exports = load(id);
          allLoaded[resolved.url] = true;
          return exports;
        } finally {
          current.deregister();
        }
      } finally {
        current = before;
        watcher.deregister();
        restore?.();
      }
    };
    return Object.assign(linkingRequire, load);
  };
};
