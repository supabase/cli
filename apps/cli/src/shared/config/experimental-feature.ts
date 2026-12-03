import {
  type ConfigFormat,
  CliConfigSchema,
  findCliProjectPaths,
} from "@supabase/config/effect/io";
import { cliConfigFormatForPath, parseCliConfigDocument } from "@supabase/config/internal";
import {
  Config,
  Context,
  Data,
  Effect,
  FileSystem,
  Option,
  Path,
  Result,
  Schema,
  Stdio,
  Stream,
} from "effect";
import { pickCliConfigKey } from "../../config/cli-config-key.ts";
import { CliConfigKeys } from "../../config/cli-config-keys.ts";
import { resolveWorkdir } from "../../config/command-settings.layer.ts";
import { yellow } from "../../command-internal/colors.ts";
import { configSetting } from "../../command-internal/config-advice.ts";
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
  warehouse: CliConfigSchema.fields.experimental.to.fields.warehouse,
} as const;

const featureKeys = {
  stack: CliConfigKeys.experimental.stack.enabled,
  compute: CliConfigKeys.experimental.compute.enabled,
  warehouse: CliConfigKeys.experimental.warehouse.enabled,
} as const;

/** Name of an experimental command family; its gate key lives under `experimental.<feature>`. */
export type ExperimentalFeature = keyof typeof featureKeys;

/** Every experimental feature, in the order `supabase experiments list` shows them. */
export const EXPERIMENTAL_FEATURES = [
  "compute",
  "stack",
  "warehouse",
] as const satisfies ReadonlyArray<ExperimentalFeature>;

/** Config path and env name that switch one experimental feature. */
export const experimentalFeatureSources = (
  feature: ExperimentalFeature,
): { readonly configPath: string; readonly envName: string } => {
  const { path, env } = featureKeys[feature];
  return { configPath: path, envName: env[0] ?? "" };
};

/** Deprecation warnings already printed in this process, so each prints once. */
export const WarnedExperimentalDeprecations = Context.Reference<Set<string>>(
  "supabase/cli/WarnedExperimentalDeprecations",
  { defaultValue: () => new Set() },
);

/**
 * Prints a deprecation warning on stderr; stdout may carry the command's payload. It bypasses
 * `Console`, which `run.ts` buffers until the command exits.
 */
const warnDeprecated = Effect.fnUntraced(function* (message: string) {
  const warned = yield* WarnedExperimentalDeprecations;
  if (warned.has(message)) return;
  warned.add(message);
  const stdio = yield* Stdio.Stdio;
  yield* Stream.make(`${yellow(`Warning: ${message}`)}\n`).pipe(
    Stream.run(stdio.stderr()),
    Effect.ignore,
  );
});

// Legacy forms: `SUPABASE_EXPERIMENTAL_<FEATURE>` is a second env name of the feature's key (see
// CLI_CONFIG_ENV_NAME_PATHS) and `experimental.<feature> = <bool>` is a second document shape. Both
// can go once the table form has been the only documented one for a release.
const legacyEnvWarning = (envName: string, canonical: string): string =>
  `\`${envName}\` is deprecated; use \`${canonical}\`.`;

const legacyConfigWarning = (
  format: ConfigFormat,
  feature: ExperimentalFeature,
  value: boolean,
): string =>
  `Setting \`experimental.${feature}\` to a boolean is deprecated; set ${configSetting(format, `experimental.${feature}`, "enabled", String(value))}.`;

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
}): Effect.Effect<boolean | undefined, never, FileSystem.FileSystem | Path.Path | Stdio.Stdio> =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    const explicitWorkdir = firstExplicitLongFlagValue(input.args, "workdir");
    const resolvedWorkdir = yield* resolveWorkdir(
      explicitWorkdir === undefined ? Option.none() : Option.some(explicitWorkdir),
      Option.fromNullishOr(yield* readEnv("SUPABASE_WORKDIR")),
      input.cwd,
      path,
    );
    return yield* readExperimentalFeatureConfigAt(input.feature, resolvedWorkdir.workdir);
  }).pipe(Effect.orElseSucceed(() => undefined));

/** As {@link readExperimentalFeatureConfig}, for a workdir that is already resolved. */
export const readExperimentalFeatureConfigAt = (
  feature: ExperimentalFeature,
  workdir: string,
): Effect.Effect<boolean | undefined, never, FileSystem.FileSystem | Path.Path | Stdio.Stdio> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const project = yield* findCliProjectPaths(workdir, { search: false });
    if (project === null) return undefined;
    const content = yield* fs.readFileString(project.configPath);
    const format = cliConfigFormatForPath(project.configPath);
    const document = yield* Effect.try(() => parseCliConfigDocument(content, format));
    const schema = Schema.Struct({
      experimental: Schema.optionalKey(Schema.Struct({ [feature]: featureSchemas[feature] })),
    });
    const decoded = yield* Schema.decodeUnknownEffect(schema)(document);
    const legacy = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        experimental: Schema.optionalKey(
          Schema.Struct({ [feature]: Schema.optionalKey(Schema.Boolean) }),
        ),
      }),
    )(document).pipe(Effect.orElseSucceed(() => undefined));
    const legacyValue = legacy?.experimental?.[feature];
    if (legacyValue !== undefined) {
      yield* warnDeprecated(legacyConfigWarning(format, feature, legacyValue));
    }
    return decoded.experimental?.[feature]?.enabled;
  }).pipe(Effect.orElseSucceed(() => undefined));

/** Where a resolved experimental boolean came from. */
export type ExperimentalFeatureSource =
  | { readonly tier: "shell"; readonly envName: string }
  | { readonly tier: "config" }
  | { readonly tier: "default" };

/**
 * Resolves one experimental boolean: a shell boolean override, else the project
 * config. Remotes and project `.env*` files do not apply.
 */
export const resolveExperimentalFeature = <E, R>(input: {
  readonly feature: ExperimentalFeature;
  readonly configValue: Effect.Effect<boolean | undefined, E, R>;
}): Effect.Effect<boolean, E | ExperimentalFeatureFlagError, R | Path.Path | Stdio.Stdio> =>
  resolveExperimentalFeatureWithSource(input).pipe(Effect.map(({ enabled }) => enabled));

/** As {@link resolveExperimentalFeature}, also naming the tier the value came from. */
export const resolveExperimentalFeatureWithSource = <E, R>(input: {
  readonly feature: ExperimentalFeature;
  readonly configValue: Effect.Effect<boolean | undefined, E, R>;
}): Effect.Effect<
  { readonly enabled: boolean; readonly source: ExperimentalFeatureSource },
  E | ExperimentalFeatureFlagError,
  R | Path.Path | Stdio.Stdio
> =>
  Effect.gen(function* () {
    const key = featureKeys[input.feature];
    const [canonicalEnvName = key.path] = key.env;
    const path = yield* Path.Path;
    const shell = new Map<string, string>();
    for (const name of key.env) {
      const value = yield* readEnv(name);
      if (value !== undefined) shell.set(name, value);
    }
    const shellSet = key.env.some((name) => (shell.get(name) ?? "") !== "");
    const configValue = shellSet ? undefined : yield* input.configValue;
    const picked = pickCliConfigKey(key, {
      flags: () => undefined,
      shell: (name) => shell.get(name),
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
        envName: picked.failure.envName ?? canonicalEnvName,
        message: picked.failure.message,
      });
    }
    const { origin } = picked.success;
    if (origin.tier === "shell" && origin.envName !== canonicalEnvName) {
      yield* warnDeprecated(legacyEnvWarning(origin.envName, canonicalEnvName));
    }
    const source: ExperimentalFeatureSource =
      origin.tier === "shell"
        ? { tier: "shell", envName: origin.envName }
        : Option.isSome(picked.success.value)
          ? { tier: "config" }
          : { tier: "default" };
    return { enabled: Option.getOrElse(picked.success.value, () => false), source };
  });
