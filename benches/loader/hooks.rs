//! The `resolve` and `load` hooks, on a project that is the source of RxJS.

use std::{
    cell::LazyCell,
    collections::{HashMap, VecDeque},
    hint::black_box,
    path::{Component, Path, PathBuf},
    thread,
};

use criterion::Criterion;
use napi::{Env, bindgen_prelude::*};
use oxc_node::{
    CapturedLoaderContext, LoadContext, LoadFnOutput, OxcResolveOptions, OxcTransformer,
    ResolveContext, create_resolve, load,
};

use crate::{
    HELPERS, expect,
    node_api::{self, Value},
    project::{Kind, Project, imports, read, url},
};

struct Import {
    specifier: String,
    /// The URL of the importing file. The entry point has none.
    parent: Option<String>,
}

struct Module {
    url: String,
    format: String,
    source: &'static str,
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
        let context = thread::spawn(|| OxcTransformer::new(Some(cwd), None).capture_context())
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
                import_attributes: HashMap::new(),
                parent_url: import.parent.clone(),
            };
            let options = OxcResolveOptions { get_current_directory: None };
            let resolved = self.context.with(|| {
                create_resolve(&self.env, options, import.specifier.clone(), context, next)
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
            let source = module.source.as_bytes();
            let format = module.format.clone();
            let next = node_api::function(&self.env, move |url| {
                node_api::object([
                    ("format", node_api::string(&format)),
                    ("source", node_api::value(Value::Bytes(source))),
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

/// Every import of the project's files, each with what `specifier` makes of it.
fn all_imports(project: &Project, specifier: impl Fn(&Path, &str) -> String) -> Vec<Import> {
    project
        .files
        .iter()
        .flat_map(|file| {
            imports(&read(file))
                .map(|import| Import {
                    specifier: specifier(file, import),
                    parent: Some(url(file)),
                })
                .collect::<Vec<_>>()
        })
        .collect()
}

/// A relative import as one of the tsconfig's `@/*` alias.
fn alias(project: &Project, file: &Path, specifier: &str) -> String {
    let mut path = PathBuf::new();
    for component in file.parent().unwrap().join(specifier).components() {
        match component {
            Component::ParentDir => {
                path.pop();
            }
            Component::CurDir => {}
            _ => path.push(component),
        }
    }
    format!("@/{}", path.strip_prefix(project.root.join("src")).unwrap().to_str().unwrap())
}

/// The project's files as the default `load` returns them, with the format from `resolve`.
fn all_modules(project: &Project, loader: &Loader) -> Vec<Module> {
    project
        .files
        .iter()
        .map(|file| {
            let (url, format) = loader.resolve(&Import { specifier: url(file), parent: None });
            Module { url, format: format.unwrap(), source: read(file).leak() }
        })
        .collect()
}

/// Packages and built-in modules, imported from each of the project's files.
fn package_imports(project: &Project) -> Vec<Import> {
    let specifiers = ["node:fs", "path", "conditions", "conditions/features/one", "@scope/main"];
    let import = |file: &PathBuf| {
        let parent = Some(url(file));
        specifiers
            .map(|specifier| Import { specifier: specifier.to_owned(), parent: parent.clone() })
    };
    project.files.iter().flat_map(import).collect()
}

pub fn bench_resolve(criterion: &mut Criterion) {
    let mut group = criterion.benchmark_group("resolve");
    for name in ["relative", "paths", "packages"] {
        let setup = LazyCell::new(|| {
            let project = Project::new(Kind::Module);
            let loader = Loader::new(&project);
            let imports = match name {
                "relative" => all_imports(&project, |_, import| import.to_owned()),
                "paths" => all_imports(&project, |file, import| alias(&project, file, import)),
                _ => package_imports(&project),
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

/// `node ./src/index.ts` in a new process: each file is loaded and each of its imports resolved
/// once, and oxc-node has read no `tsconfig.json`, `package.json` or directory yet.
pub fn bench_startup(criterion: &mut Criterion) {
    let setup = LazyCell::new(|| {
        let project = Project::new(Kind::Module);
        let entry = Import { specifier: url(&project.root.join("src/index.ts")), parent: None };
        let loader = Loader::new(&project);
        let mut modules: HashMap<_, _> = all_modules(&project, &loader)
            .into_iter()
            .map(|module| (module.url.clone(), module))
            .collect();
        // The modules in the order that they load in, each with what it imports.
        let mut graph = Vec::new();
        let mut queue = VecDeque::from([entry.specifier.clone()]);
        while let Some(url) = queue.pop_front() {
            // A module that several others import is in the queue once for each of them.
            let Some(module) = modules.remove(&url) else { continue };
            let imports: Vec<_> = imports(module.source)
                .map(|import| Import { specifier: import.to_owned(), parent: Some(url.clone()) })
                .collect();
            queue.extend(imports.iter().map(|import| loader.resolve(import).0));
            graph.push((module, imports));
        }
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
