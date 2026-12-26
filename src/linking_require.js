// `lower_runner_to_commonjs` puts this at the start of a file that the load hook compiles to
// CommonJS, where Node.js gives the file a `require()` that cannot link an ES module that has
// imports (`REQUIRE_CANNOT_LINK`). It is the only `require()` without a `cache`.
//
// That `require()` loads through the hooks. It keeps a module that it failed to link, so nothing
// can load that module afterwards. A hook therefore reads each ES module before Node.js keeps it,
// and stops the load of one that may have imports. The CommonJS loader then links the source that
// the hooks returned.
//
// The code of the file can declare any name but those in `COMMONJS_RESERVED`, so this uses no
// other global.
if (!require.cache) {
  require = ((load, Module) => {
    const nodeRequire = Module.createRequire(module.filename);
    const { fileURLToPath } = nodeRequire("node:url");
    const { TextDecoder } = nodeRequire("node:util");
    // What each URL that the CommonJS loader linked exports, for all files.
    const linked = (Module[Symbol.for("@oxc-node/core:linkedModules")] ??= { __proto__: null });

    const linkingRequire = (id) => {
      let target;
      let source;
      const hooks = Module.registerHooks({
        resolve(specifier, context, nextResolve) {
          const resolved = nextResolve(specifier, context);
          // The first request is the one for `id`. The module can make others while it runs.
          if (target === undefined) {
            target = resolved.url;
            if (target in linked) {
              throw hooks;
            }
          }
          return resolved;
        },
        load(url, context, nextLoad) {
          if (url !== target) {
            return nextLoad(url, context);
          }
          hooks.deregister();
          let loaded;
          try {
            loaded = nextLoad(url, context);
          } catch (error) {
            // With a hook like this one, Node.js 24.8 to 24.11.0 reject the null source that
            // stands for a CommonJS file. Load it again without the hook.
            throw error?.code === "ERR_INVALID_RETURN_PROPERTY_VALUE" ? hooks : error;
          }
          if (loaded.format === "module" && url.startsWith("file:")) {
            const text =
              typeof loaded.source === "string"
                ? loaded.source
                : new TextDecoder().decode(loaded.source);
            // No static import and no re-export goes without one of these words.
            if (/\b(?:import|from)\b/.test(text)) {
              source = text;
              throw hooks;
            }
          }
          return loaded;
        },
      });
      try {
        return load(id);
      } catch (error) {
        if (error !== hooks) {
          throw error;
        }
      } finally {
        hooks.deregister();
      }
      if (source !== undefined) {
        const filename = fileURLToPath(target);
        const esm = new Module(filename, module);
        esm.filename = filename;
        esm._compile(source, filename, "module");
        linked[target] = esm.exports;
      }
      return target in linked ? linked[target] : load(id);
    };
    return Object.assign(linkingRequire, load);
  })(require, module.constructor);
}
