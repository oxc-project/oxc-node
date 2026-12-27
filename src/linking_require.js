// `lower_runner_to_commonjs` puts this at the start of a file that the load hook compiles to
// CommonJS, where Node.js gives the file a `require()` of its own (`REQUIRE_READS_DISK`). It is
// the only `require()` without a `cache`.
//
// It runs the text on the disk of a file that the load hook leaves to the CommonJS loader, so
// the CommonJS loader gets the TypeScript ones. This is only for the requests of the file itself.
// Node.js still runs that text for a JavaScript file or an ES module that it loads and that
// requires a TypeScript one.
//
// On some of these releases it also cannot link an ES module that has imports (`CANNOT_LINK`),
// and it keeps a module that it failed to link, so nothing can load the module afterwards. There,
// a hook reads each ES module first, and stops the load of one that has a static import. The
// CommonJS loader can link: it runs an ES module whose only import is the stopped one, by its
// URL. This `require()` then finds it linked.
//
// The code of the file can declare any name but those in `COMMONJS_RESERVED`, so this uses
// another global only in a `try`.
if (!require.cache) {
  require = ((load, Module, cannotLink) => {
    // For all files. The first file gets the built-in modules, before the program can replace
    // `process`, and not in a hook, which a request for one would call again.
    const key = Symbol.for("@oxc-node/core:linking-require");
    let state = Module[key];
    if (state === undefined) {
      let builtin;
      try {
        // Not a request, because the hooks of the program see one.
        builtin = globalThis.process.getBuiltinModule.bind(undefined);
      } catch {
        // The file declares a `globalThis`, or the program replaced `process`.
      }
      builtin ??= Module.createRequire(module.filename);
      state = {
        // The number of ES modules that run an import for this now.
        running: 0,
        toPath: builtin("node:url").fileURLToPath,
        decoder: new (builtin("node:util").TextDecoder)(),
        isProxy: builtin("node:util").types.isProxy,
        getCallSites: builtin("node:util").getCallSites,
        // Not the global `Error`, which the program can replace.
        Error: builtin("node:vm").runInThisContext("Object.getPrototypeOf(TypeError)"),
        // Not its `readFileSync`, which a test can replace for a time.
        fs: builtin("node:fs"),
        escape: builtin("node:querystring").escape,
        registerHooks: Module.registerHooks,
        // The files that the load hook left to the CommonJS loader, by URL, and whether the
        // `require()` of a compiled file keeps them too.
        uncompiled: Object.create(null),
      };
      if (Object.isExtensible(Module)) {
        Module[key] = state;
      }
    }
    if (!state.registerHooks) {
      // The program removed it.
      return load;
    }
    const { toPath } = state;

    // Whether an ES module has the start and the end of a static import or a re-export. Text in
    // a comment can match too, which costs only the import by another module.
    const mayImport = (source) => {
      const code = typeof source === "string" ? source : state.decoder.decode(source ?? undefined);
      return (
        /(?:^|[\n\r\u2028\u2029;})]|\*\/)[^\S\n\r\u2028\u2029]*(?:import(?![\w$]|\s*[(.:=,)])|export\s*[{*/])/.test(
          code,
        ) && /\b(?:import|from)\s*["'/]/.test(code)
      );
    };

    // Node.js marks a file that the CommonJS loader did not start.
    const unstarted = Object.getOwnPropertySymbols(module).find(
      ({ description }) => description === "kIsCachedByESMLoader",
    );

    // Other code can make requests too: a hook that loads a module to resolve another one, or a
    // patched `Module._resolveFilename` that calls `parent.require()`. The CommonJS loader has no
    // import attributes.
    const isFrom = ({ parentURL, importAttributes }, filename, commonjs = false) =>
      (importAttributes === undefined) === commonjs &&
      parentURL?.startsWith("file:") &&
      toPath(parentURL) === filename;

    const fromDisk = (path) => ({
      format: "commonjs",
      source: state.fs.readFileSync(path, "utf8"),
    });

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
        return { ...fromDisk(toPath(url)), shortCircuit: true, fromDisk: true };
      }
    };

    // The hooks for the request that is made now. A patched `Module._resolveFilename` can call
    // the `require()` of this file, whose request the hooks of the outer one must not take.
    let current;

    // Gives the next request from `filename` these results, in place of the other hooks. `loaded`
    // is a function, because a patched `Module._load` can answer without the file. It can also
    // make requests of its own first, so a request of the CommonJS loader has to be for `path`.
    const provide = (filename, resolved, loaded, path) => {
      const commonjs = path !== undefined;
      let provided = false;
      const hooks = state.registerHooks({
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

    // With such a prototype, Node.js warns about a name that an unfinished file does not export
    // yet. It removes the proxy only from a file that the CommonJS loader started.
    const warns = (file) => {
      // Not `file.exports`, which can be a getter that calls the `require()` of the file.
      const exports = Object.getOwnPropertyDescriptor(file, "exports")?.value;
      return (
        Object(exports) === exports &&
        !state.isProxy(exports) &&
        Object.isExtensible(exports) &&
        state.isProxy(Object.getPrototypeOf(exports))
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

    // The functions on the call stack. `util.getCallSites()` gives no more than 200, and then
    // `Error` gives all of them. This does not call an accessor that the program put there.
    const getFrames = () => {
      const sites = state.getCallSites(200, { sourceMap: false });
      if (sites.length < 200) {
        return sites;
      }
      const { Error } = state;
      const limit = Object.getOwnPropertyDescriptor(Error, "stackTraceLimit");
      const prepare = Object.getOwnPropertyDescriptor(Error, "prepareStackTrace");
      const define = (name, descriptor) =>
        descriptor ? Object.defineProperty(Error, name, descriptor) : delete Error[name];
      const replace = (name, before, value) =>
        define(name, { configurable: before?.configurable ?? true, value, writable: true });
      let frames;
      try {
        replace("stackTraceLimit", limit, 1 / 0);
        replace("prepareStackTrace", prepare, (_, all) => {
          frames = all.map((site) => ({
            functionName: site.getFunctionName(),
            scriptName: site.getFileName(),
          }));
          return frames;
        });
        // Node.js calls the function when something reads the `stack`.
        const { stack } = new Error();
        if (stack === frames) {
          return frames;
        }
      } catch {
        // The program froze `Error`, or the call stack is almost full.
      } finally {
        define("stackTraceLimit", limit);
        define("prepareStackTrace", prepare);
      }
      return sites;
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

    // Runs an ES module that imports the module with these results.
    const link = (resolved, loaded) => {
      const importer = new Module(`${module.filename}?import=${state.escape(resolved.url)}`);
      importer.filename = importer.id;
      const hooks = provide(importer.id, resolved, loaded);
      current = hooks;
      state.running += 1;
      try {
        importer._compile('import "linked";', importer.id, "module");
      } catch (error) {
        // `load` reports it with the name of the module.
        if (error?.code !== "ERR_REQUIRE_ASYNC_MODULE") {
          throw error;
        }
      } finally {
        state.running -= 1;
        hooks.deregister();
      }
    };

    const linkingRequire = (id) => {
      const before = current;
      const restore = startCallers();
      try {
        // `load` ends the process for an ES module that the CommonJS loader linked and that
        // still runs. The CommonJS loader throws `ERR_REQUIRE_CYCLE_MODULE`.
        if (state.running > 0) {
          return module.require(id);
        }
        let resolved;
        let uncompiled;
        let cached;
        let loaded;
        // Apart from the `load` hook: with a `resolve` hook, an `import()` that `id` runs puts
        // an unfinished module where `load` finds it.
        const resolver = state.registerHooks({
          resolve(specifier, context, nextResolve) {
            if (current !== hooks || !isFrom(context, module.filename)) {
              return nextResolve(specifier, context);
            }
            resolver.deregister();
            resolved = nextResolve(specifier, context);
            // The CommonJS loader forgets a file that failed, and other code can delete one.
            uncompiled = state.uncompiled[resolved.url];
            if (uncompiled?.linked || (uncompiled && Module._cache[toPath(resolved.url)])) {
              throw hooks;
            }
            uncompiled = undefined;
            return resolved;
          },
        });
        const hooks = state.registerHooks({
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
              (result.fromDisk || result.source == null) &&
              /^file:[^?#]+\.(?:[cm]?ts|[jt]sx)(?:[?#]|$)/.test(url)
            ) {
              // The next hooks ran already, so the CommonJS loader gets the text from here. This
              // reads the file once, because the file can replace `fs.readFileSync`.
              let disk = result.fromDisk ? result : undefined;
              loaded = () => (disk ??= fromDisk(toPath(url)));
              uncompiled = state.uncompiled[url] = { linked: false };
              throw hooks;
            }
            return result;
          },
        });
        current = hooks;
        try {
          return load(id);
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
          return load(id);
        } finally {
          current.deregister();
        }
      } finally {
        current = before;
        restore();
      }
    };
    return Object.assign(linkingRequire, load);
  })(require, module.constructor, CANNOT_LINK);
}
