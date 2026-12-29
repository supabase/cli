import * as Platform from "../../src/shared/runtime/platform.ts";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, test } from "vitest";

const repoRoot = fileURLToPath(new URL("../../../../", import.meta.url));

const BUN_IMPORT = "no-bun-import";
const IMPORT_ATTRIBUTE = "no-import-attribute-except-json";
const PLATFORM_IMPORT = "platform-import-boundary";

const flagged: Record<string, { readonly rule: string; readonly source: string }> = {
  "static-import.ts": { rule: BUN_IMPORT, source: 'import { Database } from "bun:sqlite";' },
  "bun-import.ts": { rule: BUN_IMPORT, source: 'import { $ } from "bun";' },
  "platform-bun.ts": { rule: BUN_IMPORT, source: 'export * from "@effect/platform-bun";' },
  "dynamic-import.ts": { rule: BUN_IMPORT, source: 'export const m = import("bun:ffi");' },
  "template-import.ts": { rule: BUN_IMPORT, source: "export const m = import(`bun:ffi`);" },
  "meta-require.ts": {
    rule: BUN_IMPORT,
    source: 'export const m = import.meta.require("bun:ffi");',
  },
  "meta-dir.ts": { rule: BUN_IMPORT, source: "export const dir = import.meta.dir;" },
  "meta-computed.ts": { rule: BUN_IMPORT, source: 'export const p = import.meta["path"];' },
  "platform-node.ts": {
    rule: PLATFORM_IMPORT,
    source: 'import { NodeServices } from "@effect/platform-node";',
  },
  "platform-node-subpath.ts": {
    rule: PLATFORM_IMPORT,
    source: 'import * as NodePath from "@effect/platform-node/NodePath";',
  },
  "platform-node-reexport.ts": {
    rule: PLATFORM_IMPORT,
    source: 'export { NodeServices } from "@effect/platform-node";',
  },
  "platform-node-dynamic.ts": {
    rule: PLATFORM_IMPORT,
    source: 'export const m = import("@effect/platform-node");',
  },
  "text-attribute.ts": {
    rule: IMPORT_ATTRIBUTE,
    source: 'import body from "./body.md" with { type: "text" };',
  },
  "dynamic-text-attribute.ts": {
    rule: IMPORT_ATTRIBUTE,
    source: 'export const m = import("./body.md", { with: { type: "text" } });',
  },
  "variable-options.ts": {
    rule: IMPORT_ATTRIBUTE,
    source:
      'const options = { with: { type: "json" } };\nexport const m = import("./a.json", options);',
  },
  "computed-attribute.ts": {
    rule: IMPORT_ATTRIBUTE,
    source: 'const k = "type";\nexport const m = import("./a.json", { with: { [k]: "json" } });',
  },
};

const allowed: Record<string, string> = {
  "node-import.ts": 'import { readFile } from "node:fs/promises";\nexport { readFile };',
  "json-attribute.ts": 'import data from "./a.json" with { type: "json" };\nexport { data };',
  "dynamic-json.ts": 'export const m = import("./a.json", { with: { type: "json" } });',
  "platform-node-shared.ts":
    'import { NodeServices } from "@effect/platform-node-shared";\nexport { NodeServices };',
  "platform-node-in-string.ts": 'export const source = `import "@effect/platform-node";`;',
  "dynamic-plain.ts": 'export const m = import("./a.ts");',
  "node-meta.ts": [
    "export const url = import.meta.url;",
    "export const dir = import.meta.dirname;",
    "export const file = import.meta.filename;",
    "export const main = import.meta.main;",
    'export const resolved = import.meta.resolve("./a.ts");',
  ].join("\n"),
};

const LintReport = Schema.Struct({
  diagnostics: Schema.Array(Schema.Struct({ filename: Schema.String, code: Schema.String })),
  number_of_files: Schema.Finite,
});
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeLintReport = Schema.decodeUnknownEffect(Schema.fromJsonString(LintReport));

describe("runtime Node guards", () => {
  let dir: string;
  let codesByFile: Map<string, Set<string>>;

  beforeAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
        const oxlintBin = path.join(repoRoot, "node_modules/.bin/oxlint");
        const pluginPath = path.join(repoRoot, "tools/oxlint/supabase-plugin.js");
        dir = yield* fs.makeTempDirectory({ prefix: "supabase-lint-rule-" });
        yield* fs.makeDirectory(path.join(dir, "src"));
        yield* fs.writeFileString(
          path.join(dir, ".oxlintrc.json"),
          yield* encodeJson({
            jsPlugins: [pluginPath],
            categories: { correctness: "off" },
            rules: {
              [`supabase/${BUN_IMPORT}`]: "error",
              [`supabase/${IMPORT_ATTRIBUTE}`]: "error",
              [`supabase/${PLATFORM_IMPORT}`]: "error",
            },
          }),
        );
        const sources = {
          ...Object.fromEntries(Object.entries(flagged).map(([name, f]) => [name, f.source])),
          ...allowed,
        };
        for (const [name, source] of Object.entries(sources)) {
          yield* fs.writeFileString(path.join(dir, "src", name), `${source}\n`);
        }

        const stdout = yield* spawner.string(
          ChildProcess.make(
            oxlintBin,
            [
              "--config",
              path.join(dir, ".oxlintrc.json"),
              "--format",
              "json",
              path.join(dir, "src"),
            ],
            /* A plain child, not a process group: no process-group signals. */
            { detached: false, stdin: "ignore", stderr: "ignore" },
          ),
        );
        const report = yield* decodeLintReport(stdout);
        expect(report.number_of_files).toBe(Object.keys(sources).length);
        codesByFile = new Map();
        for (const diagnostic of report.diagnostics) {
          const name = path.basename(diagnostic.filename);
          codesByFile.set(name, (codesByFile.get(name) ?? new Set()).add(diagnostic.code));
        }
      }).pipe(Effect.provide(Platform.layer)),
    ),
  );

  afterAll(() =>
    Effect.runPromise(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        yield* fs.remove(dir, { recursive: true, force: true });
      }).pipe(Effect.provide(Platform.layer)),
    ),
  );

  test.each(Object.entries(flagged))("flags %s", (name, { rule }) => {
    expect([...(codesByFile.get(name) ?? [])]).toEqual([`supabase(${rule})`]);
  });

  test.each(Object.keys(allowed))("allows %s", (name) => {
    expect(codesByFile.get(name)).toBeUndefined();
  });
});
