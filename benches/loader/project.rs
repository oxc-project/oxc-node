//! The projects that the benchmarks load.

use std::{
    fs,
    path::{Path, PathBuf},
};

/// What a project is written in. Its name is also the one of its directory and its benchmarks.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// TypeScript in a `"type": "module"` package.
    Module,
    /// TypeScript in a `"type": "commonjs"` package, which oxc-node compiles to CommonJS.
    CommonJs,
    /// ES modules without syntax that Node.js does not run, which oxc-node keeps as they are.
    JavaScript,
}

impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Module => "module",
            Self::CommonJs => "commonjs",
            Self::JavaScript => "javascript",
        }
    }

    /// The format that the hooks report for its files.
    pub fn format(self) -> &'static str {
        if self == Self::CommonJs { "commonjs" } else { "module" }
    }
}

/// The source of RxJS, about 250 files, as a project of its own. It is written to a directory
/// that is the same in every run, as the length of its path counts too.
pub struct Project {
    pub root: PathBuf,
    /// Its source files, sorted.
    pub files: Vec<PathBuf>,
}

impl Project {
    pub fn new(kind: Kind) -> Self {
        let rxjs = Path::new(env!("CARGO_MANIFEST_DIR")).join("packages/bench/node_modules/rxjs");
        assert!(rxjs.is_dir(), "{} is missing: run `pnpm install` first", rxjs.display());
        let (from, extension) = match kind {
            Kind::Module | Kind::CommonJs => ("src", "ts"),
            Kind::JavaScript => ("dist/esm", "js"),
        };
        let root = Path::new(env!("CARGO_TARGET_TMPDIR")).join("bench").join(kind.name());
        let mut files = Vec::new();
        copy(&rxjs.join(from), &root.join("src"), extension, &mut files);
        files.sort();
        assert!(!files.is_empty(), "no .{extension} files in {}", rxjs.display());

        let format = kind.format();
        let module = if kind == Kind::CommonJs { "commonjs" } else { "nodenext" };
        for (file, text) in [
            ("package.json", &*format!(r#"{{ "name": "project", "type": "{format}" }}"#)),
            (
                "tsconfig.json",
                &format!(
                    r#"{{
  "compilerOptions": {{
    "target": "es2022",
    "module": "{module}",
    "paths": {{ "@/*": ["./src/*"] }}
  }},
  "include": ["src"]
}}"#
                ),
            ),
            (
                "node_modules/conditions/package.json",
                r#"{
  "name": "conditions",
  "type": "module",
  "exports": {
    ".": { "types": "./index.d.ts", "import": "./index.js", "require": "./index.cjs" },
    "./features/*": { "types": "./features/*.d.ts", "default": "./features/*.js" }
  }
}"#,
            ),
            ("node_modules/conditions/index.js", ""),
            ("node_modules/conditions/features/one.js", ""),
            (
                "node_modules/@scope/main/package.json",
                r#"{ "name": "@scope/main", "main": "./lib/index.js" }"#,
            ),
            ("node_modules/@scope/main/lib/index.js", ""),
        ] {
            write(&root.join(file), text);
        }
        Self { root, files }
    }
}

fn copy(from: &Path, to: &Path, extension: &str, files: &mut Vec<PathBuf>) {
    for entry in fs::read_dir(from).unwrap() {
        let path = entry.unwrap().path();
        let copied = to.join(path.file_name().unwrap());
        if path.is_dir() {
            copy(&path, &copied, extension, files);
        } else if path.extension().is_some_and(|found| found == extension) {
            // The source maps are not copied. Their comments would also have each file compiled.
            let source = read(&path);
            let end = source.rfind("//# sourceMappingURL=").unwrap_or(source.len());
            write(&copied, &source[..end]);
            files.push(copied);
        }
    }
}

/// Leaves a file alone that is there already: another process may be reading it.
fn write(path: &Path, text: &str) {
    if fs::read_to_string(path).is_ok_and(|written| written == text) {
        return;
    }
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

/// The specifiers that a file of RxJS imports from. Each of its declarations is on one line, or
/// ends on a line that starts with the `}` of its names.
pub fn imports(source: &str) -> impl Iterator<Item = &str> {
    source
        .lines()
        .filter(|line| ["import ", "export ", "}"].iter().any(|start| line.starts_with(start)))
        .filter_map(|line| line.split_once(" from '")?.1.split_once('\'').map(|(name, _)| name))
}

pub fn url(path: &Path) -> String {
    format!("file://{}", path.to_str().unwrap())
}

pub fn read(path: &Path) -> String {
    fs::read_to_string(path).unwrap_or_else(|error| panic!("{}: {error}", path.display()))
}
