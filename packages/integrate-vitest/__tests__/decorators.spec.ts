import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, test } from "vitest";

/**
 * As in `tsc`, a file's tsconfig picks the decorator semantics: legacy ones with
 * `experimentalDecorators`, standard (TC39) ones without it or without a tsconfig. No
 * Node.js release parses decorators or `accessor` fields, so both are always lowered.
 */

const CORE = fileURLToPath(new URL("../../core", import.meta.url));

// A standard class decorator gets a context as its second argument, a legacy one only the
// class. Plain JavaScript, so that the same source runs as `.ts` and `.js`.
const DECORATED = [
  "const seen = [];",
  "function logged(...args) {",
  '  seen.push(args[1] === undefined ? "legacy" : `standard ${args[1].kind} ${args[1].name}`);',
  "}",
  "@logged",
  "class Service {}",
  "console.log(`${seen.join()}:${new Service().constructor.name}`);",
].join("\n");
const STANDARD = "standard class Service:Service";
const LEGACY = "legacy:Service";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) {
    rmSync(root, { force: true, recursive: true });
  }
});

function run(files: Record<string, string>, entry: string, env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), "oxc-node-decorators-"));
  roots.push(root);
  for (const [name, contents] of Object.entries(files)) {
    const path = join(root, name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, contents);
  }
  mkdirSync(join(root, "node_modules", "@oxc-node"), { recursive: true });
  symlinkSync(
    CORE,
    join(root, "node_modules", "@oxc-node", "core"),
    // `junction` is the only link type Windows allows without elevated privileges.
    process.platform === "win32" ? "junction" : "dir",
  );
  return spawnSync(process.execPath, ["--import", "@oxc-node/core/register", entry], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, NODE_OPTIONS: undefined, OXC_LOG: undefined, DEBUG: undefined, ...env },
    timeout: 30_000,
  });
}

describe("standard decorators", () => {
  test.each([
    ["no tsconfig", {}],
    ["a tsconfig without experimentalDecorators", { "tsconfig.json": "{}" }],
    [
      "experimentalDecorators: false",
      { "tsconfig.json": JSON.stringify({ compilerOptions: { experimentalDecorators: false } }) },
    ],
  ])("run with %s", (_, extra) => {
    for (const [entry, pkg] of [
      ["./main.ts", { type: "module" }],
      ["./main.ts", {}],
      ["./main.mts", {}],
      ["./main.cts", {}],
      ["./main.js", { type: "module" }],
    ] as const) {
      const result = run(
        { ...extra, "package.json": JSON.stringify(pkg), [entry.slice(2)]: DECORATED },
        entry,
      );
      const label = `${entry} ${JSON.stringify(pkg)}`;
      expect(result.status, `${label}\n${result.stderr}`).toBe(0);
      expect(result.stdout.trim(), label).toBe(STANDARD);
    }
  });

  // Covers every kind of decorated element, `addInitializer`, `context.metadata`, class
  // replacement and undecorated `accessor` fields. EXPECTED is what `tsc` 7.0.2 with
  // `target: ES2022` emits code for, under both values of `useDefineForClassFields`.
  const EVERY_KIND = `(Symbol as any).metadata ??= Symbol.for("Symbol.metadata");
const log: string[] = [];
const say = (line: string) => log.push(line);
function trace(_value: unknown, context: any): any {
  say(\`\${context.kind} \${String(context.name)} static=\${context.static} private=\${context.private}\`);
}
function plusOne(_value: undefined, _context: ClassFieldDecoratorContext) {
  return (initial: number) => initial + 1;
}
function shout(method: (this: any, name: string) => string, _context: ClassMethodDecoratorContext) {
  return function (this: any, name: string) {
    return method.call(this, name).toUpperCase();
  };
}
function clamp(target: any, _context: ClassAccessorDecoratorContext): any {
  return {
    get: target.get,
    set(this: any, value: number) { target.set.call(this, Math.min(value, 10)); },
    init: (value: number) => Math.min(value, 10),
  };
}
function bound(_value: unknown, context: ClassMethodDecoratorContext) {
  context.addInitializer(function (this: any) { this[context.name] = this[context.name].bind(this); });
}
function meta(_value: unknown, context: any) {
  (context.metadata.keys ??= []).push(String(context.name));
}
function tag<T extends new (...args: any[]) => object>(target: T, context: ClassDecoratorContext<T>) {
  context.addInitializer(function (this: any) { say(\`init replaced=\${this !== target}\`); });
  return class extends target { tagged = true; };
}
@tag
class Service {
  @trace static count = 1;
  @trace #secret = 41;
  @plusOne value: number = 1;
  @trace untouched?: string;
  @clamp accessor level = 99;
  accessor plain = "p";
  static self = Service;
  label = "svc";
  @shout greet(name: string) { return \`hi \${name}\`; }
  @bound @meta who() { return this.label; }
  @trace get secret() { return this.#secret; }
  @trace set secret(value: number) { this.#secret = value; }
}
const service = new Service() as any;
say(\`value=\${service.value} level=\${service.level} plain=\${service.plain} tagged=\${service.tagged}\`);
service.level = 50;
service.secret = 7;
say(\`level=\${service.level} secret=\${service.secret} greet=\${service.greet("bob")}\`);
const { who } = service;
say(\`who=\${who()} self=\${Service.self === Service} metadata=\${(Service as any)[(Symbol as any).metadata].keys}\`);
say(\`own untouched=\${Object.hasOwn(service, "untouched")}\`);
const Anonymous = @trace class {};
say(\`anonymous=\${Anonymous.name}\`);
console.log(log.join("\\n"));
export {};
`;
  const EXPECTED = [
    "getter secret static=false private=false",
    "setter secret static=false private=false",
    "field count static=true private=false",
    "field #secret static=false private=true",
    "field untouched static=false private=false",
    "init replaced=true",
    "value=2 level=10 plain=p tagged=true",
    "level=10 secret=7 greet=HI BOB",
    "who=svc self=true metadata=who",
    "own untouched=true",
    "class Anonymous static=undefined private=undefined",
    "anonymous=Anonymous",
  ];

  test.each([true, false])(
    "every kind runs as tsc compiles it with useDefineForClassFields: %s",
    (useDefineForClassFields) => {
      const result = run(
        {
          "package.json": JSON.stringify({ type: "module" }),
          "tsconfig.json": JSON.stringify({
            compilerOptions: { target: "ES2022", useDefineForClassFields },
          }),
          "main.ts": EVERY_KIND,
        },
        "./main.ts",
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual(EXPECTED);
    },
  );

  test("an accessor field runs in a file without decorators", () => {
    const result = run(
      {
        "package.json": JSON.stringify({ type: "module" }),
        "main.ts": [
          "class Box { accessor size = 1; static accessor count = 2; }",
          "const box = new Box();",
          "box.size += 1;",
          'console.log(`size=${box.size} count=${Box.count} own=${Object.hasOwn(box, "size")}`);',
        ].join("\n"),
      },
      "./main.ts",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe("size=2 count=2 own=false");
  });

  test("an undecorated class beside a decorated one stays native", () => {
    const result = run(
      {
        "package.json": JSON.stringify({ type: "module" }),
        "main.ts": [
          DECORATED,
          "class Plain { #step = 1; get step() { return this.#step; } }",
          'console.log("native:" + Plain.toString().includes("#step = 1"));',
        ].join("\n"),
      },
      "./main.ts",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual([STANDARD, "native:true"]);
  });

  // The lowering turns `class A {}` into a binding that is assigned again, so the exports
  // must see the decorated class however the file is compiled.
  const REPLACED = [
    "function replace(_target: any, context: ClassDecoratorContext): any {",
    "  return { [context.name!]: class { static replaced = true; } }[context.name!];",
    "}",
    "export @replace class Before {}",
    "@replace export class After {}",
    "@replace class Listed {}",
    "export { Listed as Renamed };",
    "export default @replace class Default {}",
  ].join("\n");
  const PRINT =
    "console.log([m.Before, m.After, m.Renamed, m.default].map((c: any) => `${c.name}=${c.replaced}`).join());";
  const REPLACED_EXPORTS = "Before=true,After=true,Listed=true,Default=true";

  test.each([
    ["an ES module", { type: "module" }, 'import * as m from "./lib.ts";'],
    // Without a `"type"`, `lib.ts` runs as an ES module, whatever the tsconfig's `module`.
    // Below Node.js 26.2 the main thread transforms it and the hook thread resolves the
    // helpers it imports.
    ["an ES module loaded by require()", {}, 'const m = require("./lib.ts");'],
    [
      "a file compiled to CommonJS",
      { type: "commonjs" },
      'import m = require("./lib.ts");\nif (typeof require !== "function") throw new Error("ES module");',
    ],
    [
      "the importer",
      { type: "module" },
      'import { createImporter } from "@oxc-node/core/importer";\n' +
        'const m = await createImporter(import.meta.url).import<any>("./lib.ts");',
    ],
  ])("%s exports the class a decorator returns", (_, pkg, load) => {
    const result = run(
      {
        "package.json": JSON.stringify(pkg),
        "tsconfig.json": JSON.stringify({ compilerOptions: { module: "nodenext" } }),
        "lib.ts": REPLACED,
        "main.ts": `${load}\n${PRINT}`,
      },
      "./main.ts",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(REPLACED_EXPORTS);
  });

  // `tsc` declares a field for a parameter property ahead of the other fields, and assigns
  // it after their initializers. A decorator on the class must not change that.
  test.each([
    [
      "is an own field that hides an inherited getter",
      `class UserEvent extends Event {
        constructor(public type: string) {
          super(type);
        }
      }
      console.log(new UserEvent("login").type);`,
      "login",
    ],
    [
      "is assigned after the field initializers",
      `class User {
        greeting = this.greet();
        constructor(public name: string, protected readonly age = 7, plain = 1) {
          this.name += plain;
        }
        greet() { return "hi " + this.name; }
      }
      const user = new User("bob");
      console.log(user.greeting, JSON.stringify(user));`,
      'hi undefined {"name":"bob1","age":7,"greeting":"hi undefined"}',
    ],
  ])("a parameter property of a decorated class %s", (_, source, expected) => {
    for (const decorated of [
      source,
      `@trace ${source}`,
      source.replace("constructor(", "@trace traced() {}\n        constructor("),
    ]) {
      const result = run(
        {
          "package.json": JSON.stringify({ type: "module" }),
          "tsconfig.json": JSON.stringify({ compilerOptions: { target: "ES2022" } }),
          "main.ts": `function trace(_value: unknown, _context: DecoratorContext) {}\n${decorated}`,
        },
        "./main.ts",
      );
      expect(result.status, `${decorated}\n${result.stderr}`).toBe(0);
      expect(result.stdout.trim(), decorated).toBe(expected);
    }
  });

  // The callback a method decorator passes to `addInitializer` runs ahead of every field.
  // `tsc` assigns a parameter property between the two under assignment semantics, and
  // after the fields under define semantics, where the own field hides the accessor.
  const observed = (service: string) => `const updates: string[] = [];
function observe(_method: unknown, context: ClassMethodDecoratorContext | ClassGetterDecoratorContext) {
  context.addInitializer(function (this: any) {
    let value: unknown;
    Object.defineProperty(this, "id", {
      configurable: true,
      get: () => value,
      set(next) { value = next; updates.push("updated " + next); },
    });
  });
}
class Service {
  snapshot = this.id;
  ${service}
  @observe refresh() {}
}
class Base { constructor(protected base = "base") {} }
class Derived extends Base {
  snapshot = this.id + this.#suffix();
  #mark = "!";
  constructor(readonly id: string, private other = "other") {
    const before = "before";
    super();
    updates.push(before, this.base, this.other, this.#mark);
  }
  #suffix() { return "?"; }
  @observe get refresh() { return 1; }
}
for (const create of [() => new Service(42), () => new Derived("a")]) {
  const service = create();
  console.log([...updates.splice(0), service.id, service.snapshot].join());
}
`;

  describe.each([
    ["an empty constructor", "constructor(public id: number) {}"],
    // oxc declares a temporary variable at the start of the constructor.
    ["a private field update", "#count = 0; constructor(public id: number) { this.#count++; }"],
    // Where Node.js has no `using`, oxc wraps the constructor's body in a `try` block.
    [
      "a using declaration",
      "constructor(public id: number) { using scope = { [Symbol.dispose]() {} }; }",
    ],
  ])("a method decorator's initializer, with %s", (_, service) => {
    test.each([
      [
        "before parameter properties are assigned, by target",
        { target: "ES2020" },
        ["updated 42,42,42", "updated a,before,base,other,!,a,a?"],
      ],
      [
        "before parameter properties are assigned, by option",
        { target: "ES2022", useDefineForClassFields: false },
        ["updated 42,42,42", "updated a,before,base,other,!,a,a?"],
      ],
      [
        "before the fields that hide its accessor",
        { target: "ES2022" },
        ["42,", "before,base,other,!,a,undefined?"],
      ],
    ])("runs %s", (_, compilerOptions, expected) => {
      const result = run(
        {
          "package.json": JSON.stringify({ type: "module" }),
          "tsconfig.json": JSON.stringify({ compilerOptions }),
          "main.ts": observed(service),
        },
        "./main.ts",
      );
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout.trim().split("\n")).toEqual(expected);
    });
  });

  test("a parameter decorator fails and names experimentalDecorators", () => {
    // Standard decorators have no parameter form: `tsc` reports TS1206.
    const result = run(
      {
        "package.json": JSON.stringify({ type: "module" }),
        "main.ts":
          "function inject(..._args: any[]) {}\n" +
          "class Service { constructor(@inject dep: string) {} }\n" +
          "console.log(Service.name);\n",
      },
      "./main.ts",
    );
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Failed to transform");
    expect(result.stderr).toContain("Decorators are not valid here.");
    expect(result.stderr).toContain("Parameter decorators require `experimentalDecorators`");
  });
});

test("a decorator with experimentalDecorators is a legacy one", () => {
  const result = run(
    {
      "package.json": JSON.stringify({ type: "module" }),
      "tsconfig.json": JSON.stringify({ compilerOptions: { experimentalDecorators: true } }),
      "main.ts": DECORATED,
    },
    "./main.ts",
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe(LEGACY);
});

test("an @ outside a decorator is left alone", () => {
  const result = run(
    {
      "package.json": JSON.stringify({ type: "module" }),
      "main.ts": '/** @deprecated */\nclass A {}\nconsole.log("ran:" + "a@b".length, A.name);\n',
    },
    "./main.ts",
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("ran:3 A");
});

test("a decorator on an ambient declaration is erased with it", () => {
  const result = run(
    {
      "package.json": JSON.stringify({ type: "module" }),
      "main.ts":
        "declare function dec(...args: unknown[]): any;\n" +
        "@dec declare class A { @dec x: string }\n" +
        'console.log("ran:ambient");\n',
    },
    "./main.ts",
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("ran:ambient");
});

test.each([
  ["matched by include", { include: ["*.js"] }, {}, STANDARD],
  [
    "matched by include with allowJs",
    { include: ["*.js"], compilerOptions: { allowJs: true } },
    {},
    LEGACY,
  ],
  ["listed in files", { files: ["main.js"] }, {}, LEGACY],
  ["run with an explicit tsconfig", {}, { OXC_TSCONFIG_PATH: "tsconfig.json" }, LEGACY],
])(
  "experimentalDecorators and a JavaScript file %s",
  (_, { compilerOptions, ...rest }: any, env, expected) => {
    const result = run(
      {
        "package.json": JSON.stringify({ type: "module" }),
        "tsconfig.json": JSON.stringify({
          ...rest,
          compilerOptions: { experimentalDecorators: true, ...compilerOptions },
        }),
        "main.js": DECORATED,
      },
      "./main.js",
      env,
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim()).toBe(expected);
  },
);

test("a declaration file is erased whole, decorators included", () => {
  const result = run(
    {
      "package.json": JSON.stringify({ type: "module" }),
      "types.d.ts": "declare function dec(...args: unknown[]): any;\nexport @dec class A {}\n",
      "main.ts": 'import "./types.d.ts";\nconsole.log("ran:dts");\n',
    },
    "./main.ts",
  );
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout.trim()).toBe("ran:dts");
});

describe("emitDecoratorMetadata follows strictNullChecks like tsc (issue #927)", () => {
  // `tsc` resolves `strictNullChecks` as `strictNullChecks ?? strict`, and TypeScript 6
  // and later default `strict` to `true`. With null checks on, `T | null` and
  // `T | undefined` are recorded as `Object`; with them off, `null`/`undefined` drop out
  // of the union and `T` itself is recorded. Each row's expectation is what `tsc` 7.0.2
  // emits for that tsconfig. A member's decorators run bottom-up, as `tsc`'s `__decorate`
  // applies them, so a method records `design:returntype` first.
  const ENTRY = [
    "// A stand-in for reflect-metadata: print each value as it is recorded.",
    "(Reflect as any).metadata = (key: string, value: any) => (_target: object, prop: string) => {",
    '  const name = Array.isArray(value) ? `[${value.map((v) => v.name).join(",")}]` : value.name;',
    "  console.log(`${prop} ${key}=${name}`);",
    "};",
    "function Dec(): any {",
    "  return () => {};",
    "}",
    "class Entity {",
    "  @Dec() name: string | null = null;",
    "  @Dec() count: number | undefined;",
    "  @Dec() find(id: string | undefined): string | null {",
    "    return id ?? null;",
    "  }",
    "}",
    "console.log(`ran:${Entity.name}`);",
  ].join("\n");

  const NULLABLE = [
    "name design:type=Object",
    "count design:type=Object",
    "find design:returntype=Object",
    "find design:paramtypes=[Object]",
    "find design:type=Function",
    "ran:Entity",
  ];
  const STRIPPED = [
    "name design:type=String",
    "count design:type=Number",
    "find design:returntype=String",
    "find design:paramtypes=[String]",
    "find design:type=Function",
    "ran:Entity",
  ];

  const DECORATORS = { experimentalDecorators: true, emitDecoratorMetadata: true };

  test.each([
    ["strict alone", { strict: true }, {}, NULLABLE],
    ["strict with strictNullChecks", { strict: true, strictNullChecks: true }, {}, NULLABLE],
    ["neither flag (TypeScript 6+ defaults strict to true)", {}, {}, NULLABLE],
    ["strict: false", { strict: false }, {}, STRIPPED],
    [
      "strictNullChecks: false over strict",
      { strict: true, strictNullChecks: false },
      {},
      STRIPPED,
    ],
    [
      "strictNullChecks over strict: false",
      { strict: false, strictNullChecks: true },
      {},
      NULLABLE,
    ],
    [
      "a child strictNullChecks: false over a base strict",
      { strictNullChecks: false },
      { strict: true },
      STRIPPED,
    ],
    [
      "a base strictNullChecks: false over a child strict",
      { strict: true },
      { strictNullChecks: false },
      STRIPPED,
    ],
    ["strict: false inherited from a base", {}, { strict: false }, STRIPPED],
  ] as const)("%s", (_, compilerOptions, baseCompilerOptions, expected) => {
    const extendsBase = Object.keys(baseCompilerOptions).length > 0;
    const result = run(
      {
        "package.json": JSON.stringify({ type: "module" }),
        ...(extendsBase && {
          "tsconfig.base.json": JSON.stringify({ compilerOptions: baseCompilerOptions }),
        }),
        "tsconfig.json": JSON.stringify({
          ...(extendsBase && { extends: "./tsconfig.base.json" }),
          compilerOptions: { ...DECORATORS, ...compilerOptions },
        }),
        "main.ts": ENTRY,
      },
      "./main.ts",
    );
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout.trim().split("\n")).toEqual(expected);
  });
});
