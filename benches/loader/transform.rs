//! The transforms of one file: the one of the `require()` hook, which `transform` in
//! `@oxc-node/core` is too, and the one of `@oxc-node/core/importer`.

use std::path::{Path, PathBuf};

use criterion::Criterion;
use napi::Either;
use oxc_node::{OxcTransformer, transform_module_runner};

use crate::{
    HELPERS, discover_tsconfig, expect,
    project::{Kind, Project, read},
};

/// A file of RxJS, half of it comments, in a CommonJS package.
fn ajax() -> PathBuf {
    Project::new(Kind::CommonJs).root.join("src/internal/ajax/ajax.ts")
}

fn fixture(name: &str) -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("benches/fixtures").join(name)
}

pub fn bench_transform(criterion: &mut Criterion) {
    discover_tsconfig();
    let files: [(&str, &dyn Fn() -> PathBuf); 3] = [
        ("ajax.ts", &ajax),
        // Legacy decorators with their metadata, and enums.
        ("orders.ts", &|| fixture("decorators/orders.ts")),
        ("table.tsx", &|| fixture("react/table.tsx")),
    ];
    let mut group = criterion.benchmark_group("transform");
    for (name, file) in files {
        group.bench_function(name, |bencher| {
            let path = file();
            let source = read(&path);
            let path = path.to_str().unwrap();
            let transformer = OxcTransformer::new(None, Some(HELPERS.to_owned()));
            bencher.iter(|| {
                let output =
                    expect(transformer.transform(path.to_owned(), Either::B(source.as_bytes())));
                (output.source(), output.source_map())
            });
        });
    }
    group.finish();

    criterion.bench_function("module-runner/ajax.ts", |bencher| {
        let path = ajax();
        let source = read(&path);
        let path = path.to_str().unwrap();
        bencher.iter(|| {
            expect(transform_module_runner(path.to_owned(), Either::B(source.as_bytes()), None))
        });
    });
}
