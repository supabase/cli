import { describe, expect, test } from "vitest";
import { BunServices } from "@effect/platform-bun";
import { Effect, Exit, FileSystem, Option, Path, Predicate, type PlatformError } from "effect";
import { fileURLToPath } from "node:url";
import { parseAst } from "vite";
import packageJson from "../package.json" with { type: "json" };
import { deprecatedEffectIoNames } from "./deprecated-effect-io-names.ts";

function runPlatform<A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.provide(BunServices.layer)));
}

const { dirname, join, sep } = await runPlatform(Effect.service(Path.Path));

// Enforces the import rules in `packages/config/AGENTS.md`'s "Monorepo import rule" by parsing
// each file's import/export specifiers, so a mention in a comment or string never counts.
const srcDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(srcDir, "..", "..", "..");

const configPackageName = "@supabase/config";
const exportKeys = Object.keys(packageJson.exports).filter(
  (key) => key !== "./internal" && !key.endsWith(".json"),
);
const specifierOf = (key: string) => `${configPackageName}${key.slice(1)}`;
const effectSpecifiers: ReadonlySet<string> = new Set(
  exportKeys.filter((key) => key.startsWith("./effect")).map(specifierOf),
);
const plainSpecifiers: ReadonlySet<string> = new Set(
  exportKeys.filter((key) => !key.startsWith("./effect")).map(specifierOf),
);
const plainIoSpecifier = `${configPackageName}/io`;
const effectCoreSpecifier = `${configPackageName}/effect`;
const internalSpecifier = `${configPackageName}/internal`;
const deepImportPrefix = `${configPackageName}/src/`;
const allowedInternalConsumerPrefix = `${join(repoRoot, "apps", "cli")}${sep}`;

const isConfigSpecifier = (specifier: string) =>
  specifier === configPackageName || specifier.startsWith(`${configPackageName}/`);

const mockingMethods: ReadonlySet<string> = new Set(["mock", "doMock", "importActual"]);

interface ConfigImport {
  readonly specifier: string;
  readonly names: ReadonlyArray<string>;
  readonly namespace: boolean;
}

const stringValue = (node: unknown): string | undefined =>
  Predicate.isObject(node) && node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;

const bindingName = (node: unknown): string | undefined =>
  Predicate.isObject(node) && typeof node.name === "string" ? node.name : stringValue(node);

const importedNames = (specifiers: unknown): ReadonlyArray<string> =>
  Array.isArray(specifiers)
    ? specifiers.flatMap((specifier): ReadonlyArray<string> => {
        if (!Predicate.isObject(specifier)) {
          return [];
        }
        if (specifier.type === "ImportNamespaceSpecifier") {
          return [];
        }
        const name = bindingName(specifier.imported ?? specifier.local);
        return name === undefined ? [] : [name];
      })
    : [];

const qualifierNames = (qualifier: unknown): ReadonlyArray<string> => {
  let current = qualifier;
  while (Predicate.isObject(current) && current.type === "TSQualifiedName") {
    current = current.left;
  }
  const name = bindingName(current);
  return name === undefined ? [] : [name];
};

const requiredSpecifier = (node: Record<string, unknown>): string | undefined =>
  Predicate.isObject(node.callee) &&
  node.callee.type === "Identifier" &&
  node.callee.name === "require" &&
  Array.isArray(node.arguments)
    ? stringValue(node.arguments[0])
    : undefined;

const mockedSpecifier = (node: Record<string, unknown>): string | undefined => {
  const callee = node.callee;
  if (
    !Predicate.isObject(callee) ||
    !Predicate.isObject(callee.object) ||
    callee.object.name !== "vi" ||
    !Predicate.isObject(callee.property) ||
    typeof callee.property.name !== "string" ||
    !mockingMethods.has(callee.property.name) ||
    !Array.isArray(node.arguments)
  ) {
    return undefined;
  }
  return stringValue(node.arguments[0]);
};

function extractConfigImports(file: string, source: string): ReadonlyArray<ConfigImport> {
  const program = parseAst(source, { lang: file.endsWith(".tsx") ? "tsx" : "ts" }, file);
  const found: ConfigImport[] = [];

  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!Predicate.isObject(node)) {
      return;
    }
    const specifier =
      node.type === "ImportDeclaration" ||
      node.type === "ExportNamedDeclaration" ||
      node.type === "ExportAllDeclaration" ||
      node.type === "ImportExpression" ||
      node.type === "TSImportType"
        ? stringValue(node.source)
        : node.type === "CallExpression"
          ? (mockedSpecifier(node) ?? requiredSpecifier(node))
          : node.type === "TSExternalModuleReference"
            ? stringValue(node.expression)
            : undefined;
    if (specifier !== undefined && isConfigSpecifier(specifier)) {
      found.push({
        specifier,
        names:
          node.type === "TSImportType"
            ? qualifierNames(node.qualifier)
            : importedNames(node.specifiers),
        namespace:
          node.type === "ExportAllDeclaration" ||
          node.type === "ImportExpression" ||
          (Array.isArray(node.specifiers) &&
            node.specifiers.some(
              (entry) => Predicate.isObject(entry) && entry.type === "ImportNamespaceSpecifier",
            )),
      });
    }
    Object.values(node).forEach(visit);
  };
  visit(program);

  return found;
}

function contractViolations(file: string, imports: ReadonlyArray<ConfigImport>): string[] {
  const violations: string[] = [];
  const specifiers = new Set(imports.map((entry) => entry.specifier));

  if (specifiers.has(plainIoSpecifier)) {
    violations.push(
      `${file}: imports ${plainIoSpecifier}, reserved for consumers outside this monorepo`,
    );
  }
  for (const specifier of specifiers) {
    if (specifier.startsWith(deepImportPrefix)) {
      violations.push(`${file}: deep-imports ${specifier}`);
    }
  }
  if (specifiers.has(internalSpecifier) && !file.startsWith(allowedInternalConsumerPrefix)) {
    violations.push(`${file}: imports ${internalSpecifier} from outside apps/cli/`);
  }
  if (
    [...specifiers].some((s) => plainSpecifiers.has(s)) &&
    [...specifiers].some((s) => effectSpecifiers.has(s))
  ) {
    violations.push(
      `${file}: mixes plain and Effect entries (${[...specifiers].sort().join(", ")})`,
    );
  }
  for (const entry of imports) {
    if (entry.specifier === effectCoreSpecifier && entry.namespace) {
      violations.push(
        `${file}: namespace-imports or star-exports ${effectCoreSpecifier}, which can reach deprecated IO exports; import named exports`,
      );
    }
    const deprecated = entry.names.filter((name) => deprecatedEffectIoNames.has(name));
    if (entry.specifier === effectCoreSpecifier && deprecated.length > 0) {
      violations.push(
        `${file}: imports deprecated IO export(s) ${deprecated.join(", ")} from ${effectCoreSpecifier}; use ${effectCoreSpecifier}/io`,
      );
    }
  }

  return violations;
}

function violationsInSource(file: string, source: string): string[] {
  try {
    return contractViolations(file, extractConfigImports(file, source));
  } catch (error) {
    return [`${file}: could not be parsed (${error instanceof Error ? error.message : error})`];
  }
}

const EXCLUDED_DIR_NAMES = new Set(["node_modules", "dist", ".repos"]);
const thisPackageDir = join(srcDir, "..");

/* Entries deleted mid-walk by concurrently running tests are skipped, not failures. */
const orNoneIfNotFound = <A, R>(effect: Effect.Effect<A, PlatformError.PlatformError, R>) =>
  effect.pipe(
    Effect.map(Option.some),
    Effect.catchReason("PlatformError", "NotFound", () => Effect.succeedNone),
  );

const collectTsFiles: (
  dir: string,
  into: string[],
) => Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem> = Effect.fnUntraced(
  function* (dir, into) {
    const fs = yield* FileSystem.FileSystem;
    const names = yield* fs.readDirectory(dir);
    for (const name of names) {
      const fullPath = join(dir, name);
      /* Matches `Dirent` semantics: a symlink is neither a directory nor a file. */
      if (Exit.isSuccess(yield* Effect.exit(fs.readLink(fullPath)))) {
        continue;
      }
      const stat = yield* orNoneIfNotFound(fs.stat(fullPath));
      if (Option.isNone(stat)) {
        continue;
      }
      const info = stat.value;

      if (info.type === "Directory") {
        if (EXCLUDED_DIR_NAMES.has(name) || fullPath === thisPackageDir) {
          continue;
        }
        yield* orNoneIfNotFound(collectTsFiles(fullPath, into));
      } else if (info.type === "File" && (name.endsWith(".ts") || name.endsWith(".tsx"))) {
        into.push(fullPath);
      }
    }
  },
);

const scanMonorepo = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const files: string[] = [];
  for (const workspaceRoot of ["apps", "packages"]) {
    yield* collectTsFiles(join(repoRoot, workspaceRoot), files);
  }

  const violations: string[] = [];
  for (const file of files.sort()) {
    const source = yield* orNoneIfNotFound(fs.readFileString(file));
    if (Option.isSome(source) && source.value.includes(configPackageName)) {
      violations.push(...violationsInSource(file, source.value));
    }
  }
  return violations;
});

describe("extractConfigImports", () => {
  const extract = (source: string) => extractConfigImports("fixture.ts", source);

  test("reads static, type-only, re-export, dynamic and vi.mock specifiers with their names", () => {
    expect(
      extract(`
        import { type CliConfig, loadCliConfig as load } from "@supabase/config/effect";
        import type { ConfigChange } from "@supabase/config";
        export { diffProjectConfig } from "@supabase/config/convert";
        export * from "@supabase/config/io";
        import * as everything from "@supabase/config/effect";
        const mod = await import("@supabase/config/internal");
        type Options = import("@supabase/config/internal").InternalLoadCliConfigOptions;
        vi.mock("@supabase/config/effect/io");
      `),
    ).toEqual([
      {
        specifier: "@supabase/config/effect",
        names: ["CliConfig", "loadCliConfig"],
        namespace: false,
      },
      { specifier: "@supabase/config", names: ["ConfigChange"], namespace: false },
      { specifier: "@supabase/config/convert", names: ["diffProjectConfig"], namespace: false },
      { specifier: "@supabase/config/io", names: [], namespace: true },
      { specifier: "@supabase/config/effect", names: [], namespace: true },
      { specifier: "@supabase/config/internal", names: [], namespace: true },
      {
        specifier: "@supabase/config/internal",
        names: ["InternalLoadCliConfigOptions"],
        namespace: false,
      },
      { specifier: "@supabase/config/effect/io", names: [], namespace: false },
    ]);
  });

  test("ignores specifiers in comments, strings and other packages", () => {
    expect(
      extract(`
        // import { loadCliConfig } from "@supabase/config/effect";
        const text = 'import x from "@supabase/config/io"';
        import { Effect } from "effect";
        import { other } from "@supabase/api/effect";
        import { sibling } from "@supabase/config-extras";
      `),
    ).toEqual([]);
  });
});

describe("contractViolations", () => {
  const violationsFor = (file: string, imports: ConfigImport[]) =>
    contractViolations(file, imports);

  test("flags a file that imports both a plain and an Effect entry", () => {
    expect(
      violationsFor("a.ts", [
        { specifier: "@supabase/config", names: [], namespace: false },
        { specifier: "@supabase/config/effect/io", names: [], namespace: false },
      ]),
    ).toEqual([expect.stringContaining("mixes plain and Effect entries")]);
  });

  test("allows ./internal beside either flavour", () => {
    const internal = { specifier: "@supabase/config/internal", names: [], namespace: false };
    const file = `${allowedInternalConsumerPrefix}a.ts`;
    expect(
      violationsFor(file, [
        { specifier: "@supabase/config", names: [], namespace: false },
        internal,
      ]),
    ).toEqual([]);
    expect(
      violationsFor(file, [
        { specifier: "@supabase/config/effect", names: [], namespace: false },
        internal,
      ]),
    ).toEqual([]);
  });

  test("flags a deprecated IO export imported from ./effect but not from ./effect/io", () => {
    const deprecated = {
      specifier: "@supabase/config/effect",
      names: ["loadCliConfig"],
      namespace: false,
    };
    expect(violationsFor("a.ts", [deprecated])).toEqual([
      expect.stringContaining("deprecated IO export(s) loadCliConfig"),
    ]);
    expect(
      violationsFor("a.ts", [{ ...deprecated, specifier: "@supabase/config/effect/io" }]),
    ).toEqual([]);
  });

  test("flags a namespace import or star re-export of ./effect", () => {
    expect(
      violationsFor("a.ts", [{ specifier: "@supabase/config/effect", names: [], namespace: true }]),
    ).toEqual([expect.stringContaining("namespace-imports or star-exports")]);
  });

  test("flags a dynamic import of ./effect as a namespace import", () => {
    const imports = extractConfigImports(
      "a.ts",
      'const mod = await import("@supabase/config/effect");',
    );
    expect(contractViolations("a.ts", imports)).toEqual([
      expect.stringContaining("namespace-imports or star-exports"),
    ]);
  });

  test("flags an inline internal type import outside apps/cli", () => {
    const imports = extractConfigImports(
      "a.ts",
      'type Options = import("@supabase/config/internal").InternalLoadCliConfigOptions;',
    );
    expect(contractViolations("a.ts", imports)).toEqual([
      expect.stringContaining("imports @supabase/config/internal from outside apps/cli/"),
    ]);
  });

  test("flags the plain IO entry, deep imports and ./internal outside apps/cli", () => {
    expect(
      violationsFor("a.ts", [
        { specifier: "@supabase/config/io", names: [], namespace: false },
        { specifier: "@supabase/config/src/io.ts", names: [], namespace: false },
        { specifier: "@supabase/config/internal", names: [], namespace: false },
      ]),
    ).toHaveLength(3);
  });
});

describe("violationsInSource", () => {
  test("flags a deprecated name referenced through an inline import type", () => {
    expect(
      violationsInSource(
        "a.ts",
        'type Load = typeof import("@supabase/config/effect").loadCliConfig;',
      ),
    ).toEqual([expect.stringContaining("deprecated IO export(s) loadCliConfig")]);
  });

  test("allows a non-deprecated name referenced through an inline import type", () => {
    expect(
      violationsInSource("a.ts", 'type Config = import("@supabase/config/effect").CliConfig;'),
    ).toEqual([]);
  });

  test("flags a direct require of the plain IO entry", () => {
    expect(violationsInSource("a.ts", 'const io = require("@supabase/config/io");')).toEqual([
      expect.stringContaining("imports @supabase/config/io"),
    ]);
  });

  test("flags an import-equals require of the plain IO entry", () => {
    expect(violationsInSource("a.ts", 'import io = require("@supabase/config/io");')).toEqual([
      expect.stringContaining("imports @supabase/config/io"),
    ]);
  });

  test("reports a file that fails to parse instead of throwing", () => {
    expect(violationsInSource("broken.ts", "import { from @supabase/config")).toEqual([
      expect.stringContaining("broken.ts: could not be parsed"),
    ]);
  });
});

describe("monorepo import contract for @supabase/config", () => {
  test("no file outside this package breaks the import rules in AGENTS.md", () =>
    runPlatform(
      Effect.gen(function* () {
        expect(yield* scanMonorepo()).toEqual([]);
      }),
    ));
});
