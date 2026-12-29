import { describe, expect, test } from "vitest";

import {
  defaultGlobMatcher,
  expandBraces,
  globWatch,
  makeMatcher,
} from "../../cli/src/watch/glob.js";

const CWD = "/proj";
const dirs = new Set(["/proj/config", "/proj/src"]);

const matcher = (
  include: string[],
  exclude: string[] = [],
  extra: { ignoreDirs?: string[] } = {},
) =>
  makeMatcher({
    cwd: CWD,
    include,
    exclude,
    platform: "linux",
    isDir: (p) => dirs.has(p),
    ...extra,
  });

describe("globs the app reports", () => {
  test("the default matcher: an include matches and no exclude does", () => {
    const test = defaultGlobMatcher({
      include: ["/p/routes/*.ts", "/p/api/**/*.ts"],
      exclude: ["/p/**/*.test.ts", "/p/api/**/__tests__"],
    });
    expect(test.matches("/p/routes/a.ts")).toBe(true);
    expect(test.matches("/p/api/v1/b.ts")).toBe(true);
    expect(test.matches("/p/routes/a.test.ts")).toBe(false);
    // A folder that an exclude names, with what is in it.
    expect(test.matches("/p/api/__tests__/b.ts")).toBe(false);
    expect(test.matches("/p/api/v1/__tests__/deep/b.ts")).toBe(false);
    expect(test.matches("/p/routes/a.js")).toBe(false);
    expect(test.matches("/p/routes/deep/a.ts")).toBe(false);
    // It does not say which folders the walk enters.
    expect("mayEnter" in test).toBe(false);
  });

  // The walk starts at the folder that all patterns share, above those that a pattern names.
  test("without it, the walk enters a hidden folder and node_modules where a pattern names them", () => {
    for (const platform of ["linux", "win32"] as const) {
      const at = (p: string) => (platform === "win32" ? `C:${p.replaceAll("/", "\\")}` : p);
      const drive = platform === "win32" ? "C:" : "";
      const glob = {
        roots: [{ base: at("/p") }],
        include: [
          `${drive}/p/.hid/\\[a\\]/*.ts`,
          `${drive}/p/node_modules/pkg/**/*.ts`,
          `${drive}/p/.git/*.ts`,
          `${drive}/p/src/**/*.ts`,
        ],
      };
      const watch = globWatch(glob, { matches: () => true }, matcher([]), platform);
      for (const dir of [".hid", ".hid/[a]", "node_modules", "node_modules/pkg", "src", "src/a"]) {
        expect(watch.prune(at(`/p/${dir}`)), dir).toBe(false);
      }
      for (const dir of [
        ".git",
        ".hidden",
        ".hid/.b",
        "node_modules/pkg/node_modules",
        "src/node_modules",
        "src/.hid",
      ]) {
        expect(watch.prune(at(`/p/${dir}`)), dir).toBe(true);
      }
    }
  });

  test("with the embedder's mayEnter, the walk enters what it says, but not .git or what --exclude covers", () => {
    const glob = { roots: [{ base: "/proj/src" }], include: ["/proj/src/**/*.ts"] };
    const asked: string[] = [];
    const mayEnter = (dir: string) => {
      asked.push(dir);
      return !dir.endsWith("/no");
    };
    const watch = globWatch(
      glob,
      { matches: (file) => file.endsWith(".ts"), mayEnter },
      matcher([], ["src/dist/**", "src/skip.ts"]),
      "linux",
    );
    expect(watch.roots).toEqual([{ base: "/proj/src", depth: Infinity }]);
    expect(watch.prune("/proj/src/node_modules")).toBe(false);
    expect(watch.prune("/proj/src/.config")).toBe(false);
    expect(watch.prune("/proj/src/no")).toBe(true);
    expect(watch.prune("/proj/src/.git")).toBe(true);
    expect(watch.prune("/proj/src/dist")).toBe(true);
    expect(asked).toEqual(["/proj/src/node_modules", "/proj/src/.config", "/proj/src/no"]);
    // `--exclude` holds for a file that the embedder's matcher accepts.
    expect(watch.counts("/proj/src/skip.ts")).toBe(false);
    expect(watch.counts("/proj/src/a.ts")).toBe(true);
    expect(watch.counts("/proj/src/a.md")).toBe(false);
  });

  test("Windows: the embedder's matcher gets paths with /, and .git is skipped in any case", () => {
    const seen: string[] = [];
    const watch = globWatch(
      { roots: [{ base: "C:\\proj", depth: 1 }], include: ["C:/proj/*.ts"] },
      {
        matches: (file) => (seen.push(file), true),
        mayEnter: (dir) => (seen.push(dir), true),
      },
      { excludes: () => false, excludesDir: () => false },
      "win32",
    );
    expect(watch.counts("C:\\proj\\a.ts")).toBe(true);
    expect(watch.prune("C:\\proj\\sub")).toBe(false);
    expect(watch.prune("C:\\proj\\.GIT")).toBe(true);
    expect(seen).toEqual(["C:/proj/a.ts", "C:/proj/sub"]);
  });

  describe("without it, the walk skips", () => {
    const pruneOf = (
      dot: boolean,
      excludes: Parameters<typeof globWatch>[2],
      platform: NodeJS.Platform = "linux",
    ) => {
      const glob = { roots: [], include: [], dot };
      const watch = globWatch(glob, { matches: () => true }, excludes, platform);
      return (dir: string) => watch.prune(dir);
    };

    test("node_modules and .git, dot folders unless dot, and what --exclude covers", () => {
      const prune = pruneOf(false, matcher([], ["dist/**"]));
      expect(prune("/proj/src/node_modules")).toBe(true);
      expect(prune("/proj/.git")).toBe(true);
      expect(prune("/proj/src/.hidden")).toBe(true);
      expect(prune("/proj/dist")).toBe(true);
      expect(prune("/proj/src/routes")).toBe(false);
      const dot = pruneOf(true, matcher([]));
      expect(dot("/proj/src/.hidden")).toBe(false);
      expect(dot("/proj/src/node_modules")).toBe(true);
      expect(dot("/proj/.git")).toBe(true);
    });

    test("names in any case on Windows", () => {
      const prune = pruneOf(false, { excludes: () => false, excludesDir: () => false }, "win32");
      expect(prune("C:\\proj\\Node_Modules")).toBe(true);
      expect(prune("C:\\proj\\.GIT")).toBe(true);
      expect(prune("C:\\proj\\src")).toBe(false);
    });
  });
});

describe("makeMatcher", () => {
  test("* stays in one folder, ** crosses folders", () => {
    const m = matcher(["src/*.json", "data/**/*.csv"]);
    expect(m.classify("/proj/src/a.json", "walk")).toBe("watch");
    expect(m.classify("/proj/src/deep/a.json", "walk")).toBe("default-ignore");
    expect(m.classify("/proj/data/a.csv", "walk")).toBe("watch");
    expect(m.classify("/proj/data/x/y/a.csv", "walk")).toBe("watch");
  });

  test("dot folders are skipped by walks only", () => {
    const m = matcher(["**/*.ts"]);
    expect(m.pruneDir("/proj/.git")).toBe(true);
    expect(m.pruneDir("/proj/src/.cache")).toBe(true);
    // A file the app really loads from a dot folder is watched.
    expect(m.classify("/proj/.storybook/main.ts", "graph")).toBe("watch");
    // A project inside a dot folder still works: only folders below a root are checked.
    const inDot = makeMatcher({
      cwd: "/home/u/.config/app",
      include: ["src/**"],
      exclude: [],
      platform: "linux",
    });
    expect(inDot.roots()).toEqual([{ base: "/home/u/.config/app/src", depth: Infinity }]);
    expect(inDot.classify("/home/u/.config/app/src/a.ts", "walk")).toBe("watch");
    expect(inDot.classify("/home/u/.config/app/src/a.ts", "graph")).toBe("watch");
  });

  test("node_modules anywhere is ignored for graph files and walks", () => {
    const m = matcher([]);
    expect(m.classify("/proj/node_modules/pkg/index.js", "graph")).toBe("default-ignore");
    // A tsconfig `extends` from a package, reported by oxc-node; JSON the app imports is not.
    const tsconfig = "/proj/node_modules/@tsconfig/node22/tsconfig.json";
    expect(m.classify(tsconfig, "oxc")).toBe("watch");
    expect(m.classify(tsconfig, "walk")).toBe("default-ignore");
    expect(m.classify("/proj/node_modules/pkg/data.json", "graph")).toBe("default-ignore");
    expect(m.classify("/proj/packages/a/node_modules/pkg/index.js", "graph")).toBe(
      "default-ignore",
    );
    expect(m.classify("/proj/src/index.ts", "graph")).toBe("watch");
    expect(m.pruneDir("/proj/src/node_modules")).toBe(true);
  });

  test("--include naming node_modules opts in", () => {
    const m = matcher(["node_modules/pkg/**"]);
    expect(m.classify("/proj/node_modules/pkg/index.js", "graph")).toBe("watch");
    expect(m.classify("/proj/node_modules/other/index.js", "graph")).toBe("default-ignore");
    expect(m.roots()).toEqual([{ base: "/proj/node_modules/pkg", depth: Infinity }]);
  });

  test("oxc-node's own folder is ignored", () => {
    const m = matcher([], [], { ignoreDirs: ["/repo/packages/core"] });
    expect(m.classify("/repo/packages/core/register.mjs", "graph")).toBe("default-ignore");
    expect(m.classify("/repo/packages/core-app/a.ts", "graph")).toBe("watch");
  });

  test("a literal folder is folder/**, a literal file is a literal", () => {
    const m = matcher(["config", ".env", "later/new.json"]);
    // Not a folder (yet): also walked if one shows up there.
    expect(m.roots()).toEqual([
      { base: "/proj/config", depth: Infinity },
      { base: "/proj/.env", depth: Infinity },
      { base: "/proj/later/new.json", depth: Infinity },
    ]);
    expect(m.literals()).toEqual(["/proj/.env", "/proj/later/new.json"]);
    expect(m.classify("/proj/config/a/b.yaml", "walk")).toBe("watch");
    expect(m.classify("/proj/.env", "literal")).toBe("watch");
    expect(m.classify("/proj/.env.local", "walk")).toBe("default-ignore");
    expect(m.classify("/proj/later/new.json/a.json", "walk")).toBe("watch");
  });

  test("base and depth", () => {
    const roots = matcher([
      "src/*.json",
      "src/*/x.ts",
      "a/b/**/c.ts",
      "{x,y}/z.ts",
      "/abs/dir/*.txt",
      "./rel/**",
    ]).roots();
    expect(roots).toEqual([
      { base: "/proj/src", depth: 1 },
      { base: "/proj/src", depth: 2 },
      { base: "/proj/a/b", depth: Infinity },
      // Each alternative of a group, from its own fixed part.
      { base: "/proj/x", depth: 1 },
      { base: "/proj/y", depth: 1 },
      { base: "/abs/dir", depth: 1 },
      { base: "/proj/rel", depth: Infinity },
    ]);
  });

  test("exclude beats include, which beats the default ignores", () => {
    const m = matcher(
      ["node_modules/pkg/**", "src/**"],
      ["src/**/*.test.ts", "node_modules/pkg/dist/**"],
    );
    expect(m.classify("/proj/src/a.test.ts", "walk")).toBe("exclude");
    expect(m.classify("/proj/src/a.test.ts", "graph")).toBe("exclude");
    expect(m.classify("/proj/src/a.ts", "walk")).toBe("watch");
    expect(m.classify("/proj/node_modules/pkg/dist/x.js", "graph")).toBe("exclude");
    expect(m.classify("/proj/node_modules/pkg/src/x.js", "graph")).toBe("watch");
    // `excludes` is that verdict, whatever the source.
    expect(m.excludes("/proj/src/a.test.ts")).toBe(true);
    expect(m.excludes("/proj/node_modules/pkg/dist/x.js")).toBe(true);
    expect(m.excludes("/proj/src/a.ts")).toBe(false);
  });

  test("exclude wins over literals, even the entry", () => {
    const m = matcher([], ["app.ts", "generated"]);
    expect(m.classify("/proj/app.ts", "literal")).toBe("exclude");
    expect(m.classify("/proj/generated/a.ts", "graph")).toBe("exclude");
    expect(m.classify("/proj/generated-not/a.ts", "graph")).toBe("watch");
  });

  test("an exclude with a trailing slash still excludes the folder", () => {
    const m = matcher([], ["dist/", "/proj/out//"]);
    expect(m.classify("/proj/dist/a.js", "graph")).toBe("exclude");
    expect(m.pruneDir("/proj/dist")).toBe(true);
    expect(m.classify("/proj/out/a.js", "graph")).toBe("exclude");
    expect(m.classify("/proj/dist-not/a.js", "graph")).toBe("watch");
    const win = makeMatcher({
      cwd: "C:\\proj",
      include: [],
      exclude: ["dist\\"],
      platform: "win32",
      isDir: () => false,
    });
    expect(win.classify("C:\\proj\\dist\\a.js", "graph")).toBe("exclude");
  });

  test("a literal naming a root covers everything below it", () => {
    const m = matcher(["/"]);
    expect(m.classify("/etc/app.conf", "walk")).toBe("watch");
    expect(matcher([], ["/"]).classify("/proj/a.ts", "graph")).toBe("exclude");
    const win = makeMatcher({
      cwd: "C:\\proj",
      include: ["D:\\"],
      exclude: ["C:\\"],
      platform: "win32",
      isDir: () => false,
    });
    expect(win.classify("D:\\data\\a.json", "walk")).toBe("watch");
    expect(win.classify("C:\\proj\\a.ts", "graph")).toBe("exclude");
  });

  test("a literal exclude under a UNC working folder", () => {
    const unc = makeMatcher({
      cwd: "\\\\server\\share\\proj",
      include: [],
      exclude: ["dist", "/skip.json"],
      platform: "win32",
      isDir: () => false,
    });
    expect(unc.classify("\\\\server\\share\\proj\\dist\\a.js", "graph")).toBe("exclude");
    expect(unc.classify("\\\\server\\share\\skip.json", "graph")).toBe("exclude");
    expect(unc.classify("\\\\server\\share\\proj\\a.js", "graph")).toBe("watch");
  });

  test("a glob ending in a slash names folders and everything below them", () => {
    const m = matcher(["config/*/"], ["src/*/", "**/dist/"]);
    expect(m.classify("/proj/src/x/a.ts", "graph")).toBe("exclude");
    expect(m.classify("/proj/src/a.ts", "graph")).toBe("watch");
    expect(m.classify("/proj/pkg/dist/a.js", "graph")).toBe("exclude");
    expect(m.pruneDir("/proj/pkg/dist")).toBe(true);
    expect(m.classify("/proj/config/dev/a.json", "walk")).toBe("watch");
    const win = makeMatcher({
      cwd: "C:\\proj",
      include: [],
      exclude: ["src\\*\\"],
      platform: "win32",
      isDir: () => false,
    });
    expect(win.classify("C:\\proj\\src\\x\\a.ts", "graph")).toBe("exclude");
  });

  test("pruneDir keeps a node_modules or dot folder that an include names below its base", () => {
    const pkg = matcher(["packages/**/node_modules/pkg/**"]);
    expect(pkg.pruneDir("/proj/packages/a/node_modules")).toBe(false);
    expect(pkg.classify("/proj/packages/a/node_modules/pkg/index.js", "walk")).toBe("watch");
    expect(pkg.pruneDir("/proj/packages/a/.cache")).toBe(true);
    const story = matcher(["**/.storybook/*.ts"]);
    expect(story.pruneDir("/proj/app/.storybook")).toBe(false);
    expect(story.pruneDir("/proj/app/.git")).toBe(true);
    expect(story.pruneDir("/proj/node_modules")).toBe(true);
    expect(matcher(["**/.*/*.ts"]).pruneDir("/proj/.config")).toBe(false);
    // Grouped names count; a bare `*` or a negation does not name node_modules.
    expect(matcher(["{node_modules,src}/**/*.js"]).pruneDir("/proj/node_modules")).toBe(false);
    expect(matcher(["@(node_modules|src)/**/*.js"]).pruneDir("/proj/node_modules")).toBe(false);
    expect(matcher(["**/{.storybook,stories}/*.ts"]).pruneDir("/proj/a/.storybook")).toBe(false);
    expect(matcher(["*/*/*.ts"]).pruneDir("/proj/node_modules")).toBe(true);
    expect(matcher(["!(dist)/**/*.ts"]).pruneDir("/proj/node_modules")).toBe(true);
    // The opt-in holds only below the base of the pattern that names the folder.
    const two = matcher(["vendor/**/node_modules/pkg/**", "src/**/*.ts"]);
    expect(two.pruneDir("/proj/vendor/a/node_modules")).toBe(false);
    expect(two.pruneDir("/proj/src/node_modules")).toBe(true);
    // Only where the folder can be on the pattern's path, not wherever its name appears.
    const deep = matcher(["src/{web,api}/fixtures/node_modules/pkg/**"]);
    // Each alternative is walked from its own fixed part.
    expect(deep.roots()).toEqual([
      { base: "/proj/src/web/fixtures/node_modules/pkg", depth: Infinity },
      { base: "/proj/src/api/fixtures/node_modules/pkg", depth: Infinity },
    ]);
    expect(deep.pruneDir("/proj/src/node_modules")).toBe(true);
    expect(deep.pruneDir("/proj/src/web/node_modules")).toBe(true);
    expect(deep.pruneDir("/proj/src/web/fixtures/node_modules/pkg/node_modules")).toBe(true);
    // A group may hold `/`.
    const slash = matcher(["{src/**,node_modules/**}/*.ts"]);
    expect(slash.roots()).toEqual([
      { base: "/proj/src", depth: Infinity },
      { base: "/proj/node_modules", depth: Infinity },
    ]);
    expect(slash.pruneDir("/proj/node_modules")).toBe(false);
    expect(slash.pruneDir("/proj/node_modules/pkg/node_modules")).toBe(true);
    expect(slash.classify("/proj/node_modules/pkg/a.ts", "walk")).toBe("watch");
    expect(
      matcher(["src/*.ts", "src/x/node_modules/*.js"]).pruneDir("/proj/src/node_modules"),
    ).toBe(true);
  });

  // Without the memo this takes more than 10^10 steps.
  test("pruneDir answers at once for an include with many `**`", () => {
    const stars = "**/a*/".repeat(20);
    const folders = "ab/".repeat(40);
    expect(matcher([`${stars}x/*.ts`]).pruneDir(`/proj/${folders}node_modules`)).toBe(true);
    const named = matcher([`${stars}node_modules/*.ts`]);
    expect(named.pruneDir(`/proj/${folders}node_modules`)).toBe(false);
  });

  test("pruneDir keeps a folder when an exclude spares some of its children", () => {
    const m = matcher(["**/*.ts"], ["dir/!(keep)"]);
    expect(m.pruneDir("/proj/dir")).toBe(false);
    expect(m.pruneDir("/proj/dir/keep")).toBe(false);
    expect(m.pruneDir("/proj/dir/other")).toBe(true);
    expect(matcher(["**/*.ts"], ["dir/*"]).pruneDir("/proj/dir")).toBe(false);
    expect(matcher(["**/*.ts"], ["dir/**"]).pruneDir("/proj/dir")).toBe(true);
  });

  test("expandBraces", () => {
    expect(expandBraces("a/{b,c/d}/e", false)).toEqual(["a/b/e", "a/c/d/e"]);
    expect(expandBraces("{a,{b,c}}x", false)).toEqual(["ax", "bx", "cx"]);
    expect(expandBraces("{a,b}{c,d}", false)).toEqual(["ac", "ad", "bc", "bd"]);
    expect(expandBraces("x{1..3}/{a,b}", false)).toEqual(["x{1..3}/a", "x{1..3}/b"]);
    expect(expandBraces("\\{a,b}", false)).toEqual(["\\{a,b}"]);
    expect(expandBraces("src\\{a,b}", true)).toEqual(["src\\a", "src\\b"]);
  });

  // Without the limit the second one takes 2^40 steps.
  test("a glob whose braces stand for too many patterns is an error", () => {
    const groups = (n: number) => Array(n).fill("{a,b}").join("/");
    expect(expandBraces(groups(12), false)).toHaveLength(4096);
    expect(() => expandBraces(groups(40), false)).toThrow(/more than 4096 patterns/);
    // Node.js would expand the groups of an exclude too, for the first file.
    expect(() => matcher([`${groups(40)}/*.ts`])).toThrow(/more than 4096 patterns/);
    expect(() => matcher([], [`${groups(40)}/*.ts`])).toThrow(/more than 4096 patterns/);
  });

  test("an include with many alternatives is walked from each of its fixed parts, once", () => {
    const [langs, files] = ["{en,fr,de,es,it,nl,pt,ja,zh}", "{a,b,c,d,e,f,g,h}.json"];
    const m = matcher([`{src/**,node_modules/**}/locales/${langs}/${files}`]);
    expect(m.roots()).toEqual([
      { base: "/proj/src", depth: Infinity },
      { base: "/proj/node_modules", depth: Infinity },
    ]);
    expect(m.pruneDir("/proj/node_modules")).toBe(false);
    expect(m.pruneDir("/proj/src/node_modules")).toBe(true);
    expect(m.classify("/proj/src/a/b/c/d/e/locales/zh/h.json", "walk")).toBe("watch");
    // The deepest of the patterns that share a fixed part.
    expect(matcher(["src/{*.ts,*/*.ts,*.js}"]).roots()).toEqual([{ base: "/proj/src", depth: 2 }]);
  });

  test("an empty alternative does not turn a relative include into an absolute one", () => {
    const langs = "{,en,fr,de,es,it,nl,pt,ja,zh}";
    const files = "{common,home,auth,errors,settings,profile,cart,checkout}.json";
    const m = matcher([`${langs}/**/${files}`]);
    expect(m.roots()).toHaveLength(9);
    expect(m.roots()[0]).toEqual({ base: "/proj/en", depth: Infinity });
    // Node.js matches no file by the empty one, so there is nothing to walk for it.
    expect(m.classify("/proj/a/home.json", "walk")).toBe("default-ignore");
    expect(m.classify("/proj/en/a/home.json", "walk")).toBe("watch");
    expect(matcher(["{,en}/*.json"]).roots()).toEqual([{ base: "/proj/en", depth: 1 }]);
    const win = (include: string) =>
      makeMatcher({ cwd: "C:\\proj", include: [include], exclude: [], platform: "win32" }).roots();
    expect(win("{,en}/**/*.json")).toEqual([{ base: "C:\\proj\\en", depth: Infinity }]);
    // An absolute include keeps it.
    expect(matcher(["/{,data}/*.json"]).roots()).toEqual([
      { base: "/", depth: 1 },
      { base: "/data", depth: 1 },
    ]);
    // In the middle it is no folder of its own.
    const middle = matcher(["**/{,x}/node_modules/*.js"]);
    expect(middle.pruneDir("/proj/a/node_modules")).toBe(false);
    expect(middle.classify("/proj/a/node_modules/x.js", "walk")).toBe("watch");
  });

  test("pruneDir with **/dist/**", () => {
    const m = matcher(["**/*.js"], ["**/dist/**"]);
    expect(m.pruneDir("/proj/dist")).toBe(true);
    expect(m.pruneDir("/proj/packages/a/dist")).toBe(true);
    expect(m.pruneDir("/proj/distant")).toBe(false);
    expect(m.pruneDir("/proj/src")).toBe(false);
  });

  test("glob characters in cwd are not glob syntax", () => {
    for (const cwd of ["/x/proj [2024]", "/x/a{b,c}", "/x/p@(1)"]) {
      const m = makeMatcher({
        cwd,
        include: ["config/*.json", "./src/**"],
        exclude: ["**/*.test.ts", "../shared/*.ts"],
        platform: "linux",
        isDir: () => false,
      });
      expect(m.classify(`${cwd}/config/a.json`, "walk"), cwd).toBe("watch");
      expect(m.classify(`${cwd}/src/a.ts`, "walk"), cwd).toBe("watch");
      expect(m.classify(`${cwd}/src/a.test.ts`, "graph"), cwd).toBe("exclude");
      expect(m.classify("/x/shared/a.ts", "graph"), cwd).toBe("exclude");
      // `**` does not reach out of cwd.
      expect(m.classify("/elsewhere/a.test.ts", "graph"), cwd).toBe("watch");
      expect(m.roots()[0], cwd).toEqual({ base: `${cwd}/config`, depth: 1 });
    }
  });

  test("an absolute glob with a glob first starts at the root", () => {
    const m = matcher(["/*.json", "/**/.storybook/*.ts"]);
    expect(m.roots()).toEqual([
      { base: "/", depth: 1 },
      { base: "/", depth: Infinity },
    ]);
    expect(m.classify("/a.json", "walk")).toBe("watch");
    expect(m.pruneDir("/app/.storybook")).toBe(false);
    expect(m.pruneDir("/app/.git")).toBe(true);
    const win = makeMatcher({
      cwd: "C:\\proj",
      include: ["D:/*.json"],
      exclude: [],
      platform: "win32",
      isDir: () => false,
    });
    expect(win.roots()).toEqual([{ base: "D:\\", depth: 1 }]);
    // No drive: cwd's drive.
    const noDrive = makeMatcher({
      cwd: "C:\\proj",
      include: ["/*.json", "\\etc\\app.conf"],
      exclude: ["/skip.json"],
      platform: "win32",
      isDir: () => false,
    });
    expect(noDrive.roots()[0]).toEqual({ base: "C:\\", depth: 1 });
    expect(noDrive.classify("C:\\a.json", "walk")).toBe("watch");
    expect(noDrive.classify("C:\\skip.json", "walk")).toBe("exclude");
    expect(noDrive.classify("C:\\etc\\app.conf", "walk")).toBe("watch");
    expect(noDrive.literals()).toEqual(["C:\\etc\\app.conf"]);
    // Drive-relative: from cwd when cwd is on that drive.
    const driveRel = makeMatcher({
      cwd: "C:\\proj",
      include: ["C:src/*.ts"],
      exclude: [],
      platform: "win32",
      isDir: () => false,
    });
    expect(driveRel.roots()).toEqual([{ base: "C:\\proj\\src", depth: 1 }]);
    expect(driveRel.classify("C:\\proj\\src\\a.ts", "walk")).toBe("watch");
  });

  test("@ + ! ( ) are glob syntax only as an extglob", () => {
    const scoped = new Set(["/proj/node_modules/@org/lib", "/proj/src/routes/(app)"]);
    const m = makeMatcher({
      cwd: CWD,
      include: ["node_modules/@org/lib", "node_modules/@scope/pkg/**", "src/routes/(app)"],
      exclude: ["src/@gen", "src/!(keep).js", "@(a|b)/**"],
      platform: "linux",
      isDir: (p) => scoped.has(p),
    });
    expect(m.roots()).toEqual([
      { base: "/proj/node_modules/@org/lib", depth: Infinity },
      { base: "/proj/node_modules/@scope/pkg", depth: Infinity },
      { base: "/proj/src/routes/(app)", depth: Infinity },
    ]);
    expect(m.classify("/proj/node_modules/@org/lib/index.js", "walk")).toBe("watch");
    expect(m.classify("/proj/node_modules/@org/lib/index.js", "graph")).toBe("watch");
    expect(m.classify("/proj/node_modules/@scope/pkg/a/b.js", "walk")).toBe("watch");
    expect(m.classify("/proj/src/routes/(app)/page.ts", "walk")).toBe("watch");
    expect(m.classify("/proj/src/@gen/x.ts", "graph")).toBe("exclude");
    // Extglobs still work.
    expect(m.classify("/proj/src/other.js", "graph")).toBe("exclude");
    expect(m.classify("/proj/src/keep.js", "graph")).toBe("watch");
    expect(m.classify("/proj/a/x.ts", "graph")).toBe("exclude");
    expect(m.classify("/proj/c/x.ts", "graph")).toBe("watch");
  });

  test("win32: \\ and case", () => {
    const m = makeMatcher({
      cwd: "C:\\Proj",
      include: ["Config\\*.JSON"],
      exclude: ["src/**/*.Test.ts"],
      platform: "win32",
      isDir: () => false,
    });
    expect(m.classify("c:\\proj\\config\\a.json", "walk")).toBe("watch");
    expect(m.classify("C:\\PROJ\\SRC\\deep\\A.TEST.TS", "graph")).toBe("exclude");
    expect(m.classify("C:\\Proj\\node_modules\\x\\i.js", "graph")).toBe("default-ignore");
    expect(m.roots()).toEqual([{ base: "C:\\Proj\\Config", depth: 1 }]);
  });
});
