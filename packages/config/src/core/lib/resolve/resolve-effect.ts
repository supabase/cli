import { Effect } from "effect";
import type { CliProjectEnvironment } from "../project-environment.ts";
import {
  resolveCliConfigValueAtPath,
  toPathSegments,
  type ResolvedCliConfigValue,
} from "./resolve.ts";

/** Not covered by semver — exported from `@supabase/config/internal` only. */
export interface InternalResolveCliConfigOptions {
  /**
   * Opt into the CLI's case-agnostic `env()` matching (`^env\((.*)\)$`). Defaults to
   * `false`, which requires SCREAMING_SNAKE_CASE.
   */
  readonly cliCompat?: boolean;
}

/**
 * Effect-typed counterpart of the plain sync `resolveCliConfigValue` in
 * `./resolve.ts`, additionally accepting the internal-only `cliCompat` option.
 *
 * Accepts `Pick<CliProjectEnvironment, "values">` so a caller with only a project's env
 * values, not the full loaded object, can pass `{ values }` directly.
 */
export function resolveCliConfigValue<T>(
  value: T,
  cliProjectEnv: Pick<CliProjectEnvironment, "values">,
  configPath: string,
  options?: InternalResolveCliConfigOptions,
): Effect.Effect<ResolvedCliConfigValue<T>> {
  return Effect.sync(() =>
    resolveCliConfigValueAtPath(
      value,
      cliProjectEnv,
      toPathSegments(configPath),
      options?.cliCompat ?? false,
    ),
  );
}

/** See {@link resolveCliConfigValue}'s doc comment for why `cliProjectEnv` only needs `.values`. */
export function resolveCliConfigSubtree<T>(
  value: T,
  cliProjectEnv: Pick<CliProjectEnvironment, "values">,
  pathPrefix: string,
  options?: InternalResolveCliConfigOptions,
): Effect.Effect<ResolvedCliConfigValue<T>> {
  return Effect.sync(() =>
    resolveCliConfigValueAtPath(
      value,
      cliProjectEnv,
      toPathSegments(pathPrefix),
      options?.cliCompat ?? false,
    ),
  );
}
