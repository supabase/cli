import { type ConfigFormat, findCliProjectPaths } from "@supabase/config/effect/io";
import {
  cliConfigFormatForPath,
  ENV_CAPTURE_REGEX,
  parseCliConfigDocument,
} from "@supabase/config/internal";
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
import { loadCliProjectEnvFiles, readShellEnvironment } from "./cli-config-env.ts";
import { yellow } from "../../command-internal/colors.ts";
import {
  type ConfigFileRef,
  configFileRefFromPath,
  configSetting,
} from "../../command-internal/config-advice.ts";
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

/* Only the gate: an invalid sibling option must reach config validation,
   not switch the feature off. */
const gateTable = Schema.Struct({
  enabled: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.String])),
});
const legacyGate = Schema.optionalKey(Schema.Union([Schema.Boolean, gateTable]));
const featureSchemas = {
  stack: legacyGate,
  compute: legacyGate,
  warehouse: Schema.optionalKey(gateTable),
  environments: Schema.optionalKey(gateTable),
  traces: Schema.optionalKey(gateTable),
} as const;

const featureKeys = {
  stack: CliConfigKeys.experimental.stack.enabled,
  compute: CliConfigKeys.experimental.compute.enabled,
  warehouse: CliConfigKeys.experimental.warehouse.enabled,
  environments: CliConfigKeys.experimental.environments.enabled,
  traces: CliConfigKeys.experimental.traces.enabled,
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

const findProject = Effect.fn("ExperimentalFeature.findProject")(function* (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}) {
  const path = yield* Path.Path;
  const explicitWorkdir = firstExplicitLongFlagValue(input.args, "workdir");
  const { workdir } = yield* resolveWorkdir(
    explicitWorkdir === undefined ? Option.none() : Option.some(explicitWorkdir),
    Option.fromNullishOr(yield* readEnv("SUPABASE_WORKDIR")),
    input.cwd,
    path,
  );
  const project = yield* findCliProjectPaths(workdir, { search: false });
  return project === null ? undefined : { workdir, configPath: project.configPath };
});

/** The config file of the project the command targets, or `undefined` when there is none or it cannot be read. */
export const readProjectConfigFileRef = (input: {
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}): Effect.Effect<
  ConfigFileRef | undefined,
  never,
  FileSystem.FileSystem | Path.Path | Stdio.Stdio
> =>
  Effect.gen(function* () {
    const project = yield* findProject(input);
    return project === undefined ? undefined : configFileRefFromPath(project.configPath);
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * The shell variables, as `NAME=value`, that hold an experimental feature off. Empty when none
 * is set or the winning variable does not parse as false.
 */
export const readExperimentalShellOverrides = (
  feature: ExperimentalFeature,
): Effect.Effect<ReadonlyArray<string>> =>
  Effect.gen(function* () {
    const { codec, env } = featureKeys[feature];
    const set: Array<{ readonly name: string; readonly value: string; readonly off: boolean }> = [];
    for (const name of env) {
      const value = yield* readEnv(name);
      if (value !== undefined && value !== "") {
        set.push({ name, value, off: codec.parse(value) === false });
      }
    }
    return set[0]?.off === true
      ? set.filter(({ off }) => off).map(({ name, value }) => `${name}=${value}`)
      : [];
  });

/**
 * Decodes `enabled = "env(NAME)"` the way the config loader does. A shell value skips the project
 * `.env*` files, so a broken file cannot hide it; only an unset NAME triggers the file lookup.
 */
const resolveEnvReference = Effect.fnUntraced(function* (
  feature: ExperimentalFeature,
  workdir: string,
  raw: string,
) {
  const name = ENV_CAPTURE_REGEX.exec(raw)?.[1];
  if (name === undefined || name === "") return undefined;
  const path = yield* Path.Path;
  const shell = yield* readShellEnvironment({ names: [name] });
  const files =
    shell.get(name) === undefined ? yield* loadCliProjectEnvFiles(workdir, { shell }) : undefined;
  const key = featureKeys[feature];
  const picked = pickCliConfigKey(
    key,
    {
      flags: () => undefined,
      shell: shell.get,
      projectEnv: (envName) => {
        const value = files?.values[envName];
        return value === undefined ? undefined : { value };
      },
      config: (segments) => ({ value: raw, origin: { path: segments, source: "local" } }),
      dotenvPrivateKeys: [],
      context: { workdir, projectRef: Option.none(), path, configAt: () => undefined },
    },
    { configOnly: true },
  );
  return Result.isSuccess(picked) ? Option.getOrUndefined(picked.success.value) : undefined;
});

/** Reads one experimental feature, treating unavailable or invalid configuration as unset. */
export const readExperimentalFeatureConfig = (input: {
  readonly feature: ExperimentalFeature;
  readonly args: ReadonlyArray<string>;
  readonly cwd: string;
}): Effect.Effect<boolean | undefined, never, FileSystem.FileSystem | Path.Path | Stdio.Stdio> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const project = yield* findProject(input);
    if (project === undefined) return undefined;
    const content = yield* fs.readFileString(project.configPath);
    const format = cliConfigFormatForPath(project.configPath);
    const document = yield* Effect.try(() => parseCliConfigDocument(content, format));
    const schema = Schema.Struct({
      experimental: Schema.optionalKey(
        Schema.Struct({ [input.feature]: featureSchemas[input.feature] }),
      ),
    });
    const decoded = yield* Schema.decodeUnknownEffect(schema)(document);
    const gate = decoded.experimental?.[input.feature];
    if (typeof gate === "boolean") {
      yield* warnDeprecated(legacyConfigWarning(format, input.feature, gate));
      return gate;
    }
    const enabled = gate?.enabled;
    return typeof enabled === "string"
      ? yield* resolveEnvReference(input.feature, project.workdir, enabled)
      : enabled;
  }).pipe(Effect.orElseSucceed(() => undefined));

/**
 * Resolves one experimental boolean: a shell boolean override, else the project
 * config. Remotes do not apply, and project `.env*` files only feed `env()` references in the config.
 */
export const resolveExperimentalFeature = <E, R>(input: {
  readonly feature: ExperimentalFeature;
  readonly configValue: Effect.Effect<boolean | undefined, E, R>;
}): Effect.Effect<boolean, E | ExperimentalFeatureFlagError, R | Path.Path | Stdio.Stdio> =>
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
    return Option.getOrElse(picked.success.value, () => false);
  });
