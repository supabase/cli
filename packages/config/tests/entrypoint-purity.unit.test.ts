import { describe, expect, test } from "vitest";
import { BunServices } from "@effect/platform-bun";
import { Data, Effect, Exit, FileSystem, Path, Predicate, type Scope } from "effect";
import { fileURLToPath } from "node:url";
import * as defaultEntrypoint from "../src/core/index.ts";
import * as effectEntrypoint from "../src/core/effect.ts";
import * as convertEntrypoint from "../src/convert/index.ts";
import * as effectConvertEntrypoint from "../src/convert/effect.ts";
import * as effectIoEntrypoint from "../src/io/effect.ts";
import * as internalEntrypoint from "../src/internal/index.ts";

// `src/core/index.ts` is the entrypoint Studio (a browser bundle) imports directly. It must stay
// bundlable with no Node/Bun runtime underneath it — no `@effect/platform-*` package, no
// `node:`/`bun:` builtin. Bare `effect` itself is fine: its `FileSystem`/`Path` tags are inert
// until a platform `Layer` provides them. This test walks the entrypoint's real import graph so
// a future edit reintroducing a platform/IO dependency fails here instead of breaking bundling.

function runPlatform<A, E>(
  effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>,
): Promise<A> {
  return Effect.runPromise(effect.pipe(Effect.scoped, Effect.provide(BunServices.layer)));
}

const { dirname, join } = await runPlatform(Effect.service(Path.Path));

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
const srcDir = join(packageRoot, "src");

interface DistConditions {
  readonly types: string;
  readonly default: string;
}

interface TypesBunDefaultExport {
  readonly "@supabase/source": string;
  readonly types: string;
  readonly bun: string;
  readonly default: string;
}

const packageJson = JSON.parse(
  await runPlatform(
    FileSystem.FileSystem.use((fs) => fs.readFileString(join(packageRoot, "package.json"))),
  ),
) as {
  readonly exports: {
    readonly ".": TypesBunDefaultExport;
    readonly "./internal": TypesBunDefaultExport;
    readonly "./convert": TypesBunDefaultExport;
    readonly "./io": {
      readonly "@supabase/source": string;
      readonly bun: string;
      readonly node: DistConditions;
      readonly browser: DistConditions;
      readonly default: DistConditions;
    };
    readonly "./effect": TypesBunDefaultExport;
    readonly "./effect/io": TypesBunDefaultExport;
    readonly "./effect/convert": TypesBunDefaultExport;
    readonly "./schema.json": string;
    readonly "./project-schema.json": string;
  };
};

const allowedBareSpecifier = (specifier: string): boolean =>
  specifier === "effect" ||
  specifier.startsWith("effect/") ||
  specifier === "smol-toml" ||
  specifier === "dedent";

// This package's tests always run under Bun — fail loudly rather than let a plain-node vitest
// run silently pass with an empty/broken walk.
if (typeof Bun === "undefined") {
  throw new Error("this test requires the Bun runtime");
}

// Uses Bun's own TS/JSX-aware import scanner rather than a hand-rolled comment-stripping regex,
// which had false negatives on a template-literal dynamic import and a semicolon-less type
// alias swallowing the next real import. `scanImports` excludes type-only imports, keeps a
// mixed inline-`type` specifier alive, and reports dynamic `import()`/`require()` calls — all
// verified by the `extractSpecifiers` fixtures below.
const transpiler = new Bun.Transpiler({ loader: "ts" });

function extractSpecifiers(rawSource: string): string[] {
  return transpiler.scanImports(rawSource).map((entry) => entry.path);
}

// `scanImports` silently omits a dynamic `import()`/`require()` call whose argument isn't a
// static string/template literal, since it can't know what such a call might resolve to. Rather
// than under-reporting the graph, this scans the same transpiled source for any such call and
// treats a match as a hard failure.
const dynamicImportOrRequireCall = /\b(?:import|require)\s*\(\s*([\s\S]*?)\)/g;

function isStaticSpecifierArgument(argument: string): boolean {
  const trimmed = argument.trim();
  return (
    /^"(?:[^"\\]|\\.)*"$/.test(trimmed) ||
    /^'(?:[^'\\]|\\.)*'$/.test(trimmed) ||
    /^`[^`$]*`$/.test(trimmed)
  );
}

function findUnresolvableDynamicSpecifiers(rawSource: string): string[] {
  const transformed = transpiler.transformSync(rawSource, "ts");
  const unresolvable: string[] = [];

  for (const match of transformed.matchAll(dynamicImportOrRequireCall)) {
    const argument = match[1];
    if (argument !== undefined && !isStaticSpecifierArgument(argument)) {
      unresolvable.push(argument.trim());
    }
  }

  return unresolvable;
}

class PurityWalkerError extends Data.TaggedError("PurityWalkerError")<{
  readonly message: string;
}> {}

function readSource(file: string) {
  return FileSystem.FileSystem.use((fs) => fs.readFileString(file)).pipe(
    Effect.mapError(
      () =>
        new PurityWalkerError({
          message: `purity walker could not resolve ${file} (imported somewhere in the pure graph)`,
        }),
    ),
  );
}

interface ImportGraph {
  readonly visitedFiles: ReadonlySet<string>;
  readonly bareSpecifiers: ReadonlySet<string>;
}

const collectImportGraph = Effect.fnUntraced(function* (entryFile: string) {
  const visitedFiles = new Set<string>();
  const bareSpecifiers = new Set<string>();
  const queue = [entryFile];

  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || visitedFiles.has(file)) {
      continue;
    }
    visitedFiles.add(file);

    const source = yield* readSource(file);

    const unresolvable = findUnresolvableDynamicSpecifiers(source);
    if (unresolvable.length > 0) {
      return yield* new PurityWalkerError({
        message:
          `purity walker found a dynamic import()/require() in ${file} whose argument is not a ` +
          `static string/template literal, so Bun's scanImports() cannot resolve it to a ` +
          `specifier: ${unresolvable.join(", ")}. Rewrite it as a static specifier so the walker ` +
          `can verify what it pulls into the bundle.`,
      });
    }

    for (const specifier of extractSpecifiers(source)) {
      if (specifier.startsWith(".")) {
        queue.push(join(dirname(file), specifier));
      } else {
        bareSpecifiers.add(specifier);
      }
    }
  }

  return { visitedFiles, bareSpecifiers } satisfies ImportGraph;
});

describe("extractSpecifiers", () => {
  test("extracts a dynamic import() specifier", () => {
    expect(extractSpecifiers(`const mod = await import("./dynamic-target.ts");`)).toEqual([
      "./dynamic-target.ts",
    ]);
  });

  test("extracts a dynamic import() specifier written as a template literal", () => {
    expect(extractSpecifiers("const mod = await import(`./dynamic-target.ts`);")).toEqual([
      "./dynamic-target.ts",
    ]);
  });

  test("extracts a require() specifier", () => {
    expect(extractSpecifiers(`const mod = require("./required-target.ts");`)).toEqual([
      "./required-target.ts",
    ]);
  });

  test("extracts a side-effect import", () => {
    expect(extractSpecifiers(`import "./side-effect.ts";`)).toEqual(["./side-effect.ts"]);
  });

  test("extracts a normal named import", () => {
    expect(extractSpecifiers(`import { foo } from "./foo.ts";`)).toEqual(["./foo.ts"]);
  });

  test("ignores a commented-out line-comment import", () => {
    expect(extractSpecifiers(`// import { foo } from "./foo.ts";`)).toEqual([]);
  });

  test("ignores a commented-out block-comment import", () => {
    expect(extractSpecifiers(`/* import { foo } from "./foo.ts"; */`)).toEqual([]);
  });

  test("ignores a doc-comment SQL example mentioning a quoted schema in a from clause", () => {
    const source = `
/**
 * Equivalent to \`select * from "public"."users"\`.
 */
export const x = 1;
`;
    expect(extractSpecifiers(source)).toEqual([]);
  });

  test("does not mistake a URL inside a string literal for a line comment", () => {
    const source = `export const link = "https://supabase.com/docs";\nimport { foo } from "./foo.ts";`;
    expect(extractSpecifiers(source)).toEqual(["./foo.ts"]);
  });

  test("ignores a whole-statement `import type {...} from` (fully erases under verbatimModuleSyntax)", () => {
    expect(extractSpecifiers(`import type { Foo } from "./types.ts";`)).toEqual([]);
  });

  test("ignores a whole-statement `export type {...} from` even across multiple lines", () => {
    const source = `export type {\n  Foo,\n  Bar,\n} from "./types.ts";`;
    expect(extractSpecifiers(source)).toEqual([]);
  });

  test("still extracts a mixed export with an inline `type` modifier on one specifier (does not fully erase)", () => {
    const source = `export { type Foo, bar } from "./mixed.ts";`;
    expect(extractSpecifiers(source)).toEqual(["./mixed.ts"]);
  });

  test("a semicolon-less type alias does not swallow the next, real import", () => {
    const source = `export type Foo = number\nimport { b } from "./bad.ts";`;
    expect(extractSpecifiers(source)).toEqual(["./bad.ts"]);
  });

  test("excludes a bare quoted 'from' string argument, not a real from-clause", () => {
    expect(extractSpecifiers(`missing("vonage", "from")`)).toEqual([]);
  });
});

describe("findUnresolvableDynamicSpecifiers", () => {
  test("does not flag a dynamic import() with a literal string argument", () => {
    expect(findUnresolvableDynamicSpecifiers(`await import("./foo.ts");`)).toEqual([]);
  });

  test("does not flag a dynamic import() with a non-interpolated template literal argument", () => {
    expect(findUnresolvableDynamicSpecifiers("await import(`./foo.ts`);")).toEqual([]);
  });

  test("flags a dynamic import() with a bare identifier argument", () => {
    expect(findUnresolvableDynamicSpecifiers(`const p = "./foo.ts"; await import(p);`)).toEqual([
      "p",
    ]);
  });

  test("flags a dynamic import() with an interpolated template literal argument", () => {
    expect(
      findUnresolvableDynamicSpecifiers("const p = `foo`; await import(`./${p}.ts`);"),
    ).toEqual(["`./${p}.ts`"]);
  });

  test("flags a require() with a bare identifier argument", () => {
    expect(findUnresolvableDynamicSpecifiers(`const p = "./foo.ts"; require(p);`)).toEqual(["p"]);
  });
});

describe("collectImportGraph", () => {
  test("throws a named error when a specifier cannot be resolved on disk", () => {
    const missingFile = join(srcDir, "__does-not-exist__.ts");
    return expect(runPlatform(collectImportGraph(missingFile))).rejects.toThrow(
      `purity walker could not resolve ${missingFile} (imported somewhere in the pure graph)`,
    );
  });

  test("throws when a file contains an unresolvable dynamic import()/require() argument", () =>
    runPlatform(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-purity-walker-" });
        const entryFile = join(cwd, "entry.ts");
        yield* fs.writeFileString(entryFile, `const p = "./foo.ts";\nawait import(p);\n`);

        const error = yield* Effect.flip(collectImportGraph(entryFile));
        expect(error.message).toMatch(/cannot resolve it to a specifier/);
      }),
    ));
});

const { visitedFiles, bareSpecifiers } = await runPlatform(
  collectImportGraph(join(srcDir, "core/index.ts")),
);

// The real, post-partition pure runtime graph: computed by running the walker above and
// hardcoded here so both additions and removals are a deliberate, loud review event.
const expectedPureGraphFiles = [
  "core/index.ts",
  "core/lib/cli-config/base.ts",
  "core/lib/cli-config/json-schema-document.ts",
  "core/lib/errors.ts",
  "core/lib/cli-config/config-document.ts",
  "core/lib/project-config/config-diff.ts",
  "core/lib/functions-manifest-model.ts",
  "core/lib/cli-config/sparse.ts",
  "shared/schema-metadata.ts",
  "shared/document-value.ts",
  "core/lib/resolve/env.ts",
  "shared/own-property.ts",
  "core/lib/cli-config/provider-signup.ts",
  "core/lib/resolve/resolve.ts",
  "core/lib/cli-config/schema.ts",
  "core/lib/resolve/secret-paths.ts",
  "core/lib/cli-config/table-rule.ts",
  "core/lib/project-config/api-attributes.ts",
  "core/lib/project-config/hosted-sections.ts",
  "core/lib/project-config/project-config.ts",
  "core/lib/project-config/project-schema.ts",
  "core/lib/project-config/registry-auth.ts",
  "core/lib/project-config/registry-row.ts",
  "core/lib/project-config/registry.ts",
  "core/lib/cli-config/analytics.ts",
  "core/lib/cli-config/api.ts",
  "core/lib/cli-config/auth/index.ts",
  "core/lib/cli-config/auth/captcha.ts",
  "core/lib/cli-config/auth/email.ts",
  "core/lib/cli-config/auth/hooks.ts",
  "core/lib/cli-config/auth/mfa.ts",
  "core/lib/cli-config/auth/providers.ts",
  "core/lib/cli-config/auth/rate_limit.ts",
  "core/lib/cli-config/auth/sessions.ts",
  "core/lib/cli-config/auth/sms.ts",
  "core/lib/cli-config/auth/third_party.ts",
  "core/lib/cli-config/auth/web3.ts",
  "core/lib/cli-config/db.ts",
  "core/lib/cli-config/db-migration-checks.ts",
  "core/lib/cli-config/edge_runtime.ts",
  "core/lib/cli-config/experimental.ts",
  "core/lib/cli-config/functions.ts",
  "core/lib/cli-config/inbucket.ts",
  "core/lib/cli-config/realtime.ts",
  "core/lib/cli-config/storage.ts",
  "core/lib/cli-config/studio.ts",
  "core/lib/cli-config/compute.ts",
  "core/lib/cli-config/local.ts",
  "core/lib/cli-config/validate.ts",
]
  .map((relativePath) => join(srcDir, relativePath))
  .sort();

describe("src/core/index.ts stays browser-safe", () => {
  test("the traversal actually walked the real module graph", () => {
    // Guards against the regex/traversal silently matching nothing (which
    // would make every assertion below vacuously true).
    expect(visitedFiles.size).toBeGreaterThan(1);
    expect(bareSpecifiers.has("effect")).toBe(true);
  });

  test("every bare import reachable from index.ts is on the browser-safe allowlist", () => {
    const disallowed = [...bareSpecifiers].filter((specifier) => !allowedBareSpecifier(specifier));

    expect(disallowed).toEqual([]);
  });

  test("the pure runtime graph is exactly the expected allowlist", () => {
    expect([...visitedFiles].sort()).toEqual(expectedPureGraphFiles);
  });
});

// `src/io/browser.ts` (the `browser` condition target for `@supabase/config/io`) must stay just
// as bundler-safe as `index.ts` itself — it only adds inert, throw-when-invoked stubs on top of
// `export * from "../core/index.ts"`. Reuses the same walker and allowlist as the `index.ts` suite.
const ioBrowserGraph = await runPlatform(collectImportGraph(join(srcDir, "io/browser.ts")));
const expectedIoBrowserGraphFiles = [
  join(srcDir, "io/browser.ts"),
  ...expectedPureGraphFiles,
].sort();

describe("src/io/browser.ts stays browser-safe", () => {
  test("the traversal actually walked the real module graph", () => {
    expect(ioBrowserGraph.visitedFiles.size).toBeGreaterThan(1);
    expect(ioBrowserGraph.bareSpecifiers.has("effect")).toBe(true);
  });

  test("every bare import reachable from io/browser.ts is on the browser-safe allowlist", () => {
    const disallowed = [...ioBrowserGraph.bareSpecifiers].filter(
      (specifier) => !allowedBareSpecifier(specifier),
    );
    expect(disallowed).toEqual([]);
  });

  test("the pure runtime graph is exactly index.ts's graph plus io/browser.ts itself", () => {
    expect([...ioBrowserGraph.visitedFiles].sort()).toEqual(expectedIoBrowserGraphFiles);
  });
});

const effectCoreExtraFiles = [
  "core/lib/effect-core.ts",
  "core/lib/cli-config/validate-effect.ts",
  "shared/lift-sync.ts",
  "core/lib/resolve/resolve-effect.ts",
  "shared/config-edit.ts",
  "shared/jsonc.ts",
  "shared/schema-version.ts",
  "shared/toml-scan.ts",
];

// TODO(CLI-3314): `./effect` drops its deprecated IO exports, and its graph then stops reaching these.
const ioGraphFiles = [
  "io/lib/effect-io-programs.ts",
  "io/lib/cli-config.layer.ts",
  "io/lib/cli-config.service.ts",
  "io/lib/functions-manifest.ts",
  "io/lib/io.ts",
  "io/lib/paths.ts",
  "io/lib/project.ts",
  "core/lib/cli-config/removed-config-keys.ts",
];

const convertGraphFiles = [
  "convert/lib/toml-to-jsonc.ts",
  "convert/lib/comments.ts",
  "convert/lib/convert-effect.ts",
  "convert/lib/jsonc-to-toml.ts",
  "convert/lib/toml-parse.ts",
  "convert/lib/values.ts",
];

const expectedEffectGraphs = {
  "core/effect.ts": {
    files: [...effectCoreExtraFiles, ...ioGraphFiles, "core/effect.ts"],
    bareSpecifiers: ["dedent", "effect", "jsonc-parser", "node:crypto", "smol-toml"],
  },
  "io/effect.ts": {
    files: [...effectCoreExtraFiles, ...ioGraphFiles, "io/effect.ts"],
    bareSpecifiers: ["dedent", "effect", "jsonc-parser", "node:crypto", "smol-toml"],
  },
  "convert/effect.ts": {
    files: [...effectCoreExtraFiles, ...convertGraphFiles, "convert/effect.ts"],
    bareSpecifiers: ["dedent", "effect", "jsonc-parser", "smol-toml"],
  },
} as const;

describe.each(Object.entries(expectedEffectGraphs))(
  "src/%s import graph is the pure graph plus its pinned extras",
  (entryFile, { files, bareSpecifiers: expectedBareSpecifiers }) => {
    test("pins the exact set of files and bare specifiers", () =>
      runPlatform(
        Effect.gen(function* () {
          const graph = yield* collectImportGraph(join(srcDir, entryFile));

          expect([...graph.visitedFiles].sort()).toEqual(
            [...expectedPureGraphFiles, ...files.map((file) => join(srcDir, file))].sort(),
          );
          expect([...graph.bareSpecifiers].sort()).toEqual(expectedBareSpecifiers);

          if (entryFile === "convert/effect.ts") {
            const reached = [...graph.visitedFiles].map((file) => file.slice(srcDir.length + 1));
            expect(reached).not.toContain("io/lib/io.ts");
            expect(reached).not.toContain("io/lib/effect-io-programs.ts");
            expect(graph.bareSpecifiers.has("node:crypto")).toBe(false);
          }
        }),
      ));
  },
);

describe("src/core/index.ts export surface", () => {
  test("pins the exact set of runtime export names", () => {
    expect(Object.keys(defaultEntrypoint).sort()).toMatchInlineSnapshot(`
      [
        "CLI_CONFIG_SCHEMA_URL",
        "CliConfigFileConflictError",
        "CliConfigParseError",
        "CliConfigRemovedKeyError",
        "CliConfigSchema",
        "CliConfigSchemaVersionError",
        "CliProjectEnvParseError",
        "DuplicateRemoteProjectIdError",
        "InvalidRemoteProjectIdError",
        "PROJECT_CONFIG_SCHEMA_URL",
        "ProjectConfigParseError",
        "ProjectConfigSchema",
        "attachApiResponse",
        "cliConfigValueSourceAt",
        "comparableProjectConfigPaths",
        "diffProjectConfig",
        "edgeFunctionDenoConfigFileName",
        "edgeFunctionEntrypointFileName",
        "edgeFunctionsDirectoryName",
        "encodeCliConfigToJson",
        "encodeCliConfigToToml",
        "fromApiProjectConfig",
        "fromConfigDocument",
        "getDefaultCliConfig",
        "isComparableProjectConfigPath",
        "omitDefaultValues",
        "resolveCliConfigSubtree",
        "resolveCliConfigValue",
        "subtractCliConfig",
        "toCliConfigJsonSchema",
        "toProjectConfig",
        "toProjectConfigJsonSchema",
        "unmappedApiFields",
        "validateCliConfig",
      ]
    `);
  });
});

describe("src/core/effect.ts is a superset of src/core/index.ts", () => {
  test("pins the exact set of runtime export names", () => {
    expect(Object.keys(effectEntrypoint).sort()).toMatchInlineSnapshot(`
      [
        "CLI_CONFIG_SCHEMA_URL",
        "CliConfigFileConflictError",
        "CliConfigParseError",
        "CliConfigRemovedKeyError",
        "CliConfigSchema",
        "CliConfigSchemaVersionError",
        "CliConfigStore",
        "CliProjectEnvParseError",
        "DuplicateRemoteProjectIdError",
        "InvalidRemoteProjectIdError",
        "PROJECT_CONFIG_SCHEMA_URL",
        "ProjectConfigParseError",
        "ProjectConfigSchema",
        "attachApiResponse",
        "cliConfigStoreLayer",
        "cliConfigValueSourceAt",
        "comparableProjectConfigPaths",
        "configJsonPath",
        "configTomlPath",
        "diffProjectConfig",
        "edgeFunctionDenoConfigFileName",
        "edgeFunctionEntrypointFileName",
        "edgeFunctionsDirectoryName",
        "encodeCliConfigToJson",
        "encodeCliConfigToToml",
        "findCliProjectPaths",
        "findCliProjectRoot",
        "fromApiProjectConfig",
        "fromConfigDocument",
        "getDefaultCliConfig",
        "inferFunctionsManifest",
        "isComparableProjectConfigPath",
        "loadCliConfig",
        "loadCliConfigFile",
        "loadCliProjectEnvironment",
        "loadDotEnvFile",
        "omitDefaultValues",
        "resolveCliConfigSubtree",
        "resolveCliConfigValue",
        "saveCliConfig",
        "subtractCliConfig",
        "toCliConfigJsonSchema",
        "toProjectConfig",
        "toProjectConfigJsonSchema",
        "unmappedApiFields",
        "validateCliConfig",
      ]
    `);
  });

  // `./effect`'s Effect-typed `resolveCliConfigValue`/`resolveCliConfigSubtree`/`validateCliConfig`
  // shadow `./index.ts`'s plain ones, since explicit named exports win over a star re-export of
  // the same name.
  const deliberatelyShadowedKeys = new Set([
    "resolveCliConfigValue",
    "resolveCliConfigSubtree",
    "validateCliConfig",
  ]);

  test("every runtime export key of index.ts is also exported by effect.ts, identically bound except the shadowed resolve helpers and validateCliConfig", () => {
    const defaultKeys = Object.keys(defaultEntrypoint);

    // Guards against both namespace objects being empty due to a broken
    // import, which would otherwise make the loop below pass trivially.
    expect(defaultKeys.length).toBeGreaterThan(0);

    const mismatches = defaultKeys.flatMap((key) => {
      if (!(key in effectEntrypoint)) {
        return [`missing: ${key}`];
      }
      const defaultValue = (defaultEntrypoint as Record<string, unknown>)[key];
      const effectValue = (effectEntrypoint as Record<string, unknown>)[key];
      const identical = effectValue === defaultValue;
      if (deliberatelyShadowedKeys.has(key)) {
        return identical
          ? [`expected ${key} to be shadowed on ./effect, but it was identical`]
          : [];
      }
      return identical ? [] : [`mismatched (shadowed): ${key}`];
    });

    expect(mismatches).toEqual([]);
  });
});

describe("src/io/effect.ts and src/convert/effect.ts extend the Effect core", () => {
  const ownNames = (entrypoint: object) =>
    Object.keys(entrypoint)
      .filter((name) => !(name in defaultEntrypoint))
      .sort();

  test("io/effect.ts pins the exact set of runtime export names beyond the core", () => {
    expect(ownNames(effectIoEntrypoint)).toMatchInlineSnapshot(`
      [
        "CliConfigStore",
        "cliConfigStoreLayer",
        "configJsonPath",
        "configTomlPath",
        "findCliProjectPaths",
        "findCliProjectRoot",
        "inferFunctionsManifest",
        "loadCliConfig",
        "loadCliConfigFile",
        "loadCliProjectEnvironment",
        "loadDotEnvFile",
        "saveCliConfig",
      ]
    `);
  });

  test("convert/effect.ts pins the exact set of runtime export names beyond the core", () => {
    expect(ownNames(effectConvertEntrypoint)).toMatchInlineSnapshot(`
      [
        "CliConfigConvertError",
        "convertCliConfigJsoncToToml",
        "convertCliConfigTomlToJsonc",
      ]
    `);
  });
});

describe("src/internal/index.ts export surface", () => {
  test("pins the exact set of runtime export names", () => {
    expect(Object.keys(internalEntrypoint).sort()).toMatchInlineSnapshot(`
      [
        "AUTH_HOOK_NAMES",
        "CliConfigWriteError",
        "DEFAULT_MIGRATION_CHECK_SEVERITY",
        "ENV_CAPTURE_REGEX",
        "EXTERNAL_PROVIDER_IDS",
        "JsoncSyntaxError",
        "MIGRATION_CHECK_RULES",
        "PROVIDER_SIGNUP_ALIASES",
        "SMS_PROVIDER_REQUIRED_FIELDS",
        "applyConfigEdits",
        "cliConfigExternalProviderIssues",
        "cliConfigFormatForPath",
        "cliConfigMigrationChecksIssues",
        "cliConfigServiceVersionIssues",
        "cliConfigSmsProviderIssues",
        "cliConfigSmtpIssues",
        "cliConfigStandIn",
        "cliConfigThirdPartyCustomIssues",
        "collectCliConfigEnvReferences",
        "createCliConfigDocumentText",
        "decodeCliConfigDocumentForValidationEffect",
        "decodeCliConfigWithoutTableRules",
        "decodeMergedCliConfig",
        "dualScopeProjectConfigPaths",
        "findUnknownCliConfigKeys",
        "loadCliConfig",
        "mapMigrationCheckRules",
        "mergeParsedCliConfig",
        "parseCliConfigDocument",
        "parseCliConfigDocumentFile",
        "parseJsonc",
        "projectConfigApiBlockKeys",
        "projectConfigMappingRows",
        "remoteNameForProjectRef",
        "remoteProjectIdEntries",
        "resolveCliConfigEnvReferences",
        "resolveCliConfigSubtree",
        "resolveCliConfigValue",
        "scanCliConfigDocument",
        "unmappedSecretApiPaths",
        "updateJsonDocument",
        "withoutSafeIntegerBounds",
        "writeCliConfigDocumentText",
      ]
    `);
  });

  // `./internal`'s `resolveCliConfigValue`/`resolveCliConfigSubtree`/`loadCliConfig` are the
  // same runtime functions `./effect` exports (only the accepted options type differs), so
  // unlike the shadowing between `.` and `./effect` above, there is no shadowing to assert here.
  test("resolveCliConfigValue, resolveCliConfigSubtree, and loadCliConfig are identical to effect.ts's bindings", () => {
    for (const key of [
      "resolveCliConfigValue",
      "resolveCliConfigSubtree",
      "loadCliConfig",
    ] as const) {
      expect((internalEntrypoint as Record<string, unknown>)[key]).toBe(
        (effectEntrypoint as Record<string, unknown>)[key],
      );
    }
  });
});

const convertGraph = await runPlatform(collectImportGraph(join(srcDir, "convert/index.ts")));

describe("src/convert/index.ts stays effect-free", () => {
  test("only smol-toml and jsonc-parser are reachable as bare dependencies", () => {
    expect([...convertGraph.bareSpecifiers].sort()).toEqual(["jsonc-parser", "smol-toml"]);
  });

  test("pins the exact set of runtime export names", () => {
    expect(Object.keys(convertEntrypoint).sort()).toMatchInlineSnapshot(`
      [
        "CliConfigConvertError",
        "convertCliConfigJsoncToToml",
        "convertCliConfigTomlToJsonc",
      ]
    `);
  });
});

describe("package.json exports map", () => {
  test("./io exposes exactly the source/bun/node/browser/default conditions, in that order", () => {
    const ioExports = packageJson.exports["./io"];
    expect(Object.keys(ioExports)).toEqual([
      "@supabase/source",
      "bun",
      "node",
      "browser",
      "default",
    ]);
  });

  // `.`/`./effect`/`./internal` lead with `@supabase/source` then `bun`: `tsc` under the CLI's
  // `customConditions: ["@supabase/source"]` must resolve straight to `src/*.ts` instead of
  // `dist/*.d.ts`, which requires the source conditions to win the exports-map lookup ahead of
  // `types`. `types` only needs to precede `default`, not
  // be first outright, so a plain `nodenext` consumer still resolves `types` -> `dist/*.d.ts`.
  test("'types' precedes 'default' in every conditional export object (CLI-2234)", () => {
    const conditionObjects = [
      packageJson.exports["."],
      packageJson.exports["./effect"],
      packageJson.exports["./effect/io"],
      packageJson.exports["./effect/convert"],
      packageJson.exports["./internal"],
      packageJson.exports["./convert"],
      packageJson.exports["./io"].node,
      packageJson.exports["./io"].browser,
      packageJson.exports["./io"].default,
    ];
    for (const conditions of conditionObjects) {
      const keys = Object.keys(conditions);
      expect(keys.indexOf("types")).toBeLessThan(keys.indexOf("default"));
    }
  });

  test("every Effect entry, './internal' and './convert' lead with the source conditions (CLI-2234)", () => {
    for (const key of [
      ".",
      "./effect",
      "./effect/io",
      "./effect/convert",
      "./internal",
      "./convert",
    ] as const) {
      expect(Object.keys(packageJson.exports[key]).slice(0, 2)).toEqual([
        "@supabase/source",
        "bun",
      ]);
    }
  });

  test("pins the exact top-level exports-map subpath set", () => {
    expect(Object.keys(packageJson.exports).sort()).toEqual(
      [
        ".",
        "./internal",
        "./convert",
        "./io",
        "./effect",
        "./effect/io",
        "./effect/convert",
        "./schema.json",
        "./project-schema.json",
      ].sort(),
    );
  });

  // The `types`/`default` conditions all point at `dist/` build outputs, which only exist after
  // `pnpm run build` — intentionally not checked here so this test stays build-independent.
  // `scripts/build.ts`'s tree-shake/Node-consumer smoke test owns dist correctness instead.
  test("every source-condition target exists on disk", () =>
    runPlatform(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const targets = [
          packageJson.exports["./io"].bun,
          packageJson.exports["./io"]["@supabase/source"],
          ...(
            [".", "./effect", "./effect/io", "./effect/convert", "./internal", "./convert"] as const
          ).flatMap((key) => [
            packageJson.exports[key].bun,
            packageJson.exports[key]["@supabase/source"],
          ]),
        ];
        for (const target of targets) {
          const read = yield* Effect.exit(fs.readFile(join(packageRoot, target)));
          expect(Exit.isSuccess(read), target).toBe(true);
        }
      }),
    ));

  test("the '@supabase/source' condition maps each entrypoint to its Node-loadable source", () => {
    expect(packageJson.exports["./io"]["@supabase/source"]).toBe("./src/io/node.ts");
    for (const key of [
      ".",
      "./effect",
      "./effect/io",
      "./effect/convert",
      "./internal",
      "./convert",
    ] as const) {
      expect(packageJson.exports[key]["@supabase/source"]).toBe(packageJson.exports[key].bun);
    }
  });
});

describe("entry purity coverage follows the exports map", () => {
  const pinnedEntries = [
    "convert/index.ts",
    "convert/effect.ts",
    "io/effect.ts",
    "core/effect.ts",
    "core/index.ts",
    "io/browser.ts",
  ];
  const platformBoundEntries = ["io/bun.ts", "io/node.ts"];

  test("every module an exports condition points at is pinned above or platform-bound", () => {
    const targets = (node: unknown): string[] =>
      typeof node === "string"
        ? [node]
        : Predicate.isObject(node)
          ? Object.values(node).flatMap(targets)
          : [];
    const sources = Object.entries(packageJson.exports)
      .filter(([key]) => key !== "./internal" && !key.endsWith(".json"))
      .flatMap(([, node]) => targets(node))
      .map((target) => {
        const match = /^\.\/(?:src|dist)\/(.+?)(?:\.d)?\.(?:js|ts)$/.exec(target);
        if (match?.[1] === undefined) {
          throw new Error(`unrecognised exports target ${target}`);
        }
        return `${match[1]}.ts`;
      });

    expect([...new Set(sources)].sort()).toEqual(
      [...pinnedEntries, ...platformBoundEntries].sort(),
    );
  });
});
