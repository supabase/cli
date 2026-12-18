import { BunServices } from "@effect/platform-bun";
import { describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Option, Path, Schema } from "effect";
import {
  COMPUTE_PROJECT_REF,
  makeComputeProject,
  setupCompute,
} from "../../../../../../tests/helpers/compute.ts";
import {
  ComputeFunctionsInputRequiredError,
  ComputeFunctionsNotServedError,
} from "../../../../../shared/compute/compute.errors.ts";
import type { ComputeFunctionsNewFlags } from "../new/new.command.ts";
import { computeFunctionsNew } from "../new/new.handler.ts";
import type { ComputeFunctionsDeleteFlags } from "./delete.command.ts";
import { computeFunctionsDelete } from "./delete.handler.ts";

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
  const boundary = "delete-test";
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
  [`GET ${functionsRoute}/hello/body`]: bodyResponse("export const hello = 1;"),
  [`GET ${functionsRoute}/webhook/body`]: bodyResponse("export const webhook = 1;"),
};

const newFlags: ComputeFunctionsNewFlags = {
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
};

const deleteFlags = (
  overrides: Partial<ComputeFunctionsDeleteFlags> = {},
): ComputeFunctionsDeleteFlags => ({ name: "api", function: [], ...overrides });

const project = Effect.fnUntraced(function* () {
  const repo = yield* makeComputeProject({ "supabase/config.toml": 'project_id = "demo"\n' });
  return repo.dir;
});

const ManifestSlugs = Schema.fromJsonString(
  Schema.Struct({ functions: Schema.Record(Schema.String, Schema.Unknown) }),
);

describe("compute functions delete", () => {
  it.effect("removes a function's source and its manifest entry", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* project();
      const { layer } = setupCompute({ workdir: dir, routes, yes: true });
      const computeDir = path.join(dir, "supabase", "compute", "api");

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(newFlags);
        yield* computeFunctionsDelete(deleteFlags({ function: ["webhook"] }));

        const manifest = yield* Schema.decodeEffect(ManifestSlugs)(
          yield* fs.readFileString(path.join(computeDir, "functions.json")),
        );
        expect(Object.keys(manifest.functions)).toEqual(["hello"]);
        expect(yield* fs.exists(path.join(computeDir, "functions", "webhook"))).toBe(false);
        expect(yield* fs.exists(path.join(computeDir, "functions", "hello"))).toBe(true);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("asks for confirmation before deleting without --yes", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* project();
      const { layer, out } = setupCompute({ workdir: dir, routes, yes: false });
      const target = path.join(dir, "supabase", "compute", "api", "functions", "webhook");

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(newFlags);
        yield* computeFunctionsDelete(deleteFlags({ function: ["webhook"] }));

        expect(out.promptConfirmCalls).toHaveLength(1);
        expect(yield* fs.exists(target)).toBe(false);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("refuses a function the compute does not serve", () =>
    Effect.gen(function* () {
      const dir = yield* project();
      const { layer } = setupCompute({ workdir: dir, routes, yes: true });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew({ ...newFlags, function: ["hello"] });
        const error = yield* computeFunctionsDelete(deleteFlags({ function: ["webhook"] })).pipe(
          Effect.flip,
        );

        expect(error).toBeInstanceOf(ComputeFunctionsNotServedError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );

  it.effect("needs --function and --yes when there is no terminal", () =>
    Effect.gen(function* () {
      const dir = yield* project();
      const { layer } = setupCompute({ workdir: dir, routes, interactive: false });

      return yield* Effect.gen(function* () {
        yield* computeFunctionsNew(newFlags);
        const noFunction = yield* computeFunctionsDelete(deleteFlags()).pipe(Effect.flip);
        const noConfirmation = yield* computeFunctionsDelete(
          deleteFlags({ function: ["hello"] }),
        ).pipe(Effect.flip);

        expect(noFunction).toBeInstanceOf(ComputeFunctionsInputRequiredError);
        expect(noConfirmation).toBeInstanceOf(ComputeFunctionsInputRequiredError);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(BunServices.layer)),
  );
});
