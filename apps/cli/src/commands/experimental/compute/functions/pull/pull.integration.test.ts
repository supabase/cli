import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import {
  COMPUTE_PROJECT_REF,
  makeComputeProject,
  setupCompute,
} from "../../../../../../tests/helpers/compute.ts";
import {
  ComputeFunctionsNotGatewayError,
  ComputeMigrateFunctionNotFoundError,
} from "../../../../../shared/compute/compute.errors.ts";
import type { ComputeFunctionsNewFlags } from "../new/new.command.ts";
import { computeFunctionsNew } from "../new/new.handler.ts";
import type { ComputeFunctionsPullFlags } from "./pull.command.ts";
import { computeFunctionsPull } from "./pull.handler.ts";

const functionsRoute = `/v1/projects/${COMPUTE_PROJECT_REF}/functions`;

const remoteFunction = (slug: string) => ({
  id: `id-${slug}`,
  slug,
  name: slug,
  status: "ACTIVE",
  version: 3,
  created_at: 1,
  updated_at: 2,
  verify_jwt: true,
  entrypoint_path: "file:///src/index.ts",
});

const bodyResponse = (source: string) => {
  const boundary = "pull-test";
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
      `--${boundary}--`,
      "",
    ].join("\r\n"),
  };
};

const routes = {
  [`GET ${functionsRoute}`]: {
    status: 200,
    body: [remoteFunction("hello"), remoteFunction("webhook")],
  },
  [`GET ${functionsRoute}/hello/body`]: bodyResponse("export const hello = 'deployed';"),
  [`GET ${functionsRoute}/webhook/body`]: bodyResponse("export const webhook = 'deployed';"),
};

const newFlags = (overrides: Partial<ComputeFunctionsNewFlags> = {}): ComputeFunctionsNewFlags => ({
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
});

const pullFlags = (
  overrides: Partial<ComputeFunctionsPullFlags> = {},
): ComputeFunctionsPullFlags => ({
  name: "api",
  function: [],
  force: false,
  remote: Option.none(),
  projectRef: Option.none(),
  ...overrides,
});

const project = Effect.fnUntraced(function* () {
  const repo = yield* makeComputeProject({
    "supabase/config.toml": 'project_id = "demo"\n',
  });
  return repo.dir;
});

const ManifestSlugs = Schema.fromJsonString(
  Schema.Struct({ functions: Schema.Record(Schema.String, Schema.Unknown) }),
);

describe("compute functions pull", () => {
  it.effect("adds a deployed function to the compute and keeps the ones it holds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* project();
      const { layer } = setupCompute({ workdir: dir, routes });
      const computeDir = path.join(dir, "supabase", "compute", "api");

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(newFlags({ function: ["hello"] }));
        yield* computeFunctionsPull(pullFlags({ function: ["webhook"] }));

        const manifest = yield* Schema.decodeEffect(ManifestSlugs)(
          yield* fs.readFileString(path.join(computeDir, "functions.json")),
        );
        expect(Object.keys(manifest.functions)).toEqual(["hello", "webhook"]);
        expect(
          yield* fs.readFileString(path.join(computeDir, "functions", "webhook", "index.ts")),
        ).toBe("export const webhook = 'deployed';");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("leaves a local function alone unless --force replaces it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* project();
      const { layer, out } = setupCompute({ workdir: dir, routes });
      const edited = path.join(dir, "supabase", "compute", "api", "functions", "hello", "index.ts");

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(newFlags({ function: ["hello"] }));
        yield* fs.writeFileString(edited, "export const hello = 'edited';");

        yield* computeFunctionsPull(pullFlags({ function: ["hello"] }));
        expect(yield* fs.readFileString(edited)).toBe("export const hello = 'edited';");
        expect(out.stderrText).toContain("skipped hello");

        yield* computeFunctionsPull(pullFlags({ function: ["hello"], force: true }));
        expect(yield* fs.readFileString(edited)).toBe("export const hello = 'deployed';");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a function the project has not deployed", () =>
    Effect.gen(function* () {
      const dir = yield* project();
      const { layer } = setupCompute({ workdir: dir, routes });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(newFlags({ function: ["hello"] }));
        const error = yield* computeFunctionsPull(pullFlags({ function: ["nope"] })).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeMigrateFunctionNotFoundError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a compute that is not a functions compute", () =>
    Effect.gen(function* () {
      const dir = yield* project();
      const { layer } = setupCompute({ workdir: dir, routes });

      return yield* Effect.gen(function* () {
        const error = yield* computeFunctionsPull(pullFlags()).pipe(Effect.flip);

        expect(error).toBeInstanceOf(ComputeFunctionsNotGatewayError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
