// `lower_runner_to_commonjs` puts this at the start of a file that the load hook compiles to
// CommonJS, where Node.js gives the file a `require()` that cannot link an ES module that has
// imports (`REQUIRE_CANNOT_LINK`). It is the only `require()` without a `cache`.
//
// That `require()` keeps a module that it failed to link, so nothing can load the module
// afterwards. A hook therefore reads each ES module first, and stops the load of one that has a
// static import. The CommonJS loader can link: it runs an ES module whose only import is the
// stopped one, by its URL. This `require()` then finds it linked.
//
// The code of the file can declare any name but those in `COMMONJS_RESERVED`, so this uses no
// other global.
if (!require.cache) {
  require = ((load, Module) => {
    // The number of ES modules that run an import for this now, in all files.
    const key = Symbol.for("@oxc-node/core:linking-require");
    const state = Module[key] ?? { running: 0 };
    if (Object.isExtensible(Module)) {
      Module[key] = state;
    }

    // `process` first, because the hooks of the program see a request.
    const builtin = (name) =>
      (globalThis.process?.getBuiltinModule ?? Module.createRequire(module.filename))(name);
    const toPath = (url) => builtin("node:url").fileURLToPath(url);

    // Whether an ES module has the start and the end of a static import or a re-export. Text in
    // a comment can match too, which costs only the import by another module.
    const mayImport = (source) => {
      const code =
        typeof source === "string"
          ? source
          : new (builtin("node:util").TextDecoder)().decode(source ?? undefined);
      return (
        /(?:^|[\n\r\u2028\u2029;})]|\*\/)[^\S\n\r\u2028\u2029]*(?:import(?![\w$]|\s*[(.:=,)])|export\s*[{*/])/.test(
          code,
        ) && /\b(?:import|from)\s*["'/]/.test(code)
      );
    };

    // Other code can make requests too: a hook that loads a module to resolve another one.
    const isFrom = ({ parentURL }, filename) =>
      parentURL?.startsWith("file:") && toPath(parentURL) === filename;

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
        const source = builtin("node:fs").readFileSync(toPath(url));
        return { format: "commonjs", source, shortCircuit: true };
      }
    };

    // Gives the request from `filename` in `run` these results, in place of the other hooks.
    const provide = (filename, resolved, loaded, run) => {
      const hooks = Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          if (!isFrom(context, filename)) {
            return nextResolve(specifier, context);
          }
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
          return { ...loaded, shortCircuit: true };
        },
      });
      try {
        return run();
      } finally {
        hooks.deregister();
      }
    };

    let current;
    const linkingRequire = (id) => {
      // `load` ends the process for an ES module that the CommonJS loader linked and that still
      // runs. The CommonJS loader throws `ERR_REQUIRE_CYCLE_MODULE`.
      if (state.running > 0) {
        return module.require(id);
      }
      let resolved;
      let cached;
      let loaded;
      // Apart from the `load` hook: with a `resolve` hook, an `import()` that `id` runs puts an
      // unfinished module where `load` finds it.
      const resolver = Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          // A patched `Module._resolveFilename` can call the `require()` of this file.
          if (current !== hooks || !isFrom(context, module.filename)) {
            return nextResolve(specifier, context);
          }
          resolver.deregister();
          resolved = nextResolve(specifier, context);
          return resolved;
        },
      });
      const hooks = Module.registerHooks({
        load(url, context, nextLoad) {
          if (resolved === undefined) {
            return loadNext(url, context, nextLoad);
          }
          hooks.deregister();
          const result = loadNext(url, context, nextLoad);
          if (url !== resolved.url) {
            // Node.js had `id` linked already, and runs it now.
            return result;
          }
          if (context.importAttributes?.type === "json") {
            // `load` fails for a JSON file that the CommonJS loader read before.
            cached =
              result.format === "json" && url.startsWith("file:") && Module._cache[toPath(url)];
            if (cached?.loaded) {
              throw hooks;
            }
          } else if (result.format === "module" && mayImport(result.source)) {
            loaded = result;
            throw hooks;
          }
          return result;
        },
      });
      const outer = current;
      current = hooks;
      try {
        return load(id);
      } catch (error) {
        if (error !== hooks) {
          throw error;
        }
      } finally {
        current = outer;
        resolver.deregister();
        hooks.deregister();
      }
      if (loaded === undefined) {
        return cached.exports;
      }
      const name = builtin("node:querystring").escape(resolved.url);
      const importer = new Module(`${module.filename}?import=${name}`);
      importer.filename = importer.id;
      state.running += 1;
      try {
        provide(importer.id, resolved, loaded, () =>
          importer._compile('import "linked";', importer.id, "module"),
        );
      } catch (error) {
        // `load` reports it with the name of the module.
        if (error?.code !== "ERR_REQUIRE_ASYNC_MODULE") {
          throw error;
        }
      } finally {
        state.running -= 1;
      }
      return provide(module.filename, resolved, undefined, () => load(id));
    };
    return Object.assign(linkingRequire, load);
  })(require, module.constructor);
}
