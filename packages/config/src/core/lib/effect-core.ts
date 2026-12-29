import type { Effect } from "effect";
import {
  resolveCliConfigValue as resolveCliConfigValueEffect,
  resolveCliConfigSubtree as resolveCliConfigSubtreeEffect,
} from "./resolve/resolve-effect.ts";
import type { ResolvedCliConfigValue } from "./resolve/resolve.ts";
import type { CliProjectEnvironment } from "./project-environment.ts";

export { validateCliConfig } from "./cli-config/validate-effect.ts";

/**
 * Effect-typed counterpart to the sync `resolveCliConfigValue` exported from `.`; the internal
 * `cliCompat` option is exposed only via `@supabase/config/internal`.
 */
export const resolveCliConfigValue: <T>(
  value: T,
  cliProjectEnv: Pick<CliProjectEnvironment, "values">,
  configPath: string,
) => Effect.Effect<ResolvedCliConfigValue<T>> = resolveCliConfigValueEffect;

/** See {@link resolveCliConfigValue}. */
export const resolveCliConfigSubtree: <T>(
  value: T,
  cliProjectEnv: Pick<CliProjectEnvironment, "values">,
  pathPrefix: string,
) => Effect.Effect<ResolvedCliConfigValue<T>> = resolveCliConfigSubtreeEffect;

export * from "../index.ts";
