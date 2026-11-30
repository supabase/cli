import type { Effect } from "effect";
import type { ResolvedCliConfigValue } from "./lib/resolve.ts";
import type { CliProjectEnvironment } from "./project.ts";
import * as project from "./project.ts";

export { validateCliConfig } from "./validate-effect.ts";

/**
 * Effect-typed counterpart to the sync `resolveCliConfigValue` exported from `.`; the internal
 * `cliCompat` option is exposed only via `@supabase/config/internal`.
 */
export const resolveCliConfigValue: <T>(
  value: T,
  cliProjectEnv: Pick<CliProjectEnvironment, "values">,
  configPath: string,
) => Effect.Effect<ResolvedCliConfigValue<T>> = project.resolveCliConfigValue;

/** See {@link resolveCliConfigValue}. */
export const resolveCliConfigSubtree: <T>(
  value: T,
  cliProjectEnv: Pick<CliProjectEnvironment, "values">,
  pathPrefix: string,
) => Effect.Effect<ResolvedCliConfigValue<T>> = project.resolveCliConfigSubtree;

export * from "./index.ts";
