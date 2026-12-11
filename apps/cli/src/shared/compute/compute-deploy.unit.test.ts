import { BunServices } from "@effect/platform-bun";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Layer, Option, Path } from "effect";
import { describe, expect } from "vitest";

import { mockOutput } from "../../../tests/helpers/mocks.ts";
import { readComputeSection } from "./compute-config.ts";
import { prepareComputeDeployment } from "./compute-deploy.ts";

const prepare = Effect.fnUntraced(function* (options: {
  readonly source: string;
  readonly exclude?: readonly string[];
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(root, "app"));
  yield* fs.writeFileString(path.join(root, "app", "index.ts"), "export const app = true;");
  return yield* prepareComputeDeployment({
    project: {
      projectRoot: root,
      supabaseDir: path.join(root, "supabase"),
      configPath: path.join(root, "supabase", "config.toml"),
      computeDir: path.join(root, "supabase", "compute"),
      section: readComputeSection({
        web: {
          source: options.source,
          runtime: "node",
          secrets_scope: "none",
          exposure: "public",
          ...(options.exclude === undefined ? {} : { exclude: options.exclude }),
        },
      }),
    },
    name: "web",
    instances: Option.none(),
    exposure: Option.none(),
    secretsScope: Option.none(),
  });
});

describe("Compute deployment preflight", () => {
  it.effect("packages validated source without any hosted services", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const prepared = yield* prepare({ source: "app" });
        expect(prepared.packaged.fileCount).toBe(1);
        expect(prepared.runtime).toBe("node");
      }),
    ).pipe(Effect.provide(Layer.mergeAll(mockOutput().layer, BunServices.layer))),
  );

  it.effect.each([
    { source: "missing", tag: "ComputeSourceMissingError" },
    { source: "../outside", tag: "InvalidComputeSourceError" },
    { source: "app", exclude: ["**"], tag: "ComputeSourceMissingError" },
  ])("rejects unusable sources before hosted services: $source", (options) =>
    Effect.scoped(
      Effect.gen(function* () {
        const error = yield* prepare(options).pipe(Effect.flip);
        expect(error._tag).toBe(options.tag);
      }),
    ).pipe(Effect.provide(Layer.mergeAll(mockOutput().layer, BunServices.layer))),
  );
});
