//! The `resolve` and `load` hooks, on a project that is the source of RxJS.

use std::{
    cell::LazyCell,
    collections::{HashMap, HashSet, VecDeque},
    hint::black_box,
    path::Path,
    rc::Rc,
    thread,
};

use criterion::Criterion;
use napi::{Env, bindgen_prelude::*};
use oxc::{
    allocator::Allocator,
    parser::{ParseOptions, Parser},
    span::SourceType,
};
use oxc_node::{
    CapturedLoaderContext, LoadContext, LoadFnOutput, OxcResolveOptions, OxcTransformer,
    ResolveContext, create_last_resolve, load,
};

use crate::{
    HELPERS, discover_tsconfig, expect,
    node_api::{self, Value},
    project::{Kind, Project, read, url, write},
};

struct Import {
    specifier: String,
    /// The URL of the importing file. The entry point has none.
    parent: Option<String>,
}

struct Module {
    url: String,
    format: String,
    source: Rc<[u8]>,
}

/// One JavaScript thread that oxc-node is registered on.
struct Loader {
    env: Env,
    context: CapturedLoaderContext,
}

impl Loader {
    /// A loader that has read nothing yet. Each thread has a context of its own, so this one comes
    /// from a new thread.
    fn new(project: &Project) -> Self {
        let cwd = project.root.to_str().unwrap().to_owned();
        let context = thread::spawn(|| {
            discover_tsconfig();
            OxcTransformer::new(Some(cwd), None).capture_context()
        })
        .join()
        .unwrap();
        Self { env: node_api::env(), context }
    }

    /// The URL and the format of what `import` names.
    fn resolve(&self, import: &Import) -> (String, Option<String>) {
        node_api::scope(|| {
            let next = node_api::function(&self.env, |url| {
                node_api::object([("url", url), ("format", node_api::value(Value::Undefined))])
            });
            let conditions = ["node", "import", "module-sync", "node-addons"];
            let context = ResolveContext {
                conditions: conditions.map(str::to_owned).into(),
                import_attributes: Either::A(HashMap::new()),
                parent_url: import.parent.clone(),
            };
            let options = OxcResolveOptions { get_current_directory: None };
            // As in `oxnode`, which preloads nothing before oxc-node.
            let resolved = self.context.with(|| {
                create_last_resolve(&self.env, options, import.specifier.clone(), context, next)
            });
            let Either::A(resolved) = expect(resolved) else { unreachable!("no promise") };
            let format = match resolved.format {
                Some(Either::A(format)) => Some(format),
                _ => None,
            };
            (resolved.url, format)
        })
    }

    fn load(&self, module: &Module) -> LoadFnOutput {
        node_api::scope(|| {
            let source = Rc::clone(&module.source);
            let format = module.format.clone();
            let next = node_api::function(&self.env, move |url| {
                node_api::object([
                    ("format", node_api::string(&format)),
                    ("source", node_api::value(Value::Bytes(Rc::clone(&source)))),
                    ("responseURL", url),
                ])
            });
            let context = LoadContext {
                conditions: None,
                format: Some(Either::A(module.format.clone())),
                import_attributes: HashMap::new(),
            };
            let url = module.url.clone();
            let loaded = self.context.with(|| load(url, context, next, Some(HELPERS.to_owned())));
            let Either::A(loaded) = expect(loaded) else { unreachable!("no promise") };
            loaded
        })
    }

    fn resolve_all(&self, imports: &[Import]) {
        for import in imports {
            black_box(self.resolve(import));
        }
    }

    fn load_all(&self, modules: &[Module]) {
        for module in modules {
            black_box(self.load(module));
        }
    }
}

/// A file as the default `load` returns it, with the URL and the format from `resolve`.
fn module(loader: &Loader, file: &Path) -> Module {
    let (url, format) = loader.resolve(&Import { specifier: url(file), parent: None });
    Module { url, format: format.unwrap(), source: read(file).into_bytes().into() }
}

fn all_modules(project: &Project, loader: &Loader) -> Vec<Module> {
    project.files.iter().map(|file| module(loader, file)).collect()
}

/// What Node.js asks for when it links a module: each specifier in the compiled code once, in
/// order. An import of nothing but types is not in there.
fn imports(loader: &Loader, module: &Module) -> Vec<Import> {
    let Some(Either4::A(source)) = loader.load(module).source else { panic!("{}", module.url) };
    let allocator = Allocator::default();
    let options = ParseOptions { build_module_record: true, ..ParseOptions::default() };
    let parsed = Parser::new(&allocator, &source, SourceType::mjs()).with_options(options).parse();
    let record = parsed.module_record.unwrap();
    let mut requests: Vec<_> =
        record.requested_modules.iter().map(|(name, uses)| (uses[0].span.start, name)).collect();
    requests.sort_unstable_by_key(|(start, _)| *start);
    requests
        .into_iter()
        .map(|(_, name)| Import { specifier: name.to_string(), parent: Some(module.url.clone()) })
        .collect()
}

/// A relative import as one of the tsconfig's `@/*` alias.
fn alias(loader: &Loader, import: Import) -> Import {
    let (url, _) = loader.resolve(&import);
    let path = url.rsplit_once("/src/").and_then(|(_, path)| path.strip_suffix(".ts")).unwrap();
    Import { specifier: format!("@/{path}"), ..import }
}

/// Packages and built-in modules, imported from a module.
fn package_imports(module: &Module) -> [Import; 5] {
    ["node:fs", "path", "conditions", "conditions/features/one", "@scope/main"].map(|specifier| {
        Import { specifier: specifier.to_owned(), parent: Some(module.url.clone()) }
    })
}

pub fn bench_resolve(criterion: &mut Criterion) {
    let mut group = criterion.benchmark_group("resolve");
    for name in ["relative", "paths", "packages"] {
        let setup = LazyCell::new(|| {
            let project = Project::new(Kind::Module);
            let loader = Loader::new(&project);
            let modules = all_modules(&project, &loader);
            let relative = modules.iter().flat_map(|module| imports(&loader, module));
            let imports: Vec<_> = match name {
                "relative" => relative.collect(),
                "paths" => relative.map(|import| alias(&loader, import)).collect(),
                _ => modules.iter().flat_map(package_imports).collect(),
            };
            // Without an answer of its own, oxc-node hands the specifier to Node.js as it is.
            for import in &imports {
                let (url, _) = loader.resolve(import);
                let builtin = ["node:fs", "path"].contains(&url.as_str());
                assert!(builtin || url.starts_with("file://"), "{url}");
            }
            (loader, imports)
        });
        group.bench_function(name, |bencher| {
            let (loader, imports) = &*setup;
            bencher.iter(|| loader.resolve_all(imports));
        });
    }
    group.finish();
}

pub fn bench_load(criterion: &mut Criterion) {
    let mut group = criterion.benchmark_group("load");
    for kind in [Kind::Module, Kind::CommonJs, Kind::JavaScript] {
        let setup = LazyCell::new(|| {
            let project = Project::new(kind);
            let loader = Loader::new(&project);
            let modules = all_modules(&project, &loader);
            for module in &modules {
                assert_eq!(loader.load(module).format, kind.format(), "{}", module.url);
            }
            (loader, modules)
        });
        group.bench_function(kind.name(), |bencher| {
            let (loader, modules) = &*setup;
            bencher.iter(|| loader.load_all(modules));
        });
    }
    group.finish();
}

/// `node ./src/main.ts` in a new process: each file is loaded and each of its imports resolved
/// once, and oxc-node has read no `tsconfig.json`, `package.json` or directory yet.
pub fn bench_startup(criterion: &mut Criterion) {
    let setup = LazyCell::new(|| {
        let project = Project::new(Kind::Module);
        let loader = Loader::new(&project);
        // `index.ts` exports some types by name, which only a compiler that reads all files can
        // remove. Node.js would not find them, so the entry point exports the same files by `*`.
        let index = module(&loader, &project.root.join("src/index.ts"));
        let exports = imports(&loader, &index)
            .iter()
            .map(|import| format!("export * from '{}';\n", import.specifier))
            .collect::<String>();
        let main = project.root.join("src/main.ts");
        write(&main, &exports);

        let entry = Import { specifier: url(&main), parent: None };
        let mut modules: HashMap<_, _> = all_modules(&project, &loader)
            .into_iter()
            .chain([module(&loader, &main)])
            .map(|module| (module.url.clone(), module))
            .collect();
        // The modules in the order that they load in, each with what it imports.
        let mut graph = Vec::new();
        let mut seen = HashSet::new();
        let mut queue = VecDeque::from([loader.resolve(&entry).0]);
        while let Some(url) = queue.pop_front() {
            if !seen.insert(url.clone()) {
                continue;
            }
            let module = modules.remove(&url).unwrap_or_else(|| panic!("no source for {url}"));
            let imports = imports(&loader, &module);
            queue.extend(imports.iter().map(|import| loader.resolve(import).0));
            graph.push((module, imports));
        }
        // Its other two imports are types.
        let map = graph.iter().find(|(module, _)| module.url.ends_with("/operators/map.ts"));
        assert_eq!(map.map(|(_, imports)| imports.len()), Some(2), "imports of map.ts");
        (project, entry, graph)
    });
    criterion.bench_function("startup", |bencher| {
        let (project, entry, graph) = &*setup;
        bencher.iter_with_setup(
            || Loader::new(project),
            |loader| {
                black_box(loader.resolve(entry));
                for (module, imports) in graph {
                    black_box(loader.load(module));
                    loader.resolve_all(imports);
                }
                // Dropped after the measurement.
                loader
            },
        );
    });
}
