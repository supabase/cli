import * as Platform from "../../shared/runtime/platform.ts";
import { it } from "@effect/vitest";
import { Effect, FileSystem, Path } from "effect";
import { describe, expect } from "vitest";

import { loadLiteralCliConfig } from "../../config/cli-config-literal.ts";

const withConfig = Effect.fnUntraced(function* (config: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workdir = yield* fs.makeTempDirectoryScoped();
  yield* fs.makeDirectory(path.join(workdir, "supabase"));
  yield* fs.writeFileString(path.join(workdir, "supabase", "config.toml"), config);
  yield* fs.writeFileString(
    path.join(workdir, "supabase", ".env"),
    "SUPABASE_COMPUTE_WEB_RUNTIME=invalid",
  );
  return workdir;
});

describe("hosted template config", () => {
  it.effect("decodes literal configuration without downloaded environment overrides", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workdir = yield* withConfig(
          '[compute.web]\nruntime = "node"\nexposure = "public"\nsecrets_scope = "none"\n',
        );
        const loaded = yield* loadLiteralCliConfig(workdir);
        expect(loaded.config.compute?.web?.runtime).toBe("node");
      }),
    ).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("requires literal configuration before resolving environment references", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const workdir = yield* withConfig('[compute.web]\nruntime = "env(APP_RUNTIME)"\n');
        const error = yield* loadLiteralCliConfig(workdir).pipe(Effect.flip);
        expect(error._tag).toBe("CliConfigLoadError");
      }),
    ).pipe(Effect.provide(Platform.layer)),
  );

  it.effect("requires a config inside the downloaded template", () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workdir = yield* fs.makeTempDirectoryScoped();
        const error = yield* loadLiteralCliConfig(workdir).pipe(Effect.flip);
        expect(error._tag).toBe("CliConfigLoadError");
      }),
    ).pipe(Effect.provide(Platform.layer)),
  );
});
