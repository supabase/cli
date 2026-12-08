import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, Option, FileSystem, Path, Schema } from "effect";
import {
  COMPUTE_PROJECT_REF,
  makeComputeProject,
  setupCompute,
} from "../../../../../../tests/helpers/compute.ts";
import {
  ComputeMigrateFunctionNotFoundError,
  ComputeMigrateNoFunctionsError,
  InvalidComputeNameError,
} from "../../../../../shared/compute/compute.errors.ts";
import { computeFunctionsNew } from "./new.handler.ts";
import type { ComputeFunctionsNewFlags } from "./new.command.ts";

const CONFIG_WITH_COMMENTS = `# hand-written, and it should stay that way
project_id = "demo"

[functions.hello]
verify_jwt = false
`;

function flags(overrides: Partial<ComputeFunctionsNewFlags> = {}): ComputeFunctionsNewFlags {
  return {
    name: Option.some("api"),
    each: false,
    function: [],
    size: Option.none(),
    exposure: Option.none(),
    instances: Option.none(),
    secretsScope: Option.none(),
    secretsScopeCustom: Option.none(),
    remote: Option.none(),
    projectRef: Option.none(),
    ...overrides,
  };
}

const project = Effect.fnUntraced(function* (files: Readonly<Record<string, string>> = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* makeComputeProject({
    "supabase/config.toml": CONFIG_WITH_COMMENTS,
    ...files,
  });
  return {
    dir: repo.dir,
    config: fs.readFileString(path.join(repo.dir, "supabase", "config.toml")),
  };
});

describe("compute functions new", () => {
  const functionsRoute = `/v1/projects/${COMPUTE_PROJECT_REF}/functions`;

  const remoteFunction = (slug: string, overrides: Record<string, unknown> = {}) => ({
    id: `id-${slug}`,
    slug,
    name: slug,
    status: "ACTIVE",
    version: 3,
    created_at: 1,
    updated_at: 2,
    verify_jwt: true,
    entrypoint_path: "file:///src/index.ts",
    ...overrides,
  });

  /** A function body download: metadata naming the entrypoint, then its single source file. */
  const bodyResponse = (source: string, extraFiles: Readonly<Record<string, string>> = {}) => {
    const boundary = "migrate-test";
    return {
      status: 200,
      headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
      raw: [
        `--${boundary}`,
        'Content-Disposition: form-data; name="metadata"',
        "Content-Type: application/json",
        "",
        JSON.stringify({ entrypoint_path: "source/index.ts" }),
        `--${boundary}`,
        'Content-Disposition: form-data; name="file"; filename="source/index.ts"',
        "",
        source,
        ...Object.entries(extraFiles).flatMap(([name, contents]) => [
          `--${boundary}`,
          `Content-Disposition: form-data; name="file"; filename="source/${name}"`,
          "",
          contents,
        ]),
        `--${boundary}--`,
        "",
      ].join("\r\n"),
    };
  };

  it.effect("downloads every function into the compute and records what it serves", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: {
          [`GET ${functionsRoute}`]: {
            status: 200,
            body: [
              remoteFunction("hello"),
              remoteFunction("webhook", { verify_jwt: false, version: 7 }),
            ],
          },
          [`GET ${functionsRoute}/hello/body`]: bodyResponse("export const hello = 1;"),
          [`GET ${functionsRoute}/webhook/body`]: bodyResponse("export const webhook = 1;"),
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags());

        const computeDir = path.join(repo.dir, "supabase", "compute", "api");
        expect(
          yield* fs.readFileString(path.join(computeDir, "functions", "hello", "index.ts")),
        ).toBe("export const hello = 1;");
        expect(yield* fs.exists(path.join(computeDir, "main.ts"))).toBe(true);

        const manifest: unknown = yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          yield* fs.readFileString(path.join(computeDir, "functions.json")),
        );
        expect(manifest).toEqual({
          functions: {
            hello: {
              name: "hello",
              entrypoint: "functions/hello/index.ts",
              verify_jwt: true,
              version: 3,
            },
            webhook: {
              name: "webhook",
              entrypoint: "functions/webhook/index.ts",
              verify_jwt: false,
              version: 7,
            },
          },
        });
        expect(yield* repo.config).toContain(`[compute.api]\nruntime = "deno"`);
        expect(out.stdoutText).toContain("hello, webhook");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  const threeFunctions = {
    [`GET ${functionsRoute}`]: {
      status: 200,
      body: [remoteFunction("all"), remoteFunction("hello"), remoteFunction("webhook")],
    },
    [`GET ${functionsRoute}/all/body`]: bodyResponse("export const a = 1;"),
    [`GET ${functionsRoute}/hello/body`]: bodyResponse("export const h = 1;"),
    [`GET ${functionsRoute}/webhook/body`]: bodyResponse("export const w = 1;"),
  };

  const servedSlugs = (computeDir: string) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const manifest = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({ functions: Schema.Record(Schema.String, Schema.Unknown) }),
        ),
      )(yield* fs.readFileString(path.join(computeDir, "functions.json")));
      return Object.keys(manifest.functions);
    });

  it.effect("migrates only the functions named with --function, matching slugs literally", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer, out } = setupCompute({ workdir: repo.dir, routes: threeFunctions });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags({ function: ["all", "hello"] }));

        const computeDir = path.join(repo.dir, "supabase", "compute", "api");
        expect(yield* servedSlugs(computeDir)).toEqual(["all", "hello"]);
        expect(yield* fs.exists(path.join(computeDir, "functions", "webhook"))).toBe(false);
        expect(out.promptMultiSelectCalls).toEqual([]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("creates one compute per function, named after its slug, with --each", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir, routes: threeFunctions });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(
          flags({ name: Option.none(), each: true, function: ["hello", "webhook"] }),
        );

        const compute = path.join(repo.dir, "supabase", "compute");
        expect(yield* servedSlugs(path.join(compute, "hello"))).toEqual(["hello"]);
        expect(yield* servedSlugs(path.join(compute, "webhook"))).toEqual(["webhook"]);
        expect(yield* fs.exists(path.join(compute, "all"))).toBe(false);
        const config = yield* repo.config;
        expect(config).toContain("[compute.hello]");
        expect(config).toContain("[compute.webhook]");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("writes nothing with --each when a function cannot name a compute", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [`GET ${functionsRoute}`]: {
            status: 200,
            body: [remoteFunction("hello"), remoteFunction("My_Function")],
          },
        },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeFunctionsNew(flags({ name: Option.none(), each: true })).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(InvalidComputeNameError);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a --function the project has not deployed, before writing anything", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({ workdir: repo.dir, routes: threeFunctions });

      return yield* Effect.gen(function* () {
        const error = yield* computeFunctionsNew(flags({ function: ["hello", "nope"] })).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeMigrateFunctionNotFoundError);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("offers a searchable picker and migrates the picked functions", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: threeFunctions,
        promptMultiSelectResponses: [["webhook"]],
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags());

        const call = out.promptMultiSelectCalls[0];
        expect(call?.behavior?.searchable).toBe(true);
        expect(call?.options.map((option) => option.value)).toEqual([
          "*",
          "all",
          "hello",
          "webhook",
        ]);
        expect(yield* servedSlugs(path.join(repo.dir, "supabase", "compute", "api"))).toEqual([
          "webhook",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("migrates everything when the picker's all entry is chosen", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: threeFunctions,
        promptMultiSelectResponses: [["*"]],
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags());

        expect(yield* servedSlugs(path.join(repo.dir, "supabase", "compute", "api"))).toEqual([
          "all",
          "hello",
          "webhook",
        ]);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("scopes each function's own imports and rewrites the import map path", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const bundled = "file:///tmp/user_fn_x_1/source/supabase/functions/a";
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [`GET ${functionsRoute}`]: {
            status: 200,
            body: [
              remoteFunction("a", {
                entrypoint_path: `${bundled}/index.ts`,
                import_map_path: `${bundled}/deno.json`,
              }),
              remoteFunction("b"),
              remoteFunction("c"),
            ],
          },
          [`GET ${functionsRoute}/a/body`]: bodyResponse("export {};", {
            "deno.json": `{"imports":{"lib":"npm:ms@1","@/":"./src/"}}`,
          }),
          // No path recorded remotely: the config beside the entrypoint is still picked up.
          [`GET ${functionsRoute}/b/body`]: bodyResponse("export {};", {
            "deno.jsonc": `{ // v2\n "imports": { "lib": "npm:ms@2" } }`,
          }),
          [`GET ${functionsRoute}/c/body`]: bodyResponse("export {};"),
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags());

        const computeDir = path.join(repo.dir, "supabase", "compute", "api");
        const read = (name: string) =>
          fs
            .readFileString(path.join(computeDir, name))
            .pipe(
              Effect.flatMap(
                Schema.decodeEffect(
                  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Any)),
                ),
              ),
            );

        const manifest = yield* read("functions.json");
        expect(manifest["functions"]).toMatchObject({
          a: { import_map_path: "functions/a/deno.json" },
          b: { import_map_path: "functions/b/deno.jsonc" },
        });
        expect(manifest["functions"].c).not.toHaveProperty("import_map_path");

        const config = yield* read("deno.json");
        expect(config["scopes"]).toEqual({
          "./functions/a/": { lib: "npm:ms@1", "@/": "./functions/a/src/" },
          "./functions/b/": { lib: "npm:ms@2" },
        });
        // The template's own imports remain the fallback.
        expect(Object.keys(config["imports"]).length).toBeGreaterThan(0);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("offers only the secrets scopes that carry the SUPABASE_* secrets", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        promptSelectResponses: ["2gb", "supabase"],
        routes: {
          [`GET ${functionsRoute}`]: { status: 200, body: [remoteFunction("hello")] },
          [`GET ${functionsRoute}/hello/body`]: bodyResponse("export {};"),
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags());

        const secretsPrompt = out.promptSelectCalls.find((call) =>
          call.message.includes("SUPABASE_"),
        );
        expect(secretsPrompt?.options.map((option) => option.value)).toEqual(["all", "supabase"]);
        // Functions are Deno HTTP endpoints, so neither runtime nor exposure is asked.
        expect(out.promptSelectCalls.map((call) => call.message)).toEqual([
          expect.stringContaining("instance size"),
          expect.stringContaining("SUPABASE_"),
        ]);
        const recorded = yield* repo.config;
        expect(recorded).toContain(`secrets_scope = "supabase"`);
        expect(recorded).toContain(`exposure = "public"`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("warns when the secrets scope hides the SUPABASE_* secrets", () =>
    Effect.gen(function* () {
      const repo = yield* project();
      const { layer, out } = setupCompute({
        workdir: repo.dir,
        routes: {
          [`GET ${functionsRoute}`]: { status: 200, body: [remoteFunction("hello")] },
          [`GET ${functionsRoute}/hello/body`]: bodyResponse("export {};"),
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(
          flags({
            secretsScope: Option.some("none"),
          }),
        );

        expect(out.stderrText).toContain(`secrets scope "none" hides the SUPABASE_* secrets`);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a project with no functions before writing anything", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: { [`GET ${functionsRoute}`]: { status: 200, body: [] } },
      });

      return yield* Effect.gen(function* () {
        const error = yield* computeFunctionsNew(flags()).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeMigrateNoFunctionsError);
        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute"))).toBe(false);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("removes the scaffold when a function fails to download", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const fs = yield* FileSystem.FileSystem;
      const repo = yield* project();
      const { layer } = setupCompute({
        workdir: repo.dir,
        routes: {
          [`GET ${functionsRoute}`]: { status: 200, body: [remoteFunction("hello")] },
          [`GET ${functionsRoute}/hello/body`]: { status: 500, body: { message: "boom" } },
        },
      });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(flags()).pipe(Effect.flip);

        expect(yield* fs.exists(path.join(repo.dir, "supabase", "compute", "api"))).toBe(false);
        expect(yield* repo.config).toBe(CONFIG_WITH_COMMENTS);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
