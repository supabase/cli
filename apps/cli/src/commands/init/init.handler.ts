import { Config, Effect, Option, Path } from "effect";
import { RuntimeInfo } from "../../shared/runtime/runtime-info.service.ts";
import { initProject, resolveInitMigrationChecks } from "../../shared/init/project-init.ts";
import { Output } from "../../shared/output/output.service.ts";
import { resolveExperimentalFeature } from "../../shared/config/experimental-feature.ts";
import { WorkdirFlag, resolveYes } from "../../command-internal/global-flags.ts";
import { showInitStackNote } from "../../command-internal/stack-nudge.ts";
import { InitConfigExistsError } from "./init.errors.ts";
import type { InitFlags } from "./init.command.ts";

export const init = Effect.fn("init")(function* (flags: InitFlags) {
  const output = yield* Output;
  const path = yield* Path.Path;
  const runtimeInfo = yield* RuntimeInfo;
  const workdirFlag = yield* WorkdirFlag;
  // `--workdir` wins over `SUPABASE_WORKDIR`, matching `resolveWorkdir`. Unlike other commands,
  // init never falls back to an ancestor project: with neither set it creates the project in cwd.
  const workdirEnv = yield* Config.option(Config.String("SUPABASE_WORKDIR")).pipe(Effect.orDie);
  const workdir = Option.orElse(
    Option.filter(workdirFlag, (value) => value.length > 0),
    () => Option.filter(workdirEnv, (value) => value.length > 0),
  );

  const experimentalStack = yield* resolveExperimentalFeature({
    feature: "stack",
    configValue: Effect.succeed(false),
  });
  const migrationChecks = yield* resolveInitMigrationChecks;

  const targetDir = Option.isSome(workdir)
    ? path.resolve(runtimeInfo.cwd, workdir.value)
    : runtimeInfo.cwd;

  const result = yield* initProject({
    cwd: targetDir,
    force: flags.force,
    useOrioledb: flags.useOrioledb,
    interactive: flags.interactive,
    // `--yes`/`SUPABASE_YES` auto-accepts the `-i` IDE prompts with the established stderr
    // echo instead of prompting.
    yes: yield* resolveYes,
    withVscodeSettings: flags.withVscodeWorkspace || flags.withVscodeSettings,
    withIntellijSettings: flags.withIntellijSettings,
    experimentalStack,
    migrationChecks,
  });
  yield* Effect.annotateCurrentSpan({
    "init.created": result.created,
    "init.force": flags.force,
    "init.use_orioledb": flags.useOrioledb,
    "init.experimental_stack": experimentalStack,
    "init.migration_checks": migrationChecks,
  });

  if (!result.created) {
    // The path in this message is always the relative `supabase/<existing config file>`,
    // regardless of cwd or `--workdir`. Windows uses a backslash and "The file exists.";
    // POSIX uses a forward slash and "file exists".
    const configFile = path.basename(result.configPath);
    const message =
      runtimeInfo.platform === "win32"
        ? `failed to create config file: open supabase\\${configFile}: The file exists.`
        : `failed to create config file: open supabase/${configFile}: file exists`;
    return yield* new InitConfigExistsError({
      message,
      suggestion: "Run supabase init --force to overwrite existing config file.",
    });
  }

  yield* output.raw("Finished supabase init.\n");
  yield* showInitStackNote({
    experimentalStack,
    workdir: Option.isSome(workdir) ? targetDir : undefined,
    useOrioledb: flags.useOrioledb,
    platform: runtimeInfo.platform === "win32" ? "windows" : "posix",
  });
});
