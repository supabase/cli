import { findCliProjectPaths } from "@supabase/config/effect/io";
import { Effect, Option } from "effect";
import { CliConfigValues } from "../config/cli-config-values.service.ts";
import { configFileRefFromPath, configFileRefOf, DEFAULT_CONFIG_FILE } from "./config-advice.ts";

/** The workdir's config file, from the memoised resolved config; a failed load reads as no file. */
export const loadConfigFileRef = Effect.fnUntraced(function* (workdir: string) {
  const values = yield* CliConfigValues;
  return yield* values.load({ workdir, projectRef: Option.none() }).pipe(
    Effect.map(configFileRefOf),
    Effect.orElseSucceed(() => DEFAULT_CONFIG_FILE),
  );
});

/** The workdir's config file found on disk (no resolved-config load); `undefined` when there is none. */
export const findProjectConfigFileRef = Effect.fnUntraced(function* (workdir: string) {
  const found = yield* findCliProjectPaths(workdir, { search: false }).pipe(
    Effect.orElseSucceed(() => null),
  );
  return found === null ? undefined : configFileRefFromPath(found.configPath);
});

/** The workdir's config file found on disk (no resolved-config load); no file reads as the default. */
export const findConfigFileRef = Effect.fnUntraced(function* (workdir: string) {
  return (yield* findProjectConfigFileRef(workdir)) ?? DEFAULT_CONFIG_FILE;
});
