import { findCliProjectRoot } from "@supabase/config/effect/io";
import {
  Config,
  ConfigProvider,
  Data,
  Effect,
  FileSystem,
  Layer,
  Option,
  Path,
  Redacted,
} from "effect";
import { CliArgs } from "../shared/cli/cli-args.service.ts";
import { lastExplicitLongFlagValue } from "../shared/cli/flag-groups.ts";
import { CLI_VERSION } from "../shared/cli/version.ts";
import { ProfileFlag, WorkdirFlag } from "../command-internal/global-flags.ts";
import {
  loadProfileFrom,
  type LoadedProfile,
  type ProfileLoadError,
  type ProfileSource,
} from "../command-internal/profile-load.ts";
import { DebugLogger, type DebugLoggerShape } from "../shared/output/debug-logger.service.ts";
import { Output } from "../shared/output/output.service.ts";
import { RuntimeInfo } from "../shared/runtime/runtime-info.service.ts";
import { CliEnvNames } from "./cli-config-keys.ts";
import { CommandSettings } from "./command-settings.service.ts";
import { resolveSupabaseHomeValue } from "../shared/config/supabase-home.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";

/** A `SUPABASE_API_MAX_RETRIES` that is not a non-negative integer, rejected before any API request. */
export class ApiMaxRetriesError extends Data.TaggedError("ApiMaxRetriesError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidConfig;
  }
}

/** `SUPABASE_API_URL` is read only by `packages/api` tooling; commands take the profile's `api_url`. */
const API_URL_ENV_WARNING =
  "SUPABASE_API_URL has no effect on CLI commands. To use another API, set SUPABASE_PROFILE to a " +
  "profile file.";

// Settings can load more than once in a command. Keying on the command's `Output` prints each
// warning once per command, and a new command (or test) with its own `Output` starts fresh.
const printedWarnings = new WeakMap<object, Set<string>>();

/**
 * Prints a settings warning once per command. Writes to stderr in every output mode, so warnings
 * never mix into a command's stdout payload.
 */
export const warnOnce = (
  output: { readonly raw: (text: string, stream?: "stdout" | "stderr") => Effect.Effect<void> },
  message: string,
) => {
  let printed = printedWarnings.get(output);
  if (printed === undefined) {
    printed = new Set();
    printedWarnings.set(output, printed);
  }
  if (printed.has(message)) return Effect.void;
  printed.add(message);
  return output.raw(`WARN: ${message}\n`, "stderr");
};

function unknownMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Resolves the profile: explicit `--profile` (last occurrence wins) → `SUPABASE_PROFILE` env →
 * persisted `~/.supabase/profile` file (trimmed) → `supabase`, then loads its token — failing
 * rather than silently falling back to the `supabase` profile's token.
 */
function resolveProfile(
  flagValue: string,
  explicitFlagValue: string | undefined,
  envValue: Option.Option<string>,
  fs: FileSystem.FileSystem,
  profilePath: string,
  debugLogger: DebugLoggerShape,
): Effect.Effect<LoadedProfile, ProfileLoadError> {
  return Effect.gen(function* () {
    let token: string;
    let source: ProfileSource;
    if (explicitFlagValue !== undefined || flagValue !== "supabase") {
      const flag = explicitFlagValue ?? flagValue;
      yield* debugLogger.debug(`Loading profile from flag: ${flag}`);
      token = flag;
      source = { kind: "flag" };
    } else if (Option.isSome(envValue) && envValue.value.length > 0) {
      // Debug output can't distinguish an env value from an explicitly set flag; both log
      // the same message.
      yield* debugLogger.debug(`Loading profile from flag: ${envValue.value}`);
      token = envValue.value;
      source = { kind: "env" };
    } else {
      const filePath = profilePath;
      const content = yield* fs.readFileString(filePath).pipe(
        Effect.tap(() => debugLogger.debug(`Loading profile from file: ${filePath}`)),
        Effect.asSome,
        Effect.catch((error) =>
          debugLogger
            .debug(
              error.reason._tag === "NotFound"
                ? `No profile file at ${filePath}; using the default profile.`
                : unknownMessage(error),
            )
            .pipe(Effect.as(Option.none<string>())),
        ),
      );
      token = Option.match(content, {
        onNone: () => "supabase",
        onSome: (value) => {
          const trimmed = value.trim();
          return trimmed.length === 0 ? "supabase" : trimmed;
        },
      });
      source = { kind: "file", path: filePath };
    }

    return yield* loadProfileFrom(token, fs, source);
  }).pipe(Effect.withSpan("CommandSettings.resolveProfile"));
}

/**
 * Resolves `--workdir`/`SUPABASE_WORKDIR` to an absolute path: it may be given as a relative
 * string (e.g. `.`), but downstream readers such as the project-id cwd-basename fallback need
 * a real directory name, not a relative fragment that would sanitize to an empty project id.
 *
 * `explicit` is true only when the flag/env value was used verbatim. Otherwise the nearest
 * ancestor holding `supabase/config.json` or `supabase/config.toml` wins, falling back to `cwd`.
 */
export const resolveWorkdir = Effect.fn("CommandSettings.resolveWorkdir")(function* (
  flagValue: Option.Option<string>,
  envValue: Option.Option<string>,
  cwd: string,
  path: Path.Path,
) {
  if (Option.isSome(flagValue) && flagValue.value.length > 0) {
    return { workdir: path.resolve(cwd, flagValue.value), explicit: true };
  }
  if (Option.isSome(envValue) && envValue.value.length > 0) {
    return { workdir: path.resolve(cwd, envValue.value), explicit: true };
  }
  const projectRoot = yield* findCliProjectRoot(cwd);
  return { workdir: projectRoot ?? cwd, explicit: false };
});

export const commandSettingsLayer = Layer.unwrap(
  Effect.gen(function* () {
    const profileFlag = yield* ProfileFlag;
    const workdirFlag = yield* WorkdirFlag;
    const debugLogger = yield* DebugLogger;

    return Layer.effect(
      CommandSettings,
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        const runtimeInfo = yield* RuntimeInfo;
        const provider = yield* ConfigProvider.ConfigProvider;
        const read = <A>(config: Config.Config<A>) => config.parse(provider);
        const profileEnvValue = yield* read(Config.option(Config.String("SUPABASE_PROFILE")));
        const supabaseHome = yield* read(Config.option(Config.String("SUPABASE_HOME")));
        const resolvedSupabaseHome = resolveSupabaseHomeValue(
          path,
          supabaseHome,
          runtimeInfo.homeDir,
        );

        // Optional service: tests without argv default to "not explicit". An empty command
        // path scans all of argv up to `--`.
        const cliArgs = yield* Effect.serviceOption(CliArgs);
        const explicitProfileFlag = Option.match(cliArgs, {
          onNone: () => undefined,
          onSome: ({ args }) => lastExplicitLongFlagValue(args, [], "profile"),
        });

        const {
          name: profile,
          apiUrl,
          projectHost,
          poolerHost,
          dashboardUrl,
          source: profileSource,
          warnings: profileWarnings,
        } = yield* resolveProfile(
          profileFlag,
          explicitProfileFlag,
          profileEnvValue,
          fs,
          path.join(resolvedSupabaseHome, "profile"),
          debugLogger,
        );

        const apiUrlEnvValue = yield* read(Config.option(Config.String("SUPABASE_API_URL")));
        const output = yield* Effect.serviceOption(Output);
        if (Option.isSome(output)) {
          for (const warning of profileWarnings) yield* warnOnce(output.value, warning);
          if (Option.exists(apiUrlEnvValue, (value) => value.length > 0)) {
            yield* warnOnce(output.value, API_URL_ENV_WARNING);
          }
        }

        const rawGithubToken = yield* read(Config.option(Config.String("GITHUB_TOKEN")));
        const githubToken = Option.filter(rawGithubToken, (value) => value.length > 0).pipe(
          Option.map((value) => Redacted.make(value, { label: "GITHUB_TOKEN" })),
        );

        const rawAccessToken = yield* read(Config.option(Config.String("SUPABASE_ACCESS_TOKEN")));
        const accessToken = Option.filter(rawAccessToken, (value) => value.length > 0).pipe(
          Option.map((value) => Redacted.make(value, { label: "SUPABASE_ACCESS_TOKEN" })),
        );

        const rawProjectId = yield* read(Config.option(Config.String(CliEnvNames.projectId.name)));
        const projectId = Option.filter(rawProjectId, (value) => value.length > 0);

        const workdirEnvValue = yield* read(Config.option(Config.String("SUPABASE_WORKDIR")));
        const { workdir, explicit: explicitWorkdir } = yield* resolveWorkdir(
          workdirFlag,
          workdirEnvValue,
          runtimeInfo.cwd,
          path,
        );

        // Empty means unset, like the other SUPABASE_* settings; anything else must be plain
        // digits, rejected here before a command reaches the network.
        const rawApiMaxRetries = yield* read(
          Config.option(Config.String("SUPABASE_API_MAX_RETRIES")),
        );
        const apiMaxRetries = yield* Option.match(
          Option.filter(rawApiMaxRetries, (value) => value.length > 0),
          {
            onNone: () => Effect.succeed(Option.none<number>()),
            onSome: (value) =>
              /^\d+$/.test(value) && Number.isSafeInteger(Number(value))
                ? Effect.succeedSome(Number(value))
                : Effect.fail(
                    new ApiMaxRetriesError({
                      message: `invalid SUPABASE_API_MAX_RETRIES "${value}": expected a non-negative integer`,
                    }),
                  ),
          },
        );

        const userAgent = `SupabaseCLI/${CLI_VERSION}`;

        yield* Effect.annotateCurrentSpan({
          "config.workdir_explicit": explicitWorkdir,
          "config.access_token_from_env": Option.isSome(accessToken),
        });

        return CommandSettings.of({
          profile,
          profileEnvValue,
          supabaseHome: resolvedSupabaseHome,
          apiUrl,
          projectHost,
          poolerHost,
          dashboardUrl,
          profileSource,
          accessToken,
          githubToken,
          projectId,
          workdir,
          explicitWorkdir,
          workdirEnvValue,
          userAgent,
          apiMaxRetries,
        });
      }).pipe(Effect.withSpan("CommandSettings.load")),
    );
  }),
);
