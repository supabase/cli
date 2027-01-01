import { Config, ConfigProvider, Effect, FileSystem, Option, Path } from "effect";

import { loadProjectEnvValues } from "../../../command-internal/db-config.read.ts";
import {
  resolveExperimentalWithProjectEnv,
  WorkdirFlag,
} from "../../../command-internal/global-flags.ts";
import { resolveWorkdir } from "../../../config/command-settings.layer.ts";
import { RuntimeInfo } from "../../../shared/runtime/runtime-info.service.ts";
import { runDbPull } from "../../../command-internal/db-pull-run.ts";
import { resolveTarget } from "../../../command-internal/target/resolve-target.ts";
import { DbPullEngineConflictError } from "./pull.errors.ts";
import type { DbPullFlags } from "./pull.command.ts";

/**
 * Resolves the removed `--experimental` structured-dump mode and the project `.env` values from
 * the same workdir `CommandSettings` computes, without loading the profile. Skipped under
 * `--declarative`. Kept out of `runDbPull` so `supabase pull` ignores `SUPABASE_EXPERIMENTAL`.
 */
export const resolveRemovedExperimental = Effect.fn("db.pull.resolveRemovedExperimental")(
  function* (flags: DbPullFlags) {
    if (Option.getOrElse(flags.declarative, () => false)) {
      return { experimental: false, projectEnv: undefined };
    }
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const runtimeInfo = yield* RuntimeInfo;
    const provider = yield* ConfigProvider.ConfigProvider;
    const workdirEnvValue = yield* Config.option(Config.String("SUPABASE_WORKDIR")).parse(provider);
    const { workdir } = yield* resolveWorkdir(
      yield* WorkdirFlag,
      workdirEnvValue,
      runtimeInfo.cwd,
      path,
    );
    const projectEnv = yield* loadProjectEnvValues(fs, path, workdir);
    return { experimental: yield* resolveExperimentalWithProjectEnv(projectEnv), projectEnv };
  },
);

export const dbPull = Effect.fn("db.pull")(function* (
  flags: DbPullFlags,
  projectEnv?: Record<string, string>,
) {
  if (Option.isSome(flags.declarative) && Option.isSome(flags.diffEngine)) {
    return yield* new DbPullEngineConflictError({
      message:
        "if any flags in the group [declarative diff-engine] are set none of the others can be; [declarative diff-engine] were all set",
    });
  }
  const target = yield* resolveTarget(flags);
  const outcome = yield* runDbPull(flags, target, { projectEnv });

  yield* Effect.annotateCurrentSpan({
    "db.pull.outcome": outcome.kind,
    "db.pull.engine": outcome.engine,
  });

  if (outcome.kind === "declarative") {
    return {
      output: {
        declarative: true,
        schemaWritten: outcome.schemaWritten,
        remoteHistoryUpdated: false,
        engine: outcome.engine,
        message: "Declarative schema pulled.",
      },
    } as const;
  }
  const schemaWritten = outcome.schemaFiles[0];
  if (schemaWritten === undefined) {
    // Unreachable: `runDbPull` only returns a "migration" outcome after confirming at
    // least one migration file was written (migra always pushes one; pg-delta's
    // `planFiles` is non-empty unless already caught by the in-sync failure above).
    return yield* Effect.die(new Error("db pull: schemaFiles was empty for a migration outcome"));
  }
  return {
    output: {
      declarative: false,
      // `schemaWritten` is the first path, kept for consumers reading the string field;
      // `schemaFiles` lists every written path in order (pg-delta writes one per unit).
      schemaWritten,
      schemaFiles: outcome.schemaFiles,
      remoteHistoryUpdated: outcome.remoteHistoryUpdated,
      engine: outcome.engine,
      message: "Schema pulled.",
    },
  } as const;
});
