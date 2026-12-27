//! Benchmarks of what a program that runs with oxc-node waits for: its files being resolved,
//! read and compiled.
//!
//! CI measures them with [Seabed](https://github.com/oxc-project/seabed), which counts instructions,
//! estimated cycles and allocations rather than time, and compares each pull request with `main`.
//! Time spent in the kernel, such as in `stat()`, is not in these counts. To measure time on your
//! own machine, install the npm dependencies, then run this on `main` and on your branch:
//!
//! ```sh
//! cargo bench
//! ```
//!
//! On Windows this runs `transform` and `module-runner` only: see [`bench_hooks`].
//!
//! The JavaScript of `packages/core` does not run here. `packages/bench` measures it, by time.

use criterion::{Criterion, criterion_group, criterion_main};

mod hooks;
mod node_api;
mod project;
mod transform;

/// The module name that the loaders give the transformer: its tag is as long as a real one.
const HELPERS: &str = "@oxc-node/core@c0123456789ab";

fn expect<T>(result: napi::Result<T>) -> T {
    result.unwrap_or_else(|error| panic!("{}", error.reason))
}

/// Has this thread use the `tsconfig.json` next to each file, whatever `TS_NODE_PROJECT` and
/// `OXC_TSCONFIG_PATH` are in the shell.
fn discover_tsconfig() {
    expect(oxc_node::initialize_loader(None));
}

/// With MSVC, napi-sys does not link to Node-API: it looks each function up in the exports of the
/// running program, and those of `node_api.rs` are not there.
fn bench_hooks(criterion: &mut Criterion) {
    if cfg!(target_env = "msvc") {
        eprintln!("Skipped `resolve`, `load` and `startup`: they do not run on Windows");
        return;
    }
    hooks::bench_resolve(criterion);
    hooks::bench_load(criterion);
    hooks::bench_startup(criterion);
}

criterion_group!(benches, transform::bench_transform, bench_hooks);
criterion_main!(benches);
