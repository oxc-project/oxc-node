use std::{
    borrow::Cow,
    cell::{OnceCell, RefCell},
    collections::{HashMap, HashSet},
    env,
    ffi::{OsStr, OsString},
    fs,
    hash::{DefaultHasher, Hash, Hasher},
    io, iter, mem,
    path::{Component, Path, PathBuf},
    sync::{
        Arc, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError,
        atomic::{AtomicBool, Ordering},
    },
};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use oxc::{
    allocator::{Allocator, CloneIn, GetAllocator, TakeIn},
    ast::{
        AstKind, CommentPlacement,
        ast::{
            Argument, ArrayAssignmentTargetElement, ArrayPatternElement, ArrowFunctionExpression,
            AssignmentOperator, AssignmentTarget, AssignmentTargetMaybeDefault,
            AssignmentTargetProperty, AssignmentTargetRest, AwaitExpression, BindingPattern,
            BindingRestElement, CallExpression, Class, ClassElement, Declaration, Decorator,
            Directive, ExportDefaultDeclarationKind, Expression, ForOfStatement, FormalParameter,
            FunctionType, IdentifierName, IdentifierReference, ImportDeclarationSpecifier,
            JSXElement, JSXFragment, ObjectProperty, ObjectPropertyKind, Program,
            PropertyDefinitionType, PropertyKey, SimpleAssignmentTarget, Statement, StringLiteral,
            TSModuleReference, TSTypeQuery, TaggedTemplateExpression, TemplateLiteral,
            ThisExpression, VariableDeclaration,
        },
        builder::{AstBuild, AstBuilder},
    },
    ast_visit::{Visit, VisitMut, walk, walk_mut},
    codegen::{Codegen, CodegenOptions, CodegenReturn, CommentOptions},
    diagnostics::{
        Diagnostics, GraphicalReportHandler, GraphicalTheme, NamedSource, OxcDiagnostic,
    },
    parser::{ParseOptions, Parser, ParserReturn},
    semantic::{Scoping, SemanticBuilder, SymbolId},
    span::{SPAN, SourceType, Span},
    str::Ident,
    syntax::{module_record::ModuleRecord, node::NodeId, reference::Reference, scope::ScopeFlags},
    transformer::{
        ClassPropertiesOptions, CompilerAssumptions, DecoratorOptions, ES2022Options,
        ES2026Options, EnvOptions, HelperLoaderOptions, JsxOptions, JsxRuntime, Module,
        ProposalOptions, RewriteExtensionsMode, TransformOptions, Transformer, TransformerReturn,
        TypeScriptOptions,
    },
    transformer_plugins::ModuleRunnerTransform,
};
use oxc_resolver::{
    CompilerOptions, EnforceExtension, FileMetadata, FileSystem, FileSystemOs, ModuleType,
    PackageType, Resolution, ResolveContext as ResolverContext, ResolveError, ResolveOptions,
    ResolverGeneric, TsConfig, TsconfigDiscovery, TsconfigOptions, TsconfigReferences,
};
use oxc_sourcemap::{SourceMap, Token};
use phf::Set;
use rustc_hash::FxHashMap;

#[cfg(all(
    not(target_arch = "x86"),
    not(target_arch = "arm"),
    not(target_family = "wasm"),
    not(all(target_os = "windows", target_arch = "aarch64")),
    feature = "napi",
    not(feature = "default_global_allocator")
))]
#[global_allocator]
static ALLOC: mimalloc_safe::MiMalloc = mimalloc_safe::MiMalloc;

/// `import.meta.glob` expansion, a pass of [`transform_program`].
mod import_glob;

const BUILTIN_MODULES: Set<&str> = phf::phf_set! {
    "_http_agent",
    "_http_client",
    "_http_common",
    "_http_incoming",
    "_http_outgoing",
    "_http_server",
    "_stream_duplex",
    "_stream_passthrough",
    "_stream_readable",
    "_stream_transform",
    "_stream_wrap",
    "_stream_writable",
    "_tls_common",
    "_tls_wrap",
    "assert",
    "assert/strict",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "console",
    "constants",
    "crypto",
    "dgram",
    "diagnostics_channel",
    "dns",
    "dns/promises",
    "domain",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "path/posix",
    "path/win32",
    "perf_hooks",
    "process",
    "punycode",
    "querystring",
    "readline",
    "repl",
    "stream",
    "stream/consumers",
    "stream/promises",
    "stream/web",
    "string_decoder",
    "sys",
    "timers",
    "timers/promises",
    "tls",
    "trace_events",
    "tty",
    "url",
    "util",
    "util/types",
    "v8",
    "vm",
    "worker_threads",
    "zlib",
};

/// Where the `tsconfig.json` that applies to a given source file comes from.
///
/// `oxc_resolver` offers two discovery strategies and they are not
/// interchangeable, so the strategy chosen at startup has to be remembered:
///
/// * [`TsconfigDiscovery::Manual`] pins one config for the loader context. It is
///   also the only mode that [`Resolver::resolve`] consults, because that API
///   goes through `manual_tsconfig()` internally.
/// * [`TsconfigDiscovery::AutoStrict`] resolves a config per file, and
///   [`Resolver::resolve`] ignores it entirely. Only [`Resolver::find_tsconfig`]
///   sees it, so the config is looked up here and handed to `resolve_with_context`.
enum TsconfigSource {
    /// An explicit config requested through [`set_tsconfig_path`],
    /// `TS_NODE_PROJECT` or `OXC_TSCONFIG_PATH`. The exact same config applies
    /// to every file, including files inside `node_modules`.
    ///
    /// `None` means the requested path does not exist. That deliberately leaves
    /// the loader context with no config at all instead of falling back to discovery:
    /// somebody who names a config file explicitly does not want a different
    /// one silently substituted.
    Manual(Option<Arc<TsConfig>>),
    /// No config was requested explicitly, so each file gets the nearest
    /// ancestor `tsconfig.json` that actually claims it.
    ///
    /// This is what lets a file in a sub-project with no `tsconfig.json` of its
    /// own inherit the workspace root config, while still respecting
    /// `files` / `include` / `exclude` and project `references`: a root config
    /// whose `include` does not cover the file is skipped rather than applied.
    Auto,
}

/// Extensions that TypeScript only treats as program inputs when `allowJs` is on, and that a
/// specifier may name a TypeScript file with: the aliases of [`source_order`].
const JS_EXTENSIONS: [&str; 4] = ["js", "jsx", "mjs", "cjs"];

/// The outcome of [`TsconfigSource::nearest_in`].
enum Nearest {
    /// A usable config answers for the tree.
    Found(Arc<TsConfig>),
    /// The directory has no `tsconfig.json` that can be read; its parent is next.
    NotFound,
    /// The nearest config exists but does not parse; never memoized, so a
    /// corrected config is retried on the next resolution.
    Unusable,
}

/// Where the walk up of [`TsconfigSource::warn_skipped_unreadable`] ends.
#[derive(Clone, PartialEq, Eq)]
enum ScanEnd {
    /// Below this directory, whose config the lookup returned or failed on.
    Below(PathBuf),
    /// At the first config that can be read.
    FirstReadable,
    /// At the root of the file system.
    Root,
}

impl TsconfigSource {
    /// The `tsconfig.json` that governs `path`, if any, by strict ownership.
    ///
    /// This is the answer used for everything that changes emitted code — the
    /// transform API, the load hook, and the module-format decision. A config
    /// that does not claim the file does not get to compile it, which is the
    /// whole point of honouring `files` / `include` / `exclude`.
    ///
    /// `path` must be an absolute file path (not a `file://` URL); the resolver
    /// returns `None` for anything else.
    fn for_path(&self, resolver: &Resolver, path: &Path) -> Option<Arc<TsConfig>> {
        match self {
            Self::Manual(tsconfig) => tsconfig.clone(),
            Self::Auto => Self::discover(resolver, path),
        }
    }

    /// The `tsconfig.json` whose `paths` and `baseUrl` an importer's specifiers
    /// resolve against — [`Self::for_path`], plus a fallback for JavaScript and
    /// a nearest-ancestor fallback for bare specifiers from files no config
    /// claims at all.
    ///
    /// `oxc_resolver` applies TypeScript's own program-membership rule:
    /// `is_file_included_in_tsconfig` calls `is_extensionless_or_uncompiled_js`,
    /// which rejects `js` / `jsx` / `mjs` / `cjs` outright unless `allowJs` is
    /// set. So no config ever claims a plain JavaScript file, and such a file
    /// would silently lose every path alias and fail to resolve at runtime.
    ///
    /// But "is this file an input to the TypeScript program" is not the question
    /// being asked here. The question is "which project does this file belong to,
    /// **for the purpose of module resolution**", and a `.mjs` file sitting in
    /// `src/` resolves its imports the same way its `.ts` neighbours do. So when
    /// nothing claims a JavaScript file, ask again as if it were TypeScript.
    ///
    /// This deliberately stops at resolution and must never be used to pick
    /// compiler options. A config saying `exclude: ["src/**/*.js"]` has said, in
    /// as many words, that those files are not its program; applying its
    /// `experimentalDecorators` or `useDefineForClassFields` to them anyway
    /// would break the ownership rule this whole discovery scheme exists to
    /// honour. Keep the two lookups separate.
    ///
    /// When nothing claims the file at all — a script outside every `include`,
    /// the common `scripts/` directory next to a root config covering only
    /// `src/` — the last resort is the nearest ancestor `tsconfig.json`,
    /// whether or not it claims the file. That is the answer tsx gives to
    /// "which project does this file belong to", and it stays resolution-only
    /// for the same reason the probe does. `exclude` deliberately does not gate
    /// resolution either: tsx resolves a config's aliases for files `exclude`
    /// names, and only compiler options honour `exclude`, through
    /// [`Self::for_path`].
    ///
    /// The nearest-ancestor fallback serves bare package specifiers only.
    /// `paths` and `baseUrl` never match a `.`-prefixed specifier, and the one
    /// thing a tsconfig context adds to relative resolution in oxc_resolver is
    /// `rootDirs` (`resolve_tsconfig_compiler_options`), which tsx does not
    /// implement at all. Rooted and scheme-prefixed specifiers name a concrete
    /// target owned by Node.js or another loader, yet `resolve_with_context`
    /// tries `paths` first, so a catch-all mapping could redirect them;
    /// [`is_bare_specifier`] spells out the exact set, which is deliberately
    /// broader than tsx's gate for schemes.
    ///
    /// The probe path never has to exist: `claims_ownership_of` only matches
    /// `files` / `include` / `exclude` globs and project references against the
    /// string, and stats nothing but the candidate `tsconfig.json` files it walks
    /// past.
    fn for_importer(
        &self,
        resolver: &Resolver,
        path: &Path,
        specifier: &str,
    ) -> Option<Arc<TsConfig>> {
        match self {
            // An explicitly named config already applies to every file, so there
            // is nothing for the probe to recover.
            Self::Manual(tsconfig) => tsconfig.clone(),
            Self::Auto => Self::discover(resolver, path)
                .or_else(|| {
                    Self::probe_as_typescript(path)
                        .and_then(|probe| Self::discover(resolver, &probe))
                        .inspect(
                            |_| tracing::debug!(path = ?path, "tsconfig found via TypeScript probe"),
                        )
                })
                // See the doc comment above for why the nearest-ancestor
                // fallback serves bare package specifiers only.
                .or_else(|| {
                    if is_bare_specifier(specifier) {
                        Self::nearest(resolver, path).inspect(
                            |_| tracing::debug!(path = ?path, "tsconfig found as the nearest ancestor"),
                        )
                    } else {
                        None
                    }
                }),
        }
    }

    /// Ask the resolver which `tsconfig.json` claims `path`.
    ///
    /// `find_tsconfig` walks up from the file's own directory, skips anything
    /// that is not a readable file (so a *directory* named `tsconfig.json` does
    /// not stop the walk), caches per directory and per path, and returns `None`
    /// inside `node_modules`. A broken config somewhere up the tree is reported
    /// as an error; treat that as "no config" so that one bad ancestor cannot
    /// break every transform and every resolution below it.
    ///
    /// `find_tsconfig` also parses its argument as a specifier, so a `#` in
    /// the path would cut it short (`/p#1/src/main.tsx` reads as `/p`) and
    /// discovery would walk up from a directory nobody has. The resolver's
    /// `\0#` escape keeps the hash a file-name character. It is only applied
    /// to ASCII paths without `?`: the resolver drops the escape byte by byte,
    /// mangling multi-byte characters, and `?` has no escape at all.
    fn discover(resolver: &Resolver, path: &Path) -> Option<Arc<TsConfig>> {
        let original = path;
        let escaped;
        // Whether the resolver walks up from `path` itself rather than from
        // a truncated or lossily converted one.
        let mut faithful = true;
        let path = match path.to_str() {
            Some(text) => {
                let hash = memchr::memchr(b'#', text.as_bytes()).is_some();
                let query = memchr::memchr(b'?', text.as_bytes()).is_some();
                if hash && text.is_ascii() && !query {
                    escaped = PathBuf::from(text.replace('#', "\u{0}#"));
                    escaped.as_path()
                } else {
                    faithful = !hash && !query;
                    path
                }
            }
            None => {
                faithful = false;
                path
            }
        };
        let found = resolver.find_tsconfig(path);
        // Scanning a chain the walk never saw could report a config it never
        // skipped, so a path it cannot represent goes unscanned.
        if faithful {
            Self::warn_skipped_unreadable(resolver, original, &found);
        }
        match found {
            Ok(Some(tsconfig)) => {
                // oxc_resolver 11.25 loads a config whose `extends` or `references` target did
                // not load and reports it as a diagnostic; before it failed the whole load.
                // Either way one bad target is no config at all, as the comment above says.
                if let Some(diagnostic) = tsconfig.diagnostics().first() {
                    warn_once(format!(
                        "{}; ignoring it",
                        describe_tsconfig_error(&diagnostic.error)
                    ));
                    return None;
                }
                Some(tsconfig)
            }
            Ok(None) => {
                // Nothing claims the file, so the strict walk read past every config
                // without selecting one. 11.24 failed the whole load when a config it
                // walked named a target that did not load; report those as it did.
                Self::warn_unowned_diagnostics(resolver, original);
                None
            }
            Err(err) => {
                tracing::debug!(path = ?path, error = ?err, "failed to discover tsconfig");
                // Ignoring a broken config is what keeps one bad ancestor from failing
                // every file, but doing it silently hides why `paths` stopped applying
                // (issue #844).
                warn_once(format!("{}; ignoring it", describe_tsconfig_error(&err)));
                None
            }
        }
    }

    /// Report each ancestor `tsconfig.json` that `find_tsconfig` walked past
    /// because it could not be read (permission denied, any I/O error); the
    /// resolver skips those without returning an error (issue #844).
    ///
    /// The walk passed every candidate below the directory it stopped in: the
    /// one holding the config it returned or failed on, or none at all when no
    /// config claims the file. A config resolved through a project reference
    /// does not say which ancestor referenced it, so then the scan stops at the
    /// first config it can read, which may report fewer than were skipped but
    /// never one the walk did not reach. The outcome depends on the file, as
    /// ownership does.
    ///
    /// Everything above a directory is the same for every file below it, so a
    /// scan stops at the first directory that an earlier one with the same end
    /// went through. The resolver likewise keeps, for as long as this context
    /// lives, that a directory has no config it can read (issue #1014).
    fn warn_skipped_unreadable(
        resolver: &Resolver,
        path: &Path,
        found: &std::result::Result<Option<Arc<TsConfig>>, ResolveError>,
    ) {
        let Some(directory) = path.parent() else {
            return;
        };
        let stop = match found {
            Ok(Some(tsconfig)) => tsconfig.path().parent(),
            Err(ResolveError::TsconfigLoadFailed { path, .. }) => path.parent(),
            Ok(None) | Err(_) => None,
        };
        // Each import asks for the config of the file that it is in, so almost every call is for
        // a directory that is done. That is found by the text of the paths, which is much faster
        // to hash and to compare than their components.
        let stop_text = stop.map(Path::as_os_str);
        let context = loader_context();
        if stop_text == Some(directory.as_os_str())
            || context
                .scanned_unreadable
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(directory.as_os_str())
                .is_some_and(|ends| {
                    ends.iter().any(|end| match end {
                        ScanEnd::Below(stop) => stop_text == Some(stop.as_os_str()),
                        ScanEnd::FirstReadable => false,
                        ScanEnd::Root => stop_text.is_none(),
                    })
                })
        {
            return;
        }
        if !path.is_absolute() || path.components().any(|c| c.as_os_str() == "node_modules") {
            return;
        }
        let end = match stop {
            // Only a stop in the ancestor chain is one the walk can have reached.
            Some(stop) if directory.starts_with(stop) => ScanEnd::Below(stop.to_path_buf()),
            // A config found through a reference leaves no stop in the chain, and
            // then only the first config the scan can use is certainly reached.
            _ if matches!(found, Ok(Some(_))) => ScanEnd::FirstReadable,
            _ => ScanEnd::Root,
        };
        for dir in directory.ancestors() {
            if matches!(&end, ScanEnd::Below(stop) if dir == stop) {
                return;
            }
            {
                let mut scanned =
                    context.scanned_unreadable.lock().unwrap_or_else(PoisonError::into_inner);
                let ends = scanned.entry(dir.as_os_str().to_owned()).or_default();
                if ends.contains(&end) {
                    return;
                }
                ends.reserve_exact(1);
                ends.push(end.clone());
            }
            let candidate = dir.join("tsconfig.json");
            if !is_tsconfig_file(&candidate) {
                continue;
            }
            // A config that fails to load for any other reason is where a failed
            // walk stopped, and every config below it that loads did not claim the
            // file, or the walk would have stopped there instead.
            match resolver.resolve_tsconfig(&candidate) {
                Err(err) if is_io_failure(&err) => warn_unreadable(&err),
                Ok(_) if end != ScanEnd::FirstReadable => {}
                _ => return,
            }
        }
    }

    /// Report, the way the error arm below does, the first problem of an ancestor
    /// `tsconfig.json` the strict walk read past because none of them claims `path`:
    /// a target its `extends` or `references` names that did not load. 11.25 keeps
    /// those in `TsConfig::diagnostics` instead of failing the load, and the walk
    /// drops the configs it did not select with them. `find_tsconfig` walks nothing
    /// inside `node_modules`, so a dependency's own configs are never reported (issue #957).
    ///
    /// The problem that a directory leads to is the same for every file below it, so this
    /// stops at the first directory that an earlier call went through (issue #1014).
    fn warn_unowned_diagnostics(resolver: &Resolver, path: &Path) {
        if path.components().any(|c| c.as_os_str() == "node_modules") {
            return;
        }
        let context = loader_context();
        for dir in path.ancestors().skip(1) {
            if !context
                .scanned_unowned
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .insert(dir.as_os_str().to_owned())
            {
                return;
            }
            let candidate = dir.join("tsconfig.json");
            if !is_tsconfig_file(&candidate) {
                continue;
            }
            match resolver.resolve_tsconfig(&candidate) {
                // The strict walk skips an unreadable config and keeps walking, and
                // `warn_skipped_unreadable` has reported it already.
                Err(err) if is_io_failure(&err) => continue,
                // A config that fails to load ended the 11.24 walk here too.
                Err(err) => {
                    warn_once(format!("{}; ignoring it", describe_tsconfig_error(&err)));
                    return;
                }
                Ok(tsconfig) => {
                    if let Some(diagnostic) = tsconfig.diagnostics().first() {
                        warn_once(format!(
                            "{}; ignoring it",
                            describe_tsconfig_error(&diagnostic.error)
                        ));
                        return;
                    }
                }
            }
        }
    }

    /// The same path with a `.ts` extension, for a JavaScript-family file only.
    ///
    /// See [`Self::for_importer`], the sole caller, for why this exists.
    fn probe_as_typescript(path: &Path) -> Option<PathBuf> {
        let extension = path.extension()?.to_str()?;
        JS_EXTENSIONS.contains(&extension).then(|| path.with_extension("ts"))
    }

    /// The nearest ancestor `tsconfig.json`, whether or not it claims `path`.
    ///
    /// Resolution-only fallback for bare specifiers of importers no config
    /// claims (a script outside every `include`), matching tsx, which applies
    /// the found config's `paths` to every importer outside node_modules —
    /// including files `exclude` names. It runs after discovery and the
    /// JavaScript probe, so a config that claims the file always wins; it is
    /// never consulted for compiler options ([`Self::for_path`] keeps strict
    /// ownership) nor for specifiers that name a concrete target
    /// ([`is_bare_specifier`], see [`Self::for_importer`]).
    ///
    /// The outcome is memoized per walked directory in the loader context;
    /// `resolve_tsconfig` parses, builds and caches the config, so repeated
    /// imports from the same tree cost one parse and one walk. A broken config
    /// is handled exactly as [`Self::discover`] handles it, through
    /// `find_tsconfig_auto`: an unreadable one (permission denied, any I/O
    /// error) is skipped and the walk continues to a grandparent, while an
    /// unparseable one is treated as "no config" and stops the walk — never
    /// walk past it to a grandparent — and the failure is not memoized, so a
    /// corrected config is picked up on the next resolution.
    fn nearest(resolver: &Resolver, path: &Path) -> Option<Arc<TsConfig>> {
        // No paths resolution for dependencies, matching both tsx's dependency
        // gate and `find_tsconfig`, which returns None inside node_modules.
        // Without this guard the ancestor walk would escape node_modules and
        // hand a dependency the workspace root's aliases.
        if path.components().any(|c| c.as_os_str() == "node_modules") {
            return None;
        }
        let context = loader_context();
        let mut walked = Vec::new();
        let mut outcome = None;
        // The outcome depends only on the directory's ancestor chain (`skip(1)`
        // drops the file name), so every directory the walk goes through shares
        // it, and a walk ends at the first one that an earlier walk settled.
        for directory in path.ancestors().skip(1) {
            let settled = context
                .nearest_tsconfig
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .get(directory)
                .cloned();
            if let Some(settled) = settled {
                outcome = settled;
                break;
            }
            walked.push(directory);
            match Self::nearest_in(resolver, directory) {
                Nearest::Found(tsconfig) => {
                    outcome = Some(tsconfig);
                    break;
                }
                Nearest::NotFound => {}
                Nearest::Unusable => return None,
            }
        }
        context
            .nearest_tsconfig
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .extend(walked.into_iter().map(|directory| (directory.to_path_buf(), outcome.clone())));
        outcome
    }

    /// One step of the walk of [`Self::nearest`]: the config in `directory` itself.
    fn nearest_in(resolver: &Resolver, directory: &Path) -> Nearest {
        let candidate = directory.join("tsconfig.json");
        if !is_tsconfig_file(&candidate) {
            return Nearest::NotFound;
        }
        match resolver.resolve_tsconfig(&candidate) {
            Ok(tsconfig) => Nearest::Found(tsconfig),
            // `find_tsconfig_auto` skips a tsconfig that fails with an I/O
            // error and keeps walking; do the same here.
            Err(err) if is_io_failure(&err) => {
                tracing::debug!(
                    path = ?candidate,
                    error = ?err,
                    "nearest tsconfig.json is unreadable; walking on"
                );
                warn_unreadable(&err);
                Nearest::NotFound
            }
            Err(err) => {
                tracing::debug!(path = ?candidate, error = ?err, "nearest tsconfig.json is not usable");
                // Worded as `discover` words it, so a config both reject is
                // reported once.
                warn_once(format!("{}; ignoring it", describe_tsconfig_error(&err)));
                Nearest::Unusable
            }
        }
    }
}

/// Whether `specifier` is a bare package specifier (`lodash`, `@lib/x.ts`,
/// `#dep`) rather than one naming a concrete target: relative (`./x`), rooted
/// (`/x`), or scheme-prefixed (`file:/x`, `https://…`, `virtual:module`).
/// The scheme rule is deliberately broader than tsx's gate (which excludes
/// only `scheme://` plus `data:`/`file:`/`node:`): a scheme is owned by
/// Node.js or by another loader in the chain, and `paths` trying first would
/// steal the specifier from its owner. Windows adds two concrete forms with
/// no equivalent elsewhere — `\`-rooted or UNC paths and drive prefixes
/// (`C:\x`) — and a drive is just a one-letter scheme to the check below, so
/// only the `\` test is compiled conditionally. Classification follows
/// WHATWG URL whitespace normalization (trimmed C0 controls/spaces, dropped
/// tab/newline), since Node.js applies it before scheme detection.
///
/// Only bare specifiers may consult a tsconfig's `paths`: a concrete target
/// names a file, and `resolve_with_context` tries `paths` before absolute
/// resolution, so a catch-all mapping like `"*": ["src/shim.ts"]` would
/// redirect `/opt/shared/x.ts` to the shim where tsx and plain Node.js resolve
/// the named file. oxc_resolver's own gate in `resolve_path_alias` rejects
/// only `.`-prefixed specifiers, so this check cannot piggyback on it.
fn is_bare_specifier(specifier: &str) -> bool {
    // Node.js classifies the specifier through WHATWG URL parsing, which
    // trims leading/trailing C0 controls and spaces and drops ASCII
    // tab/newline — `" file:/x"` loads as a file URL. The gate must classify
    // the same spelling, or a catch-all `paths` entry steals such an import
    // from Node.js. Classification only: the raw spelling still drives
    // resolution, exactly as `file_specifier` treats it in `create_resolve`.
    let cleaned;
    let specifier = if any_byte(specifier.as_bytes(), |b| b <= b' ') {
        cleaned = specifier.replace(['\t', '\n', '\r'], "");
        cleaned.trim_start_matches(|c: char| c <= ' ').trim_end_matches(|c: char| c <= ' ')
    } else {
        specifier
    };
    if specifier.starts_with(['.', '/']) {
        return false;
    }
    // Package imports stay alias-eligible — tsconfig `paths` commonly maps
    // `#…` keys — even when one happens to contain a scheme.
    if specifier.starts_with('#') {
        return true;
    }
    #[cfg(windows)]
    if specifier.starts_with('\\') {
        return false;
    }
    scheme_len(specifier).is_none()
}

/// The length of the URI scheme or drive prefix that `text` starts with, without its
/// colon: an ASCII letter, then any of letters/digits/`+`/`-`/`.`, then a colon
/// (RFC 3986). Looking the colon up first keeps a bare name — which never contains one —
/// to a single memchr-backed scan; the per-byte validation runs only when a colon exists
/// at all.
fn scheme_len(text: &str) -> Option<usize> {
    let bytes = text.as_bytes();
    let end = memchr::memchr(b':', bytes)?;
    (end > 0
        && bytes[0].is_ascii_alphabetic()
        && bytes[1..end]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'+' | b'-' | b'.')))
    .then_some(end)
}

/// The path to look a `tsconfig.json` up by, made absolute against `cwd`.
///
/// Discovery rejects relative paths outright — `find_tsconfig` bails out on
/// anything that is not absolute — so a caller that hands the transform API a
/// path like `"src/index.ts"` would silently get no compiler options at all.
/// That is exactly what the public API invites: `OxcTransformer` is constructed
/// with a working directory, and the repository's own tests call
/// `transformAsync("foo.ts", ...)`.
///
/// Only the tsconfig lookup and `load_for_require`, which reads the file, use this.
/// The caller's original path still reaches the parser, `SourceType` detection and
/// the source map, so nothing else the caller can observe changes.
fn tsconfig_lookup_path<'a>(cwd: &Path, path: &'a Path) -> Cow<'a, Path> {
    if path.is_absolute() { Cow::Borrowed(path) } else { Cow::Owned(cwd.join(path)) }
}

/// The working directory of a transformer as an absolute path: tsconfig discovery and
/// `import.meta.glob` read the file system from it. WASI has no working directory to
/// resolve a relative one against, so there it stays as it is.
fn absolute_cwd(cwd: String) -> String {
    if cfg!(target_family = "wasm") {
        return cwd;
    }
    // `path.resolve("")` is the working directory too.
    match std::path::absolute(if cwd.is_empty() { "." } else { &cwd }) {
        Ok(path) => path.to_string_lossy().into_owned(),
        Err(_) => cwd,
    }
}

/// Whether a watch parent asked for the files Node.js does not report itself
/// (issue #450). `loader.mjs` turns it on under `WATCH_REPORT_DEPENDENCIES`;
/// while it is off, recording costs one relaxed load per tsconfig read and
/// per failed resolve.
static WATCH_ENABLED: AtomicBool = AtomicBool::new(false);

/// Every path recorded so far, and the `file:` URLs of those not yet taken.
/// The native binding has one queue for every thread, so whichever thread
/// drains it first sends the URLs; they all end at the main thread, which
/// drops duplicates.
static WATCH_QUEUE: LazyLock<Mutex<(HashSet<PathBuf>, Vec<String>)>> =
    LazyLock::new(Default::default);

#[inline]
fn watching() -> bool {
    WATCH_ENABLED.load(Ordering::Relaxed)
}

/// Queue `path` for the watch parent, once per process.
fn report_watch_path(path: &Path) {
    if !watching() || !path.is_absolute() {
        return;
    }
    let mut queue = WATCH_QUEUE.lock().unwrap_or_else(PoisonError::into_inner);
    if queue.0.insert(path.to_path_buf()) {
        queue.1.push(path_to_file_url(&path.to_string_lossy()));
    }
}

/// Start recording the files watch mode restarts on that Node.js does not
/// report: every tsconfig read (`extends` chain and `references` included)
/// and the paths a failed resolve looked for. Call it before the first
/// transform or resolve: a tsconfig is read once, and one read before this is
/// never recorded.
#[cfg_attr(feature = "napi", napi)]
pub fn enable_watch_report() {
    WATCH_ENABLED.store(true, Ordering::Relaxed);
}

/// The `file:` URLs recorded since the last call, each path once per process.
/// Always empty while recording is off.
#[cfg_attr(feature = "napi", napi)]
pub fn take_watch_dependencies() -> Vec<String> {
    if !watching() {
        return Vec::new();
    }
    mem::take(&mut WATCH_QUEUE.lock().unwrap_or_else(PoisonError::into_inner).1)
}

/// A folder the watcher walks for one [`WatchGlob`].
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchGlobRoot {
    /// An absolute path with `/`.
    pub base: String,
    /// Levels below `base` to walk: 1 for the files in it, absent for no limit.
    pub depth: Option<u32>,
}

/// An `import.meta.glob` call the transform expanded, as `@oxc-node/core/watch-report`
/// sends it to the watcher in a `watch:glob` report.
#[napi(object)]
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct WatchGlob {
    /// The folder that the positive patterns share, and each link below it that leads back to
    /// a folder it is in and that a pattern names: a walk enters no such link by itself.
    pub roots: Vec<WatchGlobRoot>,
    /// The positive patterns: absolute, with `/`, and the literal folder escaped.
    pub include: Vec<String>,
    /// The negative patterns, absolute too and without their `!`. One that matches a folder
    /// excludes everything in it.
    pub exclude: Option<Vec<String>>,
    /// `exhaustive`: names that start with `.` and `node_modules` count too.
    pub dot: Option<bool>,
    /// `caseSensitive: false`.
    pub nocase: Option<bool>,
    /// The files the call listed, the importer included.
    pub files: Option<Vec<String>>,
}

/// The globs expanded since the last [`take_watch_globs`]. One list for every thread,
/// as [`WATCH_QUEUE`] is.
static WATCH_GLOBS: LazyLock<Mutex<Vec<WatchGlob>>> = LazyLock::new(Default::default);

/// Queue what a transform expanded for the watch parent, while recording is on.
fn report_watch_globs(globs: Vec<WatchGlob>) {
    if !watching() || globs.is_empty() {
        return;
    }
    WATCH_GLOBS.lock().unwrap_or_else(PoisonError::into_inner).extend(globs);
}

/// The `import.meta.glob` calls expanded since the last call, one entry for each call
/// with a positive pattern. Always empty while recording is off.
#[cfg_attr(feature = "napi", napi)]
pub fn take_watch_globs() -> Vec<WatchGlob> {
    if !watching() {
        return Vec::new();
    }
    mem::take(&mut *WATCH_GLOBS.lock().unwrap_or_else(PoisonError::into_inner))
}

/// Whether a file counts for one `watch:glob` entry, and which folders its walk enters, by
/// the rules the transform listed its files with. For the `globMatcher` of `runWatch`.
#[cfg_attr(feature = "napi", napi)]
pub struct GlobMatcher {
    set: import_glob::GlobSet,
}

#[cfg_attr(feature = "napi", napi)]
impl GlobMatcher {
    /// `include`, `exclude`, `dot` and `nocase` of a [`WatchGlob`].
    #[cfg_attr(feature = "napi", napi(constructor))]
    pub fn new(
        include: Vec<String>,
        exclude: Option<Vec<String>>,
        dot: Option<bool>,
        nocase: Option<bool>,
    ) -> Self {
        Self {
            set: import_glob::GlobSet::from_patterns(
                &include,
                &exclude.unwrap_or_default(),
                dot.unwrap_or(false),
                nocase.unwrap_or(false),
            ),
        }
    }

    /// Whether `file`, an absolute path with `/`, counts.
    #[cfg_attr(feature = "napi", napi)]
    pub fn matches(&self, file: String) -> bool {
        self.set.is_match(&file)
    }

    /// Whether the walk enters the folder `dir`, an absolute path with `/`, as the
    /// transform's walk does: a file below it may count.
    #[cfg_attr(feature = "napi", napi)]
    pub fn may_enter(&self, dir: String) -> bool {
        self.set.enters(&dir)
    }
}

/// The paths a failed resolve looked for that are worth watching, sorted
/// (the resolver's set is unordered) and capped. The resolver also lists a
/// `package.json` in every ancestor up to the root and the `node_modules`
/// folders it walked, which are noise; a file directly in the root is never
/// one a project creates.
fn watch_candidates<'a>(missing: impl IntoIterator<Item = &'a PathBuf>) -> Vec<&'a PathBuf> {
    // A directory import tries about 24 paths; the cap only bounds a bad alias.
    const MAX_CANDIDATES: usize = 64;
    let mut candidates: Vec<&PathBuf> = missing
        .into_iter()
        .filter(|path| path.file_name() != Some(OsStr::new("package.json")))
        .filter(|path| !path.components().any(|c| c.as_os_str() == "node_modules"))
        .filter(|path| path.parent().and_then(Path::parent).is_some())
        .collect();
    candidates.sort();
    candidates.truncate(MAX_CANDIDATES);
    candidates
}

/// The OS file system, recording every tsconfig the resolver reads for watch
/// mode.
///
/// oxc_resolver 11 reads text only for tsconfig files: `read_to_string` has
/// one caller, the tsconfig loader, while `package.json` goes through `read`.
/// So this sees the explicit config, every discovered one, each `extends`
/// target (relative, package or `#imports`) and `references`. Discovery reads
/// only files that exist, so a failed read is a file some config names, and
/// creating it must restart too. A unit test pins that; recheck it on each
/// resolver upgrade.
struct WatchFs {
    os: FileSystemOs,
    /// Whether a file that this process cannot load is missing, for
    /// [`resolver_for_conditions`].
    only_code: bool,
}

impl WatchFs {
    /// Fails for a file that counts as missing.
    fn check(&self, path: &Path, metadata: FileMetadata) -> io::Result<FileMetadata> {
        // Its real path, as a linked workspace package is not a dependency.
        if self.only_code
            && metadata.is_file()
            && !can_load(&self.canonicalize(path).unwrap_or_else(|_| path.to_path_buf()))
        {
            return Err(io::ErrorKind::NotFound.into());
        }
        Ok(metadata)
    }
}

impl FileSystem for WatchFs {
    #[cfg(not(feature = "yarn_pnp"))]
    fn new() -> Self {
        Self { os: <FileSystemOs as FileSystem>::new(), only_code: false }
    }

    #[cfg(feature = "yarn_pnp")]
    fn new(yarn_pnp: bool) -> Self {
        Self { os: <FileSystemOs as FileSystem>::new(yarn_pnp), only_code: false }
    }

    fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
        FileSystem::read(&self.os, path)
    }

    fn read_to_string(&self, path: &Path) -> io::Result<String> {
        let text = FileSystem::read_to_string(&self.os, path);
        // Belt and braces: should a later resolver read package.json as text,
        // the one in every ancestor directory must still not be reported.
        if path.file_name() != Some(OsStr::new("package.json")) {
            report_watch_path(path);
            // A missing `extends: "./base.json"` is read as `base.json.json`.
            if text.is_err()
                && let Some(named) = path.to_str().and_then(|p| p.strip_suffix(".json"))
                && named.ends_with(".json")
            {
                report_watch_path(Path::new(named));
            }
        }
        text
    }

    fn metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        self.check(path, FileSystem::metadata(&self.os, path)?)
    }

    fn symlink_metadata(&self, path: &Path) -> io::Result<FileMetadata> {
        self.check(path, FileSystem::symlink_metadata(&self.os, path)?)
    }

    fn read_link(&self, path: &Path) -> std::result::Result<PathBuf, ResolveError> {
        FileSystem::read_link(&self.os, path)
    }

    fn canonicalize(&self, path: &Path) -> io::Result<PathBuf> {
        FileSystem::canonicalize(&self.os, path)
    }
}

/// oxc_resolver's resolver on [`WatchFs`]; `clone_with_options` shares the
/// file system and cache, so every condition resolver records too.
type Resolver = ResolverGeneric<WatchFs>;

/// One JavaScript thread's loader state. Node.js workers have separate environments
/// and can select different tsconfigs, even though they share this native library.
#[derive(Default)]
struct LoaderContext {
    resolver_and_tsconfig: OnceLock<(Resolver, TsconfigSource)>,
    tsconfig_override: Mutex<TsconfigOverride>,
    transform_deps: Mutex<TransformDeps>,
    /// Each export-condition/extension-order variant shares this context's base
    /// resolver caches. Keeping them here prevents one Worker's first resolution
    /// from choosing the tsconfig for other workers.
    condition_resolvers: Mutex<Vec<ConditionResolver>>,
    /// The base resolver, for which only files that this process can load exist.
    code_resolver: OnceLock<Resolver>,
    /// Memoize ancestor walks per walked directory, like the resolver's own
    /// discovery cache. Invalid configs are not cached, so a corrected file is read
    /// again; a newly created config stays invisible for this context's lifetime.
    nearest_tsconfig: Mutex<HashMap<PathBuf, Option<Arc<TsConfig>>>>,
    /// What [`package_file_format`] found for the `.js` files of each directory.
    package_formats: DirectoryMap<PackageFormat>,
    /// The directories that [`TsconfigSource::warn_skipped_unreadable`] went through,
    /// each with where the scans end.
    scanned_unreadable: Mutex<HashMap<OsString, Vec<ScanEnd>>>,
    /// What [`declared_format`] found for each directory of the project.
    declared_formats: DirectoryMap<Option<&'static str>>,
    /// The directories that [`TsconfigSource::warn_unowned_diagnostics`] went through.
    scanned_unowned: Mutex<HashSet<OsString>>,
    /// Whether this environment's Node.js cannot `require()` an ES module a file
    /// compiled to CommonJS may import: too old, or `--no-require-module`, which a
    /// Worker can set apart from its parent. Off by default, so an embedder compiles.
    keeps_es_modules: AtomicBool,
    /// Whether this environment's `require()` loads an ES module. Off by default.
    requires_es_modules: AtomicBool,
    /// [`set_import_glob`]'s override of `OXC_IMPORT_GLOB`, which decides while this is
    /// `None`. Off by default: it is not Node.js syntax, and a script may test for it.
    import_glob: Mutex<Option<bool>>,
    /// Whether the maps that the loader adds to its code carry the source of the file, by
    /// [`settle_maps_with_source`]. Unset for an embedder without a JavaScript invocation.
    maps_with_source: OnceLock<bool>,
}

thread_local! {
    static LOADER_CONTEXT: RefCell<Arc<LoaderContext>> =
        RefCell::new(Arc::new(LoaderContext::default()));
    static LOADER_ENVIRONMENT: RefCell<Option<EnvironmentSource>> = const { RefCell::new(None) };
}

/// A value for each directory. The bytes of the path are the key, because the hash of a [`Path`]
/// is slow, and each resolve looks a directory up.
struct DirectoryMap<T>(Mutex<FxHashMap<Box<[u8]>, T>>);

impl<T> Default for DirectoryMap<T> {
    fn default() -> Self {
        Self(Mutex::default())
    }
}

impl<T: Copy> DirectoryMap<T> {
    /// The value for the directory of `file`.
    fn get(&self, file: &Path) -> Option<T> {
        self.lock().get(directory_bytes(file)?).copied()
    }

    fn insert(&self, file: &Path, value: T) {
        if let Some(directory) = directory_bytes(file) {
            self.lock().insert(directory.into(), value);
        }
    }

    fn lock(&self) -> MutexGuard<'_, FxHashMap<Box<[u8]>, T>> {
        self.0.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// The path of `file` up to its last separator.
fn directory_bytes(file: &Path) -> Option<&[u8]> {
    let bytes = file.as_os_str().as_encoded_bytes();
    let is_separator = |byte: &u8| *byte == b'/' || cfg!(windows) && *byte == b'\\';
    bytes.iter().rposition(is_separator).map(|separator| &bytes[..separator])
}

fn loader_context() -> Arc<LoaderContext> {
    LOADER_CONTEXT.with(|context| Arc::clone(&context.borrow()))
}

/// The environment of an invocation from JavaScript.
#[derive(Clone)]
enum EnvironmentSource {
    Copy(LoaderEnvironment),
    /// Read when asked, which is rare: a copy takes a quarter of the time of a resolve. The
    /// function calls [`LoaderEnvironment::read`]: a direct call would make the Rust tests link
    /// the Node-API.
    Process(Env, fn(&Env) -> Option<LoaderEnvironment>),
}

/// Owned values from the calling JavaScript environment. A Worker's `process.env`
/// can differ from the native process environment, even when a variable is absent.
/// Keep this per invocation: configuration stays mutable until its existing deadline.
#[derive(Clone)]
struct LoaderEnvironment {
    ts_node_project: Option<String>,
    oxc_tsconfig_path: Option<String>,
    oxc_transform_all: Option<String>,
    oxc_import_glob: Option<String>,
}

impl LoaderEnvironment {
    fn read(env: &Env) -> Result<Option<Self>> {
        // Browser/WASI hosts can provide no Node.js process object. They retain
        // their native/WASI environment; a real Worker's empty env stays empty.
        let Some(process): Option<Object> = env.get_global()?.get_named_property("process")? else {
            return Ok(None);
        };
        let Some(process_env): Option<Object> = process.get_named_property("env")? else {
            return Ok(None);
        };
        Ok(Some(Self {
            ts_node_project: process_env.get_named_property("TS_NODE_PROJECT")?,
            oxc_tsconfig_path: process_env.get_named_property("OXC_TSCONFIG_PATH")?,
            oxc_transform_all: process_env.get_named_property("OXC_TRANSFORM_ALL")?,
            oxc_import_glob: process_env.get_named_property("OXC_IMPORT_GLOB")?,
        }))
    }

    fn var(&self, name: &str) -> Option<String> {
        match name {
            "TS_NODE_PROJECT" => self.ts_node_project.clone(),
            "OXC_TSCONFIG_PATH" => self.oxc_tsconfig_path.clone(),
            "OXC_TRANSFORM_ALL" => self.oxc_transform_all.clone(),
            "OXC_IMPORT_GLOB" => self.oxc_import_glob.clone(),
            _ => None,
        }
    }
}

struct LoaderEnvironmentGuard(Option<EnvironmentSource>);

impl LoaderEnvironmentGuard {
    fn from_env(env: &Env) -> Result<Self> {
        // The first resolve or transform settles all but `OXC_IMPORT_GLOB`. It reads them while
        // it holds locks, when no getter of a replaced `process.env` can call the loader.
        let settled = loader_context().resolver_and_tsconfig.get().is_some();
        Ok(Self::install(if settled {
            Some(EnvironmentSource::Process(*env, |env| LoaderEnvironment::read(env).ok()?))
        } else {
            LoaderEnvironment::read(env)?.map(EnvironmentSource::Copy)
        }))
    }

    /// The environment of an earlier invocation, for work that runs on another thread.
    fn install(environment: Option<EnvironmentSource>) -> Self {
        Self(LOADER_ENVIRONMENT.with(|current| current.replace(environment)))
    }
}

impl Drop for LoaderEnvironmentGuard {
    fn drop(&mut self) {
        LOADER_ENVIRONMENT.with(|current| {
            current.replace(self.0.take());
        });
    }
}

/// Rust embedders without a JavaScript invocation retain the native environment.
fn loader_env(name: &str) -> Option<String> {
    match loader_environment() {
        Some(environment) => environment.var(name),
        None => env::var(name).ok(),
    }
}

fn loader_environment() -> Option<LoaderEnvironment> {
    // Not borrowed while it reads, because a getter of `process.env` can call the loader.
    match LOADER_ENVIRONMENT.with(|current| current.borrow().clone())? {
        EnvironmentSource::Copy(environment) => Some(environment),
        EnvironmentSource::Process(env, read) => read(&env),
    }
}

/// A caller's loader context, captured before submitting work to another thread.
/// Obtain this from [`OxcTransformer::capture_context`]. Clones share the caller's
/// frozen configuration and resolver caches. This API does not require `napi`.
#[derive(Clone)]
pub struct CapturedLoaderContext {
    context: Arc<LoaderContext>,
    /// The caller's `process.env`: `OXC_IMPORT_GLOB` is read when the file is transformed.
    environment: Option<LoaderEnvironment>,
}

impl CapturedLoaderContext {
    /// Run synchronous work with this context, then restore the executing thread's
    /// previous context, including on an error or panic. Calls can be nested.
    ///
    /// The context applies only while the closure runs. Returning a future does
    /// not carry the context into that future's later execution.
    pub fn with<T>(&self, run: impl FnOnce() -> T) -> T {
        let _environment =
            LoaderEnvironmentGuard::install(self.environment.clone().map(EnvironmentSource::Copy));
        let _context = LoaderContextGuard::enter(Arc::clone(&self.context));
        run()
    }
}

// Keep the guard private so it cannot outlive the closure or move to another thread.
struct LoaderContextGuard {
    previous: Arc<LoaderContext>,
}

impl LoaderContextGuard {
    fn enter(context: Arc<LoaderContext>) -> Self {
        Self { previous: LOADER_CONTEXT.with(|current| current.replace(context)) }
    }
}

impl Drop for LoaderContextGuard {
    fn drop(&mut self) {
        LOADER_CONTEXT.with(|current| {
            current.replace(Arc::clone(&self.previous));
        });
    }
}

/// The tsconfig named through [`set_tsconfig_path`], and what [`init_resolver`]
/// made of it once it has read it.
///
/// Both live behind one lock so that a call racing the resolver's
/// initialisation either lands before it reads the path or is rejected —
/// never accepted and then silently ignored.
struct TsconfigOverride {
    path: Option<PathBuf>,
    source: &'static str,
    /// The loader passes the choice from this JavaScript thread's `process.env`.
    /// Unlike Rust's process-wide environment, that can differ in each Worker.
    use_process_env: bool,
    /// Set once [`init_resolver`] has read the override: the working directory
    /// it resolved relative paths against, and the explicit config it settled
    /// on, from this override or from the environment.
    consumed: Option<(PathBuf, Option<(PathBuf, &'static str)>)>,
}

impl Default for TsconfigOverride {
    fn default() -> Self {
        Self { path: None, source: "setTsconfigPath()", use_process_env: true, consumed: None }
    }
}

/// Pin one `tsconfig.json` for every file, as `OXC_TSCONFIG_PATH` does, but
/// without touching `process.env` — so the user's script and the processes it
/// spawns do not inherit a config chosen for the loader (issue #806).
///
/// A path set here takes precedence over `TS_NODE_PROJECT` and
/// `OXC_TSCONFIG_PATH`. A relative path is resolved against the working
/// directory the loader runs in, like the environment variables. `null`,
/// `undefined` or an empty string clears the override and goes back to the
/// environment variables, then to discovery.
///
/// The resolver and its tsconfig belong to the current loader context and are
/// created on its first transform or resolve, so this has to run before that. Calling
/// it afterwards throws, unless it names the config already in use, whether
/// that came from here or from an environment variable. Asynchronous loader
/// registration freezes the selection earlier so its hook thread uses the same config.
#[cfg_attr(feature = "napi", napi)]
pub fn set_tsconfig_path(path: Option<String>) -> Result<()> {
    set_tsconfig_override(path, true, "setTsconfigPath()")
}

/// Initialize a loader from its JavaScript environment, already resolved by its
/// wrapper. `None` selects discovery, without reading the parent process's env.
pub fn initialize_loader(path: Option<String>) -> Result<()> {
    set_tsconfig_override(path, false, "setTsconfigPath()")
}

#[cfg_attr(feature = "napi", napi(js_name = "initializeLoader"))]
/// Initialize this loader from a frozen tsconfig selection. A missing or empty path
/// selects discovery without reading environment variables. The optional source
/// preserves the original diagnostic label: `setTsconfigPath()`, `TS_NODE_PROJECT`,
/// or `OXC_TSCONFIG_PATH`.
pub fn initialize_loader_js(path: Option<String>, source: Option<String>) -> Result<()> {
    let source = match source.as_deref() {
        None | Some("setTsconfigPath()") => "setTsconfigPath()",
        Some("TS_NODE_PROJECT") => "TS_NODE_PROJECT",
        Some("OXC_TSCONFIG_PATH") => "OXC_TSCONFIG_PATH",
        _ => return Err(Error::new(Status::InvalidArg, "Invalid tsconfig source")),
    };
    set_tsconfig_override(path, false, source)
}

fn set_tsconfig_override(
    path: Option<String>,
    use_process_env: bool,
    source: &'static str,
) -> Result<()> {
    // Kept as given: a relative path is joined to the loader's working directory
    // in `init_resolver`, exactly like the environment variables. The native
    // current directory is not that directory under WASI.
    let path = path.filter(|path| !path.is_empty()).map(PathBuf::from);
    let context = loader_context();
    let mut tsconfig_override =
        context.tsconfig_override.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((cwd, active)) = &tsconfig_override.consumed {
        // Naming the config already in use is fine, wherever it came from.
        let same = match &path {
            Some(path) => {
                active.as_ref().map(|(path, _)| path.as_path())
                    == Some(&*absolute_tsconfig_path(cwd, path.clone()))
            }
            None if use_process_env => tsconfig_override.path.is_none(),
            None => active.is_none(),
        };
        if !same {
            return Err(Error::new(
                Status::GenericFailure,
                "setTsconfigPath() must be called before the first transform or resolve",
            ));
        }
    }
    // Remember accepted paths even when the environment chose the active config.
    tsconfig_override.path = path;
    tsconfig_override.source = source;
    tsconfig_override.use_process_env = use_process_env;
    Ok(())
}

/// The path last passed to [`set_tsconfig_path`], exactly as given, or `null`.
///
/// A loader must pass this to its `module.register()` hook thread, whose context
/// starts without an override. This also applies to a separate WASI binding.
#[cfg_attr(feature = "napi", napi)]
pub fn get_tsconfig_path() -> Option<String> {
    let context = loader_context();
    let tsconfig_override =
        context.tsconfig_override.lock().unwrap_or_else(PoisonError::into_inner);
    tsconfig_override.path.as_ref().map(|path| path.to_string_lossy().into_owned())
}

/// The selected tsconfig and its original source, sent to an asynchronous loader.
/// `None` selects discovery explicitly, without consulting the receiving thread's env.
#[napi(object)]
pub struct FrozenTsconfig {
    pub path: Option<String>,
    pub source: Option<String>,
}

/// Freeze the selection without parsing the config or creating a resolver. Only the
/// thread that actually resolves or transforms a file should emit config diagnostics.
pub fn freeze_tsconfig(cwd: String) -> FrozenTsconfig {
    match select_tsconfig(PathBuf::from(cwd)) {
        Some((path, source)) => FrozenTsconfig {
            path: Some(path.to_string_lossy().into_owned()),
            source: Some(source.to_owned()),
        },
        None => FrozenTsconfig { path: None, source: None },
    }
}

#[cfg_attr(feature = "napi", napi(js_name = "freezeTsconfig"))]
/// Freeze this thread's effective tsconfig path and diagnostic source for an
/// asynchronous loader. An absent path means discovery. This does not parse the
/// config or emit diagnostics; it prevents later changes to the selected config.
pub fn freeze_tsconfig_js(env: Env, cwd: String) -> Result<FrozenTsconfig> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    // The thread of the asynchronous loader is a worker, which follows this one.
    settle_maps_with_source(&env);
    Ok(freeze_tsconfig(cwd))
}

/// Transform `node_modules` dependencies too, as `OXC_TRANSFORM_ALL` does, but
/// without touching `process.env` — so the user's script and the processes it
/// spawns do not inherit a choice made for the loader (issue #821).
///
/// `"typescript"` transforms only the TypeScript-family dependencies —
/// `.ts`, `.mts`, `.cts` and `.tsx` — and `"all"` every file, including
/// JavaScript. `"off"` keeps dependencies untouched even when the variable
/// asks for more. `null`, `undefined` or an empty string clears the override
/// and goes back to `OXC_TRANSFORM_ALL`. A mode set here takes precedence
/// over the environment variable, as [`set_tsconfig_path`] does over its
/// variables.
///
/// The mode is read once per loader context, on the first transform or resolve, so
/// this has to run before that. Calling it afterwards throws, unless it names
/// the mode already in use, whether that came from here or from the
/// environment variable. With asynchronous loader hooks the deadline is earlier:
/// registration sends a frozen mode to the `module.register()` hook thread, so
/// the mode is the one in effect when `@oxc-node/core/register` is imported.
#[cfg_attr(feature = "napi", napi)]
pub fn set_transform_deps(mode: Option<String>) -> Result<()> {
    let mode = match mode {
        // `null`/`undefined`/empty clear the override, back to the variable.
        None => None,
        Some(mode) if mode.is_empty() => None,
        Some(mode) => Some(match mode.as_str() {
            "typescript" => DepsMode::Typescript,
            "all" => DepsMode::All,
            // Explicit off: undoes the environment variable as well as an
            // earlier override.
            "off" => DepsMode::Off,
            _ => {
                return Err(Error::new(
                    Status::InvalidArg,
                    "setTransformDeps() expects \"typescript\", \"all\" or \"off\"",
                ));
            }
        }),
    };
    let context = loader_context();
    let mut deps = context.transform_deps.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some(consumed) = deps.consumed {
        // Naming the mode already in use is fine, wherever it came from;
        // anything else — `null` asking for the variable's answer included —
        // could not take effect anyway.
        let same = match mode {
            Some(mode) => mode == consumed,
            // Clearing an override that was never set leaves the env choice intact.
            None => deps.mode.is_none(),
        };
        if !same {
            return Err(Error::new(
                Status::GenericFailure,
                "setTransformDeps() must be called before the first transform or resolve",
            ));
        }
    }
    deps.mode = mode;
    Ok(())
}

/// The mode last passed to [`set_transform_deps`] — `"off"`, `"typescript"`
/// or `"all"` — or `null` when there is no override, including after it was
/// cleared. An explicit `"off"` round-trips: returning `null` for it would
/// send a wrapper that forwards the answer to another binding back to the
/// environment variable instead.
///
/// A loader must pass this to its `module.register()` hook thread, whose context
/// starts without an override. This also applies to a separate WASI binding.
#[cfg_attr(feature = "napi", napi)]
pub fn get_transform_deps() -> Option<String> {
    let context = loader_context();
    let deps = context.transform_deps.lock().unwrap_or_else(PoisonError::into_inner);
    deps.mode.map(|mode| {
        match mode {
            DepsMode::Off => "off",
            DepsMode::Typescript => "typescript",
            DepsMode::All => "all",
        }
        .to_owned()
    })
}

/// Whether the mode in effect transforms a `node_modules` file at `path`, for
/// the `pirates` matcher in `loader.mjs`. Asking the binding keeps
/// `OXC_TRANSFORM_ALL`'s grammar and the TypeScript-family extensions in one
/// place, and — unlike a mode snapshotted at module evaluation — honours a
/// `setTransformDeps` call made after `@oxc-node/core/register` loaded.
pub fn transforms_dep(path: String) -> bool {
    deps_mode().transforms(Path::new(&path).extension().and_then(|ext| ext.to_str()))
}

#[cfg(feature = "napi")]
#[napi(js_name = "transformsDep")]
/// Whether this thread's dependency policy transforms the file at `path`.
/// Before the first transform, resolve, or asynchronous loader registration, this
/// honors `setTransformDeps` and this thread's `OXC_TRANSFORM_ALL`. After that point
/// it uses the frozen policy.
pub fn transforms_dep_js(env: Env, path: String) -> Result<bool> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    Ok(transforms_dep(path))
}

/// Latch the dependency mode without a transform or resolve having run, and
/// return it — `"off"`, `"typescript"` or `"all"`. The `module.register()`
/// path hands the mode to the hook thread as a snapshot: under WASI that
/// thread's binding is a separate copy whose own `env` is a stale snapshot of
/// the host's, so the frozen mode has to travel in the registration data —
/// an `env`-only choice would diverge between the `require()` matcher on
/// this binding and the ESM hooks on the other. Freezing also makes a later
/// `setTransformDeps` throw instead of being silently ignored, and aligns
/// the deadline on every `module.register()` runtime.
pub fn freeze_transform_deps() -> String {
    let context = loader_context();
    let mut deps = context.transform_deps.lock().unwrap_or_else(PoisonError::into_inner);
    if deps.consumed.is_none() {
        deps.consumed = Some(deps.mode.unwrap_or_else(deps_mode_from_env));
    }
    // `consumed` was just latched above if it was unset.
    match deps.consumed.unwrap() {
        DepsMode::Off => "off",
        DepsMode::Typescript => "typescript",
        DepsMode::All => "all",
    }
    .to_owned()
}

#[cfg(feature = "napi")]
#[napi(js_name = "freezeTransformDeps")]
/// Freeze this thread's dependency policy and return `"off"`, `"typescript"`, or
/// `"all"`. Asynchronous loader registration sends this value to its hook thread so
/// ESM and CommonJS use the same policy. Later calls to `setTransformDeps` cannot
/// change the frozen policy.
pub fn freeze_transform_deps_js(env: Env) -> Result<String> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    Ok(freeze_transform_deps())
}

/// Turn the expansion of `import.meta.glob` calls on or off for this thread, whatever
/// `OXC_IMPORT_GLOB` says. A file transformed after the call sees the new value. A
/// loader passes [`get_import_glob`] to its `module.register()` hook thread, whose
/// context starts without the override.
#[cfg_attr(feature = "napi", napi)]
pub fn set_import_glob(enabled: bool) {
    *loader_context().import_glob.lock().unwrap_or_else(PoisonError::into_inner) = Some(enabled);
}

/// Whether this thread's transforms expand `import.meta.glob` calls: what
/// [`set_import_glob`] set, else `OXC_IMPORT_GLOB`, read on each call. Absent, empty,
/// `"0"` and `"false"` leave it off, as for `OXC_TRANSFORM_ALL`; any other value turns
/// it on.
pub fn get_import_glob() -> bool {
    let set = *loader_context().import_glob.lock().unwrap_or_else(PoisonError::into_inner);
    set.unwrap_or_else(|| loader_env("OXC_IMPORT_GLOB").is_some_and(|value| !is_off(&value)))
}

#[cfg(feature = "napi")]
#[napi(js_name = "getImportGlob")]
/// Whether this thread's transforms expand `import.meta.glob` calls: what `setImportGlob`
/// set, else this thread's `OXC_IMPORT_GLOB`. Absent, empty, `"0"` and `"false"` leave it
/// off, as for `OXC_TRANSFORM_ALL`.
pub fn get_import_glob_js(env: Env) -> Result<bool> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    Ok(get_import_glob())
}

/// Node.js' `--preserve-symlinks` and `--preserve-symlinks-main`.
#[derive(Clone, Copy, Default, PartialEq, Eq, Debug)]
struct PreserveSymlinks {
    preserve_symlinks: bool,
    preserve_symlinks_main: bool,
}

impl PreserveSymlinks {
    /// The flags as Node.js reads them: `NODE_PRESERVE_SYMLINKS=1` first, then
    /// `NODE_OPTIONS`, then the command line (`process.execArgv`), the last
    /// mention of a flag winning. Option names take `_` for `-`, and a boolean
    /// option takes a `--no-` prefix. Node.js also accepts `=<anything>` after
    /// either form and ignores the value: `--preserve-symlinks=false` preserves.
    fn parse(env_flag: Option<&str>, node_options: Option<&str>, exec_argv: &[String]) -> Self {
        let mut flags = Self { preserve_symlinks: env_flag == Some("1"), ..Self::default() };
        let node_options = node_options.map(split_node_options).unwrap_or_default();
        for arg in
            node_options.iter().map(String::as_str).chain(exec_argv.iter().map(String::as_str))
        {
            let Some(name) = arg.strip_prefix("--") else {
                continue;
            };
            let name = name.split_once('=').map_or(name, |(name, _)| name).replace('_', "-");
            let (name, value) = match name.strip_prefix("no-") {
                Some(name) => (name, false),
                None => (name.as_str(), true),
            };
            match name {
                "preserve-symlinks" => flags.preserve_symlinks = value,
                "preserve-symlinks-main" => flags.preserve_symlinks_main = value,
                _ => {}
            }
        }
        flags
    }
}

/// Whether one of `names` is the first module that Node.js preloads, by the flags in
/// `NODE_OPTIONS` and on the command line, in that order. Node.js runs every `--require` before
/// the first `--import`. False where the flags do not tell: a configuration file can hold more of
/// them, and the hooks of a `--loader` come after all others. So do those of `mock.module()` of
/// `node:test` on Node.js 22, which needs a flag.
fn first_preload_is(names: &[String], node_options: Option<&str>, exec_argv: &[String]) -> bool {
    let node_options = node_options.map(split_node_options).unwrap_or_default();
    let mut args = node_options.iter().chain(exec_argv).map(String::as_str);
    let (mut required, mut imported) = (None, None);
    while let Some(arg) = args.next() {
        let (name, value) =
            arg.split_once('=').map_or((arg, None), |(name, value)| (name, Some(value)));
        let first = match name.replace('_', "-").as_str() {
            "-r" | "--require" => &mut required,
            "--import" => &mut imported,
            "--loader"
            | "--experimental-loader"
            | "--config-file"
            | "--experimental-config-file"
            | "--experimental-default-config-file"
            | "--experimental-test-module-mocks" => return false,
            _ => continue,
        };
        let value = value.or_else(|| args.next());
        *first = first.or(value);
    }
    required.or(imported).is_some_and(|first| names.iter().any(|name| name == first))
}

/// The tag that a copy of the loader puts in the helper imports that it emits, such as `c0123` in
/// `@oxc-node/core@c0123/helpers/decorate`. It tells the copies in one process apart by their
/// `directory`, and is the same on each thread.
#[cfg_attr(feature = "napi", napi)]
pub fn helper_tag(directory: String) -> String {
    let mut hasher = DefaultHasher::new();
    directory.hash(&mut hasher);
    format!("c{:016x}", hasher.finish())
}

/// Whether one of `names` is the first module that Node.js preloads in this process, so that no
/// other code can have registered module hooks before it. `names` holds every way to name the
/// module after `--import` or `--require`, such as its URL. The answer is `false` in doubt.
///
/// Only for the main thread: a `Worker` also runs the preloads of the thread that started it,
/// which its `process` does not always name.
#[cfg_attr(feature = "napi", napi)]
pub fn is_first_preload(env: Env, names: Vec<String>) -> bool {
    let read = || -> Result<bool> {
        let process: Object = env.get_global()?.get_named_property("process")?;
        let exec_argv: Vec<String> = process.get_named_property("execArgv")?;
        let process_env: Object = process.get_named_property("env")?;
        let node_options: Option<String> = process_env.get_named_property("NODE_OPTIONS")?;
        Ok(first_preload_is(&names, node_options.as_deref(), &exec_argv))
    };
    read().unwrap_or_default()
}

/// `NODE_OPTIONS` split into arguments as Node.js splits it: on spaces, with
/// `"…"` quoting a value that holds them and `\` escaping inside quotes.
fn split_node_options(options: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_arg = false;
    let mut quoted = false;
    let mut chars = options.chars();
    while let Some(c) = chars.next() {
        match c {
            '\\' if quoted => {
                if let Some(next) = chars.next() {
                    current.push(next);
                }
            }
            '"' => {
                quoted = !quoted;
                in_arg = true;
            }
            ' ' if !quoted => {
                if in_arg {
                    args.push(std::mem::take(&mut current));
                    in_arg = false;
                }
            }
            c => {
                current.push(c);
                in_arg = true;
            }
        }
    }
    if in_arg {
        args.push(current);
    }
    args
}

/// This thread's [`PreserveSymlinks`], read once from its `process`: the flags
/// are fixed when a Node.js environment starts, and only `process.execArgv`
/// carries the command line on every thread and on WASI alike. Each `Worker`
/// has its own environment, on its own thread, and may be started with its own
/// `execArgv`, so the answer is kept per thread rather than for the process.
fn preserve_symlinks(env: &Env) -> PreserveSymlinks {
    thread_local! {
        static FLAGS: OnceCell<PreserveSymlinks> = const { OnceCell::new() };
    }
    FLAGS.with(|flags| {
        *flags.get_or_init(|| {
            let read = || -> Result<PreserveSymlinks> {
                let process: Object = env.get_global()?.get_named_property("process")?;
                let exec_argv: Vec<String> = process.get_named_property("execArgv")?;
                let process_env: Object = process.get_named_property("env")?;
                let var = |name: &str| -> Result<Option<String>> {
                    process_env.get_named_property::<Option<String>>(name)
                };
                Ok(PreserveSymlinks::parse(
                    var("NODE_PRESERVE_SYMLINKS")?.as_deref(),
                    var("NODE_OPTIONS")?.as_deref(),
                    &exec_argv,
                ))
            };
            read().unwrap_or_default()
        })
    })
}

/// Settles [`LoaderContext::maps_with_source`] for this thread: whether something may read the
/// source of a file from its source map, a debugger or a coverage tool. In doubt, the maps have it.
///
/// A debugger attaches to the workers of a process too, but the inspector of a worker does not
/// tell. So a worker follows the main thread, and its maps have the source when the loader does
/// not run there.
fn settle_maps_with_source(env: &Env) {
    static MAIN_THREAD: OnceLock<bool> = OnceLock::new();
    loader_context().maps_with_source.get_or_init(|| {
        let read = || -> Result<bool> {
            let process: Object = env.get_global()?.get_named_property("process")?;
            let process_env: Object = process.get_named_property("env")?;
            let coverage: Option<String> = process_env.get_named_property("NODE_V8_COVERAGE")?;
            if coverage.is_some_and(|directory| !directory.is_empty()) {
                return Ok(true);
            }
            let builtin: Function<&str, Object> = process.get_named_property("getBuiltinModule")?;
            if !builtin.call("node:worker_threads")?.get_named_property("isMainThread")? {
                return Ok(MAIN_THREAD.get().copied().unwrap_or(true));
            }
            // The inspector has a URL once it is active, however it was started.
            let inspector = builtin.call("node:inspector")?;
            let url: Function<(), Option<String>> = inspector.get_named_property("url")?;
            let active = url.call(())?.is_some();
            Ok(*MAIN_THREAD.get_or_init(|| active))
        };
        read().unwrap_or(true)
    });
}

/// The map that the loader adds to its code. It leaves out the source where only Node.js reads
/// the map, which takes the line that an error report shows from the file.
fn loader_map(mut map: SourceMap<'static>) -> SourceMap<'static> {
    let with_source = loader_context().maps_with_source.get().copied().unwrap_or(true);
    if !with_source && map.get_sources().flatten().all(is_file_reference) {
        map.set_source_contents(Vec::new());
    }
    map
}

/// Whether Node.js, which reads `source` as a URL, finds the file that it names: the load hook
/// writes a URL, and the `require()` hook a path.
fn is_file_reference(source: &str) -> bool {
    source.starts_with("file:")
        || source.starts_with('/')
            && !source
                .contains(|c: char| matches!(c, '%' | '#' | '?' | '\\') || c.is_ascii_control())
}

/// A resolver for one set of export conditions, one [`ExtensionOrder`] and
/// one answer to whether symlinks resolve to their real path.
type ConditionResolver = (Vec<String>, ExtensionOrder, bool, bool, Arc<Resolver>);

/// Which file wins when several share a name (`dep.js` beside `dep.ts`).
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum ExtensionOrder {
    /// JavaScript first: what a package publishes is its compiled output, and
    /// the base resolver's order. Used for importers inside `node_modules`.
    Package,
    /// TypeScript first, as tsc and tsx resolve: a project that compiles in
    /// place, or keeps generated `.js` beside its sources, must run the
    /// sources rather than stale output (issue #840).
    Source,
    /// The file the specifier names, then TypeScript, for the entry point and an
    /// importer that is not TypeScript: `./x.js` is `x.js` when it exists, as
    /// Node.js loads it, and `x.ts`, `x.tsx` or `x.jsx` when it does not (issue
    /// #878). Extensionless specifiers still try TypeScript first.
    Named,
    /// The file the specifier names and no other, for an import that the expansion of
    /// `import.meta.glob` wrote ([`EXACT_FILE`]), whatever imports it.
    Exact,
}

fn resolver_for_conditions(
    base: &Resolver,
    conditions: &[String],
    order: ExtensionOrder,
    symlinks: bool,
    only_code: bool,
) -> Arc<Resolver> {
    let context = loader_context();
    let mut resolvers = context.condition_resolvers.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((.., resolver)) = resolvers.iter().find(|(names, o, s, c, _)| {
        names == conditions && *o == order && *s == symlinks && *c == only_code
    }) {
        return Arc::clone(resolver);
    }
    let base = if only_code {
        context.code_resolver.get_or_init(|| {
            let options = base.options().clone();
            #[cfg(not(feature = "yarn_pnp"))]
            let mut files = <WatchFs as FileSystem>::new();
            #[cfg(feature = "yarn_pnp")]
            let mut files = <WatchFs as FileSystem>::new(options.yarn_pnp);
            files.only_code = true;
            Resolver::new_with_file_system(files, options)
        })
    } else {
        base
    };
    let options =
        ResolveOptions { condition_names: conditions.to_vec(), symlinks, ..base.options().clone() };
    let options = match order {
        ExtensionOrder::Package => options,
        ExtensionOrder::Source => source_order(options),
        ExtensionOrder::Named => named_order(options),
        ExtensionOrder::Exact => {
            ResolveOptions { extension_alias: Vec::new(), ..source_order(options) }
        }
    };
    let resolver = Arc::new(base.clone_with_options(options));
    resolvers.push((conditions.to_vec(), order, symlinks, only_code, Arc::clone(&resolver)));
    resolver
}

/// Extensions [`ExtensionOrder::Source`] tries ahead of where
/// [`ExtensionOrder::Package`] tries them. They are also the importer extensions
/// tsx counts as TypeScript (`/\.([cm]?ts|[tj]sx)$/`), which resolve with `Source`.
const SOURCE_FIRST_EXTENSIONS: [&str; 5] = ["ts", "tsx", "mts", "cts", "jsx"];

/// The base options with TypeScript tried before JavaScript, in the `.js`,
/// `.jsx`, `.mjs` and `.cjs` aliases and in the extensions an extensionless
/// specifier tries, and `.jsx` as a `.js` alias target the way tsc maps it.
fn source_order(options: ResolveOptions) -> ResolveOptions {
    let owned = |extensions: &[&str]| extensions.iter().map(|ext| (*ext).to_owned()).collect();
    ResolveOptions {
        extension_alias: vec![
            (".js".to_owned(), owned(&[".ts", ".tsx", ".js", ".jsx"])),
            (".jsx".to_owned(), owned(&[".tsx", ".ts", ".jsx", ".js"])),
            (".mjs".to_owned(), owned(&[".mts", ".mjs"])),
            (".cjs".to_owned(), owned(&[".cts", ".cjs"])),
        ],
        extensions: owned(&[
            ".ts", ".tsx", ".js", ".jsx", ".mts", ".mjs", ".cts", ".cjs", ".json", ".wasm", ".node",
        ]),
        ..options
    }
}

/// [`source_order`] with the file a `.js`, `.jsx`, `.mjs` or `.cjs` specifier
/// names tried first, so `./x.js` is `x.js` when it exists (issue #878).
fn named_order(options: ResolveOptions) -> ResolveOptions {
    let owned = |extensions: &[&str]| extensions.iter().map(|ext| (*ext).to_owned()).collect();
    ResolveOptions {
        extension_alias: vec![
            (".js".to_owned(), owned(&[".js", ".ts", ".tsx", ".jsx"])),
            (".jsx".to_owned(), owned(&[".jsx", ".tsx", ".ts", ".js"])),
            (".mjs".to_owned(), owned(&[".mjs", ".mts"])),
            (".cjs".to_owned(), owned(&[".cjs", ".cts"])),
        ],
        ..source_order(options)
    }
}

/// The order a request resolves with, from what imports it. An importer inside
/// `node_modules` keeps the package order, and a TypeScript or JSX file resolves
/// TypeScript first (issue #840). The entry point (no parent), a preload (a
/// directory parent) and any other importer get the file they name (issue #878),
/// as tsx decides when `allowJs` is off.
fn extension_order(parent: Option<&Path>, parent_file: Option<&Path>) -> ExtensionOrder {
    if parent.and_then(Path::to_str).is_some_and(|path| path.contains(NODE_MODULES_PATH)) {
        ExtensionOrder::Package
    } else if parent_file
        .and_then(Path::extension)
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| SOURCE_FIRST_EXTENSIONS.contains(&ext))
    {
        ExtensionOrder::Source
    } else {
        ExtensionOrder::Named
    }
}

#[cfg(not(target_os = "windows"))]
const NODE_MODULES_PATH: &str = "/node_modules/";

#[cfg(target_os = "windows")]
const NODE_MODULES_PATH: &str = "\\node_modules\\";

/// How far into `node_modules` the loader reaches. `Off` leaves dependencies
/// untouched, `Typescript` covers only the TypeScript-family extensions —
/// `.ts`, `.mts`, `.cts` and `.tsx` — and `All` everything. Chosen by
/// `OXC_TRANSFORM_ALL` or [`set_transform_deps`] (issue #821); the setter wins.
#[derive(Clone, Copy, PartialEq, Eq)]
enum DepsMode {
    Off,
    Typescript,
    All,
}

/// Extensions that are TypeScript family inside `node_modules` for
/// [`DepsMode::Typescript`]. `.js` is never among them: this mode exists to
/// run TypeScript dependencies only.
const TS_DEP_EXTENSIONS: [&str; 4] = ["ts", "mts", "cts", "tsx"];

impl DepsMode {
    /// Whether a `node_modules` file with this extension gets its source
    /// transformed. `.mts`/`.cts` qualify for `Typescript` — they are
    /// TypeScript files whatever the resolved module system.
    fn transforms(self, extension: Option<&str>) -> bool {
        match self {
            Self::Off => false,
            Self::All => true,
            Self::Typescript => {
                extension.is_some_and(|extension| TS_DEP_EXTENSIONS.contains(&extension))
            }
        }
    }

    /// Whether the resolve hook answers the format for a `node_modules` file
    /// with this extension rather than keeping the `null` that defers the
    /// load to Node.js' own lookup. Files Node.js could never run —
    /// TypeScript, the extra source extensions, extensionless — need ours,
    /// or they die with `ERR_UNKNOWN_FILE_EXTENSION` /
    /// `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` before `load` can
    /// transform them. Formats Node.js runs on its own stay deferred.
    fn resolves_format(self, extension: Option<&str>) -> bool {
        match extension {
            None => self == Self::All,
            Some(extension) if TS_DEP_EXTENSIONS.contains(&extension) => self != Self::Off,
            Some("jsx" | "es" | "es6") => self == Self::All,
            Some(_) => false,
        }
    }
}

/// The `OXC_TRANSFORM_ALL` value parsed as a [`DepsMode`]: absent, empty,
/// `"0"`, or `"false"` mean `Off` — matching Node.js-style flag semantics
/// where setting it to a false value must not enable it — `"typescript"`
/// selects only the TypeScript dependencies, and any other value is `All`,
/// which every previous truthy value already meant.
fn deps_mode_from_env() -> DepsMode {
    match loader_env("OXC_TRANSFORM_ALL") {
        None => DepsMode::Off,
        Some(value) if is_off(&value) => DepsMode::Off,
        Some(value) if value == "typescript" => DepsMode::Typescript,
        Some(_) => DepsMode::All,
    }
}

/// The values of a switch variable that leave it off: empty, `"0"` and `"false"`.
fn is_off(value: &str) -> bool {
    matches!(value, "" | "0" | "false")
}

/// The mode named through [`set_transform_deps`], and what [`init_resolver`]
/// made of it once it has read it.
///
/// Both live behind one lock so that a call racing the resolver's
/// initialisation either lands before it reads the mode or is rejected —
/// never accepted and then silently ignored.
#[derive(Default)]
struct TransformDeps {
    mode: Option<DepsMode>,
    /// The mode in effect once [`init_resolver`] has run: the override, or
    /// the environment's answer when there is none.
    consumed: Option<DepsMode>,
}

/// Which dependencies get transformed: [`set_transform_deps`]'s choice, or
/// `OXC_TRANSFORM_ALL`'s.
fn deps_mode() -> DepsMode {
    let context = loader_context();
    let deps = context.transform_deps.lock().unwrap_or_else(PoisonError::into_inner);
    deps.mode.or(deps.consumed).unwrap_or_else(deps_mode_from_env)
}

/// The `file:` URL scheme prefix; on POSIX the absolute path follows it
/// directly.
#[cfg(not(windows))]
const PATH_PREFIX: &str = "file://";

/// Convert a `file://` URL into a filesystem path, including the UNC
/// authority form: `\\server\share\dir\module.ts` round trips as
/// `file://server/share/dir/module.ts`, the form `pathToFileURL` produces, so
/// the component between `file://` and the next `/` is the server name rather
/// than a path segment. Reading it as one lost the host on the way in and
/// wrote `file://///server/…` on the way out (issue #744).
#[cfg(windows)]
fn file_url_to_path(url: &str) -> Option<PathBuf> {
    windows_file_url::url_to_path(url)
}

/// Windows `file:` URL rules (issue #744); see windows_file_url.rs.
#[cfg(any(windows, test))]
mod windows_file_url;

/// Convert a `file://` URL into a filesystem path.
///
/// Node hands the loader hooks URLs, and a URL percent-encodes every character
/// outside the unreserved set: a space arrives as `%20`, `õ` as `%C3%B5`.
/// Slicing the scheme off without decoding leaves a string that still looks
/// like a path but names a directory nobody has — so tsconfig discovery walks
/// past the project and finds nothing, and relative specifiers resolve against
/// a directory that does not exist.
///
/// The `?query` and `#fragment` are not part of the path and are dropped
/// before decoding, the way `fileURLToPath` reads only the pathname: an
/// encoded `%23` or `%3F` is a file-name character, a raw `#` or `?` is not.
///
/// Returns `None` if `url` is not a `file://` URL, or if its escapes do not
/// decode to valid UTF-8. A host other than `localhost`, which Node.js rejects,
/// stays at the start, so that path is relative.
#[cfg(not(windows))]
fn file_url_to_path(url: &str) -> Option<PathBuf> {
    let path = url_path(url.strip_prefix(PATH_PREFIX)?);
    // `localhost` is the only host Node.js allows, and means none.
    let path = match path.split_at_checked("localhost".len()) {
        Some((host, path)) if host.eq_ignore_ascii_case("localhost") => path,
        _ => path,
    };
    // The URL parser reads a raw `\` as `/`, as it does in every special URL.
    let path = if memchr::memchr(b'\\', path.as_bytes()).is_some() {
        Cow::Owned(path.replace('\\', "/"))
    } else {
        Cow::Borrowed(path)
    };
    decode_url_path(&path).map(|path| PathBuf::from(path.into_owned()))
}

/// Percent-decode a URL pathname, validating the decoded bytes as UTF-8.
/// Returns `None` if the escapes do not decode to valid UTF-8.
fn decode_url_path(path: &str) -> Option<Cow<'_, str>> {
    let bytes = path.as_bytes();

    // Two vectorised passes carry this function, and the byte loop only ever
    // runs over the escaped tail.
    //
    // `memchr` compares a vector register at a time, dispatching to SSE2 or
    // AVX2 on x86 and NEON on aarch64 at runtime. Most URLs hold no escape at
    // all, and for those this single scan is the whole function: no allocation,
    // no copy, no decode loop.
    let Some(mut index) = memchr::memchr(b'%', bytes) else {
        return Some(Cow::Borrowed(path));
    };

    let mut decoded = Vec::with_capacity(bytes.len());
    decoded.extend_from_slice(&bytes[..index]);
    while index < bytes.len() {
        // A `%` that is not followed by two hex digits is not an escape. Node
        // will not produce one, but a hand-written URL can, and copying it
        // through verbatim beats refusing the whole path.
        if bytes[index] == b'%'
            && let Some(byte) = bytes
                .get(index + 1)
                .zip(bytes.get(index + 2))
                .and_then(|(high, low)| Some(hex_digit(*high)? << 4 | hex_digit(*low)?))
        {
            decoded.push(byte);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }

    // Do not be tempted to `memchr` again per gap and bulk-copy between
    // escapes. Escaped paths have short gaps — one non-ASCII character is three
    // consecutive escapes — and a `memchr` call per gap costs more than the
    // bytes it saves. Measured on a percent-encoded CJK path it was 90% slower
    // than the loop above.
    //
    // The decoded bytes are arbitrary, so they still need validating. This is
    // the second vectorised pass, and it is where escape-heavy paths win most.
    simdutf8::basic::from_utf8(&decoded).ok().map(|text| Cow::Owned(text.to_owned()))
}

fn hex_digit(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

/// Whether a URL pathname holds an encoded path separator (`%2F` or `%5C`,
/// either case). Node refuses such a specifier with
/// `ERR_INVALID_MODULE_SPECIFIER` rather than decoding it into a separator
/// and loading a file from a subdirectory, so oxc-node leaves it to Node.
fn has_encoded_separator(pathname: &str) -> bool {
    let bytes = pathname.as_bytes();
    memchr::memchr_iter(b'%', bytes).any(|index| {
        bytes.get(index + 1..index + 3).is_some_and(|hex| {
            hex[0] == b'2' && hex[1].eq_ignore_ascii_case(&b'f')
                || hex[0] == b'5' && hex[1].eq_ignore_ascii_case(&b'c')
        })
    })
}

/// Whether a URL pathname holds a `%` that is not followed by two hex digits
/// (`%zz`, a trailing `%`). Node's `fileURLToPath` throws `URIError: URI
/// malformed` for it; resolving the spelling verbatim would load a file
/// literally named `a%zz.ts` instead, so oxc-node leaves it to Node.
fn has_malformed_escape(pathname: &str) -> bool {
    let bytes = pathname.as_bytes();
    memchr::memchr_iter(b'%', bytes).any(|index| {
        !bytes.get(index + 1..index + 3).is_some_and(|hex| hex.iter().all(u8::is_ascii_hexdigit))
    })
}

/// What stands for the last `/` of a specifier that `import.meta.glob` generates for a
/// JavaScript file: `./routes/%2E/x.js` is `x.js` and no TypeScript file in its place, while
/// `./routes/x.js` would be `x.ts` where there is one. An encoded `.` segment is nothing
/// people write, and the URL parser drops it, so for Node.js it is the URL of `routes/x.js`.
const EXACT_FILE: &str = "/%2E/";

/// Whether the relative URL `pathname` is one that `import.meta.glob` generated, with
/// [`EXACT_FILE`] before the file name.
fn names_exact_file(pathname: &str) -> bool {
    pathname.rfind('/').is_some_and(|at| pathname[..=at].ends_with(EXACT_FILE))
}

/// The resolver request — the directory to resolve from and the specifier —
/// for the decoded pathname `path` of a URL reference, taken relative to
/// `base`. Returns `None` when the resolver cannot be asked for the file
/// exactly and Node's own resolution has to answer.
///
/// The resolver parses its specifier for a query and fragment. A decoded `#`
/// would be parsed as a fragment and a same-named prefix file would win (`a`
/// over `a#b.ts`), so it is escaped with the resolver's enhanced-resolve
/// escape (`\0#`) and stays a file-name character. A URL's own `?query` /
/// `#fragment` never reaches the resolver: with a fragment and no query it
/// tries the two as one path first, and would load `a#b.ts` for `./a#b.ts`
/// (issue #856). The caller appends it to the resolved URL instead.
///
/// Two characters cannot go through the specifier as they are: a `?` (only
/// legal in POSIX file names), for which the resolver has no escape, and a
/// `#` in a path that is not ASCII, because oxc_resolver removes the escape
/// byte by byte and mangles every multi-byte character (`õ` turns into
/// `Ãµ`). The directory the resolver starts from is a path and is never
/// parsed, so such a path is resolved as its file name from its directory;
/// only a file name that holds one of those itself is left to Node.
fn resolver_request<'a>(base: &'a Path, path: &str) -> Option<(Cow<'a, Path>, Cow<'static, str>)> {
    fn exact(path: &str) -> bool {
        let bytes = path.as_bytes();
        memchr::memchr(b'?', bytes).is_none()
            && (path.is_ascii() || memchr::memchr(b'#', bytes).is_none())
    }
    fn escaped(path: &str) -> String {
        path.replace('#', "\u{0}#")
    }
    if exact(path) {
        return Some((Cow::Borrowed(base), Cow::Owned(escaped(path))));
    }
    // Normalized lexically, as the URL parser resolves `.` and `..`.
    let mut full = PathBuf::new();
    for component in base.join(path).components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                full.pop();
            }
            component => full.push(component),
        }
    }
    let name = full.file_name()?.to_str()?;
    if !exact(name) {
        return None;
    }
    let specifier = escaped(&format!("./{name}"));
    Some((Cow::Owned(full.parent()?.to_path_buf()), Cow::Owned(specifier)))
}

/// Whether any byte matches `pred`, 16 bytes at a time with no early exit
/// inside a chunk, so LLVM turns `pred` into vector compares (NEON, SSE2) —
/// `Iterator::any` stops after every byte and stays scalar. Measured on
/// typical paths and specifiers (aarch64): 3x–12x faster. `pred` must be plain
/// compares joined by `|`: a `matches!` with many arms becomes a bit test per
/// byte, which does not vectorize and runs slower than `any`.
#[inline]
fn any_byte(bytes: &[u8], pred: impl Fn(u8) -> bool + Copy) -> bool {
    let (chunks, rest) = bytes.as_chunks::<16>();
    chunks.iter().any(|chunk| chunk.iter().fold(false, |acc, &byte| acc | pred(byte)))
        || rest.iter().any(|&byte| pred(byte))
}

/// The bytes `encode_file_url_path` escapes: C0 controls, space, `"` `#` `%`
/// `<` `>` `?` `[` `\` `]` `^` `` ` `` `{` `|` `}` `~`, DEL and every
/// non-ASCII byte. Written as ranges and compares for `any_byte`.
#[inline(always)]
fn file_url_encoded(byte: u8) -> bool {
    (byte <= 0x20) // C0 controls and space
        | (byte >= b'{') // `{` `|` `}` `~`, DEL, non-ASCII
        | (byte.wrapping_sub(b'"') <= 1) // `"` `#`
        | (byte == b'%')
        | (byte == b'<')
        | (byte.wrapping_sub(b'>') <= 1) // `>` `?`
        | (byte.wrapping_sub(b'[') <= 3) // `[` `\` `]` `^`
        | (byte == b'`')
}

/// Percent-encode a filesystem path for the path of a `file:` URL, with the
/// encode set `pathToFileURL` uses: C0 controls, space, `"` `#` `%` `<` `>`
/// `?` `[` `\` `]` `^` `` ` `` `{` `|` `}` `~`, DEL and every non-ASCII byte
/// become `%XX` with uppercase hex; everything else, `/` and `:` included,
/// stays literal (issue #837). Left raw, a `#` or `?` in a file name starts
/// the URL's fragment or query and a `%` reads as an escape, so Node loads a
/// different file. Matching Node exactly, rather than merely encoding enough,
/// keeps the URL identical to the one Node computes for the same file —
/// under `--preserve-symlinks` that URL is the module cache key.
fn encode_file_url_path(path: &str) -> Cow<'_, str> {
    if !any_byte(path.as_bytes(), file_url_encoded) {
        return Cow::Borrowed(path);
    }
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut url = String::with_capacity(path.len() + 16);
    for byte in path.bytes() {
        if file_url_encoded(byte) {
            url.push('%');
            url.push(HEX[usize::from(byte >> 4)] as char);
            url.push(HEX[usize::from(byte & 0xf)] as char);
        } else {
            url.push(byte as char);
        }
    }
    Cow::Owned(url)
}

// Idempotent (`init` uses `try_init`), so it doubles as the embedder hook
// when `napi` is off: a host forwards it or calls it directly to honor
// `OXC_LOG` — nothing else installs the subscriber on that build.
#[cfg_attr(feature = "napi", napi)]
pub fn init_tracing() {
    init();
}

// `module_init` only exists with `napi` on (and not on wasm, where
// `init_tracing` is the entry point); the fn stays compiled under
// `default-features = false` for the `init_tracing` call above.
#[cfg_attr(all(feature = "napi", not(target_family = "wasm")), napi_derive::module_init)]
fn init() {
    use tracing_subscriber::filter::Targets;
    use tracing_subscriber::prelude::__tracing_subscriber_SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    // Only install a subscriber when `OXC_LOG` is set, and never replace one that is
    // already installed: this crate can be linked into another Node-API addon (e.g. Vite+)
    // that sets up its own global subscriber.
    // <https://github.com/oxc-project/oxc-node/issues/805>
    let Ok(env_var) = std::env::var("OXC_LOG") else {
        return;
    };
    let Ok(targets) = <Targets as std::str::FromStr>::from_str(&env_var) else {
        return;
    };

    // Usage without the `regex` feature.
    // <https://github.com/tokio-rs/tracing/issues/1436#issuecomment-918528013>
    let _ = tracing_subscriber::registry()
        .with(targets)
        // stderr, as Node.js' own diagnostics go: on stdout the log interleaved with
        // the program's output and broke whatever read it (issue #845).
        .with(tracing_subscriber::fmt::layer().with_writer(std::io::stderr))
        .try_init();
}

/// Whether the running Node.js executes `using` / `await using` declarations natively,
/// which every release from 24 on does. Set once `detect_runtime_syntax` runs — on the
/// addon via its `napi(module_exports)` hook; until then (and in `cargo test`, which
/// never loads it) `using` keeps being lowered, which runs everywhere.
static NATIVE_EXPLICIT_RESOURCE_MANAGEMENT: AtomicBool = AtomicBool::new(false);

/// The first Node.js major that runs explicit resource management natively.
const NATIVE_EXPLICIT_RESOURCE_MANAGEMENT_SINCE: u32 = 24;

/// Whether a Node.js version loads an ES module a file compiled to CommonJS `require()`s,
/// when its module loader ran that file. Older releases crash in their translator
/// (`cjsCache.get(job.url).exports`), so a file stays an ES module there, as before.
/// Node.js 22.22.3 and 24.8.0 fixed `require()` of an ES module from a file the module
/// loader ran; 23 never did, and 25 has it from its start.
fn loader_requires_esm(major: u32, minor: u32, patch: u32) -> bool {
    match major {
        22 => (minor, patch) >= (22, 3),
        24 => minor >= 8,
        major => major >= 25,
    }
}

/// With `napi` off nothing invokes this: an embedder that wants native
/// `using` support must call it from its own `napi(module_exports)` hook,
/// or `NATIVE_EXPLICIT_RESOURCE_MANAGEMENT` stays `false` and `using` is
/// lowered even on Node.js >= 24.
#[cfg_attr(feature = "napi", napi(module_exports))]
pub fn detect_runtime_syntax(_exports: Object, env: Env) -> Result<()> {
    // `--no-require-module` turns `require()` of an ES module off.
    let require_module = env
        .get_global()
        .and_then(|global| global.get_named_property::<Object>("process"))
        .and_then(|process| process.get_named_property::<Object>("features"))
        .and_then(|features| features.get_named_property::<Option<bool>>("require_module"))
        .ok()
        .flatten()
        == Some(true);
    // Each Worker loads the addon in its own environment, with its own context.
    let context = loader_context();
    context.requires_es_modules.store(require_module, Ordering::Relaxed);
    // An unknown version (an older runtime, or a WASI host without the call) leaves the
    // flags off and `using` lowered.
    if let Ok(version) = env.get_node_version() {
        NATIVE_EXPLICIT_RESOURCE_MANAGEMENT
            .store(version.major >= NATIVE_EXPLICIT_RESOURCE_MANAGEMENT_SINCE, Ordering::Relaxed);
        context.keeps_es_modules.store(
            !(require_module && loader_requires_esm(version.major, version.minor, version.patch)),
            Ordering::Relaxed,
        );
    }
    Ok(())
}

// `Output` is not `#[napi]`-registered when the feature is off, so it loses its
// `ToNapiValue`/`TypeName` impls and the async-task surface below — `TransformTask`,
// `impl Task` and the `transform_async` functions — is gated on `feature = "napi"`
// entirely. An embedder forwards the synchronous `transform` and wraps it in its
// own `Task` if it needs a promise. Capture `OxcTransformer::capture_context()` on
// the caller thread before queuing that task, then run its synchronous transform
// inside `CapturedLoaderContext::with`. The `Output` itself cannot cross the host's
// napi boundary, so map `source()`/`source_map()` onto its own `#[napi(object)]` type. The
// `RequireOutput` of `OxcTransformer::transform_for_require` can cross it.
#[cfg_attr(feature = "napi", napi)]
pub struct Output {
    code: String,
    map: Option<SourceMap<'static>>,
}

#[cfg_attr(feature = "napi", napi)]
impl Output {
    #[cfg_attr(feature = "napi", napi)]
    /// Returns the generated code
    /// Cache the result of this function if you need to use it multiple times
    pub fn source(&self) -> String {
        self.code.clone()
    }

    #[cfg_attr(feature = "napi", napi)]
    /// Returns the source map as a JSON string, or `null` for JavaScript with nothing to
    /// transform, which `source` returns as it is
    /// Cache the result of this function if you need to use it multiple times
    pub fn source_map(&self) -> Option<String> {
        self.map.as_ref().map(|source_map| source_map.to_json_string())
    }
}

pub fn transform(path: String, source: Either<String, &[u8]>) -> Result<Output> {
    let transformer = OxcTransformer::new(None, None);
    transformer.transform(path, source)
}

#[cfg(feature = "napi")]
#[napi(js_name = "transform")]
pub fn transform_js(env: Env, path: String, source: Either<String, &[u8]>) -> Result<Output> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    transform(path, source)
}

/// The code `transformForRequire` hands to the `require()` hook.
#[napi(object)]
pub struct RequireOutput {
    pub code: String,
    /// The source map as a JSON string
    pub map: Option<String>,
}

/// The code `transformModuleRunner` hands to `@oxc-node/core/importer`.
#[napi(object)]
pub struct ModuleRunnerOutput {
    pub code: String,
    /// The source map as a JSON string
    pub map: Option<String>,
    /// The file is an ES module. Its imports, exports and `import.meta` are calls into
    /// the runner (`__vite_ssr_import__` and friends); a CommonJS file keeps `require`,
    /// `module` and `exports`, and only its `import()` calls into the runner.
    pub esm: bool,
    /// The ES module awaits at its top level, so `require()` of it is
    /// `ERR_REQUIRE_ASYNC_MODULE`.
    pub top_level_await: bool,
}

/// The transform `@oxc-node/core/importer` runs files with: the one the load hook
/// applies, with the same tsconfig discovery, followed by oxc's module runner transform,
/// which turns `import`/`export` into calls the importer evaluates itself.
///
/// A file is an ES module as Node.js decides it: by a `.mts`/`.mjs` extension or a
/// `"type": "module"` package, else by its syntax (`import`, `export`, `import.meta` or
/// top-level await). tsconfig's `module` does not make a file without module syntax an
/// ES module here, as the resolver's format does, so `module.exports = ...` keeps
/// working in a package without `"type"`.
///
/// `sync` emits static imports without `await`, for `require()` of an ES module without
/// top-level await. Each line of the output starts on the line of the source it came
/// from.
pub fn transform_module_runner(
    path: String,
    source: Either<String, &[u8]>,
    sync: Option<bool>,
) -> Result<ModuleRunnerOutput> {
    let cwd = env::current_dir()?;
    let src_path = Path::new(&path);
    let lookup_path = tsconfig_lookup_path(&cwd, src_path).into_owned();
    let context = loader_context();
    let (resolver, tsconfig_source) =
        context.resolver_and_tsconfig.get_or_init(|| init_resolver(cwd.clone()));
    let resolved_tsconfig = tsconfig_source.for_path(resolver, &lookup_path);
    let is_es_module = is_module_file(src_path);
    let mut runner = ModuleRunner { sync: sync.unwrap_or(false), ..Default::default() };
    // The load hook's arguments: a file reported as CommonJS flips to an ES module when
    // its syntax says so.
    let Transformed { output, .. } = oxc_transform(
        src_path,
        Some(&cwd),
        &source,
        resolved_tsconfig.as_ref().map(|t| &t.compiler_options),
        Some(Module::Preserve),
        !is_es_module,
        is_es_module,
        None,
        Some(&mut runner),
    )?;
    Ok(ModuleRunnerOutput {
        code: output.code,
        map: output.map.as_ref().map(SourceMap::to_json_string),
        esm: runner.esm,
        top_level_await: runner.top_level_await,
    })
}

#[cfg(feature = "napi")]
#[napi(js_name = "transformModuleRunner")]
/// Transform a file for `@oxc-node/core/importer`, using this thread's tsconfig.
/// ES module imports, exports, and `import.meta` become calls the importer evaluates.
/// CommonJS files retain `require`, `module`, and `exports`. With `sync: true`, static
/// imports do not use `await`; the result still identifies top-level await. Generated
/// lines retain their source line positions.
pub fn transform_module_runner_js(
    env: Env,
    path: String,
    source: Either<String, &[u8]>,
    sync: Option<bool>,
) -> Result<ModuleRunnerOutput> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    transform_module_runner(path, source, sync)
}

#[cfg(feature = "napi")]
pub fn transform_async(
    path: String,
    source: Either3<String, Uint8Array, Buffer>,
) -> AsyncTask<TransformTask> {
    let transformer = OxcTransformer::new(None, None);
    transformer.transform_async(path, source)
}

#[cfg(feature = "napi")]
#[napi(js_name = "transformAsync")]
pub fn transform_async_js(
    env: Env,
    path: String,
    source: Either3<String, Uint8Array, Buffer>,
) -> Result<AsyncTask<TransformTask>> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    Ok(transform_async(path, source))
}

#[cfg(feature = "napi")]
pub struct TransformTask {
    context: CapturedLoaderContext,
    cwd: String,
    helper_module_name: Option<String>,
    path: String,
    source: Either3<String, Uint8Array, Buffer>,
}

#[cfg(feature = "napi")]
#[napi]
impl Task for TransformTask {
    type Output = Output;
    type JsValue = Output;

    fn compute(&mut self) -> Result<Self::Output> {
        self.context.with(|| {
            let src_path = Path::new(&self.path);
            let cwd = PathBuf::from(&self.cwd);
            // Worked out before `cwd` is moved into the initialiser.
            let lookup_path = tsconfig_lookup_path(&cwd, src_path).into_owned();
            let context = loader_context();
            let (resolver, tsconfig_source) =
                context.resolver_and_tsconfig.get_or_init(|| init_resolver(cwd));
            let resolved_tsconfig = tsconfig_source.for_path(resolver, &lookup_path);
            oxc_transform(
                src_path,
                Some(Path::new(&self.cwd)),
                &self.source,
                resolved_tsconfig.as_ref().map(|t| &t.compiler_options),
                Some(Module::CommonJS),
                true,
                // The `pirates` hook and this public API both target CommonJS, so keep letting
                // the extension and the source decide.
                false,
                self.helper_module_name.as_deref(),
                None,
            )
            .map(|transformed| transformed.output)
        })
    }

    fn resolve(&mut self, _: Env, output: Self::Output) -> Result<Self::JsValue> {
        Ok(output)
    }

    fn finally(mut self, _: Env) -> Result<()> {
        mem::drop(mem::replace(&mut self.source, Either3::A(String::new())));
        Ok(())
    }
}

#[cfg_attr(feature = "napi", napi)]
pub struct OxcTransformer {
    cwd: String,
    /// The module name emitted for helper imports — the loaders pass a copy-tagged one
    /// (`@oxc-node/core@<tag>`) so the resolver hands each copy's helpers back to it;
    /// `None` keeps the bare `@oxc-node/core` specifier the public API has always emitted.
    helper_module_name: Option<String>,
}

impl OxcTransformer {
    pub fn new(cwd: Option<String>, helper_module_name: Option<String>) -> Self {
        Self {
            cwd: match cwd {
                Some(cwd) => absolute_cwd(cwd),
                None => env::current_dir().map(|p| p.to_string_lossy().to_string()).unwrap(),
            },
            helper_module_name,
        }
    }

    /// Capture the calling thread's loader context before queuing an external task.
    /// This freezes the tsconfig selection, relative to this transformer's working
    /// directory, and the dependency mode. Parsing waits until the first transform
    /// or resolve. The returned handle shares this caller's resolver caches.
    ///
    /// Move or clone the handle into the task, then wrap its synchronous computation
    /// in `context.with(|| transformer.transform(path, source))`. The transformer
    /// alone does not carry a context when moved to another thread.
    pub fn capture_context(&self) -> CapturedLoaderContext {
        let _ = select_tsconfig(PathBuf::from(&self.cwd));
        let _ = freeze_transform_deps();
        CapturedLoaderContext { context: loader_context(), environment: loader_environment() }
    }

    pub fn transform(&self, path: String, source: Either<String, &[u8]>) -> Result<Output> {
        let cwd = PathBuf::from(&self.cwd);
        let src_path = Path::new(&path);
        // Worked out before `cwd` is moved into the initialiser.
        let lookup_path = tsconfig_lookup_path(&cwd, src_path).into_owned();
        let context = loader_context();
        let (resolver, tsconfig_source) =
            context.resolver_and_tsconfig.get_or_init(|| init_resolver(cwd));
        let resolved_tsconfig = tsconfig_source.for_path(resolver, &lookup_path);
        oxc_transform(
            src_path,
            Some(Path::new(&self.cwd)),
            &source,
            resolved_tsconfig.as_ref().map(|t| &t.compiler_options),
            Some(Module::CommonJS),
            true,
            false,
            self.helper_module_name.as_deref(),
            None,
        )
        .map(|transformed| transformed.output)
    }

    #[cfg(feature = "napi")]
    pub fn transform_async(
        &self,
        path: String,
        source: Either3<String, Uint8Array, Buffer>,
    ) -> AsyncTask<TransformTask> {
        AsyncTask::new(TransformTask {
            context: self.capture_context(),
            path,
            source,
            cwd: self.cwd.clone(),
            helper_module_name: self.helper_module_name.clone(),
        })
    }
}

#[cfg(feature = "napi")]
#[napi]
impl OxcTransformer {
    #[napi(constructor)]
    pub fn new_js(cwd: Option<String>, helper_module_name: Option<String>) -> Self {
        Self::new(cwd, helper_module_name)
    }

    #[napi(js_name = "transform")]
    pub fn transform_js(
        &self,
        env: Env,
        path: String,
        source: Either<String, &[u8]>,
    ) -> Result<Output> {
        let _environment = LoaderEnvironmentGuard::from_env(&env)?;
        self.transform(path, source)
    }

    #[napi(js_name = "transformAsync")]
    pub fn transform_async_js(
        &self,
        env: Env,
        path: String,
        source: Either3<String, Uint8Array, Buffer>,
    ) -> Result<AsyncTask<TransformTask>> {
        let _environment = LoaderEnvironmentGuard::from_env(&env)?;
        Ok(self.transform_async(path, source))
    }
}

#[cfg_attr(feature = "napi", napi)]
impl OxcTransformer {
    /// `transform` for the `require()` hook, with the result in a plain object.
    ///
    /// An `Output` has a finalizer. When a worker thread ends before V8 has collected
    /// its `Output` objects, Node.js can crash with an access violation
    /// (nodejs/node#68402).
    #[cfg_attr(feature = "napi", napi)]
    pub fn transform_for_require(
        &self,
        env: Env,
        path: String,
        source: Either<String, &[u8]>,
    ) -> Result<RequireOutput> {
        if let Either::A(code) = &source
            && compiled_by_load_hook(code)
        {
            return Ok(RequireOutput { code: code.clone(), map: None });
        }
        settle_maps_with_source(&env);
        let _environment = LoaderEnvironmentGuard::from_env(&env)?;
        let output = self.transform(path, source)?;
        let map = output.map.map(|map| loader_map(map).to_json_string());
        Ok(RequireOutput { code: output.code, map })
    }

    /// The code of `transform_for_require` for the file at `path`, with its source map appended.
    /// The source never goes to JavaScript and back, as this reads the file. A relative path is
    /// one from the working directory of this transformer. `null` if it cannot read the file:
    /// Node.js then has to report why.
    #[cfg_attr(feature = "napi", napi)]
    pub fn load_for_require(&self, env: Env, path: String) -> Result<Option<String>> {
        let Ok(file) = fs::read(tsconfig_lookup_path(Path::new(&self.cwd), Path::new(&path)))
        else {
            return Ok(None);
        };
        let source = decode_source(&file);
        if compiled_by_load_hook(&source) {
            return Ok(Some(source.into_owned()));
        }
        settle_maps_with_source(&env);
        let _environment = LoaderEnvironmentGuard::from_env(&env)?;
        let output = self.transform(path, Either::B(&file))?;
        Ok(Some(code_with_inline_map(output, "")))
    }
}

/// Whether class fields use `[[Define]]` semantics, i.e. TypeScript's
/// [`useDefineForClassFields`].
///
/// TypeScript defaults it to `true` when `target` is `ES2022` or later — the first target
/// with native class fields. When no `target` is set at all, TypeScript 6 and later default
/// the target to the stable ECMAScript version preceding `ESNext`, so the option defaults to
/// `true` as well (and `target: es5` was removed in TypeScript 7).
///
/// [`useDefineForClassFields`]: https://www.typescriptlang.org/tsconfig/#useDefineForClassFields
fn use_define_for_class_fields(compiler_options: Option<&CompilerOptions>) -> bool {
    if let Some(explicit) = compiler_options.and_then(|options| options.use_define_for_class_fields)
    {
        return explicit;
    }
    compiler_options
        .and_then(|options| options.target.as_deref())
        .is_none_or(target_has_native_class_fields)
}

/// Maps a tsconfig `compilerOptions.jsx` value to the [`JsxRuntime`] plus the
/// `development` flag. The values are `tsc`'s — `react`, `react-jsx`, `react-jsxdev`,
/// `preserve` and `react-native` — matched case-insensitively because `tsc` accepts any
/// casing of enum options and `oxc_resolver` hands us the verbatim string.
/// `react-jsxdev` is the automatic runtime in development mode, which emits `jsxDEV` from
/// `{jsxImportSource}/jsx-dev-runtime` and enables the `__self`/`__source` plugins.
/// `preserve` and `react-native` have no runnable equivalent under Node.js — this pipeline
/// cannot leave JSX untranspiled — so like any unknown value they fall back to the
/// automatic runtime. The Babel spellings `automatic`/`classic` stay accepted for anyone
/// passing them directly.
fn jsx_runtime(jsx: &str) -> (JsxRuntime, bool) {
    match jsx.to_ascii_lowercase().as_str() {
        "react" | "classic" => (JsxRuntime::Classic, false),
        "react-jsxdev" => (JsxRuntime::Automatic, true),
        _ => (JsxRuntime::Automatic, false),
    }
}

/// Whether a TypeScript `target` is `ES2022` or later, `ESNext` included.
fn target_has_native_class_fields(target: &str) -> bool {
    if target.eq_ignore_ascii_case("esnext") {
        return true;
    }
    // `es3`, `es5` and `es6` parse to 3, 5 and 6, all below the cutoff.
    target
        .get(..2)
        .is_some_and(|prefix| prefix.eq_ignore_ascii_case("es"))
        .then(|| target[2..].parse::<u32>().ok())
        .flatten()
        .is_some_and(|year| year >= 2022)
}

/// Whether the file is an ES module whose output keeps ECMAScript module syntax — an
/// `import`/`export` declaration that type erasure leaves behind, `import.meta`, or
/// top-level await. Node.js's own syntax detection counts top-level await as module
/// syntax, and oxc resolves it to a module.
///
/// The parser's module record is not enough on its own: TypeScript's CommonJS constructs
/// (`import =`, `export =`) report a module too, but they compile to `require` /
/// `module.exports`, which only run when the file stays CommonJS. Type-only
/// `import`/`export` declarations report a module too, but type erasure removes them
/// whole, and Node.js' type stripping runs a file whose only module syntax they are as
/// CommonJS — unless it also has top-level await, or redeclares a name the CommonJS
/// wrapper binds.
fn parsed_as_esm(program: &Program<'_>, module_record: &ModuleRecord<'_>) -> bool {
    has_esm_syntax(program, module_record)
        || (program.source_type.is_module()
            && !has_commonjs_construct(program)
            && (!program.body.iter().any(is_type_only_module_declaration)
                || has_top_level_await(program)
                || redeclares_commonjs_binding(program)))
}

/// Whether the file has an `import x = require()` or `export =`, which compile to `require`
/// and `module.exports`. `import type X = require()` is erased with the types, so it leaves
/// no `require`, and an alias such as `import C = N.C` compiles to a plain binding.
fn has_commonjs_construct(program: &Program<'_>) -> bool {
    program.body.iter().any(|statement| match statement {
        Statement::TSExportAssignment(_) => true,
        Statement::TSImportEqualsDeclaration(decl) => {
            !decl.import_kind.is_type()
                && matches!(decl.module_reference, TSModuleReference::ExternalModuleReference(_))
        }
        _ => false,
    })
}

/// Whether the file binds, at its top level and with `let`, `const`, `using` or `class`,
/// a name the CommonJS wrapper already binds. Run as CommonJS that is a redeclaration
/// error, so Node.js' syntax detection runs such a file as an ES module. `var` and
/// `function` may redeclare the name, and a `declare`d binding is erased.
fn redeclares_commonjs_binding(program: &Program<'_>) -> bool {
    let is_wrapper_name =
        |name: &str| matches!(name, "require" | "module" | "exports" | "__filename" | "__dirname");
    program.body.iter().any(|statement| match statement {
        Statement::VariableDeclaration(decl) => {
            !decl.declare
                && decl.kind.is_lexical()
                && decl.declarations.iter().any(|declarator| {
                    declarator
                        .id
                        .get_binding_identifiers()
                        .iter()
                        .any(|id| is_wrapper_name(id.name.as_str()))
                })
        }
        Statement::ClassDeclaration(class) => {
            !class.declare && class.id.as_ref().is_some_and(|id| is_wrapper_name(id.name.as_str()))
        }
        _ => false,
    })
}

/// Whether the file carries ECMAScript module syntax — an `import`/`export` declaration
/// that type erasure leaves behind, or `import.meta`.
fn has_esm_syntax(program: &Program<'_>, module_record: &ModuleRecord<'_>) -> bool {
    !module_record.import_metas.is_empty() || has_module_declaration(program)
}

/// Whether the program has an `import`/`export` declaration that type erasure leaves
/// behind.
fn has_module_declaration(program: &Program<'_>) -> bool {
    program.body.iter().any(|statement| {
        has_module_declaration_statement(statement) && !is_type_only_module_declaration(statement)
    })
}

fn has_module_declaration_statement(statement: &Statement<'_>) -> bool {
    matches!(
        statement,
        Statement::ImportDeclaration(_)
            | Statement::ExportAllDeclaration(_)
            | Statement::ExportDefaultDeclaration(_)
            | Statement::ExportDeclaration(_)
            | Statement::ExportNamedDeclaration(_)
            | Statement::ExportFromDeclaration(_)
    )
}

/// Whether `statement` is an `import`/`export` declaration that type erasure removes
/// whole, as Node.js' type stripping does: `import type` (`import type X = require()`
/// too), `export type { … }` with or without `from`, `export type *`, and the export of a
/// type alias, an interface or an ambient declaration. A declaration whose specifiers are each marked `type`, such as
/// `import { type X } from "x"`, is not one: it leaves `import {} from "x"` behind,
/// which is module syntax to Node.js.
fn is_type_only_module_declaration(statement: &Statement<'_>) -> bool {
    match statement {
        Statement::ImportDeclaration(decl) => decl.import_kind.is_type(),
        Statement::TSImportEqualsDeclaration(decl) => decl.import_kind.is_type(),
        Statement::ExportNamedDeclaration(decl) => decl.export_kind.is_type(),
        Statement::ExportFromDeclaration(decl) => decl.export_kind.is_type(),
        Statement::ExportAllDeclaration(decl) => decl.export_kind.is_type(),
        Statement::ExportDeclaration(decl) => is_type_only_declaration(&decl.declaration),
        Statement::ExportDefaultDeclaration(decl) => {
            matches!(decl.declaration, ExportDefaultDeclarationKind::TSInterfaceDeclaration(_))
        }
        _ => false,
    }
}

/// Whether `declaration` has no run-time code: a type alias, an interface, a `declare`d
/// declaration, or a function overload signature. An enum or a namespace without
/// `declare` counts as code, even a namespace that holds only types.
fn is_type_only_declaration(declaration: &Declaration<'_>) -> bool {
    match declaration {
        Declaration::TSTypeAliasDeclaration(_)
        | Declaration::TSInterfaceDeclaration(_)
        | Declaration::TSGlobalDeclaration(_) => true,
        Declaration::VariableDeclaration(decl) => decl.declare,
        Declaration::FunctionDeclaration(function) => function.is_typescript_syntax(),
        Declaration::ClassDeclaration(class) => class.declare,
        Declaration::TSEnumDeclaration(decl) => decl.declare,
        Declaration::TSNamespaceDeclaration(decl) => decl.declare,
        Declaration::TSExternalModuleDeclaration(decl) => decl.declare,
        Declaration::TSImportEqualsDeclaration(_) => false,
    }
}

/// Whether a `.cts` file has an `import`/`export` declaration that needs compiling to
/// CommonJS. An empty `export {}` exports nothing and is not one: `tsc` writes it to keep a
/// file a module.
fn has_cts_module_declaration(program: &Program<'_>) -> bool {
    program.body.iter().any(|statement| match statement {
        Statement::ExportNamedDeclaration(decl) => !decl.specifiers.is_empty(),
        _ => has_module_declaration_statement(statement),
    })
}

/// The source type of a file, or `None` for a file Node.js cannot classify. An
/// extensionless file is JavaScript whose module kind its syntax decides, as
/// Node.js decides it for such a file in a package without "type".
fn source_type_from_path(path: &Path) -> Option<SourceType> {
    match SourceType::from_path(path) {
        Ok(source_type) => Some(source_type),
        Err(_) if path.extension().is_none() => Some(SourceType::unambiguous()),
        Err(_) => None,
    }
}

/// Whether the source type is a `.cts` file, CommonJS TypeScript.
fn is_cts(source_type: SourceType) -> bool {
    source_type.is_typescript() && source_type.is_commonjs()
}

/// The parser options for a file whose [`ModuleRecord`] is read: the parser only builds one
/// on request.
fn module_record_options() -> ParseOptions {
    ParseOptions { build_module_record: true, ..Default::default() }
}

/// The module record of a parse with [`module_record_options`].
fn requested(module_record: Option<ModuleRecord<'_>>) -> ModuleRecord<'_> {
    module_record.expect("requested by `module_record_options`")
}

/// Whether a `.cts` file that failed to parse uses `import.meta`, which the CommonJS
/// parse rejects as a syntax error: it parses cleanly as a module and has one.
fn cts_uses_import_meta(source: &str, source_type: SourceType) -> bool {
    let allocator = Allocator::default();
    let ParserReturn { diagnostics, module_record, .. } =
        Parser::new(&allocator, source, source_type.with_module(true))
            .with_options(module_record_options())
            .parse();
    diagnostics.is_empty() && !requested(module_record).import_metas.is_empty()
}

/// The error for a `.cts` file that uses ECMAScript module syntax.
///
/// tsc (`module: nodenext`) and tsx compile a `.cts` file's `import`/`export` to
/// CommonJS, but oxc's module transform only rewrites TypeScript's `import =` /
/// `export =`, and `lower_runner_to_commonjs` covers `.ts`, `.tsx`, `.js` and `.jsx`
/// files in a `"type": "commonjs"` package only. The declarations would reach Node.js
/// intact inside a CommonJS file, which fails differently on every load path —
/// `ERR_REQUIRE_CYCLE_MODULE` as an entry point, no named exports when imported, and
/// `require is not defined in ES module scope` from the injected helpers when
/// `require()`d (#811). Every path reports this one error instead, as Node.js' own type
/// stripping rejects such a file outright. Type-only imports and exports are erased by
/// the transform first, so only syntax that would need compiling is reported.
fn cts_module_syntax_error(path: &Path) -> Error {
    Error::new(
        Status::GenericFailure,
        format!(
            "Failed to transform {}: a `.cts` file is CommonJS, but this one uses ES module \
             syntax (`import`, `export` or `import.meta`), which oxc-node does not compile to \
             CommonJS. Rename it to `.mts` to run it as an ES module, or write it as \
             CommonJS with `import x = require(\"...\")` and `export =`.",
            path.display()
        ),
    )
}

/// The first line of Node.js' `ERR_REQUIRE_ASYNC_MODULE` message, which the `pirates`
/// hook in `loader.mjs` recognises to give the error Node.js' code.
const REQUIRE_ASYNC_MODULE_MESSAGE: &str = "require() cannot be used on an ESM graph with \
                                            top-level await. Use import() instead.";

/// The error `require()` of an ES module with top-level await raises, worded as
/// Node.js words it.
fn require_async_module_error(path: &Path) -> Error {
    Error::new(
        Status::GenericFailure,
        format!("{REQUIRE_ASYNC_MODULE_MESSAGE}\n  Requiring {}", path.display()),
    )
}

/// Whether the file holds type declarations only: `.d.ts`, `.d.mts`, `.d.cts`, or a form
/// such as `.d.css.ts`.
fn is_declaration_file(path: &Path) -> bool {
    path.file_name().and_then(|name| name.to_str()).is_some_and(|name| {
        // The compiler reads a file named `.d.ts` as source: `.d.` cannot come first.
        let mut rest = name.char_indices().skip(1).map(|(start, _)| &name[start..]);
        rest.any(|rest| rest.starts_with(".d."))
            && [".d.mts", ".d.cts", ".ts"].iter().any(|end| name.ends_with(end))
    })
}

fn in_node_modules(path: &Path) -> bool {
    path.to_str().is_some_and(|path| path.contains(NODE_MODULES_PATH))
}

fn is_source(path: &Path) -> bool {
    path.extension()
        .and_then(|extension| extension.to_str())
        .is_some_and(|extension| SOURCE_FIRST_EXTENSIONS.contains(&extension))
}

/// Whether the file is JavaScript, TypeScript, JSON or an addon that this process can load, which
/// the source of a dependency is only under [`deps_mode`]. The counterpart of `canLoad` in
/// `packages/core/cjs-resolve.mjs`.
fn can_load(path: &Path) -> bool {
    let Some(extension) = path.extension() else {
        // JavaScript, such as a command's file.
        return true;
    };
    let extension = extension.to_str();
    if is_source(path) || matches!(extension, Some("es" | "es6")) {
        !is_declaration_file(path) && (!in_node_modules(path) || deps_mode().transforms(extension))
    } else {
        matches!(extension, Some("js" | "mjs" | "cjs" | "json" | "node"))
    }
}

/// Whether Node.js runs the file as CommonJS whatever its syntax: a `.cts`/`.cjs`
/// extension, or an ambiguous one inside a `"type": "commonjs"` package. Without a
/// `type`, Node.js' syntax detection runs a file with top-level await as an ES module.
fn is_commonjs_file(path: &Path) -> bool {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("cts") || ext.eq_ignore_ascii_case("cjs") => true,
        Some(ext) if ext.eq_ignore_ascii_case("mts") || ext.eq_ignore_ascii_case("mjs") => false,
        _ => matches!(package_type(path), Some(PackageType::CommonJs)),
    }
}

/// Whether Node.js runs the file as an ES module whatever its syntax: a `.mts`/`.mjs`
/// extension, or an ambiguous one inside a `"type": "module"` package.
fn is_module_file(path: &Path) -> bool {
    match path.extension().and_then(|ext| ext.to_str()) {
        Some(ext) if ext.eq_ignore_ascii_case("mts") || ext.eq_ignore_ascii_case("mjs") => true,
        Some(ext) if ext.eq_ignore_ascii_case("cts") || ext.eq_ignore_ascii_case("cjs") => false,
        _ => matches!(package_type(path), Some(PackageType::Module)),
    }
}

/// Whether a file without module syntax runs as an ES module: `import` gives it that format, and
/// it does not need the CommonJS wrapper. `require()` then has to run it as one too. Otherwise
/// the file runs twice, once in each format.
fn is_module_by_format(
    path: &Path,
    compiler_options: Option<&CompilerOptions>,
    program: &Program<'_>,
    module_record: &ModuleRecord<'_>,
) -> bool {
    let context = loader_context();
    context.requires_es_modules.load(Ordering::Relaxed)
        && !has_esm_syntax(program, module_record)
        && imports_as_module(&context, path, compiler_options)
        // The parser takes an extension that it does not know, such as `.es6`, for a module.
        && if program.source_type.is_module() && source_type_from_path(path).is_some() {
            parsed_as_esm(program, module_record)
        } else {
            !uses_commonjs_scope(program)
        }
}

/// Whether the resolve hook, or Node.js where the hook leaves the format to it, reports `module`
/// for the file.
fn imports_as_module(
    context: &LoaderContext,
    path: &Path,
    compiler_options: Option<&CompilerOptions>,
) -> bool {
    let extension = path.extension().and_then(|ext| ext.to_str());
    let module = match extension {
        Some("mts" | "mjs") => return true,
        Some("cts" | "cjs") => return false,
        Some("ts" | "tsx") => compiler_options.and_then(|options| options.module.as_deref()),
        _ => None,
    };
    if module.is_some_and(is_es_module_setting) {
        return true;
    }
    let Some((base, _)) = context.resolver_and_tsconfig.get() else { return false };
    let is_dependency = in_node_modules(path);
    let format = if is_dependency && !deps_mode().resolves_format(extension) {
        package_file_format(context, &path_resolver(base), path).flatten()
    } else {
        declared_format(context, base, path, None, is_dependency)
    };
    format == Some("module")
}

/// Whether the file reads what only the CommonJS wrapper gives it: one of its variables, or
/// `this` at the top level. A `declare`d variable is the one of the wrapper. A `var` of the same
/// name is too, until the file assigns it, and so is the name of a function in a block.
fn uses_commonjs_scope(program: &Program<'_>) -> bool {
    /// Finds `this` and `arguments` outside functions.
    struct WrapperFinder(bool);

    impl<'a> Visit<'a> for WrapperFinder {
        fn visit_this_expression(&mut self, _it: &ThisExpression) {
            self.0 = true;
        }

        fn visit_identifier_reference(&mut self, it: &IdentifierReference<'a>) {
            self.0 |= it.name == "arguments";
        }

        fn visit_ts_type_query(&mut self, _it: &TSTypeQuery<'a>) {}

        fn visit_function(&mut self, _it: &oxc::ast::ast::Function<'a>, _flags: ScopeFlags) {}

        // Only the decorators, also those of parameters, and the computed keys run outside the
        // class.
        fn visit_class_element(&mut self, it: &ClassElement<'a>) {
            let decorators = match it {
                ClassElement::MethodDefinition(method) => {
                    for parameter in &method.value.params.items {
                        self.visit_decorators(&parameter.decorators);
                    }
                    &method.decorators
                }
                ClassElement::PropertyDefinition(property) => &property.decorators,
                ClassElement::AccessorProperty(accessor) => &accessor.decorators,
                ClassElement::StaticBlock(_) | ClassElement::TSIndexSignature(_) => return,
            };
            self.visit_decorators(decorators);
            if it.computed()
                && let Some(key) = it.property_key()
            {
                self.visit_property_key(key);
            }
        }
    }

    let mut wrapper = WrapperFinder(false);
    wrapper.visit_program(program);
    wrapper.0 || {
        // A direct `eval` can read each of the others.
        let is_wrapper_name = |name: &str| {
            matches!(name, "require" | "module" | "exports" | "__filename" | "__dirname" | "eval")
        };
        let scoping = SemanticBuilder::new().build(program).semantic.into_scoping();
        scoping.root_unresolved_references().iter().any(|(name, references)| {
            is_wrapper_name(name)
                && references.iter().any(|&id| scoping.get_reference(id).is_value())
        }) || scoping.symbol_ids().any(|symbol| {
            let flags = scoping.symbol_flags(symbol);
            let hoists = flags.is_function_scoped_declaration() || flags.is_function();
            is_wrapper_name(scoping.symbol_name(symbol))
                && (flags.is_ambient()
                    || hoists && scoping.symbol_scope_id(symbol) == scoping.root_scope_id())
                && scoping.get_resolved_references(symbol).any(Reference::is_value)
        })
    }
}

/// The `type` of the nearest `package.json`, once the resolver is set up.
fn package_type(path: &Path) -> Option<PackageType> {
    let context = loader_context();
    let (resolver, _) = context.resolver_and_tsconfig.get()?;
    resolve_own(resolver, path)?.package_json()?.r#type()
}

/// Resolves a file by its own path. The resolution that found it describes the package of the
/// request, and a symbolic link there can lead to a file of another package.
fn resolve_own(resolver: &Resolver, path: &Path) -> Option<Resolution> {
    let name = format!("./{}", path.file_name()?.to_str()?);
    let (directory, specifier) = resolver_request(path.parent()?, &name)?;
    resolver.resolve(&directory, &specifier).ok()
}

/// The resolver for a path that a resolution gave. It finds that file and no other: a link stays
/// one where Node.js keeps its path, as with `--preserve-symlinks`.
fn path_resolver(base: &Resolver) -> Arc<Resolver> {
    resolver_for_conditions(base, &[], ExtensionOrder::Exact, false, false)
}

/// The format that the `type` of the nearest `package.json` gives a file whose extension does not
/// name one. `found` is the resolution that led to it, if there is one.
fn declared_format(
    context: &LoaderContext,
    base: &Resolver,
    path: &Path,
    found: Option<&Resolution>,
    is_dependency: bool,
) -> Option<&'static str> {
    // Two files of a directory can differ in `node_modules`, by their extension.
    let formats = (!is_dependency).then_some(&context.declared_formats);
    if let Some(format) = formats.and_then(|formats| formats.get(path)) {
        return format;
    }
    let own = resolve_own(&path_resolver(base), path);
    let file = own.as_ref().or(found)?;
    let format = match file.module_type() {
        Some(ModuleType::Module) => Some("module"),
        Some(ModuleType::CommonJs) => Some("commonjs"),
        // The resolver reads the `type` for `.js` and `.ts` files only.
        _ => {
            file.package_json().and_then(|package_json| package_json.r#type()).map(|ty| match ty {
                PackageType::Module => "module",
                PackageType::CommonJs => "commonjs",
            })
        }
    };
    if let Some(formats) = formats {
        formats.insert(path, format);
    }
    format
}

/// Whether `program` awaits at its top level: an `await`, a `for await` or an
/// `await using` outside every function.
fn has_top_level_await(program: &Program<'_>) -> bool {
    struct TopLevelAwaitFinder(bool);

    impl<'a> Visit<'a> for TopLevelAwaitFinder {
        fn visit_await_expression(&mut self, _it: &AwaitExpression<'a>) {
            self.0 = true;
        }

        fn visit_for_of_statement(&mut self, it: &ForOfStatement<'a>) {
            self.0 |= it.r#await;
            walk::walk_for_of_statement(self, it);
        }

        fn visit_variable_declaration(&mut self, it: &VariableDeclaration<'a>) {
            self.0 |= it.kind.is_await_using();
            walk::walk_variable_declaration(self, it);
        }

        fn visit_function(&mut self, _it: &oxc::ast::ast::Function<'a>, _flags: ScopeFlags) {}

        fn visit_arrow_function_expression(&mut self, _it: &ArrowFunctionExpression<'a>) {}
    }

    let mut finder = TopLevelAwaitFinder(false);
    finder.visit_program(program);
    finder.0
}

/// A parsed source, plus whether it became valid only when parsed as a module — a
/// top-level `for await` without any `import`/`export`/`import.meta`, which oxc cannot
/// resolve to a module on its own.
struct Parsed<'a> {
    program: Program<'a>,
    diagnostics: Diagnostics,
    module_record: ModuleRecord<'a>,
    only_module_parse: bool,
}

/// Parses once, and retries in module mode when the first parse failed: a file that
/// only becomes valid as a module is one. Node.js's own syntax detection counts
/// top-level await as module syntax, so such a file reported as `commonjs` must not be
/// handed to the CommonJS machinery, which rejects it.
///
/// Also retries as CommonJS. Node.js runs a CommonJS file as a function body, where `return`
/// and `new.target` are valid at the top level. oxc accepts them only in a file that it knows
/// is CommonJS, and the extension does not say so for `.js` and `.ts`.
fn parse_source<'a>(
    allocator: &'a Allocator,
    source: &'a str,
    source_type: SourceType,
    allow_module_retry: bool,
) -> Parsed<'a> {
    let ParserReturn { program, diagnostics, module_record, .. } =
        Parser::new(allocator, source, source_type).with_options(module_record_options()).parse();
    if allow_module_retry && source_type.is_unambiguous() && !diagnostics.is_empty() {
        let retry = Parser::new(allocator, source, source_type.with_module(true))
            .with_options(module_record_options())
            .parse();
        if retry.diagnostics.is_empty() {
            return Parsed {
                program: retry.program,
                diagnostics: retry.diagnostics,
                module_record: requested(retry.module_record),
                only_module_parse: true,
            };
        }
    }
    if source_type.is_unambiguous() && !diagnostics.is_empty() {
        let retry = Parser::new(allocator, source, source_type.with_commonjs(true))
            .with_options(module_record_options())
            .parse();
        let module_record = requested(retry.module_record);
        if retry.diagnostics.is_empty() && !has_esm_syntax(&retry.program, &module_record) {
            return Parsed {
                program: retry.program,
                diagnostics: retry.diagnostics,
                module_record,
                only_module_parse: false,
            };
        }
    }
    Parsed {
        program,
        diagnostics,
        module_record: requested(module_record),
        only_module_parse: false,
    }
}

/// What [`oxc_transform`] returns.
struct Transformed {
    output: Output,
    /// A file reported as CommonJS is an ES module, and is compiled as one.
    flipped_to_module: bool,
}

// The callers pass a grab-bag of parse and transform decisions; grouping them into a
// struct would shuffle more code than it clarifies. `cwd` is the transformer's working
// directory, which a relative `src_path` is relative to; the load hook passes a URL.
#[allow(clippy::too_many_arguments)]
fn oxc_transform<S: TryAsStr>(
    src_path: &Path,
    cwd: Option<&Path>,
    code: &S,
    compiler_options: Option<&CompilerOptions>,
    module_target: Option<Module>,
    enable_top_level_await: bool,
    is_es_module: bool,
    helper_module_name: Option<&str>,
    module_runner: Option<&mut ModuleRunner>,
) -> Result<Transformed> {
    let allocator = Allocator::default();
    // `.js`, `.jsx`, `.ts`, `.tsx` and extensionless files are ambiguous: oxc decides
    // between a script and an ES module by looking for `import`/`export` syntax, so a
    // file that has none is treated as a script and the helper loader emits `require()`
    // for the helpers it injects. Node.js decides from the nearest `package.json`
    // instead and would then run that `require()` in an ES module. Only the caller
    // knows which it is, so let it say.
    let source_type = source_type_from_path(src_path).unwrap_or_default().with_module(is_es_module);
    let source = code.to_source()?;
    let source_str = strip_bom(&source);
    let allow_module_retry = !is_es_module
        && matches!(module_target, Some(Module::Preserve))
        && source_type.is_unambiguous();
    let Parsed { mut program, diagnostics, module_record, only_module_parse } =
        parse_source(&allocator, source_str, source_type, allow_module_retry);
    if !diagnostics.is_empty() {
        // `import`/`export` in a `.cts` file are checked in `transform_program`, once the
        // type-only ones are erased.
        if is_cts(source_type) && cts_uses_import_meta(source_str, source_type) {
            return Err(cts_module_syntax_error(src_path));
        }
        return Err(diagnostics_error("parse", diagnostics.into_vec(), source_str, src_path));
    }
    // A `.ts`/`.js` file inside a CommonJS package is reported as `commonjs`, but nothing
    // here downlevels ESM syntax — the module transform only rewrites TypeScript's
    // `import =` / `export =` — so a file that parsed as an ES module would reach Node.js
    // with its `import`/`export` declarations intact: as an entry point the `require(esm)`
    // retry is a self-cycle (`ERR_REQUIRE_CYCLE_MODULE`), and as an import it exposes no
    // named exports to `cjs-module-lexer`. Node.js runs the same file as an ES module when
    // it is `require()`d, so report it as one. Only the load-hook path can — it is the one
    // that reports a format back — and it passes `Module::Preserve`; the `pirates` hook and
    // the public API feed Node's CommonJS machinery, which has its own retry. Only the
    // ambiguous extensions may flip: `.cts`/`.cjs` are CommonJS by contract, and their
    // source type emits `require()` for helpers, which an ES module cannot run.
    let flip_to_module =
        only_module_parse || (allow_module_retry && parsed_as_esm(&program, &module_record));
    // oxc resolves a file whose only `import`/`export` declarations are type-only to a
    // module, but none of them is left once the types are erased, and Node.js runs such a
    // file as CommonJS. Compile it as a `.cts` file is compiled: as a module, the
    // transform would append an empty `export {}` and import its helpers, and Node.js
    // would run the output as an ES module, without `require` or `module`. Not a file
    // the import path runs as an ES module whatever its syntax — `.mts`, a `.ts` file in
    // a `"type": "module"` package, or, outside the importer, one whose tsconfig sets an
    // ES `module` (see `default_module_from_tsconfig`): the `pirates` hook and the public API pass
    // `is_es_module: false` for every file, and a file compiled one way for `require()`
    // and the other for `import` would run twice. On the load-hook path,
    // `!flip_to_module` already means the file has no ES module syntax left.
    if !is_es_module
        && !flip_to_module
        && program.source_type.is_module()
        && program.body.iter().any(is_type_only_module_declaration)
        && (allow_module_retry || !parsed_as_esm(&program, &module_record))
        && !is_module_file(src_path)
        // The importer (`module_runner`) decides from syntax and `package.json` alone,
        // whatever the tsconfig says, so it keeps the switch.
        && (module_runner.is_some()
            || !compiler_options
                .and_then(|options| options.module.as_deref())
                .is_some_and(is_es_module_setting))
    {
        program.source_type = program.source_type.with_commonjs(true);
    }
    // Where `tsc` would compile a file with ES module syntax to CommonJS, it is compiled to
    // CommonJS here too (see `lowers_to_commonjs`) and stays one, on every path that targets
    // CommonJS. The module runner keeps its own decision. A file the type-only switch above
    // made CommonJS has no ES module syntax left, so it is never lowered.
    let lower_to_commonjs = module_runner.is_none()
        && !is_es_module
        && !only_module_parse
        && source_type.is_unambiguous()
        && matches!(module_target, Some(Module::Preserve | Module::CommonJS))
        && parsed_as_esm(&program, &module_record)
        && lowers_to_commonjs(src_path, compiler_options, &program, &module_record);
    let flip_to_module = flip_to_module && !lower_to_commonjs;
    // `pirates` gives Node.js the code without the format of the file, and Node.js runs code
    // without module syntax as CommonJS. The `export {}` that is added below makes it a module.
    // Only the loaders name a helper module, and only `pirates` asks them for CommonJS.
    let module_by_format = matches!(module_target, Some(Module::CommonJS))
        && helper_module_name.is_some()
        && is_module_by_format(src_path, compiler_options, &program, &module_record);
    if module_by_format {
        // The transform imports its helpers for a module, and `require()`s them for a script.
        program.source_type = program.source_type.with_module(true);
    }

    let has_module_syntax =
        source_type.is_unambiguous() && has_esm_syntax(&program, &module_record);

    // `Module::Esm` and `Module::Preserve` emit identically for ES module input; the only
    // difference is that `Esm` makes the `import =` / `export =` lowerings report a
    // transform error instead of emitting a bare `require()` / `module.exports` that would
    // crash at run time in a file Node.js runs as ESM. tsc rejects the same constructs in
    // ES module output (TS1202/TS1203), and Node's own type stripping rejects them at load
    // time. A `.cts` file keeps `Preserve` — its `import =` needs `require()`.
    let effective_module = if lower_to_commonjs {
        Some(Module::CommonJS)
    } else if is_es_module || flip_to_module {
        Some(Module::Esm)
    } else {
        module_target
    };
    // Erasing a file's last `import`/`export` leaves no module syntax either, and oxc adds an
    // `export {}` only where the target is not CommonJS. A file that is still a module here has
    // to stay one, unless it needs the CommonJS wrapper.
    let keeps_module = module_by_format
        || (matches!(effective_module, Some(Module::CommonJS))
            && !lower_to_commonjs
            && program.source_type.is_module()
            && program.body.iter().any(has_module_declaration_statement)
            && !has_commonjs_construct(&program));
    let mut commonjs_runner = ModuleRunner::commonjs();
    let module_runner = if lower_to_commonjs { Some(&mut commonjs_runner) } else { module_runner };

    let mut output = transform_program(
        &allocator,
        src_path,
        &mut program,
        source_str,
        compiler_options,
        effective_module,
        enable_top_level_await && !flip_to_module,
        has_module_syntax,
        helper_module_name,
        module_runner,
        glob_importer(&module_record, src_path, cwd),
    )?;
    if keeps_module && !program.body.iter().any(has_module_declaration_statement) {
        output.code.push_str("\nexport {};\n");
    }
    Ok(Transformed { output, flipped_to_module: flip_to_module })
}

/// The importer for the `import.meta.glob` pass of [`transform_program`], or `None` where it
/// does not run: the parser found no `import.meta`, the pass is off for this thread
/// ([`get_import_glob`]), or `src_path` is no file. A relative `src_path` is the transformer's,
/// against its working directory, `cwd`.
fn glob_importer(
    module_record: &ModuleRecord<'_>,
    src_path: &Path,
    cwd: Option<&Path>,
) -> Option<String> {
    if module_record.import_metas.is_empty() || !get_import_glob() {
        return None;
    }
    import_glob::importer_path(src_path, cwd)
}

/// Stands for a constructor parameter in the field written for its parameter property. It is
/// not a valid name, so oxc never takes it for one of the constructor's bindings, which it
/// renames where a field initializer uses the same name.
const PARAMETER: &str = "\0";

/// Writes out the parameter properties of decorated classes, in the order `tsc` gives them.
/// `class A { constructor(public x: T) {} }` becomes
/// - `class A { x; constructor(x: T) { this.x = x; } }` under `useDefineForClassFields`,
/// - `class A { x = x; constructor(x: T) {} }` without it, where the initializer is the
///   parameter: a [`PARAMETER`] that [`NameParameters`] names once oxc has lowered the class.
///
/// oxc lowers the fields of every class with standard decorators, and then assigns a
/// parameter property ahead of everything else it moves into the constructor. Under define
/// semantics `tsc` declares the field first, which hides an inherited accessor, and assigns
/// it after the field initializers. Under assignment semantics it assigns it after the
/// callbacks that method decorators pass to `addInitializer`. oxc places a field that way.
struct ParameterProperties<'a> {
    ast: AstBuilder<'a>,
    use_define_for_class_fields: bool,
    /// Whether a [`PARAMETER`] was written.
    unnamed: bool,
}

impl<'a> VisitMut<'a> for ParameterProperties<'a> {
    fn visit_class(&mut self, class: &mut Class<'a>) {
        walk_mut::walk_class(self, class);
        if class.decorators.is_empty()
            && !class.body.body.iter().any(|element| element.has_decorator())
        {
            return;
        }
        let derived = class.heritage.is_some();
        let fields = class.body.body.iter_mut().find_map(|element| match element {
            ClassElement::MethodDefinition(method) if method.kind.is_constructor() => {
                self.write_out(&mut method.value, derived)
            }
            _ => None,
        });
        if let Some(fields) = fields {
            class.body.body.splice(0..0, fields);
        }
    }
}

impl<'a> ParameterProperties<'a> {
    /// Turns the parameter properties of `constructor` into plain parameters and returns the
    /// fields to declare. `None` leaves the constructor to oxc: one without a body (an overload
    /// or an ambient class), or a derived class with no `super()` statement at the top level of
    /// its body, which leaves no place the assignments could go.
    fn write_out(
        &mut self,
        constructor: &mut oxc::ast::ast::Function<'a>,
        derived: bool,
    ) -> Option<Vec<ClassElement<'a>>> {
        let ast = &self.ast;
        let statements = &mut constructor.body.as_mut()?.statements;
        let position = if derived {
            statements.iter().position(|statement| {
                matches!(statement, Statement::ExpressionStatement(statement)
                    if statement.expression.is_super_call_expression())
            })? + 1
        } else {
            0
        };
        let mut fields = Vec::new();
        let mut assignments = Vec::new();
        for param in &mut constructor.params.items {
            if !param.has_modifier() {
                continue;
            }
            let Some(ident) = param.pattern.get_binding_identifier() else { continue };
            let (span, name) = (ident.span, ident.name);
            param.accessibility = None;
            param.readonly = false;
            param.r#override = false;
            let value = if self.use_define_for_class_fields {
                assignments.push(Statement::new_expression_statement(
                    SPAN,
                    Expression::new_assignment_expression(
                        SPAN,
                        AssignmentOperator::Assign,
                        AssignmentTarget::new_static_member_expression(
                            span,
                            Expression::new_this_expression(span, ast),
                            IdentifierName::new(SPAN, name, ast),
                            false,
                            ast,
                        ),
                        Expression::new_identifier(span, name, ast),
                        ast,
                    ),
                    ast,
                ));
                None
            } else {
                self.unnamed = true;
                Some(Expression::new_identifier(span, PARAMETER, ast))
            };
            fields.push(ClassElement::new_property_definition(
                span,
                PropertyDefinitionType::PropertyDefinition,
                [],
                PropertyKey::new_static_identifier(span, name, ast),
                None,
                value,
                false,
                false,
                false,
                false,
                false,
                false,
                None,
                ast,
            ));
        }
        statements.splice(position..position, assignments);
        Some(fields)
    }
}

/// Gives every [`PARAMETER`] the name of the parameter it shares its span with, as oxc left
/// it. By now the reference is in the constructor's body, which is visited after the parameters.
#[derive(Default)]
struct NameParameters<'a>(HashMap<u32, Ident<'a>>);

impl<'a> VisitMut<'a> for NameParameters<'a> {
    fn visit_formal_parameter(&mut self, param: &mut FormalParameter<'a>) {
        if let Some(ident) = param.pattern.get_binding_identifier() {
            self.0.insert(ident.span.start, ident.name);
        }
        walk_mut::walk_formal_parameter(self, param);
    }

    fn visit_identifier_reference(&mut self, ident: &mut IdentifierReference<'a>) {
        if ident.name == PARAMETER
            && let Some(name) = self.0.get(&ident.span.start)
        {
            ident.name = *name;
        }
    }
}

/// Whether `program` is JavaScript in which [`transform_program`] has nothing to change, so that
/// Node.js can run the source as it is (issue #1013). Each check stands for one part of the
/// transform: a part added there needs one here.
fn runs_as_written(
    program: &Program<'_>,
    source_str: &str,
    lowers_class_fields: bool,
    lowers_top_level_await: bool,
    expands_globs: bool,
) -> bool {
    #[derive(Default)]
    struct Finder {
        /// Syntax that is always rewritten.
        lowered: bool,
        /// A class element that is rewritten when class fields are.
        class_fields: bool,
    }

    impl<'a> Visit<'a> for Finder {
        fn visit_jsx_element(&mut self, _it: &JSXElement<'a>) {
            self.lowered = true;
        }

        fn visit_jsx_fragment(&mut self, _it: &JSXFragment<'a>) {
            self.lowered = true;
        }

        fn visit_decorator(&mut self, _it: &Decorator<'a>) {
            self.lowered = true;
        }

        fn visit_variable_declaration(&mut self, it: &VariableDeclaration<'a>) {
            self.lowered |=
                it.kind.is_using() && !NATIVE_EXPLICIT_RESOURCE_MANAGEMENT.load(Ordering::Relaxed);
            walk::walk_variable_declaration(self, it);
        }

        fn visit_class_element(&mut self, it: &ClassElement<'a>) {
            match it {
                ClassElement::AccessorProperty(_) => self.lowered = true,
                ClassElement::PropertyDefinition(_) | ClassElement::StaticBlock(_) => {
                    self.class_fields = true;
                }
                ClassElement::MethodDefinition(method) => {
                    self.class_fields |= method.key.is_private_identifier();
                }
                ClassElement::TSIndexSignature(_) => {}
            }
            walk::walk_class_element(self, it);
        }

        // oxc's JSX transform adds a `displayName` to these, with or without JSX.
        fn visit_call_expression(&mut self, it: &CallExpression<'a>) {
            self.lowered |= it.callee.is_specific_id("createReactClass")
                || it.callee.is_specific_member_access("React", "createClass");
            walk::walk_call_expression(self, it);
        }
    }

    let contains =
        |text: &str| memchr::memmem::find(source_str.as_bytes(), text.as_bytes()).is_some();
    // In the comments of a compiled file, `sourceMappingURL` names its source map and `sourceURL`
    // the file it was built from. Stack traces would show that file, for `sourceURL` with the
    // positions of the compiled one. The map of the transform keeps them on the file itself.
    if !program.source_type.is_javascript()
        || contains("sourceMappingURL=")
        || contains("sourceURL=")
        || (expands_globs && contains("glob"))
        || (lowers_top_level_await && has_top_level_await(program))
    {
        return false;
    }
    let mut finder = Finder::default();
    finder.visit_program(program);
    !finder.lowered && !(finder.class_fields && lowers_class_fields)
}

/// Semantic analysis, transform and codegen for an already-parsed program. Split from
/// parsing so the CommonJS sniff path can decide from the parse result and transform
/// straight away, without a second parse. `glob_importer` is [`glob_importer`]'s answer.
#[allow(clippy::too_many_arguments)]
fn transform_program<'a>(
    allocator: &'a Allocator,
    src_path: &Path,
    program: &mut Program<'a>,
    source_str: &str,
    compiler_options: Option<&CompilerOptions>,
    module_target: Option<Module>,
    enable_top_level_await: bool,
    // The load hook runs the file as an ES module for its syntax, in a CommonJS package too.
    has_module_syntax: bool,
    helper_module_name: Option<&str>,
    mut module_runner: Option<&mut ModuleRunner>,
    glob_importer: Option<String>,
) -> Result<Output> {
    let use_define_for_class_fields = use_define_for_class_fields(compiler_options);
    let legacy_decorators =
        compiler_options.and_then(|c| c.experimental_decorators).unwrap_or(false);
    if module_runner.is_none()
        && runs_as_written(
            program,
            source_str,
            !use_define_for_class_fields || legacy_decorators,
            enable_top_level_await,
            glob_importer.is_some(),
        )
    {
        return Ok(Output { code: source_str.to_owned(), map: None });
    }
    let mut unnamed_parameters = false;
    // A decorator cannot be written without an `@`, so most files skip the walk.
    if !legacy_decorators
        && program.source_type.is_typescript()
        && memchr::memchr(b'@', source_str.as_bytes()).is_some()
    {
        let ast = AstBuilder::from_program(allocator, program);
        let mut properties =
            ParameterProperties { ast, use_define_for_class_fields, unnamed: false };
        properties.visit_program(program);
        unnamed_parameters = properties.unnamed;
    }

    // `with_enum_eval` pre-computes each enum member's value for the transformer.
    // Without it, a member that initializes another member (e.g. `Default = Theme.Light`)
    // emits a reverse mapping `Theme[Theme["Default"] = Theme.Light] = "Default"` that
    // overwrites the aliased key at run time (issue #795, oxc#21667); debug builds of
    // `oxc_transformer` assert on the missing flag outright.
    let scoping =
        SemanticBuilder::new().with_enum_eval(true).build(program).semantic.into_scoping();
    // Read before the transform: the TypeScript transform turns the source type into
    // JavaScript on its way out.
    let cts = is_cts(program.source_type);

    // `useDefineForClassFields` selects `[[Define]]` semantics; oxc's `setPublicClassFields`
    // assumption selects the opposite, `[[Set]]`, so it is the negation of it.
    let set_public_class_fields = !use_define_for_class_fields;
    // Every Node.js release with `module.register()` runs class fields, `#private` members
    // and static blocks natively, so they are only lowered where the emitted class has to
    // differ from the source: `[[Set]]` field semantics, and legacy decorators, which are
    // applied to the lowered class. Standard decorators need no entry here: oxc lowers the
    // classes that use them and leaves the others native.
    let lower_class_features = set_public_class_fields || legacy_decorators;
    let TransformerReturn { diagnostics, scoping, .. } = Transformer::new(
        allocator,
        src_path,
        &TransformOptions {
            assumptions: CompilerAssumptions { set_public_class_fields, ..Default::default() },
            decorator: DecoratorOptions {
                legacy: legacy_decorators,
                // Lowers standard (TC39) decorators and `accessor` fields, which no Node.js
                // release parses. `None` would follow `env`, which has no target here, and leave
                // both as written. With `legacy` it has to be `None`: oxc ignores the option there
                // and reports a warning when it is set.
                lower: (!legacy_decorators).then_some(true),
                emit_decorator_metadata: compiler_options
                    .and_then(|c| c.emit_decorator_metadata)
                    .unwrap_or(false),
                // Decides whether metadata keeps `null`/`undefined` in a union
                // (`string | null` is `Object`, not `String`). `tsc` reads
                // `strictNullChecks` and falls back to `strict`, which TypeScript 6 and
                // later default to `true` (issue #927). Rolldown resolves it the same way
                // (rolldown#9590), and `true` is also oxc's own default.
                strict_null_checks: compiler_options
                    .and_then(|c| c.strict_null_checks.or(c.strict))
                    .unwrap_or(true),
            },
            jsx: {
                // `compilerOptions.jsx` holds `tsc`'s values (`react`, `react-jsx`,
                // `react-jsxdev`, ...), not Babel's runtime names — mapping them is what
                // `jsx_runtime` is for. `(JsxRuntime::Automatic, false)` is `Default`, so
                // an unset option reproduces the automatic production runtime.
                let (runtime, development) = compiler_options
                    .and_then(|c| c.jsx.as_deref())
                    .map(jsx_runtime)
                    .unwrap_or_default();
                JsxOptions {
                    runtime,
                    development,
                    import_source: compiler_options.and_then(|c| c.jsx_import_source.clone()),
                    pragma: compiler_options.and_then(|c| c.jsx_factory.clone()),
                    pragma_frag: compiler_options.and_then(|c| c.jsx_fragment_factory.clone()),
                    ..Default::default()
                }
            },
            typescript: TypeScriptOptions {
                // `TypeScriptOptions` holds `Cow<'static, str>`, and the compiler
                // options are now borrowed per file rather than from a `OnceLock`,
                // so these have to be owned.
                jsx_pragma: compiler_options
                    .and_then(|c| c.jsx_factory.clone())
                    .map(Cow::Owned)
                    .unwrap_or_default(),
                jsx_pragma_frag: compiler_options
                    .and_then(|c| c.jsx_fragment_factory.clone())
                    .map(Cow::Owned)
                    .unwrap_or_default(),
                rewrite_import_extensions: compiler_options
                    .and_then(|c| c.rewrite_relative_import_extensions)
                    .unwrap_or_default()
                    .then_some(RewriteExtensionsMode::Rewrite),
                // `verbatimModuleSyntax` makes `tsc` (and Node's own type stripping)
                // emit every non-`type` import verbatim, even when the binding is
                // unused — the module's side effects still have to run. That is
                // exactly oxc's "only remove type imports" mode.
                only_remove_type_imports: compiler_options
                    .and_then(|c| c.verbatim_module_syntax)
                    .unwrap_or(false),
                // With `[[Set]]` semantics, `tsc` also drops class fields that have no
                // initializer instead of assigning `undefined` through the prototype chain
                // (which would fire an inherited setter). oxc only does that when asked.
                remove_class_fields_without_initializer: set_public_class_fields,
                ..Default::default()
            },
            env: EnvOptions {
                module: module_target.unwrap_or_default(),
                es2022: ES2022Options {
                    class_static_block: lower_class_features,
                    // `loose` stays `false`: it would also lower `#private` fields to
                    // string-keyed properties, which `tsc` never does. The assumption
                    // above alone selects `[[Set]]` for public fields — the transformer
                    // ORs the two together.
                    class_properties: lower_class_features.then(ClassPropertiesOptions::default),
                    // Turn this on would throw error for all top-level awaits; the caller
                    // clears it for a file flipping to an ES module, which keeps them.
                    top_level_await: enable_top_level_await,
                },
                es2026: ES2026Options {
                    explicit_resource_management: !NATIVE_EXPLICIT_RESOURCE_MANAGEMENT
                        .load(Ordering::Relaxed),
                },
                ..Default::default()
            },
            proposals: ProposalOptions {},
            helper_loader: HelperLoaderOptions {
                // The module name carries a tag for the loading copy when one was given —
                // `@oxc-node/core@<tag>/helpers/x` — so several registered copies each get
                // their own helpers back instead of racing on one shared specifier. The
                // resolve side maps it to `@oxc-node/core`'s real `exports` subpath.
                module_name: helper_module_name
                    .map_or(Cow::Borrowed("@oxc-node/core"), |name| Cow::Owned(name.to_owned())),
                ..Default::default()
            },
            ..Default::default()
        },
    )
    .build_with_scoping(scoping, program);

    if !diagnostics.is_empty() {
        // An ES module with top-level await cannot become CommonJS. `require()` of
        // one is Node.js' `ERR_REQUIRE_ASYNC_MODULE`, which code catches to fall back
        // to `import()` (issue #842); a CommonJS script's top-level await is a syntax
        // error to Node.js instead.
        if matches!(module_target, Some(Module::CommonJS))
            && enable_top_level_await
            && has_top_level_await(program)
            && (has_module_syntax || !is_commonjs_file(src_path))
        {
            return Err(require_async_module_error(src_path));
        }
        return Err(diagnostics_error("transform", diagnostics.into_vec(), source_str, src_path));
    }

    if unnamed_parameters {
        NameParameters::default().visit_program(program);
    }

    if cts {
        // What is left of the `import`/`export` declarations once the type-only ones are
        // erased is ES module syntax that nothing here compiles to CommonJS.
        if has_cts_module_declaration(program) {
            return Err(cts_module_syntax_error(src_path));
        }
        // An empty `export {}` would make Node.js detect module syntax and run the file as an
        // ES module, without `require` or `module`. It exports nothing, so drop it.
        program.body.retain(|statement| {
            !matches!(statement, Statement::ExportNamedDeclaration(decl) if decl.specifiers.is_empty())
        });
    }

    // After the TypeScript transform, as Vite's plugin runs after Vite's: what is left
    // is JavaScript. The module runner below turns the generated imports into its calls.
    if let Some(importer) = glob_importer {
        let globs = import_glob::expand(allocator, &importer, program, &scoping, source_str);
        report_watch_globs(globs);
    }

    let esm = matches!(module_target, Some(Module::Esm));
    if let Some(runner) = module_runner.as_deref_mut() {
        runner.esm = esm;
        // Read before the runner transform, whose imports are awaits of their own.
        runner.top_level_await = esm && has_top_level_await(program);
        // The runner evaluates the code as a function body, where `#!` is a syntax error.
        program.hashbang = None;
        split_namespace_imports(allocator, program);
        let scoping = SemanticBuilder::new().build(program).semantic.into_scoping();
        ModuleRunnerTransform::new().transform(allocator, program, scoping);
        unmap_hoisted_exports(program);
        if runner.sync && !runner.top_level_await {
            drop_import_awaits(allocator, program);
        }
        if runner.commonjs {
            lower_runner_to_commonjs(allocator, program);
        }
    }

    drop_arrow_parameter_comments(program);
    // [`retain_lines`] cannot join a comment's lines, so one that takes more lines in the
    // output than the source had room for would push the code after it down.
    let print_comments = module_runner.is_none();
    let CodegenReturn { code, map, .. } = Codegen::new()
        .with_options(CodegenOptions {
            comments: CommentOptions {
                normal: print_comments,
                jsdoc: print_comments,
                ..Default::default()
            },
            source_map_path: Some(src_path.to_path_buf()),
            ..Default::default()
        })
        .build(program);
    let map = map.map(|source_map| source_map.into_owned());
    if module_runner.is_some() {
        let (code, map) = retain_lines(code, map, esm);
        return Ok(Output { code, map });
    }
    Ok(Output { code, map })
}

/// Drops the comments around the parentheses of an arrow function's parameters.
///
/// TypeScript allows a line break there where a type stands between, as in
/// `return <T,> /* ... */ (x: T) => x` or `(x) // ...` before a return type. Printed without
/// the type, the comment's line break makes `return` end early, and is a syntax error after
/// `async` and before `=>`. A comment inside empty parentheses stays.
fn drop_arrow_parameter_comments(program: &mut Program<'_>) {
    struct Parameters(HashSet<NodeId>);

    impl<'a> Visit<'a> for Parameters {
        fn visit_arrow_function_expression(&mut self, it: &ArrowFunctionExpression<'a>) {
            self.0.insert(it.params.node_id());
            walk::walk_arrow_function_expression(self, it);
        }
    }

    if program.comments.is_empty() {
        return;
    }
    let mut parameters = Parameters(HashSet::default());
    parameters.visit_program(program);
    program.comments.retain(|comment| {
        comment.placement == CommentPlacement::Dangling
            || comment.node_id.get().is_none_or(|owner| !parameters.0.contains(&owner))
    });
}

/// What the module runner asks of [`transform_program`] on top of the normal
/// transform, and what it learns about the file.
#[derive(Default)]
struct ModuleRunner {
    /// Emit static imports without `await`, for `require()` of an ES module. A module
    /// with top-level await keeps them: it cannot run synchronously at all.
    sync: bool,
    /// The file is an ES module: the same decision the load hook makes for it.
    esm: bool,
    /// The ES module awaits at its top level.
    top_level_await: bool,
    /// Compile the runner's output on to CommonJS (see [`lower_runner_to_commonjs`]).
    /// Needs `sync`.
    commonjs: bool,
}

impl ModuleRunner {
    /// What compiling an ES module to CommonJS asks of the runner transform.
    fn commonjs() -> Self {
        Self { sync: true, commonjs: true, ..Default::default() }
    }
}

const SSR_EXPORTS: &str = "__vite_ssr_exports__";
const SSR_IMPORT: &str = "__vite_ssr_import__";

/// The runner transform puts one `Object.defineProperty(__vite_ssr_exports__, ...)` per
/// export at the top, each spanning its export: often a line far below, such as an
/// `export { a, b }` at the end of the file. Mapped, they would push the whole file
/// down in [`retain_lines`]. They never throw, so they lose their mappings.
fn unmap_hoisted_exports(program: &mut Program<'_>) {
    for statement in &mut program.body {
        if hoisted_export(statement).is_none() {
            break;
        }
        Unmap.visit_statement(statement);
    }
}

/// Clears every span it visits, so that generated code carries no mappings.
struct Unmap;

impl<'a> VisitMut<'a> for Unmap {
    fn visit_span(&mut self, span: &mut Span) {
        *span = SPAN;
    }
}

/// The name and getter result of an export the runner transform hoists:
/// `Object.defineProperty(__vite_ssr_exports__, "name", { ..., get() { return value; } })`.
fn hoisted_export<'s, 'a>(statement: &'s Statement<'a>) -> Option<(&'s str, &'s Expression<'a>)> {
    let Statement::ExpressionStatement(expression) = statement else { return None };
    let Expression::CallExpression(call) = &expression.expression else { return None };
    let defines_property = call.callee.as_member_expression().is_some_and(|member| {
        member.object().is_specific_id("Object")
            && member.static_property_name().is_some_and(|name| name == "defineProperty")
    });
    let [target, name, descriptor] = call.arguments.as_slice() else { return None };
    if !defines_property || !target.as_expression().is_some_and(|t| t.is_specific_id(SSR_EXPORTS)) {
        return None;
    }
    let Some(Expression::StringLiteral(name)) = name.as_expression() else { return None };
    let Some(Expression::ObjectExpression(descriptor)) = descriptor.as_expression() else {
        return None;
    };
    let value = descriptor.properties.iter().find_map(|property| {
        // The getter is `get: function () {}` or `get () {}`. The runner writes the shorthand
        // as a method property named `get`, which `Object.defineProperty` reads as an
        // accessor whatever the method's kind is.
        let (key, body) = match property {
            ObjectPropertyKind::ObjectProperty(property) => {
                let Expression::FunctionExpression(getter) = &property.value else { return None };
                (property.key.static_name()?, getter.body.as_ref()?.statements.as_slice())
            }
            ObjectPropertyKind::MethodProperty(method) => {
                (method.key.static_name()?, method.value.body.as_ref()?.statements.as_slice())
            }
            _ => return None,
        };
        if key != "get" {
            return None;
        }
        match body {
            [Statement::ReturnStatement(ret)] => ret.argument.as_ref(),
            _ => None,
        }
    })?;
    Some((name.value.as_str()?, value))
}

const SSR_EXPORT_ALL: &str = "__vite_ssr_exportAll__";
const SSR_DYNAMIC_IMPORT: &str = "__vite_ssr_dynamic_import__";

/// The CommonJS wrapper's parameters, the helpers [`lower_runner_to_commonjs`]
/// declares, and the globals they and its prelude read. An ES module may declare any of
/// them at its top level; as CommonJS that would redeclare a parameter or a helper, or
/// hand the helpers the module's own `Object` or `Symbol` before it is initialized, so
/// such a module stays an ES module.
const COMMONJS_RESERVED: [&str; 10] = [
    "exports",
    "require",
    "module",
    "__filename",
    "__dirname",
    "__importDefault",
    "__importStar",
    "__exportStar",
    "Object",
    "Symbol",
];

/// `tsc`'s helpers, as it emits them without `importHelpers`. A module is taken as-is
/// when it is a transpiled ES module (`__esModule`) or a real one (`require()` of an ES
/// module returns its namespace, which only Node.js can tell: a CommonJS module may
/// carry a `Symbol.toStringTag` of `"Module"` too). A namespace import copies every own
/// property name, enumerable or not, as `tsc`'s `__importStar` does: an ES module's
/// namespace import of a CommonJS module has an `Object.defineProperty(exports, "a",
/// { value })` export too.
const IMPORT_DEFAULT_HELPER: &str = "var __importDefault = function (mod) { return mod && \
     (mod.__esModule || require(\"node:util\").types.isModuleNamespaceObject(mod)) ? mod : \
     { default: mod }; };";
const IMPORT_STAR_HELPER: &str = "var __importStar = function (mod) { if (mod && (mod.__esModule \
     || require(\"node:util\").types.isModuleNamespaceObject(mod))) return mod; var result = {}; if (mod != null) \
     for (const k of Object.getOwnPropertyNames(mod)) if (k !== \"default\") \
     Object.defineProperty(result, k, { enumerable: true, get: function () { return mod[k]; } }); \
     result.default = mod; return result; };";
const EXPORT_STAR_HELPER: &str = "var __exportStar = function (m, exports) { for (const p in m) \
     if (p !== \"default\" && !Object.prototype.hasOwnProperty.call(exports, p)) \
     Object.defineProperty(exports, p, { enumerable: true, get: function () { return m[p]; } }); };";

/// Ends a source that the load hook compiled to CommonJS, after its source map. When the CommonJS
/// loader runs that file, Node.js gives the source to the `require()` hook. To compile it again
/// would lose the columns of the source map. `compiled-file.mjs` has a copy of this.
const COMPILED_BY_LOAD_HOOK: &str = "\n// Compiled by @oxc-node/core";

/// Whether this source is the output of the load hook. A hook of the program can have added code.
fn compiled_by_load_hook(source: &str) -> bool {
    source.rsplit_once(COMPILED_BY_LOAD_HOOK).is_some_and(|(compiled, _)| {
        let line = compiled.rfind('\n').map_or(0, |end| end + 1);
        // A file of the program can contain the comment, but not after a source map.
        compiled[line..].starts_with("//# sourceMappingURL=data:")
    })
}

/// Whether this ES module is compiled to CommonJS, as `tsc` compiles it, instead of
/// running as an ES module: a file whose package is `"type": "commonjs"` and whose
/// tsconfig `module` emits CommonJS for such a package. `tsc` also emits CommonJS for a
/// package without a `"type"`, but there the file keeps running as an ES module, as
/// Node.js' syntax detection runs it. The caller checks the extension is an ambiguous
/// one. A module that cannot be CommonJS stays an ES module: one using `import.meta` or
/// top-level await, or declaring a value named as the CommonJS wrapper's parameters or
/// its helpers are (see [`COMMONJS_RESERVED`]), or one naming a value `exports` or
/// `__vite_ssr_…` (the module runner's names) in any scope. A `declare`d or type-only declaration of such a name is erased, so it does not
/// count.
fn lowers_to_commonjs(
    path: &Path,
    compiler_options: Option<&CompilerOptions>,
    program: &Program<'_>,
    module_record: &ModuleRecord<'_>,
) -> bool {
    let emits_commonjs =
        compiler_options.and_then(|options| options.module.as_deref()).is_some_and(|module| {
            matches!(
                module.to_ascii_lowercase().as_str(),
                "commonjs" | "node16" | "node18" | "node20" | "nodenext"
            )
        });
    // A Node.js that cannot `require()` an ES module this file may import keeps it one.
    !loader_context().keeps_es_modules.load(Ordering::Relaxed)
        && emits_commonjs
        && module_record.import_metas.is_empty()
        && matches!(package_type(path), Some(PackageType::CommonJs))
        && !has_top_level_await(program)
        && !names_a_function_by_pattern(program)
        && {
            let scoping = SemanticBuilder::new().build(program).semantic.into_scoping();
            let erased = |symbol| {
                let flags = scoping.symbol_flags(symbol);
                flags.is_ambient() || flags.is_type_import() || !flags.is_value()
            };
            COMMONJS_RESERVED
                .iter()
                .all(|&name| scoping.get_root_binding(name.into()).is_none_or(erased))
                // `exports.x` is written inside functions too, where a parameter or local
                // named `exports` would take it.
                && scoping.symbol_ids().all(|symbol| {
                    let name = scoping.symbol_name(symbol);
                    // The runner's helpers are found by their `__vite_ssr_` names: a
                    // declared global (`declare function __vite_ssr_import__`) is called
                    // at run time too, so only a type keeps the name free.
                    // A declared `eval` is the built-in one, which reads the locals that
                    // become `exports` members (no binding can take the name in strict code).
                    if name == "eval" {
                        return false;
                    }
                    if name.starts_with("__vite_ssr_") {
                        let flags = scoping.symbol_flags(symbol);
                        return flags.is_type_import() || !flags.is_value();
                    }
                    name != "exports" || erased(symbol)
                })
                // As is a global used without a declaration. A direct `eval` reads the
                // locals that become `exports` members.
                && !scoping
                    .root_unresolved_references()
                    .keys()
                    .any(|name| name.as_str().starts_with("__vite_ssr_") || name == "eval")
                && !pattern_binds_an_assigned_function(program, &scoping)
        }
}

/// Whether a top-level pattern gives a binding a function or class default that takes its
/// name (`export const [f = () => 1, g = self.f] = []`). As an `exports` member the
/// binding would lose that name, and published after the whole pattern a later default
/// reading it through an import cycle would miss it, so the file stays an ES module.
fn names_a_function_by_pattern(program: &Program<'_>) -> bool {
    top_level_declarators(program).any(|declarator| names_a_default(&declarator.id))
}

/// Whether a top-level pattern binds a name a later assignment gives a function or class
/// (`let [a = 1, b = self.a] = []; a = () => 1`): the binding must keep its name, so it
/// cannot become a member, and the pattern would publish it only once it is done.
fn pattern_binds_an_assigned_function(program: &Program<'_>, scoping: &Scoping) -> bool {
    let mut assigned = AssignedFunctionNames(scoping, HashSet::new());
    assigned.visit_program(program);
    !assigned.1.is_empty()
        && top_level_declarators(program).any(|declarator| {
            declarator.id.get_binding_identifier().is_none()
                && declarator.id.get_binding_identifiers().iter().any(|ident| {
                    ident.symbol_id.get().is_some_and(|symbol| assigned.1.contains(&symbol))
                })
        })
}

/// The declarators of the top-level variable declarations, exported or not.
fn top_level_declarators<'p, 'a>(
    program: &'p Program<'a>,
) -> impl Iterator<Item = &'p oxc::ast::ast::VariableDeclarator<'a>> {
    program
        .body
        .iter()
        .filter_map(|statement| match statement {
            Statement::VariableDeclaration(declaration) => Some(declaration),
            Statement::ExportDeclaration(export) => match &export.declaration {
                Declaration::VariableDeclaration(declaration) => Some(declaration),
                _ => None,
            },
            _ => None,
        })
        .flat_map(|declaration| declaration.declarations.iter())
}

/// Gives every node it visits an ID of the program the builder is for. The parser numbers
/// the nodes of each source from 1, and the codegen prints a comment at the node with its
/// owner's ID, so generated nodes that kept theirs would take comments of that program.
struct Renumber<'b, 'a>(&'b AstBuilder<'a>);

impl<'a> Visit<'a> for Renumber<'_, 'a> {
    fn enter_node(&mut self, kind: AstKind<'a>) {
        kind.set_node_id(self.0.node_id());
    }
}

/// Parses generated code of `source_type` for the program `ast` is for, without mappings.
fn parse_generated_program<'a>(
    ast: &AstBuilder<'a>,
    source: &str,
    source_type: SourceType,
) -> Program<'a> {
    let allocator = ast.allocator();
    let source = allocator.alloc_str(source);
    let ParserReturn { mut program, diagnostics, .. } =
        Parser::new(allocator, source, source_type).parse();
    debug_assert!(diagnostics.is_empty(), "{diagnostics:?} in {source}");
    Unmap.visit_program(&mut program);
    Renumber(ast).visit_program(&program);
    program
}

/// Parses generated CommonJS for the program `ast` is for, without mappings.
fn parse_generated<'a>(
    ast: &AstBuilder<'a>,
    source: &str,
) -> (oxc::allocator::Vec<'a, Directive<'a>>, oxc::allocator::Vec<'a, Statement<'a>>) {
    let program = parse_generated_program(ast, source, SourceType::cjs());
    (program.directives, program.body)
}

/// Parses generated ES module statements (`import`, `export`) for the program `ast` is for,
/// without mappings.
fn parse_generated_module<'a>(
    ast: &AstBuilder<'a>,
    source: &str,
) -> oxc::allocator::Vec<'a, Statement<'a>> {
    parse_generated_program(ast, source, SourceType::mjs()).body
}

/// `exports.name` for an export name, or `exports["name"]` when it is not an identifier.
fn exports_member(name: &str) -> String {
    if oxc::syntax::identifier::is_identifier_name(name) {
        format!("exports.{name}")
    } else {
        format!("exports[{}]", serde_json::Value::from(name))
    }
}

/// The source of a re-exported binding the runner reads through a getter: a local, or a
/// property of an imported module.
fn export_getter_source(expression: &Expression<'_>) -> Option<String> {
    match expression {
        Expression::Identifier(ident) => Some(ident.name.to_string()),
        Expression::StaticMemberExpression(member) => {
            let Expression::Identifier(object) = &member.object else { return None };
            Some(format!("{}.{}", object.name, member.property.name))
        }
        Expression::ComputedMemberExpression(member) => {
            let (Expression::Identifier(object), Expression::StringLiteral(property)) =
                (&member.object, &member.expression)
            else {
                return None;
            };
            Some(format!("{}[{}]", object.name, serde_json::Value::from(property.value.as_str()?)))
        }
        _ => None,
    }
}

/// The specifier and imported names of a runner import, `__vite_ssr_import__("x", {
/// importedNames: [...] })`; no names for a namespace import or a side effect.
fn runner_import<'s>(expression: &'s Expression<'_>) -> Option<(&'s str, Option<Vec<&'s str>>)> {
    let Expression::CallExpression(call) = expression else { return None };
    if !call.callee.is_specific_id(SSR_IMPORT) {
        return None;
    }
    let Some(Expression::StringLiteral(specifier)) = call.arguments.first()?.as_expression() else {
        return None;
    };
    let names = call.arguments.get(1).and_then(Argument::as_expression).and_then(|meta| {
        let Expression::ObjectExpression(meta) = meta else { return None };
        meta.properties.iter().find_map(|property| {
            let ObjectPropertyKind::ObjectProperty(property) = property else { return None };
            if property.key.static_name().is_none_or(|key| key != "importedNames") {
                return None;
            }
            let Expression::ArrayExpression(names) = &property.value else { return None };
            Some(
                names
                    .elements
                    .iter()
                    .filter_map(|name| match name.as_expression() {
                        Some(Expression::StringLiteral(name)) => name.value.as_str(),
                        _ => None,
                    })
                    .collect(),
            )
        })
    });
    Some((specifier.value.as_str()?, names))
}

/// The top-level bindings a statement declares, and whether it is a hoisted function.
fn top_level_bindings<'s>(statement: &'s Statement<'_>) -> (Vec<&'s str>, bool) {
    match statement {
        Statement::VariableDeclaration(declaration) => (
            declaration
                .declarations
                .iter()
                .flat_map(|declarator| declarator.id.get_binding_identifiers())
                .map(|ident| ident.name.as_str())
                .collect(),
            false,
        ),
        Statement::FunctionDeclaration(function) => {
            (function.id.iter().map(|ident| ident.name.as_str()).collect(), true)
        }
        Statement::ClassDeclaration(class) => {
            (class.id.iter().map(|ident| ident.name.as_str()).collect(), false)
        }
        _ => (Vec::new(), false),
    }
}

/// Compiles the module runner's output for an ES module to CommonJS in the shape `tsc`
/// emits, so that a `"type": "commonjs"` project runs as it does when built with `tsc`:
///
/// * An export of a local that is never reassigned is a plain data property, assigned
///   after its declaration (`exports.a = void 0; ...; exports.a = a;`). It is writable and
///   configurable, so `mock.method(namespace, "a")` can replace it and every importer,
///   which reads it as `lib.a` at the call, sees the mock. A reassigned local is
///   `exports.a` itself, as `tsc` emits it, so it stays live and writable; a re-export
///   keeps a getter.
/// * A named import is `require()`'s result itself; a default or namespace import goes
///   through `__importDefault` / `__importStar`, `export *` through `__exportStar`.
/// * Every export is spelled the way `cjs-module-lexer` detects, so an ES module
///   importing this one gets its named exports.
///
/// Runs after the runner transform has hoisted the imports and exports and dropped the
/// imports' awaits. The caller has ruled out `import.meta` and top-level await.
fn lower_runner_to_commonjs<'a>(allocator: &'a Allocator, program: &mut Program<'a>) {
    struct Rewrite<'b, 'a> {
        ast: &'b AstBuilder<'a>,
    }

    impl<'a> VisitMut<'a> for Rewrite<'_, 'a> {
        fn visit_expression(&mut self, expression: &mut Expression<'a>) {
            walk_mut::walk_expression(self, expression);
            if let Expression::CallExpression(call) = expression
                && call.callee.is_specific_id(SSR_DYNAMIC_IMPORT)
                && let Some(source) =
                    call.arguments.first_mut().and_then(Argument::as_expression_mut)
            {
                let source = source.take_in(self.ast);
                let options = call
                    .arguments
                    .get_mut(1)
                    .and_then(Argument::as_expression_mut)
                    .map(|options| options.take_in(self.ast));
                *expression =
                    Expression::new_import_expression(call.span, source, options, None, self.ast);
            }
        }

        fn visit_identifier_reference(&mut self, ident: &mut IdentifierReference<'a>) {
            if ident.name == SSR_EXPORTS {
                ident.name = "exports".into();
            }
        }
    }

    let ast = AstBuilder::from_program(allocator, program);

    // `export const a = 1, b = f();` has `a` exported before `f()` runs, as `tsc` emits
    // `exports.a = 1, exports.b = f()`: one declaration per declarator gives each export
    // its own place right after it.
    let original = program.body.take_in(&allocator);
    program.body.reserve(original.len());
    for statement in original {
        match statement {
            Statement::VariableDeclaration(mut declaration)
                if declaration.declarations.len() > 1 && !declaration.kind.is_using() =>
            {
                let (span, kind) = (declaration.span, declaration.kind);
                for declarator in declaration.declarations.take_in(&allocator) {
                    let declarations = oxc::allocator::Vec::from_array_in([declarator], &allocator);
                    program.body.push(Statement::new_variable_declaration(
                        span,
                        kind,
                        declarations,
                        false,
                        &ast,
                    ));
                }
            }
            statement => program.body.push(statement),
        }
    }

    let scoping = SemanticBuilder::new().build(program).semantic.into_scoping();
    let hoisted = program.body.iter().take_while(|s| hoisted_export(s).is_some()).count();

    // Where each top-level binding is declared, and the imports by binding.
    let mut declared_at = HashMap::new();
    // A `var` declared again is there from its first declaration on.
    let mut first_declared: HashMap<&str, (usize, bool)> = HashMap::new();
    // A `var` declared more than once is written by each initializer.
    let mut declarations: HashMap<&str, usize> = HashMap::new();
    let mut imports = HashMap::new();
    for (index, statement) in program.body.iter().enumerate().skip(hoisted) {
        let (names, hoisted_function) = top_level_bindings(statement);
        for name in names {
            declared_at.insert(name, (index, hoisted_function));
            first_declared.entry(name).or_insert((index, hoisted_function));
            *declarations.entry(name).or_default() += 1;
        }
        if let Statement::VariableDeclaration(declaration) = statement
            && let [declarator] = declaration.declarations.as_slice()
            && let Some(name) = declarator.id.get_binding_identifier()
            && let Some(import) = declarator.init.as_ref().and_then(runner_import)
        {
            imports.insert(name.name.as_str(), import);
        }
    }
    let reference_count = |name: &str| {
        scoping
            .get_root_binding(name.into())
            .map_or(0, |symbol| scoping.get_resolved_references(symbol).count())
    };

    // `export default function () {}` reaches here as `const __vite_ssr_export_default__ =
    // function () {}`. `tsc` declares it as `function default_1() {}`, hoisted, so an
    // import cycle can call it before this file runs that far.
    let default_function = program.body.iter().enumerate().skip(hoisted).find_map(|(at, s)| {
        let Statement::VariableDeclaration(declaration) = s else { return None };
        let [declarator] = declaration.declarations.as_slice() else { return None };
        (declarator.id.get_binding_identifier()?.name == SSR_EXPORT_DEFAULT
            && matches!(&declarator.init, Some(Expression::FunctionExpression(f)) if f.id.is_none()))
        .then_some(at)
    });
    let default_name = default_function.map(|at| {
        declared_at.insert(SSR_EXPORT_DEFAULT, (at, true));
        (1..)
            .map(|n| format!("default_{n}"))
            // A global the module calls by that name (`default_1()`) would be captured too.
            .find(|name| {
                scoping.get_root_binding(name.as_str().into()).is_none()
                    && !scoping
                        .root_unresolved_references()
                        .contains_key(&Ident::from(name.as_str()))
            })
            .expect("an unused name")
    });

    // Top-level `let`/`var` bindings that are reassigned can become `exports.name` itself,
    // as `tsc` compiles an exported `let`: declared by a plain identifier, exported under
    // one name, and not a function or class whose name would come from the binding.
    let mut export_names: HashMap<&str, usize> = HashMap::new();
    for statement in &program.body[..hoisted] {
        if let Some((_, Expression::Identifier(local))) = hoisted_export(statement) {
            *export_names.entry(local.name.as_str()).or_default() += 1;
        }
    }
    let mut plain_declarations: HashMap<&str, bool> = HashMap::new();
    // `export const [a = 1, b = f()] = v;` exports `a` before `f()` runs. `tsc` makes it
    // `[exports.a = 1, exports.b = f()] = v;`, which takes every binding of the pattern
    // being exported; a second name for one reads it through a getter.
    let mut destructured: HashSet<&str> = HashSet::new();
    // A function or class named by its binding (`var x = function () {}`, or a default
    // `[f = () => {}]`) would lose that name were the binding a member.
    let mut names_a_function: HashSet<&str> = HashSet::new();
    for statement in program.body.iter().skip(hoisted) {
        let Statement::VariableDeclaration(declaration) = statement else { continue };
        for declarator in &declaration.declarations {
            let names = declarator.id.get_binding_identifiers();
            let named = match declarator.id.get_binding_identifier() {
                Some(_) => declarator
                    .init
                    .as_ref()
                    .is_some_and(Expression::is_anonymous_function_definition),
                None => names_a_default(&declarator.id),
            };
            if named {
                names_a_function.extend(names.iter().map(|ident| ident.name.as_str()));
            }
            if declarator.id.get_binding_identifier().is_none()
                && declarator.init.is_some()
                && names.iter().all(|ident| export_names.contains_key(ident.name.as_str()))
            {
                destructured.extend(names.iter().map(|ident| ident.name.as_str()));
            }
            let plain = declarator.id.get_binding_identifier().is_some()
                && !declarator
                    .init
                    .as_ref()
                    .is_some_and(Expression::is_anonymous_function_definition);
            for ident in declarator.id.get_binding_identifiers() {
                let entry = plain_declarations.entry(ident.name.as_str()).or_insert(true);
                *entry &= plain;
            }
        }
    }
    // As would one a later assignment names (`x = class {}`), anywhere in the file.
    let mut assigned = AssignedFunctionNames(&scoping, HashSet::new());
    assigned.visit_program(program);
    for symbol in assigned.1 {
        let name = scoping.symbol_name(symbol);
        if scoping.get_root_binding(name.into()) == Some(symbol) {
            names_a_function.insert(name);
            plain_declarations.insert(name, false);
        }
    }

    // How many times each symbol is declared anywhere in the file.
    let mut bindings = BindingCount::default();
    bindings.visit_program(program);
    // A `var` also declared inside a block or loop header (`for (var x of …)`) is set
    // there, where only its own declaration can be: it stays live through a getter.
    let nested_name = |name: &str| {
        scoping.get_root_binding(name.into()).is_some_and(|symbol| {
            bindings.0.get(&symbol).copied().unwrap_or(0)
                > declarations.get(name).copied().unwrap_or(0)
        })
    };
    // A pattern is rewritten whole, so every binding of every pattern that declares a
    // destructured name must become a member too: `var [x] = a; var [x, local] = b;`
    // keeps `x` live through a getter, and with it the other names those patterns bind.
    // Each name must also take the member arm below: declared by a `var`, `let` or
    // `const` last, not by a function declaration (`var [x] = a; function x() {}`).
    destructured.retain(|name| {
        !nested_name(name)
            && !names_a_function.contains(name)
            && matches!(declared_at.get(name), Some((_, false)))
    });
    loop {
        let before = destructured.len();
        for statement in program.body.iter().skip(hoisted) {
            let Statement::VariableDeclaration(declaration) = statement else { continue };
            for declarator in &declaration.declarations {
                if declarator.id.get_binding_identifier().is_some() {
                    continue;
                }
                let names = declarator.id.get_binding_identifiers();
                if names.iter().any(|ident| !destructured.contains(ident.name.as_str())) {
                    for ident in &names {
                        destructured.remove(ident.name.as_str());
                    }
                }
            }
        }
        if destructured.len() == before {
            break;
        }
    }

    let mut prelude = String::from("\"use strict\";\n");
    let helpers_start = prelude.len();
    prelude.push_str("Object.defineProperty(exports, \"__esModule\", { value: true });\n");
    let mut cleared = Vec::new();
    let mut assigned_after: HashMap<usize, String> = HashMap::new();
    let mut getters = String::new();
    let mut kept = Vec::new();
    let mut members: HashMap<SymbolId, String> = HashMap::new();
    for (index, statement) in program.body[..hoisted].iter().enumerate() {
        let (name, value) = hoisted_export(statement).expect("counted above");
        let member = exports_member(name);
        let local = match value {
            Expression::Identifier(local) => Some(local.name.as_str()),
            _ => None,
        };
        let symbol = local.and_then(|local| scoping.get_root_binding(local.into()));
        // A redeclared `var` is reassigned too: `tsc` makes it `exports.x` itself, so
        // each initializer publishes it where it runs.
        let written = symbol.is_some_and(|symbol| {
            scoping.get_resolved_references(symbol).any(|reference| reference.is_write())
        }) || local
            .is_some_and(|local| declarations.get(local).is_some_and(|&n| n > 1));
        let nested = local.is_some_and(nested_name);
        let written = written || nested;
        let declared = local.and_then(|local| declared_at.get(local).copied());
        match (local, declared, symbol) {
            (Some(local), Some((_, true)), _) if !written => {
                let local = if local == SSR_EXPORT_DEFAULT {
                    default_name.as_deref().unwrap_or(local)
                } else {
                    local
                };
                prelude.push_str(&format!("{member} = {local};\n"));
            }
            (Some(local), Some((_, false)), Some(symbol))
                if destructured.contains(local) && !nested =>
            {
                // Another name for the same binding reads the member the pattern sets.
                if let Some(first) = members.get(&symbol) {
                    getters.push_str(&format!(
                        "Object.defineProperty(exports, {}, {{ enumerable: true, get: function () \
                         {{ return {first}; }} }});\n",
                        serde_json::Value::from(name)
                    ));
                } else {
                    cleared.push(member.clone());
                    members.insert(symbol, member);
                }
            }
            (Some(local), Some((at, false)), _) if !written => {
                cleared.push(member.clone());
                assigned_after.entry(at).or_default().push_str(&format!("{member} = {local};\n"));
            }
            (Some(local), Some((_, false)), Some(symbol))
                if export_names.get(local) == Some(&1)
                    && plain_declarations.get(local) == Some(&true)
                    && !nested =>
            {
                cleared.push(member.clone());
                members.insert(symbol, member);
            }
            _ => match export_getter_source(value) {
                Some(getter) => {
                    let getter = format!(
                        "Object.defineProperty(exports, {}, {{ enumerable: true, get: function () \
                         {{ return {getter}; }} }});\n",
                        serde_json::Value::from(name)
                    );
                    // Defined once what it reads is initialized, as `tsc` places a
                    // re-export after its `require()`: an import cycle that reads it earlier
                    // gets `undefined`, not a TDZ error.
                    // After the first declaration of a `var` declared again, where an
                    // earlier initializer has already set it.
                    // A `var` has no TDZ, and may be set before its declaration finishes —
                    // inside a block, or by its own initializer: its getter comes first,
                    // and reads `undefined` until then.
                    let anchor = getter_object(value)
                        .filter(|&object| {
                            !scoping.get_root_binding(object.into()).is_some_and(|symbol| {
                                scoping.symbol_flags(symbol).is_function_scoped_declaration()
                            })
                        })
                        .and_then(|object| first_declared.get(object))
                        .filter(|&&(_, hoisted_function)| !hoisted_function);
                    match anchor {
                        Some(&(at, _)) => {
                            cleared.push(member);
                            assigned_after.entry(at).or_default().push_str(&getter);
                        }
                        None => getters.push_str(&getter),
                    }
                }
                // Nothing the runner emits today; keep its own definition.
                None => kept.push(index),
            },
        }
    }
    // In chains of 50, as `tsc` emits them: one chain of thousands of members nests too
    // deep for V8 to compile.
    for chunk in cleared.chunks(50) {
        prelude.push_str(&chunk.join(" = "));
        prelude.push_str(" = void 0;\n");
    }
    prelude.push_str(&getters);

    // Each import, and each `export *` whose module is not imported otherwise, becomes a
    // `require()` the helpers above wrap as `tsc` would.
    let (mut import_default, mut import_star, mut export_star) = (false, false, false);
    let mut require = |specifier: &str, names: Option<&[&str]>| {
        let call = format!("require({})", serde_json::Value::from(specifier));
        match names {
            Some(names) if !names.contains(&"default") => call,
            Some(["default"]) => {
                import_default = true;
                format!("__importDefault({call})")
            }
            _ => {
                import_star = true;
                format!("__importStar({call})")
            }
        }
    };
    let mut replacements: HashMap<usize, String> = HashMap::new();
    let mut inlined = HashSet::new();
    for (index, statement) in program.body.iter().enumerate().skip(hoisted) {
        if let Statement::ExpressionStatement(expression) = statement
            && let Expression::CallExpression(call) = &expression.expression
            && call.callee.is_specific_id(SSR_EXPORT_ALL)
            && let Some(Expression::Identifier(source)) =
                call.arguments.first().and_then(Argument::as_expression)
        {
            export_star = true;
            let source = source.name.as_str();
            let module = match imports.get(source) {
                Some(&(specifier, _)) if reference_count(source) == 1 => {
                    inlined.insert(source);
                    format!("require({})", serde_json::Value::from(specifier))
                }
                _ => source.to_owned(),
            };
            replacements.insert(index, format!("__exportStar({module}, exports);\n"));
        }
    }
    for (index, statement) in program.body.iter().enumerate().skip(hoisted) {
        let Statement::VariableDeclaration(declaration) = statement else { continue };
        let [declarator] = declaration.declarations.as_slice() else { continue };
        let Some(name) = declarator.id.get_binding_identifier() else { continue };
        let Some(&(specifier, ref names)) = imports.get(name.name.as_str()) else { continue };
        let replacement = if inlined.contains(name.name.as_str()) {
            String::new()
        } else if reference_count(name.name.as_str()) == 0 {
            // A side-effect import, as `tsc` emits it: no binding, no helper.
            format!("require({});\n", serde_json::Value::from(specifier))
        } else {
            format!("const {} = {};\n", name.name, require(specifier, names.as_deref()))
        };
        replacements.insert(index, replacement);
    }

    let mut helpers = String::new();
    for (used, helper) in [
        (import_default, IMPORT_DEFAULT_HELPER),
        (import_star, IMPORT_STAR_HELPER),
        (export_star, EXPORT_STAR_HELPER),
    ] {
        if used {
            helpers.push_str(helper);
            helpers.push('\n');
        }
    }
    prelude.insert_str(helpers_start, &helpers);
    let (directives, prelude) = parse_generated(&ast, &prelude);
    let mut body =
        oxc::allocator::Vec::with_capacity_in(program.body.len() + prelude.len(), &allocator);
    body.extend(prelude);
    let original = program.body.take_in(&allocator);
    for (index, statement) in original.into_iter().enumerate() {
        if index < hoisted && !kept.contains(&index) {
            continue;
        }
        match replacements.remove(&index) {
            Some(replacement) => body.extend(parse_generated(&ast, &replacement).1),
            None if Some(index) == default_function => {
                body.push(default_function_declaration(
                    &ast,
                    statement,
                    default_name.as_deref().expect("named with the function"),
                ));
            }
            None => match statement {
                Statement::VariableDeclaration(declaration)
                    if declaration.declarations.iter().any(|declarator| {
                        declarator.id.get_binding_identifiers().iter().any(|ident| {
                            ident.symbol_id.get().is_some_and(|s| members.contains_key(&s))
                        })
                    }) =>
                {
                    body.extend(exported_declarations(&ast, declaration.unbox(), &members));
                }
                statement => body.push(statement),
            },
        }
        if let Some(assignments) = assigned_after.remove(&index) {
            body.extend(parse_generated(&ast, &assignments).1);
        }
    }
    program.body = body;
    if !program.directives.iter().any(|directive| directive.directive == "use strict") {
        program.directives.extend(directives);
    }
    if !members.is_empty() {
        ExportedBindings { ast: &ast, scoping: &scoping, members: &members }.visit_program(program);
    }
    if let Some(default_name) = &default_name {
        RenameDefault { name: allocator.alloc_str(default_name) }.visit_program(program);
    }
    Rewrite { ast: &ast }.visit_program(program);
}

const SSR_EXPORT_DEFAULT: &str = "__vite_ssr_export_default__";

/// The binding a getter result reads: a local, or the module object of an import.
fn getter_object<'s>(expression: &'s Expression<'_>) -> Option<&'s str> {
    match expression {
        Expression::Identifier(ident) => Some(ident.name.as_str()),
        Expression::StaticMemberExpression(member) => match &member.object {
            Expression::Identifier(object) => Some(object.name.as_str()),
            _ => None,
        },
        Expression::ComputedMemberExpression(member) => match &member.object {
            Expression::Identifier(object) => Some(object.name.as_str()),
            _ => None,
        },
        _ => None,
    }
}

fn binding_symbol(declarator: &oxc::ast::ast::VariableDeclarator<'_>) -> Option<SymbolId> {
    declarator.id.get_binding_identifier()?.symbol_id.get()
}

/// One generated expression, without mappings.
fn generated_expression<'a>(ast: &AstBuilder<'a>, source: &str) -> Expression<'a> {
    let (_, mut body) = parse_generated(ast, &format!("{source};"));
    match body.pop() {
        Some(Statement::ExpressionStatement(statement)) => statement.unbox().expression,
        _ => unreachable!("{source} is an expression"),
    }
}

/// `const __vite_ssr_export_default__ = function () {}` as `function default_1() {}`.
fn default_function_declaration<'a>(
    ast: &AstBuilder<'a>,
    statement: Statement<'a>,
    name: &str,
) -> Statement<'a> {
    let Statement::VariableDeclaration(declaration) = statement else { unreachable!() };
    let mut declarator = declaration.unbox().declarations.into_iter().next().expect("one");
    let Some(Expression::FunctionExpression(mut function)) = declarator.init.take() else {
        unreachable!("checked by the caller")
    };
    let (_, mut named) = parse_generated(ast, &format!("function {name}() {{}}"));
    let Some(Statement::FunctionDeclaration(mut named)) = named.pop() else { unreachable!() };
    function.r#type = FunctionType::FunctionDeclaration;
    function.id = named.id.take();
    Statement::FunctionDeclaration(function)
}

/// A top-level declaration with bindings that become `exports.name`, in order: each such
/// declarator is an assignment to its export (or nothing, without an initializer), and the
/// others keep a declaration of their own.
fn exported_declarations<'a>(
    ast: &AstBuilder<'a>,
    declaration: VariableDeclaration<'a>,
    members: &HashMap<SymbolId, String>,
) -> Vec<Statement<'a>> {
    let kind = declaration.kind.as_str();
    let mut statements = Vec::new();
    for mut declarator in declaration.declarations {
        if declarator.id.get_binding_identifier().is_none()
            && let Some(init) = declarator.init.take()
        {
            // Every binding of the pattern is a member: `[exports.a = 1] = v;`.
            let target = pattern_target(ast, declarator.id, members);
            let assignment = Expression::new_assignment_expression(
                declarator.span,
                AssignmentOperator::Assign,
                target,
                init,
                ast,
            );
            statements.push(Statement::new_expression_statement(declarator.span, assignment, ast));
            continue;
        }
        match binding_symbol(&declarator).and_then(|symbol| members.get(&symbol)) {
            Some(member) => {
                let Some(init) = declarator.init.take() else { continue };
                let (_, mut assignment) = parse_generated(ast, &format!("{member} = 0;"));
                let Some(Statement::ExpressionStatement(statement)) = assignment.last_mut() else {
                    unreachable!()
                };
                let Expression::AssignmentExpression(assignment_expression) =
                    &mut statement.expression
                else {
                    unreachable!()
                };
                assignment_expression.right = init;
                statements.extend(assignment);
            }
            None => {
                let (_, mut kept) = parse_generated(ast, &format!("{kind} binding;"));
                let Some(Statement::VariableDeclaration(kept_declaration)) = kept.last_mut() else {
                    unreachable!()
                };
                kept_declaration.declarations.clear();
                kept_declaration.declarations.push(declarator);
                statements.extend(kept);
            }
        }
    }
    statements
}

/// Whether `pattern` gives a binding a default that takes its name
/// (`[f = function () {}]`).
fn names_a_default(pattern: &BindingPattern<'_>) -> bool {
    match pattern {
        BindingPattern::BindingIdentifier(_) => false,
        BindingPattern::AssignmentPattern(assignment) => {
            (assignment.left.get_binding_identifier().is_some()
                && assignment.right.is_anonymous_function_definition())
                || names_a_default(&assignment.left)
        }
        BindingPattern::ArrayPattern(array) => {
            array
                .elements
                .iter()
                .filter_map(ArrayPatternElement::as_binding_pattern)
                .any(names_a_default)
                || array.rest.as_ref().is_some_and(|rest| names_a_default(&rest.argument))
        }
        BindingPattern::ObjectPattern(object) => {
            object.properties.iter().any(|property| names_a_default(&property.value))
                || object.rest.as_ref().is_some_and(|rest| names_a_default(&rest.argument))
        }
    }
}

/// `pattern` as an assignment target, its bindings replaced by the `exports` members
/// they became.
fn pattern_target<'a>(
    ast: &AstBuilder<'a>,
    pattern: BindingPattern<'a>,
    members: &HashMap<SymbolId, String>,
) -> AssignmentTarget<'a> {
    let maybe_default = |pattern: BindingPattern<'a>| match pattern {
        BindingPattern::AssignmentPattern(assignment) => {
            let assignment = assignment.unbox();
            AssignmentTargetMaybeDefault::new_assignment_target_with_default(
                assignment.span,
                pattern_target(ast, assignment.left, members),
                assignment.right,
                ast,
            )
        }
        pattern => AssignmentTargetMaybeDefault::from(pattern_target(ast, pattern, members)),
    };
    let rest = |rest: Option<oxc::allocator::Box<'a, BindingRestElement<'a>>>| {
        rest.map(|rest| {
            let rest = rest.unbox();
            AssignmentTargetRest::boxed(rest.span, pattern_target(ast, rest.argument, members), ast)
        })
    };
    match pattern {
        BindingPattern::BindingIdentifier(ident) => {
            let member = ident
                .symbol_id
                .get()
                .and_then(|symbol| members.get(&symbol))
                .expect("every binding of the pattern is a member");
            let (_, mut body) = parse_generated(ast, &format!("{member} = 0;"));
            match body.pop() {
                Some(Statement::ExpressionStatement(statement)) => {
                    match statement.unbox().expression {
                        Expression::AssignmentExpression(assignment) => assignment.unbox().left,
                        _ => unreachable!("an assignment"),
                    }
                }
                _ => unreachable!("an expression statement"),
            }
        }
        BindingPattern::ArrayPattern(array) => {
            let array = array.unbox();
            let mut elements = oxc::allocator::Vec::with_capacity_in(array.elements.len(), ast);
            elements.extend(array.elements.into_iter().map(|element| {
                match element {
                    ArrayPatternElement::Elision(elision) => {
                        ArrayAssignmentTargetElement::Elision(elision)
                    }
                    element => ArrayAssignmentTargetElement::from(maybe_default(
                        BindingPattern::try_from(element)
                            .expect("every non-elision element is a binding pattern"),
                    )),
                }
            }));
            AssignmentTarget::new_array_assignment_target(
                array.span,
                elements,
                rest(array.rest),
                ast,
            )
        }
        BindingPattern::ObjectPattern(object) => {
            let object = object.unbox();
            let mut properties =
                oxc::allocator::Vec::with_capacity_in(object.properties.len(), ast);
            properties.extend(object.properties.into_iter().map(|property| {
                AssignmentTargetProperty::new_assignment_target_property_property(
                    property.span,
                    property.key,
                    maybe_default(property.value),
                    ast,
                )
            }));
            AssignmentTarget::new_object_assignment_target(
                object.span,
                properties,
                rest(object.rest),
                ast,
            )
        }
        BindingPattern::AssignmentPattern(_) => unreachable!("only inside an array or object"),
    }
}

/// How many declarations each symbol has.
#[derive(Default)]
struct BindingCount(HashMap<SymbolId, usize>);

impl<'a> Visit<'a> for BindingCount {
    fn visit_binding_identifier(&mut self, ident: &oxc::ast::ast::BindingIdentifier<'a>) {
        if let Some(symbol) = ident.symbol_id.get() {
            *self.0.entry(symbol).or_default() += 1;
        }
    }
}

/// The bindings an assignment names a function or class by: `x = class {}`,
/// `x ||= () => {}`, `[x = function () {}] = a`, `({ x = class {} } = a)`.
struct AssignedFunctionNames<'s>(&'s Scoping, HashSet<SymbolId>);

impl AssignedFunctionNames<'_> {
    fn add(&mut self, ident: &IdentifierReference<'_>, value: &Expression<'_>) {
        if value.is_anonymous_function_definition()
            && let Some(symbol) = ident
                .reference_id
                .get()
                .and_then(|reference| self.0.get_reference(reference).symbol_id())
        {
            self.1.insert(symbol);
        }
    }
}

impl<'a> Visit<'a> for AssignedFunctionNames<'_> {
    fn visit_assignment_expression(&mut self, it: &oxc::ast::ast::AssignmentExpression<'a>) {
        if matches!(
            it.operator,
            AssignmentOperator::Assign
                | AssignmentOperator::LogicalAnd
                | AssignmentOperator::LogicalOr
                | AssignmentOperator::LogicalNullish
        ) && let Some(ident) = target_identifier(&it.left)
        {
            self.add(ident, &it.right);
        }
        walk::walk_assignment_expression(self, it);
    }

    fn visit_assignment_target_with_default(
        &mut self,
        it: &oxc::ast::ast::AssignmentTargetWithDefault<'a>,
    ) {
        if let Some(ident) = target_identifier(&it.binding) {
            self.add(ident, &it.init);
        }
        walk::walk_assignment_target_with_default(self, it);
    }

    fn visit_assignment_target_property_identifier(
        &mut self,
        it: &oxc::ast::ast::AssignmentTargetPropertyIdentifier<'a>,
    ) {
        if let Some(init) = &it.init {
            self.add(&it.binding, init);
        }
        walk::walk_assignment_target_property_identifier(self, it);
    }
}

/// The identifier an assignment target names, through TypeScript's `as`, `satisfies`,
/// `!` and `<T>` and parentheses: `(a as F) = …` assigns `a`.
fn target_identifier<'t, 'a>(
    target: &'t AssignmentTarget<'a>,
) -> Option<&'t IdentifierReference<'a>> {
    let expression = match target {
        AssignmentTarget::AssignmentTargetIdentifier(ident) => return Some(ident),
        AssignmentTarget::TSAsExpression(it) => &it.expression,
        AssignmentTarget::TSSatisfiesExpression(it) => &it.expression,
        AssignmentTarget::TSNonNullExpression(it) => &it.expression,
        AssignmentTarget::TSTypeAssertion(it) => &it.expression,
        _ => return None,
    };
    match expression.get_inner_expression() {
        Expression::Identifier(ident) => Some(ident),
        _ => None,
    }
}

/// Reads and writes of a binding that became `exports.name` go through `exports.name`.
struct ExportedBindings<'s, 'a> {
    ast: &'s AstBuilder<'a>,
    scoping: &'s Scoping,
    members: &'s HashMap<SymbolId, String>,
}

impl ExportedBindings<'_, '_> {
    fn member(&self, ident: &IdentifierReference<'_>) -> Option<&str> {
        let symbol = self.scoping.get_reference(ident.reference_id.get()?).symbol_id()?;
        self.members.get(&symbol).map(String::as_str)
    }
}

impl<'a> VisitMut<'a> for ExportedBindings<'_, 'a> {
    fn visit_expression(&mut self, expression: &mut Expression<'a>) {
        if let Expression::Identifier(ident) = expression
            && let Some(member) = self.member(ident)
        {
            *expression = generated_expression(self.ast, member);
            return;
        }
        walk_mut::walk_expression(self, expression);
    }

    fn visit_call_expression(&mut self, call: &mut CallExpression<'a>) {
        // `(0, exports.f)()`, as `tsc` calls it: no `this` from `exports`, `(f)()` neither.
        if let Expression::Identifier(ident) = call.callee.without_parentheses()
            && let Some(member) = self.member(ident)
        {
            call.callee = generated_expression(self.ast, &format!("(0, {member})"));
        }
        walk_mut::walk_call_expression(self, call);
    }

    fn visit_tagged_template_expression(&mut self, tagged: &mut TaggedTemplateExpression<'a>) {
        // A tag gets no `this` from `exports` either.
        if let Expression::Identifier(ident) = tagged.tag.without_parentheses()
            && let Some(member) = self.member(ident)
        {
            tagged.tag = generated_expression(self.ast, &format!("(0, {member})"));
        }
        walk_mut::walk_tagged_template_expression(self, tagged);
    }

    fn visit_simple_assignment_target(&mut self, target: &mut SimpleAssignmentTarget<'a>) {
        if let SimpleAssignmentTarget::AssignmentTargetIdentifier(ident) = target
            && let Some(member) = self.member(ident)
        {
            let Expression::AssignmentExpression(assignment) =
                generated_expression(self.ast, &format!("{member} = 0"))
            else {
                unreachable!()
            };
            *target = assignment.unbox().left.into_simple_assignment_target();
            return;
        }
        walk_mut::walk_simple_assignment_target(self, target);
    }

    fn visit_assignment_target_property(&mut self, property: &mut AssignmentTargetProperty<'a>) {
        // `({ a } = value)` as `({ a: exports.a } = value)`.
        if let AssignmentTargetProperty::AssignmentTargetPropertyIdentifier(shorthand) = property
            && let Some(member) = self.member(&shorthand.binding)
        {
            let key = shorthand.binding.name.as_str();
            let init = shorthand.init.take();
            let source = if init.is_some() {
                format!("({{ {key}: {member} = 0 }} = 0)")
            } else {
                format!("({{ {key}: {member} }} = 0)")
            };
            let Expression::ParenthesizedExpression(parenthesized) =
                generated_expression(self.ast, &source)
            else {
                unreachable!()
            };
            let Expression::AssignmentExpression(assignment) = parenthesized.unbox().expression
            else {
                unreachable!()
            };
            let AssignmentTarget::ObjectAssignmentTarget(object) = assignment.unbox().left else {
                unreachable!()
            };
            let mut replacement =
                object.unbox().properties.into_iter().next().expect("one property");
            if let (Some(init), AssignmentTargetProperty::AssignmentTargetPropertyProperty(renamed)) =
                (init, &mut replacement)
                && let AssignmentTargetMaybeDefault::AssignmentTargetWithDefault(with_default) =
                    &mut renamed.binding
            {
                with_default.init = init;
            }
            *property = replacement;
        }
        walk_mut::walk_assignment_target_property(self, property);
    }

    fn visit_object_property(&mut self, property: &mut ObjectProperty<'a>) {
        walk_mut::walk_object_property(self, property);
        // `{ a }` read as `{ a: exports.a }`.
        if property.shorthand && !matches!(property.value, Expression::Identifier(_)) {
            property.shorthand = false;
        }
    }
}

/// References to the default export's binding name its hoisted declaration instead.
struct RenameDefault<'a> {
    name: &'a str,
}

impl<'a> VisitMut<'a> for RenameDefault<'a> {
    fn visit_identifier_reference(&mut self, ident: &mut IdentifierReference<'a>) {
        if ident.name == SSR_EXPORT_DEFAULT {
            ident.name = self.name.into();
        }
    }
}

/// The runner transform drops the default binding of `import a, * as b from "x"`, so
/// the declaration is split first: `import a from "x"; import * as b from "x";`.
fn split_namespace_imports<'a>(allocator: &'a Allocator, program: &mut Program<'a>) {
    let mut index = 0;
    while index < program.body.len() {
        if let Statement::ImportDeclaration(declaration) = &mut program.body[index]
            && let Some(specifiers) = &mut declaration.specifiers
            && specifiers.len() > 1
            && matches!(
                specifiers.last(),
                Some(ImportDeclarationSpecifier::ImportNamespaceSpecifier(_))
            )
            && let Some(namespace) = specifiers.pop()
        {
            let mut split = declaration.clone_in(allocator);
            split.specifiers = Some(oxc::allocator::Vec::from_array_in([namespace], &allocator));
            program.body.insert(index + 1, Statement::ImportDeclaration(split));
            index += 1;
        }
        index += 1;
    }
}

/// Turns each `const x = await __vite_ssr_import__(...)` the runner transform hoists
/// into a plain call, so that the module body runs synchronously.
fn drop_import_awaits<'a>(allocator: &'a Allocator, program: &mut Program<'a>) {
    for statement in &mut program.body {
        let Statement::VariableDeclaration(declaration) = statement else { continue };
        for declarator in &mut declaration.declarations {
            let Some(Expression::AwaitExpression(init)) = &mut declarator.init else { continue };
            let imports = matches!(
                &init.argument,
                Expression::CallExpression(call) if call.callee.is_specific_id(SSR_IMPORT)
            );
            if imports {
                declarator.init = Some(init.argument.take_in(&allocator));
            }
        }
    }
}

/// Moves the generated code's lines so that each starts on the line of the source it
/// came from, as Babel's `retainLines` does. A stack frame then names the source line
/// even where no source map is applied: the runner evaluates the code itself, and
/// Node.js only maps stack traces for it under `--enable-source-maps`.
///
/// A line is pushed down with extra line breaks, and joined to the line before when the
/// output has run ahead of the source. A line break is only removed where JavaScript
/// does not see it: never inside a string, a template or a comment, nor at the end of a
/// line comment. The generated code always ends its statements with `;`, so automatic
/// semicolon insertion has no say. The source map moves with the code.
fn retain_lines(
    code: String,
    map: Option<SourceMap<'static>>,
    esm: bool,
) -> (String, Option<SourceMap<'static>>) {
    struct Protected(Vec<(u32, u32)>);

    impl<'a> Visit<'a> for Protected {
        fn visit_template_literal(&mut self, it: &TemplateLiteral<'a>) {
            self.0.push((it.span.start, it.span.end));
        }

        fn visit_string_literal(&mut self, it: &StringLiteral<'a>) {
            self.0.push((it.span.start, it.span.end));
        }
    }

    let Some(map) = map else { return (code, None) };
    let line_starts: Vec<usize> =
        iter::once(0).chain(memchr::memchr_iter(b'\n', code.as_bytes()).map(|at| at + 1)).collect();
    let line_count = line_starts.len();

    // The first source line each generated line maps to.
    let mut targets: Vec<Option<u32>> = vec![None; line_count];
    for token in map.get_tokens() {
        if token.get_source_id().is_none() {
            continue;
        }
        let target = &mut targets[token.get_dst_line() as usize];
        if target.is_none() {
            *target = Some(token.get_src_line());
        }
    }

    // Which line breaks can move. One inside a string or a template is part of its value
    // and stays exactly as it is; one inside a comment, or ending a line comment, has to
    // stay but may be joined by more.
    let (fixed, kept) = {
        let allocator = Allocator::default();
        let source_type = if esm { SourceType::mjs() } else { SourceType::cjs() };
        let ParserReturn { program, diagnostics, .. } =
            Parser::new(&allocator, &code, source_type).parse();
        if !diagnostics.is_empty() {
            return (code, Some(map));
        }
        let mut literals = Protected(Vec::new());
        literals.visit_program(&program);
        let comments = program
            .comments
            .iter()
            .map(|comment| {
                // A line comment's break ends it, so it counts as part of the comment.
                let end = if comment.is_line() { comment.span.end + 1 } else { comment.span.end };
                (comment.span.start, end)
            })
            .collect();
        (breaks_inside(&line_starts, literals.0), breaks_inside(&line_starts, comments))
    };

    let utf16_len = |text: &str| {
        if text.is_ascii() { text.len() as u32 } else { text.encode_utf16().count() as u32 }
    };
    let mut output = String::with_capacity(code.len());
    // Per generated line: the output line it lands on, and how far its columns move.
    let mut moves: Vec<(u32, i64)> = Vec::with_capacity(line_count);
    let mut out_line = 0;
    let mut out_column: i64 = 0;
    for line in 0..line_count {
        let end = line_starts.get(line + 1).map_or(code.len(), |next| next - 1);
        let raw = &code[line_starts[line]..end];
        let push_down = targets[line].filter(|&target| target > out_line);
        let text = if line > 0 && fixed[line - 1] {
            output.push('\n');
            out_line += 1;
            out_column = 0;
            raw
        } else if line > 0 && kept[line - 1] {
            let target = push_down.unwrap_or(out_line + 1).max(out_line + 1);
            output.extend(iter::repeat_n('\n', (target - out_line) as usize));
            out_line = target;
            out_column = 0;
            raw
        } else if let Some(target) = push_down {
            output.extend(iter::repeat_n('\n', (target - out_line) as usize));
            out_line = target;
            out_column = 0;
            raw
        } else if line > 0 {
            output.push(' ');
            out_column += 1;
            raw.trim_start()
        } else {
            raw
        };
        let trimmed = i64::from(utf16_len(&raw[..raw.len() - text.len()]));
        moves.push((out_line, out_column - trimmed));
        out_column += i64::from(utf16_len(text));
        output.push_str(text);
    }

    let mut parts = map.into_parts();
    parts.tokens = parts
        .tokens
        .iter()
        .map(|token| {
            let (line, shift) = moves[token.get_dst_line() as usize];
            let column = (i64::from(token.get_dst_col()) + shift).max(0) as u32;
            Token::new(
                line,
                column,
                token.get_src_line(),
                token.get_src_col(),
                token.get_source_id(),
                token.get_name_id(),
            )
        })
        .collect();
    parts.token_chunks = None;
    (output, Some(SourceMap::from_parts(parts)))
}

/// For each line break after the first line, whether it falls inside one of `ranges`.
fn breaks_inside(line_starts: &[usize], mut ranges: Vec<(u32, u32)>) -> Vec<bool> {
    ranges.sort_unstable();
    let mut ranges = ranges.into_iter().peekable();
    let mut furthest = 0;
    line_starts[1..]
        .iter()
        .map(|&start| {
            let at = (start - 1) as u32;
            while let Some(&(range_start, range_end)) = ranges.peek() {
                if range_start >= at {
                    break;
                }
                furthest = furthest.max(range_end);
                ranges.next();
            }
            at < furthest
        })
        .collect()
}

// The `#[napi(object)]` macros stay unconditional with `napi` off: they emit
// no registrations, only `FromNapiValue`/`ToNapiValue` impls an embedder's
// forwarders reuse — and a type-def file `napi build` then folds into the
// host's `index.d.ts` (see the `napi` feature docs in Cargo.toml).
#[napi(object)]
#[derive(Debug)]
pub struct ResolveContext {
    /// Export conditions of the relevant `package.json`
    pub conditions: Vec<String>,
    /// An object whose key-value pairs represent the assertions for the module to import.
    /// `mock.module()` of `node:test` sends `null` on Node.js 20, 22 and 24 before 24.11.1.
    pub import_attributes: Either<HashMap<String, String>, Null>,

    #[napi(js_name = "parentURL")]
    pub parent_url: Option<String>,
}

impl ResolveContext {
    /// The import attributes, or `None` for a request without any.
    fn attributes(&self) -> Option<&HashMap<String, String>> {
        match &self.import_attributes {
            Either::A(attributes) if !attributes.is_empty() => Some(attributes),
            _ => None,
        }
    }
}

#[napi(object)]
pub struct ResolveFnOutput {
    pub format: Option<Either<String, Null>>,
    pub short_circuit: Option<bool>,
    pub url: String,
    pub import_attributes: Option<Either<HashMap<String, String>, Null>>,
}

#[cfg_attr(not(target_family = "wasm"), napi(object, object_from_js = false, object_to_js = false))]
#[cfg_attr(target_family = "wasm", napi(object, object_to_js = false))]
pub struct OxcResolveOptions {
    pub get_current_directory: Option<FunctionRef<(), String>>,
}

#[cfg(not(target_family = "wasm"))]
impl FromNapiValue for OxcResolveOptions {
    unsafe fn from_napi_value(_: sys::napi_env, _value: sys::napi_value) -> Result<Self> {
        Ok(OxcResolveOptions { get_current_directory: None })
    }
}

/// The files a tsconfig `paths` alias or `baseUrl` maps a bare `require()` request to,
/// in the order to try them. Not checked on disk: `loader.mjs` resolves each one with
/// Node.js' CommonJS resolution, ahead of the request itself.
///
/// An import resolves through [`create_resolve`], which applies the importer's tsconfig
/// itself, but `require()` stays on Node.js' own CommonJS resolution, which knows
/// nothing of tsconfig. Without these, an ES module compiled to CommonJS loses the
/// aliases it resolved as an ES module (#905).
///
/// The config is the one [`create_resolve`] applies to `parent`
/// ([`TsconfigSource::for_importer`]), and as there, nothing maps a relative request or a
/// request from inside `node_modules`, and `"*"` or `"/*"` also maps an absolute path.
/// `cwd` is only read when this is the loader context's first resolution.
#[cfg_attr(feature = "napi", napi)]
pub fn tsconfig_path_candidates(
    env: Env,
    cwd: String,
    parent: String,
    specifier: String,
) -> Result<Vec<String>> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    Ok(path_alias_candidates(PathBuf::from(cwd), Path::new(&parent), &specifier)
        .into_iter()
        .map(|path| path.to_string_lossy().into_owned())
        .collect())
}

fn path_alias_candidates(cwd: PathBuf, parent: &Path, specifier: &str) -> Vec<PathBuf> {
    if !(is_bare_specifier(specifier) || Path::new(specifier).is_absolute())
        || parent.components().any(|component| component.as_os_str() == "node_modules")
    {
        return Vec::new();
    }
    let context = loader_context();
    let (resolver, tsconfig_source) =
        context.resolver_and_tsconfig.get_or_init(|| init_resolver(cwd));
    let Some(tsconfig) = tsconfig_source.for_importer(resolver, parent, specifier) else {
        return Vec::new();
    };
    // A config found by discovery is already the referenced project that claims the
    // file. An explicitly named one maps the aliases of the project it references that
    // holds the file, as `oxc_resolver` does for it.
    let project = match tsconfig_source {
        TsconfigSource::Manual(_) => tsconfig
            .references_resolved
            .iter()
            .find(|project| parent.starts_with(project.directory()))
            .unwrap_or(&tsconfig),
        TsconfigSource::Auto => &tsconfig,
    };
    let mut candidates = project.resolve_path_alias_or_base_url(specifier);
    // That adds `baseUrl` only when no alias matches. The resolver also tries it when
    // an alias's files are all missing.
    if let Some(base_url) = project.compiler_options.base_url.as_deref()
        && base_url.is_absolute()
    {
        let path = base_url.join(specifier);
        if !candidates.contains(&path) {
            candidates.push(path);
        }
    }
    candidates
}

#[cfg_attr(feature = "napi", napi)]
#[allow(clippy::type_complexity)]
pub fn create_resolve<'env>(
    env: &'env Env,
    options: OxcResolveOptions,
    specifier: String,
    context: ResolveContext,
    next_resolve: Function<
        'env,
        FnArgs<(String, Option<ResolveContext>)>,
        Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
    >,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    resolve_file(env, options, specifier, context, next_resolve, false)
}

/// `createResolve` for the hook that runs last: `nextResolve` is Node.js' own resolution. A file
/// that the resolver found is then the answer, and Node.js does not resolve it a second time.
/// The hooks of the first preload run last (`isFirstPreload`).
#[cfg_attr(feature = "napi", napi)]
#[allow(clippy::type_complexity)]
pub fn create_last_resolve<'env>(
    env: &'env Env,
    options: OxcResolveOptions,
    specifier: String,
    context: ResolveContext,
    next_resolve: Function<
        'env,
        FnArgs<(String, Option<ResolveContext>)>,
        Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
    >,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    resolve_file(env, options, specifier, context, next_resolve, true)
}

/// The path of the file that `createResolve` finds for an import of `specifier` in the file
/// `parent`, or `null` when it would leave the import to Node.js. `cwd` is only used by the first
/// resolution of a thread.
///
/// For `require()`, which needs no URL and no format, so there is less to pass between JavaScript
/// and Rust.
#[cfg_attr(feature = "napi", napi)]
pub fn resolve_for_require(
    env: Env,
    cwd: String,
    parent: String,
    specifier: String,
    conditions: Vec<String>,
) -> Result<Option<String>> {
    let found = path_for_require(&env, cwd, &parent, &specifier, &conditions)?;
    Ok(found.map(|path| path.to_string_lossy().into_owned()))
}

/// As [`resolve_for_require`], but `null` when the file is not there anymore. The resolver
/// remembers what it found, so a caller of that function has to look at the file again.
#[cfg_attr(feature = "napi", napi)]
pub fn find_for_require(
    env: Env,
    cwd: String,
    parent: String,
    specifier: String,
    conditions: Vec<String>,
) -> Result<Option<String>> {
    let found = path_for_require(&env, cwd, &parent, &specifier, &conditions)?;
    Ok(found.filter(|path| path.is_file()).map(|path| path.to_string_lossy().into_owned()))
}

fn path_for_require(
    env: &Env,
    cwd: String,
    parent: &str,
    specifier: &str,
    conditions: &[String],
) -> Result<Option<PathBuf>> {
    let _environment = LoaderEnvironmentGuard::from_env(env)?;
    if specifier.starts_with("node:")
        || specifier.starts_with("nodejs:")
        || specifier.starts_with("data:")
        || BUILTIN_MODULES.contains(specifier)
    {
        return Ok(None);
    }
    let context = loader_context();
    let (resolver, tsconfig_source) =
        context.resolver_and_tsconfig.get_or_init(|| init_resolver(PathBuf::from(cwd)));
    let found = find_file(
        resolver,
        tsconfig_source,
        FileRequest {
            specifier,
            file_specifier: specifier,
            is_file_url: is_file_url(specifier),
            parent: Some(Path::new(parent)),
            parent_is_directory: false,
            conditions,
            preserve: preserve_symlinks(env),
            cwd: None,
        },
    )?;
    Ok(found.resolution.ok().map(|resolution| resolution.path().to_path_buf()))
}

/// Whether an import names a file by its URL.
///
/// A `file:` URL is an absolute path in every form Node.js hands over,
/// UNC `file://server/…` included. Schemes are case-insensitive, so
/// `FILE://…` qualifies too; only the Windows UNC handling needs that
/// spelling, so other platforms keep the plain prefix check.
fn is_file_url(specifier: &str) -> bool {
    if cfg!(windows) {
        specifier.get(..7).is_some_and(|scheme| scheme.eq_ignore_ascii_case("file://"))
    } else {
        specifier.starts_with("file://")
    }
}

/// A request to find a file for, see [`find_file`].
struct FileRequest<'a> {
    specifier: &'a str,
    /// `specifier` as the URL parser of Node.js reads it.
    file_specifier: &'a str,
    /// Whether `file_specifier` is a `file:` URL.
    is_file_url: bool,
    /// The importing file, or a directory to resolve from.
    parent: Option<&'a Path>,
    parent_is_directory: bool,
    conditions: &'a [String],
    preserve: PreserveSymlinks,
    /// Used without a `parent`.
    cwd: Option<&'a Path>,
}

/// What [`find_file`] found.
struct FoundFile<'a> {
    resolution: std::result::Result<Resolution, ResolveError>,
    /// The `?query` and `#fragment` of the request, which belong to the URL of the file.
    suffix: &'a str,
    resolver: Arc<Resolver>,
}

/// The file that the resolver finds for a request of an ES module.
fn find_file<'a>(
    base_resolver: &Resolver,
    tsconfig_source: &TsconfigSource,
    request: FileRequest<'a>,
) -> Result<FoundFile<'a>> {
    let FileRequest {
        specifier,
        file_specifier,
        is_file_url,
        parent,
        parent_is_directory,
        conditions,
        preserve,
        cwd,
    } = request;
    // The importing file itself, when the parent is a file. Discovery
    // needs the file rather than its directory, because `TsconfigDiscovery::AutoStrict`
    // matches a config's `files` / `include` / `exclude` against the file path.
    // A directory parent has no file to discover from, as the entry point has not.
    let parent_file = parent.filter(|_| !parent_is_directory);

    // On POSIX, `//host/x.ts` is the URL `file://host/x.ts`, which Node.js rejects for any host
    // but `localhost`. The resolver would read the path `/host/x.ts`, so only an alias that
    // starts with `//` goes to it. `///x.ts` has no host, and on Windows it is a UNC path.
    let names_host = || {
        let separator = |byte: Option<&u8>| matches!(byte, Some(b'/' | b'\\'));
        let bytes = specifier.as_bytes();
        if cfg!(windows)
            || !specifier.starts_with('/')
            || !separator(bytes.get(1))
            || separator(bytes.get(2))
        {
            return false;
        }
        let tsconfig = match (tsconfig_source, parent_file) {
            (TsconfigSource::Manual(tsconfig), _) => tsconfig.clone(),
            (TsconfigSource::Auto, Some(parent_file)) => {
                tsconfig_source.for_importer(base_resolver, parent_file, specifier)
            }
            _ => None,
        };
        !tsconfig
            .as_ref()
            .and_then(|tsconfig| tsconfig.compiler_options.paths.as_ref())
            .is_some_and(|paths| paths.keys().any(|alias| alias.starts_with("//")))
    };

    let mut order = extension_order(parent, parent_file);
    // Node.js keeps a symlinked path under `--preserve-symlinks`, and the entry
    // point's under `--preserve-symlinks-main` (issue #845). Only the entry point
    // has no parent URL: a preload's parent is the working directory.
    let symlinks = !if parent.is_none() {
        preserve.preserve_symlinks_main
    } else {
        preserve.preserve_symlinks
    };
    let directory = match parent {
        Some(directory) if parent_is_directory => directory,
        Some(parent_file) => parent_file
            .parent()
            .ok_or_else(|| Error::new(Status::GenericFailure, "Parent URL is not a file URL"))?,
        None => cwd.expect("parentless resolution has a cwd"),
    };
    tracing::debug!(directory = ?directory);

    // What the resolver is asked for — the directory to resolve from and the
    // specifier — or `None` when it cannot be asked exactly and Node's own
    // resolution has to answer, and the `?query` / `#fragment` the resolved URL
    // carries. A file URL — and, in ESM, a relative or absolute-path specifier —
    // is a URL reference: its pathname is percent-encoded (`./dep%23x.ts` names
    // `dep#x.ts`) and a raw `?` or `#` starts its query or fragment (issues
    // #837, #856). The resolver reads specifiers as paths, so the pathname is
    // decoded here and its characters escaped, and the query and fragment are
    // kept back from it and put on the URL it resolves to, as Node.js does. An
    // encoded separator or a malformed escape is never decoded: Node rejects it.
    // `require()` never gets here: `loader.mjs` leaves it to Node.js' own
    // CommonJS resolution, which reads its specifier as a path.
    let is_path_reference = specifier.starts_with("./")
        || specifier.starts_with("../")
        // `//host/…` is an alias, or a UNC path on Windows: see `names_host`.
        || specifier.starts_with('/') && !matches!(specifier.as_bytes().get(1), Some(b'/' | b'\\'));
    let mut suffix = "";
    let request = if is_file_url {
        let pathname = url_path(file_specifier);
        if has_encoded_separator(pathname) || has_malformed_escape(pathname) {
            None
        } else {
            suffix = &file_specifier[pathname.len()..];
            // For any other URL, such as one with a host on POSIX, Node.js raises its own error.
            file_url_to_path(file_specifier)
                .filter(|path| path.is_absolute())
                .and_then(|path| resolver_request(Path::new("/"), &path.to_string_lossy()))
        }
    } else if is_path_reference
        // `memchr3` takes at most three bytes, and two passes still beat one
        // pass of a `char` set, which decodes every character.
        && (memchr::memchr3(b'%', b'\\', b'?', specifier.as_bytes()).is_some()
            || memchr::memchr(b'#', specifier.as_bytes()).is_some())
    {
        let pathname = url_path(specifier);
        if has_encoded_separator(pathname) || has_malformed_escape(pathname) {
            None
        } else {
            suffix = &specifier[pathname.len()..];
            if names_exact_file(pathname) {
                order = ExtensionOrder::Exact;
            }
            // A raw `\` is a `/` to the URL parser (`./dir\a.ts` names
            // `dir/a.ts`), while the resolver would read it as a POSIX
            // file-name character. Escapes that do not decode to UTF-8
            // (`%FF`) are malformed to Node too.
            let pathname_slashes = pathname.replace('\\', "/");
            decode_url_path(&pathname_slashes)
                .and_then(|decoded| resolver_request(directory, &decoded))
        }
    } else if names_host() {
        None
    } else {
        Some((Cow::Borrowed(directory), Cow::Borrowed(specifier)))
    };
    let shared = resolver_for_conditions(base_resolver, conditions, order, symlinks, false);
    let resolver = shared.as_ref();

    let resolve = |resolver: &Resolver| match (&request, is_file_url, tsconfig_source, parent_file)
    {
        // The fallback below hands the specifier to Node's own resolution,
        // which reads the URL exactly or raises Node's own error.
        (None, ..) => Err(ResolveError::NotFound(specifier.to_owned())),
        (Some((directory, resolver_specifier)), true, ..) => {
            resolver.resolve(directory, resolver_specifier)
        }
        // `Resolver::resolve` only ever consults a *manually* configured tsconfig,
        // so under `TsconfigDiscovery::AutoStrict` it would silently ignore `paths` and
        // `baseUrl`. The obvious alternative, `resolve_file`, rediscovers the
        // config itself, which would bypass `for_path` — losing both its
        // JavaScript probe and its "a broken ancestor config means no config"
        // error handling. `resolve_with_context` is the API that takes an
        // already-resolved config, so the importer's config is worked out once,
        // in one place, and handed straight to the resolver. The entry-point
        // case (no parent URL, only a working directory) has no file to discover
        // from and still goes through `resolve`.
        (Some((directory, resolver_specifier)), false, TsconfigSource::Auto, Some(parent_file)) => {
            let tsconfig = tsconfig_source.for_importer(resolver, parent_file, specifier);
            resolver.resolve_with_context(
                directory,
                resolver_specifier,
                tsconfig.as_deref(),
                &mut ResolverContext::default(),
            )
        }
        (Some((directory, resolver_specifier)), ..) => {
            resolver.resolve(directory, resolver_specifier)
        }
    };
    let mut resolution = resolve(resolver);
    // oxc's own answer, before any fallback below.
    let failed = resolution.is_err();
    let is_dependency_source =
        |resolved: &Resolution| in_node_modules(resolved.path()) && is_source(resolved.path());
    let package_resolver = || {
        resolver_for_conditions(base_resolver, conditions, ExtensionOrder::Package, symlinks, false)
    };
    // TypeScript first is for the project's own files. A package that ships its
    // `.ts` (or `.jsx`) sources beside the compiled `.js` is still run from what
    // it compiled, as it is when the package imports itself. When the source
    // or named order lands on an extension it tries ahead of the package order,
    // the request is resolved again with the package order. Any other result means
    // the files tried before it are absent, so the package order picks it too,
    // except for a `.jsx` specifier that lands on `.js`: the package order has
    // no `.jsx` alias, and the `.js` is kept, as tsc and tsx resolve it.
    if order != ExtensionOrder::Package
        && let Ok(resolved) = &resolution
        && is_dependency_source(resolved)
    {
        resolution = resolve(&package_resolver());
    }

    // The config whose `paths` and `baseUrl` apply to the request.
    let importer_tsconfig = || match (tsconfig_source, parent_file, is_file_url) {
        (TsconfigSource::Manual(tsconfig), ..) => tsconfig.clone(),
        (TsconfigSource::Auto, Some(parent_file), false) => {
            tsconfig_source.for_importer(resolver, parent_file, specifier)
        }
        _ => None,
    };

    // `paths` can map a request to the type declarations written for it
    // (`"pkg": ["./types/pkg.d.ts"]`). They hold no code, so the request is resolved as if they,
    // and every other file that cannot be loaded, were missing: to the alias's next targets,
    // then `baseUrl`, then the package. When none of them has code, as for an alias to shared
    // types, the declaration file is kept and loads as an empty module.
    if let Ok(mapped) = &resolution
        && is_declaration_file(mapped.path())
        && is_bare_specifier(specifier)
        && !is_declaration_file(Path::new(specifier))
        && let Some((directory, resolver_specifier)) = &request
        && let Some(tsconfig) = importer_tsconfig()
    {
        let resolve = |order: ExtensionOrder| {
            let resolver =
                resolver_for_conditions(base_resolver, conditions, order, symlinks, true);
            let tried = &mut ResolverContext::default();
            let found = resolver.resolve_with_context(
                directory,
                resolver_specifier,
                Some(&tsconfig),
                tried,
            );
            // Any of these files would run instead of what is found.
            for path in watch_candidates(&tried.missing_dependencies) {
                if can_load(path) {
                    report_watch_path(path);
                }
            }
            found
        };
        let mut found = resolve(order);
        if order != ExtensionOrder::Package && found.as_ref().is_ok_and(is_dependency_source) {
            found = resolve(ExtensionOrder::Package);
        }
        match found {
            Ok(found) if can_load(found.path()) => resolution = Ok(found),
            // A malformed `package.json`, which other aliases do not get past either.
            Err(error @ ResolveError::Json(_)) => resolution = Err(error),
            _ => {}
        }
    }

    // A file that does not exist yet can still be created, so a watch parent
    // learns every path the resolver tried (`x.ts` for `./x.js`, `dir/index.ts`,
    // a `paths` alias's targets). It runs ahead of the early returns below, so a
    // request with import attributes (`./data.json` with `type: "json"`) is
    // covered too. The paths are asked of the resolver again rather than
    // collected on every resolve, which keeps the hot path as it is: only a
    // failure while watching pays for the second run.
    if watching()
        && failed
        && !parent.is_some_and(in_node_modules)
        && let Some((directory, resolver_specifier)) = &request
    {
        // The config the failed resolve used.
        let tsconfig = importer_tsconfig();
        let mut resolve_context = ResolverContext::default();
        let _ = resolver.resolve_with_context(
            directory,
            resolver_specifier,
            tsconfig.as_deref(),
            &mut resolve_context,
        );
        for path in watch_candidates(&resolve_context.missing_dependencies) {
            report_watch_path(path);
        }
    }

    Ok(FoundFile { resolution, suffix, resolver: shared })
}

#[cfg_attr(not(target_family = "wasm"), allow(unused_variables))]
#[allow(clippy::type_complexity)]
fn resolve_file<'env>(
    env: &'env Env,
    options: OxcResolveOptions,
    specifier: String,
    context: ResolveContext,
    next_resolve: Function<
        'env,
        FnArgs<(String, Option<ResolveContext>)>,
        Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
    >,
    next_is_node: bool,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    let _environment = LoaderEnvironmentGuard::from_env(env)?;
    tracing::debug!(specifier = ?specifier, context = ?context);
    // The URL parser removes ASCII tab or newline characters before
    // parsing, so file-URL classification and conversion see the cleaned
    // spelling — `fi\tle://…` is a file URL like any other. Every other
    // specifier keeps its original spelling: Node hands `no\tde:fs` to the
    // hook unchanged, and rewriting `lo\tdash` would resolve the wrong
    // package.
    #[cfg(windows)]
    let cleaned;
    #[cfg(windows)]
    let file_specifier = if memchr::memchr3(b'\t', b'\n', b'\r', specifier.as_bytes()).is_some() {
        cleaned = specifier.replace(['\t', '\n', '\r'], "");
        cleaned.as_str()
    } else {
        specifier.as_str()
    };
    #[cfg(not(windows))]
    let file_specifier = specifier.as_str();
    if specifier.starts_with("node:") || specifier.starts_with("nodejs:") {
        tracing::debug!("short-circuiting builtin protocol resolve: {}", specifier);
        return add_short_circuit(specifier, Some("builtin"), context, next_resolve);
    }
    if BUILTIN_MODULES.contains(specifier.as_str()) {
        tracing::debug!("short-circuiting builtin resolve: {}", specifier);
        return add_short_circuit(specifier, Some("builtin"), context, next_resolve);
    }
    // A `data:` URL is no built-in module: `builtin` sent Node.js looking it up as one
    // (`ERR_UNKNOWN_BUILTIN_MODULE`). Node.js derives the format from the MIME type,
    // so its answer is kept as it is (issue #841).
    if specifier.starts_with("data:") {
        tracing::debug!("short-circuiting data URL resolve: {}", specifier);
        return add_short_circuit(specifier, None, context, next_resolve);
    }
    // Only the first resolution needs the cwd for config selection. A parentless
    // request also resolves from the current cwd, which can change between calls.
    // All other requests resolve from their parent URL.
    let state = loader_context();
    let initialized = state.resolver_and_tsconfig.get();
    let cwd = if initialized.is_none() || context.parent_url.is_none() {
        #[cfg(target_family = "wasm")]
        let path = if let Some(get_cwd) = options.get_current_directory {
            PathBuf::from(get_cwd.borrow_back(env)?.call(())?)
        } else {
            PathBuf::from("/")
        };
        #[cfg(not(target_family = "wasm"))]
        let path = env::current_dir()?;
        Some(path)
    } else {
        None
    };
    let (base_resolver, tsconfig_source) = initialized.unwrap_or_else(|| {
        state.resolver_and_tsconfig.get_or_init(|| {
            init_resolver(cwd.as_ref().expect("first resolution has a cwd").clone())
        })
    });

    let is_file_url = is_file_url(file_specifier);

    // The path of the parent URL, a file or a directory. Node.js resolves for any other parent,
    // such as the `data:` of a `module.register()` call without a parent URL.
    let parent = match context.parent_url.as_deref().map(file_url_to_path) {
        Some(None) => {
            let resolved = add_short_circuit(specifier, None, context, next_resolve)?;
            return fixup_typescript_dep_format(resolved);
        }
        parent => parent.flatten(),
    };
    // A parent URL that ends in `/` is the directory to resolve from, not a file:
    // Node.js resolves `--import` preloads from `pathToFileURL(cwd + "/")`, which
    // is `file:///` when the working directory is `/` (issue #862).
    let parent_is_directory = context.parent_url.as_deref().is_some_and(|parent| {
        let path = url_path(parent);
        path.ends_with('/') || path.ends_with('\\')
    });
    let preserve = preserve_symlinks(env);
    let FoundFile { resolution, suffix, resolver } = find_file(
        base_resolver,
        tsconfig_source,
        FileRequest {
            specifier: &specifier,
            file_specifier,
            is_file_url,
            parent: parent.as_deref(),
            parent_is_directory,
            conditions: &context.conditions,
            preserve,
            cwd: cwd.as_deref(),
        },
    )?;
    // The resolved file's URL, with the query and fragment of the request.
    let url_of = |resolution: &Resolution| {
        let mut url = oxc_resolved_path_to_url(resolution);
        url.push_str(suffix);
        url
    };

    // JSON modules, resolved with oxc-node's own resolver so that tsconfig `paths`, package
    // `exports` and conditions apply to them like they do to everything else. Deciding this
    // from the specifier before resolving, as this used to, meant an aliased or exported
    // JSON path was handed to Node.js unresolved.
    //
    // Node.js wants `json` when the caller wrote an import attribute. Without one it would
    // refuse to load the module at all, so report `module` and let `load` synthesise a
    // default export plus one named export per key.
    if let Ok(resolved) = &resolution
        && resolved.path().extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json"))
    {
        let format = json_format(&context);
        tracing::debug!("resolved JSON {} as format: {}", specifier, format);
        let url = url_of(resolved);
        return add_short_circuit(url, Some(format), context, next_resolve);
    }

    // Import attributes are Node.js' own business, so a request carrying any
    // keeps its resolution — except the format answer: `module-typescript`
    // and `commonjs-typescript` send a dependency this process transforms
    // back to Node.js' type-stripping translator, which refuses
    // `node_modules` outright before `load` can run (issue #821).
    if let Some(attributes) = context.attributes() {
        tracing::debug!(
            "short-circuiting import attributes resolve: {}, attributes: {:?}",
            specifier,
            attributes
        );
        return fixup_typescript_dep_format(next_resolve.call((specifier, Some(context)).into())?);
    };

    if let Ok(resolution) = resolution {
        tracing::debug!(resolution = ?resolution, "resolved");
        let p = resolution.path();
        let url = url_of(&resolution);
        // The entry point has checks of its own in Node.js, such as for `--input-type`.
        let settled = next_is_node && context.parent_url.is_some() && node_keeps_url(p, &url);
        // `node_modules` files keep the `null` format so Node.js delegates `load`
        // to its own implementation — the load hook cannot report "skip"
        // otherwise (see #189). The exception: files this process is asked to
        // transform anyway get our format, because Node.js' own answer for
        // them would never reach `load` — `.ts`/`.cts`/`.mts` die with
        // `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` and the rest with
        // `ERR_UNKNOWN_FILE_EXTENSION`. Formats Node.js runs as-is (`.js`,
        // `.wasm`, addons) stay deferred either way.
        let transformable_dependency =
            || deps_mode().resolves_format(p.extension().and_then(|ext| ext.to_str()));
        let is_dependency = in_node_modules(p);
        if !is_dependency || transformable_dependency() {
            let format = {
                let ext = p.extension().and_then(|ext| ext.to_str());

                let format = ext
                    .and_then(|ext| match ext {
                        "cjs" | "cts" | "node" => Some("commonjs"),
                        "mts" | "mjs" => Some("module"),
                        _ => {
                            // The format describes the *resolved* file, so it is
                            // that file's own tsconfig that decides, not the
                            // importer's.
                            if (ext == "ts" || ext == "tsx")
                                && let Some(default_module) = default_module_from_tsconfig(
                                    tsconfig_source.for_path(&resolver, p).as_deref(),
                                )
                            {
                                return Some(default_module);
                            }
                            match ext {
                                "js" | "ts" | "jsx" | "tsx" | "es" | "es6" => None,
                                // `.wasm` and other non-JavaScript formats have their
                                // own answer; keep the CommonJS default rather than
                                // reclassify them by package type.
                                _ => Some("commonjs"),
                            }
                        }
                    })
                    // Node's own ESM_FILE_FORMAT also answers with the package `type`
                    // for extensionless files, and the source extensions oxc registers
                    // are treated the same way.
                    .or_else(|| {
                        declared_format(&state, base_resolver, p, Some(&resolution), is_dependency)
                    })
                    .unwrap_or("commonjs");
                tracing::debug!(path = ?p, format = ?format);
                format
            };
            if settled {
                return Ok(Either::A(settled_output(url, Some(format))));
            }
            return add_short_circuit(url, Some(format), context, next_resolve);
        } else {
            if settled {
                // Not the entry point, which `--preserve-symlinks-main` is for.
                let resolver = resolver_for_conditions(
                    base_resolver,
                    &context.conditions,
                    ExtensionOrder::Package,
                    !preserve.preserve_symlinks,
                    false,
                );
                if let Some(format) = package_file_format(&state, &resolver, p) {
                    return Ok(Either::A(settled_output(url, format)));
                }
            }
            return add_short_circuit(url, None, context, next_resolve);
        }
    }

    tracing::debug!("default resolve: {}", specifier);

    if url_path(&specifier).ends_with(".json") {
        // oxc-node's resolver has nothing to add for this one; keep reporting the format so
        // Node.js can load it, exactly as before.
        let format = json_format(&context);
        return add_short_circuit(specifier, Some(format), context, next_resolve);
    }

    // oxc's resolver failed, so the answer — the format included — is whatever
    // Node.js' own resolution makes of it. A TypeScript dependency still has
    // to lose its `*-typescript` format (see the import-attributes branch).
    fixup_typescript_dep_format(add_short_circuit(specifier, None, context, next_resolve)?)
}

/// The format to report for a JSON module: `json` when the caller wrote an import
/// attribute, `module` otherwise so that [`load`] can synthesise its named exports.
fn json_format(context: &ResolveContext) -> &'static str {
    let has_type = context.attributes().is_some_and(|attributes| attributes.contains_key("type"));
    if has_type { "json" } else { "module" }
}

// Same rationale as `ResolveContext` above: kept compiled for marshalling
// reuse under `default-features = false`.
#[napi(object)]
#[derive(Debug)]
pub struct LoadContext {
    /// Export conditions of the relevant `package.json`
    pub conditions: Option<Vec<String>>,
    /// The format optionally supplied by the `resolve` hook chain. Node.js passes it as
    /// `undefined`, not `null`, when the chain reported none — a `.node` or `.wasm` file
    /// resolved without its flag, any extension Node.js does not know — and a required
    /// field would reject the whole context with "Missing field `format`" instead of
    /// letting Node.js raise its own `ERR_UNKNOWN_FILE_EXTENSION`.
    pub format: Option<Either<String, Null>>,
    /// An object whose key-value pairs represent the assertions for the module to import
    pub import_attributes: HashMap<String, String>,
}

#[napi(object)]
pub struct LoadFnOutput {
    pub format: String,
    pub source: Option<Either4<String, Uint8Array, Buffer, Null>>,
    #[napi(js_name = "responseURL")]
    pub response_url: Option<String>,
}

#[cfg_attr(feature = "napi", napi)]
#[allow(clippy::type_complexity)]
pub fn load<'env>(
    url: String,
    context: LoadContext,
    next_load: Function<
        'env,
        FnArgs<(String, Option<LoadContext>)>,
        Either<LoadFnOutput, PromiseRaw<'env, LoadFnOutput>>,
    >,
    helper_module_name: Option<String>,
) -> Result<Either<LoadFnOutput, PromiseRaw<'env, LoadFnOutput>>> {
    // A worker can have a `process.env` of its own, and the transform reads `OXC_IMPORT_GLOB`.
    // The environment comes from the callback: embedders call this without an `Env`.
    let env = Env::from_raw(next_load.value().env);
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    settle_maps_with_source(&env);
    tracing::debug!(url = ?url, context = ?context, "load");
    if url.starts_with("data:") || {
        match context.format {
            Some(Either::A(ref format)) => {
                format == "builtin" || format == "json" || format == "wasm"
            }
            _ => true,
        }
    } {
        tracing::debug!("short-circuiting load: {}", url);
        return next_load.call((url, Some(context)).into());
    }

    let loaded = next_load.call((url.clone(), Some(context)).into())?;
    // A hook of the program can resolve the first file that this loads.
    let tsconfig = tsconfig_for_url(&url)?;

    match loaded {
        Either::A(output) => Ok(Either::A(transform_output(
            url,
            output,
            tsconfig.as_ref().map(|tsconfig| &tsconfig.compiler_options),
            helper_module_name,
        )?)),
        // The config is owned, so move it into the callback and borrow from it
        // there; the callback outlives this function and must be `'static`.
        Either::B(promise) => promise
            .then(move |ctx| {
                let _environment = LoaderEnvironmentGuard::from_env(&ctx.env)?;
                transform_output(
                    url,
                    ctx.value,
                    tsconfig.as_ref().map(|tsconfig| &tsconfig.compiler_options),
                    helper_module_name,
                )
            })
            .map(Either::B),
    }
}

/// The code that `load` returns for the ES module in the file of `url`. No call goes back to
/// JavaScript, as this reads the file. `null` if it cannot: Node.js then has to report why.
#[cfg_attr(feature = "napi", napi)]
pub fn load_module(
    env: Env,
    url: String,
    helper_module_name: Option<String>,
) -> Result<Option<String>> {
    let _environment = LoaderEnvironmentGuard::from_env(&env)?;
    let Some(file) = file_url_to_path(&url).and_then(|path| fs::read(path).ok()) else {
        return Ok(None);
    };
    let source = Either::<String, &[u8]>::B(&file);
    settle_maps_with_source(&env);
    let tsconfig = tsconfig_for_url(&url)?;
    let src_path = Path::new(url_path(&url));
    if src_path.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("json")) {
        return json_module(&source.to_source()?).map(Some);
    }
    let Transformed { output, .. } = oxc_transform(
        src_path,
        None,
        &source,
        tsconfig.as_ref().map(|tsconfig| &tsconfig.compiler_options),
        Some(Module::Preserve),
        false,
        true,
        helper_module_name.as_deref(),
        None,
    )?;
    tracing::debug!("loaded {} format: module", url);
    Ok(Some(code_with_inline_map(output, "")))
}

/// The `tsconfig.json` that governs the file of a `load` hook.
fn tsconfig_for_url(url: &str) -> Result<Option<Arc<TsConfig>>> {
    let context = loader_context();
    let (resolver, tsconfig_source) = match context.resolver_and_tsconfig.get() {
        Some(initialized) => initialized,
        None => {
            let cwd = env::current_dir()?;
            context.resolver_and_tsconfig.get_or_init(|| init_resolver(cwd))
        }
    };
    // Auto discovery needs the plain absolute path: `find_tsconfig` bails out on anything that is
    // not absolute, so handing it the URL would silently yield no config for every file.
    let source_path = file_url_to_path(url);
    Ok(tsconfig_source.for_path(resolver, source_path.as_deref().unwrap_or_else(|| Path::new(url))))
}

/// Node.js does not read CommonJS modules for the `load` hook: its default load returns
/// no source and lets the CJS machinery fetch the file later. The format was decided from
/// the outside, though — a `.ts`/`.js` or extensionless file in a CommonJS package that
/// contains ESM syntax is an ES module to Node.js (it runs as one when `require()`d), and
/// reporting it as `commonjs` breaks both entry points (`ERR_REQUIRE_CYCLE_MODULE`) and
/// named imports (`cjs-module-lexer` finds no exports). Check what the source really is,
/// transforming it right away when it is an ES module; anything else falls through
/// untouched. The source is the file read from disk — or, when the caller already
/// holds source for the URL, that source, and the file is not read at all. The
/// synchronous default load hands over the file's own bytes, so the read is usually
/// spared on the file's own content; a previous hook's differing source decides the
/// flip instead of the file. The parse is shared with the transform, so a flipped
/// file is parsed once.
fn load_commonjs_esm(
    url: &str,
    output: &LoadFnOutput,
    source: Option<&str>,
    resolved_compiler_options: Option<&CompilerOptions>,
    helper_module_name: Option<String>,
) -> Result<Option<LoadFnOutput>> {
    if output.format != "commonjs" {
        return Ok(None);
    }
    // A `?query` or `#fragment` suffix belongs to the module URL, not to the file on disk.
    let Some(path) = file_url_to_path(url_path(url)) else { return Ok(None) };
    // The same skip as the transform below: dependencies are left alone unless asked for.
    if url.contains("/node_modules/")
        && !deps_mode().transforms(path.extension().and_then(|ext| ext.to_str()))
    {
        return Ok(None);
    }
    let Some(source_type) = source_type_from_path(&path) else { return Ok(None) };
    if is_cts(source_type) {
        return reject_cts_module_syntax(&path, source, resolved_compiler_options);
    }
    // Only the ambiguous extensions — and extensionless files, whose module kind Node.js
    // decides from syntax — may flip: `.cts`/`.cjs` are CommonJS by contract, and their
    // source type emits `require()` for helpers, which an ES module cannot run.
    if !source_type.is_unambiguous() {
        return Ok(None);
    }
    // `read_to_string` would validate UTF-8 with std's scalar check; the SIMD pass is the
    // one `file_url_to_path` uses, and borrowing the bytes skips the copy into a String.
    // When the caller already holds the source it is a `&str` — UTF-8 by construction —
    // and the file never gets read.
    let bytes;
    let source = match source {
        Some(source) => source,
        None => {
            let Ok(file) = std::fs::read(&path) else { return Ok(None) };
            bytes = file;
            let Ok(source) = simdutf8::basic::from_utf8(&bytes) else { return Ok(None) };
            source
        }
    };
    let source = strip_bom(source);
    let allocator = Allocator::default();
    // `only_module_parse` covers the shapes oxc cannot resolve on its own, such as a
    // top-level `for await`; `parsed_as_esm` covers the rest, including top-level await.
    let Parsed { mut program, diagnostics, module_record, only_module_parse } =
        parse_source(&allocator, source, source_type, true);
    if !(only_module_parse || parsed_as_esm(&program, &module_record)) {
        return Ok(None);
    }
    // From here on the file is handed back transformed, so surface parse errors exactly
    // as the source-bearing path would.
    if !diagnostics.is_empty() {
        return Err(diagnostics_error("parse", diagnostics.into_vec(), source, &path));
    }
    // Where `tsc` would compile it to CommonJS, it stays CommonJS, compiled here and
    // handed back with its source: `cjs-module-lexer` reads an ES module importer's named
    // exports from that source, where the file on disk has none to find.
    if !only_module_parse
        && lowers_to_commonjs(&path, resolved_compiler_options, &program, &module_record)
    {
        let transformed = transform_program(
            &allocator,
            &path,
            &mut program,
            source,
            resolved_compiler_options,
            Some(Module::CommonJS),
            false,
            true,
            helper_module_name.as_deref(),
            Some(&mut ModuleRunner::commonjs()),
            glob_importer(&module_record, &path, None),
        )?;
        tracing::debug!("loaded {} format: commonjs", url);
        let source = code_with_inline_map(transformed, COMPILED_BY_LOAD_HOOK);
        return Ok(Some(LoadFnOutput {
            format: "commonjs".to_owned(),
            source: Some(Either4::A(source)),
            response_url: Some(url.to_owned()),
        }));
    }
    // A module keeps its top-level awaits, hence the last `false`. `Module::Esm` emits
    // identically to `Preserve` for ES module input but reports the `import =` /
    // `export =` lowerings as transform errors instead of emitting bare `require()` /
    // `module.exports` that would crash at run time in an ES module.
    let transformed = transform_program(
        &allocator,
        &path,
        &mut program,
        source,
        resolved_compiler_options,
        Some(Module::Esm),
        false,
        true,
        helper_module_name.as_deref(),
        None,
        glob_importer(&module_record, &path, None),
    )?;
    tracing::debug!("loaded {} format: module", url);
    Ok(Some(LoadFnOutput {
        format: "module".to_owned(),
        source: Some(transformed_source(transformed)),
        response_url: Some(url.to_owned()),
    }))
}

/// A `.cts` file is CommonJS by contract and never flips, but one with ES module syntax
/// is rejected here with the same error the source-bearing and `require()` paths report
/// (see [`cts_module_syntax_error`]), instead of reaching Node.js' CommonJS machinery,
/// which fails on it differently per path. Anything else falls through untouched — a
/// file that does not parse included, so the CommonJS path reports its own error.
fn reject_cts_module_syntax(
    path: &Path,
    source: Option<&str>,
    resolved_compiler_options: Option<&CompilerOptions>,
) -> Result<Option<LoadFnOutput>> {
    let bytes;
    let source = match source {
        Some(source) => source,
        None => {
            let Ok(file) = std::fs::read(path) else { return Ok(None) };
            bytes = file;
            let Ok(source) = simdutf8::basic::from_utf8(&bytes) else { return Ok(None) };
            source
        }
    };
    let source = strip_bom(source);
    // Only the transform knows which `import`/`export` declarations are type-only, so a
    // file with any declaration runs through it — the same options the `require()` path
    // uses — and only its verdict is kept.
    let Ok(source_type) = SourceType::from_path(path) else { return Ok(None) };
    let allocator = Allocator::default();
    let ParserReturn { mut program, diagnostics, .. } =
        Parser::new(&allocator, source, source_type).parse();
    if !diagnostics.is_empty() {
        if cts_uses_import_meta(source, source_type) {
            return Err(cts_module_syntax_error(path));
        }
        return Ok(None);
    }
    if !has_module_declaration(&program) {
        return Ok(None);
    }
    // Any other error is the `require()` path's to report, with its own helper names.
    let _ = transform_program(
        &allocator,
        path,
        &mut program,
        source,
        resolved_compiler_options,
        Some(Module::CommonJS),
        true,
        false,
        None,
        None,
        // Only the verdict on the module syntax is kept.
        None,
    );
    if has_cts_module_declaration(&program) { Err(cts_module_syntax_error(path)) } else { Ok(None) }
}

/// A load result's source, returned as a JS string. A napi-rs `Uint8Array` built from
/// Rust data is an external ArrayBuffer: its finalizer runs on a V8 worker thread and
/// calls `uv_async_send()`, which aborts Node.js on Windows when that runs during
/// environment teardown (nodejs/node#67417).
fn transformed_source(output: Output) -> Either4<String, Uint8Array, Buffer, Null> {
    Either4::A(code_with_inline_map(output, ""))
}

/// The generated code with its source map appended as a data URL, if one was produced, and `end`.
fn code_with_inline_map(output: Output, end: &str) -> String {
    match output.map {
        Some(sm) => {
            let sm = loader_map(sm).to_data_url();
            const SOURCEMAP_PREFIX: &str = "\n//# sourceMappingURL=";
            let len = output.code.len() + SOURCEMAP_PREFIX.len() + sm.len() + end.len();
            let mut output_code = String::with_capacity(len);
            output_code.push_str(&output.code);
            output_code.push_str(SOURCEMAP_PREFIX);
            output_code.push_str(sm.as_str());
            output_code.push_str(end);
            output_code
        }
        None => output.code + end,
    }
}

/// Whether a `commonjs` result's source is the URL's file byte for byte — what the
/// synchronous default load hands over, as opposed to source another hook produced.
/// Anything without a matching `file:` target is not the file's contents.
fn source_matches_file(url: &str, source: &Either4<String, Uint8Array, Buffer, Null>) -> bool {
    let bytes: &[u8] = match source {
        Either4::A(s) => s.as_bytes(),
        Either4::B(arr) => arr,
        Either4::C(buf) => buf,
        Either4::D(_) => return false,
    };
    let Some(path) = file_url_to_path(url_path(url)) else { return false };
    std::fs::read(path).is_ok_and(|file| file == bytes)
}

/// The ES module for a JSON file: its value as the default export, and a named export for each
/// key of an object that is an identifier.
///
/// The text goes through `JSON.parse`, as in an object literal a `__proto__` key sets the
/// prototype. The variables are never named after a key: `json`, `eval` or `arguments` would be
/// a syntax error.
fn json_module(source: &str) -> Result<String> {
    let value: serde_json::Value = serde_json::from_str(source)?;
    let mut module = format!(
        "const json = JSON.parse({});\nexport default json;\n",
        serde_json::Value::from(source)
    );
    if let serde_json::Value::Object(object) = value {
        let names = object.keys().filter(|key| {
            !oxc::syntax::keyword::is_reserved_keyword(key)
                && oxc::syntax::identifier::is_identifier_name(key)
        });
        for (index, name) in names.enumerate() {
            module.push_str(&format!(
                "const ${index} = json.{name};\nexport {{ ${index} as {name} }};\n"
            ));
        }
    }
    Ok(module)
}

fn transform_output(
    url: String,
    output: LoadFnOutput,
    resolved_compiler_options: Option<&CompilerOptions>,
    helper_module_name: Option<String>,
) -> Result<LoadFnOutput> {
    match &output.source {
        Some(Either4::D(_)) | None => {
            if let Some(loaded) = load_commonjs_esm(
                &url,
                &output,
                None,
                resolved_compiler_options,
                helper_module_name,
            )? {
                return Ok(loaded);
            }
            tracing::debug!("No source code to transform {}", url);
            // The `null` Node.js handed over is handed back as-is: its `addon`
            // translator asserts `source === null`, and an `undefined` fails it.
            Ok(LoadFnOutput {
                format: output.format,
                source: Some(Either4::D(Null)),
                response_url: Some(url),
            })
        }
        Some(Either4::A(_) | Either4::B(_) | Either4::C(_)) => {
            // `url` is a URL, so a `?query` or `#fragment` has to be stripped before it can
            // be treated as a path, and the separators are always forward slashes.
            let src_path = Path::new(url_path(&url));
            let ext = src_path.extension().and_then(|ext| ext.to_str());
            let is_json = ext.is_some_and(|ext| ext.eq_ignore_ascii_case("json"));

            // The synchronous default load behind `module.registerHooks()` reads a
            // CommonJS module and hands its source over — the file itself, byte for byte.
            // Transforming it would be work the `pirates` hook then repeats when the
            // CommonJS machinery reads the file, so such a result defers exactly as a
            // source-less one does (issue #820). The ESM-syntax check runs on the source
            // in hand first, so a file that flips to an ES module is never read from
            // disk; only a file that stays CommonJS is read, once, to tell the file's
            // own source — which may defer — from another hook's source, which never
            // does. A differing source that stays CommonJS parses twice — once for the
            // syntax check and again in `oxc_transform` — the price of checking before
            // the byte compare. A differing source — or one whose URL has no file at
            // all, such as `data:` or a custom scheme — is another hook's code, and it
            // falls through to be transformed and kept: the CommonJS machinery would
            // either re-read disk content the hook did not produce or fail on a path
            // that does not exist. A differing source that is an ES module still
            // flips: `load_commonjs_esm` transforms it with `Module::Esm`, which the
            // normal path selects for a flip too (and emits identically to `Preserve`
            // for module input), so the result matches the source-less
            // `module.register()` path.
            if !is_json
                && output.format == "commonjs"
                && let Ok(source) = output.source.as_ref().unwrap().try_as_str()
            {
                // Another copy of the loader compiled it.
                if compiled_by_load_hook(source) {
                    return Ok(output);
                }
                // `.cts` compares before the syntax check: that check rejects module
                // syntax instead of flipping, so running it on another hook's source
                // would report the `.cts` verdict where the transform below reports
                // its own error, as it did before the check ran on source in hand.
                // Only the file's own bytes reach the rejection check.
                let cts = ext.is_some_and(|ext| ext == "cts");
                let mut source_is_file =
                    cts && source_matches_file(&url, output.source.as_ref().unwrap());
                if !cts || source_is_file {
                    if let Some(loaded) = load_commonjs_esm(
                        &url,
                        &output,
                        Some(source),
                        resolved_compiler_options,
                        helper_module_name.clone(),
                    )? {
                        return Ok(loaded);
                    }
                    if !cts {
                        source_is_file = source_matches_file(&url, output.source.as_ref().unwrap());
                    }
                }
                if source_is_file {
                    tracing::debug!(
                        "Source is the file itself, deferring to the CommonJS loader {}",
                        url
                    );
                    return Ok(LoadFnOutput {
                        format: output.format,
                        source: Some(Either4::D(Null)),
                        response_url: Some(url),
                    });
                }
            }

            // A CommonJS result whose source is not valid UTF-8 is not source code this
            // loader can transform: a `.node` addon resolves as `commonjs` and arrives as
            // a binary, and a legacy CommonJS file may be latin-1. Node.js' asynchronous
            // default load never handed those over — it returns no source for `commonjs`
            // and lets the CommonJS machinery read the file — but the synchronous
            // `defaultLoadSync` behind `module.registerHooks()` always reads it. Drop the
            // bytes and defer the same way instead of failing to decode them.
            // `commonjs-typescript` is not deferred: Node.js' type-stripping translator
            // needs the source, and handing it `null` is an invalid return shape.
            if !is_json
                && output.format == "commonjs"
                && output.source.as_ref().unwrap().try_as_str().is_err()
            {
                tracing::debug!("Not UTF-8, deferring to the CommonJS loader {}", url);
                return Ok(LoadFnOutput {
                    format: output.format,
                    source: Some(Either4::D(Null)),
                    response_url: Some(url),
                });
            }

            // Turning JSON into a module is not a code transform, so it happens for
            // dependencies too — the dependency mode decides whether their *source* is
            // transpiled, and skipping this would hand Node.js raw JSON to run as an ES
            // module.
            if !is_json && url.contains("/node_modules/") && !deps_mode().transforms(ext) {
                tracing::debug!("Skip transforming node_modules {}", url);
                return Ok(output);
            }

            if is_json {
                // An array or scalar stays an ES module too, although it has no named exports:
                // `commonjs` output is cached by filename, so `./data.json?v=1` and
                // `./data.json?v=2` would collapse into one shared module instead of staying one
                // module per URL.
                let source = json_module(&output.source.as_ref().unwrap().to_source()?)?;
                tracing::debug!("loaded {} format: module", url);
                return Ok(LoadFnOutput {
                    format: "module".to_owned(),
                    source: Some(Either4::A(source)),
                    response_url: Some(url),
                });
            }

            // `module-typescript` — Node.js' own format for a `.ts` file it strips types
            // from and runs as an ES module — is one too: a `commonjs` decision here
            // would parse it in script mode and enable the top-level-await rewrite for
            // code Node.js runs as a module.
            let is_es_module = matches!(output.format.as_str(), "module" | "module-typescript");
            let Transformed { output: transform_output, flipped_to_module, .. } = oxc_transform(
                src_path,
                None,
                output.source.as_ref().unwrap(),
                resolved_compiler_options,
                Some(Module::Preserve),
                !is_es_module,
                is_es_module,
                helper_module_name.as_deref(),
                None,
            )?;
            // A CommonJS-reported file that turned out to be an ES module is handed back
            // as one, so Node.js never tries to compile its `import`/`export` as CommonJS.
            // Node.js' own type-stripping formats need the same treatment: they only
            // reach here when the resolve hook deferred to Node.js' answer — an import
            // attribute, or a specifier oxc's resolver could not resolve — and the
            // transformed output is plain JavaScript, not the TypeScript those formats
            // announce. Reported back as-is, `module-typescript` re-runs Node.js'
            // stripping translator, which refuses `node_modules` outright with
            // `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`.
            let format = output.format;
            let format = if flipped_to_module || format == "module-typescript" {
                "module".to_owned()
            } else if format == "commonjs-typescript" {
                "commonjs".to_owned()
            } else {
                format
            };
            tracing::debug!("loaded {} format: {}", url, format);
            Ok(LoadFnOutput {
                format,
                source: Some(transformed_source(transform_output)),
                response_url: Some(url),
            })
        }
    }
}

trait TryAsStr {
    /// The source as UTF-8, or an error if it is not. For telling source code from
    /// bytes that are not source at all (a `.node` addon reported as `commonjs`).
    fn try_as_str(&self) -> Result<&str>;

    /// The source as text to transform, decoded the way Node.js decodes a module:
    /// UTF-8 with every invalid byte sequence replaced by U+FFFD (issue #843).
    fn to_source(&self) -> Result<Cow<'_, str>>;
}

/// The source without a leading byte order mark. A hashbang is only one at the
/// very start of the source, and the parser takes a BOM for whitespace, so a
/// `#!` after it fails to parse. Node.js drops the mark before compiling, in its
/// CommonJS loader (`stripBOM`) and its ES module loader (`TextDecoder`), and
/// so do oxc's own linter and formatter (issue #846).
fn strip_bom(source: &str) -> &str {
    source.strip_prefix('\u{FEFF}').unwrap_or(source)
}

/// Decode source bytes as Node.js does, borrowing them when they are valid UTF-8.
fn decode_source(bytes: &[u8]) -> Cow<'_, str> {
    match simdutf8::basic::from_utf8(bytes) {
        Ok(source) => Cow::Borrowed(source),
        Err(_) => String::from_utf8_lossy(bytes),
    }
}

impl TryAsStr for Either<String, &[u8]> {
    fn try_as_str(&self) -> Result<&str> {
        match self {
            Either::A(s) => Ok(s),
            Either::B(b) => simdutf8::compat::from_utf8(b).map_err(|err| {
                Error::new(
                    Status::GenericFailure,
                    format!("Failed to convert &[u8] to &str: {err}"),
                )
            }),
        }
    }

    fn to_source(&self) -> Result<Cow<'_, str>> {
        Ok(match self {
            Either::A(s) => Cow::Borrowed(s.as_str()),
            Either::B(b) => decode_source(b),
        })
    }
}

// Only `TransformTask::compute` feeds `Either3` to `oxc_transform`, so this is
// dead code — and would pull in `Uint8Array`/`Buffer` for nothing — without the
// napi-gated async surface.
#[cfg(feature = "napi")]
impl TryAsStr for Either3<String, Uint8Array, Buffer> {
    fn try_as_str(&self) -> Result<&str> {
        match self {
            Either3::A(s) => Ok(s),
            Either3::B(arr) => simdutf8::compat::from_utf8(arr).map_err(|_| {
                Error::new(Status::GenericFailure, "Failed to convert Uint8Array to Vec<u8>")
            }),
            Either3::C(buf) => simdutf8::compat::from_utf8(buf).map_err(|_| {
                Error::new(Status::GenericFailure, "Failed to convert Buffer to Vec<u8>")
            }),
        }
    }

    fn to_source(&self) -> Result<Cow<'_, str>> {
        Ok(match self {
            Either3::A(s) => Cow::Borrowed(s.as_str()),
            Either3::B(arr) => decode_source(arr),
            Either3::C(buf) => decode_source(buf),
        })
    }
}

impl TryAsStr for Either4<String, Uint8Array, Buffer, Null> {
    fn try_as_str(&self) -> Result<&str> {
        match self {
            Either4::A(s) => Ok(s),
            Either4::B(arr) => simdutf8::compat::from_utf8(arr).map_err(|_| {
                Error::new(Status::GenericFailure, "Failed to convert Uint8Array to Vec<u8>")
            }),
            Either4::C(buf) => simdutf8::compat::from_utf8(buf).map_err(|_| {
                Error::new(Status::GenericFailure, "Failed to convert Buffer to Vec<u8>")
            }),
            Either4::D(_) => {
                Err(Error::new(Status::InvalidArg, "Invalid value type in LoadFnOutput::source"))
            }
        }
    }

    fn to_source(&self) -> Result<Cow<'_, str>> {
        match self {
            Either4::A(s) => Ok(Cow::Borrowed(s.as_str())),
            Either4::B(arr) => Ok(decode_source(arr)),
            Either4::C(buf) => Ok(decode_source(buf)),
            Either4::D(_) => {
                Err(Error::new(Status::InvalidArg, "Invalid value type in LoadFnOutput::source"))
            }
        }
    }
}

/// A tsconfig load failure, naming the file. oxc_resolver's own message for a parse
/// error is its `Debug` output, struct syntax included.
fn describe_tsconfig_error(err: &ResolveError) -> String {
    match err {
        ResolveError::TsconfigLoadFailed { path, source } => match source.as_ref() {
            ResolveError::Json(json) if json.path == *path => {
                format!("failed to read the tsconfig {}: {}", shown(path), json.message)
            }
            source => format!(
                "failed to read the tsconfig {}: {}",
                shown(path),
                describe_tsconfig_error(source)
            ),
        },
        ResolveError::Json(json) => {
            format!("failed to read the tsconfig {}: {}", shown(&json.path), json.message)
        }
        // A missing `extends` or `references` target; the explicitly named file is
        // checked before the resolver ever loads it.
        ResolveError::TsconfigNotFound(path) => {
            format!(
                "the tsconfig {}, which a tsconfig extends or references, does not exist",
                shown(path)
            )
        }
        ResolveError::IOError(err) => err.to_string(),
        err => format!("failed to read a tsconfig: {err}"),
    }
}

/// `path` as a warning shows it. On Windows the resolver meets the same file
/// spelled with `/` and with `\\` (from a file URL and from the transform API),
/// and both must name it the same way, or one config is reported twice.
fn shown(path: &Path) -> String {
    let shown = path.display().to_string();
    if cfg!(windows) { shown.replace('/', "\\") } else { shown }
}

/// Whether `err` is a tsconfig that exists but could not be read, which
/// discovery skips to keep walking up rather than treating as "no config".
fn is_io_failure(err: &ResolveError) -> bool {
    matches!(err, ResolveError::TsconfigLoadFailed { source, .. }
        if matches!(source.as_ref(), ResolveError::IOError(_)))
}

/// Whether discovery would load `candidate`. The resolver takes a failed
/// metadata lookup, such as a symlink into a directory that may not be
/// searched, for "not a file" and walks on; that is a skipped config too, so
/// it is reported. Every ancestor of a file that was reached is searchable, so
/// only such an indirection can fail.
/// wasi-libc's `ENOTCAPABLE`.
const WASI_ENOTCAPABLE: i32 = 76;

fn is_tsconfig_file(candidate: &Path) -> bool {
    #[cfg(test)]
    tests::TSCONFIG_PROBES.with(|probes| probes.set(probes.get() + 1));
    // One lstat distinguishes a missing entry from a broken symlink. For a
    // regular Unix entry it also gives exactly the metadata stat would return.
    let entry = fs::symlink_metadata(candidate);
    match &entry {
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => return false,
        #[cfg(unix)]
        Ok(meta) if !meta.file_type().is_symlink() => return meta.is_file(),
        _ => {}
    }
    match fs::metadata(candidate) {
        Ok(metadata) => metadata.is_file(),
        // A symlink to nothing is a config entry that cannot be read, often
        // left behind by a removed worktree.
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => {
            if entry.is_ok_and(|m| m.file_type().is_symlink()) {
                warn_once(format!(
                    "the tsconfig {} is a symlink to a file that does not exist; skipping it",
                    shown(candidate)
                ));
            }
            false
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotADirectory => false,
        // What WASI reports for a path outside every preopened directory; the
        // browser build preopens none, so it means no filesystem, not a config.
        Err(err)
            if cfg!(target_family = "wasm") && err.raw_os_error() == Some(WASI_ENOTCAPABLE) =>
        {
            false
        }
        // Only an entry that is there was skipped: under a directory that may
        // not be searched, the lookup fails whether or not the file exists.
        Err(err) => {
            if entry.is_ok() {
                warn_unreadable(&ResolveError::TsconfigLoadFailed {
                    path: candidate.to_path_buf(),
                    source: Box::new(ResolveError::from(err)),
                });
            }
            false
        }
    }
}

fn warn_unreadable(err: &ResolveError) {
    warn_once(format!("{}; skipping it", describe_tsconfig_error(err)));
}

/// Print a warning to stderr, once per process for each distinct message.
fn warn_once(message: String) {
    use std::io::Write as _;

    static WARNED: Mutex<Vec<String>> = Mutex::new(Vec::new());
    let mut warned = WARNED.lock().unwrap_or_else(PoisonError::into_inner);
    if !warned.contains(&message) {
        // A closed stderr must not turn a diagnostic into a failure, as
        // `eprintln!` would by panicking.
        let _ = writeln!(std::io::stderr(), "oxc-node: warning: {message}");
        warned.push(message);
    }
}

/// Read an environment variable, treating an empty value as unset.
///
/// Continuous integration wrappers and `.env` files routinely export variables
/// with an empty value. Without this, an empty `TS_NODE_PROJECT` counts as set,
/// shadows a perfectly good `OXC_TSCONFIG_PATH`, and leaves the loader context with no
/// tsconfig at all.
fn non_empty_env(name: &str) -> Option<String> {
    loader_env(name).filter(|value| !value.is_empty())
}

/// The module format that `.ts` / `.tsx` files should default to, derived from
/// `compilerOptions.module`.
///
/// Node cannot tell from a `.ts` extension alone whether a file is ESM or
/// CommonJS. When the tsconfig that owns the file asks for an ES module output,
/// say so explicitly; otherwise fall back to the resolver's own `package.json`
/// `type` detection. The `node*` modes (`node16`, `node18`, `node20`,
/// `nodenext`) take that fallback too: under them `tsc` gives each file the
/// format its `package.json` `type` names, and CommonJS when there is none.
/// This only sets the format the resolve hook reports; the load hook still
/// switches a file with module syntax to ESM.
fn default_module_from_tsconfig(tsconfig: Option<&TsConfig>) -> Option<&'static str> {
    tsconfig?
        .compiler_options
        .module
        .as_deref()
        .is_some_and(is_es_module_setting)
        .then_some("module")
}

/// Whether a tsconfig `module` value asks for ES module output.
fn is_es_module_setting(module: &str) -> bool {
    ["es6", "es2015", "es2020", "es2022", "esnext"]
        .iter()
        .any(|setting| module.eq_ignore_ascii_case(setting))
}

/// An explicitly named tsconfig path, made absolute against `cwd`.
fn absolute_tsconfig_path(cwd: &Path, tsconfig: PathBuf) -> PathBuf {
    // `starts_with('/')` would misjudge `C:\\...` on Windows.
    if tsconfig.is_absolute() { tsconfig } else { cwd.join(tsconfig) }
}

/// Select once for this context, before either its main thread or an asynchronous
/// hook thread starts resolving files. Keep the source label for diagnostics.
fn select_tsconfig(cwd: PathBuf) -> Option<(PathBuf, &'static str)> {
    let context = loader_context();
    let mut tsconfig_override =
        context.tsconfig_override.lock().unwrap_or_else(PoisonError::into_inner);
    if let Some((_, selected)) = &tsconfig_override.consumed {
        return selected.clone();
    }
    tracing::debug!(api_tsconfig = ?tsconfig_override.path);
    let explicit_tsconfig = if let Some(path) = &tsconfig_override.path {
        Some((path.clone(), tsconfig_override.source))
    } else if tsconfig_override.use_process_env {
        let oxc_tsconfig = non_empty_env("OXC_TSCONFIG_PATH");
        let explicit_tsconfig = if let Some(path) = non_empty_env("TS_NODE_PROJECT") {
            // `oxnode watch --tsconfig` sets both, so an env file cannot
            // override it (issue #876); warnings name the one it means.
            let source = if oxc_tsconfig.as_deref() == Some(path.as_str()) {
                "OXC_TSCONFIG_PATH"
            } else {
                "TS_NODE_PROJECT"
            };
            Some((path, source))
        } else {
            oxc_tsconfig.map(|path| (path, "OXC_TSCONFIG_PATH"))
        };
        tracing::debug!(explicit_tsconfig = ?explicit_tsconfig);
        explicit_tsconfig.map(|(path, source)| (PathBuf::from(path), source))
    } else {
        None
    };
    let selected = explicit_tsconfig
        .map(|(tsconfig, source)| (absolute_tsconfig_path(&cwd, tsconfig), source));
    tsconfig_override.consumed = Some((cwd, selected.clone()));
    selected
}

fn init_resolver(cwd: PathBuf) -> (Resolver, TsconfigSource) {
    // Registration can freeze this choice before the first resolve. Parsing and
    // diagnostics still wait for the first thread that actually uses a resolver.
    let explicit_tsconfig_path = select_tsconfig(cwd);
    tracing::debug!(explicit_tsconfig_path = ?explicit_tsconfig_path);

    // The dependency mode is fixed by the same first transform or resolve, so
    // a later `setTransformDeps` call can never silently change behaviour. A
    // mode already frozen at `register()` stays frozen: env changes between
    // registration and now must not move the deadline back.
    let context = loader_context();
    let mut deps = context.transform_deps.lock().unwrap_or_else(PoisonError::into_inner);
    if deps.consumed.is_none() {
        deps.consumed = Some(deps.mode.unwrap_or_else(deps_mode_from_env));
    }

    // `Err` when the path cannot even be checked, such as a parent directory
    // that may not be searched: the file may exist, but it cannot be read.
    let explicit_exists = explicit_tsconfig_path.as_ref().map(|(path, _)| fs::exists(path));
    let tsconfig = match (&explicit_tsconfig_path, &explicit_exists) {
        // Pointing `Manual` at a file that does not exist would make *every*
        // `resolve()` call fail, so disable tsconfig handling instead. Falling
        // back to `Auto` is not an option: an explicit request for a missing
        // config must not quietly pick up a different one.
        (Some((path, _)), Some(Ok(true))) => Some(TsconfigDiscovery::Manual(TsconfigOptions {
            config_file: path.clone(),
            references: TsconfigReferences::Auto,
        })),
        // Silently running without a config left an unrelated `ERR_MODULE_NOT_FOUND`
        // for a `paths` alias as the first sign — typically a `TS_NODE_PROJECT` left
        // over from ts-node (issue #844).
        (Some((path, source)), Some(Err(err))) => {
            warn_once(format!(
                "failed to read the tsconfig {source} names, {}: {err}; running without a tsconfig",
                shown(path)
            ));
            None
        }
        (Some((path, source)), _) => {
            warn_once(format!(
                "the tsconfig {source} names, {}, does not exist; running without a tsconfig",
                shown(path)
            ));
            None
        }
        // Nothing was requested: let the resolver find, per file, the nearest
        // `tsconfig.json` that actually claims it. Strict, so a config that does
        // not claim the file is not applied to it even when no other one does;
        // 11.25's relaxed `Auto` hands back the nearest config for a file no
        // config claims, which would compile it with options it opted out of.
        (None, _) => Some(TsconfigDiscovery::AutoStrict),
    };

    let mut resolver = Resolver::new(ResolveOptions {
        tsconfig,
        extension_alias: vec![
            (".js".to_owned(), vec![".js".to_owned(), ".ts".to_owned(), ".tsx".to_owned()]),
            (".mjs".to_owned(), vec![".mjs".to_owned(), ".mts".to_owned()]),
            (".cjs".to_owned(), vec![".cjs".to_owned(), ".cts".to_owned()]),
        ],
        enforce_extension: EnforceExtension::Auto,
        extensions: vec![
            ".js".to_owned(),
            ".mjs".to_owned(),
            ".cjs".to_owned(),
            ".ts".to_owned(),
            ".tsx".to_owned(),
            ".mts".to_owned(),
            ".cts".to_owned(),
            ".json".to_owned(),
            ".wasm".to_owned(),
            ".node".to_owned(),
        ],
        module_type: true,
        ..Default::default()
    });

    let tsconfig_source = match explicit_tsconfig_path {
        Some((path, _)) => TsconfigSource::Manual(match resolver.resolve_tsconfig(&path) {
            Ok(tsconfig) => Some(tsconfig),
            Err(err) => {
                // A missing or uncheckable file was reported above, with what
                // named it.
                if matches!(explicit_exists, Some(Ok(true))) {
                    warn_once(format!(
                        "{}; running without a tsconfig",
                        describe_tsconfig_error(&err)
                    ));
                }
                // `Resolver::resolve` loads the manual config on every call, so
                // keeping it would fail every resolution rather than run without
                // it.
                resolver = resolver.clone_with_options(ResolveOptions {
                    tsconfig: None,
                    ..resolver.options().clone()
                });
                None
            }
        }),
        None => TsconfigSource::Auto,
    };

    (resolver, tsconfig_source)
}

/// `Failed to parse <path>` or `Failed to transform <path>`, with the report of [`join_errors`].
fn diagnostics_error(action: &str, errors: Vec<OxcDiagnostic>, source: &str, path: &Path) -> Error {
    let report = join_errors(errors, source, path);
    Error::new(Status::GenericFailure, format!("Failed to {action} {}:\n{report}", path.display()))
}

/// Render each diagnostic as a colorless report with its location — a
/// `path:line:column` header and the offending lines — the way esbuild, tsc
/// and Node.js' type stripping point at a syntax error. `Display` on the
/// diagnostic prints only the message, which in a large file leaves no way to
/// find the error (issue #839). Messages are not wrapped, so each stays on one
/// line that a search for it still finds.
///
/// The code frame prints every line it shows whole, so a frame that is too large
/// — a minified or generated file — is left out and the report names its
/// location instead of copying megabytes of source into the error.
fn join_errors(errors: Vec<OxcDiagnostic>, source: &str, path: &Path) -> String {
    // The load hook hands over a `file:` URL; the report names the file the way an
    // editor or terminal can open it.
    let name = path.to_str().and_then(file_url_to_path).unwrap_or_else(|| path.to_path_buf());
    let name = name.to_string_lossy();
    let handler = GraphicalReportHandler::new_themed(GraphicalTheme::none())
        .with_width(usize::MAX)
        .with_links(false);
    errors
        .into_iter()
        .map(|mut err| {
            let mut rendered = String::new();
            // Writing into a `String` cannot fail.
            if let Some(long) = err.labels.iter().find(|label| {
                let span = label.span();
                frame_too_large(source, span.start as usize, span.end as usize)
            }) {
                let (line, column) = line_column(source, long.offset() as usize);
                err.labels.clear();
                let _ = handler.render_report(&mut rendered, &err);
                rendered.truncate(rendered.trim_end().len());
                rendered.push_str(&format!(
                    "\n  at {name}:{line}:{column} (the line is too long to show)"
                ));
            } else {
                let report = err.with_source_code(NamedSource::new(&name, source.to_owned()));
                let _ = handler.render_report(&mut rendered, report.as_ref());
            }
            rendered.trim_end().to_owned()
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The longest source line a code frame shows.
const MAX_FRAME_LINE_BYTES: usize = 1000;

/// The most source, in bytes, a code frame shows.
const MAX_FRAME_BYTES: usize = 10_000;

/// The lines a code frame shows on each side of a label (oxc's default).
const FRAME_CONTEXT_LINES: usize = 1;

/// Whether the code frame for `start..end` — the whole lines the span touches
/// and [`FRAME_CONTEXT_LINES`] on each side — is too large to print.
fn frame_too_large(source: &str, start: usize, end: usize) -> bool {
    let bytes = source.as_bytes();
    let start = start.min(bytes.len());
    let end = end.clamp(start, bytes.len());
    let mut first = memchr::memrchr(b'\n', &bytes[..start]).map_or(0, |index| index + 1);
    let mut last = memchr::memchr(b'\n', &bytes[end..]).map_or(bytes.len(), |index| end + index);
    for _ in 0..FRAME_CONTEXT_LINES {
        if first > 0 {
            first = memchr::memrchr(b'\n', &bytes[..first - 1]).map_or(0, |index| index + 1);
        }
        if last < bytes.len() {
            last = memchr::memchr(b'\n', &bytes[last + 1..])
                .map_or(bytes.len(), |index| last + 1 + index);
        }
    }
    let frame = &bytes[first..last];
    let mut line_start = 0;
    frame.len() > MAX_FRAME_BYTES
        || memchr::memchr_iter(b'\n', frame).chain([frame.len()]).any(|line_end| {
            let long = line_end - line_start > MAX_FRAME_LINE_BYTES;
            line_start = line_end + 1;
            long
        })
}

/// The one-based line and column (in characters) of a byte offset, as the code
/// frame header counts them.
fn line_column(source: &str, offset: usize) -> (usize, usize) {
    let before = source.get(..offset.min(source.len())).unwrap_or(source);
    let line_start = memchr::memrchr(b'\n', before.as_bytes()).map_or(0, |index| index + 1);
    (
        memchr::memchr_iter(b'\n', before.as_bytes()).count() + 1,
        before[line_start..].chars().count() + 1,
    )
}

/// Whether Node.js would resolve the `file:` URL of a file that exists to the same URL. It
/// rejects an encoded separator, and rewrites a query or a fragment as the URL parser does. A file
/// that is neither JavaScript nor TypeScript is left to it as well: it has rules of its own for an
/// addon, WebAssembly and a file without an extension.
fn node_keeps_url(path: &Path, url: &str) -> bool {
    // A path that is not Unicode has no such URL.
    path.to_str().is_some()
        && matches!(
            path.extension().and_then(|extension| extension.to_str()),
            Some("js" | "mjs" | "cjs" | "jsx" | "ts" | "mts" | "cts" | "tsx" | "es" | "es6")
        )
        && memchr::memchr2(b'?', b'#', url.as_bytes()).is_none()
        && !has_encoded_separator(url)
}

/// The format that Node.js reports for a JavaScript file in `node_modules`. `Some(None)` is a
/// `.js` file whose `package.json` has no `type`: Node.js tells its format from the source, once
/// it loads the file. `None` leaves the answer to Node.js.
type PackageFormat = Option<Option<&'static str>>;

/// The [`PackageFormat`] of `path`. The resolution that found it describes the package of the
/// request, and a symbolic link there can lead to a file of another package. So this looks from
/// the file itself, once for each directory.
fn package_file_format(context: &LoaderContext, resolver: &Resolver, path: &Path) -> PackageFormat {
    match path.extension()?.to_str()? {
        "mjs" => return Some(Some("module")),
        "cjs" => return Some(Some("commonjs")),
        "js" => {}
        _ => return None,
    }
    let formats = &context.package_formats;
    if let Some(format) = formats.get(path) {
        return format;
    }
    let file = resolve_own(resolver, path)?;
    if file.path() != path {
        return None;
    }
    // Without a `package.json` in the package, the resolver goes on to the one above
    // `node_modules`, and Node.js does not.
    let format = file.package_json().map(|_| match file.module_type() {
        Some(ModuleType::Module) => Some("module"),
        Some(ModuleType::CommonJs) => Some("commonjs"),
        _ => None,
    });
    formats.insert(path, format);
    format
}

/// The answer of the resolve hook that needs no `nextResolve`.
fn settled_output(url: String, format: Option<&'static str>) -> ResolveFnOutput {
    ResolveFnOutput {
        format: format.map(|format| Either::A(format.to_owned())),
        short_circuit: Some(true),
        url,
        import_attributes: None,
    }
}

#[allow(clippy::type_complexity)]
fn add_short_circuit<'env>(
    specifier: String,
    format: Option<&'static str>,
    context: ResolveContext,
    next_resolve: Function<
        'env,
        FnArgs<(String, Option<ResolveContext>)>,
        Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
    >,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    let builtin_resolved = next_resolve.call((specifier, Some(context)).into())?;

    match builtin_resolved {
        Either::A(mut output) => {
            output.short_circuit = Some(true);
            if let Some(format) = format {
                output.format = Some(Either::A(format.to_owned()));
            }
            Ok(Either::A(output))
        }
        Either::B(promise) => promise
            .then(move |mut ctx| {
                ctx.value.short_circuit = Some(true);
                if let Some(format) = format {
                    ctx.value.format = Some(Either::A(format.to_owned()));
                }
                Ok(ctx.value)
            })
            .map(Either::B),
    }
}

/// Applies [`typescript_dep_format`] to a resolve result, synchronously or
/// once the promise settles.
fn fixup_typescript_dep_format<'env>(
    resolved: Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>,
) -> Result<Either<ResolveFnOutput, PromiseRaw<'env, ResolveFnOutput>>> {
    match resolved {
        Either::A(mut output) => {
            typescript_dep_format(&mut output);
            Ok(Either::A(output))
        }
        Either::B(promise) => promise
            .then(move |mut ctx| {
                typescript_dep_format(&mut ctx.value);
                Ok(ctx.value)
            })
            .map(Either::B),
    }
}

/// Rewrites Node.js' own `module-typescript` / `commonjs-typescript` answer
/// into the plain format the already-transformed output has — but only for a
/// `node_modules` file this process transforms. Left in place, those formats
/// send the file back to Node.js' type-stripping translator, which refuses
/// `node_modules` with `ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING` before
/// `load` gets a say.
fn typescript_dep_format(output: &mut ResolveFnOutput) {
    let Some(Either::A(format)) = &output.format else { return };
    let plain = match format.as_str() {
        "module-typescript" => "module",
        "commonjs-typescript" => "commonjs",
        _ => return,
    };
    let Some(path) = file_url_to_path(url_path(&output.url)) else { return };
    if !path.to_str().is_some_and(|p| p.contains(NODE_MODULES_PATH)) {
        return;
    }
    if !deps_mode().transforms(path.extension().and_then(|ext| ext.to_str())) {
        return;
    }
    output.format = Some(Either::A(plain.to_owned()));
}

/// The path part of a URL or specifier, i.e. everything before a `?query` or `#fragment`.
///
/// Extensions must be matched against this and not against the whole string: oxc-node
/// supports `import "./mod.ts?v=1"`, and `Path::extension()` on the full URL would report
/// `ts?v=1`.
fn url_path(url: &str) -> &str {
    let end = memchr::memchr2(b'?', b'#', url.as_bytes()).unwrap_or(url.len());
    &url[..end]
}

/// The `file:` URL for a resolution: the percent-encoded path, then the
/// query and fragment verbatim — they are module identity (`./mod.ts?v=1`),
/// not file-name characters, and encoding them would name another file.
/// Both already carry their leading `?` / `#`.
fn oxc_resolved_path_to_url(resolution: &Resolution) -> String {
    file_url_with_suffix(
        &resolution.path().to_string_lossy(),
        resolution.query(),
        resolution.fragment(),
    )
}

fn file_url_with_suffix(path: &str, query: Option<&str>, fragment: Option<&str>) -> String {
    let mut url = path_to_file_url(path);
    url.push_str(query.unwrap_or_default());
    url.push_str(fragment.unwrap_or_default());
    url
}

#[cfg(not(windows))]
fn path_to_file_url(path: &str) -> String {
    format!("{PATH_PREFIX}{}", encode_file_url_path(path))
}

#[cfg(windows)]
fn path_to_file_url(path: &str) -> String {
    windows_file_url::path_to_url(path)
}

#[cfg(test)]
mod tests {
    use std::{cell::Cell, path::PathBuf};

    use super::*;

    thread_local! {
        /// How often [`is_tsconfig_file`] looked for a file, on this test's thread.
        pub(super) static TSCONFIG_PROBES: Cell<usize> = const { Cell::new(0) };
    }

    // The compare form must keep `pathToFileURL`'s encode set exactly.
    #[test]
    fn file_url_encoded_is_the_path_to_file_url_set() {
        for byte in 0..=u8::MAX {
            let expected = matches!(byte,
                0x00..=0x20 | b'"' | b'#' | b'%' | b'<' | b'>' | b'?' | b'[' | b'\\' | b']'
                    | b'^' | b'`' | b'{' | b'|' | b'}' | b'~' | 0x7f..);
            assert_eq!(file_url_encoded(byte), expected, "{byte:#04x}");
        }
    }

    // Every length around the 16-byte chunks, with the one hit at every place.
    #[test]
    fn any_byte_is_iterator_any() {
        for len in 0..=40 {
            let clean = vec![b'a'; len];
            assert!(!any_byte(&clean, |b| b <= b' '), "len {len}");
            for at in 0..len {
                let mut bytes = clean.clone();
                bytes[at] = b' ';
                assert!(any_byte(&bytes, |b| b <= b' '), "len {len}, at {at}");
            }
        }
    }

    // Issue #845: the symlink flags are read as Node.js reads them.
    #[test]
    fn preserve_symlinks_follow_node() {
        let args = |args: &[&str]| args.iter().map(|arg| (*arg).to_string()).collect::<Vec<_>>();
        let parse = |env: Option<&str>, options: Option<&str>, argv: &[&str]| {
            let flags = PreserveSymlinks::parse(env, options, &args(argv));
            (flags.preserve_symlinks, flags.preserve_symlinks_main)
        };
        assert_eq!(parse(None, None, &[]), (false, false));
        assert_eq!(parse(None, None, &["--preserve-symlinks"]), (true, false));
        assert_eq!(parse(None, None, &["--preserve_symlinks_main"]), (false, true));
        // Node.js ignores a value after either form.
        assert_eq!(parse(None, None, &["--preserve-symlinks=false"]), (true, false));
        assert_eq!(parse(None, Some("--preserve-symlinks-main=0"), &[]), (false, true));
        assert_eq!(
            parse(None, None, &["--preserve-symlinks", "--no-preserve-symlinks=true"]),
            (false, false)
        );
        assert_eq!(parse(Some("1"), None, &[]), (true, false));
        assert_eq!(parse(Some("0"), None, &[]), (false, false));
        assert_eq!(parse(None, Some("--import x --preserve-symlinks"), &[]), (true, false));
        // The command line comes after `NODE_OPTIONS`, and the last mention wins.
        assert_eq!(
            parse(None, Some("--preserve-symlinks"), &["--no-preserve-symlinks"]),
            (false, false)
        );
        // A quoted value is one argument, not a flag.
        assert_eq!(parse(None, Some(r#"--title="a --preserve-symlinks""#), &[]), (false, false));
        assert_eq!(
            split_node_options(r#" --a  "b c" --d="e \" f" "#),
            ["--a", "b c", r#"--d=e " f"#]
        );
    }

    #[test]
    fn first_preload_follows_node() {
        let first = |options: Option<&str>, argv: &[&str]| {
            let names = ["file:///core/register.mjs", "@oxc-node/core/register"];
            let argv = argv.iter().map(|arg| (*arg).to_string()).collect::<Vec<_>>();
            first_preload_is(&names.map(str::to_owned), options, &argv)
        };
        assert!(first(None, &["--import", "file:///core/register.mjs"]));
        assert!(first(None, &["--enable-source-maps", "--import=@oxc-node/core/register"]));
        assert!(first(Some(r#"--import "@oxc-node/core/register""#), &["--import", "./hook.mjs"]));
        assert!(first(None, &["--import", "@oxc-node/core/register", "--import", "./hook.mjs"]));

        // Another module comes first. `NODE_OPTIONS` is read before the command line.
        assert!(!first(None, &["--import", "./hook.mjs", "--import", "@oxc-node/core/register"]));
        assert!(!first(Some("--import ./hook.mjs"), &["--import=@oxc-node/core/register"]));
        // Each `--require` runs before each `--import`.
        for require in [&["-r", "./hook.cjs"][..], &["--require=./hook.cjs"]] {
            assert!(!first(None, &[&["--import", "@oxc-node/core/register"], require].concat()));
        }
        assert!(first(None, &["--import", "./hook.mjs", "-r", "@oxc-node/core/register"]));
        for unknown in [
            "--loader=./hook.mjs",
            "--experimental-loader",
            "--experimental_loader",
            "--config-file=node.config.json",
            "--experimental-config-file",
            "--experimental-default-config-file",
            "--experimental-test-module-mocks",
        ] {
            assert!(!first(None, &["--import", "@oxc-node/core/register", unknown]), "{unknown}");
            assert!(!first(Some(unknown), &["--import", "@oxc-node/core/register"]), "{unknown}");
        }
        // A module of the program imports the loader, or `--import` has no value.
        assert!(!first(None, &[]));
        assert!(!first(None, &["--import"]));
    }

    // Issue #844: a tsconfig that cannot be used is named in a readable warning,
    // not in oxc_resolver's `Debug` output.
    #[test]
    fn tsconfig_errors_name_the_file() {
        let path = PathBuf::from("tsconfig.json");
        let json = ResolveError::Json(oxc_resolver::JSONError {
            path: path.clone(),
            message: "EOF while parsing an object".to_string(),
            line: 2,
            column: 0,
        });
        let load_failed = |source: ResolveError| ResolveError::TsconfigLoadFailed {
            path: path.clone(),
            source: Box::new(source),
        };
        assert_eq!(
            describe_tsconfig_error(&load_failed(json)),
            "failed to read the tsconfig tsconfig.json: EOF while parsing an object"
        );
        assert_eq!(
            describe_tsconfig_error(&load_failed(ResolveError::TsconfigNotFound(PathBuf::from(
                "base.json"
            )))),
            "failed to read the tsconfig tsconfig.json: the tsconfig base.json, \
             which a tsconfig extends or references, does not exist"
        );
        let unreadable = load_failed(ResolveError::from(std::io::Error::from(
            std::io::ErrorKind::PermissionDenied,
        )));
        assert!(is_io_failure(&unreadable));
        assert_eq!(
            describe_tsconfig_error(&unreadable),
            "failed to read the tsconfig tsconfig.json: permission denied"
        );
        assert_eq!(
            describe_tsconfig_error(&ResolveError::TsconfigNotFound(PathBuf::from("base.json"))),
            "the tsconfig base.json, which a tsconfig extends or references, does not exist"
        );
    }

    // Issue #846: a byte order mark is dropped before parsing, so a hashbang
    // after it is still one.
    #[test]
    fn a_bom_before_a_hashbang_parses() {
        let source = "\u{FEFF}#!/usr/bin/env node\nconsole.log(1);\n";
        let allocator = Allocator::default();
        let parse = |source| Parser::new(&allocator, source, SourceType::ts()).parse();
        assert!(!parse(source).diagnostics.is_empty(), "the parser itself rejects it");
        let parsed = parse(strip_bom(source));
        assert!(parsed.diagnostics.is_empty(), "{:?}", parsed.diagnostics);
        assert_eq!(parsed.program.hashbang.map(|h| h.value.as_str()), Some("/usr/bin/env node"));
        assert_eq!(strip_bom("\u{FEFF}\u{FEFF}x"), "\u{FEFF}x", "only one mark is dropped");
        assert_eq!(strip_bom("x\u{FEFF}"), "x\u{FEFF}");
    }

    // Issue #843: source is decoded as Node.js decodes it, invalid bytes replaced.
    #[test]
    fn source_decodes_invalid_utf8_lossily() {
        assert!(matches!(decode_source(b"const a = 1;"), Cow::Borrowed("const a = 1;")));
        assert_eq!(decode_source(b"\"caf\xe9\""), "\"caf\u{fffd}\"");
        assert_eq!(decode_source(b"x\xff\xfey"), "x\u{fffd}\u{fffd}y");
        // A truncated multi-byte sequence is one replacement, as in `TextDecoder`.
        assert_eq!(decode_source(b"a\xe2\x82"), "a\u{fffd}");
    }

    // Issue #842: top-level await is what `require()` of an ES module rejects.
    #[test]
    fn top_level_await_is_found_outside_functions_only() {
        let found = |source: &str| {
            let allocator = Allocator::default();
            let program = Parser::new(&allocator, source, SourceType::mjs().with_typescript(true))
                .parse()
                .program;
            has_top_level_await(&program)
        };
        assert!(found("await 1;"));
        assert!(found("if (x) { const y = await f(); }"));
        assert!(found("for await (const x of xs) {}"));
        assert!(found("await using r = f();"));
        assert!(!found("async function f() { await 1 }"));
        assert!(!found("const f = async () => { for await (const x of xs) {} };"));
        assert!(!found("class A { async m() { await 1 } }"));
        assert!(!found("export const v = 1;"));
    }

    // Issue #840: outside `node_modules`, TypeScript resolves before JavaScript
    // and `.js` reaches `.jsx`, as tsc resolves.
    #[test]
    fn source_order_tries_typescript_first() {
        let options = source_order(ResolveOptions::default());
        let alias = |ext: &str| {
            options.extension_alias.iter().find(|(from, _)| from == ext).map(|(_, to)| to.clone())
        };
        assert_eq!(alias(".js").unwrap(), [".ts", ".tsx", ".js", ".jsx"]);
        assert_eq!(alias(".jsx").unwrap(), [".tsx", ".ts", ".jsx", ".js"]);
        assert_eq!(alias(".mjs").unwrap(), [".mts", ".mjs"]);
        assert_eq!(alias(".cjs").unwrap(), [".cts", ".cjs"]);
        let position = |ext: &str| options.extensions.iter().position(|e| e == ext).unwrap();
        assert!(position(".ts") < position(".js"));
        assert!(position(".tsx") < position(".js"));
        assert!(position(".js") < position(".jsx"));
    }

    // Issue #878: the entry point and a JavaScript importer get the file they
    // name, and TypeScript only when it is missing.
    #[test]
    fn named_order_tries_the_named_file_first() {
        let options = named_order(ResolveOptions::default());
        let alias = |ext: &str| {
            options.extension_alias.iter().find(|(from, _)| from == ext).map(|(_, to)| to.clone())
        };
        assert_eq!(alias(".js").unwrap(), [".js", ".ts", ".tsx", ".jsx"]);
        assert_eq!(alias(".jsx").unwrap(), [".jsx", ".tsx", ".ts", ".js"]);
        assert_eq!(alias(".mjs").unwrap(), [".mjs", ".mts"]);
        assert_eq!(alias(".cjs").unwrap(), [".cjs", ".cts"]);
        assert_eq!(options.extensions, source_order(ResolveOptions::default()).extensions);
    }

    #[test]
    fn extension_order_follows_the_importer() {
        let root = Path::new("/p");
        let package = root.join("node_modules").join("pkg");
        assert_eq!(extension_order(None, None), ExtensionOrder::Named);
        assert_eq!(extension_order(Some(root), None), ExtensionOrder::Named);
        for name in ["a.js", "a.mjs", "a.cjs", "[eval1]", "noop.js"] {
            let file = root.join(name);
            assert_eq!(extension_order(Some(&file), Some(&file)), ExtensionOrder::Named, "{name}");
        }
        for name in ["a.ts", "a.mts", "a.cts", "a.tsx", "a.jsx"] {
            let file = root.join(name);
            assert_eq!(extension_order(Some(&file), Some(&file)), ExtensionOrder::Source, "{name}");
        }
        let file = package.join("a.ts");
        assert_eq!(extension_order(Some(&file), Some(&file)), ExtensionOrder::Package);
        assert_eq!(extension_order(Some(&package), None), ExtensionOrder::Package);
    }

    // Issue #839: a diagnostic names the file, line and column and shows the
    // offending line, rather than only its message.
    #[test]
    fn diagnostics_render_location_and_code_frame() {
        let source = "const ok = 1;\nconsole.log(ok);\nconst broken: number = ;\n";
        let at = u32::try_from(source.rfind(';').unwrap()).unwrap();
        let errors = vec![
            OxcDiagnostic::error("Unexpected token").with_label(oxc::span::Span::new(at, at + 1)),
        ];
        let rendered = join_errors(errors, source, Path::new("/x/main.ts"));
        assert!(rendered.contains("x Unexpected token"), "{rendered}");
        assert!(rendered.contains("[/x/main.ts:3:24]"), "{rendered}");
        assert!(rendered.contains("3 | const broken: number = ;"), "{rendered}");
        // A minified line is not copied into the error; its location is named.
        let long = format!("const a = [{}];\nconst b: number = ;\n", "1,".repeat(2000));
        let long_at = u32::try_from(long.rfind(';').unwrap()).unwrap();
        let errors = vec![
            OxcDiagnostic::error("Unexpected token")
                .with_label(oxc::span::Span::new(long_at, long_at + 1)),
        ];
        let rendered = join_errors(errors, &long, Path::new("/x/min.ts"));
        assert!(rendered.contains("x Unexpected token"), "{rendered}");
        assert!(
            rendered.contains("at /x/min.ts:2:19 (the line is too long to show)"),
            "{rendered}"
        );
        let errors =
            vec![OxcDiagnostic::error("Unexpected token").with_label(oxc::span::Span::new(12, 13))];
        let rendered = join_errors(errors, &long, Path::new("/x/min.ts"));
        assert!(rendered.contains("at /x/min.ts:1:13 (the line"), "{rendered}");
        assert!(rendered.len() < 200, "{rendered}");
        // A long message is not wrapped.
        let message = "Import assignment cannot be used when targeting ECMAScript modules.";
        let errors =
            vec![OxcDiagnostic::error(message).with_label(oxc::span::Span::new(at, at + 1))];
        assert!(join_errors(errors, source, Path::new("/x/main.ts")).contains(message));
        // A `file:` URL from the load hook is named by its decoded path.
        #[cfg(not(windows))]
        {
            let errors = vec![
                OxcDiagnostic::error("Unexpected token")
                    .with_label(oxc::span::Span::new(at, at + 1)),
            ];
            let rendered = join_errors(errors, source, Path::new("file:///x/a%20b/m%231.ts"));
            assert!(rendered.contains("[/x/a b/m#1.ts:3:24]"), "{rendered}");
        }
    }

    // The Windows `file:` URL matrix lives with the module in
    // windows_file_url.rs; what remains here is the platform behavior this
    // file owns.

    // Expected strings below are what Node's `pathToFileURL` writes for the
    // same path (issue #837).
    #[test]
    fn file_url_path_encoding_matches_path_to_file_url() {
        assert_eq!(encode_file_url_path("/x/main.ts"), "/x/main.ts");
        assert_eq!(encode_file_url_path("/x/main#hash.ts"), "/x/main%23hash.ts");
        assert_eq!(encode_file_url_path("/x/main%41.ts"), "/x/main%2541.ts");
        assert_eq!(encode_file_url_path("/x/main?q.ts"), "/x/main%3Fq.ts");
        assert_eq!(encode_file_url_path("/x/main space.ts"), "/x/main%20space.ts");
        assert_eq!(encode_file_url_path("/x/é~[]^|"), "/x/%C3%A9%7E%5B%5D%5E%7C");
        assert_eq!(encode_file_url_path("/x/\"\t\u{7f}`{}<>"), "/x/%22%09%7F%60%7B%7D%3C%3E");
        // Sub-delimiters, `:` and `@` stay literal, as Node keeps them.
        assert_eq!(encode_file_url_path("/x/a(1)!$&'*+,;=:@.ts"), "/x/a(1)!$&'*+,;=:@.ts");
    }

    #[test]
    fn resolved_suffix_is_appended_verbatim() {
        // The resolver's query and fragment carry their own `?` / `#`, and
        // must not be encoded or doubled.
        #[cfg(not(windows))]
        let path = "/x/a#b/mod.ts";
        #[cfg(windows)]
        let path = "C:\\x\\a#b\\mod.ts";
        let url = file_url_with_suffix(path, Some("?v=1"), Some("#x"));
        assert!(url.starts_with("file:///"), "{url}");
        assert!(url.ends_with("/x/a%23b/mod.ts?v=1#x"), "{url}");
        assert!(file_url_with_suffix(path, None, None).ends_with("/x/a%23b/mod.ts"));
    }

    #[test]
    fn encoded_separators_are_detected() {
        for pathname in ["./a%2Fb.ts", "./a%2fb.ts", "./a%5Cb.ts", "./a%5cb", "/x/%2F"] {
            assert!(has_encoded_separator(pathname), "{pathname}");
        }
        for pathname in ["./a%23b.ts", "./a%25 2F.ts", "./a%2", "./a%5", "./a/b.ts"] {
            assert!(!has_encoded_separator(pathname), "{pathname}");
        }
    }

    #[test]
    fn frame_too_large_measures_each_line() {
        let fits = "x".repeat(MAX_FRAME_LINE_BYTES);
        let long = "x".repeat(MAX_FRAME_LINE_BYTES + 1);
        // The span is on the middle line, so the frame holds all three; the
        // last one has no trailing newline.
        for (lines, expected) in [
            ([fits.as_str(), "a", fits.as_str()], false),
            ([long.as_str(), "a", "b"], true),
            (["a", long.as_str(), "b"], true),
            (["a", "b", long.as_str()], true),
        ] {
            let source = lines.join("\n");
            let start = lines[0].len() + 1;
            assert_eq!(
                frame_too_large(&source, start, start),
                expected,
                "{:?}",
                lines.map(str::len)
            );
            assert_eq!(frame_too_large(&format!("{source}\n"), start, start), expected);
        }
    }

    #[test]
    fn malformed_escapes_are_detected() {
        for pathname in ["./a%zz.ts", "./a%.ts", "./a%4", "./a%", "./a%41%g1.ts"] {
            assert!(has_malformed_escape(pathname), "{pathname}");
        }
        for pathname in ["./a%41.ts", "./a%2541.ts", "./a%FF.ts", "./a.ts", "./%C3%A9"] {
            assert!(!has_malformed_escape(pathname), "{pathname}");
        }
    }

    #[cfg(not(windows))]
    #[test]
    fn resolver_request_keeps_hash_and_question_mark_file_name_characters() {
        let base = Path::new("/base");
        let request = |path: &str| {
            resolver_request(base, path)
                .map(|(directory, specifier)| (directory.into_owned(), specifier.into_owned()))
        };
        // Plain and ASCII paths go through the specifier, `#` escaped.
        assert_eq!(request("./a.ts"), Some((base.into(), "./a.ts".into())));
        assert_eq!(request("/x/a#b.ts"), Some((base.into(), "/x/a\u{0}#b.ts".into())));
        assert_eq!(request("./é.ts"), Some((base.into(), "./é.ts".into())));
        // A `?` or a `#` beside non-ASCII text is kept in the directory.
        assert_eq!(request("/x/d?x/m.tsx"), Some((PathBuf::from("/x/d?x"), "./m.tsx".into())));
        assert_eq!(
            request("./p#õ/../q#õ/a#b.ts"),
            Some((PathBuf::from("/base/q#õ"), "./a\u{0}#b.ts".into()))
        );
        // Unless the file name itself holds one.
        assert_eq!(request("/x/w?.tsx"), None);
        assert_eq!(request("/x/é#x.ts"), None);
    }

    /// The watch recorder is process-wide, so its tests take turns, and each
    /// leaves it off and empty, as a fresh process has it.
    fn watch_lock() -> impl Drop {
        static LOCK: Mutex<()> = Mutex::new(());
        struct Reset(#[allow(dead_code)] std::sync::MutexGuard<'static, ()>);
        impl Drop for Reset {
            fn drop(&mut self) {
                WATCH_ENABLED.store(false, Ordering::Relaxed);
                *WATCH_QUEUE.lock().unwrap_or_else(PoisonError::into_inner) = Default::default();
                WATCH_GLOBS.lock().unwrap_or_else(PoisonError::into_inner).clear();
            }
        }
        let guard = Reset(LOCK.lock().unwrap_or_else(PoisonError::into_inner));
        WATCH_ENABLED.store(false, Ordering::Relaxed);
        guard
    }

    /// A fresh project directory holding `files`.
    fn watch_fixture(name: &str, files: &[(&str, &str)]) -> PathBuf {
        let root = env::temp_dir().join(format!("oxc-node-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for (file, contents) in files {
            let path = root.join(file);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, contents).unwrap();
        }
        // The resolver reports real paths (macOS keeps temp under a symlink);
        // Windows' canonical form is a verbatim `\\?\` path, so it stays as is.
        #[cfg(not(windows))]
        let root = fs::canonicalize(root).unwrap();
        root
    }

    fn sorted(mut urls: Vec<String>) -> Vec<String> {
        urls.sort();
        urls
    }

    fn url_of(path: &Path) -> String {
        path_to_file_url(&path.to_string_lossy())
    }

    #[test]
    fn watch_report_is_off_by_default() {
        let _lock = watch_lock();
        assert!(!watching());
        let file = env::temp_dir().join("tsconfig.json");
        report_watch_path(&file);
        assert!(take_watch_dependencies().is_empty());
        // Nothing recorded while it was off turns up once it is on.
        enable_watch_report();
        assert!(take_watch_dependencies().is_empty());
        report_watch_path(&file);
        assert_eq!(take_watch_dependencies(), [url_of(&file)]);
    }

    // `import.meta.glob` calls are recorded as the files are: only while recording is on,
    // and each list taken once.
    #[test]
    fn watch_globs_are_recorded_only_while_on() {
        let _lock = watch_lock();
        let root = watch_fixture("watch-globs", &[("routes/a.ts", ""), ("main.ts", "")]);
        let main = root.join("main.ts").to_string_lossy().into_owned();
        // From this test's own folder: other tests may expand globs at the same time.
        let mine = || {
            take_watch_globs()
                .into_iter()
                .filter(|glob| glob.include[0].contains("oxc-node-watch-globs-"))
                .collect::<Vec<_>>()
        };
        set_import_glob(true);
        let transform = || {
            let source = "import.meta.glob('./routes/*.ts');\n";
            match OxcTransformer::new(None, None).transform(main.clone(), Either::A(source.into()))
            {
                Ok(output) => output.code,
                Err(error) => panic!("{}", mem::ManuallyDrop::new(error).reason),
            }
        };
        assert!(transform().contains("./routes/a.ts"));
        assert!(mine().is_empty());
        enable_watch_report();
        assert!(mine().is_empty());
        transform();
        let globs = mine();
        assert_eq!(globs.len(), 1, "{globs:?}");
        assert_eq!(globs[0].files.as_ref().unwrap().len(), 1);
        assert!(mine().is_empty());
        set_import_glob(false);
        fs::remove_dir_all(&root).unwrap();
    }

    // Pins what `WatchFs` relies on: oxc_resolver reads tsconfig files, and only
    // those, with `read_to_string`, each once. Recheck on resolver upgrades.
    #[test]
    fn watch_report_records_each_tsconfig_once_and_never_package_json() {
        let _lock = watch_lock();
        let root = watch_fixture(
            "watch-tsconfig",
            &[
                ("package.json", r#"{ "type": "module" }"#),
                (
                    "tsconfig.json",
                    r#"{ "extends": "./cfg/base.json", "include": ["src"], "references": [{ "path": "./sub" }] }"#,
                ),
                ("cfg/base.json", r#"{ "extends": "./deeper.json" }"#),
                ("cfg/deeper.json", r#"{ "extends": "pkg/tsconfig.json" }"#),
                ("node_modules/pkg/package.json", r#"{ "name": "pkg" }"#),
                ("node_modules/pkg/tsconfig.json", r#"{ "compilerOptions": { "strict": true } }"#),
                ("sub/tsconfig.json", r#"{ "include": ["."] }"#),
                ("src/main.ts", ""),
                ("sub/a.ts", ""),
            ],
        );
        let resolver = Resolver::new(ResolveOptions {
            tsconfig: Some(TsconfigDiscovery::Auto),
            ..Default::default()
        });
        enable_watch_report();
        for _ in 0..2 {
            assert!(resolver.find_tsconfig(root.join("src/main.ts")).unwrap().is_some());
            assert!(resolver.find_tsconfig(root.join("sub/a.ts")).unwrap().is_some());
            // These read `package.json` files, through `read`.
            resolver.resolve(root.join("src"), "./main.ts").unwrap();
            resolver.resolve(&root, "pkg/package.json").unwrap();
        }
        let expected = sorted(
            [
                "cfg/base.json",
                "cfg/deeper.json",
                "node_modules/pkg/tsconfig.json",
                "sub/tsconfig.json",
                "tsconfig.json",
            ]
            .map(|file| url_of(&root.join(file)))
            .to_vec(),
        );
        assert_eq!(sorted(take_watch_dependencies()), expected);
        assert!(take_watch_dependencies().is_empty());
        // Another resolver reads the same files again; they are still reported once.
        let manual = Resolver::new(ResolveOptions {
            tsconfig: Some(TsconfigDiscovery::Manual(TsconfigOptions {
                config_file: root.join("tsconfig.json"),
                references: TsconfigReferences::Auto,
            })),
            ..Default::default()
        });
        manual.resolve_tsconfig(root.join("tsconfig.json")).unwrap();
        assert!(take_watch_dependencies().is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn watch_report_records_a_missing_extends_target() {
        let _lock = watch_lock();
        let root = watch_fixture(
            "watch-missing-extends",
            &[
                ("tsconfig.json", r#"{ "extends": "./cfg/base.json", "include": ["src"] }"#),
                ("src/main.ts", ""),
            ],
        );
        let resolver = Resolver::new(ResolveOptions {
            tsconfig: Some(TsconfigDiscovery::Auto),
            ..Default::default()
        });
        enable_watch_report();
        // The resolver loads the config and reports the missing target as a diagnostic;
        // oxc-node still treats the config as none, and the read it attempted is reported.
        let found = resolver.find_tsconfig(root.join("src/main.ts")).unwrap().unwrap();
        assert!(
            found
                .diagnostics()
                .iter()
                .any(|diagnostic| matches!(diagnostic.error, ResolveError::TsconfigNotFound(_)))
        );
        assert!(TsconfigSource::discover(&resolver, &root.join("src/main.ts")).is_none());
        let reported = take_watch_dependencies();
        for file in ["tsconfig.json", "cfg/base.json"] {
            assert!(reported.contains(&url_of(&root.join(file))), "{file}: {reported:?}");
        }
        let _ = fs::remove_dir_all(&root);
    }

    // Issue #1014: each walk up looks once for the config of a folder, however many files
    // the folder has.
    #[test]
    fn tsconfig_walks_probe_each_folder_once() {
        // The resolver reports the configs it reads to the process-wide watch recorder.
        let _lock = watch_lock();
        let root = watch_fixture(
            "tsconfig-probes",
            &[
                ("owned/tsconfig.json", r#"{ "include": ["src"] }"#),
                ("owned/src/a.ts", ""),
                ("plain/src/a.js", ""),
                ("plain/src/deep/a.js", ""),
            ],
        );
        let resolver = Resolver::new(ResolveOptions {
            tsconfig: Some(TsconfigDiscovery::AutoStrict),
            ..Default::default()
        });
        // What the hooks look up for one file: the config to compile it with, and the one its
        // imports resolve with.
        let probes = |file: &str| {
            let path = root.join(file);
            let before = TSCONFIG_PROBES.get();
            let compiled_with = TsconfigSource::Auto.for_path(&resolver, &path);
            let resolved_with = TsconfigSource::Auto.for_importer(&resolver, &path, "pkg");
            let owned = file.starts_with("owned");
            assert_eq!((compiled_with.is_some(), resolved_with.is_some()), (owned, owned));
            TSCONFIG_PROBES.get() - before
        };

        // `owned/src`, below the folder of the config that claims the file.
        assert_eq!(probes("owned/src/a.ts"), 1);
        assert_eq!(probes("owned/src/b.ts"), 0);

        // The two scans for warnings and `nearest` look in every folder up to the root.
        let folders = root.join("plain/src").ancestors().count();
        assert_eq!(probes("plain/src/a.js"), 3 * folders);
        assert_eq!(probes("plain/src/b.js"), 0);
        assert_eq!(probes("plain/src/c.ts"), 0);
        // A folder below adds only itself, and one above was looked in already.
        assert_eq!(probes("plain/src/deep/a.js"), 3);
        assert_eq!(probes("plain/a.js"), 0);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn declaration_files_by_name() {
        for name in ["x.d.ts", "x.d.mts", "x.d.cts", "x.d.css.ts", ".d.d.ts", "é.d.ts"] {
            assert!(is_declaration_file(Path::new(name)), "{name}");
        }
        for name in [".d.ts", "x.ts", "d.ts", "x.d.js", "x.d.tsx", "x.d.ts/index.ts"] {
            assert!(!is_declaration_file(Path::new(name)), "{name}");
        }
    }

    #[test]
    fn watch_candidates_drop_noise() {
        #[cfg(not(windows))]
        let drive = Path::new("/");
        #[cfg(windows)]
        let drive = Path::new("C:\\");
        let p = |path: &str| drive.join(path);
        let missing = [
            p("p/src/later.tsx"),
            p("p/src/later.ts"),
            p("p/src/package.json"),
            p("p/package.json"),
            p("package.json"),
            p("p/node_modules"),
            p("p/node_modules/x/index.ts"),
            p("later.ts"),
        ];
        assert_eq!(watch_candidates(&missing), [&p("p/src/later.ts"), &p("p/src/later.tsx")]);
        let many: Vec<PathBuf> = (0..100).map(|i| p(&format!("p/{i:03}.ts"))).collect();
        let kept = watch_candidates(&many);
        assert_eq!(kept.len(), 64);
        assert_eq!(kept[0], &p("p/000.ts"));

        // What the resolver lists for a miss, with the project's extension order.
        let root = watch_fixture(
            "watch-candidates",
            &[("package.json", "{}"), ("src/main.ts", ""), ("src/dir/other.ts", "")],
        );
        let resolver = Resolver::new(source_order(ResolveOptions::default()));
        let candidates = |specifier: &str| {
            let mut context = ResolverContext::default();
            let resolved =
                resolver.resolve_with_context(root.join("src"), specifier, None, &mut context);
            assert!(resolved.is_err(), "{specifier}");
            watch_candidates(&context.missing_dependencies).into_iter().cloned().collect::<Vec<_>>()
        };
        let later = candidates("./later.js");
        assert!(later.contains(&root.join("src/later.ts")), "{later:?}");
        assert!(later.contains(&root.join("src/later.tsx")), "{later:?}");
        assert!(candidates("./later.mjs").contains(&root.join("src/later.mts")));
        assert!(candidates("./later.cjs").contains(&root.join("src/later.cts")));
        assert!(candidates("./dir").contains(&root.join("src/dir/index.ts")));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn watch_report_urls_are_encoded_and_absolute_only() {
        let _lock = watch_lock();
        enable_watch_report();
        let file = env::temp_dir().join("a b").join("c#d.ts");
        report_watch_path(&file);
        report_watch_path(&file);
        report_watch_path(Path::new("relative/tsconfig.json"));
        let urls = take_watch_dependencies();
        assert_eq!(urls.len(), 1, "{urls:?}");
        assert!(urls[0].starts_with("file:///"), "{urls:?}");
        assert!(urls[0].ends_with("/a%20b/c%23d.ts"), "{urls:?}");
        assert_eq!(file_url_to_path(&urls[0]).as_deref(), Some(file.as_path()));
    }

    #[cfg(not(windows))]
    #[test]
    fn posix_file_url_round_trips() {
        for path in ["/x/main#hash.ts", "/x/main%41.ts", "/x/main%file.ts", "/x/hash#dir/main.ts"] {
            let url = path_to_file_url(path);
            assert_eq!(file_url_to_path(&url), Some(PathBuf::from(path)), "{url}");
        }
        assert_eq!(path_to_file_url("/x/main#hash.ts"), "file:///x/main%23hash.ts");
        // The query and fragment are not part of the path.
        assert_eq!(
            file_url_to_path("file:///x/main%23hash.ts?v=a/b#c"),
            Some(PathBuf::from("/x/main#hash.ts"))
        );
        assert_eq!(file_url_to_path("file:///x/q%3Fx.ts"), Some(PathBuf::from("/x/q?x.ts")));
        // Node.js allows no host but `localhost`; any other leaves a relative path.
        assert_eq!(file_url_to_path("file://localhost/x/a.ts"), Some(PathBuf::from("/x/a.ts")));
        assert_eq!(file_url_to_path("file://LOCALHOST/x/a.ts"), Some(PathBuf::from("/x/a.ts")));
        assert_eq!(file_url_to_path("file://host/x/a.ts"), Some(PathBuf::from("host/x/a.ts")));
        // A raw backslash is a separator to the URL parser; an encoded one
        // is a file-name character.
        assert_eq!(file_url_to_path("file:///x/d\\a.ts"), Some(PathBuf::from("/x/d/a.ts")));
        assert_eq!(file_url_to_path("file:///x/d%5Ca.ts"), Some(PathBuf::from("/x/d\\a.ts")));
    }

    // An ES module that `tsc` compiles to CommonJS is compiled to CommonJS here too, in
    // `tsc`'s shape; one that cannot be CommonJS, that `tsc` keeps an ES module, or whose
    // package has no `"type"`, stays.
    #[test]
    fn loader_requires_esm_versions() {
        for (version, lowers) in [
            ((20, 19, 0), false),
            ((22, 18, 0), false),
            ((22, 22, 2), false),
            ((22, 22, 3), true),
            ((22, 23, 0), true),
            ((23, 11, 1), false),
            ((24, 7, 0), false),
            ((24, 8, 0), true),
            ((25, 0, 0), true),
            ((26, 2, 0), true),
        ] {
            assert_eq!(
                super::loader_requires_esm(version.0, version.1, version.2),
                lowers,
                "{version:?}"
            );
        }
    }

    #[test]
    fn commonjs_lowering() {
        // Resolving a tsconfig records it for the watch report.
        let _lock = watch_lock();
        let root = env::temp_dir().join(format!("oxc-node-commonjs-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for (dir, package, module) in [
            ("cjs", r#"{ "type": "commonjs" }"#, "nodenext"),
            ("commonjs", r#"{ "type": "commonjs" }"#, "commonjs"),
            ("node16", r#"{ "type": "commonjs" }"#, "node16"),
            ("node18", r#"{ "type": "commonjs" }"#, "node18"),
            ("node20", r#"{ "type": "commonjs" }"#, "node20"),
            // tsconfig option values are case-insensitive.
            ("cased", r#"{ "type": "commonjs" }"#, "NodeNext"),
            ("esnext", r#"{ "type": "commonjs" }"#, "esnext"),
            ("preserve", r#"{ "type": "commonjs" }"#, "preserve"),
            ("untyped", "{}", "nodenext"),
        ] {
            fs::create_dir_all(root.join(dir)).unwrap();
            fs::write(root.join(dir).join("package.json"), package).unwrap();
            fs::write(
                root.join(dir).join("tsconfig.json"),
                format!(r#"{{ "compilerOptions": {{ "module": "{module}" }} }}"#),
            )
            .unwrap();
        }
        let transformer = OxcTransformer::new(Some(root.to_string_lossy().into_owned()), None);
        let run = |name: &str, source: &str| {
            let path = root.join(name);
            fs::write(&path, source).unwrap();
            match transformer
                .transform(path.to_string_lossy().into_owned(), Either::A(source.to_owned()))
            {
                Ok(output) => output.code,
                // Dropping a napi `Error` calls into Node-API, which a test binary lacks.
                Err(error) => panic!("{}", mem::ManuallyDrop::new(error).reason),
            }
        };
        // The runner's bindings keep their names (`__vite_ssr_import_0__`,
        // `__vite_ssr_export_default__`); none of its calls or objects may be left.
        let lowered = |code: &str| {
            code.contains("exports, \"__esModule\"")
                && code.match_indices("__vite_ssr_").all(|(at, prefix)| {
                    let rest = &code[at + prefix.len()..];
                    rest.starts_with("export_default__")
                        || rest
                            .strip_prefix("import_")
                            .is_some_and(|rest| rest.starts_with(|c: char| c.is_ascii_digit()))
                })
        };

        // A local that is never reassigned is a data property, assigned after it is declared.
        let code = run("cjs/lib.ts", "export const compute = (n: number): number => n + 1;\n");
        assert!(lowered(&code), "{code}");
        assert!(code.contains("exports.compute = void 0;"), "{code}");
        assert!(code.contains("exports.compute = compute;"), "{code}");
        assert!(!code.contains("get: function"), "{code}");

        // A comment stays with the code it is in, not with a generated statement.
        let code = run(
            "cjs/comment.ts",
            "export let count = 0;\nexport function add(): void {\n  /* v8 ignore next */\n  count += 1;\n}\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("\nfunction add() { /* v8 ignore next */"), "{code}");

        // A comment does not push the code after it off its source line.
        let code = run(
            "cjs/lines.ts",
            "export const o = {\n  // one\n  // two\n  // three\n};\nexport const after = 1;\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.lines().nth(5).is_some_and(|line| line.contains("const after")), "{code}");

        let code = run(
            "cjs/forms.ts",
            "import def from './a';\nimport * as ns from './b';\nimport { named } from './c';\n\
             export * from './e';\nexport { r } from './g';\nexport let counter = 0;\n\
             export function bump() { counter++; return import('./dyn'); }\n\
             export default def + ns.x + named;\n",
        );
        assert!(lowered(&code), "{code}");
        // A named import is `require()`'s result itself; default and namespace imports
        // get `tsc`'s interop, and `export *` the shape `cjs-module-lexer` follows.
        assert!(code.contains("= __importDefault(require(\"./a\"))"), "{code}");
        assert!(code.contains("= __importStar(require(\"./b\"))"), "{code}");
        assert!(code.contains("= require(\"./c\")"), "{code}");
        assert!(code.contains("__exportStar(require(\"./e\"), exports)"), "{code}");
        // A re-export stays live through a getter, without `configurable`, which
        // `cjs-module-lexer` would not detect, defined after its `require()`.
        let getter = "Object.defineProperty(exports, \"r\", { enumerable: true, get: function() {";
        assert!(code.find(getter) > code.find("require(\"./g\")"), "{code}");
        // A reassigned `let` becomes `exports.counter` itself, as `tsc` compiles it: live,
        // writable, and `undefined` rather than a TDZ error before it runs.
        assert!(code.contains("exports.counter = 0;"), "{code}");
        assert!(code.contains("exports.counter++"), "{code}");
        assert!(!code.contains("let counter"), "{code}");
        // A hoisted function is exported up front; `import()` is CommonJS' own.
        assert!(code.contains("exports.bump = bump;"), "{code}");
        assert!(code.contains("import(\"./dyn\")"), "{code}");
        assert!(code.contains("exports.default = "), "{code}");

        // Each declarator's export is assigned before the next initializer runs, and a
        // rewritten tag gets no `this`, as `tsc` emits them.
        let code = run(
            "cjs/declarators.ts",
            "export const a = 1, b = a + 1;\nfunction t() {}\nexport let tag = t;\ntag = t;\n\
             export const s = tag`x`;\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("exports.a = a;"), "{code}");
        assert!(code.find("exports.a = a;") < code.find("b = a + 1"), "{code}");
        assert!(code.contains("(0, exports.tag)`x`"), "{code}");

        // So do a parenthesized callee and tag.
        let code = run(
            "cjs/parenthesized.ts",
            "function t() {}\nlet f = t;\nexport { f };\nf = t;\nexport const a = (f)(), b = (f)`x`;\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("(0, exports.f)()"), "{code}");
        assert!(code.contains("(0, exports.f)`x`"), "{code}");

        // A later assignment that names a function or class keeps the local binding, so
        // the name is inferred from it, as in `tsc`'s output.
        for (name, source) in [
            ("cjs/assign-class.ts", "let H: unknown;\nH = class {};\nexport { H };\n"),
            ("cjs/assign-or.ts", "let H: unknown;\nH ||= () => 1;\nexport { H };\n"),
            (
                "cjs/assign-pattern.ts",
                "let H: unknown;\n[H = function () {}] = [];\nexport { H };\n",
            ),
            (
                "cjs/assign-shorthand.ts",
                "let H: unknown;\n({ H = class {} } = {});\nexport { H };\n",
            ),
        ] {
            let code = run(name, source);
            assert!(lowered(&code), "{name}: {code}");
            assert!(
                !code.replace("exports.H = void 0", "").contains("exports.H ="),
                "{name}: {code}"
            );
            assert!(
                !code.contains("exports.H ||=") && !code.contains(": exports.H"),
                "{name}: {code}"
            );
            assert!(!code.contains("[exports.H"), "{name}: {code}");
            assert!(code.contains("get: function() { return H; }"), "{name}: {code}");
        }

        // A destructuring export assigns `exports` members as the pattern runs, as `tsc`
        // emits it, and the pattern's own reads go through them.
        let code = run(
            "cjs/patterns.ts",
            "const v: number[] = [];\nexport const [a = 1, b = a] = v;\n\
             export const { c, d: [e = c], ...f } = { c: 1, d: [] as number[] };\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("[exports.a = 1, exports.b = exports.a] = v;"), "{code}");
        assert!(
            code.contains("({c: exports.c, d: [exports.e = exports.c], ...exports.f} ="),
            "{code}"
        );

        // A second name for a pattern's binding reads the member the pattern sets.
        let code = run(
            "cjs/pattern-alias.ts",
            "const v: number[] = [];\nexport const [a = 1, b = a] = v;\nexport { a as alias };\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("[exports.a = 1, exports.b = exports.a] = v;"), "{code}");
        assert!(
            code.contains("\"alias\", { enumerable: true, get: function() { return exports.a; } }"),
            "{code}"
        );
        assert!(!code.contains("const [a"), "{code}");

        // A redeclared `var` is `exports.x` itself, so its initializer publishes it.
        let code = run(
            "cjs/redeclared.ts",
            "var x: number = 1;\nexport { x };\nexport const y = x;\nvar x: number;\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("exports.x = 1;"), "{code}");
        assert!(code.contains("const y = exports.x;"), "{code}");
        assert!(!code.contains("var x"), "{code}");

        // A `var` also declared in a loop header is set there too, so it stays live
        // through a getter rather than becoming `exports.x` only at the top level.
        let code =
            run("cjs/loop-var.ts", "var x = 0;\nexport { x };\nfor (var x of [1, 2]) {}\nx++;\n");
        assert!(lowered(&code), "{code}");
        assert!(code.contains("for (var x of"), "{code}");
        assert!(code.contains("get: function() { return x; }"), "{code}");

        // A pattern is rewritten whole, so one that binds a name nothing exports, or a
        // name a block declares again, keeps its declaration and every name a getter.
        for (name, source, pattern) in [
            (
                "cjs/pattern-local.ts",
                "var [x] = [1];\nvar [x, local] = [2, 3];\nexport { x };\n",
                "var [x, local] = [2, 3];",
            ),
            (
                "cjs/pattern-block.ts",
                "var [x, y] = [1, 2];\n{ var x = 3; }\nexport { x, y };\n",
                "var [x, y] = [1, 2];",
            ),
            (
                "cjs/pattern-function.ts",
                "var [x, y] = [1, 2];\nfunction x() {}\nexport { x, y };\n",
                "var [x, y] = [1, 2];",
            ),
            // A member would not name the function, as `x` does.
            (
                "cjs/pattern-named.ts",
                "var [x] = [0];\nvar x = function () {};\nexport { x };\n",
                "var [x] = [0];",
            ),
        ] {
            let code = run(name, source);
            assert!(lowered(&code), "{code}");
            assert!(code.contains(pattern), "{code}");
            assert!(!code.contains("[exports."), "{code}");
            // A getter when `x` is written again, else set once it is declared.
            assert!(
                code.contains("get: function() { return x; }") || code.contains("exports.x = x;"),
                "{code}"
            );
        }

        // A `var` has its getter before the body, where an import cycle reads what any
        // initializer has set so far: a first one, or its own while it runs.
        for (name, source, first) in [
            (
                "cjs/var-again.ts",
                "var x = 1;\nexport { x, x as alias };\nexport const seen = 0;\nvar x;\n",
                "var x = 1;",
            ),
            (
                "cjs/var-self.ts",
                "export var x: number = (x = 1, 2);\nexport { x as alias };\n",
                "var x = (x = 1, 2);",
            ),
        ] {
            let code = run(name, source);
            assert!(lowered(&code), "{name}: {code}");
            let getter = code.find("get: function() { return x; }").expect("a getter for x");
            assert!(Some(getter) < code.find(first), "{name}: {code}");
        }

        // A side-effect import is a bare `require()`, as `tsc` emits it.
        let code = run("cjs/side.ts", "import './b';\nexport const n = 1;\n");
        assert!(lowered(&code) && code.contains("require(\"./b\");"), "{code}");
        assert!(!code.contains("= require(\"./b\")"), "{code}");

        // An anonymous default function is hoisted under a name and exported up front,
        // as `tsc` emits `exports.default = default_1` before the body runs.
        let code = run("cjs/anonymous.ts", "export const n = 1;\nexport default function () {}\n");
        assert!(lowered(&code), "{code}");
        assert!(code.contains("function default_1()"), "{code}");
        assert!(code.contains("exports.default = default_1;"), "{code}");
        assert!(code.find("exports.default = default_1;") < code.find("exports.n = n;"), "{code}");

        // A global the function calls by that name keeps it: `tsc` picks `default_2`.
        let code = run(
            "cjs/global-name.ts",
            "declare global { function default_1(): number; }\nexport default function () { return default_1(); }\n",
        );
        assert!(lowered(&code), "{code}");
        assert!(code.contains("function default_2()"), "{code}");
        assert!(code.contains("return default_1();"), "{code}");
        assert!(code.contains("exports.default = default_2;"), "{code}");

        // Only a value binding clashes with the CommonJS wrapper: a type, an ambient
        // declaration or a type-only import of the same name is erased and lowers.
        for (name, source) in [
            ("cjs/ambient.ts", "declare const require: any;\nexport const n = 1;\n"),
            ("cjs/type.ts", "type exports = number;\nexport const n: exports = 1;\n"),
            (
                "cjs/type-import.ts",
                "import type * as module from 'node:path';\nexport const n = 1;\n",
            ),
        ] {
            let code = run(name, source);
            assert!(lowered(&code) && code.contains("exports.n = n;"), "{name}: {code}");
        }

        // Every `module` that `tsc` compiles to CommonJS for a `"type": "commonjs"` package.
        for dir in ["commonjs", "node16", "node18", "node20", "cased"] {
            let code = run(&format!("{dir}/lib.ts"), "export const n = 1;\n");
            assert!(lowered(&code) && code.contains("exports.n = n;"), "{dir}: {code}");
        }

        // What has no CommonJS form, or would clash with the CommonJS wrapper or its
        // helpers, stays.
        for (name, source) in [
            ("cjs/meta.ts", "export const url = import.meta.url;\n"),
            ("cjs/require.ts", "const require = 1;\nexport { require };\n"),
            ("cjs/module.ts", "export const module = 1;\n"),
            ("cjs/exports.ts", "const exports = {};\nexport default exports;\n"),
            ("cjs/filename.ts", "export function __filename() {}\n"),
            ("cjs/dirname.ts", "export const __dirname = '.';\n"),
            ("cjs/helper.ts", "export class __importStar {}\n"),
            ("cjs/symbol.ts", "import * as fs from 'node:fs';\nexport class Symbol {}\nvoid fs;\n"),
            ("cjs/object.ts", "export const Object = 1;\n"),
            // `exports.n` written inside `inc` would go to its parameter.
            (
                "cjs/nested-exports.ts",
                "export let n = 0;\nexport function inc(exports: { n: number }) { n++; }\n",
            ),
            // A function default would lose its name as a member, and published after the
            // pattern, a cycle reading it from a later default would miss it.
            ("cjs/pattern-default.ts", "export const [x = function () {}, y = class {}] = [];\n"),
            // As would one a later assignment names.
            (
                "cjs/pattern-assigned.ts",
                "export let [a = 1, b = a]: unknown[] = [];\na = () => 42;\n",
            ),
            (
                "cjs/pattern-assigned-as.ts",
                "export let [a = 1, b = a]: unknown[] = [];\n(a as () => number) = () => 42;\n",
            ),
            // The compiled output finds the runner's helpers by their names.
            (
                "cjs/runner-import.ts",
                "const __vite_ssr_import__ = (_: string) => 42;\nexport const answer = __vite_ssr_import__('node:path');\n",
            ),
            (
                "cjs/runner-exports.ts",
                "export function echo(__vite_ssr_exports__: number) { return __vite_ssr_exports__; }\n",
            ),
            (
                "cjs/runner-default.ts",
                "export default function (__vite_ssr_export_default__: number) { return 1; }\n",
            ),
            (
                "cjs/runner-dynamic.ts",
                "export function f(__vite_ssr_dynamic_import__: any) { return __vite_ssr_dynamic_import__('x'); }\n",
            ),
            // A declared global, or one used without a declaration, is called at run time.
            (
                "cjs/runner-ambient.ts",
                "declare function __vite_ssr_dynamic_import__(x: string): number;\nexport const n = __vite_ssr_dynamic_import__('x');\n",
            ),
            ("cjs/runner-global.ts", "export const n = __vite_ssr_import__('x');\n"),
            // A direct `eval` reads locals that would become `exports` members.
            ("cjs/eval.ts", "let n = 0;\nexport { n };\nn++;\nexport const seen = eval('n');\n"),
            (
                "cjs/declared-eval.ts",
                "declare function eval(s: string): unknown;\nlet n = 0;\nexport { n };\nn++;\nexport const seen = eval('n');\n",
            ),
            // `tsc` itself emits an ES module for these.
            ("esnext/lib.ts", "export const n = 1;\n"),
            ("preserve/lib.ts", "export const n = 1;\n"),
            ("cjs/lib.mts", "export const n = 1;\n"),
            // `tsc` emits CommonJS for this one, but without a `"type"` the file runs as
            // an ES module, as before.
            ("untyped/lib.ts", "export const n = 1;\n"),
        ] {
            let code = run(name, source);
            assert!(!lowered(&code) && code.contains("export "), "{name}: {code}");
        }
        // A file without module syntax is untouched CommonJS, as before.
        let code = run("cjs/plain.ts", "module.exports = 1;\n");
        assert!(!code.contains("__esModule"), "{code}");

        let _ = fs::remove_dir_all(&root);
    }

    // Issue #927: `strictNullChecks` defaults to `strict`, as `tsc` resolves it,
    // so a nullable property records `Object` for `design:type` under `strict`.
    #[test]
    fn strict_flag_enables_strict_null_checks() {
        // Resolving a tsconfig records it for the watch report.
        let _lock = watch_lock();
        let root = env::temp_dir().join(format!("oxc-node-strict-927-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        fs::write(
            root.join("tsconfig.json"),
            r#"{ "compilerOptions": { "strict": true, "experimentalDecorators": true, "emitDecoratorMetadata": true } }"#,
        )
        .unwrap();
        let path = root.join("a.ts");
        let source = "class A {\n    @Dec()\n    name: string | null = null;\n}\n";
        fs::write(&path, source).unwrap();
        let transformer = OxcTransformer::new(Some(root.to_string_lossy().into_owned()), None);
        let code = match transformer
            .transform(path.to_string_lossy().into_owned(), Either::A(source.to_owned()))
        {
            Ok(output) => output.code,
            // Dropping a napi `Error` calls into Node-API, which a test binary lacks.
            Err(error) => panic!("{}", mem::ManuallyDrop::new(error).reason),
        };
        // A nullable union has no runtime constructor: `tsc` records `Object`.
        assert!(code.contains("\"design:type\", Object"), "{code}");
        assert!(!code.contains("\"design:type\", String"), "{code}");

        let _ = fs::remove_dir_all(&root);
    }

    // Node.js runs a CommonJS file as a function body. An ES module cannot use `return` there.
    #[test]
    fn return_outside_a_function() {
        let _lock = watch_lock();
        let transform = |name: &str, source: &str| {
            OxcTransformer::new(None, None)
                .transform(name.to_owned(), Either::A(source.to_owned()))
                .map(|output| output.code)
                // Dropping a napi `Error` calls into Node-API, which a test binary lacks.
                .map_err(|error| mem::ManuallyDrop::new(error).reason.clone())
        };
        let script = "exports.a = 1;\nif (new.target) return;\n";
        assert_eq!(transform("a.js", script).as_deref(), Ok(script));
        let code =
            transform("a.ts", "import type { B } from './b';\nlet b: B;\nreturn;\n").unwrap();
        assert_eq!(code, "\"use strict\";\nlet b;\nreturn;\n");
        for module in ["import './b';\nreturn;\n", "export {};\nreturn;\n"] {
            let error = transform("a.js", module).unwrap_err();
            assert!(error.contains("'return' statement"), "{error}");
        }
    }

    // JavaScript allows no line break after `async`, before `=>` or after `return`. TypeScript
    // does where a type stands between, so a comment there may not outlive the type.
    #[test]
    fn comments_beside_erased_arrow_types() {
        let _lock = watch_lock();
        for (source, expected) in [
            ("(a: number) // why\n  : number => a;\n", "(a) => a;"),
            ("async <T>\n  // why\n  (a: T) => a;\n", "async (a) => a;"),
            ("() => {\n  return <T,> /* why\n  */ (a: T) => a;\n};\n", "return (a) => a;"),
            ("(/* none */) => 1;\n", "/* none */"),
        ] {
            let source = format!("export const f = {source}");
            let code = match OxcTransformer::new(None, None)
                .transform("comments.ts".to_owned(), Either::A(source))
            {
                Ok(output) => output.code,
                // Dropping a napi `Error` calls into Node-API, which a test binary lacks.
                Err(error) => panic!("{}", mem::ManuallyDrop::new(error).reason),
            };
            assert!(code.contains(expected), "{code}");
        }
    }

    // Issue #1013: JavaScript with nothing to transform is handed back as it is, and each part
    // of the transform still runs on the JavaScript that needs it.
    #[test]
    fn javascript_that_runs_as_written_is_kept() {
        // Resolving a tsconfig records it for the watch report.
        let _lock = watch_lock();
        let root = env::temp_dir().join(format!("oxc-node-as-written-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for (name, options) in [
            ("none", "{}"),
            ("set", r#"{ "allowJs": true, "useDefineForClassFields": false }"#),
            ("legacy", r#"{ "allowJs": true, "experimentalDecorators": true }"#),
        ] {
            fs::create_dir_all(root.join(name)).unwrap();
            fs::write(
                root.join(name).join("tsconfig.json"),
                format!(r#"{{ "compilerOptions": {options} }}"#),
            )
            .unwrap();
        }
        let transformer = OxcTransformer::new(Some(root.to_string_lossy().into_owned()), None);
        let kept = |name: &str, source: &str| {
            let path = root.join(name).to_string_lossy().into_owned();
            match transformer.transform(path, Either::A(source.to_owned())) {
                Ok(output) => {
                    let kept = output.code == strip_bom(source);
                    assert_eq!(kept, output.map.is_none(), "{name}: {}", output.code);
                    kept
                }
                // Dropping a napi `Error` calls into Node-API, which a test binary lacks.
                Err(error) => panic!("{}", mem::ManuallyDrop::new(error).reason),
            }
        };

        let methods = "class A { a( ) {} static b( ) {} }\n";
        let elements = ["a = 1", "static a = 1", "static { }", "#a( ) {}"];
        for (name, source) in [
            (
                "none/a.js",
                "#!/usr/bin/env node\n'use strict'  // a\nmodule.exports = (a) => a < 1\n",
            ),
            ("none/a.cjs", "\u{feff}exports.a = require( './b' )\r\n"),
            ("none/a.mjs", "import a from './a.js'\nexport const b = import.meta.url\n"),
            ("none/a.jsx", "export  default 1\n"),
            ("none/bin", "console.log( 1 )\n"),
            ("set/a.js", methods),
            ("legacy/a.js", methods),
        ] {
            assert!(kept(name, source), "{name}: {source}");
        }
        for element in elements {
            let source = format!("class A {{ {element} }}\n");
            assert!(kept("none/a.js", &source), "{source}");
            assert!(!kept("set/a.js", &source), "{source}");
            assert!(!kept("legacy/a.js", &source), "{source}");
        }
        for (name, source) in [
            ("none/a.ts", "module.exports = ( 1 )\n"),
            ("none/a.jsx", "exports.a = <a />\n"),
            ("none/a.jsx", "exports.a = <></>\n"),
            ("none/a.js", "@a class A {}\n"),
            ("none/a.js", "class A { @a b( ) {} }\n"),
            ("none/a.js", "class A { accessor a = 1 }\n"),
            ("none/a.js", "const A = React.createClass({ })\n"),
            ("none/a.js", "const A = createReactClass({ })\n"),
            // Lowered unless `detect_runtime_syntax` finds a Node.js that runs it.
            ("none/a.js", "{ using a = b( ) }\n"),
            ("none/a.js", "for (using a of b( )) { }\n"),
            ("none/a.js", "exports.a = ( 1 )\n//# sourceMappingURL=a.js.map\n"),
            ("none/a.js", "exports.a = ( 1 )\n//# sourceURL=a.ts\n"),
        ] {
            assert!(!kept(name, source), "{name}: {source}");
        }
        let globs = "export const a = import.meta.glob( './b/*.js' )\n";
        // Set both ways: `OXC_IMPORT_GLOB` decides until then.
        set_import_glob(false);
        assert!(kept("none/a.js", globs));
        set_import_glob(true);
        assert!(!kept("none/a.js", globs));
        assert!(kept("none/a.js", "export const a = import.meta.url  \n"));

        let _ = fs::remove_dir_all(&root);
    }

    // `@oxc-node/core/importer`'s transform: which files are ES modules, the form
    // `require()` of one runs, and lines that stay where the source has them.
    #[test]
    fn module_runner_transform() {
        let root = env::temp_dir().join(format!("oxc-node-module-runner-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("esm")).unwrap();
        fs::write(root.join("package.json"), "{}").unwrap();
        fs::write(root.join("esm/package.json"), r#"{ "type": "module" }"#).unwrap();
        let run = |name: &str, source: &str, sync: bool| {
            let path = root.join(name);
            fs::write(&path, source).unwrap();
            let path = path.to_string_lossy().into_owned();
            match transform_module_runner(path, Either::A(source.to_owned()), Some(sync)) {
                Ok(output) => output,
                // Dropping a napi `Error` calls into Node-API, which a test binary lacks.
                Err(error) => panic!("{}", mem::ManuallyDrop::new(error).reason),
            }
        };
        let lines = |code: &str, needle: &str| code.lines().position(|line| line.contains(needle));

        let imports = "import { x } from './dep.ts';\nexport const y: number = x;\n";
        let output = run("a.ts", imports, false);
        assert!(output.esm && !output.top_level_await);
        assert!(output.code.contains("await __vite_ssr_import__(\"./dep.ts\""), "{}", output.code);
        let output = run("a.ts", imports, true);
        assert!(output.code.contains("__vite_ssr_import__(\"./dep.ts\""), "{}", output.code);
        assert!(!output.code.contains("await"), "{}", output.code);

        // Module syntax or the package decides; the tsconfig never does.
        assert!(!run("cjs.ts", "module.exports = require('./dep');\n", false).esm);
        assert!(!run("plain.cts", "const n: number = 1;\nmodule.exports = n;\n", false).esm);
        assert!(run("plain.mts", "const n: number = 1;\n", false).esm);
        assert!(run("esm/plain.ts", "const n: number = 1;\n", false).esm);
        assert!(run("meta.ts", "console.log(import.meta.url);\n", false).esm);

        // Top-level await keeps the awaits in the sync form: it cannot run synchronously.
        let output = run("tla.mts", "import './dep.ts';\nawait 1;\n", true);
        assert!(output.esm && output.top_level_await);
        assert!(output.code.contains("await __vite_ssr_import__"), "{}", output.code);

        // A default and a namespace import from one declaration both stay bound.
        let output =
            run("both.ts", "import f, * as g from './dep.ts';\nexport const z = [f, g];\n", true);
        assert!(
            output.code.contains("[__vite_ssr_import_0__.default, __vite_ssr_import_1__]"),
            "{}",
            output.code
        );

        // A CommonJS file only hands `import()` to the runner.
        let output = run("lazy.cts", "module.exports = () => import('./dep.ts');\n", false);
        assert!(output.code.contains("__vite_ssr_dynamic_import__(\"./dep.ts\")"));

        // Each line starts on its source line, hashbang and hoisted exports aside.
        let source = "#!/usr/bin/env node\nenum E { A, B }\ninterface I { a: number }\n\
                      export function f(): never {\n  // why\n  throw new Error(`a\n  b`);\n}\n\
                      export { E };\n";
        let output = run("lines.ts", source, false);
        assert_eq!(lines(&output.code, "throw new Error"), Some(5), "{}", output.code);
        assert_eq!(lines(&output.code, "function f()"), Some(3), "{}", output.code);
        assert!(output.code.contains("`a\n  b`"), "{}", output.code);
        assert!(!output.code.contains("#!"), "{}", output.code);
        let map = SourceMap::from_json_string(output.map.as_deref().unwrap()).unwrap();
        let throw_line = map.get_tokens().find(|token| token.get_dst_line() == 5).unwrap();
        assert_eq!(throw_line.get_src_line(), 5);

        // Comments take no lines of their own, wherever the source has them.
        for (source, needle, line) in [
            ("export const o = {\n  // one\n  // two\n  // three\n};\nf();\n", "f();", 5),
            (
                "export class K {\n  constructor(\n    /**\n     * one\n     */\n    \
                 public x: number,\n  ) {\n    f();\n  }\n}\n",
                "f();",
                7,
            ),
            ("const a = 1;\nf();\nexport {\n  a // why\n    as b,\n};\n", "f();", 1),
        ] {
            let output = run("comments.ts", source, false);
            assert_eq!(lines(&output.code, needle), Some(line), "{}", output.code);
        }

        fs::remove_dir_all(&root).unwrap();
    }
}
