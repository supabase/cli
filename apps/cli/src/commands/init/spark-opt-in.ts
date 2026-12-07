import { Effect, FileSystem } from "effect";

const STUDIO_ENABLED = /^\[studio\]\nenabled = true$/mu;

/**
 * `config.toml` opted into Spark: `[experimental.spark] enabled`, with the executable left to
 * `SUPABASE_EXPERIMENTAL_SPARK_EXECUTABLE`, and Studio off, since it needs a Spark-aware build.
 * `undefined` when the file has no `[studio] enabled = true` to turn off.
 */
export const sparkOptInConfig = (toml: string): string | undefined =>
  STUDIO_ENABLED.test(toml)
    ? `${toml.replace(STUDIO_ENABLED, "[studio]\nenabled = false")}\n[experimental.spark]\nenabled = true\n`
    : undefined;

/** Rewrites the `config.toml` `init` just wrote so the project runs on Spark. */
export const writeSparkOptIn = Effect.fn("init.sparkOptIn")(function* (configPath: string) {
  const fs = yield* FileSystem.FileSystem;
  const optedIn = sparkOptInConfig(yield* fs.readFileString(configPath));
  if (optedIn === undefined)
    return yield* Effect.die(new Error("init's config template has no [studio] enabled = true"));
  yield* fs.writeFileString(configPath, optedIn);
});
