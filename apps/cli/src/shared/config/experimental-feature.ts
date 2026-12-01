import { CliConfigSchema, findCliProjectPaths } from "@supabase/config/effect/io";
import { cliConfigFormatForPath, parseCliConfigDocument } from "@supabase/config/internal";
import { Config, Data, Effect, FileSystem, Option, Path, Predicate, Result, Schema } from "effect";
import { pickCliConfigKey } from "../../config/cli-config-key.ts";
import { CliConfigKeys } from "../../config/cli-config-keys.ts";
import { resolveWorkdir } from "../../config/command-settings.layer.ts";
import { rootFlagTokens } from "../cli/run.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../telemetry/error-actionability.ts";

export class ExperimentalFeatureFlagError extends Data.TaggedError("ExperimentalFeatureFlagError")<{
  readonly envName: string;
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

const featureSchemas = {
  stack: CliConfigSchema.fields.experimental.to.fields.stack,
  compute: CliConfigSchema.fields.experimental.to.fields.compute,
  environments: CliConfigSchema.fields.experimental.to.fields.environments,
  warehouse: CliConfigSchema.fields.experimental.to.fields.warehouse,
} as const;

const firstExplicitLongFlagValue = (
  args: ReadonlyArray<string>,
  flagName: string,
): string | undefined => {
  for (const { token, index } of rootFlagTokens(args)) {
    if (token === `--${flagName}`) return args[index + 1];
    if (token.startsWith(`--${flagName}=`)) return token.slice(flagName.length + 3);
  }
  return undefined;
};

const readEnv = (name: string) =>
  Config.option(Config.String(name)).pipe(
    Effect.orElseSucceed(() => Option.none<string>()),
    Effect.map(Option.getOrUndefined),
  );

/** Reads one experimental feature, treating unavailable or invalid configuration as unset. */
export const readExperimentalFeatureConfig = (input: {
  readonly feature: ExperimentalFeature;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}): Effect.Effect<boolean | undefined, never, FileSystem.FileSystem | Path.Path> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const explicitWorkdir = firstExplicitLongFlagValue(input.args, "workdir");
    const resolvedWorkdir = yield* resolveWorkdir(
      explicitWorkdir === undefined ? Option.none() : Option.some(explicitWorkdir),
      Option.fromNullishOr(yield* readEnv("SUPABASE_WORKDIR")),
      input.cwd,
      path,
    );
    const project = yield* findCliProjectPaths(resolvedWorkdir.workdir, { search: false });
    if (project === null) return undefined;
    const content = yield* fs.readFileString(project.configPath);
    const document = yield* Effect.try(() =>
      parseCliConfigDocument(content, cliConfigFormatForPath(project.configPath)),
    );
    const schema = Schema.Struct({
      experimental: Schema.optionalKey(
        Schema.Struct({ [input.feature]: featureSchemas[input.feature] }),
      ),
    });
    const decoded = yield* Schema.decodeUnknownEffect(schema)(document);
    const value = featureKeys[input.feature].segments.reduce<unknown>(
      (node, segment) => (Predicate.isObject(node) ? node[segment] : undefined),
      decoded,
    );
    return Schema.is(Schema.Boolean)(value) ? value : undefined;
  }).pipe(Effect.orElseSucceed(() => undefined));

const featureKeys = {
  stack: CliConfigKeys.experimental.stack,
  compute: CliConfigKeys.experimental.compute,
  environments: CliConfigKeys.experimental.environments,
  warehouse: CliConfigKeys.experimental.warehouse.enabled,
} as const;

/** Name of an experimental command family; its gate key lives under `experimental.<feature>`. */
export type ExperimentalFeature = keyof typeof featureKeys;

/** Config path and env name that switch one experimental feature. */
export const experimentalFeatureSources = (
  feature: ExperimentalFeature,
): { readonly configPath: string; readonly envName: string } => {
  const { path, env } = featureKeys[feature];
  return { configPath: path, envName: env[0] ?? "" };
};

/**
 * Resolves one experimental boolean: a shell boolean override, else the project
 * config. Remotes and project `.env*` files do not apply.
 */
export const resolveExperimentalFeature = <E, R>(input: {
  readonly feature: ExperimentalFeature;
  readonly configValue: Effect.Effect<boolean | undefined, E, R>;
}): Effect.Effect<boolean, E | ExperimentalFeatureFlagError, R | Path.Path> =>
  Effect.gen(function* () {
    const key = featureKeys[input.feature];
    const { envName } = experimentalFeatureSources(input.feature);
    const path = yield* Path.Path;
    const shell = yield* readEnv(envName);
    const configValue = shell === undefined || shell === "" ? yield* input.configValue : undefined;
    const picked = pickCliConfigKey(key, {
      flags: () => undefined,
      shell: (name) => (name === envName ? shell : undefined),
      projectEnv: () => undefined,
      config: (segments) =>
        segments.join(".") === key.path && configValue !== undefined
          ? { value: configValue, origin: { path: segments, source: "local" } }
          : undefined,
      dotenvPrivateKeys: [],
      context: { workdir: "", projectRef: Option.none(), path, configAt: () => undefined },
    });
    if (Result.isFailure(picked)) {
      return yield* new ExperimentalFeatureFlagError({
        envName,
        message: picked.failure.message,
      });
    }
    return Option.getOrElse(picked.success.value, () => false);
  });
