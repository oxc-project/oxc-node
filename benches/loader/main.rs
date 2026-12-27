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
//! The JavaScript of `packages/core` does not run here. `packages/bench` measures it, by time.

use criterion::{criterion_group, criterion_main};

mod hooks;
mod node_api;
mod project;
mod transform;

/// The module name that the loaders give the transformer: its tag is as long as a real one.
const HELPERS: &str = "@oxc-node/core@c0123456789ab";

fn expect<T>(result: napi::Result<T>) -> T {
    result.unwrap_or_else(|error| panic!("{}", error.reason))
}

criterion_group!(
    benches,
    transform::bench_transform,
    hooks::bench_resolve,
    hooks::bench_load,
    hooks::bench_startup,
);
criterion_main!(benches);
